// zlib streams, through the platform's DecompressionStream.
//
// DecompressionStream inflates whatever it has been given, whether or not anyone reads it, so the
// input goes in a slice at a time, and the next slice only once the stream asks for more. A slice
// of deflate can't grow past about 1032 times its size, which bounds the memory between reads.

const SLICE_BYTES = 16 * 1024;

// Inflates a zlib stream into exactly `size` bytes, stopping as soon as it would make more.
export async function inflateZlib(data, size) {
  const out = new Uint8Array(size);
  const stream = new DecompressionStream("deflate");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  let failed = null;
  const feeding = (async () => {
    for (let at = 0; at < data.length && !failed; at += SLICE_BYTES) {
      await writer.ready;
      if (failed) return;
      await writer.write(data.subarray(at, at + SLICE_BYTES));
    }
    if (!failed) await writer.close();
  })();
  let written = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > size - written) throw new Error("Blosc: a zlib stream inflates past the declared size");
      out.set(value, written);
      written += value.length;
    }
    await feeding;
  } catch (e) {
    failed = e;
    reader.cancel().catch(() => {});
    writer.abort().catch(() => {});
    await feeding.catch(() => {});
    throw e.message?.startsWith("Blosc:") ? e : new Error(`Blosc: a zlib stream is corrupt: ${e.message}`);
  }
  if (written !== size) throw new Error(`Blosc: a zlib stream inflated to ${written} bytes, not the declared ${size}`);
  return out;
}
