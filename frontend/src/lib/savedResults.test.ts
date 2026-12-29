import { describe, expect, it } from 'vitest';
import { computeFault, conditionColumns, matrixFault, matrixPlotFault, plotFault, type ConditionLevels, type MatrixValues } from './savedResults';
import HISTORIES from './savedResults.histories.json';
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

const step = (key: string, params: Record<string, unknown> = {}, over: Partial<HistEntry> = {}): HistEntry => {
  const [, namespace, name] = /^(.*)\.(\w+)$/.exec(key)!;
  return { ...run({}), id: key, namespace, function: name, params, ...over };
};
const keyOf = (h: HistEntry) => `${h.namespace}.${h.function}`;
/** The step as this version runs it. */
const now = (h: HistEntry, over: Partial<HistEntry> = {}): HistEntry => ({
  ...h, id: `${h.id} now`, library_versions: { ...OLD, [keyOf(h)]: '1' }, ...over,
});
/** The step as the backend marks it on opening a file whose matrix shows no sign of it. */
const marked = (h: HistEntry): HistEntry => ({ ...h, library_versions: { ...OLD, [keyOf(h)]: '0' } });
/** What is said of each step, by its place in the history; null values as in a session. */
const said = (compute_history: HistEntry[], values: MatrixValues | null = null) => {
  const state = history(...compute_history);
  return compute_history.map((h) => matrixFault(h, state, values));
};

const read = step('io.xenium');
const normalize = step('sc.pp.normalize_total');
const log = step('sc.pp.log1p');
const scale = step('sc.pp.scale');
const pca = step('sc.pp.pca');
const markers = step('sc.tl.rank_genes_groups', { groupby: 'leiden' });

