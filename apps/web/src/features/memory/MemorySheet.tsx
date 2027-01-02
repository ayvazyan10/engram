import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useNeuralStore } from '../../store/neuralStore.js';
import { useMemoryStore, type MemoryRecord } from '../../store/memoryStore.js';
import { showToast } from '../../shell/Toasts.js';
import { Icon } from '../../shell/icons.js';
import ErrorBoundary from '../../components/ui/ErrorBoundary.js';
import { api } from '../../lib/api.js';
import { keyOf } from '../../lib/keys.js';
import { useRouteStore } from '../../shell/routeStore.js';
import { showMap } from '../../shell/switch/switchStore.js';
import { sideOf } from '../../shell/switch/sides.js';
import { asMemoryRecord } from '../../hooks/useWebSocket.js';
import { nameOf, namedText, toPlainText, toReadableText } from '../../lib/plainText.js';
import { compareTexts, formatDateTime, formatRelative, formatShortDate, textDate } from '../../lib/dates.js';
import { useServerStats } from '../../lib/serverStats.js';
import { projectLabel } from '../../lib/projects.js';
import MemoryEdit from './MemoryEdit.js';
import { TYPE_NAME, TypeMark, isReflection } from './MemoryRow.js';
import { deferAction } from './deferredAction.js';
import { loadMap, useMapStore } from '../map/mapStore.js';
import { namesFor, regionName } from '../map/lenses.js';
import Cue from '../list/Cue.js';
import Grab, { useSnap } from '../list/Grab.js';
import type { MapNode } from '../../lib/api.js';
import './memory.css';

/** What it is linked with, as the views that draw the links tell it. */
const LinkedWith = lazy(() => import('../map/LinksPanel.js').then((panel) => ({ default: panel.LinkedWith })));

/** One edge of the open memory, with the memory at its other end. */
export interface Link {
  id: string;
  sourceId: string;
  targetId: string;
  otherId: string;
  other: MemoryRecord | null;
  relationship: string;
  strength: number;
}

interface Detail {
  id: string;
  status: 'loading' | 'ready' | 'missing' | 'error';
  node: MemoryRecord | null;
  links: Link[];
}

export interface DecayPolicy {
  halfLifeDays: number;
  archiveThreshold: number;
}

type Strategy = 'keep_newest' | 'keep_oldest' | 'keep_important' | 'keep_both';

const STRATEGIES: { strategy: Strategy; label: string }[] = [
  { strategy: 'keep_newest', label: 'Keep newest' },
  { strategy: 'keep_oldest', label: 'Keep oldest' },
  { strategy: 'keep_important', label: 'Keep important' },
  { strategy: 'keep_both', label: 'Keep both' },
];

/** Past this many characters the body folds, with "Show all" one click away. */
const CONTENT_FOLD = 420;
const CONTENT_FOLDED = 400;
const SHOWN_CONTRADICTIONS = 3;
const SHOWN_CONNECTIONS = 6;
/** The memories that lie closest to this one on the map. */
const SHOWN_NEAR = 4;
/** A name made from the text, for a memory stored without one. */
const TITLE_MAX = 90;
/** The importance slider rests this long before it is saved. */
const WEIGH_PAUSE_MS = 500;
/** The sheet's exit, in step with --dur-out. */
const EXIT_MS = 180;

/**
 * Days until a retention score crosses the archive threshold with no recall.
 * Retention halves every half-life, so it is the half-life times the number
 * of halvings between the two; negative once it is below.
 */
export function daysLeft(retention: number, policy: DecayPolicy): number {
  if (!(retention > 0)) return -Infinity;
  return policy.halfLifeDays * Math.log2(retention / policy.archiveThreshold);
}

/** Which memory a resolution archives, by the server's rule
 *  (core/lifecycle/contradictionResolution.ts); null for Keep both. */
export function predictLoser(
  source: Pick<MemoryRecord, 'id' | 'createdAt' | 'contentUpdatedAt' | 'importance'>,
  target: Pick<MemoryRecord, 'id' | 'createdAt' | 'contentUpdatedAt' | 'importance'>,
  strategy: Strategy
): string | null {
  if (strategy === 'keep_both') return null;
  if (strategy === 'keep_important') return source.importance >= target.importance ? target.id : source.id;
  const [newer, older] = compareTexts(source, target) > 0 ? [source, target] : [target, source];
  return strategy === 'keep_newest' ? older.id : newer.id;
}

