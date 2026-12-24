import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, type CodeFileDetail, type CodeMemoryRef, type CodeOutlineNode, type CodeSymbolDetail } from '../../lib/api.js';
import { keyOf } from '../../lib/keys.js';
import { useRouteStore } from '../../shell/routeStore.js';
import { Icon } from '../../shell/icons.js';
import { useMediaQuery } from '../../hooks/useMediaQuery.js';
import { messageOf, useCodeStore } from './codeStore.js';
import { MemoryList, RankKey, groupMemories } from './Memories.js';
import { Callers, Impact, SymbolHead } from './SymbolPanel.js';
import { CodeState, Hint, areaHref, baseName, dirName, fmt, ignoreKey, kindMark, plural } from './parts.js';

export const JUMP_LABEL = 'Jump to symbol';
const PHONE = '(max-width: 720px)';

export interface FlatSymbol {
  node: CodeOutlineNode;
  depth: number;
}

/** The outline as rows, children under their parent. */
export function flatten(nodes: CodeOutlineNode[], depth = 0): FlatSymbol[] {
  return nodes.flatMap((node) => [{ node, depth }, ...flatten(node.children ?? [], depth + 1)]);
}

/**
 * Which outline symbol a memory means by `name` when the name occurs more
 * than once: the occurrence holding one of its cited lines in this file (where
 * the line is now), else the first. `settled` says whether a line decided it.
 */
export function occurrenceOf(memory: CodeMemoryRef, name: string, rows: FlatSymbol[], path: string): { node: CodeOutlineNode | null; settled: boolean } {
  const candidates = rows.map((r) => r.node).filter((n) => n.name === name);
  const lines = (memory.lines ?? []).filter((l) => l.path === path).map((l) => (typeof l.now === 'number' ? l.now : l.line));
  const hit = candidates.find((n) => lines.some((line) => n.startLine <= line && line <= n.endLine));
  return { node: hit ?? candidates[0] ?? null, settled: Boolean(hit) };
}

/** The innermost symbol whose lines hold `line`. */
export function symbolAt(rows: FlatSymbol[], line: number): CodeOutlineNode | null {
  let best: CodeOutlineNode | null = null;
  for (const { node } of rows) {
    if (node.startLine <= line && line <= node.endLine && (!best || node.endLine - node.startLine <= best.endLine - best.startLine)) best = node;
  }
  return best;
}

