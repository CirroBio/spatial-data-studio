// What the reports share: the header that says what was run and when, the tiles of
// summary numbers, sections, the folded full table and its CSV download, the card of one
// group, the tissue they draw thumbnails of, and the actions that reach back into the data
// (color the tissue, score a gene set) or keep a chart as a figure.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { downloadBlob, worldToPixelAffine, type Affine, type CheckpointHandle, type ExpressionMatrix } from '@cirrobio/spatial-viewer';
import { geneIndex, mapValues } from '../analysis/matrix';
import { LENS_PARAM, navigate } from '../app/route';
import { formatCount, formatDate, plural, RemoveButton } from '../app/ui';
import { asSeen, TissueThumb, tissueOf, type Paint, type Tissue } from '../charts/TissueThumb';
import { describeError } from '../cirro/session';
import { showEmbedding, updateEncoding, useDisplays } from '../item/displayState';
import { freeName, readCoords, readGenes, readMatrix, type SamplesSummary } from '../tasks/data';
import { JobStatus, writeObsColumn, type Column } from '../tasks/parts';
import { useJob } from '../tasks/useJob';
import type { Workbench } from '../workbench/workbench';
import { csvFileName, toCsv } from './csv';
import type { KeptResult } from './store';

// How many of a group's genes make its gene set.
export const GENE_SET_SIZE = 25;

// A group's color when its column no longer has it.
export const NO_COLOR = '#8a93a3';

const GROUP_THUMB_W = 132;

/** A share as a whole percentage; a share too small to round to 1% says so. */
export const pct = (v: number) => (v > 0 && v < 0.01 ? '<1%' : `${Math.round(100 * v)}%`);

/** A share to a tenth of a percent. */
export const percent = (v: number) => `${(100 * v).toFixed(1)}%`;

const round = (v: number) => (v >= 100 ? v.toFixed(0) : v.toPrecision(2));

/** A distance in the store's unit, when it says one. */
export const withUnit = (v: number, unit: string | null) => `${round(v)}${unit ? ` ${unit}` : ''}`;

/** Each band of distance by its ends, nearest first: "0–35 µm". */
export function bandNames(edges: ArrayLike<number>, unit: string | null): string[] {
  const names = Array.from(edges, (edge, b) => `${b === 0 ? '0' : round(edges[b - 1])}–${withUnit(edge, unit)}`);
  // Bands too narrow to tell apart once rounded are numbered instead.
  return new Set(names).size === names.length ? names : names.map((name, b) => `${b + 1}: ${name}`);
}

export function ReportHeader({ result, unsaved, onRemove, children }: {
  result: KeptResult; unsaved: boolean; onRemove: () => void; children?: ReactNode;
}) {
  const { meta } = result;
  const when = new Date(meta.created_at);
  return (
    <header className="report-head">
      <div className="report-title">
        <h2>{meta.title}</h2>
        <p className="muted">{meta.about}</p>
        <p className="report-provenance muted">
          {unsaved ? <span className="chip chip-static">In the unsaved changes</span> : null}
          {' '}Run {formatDate(meta.created_at)} at {when.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}
          {meta.created_by ? ` by ${meta.created_by}` : ''} · {meta.method}
          {Object.entries(meta.parameters).map(([k, v]) => <span key={k} className="chip chip-static">{k.replace(/_/g, ' ')}: {String(v)}</span>)}
        </p>
      </div>
      <div className="report-actions">
        {children}
        <RemoveButton onRemove={onRemove} />
      </div>
    </header>
  );
}

/** What a gene test's p-values leave out, said beside them. */
export const cellsNotIndependent = (unit: string) =>
  `The test counts each ${unit} as independent, but neighboring ${unit}s are alike and one section is not a replicate, so with many ${unit}s even small differences pass: judge a gene by the size of its difference, and check several samples before saying a condition changes it.`;

export interface Stat { label: string; value: string | number; note?: string }

export function Stats({ stats }: { stats: Stat[] }) {
  return (
    <dl className="report-stats">
      {stats.map((s) => (
        <div key={s.label} className="report-stat">
          <dt>{s.label}</dt>
          <dd>{typeof s.value === 'number' ? formatCount(s.value) : s.value}</dd>
          {s.note && <dd className="muted report-stat-note">{s.note}</dd>}
        </div>
      ))}
    </dl>
  );
}

/** The tile that says which samples the neighbors were kept to, for a run given them. */
export const sampleStats = (samples: SamplesSummary | undefined, unit: string): Stat[] => (samples ? [{
  label: 'Samples', value: samples.count,
  note: `in ${samples.column}; neighbors within each${samples.left_out ? `. ${plural(samples.left_out, [unit, `${unit}s`])} left out: in no sample, or one too small` : ''}`,
}] : []);