describe('a step that may have left the expression matrix as it was', () => {
  const COUNTS = { whole: true, lowest: 0 };
  const LOGGED = { whole: false, lowest: 0 };

  it('says so while the values are whole numbers, and what to run again', () => {
    const [, ...both] = said([read, normalize, log], COUNTS);
    expect(both[1]).toMatch(/Run sc\.pp\.normalize_total again/);
    for (const text of both) {
      expect(text).toMatch(/may have done nothing\. Versions 1\.9\.0 and earlier.*Run (this|sc\.pp\.normalize_total) again, then every step that first ran after it, once each and in the order they first ran\./);
    }
    expect(said([read, normalize, log], LOGGED)).toEqual([null, null, null]);
    expect(said([read, normalize, log])).toEqual([null, null, null]);
    expect(said([read, marked(normalize), marked(log)])).toEqual([null, ...both]);
    expect(said([read, now(normalize), now(log)], COUNTS)).toEqual([null, null, null]);
  });

  it('says so of the steps after it that read the matrix, and of no other', () => {
    const reading = [
      pca, markers, step('custom.celltypist_annotate', { normalize: false }), step('sc.pp.neighbors', { use_rep: 'X' }), step('sc.tl.tsne', { use_rep: 'X' }),
      step('gr.spatial_autocorr'), step('gr.ligrec', { use_raw: false }), step('gr.calculate_niche', { flavor: 'utag' }), step('gr.calculate_niche', { flavor: 'cellcharter' }),
    ];
    const others = [
      step('sc.pp.neighbors'), step('sc.pp.pca', { n_comps: 9 }, { status: 'failed' }), step('sc.tl.rank_genes_groups', { layer: 'log' }),
      step('sc.pp.highly_variable_genes', { flavor: 'seurat_v3' }), step('custom.celltypist_annotate', { normalize: true }),
      step('gr.spatial_autocorr', { attr: 'obs' }), step('sc.tl.rank_genes_groups', { use_raw: true }), step('gr.ligrec'), step('gr.ligrec', { use_raw: true }),
      step('gr.calculate_niche', { flavor: 'neighborhood' }), step('gr.calculate_niche', { flavor: 'cellcharter', use_rep: 'X_pca' }),
    ];
    for (const h of reading) expect(said([read, normalize, log, h], COUNTS)[3]).toMatch(/may have read raw values: sc\.pp\.normalize_total and sc\.pp\.log1p ran before it/);
    for (const h of others) expect(said([read, normalize, log, h], COUNTS)[3]).toBeNull();
    expect(said([read, pca, normalize], COUNTS)[1]).toBeNull();
    expect(said([read, normalize, log, pca], LOGGED)[3]).toBeNull();
  });

  it('is silent for a step that failed, and once an import has brought another matrix', () => {
    expect(said([read, step('sc.pp.log1p', {}, { status: 'failed' }), pca], COUNTS)).toEqual([null, null, null]);
    expect(said([read, normalize, step('io.xenium', {}, { id: 'again' }), pca], COUNTS)[3]).toBeNull();
    // A store this app saved brings the matrix of the steps listed before its import.
    expect(said([read, normalize, step('io.read_zarr'), pca], COUNTS)[3]).toMatch(/may have read raw values/);
  });

  it('knows a scaling that did nothing to normalized values by the lack of any below zero', () => {
    const [, , ofLog, ofScale, ofPca] = said([read, normalize, log, scale, pca], LOGGED);
    expect(ofScale).toMatch(/may have done nothing.*Run this again, then every step/);
    expect(ofPca).toMatch(/sc\.pp\.scale ran before it.*Run sc\.pp\.scale again, then every step/);
    expect(ofLog).toBeNull();
    expect(said([read, scale], { whole: false, lowest: -2 })[1]).toBeNull();
    expect(said([read, step('sc.pp.scale', { zero_center: false })], LOGGED)[1]).toBeNull();
  });

  it('keeps saying so after a step that changes the matrix, which running them again no longer puts right', () => {
    const old = [read, marked(normalize), marked(log), pca, markers];
    const after = said([...old, now(scale)]);
    expect(said(old).map(Boolean)).toEqual([false, true, true, true, true]);
    expect(after.map(Boolean)).toEqual([false, true, true, true, true, true]);
    for (const text of after.slice(1)) {
      expect(text).toMatch(/(This|sc\.pp\.scale) has changed the values since, so open the data from before sc\.pp\.scale\. There, run (this|sc\.pp\.normalize_total) again, then every step/);
    }
    // Normalized values can't come of scaled ones.
    expect(said([...old, now(scale), now(normalize), now(log), now(pca)]).map(Boolean)).toEqual([false, ...Array(8).fill(true)]);
    expect(said([...old, now(scale), step('io.xenium', {}, { id: 'again' }), now(normalize), now(pca)]).slice(-2)).toEqual([null, null]);
  });

  it('is silent of the steps run as it says, and of those they replace', () => {
    const old = [read, marked(normalize), marked(log), marked(scale), pca, markers];
    // Without scaling again, which is the user's choice once the values are normalized anew.
    const redone = [now(normalize), now(log), now(pca), now(markers)];
    expect(said([...old, ...redone])).toEqual(Array(10).fill(null));
    const half = said([...old, ...redone.slice(0, 1)]);
    expect(half[6]).toBeNull();
    expect(half[1]).toBeNull();
    expect(half[2]).toMatch(/Run this again/);
    // The log without the total counts put right first.
    expect(said([...old, now(log)])[6]).toMatch(/sc\.pp\.normalize_total ran before it.*This has changed the values since, so open the data from before the second run of sc\.pp\.log1p\. There, run sc\.pp\.normalize_total again/);
    // Until each has run again, the old ones are still of the raw values.
    const without = said([...old, ...redone.slice(0, 3)]);
    expect(without[5]).toMatch(/may have read raw values.*Run sc\.pp\.scale again, then every step/);
    expect(without[4]).toBeNull();
    // Results from before it scaled are of values that scaling again has changed.
    const early = [read, marked(normalize), marked(log), markers, marked(scale)];
    expect(said([...early, now(normalize), now(log)])[3]).toMatch(/Run this again/);
    expect(said([...early, now(normalize), now(log), now(scale)])[3]).toMatch(/sc\.pp\.scale has changed the values since, so open the data from before the second run of sc\.pp\.scale\. There, run this again/);
  });

  it('keeps a result that another run left in place', () => {
    const score = (score_name: string) => step('sc.tl.score_genes', { score_name }, { structural_diff: { obs: [score_name] } });
    const texts = said([read, marked(normalize), score('a'), score('b'), now(normalize), now(score('a'))]);
    expect(texts[2]).toBeNull();
    expect(texts[3]).toMatch(/may have read raw values/);
  });

  it('asks for the steps of the old values when a file that was put right says nothing of it', () => {
    const again = (h: HistEntry) => ({ ...h, id: `${h.id} again` });
    const texts = said([read, normalize, log, pca, markers, again(normalize), again(log), again(pca)], LOGGED);
    expect(texts[4]).toMatch(/ran again after this, so this may be of the values from before\. Run this again/);
    expect(texts.filter(Boolean)).toHaveLength(1);
    // Those that such a file lists in full, in the order they first ran, are of the right values.
    const old = [normalize, log, markers, step('sc.pp.regress_out'), scale];
    expect(said([read, ...old, ...old.map(again)], { whole: false, lowest: -2 })).toEqual(Array(11).fill(null));
  });

  it('takes a normalization repeated before the log for no harm', () => {
    const old = [read, marked(normalize), marked(log), pca];
    expect(said([...old, now(normalize), now(normalize), now(log), now(pca)])).toEqual(Array(8).fill(null));
    expect(said([...old, now(normalize), now(normalize)])[2]).toMatch(/Run this again/);
  });

  it('says so of a figure that shows the matrix, by when it was drawn', () => {
    const at = (h: HistEntry, minute: number) => ({ ...h, finished_at: `2026-12-29T10:0${minute}:00.123456+00:00` });
    const figure = (minute: number, over: Partial<PlotEntry>) => drawn({ started_at: `2026-12-29T10:0${minute}:30+00:00`, ...over });
    const old = [at(read, 0), at(marked(normalize), 1), at(marked(log), 1), at(markers, 2)];
    const redone = [at(now(normalize), 4), at(now(log), 5)];
    const gene = { namespace: 'pl', function: 'spatial_scatter', references: ['X:EPCAM'] };
    const dots = { namespace: 'sc.pl', function: 'rank_genes_groups_dotplot' };
    for (const kind of [gene, dots]) {
      expect(matrixPlotFault(figure(3, kind), history(...old), null)).toMatch(/may show raw values.*Run sc\.pp\.normalize_total again.*Then draw this again\./);
      expect(matrixPlotFault(figure(3, { ...kind, status: 'invalidated' }), history(...old, at(now(scale), 4)), null)).toMatch(/may show raw values/);
      expect(matrixPlotFault(figure(3, kind), history(...old, ...redone), null)).toMatch(/Run sc\.tl\.rank_genes_groups again.*Then draw this again\./);
      expect(matrixPlotFault(figure(3, kind), history(...old, ...redone, at(now(markers), 6)), null)).toMatch(/without changing the data\. Draw this again\./);
      // Where the data was scaled after the figure was drawn, it is drawn again before that.
      const scaled = [...old, at(marked(scale), 4)];
      const again = [at(now(normalize), 5), at(now(log), 6), at(now(markers), 7)];
      expect(matrixPlotFault(figure(3, kind), history(...scaled), null)).toMatch(/Then draw this again, before sc\.pp\.scale\./);
      expect(matrixPlotFault(figure(3, kind), history(...scaled, ...again), null)).toMatch(/\. Draw this again, before sc\.pp\.scale\./);
      expect(matrixPlotFault(figure(3, kind), history(...scaled, ...again, at(now(scale), 8)), null)).toMatch(/open the data from before the second run of sc\.pp\.scale, and draw this again there\./);
      expect(matrixPlotFault(figure(3, kind), history(at(read, 0), at(now(markers), 2)), null)).toBeNull();
    }
    expect(matrixPlotFault(figure(6, gene), history(...old, ...redone), null)).toBeNull();
    // Redrawn, but from the markers of the raw values.
    expect(matrixPlotFault(figure(6, dots), history(...old, ...redone), null)).toMatch(/may show raw values/);
    expect(matrixPlotFault(figure(7, dots), history(...old, ...redone, at(now(markers), 6)), null)).toBeNull();
    expect(matrixPlotFault(figure(3, { references: ['obs:leiden'] }), history(...old), null)).toBeNull();
  });
});

