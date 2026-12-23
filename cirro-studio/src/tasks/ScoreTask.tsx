// Score a gene set: one value per cell for a list of genes typed or pasted in (scanpy's
// score_genes), written into the draft as a column.
import { useEffect, useMemo, useState } from 'react';
import { plural } from '../app/ui';
import { describeError } from '../cirro/session';
import { ScoreGenes } from '../reports/parts';
import { matchGenes } from './data';
import type { TaskProps } from './TaskPanel';

export default function ScoreTask({ wb, unit }: TaskProps) {
  const handle = wb.handle!;
  const [names, setNames] = useState<string[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [column, setColumn] = useState('gene_set_score');
  useEffect(() => {
    let live = true;
    handle.source.searchVarNames('', Infinity).then((all) => live && setNames(all), (e) => live && setProblem(describeError(e)));
    return () => {
      live = false;
    };
  }, [handle]);
  const { found, missing } = useMemo(() => (names ? matchGenes(text, names) : { found: [], missing: [] }), [text, names]);
  return (
    <div className="task-body">
      <p className="muted">One value per {unit}: its mean expression of the genes, less that of genes expressed at similar levels (scanpy's score_genes).</p>
      <label className="field">
        <span>Genes, separated by commas, spaces or lines</span>
        <textarea className="input" rows={5} value={text} placeholder="EPCAM, KRT8, KRT18" spellCheck={false} onChange={(e) => setText(e.target.value)} />
      </label>
      {!names && !problem && <p className="muted">Reading the names of the genes…</p>}
      {found.length + missing.length > 0 && (
        <p className="muted">
          {plural(found.length, ['gene', 'genes'])} found.{missing.length > 0 && <> Not in this dataset: {missing.join(', ')}.</>}
        </p>
      )}
      <label className="field"><span>Column</span><input className="input" value={column} onChange={(e) => setColumn(e.target.value)} /></label>
      {problem && <p className="notice notice-danger">{problem}</p>}
      <ScoreGenes wb={wb} handle={handle} genes={column.trim() ? found : []} name={column.trim()} note={`score of ${found.join(', ')}`} label="Score the genes" primary />
    </div>
  );
}
