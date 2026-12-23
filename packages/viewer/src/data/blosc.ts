import { decodeBloscLz } from './blosclz';
import { decodeLz4Block } from './lz4';
import Zstd from './zstd';

// numcodecs' blosc and lz4 call the `Function` constructor, as its zstd does (zstd.ts), so the
// same builds point those imports here and at lz4.ts: decoders written from the formats'
// descriptions, for Blosc README_CHUNK_FORMAT and README_HEADER in the c-blosc repository.
//
// A Blosc 1 frame is a 16-byte header, then (unless the data was stored as it is) one 32-bit
// start offset per block, then the blocks. Each block is one stream, or typesize streams when
// the block was split by byte, and each stream is a 32-bit length and that many bytes:
// compressed, or stored as they are when the length equals the stream's size. Blocks are
// shuffled before they are split.

const HEADER_BYTES = 16;
const FORMAT_VERSION = 2;
const FLAG_SHUFFLE = 0x01;
const FLAG_STORED = 0x02;
const FLAG_BITSHUFFLE = 0x04;
const FLAG_RESERVED = 0x08;
const FLAG_DONT_SPLIT = 0x10;
const COMPRESSORS = ['blosclz', 'lz4', 'snappy', 'zlib', 'zstd'] as const;
// A block is split into typesize streams only when the header allows it and these hold, as
// Blosc 1 decides it; frames written before the header had its flag rely on them alone.
const MAX_SPLITS = 16;
const MIN_STREAM_ELEMENTS = 128;

export default class Blosc {
  static codecId = 'blosc';
  // The configuration only matters for encoding: a frame's header says how it was made.
  static fromConfig() {
    return new Blosc();
  }
  encode(): never {
    throw new Error('This build does not write Blosc.');
  }
  async decode(data: Uint8Array): Promise<Uint8Array> {
    if (data.length < HEADER_BYTES) throw new Error(`Blosc: ${data.length} bytes is shorter than a header.`);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const [version, , flags, typesize] = data;
    const size = view.getUint32(4, true);
    const blockSize = view.getUint32(8, true);
    const frameBytes = view.getUint32(12, true);
    const compressor = COMPRESSORS[flags >> 5];
    if (version !== FORMAT_VERSION) throw new Error(`Blosc: format version ${version} is not supported.`);
    if (flags & FLAG_RESERVED) throw new Error('Blosc: the header sets a reserved flag.');
    if (flags & FLAG_SHUFFLE && flags & FLAG_BITSHUFFLE) throw new Error('Blosc: the header asks for both shuffles.');
    if (typesize === 0) throw new Error('Blosc: the typesize is 0.');
    if (frameBytes !== data.length) throw new Error(`Blosc: the header says ${frameBytes} bytes, but there are ${data.length}.`);
    if (flags & FLAG_STORED) {
      if (data.length !== HEADER_BYTES + size) throw new Error('Blosc: a stored frame is not the size it declares.');
      return data.slice(HEADER_BYTES);
    }
    if (compressor === undefined || compressor === 'snappy') {
      throw new Error(`Blosc: the ${compressor ?? 'unknown'} compressor is not supported.`);
    }
    if (size === 0) return new Uint8Array(0);
    if (blockSize === 0 || blockSize > size) throw new Error(`Blosc: a block size of ${blockSize} doesn't fit ${size} bytes.`);
    const blocks = Math.ceil(size / blockSize);
    const dataStart = HEADER_BYTES + 4 * blocks;
    if (dataStart > data.length) throw new Error('Blosc: the frame ends inside its block offsets.');

    const split = !(flags & FLAG_DONT_SPLIT) && typesize <= MAX_SPLITS
      && Math.floor(blockSize / typesize) >= MIN_STREAM_ELEMENTS;
    const undoShuffle = flags & FLAG_SHUFFLE ? unshuffle : flags & FLAG_BITSHUFFLE ? bitUnshuffle : undefined;
    const out = new Uint8Array(size);
    const scratch = undoShuffle && new Uint8Array(blockSize);
    for (let block = 0; block < blocks; block++) {
      const target = out.subarray(block * blockSize, (block + 1) * blockSize);
      const shuffled = scratch ? scratch.subarray(0, target.length) : target;
      // A short last block is never split.
      const streams = split && target.length === blockSize ? typesize : 1;
      if (target.length % streams !== 0) throw new Error(`Blosc: block ${block} doesn't split into ${streams} streams.`);
      const streamSize = target.length / streams;
      let at = view.getUint32(HEADER_BYTES + 4 * block, true);
      for (let stream = 0; stream < streams; stream++) {
        if (at < dataStart || data.length - at < 4) throw new Error(`Blosc: block ${block} starts outside the frame.`);
        const length = view.getUint32(at, true);
        at += 4;
        if (length === 0 || length > data.length - at) throw new Error(`Blosc: block ${block} runs past the end of the frame.`);
        const src = data.subarray(at, at + length);
        const dst = shuffled.subarray(stream * streamSize, (stream + 1) * streamSize);
        if (length === streamSize) dst.set(src);
        else if (compressor === 'blosclz') decodeBloscLz(src, dst);
        else if (compressor === 'lz4') decodeLz4Block(src, dst);
        else if (compressor === 'zlib') await inflate(src, dst);
        else fill(dst, await Zstd.fromConfig().decode(src));
        at += length;
      }
      undoShuffle?.(shuffled, target, typesize);
    }
    return out;
  }
}

