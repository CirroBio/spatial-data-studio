import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { heldBlocks, runInBlocks, type GeneBlocks } from './blocks';
import { distanceBands } from './distance';
import { FakeWorker } from './fakeWorker';
import { logNormalize } from './matrix';
import { ops } from './ops';
import { silent } from './progress';
import { randomCounts, simulatedTypes } from './testData';

const N = 300;
const GENES = 50;
const BLOCK = 8;
const { matrix: counts, types } = simulatedTypes(3, N, GENES, 5, 1);
const lognormal = logNormalize(counts);
// Whether each gene was seen at all, as binarized ATAC data has it: whole numbers, but no counts.
const binary = { ...counts, data: counts.data.map(() => 1) };
// Whole numbers in the first block, and not after it.
const mixed = { ...counts, data: counts.data.map((v, p) => (p < counts.indptr[BLOCK] ? v : v + 0.5)) };
const xy = Float32Array.from({ length: 2 * N }, (_, i) => (i % 2 ? Math.floor(i / 40) : (i >> 1) % 20));

/** `m` in blocks of BLOCK genes, listing each block read in `reads`. */
function inBlocks(m: ExpressionMatrix, reads: number[] = []): GeneBlocks {
  return {
    nCells: m.nCells,
    genes: m.genes,
    count: Math.ceil(m.genes.length / BLOCK),
    atOnce: 4,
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

describe.each([['counts', counts], ['log-normalized values', lognormal], ['0/1 values', binary], ['values not all whole', mixed]])('runInBlocks over %s', (_, m) => {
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
    const samples = Int32Array.from({ length: N }, (_, i) => i % 2);
    const within = ops.moransI({ matrix: copy(m), xy, samples }, silent);
    expect(within).not.toEqual(whole);
    expect(await runInBlocks('moransI', inBlocks(m), { xy, samples })).toEqual(within);
  });

  it('follows genes with distance as over the whole matrix', async () => {
    const distance = Float32Array.from({ length: N }, (_, i) => Math.floor(i / 7));
    const { band, sizes } = distanceBands(distance, new Uint8Array(N).fill(1), 5);
    const whole = ops.distanceTrends({ matrix: copy(m), distance, band, sizes }, silent);
    expect(whole.length).toBeGreaterThan(BLOCK);
    expect(await runInBlocks('distanceTrends', inBlocks(m), { distance, band, sizes })).toEqual(whole);
  });
});

describe('heldBlocks', () => {
  const large = randomCounts(9_000, 250, 0.75, 3);

  it('shares a matrix evenly among the workers there are processors for', async () => {
    const shares = heldBlocks(large, 4);
    expect(shares.count).toBe(3);
    const read = await Promise.all([0, 1, 2].map(shares.read));
    expect(read.flatMap((m) => m.genes)).toEqual(large.genes);
    let at = 0;
    for (const m of read) {
      expect(m.data.every((v, p) => v === large.data[at + p]) && m.indices.every((c, p) => c === large.indices[at + p])).toBe(true);
      at += m.data.length;
      expect(m.indptr[0]).toBe(0);
      expect(m.indptr[m.genes.length]).toBe(m.data.length);
      expect(Math.abs(m.data.length / large.data.length - 1 / 3)).toBeLessThan(0.01);
    }
    expect(at).toBe(large.data.length);
    expect(heldBlocks(large, 2).count).toBe(1);
    expect(heldBlocks(counts, 8).count).toBe(1);
  });

  it('copies no more than a part of a large matrix to a worker at once', () => {
    const [nCells, nGenes] = [500_000, 10];
    const data = new Float32Array(nCells * nGenes).fill(1);
    const indptr = Float64Array.from({ length: nGenes + 1 }, (_, g) => g * nCells);
    const genes = Array.from({ length: nGenes }, (_, g) => `gene${g}`);
    expect(heldBlocks({ nCells, genes, indptr, data, indices: new Int32Array(data.length) }, 2)).toMatchObject({ count: 2, atOnce: 1 });
  });

  it('gives the tests of the whole matrix, and leaves it as it was', async () => {
    const before = large.data.slice();
    const membership = Uint8Array.from({ length: large.nCells }, (_, c) => 1 + (c % 2));
    const whole = ops.compareGroups({ matrix: copy(large), membership }, silent);
    expect(await runInBlocks('compareGroups', heldBlocks(large, 4), { membership })).toEqual(whole);
    expect(FakeWorker.instances).toHaveLength(3);
    expect(large.data.every((v, p) => v === before[p])).toBe(true);
  });
});

