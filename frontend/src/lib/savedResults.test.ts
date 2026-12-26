import { describe, expect, it } from 'vitest';
import { computeFault, plotFault } from './savedResults';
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

describe('computeFault', () => {
  it('says the sign is reversed when the tested condition sorts first', () => {
    expect(computeFault(run({ tested_level: 'case', ref_level: 'control' }))).toMatch(/sign is reversed.*“case” is higher in “control”.*p-values are right/);
    expect(computeFault(run({ tested_level: 'KO', ref_level: 'WT', shrink: true }))).toMatch(/sign is reversed/);
  });

  it('says what to check when the reference sorts first or was inferred', () => {
    expect(computeFault(run({ tested_level: 'treated', ref_level: 'control' }))).toMatch(/wrong if that isn't the reference level/);
    expect(computeFault(run({}))).toMatch(/first level of “condition”/);
  });

  it('is silent for a run that had no fault, or has been corrected', () => {
    const wrong = { tested_level: 'case', ref_level: 'control' };
    expect(computeFault(run({ ...wrong, shrink: false }))).toBeNull();
    expect(computeFault(run(wrong, { library_versions: { ...OLD, [KEY]: '2' } }))).toBeNull();
    expect(computeFault(run(wrong, { status: 'failed' }))).toBeNull();
    expect(computeFault(run({}, { function: 'leiden' }))).toBeNull();
  });

  it('speaks of Milo and the region test too', () => {
    expect(computeFault(run({}, { function: 'milo_differential_abundance' }))).toMatch(/different numbers of cells/);
    expect(computeFault(run({ region_key: 'zone' }, { function: 'region_feature_kruskal' }))).toMatch(/no value in “zone”/);
  });
});

describe('plotFault', () => {
  const wrong = run({ tested_level: 'case', ref_level: 'control' });

  it('says of a figure what is wrong with the result it was drawn from', () => {
    expect(plotFault(drawn(), history(wrong))).toMatch(/sign is reversed/);
    expect(plotFault(drawn({ params: {} }), history(wrong))).toMatch(/sign is reversed/);
    expect(plotFault(drawn({ params: { key_added: 'other' } }), history(wrong))).toBeNull();
    expect(plotFault(drawn({ status: 'invalidated' }), history(wrong))).toBeNull();
  });

  it('still says so of the old figure once the result has been computed again', () => {
    const again = run({ tested_level: 'case', ref_level: 'control' }, { id: 'c2', library_versions: { ...OLD, [KEY]: '2' } });
    expect(plotFault(drawn(), history(wrong, again))).toMatch(/sign is reversed/);
    expect(plotFault(drawn({ library_versions: { ...OLD, [`${KEY}_plot`]: '2' } }), history(wrong, again))).toBeNull();
  });

  it('says so of a figure redrawn from an old Milo result', () => {
    const name = 'milo_differential_abundance';
    const plot = drawn({ function: `${name}_plot`, params: { key_added: 'milo' }, library_versions: { ...OLD, [`custom.${name}_plot`]: '2' } });
    expect(plotFault(plot, history(run({ key_added: 'milo' }, { function: name })))).toMatch(/Its fold changes can be off/);
  });
});