function fill(dst: Uint8Array, bytes: Uint8Array) {
  if (bytes.length !== dst.length) throw new Error(`Blosc: a stream decoded to ${bytes.length} bytes, not the declared ${dst.length}.`);
  dst.set(bytes);
}

/** Inflates a zlib stream into `dst`, which it must fill exactly, stopping as soon as it would
 * make more. */
async function inflate(src: Uint8Array, dst: Uint8Array) {
  const reader = new Blob([src as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  let written = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.length > dst.length - written) {
      await reader.cancel();
      throw new Error('Blosc: a zlib stream inflates past the declared size.');
    }
    dst.set(value, written);
    written += value.length;
  }
  if (written !== dst.length) throw new Error(`Blosc: a zlib stream inflated to ${written} bytes, not the declared ${dst.length}.`);
}

// Blosc's two filters, undone for one block of elements of `typesize` bytes. Both leave the
// bytes past the last whole element where they are.

/** Byte shuffle stores the first byte of every element, then the second byte of every element,
 * and so on. */
function unshuffle(src: Uint8Array, dst: Uint8Array, typesize: number) {
  const count = Math.floor(src.length / typesize);
  for (let byte = 0; byte < typesize; byte++) {
    const row = byte * count;
    for (let i = 0; i < count; i++) dst[i * typesize + byte] = src[row + i];
  }
  dst.set(src.subarray(count * typesize), count * typesize);
}

/** Bit shuffle stores bit 0 of byte 0 of every element, then bit 1 of byte 0, and so on through
 * every bit of every byte: one row of count bits for each, packed eight elements to a byte,
 * lowest bit first. Blosc 1 bit-shuffles a block only when it holds a multiple of 8 elements,
 * and leaves any other block as it is. */
function bitUnshuffle(src: Uint8Array, dst: Uint8Array, typesize: number) {
  const count = Math.floor(src.length / typesize);
  if (count % 8 !== 0) {
    dst.set(src);
    return;
  }
  const rowBytes = count / 8;
  for (let byte = 0; byte < typesize; byte++) {
    for (let bit = 0; bit < 8; bit++) {
      const row = (byte * 8 + bit) * rowBytes;
      for (let i = 0; i < count; i++) {
        if ((src[row + (i >> 3)] >> (i & 7)) & 1) dst[i * typesize + byte] |= 1 << bit;
      }
    }
  }
  dst.set(src.subarray(count * typesize), count * typesize);
}
