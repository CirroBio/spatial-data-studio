import { useMemo, useCallback, useEffect, type ReactNode } from 'react';
import { OrthographicView, OrbitView } from '@deck.gl/core';
import type { Layer, PickingInfo } from '@deck.gl/core';
import { useArrowField } from '../data/useArrowField';
import { indicesInRings } from '../lib/pointInPolygon';
import { selectionShapeRing } from '../lib/selectionShapes';
import { ROTATE_HANDLE_ID } from '../lib/shapeAnnotations';
import { isEmbeddingDisplay, type EmbeddingDisplaySpec, type ObsField, type ObsmField } from '../types';
import { EMBEDDING_ENCODING_DEFAULTS } from '../defaults';
import DeckCanvas from './DeckCanvas';
import { useArrowPositions } from './useArrowPositions';
import { useCanvasHost, useDisplayEditor } from './canvas-host';
import { useEmbeddingViewState, type EmbeddingViewState } from './useEmbeddingViewState';
import { useFollowDisplayViewport, near } from './useFollowDisplayViewport';
import { useColorField } from './useColorField';
import { useSnapshotHandler } from './useSnapshotHandler';
import { buildLassoLayers } from './buildLassoLayers';
import { buildShapeHandleLayer } from './buildShapeAnnotationLayers';
import { useSelectionShape } from './useSelectionShape';
import { useSpotColors, arrowToColorSource, useColorRangeControl, type ColorRange } from './useSpotColors';
import { buildSpotLayer } from './buildSpotLayer';
import { useCellReadout } from './useCellReadout';
import { effectiveZoom } from './viewFit';
import { colorByLabel } from './colorBy';
import { SELECTION_COLORS } from './colorUtils';
import { LoadingCue, CellColorLegend, CellReadout, DrawHint, OverlayFrame, ReadFailure, readFailureMessage } from './CanvasOverlays';
import { CANVAS_PLACEHOLDER, CANVAS_ROOT, MONO_FONT, themeColor } from './overlayStyles';

// Stable empties for a host without region drawing, so the lasso memo and the
// membership effect below aren't handed a fresh array on every render.
const NO_POLYGONS: [number, number][][] = [];
const NO_POINTS: [number, number][] = [];
// Stable stand-in for a host without region drawing — drawing is off without one, so
// nothing can place a selection shape or ring and the sink is never called.
const NO_DRAW_SINK = () => {};

type Point = [number, number];

/** What an in-canvas control panel needs from a mounted EmbeddingCanvas. Same slot
 * contract as SpatialCanvas: the Studio app renders `EmbeddingControls` from this,
 * a dashboard passes no `controls`. */
export interface EmbeddingCanvasControls {
  display: EmbeddingDisplaySpec;
  obsFields: ObsField[];
  layers: string[];
  hasX: boolean;
  obsmFields: ObsmField[];
  colorByName: string;
  legendVisible: boolean;
  updateEncoding: (patch: Partial<EmbeddingDisplaySpec['encoding']>) => void;
  colorRange: ColorRange | null;  // see SpatialCanvasControls
  setColorLimits: (limits: [number, number] | null) => void;
  onFit: () => void;
}

interface Props {
  display: EmbeddingDisplaySpec;
  sessionId: string;
  obsmFields: ObsmField[];
  obsFields: ObsField[];
  layerNames: string[];
  // Set by the active sidebar tab (see App); 'regions'/'subset' arm the lasso here,
  // 'shapes'/null leave the embedding view-only. Same contract as SpatialCanvas.
  canvasMode: 'regions' | 'shapes' | 'subset' | null;
  annotationTarget: { regionSetId: string; category: string; color: string } | null;
  /** In-canvas control panel; omit it for a bare canvas. See SpatialCanvas. */
  controls?: (api: EmbeddingCanvasControls) => ReactNode;
  /** Follow `display.viewport` into the camera when the host replaces it. See SpatialCanvas. */
  followDisplayViewport?: boolean;
}