function parseTags(raw: string | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function reason(err: unknown): string {
  return err instanceof Error && err.message ? `: ${err.message}` : '.';
}

function percent(n: number): string {
  return n > 0 && n < 0.01 ? '<1%' : `${Math.round(n * 100)}%`;
}

let policyRequest: Promise<DecayPolicy> | null = null;
/** The decay policy changes rarely; one request serves every sheet. */
export function loadPolicy(): Promise<DecayPolicy> {
  policyRequest ??= api.getDecayPolicy().catch((err: unknown) => {
    policyRequest = null;
    throw err;
  });
  return policyRequest;
}

/** Forgets the cached decay policy. Tests reset it between cases. */
export function resetPolicyCache(): void {
  policyRequest = null;
}

/**
 * The memory sheet, opened over any route by `?m=<id>` (the shell keeps the
 * link and the selection in step). It stays mounted through its exit, takes
 * focus when it opens, keeps Tab inside, and hands focus back to whatever
 * opened it when it closes. Whatever closes it or opens another memory in its
 * place (Escape, the tree, Back, a link) waits while the Edit form holds
 * unsaved changes: the sheet stays and asks.
 */
export default function MemorySheet() {
  const openId = useNeuralStore((s) => s.selectedNeuronId);
  const [shown, setShown] = useState<{ id: string; closing: boolean } | null>(openId ? { id: openId, closing: false } : null);
  const isOpen = useRef(false);
  isOpen.current = shown !== null;
  const opener = useRef<HTMLElement | null>(null);
  const [dirty, setDirty] = useState(false);
  const held = dirty && shown !== null && openId !== shown.id;

  useEffect(() => {
    if (held) return;
    if (openId) {
      setShown((prev) => {
        if (!prev) opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        return { id: openId, closing: false };
      });
      return;
    }
    // Nothing was open: nothing closes, and the focus is the reader's.
    if (!isOpen.current) return;
    setShown((prev) => (prev ? { ...prev, closing: true } : null));
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const timer = setTimeout(() => {
      setShown(null);
      const back = opener.current;
      opener.current = null;
      if (back?.isConnected) back.focus();
      // Archived from its row: not the field, which would swallow the page's keys and Ctrl+Z, the archive's undo.
      else document.querySelector<HTMLElement>('main')?.focus();
    }, reduced ? 0 : EXIT_MS);
    return () => clearTimeout(timer);
  }, [openId, held]);

  if (!shown) return null;
  return (
    <div className="mm-slot">
      <Sheet key={shown.id} id={shown.id} closing={shown.closing} dirty={dirty} setDirty={setDirty} held={held} />
    </div>
  );
}

function Sheet({ id, closing, dirty, setDirty, held }: {
  id: string;
  closing: boolean;
  /** The Edit form holds unsaved changes. */
  dirty: boolean;
  setDirty: (dirty: boolean) => void;
  /** Something would close the sheet over them. */
  held: boolean;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const editTabRef = useRef<HTMLButtonElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  /** The form closed by key or button: the focus goes back to what opened it. */
  const backToEdit = useRef(false);
  const snap = useSnap((s) => s.snap);
  // The lowest height shows a list, but hardly a word of a memory.
  useEffect(() => useSnap.setState((s) => ({ snap: Math.max(1, s.snap) })), []);
  const selectNeuron = useNeuralStore((s) => s.selectNeuron);
  const listed = useMemoryStore(
    (s) => s.records.find((r) => r.id === id) ?? s.searchResults.find((r) => r.id === id) ?? s.weakerResults.find((r) => r.id === id)
  );
  const known = useServerStats()?.byNamespace.map((b) => b.namespace) ?? [];
  const [detail, setDetail] = useState<Detail>({ id, status: 'loading', node: null, links: [] });
  const [policy, setPolicy] = useState<DecayPolicy | null>(null);
  // Retention is the server's (on the map payload), not recomputed here.
  const model = useMapStore((s) => s.model);
  const given = useMapStore((s) => s.names);
  const score = model?.nodes[model.at.get(id) ?? -1];
  const region = score && model?.regions.find((r) => r.id === score.regionId);
  const names = useMemo(() => namesFor(model?.nodes ?? [], given), [model, given]);
  const hiddenIds = useMemoryStore((s) => s.hiddenIds);
  const near = useMemo(() => {
    const i = model?.at.get(id);
    if (!model || i === undefined) return [];
    const away = (j: number) => Math.hypot(model.xs[j]! - model.xs[i]!, model.ys[j]! - model.ys[i]!);
    return model.nodes
      .map((node, j) => ({ node, away: away(j) }))
      .filter(({ node }) => node.id !== id && !hiddenIds.has(node.id))
      .sort((a, b) => a.away - b.away)
      .slice(0, SHOWN_NEAR)
      .map(({ node }) => node);
  }, [model, id, hiddenIds]);
  const side = useRouteStore((s) => sideOf(s.route));
  // Until the map's links are there, and where they cannot be loaded or are not all there, the memory's own are listed.
  const haveLinks = useMapStore((state) => state.edges !== null && !state.faultsTruncated);
  const linked = (side === 'links' || side === 'galaxy') && haveLinks && score !== undefined;
  const [chosen, setMode] = useState<'read' | 'edit'>('read');
  const mode = held ? 'edit' : chosen;
  const [expanded, setExpanded] = useState(false);
  const [allLinks, setAllLinks] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tagInput, setTagInput] = useState('');
  const [resolved, setResolved] = useState<Record<string, string>>({});

  useEffect(() => {
    setMode('read');
    setExpanded(false);
    setAllLinks(false);
    setActionError(null);
    setTagInput('');
    setResolved({});
    // Focus moves in when the sheet opens, and stays inside when a link
    // opens another memory in its place.
    dialogRef.current?.focus();
    const body = dialogRef.current?.querySelector('.mp-body');
    if (body) body.scrollTop = 0;
    let cancelled = false;
    setDetail({ id, status: 'loading', node: null, links: [] });
    api
      .getGraph(id, 1)
      .then((g) => {
        if (cancelled) return;
        const node = asMemoryRecord(g.node);
        const others = new Map<string, MemoryRecord>();
        for (const row of g.neighbors ?? []) {
          const other = asMemoryRecord(row);
          if (other) others.set(other.id, other);
        }
        const links = (g.connections ?? []).map((c) => {
          const otherId = c.sourceId === id ? c.targetId : c.sourceId;
          return { ...c, otherId, other: others.get(otherId) ?? null };
        });
        setDetail({ id, status: node ? 'ready' : 'missing', node, links });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const status = (err as { status?: number }).status === 404 ? 'missing' : 'error';
        setDetail({ id, status, node: null, links: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    loadPolicy()
      .then((p) => !cancelled && setPolicy(p))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // What was fetched for an earlier memory never stands in for this one.
  const current: Detail = detail.id === id ? detail : { id, status: 'loading', node: null, links: [] };
  // The fetched row wins over the list's copy, which may predate a change
  // made elsewhere (a redaction or a tag from Review, a recall).
  const memory: MemoryRecord | null = current.node || listed ? ({ ...listed, ...current.node } as MemoryRecord) : null;
  const tags = parseTags(memory?.tags);
  const close = useCallback(() => selectNeuron(null), [selectNeuron]);

  // The tabs are there only while the form is: without them the button at the foot has the focus.
  useEffect(() => {
    if (mode !== 'read' || !backToEdit.current) return;
    backToEdit.current = false;
    (editTabRef.current ?? editRef.current)?.focus();
  }, [mode]);

  const leaveEdit = () => {
    backToEdit.current = true;
    setMode('read');
  };

  // E and Del work while a memory is read, wherever the focus is, except in a field.
  const keys = useRef<Record<string, (() => void) | undefined>>({});
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if ((event.target as HTMLElement).closest?.('textarea, select, [contenteditable="true"], input:not([type="range"])')) return;
      // Under the palette, the store dialog or the unlock gate the keys are theirs.
      if (document.querySelector('[aria-modal="true"]:not(.mm-sheet)')) return;
      const run = keys.current[keyOf(event).toLowerCase()];
      if (!run) return;
      event.preventDefault();
      run();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  const keepEditing = () => {
    setMode('edit');
    selectNeuron(id);
    editTabRef.current?.focus();
  };

  /** A changed memory, in the list it came from and, by the effect below, in this sheet. */
  const keep = useMemoryStore.getState().updateRecord;
  // Also what an earlier sheet of this memory saved, whose answer came after this one was opened.
  useEffect(
    () =>
      useMemoryStore.subscribe(({ edited }, before) => {
        if (edited?.id === id && edited !== before.edited) setDetail((d) => (d.node ? { ...d, node: { ...d.node, ...edited } } : d));
      }),
    [id]
  );

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (held) keepEditing();
      else if (mode === 'edit') leaveEdit();
      else close();
      return;
    }
    if (event.key !== 'Tab' || !dialogRef.current) return;
    const focusables = [...dialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), textarea:not(:disabled)')]
      .filter((el) => !el.closest('[hidden]'));
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const archive = () => {
    if (!memory) return;
    const archivedId = memory.id;
    const { setHidden, removeRecord } = useMemoryStore.getState();
    setHidden(archivedId, true);
    close();
    deferAction({
      message: 'Archived. It no longer reaches your AI.',
      // Once archived it stays hidden: a list that keeps its own rows (the
      // Timeline) would otherwise show it again.
      commit: (keepalive) => api.deleteMemory(archivedId, keepalive).then(() => removeRecord(archivedId)),
      undo: () => {
        setHidden(archivedId, false);
        if (!useNeuralStore.getState().selectedNeuronId) selectNeuron(archivedId);
      },
      onError: (err) => {
        setHidden(archivedId, false);
        showToast(`Could not archive that memory${reason(err)}`);
      },
    });
  };

  keys.current = memory && mode === 'read' && !closing ? { e: () => setMode('edit'), delete: dirty ? undefined : archive } : {};

  const resolve = (link: Link, strategy: Strategy) => {
    if (!memory || !link.other) return;
    const self = memory;
    const pair = link.sourceId === self.id ? [self, link.other] : [link.other, self];
    const loser = predictLoser(pair[0]!, pair[1]!, strategy);
    const { setHidden, removeRecord } = useMemoryStore.getState();
    const message =
      loser === null
        ? 'Kept both. They are no longer flagged as a contradiction.'
        : loser === self.id
          ? 'Kept the other memory; this one is archived.'
          : 'Kept this memory; the other one is archived.';
    setResolved((r) => ({ ...r, [link.id]: message }));
    if (loser) setHidden(loser, true);
    if (loser === self.id) close();
    const putBack = () => {
      setResolved((r) => {
        const { [link.id]: _gone, ...rest } = r;
        return rest;
      });
      if (loser) setHidden(loser, false);
      if (loser === self.id && !useNeuralStore.getState().selectedNeuronId) selectNeuron(self.id);
    };
    deferAction({
      message: 'Contradiction resolved.',
      commit: (keepalive) =>
        api.resolveContradiction(link.sourceId, link.targetId, strategy, keepalive).then((res) => {
          if (!res.resolved) throw new Error('Contradiction not resolved');
          // An archived side stays hidden, as after Archive. Keeping both
          // changes no memory, so the map is asked again for its fault lines.
          if (res.archivedId) {
            setHidden(res.archivedId, true);
            removeRecord(res.archivedId);
          } else void loadMap(useMemoryStore.getState().projectFilter);
          if (loser && loser !== res.archivedId) setHidden(loser, false);
        }),
      undo: putBack,
      onError: (err) => {
        putBack();
        showToast(`Could not resolve that contradiction${reason(err)}`);
      },
    });
  };

  const addTag = async () => {
    const tag = tagInput.trim();
    if (!memory || !tag) return;
    try {
      const res = await api.addTag(memory.id, tag);
      keep({ ...memory, tags: JSON.stringify(res.tags) });
      setTagInput('');
      setActionError(null);
    } catch (err) {
      setActionError(`Could not add that tag${reason(err)}`);
    }
  };

  const removeTag = async (tag: string) => {
    if (!memory) return;
    try {
      const res = await api.removeTag(memory.id, tag);
      keep({ ...memory, tags: JSON.stringify(res.tags) });
      setActionError(null);
      showToast(`Removed the tag “${tag}”`);
    } catch (err) {
      setActionError(`Could not remove the tag “${tag}”${reason(err)}`);
    }
  };

  const contradictions = current.links.filter((l) => l.relationship === 'contradicts');
  // A memory already shown as a contradiction is not listed again as a connection.
  const disputed = new Set(contradictions.map((l) => l.otherId));
  const connections = current.links
    .filter((l) => l.relationship !== 'contradicts' && !disputed.has(l.otherId))
    .sort((a, b) => b.strength - a.strength);
  const showProject = known.some((ns) => ns !== null);
  const named = toPlainText(memory?.concept ?? '');
  const name = memory ? nameOf(memory) : 'Memory';
  const title = name === named ? name : shorten(name);
  const kind = memory && [TYPE_NAME[memory.type], showProject ? projectLabel(memory.namespace, known) : null];

  return (
    <section
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${titleId} ${titleId}-kind`}
      tabIndex={-1}
      className="mp-sheet mm-sheet"
      data-state={closing ? 'closing' : 'open'}
      // The form needs the room that a phone's keyboard leaves.
      data-snap={mode === 'edit' ? 2 : snap}
      onKeyDown={onKeyDown}
    >
      <Grab sheet={dialogRef} label="Raise or lower the memory" />
      <header className="mp-head mm-head">
        <div className="mm-head-row">
          {memory && <TypeMark type={memory.type} hollow={isReflection(memory)} />}
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="mm-icon-btn" onClick={close} aria-label="Close" title="Close (Esc)">
            <Icon name="close" size={18} />
          </button>
        </div>
        {kind && (
          <p id={`${titleId}-kind`} title={memory.namespace ?? undefined}>
            {kind[0]}
            <span className="at-sr"> memory</span>
            {kind[1] && `, ${kind[1]}`}
          </p>
        )}
      </header>
      {memory && (mode === 'edit' || dirty) && (
        <div className="mp-tabs" role="tablist" aria-label="Mode">
          <button
            type="button"
            role="tab"
            id={`${titleId}-read`}
            aria-controls={`${titleId}-panel`}
            tabIndex={mode === 'read' ? 0 : -1}
            aria-selected={mode === 'read'}
            onClick={dirty ? () => setMode('read') : leaveEdit}
            onKeyDown={(e) => { if (['ArrowRight', 'ArrowLeft', 'End'].includes(e.key)) { e.preventDefault(); editTabRef.current?.focus(); } }}
          >
            Read
          </button>
          <button
            ref={editTabRef}
            type="button"
            role="tab"
            id={`${titleId}-edit`}
            aria-controls={`${titleId}-panel`}
            tabIndex={mode === 'edit' ? 0 : -1}
            aria-selected={mode === 'edit'}
            onClick={() => setMode('edit')}
            onKeyDown={(e) => { if (['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) { e.preventDefault(); (e.currentTarget.previousElementSibling as HTMLElement | null)?.focus(); } }}
          >
            Edit
          </button>
        </div>
      )}

      <div className="mm-mode" id={`${titleId}-panel`} role={memory && (mode === 'edit' || dirty) ? 'tabpanel' : undefined}
        aria-labelledby={memory && (mode === 'edit' || dirty) ? `${titleId}-${mode}` : undefined}>
      {!memory ? (
        <div className="mp-body">
          {current.status === 'loading' ? (
            <div className="mm-sec" aria-busy="true">
              <p className="at-sr">Loading the memory…</p>
              <i className="mm-skel" />
              <i className="mm-skel" />
              <i className="mm-skel" style={{ width: '62%' }} />
            </div>
          ) : (
            <div className="mm-sec">
              <p className="mm-text">
                {current.status === 'missing'
                  ? 'This memory is not in the store any more. It may have been archived.'
                  : 'Could not load this memory. Check that the Engram server is running, then open it again.'}
              </p>
              <button type="button" className="at-btn sec" onClick={close}>
                Close
              </button>
            </div>
          )}
        </div>
      ) : (
        <>
        {(mode === 'edit' || dirty) && (
        <MemoryEdit
          key={memory.id}
          memory={memory}
          tags={tags}
          hidden={mode !== 'edit'}
          leave={held ? { onKeep: keepEditing, onDiscard: () => setDirty(false) } : null}
          onDirty={setDirty}
          onCancel={() => {
            setDirty(false);
            leaveEdit();
          }}
          onSaved={(next, reindexed) => {
            keep(next);
            setDirty(false);
            leaveEdit();
            showToast(reindexed ? 'Saved and re-indexed for search' : 'Saved');
          }}
        />
        )}
        {mode === 'read' && (
        <>
          <div className="mp-body">
            {actionError && (
              <p role="alert" className="mm-error">
                {actionError}
              </p>
            )}
            <Content text={memory.content} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
            {linked && (
              <ErrorBoundary>
                <Suspense fallback={null}>
                  <LinkedWith id={id} />
                </Suspense>
              </ErrorBoundary>
            )}

            <section className="mm-sec" aria-label="Weight">
              <Importance key={memory.id} memory={memory} onSaved={keep} onError={setActionError} />
              {policy && score && <Retention score={score} policy={policy} />}
            </section>

            <section className="mm-sec" aria-label="Details">
              <dl className="mm-kv">
                <dt>Stored</dt>
                <dd>{formatDateTime(memory.createdAt)}</dd>
                {memory.contentUpdatedAt && (
                  <>
                    <dt>Text from</dt>
                    <dd>{formatDateTime(memory.contentUpdatedAt)}</dd>
                  </>
                )}
                {memory.source && (
                  <>
                    <dt>Stored by</dt>
                    <dd>{memory.source}</dd>
                  </>
                )}
                <dt>Recalled</dt>
                <dd>
                  {memory.accessCount
                    ? `${memory.accessCount} ${memory.accessCount === 1 ? 'time' : 'times'}${memory.lastAccessedAt ? `, last ${formatRelative(memory.lastAccessedAt)}` : ''}`
                    : 'Never yet'}
                </dd>
                {region && (
                  <>
                    <dt>Region</dt>
                    <dd>
                      <button
                        type="button"
                        className="mm-link"
                        onClick={() => {
                          close();
                          // Closed first, so that one already open under a search comes forward too.
                          useMapStore.getState().setRegion(null);
                          useMapStore.getState().setRegion(region.id);
                          showMap();
                        }}
                      >
                        {regionName(region, names)}
                      </button>
                    </dd>
                  </>
                )}
                {showProject && (
                  <>
                    <dt>Project</dt>
                    <dd>{memory.namespace ?? 'Global, shared by every project'}</dd>
                  </>
                )}
              </dl>
            </section>

            <section className="mm-sec">
              <h3>Tags</h3>
              <div className="mm-tags">
                {tags.map((tag) => (
                  <span key={tag} className="mm-tag" title={tag}>
                    <span>{tag || '(empty)'}</span>
                    <button type="button" onClick={() => void removeTag(tag)} aria-label={`Remove tag ${tag}`}>
                      ×
                    </button>
                  </span>
                ))}
                <label className="mm-tag mm-tag-add">
                  <span aria-hidden="true">+</span>
                  <input
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void addTag();
                      }
                    }}
                    placeholder="Add tag"
                    aria-label="Add tag"
                  />
                </label>
              </div>
            </section>

            {memory.summary && (
              <section className="mm-sec">
                <h3>Summary</h3>
                <p className="mm-text mm-small">{toPlainText(memory.summary)}</p>
              </section>
            )}

            {contradictions.length > 0 && (
              <section className="mm-sec">
                <h3>
                  Contradicts {contradictions.length} {contradictions.length === 1 ? 'memory' : 'memories'}
                </h3>
                {contradictions.slice(0, SHOWN_CONTRADICTIONS).map((link) => (
                  <Fault key={link.id} link={link} done={resolved[link.id]} onOpen={selectNeuron} onResolve={(s) => resolve(link, s)} />
                ))}
                {contradictions.length > SHOWN_CONTRADICTIONS && (
                  <p className="mm-small">
                    <a href="#/review">{contradictions.length - SHOWN_CONTRADICTIONS} more in the review queue</a>
                  </p>
                )}
              </section>
            )}

            {/* The Links view has them all under the text, in its own words. */}
            {!linked && connections.length > 0 && (
              <section className="mm-sec">
                <h3>Connected to {connections.length}</h3>
                <ul className="mm-conns">
                  {(allLinks ? connections : connections.slice(0, SHOWN_CONNECTIONS)).map((link) => (
                    <li key={link.id}>
                      <button
                        type="button"
                        className="mm-conn"
                        onClick={() => selectNeuron(link.otherId)}
                        title={`${link.relationship.replace(/_/g, ' ')}, strength ${Math.round(link.strength * 100)}%`}
                      >
                        {link.other ? <TypeMark type={link.other.type} hollow={isReflection(link.other)} size={12} /> : <span />}
                        <span className="mm-conn-t">{link.other ? namedText(link.other) : link.otherId.slice(0, 8)}</span>
                        <i style={{ '--v': `${Math.max(4, Math.round(link.strength * 100))}%` } as CSSProperties} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
                {connections.length > SHOWN_CONNECTIONS && (
                  <button type="button" className="mm-quiet" aria-expanded={allLinks} onClick={() => setAllLinks((v) => !v)}>
                    {allLinks ? 'Show fewer' : `Show all ${connections.length}`}
                  </button>
                )}
              </section>
            )}
            {current.status === 'error' && <p className="mm-sec mm-small">Could not load this memory’s connections.</p>}

            {near.length > 0 && (
              <section className="mm-sec">
                <h3>Near it on the map</h3>
                <ul className="mm-conns">
                  {near.map((node) => (
                    <li key={node.id}>
                      <button type="button" className="mm-conn" data-id={node.id} onClick={() => selectNeuron(node.id)}>
                        <TypeMark type={node.type} hollow={node.isReflection} size={12} />
                        <span className="mm-conn-t">{node.label}</span>
                        <time>{formatShortDate(node.createdAt)}</time>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <Cue />
          </div>
          <div className="mp-foot">
            {dirty && <p>Unsaved changes are waiting in Edit.</p>}
            <button ref={editRef} type="button" className="at-btn sec" aria-keyshortcuts="e" onClick={() => setMode('edit')}>
              <Icon name="edit" size={16} />
              Edit
              <kbd aria-hidden="true">E</kbd>
            </button>
            <button
              type="button"
              className="at-btn sec"
              aria-keyshortcuts="Delete"
              title="Takes it out of search and recall, with a moment to undo"
              onClick={archive}
              disabled={dirty}
            >
              <Icon name="archive" size={16} />
              Archive
              <kbd aria-hidden="true">Del</kbd>
            </button>
          </div>
        </>
        )}
        </>
      )}
      </div>
    </section>
  );
}

function shorten(text: string): string {
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX).trimEnd()}…` : text;
}

/** How much the memory weighs, moved by hand and saved once the hand rests. */
function Importance({ memory, onSaved, onError }: { memory: MemoryRecord; onSaved: (next: MemoryRecord) => void; onError: (message: string | null) => void }) {
  const id = useId();
  /** What the hand chose and the server has not confirmed yet. */
  const [moved, setMoved] = useState<number | null>(null);
  const waiting = useRef<{ timer: ReturnType<typeof setTimeout>; send: (keepalive: boolean) => void } | null>(null);
  const latest = useRef(0);
  const confirmed = useRef(0);
  /** The sheet is closed or shows another memory: what it says is not read any more. */
  const gone = useRef(false);
  /** As it is when the reply comes: a tag may have been added meanwhile. */
  const now = useRef(memory);
  now.current = memory;
  // Closed, changed for another memory, or the page left before the pause was over: saved all the same.
  useEffect(() => {
    gone.current = false;
    const flush = (keepalive: boolean) => {
      if (!waiting.current) return;
      clearTimeout(waiting.current.timer);
      waiting.current.send(keepalive);
    };
    const onLeave = () => flush(true);
    addEventListener('pagehide', onLeave);
    return () => {
      removeEventListener('pagehide', onLeave);
      gone.current = true;
      flush(false);
    };
  }, []);
  const value = moved ?? Math.round(memory.importance * 100);

  const choose = (next: number) => {
    setMoved(next);
    if (waiting.current) clearTimeout(waiting.current.timer);
    const mine = ++latest.current;
    const send = (keepalive: boolean) => {
      waiting.current = null;
      api.updateMemory(memory.id, { importance: next / 100 }, keepalive).then(
        (saved) => {
          // Overtaken by the answer to a later move.
          if (mine < confirmed.current) return;
          confirmed.current = mine;
          onSaved({ ...now.current, importance: saved.importance });
          if (mine !== latest.current) return;
          onError(null);
          setMoved(null);
        },
        (err: unknown) => {
          if (mine !== latest.current) return;
          (gone.current ? showToast : onError)(`Could not save the importance${reason(err)}`);
          setMoved(null);
        }
      );
    };
    waiting.current = { timer: setTimeout(() => send(false), WEIGH_PAUSE_MS), send };
  };

  return (
    <div className="mm-weigh">
      <label htmlFor={id}>Importance</label>
      <b aria-hidden="true">{value}%</b>
      <input
        id={id}
        className="mm-range"
        type="range"
        min={0}
        max={100}
        value={value}
        aria-valuetext={`${value}%`}
        style={{ '--v': `${value}%` } as CSSProperties}
        onChange={(event) => choose(Number(event.target.value))}
      />
    </div>
  );
}

function Content({ text, expanded, onToggle }: { text: string; expanded: boolean; onToggle: () => void }) {
  const full = toReadableText(text);
  const long = full.length > CONTENT_FOLD;
  return (
    <section className="mm-sec" aria-label="Content">
      <p className="mm-text">{expanded || !long ? full : `${full.slice(0, CONTENT_FOLDED).trimEnd()}…`}</p>
      {long && (
        <button type="button" className="mm-quiet" aria-expanded={expanded} onClick={onToggle}>
          {expanded ? 'Show less' : `Show all ${full.length.toLocaleString('en-US')} characters`}
        </button>
      )}
    </section>
  );
}

/** How long it lasts without a recall: what is left, and the line under which it is archived. */
function Retention({ score, policy }: { score: Pick<MapNode, 'retention' | 'protected'>; policy: DecayPolicy }) {
  const threshold = percent(policy.archiveThreshold);
  const days = Math.ceil(daysLeft(score.retention, policy));
  const value = Math.round(score.retention * 100);
  return (
    <div className="mm-weigh">
      <span>Retention</span>
      <b>{percent(score.retention)}</b>
      <span className="mm-bar" role="meter" aria-label="Retention" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
        <i style={{ width: `${Math.max(1, value)}%` }} />
        <b style={{ left: `${policy.archiveThreshold * 100}%` }} title={`Archive threshold, ${threshold}`} />
      </span>
      <p>
        {score.protected
          ? 'Protected: the decay sweep never archives it, whatever its retention.'
          : score.retention >= policy.archiveThreshold
            ? `Reaches the ${threshold} archive threshold ${days <= 1 ? 'within a day' : `in ${days} days`} unless your AI recalls it.`
            : `Below the ${threshold} archive threshold. The next decay sweep archives it unless a recall, more importance or a protection rule keeps it.`}
      </p>
    </div>
  );
}

function Fault({
  link,
  done,
  onOpen,
  onResolve,
}: {
  link: Link;
  done: string | undefined;
  onOpen: (id: string) => void;
  onResolve: (strategy: Strategy) => void;
}) {
  const other = link.other;
  return (
    <div className="mm-fault" data-done={Boolean(done)}>
      <button type="button" className="mm-fault-t" onClick={() => onOpen(link.otherId)}>
        {other ? namedText(other) : link.otherId.slice(0, 8)}
      </button>
      {other && (
        <p className="mm-fault-m">
          {formatShortDate(textDate(other))}, importance {percent(other.importance)}
        </p>
      )}
      {done ? (
        <p className="mm-fault-done" role="status">
          {done}
        </p>
      ) : (
        other && (
          <div className="mm-res" role="group" aria-label="Resolve">
            {STRATEGIES.map((s) => (
              <button key={s.strategy} type="button" onClick={() => onResolve(s.strategy)}>
                {s.label}
              </button>
            ))}
          </div>
        )
      )}
    </div>
  );
}

