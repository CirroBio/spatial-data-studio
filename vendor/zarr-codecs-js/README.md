# @cirrobio/zarr-codecs-js

Blosc and LZ4 decoders for Zarr, in plain JavaScript. It is for pages whose script rules refuse WebAssembly, `eval` and the `Function` constructor, such as apps in the Cirro App Gallery. numcodecs' Emscripten codecs can't run there, so a Zarr store compressed with Blosc (zarr-python's Zarr v2 default) or LZ4 fails to load.

It only decodes. It has one dependency, fzstd 0.1.1, for zstd inside Blosc.

## Using it with zarrita

An app copies this folder into its own `vendor/` with `tools/vendor-packages.mjs` (see this repository's README) and depends on the copy:

```json
"@cirrobio/zarr-codecs-js": "file:vendor/zarr-codecs-js"
```

Then do one of two things:
- **Register the codecs** in zarrita's registry before opening a store:

  ```js
  import * as zarr from "zarrita";
  import { Blosc, LZ4 } from "@cirrobio/zarr-codecs-js";

  for (const key of ["blosc", "numcodecs.blosc"]) zarr.registry.set(key, async () => Blosc);
  for (const key of ["lz4", "numcodecs.lz4"]) zarr.registry.set(key, async () => LZ4);
  ```

- **Alias numcodecs' modules** in the bundler, as apps already do for zstd. This also covers copies of zarrita that the app doesn't import itself, such as Viv's:

  ```js
  resolve: {
    alias: {
      "numcodecs/blosc": "@cirrobio/zarr-codecs-js/blosc",
      "numcodecs/lz4": "@cirrobio/zarr-codecs-js/lz4",
    },
  },
  ```

`@cirrobio/zarr-codecs-js/blosc` and `/lz4` each default-export a class shaped like numcodecs' codecs: `codecId`, `fromConfig()`, and `decode(bytes)`. Their `encode` throws.

The functions are exported too:
- `decodeBlosc(bytes, { maxBytes })` returns a promise;
- `decodeLZ4(bytes, { maxBytes })` reads numcodecs' `lz4` codec format;
- `readBloscHeader(bytes)` and `decodeLZ4Block(...)` are the lower-level pieces.

## What it decodes

**Blosc 1 frames** (format version 2):
- The internal codecs blosclz, lz4 and lz4hc, zlib, and zstd.
- Byte shuffle, bit shuffle and no shuffle.
- Split and unsplit blocks. A block is split into one stream per byte of the type, as c-blosc does, only when the frame allows it, the typesize is at most 16, the block holds at least 128 elements and it isn't the short last block.
- Frames stored as they are (memcpyed). Blosc writes these for buffers under 128 bytes, at `clevel=0`, and when compressing doesn't help.

It refuses the following, each with an error that says why:
- other format versions, including Blosc 2;
- the snappy codec, and unknown codec codes;
- a frame that sets both shuffles, or the reserved flag bit.

**numcodecs' `lz4` codec:** a 4-byte little-endian decoded size, then one LZ4 block.

## Limits on hostile input

- A buffer may declare at most `DEFAULT_MAX_BYTES` (128 MiB) unless the caller passes `maxBytes`. The decoder checks this, and every block offset, before allocating.
- Every stream must decode to exactly the size its header gives. A stream that would write past that size stops as soon as it would.
- zlib input goes to `DecompressionStream` in 16 KB slices, read as it inflates, so a stream that inflates far past its size is stopped early.
- A zstd stream must be one frame with no dictionary, a window it needs, and a content size, if it gives one, equal to the declared size. fzstd sizes its output from that content size, so the decoder replaces the frame header with one that gives none, and counts what each block really makes.
- Offsets, lengths and matches outside the input or the output are refused.

Blosc has no checksum. A damaged frame that still parses decodes to the wrong bytes, at the declared size.

## Tests

The tests and fixtures are in `test/zarr-codecs-js` at the top of this repository, so an app that vendors this folder doesn't copy them:

```bash
cd test/zarr-codecs-js
npm ci
npm test
```

- `fixtures/` holds Blosc frames and LZ4 buffers made by Python numcodecs, and a Zarr v2 store made by zarr-python. Each is checked in with its sha256 and the sha256 of what numcodecs decodes it to.
- The fixtures cover every shuffle × codec × typesize (1, 2, 3, 4, 8 and 16), and also:
  - several blocks with a short last block;
  - typesizes 7, 32 and 255;
  - frames from Blosc versions that don't set the flag allowing a split;
  - buffers under the minimum size, with `clevel=0`, and incompressible ones;
  - LZ4 runs longer than 15 + 255.
- `uv run fixtures/generate.py`, run from that folder, makes them again, with the versions pinned at its top.
- Other tests cover:
  - damaged, truncated and oversized input, zstd frames whose header claims the wrong size, and the memory a zlib bomb takes;
  - a scan of the source and of fzstd for `eval`, `Function`, WebAssembly and workers;
  - zarrita reading the Zarr v2 store with these codecs registered.

## Credits

The decoders were written from the formats' descriptions, not ported from their C sources:
- [LZ4 block format](https://github.com/lz4/lz4/blob/dev/doc/lz4_Block_format.md), by Yann Collet.
- [Blosc 1 chunk format](https://github.com/Blosc/c-blosc/blob/main/README_CHUNK_FORMAT.rst) and header, by the Blosc development team.
- BloscLZ, Blosc's variant of [FastLZ](https://github.com/ariya/FastLZ) level 1 by Ariya Hidayat.
- The zstd frame header from [RFC 8878](https://www.rfc-editor.org/rfc/rfc8878).

zstd itself is decoded by [fzstd](https://github.com/101arrowz/fzstd) (MIT), and zlib by the platform's `DecompressionStream`.

## Licence

None: see `LICENSE`. fzstd, its dependency, is MIT.
