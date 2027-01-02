# Custom functions

Hand-written operations that scanpy/squidpy don't provide, registered alongside
the introspected library functions (see `../introspect.py`). Each is a `Function`
subclass in this folder. Every entry below is what a custom function's
**Documentation** link in the app points at; its **Citation** (the source the
method was taken from, or a note that it's original to this repo) is set on the
class. When you add a custom function, add a section here and keep its heading's
GitHub anchor in sync with the `custom_doc("...")` call in the class (see
`../../../CLAUDE.md`).

Effect class is noted per method: `compute` mutates the active table in place;
`plot` renders a server-side figure from what a paired compute step stored.

---

## Leiden clustering

`custom.leiden` (compute). Leiden community detection over an existing
neighbours graph, writing the cluster label to a new categorical `obs` column.
Provided instead of `sc.tl.leiden`/`sc.tl.louvain` because their usual backends
(python-igraph, leidenalg, louvain) are GPL — the partitioning runs on the
MIT-licensed graspologic core. Run `sc.pp.neighbors` first.

**Citation:** Traag, Waltman & van Eck, *From Louvain to Leiden: guaranteeing
well-connected communities*, Sci Rep 9:5233 (2019).

## Identify regions (Leiden)

`custom.identify_regions_leiden` (compute). Runs Leiden on a nearest-neighbour
graph built directly from the **spatial coordinates** (not expression), so the
resulting clusters are contiguous tissue regions rather than cell types. Writes
a new categorical `obs` column. A spatial-region variant original to this repo,
using the same graspologic Leiden core as above.

**Citation:** Leiden clustering (Traag et al., 2019) applied to spatial
coordinates; spatial variant original to this repository.

## Edit annotations

`custom.edit_annotations` (compute). Rename or merge the values (categories) of
an existing categorical `obs` column — e.g. collapse several fine clusters into
one label, or give clusters meaningful names. Original utility of this repo.

**Citation:** Original utility implemented in this repository.

## Identify TMAs

`custom.identify_tmas` (compute). Auto-detects the cores of a tissue microarray
by clustering the cell coordinates into spatially separated groups, and labels
each cell with its core id in a new `obs` column. Original method of this repo.

**Citation:** Original tissue-microarray core detector implemented in this
repository.

## Region composition

`custom.region_composition` (plot). Cross-tabulates a cell-type column against a
region column to get the cell-type proportions per region, runs a chi-square test
of independence for whether composition differs across regions, and renders a
stacked bar of the proportions in one step. pandas/scipy/matplotlib only.

**Citation:** Original method implemented in this repository (crosstab +
chi-square test of independence).

## Annotate cells with CellTypist

`custom.celltypist_annotate` (compute). Predicts a cell-type label per cell with
a pre-trained [CellTypist](https://www.celltypist.org/) model, writing a
categorical `<key_added>` column plus a `<key_added>_conf` confidence column.
Input is log1p / 1e4-normalized on a copy by default; the chosen model is
downloaded on first use.

**Citation:** Domínguez Conde et al., *Cross-tissue immune cell analysis reveals
tissue-specific features in humans*, Science 376:eabl5197 (2022).

## Cellular neighborhoods

`custom.cellular_neighborhoods` (compute) + `custom.cellular_neighborhoods_plot`
(plot). For each cell, takes the cell-type composition of its spatial window
(its k nearest neighbours), then groups those composition vectors into recurring
multicellular niches ("cellular neighborhoods") with Leiden community detection
over a kNN graph in composition space, written to a new `obs` column. `resolution`
sets how finely the compositions are split, so the number of niches follows from
the data instead of being fixed up front. The plot step shows the neighborhood
map, an enrichment heatmap, and composition bars.

Only distinct windows are compared, each with the `n_neighbors` most like it. Tissue
of few cell types has few distinct windows (at most 21, for two types and the default
window of 20 cells), so each is compared with at most a fifth of them. Versions 1.14.0 to
1.23.0 did not limit this. Where there are about 70 distinct windows or fewer, with the
default `n_neighbors`, they could put parts of the tissue that differ in one neighborhood:
all of it for two cell types, and some of it for three or four. Run such a result again.

Windows are built where the viewer draws the cells. On a section imaged as many
fields of view (CosMx), each cell's position within its own field is not where it
sits on the slide, so the windows use the stitched slide coordinates instead and
reach across field edges as the tissue does.

Windows never cross from one sample into another. Give a sample column and each
sample is windowed on its own. Leave it blank on a table of separately acquired
samples that share no coordinates (steinbock, where every image has its own origin
and nothing places one beside another), and each of those samples is windowed on
its own anyway; otherwise all of them would sit on top of one another and every
window would mix cells from different samples.

**Citation:** Schürch et al., *Coordinated Cellular Neighborhoods Orchestrate
Antitumoral Immunity at the Colorectal Cancer Invasive Front*, Cell
182:1341–1359 (2020). The paper clusters the window compositions with k-means;
this implementation substitutes Leiden (Traag, Waltman & van Eck, *Sci Rep*
9:5233, 2019), sharing the same graspologic-native core as `custom.leiden`.

## Milo differential abundance

`custom.milo_differential_abundance` (compute) +
`custom.milo_differential_abundance_plot` (plot). Tests which small, overlapping
neighborhoods of a kNN graph (in an embedding) shift in cell abundance between
two conditions, using a negative-binomial GLM with spatial FDR correction.
Needs a sample key, a two-level condition key, and enough samples per condition.
Each sample must hold a single condition. Results are stored in `uns` for the plot
step.

Releases up to v1.21.0 added the same small count to every sample whatever its size,
so where samples have different numbers of cells their fold changes can be off by half
a unit or more in small neighborhoods. A result one of them saved says so where it is
shown.

**Citation:** Dann et al., *Differential abundance testing on single-cell data
using k-nearest neighbor graphs*, Nat Biotechnol 40:245–253 (2022) (Milo).

## LISI scores

`custom.lisi_scores` (compute) + `custom.lisi_scores_plot` (plot). Local Inverse
Simpson's Index: the effective number of label categories in each cell's local
neighborhood of an embedding. `batch_key` scores batch mixing (iLISI);
`label_key` scores cell-type separation (cLISI). A per-cell integration-quality
diagnostic with no scanpy/squidpy equivalent. The plot step shows the score
distributions and the embedding colored by LISI.

**Citation:** Korsunsky et al., *Fast, sensitive and accurate integration of
single-cell data with Harmony*, Nat Methods 16:1289–1296 (2019) (LISI).

## Proximity and avoidance test

`custom.proximity_test` (compute) + `custom.proximity_test_plot` (plot). For each
ordered pair of cell types, compares the observed nearest-neighbour distance from
one type to the other against a label-permutation null, yielding a z-score for
attraction (closer than chance) or avoidance (farther than chance). Distinct
from squidpy's distance-binned `co_occurrence`. The plot step renders the
pairwise z-score heatmap. Original method of this repo.

Given a sample column, each cell's nearest neighbour is looked for only within its
own sample, and the labels are shuffled only within each sample. Leaving it blank
on a table of separately acquired samples that share no coordinates (steinbock)
uses the table's own sample column, since those samples would otherwise sit on
top of one another and a cell's nearest neighbour could be a cell from another
sample at distance zero.

**Citation:** Original permutation-based proximity/avoidance test implemented in
this repository.

## Region boundary and infiltration

`custom.region_boundary` / `custom.region_boundary_plot` and
`custom.infiltration_profile` / `custom.infiltration_profile_plot` (compute +
plot). Derives a tissue region from cell-type labels (no hand-drawn geometry),
computes each cell's **signed distance** to the region margin (negative inside,
positive outside), and then profiles a target population's abundance as a
function of that distance — the infiltration curve. Original method of this repo.

**Citation:** Original method implemented in this repository.

## Pseudobulk DE with DESeq2

`custom.pseudobulk_deseq2` (compute) + `custom.pseudobulk_deseq2_plot` (plot).
Sums **raw integer counts** per (sample × cell type) into bulk-like profiles and
runs PyDESeq2 with the samples as replicates and an explicit condition contrast,
one fit per cell type — the replicate-aware alternative to `rank_genes_groups`
for condition comparisons. Requires ≥2 pseudobulk samples per condition per cell
type (others are skipped). Each sample must hold a single condition: to compare
regions within sections, name the section and the region together in one column. A
positive log2 fold change is higher in the tested level than in the reference. The
plot step renders an MA plot and a volcano for a chosen cell type.

**Results saved by releases up to v1.21.0** can have wrong fold changes when shrinkage
was on (the default). They were computed against the condition's first level instead of
the chosen reference. The first level is the first by name, unless the column has an
order of its own, as a categorical column can:

- *The reference is the first level*: right. `case` against `control` is right where the
  column's order is control, case.
- *The tested level is the first, of two*: the sign of every fold change is reversed.
- *Another level is the first, of three or more*: the fold changes are against that one.

The p-values, test statistics and mean expression are right in every case, so an exported
table shows whether its signs are reversed: `log2FoldChange` and `stat` then have opposite
signs, and `log2FoldChange` is put right by giving it the sign of `stat`. Where the signs
agree, two conditions are right as they are; with three or more, check which level is the
first. The app goes by the column's order beside a saved result or figure, and says so
when the column can't tell it. The plot step draws only a result it knows to be right. Run
the step again where the fold changes are wrong, and replace any table or figure made from
them.

**Citation:** Love, Huber & Anders, *Moderated estimation of fold change and
dispersion for RNA-seq data with DESeq2*, Genome Biol 15:550 (2014); pseudobulk
aggregation per Squair et al., Nat Commun 12:5692 (2021).

## Region feature differences (Kruskal-Wallis)

`custom.region_feature_kruskal` (compute) + `custom.region_feature_kruskal_plot`
(plot). For each cell type, tests which genes differ in expression **across
regions** with the Kruskal-Wallis H-test — the non-parametric, multi-sample
analogue of one-way ANOVA — and Benjamini-Hochberg FDR-adjusts across genes. The
compute step stores the top genes per cell type (statistic, p-value, adjusted
p-value, and per-region mean expression) in `uns[key_added]`; the plot step draws
a gene × region heatmap of per-gene z-scored mean expression for one cell type
(blank picks the most differential cell type). Cells with no region, and those a drawn
region set leaves as `unassigned`, are left out; tick **include_unassigned** to count the
latter as a region. Releases up to v1.21.0 counted both as regions, and a result one of
them saved says so where it is shown. The test compares individual cells
within one section, so its p-values describe this sample — use *Pseudobulk DE
(DESeq2)* when you have biological replicates per condition.

**Citation:** original method implemented in this repository; Kruskal & Wallis,
*Use of ranks in one-criterion variance analysis*, JASA 47:583-621 (1952).

## SpatialData zarr import

`io.read_zarr` (read). Opens an existing SpatialData store as a new session for
the "Import Data" flow. Accepts a `.zarr` directory, a compressed archive of one
(`.zarr.zip` or `.zarr.tar.gz`), or the folder of a version saved in the web app
([docs/LAYER_FORMAT.md](../../../../docs/LAYER_FORMAT.md)), which holds only what it
changed over the store below it. An archive is unpacked, and a version assembled with
everything below it, into a temporary directory the session owns and removes on
close. Wraps `spatialdata.read_zarr` — the reflected reader alone only opens a
`.zarr` directory, so the archive and version handling is added here. Displays,
plots and the rest of the `app_state` in the object are not reloaded (raw import,
not a checkpoint reload), but a compute history recorded by this app is carried
into the new session so the provenance of the data stays visible in History.

Two optional parameters suit a store written by an instrument or another program.
**selection** names the element groups to read (images, labels, points, shapes,
tables): leaving out points skips unpacking them, which can be most of an export's
size, and nothing draws them. **table** names the table to open on, for a store
holding several; otherwise it is the first by name. A store from elsewhere is also
brought into the shape the viewer reads. Cell coordinates stored as a data frame of
`X`/`Y` columns in `obsm['spatial']` become an array. A table spanning several regions
(a plate's wells, a slide's fields of view) whose coordinates are relative to each
region gets the stitched world coordinates as `obsm['spatial_<system>']`, so the
regions are laid out side by side instead of drawn on one origin; this happens only
when the coordinates fit their regions as local ones and not as world ones.

**Citation:** SpatialData (Marconato et al., Nat Methods 22, 58-62 (2025));
`.zarr.zip` / `.zarr.tar.gz` archive extraction and saved-version reading original to
this repository.
