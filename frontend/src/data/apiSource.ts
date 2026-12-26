// DataSource backed by a live session's HTTP API. The canvas reads only through the
// DataSource interface, so the same canvas can be pointed at a checkpoint instead.
import { useMemo } from 'react';
import { loadOmeZarrFromStore } from '@vivjs/loaders';
import FetchStore from '@zarrita/storage/fetch';
import { sanitizeSvg, type DataSource, type ImageLoader } from '@cirrobio/spatial-viewer';
import {
  fetchRasterFile, getElements, getFieldData, getFigureUrl, getImageInfo, getImageThumbnailUrl,
  getShapesGeoArrow, searchVarNames,
} from '../api';
import { CLIENT_ID } from '../lib/presence';

export function createApiSource(sessionId: string): DataSource {
  return {
    kind: 'live',
    id: sessionId,
    getFieldData: (fieldPath) => getFieldData(sessionId, fieldPath),
    getImageInfo: (element) => getImageInfo(sessionId, element),
    getShapesGeoArrow: (element, bbox, limit) =>
      getShapesGeoArrow(sessionId, element, bbox, limit),
    getElements: () => getElements(sessionId),
    searchVarNames: (query, limit) => searchVarNames(sessionId, query, limit),
    imageThumbnailUrl: (element, channels, maxPx) =>
      getImageThumbnailUrl(sessionId, element, channels, maxPx),

    async getPlotFigure(plotId, format): Promise<Blob | null> {
      // 404 is the ordinary answer for a plot with no figure (never drawn, or reloaded
      // from a checkpoint saved without them), so it isn't an error to report — hence a
      // bare fetch rather than `apiFetch`, which throws on any non-ok status. The client
      // id it would have attached still has to be here: every request carries it so the
      // backend can tell this browser from the session's other viewers (deps.bind_client_id).
      const res = await fetch(getFigureUrl(sessionId, plotId, format), {
        headers: { 'X-SDS-Client-Id': CLIENT_ID },
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`figure fetch failed: ${res.status} ${res.statusText}`);
      // A figure the session did not draw itself comes verbatim from the checkpoint it
      // loaded, so an SVG is cleaned for the same reason the checkpoint source cleans
      // one: the blob URL made from it is a same-origin document once opened in a tab.
      if (format !== 'svg') return res.blob();
      return new Blob([sanitizeSvg(await res.text())], { type: 'image/svg+xml' });
    },

    async openImageLoader(element): Promise<ImageLoader> {
      const info = await getImageInfo(sessionId, element);
      if (!info.raster_base_url || !info.zarr_group_path) {
        throw new Error(`image ${element} has no raster store to read`);
      }
      // zarrita's FetchStore does `new URL(root)`, which rejects a root-relative
      // path, so resolve against the current origin (the dev proxy and prod both
      // serve /api there).
      const url = new URL(`${info.raster_base_url}/${info.zarr_group_path}`, window.location.origin).href;
      const { data } = await loadOmeZarrFromStore(new FetchStore(url, { fetch: fetchRasterFile }));
      return data;
    },
  };
}

/** Live-session source for `sessionId`, memoized so the canvas hooks see a stable
 * reference across renders. */
export function useApiSource(sessionId: string | null): DataSource | null {
  return useMemo(() => (sessionId ? createApiSource(sessionId) : null), [sessionId]);
}
