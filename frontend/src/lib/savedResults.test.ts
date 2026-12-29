import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { computeFault, conditionColumns, matrixFault, matrixPlotFault, plotFault, type ConditionLevels, type MatrixValues } from './savedResults';
import CASES from './savedResults.cases.json';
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
    for (const text of both) {
      expect(text).toMatch(/may have done nothing\. Versions 1\.9\.0 and earlier.*Run these again, in this order: sc\.pp\.normalize_total, sc\.pp\.log1p\. If the raw values/);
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
    expect(ofScale).toMatch(/may have done nothing.*Run these again, in this order: sc\.pp\.scale, sc\.pp\.pca\./);
    expect(ofPca).toMatch(/sc\.pp\.scale ran before it.*in this order: sc\.pp\.scale, sc\.pp\.pca\./);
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
      expect(text).toMatch(/Running steps again here can't put this right: start a new analysis from the original data\./);
    }
    // Normalized values can't come of scaled ones.
    expect(said([...old, now(scale), now(normalize), now(log), now(pca)]).map(Boolean)).toEqual([false, ...Array(8).fill(true)]);
    expect(said([...old, now(scale), step('io.xenium', {}, { id: 'again' }), now(normalize), now(pca)]).slice(-2)).toEqual([null, null]);
  });

  it('is silent of the steps run as it says, and of those they replace', () => {
    const old = [read, marked(normalize), marked(log), marked(scale), pca, markers];
    const redone = [now(normalize), now(log), now(scale), now(pca), now(markers)];
    expect(said([...old, ...redone])).toEqual(Array(11).fill(null));
    const half = said([...old, redone[0]]);
    expect(half.map(Boolean)).toEqual([false, false, true, true, true, true, false]);
    expect(half[2]).toMatch(/in this order: sc\.pp\.log1p, sc\.pp\.scale, sc\.pp\.pca, sc\.tl\.rank_genes_groups\./);
    // The log without the total counts put right first.
    expect(said([...old, redone[1]])[6]).toMatch(/sc\.pp\.normalize_total.* ran before it.*start a new analysis/);
    // Until each has run again, the old ones are still of the raw values, and new ones of unscaled.
    expect(said([...old, ...redone.slice(0, 4)])[5]).toMatch(/may have read raw values.*Run sc\.tl\.rank_genes_groups again\./);
    expect(said([...old, redone[0], redone[1], redone[3]])[8]).toMatch(/sc\.pp\.scale ran before it.*in this order: sc\.pp\.scale, sc\.pp\.pca, sc\.tl\.rank_genes_groups\./);
    // A result from before it scaled is of values that scaling again has changed.
    const early = [read, marked(normalize), marked(log), markers, marked(scale)];
    expect(said([...early, redone[0], redone[1]])[3]).toMatch(/in this order: sc\.tl\.rank_genes_groups, sc\.pp\.scale\./);
    expect(said([...early, ...redone.slice(0, 3)])[3]).toMatch(/start a new analysis/);
    expect(said([...early, ...redone.slice(0, 3), redone[4]])).toEqual(Array(9).fill(null));
  });

  it('repeats a result where it last ran, and what is made from it with it', () => {
    const cluster = step('custom.leiden', {}, { structural_diff: { obs: ['leiden'] } });
    const second = { ...pca, id: 'pca again' };
    const texts = said([read, marked(normalize), marked(log), pca, marked(scale), second, step('sc.pp.neighbors'), cluster, markers]);
    expect(texts[1]).toMatch(/in this order: sc\.pp\.normalize_total, sc\.pp\.log1p, sc\.pp\.scale, sc\.pp\.pca, sc\.pp\.neighbors, custom\.leiden, sc\.tl\.rank_genes_groups\./);
    expect(texts.map(Boolean)).toEqual([false, true, true, true, true, true, false, false, true]);
  });

  it('puts PCA after the variable genes, unless the values change between the two', () => {
    const genes = step('sc.pp.highly_variable_genes');
    expect(said([marked(normalize), marked(log), pca, genes])[0]).toMatch(/in this order: sc\.pp\.normalize_total, sc\.pp\.log1p, sc\.pp\.highly_variable_genes, sc\.pp\.pca\. PCA uses the most recently chosen variable genes, so it comes after them\./);
    expect(said([marked(normalize), pca, marked(log), genes])[0]).toMatch(/start a new analysis/);
    // Normalized, but by the genes chosen from the raw values.
    expect(said([marked(normalize), genes, now(normalize), pca])[3]).toMatch(/used variable genes that may have been chosen from raw values.*in this order: sc\.pp\.highly_variable_genes, sc\.pp\.pca\./);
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
    expect(texts[4]).toMatch(/may have read raw values.*Run sc\.tl\.rank_genes_groups again\./);
    expect(texts.filter(Boolean)).toHaveLength(1);
    // Those that such a file lists in full, in the order they first ran, are of the right values.
    const old = [normalize, log, markers, step('sc.pp.regress_out'), scale];
    expect(said([read, ...old, ...old.map(again)], { whole: false, lowest: -2 })).toEqual(Array(11).fill(null));
  });

  it('takes a normalization repeated before the log for no harm', () => {
    const old = [read, marked(normalize), marked(log), pca];
    expect(said([...old, now(normalize), now(normalize), now(log), now(pca)])).toEqual(Array(8).fill(null));
    expect(said([...old, now(normalize), now(normalize)])[2]).toMatch(/in this order: sc\.pp\.log1p, sc\.pp\.pca\./);
  });

  it('says so of a figure that shows the matrix, by when it was drawn', () => {
    const at = (h: HistEntry, minute: number) => ({ ...h, finished_at: `2026-12-29T10:0${minute}:00.123456+00:00` });
    const figure = (minute: number, over: Partial<PlotEntry>) => drawn({ started_at: `2026-12-29T10:0${minute}:30+00:00`, ...over });
    const old = [at(read, 0), at(marked(normalize), 1), at(marked(log), 1), at(markers, 2)];
    const redone = [at(now(normalize), 4), at(now(log), 5)];
    const gene = { namespace: 'pl', function: 'spatial_scatter', references: ['X:EPCAM'] };
    const dots = { namespace: 'sc.pl', function: 'rank_genes_groups_dotplot' };
    const ofFigure = (plot: PlotEntry, ...steps: HistEntry[]) => matrixPlotFault(plot, { ...history(...steps), plots: [plot] }, null);
    for (const kind of [gene, dots]) {
      const name = kind === gene ? 'pl.spatial_scatter' : 'sc.pl.rank_genes_groups_dotplot';
      const early = figure(3, kind);
      expect(ofFigure(early, ...old)).toMatch(new RegExp(`may show raw values.*in this order: sc.pp.normalize_total, sc.pp.log1p, sc.tl.rank_genes_groups, ${name}\\.`));
      expect(ofFigure(figure(3, { ...kind, status: 'invalidated' }), ...old, at(now(scale), 4))).toMatch(/may show raw values.*start a new analysis/);
      expect(ofFigure(early, ...old, ...redone)).toMatch(new RegExp(`in this order: sc.tl.rank_genes_groups, ${name}\\.`));
      expect(ofFigure(early, ...old, ...redone, at(now(markers), 6))).toMatch(new RegExp(`Run ${name} again\\.`));
      // Where the data was scaled after the figure was drawn, it is drawn again before that.
      const scaled = [...old, at(marked(scale), 4)];
      const again = [at(now(normalize), 5), at(now(log), 6), at(now(markers), 7)];
      expect(ofFigure(early, ...scaled)).toMatch(new RegExp(`${name}, sc.pp.scale\\.`));
      expect(ofFigure(early, ...scaled, ...again, at(now(scale), 8))).toMatch(/A later step has changed the values since, so drawing this again shows the values as they are now\./);
      expect(ofFigure(early, at(read, 0), at(now(markers), 2))).toBeNull();
      // Its steps say to draw it too.
      expect(matrixFault(old[1], { ...history(...old), plots: [early] }, null)).toMatch(new RegExp(`${name}\\.`));
    }
    expect(ofFigure(figure(6, gene), ...old, ...redone)).toBeNull();
    // Redrawn, but from the markers of the raw values.
    expect(ofFigure(figure(6, dots), ...old, ...redone)).toMatch(/shows marker genes that may have been found from raw values/);
    expect(ofFigure(figure(7, dots), ...old, ...redone, at(now(markers), 6))).toBeNull();
    expect(ofFigure(figure(3, { references: ['obs:leiden'] }), ...old)).toBeNull();
  });
});

