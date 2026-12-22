import { afterEach, describe, expect, it, vi } from 'vitest';
import { RangeGetReader } from './checkpointSource';

const BYTES = Uint8Array.from({ length: 1 << 20 }, (_, i) => i % 251);

/** A fetch that answers Range GETs over BYTES with 206, recording each range asked. */
function mockFetch(status = 206) {
  const ranges: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    ranges.push(range);
    const [a, b] = range.replace('bytes=', '').split('-').map(Number);
    return new Response(BYTES.slice(a, b + 1), { status, headers: { 'Content-Range': `bytes ${a}-${b}/${BYTES.length}` } });
  }));
  return ranges;
}

afterEach(() => vi.unstubAllGlobals());

describe('RangeGetReader', () => {
  it('joins nearby reads made in the same tick into one GET and slices them back', async () => {
    const ranges = mockFetch();
    const reader = new RangeGetReader('https://bucket.example/store.zip');
    const [a, b, c, far] = await Promise.all([
      reader.read(100, 10), reader.read(120, 5), reader.read(110, 10), reader.read(900_000, 4),
    ]);
    expect(ranges).toEqual(['bytes=100-124', 'bytes=900000-900003']);
    expect([...a]).toEqual([...BYTES.slice(100, 110)]);
    expect([...b]).toEqual([...BYTES.slice(120, 125)]);
    expect([...c]).toEqual([...BYTES.slice(110, 120)]);
    expect([...far]).toEqual([...BYTES.slice(900_000, 900_004)]);
  });

  it('keeps reads that bypass the browser cache out of GETs that use it', async () => {
    mockFetch();
    const reader = new RangeGetReader('https://bucket.example/store.zip');
    await Promise.all([reader.read(0, 10), reader.read(10, 10, { cache: 'no-store' }), reader.read(20, 10)]);
    const sent = vi.mocked(fetch).mock.calls.map(([, init]) => [(init?.headers as Record<string, string>).Range, init?.cache]);
    expect(sent).toEqual([['bytes=0-9', undefined], ['bytes=10-19', 'no-store'], ['bytes=20-29', undefined]]);
  });

  it('hands a read its bytes once they arrive, before the rest of the span', async () => {
    let finish!: () => void;
    const rest = new Promise<void>((resolve) => { finish = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(BYTES.slice(0, 100));
        await rest;
        controller.enqueue(BYTES.slice(100, 200));
        controller.close();
      },
    }), { status: 206 })));
    const reader = new RangeGetReader('https://bucket.example/store.zip');
    const late = reader.read(150, 50);
    expect([...await reader.read(0, 10)]).toEqual([...BYTES.slice(0, 10)]);
    finish();
    expect([...await late]).toEqual([...BYTES.slice(150, 200)]);
  });

  it('rejects every read in a group when the server ignores Range', async () => {
    mockFetch(200);
    const reader = new RangeGetReader('https://bucket.example/store.zip');
    const results = await Promise.allSettled([reader.read(0, 4), reader.read(4, 4)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
  });
});
