import { ZSTDDecoder } from 'zstddec';

// zarrita (both its own copy and Viv's) reads zstd chunks with numcodecs/zstd, an
// Emscripten build whose bindings make functions with the `Function` constructor, which a
// page whose script rules forbid `eval` refuses, as the Cirro App Gallery's do. The builds
// that run there, <cirro-spatial-viewer> (vite.element.config.ts) and the web app's gallery
// build (cirro-studio/vite.config.ts), point that import here: the same codec interface over
// zstddec, the C library compiled to WebAssembly without those bindings. Neither writes Zarr
// through zarrita, so there is no encoder.
const decoder = new ZSTDDecoder();

export default class Zstd {
  static codecId = 'zstd';
  static fromConfig() {
    return new Zstd();
  }
  encode(): never {
    throw new Error('This build does not write zstd.');
  }
  // zstddec doesn't check whether zstd reported an error: it answers a failed decode with
  // no bytes, or with its own memory. So it is told the size to expect, and its answer is
  // held to that.
  async decode(data: Uint8Array): Promise<Uint8Array> {
    const { size, exact } = contentSize(data);
    if (size === 0) return new Uint8Array(0);
    await decoder.init();
    const out = decoder.decode(data, size);
    if (exact ? out.length !== size : out.length === 0 || out.length > size) {
      throw new Error('zstd could not decode this data: it is corrupt.');
    }
    return out;
  }
}

const FRAME_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC = 0x184d2a50; // the low 4 bits are free
const MAX_BLOCK_BYTES = 128 * 1024;
const [RAW_BLOCK, RLE_BLOCK, COMPRESSED_BLOCK] = [0, 1, 2];

/** How many bytes `data`'s frames decode to, from their headers (RFC 8878, section 3). A
 * writer that streams leaves a frame's size out, and then `size` is only an upper bound. */
function contentSize(data: Uint8Array): { size: number; exact: boolean } {
  // Reading past the end of truncated data throws a RangeError.
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let size = 0;
  let exact = true;
  let at = 0;
  do {
    const magic = view.getUint32(at, true);
    at += 4;
    if ((magic & ~0xf) === SKIPPABLE_MAGIC) {
      at += 4 + view.getUint32(at, true);
      continue;
    }
    if (magic !== FRAME_MAGIC) throw new Error('This data is not zstd.');
    const descriptor = view.getUint8(at);
    const singleSegment = (descriptor & 0x20) !== 0;
    at += 1 + (singleSegment ? 0 : 1) + [0, 1, 2, 4][descriptor & 3];
    const sizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6];
    let declared: number | undefined;
    if (sizeBytes === 1) declared = view.getUint8(at);
    else if (sizeBytes === 2) declared = view.getUint16(at, true) + 256;
    else if (sizeBytes === 4) declared = view.getUint32(at, true);
    else if (sizeBytes === 8) declared = Number(view.getBigUint64(at, true));
    at += sizeBytes;
    let bound = 0;
    let last = false;
    while (!last) {
      const header = view.getUint16(at, true) | (view.getUint8(at + 2) << 16);
      last = (header & 1) !== 0;
      const type = (header >> 1) & 3;
      const blockSize = header >> 3;
      if (type > COMPRESSED_BLOCK) throw new Error('zstd could not decode this data: it is corrupt.');
      bound += type === RAW_BLOCK || type === RLE_BLOCK ? blockSize : MAX_BLOCK_BYTES;
      at += 3 + (type === RLE_BLOCK ? 1 : blockSize);
    }
    if (descriptor & 4) at += 4; // checksum
    size += declared ?? bound;
    exact &&= declared !== undefined || bound === 0;
  } while (at < data.length);
  if (at > data.length) throw new RangeError('This zstd data is cut short.');
  return { size, exact };
}
