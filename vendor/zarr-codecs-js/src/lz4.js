// LZ4 block format, from its specification (lz4_Block_format.md in the LZ4 repository).
//
// A block is a run of sequences. Each starts with a token: its high four bits are the literal
// length and its low four bits the match length less 4; 15 in either means more length bytes
// follow, each added, until one is not 255. Literals follow the literal length. Then, except in the
// last sequence, a 2-byte little-endian offset back into the output and the match length. A match
// may overlap the bytes it is copying, so it is copied a byte at a time.

import { DEFAULT_MAX_BYTES } from "./limits.js";

const MIN_MATCH = 4;
const SIZE_PREFIX_BYTES = 4;

// Decodes the block src[start, end) into dst[dstStart, dstEnd), which it must fill exactly.
export function decodeLZ4Block(src, start, end, dst, dstStart, dstEnd) {
  let ip = start;
  let op = dstStart;
  const readLength = (length) => {
    if (length !== 15) return length;
    let more;
    do {
      if (ip >= end) throw new Error("LZ4: the input ends inside a length");
      more = src[ip++];
      length += more;
    } while (more === 255);
    return length;
  };
  if (ip >= end) throw new Error("LZ4: the block is empty");
  for (;;) {
    const token = src[ip++];
    const literals = readLength(token >> 4);
    if (literals > end - ip) throw new Error("LZ4: literals run past the end of the input");
    if (literals > dstEnd - op) throw new Error("LZ4: literals run past the declared size");
    dst.set(src.subarray(ip, ip + literals), op);
    ip += literals;
    op += literals;
    if (ip === end) break;
    if (end - ip < 2) throw new Error("LZ4: the input ends inside an offset");
    const offset = src[ip] | (src[ip + 1] << 8);
    ip += 2;
    if (offset === 0 || offset > op - dstStart) throw new Error("LZ4: a match points before the start of the output");
    const length = readLength(token & 15) + MIN_MATCH;
    if (length > dstEnd - op) throw new Error("LZ4: a match runs past the declared size");
    for (let from = op - offset, stop = op + length; op < stop; ) dst[op++] = dst[from++];
    if (ip === end) throw new Error("LZ4: the block ends with a match, not literals");
  }
  if (op !== dstEnd) throw new Error(`LZ4: decoded ${op - dstStart} bytes, not the declared ${dstEnd - dstStart}`);
}

// Decodes a buffer from numcodecs' lz4 codec: the decoded size as 4 bytes little-endian, then one
// LZ4 block. Refuses a buffer that declares more than maxBytes.
export function decodeLZ4(bytes, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (bytes.length < SIZE_PREFIX_BYTES) throw new Error(`LZ4: ${bytes.length} bytes is shorter than the size prefix`);
  const size = (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0;
  if (size > maxBytes) throw new Error(`LZ4: the buffer declares ${size} bytes, more than the limit of ${maxBytes}`);
  const out = new Uint8Array(size);
  decodeLZ4Block(bytes, SIZE_PREFIX_BYTES, bytes.length, out, 0, size);
  return out;
}
