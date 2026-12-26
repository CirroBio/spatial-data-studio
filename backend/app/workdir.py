"""Where a server keeps its working files: a folder of its own, and the clearing of those
left by servers that have ended."""
import contextlib
import fcntl
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from .config import config

_log = logging.getLogger(__name__)

# In every folder a server makes here, and locked while it runs. A folder without one is
# somebody else's, whatever its name.
_MARKER = ".spatial-data-studio-work"

# A server marks its folder as in use this often, and one not marked for this long is taken
# to have ended even where its lock can't be seen: 30 days, so that a laptop left asleep, or
# two machines' clocks that disagree, don't come near it.
_MARK_EVERY_S = 3600
_UNUSED_S = 30 * 24 * 3600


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
    a network drive) may not see the lock, so a folder's name says whose it is, and until it
    has gone unused for long only the same machine clears it. Where there is no telling, or
    no lock to be had, the folder keeps a name that no server clears."""
    configured = config.WORK_DIR
    base = configured if os.environ.get("SDS_WORK_DIR") else _cache_dir() or configured
    if not os.access(base, os.W_OK):  # a load says so when it needs it
        yield
        return
    machine = _machine()
    _clear_ended(base, machine)
    own = Path(tempfile.mkdtemp(prefix="sds-work-", dir=base))
    lock = os.open(own / _MARKER, os.O_CREAT | os.O_RDWR, 0o600)
    # Locked before it takes the name that other servers look for.
    if machine and _lock(lock):
        own = own.rename(base / f"{_prefix(machine)}{own.name.removeprefix('sds-work-')}")
    # The compute workers read the setting from the environment.
    before = os.environ.get("SDS_WORK_DIR")
    stopped = threading.Event()
    threading.Thread(target=_keep_marking, args=(own / _MARKER, stopped), daemon=True).start()
    config.WORK_DIR, os.environ["SDS_WORK_DIR"] = own, str(own)
    try:
        yield
    finally:
        stopped.set()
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


def _keep_marking(marker: Path, stopped: threading.Event) -> None:
    while not stopped.wait(_MARK_EVERY_S):
        with contextlib.suppress(OSError):
            os.utime(marker)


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


def _clear_ended(base: Path, machine: str | None) -> None:
    for folder in base.glob("sds-server-*"):
        try:
            lock = os.open(folder / _MARKER, os.O_RDWR | os.O_NOFOLLOW)
        except OSError:  # not a server's, another user's, or gone since
            continue
        try:
            ours = machine is not None and folder.name.startswith(_prefix(machine))
            unused = time.time() - os.fstat(lock).st_mtime > _UNUSED_S
            if (ours or unused) and _lock(lock):
                _log.info("removing the working files of a server that has ended: %s", folder)
                shutil.rmtree(folder, ignore_errors=True)
        finally:
            os.close(lock)
