import type { ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { heldBlocks, runInBlocks, type GeneBlocks } from '../analysis/blocks';
import { FakeWorker } from '../analysis/fakeWorker';
import { logNormalize } from '../analysis/matrix';
import { gaussian, mulberry32 } from '../analysis/random';
import type { GeneTest } from '../analysis/rankGenes';
import { NO_RANGE, onScale, scaleOf, widenRange, type ValueScale } from '../analysis/scale';
import { cscFromDense } from '../analysis/testData';
import { useValueScale } from '../tasks/useValueScale';
import { effectOf } from './effect';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../figures/spec', () => ({
  childNames: async (_: unknown, path: string) => (path.endsWith('/log1p') ? ['base'] : uns), readString: async () => base,
}));
vi.mock('../workbench/workbench', () => ({ storeOf: () => null }));
let uns: string[] = [];
// As scanpy's record of a natural log reads, whose base is null.
let base = 'false';

// A protein panel: each of three cell types has three markers at four times the intensity,
// and the last marker is a tenth brighter in the first type.
const N = 900;
const GENES = 10;
const random = mulberry32(3);
const codes = Int32Array.from({ length: N }, (_, c) => c % 3);
const intensity = Array.from(codes, (type) => Array.from({ length: GENES }, (_, g) => (g < 9
  ? 2 * Math.exp(0.3 * gaussian(random)) * (Math.floor(g / 3) === type ? 4 : 1)
  : 12 * Math.exp(0.15 * gaussian(random)) * (type === 0 ? 1.1 : 1))));
// scanpy's sc.pp.scale: each marker to mean 0 and standard deviation 1.
const columnOf = (g: number) => intensity.map((row) => row[g]);
const meanOf = (values: number[]) => values.reduce((a, v) => a + v, 0) / values.length;
const spread = Array.from({ length: GENES }, (_, g) => {
  const mean = meanOf(columnOf(g));
  return { mean, sd: Math.sqrt(columnOf(g).reduce((a, v) => a + (v - mean) ** 2, 0) / (N - 1)) };
});
const scaled = intensity.map((row) => row.map((v, g) => (v - spread[g].mean) / spread[g].sd));

/** The marker's mean in a type and out of it, from the values themselves. */
const means = (values: number[][], g: number, type: number) =>
  [true, false].map((inside) => meanOf(values.filter((_, c) => (codes[c] === type) === inside).map((row) => row[g])));

const markers = (blocks: GeneBlocks) => runInBlocks('markersForAll', blocks, { codes, nGroups: 3 }) as Promise<GeneTest[][]>;
const gene = (tests: GeneTest[], g: number) => tests.find((t) => t.gene === `g${g}`)!;
const cutoffs = { padj: 0.05, logfc: 1 };

beforeEach(() => {
  uns = [];
  base = 'false';
  vi.stubGlobal('Worker', FakeWorker);
});
afterEach(() => vi.unstubAllGlobals());

describe('the size of a difference', () => {
  it('is the ratio of the means where the values were never logged', async () => {
    const tests = await markers(heldBlocks(cscFromDense(intensity)));
    for (const type of [0, 1, 2]) for (let g = 0; g < GENES; g++) {
      const [inside, outside] = means(intensity, g, type);
      expect(gene(onScale(tests[type], 'linear'), g).logfc).toBeCloseTo(Math.log2(inside / outside), 4);
    }
    expect(gene(onScale(tests[0], 'linear'), 0).logfc).toBeCloseTo(2, 0);
    // A tenth more is no marker.
    const found = effectOf(onScale(tests[0], 'linear'), { cutoffs, scale: 'linear' });
    expect(found.tests.filter((t) => t.padj < 0.05 && t.logfc >= found.cutoff).map((t) => t.gene).sort()).toEqual(['g0', 'g1', 'g2']);
  });

  it('is the difference in mean where they are scaled, which finds each type\'s markers', async () => {
    const tests = await markers(heldBlocks(cscFromDense(scaled)));
    for (const type of [0, 1, 2]) {
      const { tests: shown, cutoff, label } = effectOf(onScale(tests[type], 'difference'), { cutoffs, scale: 'difference' });
      expect(label).toBe('Difference');
      for (let g = 0; g < GENES; g++) {
        const [inside, outside] = means(scaled, g, type);
        expect(gene(shown, g).logfc).toBeCloseTo(inside - outside, 4);
      }
      const top = shown.filter((t) => t.padj < 0.05 && t.logfc >= cutoff).slice(0, 3).map((t) => t.gene).sort();
      expect(top).toEqual([0, 1, 2].map((i) => `g${3 * type + i}`));
    }
  });
});

