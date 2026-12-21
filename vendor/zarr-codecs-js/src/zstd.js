// zstd streams, through fzstd's streaming decoder.
//
// fzstd answers with as many bytes as the frame header claims, however many the blocks make: it
// sizes its buffer from the header's content size and drops writes past the end. It also
// allocates whatever window a header asks for. So the frame is walked first, from its header and
// block headers (RFC 8878, 3.1.1): exactly one frame, no dictionary, and a window no bigger than
// it needs. Then its header is swapped for one with no content size and a window just big enough
// for `size`, so the streaming decoder hands over every byte each block makes, and they are
// counted.

import { Decompress } from "fzstd";

const MAGIC = 0xfd2fb528;
// A frame that doesn't declare a single segment may ask for a window bigger than its content.
const MAX_WINDOW_BYTES = 8 * 1024 * 1024;
const BLOCK_RLE = 1;
const BLOCK_RESERVED = 3;

const fail = (why) => new Error(`Blosc: a zstd stream ${why}`);

// Checks that data is one zstd frame that can decode to `size` bytes, and returns where its
// frame header ends.
function checkFrame(data, size) {
  if (data.length < 6 || (data[0] | (data[1] << 8) | (data[2] << 16) | (data[3] << 24)) >>> 0 !== MAGIC) throw fail("doesn't start with a zstd frame");
  const descriptor = data[4];
  if (descriptor & 0x08) throw fail("sets its frame's reserved bit");
  if (descriptor & 0x03) throw fail("needs a dictionary");
  const singleSegment = (descriptor >> 5) & 1;
  let at = singleSegment ? 5 : 6;
  const sizeBytes = [singleSegment, 2, 4, 8][descriptor >> 6];
  if (data.length < at + sizeBytes) throw fail("ends inside its frame header");
  let contentSize = null;
  if (sizeBytes) {
    contentSize = 0;
    for (let i = sizeBytes - 1; i >= 0; i--) contentSize = contentSize * 256 + data[at + i];
    if (sizeBytes === 2) contentSize += 256;
    if (contentSize !== size) throw fail(`declares ${contentSize} bytes, not ${size}`);
  }
  if (!singleSegment) {
    const exponent = data[5] >> 3;
    const base = 2 ** (10 + exponent);
    const window = base + (base / 8) * (data[5] & 7);
    if (window > Math.max(size, MAX_WINDOW_BYTES)) throw fail(`asks for a window of ${window} bytes`);
  }
  at += sizeBytes;
  const headerEnd = at;
  for (let last = 0; !last; ) {
    if (data.length - at < 3) throw fail("ends inside a block header");
    const header = data[at] | (data[at + 1] << 8) | (data[at + 2] << 16);
    last = header & 1;
    const type = (header >> 1) & 3;
    if (type === BLOCK_RESERVED) throw fail("has a block of the reserved type");
    at += 3 + (type === BLOCK_RLE ? 1 : header >> 3);
    if (at > data.length) throw fail("ends inside a block");
  }
  if (descriptor & 0x04) at += 4;
  if (at !== data.length) throw fail(at > data.length ? "ends inside its checksum" : "has bytes after its frame");
  return headerEnd;
}

// A frame header with no content size, the checksum flag as given, and the smallest window that
// holds `size` bytes: 2^(10 + exponent) plus mantissa eighths of that.
function headerFor(size, checksum) {
  let exponent = 0;
  while ((2 ** (10 + exponent) / 8) * 15 < size) exponent++;
  const base = 2 ** (10 + exponent);
  const mantissa = Math.max(0, Math.ceil((size - base) / (base / 8)));
  return Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, checksum, (exponent << 3) | mantissa);
}

// Decodes a zstd frame into exactly `size` bytes, stopping as soon as it would make more.
export function decodeZstd(data, size) {
  const headerEnd = checkFrame(data, size);
  const header = headerFor(size, data[4] & 0x04);
  const frame = new Uint8Array(header.length + data.length - headerEnd);
  frame.set(header);
  frame.set(data.subarray(headerEnd), header.length);
  const out = new Uint8Array(size);
  let written = 0;
  const decoder = new Decompress((chunk) => {
    if (chunk.length > size - written) throw fail("decodes past the declared size");
    out.set(chunk, written);
    written += chunk.length;
  });
  try {
    decoder.push(frame, true);
  } catch (e) {
    throw e.message?.startsWith("Blosc:") ? e : fail(`is corrupt: ${e.message}`);
  }
  if (written !== size) throw fail(`decoded to ${written} bytes, not the declared ${size}`);
  return out;
}