describe('a step that left a layer or an embedding as it was', () => {
  const ofLayer = (h: HistEntry) => ({ ...h, params: { ...h.params, layer: 'counts' } });
  const logged = step('sc.pp.log1p', { layer: 'counts' }, { structural_diff: { uns: ['log1p'] } });

  it('says so by what the step recorded, and of the steps that read it', () => {
    const [ofLog, ofPca, ofMatrix] = said([logged, ofLayer(pca), pca]);
    expect(ofLog).toMatch(/did nothing to “counts”\. Versions 1\.23\.0 and earlier.*Run this again, then every step that first ran after it and used “counts” or a result made from it, once each and in the order they first ran\.$/);
    expect(ofPca).toMatch(/read “counts” without sc\.pp\.log1p, which ran before it but did nothing/);
    expect(ofMatrix).toBeNull();
    expect(said([step('sc.pp.scale', { obsm: 'X_pca' }, { structural_diff: {} })])[0]).toMatch(/did nothing to “X_pca”/);
  });

  it('is silent for one that changed it, or that this version ran', () => {
    const changed = { ...logged, structural_diff: { layers: ['counts'], uns: ['log1p'] } };
    for (const h of [changed, now(logged)]) expect(said([h, ofLayer(pca)])).toEqual([null, null]);
    expect(said([logged, ofLayer(pca), now(logged), now(ofLayer(pca))])).toEqual([null, null, null, null]);
  });
});