const log2 = (values: number[][]) => values.map((row) => row.map((v) => Math.log2(1 + v)));

describe('a result an earlier version kept', () => {
  const kept = async (values: number[][]) => (await markers(heldBlocks(cscFromDense(values))))[0];

  it('says when its values were scaled, and shows the markers it missed', async () => {
    const tests = await kept(scaled);
    expect(tests.filter((t) => t.logfc >= 1)).toHaveLength(0);
    const effect = effectOf(tests, { cutoffs });
    expect(effect.fault).toMatch(/some are below zero/);
    expect(effect.tests.filter((t) => t.padj < 0.05 && t.logfc >= effect.cutoff).length).toBeGreaterThan(2);
  });

  it('says when they were never logged, and works the fold change out again', async () => {
    const bright = intensity.map((row) => row.map((v) => v * 10));
    const tests = await kept(bright);
    expect(gene(tests, 0).logfc).toBeGreaterThan(20);
    const effect = effectOf(tests, { cutoffs });
    expect(effect.fault).toMatch(/far too large/);
    const [inside, outside] = means(bright, 0, 0);
    expect(gene(effect.tests, 0).logfc).toBeCloseTo(Math.log2(inside / outside), 4);
  });

  it('is known by the dataset\'s values where its means don\'t tell', async () => {
    const tests = await kept(intensity);
    expect(effectOf(tests, { cutoffs }).fault).toBeNull();
    const effect = effectOf(tests, { cutoffs }, widenRange(NO_RANGE, cscFromDense(intensity)));
    expect(effect.fault).toMatch(/far too large/);
    const [inside, outside] = means(intensity, 0, 0);
    expect(gene(effect.tests, 0).logfc).toBeCloseTo(Math.log2(inside / outside), 4);
  });

  it('says when they were log2, and works the fold change out again', async () => {
    const tests = await kept(log2(intensity));
    const effect = effectOf(tests, { cutoffs }, NO_RANGE, 'log2');
    expect(effect.fault).toMatch(/1\.4 times too large/);
    expect(gene(tests, 0).logfc / gene(effect.tests, 0).logfc).toBeGreaterThan(1.2);
    expect(gene(effect.tests, 0).logfc).toBeCloseTo(2, 0);
  });

  it('is left as it was when its means could be of logged values', async () => {
    const tests = await kept(intensity.map((row) => row.map((v) => Math.log1p(v))));
    expect(effectOf(tests, { cutoffs })).toMatchObject({ tests, fault: null, label: 'log2FC', cutoff: 1 });
  });
});

