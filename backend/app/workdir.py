"""Where a server keeps its working files: a folder of its own, and the clearing of those
left by servers that have ended."""
import contextlib
import errno
import fcntl
import logging
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from .config import config

_log = logging.getLogger(__name__)

# In every folder a server makes here, and locked while it runs. A folder without one is
# somebody else's, whatever its name.
_MARKER = ".spatial-data-studio-work"


class WorkingFolderError(OSError):
    """The working folder has no room or can't be written to, and what to do about it."""


@contextlib.contextmanager
def writing_work_dir():
    """Say what to do when the body, which writes only to the working folder, finds it full
    or can't write there."""
    try:
        yield
    except OSError as e:
        if e.errno in (errno.ENOSPC, errno.EDQUOT):
            raise WorkingFolderError(
                "The server's working folder, which holds the datasets that are open, is full. Close sessions "
                "you don't need and try again. If that isn't enough, restart the server with a larger working "
                "folder (SDS_WORK_DIR), or with more memory if that folder is kept in memory.") from e
        # A path elsewhere is the dataset's own, which the body reads.
        if e.errno == errno.EROFS or (e.errno in (errno.EACCES, errno.EPERM)
                                      and str(e.filename or "").startswith(str(config.WORK_DIR))):
            raise WorkingFolderError(
                "The server can't write to its working folder, which holds the datasets that are open. "
                "Restart the server with a working folder it can write to (SDS_WORK_DIR).") from e
        raise


@contextlib.contextmanager
def own_work_dir():
    """Keep the working set in a folder of this server's own while the body runs, and remove
    it after. A server that is killed can't, so each one first clears the folders of those
    that have ended: a server holds a lock while it runs, and the system drops the lock
    however that ends.

    The folder goes in `SDS_WORK_DIR`, or without one in the user's cache folder and not the
    system's temp folder: systems clear old files from that, and a server can be left open
    for longer than they wait.

    Another machine that shares the folder (one mounted into a container's virtual machine,
    a network drive) may not see the lock, so a folder's name says whose it is, and only the
    same machine clears it. A restart makes it another one (`_machine`), so what was left
    before that stays. Where there is no telling, or no lock to be had, the folder keeps a
    name that no server clears."""
    configured = config.WORK_DIR
    base = configured if os.environ.get("SDS_WORK_DIR") else _cache_dir() or configured
    if not os.access(base, os.W_OK):  # a load says so when it needs it
        yield
        return
    machine = _machine()
    if machine:
        _clear_ended(base, machine)
    own = Path(tempfile.mkdtemp(prefix="sds-work-", dir=base))
    lock = os.open(own / _MARKER, os.O_CREAT | os.O_RDWR, 0o600)
    # Locked before it takes the name that other servers look for.
    if machine and _lock(lock):
        own = own.rename(base / f"{_prefix(machine)}{own.name.removeprefix('sds-work-')}")
    # The compute workers read the setting from the environment.
    before = os.environ.get("SDS_WORK_DIR")
    config.WORK_DIR, os.environ["SDS_WORK_DIR"] = own, str(own)
    try:
        yield
    finally:
        config.WORK_DIR = configured
        if before is None:
            del os.environ["SDS_WORK_DIR"]
        else:
            os.environ["SDS_WORK_DIR"] = before
        shutil.rmtree(own, ignore_errors=True)
        os.close(lock)


def _cache_dir() -> Path | None:
    """The app's folder in the user's cache folder; None when it can't be made."""
    try:
        folder = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "spatial-data-studio"
        folder.mkdir(parents=True, exist_ok=True)
    except (OSError, RuntimeError):  # RuntimeError: the user has no home folder
        return None
    return folder


def _machine() -> str | None:
    """The running kernel, by an id it takes anew at each start; None when it has none to
    read. Containers on one Linux host share it, and see each other's locks."""
    with contextlib.suppress(OSError):
        return Path("/proc/sys/kernel/random/boot_id").read_text().strip() or None
    with contextlib.suppress(OSError, subprocess.CalledProcessError):  # macOS
        return subprocess.run(["sysctl", "-n", "kern.bootsessionuuid"], check=True,
                              capture_output=True, text=True).stdout.strip() or None
    return None


def _prefix(machine: str) -> str:
    return f"sds-server-{machine}-"


def _lock(file: int) -> bool:
    try:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return False
    return True


def _clear_ended(base: Path, machine: str) -> None:
    for folder in base.glob(f"{_prefix(machine)}*"):
        try:
            lock = os.open(folder / _MARKER, os.O_RDWR | os.O_NOFOLLOW)
        except OSError:  # not a server's, another user's, or gone since
            continue
        try:
            if _lock(lock):
                _log.info("removing the working files of a server that has ended: %s", folder)
                shutil.rmtree(folder, ignore_errors=True)
        finally:
            os.close(lock)