function useLoad<T>(load: (() => Promise<T>) | null, key: string): { data: T | null; error: ApiError | Error | null } {
  const [state, setState] = useState<{ key: string; data: T | null; error: ApiError | Error | null }>({ key: '', data: null, error: null });
  useEffect(() => {
    if (!load) return;
    let live = true;
    load()
      .then((data) => live && setState({ key, data, error: null }))
      .catch((err: unknown) => live && setState({ key, data: null, error: err instanceof Error ? err : new Error(messageOf(err)) }));
    return () => {
      live = false;
    };
    // `key` names everything `load` depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state.key === key ? state : { data: null, error: null };
}

/**
 * One file: its symbols with a minimap on the left, the chosen symbol's
 * callers and reach in the middle, and the memories that explain it on the
 * right. A memory that cites lines marks them in the outline and the minimap.
 */
export default function FileView({ ns, path, sym }: { ns: string; path: string; sym: string | null }) {
  const setParam = useRouteStore((s) => s.setParam);
  const overview = useCodeStore((s) => (s.ns === ns ? s.overview : null));
  const phone = useMediaQuery(PHONE);
  const [filter, setFilter] = useState('');
  const [cited, setCited] = useState<CodeMemoryRef | null>(null);
  const [tab, setTab] = useState<'callers' | 'impact' | 'why'>('callers');
  const listRef = useRef<HTMLOListElement>(null);

  const file = useLoad<CodeFileDetail>(() => api.codeFile(ns, path), `${ns}\n${path}`);
  const rows = useMemo(() => flatten(file.data?.outline ?? []), [file.data]);
  const first = rows.find((r) => /class|function/.test(r.node.symbolKind))?.node.name ?? rows[0]?.node.name ?? null;
  const current = sym ?? first;
  /** Which occurrence of a repeated name is selected, by its first line. */
  const [pickedLine, setPickedLine] = useState<number | null>(null);
  const repeated = rows.filter((r) => r.node.name === current).length > 1;
  const line = (repeated && pickedLine) || undefined;
  const symbol = useLoad<CodeSymbolDetail>(current ? () => api.codeSymbol(ns, path, current, line) : null, `${ns}\n${path}\n${current ?? ''}\n${line ?? ''}`);

  const shown = filter ? rows.filter((r) => r.node.name.toLowerCase().includes(filter.toLowerCase())) : rows;
  const citedLines = useMemo(() => new Set((cited?.lines ?? []).filter((l) => l.path === path && l.now !== null).map((l) => (typeof l.now === 'number' ? l.now : l.line))), [cited, path]);
  const citedSymbols = useMemo(() => new Set([...citedLines].map((line) => symbolAt(rows, line)).filter(Boolean)), [citedLines, rows]);

  useEffect(() => {
    setCited(null);
    setPickedLine(null);
  }, [path]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [current]);
  // A cited memory's lines: the first symbol they sit in, and the lines themselves.
  useEffect(() => {
    if (!cited) return;
    listRef.current?.querySelector('[data-cited]')?.scrollIntoView({ block: 'nearest' });
    document.querySelector('.cd-cited')?.scrollIntoView({ block: 'nearest' });
  }, [cited]);

  const pick = (node: CodeOutlineNode) => {
    setPickedLine(node.startLine);
    setParam('sym', node.name);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (ignoreKey(event)) return;
      const exact = shown.findIndex((r) => r.node.name === current && r.node.startLine === pickedLine);
      const at = exact === -1 ? shown.findIndex((r) => r.node.name === current) : exact;
      const move = (by: number) => {
        const next = shown[Math.max(0, Math.min(shown.length - 1, at + by))];
        if (!next) return;
        setPickedLine(next.node.startLine);
        setParam('sym', next.node.name);
      };
      const key = keyOf(event);
      if (key === 'j' || key === 'k') {
        event.preventDefault();
        move(key === 'j' ? 1 : -1);
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [shown, current, pickedLine, setParam]);

  if (file.error) {
    const notFound = file.error instanceof ApiError && file.error.status === 404;
    return notFound ? (
      <CodeState title="No such file in the code map" body={`${path} was not indexed, or it moved since.`} action={<a className="at-btn sec" href="#/code">Back to Code</a>} />
    ) : (
      <CodeState title="Could not load this file" body={file.error.message} />
    );
  }
  if (!file.data) return <CodeState loading title="Loading the file…" />;

  const { file: info, outline, memories } = file.data;
  const lastLine = Math.max(1, ...rows.map((r) => r.node.endLine));
  const areaName = overview?.areas.find((a) => a.id === info.area)?.name ?? info.area;
  const detail = symbol.data;
  const occurrences = rows.map((r) => r.node).filter((n) => n.name === current);
  const selected =
    occurrences.find((n) => n.startLine === pickedLine) ??
    occurrences.find((n) => detail?.symbol.name === current && n.startLine === detail.symbol.startLine) ??
    occurrences[0] ??
    null;
  const groups = groupMemories(memories, detail?.memories ?? [], current, (m) => {
    if (!current) return true;
    const { node, settled } = occurrenceOf(m, current, rows, path);
    return !settled || node === selected;
  });
  const pickNamed = (memory: CodeMemoryRef, name: string) => {
    const { node } = occurrenceOf(memory, name, rows, path);
    if (node) pick(node);
    else setParam('sym', name);
  };
  const rest = groups.elsewhere.length + groups.whole.length;
  const onCite = (m: CodeMemoryRef) => setCited((c) => (c?.id === m.id ? null : m));

  const why = (
    <>
      <div className="cd-ps">
        <RankKey groups={groups} />
      </div>
      {current && (
        <div className="cd-ps">
          <h3>
            On {current} <small>{fmt(groups.on.length)}</small>
          </h3>
          {groups.on.length ? (
            <MemoryList memories={groups.on} citedId={cited?.id} onCite={onCite} />
          ) : (
            <p className="cd-empty">
              No memory names <b>{current}</b> yet. {rest ? 'Below are the ones about the rest of this file.' : ''}
            </p>
          )}
        </div>
      )}
      {groups.elsewhere.length > 0 && (
        <div className="cd-ps">
          <h3>
            Elsewhere in this file <small>{fmt(groups.elsewhere.length)}</small>
          </h3>
          <MemoryList memories={groups.elsewhere} citedId={cited?.id} onCite={onCite} onSymbol={pickNamed} />
        </div>
      )}
      <div className="cd-ps">
        <h3>
          Whole file <small>{fmt(groups.whole.length)}</small>
        </h3>
        {groups.whole.length ? (
          <MemoryList memories={groups.whole} citedId={cited?.id} onCite={onCite} />
        ) : (
          <p className="cd-empty">No memory is linked to the whole file.</p>
        )}
      </div>
    </>
  );

  const symbolCard = detail ? (
    <>
      <SymbolHead detail={detail} />
      {phone ? (
        <>
          <div className="at-tabs cd-tabs" role="tablist" aria-label={detail.symbol.name}>
            {(['callers', 'impact', 'why'] as const).map((t) => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
                {t === 'callers' ? `Callers ${detail.callers.length}` : t === 'impact' ? 'Impact' : `Why ${groups.on.length + rest}`}
              </button>
            ))}
          </div>
          <div role="tabpanel">{tab === 'callers' ? <Callers detail={detail} /> : tab === 'impact' ? <Impact detail={detail} /> : why}</div>
        </>
      ) : (
        <>
          <h3 className="cd-h3 cd-sec">Who calls it</h3>
          <Callers detail={detail} />
          <h3 className="cd-h3 cd-sec">What a change reaches</h3>
          <Impact detail={detail} />
        </>
      )}
      {cited && <Cited memory={cited} path={path} rows={rows} />}
    </>
  ) : symbol.error ? (
    <p className="cd-empty">Could not load {current}: {symbol.error.message}</p>
  ) : current ? (
    <p className="cd-quiet" role="status">Loading {current}…</p>
  ) : (
    <p className="cd-empty">This file has no symbols the map could read.</p>
  );

  return (
    <div className="cd cd-file">
      <div className="cd-file-main">
        <header className="cd-head">
          <nav className="cd-crumbs" aria-label="Where this file is">
            <a href="#/code">
              <Icon name="back" size={16} />
              Code
            </a>
            <a href={areaHref(info.area)}>{areaName}</a>
            <span>{dirName(path) || '/'}</span>
          </nav>
          <div className="cd-title-row">
            <h1 className="cd-title">{baseName(path)}</h1>
            <p className="cd-count">
              <b>{fmt(info.symbols)}</b> symbols <b>{fmt(info.importers)}</b> importers
            </p>
          </div>
          {info.description && (
            <p className="cd-desc cd-file-desc" title={info.description}>
              {info.description}
            </p>
          )}
          {info.stale && <p className="cd-error">The file changed since it was indexed, so line numbers may be off. Index the project again to refresh it.</p>}
          <label className="cd-find">
            <Icon name="search" size={18} />
            <input type="search" aria-label={JUMP_LABEL} placeholder={JUMP_LABEL} value={filter} onChange={(e) => setFilter(e.target.value)} />
            <kbd>/</kbd>
          </label>
        </header>

        <div className="cd-file-body">
          <div className="cd-outline">
            <ol ref={listRef} aria-label="Symbols">
              {shown.map(({ node, depth }) => (
                <li key={`${node.name}:${node.startLine}`}>
                  <button
                    type="button"
                    className="cd-sym"
                    style={{ paddingLeft: `${10 + depth * 16}px` }}
                    aria-current={node === selected ? 'true' : undefined}
                    data-cited={citedSymbols.has(node) || undefined}
                    onClick={() => pick(node)}
                  >
                    <span className="cd-k" title={node.symbolKind}>
                      {kindMark(node.symbolKind)}
                    </span>
                    <span className="cd-nm">{node.name}</span>
                    <span className="cd-ln">{node.startLine}</span>
                  </button>
                </li>
              ))}
              {shown.length === 0 && <li className="cd-quiet cd-pad">{outline.length ? `No symbol matches “${filter}”.` : 'No symbols.'}</li>}
            </ol>
            <div className="cd-minimap" aria-hidden="true">
              {rows
                .filter((r) => r.depth === 0)
                .map((r) => (
                  <i key={`${r.node.name}:${r.node.startLine}`} style={{ top: `${(r.node.startLine / lastLine) * 100}%` }} />
                ))}
              {detail && (
                <b
                  className="cd-mm-sym"
                  style={{
                    top: `${(detail.symbol.startLine / lastLine) * 100}%`,
                    height: `max(3px, ${((detail.symbol.endLine - detail.symbol.startLine + 1) / lastLine) * 100}%)`,
                  }}
                />
              )}
              {[...citedLines].map((line) => (
                <b key={line} className="cd-mm-cite" style={{ top: `${(line / lastLine) * 100}%` }} />
              ))}
            </div>
          </div>

          <div className="cd-ground">
            <section className="cd-sheet cd-sym-sheet" aria-label={current ?? 'Symbol'}>
              {symbolCard}
            </section>
          </div>
        </div>

        <footer className="cd-foot">
          <p className="cd-hints">
            <Hint keys={['j', 'k']}>symbol</Hint>
            <Hint keys={['/']}>jump</Hint>
          </p>
          <p className="cd-quiet">
            {current ? `${current}, ` : ''}
            {plural(rows.length, 'symbol')} in the outline
          </p>
        </footer>
      </div>

      <aside className="cd-insp cd-why" aria-label="Why it is like this">
        <div className="cd-insp-h">
          <h2>Why it is like this</h2>
          <p>Memories linked to this file, best link first.</p>
        </div>
        {why}
      </aside>
    </div>
  );
}

/** The lines a memory cites, where they are now, and the symbol each sits in. */
function Cited({ memory, path, rows }: { memory: CodeMemoryRef; path: string; rows: FlatSymbol[] }) {
  const lines = memory.lines ?? [];
  return (
    <div className="cd-cited">
      <h3 className="cd-h3 cd-sec">
        Cited by memory {memory.id.slice(0, 8)} <small>{plural(lines.length, 'line')}</small>
      </h3>
      <ol className="cd-code">
        {lines.map((l) => {
          const here = l.path === path;
          const at = l.now === undefined ? l.line : l.now;
          const owner = here && at !== null ? symbolAt(rows, at) : null;
          return (
            <li key={`${l.path}:${l.line}`} data-gone={l.now === null || undefined}>
              <span className="cd-ln">{l.line}</span>
              <span>
                {l.now === null ? 'gone since the memory was written' : l.now !== undefined ? `moved to line ${l.now}` : 'unchanged'}
                {owner && `, in ${owner.name}`}
                {!here && `, in ${l.path}`}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
