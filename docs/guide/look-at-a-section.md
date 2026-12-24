# Look at a section

Click an item of spatial data on the [map](find-a-dataset.md#the-map), and its
[store](glossary.md#store) opens across the whole page: one [section](glossary.md#section),
every cell over the tissue image. It is read in place: no copy is downloaded, only the
pieces on screen. Pan and zoom as you would on a map. The color legend, the image's
channels and an overview of the whole section are drawn on the image itself. Click the
color legend's title to fold a long legend away, and again to bring it back. Click a group
in the legend to show its cells on their own, and again to show every cell. Shift-click
(or Ctrl- or Cmd-click) other groups to show them alongside it, and Shift-click a shown
group to hide it again. Point at a
cell to see what its color stands for: its group, or its value for a gene or other number.
If the cells' positions, the chosen coloring or the tissue image can't be read, a message
on the view says which, and why.

![A Xenium pancreas section open in the web app: every cell drawn over the immunofluorescence image and colored by its cellular neighborhood, with the analysis tasks in a drawer on the left and the display settings in a drawer on the right.](../images/web-app.jpg)

The line above it starts with the way back to the map, names the store, counts its cells
(spots, for Visium) and genes, says where it came from, and links the run or image it was
made **from** and what it was **made into**. **Details**, at its end, has the rest: its
size, its data type, when it was added and its place in the project. A [version](glossary.md#version)
shows as *Version N · its title* beside the name of the store it was saved on, and keeps
that store's credit. Esc closes menus and an open task, but never leaves the dataset: the
way back does.

## Tabs

Tabs over the top of the view switch what is shown:

- **Tissue**: every cell over the image.
- **Cell map**: the store's UMAP or other embedding, or one that
  [Find clusters](analyze.md#cell-types) made here.
- **Composition**: cells per group of the current color, or, with a column chosen under
  **Across**, how each of that column's groups is made up
  ([Compare composition](analyze.md#compare-composition)). A color of values rather than
  groups, or of more than 100 groups (too many to color), has nothing to count, and the
  view says so.
- **Versions**: the store's history.
- **Reports** and **Figures**: a menu each of the reports and figures kept with it, when
  there are any.

Composition, Versions and an open report have no display settings, so they have no Display
drawer and take its side of the page.

A figure or report the store lists but whose data can't be read (a version copied
somewhere without all of its files, say) stays in its menu, named with the reason, and
can't be opened; the others open as usual.

Beside the tabs are **Filter cells** ([Show only some cells](#show-only-some-cells)),
**Color by** (the same box as in the Display drawer, below: type a
gene's or an annotation's name and pick it), a scale bar (when the store says its
coordinates are microns), zoom out and in, **Fit to data** and **Save as a figure**, the
camera ([Keep a figure](analyze.md#keep-a-figure)), which stay in reach when the drawers
are away; when the view is narrow they move under the tabs, and the tabs take a second row
rather than run off the view. On **Composition** the same place holds
**Filter cells**, **Color by**, which picks the groups counted, and **Across**, the column they are counted
across. For a Visium
store, whose observations are capture spots, the header, the map's tab, Composition and
Label cells say spots rather than cells.

## Show only some cells

**Filter cells** shows only the cells in the groups you choose, from as many columns as you
like: a few cores of a tissue microarray in one, B cells in another. Choose a column, tick
its groups, and add the next column. A cell is shown when it is in a ticked group of every
column. The button then says how many cells are left, and the **×** beside it shows them
all again.

The filter holds on the tissue and the cell map, whatever they are colored by, and a shape
you draw selects only the cells shown. [Marker genes, Compare
groups](analyze.md#analyze-only-some-cells) and Composition use only those cells; the other
analyses use every cell. No cells are removed from the data. A version saved while cells
are filtered opens with the filter on, until the page is reloaded.

A filter needs groups that are already annotations. For the cores of an array, draw around
each with **Label cells**, or load them with **Import annotations**
([Annotate](analyze.md#annotate)).

## Drawers

Two drawers float over the view. Pull one in with its tab at the edge of the view and
push it away with its arrow, or press **[** for the left one, **]** for the right one
and **\\** for both at once; the app remembers which you keep open. In a window narrower
than 1,100 pixels only one is out at a time, and in one narrower than 860 pixels a
section opens with both away.

- **The left drawer** holds the analysis tasks, grouped by question
  ([Analyze in the browser](analyze.md)).
- **Display**, the right drawer, holds the display settings, the same panel with the same
  names as in an Analysis Workspace: **View** (cells and image on or off, mirroring, zoom,
  the overview, fit), **Cells** (first **Color by**, with the color range when the color
  is a number, and the color legend and its title; then render mode, point size and
  shape, the cell boundaries and their style, opacity, and each category's color) and
  **Image** (which image, a light or dark backdrop, and each channel's color, contrast
  and name).

**Color by** is one search box: click it to list the store's
[annotations](glossary.md#annotation), groupings first, or type a gene's name to find it.
Arrow keys and Enter pick from the list and Esc closes it. When the store has layers,
**Gene values** below it picks whether a gene is read from the expression matrix or from
one of them.

## How a section first opens

A store first opens with a light backdrop behind a stained (brightfield) slide and a dark
one behind fluorescence, and the legends and overview take the backdrop's colors. It
opens colored as it was saved, unless that color has a single group (a column every cell
shares), in which case it opens colored by its first grouping with 2 to 50 groups. A
store with no such grouping opens with its cells drawn as outlines (where it has cell
boundaries), so the image shows through them. A gene or other number is colored from the
1st to the 99th percentile of the cells' non-zero values (from zero when some cells are
zero), so a few cells with very high counts don't leave the rest of the tissue dark; cells
past either end take its color, and the legend marks that end with ≥ or ≤. **Color
range** sets the range by hand and **Reset** returns it. The tissue and the cell map share
one color: choosing a color, its range, its legend title or a group's color on one changes
the other.
