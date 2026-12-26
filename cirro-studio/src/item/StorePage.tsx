// A spatial dataset opened: its version stack read in the browser and drawn across the
// page, laid out as the Studio lays out its own: the views as tabs over the canvas, the
// tasks in the drawer on the left, and the Studio's display settings docked in the
// drawer on the right. Tasks write into the draft; the bar at the bottom saves it as a
// version.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ColorBySelect, ObsFieldSelect } from '@cirrobio/studio-ui';
import type { CheckpointHandle, SessionFields } from '@cirrobio/spatial-viewer';
import type { SpatialEntity } from '../app/library';
import { refOfItem } from '../app/library';
import { OPEN_DOCS_URL } from '../app/appInfo';
import { ACROSS_PARAM, LENS_PARAM, navigate, openedStore, stepBack, TASK_PARAM, useRoute } from '../app/route';
import { useStudio } from '../app/studio';
import { formatCount, RemoveButton, SettingsIcon, tint } from '../app/ui';
import { describeError } from '../cirro/session';
import type { StoreItem, VersionItem } from '../data/model';
import { ChartFigure } from '../figures/ChartFigure';
import { micronsPerUnit, storeReader } from '../figures/scaleBar';
import { readFigures, removeFigure, type FigureSpec, type Kept, type Unreadable } from '../figures/spec';
import type { NextStep } from '../reports/nextSteps';
import { REPORT_LENS } from '../reports/parts';
import { ReportView } from '../reports/ReportView';
import { readResults, type KeptResult } from '../reports/store';
import { TaskList, TASKS } from '../tasks/TaskList';
import TaskPanel from '../tasks/TaskPanel';
import { useAnalysisRunning } from '../tasks/useJob';
import { retryOpen, storeOf, useWorkbench, type Workbench } from '../workbench/workbench';
import { Composition } from './Composition';
import { DraftBar } from './DraftBar';
import { Facts, kinOf } from './Facts';
import { History } from './History';
import { DatasetCanvases, EmbeddingLens, SpatialLens } from './LensCanvas';
import { setCellFilter, useApplyFilter } from './cellFilter';
import { FilterControl } from './FilterControl';
import { settleEmbedding, showDisplay, updateEncoding, useDisplays } from './displayState';
import { useSelection } from './selection';
import { ViewTabs, type ViewDef } from './ViewTabs';
import { BAR_ROOM, useDrawers, ViewFrame } from './ViewFrame';

// An embedding's obsm key as people say it: X_umap_3d is "UMAP 3D", and the X_umap_leiden
// that Find clusters makes "UMAP of leiden".
const EMBEDDING_NAMES: Record<string, string> = { umap: 'UMAP', tsne: 't-SNE', pca: 'PCA', phate: 'PHATE', draw_graph_fa: 'ForceAtlas2' };
function embeddingName(key: string): string {
  const [, base, dims] = /^(.*?)(?:_(\d)d)?$/.exec(key.replace(/^X_/, ''))!;
  if (base.startsWith('umap_')) return `UMAP of ${base.slice('umap_'.length)}`;
  return `${EMBEDDING_NAMES[base] ?? base.replace(/_/g, ' ')}${dims ? ` ${dims}D` : ''}`;
}

// The views bar sits this far down the frame (the drawers' gap), and the overlays this far below it.
const BAR_GAP = 14;

// Readers whose observations are capture spots rather than segmented cells.
const SPOT_READERS = new Set(['visium']);

const NOTHING_KEPT: Kept<never> = { kept: [], unreadable: [] };

/** Cells (or spots) and genes, and whether the genes have values to analyse. */
function summary(fields: SessionFields, unit: string): string {
  if (!fields.n_obs) return 'An image, without cells';
  const genes = fields.var_names_count
    ? ` · ${formatCount(fields.var_names_count)} genes${fields.has_x ? '' : ' · no expression matrix'}`
    : '';
  return `${formatCount(fields.n_obs)} ${unit}s${genes}`;
}

/** The open figure's caption, and Remove…: out of the draft, or for a figure saved in a
 * version, out of the next one. */
