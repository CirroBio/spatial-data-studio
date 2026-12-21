// Blosc's two filters, undone. Both work on one block of `size` bytes holding elements of
// `typesize` bytes, and leave the bytes past the last whole element where they are.

// Byte shuffle stores the first byte of every element, then the second byte of every element,
// and so on.
export function unshuffle(src, dst, typesize, size) {
  const count = Math.floor(size / typesize);
  for (let byte = 0; byte < typesize; byte++) {
    const row = byte * count;
    for (let i = 0; i < count; i++) dst[i * typesize + byte] = src[row + i];
  }
  dst.set(src.subarray(count * typesize, size), count * typesize);
}

// Bit shuffle stores bit 0 of byte 0 of every element, then bit 1 of byte 0, and so on through
// every bit of every byte: one row of count bits for each, packed eight elements to a byte, lowest
// bit first. Blosc 1 bit-shuffles a block only when it holds a multiple of 8 elements, and leaves
// any other block as it is.
export function bitunshuffle(src, dst, typesize, size) {
  const count = Math.floor(size / typesize);
  if (count % 8 !== 0) {
    dst.set(src.subarray(0, size));
    return;
  }
  const rowBytes = count >> 3;
  dst.fill(0, 0, count * typesize);
  for (let byte = 0; byte < typesize; byte++) {
    for (let bit = 0; bit < 8; bit++) {
      const row = (byte * 8 + bit) * rowBytes;
      for (let i = 0; i < count; i++) {
        if ((src[row + (i >> 3)] >> (i & 7)) & 1) dst[i * typesize + byte] |= 1 << bit;
      }
    }
  }
  dst.set(src.subarray(count * typesize, size), count * typesize);
}
