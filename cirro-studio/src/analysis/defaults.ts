// Op defaults that the task panels also use: recorded with a kept result, printed in its
// caption, or as a control's starting value. They sit apart from ops.ts because the main
// thread imports only types from the op table (see client.ts).

// squidpy's `spatial_neighbors` default.
export const SPATIAL_NEIGHBOURS = 6;
// Genes detected in fewer cells than this are not tested for Moran's I.
export const MORAN_MIN_CELLS = 10;
// Cellular neighbourhoods as Schürch et al. (2020, Cell): windows of the 10 nearest
// cells, clustered into 10 neighbourhood types.
export const NICHE_NEIGHBOURS = 10;
export const NICHE_COUNT = 10;
// How much the graph of location counts beside that of expression in spatial domains.
export const DOMAIN_WEIGHT = 1;
// SpotSweeper's local outliers: 36 neighbours, and a robust z-score past 3.
export const QUALITY_NEIGHBOURS = 36;
export const QUALITY_CUTOFF = 3;
// How far relationships across distances look, in typical spacings between cells, and in
// how many rings.
export const ACROSS_REACH = 50;
export const ACROSS_RINGS = 10;
// The shuffles of the labels behind the direction of a neighbor preference, as squidpy's.
export const PREFERENCE_SHUFFLES = 1000;
// The bands of distance a gene's expression is averaged in, and the followed cells a gene
// must be detected in to be followed.
export const DISTANCE_BANDS = 10;
export const DISTANCE_MIN_CELLS = 10;