describe('what the tested values are', () => {
  const matrix = (values: number[][]) => cscFromDense(values);
  const counts = matrix(intensity.map((row) => row.map(Math.round)));

  /** A test over `m`, then what the task settles on; `answer` is the button pressed if it asks. */
  async function settled(m: ExpressionMatrix, answer?: string): Promise<{ scale: ValueScale; asked: boolean; question: string; again: ValueScale }> {
    const blocks = heldBlocks(m);
    await markers(blocks);
    const box = document.createElement('div');
    const root = createRoot(box);
    let ask: ReturnType<typeof useValueScale>;
    const Task = () => {
      ask = useValueScale('store', { tableKey: 'table' } as never);
      return ask.question;
    };
    act(() => root.render(createElement(Task)));
    let scale: ValueScale | null = null;
    await act(async () => {
      void ask.settle(blocks).then((s) => { scale = s; });
    });
    const asked = scale === null;
    const question = box.textContent!;
    if (asked) await act(async () => [...box.querySelectorAll('button')].find((b) => b.textContent === answer)!.click());
    expect(box.querySelector('button')).toBeNull();
    const again = await ask!.settle(blocks);
    act(() => root.unmount());
    return { scale: scale!, asked, question, again };
  }

  it('is plain for counts, scaled values and large ones', async () => {
    expect(await settled(counts)).toMatchObject({ scale: 'log', asked: false });
    expect(await settled(matrix(scaled))).toMatchObject({ scale: 'difference', asked: false });
    expect(await settled(matrix(intensity))).toMatchObject({ scale: 'linear', asked: false });
  });

  it('is what the store says of values that could be either', async () => {
    uns = ['log1p'];
    expect(await settled(logNormalize(counts))).toMatchObject({ scale: 'log', asked: false });
  });

  it('is the log to the base the store records', async () => {
    uns = ['log1p'];
    base = '2';
    expect(await settled(matrix(log2(intensity)))).toMatchObject({ scale: 'log2', asked: false });
  });

  it('is asked for values above any natural log that could be log2', async () => {
    // 16-bit intensities, four times brighter in a type: log2(x + 1) reaches 16.
    const bright = log2(intensity.map((row) => row.map((v) => v * 1500)));
    const { highest } = widenRange(NO_RANGE, matrix(bright));
    expect(highest).toBeGreaterThan(13.8);
    expect(highest).toBeLessThan(16);
    const { scale, asked } = await settled(matrix(bright), 'Log2');
    expect({ scale, asked }).toEqual({ scale: 'log2', asked: true });
    const tests = await markers(heldBlocks(matrix(bright)));
    expect(gene(onScale(tests[0], scale), 0).logfc).toBeCloseTo(2, 0);
    // Neither does a record of a natural log hold for them.
    uns = ['log1p'];
    const again = await settled(matrix(bright), 'Log2');
    expect(again.asked).toBe(true);
    expect(again.question).toContain('records a natural log, but its highest values are too large for one');
    expect(again.question).not.toContain('doesn\'t say');
  });

  it('is asked when the store records a log to another base', async () => {
    uns = ['log1p'];
    base = '10';
    const { asked, question } = await settled(logNormalize(counts), 'Not sure');
    expect(asked).toBe(true);
    expect(question).toContain('records a log-transform that is neither natural log nor log2');
  });

  it('is asked, once, when the store doesn\'t say', async () => {
    const dim = matrix(intensity.map((row) => row.map((v) => v / 10)));
    expect(await settled(dim, 'Not log-transformed')).toMatchObject({ scale: 'linear', asked: true, again: 'linear', question: expect.stringContaining('doesn\'t say') });
    expect(await settled(logNormalize(counts), 'Natural log')).toMatchObject({ scale: 'log', asked: true, again: 'log' });
    expect(await settled(dim, 'Not sure')).toMatchObject({ scale: 'difference', asked: true, again: 'difference' });
  });

  it('is settled over every block of genes, not the first', async () => {
    // Only the last marker reaches above what a logged value could.
    const m = matrix(intensity.map((row) => row.map((v, g) => (g === GENES - 1 ? v * 10 : v / 10))));
    const blocks = heldBlocks(m, 9, 1000);
    expect(blocks.count).toBeGreaterThan(2);
    await markers(blocks);
    expect(blocks.range).toEqual(widenRange(NO_RANGE, m));
    expect(scaleOf(blocks.range!, null)).toBe('linear');
  });
});
