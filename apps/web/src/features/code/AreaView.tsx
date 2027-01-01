import { useEffect, useState } from 'react';
import { api, ApiError, type CodeAreaDetail, type CodeFileDetail, type CodeFileEntry, type CodeLayer } from '../../lib/api.js';
import { keyOf } from '../../lib/keys.js';
import { useRouteStore } from '../../shell/routeStore.js';
import { showToast } from '../../shell/Toasts.js';
import { Icon } from '../../shell/icons.js';
import { messageOf, useCodeStore } from './codeStore.js';
import { MemoryList } from './Memories.js';
import { CodeState, Hint, NARROW, Ring, baseName, fileHref, fmt, ignoreKey, kindMark, plural } from './parts.js';

/** Top-level symbols the file summary lists. */
const OUTLINE_SHOWN = 6;
const LAYER_ORDER: CodeLayer[] = ['ui', 'logic', 'page', 'api', 'other'];

/** The layer most of a folder's files are in, for its swatch. */
export function folderLayer(files: CodeFileEntry[]): CodeLayer {
  const counts = new Map<CodeLayer, number>();
  for (const f of files) counts.set(f.layer, (counts.get(f.layer) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'other';
}

/** One area opened: its layers, its folders, the chosen folder's files and the chosen file. */
export default function AreaView({ ns, id }: { ns: string; id: string }) {
  const navigate = useRouteStore((s) => s.navigate);
  const changeAreas = useCodeStore((s) => s.changeAreas);
  const [detail, setDetail] = useState<CodeAreaDetail | null>(null);
  const [error, setError] = useState<{ notFound: boolean; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const [filePath, setFilePath] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(null);
    api
      .codeArea(ns, id)
      .then((d) => live && setDetail(d))
      .catch((err: unknown) => live && setError({ notFound: err instanceof ApiError && err.status === 404, message: messageOf(err) }));
    return () => {
      live = false;
    };
  }, [ns, id, attempt]);

  const folders = detail?.folders ?? [];
  const biggest = [...folders].sort((a, b) => b.files.length - a.files.length)[0];
  const folder = folders.find((f) => f.path === folderPath) ?? biggest;
  const files = [...(folder?.files ?? [])].sort((a, b) => b.symbols - a.symbols);
  const file = files.find((f) => f.path === filePath) ?? files[0];

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (ignoreKey(event)) return;
      const at = files.findIndex((f) => f.path === file?.path);
      const handlers: Record<string, () => void> = {
        j: () => setFilePath(files[Math.min(files.length - 1, at + 1)]?.path ?? null),
        k: () => setFilePath(files[Math.max(0, at - 1)]?.path ?? null),
        Enter: () => file && navigate(fileHref(file.path)),
        h: () => navigate('/code'),
      };
      const handler = handlers[keyOf(event)];
      if (!handler) return;
      event.preventDefault();
      handler();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [files, file, navigate]);

  if (error) {
    return error.notFound ? (
      <CodeState title="No such area" body="It may have been merged or renamed since this link was made." action={<a className="at-btn sec" href="#/code">Back to Code</a>} />
    ) : (
      <CodeState title="Could not load this area" body={error.message} action={<button type="button" className="at-btn sec" onClick={() => setAttempt((n) => n + 1)}>Try again</button>} />
    );
  }
  if (!detail) return <CodeState loading title="Loading the area…" />;

  const { area } = detail;
  const layerFiles = LAYER_ORDER.map((l) => [l, area.cells[l]?.files ?? 0] as const).filter(([, n]) => n > 0);
  const undo = async () => {
    try {
      await changeAreas(ns, { action: 'unmerge', a: area.id });
      showToast('Merge undone');
      navigate('/code');
    } catch (err) {
      showToast(`Could not undo the merge: ${messageOf(err)}`);
    }
  };

  return (
    <div className="cd cd-area">
      <div className="cd-side">
        <a className="cd-back" href="#/code">
          <Icon name="back" size={16} />
          Code
          <kbd>h</kbd>
        </a>
        <div className="cd-title-row">
          <h1 className="cd-title">{area.name}</h1>
          <p className="cd-count">
            <b>{fmt(area.files)}</b> files
          </p>
        </div>
        {area.description && (
          <p className="cd-desc" title={area.description}>
            {area.description}
          </p>
        )}
        {area.merged.length > 0 && (
          <p className="cd-merged">
            <span className="cd-chip">Merged {[area.id, ...area.merged].join(' + ')}</span>
            <button type="button" className="cd-link" onClick={() => void undo()}>
              Undo
            </button>
          </p>
        )}
        <div className="cd-segbar" aria-hidden="true">
          {layerFiles.map(([l, n]) => (
            <i key={l} data-layer={l} style={{ flexGrow: n }} />
          ))}
        </div>
        <p className="cd-seglegend">
          {layerFiles.map(([l, n]) => (
            <span key={l}>
              <i data-layer={l} aria-hidden="true" />
              <b>{fmt(n)}</b> {l}
            </span>
          ))}
        </p>
        <h2 className="cd-list-h">
          Folders <span>{fmt(folders.length)}</span>
        </h2>
        <ul className="cd-folders">
          {folders.map((f) => (
            <li key={f.path}>
              <button type="button" title={f.description} aria-current={f.path === folder?.path ? 'true' : undefined} onClick={() => { setFolderPath(f.path); setFilePath(null); }}>
                <i data-layer={folderLayer(f.files)} aria-hidden="true" />
                <span>{f.path}</span>
                <b>{fmt(f.files.length)}</b>
              </button>
            </li>
          ))}
        </ul>
        <p className="cd-hints cd-side-foot">
          <Hint keys={['j', 'k']}>move</Hint>
          <Hint keys={['↵']}>open file</Hint>
        </p>
      </div>

      <div className="cd-ground">
        {folder ? (
          <section className="cd-sheet cd-files-sheet" aria-label={folder.path}>
            <div className="cd-title-row cd-sheet-title">
              <h2>{folder.path}</h2>
              <p className="cd-count">
                <b>{fmt(folder.files.length)}</b> files
              </p>
            </div>
            {folder.description && (
              <p className="cd-desc" title={folder.description}>
                {folder.description}
              </p>
            )}
            <p className="cd-quiet">Sorted by symbols. Rings count linked memories.</p>
            <FileTable files={files} currentPath={file?.path ?? null} onPick={setFilePath} />
          </section>
        ) : (
          <CodeState title="No files here" body="This area has no indexed files. Index the project again to refresh it." />
        )}
      </div>

      <aside className="cd-insp" aria-label="Selected file">
        {file && <FileSummary ns={ns} file={file} />}
      </aside>
    </div>
  );
}

