// The most a single buffer may declare it decodes to, unless the caller sets maxBytes. A Zarr chunk
// is rarely more than a few tens of megabytes; this stops a hostile store asking for gigabytes.
export const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