describe.each([['counts', counts], ['log-normalized values', lognormal], ['0/1 values', binary]])('a held matrix of %s, in blocks', (_, m) => {
  const blocks = () => heldBlocks(m, 9, 1000);

  it('splits at whole genes and shares the matrix\'s memory', async () => {
    const { count, read, genes } = blocks();
    expect(count).toBeGreaterThan(3);
    const parts = await Promise.all(Array.from({ length: count }, (_, b) => read(b)));
    expect(parts.flatMap((p) => p.genes)).toEqual(genes);
    expect(parts.flatMap((p) => [...p.data])).toEqual([...m.data]);
    for (const p of parts) {
      expect(p.data.buffer).toBe(m.data.buffer);
      expect(p.indptr[0]).toBe(0);
      expect(p.indptr.at(-1)).toBe(p.data.length);
    }
  });

  it('tests as over the whole matrix, and leaves it as it was', async () => {
    const before = m.data.slice();
    const membership = Uint8Array.from(types, (t) => (t === 0 ? 1 : t === 1 ? 2 : 0));
    const groups = { codes: Int32Array.from(types), nGroups: 3 };
    expect(await runInBlocks('compareGroups', blocks(), { membership })).toEqual(ops.compareGroups({ matrix: copy(m), membership }, silent));
    expect(await runInBlocks('markersForAll', blocks(), groups)).toEqual(ops.markersForAll({ matrix: copy(m), ...groups }, silent));
    expect(await runInBlocks('moransI', blocks(), { xy })).toEqual(ops.moransI({ matrix: copy(m), xy }, silent));
    expect(m.data).toEqual(before);
  });
});

it('takes a held matrix as counts, or not, over all of it rather than a block at a time', async () => {
  // Values enough that only every third is sampled, which misses the one that isn't whole.
  const [nCells, nGenes] = [100, 300];
  const data = Float32Array.from({ length: nCells * nGenes }, (_, p) => 1 + ((p * 7) % 5) * (1 + (p % nCells) % 3));
  data[1] = 1.5;
  const m: ExpressionMatrix = {
    nCells,
    genes: Array.from({ length: nGenes }, (_, g) => `gene${g}`),
    indptr: Float64Array.from({ length: nGenes + 1 }, (_, g) => g * nCells),
    indices: Int32Array.from(data, (_, p) => p % nCells),
    data,
  };
  const membership = Uint8Array.from({ length: nCells }, (_, c) => 1 + (c % 2));
  expect(await runInBlocks('compareGroups', heldBlocks(m, 9, 1000), { membership })).toEqual(ops.compareGroups({ matrix: copy(m), membership }, silent));
});

describe('runInBlocks', () => {
  const membership = Uint8Array.from(types, (t) => (t === 0 ? 1 : 2));

  it('reads each block once when the values are not counts, and reports progress', async () => {
    const reads: number[] = [];
    const progress: number[] = [];
    await runInBlocks('compareGroups', inBlocks(lognormal, reads), { membership }, { onProgress: (f) => progress.push(f) });
    expect(reads).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.length).toBeGreaterThan(reads.length);
  });

  it('sums the cells\' counts on the first run over the blocks alone', async () => {
    const reads: number[] = [];
    const blocks = inBlocks(counts, reads);
    const first = await runInBlocks('compareGroups', blocks, { membership });
    expect(blocks.cellTotals).toHaveLength(N);
    expect(reads).toHaveLength(2 * blocks.count - 1);
    reads.length = 0;
    expect(await runInBlocks('compareGroups', blocks, { membership })).toEqual(first);
    expect(reads).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('stops while summing the cells\' counts when cancelled, and keeps no totals', async () => {
    const reads: number[] = [];
    const blocks = inBlocks(counts, reads);
    const controller = new AbortController();
    const run = runInBlocks('compareGroups', blocks, { membership }, {
      signal: controller.signal,
      onProgress: (f) => { if (f > 0) controller.abort(); },
    });
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(reads).toEqual([0, 1, 2, 3]);
    expect(blocks.cellTotals).toBeUndefined();
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);
  });

  it('refuses a missing value in any block, naming its gene', async () => {
    const data = lognormal.data.slice();
    data[lognormal.indptr[20]] = NaN;
    await expect(runInBlocks('compareGroups', inBlocks({ ...lognormal, data }), { membership })).rejects.toThrow('in gene gene20');
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);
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
    // The tests under way are stopped with it.
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);
  });

  it('stops the tests under way when cancelled', async () => {
    FakeWorker.respond = false;
    const controller = new AbortController();
    const run = runInBlocks('compareGroups', inBlocks(lognormal), { membership }, { signal: controller.signal });
    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(4));
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);
  });

  it('tests no more blocks side by side than it is told to', async () => {
    let reading = 0;
    let most = 0;
    const blocks = inBlocks(lognormal);
    const counted = {
      ...blocks,
      atOnce: 2,
      read: async (b: number) => {
        most = Math.max(most, ++reading);
        const m = await blocks.read(b);
        await new Promise((resolve) => setTimeout(resolve));
        reading--;
        return m;
      },
    };
    await runInBlocks('compareGroups', counted, { membership });
    expect(most).toBe(2);
  });
});
