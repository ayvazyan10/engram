import { useEffect, useState } from 'react';
import type { CodeArea, CodeAreaAction, CodeOverview } from '../../lib/api.js';
import { showToast } from '../../shell/Toasts.js';
import { useCodeStore, messageOf } from './codeStore.js';
import { PairGlyph } from './AreaTable.js';
import { areaHref, fmt } from './parts.js';

const NAME_MAX = 60;
/** Links out of an area the inspector lists. */
const LINKS_SHOWN = 4;

interface Props {
  ns: string;
  overview: CodeOverview;
  area: CodeArea;
  /** The area to keep selected once a change lands (a merge keeps its first id). */
  onChanged: (id: string) => void;
}

/** What an area change is called in its toast. */
function done(change: CodeAreaAction, nameOf: (id: string) => string): string {
  if (change.action === 'merge') return `Merged ${nameOf(change.b)} into ${nameOf(change.a)}`;
  if (change.action === 'keep_apart') return `Kept ${nameOf(change.a)} and ${nameOf(change.b)} apart`;
  if (change.action === 'rename') return `Renamed to ${change.name}`;
  if (change.action === 'unmerge') return 'Merge undone';
  return `${nameOf(change.a)} is back to its folder name`;
}

/**
 * The selected area, as Map's panel shows a region: its size, where it lives
 * across layers, what it links to, and the merge / rename / keep-apart choices
 * for an area the folders may have split in two.
 */
export default function AreaInspector({ ns, overview, area, onChanged }: Props) {
  const changeAreas = useCodeStore((s) => s.changeAreas);
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const names = new Map(overview.areas.map((a) => [a.id, a]));
  const nameOf = (id: string) => names.get(id)?.name ?? id;

  useEffect(() => setRenaming(false), [area.id]);

  const run = async (change: CodeAreaAction) => {
    setBusy(true);
    try {
      await changeAreas(ns, change);
      onChanged(change.a);
      showToast(done(change, nameOf));
      setRenaming(false);
    } catch (err) {
      showToast(`Could not change the area: ${messageOf(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const layers = overview.layers.filter((l) => overview.areas.some((a) => a.cells[l]?.files));
  const widest = Math.max(1, ...layers.map((l) => area.cells[l]?.files ?? 0));
  const suggestion = overview.suggestions.find((s) => s.a === area.id || s.b === area.id);
  const other = suggestion ? names.get(suggestion.a === area.id ? suggestion.b : suggestion.a) : undefined;
  const links = overview.links
    .filter((l) => l.from === area.id)
    .sort((a, b) => b.imports + b.calls - (a.imports + a.calls))
    .slice(0, LINKS_SHOWN);
  const widestLink = Math.max(1, ...links.map((l) => l.imports + l.calls));
  const changed = area.renamed || area.merged.length > 0;

  return (
    <>
      <div className="cd-insp-h">
        {renaming ? (
          <RenameForm area={area} busy={busy} onCancel={() => setRenaming(false)} onSave={(name) => void run({ action: 'rename', a: area.id, name })} />
        ) : (
          <h2>
            {area.name}
            <span className="cd-chip" data-inferred={!changed || undefined}>
              {area.merged.length ? 'merged' : area.renamed ? 'renamed' : 'inferred'}
            </span>
          </h2>
        )}
        {area.description && (
          <p className="cd-desc" title={area.description}>
            {area.description}
          </p>
        )}
        <dl className="cd-stats">
          <div><dt>files</dt><dd>{fmt(area.files)}</dd></div>
          <div><dt>symbols</dt><dd>{fmt(area.symbols)}</dd></div>
          <div><dt>memories</dt><dd>{fmt(area.memories)}</dd></div>
        </dl>
        <div className="cd-btns">
          <a className="at-btn" href={areaHref(area.id)}>
            Open area<kbd>↵</kbd>
          </a>
          {!renaming && (
            <button type="button" className="at-btn sec" data-key="r" disabled={busy} onClick={() => setRenaming(true)}>
              Rename<kbd>r</kbd>
            </button>
          )}
        </div>
      </div>

      {area.merged.length > 0 && (
        <div className="cd-ps">
          <h3>Merged from</h3>
          <p className="cd-quiet">
            {[area.id, ...area.merged].map(nameOf).join(' + ')}
          </p>
        </div>
      )}

      {suggestion && other && (
        <div className="cd-callout">
          <h3>
            <PairGlyph />
            Probably one feature with {other.name}
          </h3>
          <p>{suggestion.reason}</p>
          <dl className="cd-stats cd-after">
            <div><dt>files after</dt><dd>{fmt(area.files + other.files)}</dd></div>
            <div><dt>imports</dt><dd>{fmt(suggestion.imports)}</dd></div>
            <div><dt>calls</dt><dd>{fmt(suggestion.calls)}</dd></div>
          </dl>
          <div className="cd-btns">
            <button type="button" className="at-btn" data-key="m" disabled={busy} onClick={() => void run({ action: 'merge', a: suggestion.a, b: suggestion.b })}>
              Merge into {nameOf(suggestion.a)}<kbd>m</kbd>
            </button>
            <button type="button" className="at-btn sec" data-key="x" disabled={busy} onClick={() => void run({ action: 'keep_apart', a: suggestion.a, b: suggestion.b })}>
              Keep apart<kbd>x</kbd>
            </button>
          </div>
        </div>
      )}

      <div className="cd-ps">
        <h3>Where it lives</h3>
        {layers.map((l) => {
          const n = area.cells[l]?.files ?? 0;
          return (
            <div key={l} className="cd-lv">
              <span>{l}</span>
              {n ? <i style={{ width: `${(n / widest) * 100}%` }} aria-hidden="true" /> : <span className="cd-quiet">none</span>}
              <b>{fmt(n)}</b>
            </div>
          );
        })}
      </div>

      {links.length > 0 && (
        <div className="cd-ps">
          <h3>
            Links out <small>imports + calls</small>
          </h3>
          {links.map((l) => (
            <div key={l.to} className="cd-lv cd-lv-wide">
              <span>{nameOf(l.to)}</span>
              <i style={{ width: `${((l.imports + l.calls) / widestLink) * 100}%` }} aria-hidden="true" />
              <b>{fmt(l.imports + l.calls)}</b>
            </div>
          ))}
        </div>
      )}

      {changed && (
        <div className="cd-ps">
          <button type="button" className="at-btn sec" disabled={busy} onClick={() => void run({ action: area.merged.length ? 'unmerge' : 'reset', a: area.id })}>
            {area.merged.length ? 'Undo merge' : 'Back to the folder name'}
          </button>
        </div>
      )}
    </>
  );
}

interface RenameProps {
  area: CodeArea;
  busy: boolean;
  onCancel: () => void;
  onSave: (name: string) => void;
}

function RenameForm({ area, busy, onCancel, onSave }: RenameProps) {
  const [value, setValue] = useState(area.name);
  const trimmed = value.trim();
  return (
    <form
      className="cd-rename"
      onSubmit={(event) => {
        event.preventDefault();
        if (trimmed && trimmed.length <= NAME_MAX && trimmed !== area.name) onSave(trimmed);
      }}
    >
      <label htmlFor="cd-rename">Area name</label>
      <input
        id="cd-rename"
        autoFocus
        value={value}
        maxLength={NAME_MAX}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      <div className="cd-btns">
        <button type="submit" className="at-btn" disabled={busy || !trimmed || trimmed === area.name}>
          Save name
        </button>
        <button type="button" className="at-btn sec" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
