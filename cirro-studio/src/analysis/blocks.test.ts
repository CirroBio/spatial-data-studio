import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInBlocks, type GeneBlocks } from './blocks';
import { FakeWorker } from './fakeWorker';
import { logNormalize } from './matrix';
import { ops } from './ops';
import { silent } from './progress';
import { simulatedTypes } from './testData';

const N = 300;
const GENES = 50;
const BLOCK = 8;
const { matrix: counts, types } = simulatedTypes(3, N, GENES, 5, 1);
const lognormal = logNormalize(counts);
const xy = Float32Array.from({ length: 2 * N }, (_, i) => (i % 2 ? Math.floor(i / 40) : (i >> 1) % 20));

/** `m` in blocks of BLOCK genes, listing each block read in `reads`. */
function inBlocks(m: ExpressionMatrix, reads: number[] = []): GeneBlocks {
  return {
    nCells: m.nCells,
    genes: m.genes,
    count: Math.ceil(m.genes.length / BLOCK),
    read: async (b) => {
      reads.push(b);
      const indptr = m.indptr.slice(b * BLOCK, (b + 1) * BLOCK + 1);
      const [from, to] = [indptr[0], indptr[indptr.length - 1]];
      return {
        nCells: m.nCells,
        genes: m.genes.slice(b * BLOCK, (b + 1) * BLOCK),
        indptr: indptr.map((p) => p - from),
        indices: m.indices.slice(from, to),
        data: m.data.slice(from, to),
      };
    },
  };
}

const copy = (m: ExpressionMatrix): ExpressionMatrix => ({ ...m, data: m.data.slice() });

beforeEach(() => {
  FakeWorker.instances = [];
  FakeWorker.respond = true;
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => vi.unstubAllGlobals());

describe.each([['counts', counts], ['log-normalized values', lognormal]])('runInBlocks over %s', (_, m) => {
  it('compares two groups as over the whole matrix', async () => {
    const membership = Uint8Array.from(types, (t) => (t === 0 ? 1 : t === 1 ? 2 : 0));
    const whole = ops.compareGroups({ matrix: copy(m), membership }, silent);
    expect(await runInBlocks('compareGroups', inBlocks(m), { membership })).toEqual(whole);
  });

  it('finds every group\'s markers as over the whole matrix', async () => {
    const args = { codes: Int32Array.from(types), nGroups: 3 };
    const whole = ops.markersForAll({ matrix: copy(m), ...args }, silent);
    expect(await runInBlocks('markersForAll', inBlocks(m), args)).toEqual(whole);
  });

  it('ranks spatially variable genes as over the whole matrix', async () => {
    const whole = ops.moransI({ matrix: copy(m), xy }, silent);
    expect(whole.length).toBeGreaterThan(BLOCK);
    expect(await runInBlocks('moransI', inBlocks(m), { xy })).toEqual(whole);
  });
});

describe('runInBlocks', () => {
  const membership = Uint8Array.from(types, (t) => (t === 0 ? 1 : 2));

  it('reads each block once when the values are not counts, and reports progress', async () => {
    const reads: number[] = [];
    const progress: number[] = [];
    await runInBlocks('compareGroups', inBlocks(lognormal, reads), { membership }, { onProgress: (f) => progress.push(f) });
    expect(reads).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(progress).toEqual([0, ...reads.map((b) => (b + 1) / reads.length)]);
  });

  it('stops reading once cancelled', async () => {
    const reads: number[] = [];
    const controller = new AbortController();
    const run = runInBlocks('compareGroups', inBlocks(lognormal, reads), { membership }, {
      signal: controller.signal,
      onProgress: (f) => { if (f > 0) controller.abort(); },
    });
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    // The blocks started side by side, and none after.
    expect(reads).toEqual([0, 1, 2, 3]);
  });

  it('fails when a block can\'t be read', async () => {
    const blocks = inBlocks(lognormal);
    const failing = { ...blocks, read: (b: number) => (b === 2 ? Promise.reject(new Error('range GET failed: 403')) : blocks.read(b)) };
    await expect(runInBlocks('compareGroups', failing, { membership })).rejects.toThrow('403');
  });
});
