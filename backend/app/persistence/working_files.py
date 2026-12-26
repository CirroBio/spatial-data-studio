"""Noticing that files have gone from under an open session.

A session reads its images lazily from files in WORK_DIR, and those can be removed while it
is open, as when a system clears old temp files. zarr stores an empty chunk as no file and
reads a chunk with no file as the fill value, so to every reader a lost chunk is a blank
one. Only a record of what was there when the files were made can tell the two apart."""
import os

from zarr.storage import LocalStore


class LostWorkingFiles(RuntimeError):
    """A file that a session was opened with is gone."""


# Rewritten in place by a save, with a length that can change. A cut-off one doesn't parse,
# where a cut-off or missing chunk can go unnoticed.
_REWRITTEN = (".json", ".parquet")


def files_under(folder: str) -> dict[str, int | None]:
    """The size of each file in `folder` and below, by its path relative to `folder`; None
    for metadata. Empty when there is no such folder."""
    sizes = {}
    for root, _, names in os.walk(folder):
        for name in names:
            path = os.path.join(root, name)
            try:
                size = None if name.endswith(_REWRITTEN) else os.path.getsize(path)
            except FileNotFoundError:
                continue
            sizes[os.path.relpath(path, folder)] = size
    return sizes


def is_whole(folder: str, noted: dict[str, int | None]) -> bool:
    """Whether every file `noted` (`files_under`) is still in `folder`, at the same size."""
    return noted.items() <= files_under(folder).items()


class NotedStore(LocalStore):
    """The files of one array, `path` in the store at `root`, which had the files `noted`.
    Reading one of those that has gone raises, where a LocalStore would report an empty
    chunk."""

    def __init__(self, root, *, read_only: bool = False, path: str = "",
                 noted: dict[str, int | None] | None = None):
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
    return (f"Files of {names} are missing from the server's work folder, so parts of it would "
            "look blank. Something removed them while the dataset was open. Open the dataset "
            "again to see it whole.")