function FileTable({ files, currentPath, onPick }: { files: CodeFileEntry[]; currentPath: string | null; onPick: (path: string) => void }) {
  const most = Math.max(1, ...files.map((f) => f.symbols));
  return (
    <table className="cd-ft">
      <thead>
        <tr>
          <th scope="col">File</th>
          <th scope="col">Symbols</th>
          <th scope="col">Memories</th>
          <th scope="col">Importers</th>
        </tr>
      </thead>
      <tbody>
        {files.map((f) => (
          <tr key={f.path} data-current={f.path === currentPath || undefined} onClick={() => onPick(f.path)}>
            <th scope="row">
              <a href={fileHref(f.path)} onClick={(e) => { if (window.matchMedia?.(NARROW).matches === false && f.path !== currentPath) { e.preventDefault(); onPick(f.path); } }}>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
                  <path d="M6.5 3.5h7l4 4v13h-11z" />
                  <path d="M13.5 3.5v4h4" />
                </svg>
                <span>{f.name}</span>
              </a>
              {f.description && (
                <small className="cd-row-desc" title={f.description}>
                  {f.description}
                </small>
              )}
            </th>
            <td className="cd-bar">
              <i style={{ width: `${Math.max(2, (f.symbols / most) * 90)}px` }} aria-hidden="true" />
              {fmt(f.symbols)}
            </td>
            <td className="cd-mem" data-none={f.memories ? undefined : true}>
              {f.memories ? (
                <>
                  <Ring />
                  {fmt(f.memories)}
                </>
              ) : (
                '–'
              )}
            </td>
            <td className="cd-num">{f.importers ? fmt(f.importers) : <span className="cd-quiet">none</span>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The chosen file at a glance: counts, its top-level symbols and why it is like this. */
function FileSummary({ ns, file }: { ns: string; file: CodeFileEntry }) {
  const [detail, setDetail] = useState<CodeFileDetail | null>(null);
  useEffect(() => {
    let live = true;
    setDetail(null);
    api
      .codeFile(ns, file.path)
      .then((d) => live && setDetail(d))
      .catch(() => live && setDetail(null));
    return () => {
      live = false;
    };
  }, [ns, file.path]);

  return (
    <>
      <div className="cd-insp-h">
        <h2>{baseName(file.path)}</h2>
        <p>{file.path.slice(0, -file.name.length - 1) || 'the project root'}</p>
        {file.description && (
          <p className="cd-desc" title={file.description}>
            {file.description}
          </p>
        )}
        <dl className="cd-stats">
          <div><dt>symbols</dt><dd>{fmt(file.symbols)}</dd></div>
          <div><dt>importers</dt><dd>{fmt(file.importers)}</dd></div>
          <div><dt>memories</dt><dd>{fmt(file.memories)}</dd></div>
        </dl>
        <div className="cd-btns">
          <a className="at-btn" href={fileHref(file.path)}>
            Open file<kbd>↵</kbd>
          </a>
        </div>
      </div>
      {detail && detail.outline.length > 0 && (
        <div className="cd-ps">
          <h3>
            Top level <small>{plural(detail.outline.length, 'symbol')}</small>
          </h3>
          <ul className="cd-toplevel">
            {detail.outline.slice(0, OUTLINE_SHOWN).map((s) => (
              <li key={`${s.name}:${s.startLine}`}>
                <a href={fileHref(file.path, s.name)}>
                  <span className="cd-k">{kindMark(s.symbolKind)}</span>
                  {s.name}
                  <small>{s.symbolKind}</small>
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
      {detail && (
        <div className="cd-ps">
          <h3>
            Why it is like this <small>{plural(detail.memories.length, 'memory', 'memories')}</small>
          </h3>
          {detail.memories.length ? (
            <MemoryList memories={detail.memories.slice(0, 3)} />
          ) : (
            <p className="cd-empty">No memory is linked to this file yet.</p>
          )}
        </div>
      )}
    </>
  );
}
