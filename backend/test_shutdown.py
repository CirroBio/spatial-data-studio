"""Stopping the server (app/shutdown.py), against real uvicorn processes: each check
starts one, holds the event stream an open page holds, and sends SIGTERM.

Run from backend/:  PYTHONPATH=. python test_shutdown.py
Needs no dataset: it writes a small one to a temp dir.
"""
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor

import httpx

PROMPT_S = 5          # the most an exit may take with no save to finish
SAVE_HELD_S = 2       # how long after SIGTERM a held save starts writing
STUCK_S = 60


def serve(port: int, slow_job: str) -> None:
    """The server under test. With `slow_job` "save", a save starts writing only once the
    server has been told to stop, so the whole write falls inside the shutdown; with
    "compute", a compute runs far longer than an exit may take."""
    import uvicorn

    from app import shutdown
    from app.sessions import session

    write_checkpoint, execute = session.Session._write_checkpoint, session.ADAPTER.execute

    def held_write(*args, **kwargs):
        while not shutdown.running_server().should_exit:
            time.sleep(0.05)
        time.sleep(SAVE_HELD_S)
        return write_checkpoint(*args, **kwargs)

    def endless_compute(descriptor, sess):
        if sess.sdata is not None:  # not the read that opens the session
            time.sleep(STUCK_S)
        return execute(descriptor, sess)

    if slow_job == "save":
        session.Session._write_checkpoint = held_write
    elif slow_job == "compute":
        session.ADAPTER.execute = endless_compute
    uvicorn.run("app.main:app", host="127.0.0.1", port=port, access_log=False)


class Server:
    def __init__(self, data_dir: str, slow_job: str = "", port: int | None = None):
        if port is None:
            with socket.socket() as s:
                s.bind(("127.0.0.1", 0))
                port = s.getsockname()[1]
        self.port = port
        self.log = tempfile.TemporaryFile("w+")
        self.process = subprocess.Popen(
            [sys.executable, __file__, "--serve", str(port), slow_job],
            stdout=self.log, stderr=subprocess.STDOUT,
            env={**os.environ, "SDS_DATA_DIR": data_dir, "SDS_WORK_DIR": data_dir + "-work"})
        self.http = httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=30)
        self.wait_for(self._ready, "the server to start")

    def __enter__(self):
        return self

    def __exit__(self, exc_type, *_):
        self.http.close()
        self.process.kill()
        self.process.wait()
        if exc_type:
            self.log.seek(0)
            print(self.log.read()[-4000:])

    def _ready(self) -> bool:
        try:
            return self.http.get("/api/readyz").status_code == 200
        except httpx.TransportError:
            return False

    def wait_for(self, condition, what: str) -> None:
        deadline = time.monotonic() + STUCK_S
        while not condition():
            assert self.process.poll() is None, f"the server exited while waiting for {what}"
            assert time.monotonic() < deadline, f"timed out waiting for {what}"
            time.sleep(0.1)

    def open_session(self, source: dict) -> str:
        r = self.http.post("/api/sessions", json={"source": source})
        assert r.status_code == 200, r.text
        sid = r.json()["id"]

        def opened():
            status = self.http.get(f"/api/sessions/{sid}").json()["summary"]["status"]
            assert status != "errored", f"{source} did not open"
            return status == "ready"
        self.wait_for(opened, "the session to open")
        return sid

    def start_job(self, sid: str, route: str, body: dict) -> dict:
        r = self.http.post(f"/api/sessions/{sid}/{route}", json=body)
        assert r.status_code == 200, r.text
        job = r.json()
        self.wait_for(lambda: self.http.get(f"/api/sessions/{sid}/jobs/{job['job_id']}")
                      .json()["status"] == "running", "the job to start")
        return job

    def stop(self) -> float:
        """Send SIGTERM and return the seconds the process took to exit."""
        started = time.monotonic()
        self.process.send_signal(signal.SIGTERM)
        self.process.wait(STUCK_S / 2)
        return time.monotonic() - started


class Page:
    """An open page's event stream, read until the server ends it."""

    def __init__(self, server: Server, last_event_id: str | None = None):
        self.events: list[tuple[str, dict]] = []
        self.last_event_id = last_event_id
        self.ended_cleanly = False
        self._url = f"http://127.0.0.1:{server.port}/api/events"
        self._thread = threading.Thread(target=self._read, daemon=True)
        self._thread.start()
        server.wait_for(lambda: self.events, "the first event")

    def _read(self):
        headers = {"Last-Event-ID": self.last_event_id} if self.last_event_id else {}
        event = None
        with httpx.stream("GET", self._url, headers=headers, timeout=STUCK_S) as r:
            for line in r.iter_lines():
                field, _, value = line.partition(": ")
                if field == "id":
                    self.last_event_id = value
                elif field == "event":
                    event = value
                elif field == "data":
                    self.events.append((event, json.loads(value)))
        self.ended_cleanly = True

    def join(self):
        self._thread.join(PROMPT_S)
        assert self.ended_cleanly, "the event stream was cut off, not ended"


