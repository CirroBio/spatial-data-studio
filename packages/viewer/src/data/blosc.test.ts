import { deflateSync } from 'node:zlib';
import NumcodecsBlosc from 'numcodecs/blosc';
import NumcodecsLZ4 from 'numcodecs/lz4';
import { describe, expect, it } from 'vitest';
// Frames of elements of several bytes, which numcodecs can only write from Python: named for
// the compressor, the filter and the element size. "legacy" ones lack the header's flag for
// splitting, "blocks" ones end in a short block, and "small" and "clevel0" are stored as is.
import frames from './__fixtures__/bloscFrames.json';
import Blosc from './blosc';
import LZ4 from './lz4';
import Zstd from './zstd';

const FRAMES = Object.entries(frames).map(([name, base64]) => [name, Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))] as const);
const frameOf = (name: keyof typeof frames) => FRAMES.find(([n]) => n === name)![1].slice();
const COMPRESSORS = ['blosclz', 'lz4', 'lz4hc', 'zlib', 'zstd'];
const PATTERN = Uint8Array.from({ length: 50_001 }, (_, i) => (i * i) % 251);
const decode = (bytes: Uint8Array) => Blosc.fromConfig().decode(bytes);
const ownsItsBuffer = (out: Uint8Array) => out.byteOffset === 0 && out.buffer.byteLength === out.byteLength;

const setUint32 = (bytes: Uint8Array, at: number, value: number) => new DataView(bytes.buffer).setUint32(at, value, true);
const [ZLIB, ZSTD] = [3, 4];
/** A frame of one block and one stream, unshuffled. */
function oneStream(compressor: number, size: number, stream: Uint8Array) {
  const bytes = new Uint8Array(24 + stream.length);
  bytes.set([2, 1, (compressor << 5) | 0x10, 1]);
  setUint32(bytes, 4, size);
  setUint32(bytes, 8, size);
  setUint32(bytes, 12, bytes.length);
  setUint32(bytes, 16, 20);
  setUint32(bytes, 20, stream.length);
  bytes.set(stream, 24);
  return bytes;
}

