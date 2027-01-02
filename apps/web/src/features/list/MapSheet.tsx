import { lazy, Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { format, startOfDay, subDays } from 'date-fns';
import { useMemoryStore, type MemoryRecord } from '../../store/memoryStore.js';
import { useNeuralStore } from '../../store/neuralStore.js';
import { keyOf } from '../../lib/keys.js';
import { useServerStats } from '../../lib/serverStats.js';
import { projectLabel } from '../../lib/projects.js';
import { formatRelative } from '../../lib/dates.js';
import { useScopeChoices } from '../../shell/ScopeSwitch.js';
import { useRouteStore } from '../../shell/routeStore.js';
import { sideOf } from '../../shell/switch/sides.js';
import { Icon } from '../../shell/icons.js';
import { MemoryRow } from '../memory/MemoryRow.js';
import { useMapStore, type SheetPanel } from '../map/mapStore.js';
import { DAY_MS } from '../map/lenses.js';
import { inSpan, spanLabel, useDays } from '../days/daysStore.js';
import ErrorBoundary from '../../components/ui/ErrorBoundary.js';
import Cue from './Cue.js';
import Grab, { useSnap } from './Grab.js';
import RegionsPanel, { NodeRow } from './RegionsPanel.js';
import './list.css';

const LinksPanel = lazy(() => import('../map/LinksPanel.js'));

/** A run of machine-written memories this long or longer folds into one line. */
const FOLD_MIN = 3;
/** Days picked on the strip list this many of their memories, newest first. */
const DAYS_SHOWN = 200;

export type SheetItem =
  | { kind: 'memory'; record: MemoryRecord }
  | { kind: 'stream'; key: string; title: string; detail: string; records: MemoryRecord[] };

/** "[Nightly build] DONE: 14 files": a program's report, with its name and how it went. */
const REPORT = /^\[([^\]\n]{2,40})\]\s+(DONE|BLOCKED|REVIEW|BACKLOG|FAILED)\b/;
const OUTCOME = /\bSuccess:\s*(True|False)\b/i;

/** Which machine stream a memory belongs to, or null for anything else. */
export function streamOf(record: Pick<MemoryRecord, 'content' | 'source'>): string | null {
  if (record.source === 'reflection') return 'reflections';
  const reporter = REPORT.exec(record.content)?.[1];
  if (reporter) return `reports from ${reporter}`;
  return OUTCOME.test(record.content) ? 'outcomes' : null;
}

function counted(pairs: [number, string, string][]): string[] {
  return pairs.filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
}

/** What a folded line says: how many of what, and over what time. */
function describe(stream: string, records: MemoryRecord[]): { title: string; detail: string } {
  const newest = formatRelative(records[0]!.createdAt);
  const oldest = formatRelative(records[records.length - 1]!.createdAt);
  const span = newest === oldest ? newest : `${oldest} to ${newest}`;
  const n = records.length;
  const matching = (test: (r: MemoryRecord) => boolean) => records.filter(test).length;
  const tagged = (kind: string) => matching((r) => r.tags.includes(`"reflection:${kind}"`));
  if (stream === 'reflections') {
    const parts = counted([
      [tagged('pattern'), 'pattern', 'patterns'],
      [tagged('trend'), 'trend', 'trends'],
      [tagged('knowledge_gap'), 'knowledge gap', 'knowledge gaps'],
      [tagged('contradiction_summary'), 'contradiction', 'contradictions'],
    ]);
    return { title: `The reflection engine wrote ${n} reports`, detail: [...parts, span].join(', ') };
  }
  if (stream === 'outcomes') {
    const good = matching((r) => /\bSuccess:\s*True\b/i.test(r.content));
    return { title: `${n} task outcomes`, detail: [...counted([[good, 'succeeded', 'succeeded'], [n - good, 'failed', 'failed']]), span].join(', ') };
  }
  const states = new Map<string, number>();
  for (const r of records) {
    const state = REPORT.exec(r.content)![2]!.toLowerCase();
    states.set(state, (states.get(state) ?? 0) + 1);
  }
  return { title: `${n} ${stream}`, detail: [...[...states].map(([state, count]) => `${count} ${state}`), span].join(', ') };
}

/**
 * Recent memories with machine streams folded: a run of three or more
 * consecutive reports of one program, task outcomes or reflection reports
 * becomes one line that opens to show them. Shorter runs stay as they are.
 */
