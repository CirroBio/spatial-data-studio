// BloscLZ, Blosc's own LZ77 format, a variant of FastLZ level 1.
//
// The stream is a run of instructions, each starting with a control byte; the first is always a
// literal run.
// - Below 32: a literal run of (control + 1) bytes, which follow.
// - From 32: a match of (control >> 5) + 2 bytes. When control >> 5 is 7, more length bytes
//   follow, each added, until one is not 255. The distance back is ((control & 31) << 8) plus the
//   next byte, plus 1. When those two parts are 31 and 255, the distance is far: two more bytes,
//   big-endian, plus 8191, plus 1.

const MAX_DISTANCE = 8191;

// Decodes src[start, end) into dst[dstStart, dstEnd), which it must fill exactly.
export function decodeBloscLZ(src, start, end, dst, dstStart, dstEnd) {
  let ip = start;
  let op = dstStart;
  if (ip >= end) throw new Error("BloscLZ: the stream is empty");
  let control = src[ip++] & 31;
  for (;;) {
    if (control >= 32) {
      let length = (control >> 5) - 1;
      let distance = (control & 31) << 8;
      if (length === 6) {
        let more;
        do {
          if (ip >= end) throw new Error("BloscLZ: the input ends inside a length");
          more = src[ip++];
          length += more;
        } while (more === 255);
      }
      if (ip >= end) throw new Error("BloscLZ: the input ends inside a distance");
      const low = src[ip++];
      distance += low;
      if (low === 255 && distance === (31 << 8) + 255) {
        if (end - ip < 2) throw new Error("BloscLZ: the input ends inside a far distance");
        distance = ((src[ip] << 8) | src[ip + 1]) + MAX_DISTANCE;
        ip += 2;
      }
      distance += 1;
      length += 3;
      if (distance > op - dstStart) throw new Error("BloscLZ: a match points before the start of the output");
      if (length > dstEnd - op) throw new Error("BloscLZ: a match runs past the declared size");
      for (let from = op - distance, stop = op + length; op < stop; ) dst[op++] = dst[from++];
    } else {
      const length = control + 1;
      if (length > end - ip) throw new Error("BloscLZ: literals run past the end of the input");
      if (length > dstEnd - op) throw new Error("BloscLZ: literals run past the declared size");
      dst.set(src.subarray(ip, ip + length), op);
      ip += length;
      op += length;
    }
    if (ip >= end) break;
    control = src[ip++];
  }
  if (op !== dstEnd) throw new Error(`BloscLZ: decoded ${op - dstStart} bytes, not the declared ${dstEnd - dstStart}`);
}
