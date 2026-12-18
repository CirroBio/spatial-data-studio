import type { DisplayEncoding } from '../types';

/** The groups a spatial encoding shows on their own; empty shows every group. A store
 *  saved before several could be shown carries the one group in `isolated_category`. */
export function isolatedCategoriesOf(encoding: DisplayEncoding): string[] {
  if (encoding.isolated_categories) return encoding.isolated_categories;
  return encoding.isolated_category != null ? [encoding.isolated_category] : [];
}

/** The encoding showing `categories` on their own, with the single-group key dropped so
 *  it cannot disagree with them. */
export function withIsolatedCategories(encoding: DisplayEncoding, categories: string[]): DisplayEncoding {
  const { isolated_category: _legacy, ...rest } = encoding;
  return { ...rest, isolated_categories: categories };
}

/** The groups shown on their own after a click on `category` in a legend. A plain click
 *  shows that group alone, or every group when it already is the only one shown; with
 *  Shift, Ctrl or Cmd held (`additive`) it joins or leaves the groups already shown. */
export function isolateOnClick(current: readonly string[], category: string, additive: boolean): string[] {
  if (additive) {
    return current.includes(category) ? current.filter((c) => c !== category) : [...current, category];
  }
  return current.length === 1 && current[0] === category ? [] : [category];
}
