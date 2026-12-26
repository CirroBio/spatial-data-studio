"""Noticing that files have gone from under an open session.

A session reads its images lazily from files in WORK_DIR, and those can be removed while it
is open, as when a system clears old temp files. zarr stores an empty chunk as no file and
reads a chunk with no file as the fill value, so to every reader a lost chunk is a blank
one. Only a record of what was there when the files were made can tell the two apart."""
import os
import zlib
from typing import NamedTuple

from zarr.storage import LocalStore


class LostWorkingFiles(RuntimeError):
    """A file that a session was opened with is gone."""


class NotedFile(NamedTuple):
    size: int | None  # None for metadata, which a save rewrites in place
    crc: int | None = None  # where the zip it came from says it


def files_under(folder: str) -> dict[str, NotedFile]:
    """The files in `folder` and below, by their path relative to `folder`. Empty when there
    is no such folder."""
    files = {}
    for root, _, names in os.walk(folder):
        for name in names:
            path = os.path.join(root, name)
            try:
                size = None if name.endswith(".json") else os.path.getsize(path)
            except FileNotFoundError:
                continue
            files[os.path.relpath(path, folder)] = NotedFile(size)
    return files


def files_in_zip(zf) -> dict[str, NotedFile]:
    return {i.filename: NotedFile(None if i.filename.endswith(".json") else i.file_size, i.CRC)
            for i in zf.infolist() if not i.is_dir()}


def is_whole(folder: str, noted: dict[str, NotedFile]) -> bool:
    """Whether every file `noted` is still in `folder`, at the same size."""
    found = files_under(folder)
    return all(name in found and found[name].size == file.size for name, file in noted.items())


def crc_of(path: str) -> int:
    crc = 0
    with open(path, "rb") as f:
        while block := f.read(1 << 20):
            crc = zlib.crc32(block, crc)
    return crc


class NotedStore(LocalStore):
    """The files of one array, `path` in the store at `root`, which had the files `noted`.
    Reading one of those that has gone raises, where a LocalStore would report an empty
    chunk."""

    def __init__(self, root, *, read_only: bool = False, path: str = "",
                 noted: dict[str, NotedFile] | None = None):
        super().__init__(root, read_only=read_only)
        self.path, self.noted = path, noted or {}

    def with_read_only(self, read_only: bool = False):
        return type(self)(self.root, read_only=read_only, path=self.path, noted=self.noted)

    async def get(self, key, prototype=None, byte_range=None):
        try:
            value = await super().get(key, prototype, byte_range)
        except FileNotFoundError:  # the whole folder has gone
            value = None
        return self._found(key, value)

    def get_sync(self, key, *, prototype=None, byte_range=None):
        try:
            value = super().get_sync(key, prototype=prototype, byte_range=byte_range)
        except FileNotFoundError:
            value = None
        return self._found(key, value)

    async def get_partial_values(self, prototype, key_ranges):
        return [await self.get(key, prototype, byte_range) for key, byte_range in key_ranges]

    def _found(self, key, value):
        if value is None and os.path.relpath(key, self.path or ".") in self.noted:
            raise LostWorkingFiles(lost_message(os.path.basename(self.root)))
        return value


def lost_message(*elements: str) -> str:
    names = ", ".join(f"“{name}”" for name in elements)
    return (f"Files of {names} are missing from the server's work folder, or damaged. Something "
            "removed or changed them while the dataset was open. Open the dataset again to see "
            "it whole.")
