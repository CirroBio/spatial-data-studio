// numcodecs' LZ4 codec without the `Function` constructor, for the builds that zstd.ts names.

const MIN_MATCH = 4;
const SIZE_PREFIX_BYTES = 4;

export default class LZ4 {
  static codecId = 'lz4';
  static fromConfig() {
    return new LZ4();
  }
  encode(): never {
    throw new Error('This build does not write LZ4.');
  }
  // The decoded size as 4 bytes, little-endian, then one block.
  decode(data: Uint8Array): Uint8Array {
    if (data.length < SIZE_PREFIX_BYTES) throw new Error(`LZ4: ${data.length} bytes is shorter than the size before the block.`);
    const size = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, true);
    const out = new Uint8Array(size);
    decodeLz4Block(data.subarray(SIZE_PREFIX_BYTES), out);
    return out;
  }
}

/** Decodes one LZ4 block (lz4_Block_format.md in the LZ4 repository) into `dst`, which it must
 * fill exactly.
 *
 * A block is a run of sequences. Each starts with a token: its high four bits are the literal
 * length and its low four bits the match length less 4; 15 in either means more length bytes
 * follow, each added, until one is not 255. Literals follow the literal length. Then, except in
 * the last sequence, a 2-byte little-endian offset back into the output and the match length. A
 * match may overlap the bytes it is copying, so it is copied a byte at a time. */
export function decodeLz4Block(src: Uint8Array, dst: Uint8Array): void {
  let ip = 0;
  let op = 0;
  const readLength = (length: number) => {
    if (length !== 15) return length;
    let more: number;
    do {
      if (ip >= src.length) throw new Error('LZ4: the input ends inside a length.');
      more = src[ip++];
      length += more;
    } while (more === 255);
    return length;
  };
  if (src.length === 0) throw new Error('LZ4: the block is empty.');
  for (;;) {
    const token = src[ip++];
    const literals = readLength(token >> 4);
    if (literals > src.length - ip) throw new Error('LZ4: literals run past the end of the input.');
    if (literals > dst.length - op) throw new Error('LZ4: literals run past the declared size.');
    dst.set(src.subarray(ip, ip + literals), op);
    ip += literals;
    op += literals;
    if (ip === src.length) break;
    if (src.length - ip < 2) throw new Error('LZ4: the input ends inside an offset.');
    const offset = src[ip] | (src[ip + 1] << 8);
    ip += 2;
    if (offset === 0 || offset > op) throw new Error('LZ4: a match points before the start of the output.');
    const length = readLength(token & 15) + MIN_MATCH;
    if (length > dst.length - op) throw new Error('LZ4: a match runs past the declared size.');
    for (let from = op - offset, stop = op + length; op < stop; ) dst[op++] = dst[from++];
    if (ip === src.length) throw new Error('LZ4: the block ends with a match, not literals.');
  }
  if (op !== dst.length) throw new Error(`LZ4: decoded ${op} bytes, not the declared ${dst.length}.`);
}
