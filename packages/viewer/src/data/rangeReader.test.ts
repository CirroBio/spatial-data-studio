import { afterEach, describe, expect, it, vi } from 'vitest';
import { openZarrStore, RangeGetReader } from './checkpointSource';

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

/** A 206 whose connection drops once `bytes` have arrived. */
function droppedAfter(bytes: Uint8Array): Response {
  let sent = false;
  return new Response(new ReadableStream({
    pull(controller) {
      if (sent) controller.error(new TypeError('network error'));
      else controller.enqueue(bytes);
      sent = true;
    },
  }), { status: 206 });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('opens a zip with its length and one read of its end', async () => {
  const ranges = mockFetch();
  const store = await openZarrStore('https://bucket.example/store.zarr.zip');
  await expect(store.get('/zarr.json')).rejects.toThrow();
  const { length } = BYTES;
  expect(ranges).toEqual(['bytes=0-0', `bytes=${length - 256 * 1024}-${length - 1}`]);
});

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

  describe('when the connection drops', () => {
    const STORE_URL = 'https://bucket.example/store.zip';
    const dropped = new TypeError('Failed to fetch');

    /** Settles `read` with the retry delays skipped. */
    async function settle<T>(read: () => Promise<T>): Promise<PromiseSettledResult<T>> {
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      let result: PromiseSettledResult<T> | undefined;
      void Promise.allSettled([read()]).then(([r]) => { result = r; });
      await vi.waitUntil(async () => { await vi.advanceTimersByTimeAsync(5000); return result; });
      return result!;
    }

    it('asks again for a read that failed once', async () => {
      const ranges = mockFetch();
      vi.mocked(fetch).mockRejectedValueOnce(dropped);
      const result = await settle(() => new RangeGetReader(STORE_URL).read(100, 10));
      expect(result).toEqual({ status: 'fulfilled', value: BYTES.slice(100, 110) });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(ranges).toEqual(['bytes=100-109']);
    });

    it('waits out half a minute offline once the server has answered', async () => {
      mockFetch();
      const reader = new RangeGetReader(STORE_URL);
      await reader.getLength();
      for (let i = 0; i < 6; i++) vi.mocked(fetch).mockRejectedValueOnce(dropped);
      expect(await settle(() => reader.read(100, 10))).toEqual({ status: 'fulfilled', value: BYTES.slice(100, 110) });
    });

    it('does not run out of retries while each one brings more of the span', async () => {
      mockFetch();
      for (let at = 100; at < 190; at += 10) vi.mocked(fetch).mockResolvedValueOnce(droppedAfter(BYTES.slice(at, at + 10)));
      expect(await settle(() => new RangeGetReader(STORE_URL).read(100, 100))).toEqual({ status: 'fulfilled', value: BYTES.slice(100, 200) });
      expect(fetch).toHaveBeenCalledTimes(10);
    });

    it('asks again for the length', async () => {
      mockFetch();
      vi.mocked(fetch).mockRejectedValueOnce(dropped);
      expect(await settle(() => new RangeGetReader(STORE_URL).getLength()))
        .toEqual({ status: 'fulfilled', value: BYTES.length });
    });

    it('resumes a body that breaks partway from the last byte that arrived', async () => {
      const ranges = mockFetch();
      vi.mocked(fetch).mockResolvedValueOnce(droppedAfter(BYTES.slice(100, 130)));
      const reader = new RangeGetReader(STORE_URL);
      const result = await settle(() => Promise.all([reader.read(100, 20), reader.read(120, 40)]));
      expect(result).toEqual({ status: 'fulfilled', value: [BYTES.slice(100, 120), BYTES.slice(120, 160)] });
      expect(ranges).toEqual(['bytes=130-159']);
    });

    it('gives up sooner on a server that has never answered', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(dropped));
      expect(await settle(() => new RangeGetReader(STORE_URL).read(0, 4))).toEqual({ status: 'rejected', reason: dropped });
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('does not retry an HTTP error status', async () => {
      mockFetch(500);
      expect((await settle(() => new RangeGetReader(STORE_URL).read(0, 4))).status).toBe('rejected');
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('does not retry a read aborted before or after it failed', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(dropped));
      const before = AbortSignal.abort();
      expect((await settle(() => new RangeGetReader(STORE_URL).read(0, 4, { signal: before }))).status).toBe('rejected');
      expect(fetch).toHaveBeenCalledTimes(1);

      const during = new AbortController();
      vi.mocked(fetch).mockImplementation(async () => {
        setTimeout(() => during.abort(), 1);
        throw dropped;
      });
      expect((await settle(() => new RangeGetReader(STORE_URL).read(0, 4, { signal: during.signal }))).status).toBe('rejected');
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('retries a span while one of its reads is still wanted', async () => {
      mockFetch();
      vi.mocked(fetch).mockRejectedValueOnce(dropped);
      const reader = new RangeGetReader(STORE_URL);
      const result = await settle(() => Promise.all([reader.read(0, 4, { signal: AbortSignal.abort() }), reader.read(4, 4)]));
      expect(result.status).toBe('fulfilled');
    });

    it('retries a folder store read, but not one whose fetch was aborted', async () => {
      vi.stubGlobal('fetch', vi.fn()
        .mockRejectedValueOnce(dropped)
        .mockResolvedValueOnce(new Response(BYTES.slice(0, 4))));
      const store = await openZarrStore('https://bucket.example/store.zarr/');
      expect(await settle(() => store.get('/zarr.json'))).toEqual({ status: 'fulfilled', value: BYTES.slice(0, 4) });

      const aborted = new DOMException('aborted', 'AbortError');
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(aborted));
      expect(await settle(() => store.get('/zarr.json'))).toEqual({ status: 'rejected', reason: aborted });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it.each(['get', 'getRange'] as const)('retries %s from a host-signed folder until it is aborted', async (method) => {
      const store = await openZarrStore('https://bucket.example/store.zarr/', undefined, {
        signKeys: async (keys) => keys.map((k) => `https://signed/${k}`),
        listKeys: async () => ['c/0'],
      });
      const read = (signal?: AbortSignal) => (method === 'get'
        ? store.get('/c/0', { signal })
        : store.getRange('/c/0', { offset: 0, length: 4 }, { signal }));
      vi.stubGlobal('fetch', vi.fn()
        .mockRejectedValueOnce(dropped)
        .mockResolvedValueOnce(new Response(BYTES.slice(0, 4))));
      expect(await settle(() => read())).toEqual({ status: 'fulfilled', value: BYTES.slice(0, 4) });

      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(dropped));
      expect(await settle(() => read(AbortSignal.abort()))).toEqual({ status: 'rejected', reason: dropped });
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });
});
