// Blosc 1 frames, from the format's description (README_CHUNK_FORMAT and README_HEADER in the
// c-blosc repository).
//
// A frame is a 16-byte header, then (unless the data was stored as it is) one 32-bit start offset
// per block, then the blocks. Each block is one stream, or typesize streams when the block was
// split by byte, and each stream is a 32-bit length and that many bytes: compressed, or stored as
// they are when the length equals the stream's size. Blocks are shuffled before they are split.

import { decodeBloscLZ } from "./blosclz.js";
import { DEFAULT_MAX_BYTES } from "./limits.js";
import { decodeLZ4Block } from "./lz4.js";
import { bitunshuffle, unshuffle } from "./shuffle.js";
import { inflateZlib } from "./zlib.js";
import { decodeZstd } from "./zstd.js";

const HEADER_BYTES = 16;
const FORMAT_VERSION = 2;
const FLAG_SHUFFLE = 0x01;
const FLAG_MEMCPYED = 0x02;
const FLAG_BITSHUFFLE = 0x04;
const FLAG_RESERVED = 0x08;
const FLAG_DONT_SPLIT = 0x10;
const COMPRESSORS = ["blosclz", "lz4", "snappy", "zlib", "zstd"];
// A block is split into typesize streams only when the header allows it and these hold, as Blosc
// 1 decides it; frames written before the header had its flag rely on them alone.
const MAX_SPLITS = 16;
const MIN_STREAM_ELEMENTS = 128;

// Decodes one stream src[start, end) into dst[at, at + size).
async function decodeStream(compressor, src, start, end, dst, at, size) {
  if (compressor === "blosclz") decodeBloscLZ(src, start, end, dst, at, at + size);
  else if (compressor === "lz4") decodeLZ4Block(src, start, end, dst, at, at + size);
  else if (compressor === "zlib") dst.set(await inflateZlib(src.subarray(start, end), size), at);
  else dst.set(decodeZstd(src.subarray(start, end), size), at);
}

const readUint32 = (bytes, at) => (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;

// The header's fields, checked. Throws on anything this decoder doesn't read.
export function readBloscHeader(bytes, maxBytes = DEFAULT_MAX_BYTES) {
  if (bytes.length < HEADER_BYTES) throw new Error(`Blosc: ${bytes.length} bytes is shorter than a header`);
  const version = bytes[0];
  const flags = bytes[2];
  const typesize = bytes[3];
  const nbytes = readUint32(bytes, 4);
  const blocksize = readUint32(bytes, 8);
  const cbytes = readUint32(bytes, 12);
  if (version !== FORMAT_VERSION) throw new Error(`Blosc: format version ${version} is not supported, only ${FORMAT_VERSION} (Blosc 1)`);
  if (flags & FLAG_RESERVED) throw new Error(`Blosc: flags 0x${flags.toString(16)} set the reserved bit`);
  if ((flags & FLAG_SHUFFLE) && (flags & FLAG_BITSHUFFLE)) throw new Error(`Blosc: flags 0x${flags.toString(16)} ask for both shuffles`);
  const compressor = COMPRESSORS[flags >> 5];
  if (compressor === undefined) throw new Error(`Blosc: compressor code ${flags >> 5} is unknown`);
  if (typesize === 0) throw new Error("Blosc: the typesize is 0");
  if (nbytes > maxBytes) throw new Error(`Blosc: the frame declares ${nbytes} bytes, more than the limit of ${maxBytes}`);
  if (cbytes !== bytes.length) throw new Error(`Blosc: the header says ${cbytes} bytes, but there are ${bytes.length}`);
  return {
    typesize,
    nbytes,
    blocksize,
    compressor,
    memcpyed: Boolean(flags & FLAG_MEMCPYED),
    shuffle: flags & FLAG_BITSHUFFLE ? "bitshuffle" : flags & FLAG_SHUFFLE ? "shuffle" : "noshuffle",
    // Whether the header allows blocks to be split; see MAX_SPLITS for when they are.
    split: !(flags & FLAG_DONT_SPLIT),
  };
}

// Decodes a Blosc 1 frame. Refuses a frame that declares more than maxBytes.
export async function decodeBlosc(bytes, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const header = readBloscHeader(bytes, maxBytes);
  const { typesize, nbytes, blocksize, compressor, shuffle, split } = header;
  if (header.memcpyed) {
    // Stored as it is, unshuffled, straight after the header.
    if (bytes.length !== HEADER_BYTES + nbytes) throw new Error(`Blosc: a stored frame of ${nbytes} bytes is ${bytes.length} bytes long`);
    return bytes.slice(HEADER_BYTES);
  }
  if (compressor === "snappy") throw new Error("Blosc: the snappy compressor is not supported");
  if (nbytes === 0) return new Uint8Array(0);
  if (blocksize === 0 || blocksize > nbytes) throw new Error(`Blosc: block size ${blocksize} doesn't fit ${nbytes} bytes`);
  const nblocks = Math.ceil(nbytes / blocksize);
  const dataStart = HEADER_BYTES + 4 * nblocks;
  if (dataStart > bytes.length) throw new Error("Blosc: the frame ends inside its block offsets");
  for (let block = 0; block < nblocks; block++) {
    const at = readUint32(bytes, HEADER_BYTES + 4 * block);
    if (at < dataStart || bytes.length - at < 4) throw new Error(`Blosc: block ${block} starts outside the frame`);
  }
  const splits = split && typesize <= MAX_SPLITS && Math.floor(blocksize / typesize) >= MIN_STREAM_ELEMENTS;
  const out = new Uint8Array(nbytes);
  const scratch = shuffle === "noshuffle" ? null : new Uint8Array(blocksize);
  for (let block = 0; block < nblocks; block++) {
    const offset = block * blocksize;
    const size = Math.min(blocksize, nbytes - offset);
    const isLast = size !== blocksize;
    // A short last block is never split.
    const streams = splits && !isLast ? typesize : 1;
    if (size % streams !== 0) throw new Error(`Blosc: block ${block} of ${size} bytes doesn't split into ${streams} streams`);
    const streamSize = size / streams;
    const target = scratch ?? out;
    const base = scratch ? 0 : offset;
    let at = readUint32(bytes, HEADER_BYTES + 4 * block);
    for (let stream = 0; stream < streams; stream++) {
      if (at < dataStart || bytes.length - at < 4) throw new Error(`Blosc: block ${block} starts outside the frame`);
      const length = readUint32(bytes, at);
      at += 4;
      if (length === 0 || length > bytes.length - at) throw new Error(`Blosc: a stream of block ${block} runs past the end of the frame`);
      const destination = base + stream * streamSize;
      if (length === streamSize) target.set(bytes.subarray(at, at + length), destination);
      else await decodeStream(compressor, bytes, at, at + length, target, destination, streamSize);
      at += length;
    }
    if (shuffle === "shuffle") unshuffle(scratch, out.subarray(offset, offset + size), typesize, size);
    else if (shuffle === "bitshuffle") bitunshuffle(scratch, out.subarray(offset, offset + size), typesize, size);
  }
  return out;
}
