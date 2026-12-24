// The groups of a column, to choose any number of: a search once there are many, and how
// many cells each holds.
import { useState } from 'react';
import { formatCount } from './ui';

// More groups than this is a column that names cells (IDs, barcodes) rather than grouping them.
export const MAX_LISTED_GROUPS = 1000;
const SEARCH_OVER = 8;

export function GroupChecklist({ groups, chosen, onChange, label }: {
  groups: { label: string; count: number }[]; chosen: string[]; onChange: (chosen: string[]) => void; label: string;
}) {
  const [query, setQuery] = useState('');
  const wanted = query.trim().toLowerCase();
  const shown = wanted ? groups.filter((g) => g.label.toLowerCase().includes(wanted)) : groups;
  // In the column's own order, however they were picked.
  const choose = (picked: Set<string>) => onChange(groups.filter((g) => picked.has(g.label)).map((g) => g.label));
  const toggle = (group: string) => {
    const picked = new Set(chosen);
    if (!picked.delete(group)) picked.add(group);
    choose(picked);
  };
  return (
    <div className="checklist" role="group" aria-label={label}>
      {groups.length > SEARCH_OVER && (
        <input className="input" type="search" value={query} placeholder={`Search ${formatCount(groups.length)} groups`} aria-label={`Search ${label}`}
          onChange={(e) => setQuery(e.target.value)} />
      )}
      <div className="button-row">
        <button type="button" className="link-button" disabled={!shown.length} onClick={() => choose(new Set([...chosen, ...shown.map((g) => g.label)]))}>
          {wanted ? 'Choose all found' : 'Choose all'}
        </button>
        <button type="button" className="link-button" disabled={!chosen.length} onClick={() => onChange([])}>Clear</button>
      </div>
      <div className="checklist-groups">
        {shown.map((g) => (
          <label key={g.label} className="check">
            <input type="checkbox" checked={chosen.includes(g.label)} onChange={() => toggle(g.label)} />
            <span className="checklist-label">{g.label}</span>
            <span className="muted">{formatCount(g.count)}</span>
          </label>
        ))}
        {!shown.length && <p className="muted">No group matches.</p>}
      </div>
    </div>
  );
}