export function foldStreams(records: MemoryRecord[]): SheetItem[] {
  const items: SheetItem[] = [];
  let i = 0;
  while (i < records.length) {
    const kind = streamOf(records[i]!);
    let end = i + 1;
    while (kind && end < records.length && streamOf(records[end]!) === kind) end++;
    const run = records.slice(i, end);
    if (kind && run.length >= FOLD_MIN) {
      items.push({ kind: 'stream', key: `${kind}:${run[0]!.id}`, records: run, ...describe(kind, run) });
    } else {
      for (const record of run) items.push({ kind: 'memory', record });
    }
    i = end;
  }
  return items;
}

interface Props {
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onLoadMore: () => void;
  loadingMore: boolean;
  /** False once a page came back short or added nothing: the census alone
   *  cannot end the list, since an MCP write raises it with no row to load.
   *  Left out, the census decides. */
  hasMore?: boolean;
  /** Opens a region on the map (and here), or closes it with null. */
  onRegion: (id: string | null) => void;
}

const PANELS: { panel: SheetPanel; label: string }[] = [
  { panel: 'recent', label: 'Recent' },
  { panel: 'regions', label: 'Regions' },
];

/**
 * The list beside the map (a draggable bottom sheet on a phone), its twin in
 * words. Recent: the newest memories, machine streams folded, loading
 * older ones on scroll. Regions: the map's places, each a button. Results:
 * what the search found (the pins on the map), then any weaker matches, and
 * always the way to ask what the AI would be told instead. Days picked on the
 * strip: what was stored then. Pointing at a row
 * rings its memory on the map, and pointing at a mark marks its row.
 */
