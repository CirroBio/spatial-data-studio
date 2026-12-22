import NumcodecsZstd from 'numcodecs/zstd';
import { describe, expect, it } from 'vitest';
import Zstd from './zstd';

// `printf 'cell-1 cell-2 cell-3' | zstd -c`
const FRAME = Uint8Array.from('28b52ffd0458a1000063656c6c2d312063656c6c2d322063656c6c2d33afcfe9ec'.match(/../g)!, (h) => parseInt(h, 16));

describe('Zstd', () => {
  it('decodes a frame into bytes that own their whole buffer', () => {
    const out = Zstd.fromConfig().decode(FRAME);
    expect(new TextDecoder().decode(out)).toBe('cell-1 cell-2 cell-3');
    expect(out.byteOffset).toBe(0);
    expect(out.buffer.byteLength).toBe(out.byteLength);
  });

  it.each([
    ['nothing', new Uint8Array(0)],
    ['one repeated byte', new Uint8Array(200_000).fill(7)],
    ['a pattern over several blocks', Uint8Array.from({ length: 300_000 }, (_, i) => (i * i) % 251)],
  ])('decodes what numcodecs writes: %s', async (_, bytes) => {
    expect(Zstd.fromConfig().decode(await NumcodecsZstd.fromConfig({ id: 'zstd' }).encode(bytes))).toEqual(bytes);
  });
});
