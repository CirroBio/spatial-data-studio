import { decompress } from 'fzstd';

// zarrita (both its own copy and Viv's) reads zstd chunks with numcodecs/zstd, an
// Emscripten build whose bindings make functions with the `Function` constructor, which a
// page whose script rules forbid `eval` refuses, as the Cirro App Gallery's do. The builds
// that run there, <cirro-spatial-viewer> (vite.element.config.ts) and the web app's gallery
// build (cirro-studio/vite.config.ts), point that import here: the same codec interface,
// decoded by fzstd in plain JavaScript. Neither writes Zarr through zarrita, so there is no
// encoder.
export default class Zstd {
  static codecId = 'zstd';
  static fromConfig() {
    return new Zstd();
  }
  encode(): never {
    throw new Error('This build does not write zstd.');
  }
  // fzstd can answer with a view into a larger buffer, and zarrita's vlen-utf8 codec reads
  // `bytes.buffer` from its start, so the result gets a buffer of its own.
  decode(data: Uint8Array): Uint8Array {
    const out = decompress(data);
    return out.byteOffset === 0 && out.byteLength === out.buffer.byteLength ? out : out.slice();
  }
}
