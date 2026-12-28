# Analyze in the browser

The left drawer of an [opened section](look-at-a-section.md#drawers) lists the analyses.
Each one runs in your browser, on the data in view, and nothing is sent anywhere to
compute it. What it makes is kept with the data: in the
[unsaved changes](glossary.md#unsaved-changes) until you
[save a version](cirro.md#save-a-version), then in the version.

**Find clusters**, **Local quality check**, **Spatial domains** and **Cellular niches** write a
column, and suggest a name the cells don't have yet. Give one they have and the button says
that the run replaces it, in your unsaved changes and then in the version you save.

## The analyses

The drawer groups them by the question they answer. Click a group's name to fold it away;
the app remembers which you fold. An analysis of the tissue around each cell says how many
neighbors it looks at ([Neighbors and samples](#neighbors-and-samples)).

### Annotate

- **Label cells**: draw around cells and name them, into a new column (*labels* unless you
  name another) or one you have. With the lasso, drag around the cells (each loop adds to
  the selection when you let go) or click point by point; or drag a circle, ellipse, square
  or rectangle. While you draw, hold Space and drag to pan.
- **Import annotations**: add columns from a table made elsewhere, such as cell types
  from another tool or a pathologist's review, as a CSV or tab-separated file with a row
  per cell. One column names the cell; the app finds which one, and whether it matches
  the cells' names or another of their annotations, and says how many cells matched and
  how many rows name no cell in the store. Every other column is added as **Numbers**,
  **Groups** or **Text**: numbers when every value is one, groups when values repeat,
  text otherwise, and you can change each one, rename it, or leave it out. A cell the
  file doesn't name, or whose value is blank, gets no value. A column with the name of
  one the cells already have, and the position columns of a downloaded table, start
  left out; tick one to add it, and an annotation of the same name is replaced in the
  next version. A file that names a cell
  on more than one row can't be imported. Where samples were joined, a name can be that of a
  cell in each, as Visium barcodes are: the app then says how many rows name more than one
  cell, and adds nothing until you choose the column that tells the samples apart and the
  sample the file is from (or the file's own column of samples, chosen for you only when it
  puts every row on one cell), or tick that a row is for
  every cell it names, as in a table with a row per cluster. Text is free text, such as a note per cell,
  kept with the cells. It is listed under Color by like a grouping, but with a different
  value on nearly every cell it gives each cell its own color, so the tissue stays colored
  by the first column imported as numbers or groups. To start a file from the cells' own names,
  **Download the cell table** (the spot table, for spots) in the same panel: a row per
  cell with its name, position and every annotation it has, from the version you're
  looking at, unsaved changes included. Add columns to it and load it back.
- **Cell annotations**: every grouping and value the cells carry. Color the tissue by one,
  or remove one from the next version.
- **Score a gene set**: one value per cell for a list of genes you type or paste in. See
  [Score a gene set](#score-a-gene-set).

<details>
<summary>What Import annotations reads and writes</summary>

The file is a `.csv`, `.tsv` or `.txt`, its first line the column names. It is
tab-separated when that line holds a tab, comma-separated otherwise; quoted values may
hold commas, quotes (doubled) and line breaks. A blank value, `NA`, `NaN`, `N/A`, `null`,
`None` or `<NA>` (in any case) is missing. A column becomes groups when it has at most
1,000 different values and they repeat (no more than half as many as the values
present). A column with no values at all is left unticked. The key is matched exactly,
after trimming spaces at either end, against the table's `obs` index or the `obs` column
you choose.

Each column is written to `obs`: numbers as a `float32` array, or `float64` when
`float32` would round a value; groups as a pandas Categorical, its categories in natural
order (`2` before `10`); text as a plain string array, a missing value as the empty
string, as anndata writes a string column whose values don't repeat. Each is recorded
in the version with the note *from* and the file's name.

The downloaded table is a comma-separated file named after the store and its cells
(`<store>-spots.csv`). Its first column, `spot_name` or `cell_name` (with `_2` added
when the cells already have an annotation of that name), is the `obs` index; then the
position as `<key>_x` and `<key>_y` from the `obsm` field the tissue view draws, such as
`spatial_x` and `spatial_y`; then every `obs` column, groups and text as their values
and numbers to `float32` precision, a missing value empty. Gene expression is not in it.

</details>

### Check quality

- **Local quality check**: flags the cells with far fewer counts or genes, or a far higher
  mitochondrial share, than the cells around them. See
  [Check quality](#check-quality-against-the-neighbors).

### Cell types

- **Find clusters**: Leiden clustering the way scanpy does it by default. Counts are
  normalized and log-transformed, the most variable genes go into a PCA, and Leiden
  works on the cells' nearest-neighbor graph. Resolution is yours to set. The report
  shows each cluster's size and where it is, and how much of the variation the PCA's
  components hold. **Make a cell map of them** lays the cells out as a UMAP from the same
  graph, which the **Cell map** tab then shows; it is chosen to begin with for a dataset
  that has no cell map. A dataset with several keeps them all: the map's **Display** drawer
  has an **Embedding** picker.
- **Marker genes**: each group of a column against all the others. The report shows
  every group's strongest markers in one dot plot, then a card per group: its size,
  where its cells are, and what marks it.
- **Compare groups**: a Wilcoxon test of every gene between two groups. A group can be one
  or more categories of any column, or the cells you selected on the tissue; a cell in both
  groups counts in the first. A column with more than 1,000 groups, such as one of cell
  IDs, can't be compared. The report shows the
  volcano beside maps of where the two groups are, and each side's strongest genes.
  A triangle at the volcano's edge is a gene past the end of its axis. With fold changes,
  most are genes that no cell of one group has, but a gene that both groups have can be one
  too. With differences in mean, it is a gene whose difference is far larger than the rest.
  Triangles with the same p-value lie on each other, so the line under the axis says how
  many there are. The table and a triangle's tooltip give the gene's own value. Where the
  report is too narrow for the volcano, it says so: close **Tasks** or widen the window.

Both tests need to know what the values are to say how large a difference is; see
[Fold changes, or differences in mean](#fold-changes-or-differences-in-mean).

### Tissue organization

- **Spatial domains**: divides the tissue into regions by expression and location
  together, with no cell types needed first. See [Find spatial domains](#find-spatial-domains).
- **Cellular niches**: each cell's mix of groups among its nearest neighbors, clustered
  into niches and written as a new column. The report shows what each niche is made of
  and where it is.
- **Composition**: opens the **Composition** tab, which counts the cells of each group. See
  [Compare composition](#compare-composition).

### Who is near whom

- **Neighborhood enrichment**: how often each pair of groups are neighbors, against
  what shuffling the labels would give. The report shows the heatmap, the pairs that sit
  together and apart most, and a card per group saying which groups it neighbors.
  **Also score each direction** takes a group's cells that have any of the other beside
  them, and compares how many each has with shuffled labels (COZI's score). A T cell inside
  a tumor may have nothing but tumor cells around it, while a tumor cell beside one has
  mostly other tumor cells. Read the score with the number: a group with nearly all of its
  neighbors in the other is surrounded by it, while a high score from one or two means the
  other is rare and comes in clumps. It draws 1,000 shuffles; turn it off for a faster run.
- **Relationships across distances**: the same question asked at every distance, from a
  cell's immediate surroundings to regions of the tissue. See
  [Compare distances](#compare-distances).
- **Distance to a region or cell type**: how far each cell is from the nearest of a cell
  type, or of the cells you drew around, and which groups and genes change going away from
  it. See [Follow a change with distance](#follow-a-change-with-distance).

### Spatial genes

- **Spatially variable genes**: Moran's I of every gene over each cell's nearest neighbors
  on the tissue. The report maps the strongest genes, and sorts the strongest
  60 into spatial patterns: genes whose maps look alike.

### Neighbors and samples

An analysis that works on groups starts on the column the tissue is colored by, when
that column has groups (at least two, and no more than 100); choose another as you like.

**Neighbors per cell** is how many of the nearest cells count as a cell's neighbors: six
for **Neighborhood enrichment**, **Spatial domains** and **Spatially variable genes** and
ten for **Cellular niches**, as squidpy and Schürch et al., whose method **Cellular niches**
follows, have them. Choose another number in any of them and all of them use it, so their
results describe the same surroundings; **Back to each one's own** undoes that. **Local quality check** keeps a number of its own.
The samples below are shared the same way, and by every analysis of neighbors or distance.

These analyses look at the cells around each cell, so a dataset that holds several
[samples](glossary.md#sample) needs one more choice: under **Samples**, the column that
names them. Neighbors are then found within each sample, never across two, and each is
compared with chance or with the average in its own sample. A dataset whose samples were
acquired separately and share no coordinates, so that they lie on top of one another,
starts with that column chosen; the × beside it treats everything as one sample.

Samples laid out side by side, such as the cores of an array, start with none chosen, so
choose the column yourself. Without it, everything is treated as one piece of tissue.
Labels are shuffled across samples, so two cell types that are both common in one sample
look like neighbors by preference; a gene that is only higher in one sample looks like a
spatial pattern; and a distance can run to another sample.

The report says how many samples were used, and how many cells were left out because they
are in no sample or in one with too few cells to have that many neighbors.

<details>
<summary>How the samples are found and used</summary>

**Samples** starts on the table's `region_key` column when the table annotates more than
one region and the tissue is drawn from `obsm['spatial']`, as a steinbock dataset is. A
table whose regions share a space, such as a CosMx slide's fields of view, is drawn from
its stitched coordinates and starts with none. An Analysis Workspace's cellular
neighborhoods and proximity test follow the same rule.

A sample is used when it has more cells than the number of neighbors asked for. Neighborhood
enrichment shuffles the labels within each sample. Moran's I measures each cell against its
own sample's mean, so a gene that is only higher in one sample than another does not count
as a pattern. Niches are clustered over all samples together, so one niche can appear in
several. The gene patterns still compare maps drawn over all the samples at once, which
overlap when the samples do. The column is kept with the result as `library_key`.

</details>

### What the analyses need, and how long they take

The gene analyses need the store's expression matrix. Stores saved without one still
offer labelling, neighborhoods, niches, distance (without its genes) and figures, and the drawer names the analyses they
can't run. An analysis shows that it is running, with **Cancel**, from the moment you
start it. The first gene analysis on a store reads its expression matrix, with a
progress bar: for the larger public examples that is around 100 MB, about ten seconds on
a good connection. The page stays usable while it reads, and later analyses of the same
store, or of any version of it, reuse it, until you analyze a different store. Clustering
is the slowest: seconds for tens of thousands of cells, about half a minute for 200,000,
and about as long again to make a cell map of them. Finding clusters again at another
resolution, or spatial domains after clusters, takes a few seconds, since only the last
step is repeated; a cell map is made again each time.

An analysis stops when the matrix has missing or infinite values, and names a gene that
has one.

Some matrices are too large for a browser to hold, such as the gene scores of a spatial
ATAC-seq section, which have a value for nearly every gene in every cell. **Compare
groups**, **Marker genes**, **Spatially variable genes** and **Distance to a region or cell
type** still run on them, reading a few hundred genes at a time, and give the same results.
Each run reads the matrix again (twice the first time, if it holds counts), so how long it
takes depends on your connection: it is 3.4 GB for the public AtlasXomics stomach sections.
**Find clusters**, **Spatial domains**, **Local quality check** and scoring a gene set need
every gene at once, and say that they can't run.

<details>
<summary>Which matrices are read in parts</summary>

An `X` stored dense (not as a sparse matrix) with more than about 134 million nonzero
values, estimated from a sample of it.

</details>

### Analyze only some cells

While [cells are filtered](look-at-a-section.md#show-only-some-cells), **Marker genes** and
**Compare groups** test only the cells shown, and *All other cells* means the others shown.
To compare one cell type between cores of a tissue microarray:

1. Under **Filter cells**, choose the cell type.
2. Open **Compare groups**, choose the column of cores for both **Group** and **Against**,
   and tick the cores on each side. The number beside each core is how many cells of that
   type it has.

The task says which cells it will use, and the report's title and heading say which it
used. **Composition** counts only the cells shown too. The analyses of clusters, neighbors,
distances, quality and spatial patterns use every cell, whatever is shown, and say so:
leaving cells out would change which cells are neighbors. Marker genes leaves out a group
with a single cell, or a single one in the filter, and the report names it: any gene seen
only in that cell would pass as its marker.

### Fold changes, or differences in mean

**Marker genes** and **Compare groups** rank cells the same way whatever the values are.
How much higher a gene is depends on what they are:

- **Counts** are normalized and log-transformed first, and the report gives log2 fold
  changes.
- **Log-transformed values**, natural log or log2, give log2 fold changes too.
- **Values that were never log-transformed**, such as protein intensities, also give log2
  fold changes: the ratio of the two means.
- **Scaled values**, where each gene was set to a mean of zero and some values are below
  it, have no fold change. The report gives the difference in mean instead, and calls a
  gene higher in a group when its adjusted p passes and its mean is higher. There is no
  cutoff on the size of the difference, so read down from the strongest.

Counts, scaled values and very large values are plain from the numbers. When they could be
more than one, and the dataset's record of a log-transform doesn't settle it, the task asks
you after the test. scanpy and Seurat take the natural log; other tools often take log2.
*Not sure* gives the difference in mean. The answer holds until you open another dataset,
and the report says which it was.

Versions up to 1.21.0 took every value that was not a count as a natural log. On scaled
values their reports found no markers, on values that were never log-transformed their
fold changes are far too large, and on log2 values about 1.4 times too large. Such a report, or a volcano saved from it, says so when
you open it, and shows the difference in mean or the corrected fold change. One whose
values could be either says that too. The table kept with the data and any file you
downloaded still hold the old numbers: run the analysis again, and remove the old report.

<details>
<summary>How the values are told apart</summary>

Values are counts when they are whole numbers that reach above 1, scaled when any is below
zero, and not log-transformed when any is above 19.9, the log2 of a million. For the
rest, the app looks for scanpy's record of a log-transform, `uns["log1p"]`, and its `base`:
none is the natural log. Values above 13.8, the natural log of a million, can't be natural
logs whatever the record says, so there the task asks. Either log is taken to be of 1 plus
the value, as scanpy's `log1p` makes it.

</details>

### Judge a gene test

**Marker genes** and **Compare groups** count every cell as independent. Neighboring cells
are alike, and one section is one sample however many cells it has, so with many cells
even small differences get a tiny p-value. Judge a gene by the size of its difference and by the share
of cells that express it, and compare several samples before saying that a condition
changes it: in Python, by summing each sample's counts first (a *pseudobulk* test). The
markers of clusters found from the same genes are also sure to differ, because the genes
are what divided the cells; read those p-values as a ranking.

## Compare composition

The **Composition** tab counts the cells in each group of what the tissue is colored
by. Choose a column under **Across**, beside **Color by** over the view, and it counts
them across that column's groups instead: cell types or Leiden clusters across regions, say, or
niches across the areas you drew with **Label cells** (the *labels*
column). Cells with no group in either column are left out, and the view says how many.
A column of more than 100 groups can't be counted across. The **×** beside **Across** (*Count the whole tissue*)
goes back to one bar per group.

The comparison shows:

- a stacked bar for each group of the **Across** column, split into the shares of the
  counted groups in the tissue's colors, under an **Overall** bar of every cell
  counted, the mix each group is compared with. Point at a segment for its count;
- a heatmap of log2 observed over expected: the cells of each counted group in each
  **Across** group, over the number there would be if that group had the overall mix.
  Red is more, blue is fewer;
- every pair in a table: its cells, their share of the **Across** group and of the
  counted group, the cells expected, log2 enrichment, z, p and adjusted p, with
  **Download CSV**.

Each pair is tested with a chi-square test of its 2 × 2 table (in this **Across**
group or not, in this counted group or not), without continuity correction, and the
p-values of all the pairs are Benjamini–Hochberg adjusted together. A pair with an
adjusted p below 0.05 gets a dot on the heatmap. A pair expected to hold fewer than 5
cells isn't tested, and its square is blank. The test counts every cell as independent,
as the gene tests do. Neighboring cells are alike, and the regions of one section are
not replicates, so on a large section almost any difference you can see passes: read
the shade as the size of the difference, and compare sections before claiming that a
condition changes the mix.

**Keep as a report** keeps the comparison with the data, like an analysis's report, and
opens it. In the report, the bars and the heatmap can each be saved as a figure.

## Reports

Each analysis opens as a report across the view when it finishes. A report starts with
what was run, on which column, with which settings and by whom; then the numbers that
sum it up, its charts, and a card for each group, with the full table folded beneath.
**Download CSV**, beside the full table (and beside the neighborhood heatmap), saves the
whole table, every row (every group's, for marker genes), as a CSV file named after the
report, such as `markers-leiden.csv`. Its columns are the table's, and its numbers are
the values themselves rather than the rounded ones on screen: shares as fractions of 1,
and adjusted p-values in full.
A report on groups ends with what to do **Next**, and has the likeliest step at its top: from
clusters to their marker genes, neighborhood enrichment or niches; from niches to
**Composition**, which counts the cell types across them. Each opens on the report's own
column.
The **Reports** menu over the view and the task drawer list every report kept here, and
**Remove…** takes one out. A report draws only on what was kept and on data the app
never changes, so it reads the same whenever it is opened. Its maps show the groups as they
are now: when cells have moved between them since the run, the report says so. Picking a gene in a report
maps it on a thumbnail of the tissue, and from there on the tissue itself. The thumbnails
are the same way round as the tissue view, and turn over with it when its axes are inverted
in **Display**. A report's chart can be saved as a figure.

![A marker-gene report on the Xenium lung example: a dot plot of each cluster's strongest marker genes, beside the Marker genes task in the left drawer, with the unsaved changes listed along the bottom.](../images/web-app-report.jpg)

## Score a gene set

**Score a gene set**, under **Annotate** in the task drawer, takes a list of genes
separated by commas, spaces or lines, in any case. It says how many the dataset has and
names the ones it doesn't. Name the column, and **Score the genes** gives each cell one
value, as scanpy's `score_genes` does: its mean expression of the genes, less that of
genes expressed at similar levels. The score is a new column, and the tissue is colored by
it. When the name is taken, the new column gets a number after it.

Where a report shows genes that go together (a group's markers, the genes higher on one
side of a comparison, a spatial pattern), **Score** turns its top 25, or as many as pass
the cutoffs, into the same kind of score.

## Check quality against the neighbors

A single cutoff on counts for a whole section removes tissue as well as bad cells: some
regions hold cells with little RNA. **Local quality check** compares each cell with its 36
nearest neighbors instead (the number is yours to set), and flags it when its total counts
or its number of genes is far below theirs, or the mitochondrial share of its counts far
above. A new column, *quality* unless you name another, says what each cell was flagged
for: *Low counts*, *Few genes*, *High mitochondrial*, *Several*, or *Passes*.

No cells are removed, and later analyses still use them all. The report maps the flagged
cells beside the ones the same cutoff would flag across the whole tissue, so you can see
which regions the local check spared. Its next step, **Composition**, shows whether the
flagged cells gather in a cell type or region. If they gather in one cell type, that is
usually the cell type and not bad quality: a lymphocyte among tumor cells has fewer counts
than its neighbors because it is small. Check this before leaving flagged cells out of
anything. Spots, which each hold several cells, are less affected.

Flagged cells in a line can mark a scratch or the edge of a fold. The check misses the
inside of a bad patch wider than the neighbors it compares with, since the cells there are
alike. Look for those in the second map and on the image. SpotSweeper finds such patches
with a separate method, which this does not run.

<details>
<summary>How a cell is flagged</summary>

The score is a robust z-score: 0.6745 times the cell's difference from its neighbors'
median, over their median absolute deviation, with counts and genes on a `log1p` scale. A
cell is flagged beyond 3, or the cutoff you set. Where more than half of the neighbors
share one value the score is 0, so the cell is not flagged. These are the rules and defaults
of SpotSweeper's `localOutliers`, which leaves the choice of measures to you. Mitochondrial
genes are those whose names start with `MT-`, in either case. A dataset without any is
checked on counts and genes, and one whose values are not raw counts on genes alone. The check
reads the whole expression matrix, so it can't run on one
[read in parts](#what-the-analyses-need-and-how-long-they-take).

</details>

## Find spatial domains

**Find clusters** groups cells by expression alone, so a cluster is usually a cell type,
scattered through the tissue. **Spatial domains** asks for groups of cells that are alike
*and* near each other: the layers of a cortex, or a tumor and the stroma around it.

- **Weight of location** sets how much being near counts beside being alike. At 1 the two
  count the same. Lower values give domains closer to clusters; higher ones give smoother,
  more compact domains, and more of them.
- **Resolution** gives more, smaller domains as it rises.

Each cell's domain is added as a column, *domain* unless you name another, and the report
shows each one's size and place. **Marker genes** is its next step. A domain can cover
two samples, or two pieces of tissue far apart, when their cells are alike in expression.
The higher the weight of location, the more likely the same structure is split into a
domain per piece, because no cells join the pieces on the tissue; differences in how the
samples were processed split it too. To compare surroundings across samples however far
apart they are, use **Cellular niches**, which looks at what each cell's neighborhood is
made of and not where it is.

<details>
<summary>How domains are found</summary>

Leiden finds groups in two graphs at once, as SpatialLeiden does: the graph of cells alike
in expression that **Find clusters** uses, and one that joins each cell to its nearest
cells on the tissue. It maximizes the sum of the two graphs' modularities. The location
graph's edges are first scaled to weigh as much in total as the expression graph's, so
that a weight means the same on any dataset; SpatialLeiden leaves them as they are, so its
layer ratios don't carry over.

</details>

## Compare distances

**Neighborhood enrichment** looks at the few nearest cells. Two groups can sit side by side
there, or never touch and still share a region, and a group can keep together in patches a
few cells across or in whole layers. **Relationships across distances** tells these apart:
it counts the pairs of cells of each two groups in ten rings of distance, and compares each
count with what shuffled labels would give.

**Look as far as** sets the last ring, as a multiple of the usual gap between a cell and its
nearest; the report gives the distances
themselves, in microns when the dataset gives its scale in them. It shows:

- how far each group keeps together: for a group in separate patches, about their size. One
  marked **or more** is still together at the last ring, so look farther to see how far;
- who is how far from the group you pick: red where there are more of a group at that
  distance than chance, blue where fewer, blank where chance could give the same;
- the pairs of groups in closest company, and those that keep their distance.

Over long distances nearly every group is above or below chance somewhere, because tissue
has regions. A pair that is red close up and fades keeps close company; one that is as red
far out only shares a region. The first distance is a few cells wide (about 220 µm on
Visium, whose spots each hold several cells), so it doesn't show that cells touch.

The question is CRAWDAD's, answered another way. CRAWDAD keeps one distance for what counts
as a neighbor and shuffles the labels within tiles of growing size, so what it finds at a
small scale leaves the larger regions out. Here the distance grows and the labels are
shuffled over the whole sample, so regions count at every distance.

<details>
<summary>How the pairs are counted</summary>

The first ring ends at 2.2 times the typical distance between a cell and its nearest, and
each after it ends the same factor farther out. A group keeps together through the rings
that hold at least 1.1 times the pairs expected, beyond chance. Colors are log2 of the pairs
counted over the pairs expected, and a square is blank within two standard deviations of
chance. Both are worked out over every shuffle of the labels (within each sample, with
**Samples** chosen) and not drawn. A dataset with more than about 200 million pairs in
reach is measured from a random share of its cells to all the others; the report says how
many.

</details>

## Follow a change with distance

**Distance to a region or cell type** measures from a group of cells: one or more categories
of any column, or cells you select on the tissue, such as those along a tumor's edge. It follows
the rest of the cells, or another group. The distance from each cell's center to the
nearest cell of the first group is added as a column of values, *distance_to_* and the
group's name, which you can color the tissue by.

The report divides the followed cells into ten bands of distance with about as many cells
each, and shows:

- the mix of a column's groups in each band, and how far from the first group half of each
  group's cells are;
- the genes whose expression rises and falls most going away, by Spearman's correlation
  with distance, and a heatmap of their average in each band.

A gene can fall away only because the cell type that expresses it does. To see a change
*within* a cell type, follow that type alone. Even then, be wary of genes that belong to
the cells you measured from: near them, some of their transcripts are assigned to the wrong
cell. On Visium a spot holds several cells, so the mix still changes. The report gives no p-values: neighboring
cells are alike, so a test that counts them as independent would pass nearly every gene.
Distances are in microns when the dataset gives its scale in microns, as Xenium and
MERSCOPE datasets do, and otherwise in the dataset's own units. For MERSCOPE this hasn't
been checked on an instrument's own output yet, so check yours: zoom in until you can see
single cells and compare one with the scale bar. A cell should be about 5 to 20 µm wide.

<details>
<summary>Where a MERSCOPE dataset's microns come from</summary>

The cells' positions are in microns, and `images/micron_to_mosaic_pixel_transform.csv` says
how many image pixels a micron is, about 9.26. Some datasets that were packed again for
download have a stand-in for that file that says 1. The distances and the scale bar are
still right for the cells then, but the image is drawn at another scale and doesn't line up
with them. The app doesn't point this out.

</details>

With **Samples** chosen, each distance is to the nearest cell of the same sample. A cell in
a sample that holds none of the first group has no distance and isn't followed.

## Keep a figure

**Save as a figure**, the camera over the tissue and the cell map beside **Fit to data**,
opens in the task drawer; it waits while an analysis runs, since opening it would stop the
run. It takes the view open now, the tissue or the cell map, with its colors and framing.
**Download** saves it as a 300 dpi PNG, a PDF or an SVG of what is between the drawers, one
column (89 mm), two columns (183 mm) or a 16:9 slide wide, and the task names the file it
downloaded; a download of the tissue has a scale bar when the dataset gives its scale in microns. **Keep with the data** saves the figure with the version
instead. A long legend takes more columns before the page grows, and a page stops at
240 mm: groups that still don't fit are left out of the legend, and the task says how many. A PDF can
show Latin, Greek and Cyrillic letters and the usual symbols; when the title or legend has
another character, such as a Chinese one, the task names it, and the PNG and SVG show it.
A color of more than 100 groups has no legend. A color by a number has a colorbar over the
same range as the view, with ≥ or ≤ at an end the values run past.

Once a view is kept, the button reads **Kept with the data** until you pan or zoom, change
how the view is drawn, or change the title, caption or size, so the same figure can't be
kept twice. While the figure is only in the unsaved changes, **Take it out**, in the note
under the button, takes it back out and leaves the rest of the changes as they are.

A figure kept while [cells are filtered](look-at-a-section.md#show-only-some-cells) shows
the same cells when it is opened, and opening any kept view sets the filter to the figure's
own.

A kept figure is saved with the version, listed under the **Figures** tab and on the
map's Figures stage, and opens framed as it was. An open chart figure has **Download**
over it, as a 300 dpi PNG or an SVG; a tissue or cell map figure has **Download…** under
its caption in the Display drawer, which opens **Save as a figure** on the view as the
figure framed it. With a figure open, **Remove…** under
its caption in the Display drawer takes it out: out of the unsaved changes, or, for a
figure saved in an earlier version, out of the next version you save. The version that
kept it still has it, under **Versions**, but the map's Figures stage no longer lists it.

## How the results compare with scanpy and squidpy

The methods follow scanpy and squidpy and are tested against them, so a result agrees
with what Python gives on the same data, with these differences:

- The Wilcoxon test is always tie-corrected (scanpy's `tie_correct=True`), which gives
  sparse genes somewhat smaller p-values than scanpy's default.
- Cells with no group are left out of "the rest" when one group is compared with all
  the others; scanpy counts them in.
- Leiden partitions differ from scanpy's about as much as two scanpy runs with
  different seeds differ from each other; the number of clusters is much the same.
- A cell map made here starts from the first two principal components (umap-learn's
  `init="pca"`), where scanpy starts from the graph's eigenvectors, so clusters land in
  different places. Which cells are near each other agrees as well as between two such maps.
- The most variable genes are exactly the number asked for; scanpy also keeps genes
  tied at the cutoff. The PCA takes at most 5,000 of them.
- Neighborhood enrichment's z-scores are exact: they use the mean and spread over every
  possible shuffle of the labels, worked out by formula, where squidpy draws 1,000
  shuffles. The two differ by the noise in squidpy's draw. The score of each
  direction does draw 1,000, as squidpy's `normalization="conditional"`.
- With **Samples** chosen, enrichment is squidpy's with that column as its `library_key`.
  Moran's I compares each cell with its own sample's mean, where squidpy compares it with
  the mean of all cells.
- Gene-set scores draw their random genes differently from numpy, so they differ from
  scanpy's by sampling noise.
- A composition's tests agree with `scipy.stats.chi2_contingency(..., correction=False)`
  on each pair's 2 × 2 table. An Analysis Workspace's *Region composition* runs one
  chi-square test of the whole table instead, which says whether the mix differs
  anywhere rather than where.

## Cite the methods

A result from these analyses rests on these methods, and on the format the app reads. The
local quality check follows SpotSweeper, and spatial domains SpatialLeiden. Cellular niches
are Schürch et al.'s cellular neighborhoods. Scoring each direction of a pair is COZI
(Schiller et al.). Relationships across distances asks CRAWDAD's question (Dos Santos
Peixoto et al.); following genes with distance asks SpNeigh's, with a rank correlation in
place of its spline models:

- Wolf, F.A., Angerer, P. & Theis, F.J. SCANPY: large-scale single-cell gene expression
  data analysis. *Genome Biol* 19, 15 (2018).
  [doi:10.1186/s13059-017-1382-0](https://doi.org/10.1186/s13059-017-1382-0)
- Palla, G., Spitzer, H., Klein, M. et al. Squidpy: a scalable framework for spatial omics
  analysis. *Nat Methods* 19, 171-178 (2022).
  [doi:10.1038/s41592-021-01358-2](https://doi.org/10.1038/s41592-021-01358-2)
- Traag, V.A., Waltman, L. & van Eck, N.J. From Louvain to Leiden: guaranteeing
  well-connected communities. *Sci Rep* 9, 5233 (2019).
  [doi:10.1038/s41598-019-41695-z](https://doi.org/10.1038/s41598-019-41695-z)
- Totty, M., Hicks, S.C. & Guo, B. SpotSweeper: spatially aware quality control for spatial
  transcriptomics. *Nat Methods* 22, 1520-1530 (2025).
  [doi:10.1038/s41592-025-02713-3](https://doi.org/10.1038/s41592-025-02713-3)
- Cheng, J., Chow, P.K.H. & Liu, N. SpNeigh: spatial neighborhood and differential
  expression analysis for high-resolution spatial transcriptomics. *NAR Genom Bioinform* 8,
  lqag039 (2026). [doi:10.1093/nargab/lqag039](https://doi.org/10.1093/nargab/lqag039)
- Schürch, C.M., Bhate, S.S., Barlow, G.L. et al. Coordinated Cellular Neighborhoods
  Orchestrate Antitumoral Immunity at the Colorectal Cancer Invasive Front. *Cell* 182,
  1341-1359.e19 (2020).
  [doi:10.1016/j.cell.2020.07.005](https://doi.org/10.1016/j.cell.2020.07.005)
- Müller-Bötticher, N., Sahay, S., Eils, R. & Ishaque, N. SpatialLeiden: spatially aware
  Leiden clustering. *Genome Biol* 26, 24 (2025).
  [doi:10.1186/s13059-025-03489-7](https://doi.org/10.1186/s13059-025-03489-7)
- McInnes, L., Healy, J. & Melville, J. UMAP: Uniform Manifold Approximation and Projection
  for Dimension Reduction. [arXiv:1802.03426](https://arxiv.org/abs/1802.03426) (2018).
- Dos Santos Peixoto, R. et al. Characterizing cell-type spatial relationships across
  length scales in spatially resolved omics data. *Nat Commun* 16, 350 (2025).
  [doi:10.1038/s41467-024-55700-1](https://doi.org/10.1038/s41467-024-55700-1)
- Schiller, C. et al. Comparison and optimization of cellular neighbor preference methods
  for quantitative tissue analysis. *Nat Commun* 17 (2026).
  [doi:10.1038/s41467-026-71699-z](https://doi.org/10.1038/s41467-026-71699-z)
- Marconato, L., Palla, G., Yamauchi, K.A. et al. SpatialData: an open and universal data
  framework for spatial omics. *Nat Methods* 22, 58-62 (2025).
  [doi:10.1038/s41592-024-02212-x](https://doi.org/10.1038/s41592-024-02212-x)

## When the browser isn't enough

The browser runs the analyses above. For any other squidpy or scanpy function, for a
recipe of several steps, or for a section too big for your computer, open the dataset
in an [Analysis Workspace](analysis-workspaces.md).
