"""Stopping the server promptly without losing a save.

Told to stop, uvicorn waits for every open response, runs the lifespan's shutdown, and
then re-raises the signal, which ends the process whatever its threads are doing. An
event stream never finishes by itself, so left alone that first wait has no end; and a
save runs on a session's worker thread, which neither wait covers.

So saves are waited for twice. `end_streams_on_exit` waits before it ends the event
streams, so an open page still hears that its save completed. The lifespan's shutdown
waits again, for a save that a request queued after that. Nothing else is waited for: a
running compute ends with the process, as its result was only ever in memory.
"""
import asyncio
import logging
import signal

import uvicorn

from . import deps
from .transport.sse import BUS

_log = logging.getLogger(__name__)

_POLL_S = 0.1


def running_server() -> uvicorn.Server | None:
    """The uvicorn server this process runs, or None under a test client. uvicorn tells
    an app nothing until the last response has ended, but its signal handler is a method
    of the server, whose `should_exit` is set as the signal arrives."""
    server = getattr(signal.getsignal(signal.SIGTERM), "__self__", None)
    return server if isinstance(server, uvicorn.Server) else None


async def end_streams_on_exit(server: uvicorn.Server) -> None:
    while not server.should_exit:
        await asyncio.sleep(_POLL_S)
    if deps.get_manager().save_pending():
        _log.info("finishing the saves in progress before exiting")
    await finish_saves(server)
    BUS.close()


async def finish_saves(server: uvicorn.Server | None) -> None:
    """Return once no session has a save queued or running, or at once if a second Ctrl-C
    asks the server to quit regardless."""
    while deps.get_manager().save_pending() and not (server and server.force_exit):
        await asyncio.sleep(_POLL_S)
