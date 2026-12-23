const MAX_DISTANCE = 8191;

/** Decodes BloscLZ, Blosc's own LZ77 format (a variant of FastLZ level 1), into `dst`, which it
 * must fill exactly.
 *
 * The stream is a run of instructions, each starting with a control byte; the first is always a
 * literal run.
 * - Below 32: a literal run of (control + 1) bytes, which follow.
 * - From 32: a match of (control >> 5) + 2 bytes. When control >> 5 is 7, more length bytes
 *   follow, each added, until one is not 255. The distance back is ((control & 31) << 8) plus the
 *   next byte, plus 1. When those two parts are 31 and 255, the distance is far: two more bytes,
 *   big-endian, plus 8191, plus 1. */
export function decodeBloscLz(src: Uint8Array, dst: Uint8Array): void {
  let ip = 0;
  let op = 0;
  if (src.length === 0) throw new Error('BloscLZ: the stream is empty.');
  let control = src[ip++] & 31;
  for (;;) {
    if (control >= 32) {
      let length = (control >> 5) + 2;
      let distance = (control & 31) << 8;
      if (control >> 5 === 7) {
        let more: number;
        do {
          if (ip >= src.length) throw new Error('BloscLZ: the input ends inside a length.');
          more = src[ip++];
          length += more;
        } while (more === 255);
      }
      if (ip >= src.length) throw new Error('BloscLZ: the input ends inside a distance.');
      distance += src[ip++];
      if (distance === MAX_DISTANCE) {
        if (src.length - ip < 2) throw new Error('BloscLZ: the input ends inside a far distance.');
        distance += (src[ip] << 8) | src[ip + 1];
        ip += 2;
      }
      distance += 1;
      if (distance > op) throw new Error('BloscLZ: a match points before the start of the output.');
      if (length > dst.length - op) throw new Error('BloscLZ: a match runs past the declared size.');
      for (let from = op - distance, stop = op + length; op < stop; ) dst[op++] = dst[from++];
    } else {
      const length = control + 1;
      if (length > src.length - ip) throw new Error('BloscLZ: literals run past the end of the input.');
      if (length > dst.length - op) throw new Error('BloscLZ: literals run past the declared size.');
      dst.set(src.subarray(ip, ip + length), op);
      ip += length;
      op += length;
    }
    if (ip >= src.length) break;
    control = src[ip++];
  }
  if (op !== dst.length) throw new Error(`BloscLZ: decoded ${op} bytes, not the declared ${dst.length}.`);
}
