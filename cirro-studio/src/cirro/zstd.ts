import { decompress } from 'fzstd';

// zarrita (both its own copy and Viv's) reads zstd chunks with numcodecs/zstd, an
// Emscripten build whose bindings make functions with the `Function` constructor, which the
// gallery's script rules refuse. The gallery build's vite.config.ts points that import here:
// the same codec interface, decoded by fzstd in plain JavaScript. The app only reads Zarr
// through zarrita, so there is no encoder.
export default class Zstd {
  static codecId = 'zstd';
  static fromConfig() {
    return new Zstd();
  }
  encode(): never {
    throw new Error('Spatial Data Studio does not write zstd.');
  }
  // fzstd can answer with a view into a larger buffer, and zarrita's vlen-utf8 codec reads
  // `bytes.buffer` from its start, so the result gets a buffer of its own.
  decode(data: Uint8Array): Uint8Array {
    const out = decompress(data);
    return out.byteOffset === 0 && out.byteLength === out.buffer.byteLength ? out : out.slice();
  }
}
