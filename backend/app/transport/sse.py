"""Single multiplexed SSE stream (DESIGN §14.2). One async broadcast bus;
every client subscribes once and filters by `session_id`. Monotonic event ids
support `Last-Event-ID` resume.
"""
import asyncio
import json
from collections import deque

# Sentinel that ends a subscriber's stream, so the browser's EventSource reconnects with
# Last-Event-ID: enqueued to one that has fallen too far behind, and to all by `close`.
_CLOSE = object()

# When idle the stream sends nothing, so a reverse proxy or cloud load balancer
# (e.g. an AWS ALB, default 60 s idle timeout) silently drops the connection and
# the browser's EventSource stops receiving updates until a reload. Emit an SSE
# comment line (ignored by the EventSource parser) on this cadence so an idle
# stream keeps flowing bytes and stays well under such timeouts; it also lets the
# endpoint notice a disconnected client promptly and reap it.
_HEARTBEAT_SECONDS = 15


class EventBus:
    def __init__(self, ring_size: int = 2048):
        self._subscribers: set[asyncio.Queue] = set()
        self._counter = 0
        self._ring: deque = deque(maxlen=ring_size)  # (id, type, data) for resume
        self._loop: asyncio.AbstractEventLoop | None = None
        self.closed = False

    def bind_loop(self, loop):
        self._loop = loop

    def publish(self, event_type: str, data: dict):
        """Thread-safe publish — worker threads call this; marshals onto the loop."""
        if self._loop is None:
            return
        self._loop.call_soon_threadsafe(self._publish_inloop, event_type, data)

    def _publish_inloop(self, event_type: str, data: dict):
        self._counter += 1
        item = (self._counter, event_type, data)
        self._ring.append(item)
        for q in list(self._subscribers):
            try:
                q.put_nowait(item)
            except asyncio.QueueFull:
                # A subscriber that can't keep up: drop it and end its stream rather
                # than silently discarding events (which would leave its UI diverged
                # with no recovery signal). It reconnects and replays from the ring.
                self._end_stream(q)

    def _end_stream(self, q: asyncio.Queue):
        self._subscribers.discard(q)
        if q.full():
            q.get_nowait()  # free a slot for the sentinel
        q.put_nowait(_CLOSE)

    def close(self):
        """End every stream, and any opened from now on, as the server is about to exit
        (shutdown.py). Marshalled like `publish`, so events published before it are
        delivered first."""
        self._loop.call_soon_threadsafe(self._close_inloop)

    def _close_inloop(self):
        self.closed = True
        for q in list(self._subscribers):
            self._end_stream(q)

    def events_since(self, after: int | None) -> tuple[int, list[dict]]:
        """Snapshot of the ring for the polling fallback (`GET /api/events/poll`),
        used where a fronting proxy rejects the SSE `text/event-stream` stream. Runs
        on the event loop thread alongside `_publish_inloop`, so it needs no lock and
        never touches a session lock. `after is None` establishes a baseline cursor
        (current head id, no replay); otherwise returns events newer than `after`."""
        head = self._counter
        if after is None:
            return head, []
        events = [{"id": i, "event": t, "data": d}
                  for (i, t, d) in list(self._ring) if i > after]
        return head, events

    async def subscribe(self, last_event_id: int | None = None):
        if self.closed:
            return
        q: asyncio.Queue = asyncio.Queue(maxsize=1024)
        self._subscribers.add(q)
        try:
            if last_event_id is not None:
                for item in list(self._ring):
                    if item[0] > last_event_id:
                        yield self._format(*item)
            while True:
                try:
                    item = await asyncio.wait_for(q.get(), _HEARTBEAT_SECONDS)
                except asyncio.TimeoutError:
                    yield b": keepalive\n\n"
                    continue
                if item is _CLOSE:
                    return
                yield self._format(*item)
        finally:
            self._subscribers.discard(q)

    @staticmethod
    def _format(event_id: int, event_type: str, data: dict) -> bytes:
        return (f"id: {event_id}\nevent: {event_type}\n"
                f"data: {json.dumps(data)}\n\n").encode()


BUS = EventBus()
