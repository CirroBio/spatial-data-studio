import { describe, expect, it } from 'vitest';
import { computeFault, conditionColumns, plotFault, type ConditionLevels } from './savedResults';
import type { AppState, HistEntry, PlotEntry } from '../types';

const KEY = 'custom.pseudobulk_deseq2';
const OLD = { squidpy: '1.8.2' };

const run = (params: Record<string, unknown>, over: Partial<HistEntry> = {}): HistEntry => ({
  id: 'c1', namespace: 'custom', function: 'pseudobulk_deseq2', status: 'completed', library_versions: OLD,
  params: { condition_key: 'condition', key_added: 'pseudobulk_de', ...params }, started_at: null, finished_at: null, ...over,
});
const drawn = (over: Partial<PlotEntry> = {}): PlotEntry => ({
  id: 'p1', namespace: 'custom', function: 'pseudobulk_deseq2_plot', status: 'drawn', library_versions: OLD,
  params: { key_added: 'pseudobulk_de' }, references: [], ...over,
});
const history = (...compute_history: HistEntry[]): AppState => ({ schema_version: 3, compute_history, plots: [], displays: [] });

const order = (...levels: string[]): ConditionLevels => new Map([['condition', levels]]);
const BY_NAME = order('case', 'control');

describe('computeFault', () => {
  // What the earlier version gave for a gene four times higher in KO: +1.99 with the column's
  // own order WT, KO, and -1.99 with KO, WT.
  it('goes by the order of the column, not of the names', () => {
    const ko = run({ tested_level: 'KO', ref_level: 'WT', shrink: true });
    expect(computeFault(ko, order('WT', 'KO'))).toBeNull();
    expect(computeFault(ko, order('KO', 'WT'))).toMatch(/reversed: a gene shown higher in “KO” is higher in “WT”.*p-values are right/);
  });

  it('goes by the first of the names for the reference when both were left blank', () => {
    expect(computeFault(run({}), order('KO', 'WT'))).toBeNull();
    expect(computeFault(run({}), order('WT', 'KO'))).toMatch(/shown higher in “WT” is higher in “KO”/);
  });

  it('names the condition compared with instead, among three', () => {
    const dose = run({ tested_level: 'C', ref_level: 'B' });
    expect(computeFault(dose, order('A', 'B', 'C'))).toMatch(/against “A” instead of “B”/);
    expect(computeFault(dose, order('B', 'A', 'C'))).toBeNull();
  });

  it('says that they may be reversed, and how to tell, when the order is not known', () => {
    const ko = run({ tested_level: 'KO', ref_level: 'WT' });
    for (const levels of [new Map([['condition', null]]), order('mutant', 'WT')]) {
      expect(computeFault(ko, levels)).toMatch(/may be reversed.*If log2FoldChange and stat have opposite signs, they are reversed/);
    }
    // Nothing while the column is being read.
    expect(computeFault(ko, new Map())).toBeNull();
  });

  it('is silent for a run that had no fault, or has been corrected', () => {
    const wrong = { tested_level: 'case', ref_level: 'control' };
    expect(computeFault(run({ ...wrong, shrink: false }), BY_NAME)).toBeNull();
    expect(computeFault(run(wrong, { library_versions: { ...OLD, [KEY]: '2' } }), BY_NAME)).toBeNull();
    expect(computeFault(run(wrong, { status: 'failed' }), BY_NAME)).toBeNull();
    expect(computeFault(run({}, { function: 'leiden' }), BY_NAME)).toBeNull();
  });

  it('speaks of Milo and the region test too', () => {
    expect(computeFault(run({}, { function: 'milo_differential_abundance' }), BY_NAME)).toMatch(/different numbers of cells/);
    expect(computeFault(run({ region_key: 'zone' }, { function: 'region_feature_kruskal' }), BY_NAME)).toMatch(/no value in “zone”/);
  });
});

describe('plotFault', () => {
  const wrong = run({ tested_level: 'case', ref_level: 'control' });

  it('says of a figure what is wrong with the result it was drawn from', () => {
    expect(plotFault(drawn(), history(wrong), BY_NAME)).toMatch(/are reversed/);
    expect(plotFault(drawn({ params: {} }), history(wrong), BY_NAME)).toMatch(/are reversed/);
    expect(plotFault(drawn({ params: { key_added: '' } }), history(wrong), BY_NAME)).toMatch(/are reversed/);
    expect(plotFault(drawn({ params: { key_added: 'other' } }), history(wrong), BY_NAME)).toBeNull();
    expect(plotFault(drawn({ status: 'invalidated' }), history(wrong), BY_NAME)).toBeNull();
  });

  it('still says so of the old figure once the result has been computed again', () => {
    const again = run({ tested_level: 'case', ref_level: 'control' }, { id: 'c2', library_versions: { ...OLD, [KEY]: '2' } });
    expect(plotFault(drawn(), history(wrong, again), BY_NAME)).toMatch(/are reversed/);
    expect(plotFault(drawn({ library_versions: { ...OLD, [`${KEY}_plot`]: '2' } }), history(wrong, again), BY_NAME)).toBeNull();
  });

  it('says so of a figure redrawn from an old Milo result', () => {
    const name = 'milo_differential_abundance';
    const plot = drawn({ function: `${name}_plot`, params: { key_added: 'milo' }, library_versions: { ...OLD, [`custom.${name}_plot`]: '2' } });
    expect(plotFault(plot, history(run({ key_added: 'milo' }, { function: name })), BY_NAME)).toMatch(/Its fold changes can be off/);
  });
});

it('reads the order of no more columns than an earlier pseudobulk run compared', () => {
  const now = run({ condition_key: 'dose' }, { library_versions: { ...OLD, [KEY]: '2' } });
  expect(conditionColumns(history(run({}), run({}), now, run({ condition_key: 'x' }, { function: 'milo_differential_abundance' })))).toEqual(['condition']);
});