export function Section({ title, note, children, actions }: { title: string; note?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="report-section">
      <div className="report-section-head">
        <h3>{title}</h3>
        {actions}
      </div>
      {note && <p className="muted report-note">{note}</p>}
      {children}
    </section>
  );
}

/** Every row, folded away until asked for. */
export function FullTable({ count, children }: { count: number; children: ReactNode }) {
  return (
    <details className="report-table">
      <summary>All {formatCount(count)} rows</summary>
      {children}
    </details>
  );
}

/** Download a table as CSV, every row of it, and say so once the file is on its way. */
export function DownloadCsv<R extends object>({ name, rows, columns }: { name: string; rows: R[]; columns: Column<R>[] }) {
  const [downloaded, setDownloaded] = useState<string | null>(null);
  const download = () => {
    const file = csvFileName(name);
    downloadBlob(new Blob([toCsv(rows, columns)], { type: 'text/csv;charset=utf-8' }), file);
    setDownloaded(file);
  };
  return (
    <span className="button-row">
      <button type="button" className="button button-small" onClick={download}>Download CSV</button>
      {downloaded && <span className="muted" role="status">Downloaded {downloaded}</span>}
    </span>
  );
}

/** Keeping a chart over a result as a figure: whether it is being kept or has been, and why it couldn't be. */
export function useSaveFigure(save: () => Promise<void>) {
  const [state, setState] = useState<'saving' | 'saved' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const run = async () => {
    setState('saving');
    setProblem(null);
    try {
      await save();
      setState('saved');
    } catch (e) {
      setState(null);
      setProblem(describeError(e));
    }
  };
  return { state, problem, run };
}

/** One group of a report: its color, name and size, where it is on the tissue beside
 * `detail`, and under them whatever the report says of it. `share` comes formatted: the
 * reports round it differently. */
export function GroupCard({ label, color, size, share, unit, tissue, paint, thumbLabel = `Where ${label} is`, caption, detail, children }: {
  label: string; color: string; size: number; share: string; unit: string; tissue: Tissue | null; paint: Paint | null;
  thumbLabel?: string; caption?: string; detail: ReactNode; children: ReactNode;
}) {
  return (
    <article className="group-card">
      <header className="group-card-head">
        <span className="swatch" style={{ background: color }} />
        <h4>{label}</h4>
        <span className="muted">{plural(size, [unit, `${unit}s`])} · {share}</span>
      </header>
      <div className="group-card-body">
        <figure className="group-card-thumb">
          {tissue && paint ? <TissueThumb tissue={tissue} paint={paint} width={GROUP_THUMB_W} label={thumbLabel} />
            : <div className="thumb-empty" style={{ width: GROUP_THUMB_W, height: GROUP_THUMB_W }} />}
          <figcaption className="muted">{caption ?? `Where its ${unit}s are`}</figcaption>
        </figure>
        {detail}
      </div>
      {children}
    </article>
  );
}

// A report's view is the lens `report:<id>`.
export const REPORT_LENS = 'report:';

/** Show a kept result's report across the view. */
export function openReport(id: string) {
  navigate({ [LENS_PARAM]: `${REPORT_LENS}${id}` }, { replace: true });
}

