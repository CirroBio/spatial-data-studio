import type { Change } from '@cirrobio/spatial-viewer';

// The note on a column imported from a file, which the history shows after it.
const IMPORTED_FROM = 'from ';
export const importedFrom = (fileName: string) => `${IMPORTED_FROM}${fileName}`;

const SET_OBS_WORD = { categorical: 'Groups', numeric: 'Values', text: 'Text' } as const;

/** A change in the words the history and the save dialog show; `withNote` adds how it
 * was made, where the change carries that. */
export function describeChange(c: Change, withNote = true): string {
  const note = (n?: string) => (withNote && n ? ` (${n})` : '');
  switch (c.op) {
    case 'set-obs': return `${SET_OBS_WORD[c.kind]} “${c.column}”${note(c.note)}`;
    case 'delete-obs': return `Removed “${c.column}”`;
    case 'set-obsm': return `Embedding “${c.key}”${note(c.note)}`;
    // A result's note is what it is ("Neighborhood enrichment of leiden"); its key is an id.
    case 'set-uns': return `Result “${c.note ?? c.path[c.path.length - 1]}”`;
    case 'delete-uns': return `Removed result “${c.path[c.path.length - 1]}”`;
    case 'set-figure': return `Figure “${c.title}”`;
    case 'delete-figure': return `Removed figure “${c.title}”`;
  }
}

export const isRemoval = (c: Change) => c.op.startsWith('delete-');

/** A default title for a version from what it changes. */
// A version is named for what was found when it holds results ("Clusters in leiden"), since
// the columns they came with are part of them; otherwise for its first change, an added one
// when there is one.
export function suggestTitle(changes: Change[]): string {
  const added = changes.filter((c) => !isRemoval(c));
  // Columns imported together from one file are named for it.
  const notes = new Set(added.map((c) => ('note' in c ? c.note : undefined)));
  const [only] = notes;
  if (added.length > 1 && notes.size === 1 && only?.startsWith(IMPORTED_FROM)) return `Annotations ${only}`;
  const results = [...new Set(added.flatMap((c) => (c.op === 'set-uns' && c.note ? [c.note] : [])))];
  const names = results.length ? results : (added.length ? added : changes).map((c) => describeChange(c, false).replace(/[“”]/g, ''));
  return names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`;
}