export default function MapSheet({ loading, error, onRetry, onLoadMore, loadingMore, hasMore = true, onRegion }: Props) {
  const { records, searchQuery, searchScope, searchResults, weakerResults, isSearching, projectFilter, hiddenIds } = useMemoryStore();
  const openId = useNeuralStore((s) => s.selectedNeuronId);
  const selectNeuron = useNeuralStore((s) => s.selectNeuron);
  const panel = useMapStore((s) => s.panel);
  const regionId = useMapStore((s) => s.regionId);
  const model = useMapStore((s) => s.model);
  const hoverId = useMapStore((s) => s.hoverId);
  const setHover = useMapStore((s) => s.setHover);
  const lens = useMapStore((s) => s.lens);
  const side = useRouteStore((s) => sideOf(s.route));
  const onWay = useMapStore((s) => s.path !== null);
  const setPanel = useMapStore((s) => s.setPanel);
  const stats = useServerStats();
  const choices = useScopeChoices();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const snap = useSnap((s) => s.snap);
  const span = useDays((s) => s.span);
  const sheetRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);

  const known = stats?.byNamespace.map((b) => b.namespace) ?? [];
  const showProject = known.some((ns) => ns !== null) && projectFilter === undefined;
  const scopeName = projectFilter === undefined ? 'all projects' : (choices.find((c) => c.value === projectFilter)?.label ?? projectLabel(projectFilter, known));
  const visible = (list: MemoryRecord[]) => list.filter((r) => !hiddenIds.has(r.id) && (!searchQuery || inSpan(r.createdAt, span)));
  const recent = visible(records);
  const total =
    projectFilter === undefined
      ? (stats?.total ?? records.length)
      : (stats?.byNamespace.find((b) => b.namespace === projectFilter)?.count ?? records.length);
  const more = !searchQuery && hasMore && total > records.length;
  const strong = searchScope === projectFilter ? visible(searchResults) : [];
  const weaker = searchScope === projectFilter ? visible(weakerResults) : [];

  // Older memories load as the end of the list scrolls into view.
  useEffect(() => {
    const target = moreRef.current;
    if (!target || !more || loadingMore || loading || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && onLoadMore(), {
      root: bodyRef.current,
      rootMargin: '0px 0px 400px 0px',
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [more, loadingMore, loading, onLoadMore]);

  // The row of the memory under the pointer (here or on the map) is marked,
  // and kept in view when the pointer is on the map.
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    body.querySelectorAll('[data-hover]').forEach((el) => el.removeAttribute('data-hover'));
    const el = hoverId ? [...body.querySelectorAll<HTMLElement>('[data-id]')].find((e) => e.dataset.id === hoverId) : undefined;
    if (!el) return;
    el.setAttribute('data-hover', '');
    if (!body.matches(':hover')) el.scrollIntoView({ block: 'nearest' });
  }, [hoverId, panel, searchQuery]);

  const row = (record: MemoryRecord, query = '') => (
    <MemoryRow
      key={record.id}
      record={record}
      query={query}
      project={showProject ? projectLabel(record.namespace, known) : undefined}
      current={record.id === openId}
      onOpen={selectNeuron}
    />
  );

  /** j/k and the arrows step through the rows and folded lines. */
  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const key = keyOf(event);
    const step = key === 'j' || key === 'ArrowDown' ? 1 : key === 'k' || key === 'ArrowUp' ? -1 : 0;
    if (!step || !bodyRef.current) return;
    const stops = [...bodyRef.current.querySelectorAll<HTMLElement>('.mm-row, .mp-group > button, .mp-region, .mp-back')];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    if (at === -1) return;
    event.preventDefault();
    stops[Math.min(stops.length - 1, Math.max(0, at + step))]?.focus();
  };

  // The list is loaded page by page; the map holds every memory of the days picked.
  const stored = useMemo(
    () =>
      span && model
        ? model.nodes.filter((n) => inSpan(n.createdAt, span) && !hiddenIds.has(n.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        : null,
    [span, model, hiddenIds]
  );
  const fresh = useMemo(() => {
    if (!model) return null;
    const now = Date.now();
    const today = startOfDay(now).getTime();
    return { today: model.created.filter((at) => at >= today).length, week: model.created.filter((at) => at >= now - 7 * DAY_MS).length };
  }, [model]);

  const regions = !searchQuery && panel === 'regions' && (!stored || regionId !== null);
  const days = !searchQuery && !regions ? stored : null;
  // An open region has a head of its own, with its name.
  const oneRegion = regions && model?.regions.some((r) => r.id === regionId);
  const head = searchQuery
    ? resultsHead(searchQuery, strong.length, weaker.length)
    : regions
      ? `${model?.regions.length ?? 0} regions`
      : days
        ? spanLabel(span!)
        : 'Recent memories';
  const count = searchQuery
    ? `${strong.length + weaker.length} found`
    : `${(days ? days.length : total).toLocaleString('en-US')} memories`;
  const lede = searchQuery
    ? isSearching
      ? 'Searching…'
      : `In ${scopeName}${span ? `, stored ${spanLabel(span)}` : ''}. Pins mark where they sit on the map.`
    : regions
      ? 'Found from where memories sit. Pick one to fly there.'
      : days
        ? `${days.length.toLocaleString('en-US')} ${days.length === 1 ? 'memory' : 'memories'} stored then in ${scopeName}.`
        : `${fresh ? `${fresh.today.toLocaleString('en-US')} today, ${fresh.week.toLocaleString('en-US')} this week` : `${total.toLocaleString('en-US')} in ${scopeName}`}. Machine-written streams are folded into one line.`;

  // In the Links view, as long as nothing else is asked, the column tells of the roads. The list keeps its
  // place under them: the frame measures it, and it stays as far down as it was scrolled.
  const roads = (side === 'links' || (side === 'galaxy' && onWay)) && model !== null && model.nodes.length > 0 && !searchQuery && !span && !regionId && (lens === 'meaning' || lens === 'faults');

  return (
    <>
      <section
        ref={sheetRef}
        className="mp-sheet"
        inert={roads}
        data-snap={snap}
        aria-label={searchQuery ? 'Search results' : regions ? 'Regions' : days ? 'Memories of the days picked' : 'Recent memories'}
      >
        <Grab sheet={sheetRef} label="Raise or lower the list" />
        {!oneRegion && (
          <header className="mp-head">
            <div className="mp-head-row">
              <h2>{head}</h2>
              <small className="mp-count">{count}</small>
            </div>
            <p aria-live="polite">{lede}</p>
            {days && (
              <p className="mp-days">
                {/* The Timeline starts from the last of them. */}
                <a href={`#/timeline?before=${format(subDays(span!.to, 1), 'yyyy-MM-dd')}`}>Open in the Timeline</a>
                <button type="button" onClick={() => useDays.setState({ span: null })}>
                  Every day
                </button>
              </p>
            )}
          </header>
        )}
        {!searchQuery && !days && (
          <div className="mp-tabs" role="group" aria-label="List">
            {PANELS.map((p) => (
              <button key={p.panel} type="button" aria-pressed={panel === p.panel} onClick={() => setPanel(p.panel)}>
                {p.label}
              </button>
            ))}
          </div>
        )}

        <div
          ref={bodyRef}
          className="mp-body"
          aria-busy={isSearching || loading}
          onKeyDown={onListKey}
          onPointerOver={(e) => setHover((e.target as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset.id ?? null)}
          onPointerLeave={() => setHover(null)}
        >
          {regions ? (
            <RegionsPanel onRegion={onRegion} />
          ) : searchQuery ? (
            <>
              {strong.map((r) => row(r, searchQuery))}
              {weaker.length > 0 && (
                <div className="mp-weak">
                  <h3>Weaker matches</h3>
                  <p>
                    {strong.length === 0 ? 'Nothing matched closely' : `Only ${strong.length} matched closely`}, so these are
                    looser matches by meaning.
                  </p>
                </div>
              )}
              {weaker.map((r) => row(r, searchQuery))}
              <AskRecall query={searchQuery} empty={strong.length + weaker.length === 0} scoped={projectFilter !== undefined} />
            </>
          ) : days ? (
            <>
              {days.slice(0, DAYS_SHOWN).map((n) => (
                <NodeRow key={n.id} node={n} project={showProject ? projectLabel(n.namespace, known) : undefined} />
              ))}
              {days.length > DAYS_SHOWN && (
                <p className="mp-more">
                  The newest {DAYS_SHOWN} of {days.length.toLocaleString('en-US')}. The Timeline has them all.
                </p>
              )}
              {days.length === 0 && (
                <div className="mp-note">
                  <p>Nothing was stored then.</p>
                </div>
              )}
            </>
          ) : error && !loading ? (
            <div className="mp-note" role="alert">
              <p>Could not load your memories: {error}</p>
              <button type="button" className="at-btn sec" onClick={onRetry}>
                Try again
              </button>
            </div>
          ) : loading && recent.length === 0 ? (
            <div className="mp-note" aria-label="Loading">
              {[0, 1, 2, 3, 4].map((i) => (
                <i key={i} className="mm-skel" style={{ width: `${88 - i * 9}%` }} />
              ))}
            </div>
          ) : (
            <>
              {foldStreams(recent).map((item) =>
                item.kind === 'memory' ? (
                  row(item.record)
                ) : (
                  <div key={item.key} className="mp-group">
                    <button
                      type="button"
                      aria-expanded={open.has(item.key)}
                      onClick={() =>
                        setOpen((prev) => {
                          const next = new Set(prev);
                          if (next.has(item.key)) next.delete(item.key);
                          else next.add(item.key);
                          return next;
                        })
                      }
                    >
                      <span className="mp-stack" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                      <span className="mp-group-t">
                        <b>{item.title}</b>
                        <small>{item.detail}</small>
                      </span>
                      <Icon name="chev" size={16} />
                    </button>
                    {open.has(item.key) && <div className="mp-group-rows">{item.records.map((r) => row(r))}</div>}
                  </div>
                )
              )}
              {recent.length === 0 && !loading && (
                <div className="mp-note">
                  <p>{projectFilter === undefined ? 'No memories yet.' : `No memories in ${scopeName} yet.`}</p>
                </div>
              )}
              {more && (
                <div ref={moreRef} className="mp-more">
                  <span>
                    Showing {records.length.toLocaleString('en-US')} of {total.toLocaleString('en-US')}
                  </span>
                  <button type="button" className="mm-quiet" onClick={onLoadMore} disabled={loadingMore}>
                    {loadingMore ? 'Loading…' : 'Load older'}
                  </button>
                </div>
              )}
            </>
          )}
          <Cue />
        </div>
      </section>
      {roads && (
        <ErrorBoundary>
          <Suspense fallback={null}>
            <LinksPanel />
          </Suspense>
        </ErrorBoundary>
      )}
    </>
  );
}

function resultsHead(query: string, strong: number, weaker: number): string {
  if (strong === 1) return `1 memory matches “${query}”`;
  if (strong > 1) return `${strong} memories match “${query}”`;
  return weaker > 0 ? `No close matches for “${query}”` : `Nothing matches “${query}”`;
}

/** Recall is always on offer: it asks by meaning and follows links, so it can
 *  find what a search by these words did not. */
function AskRecall({ query, empty, scoped }: { query: string; empty: boolean; scoped: boolean }) {
  const setFilter = useMemoryStore((s) => s.setProjectFilter);
  return (
    <div className="mp-recall">
      <p>
        {empty
          ? 'Search matches what your memories say. Your AI asks by meaning and follows links, so it may still know something about this.'
          : 'Your AI asks by meaning and follows links between memories, so it may be told more than this.'}
      </p>
      <div>
        <a className={empty ? 'at-btn' : 'at-btn sec'} href={`#/recall?${new URLSearchParams({ q: query })}`}>
          <Icon name="route" size={16} />
          Ask what my AI would be told
        </a>
        {empty && scoped && (
          <button type="button" className="at-btn sec" onClick={() => setFilter(undefined)}>
            Search all projects
          </button>
        )}
      </div>
    </div>
  );
}