export default function EmbeddingCanvas({
  display,
  sessionId,
  obsFields,
  layerNames,
  obsmFields,
  canvasMode,
  annotationTarget,
  controls,
  followDisplayViewport = false,
}: Props) {
  const host = useCanvasHost();
  const { fields, dataVersions, isolatedCategories, hiddenCells, theme } = host;
  // The lasso is an optional host feature; absent, this canvas is view-only.
  const regions = host.regions;
  const drawPolygons = regions?.drawPolygons ?? NO_POLYGONS;
  const drawRing = regions?.drawRing ?? NO_POINTS;
  const selectionTool = regions?.selectionTool ?? 'lasso';
  const placedSelectionShape = regions?.drawShape ?? null;
  const setDrawShape = regions?.setDrawShape ?? NO_DRAW_SINK;
  const addDrawPolygon = regions?.addDrawPolygon ?? NO_DRAW_SINK;

  const { is_3d, x_component, y_component, z_component } = display.encoding;
  const coordsPath = `obsm:${display.encoding.obsm_key}`;
  const coordsVersion = dataVersions[coordsPath] ?? 0;

  const { table: coordsTable, loading: coordsLoading, error: coordsError } = useArrowField(coordsPath, coordsVersion);
  const { colorByPath, colorTable, colorLoading, colorError } = useColorField(display.encoding.color_by, dataVersions);

  const positions = useArrowPositions(coordsTable, {
    xIndex: x_component,
    yIndex: y_component,
    zIndex: is_3d ? z_component : undefined,
  });

  const { containerRef, viewState, setViewState, fitToData } = useEmbeddingViewState({
    positions,
    is3d: is_3d,
    inset: host.overlayInset,
  });

  const colorSource = useMemo(() => arrowToColorSource(colorTable), [colorTable]);
  const { colors, colorLegend } = useSpotColors({
    colorSource,
    positions,
    opacity: display.encoding.opacity,
    isolatedCategories,
    hiddenCells,
    categoryColors: display.encoding.category_colors?.[colorByPath],
    colorLimits: display.encoding.color_limits?.[colorByPath],
  });

  useSnapshotHandler({
    kind: 'embedding',
    sessionId,
    displayId: display.id,
    viewState,
    containerRef,
    getCanvasSize: () => {
      const el = containerRef.current;
      return el ? { width: el.clientWidth, height: el.clientHeight } : { width: 1000, height: 1000 };
    },
  });

  const legendVisible = display.encoding.legend_visible !== false;
  const legendTitle = display.encoding.legend_title || colorByLabel(colorByPath);


  const layers = useMemo(() => {
    if (!positions || !colors) return [] as Layer[];
    return buildSpotLayer(positions, colors, {
      pointSize: display.encoding.point_size,
      opacity: display.encoding.opacity,
      is3d: is_3d,
    });
  }, [positions, colors, is_3d, display.encoding.point_size, display.encoding.opacity]);

  // ---- Region lasso (region labeling / subset from the embedding) ----
  // Shape annotations aren't offered here (they're tissue-coordinate decorations), so
  // only the cell-selecting modes arm drawing.
  const lassoMode = !!regions && (canvasMode === 'regions' || canvasMode === 'subset');
  // Unlike the spatial canvas, the embedding plot has no backdrop of its own — it sits
  // on the app background, so the overlay color keys off the app theme.
  const selColor = SELECTION_COLORS[theme][canvasMode === 'regions' ? 'regions' : 'subset'];

  // Where a pick lands, in the space this view draws selections in: an embedding
  // coordinate in 2D; in 3D the orbit camera makes an unprojected world point
  // meaningless, so the screen pixel is captured instead and cells are selected by
  // projecting them back to screen (see the membership effect below).
  const pickedPoint = useCallback((info: PickingInfo): Point | null => {
    if (is_3d) return info.x != null && info.y != null ? [info.x, info.y] : null;
    return info.coordinate ? [info.coordinate[0], info.coordinate[1]] : null;
  }, [is_3d]);

  // Place / relocate / resize / rotate the geometric selection shape. In 3D it lives in
  // screen pixels alongside the frozen ring, so its own units are already pixels.
  const selection = useSelectionShape({
    enabled: lassoMode,
    tool: selectionTool,
    shape: placedSelectionShape,
    setShape: setDrawShape,
    addRing: addDrawPolygon,
    toCoord: pickedPoint,
    unitsPerPixel: is_3d ? 1 : Math.pow(2, -((viewState as { zoom?: number } | null)?.zoom ?? 0)),
  });

  const readout = useCellReadout({
    enabled: !!host.cellReadout && !is_3d && !lassoMode,
    positions,
    pointSize: display.encoding.point_size,
    worldPerPixel: Math.pow(2, -effectiveZoom(viewState)),
    view: viewState,
    pointOf: pickedPoint,
    hidden: hiddenCells,
  });

  // A click adds a lasso vertex; a drag draws a whole ring (useSelectionShape).
  const handleClick = useCallback((info: PickingInfo) => {
    // A geometric selection tool places its shape by dragging (useSelectionShape below);
    // only the lasso builds its ring out of clicks.
    if (!lassoMode || !regions || selectionTool !== 'lasso') return;
    const pt = pickedPoint(info);
    if (pt) regions.addDrawVertex(pt);
  }, [lassoMode, regions, selectionTool, pickedPoint]);

  const placedSelectionRing = useMemo(
    () => (placedSelectionShape ? selectionShapeRing(placedSelectionShape) : null),
    [placedSelectionShape],
  );

  const clearDraw = regions?.clearDraw;
  // Clear any in-progress drawing when the lasso disarms or the view unmounts, so a
  // half-drawn embedding region never leaks into the spatial canvas (shared draw state).
  useEffect(() => {
    if (!clearDraw) return;
    if (!lassoMode) clearDraw();
    return () => clearDraw();
  }, [lassoMode, clearDraw]);

  // Resolve the drawn region to table-row indices. The embedding view is always
  // index-based (the backend can't polygon_query embedding/screen space). 2D tests the
  // lasso against embedding coords directly; 3D projects each cell through the live
  // camera and tests screen coords, so it selects every cell *visible* within the region.
  const setRegionCellCount = regions?.setRegionCellCount;
  const setRegionCellIndices = regions?.setRegionCellIndices;
  // 2D membership doesn't depend on the camera, and testing every cell on each step of a
  // zoom would stall it.
  const cameraForMembership = is_3d ? viewState : null;
  useEffect(() => {
    if (!setRegionCellCount || !setRegionCellIndices) return;
    const rings = [
      ...drawPolygons,
      ...(placedSelectionRing ? [placedSelectionRing] : []),
      ...(drawRing.length >= 3 ? [drawRing] : []),
    ];
    if (!positions || !rings.length) {
      setRegionCellCount(0);
      setRegionCellIndices(lassoMode ? [] : null);
      return;
    }
    let indices: number[];
    if (is_3d) {
      const el = containerRef.current;
      const width = el?.clientWidth ?? 0;
      const height = el?.clientHeight ?? 0;
      if (!(width > 0 && height > 0) || !cameraForMembership) { setRegionCellCount(0); setRegionCellIndices([]); return; }
      const viewport = views[0].makeViewport({
        width, height,
        viewState: cameraForMembership as unknown as { target: [number, number, number]; zoom: number },
      });
      if (!viewport) { setRegionCellCount(0); setRegionCellIndices([]); return; }
      const n = positions.numRows;
      const stride = positions.positions.length / n;
      const screen = new Float32Array(n * 2);
      for (let i = 0; i < n; i++) {
        const p = viewport.project([
          positions.positions[i * stride],
          positions.positions[i * stride + 1],
          stride >= 3 ? positions.positions[i * stride + 2] : 0,
        ]);
        screen[i * 2] = p[0];
        screen[i * 2 + 1] = p[1];
      }
      indices = indicesInRings(screen, n, rings);
    } else {
      indices = indicesInRings(positions.positions, positions.numRows, rings);
    }
    setRegionCellCount(indices.length);
    setRegionCellIndices(indices);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [positions, drawPolygons, drawRing, placedSelectionRing, is_3d, cameraForMembership, lassoMode, setRegionCellCount, setRegionCellIndices]);

  const drawLayers = useMemo<Layer[]>(() => {
    if (!lassoMode || is_3d) return [];  // 3D draws a screen-space SVG overlay instead
    // The geometric shape and a lasso ring being dragged out draw as more selection rings,
    // then the shape's edit handles on top.
    const rings = [...drawPolygons, ...(selection.ring ? [selection.ring] : []), ...(selection.stroke ? [selection.stroke] : [])];
    const layers = buildLassoLayers(rings, drawRing, selColor, { idPrefix: 'embed-draw' });
    if (selection.shape) {
      layers.push(...buildShapeHandleLayer(selection.handles, selection.shape.center,
        { idPrefix: 'embed-sel-shape' }));
    }
    return layers;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lassoMode, is_3d, drawPolygons, drawRing, selection.ring, selection.stroke, selection.shape, selection.handles, canvasMode]);

  const { persistDisplay, currentSpec, updateEncoding } = useDisplayEditor(display, isEmbeddingDisplay);
  const { colorRange, setColorLimits } = useColorRangeControl(
    display.encoding.color_limits, colorByPath, colorLegend, updateEncoding);

  // Persist a camera move as the display's viewport; 3D keeps the orbit angles,
  // 2D just target + zoom.
  function commitViewState(vs: EmbeddingViewState) {
    const v = vs as { target: number[]; zoom: number; rotationX?: number; rotationOrbit?: number };
    const viewport = is_3d
      ? { target: [v.target[0], v.target[1], v.target[2] ?? 0], zoom: v.zoom, rotationX: v.rotationX, rotationOrbit: v.rotationOrbit }
      : { target: [v.target[0], v.target[1]], zoom: v.zoom };
    persistDisplay({ ...currentSpec(), viewport });
  }

  // A persisted viewport carries the orbit angles only in 3D mode; a 2D viewport
  // matches on target + zoom alone, and applying it must not smuggle rotation in.
  useFollowDisplayViewport({
    enabled: followDisplayViewport,
    viewport: display.viewport,
    viewState,
    setViewState,
    fitToData,
    matches: (vp, vs) => {
      const v = vs as { target: number[]; zoom: number; rotationX?: number; rotationOrbit?: number };
      return (
        near(v.target[0], vp.target[0]) &&
        near(v.target[1], vp.target[1]) &&
        near(v.zoom, vp.zoom) &&
        (vp.rotationX === undefined || near(v.rotationX ?? 0, vp.rotationX)) &&
        (vp.rotationOrbit === undefined || near(v.rotationOrbit ?? 0, vp.rotationOrbit))
      );
    },
    apply: (vp, vs): EmbeddingViewState => {
      const v = vs as { rotationX?: number; rotationOrbit?: number };
      return is_3d
        ? {
            ...vs,
            target: [vp.target[0], vp.target[1], vp.target[2] ?? 0],
            zoom: vp.zoom,
            rotationX: vp.rotationX ?? v.rotationX,
            rotationOrbit: vp.rotationOrbit ?? v.rotationOrbit,
          }
        : { ...vs, target: [vp.target[0], vp.target[1], 0], zoom: vp.zoom };
    },
  });

  const colorByName = colorByLabel(colorByPath);
  // Bound once so the 3D overlay's handle markers below read a narrowed shape.
  const selectionShape = selection.shape;

  // Declared on the view, NOT as DeckGL's `controller` prop: deck copies that prop onto
  // a view only when it is truthy (`Deck._getViews`, "Backward compatibility: support
  // controller prop"), mutating the view instance in place, so a memoized view keeps the
  // controller an earlier render gave it and `controller={false}` never takes it back.
  // Lock view did nothing as a result; the other branches are truthy objects and worked.
  const controller = useMemo(
    () => ((display.encoding.lock_view ?? EMBEDDING_ENCODING_DEFAULTS.lock_view) ? false
      // A shape gesture owns the pointer, so the camera must not also claim it —
      // dragRotate too, since the orbit view spends left-drag on rotation.
      : selection.interacting ? { dragPan: false, dragRotate: false, doubleClickZoom: false }
      : lassoMode ? { doubleClickZoom: false } : true),
    [display.encoding.lock_view, selection.interacting, lassoMode],
  );
  const views = useMemo(
    () => (is_3d
      ? [new OrbitView({ id: 'main', controller })]
      : [new OrthographicView({ id: 'main', flipY: false, controller })]),
    [is_3d, controller],
  );

  const readFailure = readFailureMessage(coordsError, colorError, colorByName);

  if (!viewState) {
    return (
      <div ref={containerRef} style={CANVAS_PLACEHOLDER}>
        {coordsLoading ? 'Loading embedding coordinates...'
          : coordsError ? <span role="alert">{readFailure}</span>
          : 'Initializing canvas...'}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      style={{ ...CANVAS_ROOT, background: themeColor('bg') }}
      // Right-drag pans the orbit camera; swallow the browser context menu over the canvas
      // so the gesture isn't interrupted (form fields in the overlay panel keep theirs).
      onContextMenu={(e) => { if ((e.target as HTMLElement).tagName === 'CANVAS') e.preventDefault(); }}
    >
      <DeckCanvas
        // Remount on the 2D/3D toggle: deck.gl reuses the controller instance across an
        // in-place view-class swap (Orthographic <-> Orbit), leaving drag/zoom wedged until
        // the canvas is torn down. Keying on is_3d forces a fresh controller for the new view.
        key={is_3d ? '3d' : '2d'}
        views={views}
        viewState={viewState as unknown as Record<string, EmbeddingViewState>}
        onViewStateChange={({ viewState: vs }) => {
          setViewState(vs as EmbeddingViewState);
          commitViewState(vs as EmbeddingViewState);
          // A 3D lasso is captured in screen space (see handleClick); once the camera
          // moves the frozen ring no longer matches the scene, so drop the in-progress
          // /committed region rather than let it select the wrong cells.
          if (is_3d && lassoMode && (drawRing.length > 0 || drawPolygons.length > 0 || placedSelectionShape)) clearDraw?.();
        }}
        onClick={handleClick}
        onHover={lassoMode ? selection.onHover : readout.onHover}
        onDragStart={selection.onDragStart}
        onDrag={selection.onDrag}
        onDragEnd={selection.onDragEnd}
        layers={[...layers, ...drawLayers]}
        getCursor={lassoMode ? () => selection.cursor : ({ isDragging }) => (isDragging ? 'grabbing' : 'grab')}
      />

      {/* 3D lasso overlay: the ring lives in screen pixels (see handleClick), which the
          canvas-sized SVG draws in directly. 2D rings render as deck layers instead. */}
      {is_3d && lassoMode && (drawPolygons.length > 0 || drawRing.length > 0 || selection.ring || selection.stroke) && (
        <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}>
          {drawPolygons.map((ring, i) => (
            <polygon key={i} points={ring.map((p) => p.join(',')).join(' ')}
              fill={`rgba(${selColor.join(',')},0.15)`} stroke={`rgba(${selColor.join(',')},0.85)`} strokeWidth={2} />
          ))}
          {drawRing.length > 0 && (
            <polyline points={drawRing.map((p) => p.join(',')).join(' ')}
              fill="none" stroke={`rgba(${selColor.join(',')},0.9)`} strokeWidth={2} />
          )}
          {drawRing.map((p, i) => (
            <circle key={i} cx={p[0]} cy={p[1]} r={3} fill={`rgba(${selColor.join(',')},1)`} />
          ))}
          {[selection.ring, selection.stroke].map((ring, i) => ring && (
            <polygon key={i} points={ring.map((p) => p.join(',')).join(' ')}
              fill={`rgba(${selColor.join(',')},0.15)`} stroke={`rgba(${selColor.join(',')},0.85)`} strokeWidth={2} />
          ))}
          {/* Edit handles, matching the deck-layer overlay the 2D views draw:
              white with a blue ring, the rotate handle green on its arm. */}
          {selectionShape && selection.handles.map((h) => (
            <g key={h.id}>
              {h.id === ROTATE_HANDLE_ID && (
                <line x1={selectionShape.center[0]} y1={selectionShape.center[1]}
                  x2={h.position[0]} y2={h.position[1]} stroke="rgba(56,178,88,0.8)" strokeWidth={1.5} />
              )}
              <circle cx={h.position[0]} cy={h.position[1]} r={5}
                fill={h.id === ROTATE_HANDLE_ID ? 'rgb(56,178,88)' : '#fff'}
                stroke="rgb(51,136,255)" strokeWidth={2} />
            </g>
          ))}
        </svg>
      )}

      {readout.onHover && <CellReadout show={readout.show} view={viewState} title={legendTitle} source={colorSource} colors={colors} />}

      <OverlayFrame inset={host.overlayInset}>
      <DrawHint drawMode={lassoMode} canvasMode={canvasMode} annotationTarget={annotationTarget}
        selectionTool={selectionTool} shapePlaced={placedSelectionShape !== null} hint={host.drawHint} />

      <LoadingCue coordsLoading={coordsLoading} colorLoading={colorLoading} boundariesLoading={false} />

      <ReadFailure message={readFailure} />

      <CellColorLegend visible={legendVisible} legend={colorLegend} title={legendTitle}
        scale={display.encoding.legend_scale ?? EMBEDDING_ENCODING_DEFAULTS.legend_scale}
        isolated={isolatedCategories} onIsolate={host.onIsolateCategories} />
      </OverlayFrame>

      {controls?.({
        display,
        obsFields,
        layers: layerNames,
        hasX: fields?.has_x ?? true,
        obsmFields,
        colorByName,
        legendVisible,
        updateEncoding,
        colorRange,
        setColorLimits,
        onFit: () => { const fit = fitToData(); if (fit) setViewState(fit); },
      })}

      {is_3d && (
        <div style={{
          position: 'absolute', bottom: 12, left: 12,
          fontSize: 10, lineHeight: 1.25, fontFamily: MONO_FONT,
          color: themeColor('muted', 0.7),
          userSelect: 'none', WebkitUserSelect: 'none', pointerEvents: 'none',
        }}>
          <div>Left-drag · rotate</div>
          <div>Right-drag · move</div>
        </div>
      )}
    </div>
  );
}