/** Kept results, newest first as given, each opening its report. */
export function ReportLinks({ title, reports }: { title: string; reports: KeptResult[] }) {
  if (!reports.length) return null;
  return (
    <>
      <p className="task-heading">{title}</p>
      {reports.map((r) => (
        <button key={r.id} type="button" className="figure-link" onClick={() => openReport(r.id)}>
          <span className="dot" style={{ color: 'var(--sds-stage-figure)' }} /> {r.meta.title}
          <span className="muted"> · {new Date(r.meta.created_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</span>
        </button>
      ))}
    </>
  );
}

/** Color the cell map of an embedding by a field and show it. */
export function showOnCellMap(wbKey: string, obsmKey: string, colorBy: string) {
  updateEncoding(wbKey, 'spatial', { color_by: colorBy });
  showEmbedding(wbKey, obsmKey);
  navigate({ [LENS_PARAM]: 'cells' }, { replace: true });
}

/** Color the tissue by a field and show it. */
export function showOnTissue(wbKey: string, colorBy: string) {
  updateEncoding(wbKey, 'spatial', { color_by: colorBy });
  navigate({ [LENS_PARAM]: null }, { replace: true });
}

// Cell positions, read once per dataset and field.
const tissues = new Map<string, Promise<Tissue>>();

/** The section the thumbnails draw, turned as the tissue view shows it; null until read. */
export function useTissue(wb: Workbench, coords: string): Tissue | null {
  const [read, setRead] = useState<{ tissue: Tissue; worldToImage: Affine | null } | null>(null);
  const handle = wb.handle;
  const { image_layer: image, invert_x, invert_y } = useDisplays(wb.key, handle).spatial?.encoding ?? {};
  useEffect(() => {
    if (!handle) return;
    const key = `${wb.key}|${coords}`;
    let pending = tissues.get(key);
    if (!pending) {
      pending = readCoords(handle, coords).then(tissueOf);
      tissues.set(key, pending);
      pending.catch(() => tissues.delete(key));
    }
    // The canvas draws the cells in the frame of its image, or in their own when that can't be read.
    const alignment = image ? handle.source.getImageInfo(image).then((info) => worldToPixelAffine(info.pixel_to_world), () => null) : null;
    let live = true;
    // A section that can't be read leaves the reports without thumbnails.
    Promise.all([pending, alignment]).then(([tissue, worldToImage]) => live && setRead({ tissue, worldToImage }), () => undefined);
    return () => {
      live = false;
    };
  }, [wb.key, handle, coords, image]);
  return useMemo(() => read && asSeen(read.tissue, { invert_x, invert_y }, read.worldToImage), [read, invert_x, invert_y]);
}

/** One gene's expression in every cell as a map shows it (`mapValues`), and what to call it. */
export function geneValues(matrix: ExpressionMatrix, gene: string): { values: Float32Array; logged: boolean; caption: string } | null {
  const [g] = geneIndex(matrix, [gene]);
  if (g < 0) return null;
  const { values, logged } = mapValues(matrix, g);
  return { values, logged, caption: logged ? `${gene}, log1p` : gene };
}

/** A matrix that holds at least `genes`, null until read (or if the store has none). Keep
 * `genes` the same array while it means the same. */
export function useGenes(wb: Workbench, genes: string[]): ExpressionMatrix | null {
  const [matrix, setMatrix] = useState<ExpressionMatrix | null>(null);
  const handle = wb.handle;
  useEffect(() => {
    if (!handle?.fields.has_x) return;
    let live = true;
    // Without a matrix the reports draw no gene thumbnails.
    readGenes(wb.key, handle, genes).then((m) => live && setMatrix(m), () => undefined);
    return () => {
      live = false;
    };
  }, [wb.key, handle, genes]);
  return matrix;
}

/** One gene's values as `geneValues` gives them, null while none is picked or it is read. */
export function usePickedGene(wb: Workbench, gene: string | null) {
  const matrix = useGenes(wb, useMemo(() => (gene ? [gene] : []), [gene]));
  return useMemo(() => (gene && matrix ? geneValues(matrix, gene) : null), [gene, matrix]);
}

/** Score a set of genes into a new column and show it on the tissue. */
export function ScoreGenes({ wb, handle, genes, name, note, label, primary = false }: {
  wb: Workbench; handle: CheckpointHandle; genes: string[]; name: string; note: string; label: string;
  // The main action of its panel, rather than one of a report's.
  primary?: boolean;
}) {
  const job = useJob();
  const [problem, setProblem] = useState<string | null>(null);
  const run = async () => {
    setProblem(null);
    try {
      const readInputs = async () => {
        const matrix = await readMatrix(wb.key, handle, job.prepareProgress);
        const found = geneIndex(matrix, genes).filter((i) => i >= 0);
        if (!found.length) throw new Error('None of these genes are in this dataset.');
        return { matrix, found };
      };
      const { matrix, found } = await job.prepare('Reading the expression matrix', readInputs());
      const values = await job.run('scoreGenes', { matrix, genes: found });
      if (!values) return;
      const column = freeName(name, handle.fields.obs.map((f) => f.name));
      await writeObsColumn(wb.key, handle, column, { kind: 'numeric', values }, note);
      navigate({ [LENS_PARAM]: null }, { replace: true });
    } catch (e) {
      setProblem(describeError(e));
    }
  };
  return (
    <div className="score-genes">
      <button type="button" className={primary ? 'button button-primary' : 'button button-small'} disabled={!genes.length || job.running} onClick={() => void run()}
        title={genes.length && !primary ? `Each cell's mean expression of ${genes.join(', ')}, less that of genes expressed at similar levels (scanpy's score_genes)` : undefined}>
        {label}
      </button>
      <JobStatus job={job} label="Scoring" />
      {problem && <p className="notice notice-danger">{problem}</p>}
    </div>
  );
}