describe('a step that left a layer or an embedding as it was', () => {
  const ofLayer = (h: HistEntry) => ({ ...h, params: { ...h.params, layer: 'counts' } });
  const logged = step('sc.pp.log1p', { layer: 'counts' }, { structural_diff: { uns: ['log1p'] } });

  it('says so by what the step recorded, and of the steps that read it', () => {
    const [ofLog, ofPca, ofMatrix] = said([logged, ofLayer(pca), pca]);
    expect(ofLog).toMatch(/did nothing to “counts”\. Versions 1\.23\.0 and earlier.*Run these again, in this order: sc\.pp\.log1p, sc\.pp\.pca\. Then repeat the steps that used their results\.$/);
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

// Every history of up to so many steps, by the rules alone. backend/test_e2e.py goes through
// the same ones, and computes a few of them.
const LONGEST = 5;

describe('every short history', { timeout: 60_000 }, () => {
  const STEPS: Record<string, string> = {
    n: 'sc.pp.normalize_total', l: 'sc.pp.log1p', s: 'sc.pp.scale', h: 'sc.pp.highly_variable_genes', p: 'sc.pp.pca', m: 'sc.tl.rank_genes_groups',
  };
  const LETTERS = new Map(Object.entries(STEPS).map(([letter, key]) => [key, letter]));
  const isRewrite = (letter: string) => 'nls'.includes(letter.toLowerCase());
  /** In small letters, the steps an old version ran, whose n, l and s did nothing; with `?`
   * before them, nothing says so. In capitals, those that this one ran. */
  const spelled = (text: string): HistEntry[] => [...text.replace('?', '')].map((letter, i) => {
    const h = step(STEPS[letter.toLowerCase()], {}, { id: `${i}` });
    return !isRewrite(letter) || (text.startsWith('?') && letter === letter.toLowerCase()) ? h
      : { ...h, library_versions: { ...OLD, [keyOf(h)]: letter === letter.toLowerCase() ? '0' : '1' } };
  });
  function* histories(length: number, from = '', isNew = false): Generator<string> {
    if (from) yield from;
    if (!length) return;
    for (const letter of 'nlshpm') {
      if (!isRewrite(letter)) yield* histories(length - 1, from + letter, isNew);
      else {
        if (!isNew) yield* histories(length - 1, from + letter);
        yield* histories(length - 1, from + letter.toUpperCase(), true);
      }
    }
  }
  /** Which steps are marked, and what every mark says to repeat: null to start anew. */
  const known = new Map<string, { marks: number[]; plan: string | null }>();
  const reviewed = (text: string) => {
    if (!known.has(text)) known.set(text, review(text));
    return known.get(text)!;
  };
  const review = (text: string): { marks: number[]; plan: string | null } => {
    const entries = spelled(text);
    const state = history(...entries);
    const texts = entries.map((h) => matrixFault(h, state, null));
    const marks = entries.flatMap((_, i) => (texts[i] ? [i] : []));
    const plans = new Set(marks.map((i) => {
      if (texts[i]!.includes('start a new analysis')) return null;
      const keys = /(?:in this order: (.+?)|Run (\S+) again)\.(?: PCA| If)/.exec(texts[i]!)!;
      return (keys[1] ?? keys[2]).split(', ').map((key) => LETTERS.get(key)).join('');
    }));
    if (plans.size > 1) throw new Error(`${text}: its marks say different things`);
    return { marks, plan: marks.length ? [...plans][0] : '' };
  };
  const asNew = (plan: string) => [...plan].map((letter) => (isRewrite(letter) ? letter.toUpperCase() : letter)).join('');

  /** What each result was last computed from: the steps that had changed the values by then
   * and, for PCA, what the variable genes it used were chosen from. */
  const computed = (text: string) => {
    let values = '';
    const from: Record<string, string> = {};
    for (const letter of text) {
      if (/[NLS]/.test(letter)) values += letter;
      else if ('hpm'.includes(letter)) from[letter] = letter === 'p' ? `${values} by ${from.h ?? 'all'}` : values;
    }
    return from;
  };
  /** The same for an analysis in which all steps work: each that changes the values where it
   * first ran, and each result where it last did, PCA after the variable genes. Null where that
   * would have PCA read other values than it did. */
  const fresh = (text: string): Record<string, string> | null => {
    const early = /^[hpm]*/.exec(text)![0];
    const steps = [...text].filter((letter, i) => (isRewrite(letter) ? text.indexOf(letter) : text.lastIndexOf(letter)) === i && i >= early.length).join('');
    // What was computed before the first of them is right as it is.
    const between = /p(.*)h/.exec(steps)?.[1];
    if (between !== undefined && /[nls]/.test(between)) return null;
    return computed(early + asNew(steps.replace(/p(.*)h/, '$1hp')));
  };
  /** Repeats what is left, a step at a time, each time going by what is then said. */
  const follow = (text: string, plan: string) => {
    for (let done = 1; done <= plan.length; done++) {
      const { marks, plan: left } = reviewed(text + asNew(plan.slice(0, done)));
      if (left !== plan.slice(done) || (done === plan.length && marks.length)) throw new Error(`${text}: ${left} is left after ${done} of ${plan}`);
    }
  };

  it('ends without a mark, with each result of the values a fresh analysis gives it', () => {
    for (const text of histories(LONGEST)) {
      const { marks, plan } = reviewed(text);
      if (plan) follow(text, plan);
      if (!/[nls]/.test(text)) expect(marks, text).toEqual([]);
      else if (!/[NLS]/.test(text)) {
        const expected = fresh(text);
        expect(marks.length, text).toBeGreaterThan(0);
        expect(plan === null, text).toBe(expected === null);
        if (expected) expect(computed(text + asNew(plan!)), text).toEqual(expected);
      }
    }
  });

  it('marks each result that lacks a step it had before it', () => {
    for (const text of histories(LONGEST)) {
      if (!/[nls].*[NLS]/.test(text)) continue;
      const { marks } = reviewed(text);
      const now = computed(text);
      const old = /^[nlshpm]*/.exec(text)![0];
      for (const letter of 'hpm') {
        if (!old.includes(letter) || marks.includes(text.lastIndexOf(letter))) continue;
        const all = text.toLowerCase();
        // Where the first normalization comes after it, from the raw values, it needn't have been scaled.
        const moot = ['n', 'l'].some((each) => all.indexOf(each) > all.indexOf('s'));
        const needed = [...old.slice(0, old.lastIndexOf(letter))].filter((each) => 'nl'.includes(each) || (each === 's' && !moot));
        for (const each of needed) expect(now[letter].split(' ')[0], `${letter} of ${text}`).toContain(each.toUpperCase());
      }
    }
  });

  it('says nothing of a file that no version is known to have left as it was', () => {
    for (const text of histories(LONGEST - 1)) {
      const repeated = [...text].some((letter, i) => isRewrite(letter) && text.slice(0, i).toLowerCase().includes(letter.toLowerCase()));
      if (!repeated) expect(reviewed(`?${text}`).marks, text).toEqual([]);
    }
  });

  it('comes to the same as the backend', () => {
    const lines = [...histories(LONGEST), ...[...histories(LONGEST - 1)].map((text) => `?${text}`)].map((text) => {
      const { marks, plan } = reviewed(text);
      return `${text} ${marks.join('')} ${plan ?? 'anew'}\n`;
    });
    expect({ count: lines.length, sha256: createHash('sha256').update(lines.join('')).digest('hex') }).toEqual(CASES.histories);
  });

  it('reads the matrix in the same steps as the backend', () => {
    for (const { step: key, params, reads } of CASES.readers) {
      expect(Boolean(said([marked(normalize), step(key, params)])[1]), `${key} ${JSON.stringify(params)}`).toBe(reads);
    }
  });
});
