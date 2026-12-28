// @cirrobio/spatial-viewer — the public surface. See README.md.

// ---- A whole viewer from an address ------------------------------------------
export {
  CheckpointViewer,
  type CheckpointViewerHandle, type CheckpointViewerProps, type DisplayPatch,
} from './CheckpointViewer';

// ---- Canvases ---------------------------------------------------------------
export { default as SpatialCanvas, type SpatialCanvasControls } from './canvas/SpatialCanvas';
export { default as EmbeddingCanvas, type EmbeddingCanvasControls } from './canvas/EmbeddingCanvas';
export { default as DeckCanvas } from './canvas/DeckCanvas';

// ---- The host contract ------------------------------------------------------
export {
  CanvasHostProvider, useCanvasHost, useDisplayEditor,
  type CanvasHost, type OverlayInset, type RegionDrawHost, type ShapeAnnotationHost, type SnapshotHost,
} from './canvas/canvas-host';

// ---- Where the data comes from ----------------------------------------------
export { DataSourceProvider, useDataSource } from './data/context';
export type { DataSource, DenseMatrixLayout, ElementInventory, ExpressionMatrix, ImageLoader, LocalCategorical } from './data/types';
export {
  isFolderUrl, levelsAsPandas, openCheckpoint, openCheckpointStore, openZarrStore, RangeGetReader,
  type CheckpointHandle, type CheckpointUrlRefresher,
} from './data/checkpointSource';
export { storeName } from './lib/storeName';
export { HostSignedFolderStore, type FolderAccess } from './data/folderStore';
export { UnrenderableStoreError } from './data/plainSpatialData';
export { useArrowField } from './data/useArrowField';

// ---- Saved versions: a store read with its changes over it (docs/LAYER_FORMAT.md) --
export { datasetRef, parseCirroRef, requireCirroRef, type CirroRef } from './stack/cirroRef';
export {
  CACHE_BUDGET_BYTES, CACHE_MAX_OBJECT_BYTES, CachedStore, LayeredStore, MemoryLayer, SavedLayer, type Layer,
} from './stack/layeredStore';
export {
  FIGURES, LAYER_FORMAT, LAYER_FORMAT_VERSION, LAYER_MANIFEST, OVERLAY_DIR, RESULTS, UNS_ROOT,
  parseManifest, type Change, type LayerManifest,
} from './stack/manifest';
export {
  baseRef, openBase, resolveChain, savedLayers, topRef, type StackLevel, type StackSource, type StackTop,
} from './stack/openStack';

// ---- The display model ------------------------------------------------------
export {
  FIGURE_MEDIA_TYPES, isSpatialDisplay, isEmbeddingDisplay,
  type ChannelState, type DisplayEncoding, type DisplaySpec, type EmbeddingDisplaySpec,
  type EmbeddingEncoding, type FigureFormat, type FigureIndex, type ImageDims,
  type ImageInfo, type ImageLevel, type ObsField, type ObsmField, type SessionFields,
  type SpatialDisplaySpec, type Viewport,
} from './types';
export {
  EMBEDDING_ENCODING_DEFAULTS, SPATIAL_ENCODING_DEFAULTS, showImageDefault,
} from './defaults';

// ---- Shape annotations ------------------------------------------------------
export {
  FillStyle, ShapeAnnotation, ShapeGeometry, SHAPE_KINDS, StrokeStyle,
  defaultFill, defaultStroke, textGeometryAt, type ShapeKind,
} from './schemas/annotations';
export {
  ROTATE_HANDLE_ID, SHAPE_ANNOTATIONS_ELEMENT, applyHandleDrag, arrowheadTriangle, boundarySets,
  centeredRotateHandle, geometryFromDrag, polygonFromClicks, rotatePoint, shapeCentroid,
  shapeHandles, shapeOutline, translateGeometry, type ShapeHandle,
} from './lib/shapeAnnotations';

// ---- Geometric cell-selection shapes ----------------------------------------
export {
  SELECTION_SHAPE_KINDS, selectionShapeRing, type SelectionShape, type SelectionShapeKind,
  type SelectionTool,
} from './lib/selectionShapes';

// ---- Palettes and per-display styling ---------------------------------------
export {
  CATEGORY_COLORS, CATEGORY_SWATCHES, CHANNEL_COLORS, PLOT_BACKGROUNDS, SELECTION_COLORS,
  VIRIDIS_CSS_GRADIENT, VIRIDIS_CSS_STOPS, buildCategoricalPalette, buildNumericColormap,
  defaultChannelColor, hexToRgb, rgbToHex,
} from './canvas/colorUtils';
export { colorByLabel, parseColorBy, type ColorBy, type ColorBySlot } from './canvas/colorBy';
export { isolateOnClick, isolatedCategoriesOf, withIsolatedCategories } from './canvas/isolate';
export { ZOOM_LIMITS, ZOOM_STEP } from './canvas/viewFit';
export { applyAffineXy, worldToPixelAffine, type Affine } from './canvas/imageAffine';
export {
  MAX_VISIBLE_CHANNELS, useImageChannels, type Channel, type ChannelPatch,
} from './canvas/useImageChannels';
export {
  arrowToColorSource, buildColorLegend, useSpotColors, type ColorLegend, type ColorRange,
} from './canvas/useSpotColors';
export { useArrowPositions, type ScatterPositions } from './canvas/useArrowPositions';

// ---- Snapshots (PNG capture + the saved-figure contract) ---------------------
export { downloadCanvasPng, plotCanvas } from './lib/canvasCapture';
export { downloadBlob } from './lib/download';
export { sanitizeSvg } from './lib/sanitizeSvg';
export {
  formatCreated, type Snapshot, type SnapshotExportParams, type SnapshotFormat,
} from './lib/snapshots';

// ---- Fetch plumbing the DataSource implementations share --------------------
export { ApiError } from './lib/apiError';
export { fetchWhenIdle } from './lib/fetchWhenIdle';
export { networkRetry } from './lib/retryNetworkError';
export { formatError } from './lib/format';
export { reportError, setErrorSink } from './lib/errors';
export { countPointsInRings, indicesInRings, pointInRing } from './lib/pointInPolygon';