def write_dataset(path: str) -> None:
    import anndata as ad
    import numpy as np
    import spatialdata as sd
    from spatialdata.models import TableModel
    rng = np.random.default_rng(0)
    cells = ad.AnnData(rng.poisson(2, (200, 30)).astype("float32"))
    cells.obsm["spatial"] = rng.uniform(0, 100, (200, 2))
    sd.SpatialData(tables={"cells": TableModel.parse(cells)}).write(path)


def read_dataset(data_dir: str) -> dict:
    return {"kind": "read", "namespace": "io", "function": "read_zarr",
            "params": {"store": os.path.join(data_dir, "cells.zarr")}}


def check_idle_exit(data_dir: str) -> None:
    with Server(data_dir) as server:
        page = Page(server)
        server.open_session(read_dataset(data_dir))
        # An assistant's client may hold a stream of its own, which the MCP library ends.
        with httpx.stream("GET", f"http://127.0.0.1:{server.port}/api/mcp",
                          headers={"Accept": "text/event-stream"}, timeout=STUCK_S) as mcp:
            assert mcp.status_code == 200, mcp.status_code
            took = server.stop()
        assert took < PROMPT_S, f"with a page open and nothing running, exiting took {took:.1f}s"
        page.join()
    print(f"[ok] a page open, nothing running: exited in {took:.1f}s")


def check_compute_is_abandoned(data_dir: str) -> None:
    with Server(data_dir, slow_job="compute") as server:
        page = Page(server)
        sid = server.open_session(read_dataset(data_dir))
        server.start_job(sid, "jobs", {"namespace": "sc.pp", "function": "log1p", "params": {}})
        took = server.stop()
        assert took < PROMPT_S, f"with a compute running, exiting took {took:.1f}s"
        page.join()
    print(f"[ok] a page open, a compute running: exited in {took:.1f}s")


def check_save_finishes(data_dir: str, page_open: bool) -> None:
    label = "a page open" if page_open else "no page open"
    with Server(data_dir, slow_job="save") as server:
        page = Page(server) if page_open else None
        sid = server.open_session(read_dataset(data_dir))
        job = server.start_job(sid, "save", {"prefix": "saved"})
        before = set(os.listdir(data_dir))
        took = server.stop()
        assert took >= SAVE_HELD_S, f"{label}: exited in {took:.1f}s, before the save was written"
        saved = [f for f in set(os.listdir(data_dir)) - before if f.startswith("saved")]
        assert len(saved) == 1 and saved[0].endswith(".sdata.zarr.zip"), \
            f"{label}: expected one finished checkpoint, found {saved}"
        if page:
            page.join()
            assert any(e == "job.completed" and d["job_id"] == job["job_id"]
                       for e, d in page.events), "the page was not told that its save completed"
    print(f"[ok] {label}, a save running: exited in {took:.1f}s, after writing {saved[0]}")

    with Server(data_dir, port=server.port) as restarted:
        if page:
            Page(restarted, last_event_id=page.last_event_id)
        restarted.open_session({"kind": "load", "path": os.path.join(data_dir, saved[0])})
    print(f"[ok] {label}: {saved[0]} opens after a restart"
          + (", and the page's stream reconnects" if page else ""))


def main() -> int:
    checks = [(check_idle_exit,), (check_compute_is_abandoned,),
              (check_save_finishes, True), (check_save_finishes, False)]
    failed = 0
    with tempfile.TemporaryDirectory() as tmp:
        source = os.path.join(tmp, "cells.zarr")
        write_dataset(source)

        def run(i, check, *args):
            data_dir = os.path.join(tmp, f"data-{i}")
            os.makedirs(data_dir + "-work")
            shutil.copytree(source, os.path.join(data_dir, "cells.zarr"))
            check(data_dir, *args)

        with ThreadPoolExecutor(2) as pool:
            for future in [pool.submit(run, i, *check) for i, check in enumerate(checks)]:
                try:
                    future.result()
                except Exception:
                    traceback.print_exc()
                    failed += 1
    print("SHUTDOWN CHECKS " + (f"FAILED ({failed})" if failed else "PASSED"))
    return 1 if failed else 0


if __name__ == "__main__":
    if sys.argv[1:2] == ["--serve"]:
        serve(int(sys.argv[2]), sys.argv[3])
    else:
        sys.exit(main())