describe('Blosc', () => {
  it.each(FRAMES)('decodes %s as numcodecs does', async (_, frame) => {
    const out = await decode(frame);
    expect(out).toEqual(await NumcodecsBlosc.fromConfig({ id: 'blosc' }).decode(frame));
    expect(ownsItsBuffer(out)).toBe(true);
  });

  it.each(COMPRESSORS.flatMap((cname) => [0, 1, 2].map((shuffle) => [cname, shuffle] as const)))(
    'decodes what numcodecs writes with %s and shuffle %i, in several blocks',
    async (cname, shuffle) => {
      const codec = NumcodecsBlosc.fromConfig({ id: 'blosc', cname, shuffle, clevel: 5, blocksize: 8192 });
      for (const bytes of [new Uint8Array(0), Uint8Array.of(1, 2, 3), new Uint8Array(70_000).fill(7), PATTERN]) {
        expect(await decode(await codec.encode(bytes))).toEqual(bytes);
      }
    },
  );

  it('decodes a view into a larger buffer', async () => {
    const frame = frameOf('zstd-shuffle-t7-blocks');
    const padded = new Uint8Array(frame.length + 6);
    padded.set(frame, 3);
    expect(await decode(padded.subarray(3, -3))).toEqual(await decode(frame));
  });

  it('rejects a frame cut short anywhere, even when its header is made to match', async () => {
    for (const cname of ['blosclz', 'lz4', 'zlib', 'zstd'] as const) {
      const frame = frameOf(`${cname}-shuffle-t4`);
      for (let length = 0; length < frame.length; length += 23) {
        const cut = frame.slice(0, length);
        await expect(decode(cut), `${cname} cut to ${length}`).rejects.toThrow();
        if (length < 16) continue;
        setUint32(cut, 12, length);
        await expect(decode(cut), `${cname} cut to ${length}, header too`).rejects.toThrow();
      }
    }
  });

  it('rejects a header it cannot read', async () => {
    const good = frameOf('lz4-shuffle-t4');
    const patched = (at: number, value: number) => good.map((b, i) => (i === at ? value : b));
    await expect(decode(patched(0, 3))).rejects.toThrow(/version 3/);
    await expect(decode(patched(2, good[2] | 0x08))).rejects.toThrow(/reserved flag/);
    await expect(decode(patched(2, good[2] | 0x04))).rejects.toThrow(/both shuffles/);
    await expect(decode(patched(2, (2 << 5) | 1))).rejects.toThrow(/snappy compressor/);
    await expect(decode(patched(2, (7 << 5) | 1))).rejects.toThrow(/unknown compressor/);
    await expect(decode(patched(3, 0))).rejects.toThrow(/typesize/);
  });

  it('rejects a zlib stream that inflates to more or less than the block', async () => {
    const stream = new Uint8Array(deflateSync(new Uint8Array(200_000)));
    expect(await decode(oneStream(ZLIB, 200_000, stream))).toEqual(new Uint8Array(200_000));
    await expect(decode(oneStream(ZLIB, 1000, stream))).rejects.toThrow(/past the declared size/);
    await expect(decode(oneStream(ZLIB, 200_001, stream))).rejects.toThrow(/not the declared 200001/);
  });

  it('rejects a zlib stream that is corrupt', async () => {
    const stream = new Uint8Array(deflateSync(new Uint8Array(1000)));
    stream[stream.length - 1] ^= 0xff;
    await expect(decode(oneStream(ZLIB, 1000, stream))).rejects.toThrow(/zlib stream is corrupt/);
  });

  it('rejects a stream longer than what it decodes to, which could make many blocks slow', async () => {
    // Raw zstd frames: empty ones, then one of 4 bytes.
    const frame = (...bytes: number[]) => [0x28, 0xb5, 0x2f, 0xfd, 0x20, bytes.length, 1 | (bytes.length << 3), 0, 0, ...bytes];
    const padded = Uint8Array.from([...Array.from({ length: 50 }, () => frame()).flat(), ...frame(1, 2, 3, 4)]);
    expect(await Zstd.fromConfig().decode(padded)).toEqual(Uint8Array.of(1, 2, 3, 4));
    await expect(decode(oneStream(ZSTD, 4, padded))).rejects.toThrow(/a stream of 463 bytes for 4/);
  });

  it('never returns the wrong size for a damaged frame', async () => {
    let seed = 12345;
    const random = (n: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n;
    for (const [, frame] of FRAMES) {
      for (let round = 0; round < 40; round++) {
        const bytes = frame.slice();
        // Past the header, which holds the size.
        for (let flips = 1 + random(4); flips > 0; flips--) bytes[16 + random(bytes.length - 16)] = random(256);
        const out = await decode(bytes).catch((e: unknown) => e);
        if (out instanceof Uint8Array) expect(out.length).toBe(new DataView(frame.buffer).getUint32(4, true));
        else expect(out).toBeInstanceOf(Error);
      }
    }
  });
});

describe('LZ4', () => {
  const lz4 = LZ4.fromConfig();

  it('decodes what numcodecs writes', async () => {
    const codec = NumcodecsLZ4.fromConfig({ id: 'lz4' });
    for (const bytes of [Uint8Array.of(1), new Uint8Array(70_000).fill(7), PATTERN]) {
      const out = lz4.decode(await codec.encode(bytes));
      expect(out).toEqual(bytes);
      expect(ownsItsBuffer(out)).toBe(true);
    }
  });

  it('rejects data cut short, or whose matches leave the output', async () => {
    const encoded = await NumcodecsLZ4.fromConfig({ id: 'lz4' }).encode(PATTERN);
    for (let length = 0; length < encoded.length; length += 211) {
      expect(() => lz4.decode(encoded.slice(0, length)), `cut to ${length}`).toThrow();
    }
    // One literal, then a match: 2 back, then 0 back.
    expect(() => lz4.decode(Uint8Array.of(10, 0, 0, 0, 0x10, 0x41, 2, 0))).toThrow(/before the start/);
    expect(() => lz4.decode(Uint8Array.of(10, 0, 0, 0, 0x10, 0x41, 0, 0))).toThrow(/before the start/);
  });
});