// backend/test_e2e.py computes what each of these comes to.
describe('following what is said of an old history', () => {
  interface Listed { step: string; params: Record<string, unknown> }
  const REWRITE = /^sc\.pp\.(normalize_total|log1p|scale|regress_out)$/;
  const madeBy = ({ step: key, params }: Listed, i: number, old: boolean): HistEntry => {
    const of: Record<string, string[]> = params.layer ? { layers: [params.layer as string] } : {};
    const done = step(key, params, { id: `${key} ${i} ${old}`, structural_diff: REWRITE.test(key) ? (old ? {} : of) : { uns: [key] } });
    return !REWRITE.test(key) ? done : !old ? { ...now(done), id: done.id } : params.layer ? done : { ...marked(done), id: done.id };
  };
  const same = (a: Listed, b: Listed) => a.step === b.step && JSON.stringify(a.params) === JSON.stringify(b.params);
  const asListed = (h: HistEntry): Listed => ({ step: keyOf(h), params: h.params });
  const onlyOnce = (steps: Listed[]) => steps.filter((each, i) => steps.findIndex((first) => same(first, each)) === i);
  const SAYS = /Run (?:this|(\S+)(?: on “(.+?)”)?) again, then every step that first ran after (it|sc\.pp\.highly_variable_genes)(?: and used “(.+?)” or a result made from it)?, once each and in the order they first ran\.(?: Leave out (.+?), which has already been done\.)?( But run sc\.pp\.pca after sc\.pp\.highly_variable_genes, since it uses the genes that last chose\.)?/;

  /** The steps that what is said of `h` tells to run. */
  const told = (compute_history: HistEntry[], h: HistEntry): Listed[] => {
    const text = matrixFault(h, history(...compute_history), null)!;
    const [, key, layer, after, only, leaveOut, genesFirst] = SAYS.exec(text) ?? [];
    expect(text).toMatch(SAYS);
    const steps = onlyOnce(compute_history.map(asListed));
    const from = steps.findIndex((each) => (key ? each.step === key && each.params.layer === layer : same(each, asListed(h))));
    const next = after === 'it' ? from : steps.findIndex((each) => each.step === after);
    const toRun = [steps[from], ...steps.slice(next + 1)].filter((each) => (!only || each.params.layer === only)
      && !leaveOut?.split(/, | and /).includes(`${each.step}${each.params.layer ? ` on “${each.params.layer}”` : ''}`));
    if (genesFirst) {
      const [ofGenes] = toRun.splice(toRun.findIndex((each) => each.step === 'sc.pp.pca'), 1);
      toRun.splice(toRun.findIndex((each) => each.step === 'sc.pp.highly_variable_genes') + 1, 0, ofGenes);
    }
    return toRun;
  };

  it.each(HISTORIES)('$name', ({ ran, rerun }: { ran: Listed[]; rerun: Listed[] }) => {
    const old = ran.map((each, i) => madeBy(each, i, true));
    const target = (h: HistEntry) => h.params.layer;
    const wrong = old.filter((_, i) => said(old)[i]);
    expect(wrong).toEqual(old);
    // All at once, from the notice of any step.
    for (const h of wrong.filter((each) => target(each) === target(old[0]))) expect(told(old, h)).toEqual(rerun);
    expect(said([...old, ...rerun.map((each, i) => madeBy(each, ran.length + i, false))]).filter(Boolean)).toEqual([]);

    // One at a time, going by what is said after each, whichever step is asked.
    for (const pick of [0, -1]) {
      const all = [...old];
      for (;;) {
        const marks = all.filter((_, i) => said(all)[i]);
        if (!marks.length) break;
        all.push(madeBy(told(all, marks[pick < 0 ? marks.length - 1 : 0])[0], all.length, false));
        expect(all.length).toBeLessThanOrEqual(ran.length + rerun.length);
      }
      const again = all.slice(ran.length).map(asListed);
      if (pick === 0 || !rerun.some((each) => each.params.layer)) expect(again).toEqual(rerun.slice(0, again.length));
    }
  });
});
