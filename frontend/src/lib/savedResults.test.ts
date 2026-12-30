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
const neighbors = step('sc.pp.neighbors');
const clusters = step('custom.leiden', {}, { structural_diff: { obs: ['leiden'] } });
const markers = step('sc.tl.rank_genes_groups', { groupby: 'leiden' });
const ANEW = /start a new analysis from the original data \(New session, in the menu\)\./;

describe('a step that may have left the expression matrix as it was', () => {
  const COUNTS = { whole: true, lowest: 0 };
  const LOGGED = { whole: false, lowest: 0 };

  it('says so while the values are whole numbers, and what to run again', () => {
    const [, ...both] = said([read, normalize, log], COUNTS);
    for (const text of both) {
      expect(text).toMatch(/may have done nothing\. Versions 1\.9\.0 and earlier.*Run these again, with the same settings, in this order and with nothing in between: sc\.pp\.normalize_total, sc\.pp\.log1p\. If the raw values/);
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
    expect(ofScale).toMatch(/may have done nothing.*nothing in between: sc\.pp\.scale, sc\.pp\.pca\./);
    expect(ofPca).toMatch(/sc\.pp\.scale ran before it.*nothing in between: sc\.pp\.scale, sc\.pp\.pca\./);
    expect(ofLog).toBeNull();
    expect(said([read, scale], { whole: false, lowest: -2 })[1]).toBeNull();
    expect(said([read, step('sc.pp.scale', { zero_center: false })], LOGGED)[1]).toBeNull();
  });

  const plain = [read, marked(normalize), marked(log), pca, neighbors, clusters, markers];
  const again = [normalize, log, pca, neighbors, clusters, markers].map((h) => now(h));

  it('stays until every step of the list has run again, those without a mark of their own too', () => {
    const NAMES = again.map(keyOf);
    for (let done = 0; done < again.length; done++) {
      const texts = said([...plain, ...again.slice(0, done)]);
      expect(texts.map(Boolean)).toEqual([false, true, true, true, false, false, true, ...Array(done).fill(false)]);
      const left = NAMES.slice(done).join(', ');
      for (const text of texts.filter(Boolean)) expect(text).toContain(done < 5 ? `with nothing in between: ${left}.` : `Run ${left} again, with the same settings and before anything else.`);
    }
    expect(said([...plain, ...again, now(scale), now(pca)])).toEqual(Array(15).fill(null));
  });

  it('says to start anew once something else ran on the way, for good', () => {
    const others = [step('sc.tl.umap', {}, { id: 'map' }), now(scale), now({ ...log, params: { base: 2 } }), now({ ...normalize, params: { target_sum: 1e4 } })];
    for (const other of others) {
      for (const texts of [said([...plain, again[0], other]), said([...plain, again[0], other, ...again])]) {
        expect(texts.filter(Boolean).length).toBeGreaterThan(3);
        for (const text of texts.filter(Boolean)) expect(text).toMatch(ANEW);
      }
    }
    expect(said([...plain, again[0], others[0], step('io.xenium', {}, { id: 'again' }), ...again]).slice(-6)).toEqual(Array(6).fill(null));
  });

  it('takes the same settings in another order for the same', () => {
    const chosen = (params: Record<string, unknown>) => ({ ...pca, params });
    expect(said([marked(normalize), chosen({ n_comps: 9, svd_solver: 'arpack' }), again[0], now(chosen({ svd_solver: 'arpack', n_comps: 9 }))])).toEqual([null, null, null, null]);
  });

  it('says to start anew for steps that are not those of a plain analysis', () => {
    const first = [marked(normalize), marked(log)];
    const genes = step('sc.pp.highly_variable_genes');
    const others = [
      [pca, { ...pca, id: 'twice' }], [pca, genes], [neighbors], [pca, clusters], [pca, neighbors, step('sc.tl.umap', { init_pos: 'paga' })],
      [step('sc.pp.filter_genes')], [step('sc.pp.pca', { layer: 'counts' })], [step('sc.pp.pca', { key_added: 'mine' })],
      [pca, step('sc.pp.neighbors', { use_rep: 'X_other' })], [step('sc.pp.highly_variable_genes', { flavor: 'seurat_v3' })],
      [step('sc.pp.highly_variable_genes', { subset: true })], [step('sc.tl.rank_genes_groups', { groupby: 'leiden' }), pca, neighbors, clusters],
      [step('sc.pp.regress_out', { keys: ['mine'] }), pca, neighbors, { ...clusters, structural_diff: { obs: ['mine'] } }],
    ];
    for (const steps of others) expect(said([...first, ...steps])[0], steps.map(keyOf).join()).toMatch(ANEW);
    expect(said([pca, ...first])[1]).toMatch(ANEW);
    expect(said([marked(log), marked(normalize)])[0]).toMatch(ANEW);
    expect(said([...first, pca, neighbors, step('sc.tl.umap', { min_dist: 0.3 }), step('sc.tl.tsne')])[0]).toMatch(/sc\.pp\.pca, sc\.pp\.neighbors, sc\.tl\.umap, sc\.tl\.tsne\./);
    // What ran before them is no matter, nor are variable genes chosen from the counts.
    expect(said([step('sc.pp.filter_genes'), step('sc.pp.highly_variable_genes', { flavor: 'seurat_v3' }), ...first, pca])[2]).toMatch(/nothing in between: sc\.pp\.normalize_total, sc\.pp\.log1p, sc\.pp\.pca\./);
  });

  it('marks what was not repeated in a file that was put right with no word of it', () => {
    const repeated = (h: HistEntry) => ({ ...h, id: `${h.id} again` });
    const old = [read, normalize, log, pca, markers];
    expect(said([...old, ...old.slice(1).map(repeated)], LOGGED)).toEqual(Array(9).fill(null));
    expect(said([...old, ...[normalize, log, pca].map(repeated)], LOGGED)[4]).toMatch(/may have read raw values.*Run sc\.tl\.rank_genes_groups again/);
    // In another way than by repeating the same steps.
    expect(said([...old, ...[normalize, log, markers, pca].map(repeated)], LOGGED)).toEqual(Array(9).fill(null));
    expect(said([...old, ...[normalize, log, markers].map(repeated)], LOGGED).map(Boolean)).toEqual([false, false, false, true, false, false, false, false]);
  });

  it('says so of a figure that shows the matrix, by when it was drawn', () => {
    const at = (h: HistEntry, minute: number) => ({ ...h, finished_at: `2026-12-29T10:0${minute}:00.123456+00:00` });
    const figure = (minute: number, over: Partial<PlotEntry>) => drawn({ started_at: `2026-12-29T10:0${minute}:30+00:00`, ...over });
    const old = [at(read, 0), at(marked(normalize), 1), at(marked(log), 1), at(markers, 2)];
    const redone = [at(now(normalize), 4), at(now(log), 5)];
    const gene = { namespace: 'pl', function: 'spatial_scatter', references: ['X:EPCAM'] };
    const dots = { namespace: 'sc.pl', function: 'rank_genes_groups_dotplot' };
    const ofFigure = (plot: PlotEntry, ...steps: HistEntry[]) => matrixPlotFault(plot, { ...history(...steps), plots: [plot] }, null);
    for (const [kind, first, then] of [[gene, 'Draw', 'draw'], [dots, 'Run sc\\.tl\\.dendrogram for the same groups and draw', 'run sc\\.tl\\.dendrogram for the same groups and draw'],
      [{ ...dots, params: { dendrogram: false } }, 'Draw', 'draw']] as const) {
      const early = figure(3, kind);
      expect(ofFigure(early, ...old)).toMatch(new RegExp(`may show raw values.*nothing in between: sc\\.pp\\.normalize_total, sc\\.pp\\.log1p, sc\\.tl\\.rank_genes_groups\\. Then ${then} this again\\.`));
      expect(ofFigure(early, ...old, ...redone)).toMatch(new RegExp(`Run sc\\.tl\\.rank_genes_groups again, .* Then ${then} this again\\.`));
      expect(ofFigure(figure(6, kind), ...old, ...redone)).toMatch(new RegExp(`Then ${then} this again\\.`));
      expect(ofFigure(early, ...old, ...redone, at(now(markers), 6))).toMatch(new RegExp(`changing the data\\. ${first} this again\\.`));
      expect(ofFigure(figure(7, kind), ...old, ...redone, at(now(markers), 6))).toBeNull();
      expect(ofFigure(early, at(read, 0), at(now(markers), 2))).toBeNull();
      // Drawn again, it would show values scaled since.
      expect(ofFigure(figure(3, { ...kind, status: 'invalidated' }), ...old, at(now(scale), 4))).toMatch(ANEW);
      expect(ofFigure(early, ...old, at(marked(scale), 4))).toMatch(ANEW);
      expect(ofFigure(early, ...old, ...redone, at(now(markers), 6), at(now(scale), 7))).toMatch(ANEW);
    }
    expect(ofFigure(figure(3, { references: ['obs:leiden'] }), ...old)).toBeNull();
  });
});

describe('a step that left a layer or an embedding as it was', () => {
  const ofLayer = (h: HistEntry) => ({ ...h, params: { ...h.params, layer: 'counts' } });
  const logged = step('sc.pp.log1p', { layer: 'counts' }, { structural_diff: { uns: ['log1p'] } });

  it('says so by what the step recorded, and of the steps that read it', () => {
    const [ofLog, ofPca, ofMatrix] = said([logged, ofLayer(pca), pca]);
    expect(ofLog).toMatch(/did nothing to “counts”\. Versions 1\.23\.0 and earlier.*start a new analysis from the original data \(New session, in the menu\)\.$/);
    expect(ofPca).toMatch(/read “counts” without sc\.pp\.log1p, which ran before it but did nothing/);
    expect(ofMatrix).toBeNull();
    expect(said([step('sc.pp.scale', { obsm: 'X_pca' }, { structural_diff: {} })])[0]).toMatch(/did nothing to “X_pca”/);
  });

  it('is silent for one that changed it, or that this version ran', () => {
    const changed = { ...logged, structural_diff: { layers: ['counts'], uns: ['log1p'] } };
    for (const h of [changed, now(logged)]) expect(said([h, ofLayer(pca)])).toEqual([null, null]);
  });
});

// Every history of up to four steps, and every order of steps that each run once, by the rules
// alone. backend/test_e2e.py goes through the same ones, and computes a few of them.
const LONGEST = 4;

describe('every history', { timeout: 60_000 }, () => {
  const STEPS: Record<string, string> = {
    n: 'sc.pp.normalize_total', l: 'sc.pp.log1p', s: 'sc.pp.scale', h: 'sc.pp.highly_variable_genes', p: 'sc.pp.pca', k: 'sc.pp.neighbors', c: 'custom.leiden', m: 'sc.tl.rank_genes_groups',
  };
  const LETTERS = new Map(Object.entries(STEPS).map(([letter, key]) => [key, letter]));
  const isRewrite = (letter: string) => 'nls'.includes(letter.toLowerCase());
  /** In small letters, the steps an old version ran, whose n, l and s did nothing; with `?`
   * before them, nothing says so. In capitals, those that this one ran. */
  const spelled = (text: string): HistEntry[] => [...text.replace('?', '')].map((letter, i) => {
    const h = step(STEPS[letter.toLowerCase()], {}, { id: `${i}`, finished_at: `2026-12-30T10:0${i}:00+00:00` });
    return !isRewrite(letter) || (text.startsWith('?') && letter === letter.toLowerCase()) ? h : { ...h, library_versions: { ...OLD, [keyOf(h)]: letter === letter.toLowerCase() ? '0' : '1' } };
  });
  const asNew = (text: string) => text.replace(/[nls]/g, (letter) => letter.toUpperCase());
  function* histories(length: number, from = '', isNew = false): Generator<string> {
    if (from) yield from;
    if (!length) return;
    for (const letter of Object.keys(STEPS)) {
      if (!isRewrite(letter)) yield* histories(length - 1, from + letter, isNew);
      else {
        if (!isNew) yield* histories(length - 1, from + letter);
        yield* histories(length - 1, from + letter.toUpperCase(), true);
      }
    }
  }
  function* orders(from = ''): Generator<string> {
    if (from.length > LONGEST) yield from;
    for (const letter of Object.keys(STEPS)) if (!from.includes(letter)) yield* orders(from + letter);
  }

  /** What every mark says to repeat: null to start anew, undefined where there is none. */
  const reviewed = (text: string): string | null | undefined => {
    const entries = spelled(text);
    const state = history(...entries);
    const plans = new Set(entries.map((h) => matrixFault(h, state, null)).filter((said) => said !== null).map((said) => {
      if (ANEW.test(said)) return null;
      const keys = /with nothing in between: (.+?)\. If|Run (\S+\.\S+) again, with the same settings/.exec(said)!;
      return (keys[1] ?? keys[2]).split(', ').map((key) => LETTERS.get(key)).join('');
    }));
    if (plans.size > 1) throw new Error(`${text}: its marks say different things`);
    return [...plans][0];
  };

  /** What each result was last computed from, down to the steps that had changed the values. */
  const computed = (text: string) => {
    let values = '';
    const from: Record<string, string> = {};
    for (const letter of text) {
      if (/[NLS]/.test(letter)) values += letter;
      else if (letter === 'h') from.h = values;
      else if (letter === 'm') from.m = `${values} of ${from.c}`;
      else if (letter === 'c') from.c = `clusters of ${from.k}`;
      else if (letter === 'p' || (letter === 'k' && !from.p)) from.p = `${values} by ${from.h}`;
      if (letter === 'k') from.k = `neighbors in ${from.p}`;
    }
    return { values, ...from };
  };
  // Each before the other, where both ran, and the one that the other can't do without.
  const BEFORE = ['nl', 'ns', 'ls', 'nh', 'lh', 'np', 'lp', 'hp', 'nk', 'lk', 'hk', 'nc', 'lc', 'hc', 'pc', 'nm', 'lm', 'hm', 'cm'];
  const NEEDS = ['pk', 'kc'];
  const isPlain = (text: string) => new Set(text).size === text.length
    && BEFORE.every(([a, b]) => !text.includes(a) || !text.includes(b) || text.indexOf(a) < text.indexOf(b))
    && NEEDS.every(([a, b]) => !text.includes(b) || (text.includes(a) && text.indexOf(a) < text.indexOf(b)));

  it('gives the list for a plain one, whose results are then those of a fresh analysis', () => {
    let lists = 0;
    for (const text of [...histories(LONGEST), ...orders()]) {
      if (/[NLS]/.test(text)) continue;
      const first = text.search(/[nls]/);
      expect(reviewed(text), text).toBe(first < 0 ? undefined : isPlain(text) ? text.slice(first) : null);
      if (first < 0 || !isPlain(text)) continue;
      lists += 1;
      const list = asNew(text.slice(first));
      expect(computed(text + list), text).toEqual(computed(asNew(text)));
      for (let done = 1; done <= list.length; done++) {
        const soFar = text + list.slice(0, done);
        expect(reviewed(soFar), soFar).toBe(text.slice(first + done) || undefined);
        // Anything else on the way, and nothing is said of what comes after the last.
        for (const letter of 'NLShpkcm') {
          if (letter !== list[done]) expect(reviewed(soFar + letter), soFar + letter).toBe(done < list.length ? null : undefined);
        }
      }
    }
    expect(lists).toBeGreaterThan(100);
  });

  it('keeps saying to start anew, whatever runs after that', () => {
    for (const text of histories(LONGEST - 1)) {
      if (reviewed(text) === null) for (const letter of 'NLShpkcm') expect(reviewed(text + letter), text + letter).toBeNull();
    }
  });

  it('says nothing of a file in which no step ran twice, when nothing says that one did nothing', () => {
    for (const text of histories(LONGEST)) {
      if (new Set(text.toLowerCase()).size === text.length) expect(reviewed(`?${text}`), text).toBeUndefined();
    }
  });

  it('says the same as the backend, of each step and of a figure drawn after each', () => {
    const said = createHash('sha256');
    let count = 0;
    for (const text of [...histories(LONGEST), ...[...histories(LONGEST)].map((text) => `?${text}`), ...orders()]) {
      const entries = spelled(text);
      const state = history(...entries);
      const texts = entries.map((h) => matrixFault(h, state, null));
      if (entries.length < LONGEST) {
        for (const figure of [{ references: ['X:EPCAM'] }, { namespace: 'sc.pl', function: 'rank_genes_groups_dotplot' }]) {
          texts.push(...entries.map((_, i) => matrixPlotFault(drawn({ started_at: `2026-12-30T10:0${i}:30+00:00`, ...figure }), state, null)));
        }
      }
      said.update(`${text} ${texts.map((each) => each ?? '').join('|')}\n`);
      count += 1;
    }
    expect({ count, sha256: said.digest('hex') }).toEqual(CASES.histories);
  });

  it('takes the same settings as the backend for those of a plain analysis', () => {
    for (const { step: key, params, plain } of CASES.settings) {
      const usual = [marked(normalize), marked(log), ...['sc.pp.highly_variable_genes', 'sc.pp.pca', 'sc.pp.neighbors', 'custom.leiden'].map((each) => step(each))];
      const at = usual.findIndex((h) => keyOf(h) === key);
      usual.splice(at < 0 ? usual.length : at, 1, marked(step(key, params)));
      expect(!ANEW.test(said(usual)[0]!), `${key} ${JSON.stringify(params)}`).toBe(plain);
    }
  });

  it('reads the matrix in the same steps as the backend', () => {
    for (const { step: key, params, reads } of CASES.readers) {
      expect(Boolean(said([marked(normalize), step(key, params)])[1]), `${key} ${JSON.stringify(params)}`).toBe(reads);
    }
  });
});