function FigureCaption({ figure, wb, onDownload }: { figure: FigureSpec; wb: Workbench; onDownload: () => void }) {
  const running = useAnalysisRunning();
  const [problem, setProblem] = useState<string | null>(null);
  const unsaved = wb.changes.some((c) => c.op === 'set-figure' && c.id === figure.id);
  const remove = async () => {
    setProblem(null);
    try {
      await removeFigure(wb.key, wb.handle!.tableKey, figure);
      navigate({ [LENS_PARAM]: null }, { replace: true });
    } catch (e) {
      setProblem(describeError(e));
    }
  };
  return (
    <>
      <p className="caption-figure">{figure.caption || figure.title}</p>
      <div className="button-row">
        {unsaved && <span className="chip chip-static">In the unsaved changes</span>}
        {figure.view.kind === 'canvas' && (
          <button type="button" className="button button-small" title="As a PNG, PDF or SVG, from Save as a figure"
            disabled={running} onClick={onDownload}>Download…</button>
        )}
        <RemoveButton onRemove={() => void remove()} />
      </div>
      {problem && <p className="notice notice-danger">{problem}</p>}
    </>
  );
}

export function StorePage({ item, entity }: { item: StoreItem | VersionItem; entity: SpatialEntity | null }) {
  const route = useRoute();
  const { collection, library, catalog } = useStudio();
  const top = useMemo(() => ({ datasetId: item.datasetId, path: item.path, kind: item.kind }), [item.datasetId, item.path, item.kind]);
  const wb = useWorkbench(collection, top);
  const displays = useDisplays(wb.key, wb.handle);
  useApplyFilter(wb.key, wb.handle, wb.dataVersions);
  const task = route.section === 'task' ? route.params.get(TASK_PARAM) : null;
  const taskDef = TASKS.find((t) => t.id === task) ?? null;
  const selecting = useSelection(wb.key).armed;
  const drawers = useDrawers(taskDef?.id ?? null);
  const openFigureTask = () => {
    navigate({ section: 'task', [TASK_PARAM]: 'figure' });
    drawers.show('left');
  };
  // The report's step a task was opened by, and the column it starts on; `nth` opens the
  // task afresh when it is already open.
  const [stepped, setStepped] = useState<{ task: string; column: string; nth: number } | null>(null);
  useEffect(() => {
    if (!task) setStepped(null);
  }, [task]);
  const takeStep = ({ column, open }: NextStep) => {
    updateEncoding(wb.key, 'spatial', { color_by: `obs:${column}` });
    if ('across' in open) {
      navigate({ [LENS_PARAM]: 'composition', [ACROSS_PARAM]: open.across });
      return;
    }
    setStepped((s) => ({ task: open.task, column, nth: (s?.nth ?? 0) + 1 }));
    navigate({ section: 'task', [TASK_PARAM]: open.task });
    drawers.show('left');
  };
  const startOn = stepped && stepped.task === task ? stepped : null;
  // The canvas' overlays (legends, overview, drawing hints) start below the views bar,
  // which takes a second row when the view is narrow.
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  const [barHeight, setBarHeight] = useState(0);
  useEffect(() => {
    if (!bar) return;
    const observer = new ResizeObserver(([entry]) => setBarHeight(Math.round(entry.contentRect.height)));
    observer.observe(bar);
    return () => observer.disconnect();
  }, [bar]);
  const overlayInset = useMemo(() => ({ ...drawers.inset, top: Math.max(BAR_ROOM, barHeight + BAR_GAP) }), [drawers.inset, barHeight]);
  // Where the canvas docks the Studio's settings panel (the Display drawer's body) and
  // its tools (the views bar).
  const [settings, setSettings] = useState<HTMLElement | null>(null);
  const [tools, setTools] = useState<HTMLElement | null>(null);
  const slots = useMemo(() => ({ settings, tools }), [settings, tools]);
  const [reader, setReader] = useState<string | null>(null);
  useEffect(() => {
    if (!wb.handle) return;
    let live = true;
    // A store that doesn't say keeps the defaults: cells, and no scale bar.
    storeReader(storeOf(wb.key)).then((r) => live && setReader(r), () => undefined);
    return () => {
      live = false;
    };
  }, [wb.key, wb.handle]);

  const [keptFigures, setKeptFigures] = useState<Kept<FigureSpec>>(NOTHING_KEPT);
  const [keptReports, setKeptReports] = useState<Kept<KeptResult>>(NOTHING_KEPT);
  useEffect(() => {
    if (!wb.handle || !wb.handle.tableKey) return;
    let live = true;
    readFigures(storeOf(wb.key), wb.handle.tableKey).then((f) => live && setKeptFigures(f), () => live && setKeptFigures(NOTHING_KEPT));
    readResults(storeOf(wb.key), wb.handle.tableKey).then((r) => live && setKeptReports(r), () => live && setKeptReports(NOTHING_KEPT));
    return () => {
      live = false;
    };
  }, [wb.key, wb.handle, wb.revision]);
  const figures = keptFigures.kept;
  const reports = keptReports.kept;
  // A figure or result that can't be read goes by the title its version saved it with.
  const savedTitles = useMemo(() => new Map(wb.levels.flatMap((l) => l.manifest?.changes ?? []).flatMap((c): [string, string][] => {
    if (c.op === 'set-figure') return [[c.id, c.title]];
    if (c.op === 'set-uns' && c.note) return [[c.path[c.path.length - 1], c.note]];
    return [];
  })), [wb.levels]);
  const unreadableView = (prefix: string) => (u: Unreadable): ViewDef => ({ id: `${prefix}${u.id}`, label: savedTitles.get(u.id) ?? u.id, problem: u.reason });

  const fields = wb.handle?.fields;
  const unit = reader && SPOT_READERS.has(reader) ? 'spot' : 'cell';
  const hasCells = Boolean(fields && fields.n_obs > 0);
  const embedding = displays.embedding;
  useEffect(() => {
    if (wb.handle) settleEmbedding(wb.key, wb.handle);
  }, [wb.key, wb.handle]);
  const saved = entity?.versions.length ?? 0;
  const views: ViewDef[] = [
    { id: 'tissue', label: 'Tissue' },
    ...(embedding ? [{ id: 'cells', label: `${unit === 'spot' ? 'Spot' : 'Cell'} map · ${embeddingName(embedding.encoding.obsm_key)}` }] : []),
    ...(hasCells ? [{ id: 'composition', label: 'Composition' }] : []),
    { id: 'versions', label: saved ? `Versions · ${saved}` : 'Versions' },
  ];
  const figureViews: ViewDef[] = [
    ...figures.map((f) => ({ id: `figure:${f.id}`, label: f.title })), ...keptFigures.unreadable.map(unreadableView('figure:')),
  ];
  const reportViews: ViewDef[] = [
    ...reports.map((r) => ({ id: `${REPORT_LENS}${r.id}`, label: r.meta.title })), ...keptReports.unreadable.map(unreadableView(REPORT_LENS)),
  ];
  const asked = route.params.get(LENS_PARAM);
  const lens = [...views, ...reportViews, ...figureViews].some((v) => v.id === asked && !v.problem) ? asked! : 'tissue';
  const figureOpen = figures.find((f) => `figure:${f.id}` === lens) ?? null;
  const reportOpen = reports.find((r) => `${REPORT_LENS}${r.id}` === lens) ?? null;
  const showFigure = (view: FigureSpec['view']) => {
    if (view.kind !== 'canvas') return;
    showDisplay(wb.key, view.display);
    setCellFilter(wb.key, view.filter ?? []);
  };
  // A canvas figure opens on its saved view however it is reached (its tab, the map, a
  // link, back or forward). Once per opening: the figures are re-read on every draft
  // edit, and while the figure is open its view is the user's to change.
  const figureShown = useRef<string | null>(null);
  useEffect(() => {
    const id = figureOpen?.id ?? null;
    if (id === figureShown.current) return;
    figureShown.current = id;
    if (figureOpen) showFigure(figureOpen.view);
  }, [wb.key, figureOpen]);
  // Choosing the open figure again returns it to its saved view.
  const chooseLens = (id: string) => {
    if (figureOpen && id === `figure:${figureOpen.id}`) showFigure(figureOpen.view);
    navigate({ [LENS_PARAM]: id === 'tissue' ? null : id }, { replace: true });
  };
  // A figure lens shows its saved view; the canvas behind it is the one it was saved from.
  const onCellMap = lens === 'cells' || (figureOpen?.view.kind === 'canvas' && figureOpen.view.display.type === 'embedding_canvas');
  const canvasSlot = onCellMap && displays.embedding ? 'embedding' : 'spatial';
  const colorBy = (canvasSlot === 'embedding' ? displays.embedding?.encoding.color_by : displays.spatial?.encoding.color_by) ?? null;
  const overrides = displays.spatial?.encoding.category_colors?.[colorBy ?? ''];
  // A link can carry the column from another store; one this store lacks counts nothing.
  const askedAcross = route.params.get(ACROSS_PARAM);
  const across = fields?.obs.some((f) => f.name === askedAcross && f.kind === 'categorical') ? askedAcross : null;
  const onCanvas = lens !== 'versions' && lens !== 'composition' && !reportOpen && figureOpen?.view.kind !== 'chart';
  // The tissue's own backdrop, which what sits on it follows.
  const backdrop = onCanvas && canvasSlot === 'spatial' ? displays.spatial?.encoding.background : undefined;

  const datasetName = catalog.byId.get(item.datasetId)?.name ?? item.label;
  const { from, into } = kinOf(entity?.base ?? item, library, (id) => catalog.byId.get(id)?.sourceIds ?? []);
  // A version is named by the dataset it was saved on, so it reads as that dataset still.
  // A store opened by its address goes by the name it gives itself, when it gives one:
  // its file name is only where it is kept.
  const ownName = openedStore() !== null ? wb.handle?.appState.name : undefined;
  const title = typeof ownName === 'string' && ownName.trim() ? ownName.trim() : entity?.label ?? item.label;

  if (wb.status === 'error') {
    return (
      <div className="page-message">
        <p className="notice notice-danger">This dataset couldn't be opened: {wb.error}</p>
        <button type="button" className="button button-primary" onClick={() => retryOpen(wb.key)}>Try again</button>
        {openedStore() !== null
          ? <a href={OPEN_DOCS_URL} target="_blank" rel="noreferrer">What a link to a dataset needs ↗</a>
          : <button type="button" className="button" onClick={() => stepBack({ section: 'home' })}>Back to the map</button>}
      </div>
    );
  }

  let displayBody: ReactNode;
  if (onCanvas) {
    displayBody = <div className="display-settings studio-ui" ref={setSettings} />;
  } else {
    displayBody = <p className="muted display-note">Display settings apply to the tissue and the {unit} map.</p>;
  }

  // The version history, a chart figure and the composition are sheets; every other lens
  // draws on a canvas.
  const lensView = (handle: CheckpointHandle): ReactNode => {
    if (lens === 'versions' && entity) {
      return <div className="sheet"><History entity={entity} openRef={refOfItem(item)} draft={wb.changes} /></div>;
    }
    if (reportOpen) {
      return <div className="sheet sheet-report"><ReportView key={reportOpen.id} result={reportOpen} wb={wb} unit={unit} onStep={takeStep} /></div>;
    }
    if (figureOpen?.view.kind === 'chart') {
      return <div className="sheet"><ChartFigure key={figureOpen.id} spec={figureOpen} wbKey={wb.key} handle={handle} /></div>;
    }
    if (lens === 'composition' && displays.spatial) {
      return <Composition field={colorBy} overrides={overrides} across={across} wb={wb} unit={unit} />;
    }
    const onFigure = hasCells ? openFigureTask : null;
    let canvas: ReactNode;
    if (canvasSlot === 'embedding' && displays.embedding) {
      canvas = <EmbeddingLens display={displays.embedding} wbKey={wb.key} handle={handle} selecting={selecting} slots={slots}
        onFigure={onFigure} />;
    } else if (displays.spatial) {
      canvas = <SpatialLens display={displays.spatial} wbKey={wb.key} selecting={selecting} slots={slots} microns={micronsPerUnit(reader, handle)}
        onFigure={onFigure} />;
    } else {
      canvas = <p className="view-empty muted">Nothing in this store can be drawn.</p>;
    }
    return <div className="view" data-backdrop={backdrop}>{canvas}</div>;
  };

  return (
    <div className="picture" style={tint('--sds-stage-store')}>
      <Facts title={title} item={item} origin={entity?.base ?? undefined}
        kind={item.kind === 'version' ? `Version${wb.levels.length > 1 ? ` ${wb.levels.length - 1}` : ''} · ${item.title}` : 'Spatial data'}
        stage="spatial" from={from} into={into} unsaved={wb.changes.length > 0}
        extra={fields && <span className="facts-summary">{summary(fields, unit)}</span>} />
      {!wb.handle ? (
        <div className="picture-loading">
          <span className="spinner" />
          <p className="muted">Opening {item.kind === 'version' ? 'the version and the store under it' : 'the store'}…</p>
        </div>
      ) : (
        <DatasetCanvases wbKey={wb.key} handle={wb.handle} dataVersions={wb.dataVersions} selecting={selecting} inset={overlayInset}>
          <ViewFrame drawers={drawers} sheet={!onCanvas} barRoom={overlayInset.top}
            bar={(
              <div className="view-bar" data-backdrop={backdrop} ref={setBar}>
                <ViewTabs views={views} reports={reportViews} figures={figureViews} current={lens} onChoose={chooseLens} />
                {(onCanvas || lens === 'composition') && (
                  <div className="view-side">
                    {hasCells && <FilterControl wb={wb} handle={wb.handle} unit={unit} />}
                    {/* What colors the cells (and so what the composition counts), in reach on the
                        view: the most common change there is. */}
                    {fields && displays[canvasSlot] && (
                      <div className="view-color view-labelled studio-ui">
                        <span>Color by</span>
                        <ColorBySelect value={colorBy ?? ''} obsFields={fields.obs} layers={fields.layers} hasX={fields.has_x}
                          onChange={(path) => updateEncoding(wb.key, canvasSlot, { color_by: path })} />
                      </div>
                    )}
                    {lens === 'composition' && (
                      <div className="view-color view-labelled studio-ui">
                        <span>Across</span>
                        <ObsFieldSelect fields={fields!.obs.filter((f) => f.kind === 'categorical')} value={across ?? ''} placeholder="The whole tissue"
                          onChange={(c) => navigate({ [ACROSS_PARAM]: c || null }, { replace: true })} />
                        {/* The picker has no empty choice. */}
                        {across && (
                          <button type="button" className="icon-button" title="Count the whole tissue" aria-label="Count the whole tissue"
                            onClick={() => navigate({ [ACROSS_PARAM]: null }, { replace: true })}>×</button>
                        )}
                      </div>
                    )}
                    {onCanvas && <div ref={setTools} />}
                  </div>
                )}
              </div>
            )}
            left={{
              label: 'Tasks',
              content: taskDef ? (
                <TaskPanel key={startOn?.nth} task={taskDef} startOn={startOn?.column ?? ''} wb={wb} name={title} inset={drawers.inset} unit={unit} canvas={canvasSlot} reports={reports} figures={figures} />
              ) : (
                <TaskList wb={wb} hasCells={hasCells} hasGenes={Boolean(fields?.has_x)} reports={reports} figures={figures} onLens={chooseLens} />
              ),
            }}
            // Versions and a report have nothing to set, and the composition's two choices are on
            // the bar, so they take the drawer's side of the page.
            right={lens === 'versions' || lens === 'composition' || reportOpen ? undefined : {
              label: 'Display',
              icon: <SettingsIcon />,
              content: (
                <>
                  {figureOpen && <FigureCaption figure={figureOpen} wb={wb} onDownload={openFigureTask} />}
                  {displayBody}
                </>
              ),
            }}
            main={lensView(wb.handle)} />
        </DatasetCanvases>
      )}
      <DraftBar wb={wb} baseSize={entity?.base?.size ?? 0} datasetName={datasetName} />
    </div>
  );
}
