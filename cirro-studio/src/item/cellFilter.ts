// The cells being looked at: those in the chosen groups of every column in the filter. One
// filter per opened dataset, for the life of the page. The canvases hide the cells outside
// it, a drawn selection leaves them out, and Composition and the gene tests count only the
// cells in it.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { CheckpointHandle } from '@cirrobio/spatial-viewer';
import { describeError } from '../cirro/session';
import { readGroups } from '../tasks/data';

/** A column and the groups of it a cell may be in; none chosen yet restricts nothing. */
export type CellFilter = { column: string; categories: string[] }[];

interface FilterState {
  filter: CellFilter;
  // The cells in the filter, 1 or 0 for each cell; null when nothing restricts them.
  kept: { mask: Uint8Array; count: number } | null;
  // Why the filter can't be applied, such as a column taken out since.
  problem: string | null;
}

const EVERY_CELL: FilterState = { filter: [], kept: null, problem: null };

interface Entry { state: FilterState; listeners: Set<() => void> }
const entries = new Map<string, Entry>();

function entry(key: string): Entry {
  let e = entries.get(key);
  if (!e) {
    e = { state: EVERY_CELL, listeners: new Set() };
    entries.set(key, e);
  }
  return e;
}

function set(key: string, patch: Partial<FilterState>) {
  const e = entry(key);
  e.state = { ...e.state, ...patch };
  e.listeners.forEach((l) => l());
}

/** The columns of a filter with a group chosen. */
export const restricting = (filter: CellFilter): CellFilter => filter.filter((c) => c.categories.length > 0);

export function setCellFilter(key: string, filter: CellFilter) {
  set(key, restricting(filter).length ? { filter } : { filter, kept: null, problem: null });
}

export const cellFilterOf = (key: string): CellFilter => entry(key).state.filter;

export function useCellFilter(key: string): FilterState {
  const e = entry(key);
  const subscribe = useCallback((l: () => void) => {
    e.listeners.add(l);
    return () => e.listeners.delete(l);
  }, [e]);
  return useSyncExternalStore(subscribe, () => e.state);
}

/** Works out which cells the dataset's filter keeps, again when the filter or one of its
 * columns changes. The page that shows the dataset calls it once. */
export function useApplyFilter(key: string, handle: CheckpointHandle | null, dataVersions: Record<string, number>) {
  const { filter } = useCellFilter(key);
  const versions = filter.map((c) => dataVersions[`obs:${c.column}`] ?? 0).join();
  useEffect(() => {
    if (!handle || !restricting(filter).length) return;
    let live = true;
    filterMask(handle, filter).then(
      (mask) => live && set(key, { kept: mask && { mask, count: mask.reduce((n, v) => n + v, 0) }, problem: null }),
      (e: unknown) => live && set(key, { kept: null, problem: describeError(e) }),
    );
    return () => {
      live = false;
    };
  }, [key, handle, filter, versions]);
}

/** 1 for each cell in one of the groups of a column, 0 for the others. */
export async function groupMask(handle: CheckpointHandle, column: string, wanted: string[]): Promise<Uint8Array> {
  if (!handle.fields.obs.some((f) => f.name === column)) throw new Error(`There is no longer a column “${column}”.`);
  const { codes, categories } = await readGroups(handle, column);
  const chosen = new Uint8Array(categories.length);
  for (const category of wanted) {
    const code = categories.indexOf(category);
    if (code < 0) throw new Error(`“${column}” no longer has a group “${category}”. Choose the group again.`);
    chosen[code] = 1;
  }
  // A cell in no group has the code -1, which `chosen` doesn't hold.
  return Uint8Array.from(codes, (code) => chosen[code] ?? 0);
}

/** 1 for each cell in the filter, 0 for the others; null for a filter that restricts nothing. */
export async function filterMask(handle: CheckpointHandle, filter: CellFilter): Promise<Uint8Array | null> {
  const [first, ...others] = await Promise.all(restricting(filter).map((c) => groupMask(handle, c.column, c.categories)));
  if (!first) return null;
  return first.map((kept, cell) => (kept && others.every((mask) => mask[cell]) ? 1 : 0));
}

const LISTED = 3;

/** Groups by name, the first few of many. */
export const listGroups = (categories: string[]) => (categories.length > LISTED + 1
  ? `${categories.slice(0, LISTED).join(', ')} and ${categories.length - LISTED} more` : categories.join(', '));

/** The filter in words: "cell_type: B cell; core: A1, A2". */
export const describeFilter = (filter: CellFilter) => restricting(filter).map((c) => `${c.column}: ${listGroups(c.categories)}`).join('; ');

/** What a result made under the filter adds to its title, its account of itself and its
 * parameters, and keeps to find the cells again; nothing for a filter that restricts nothing. */
export function filterRecord(filter: CellFilter) {
  const inWords = describeFilter(filter);
  return inWords
    ? { title: ` (${inWords})`, about: ` Only cells in the filter were used: ${inWords}.`, parameters: { filter: inWords }, summary: { filter: restricting(filter) } }
    : { title: '', about: '', parameters: {}, summary: {} };
}
