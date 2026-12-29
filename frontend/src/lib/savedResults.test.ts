import { describe, expect, it } from 'vitest';
import { computeFault, conditionColumns, matrixFault, matrixPlotFault, plotFault, type ConditionLevels } from './savedResults';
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

  it('speaks of the other corrected steps too', () => {
    expect(computeFault(run({}, { function: 'milo_differential_abundance' }), BY_NAME)).toMatch(/different numbers of cells/);
    expect(computeFault(run({}, { function: 'cellular_neighborhoods' }), BY_NAME)).toMatch(/few different mixes of types/);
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

describe('a step that may have left the expression matrix as it was', () => {
  const COUNTS = { whole: true, lowest: 0 };
  const LOGGED = { whole: false, lowest: 0 };
  const step = (key: string, params: Record<string, unknown> = {}, over: Partial<HistEntry> = {}): HistEntry => {
    const [, namespace, name] = /^(.*)\.(\w+)$/.exec(key)!;
    return { ...run({}), id: key, namespace, function: name, params, ...over };
  };
  const read = step('io.xenium');
  const normalize = step('sc.pp.normalize_total');
  const log = step('sc.pp.log1p');
  const pca = step('sc.pp.pca');
  const markers = step('sc.tl.rank_genes_groups', { groupby: 'leiden' });

  it('says so while the values are whole numbers, and what to run again', () => {
    const state = history(read, normalize, log, pca);
    for (const h of [normalize, log]) {
      expect(matrixFault(h, state, COUNTS)).toMatch(/may have done nothing: the expression values are whole numbers.*Run sc\.pp\.normalize_total and sc\.pp\.log1p again, in that order, then every step after\./);
    }
    expect(matrixFault(normalize, state, LOGGED)).toBeNull();
    expect(matrixFault(normalize, state, null)).toBeNull();
  });

  it('says so of the steps after it that read the matrix, and of no other', () => {
    const before = step('sc.pp.pca');
    const neighbors = step('sc.pp.neighbors');
    const failed = step('sc.pp.pca', {}, { status: 'failed' });
    const ofLayer = step('sc.tl.rank_genes_groups', { layer: 'log' });
    const ofCounts = step('sc.pp.highly_variable_genes', { flavor: 'seurat_v3' });
    const annotated = step('custom.celltypist_annotate', { normalize: true });
    const asTheyAre = step('custom.celltypist_annotate', { normalize: false });
    const state = history(read, before, normalize, log, pca, neighbors, failed, ofLayer, ofCounts, annotated, asTheyAre, markers);
    for (const h of [pca, asTheyAre, markers]) expect(matrixFault(h, state, COUNTS)).toMatch(/may have read raw values: sc\.pp\.normalize_total and sc\.pp\.log1p ran before it/);
    for (const h of [read, before, neighbors, failed, ofLayer, ofCounts, annotated]) expect(matrixFault(h, state, COUNTS)).toBeNull();
    expect(matrixFault(pca, state, LOGGED)).toBeNull();
  });

  it('is silent for a step that failed, or that rewrote a layer', () => {
    for (const h of [step('sc.pp.log1p', {}, { status: 'failed' }), step('sc.pp.log1p', { layer: 'counts' })]) {
      const state = history(read, h, pca);
      for (const each of [h, pca]) expect(matrixFault(each, state, COUNTS)).toBeNull();
    }
  });

  it('is silent once an import has brought another matrix', () => {
    const state = history(read, normalize, pca, step('io.xenium', {}, { id: 'again' }));
    for (const h of [normalize, pca]) expect(matrixFault(h, state, COUNTS)).toBeNull();
    // A store this app saved brings the matrix of the steps listed before its import.
    expect(matrixFault(normalize, history(read, normalize, step('io.read_zarr')), COUNTS)).toMatch(/may have done nothing/);
  });

  it('knows a scaling that did nothing to normalized values by the lack of any below zero', () => {
    const scale = step('sc.pp.scale');
    const state = history(read, normalize, log, scale, pca);
    expect(matrixFault(scale, state, LOGGED)).toMatch(/none of the expression values is below zero.*Run sc\.pp\.scale again, then every step after\./);
    expect(matrixFault(pca, state, LOGGED)).toMatch(/sc\.pp\.scale ran before it/);
    expect(matrixFault(log, state, LOGGED)).toBeNull();
    expect(matrixFault(scale, state, { whole: false, lowest: -2 })).toBeNull();
    const uncentered = step('sc.pp.scale', { zero_center: false });
    expect(matrixFault(uncentered, history(read, uncentered), LOGGED)).toBeNull();
  });

  it('still asks for the steps of the old values once the matrix is right, until each has run again', () => {
    const again = (h: HistEntry) => ({ ...h, id: `${h.id} again` });
    const half = history(read, normalize, log, pca, markers, again(normalize));
    expect(matrixFault(log, half, LOGGED)).toMatch(/sc\.pp\.normalize_total ran again after this/);
    const state = history(read, normalize, log, pca, markers, again(normalize), again(log), again(pca));
    expect(matrixFault(markers, state, LOGGED)).toMatch(/ran again after this, so this is of the values from before/);
    for (const h of state.compute_history.filter((each) => each !== markers)) expect(matrixFault(h, state, LOGGED)).toBeNull();
  });

  it('says so of a figure that shows the matrix', () => {
    const state = history(read, normalize, log, pca);
    const gene = drawn({ namespace: 'pl', function: 'spatial_scatter', references: ['X:EPCAM'] });
    const dots = drawn({ namespace: 'sc.pl', function: 'rank_genes_groups_dotplot' });
    for (const plot of [gene, dots]) {
      expect(matrixPlotFault(plot, state, COUNTS)).toMatch(/may show raw values.*Then draw this again/);
      expect(matrixPlotFault(plot, state, LOGGED)).toBeNull();
      expect(matrixPlotFault({ ...plot, status: 'invalidated' }, state, COUNTS)).toBeNull();
      expect(matrixPlotFault(plot, history(read, pca), COUNTS)).toBeNull();
    }
    expect(matrixPlotFault(drawn({ references: ['obs:leiden'] }), state, COUNTS)).toBeNull();
  });
});
