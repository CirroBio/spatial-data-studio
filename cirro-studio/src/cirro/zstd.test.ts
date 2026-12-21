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
});
