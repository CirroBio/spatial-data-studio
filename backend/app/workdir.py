"""A server's own folder under `SDS_WORK_DIR`, and the clearing of those left by servers
that have ended."""
import contextlib
import fcntl
import logging
import os
import shutil
import tempfile
from pathlib import Path

from .config import config

_log = logging.getLogger(__name__)

_PREFIX = "sds-server-"


@contextlib.contextmanager
def own_work_dir():
    """Keep the working set in a folder of this server's own while the body runs, and remove
    it after. A server that is killed can't, so each one first clears the folders of those
    that have ended: a folder is locked while its server runs, and the system drops the lock
    however that ends."""
    base = config.WORK_DIR
    if not os.access(base, os.W_OK):  # a load says so when it needs it
        yield
        return
    _clear_ended(base)
    # Locked before it takes the name that other servers look for.
    unlocked = Path(tempfile.mkdtemp(prefix=f".{_PREFIX}", dir=base))
    lock = os.open(unlocked, os.O_RDONLY)
    # Where the filesystem has no locks, no server gets one, so none clears this folder.
    with contextlib.suppress(OSError):
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    own = unlocked.rename(base / unlocked.name[1:])
    # The compute workers read the setting from the environment.
    before = os.environ.get("SDS_WORK_DIR")
    config.WORK_DIR, os.environ["SDS_WORK_DIR"] = own, str(own)
    try:
        yield
    finally:
        config.WORK_DIR = base
        if before is None:
            del os.environ["SDS_WORK_DIR"]
        else:
            os.environ["SDS_WORK_DIR"] = before
        shutil.rmtree(own, ignore_errors=True)
        os.close(lock)


def _clear_ended(base: Path) -> None:
    for folder in base.glob(f"{_PREFIX}*"):
        try:
            lock = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:  # another user's, or gone since
            continue
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:  # its server is running
            continue
        else:
            _log.info("removing the working files of a server that has ended: %s", folder)
            shutil.rmtree(folder, ignore_errors=True)
        finally:
            os.close(lock)
