"""Image info, thumbnails + raw raster zarr serving (client-side Viv compositing)."""
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request, Response

from .. import imaging
from ..config import config, within_dir
from ..deps import get_session, read_locked, render_image
from ..persistence.working_files import LostWorkingFiles, lost_message

router = APIRouter()


@router.get("/api/sessions/{sid}/image/{element}/info")
async def image_info(sid: str, element: str):
    sess = get_session(sid)

    def _info():
        table = sess.active_table() if sess.active_table_key else None
        # Base manifest (dims/levels/pixel_to_world/channels/contrast) from
        # imaging.image_info; only the session-specific fields below are added here.
        info = imaging.image_info(sess.sdata, element, table)
        # Client (Viv) compositing is possible when the feature is on AND we have an
        # on-disk store to serve for this element — normalize_rasters registers one for
        # every image, whether freshly rebuilt (non-canonical) or already tile-chunked
        # (canonical, e.g. reopened from a checkpoint: it points at sdata.path). Without
        # the store the raster_base_url would 404, so gate on it here. Channel count is
        # NOT gated: the frontend displays up to MAX_VISIBLE_CHANNELS of the image's
        # channels at once (the picker caps it), so an image with more channels still
        # composites client-side — the user just chooses which ones to show.
        has_store = element in sess.raster_stores
        client_compositing = bool(config.CLIENT_IMAGE_COMPOSITING and has_store)
        info["client_compositing"] = client_compositing
        info["raster_base_url"] = f"/api/sessions/{sid}/raster/{element}"
        info["zarr_group_path"] = f"images/{element}"
        return info

    try:
        return await read_locked(sess, _info)
    except KeyError as e:
        raise HTTPException(404, str(e))


@router.get("/api/sessions/{sid}/image/{element}/thumbnail")
async def image_thumbnail(sid: str, element: str, max_px: int = 2048, channels: str | None = None):
    sess = get_session(sid)
    channel_colors = imaging.parse_channel_colors(channels)

    def _render():
        return imaging.thumbnail_image(sess.sdata, element, max_px, channel_colors)

    try:
        image = await render_image(sess, _render)
    except KeyError as e:
        raise HTTPException(404, str(e))
    return Response(content=image, media_type=imaging.TILE_IMAGE_MEDIA_TYPE,
                    headers={"Cache-Control": "public, max-age=3600"})


# Serves the session's on-disk normalized raster zarr store so the browser (zarrita
# FetchStore rooted at .../raster/{element}) can read raw per-channel chunks and
# composite on the GPU — the only canvas image path (no server-composited fallback).
# See image_info's client_compositing field.
def _raster_file(store_dir: str, rel: str) -> Path | None:
    """Resolve zarr key `rel` under `store_dir`, or None if it escapes the store
    (absolute, backslash, or `..`) — containment via the shared config.within_dir
    guard. The store dir is under DATA_DIR but this bounds reads to the one
    element's store."""
    if rel.startswith("/") or "\\" in rel or ".." in rel.split("/"):
        return None
    root = Path(store_dir).resolve()
    target = (root / rel).resolve()
    if not within_dir(target, root):
        return None
    return target


def _requested_range(range_header: str | None, total: int) -> tuple[int, int] | None:
    """The first and last byte of a file of `total` bytes a Range header asks for, or
    None for the whole file: no header, or an unparseable one ("bytes=abc-", "bytes=-"),
    which RFC 9110 says to ignore. A range starting past the end, or ending before it
    starts, comes back as it is for the caller to refuse."""
    if not (range_header and range_header.startswith("bytes=")):
        return None
    start_s, _, end_s = range_header[len("bytes="):].split(",")[0].strip().partition("-")
    try:
        if start_s == "":  # suffix range: last N bytes
            return max(0, total - int(end_s)), total - 1
        return int(start_s), min(int(end_s), total - 1) if end_s else total - 1
    except ValueError:
        return None


@router.api_route("/api/sessions/{sid}/raster/{element}/{path:path}", methods=["GET", "HEAD"])
async def raster_store(sid: str, element: str, path: str, request: Request):
    sess = get_session(sid)
    is_head = request.method == "HEAD"

    def _serve() -> Response | None:
        # Resolve AND read while holding the read lock (via read_locked): object-adoption
        # (session.py::_run_call), perform_subset, and close() all rmtree/replace the
        # raster cache dir under the write lock, so reading the bytes into memory here
        # (rather than streaming a FileResponse lazily after the handler returns) is what
        # guarantees the store can't be deleted mid-read. The store is sharded
        # (persistence/store.py), so its files run to ~100 MB and only the bytes asked
        # for are read. An image left in another layout (a store already tile-chunked
        # when it was opened) is one chunk per file, requested whole and cached.
        store_dir = sess.raster_stores.get(element)
        target = store_dir and _raster_file(store_dir, path)
        if not target:
            return None
        # A missing chunk file is a zarr empty/fill chunk: 404 is correct (zarrita reads
        # it as the array's fill value). One that was there when the image was opened is
        # lost, and any other status has zarrita report it instead.
        if not target.is_file():
            if sess.lost_raster_file(element, path):
                raise LostWorkingFiles(lost_message(element))
            return None
        media = "application/json" if target.name.endswith(".json") else "application/octet-stream"
        # A weak validator from the backing file's current mtime/size (not a
        # session-lifetime assumption), so a swapped store's new file gets a new ETag.
        st = target.stat()
        headers = {"Accept-Ranges": "bytes", "Cache-Control": "no-cache",
                   "ETag": f'W/"{st.st_mtime_ns:x}-{st.st_size:x}"'}
        if request.headers.get("if-none-match") == headers["ETag"]:
            return Response(status_code=304, headers=headers)
        span = _requested_range(request.headers.get("range"), st.st_size)
        if span is None:
            data = b""
            if not is_head:
                data = imaging.raster_chunk_get(sess.sdata, element, path)
                if data is None:
                    data = target.read_bytes()
                    imaging.raster_chunk_put(sess.sdata, element, path, data)
            return Response(content=data, media_type=media,
                            headers={**headers, "Content-Length": str(st.st_size)})
        start, end = span
        if start > end or start >= st.st_size:
            return Response(status_code=416,
                            headers={**headers, "Content-Range": f"bytes */{st.st_size}"})
        data = b""
        if not is_head:
            with open(target, "rb") as f:
                f.seek(start)
                data = f.read(end - start + 1)
        return Response(content=data, status_code=206, media_type=media, headers={
            **headers, "Content-Range": f"bytes {start}-{end}/{st.st_size}",
            "Content-Length": str(end - start + 1)})

    response = await read_locked(sess, _serve)
    if response is None:
        raise HTTPException(404, "not found")
    return response
