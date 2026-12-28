// Unsaved changes, and saving them as a version: what will be written, how small it is
// next to the data it sits on, and where it goes.
import { useState } from 'react';
import { reloadCatalog } from '../app/catalog';
import { openItem } from '../app/route';
import { useStudio } from '../app/studio';
import { formatBytes } from '../app/ui';
import { describeError } from '../cirro/session';
import { LAYER_MANIFEST } from '@cirrobio/spatial-viewer';
import { discardDraft, saveDraft, type Workbench } from '../workbench/workbench';
import { describeChange, isRemoval, suggestTitle } from './changes';
import { carryDisplays } from './displayState';

export function DraftBar({ wb, baseSize, datasetName }: { wb: Workbench; baseSize: number; datasetName: string }) {
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const discard = () => {
    setConfirmDiscard(false);
    setProblem(null);
    discardDraft(wb.key).catch((e: unknown) => setProblem(describeError(e)));
  };
  // Saving empties the draft, which takes the bar away; the dialog keeps its place beside
  // it, so it stays open to report how the save went.
  return (
    <>
      {wb.changes.length > 0 && (
        <div className="draft-bar" role="region" aria-label="Unsaved changes">
          <span className="draft-dot" aria-hidden="true" />
          <span className="draft-summary">
            <strong>{wb.changes.length} unsaved change{wb.changes.length === 1 ? '' : 's'}</strong>
            <span className="muted"> · {formatBytes(wb.draftBytes)} to save{wb.draftKept ? '' : ', lost on a reload: this browser could not store them'}</span>
          </span>
          <span className="draft-list">
            {wb.changes.length > 3 && <span className="muted draft-earlier">+{wb.changes.length - 3} earlier</span>}
            {wb.changes.slice(-3).map((c, i) => {
              const text = describeChange(c);
              return <span key={i} className={`chip chip-static ${isRemoval(c) ? 'chip-removed' : ''}`} title={text}>{text}</span>;
            })}
          </span>
          {confirmDiscard ? (
            <span className="button-row">
              <span>Discard {wb.changes.length === 1 ? 'it' : 'them'}?</span>
              <button type="button" className="button" onClick={() => setConfirmDiscard(false)}>Keep</button>
              <button type="button" className="button button-danger" onClick={discard}>Discard</button>
            </span>
          ) : (
            <span className="button-row">
              <button type="button" className="button" onClick={() => setConfirmDiscard(true)}>Discard</button>
              <button type="button" className="button button-primary" onClick={() => setSaving(true)}>Save as a version…</button>
            </span>
          )}
        </div>
      )}
      {problem && <p className="notice notice-danger">{problem}</p>}
      {saving && <SaveDialog wb={wb} baseSize={baseSize} datasetName={datasetName} onClose={() => setSaving(false)} />}
    </>
  );
}

// Cirro refuses dataset names longer than this; the version's manifest keeps the whole title.
const MAX_DATASET_NAME = 100;

function versionName(datasetName: string, title: string) {
  const name = `${datasetName} · ${title}`;
  return name.length <= MAX_DATASET_NAME ? name : `${name.slice(0, MAX_DATASET_NAME - 1).trimEnd()}…`;
}

function SaveDialog({ wb, baseSize, datasetName, onClose }: { wb: Workbench; baseSize: number; datasetName: string; onClose: () => void }) {
  const { collection, session } = useStudio();
  const [title, setTitle] = useState(() => suggestTitle(wb.changes));
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ datasetId: string; note: string } | null>(null);
  const depth = wb.levels.length;

  const save = async () => {
    setProblem(null);
    setProgress(0);
    const giveLook = carryDisplays(wb.key);
    try {
      const { datasetId, key, notice } = await saveDraft(wb.key, {
        title: title.trim() || suggestTitle(wb.changes),
        message: message.trim(),
        createdBy: session?.displayName ?? '',
        name: versionName(datasetName, title.trim() || suggestTitle(wb.changes)),
      }, setProgress);
      giveLook(key);
      reloadCatalog(collection);
      if (notice) setNotice({ datasetId, note: notice });
      else openItem(datasetId, LAYER_MANIFEST);
    } catch (e) {
      setProgress(null);
      setProblem(describeError(e, 'create datasets'));
    }
  };

  if (notice) {
    return (
      <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Version saved">
        <div className="modal">
          <h2>Version saved</h2>
          <p>{notice.note}</p>
          <button type="button" className="button button-primary" onClick={() => openItem(notice.datasetId, LAYER_MANIFEST)}>Open it</button>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Save as a version">
      <form className="modal" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <h2>Save as a version</h2>
        <label className="field">
          <span>Title</span>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} autoFocus />
        </label>
        <label className="field">
          <span>What and why <span className="muted">(optional)</span></span>
          <textarea className="input" rows={3} value={message} onChange={(e) => setMessage(e.target.value)} />
        </label>
        <ul className="save-changes">
          {wb.changes.map((c, i) => <li key={i} className={isRemoval(c) ? 'removed' : ''}>{describeChange(c)}</li>)}
        </ul>
        {collection.access === 'write' ? (
          <p className="save-explain">
            Writes <strong>{formatBytes(wb.draftBytes)}</strong>, only what changed, to {collection.saveTarget}, as version {depth} on
            top of {depth > 1 ? 'the version open now' : 'the original'}{baseSize > 0 && <> ({formatBytes(baseSize)}, not copied)</>}.
          </p>
        ) : (
          <p className="save-explain">
            You can only read this project, so the version ({formatBytes(wb.draftBytes)}) is kept in <strong>this browser only</strong>:
            not on other computers, and nobody else can see it.
          </p>
        )}
        {problem && <p className="notice notice-danger">{problem}</p>}
        {progress !== null && <progress max={1} value={progress} aria-label="Saving" />}
        <div className="button-row">
          <button type="button" className="button" onClick={onClose} disabled={progress !== null}>Cancel</button>
          <button type="submit" className="button button-primary" disabled={progress !== null}>Save version</button>
        </div>
      </form>
    </div>
  );
}
