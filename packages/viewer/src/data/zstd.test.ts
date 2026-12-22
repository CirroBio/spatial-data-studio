import NumcodecsZstd from 'numcodecs/zstd';
import { describe, expect, it } from 'vitest';
import Zstd from './zstd';

const hex = (text: string) => Uint8Array.from(text.match(/../g)!, (h) => parseInt(h, 16));
const concat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
const encode = (bytes: Uint8Array) => NumcodecsZstd.fromConfig({ id: 'zstd' }).encode(bytes);
const decode = (bytes: Uint8Array) => Zstd.fromConfig().decode(bytes);

// `printf 'cell-1 cell-2 cell-3' | zstd -c`: a checksum, and no content size.
const STREAMED = hex('28b52ffd0458a1000063656c6c2d312063656c6c2d322063656c6c2d33afcfe9ec');
// `yes cell | head -c 300000 | zstd -c`: the same, over three compressed blocks.
const STREAMED_BLOCKS = hex('28b52ffd04586c00002863656c6c0a0100f8ffc88b164c0000086c0100fcff3910024d0000080a0100dc131d0801cc34edb6');
const PATTERN = Uint8Array.from({ length: 300_000 }, (_, i) => (i * i) % 251);

describe('Zstd', () => {
  it('decodes a frame into bytes that own their whole buffer', async () => {
    const out = await decode(STREAMED);
    expect(new TextDecoder().decode(out)).toBe('cell-1 cell-2 cell-3');
    expect(out.byteOffset).toBe(0);
    expect(out.buffer.byteLength).toBe(out.byteLength);
  });

  it.each([
    ['nothing', new Uint8Array(0)],
    ['a few bytes', Uint8Array.of(1, 2, 3)],
    ['one repeated byte', new Uint8Array(200_000).fill(7)],
    ['a pattern over several blocks', PATTERN],
  ])('decodes what numcodecs writes: %s', async (_, bytes) => {
    expect(await decode(await encode(bytes))).toEqual(bytes);
  });

  it('decodes a frame of several blocks that does not say its size', async () => {
    const text = new TextDecoder().decode(await decode(STREAMED_BLOCKS));
    expect(text).toBe('cell\n'.repeat(60_000));
  });

  it('decodes frames that follow one another, past a skippable one', async () => {
    const skippable = hex('502a4d180400000001020304');
    const frame = await encode(PATTERN);
    expect(await decode(concat(skippable, frame, STREAMED)))
      .toEqual(concat(PATTERN, new TextEncoder().encode('cell-1 cell-2 cell-3')));
  });

  it('decodes a view into a larger buffer', async () => {
    const frame = await encode(PATTERN);
    expect(await decode(concat(Uint8Array.of(9, 9, 9), frame).subarray(3))).toEqual(PATTERN);
  });

  it('rejects data that is corrupt, cut short or not zstd', async () => {
    const frame = await encode(PATTERN);
    const altered = (bytes: Uint8Array, at: number) => bytes.map((b, i) => (i === at ? b ^ 0xff : b));
    const bad = {
      'cut short': frame.slice(0, frame.length / 2),
      'cut short in the header': frame.slice(0, 5),
      'a wrong content size': altered(frame, 6),
      'a broken block': altered(frame, 12),
      'a wrong checksum, with no content size': altered(STREAMED, STREAMED.length - 1),
      'a broken block, with no content size': altered(STREAMED_BLOCKS, 12),
      'cut short, with no content size': STREAMED_BLOCKS.slice(0, -6),
      'trailing bytes': concat(frame, Uint8Array.of(1, 2, 3, 4, 5)),
      'not zstd': Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10),
      'no bytes': new Uint8Array(0),
    };
    for (const [what, bytes] of Object.entries(bad)) await expect(decode(bytes), what).rejects.toThrow();
    // A failure leaves the decoder fit for the next chunk.
    expect(await decode(frame)).toEqual(PATTERN);
  });
});
