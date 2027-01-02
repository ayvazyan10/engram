import { useEffect, useMemo, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { useMemoryStore } from '../../store/memoryStore.js';
import { useRouteStore, type RouteName } from '../../shell/routeStore.js';
import { showMap } from '../../shell/switch/switchStore.js';
import { useScopeChoices } from '../../shell/ScopeSwitch.js';
import { Icon, type IconName } from '../../shell/icons.js';
import { QUEUES, summaryTotal, useReviewStore } from '../review/queues.js';
import Cue from '../list/Cue.js';
import { useMapStore } from '../map/mapStore.js';
import { namesFor, regionName } from '../map/lenses.js';
import { useCodeProject, useCodeStore } from '../code/codeStore.js';
import './tree.css';

const MOD_KEY = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl';
/** Lists open this long; the rest is one click away. */
const PROJECTS_SHOWN = 6;
const REGIONS_SHOWN = 14;

type Tab = 'memory' | 'code' | 'reflections';
const TABS: { tab: Tab; label: string }[] = [
  { tab: 'memory', label: 'Memory' },
  { tab: 'code', label: 'Code' },
  { tab: 'reflections', label: 'Reflections' },
];
const QUEUE_ICON: Record<(typeof QUEUES)[number]['id'], IconName> = { contradictions: 'clash', secrets: 'lock', duplicates: 'twin', fading: 'fade' };
/** Most pressing first. */
const QUEUE_ORDER = ['contradictions', 'secrets', 'duplicates', 'fading'] as const;
/** Screens a project picked here has no effect on: picking one goes to the map. */
const UNSCOPED: readonly RouteName[] = ['insights', 'settings', 'welcome'];

interface Props {
  onCommands: () => void;
  /** Something was picked: a phone closes the tree over the window. */
  onDone: () => void;
}

/**
 * The left column: what waits for the reader, the projects and the regions of
 * the map; under Code the projects with a code map, under Reflections what the
 * memory concluded. The tab follows the screen, and can be turned without
 * leaving it.
 */
export default function Tree({ onCommands, onDone }: Props) {
  const route = useRouteStore((s) => s.route);
  const shown: Tab | null = route.name === 'code' ? 'code' : route.name === 'insights' ? 'reflections' : null;
  const [tab, setTab] = useState<Tab>(shown ?? 'memory');
  // Arriving on Code or Insights turns the tab; every other screen leaves it.
  useEffect(() => {
    if (shown) setTab(shown);
  }, [shown]);

  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = TABS[(TABS.findIndex((t) => t.tab === tab) + step + TABS.length) % TABS.length]!.tab;
    setTab(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
  };

  return (
    <>
      <div className="tr-tabs" role="tablist" aria-label="Tree" onKeyDown={onTabKey}>
        {TABS.map((t) => (
          <button
            key={t.tab}
            type="button"
            role="tab"
            id={`tr-tab-${t.tab}`}
            data-tab={t.tab}
            aria-selected={tab === t.tab}
            aria-controls="tr-panel"
            tabIndex={tab === t.tab ? 0 : -1}
            onClick={() => setTab(t.tab)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="tr-body" id="tr-panel" role="tabpanel" aria-labelledby={`tr-tab-${tab}`}>
        {tab === 'memory' ? (
          <>
            <Waiting onDone={onDone} />
            <Projects onDone={onDone} />
            <Regions onDone={onDone} />
          </>
        ) : tab === 'code' ? (
          <CodeProjects onDone={onDone} />
        ) : (
          <section className="tr-sec" aria-labelledby="tr-reflections">
            <h2 id="tr-reflections">What the memory concluded</h2>
            <Row icon="bulb" href="#/insights/reflections" current={route.name === 'insights' && route.sub === 'reflections'} onDone={onDone}>
              Reflections
            </Row>
            <Row icon="insight" href="#/insights" current={route.name === 'insights' && route.sub !== 'reflections'} onDone={onDone}>
              Numbers
            </Row>
          </section>
        )}
        <Cue />
      </div>
      <div className="tr-foot">
        {/* The days strip leads here too, but only the map has it. */}
        <Row icon="time" href="#/timeline" current={route.name === 'timeline'} onDone={onDone}>
          Timeline
        </Row>
        {/* On a wide screen the strip and the Reflections tab lead to the numbers; a phone has no room for the strip. */}
        <div className="tr-phone">
          <Row icon="insight" href="#/insights" current={route.name === 'insights' && route.sub !== 'reflections'} onDone={onDone}>
            Numbers
          </Row>
        </div>
        <button
          type="button"
          className="tr-row"
          aria-keyshortcuts="Control+K Meta+K"
          onClick={() => {
            onDone();
            onCommands();
          }}
        >
          <Icon name="menu" size={17} />
          <span className="tr-name">Commands and keys</span>
          <kbd aria-hidden="true">{MOD_KEY} K</kbd>
        </button>
      </div>
    </>
  );
}

function Row({
  icon,
  href,
  current,
  hot,
  count,
  title,
  onDone,
  children,
}: {
  icon: IconName;
  href: string;
  current?: boolean;
  /** Should not wait: in red. */
  hot?: boolean;
  count?: ReactNode;
  title?: string;
  onDone: () => void;
  children: ReactNode;
}) {
  return (
    <a className="tr-row" href={href} title={title} aria-current={current ? 'page' : undefined} data-hot={hot || undefined} onClick={onDone}>
      <Icon name={icon} size={17} />
      <span className="tr-name">{children}</span>
      {count !== undefined && <span className="tr-n">{count}</span>}
    </a>
  );
}

function Waiting({ onDone }: { onDone: () => void }) {
  const route = useRouteStore((s) => s.route);
  const scope = useMemoryStore((s) => s.projectFilter);
  // Without counts the rows still lead to Review, which says itself what went wrong.
  const summary = useReviewStore((s) => (s.scope === scope ? s.summary : null));
  return (
    <section className="tr-sec" aria-labelledby="tr-waiting">
      <h2 id="tr-waiting">Waiting for you</h2>
      {summary && summaryTotal(summary) === 0 && <p className="tr-note">Nothing waits.</p>}
      {QUEUE_ORDER.map((id) => (
        <Row
          key={id}
          icon={QUEUE_ICON[id]}
          href={`#/review/${id}`}
          current={route.name === 'review' && route.sub === id}
          hot={summary !== null && summary[id] > 0 && (id === 'contradictions' || id === 'secrets')}
          count={summary?.[id].toLocaleString('en-US')}
          onDone={onDone}
        >
          {QUEUES.find((q) => q.id === id)!.label}
        </Row>
      ))}
    </section>
  );
}

/** A list that opens short, with its rest behind one button. */
function useShort<T>(items: readonly T[], shown: number): { list: readonly T[]; more: ReactNode } {
  const [all, setAll] = useState(false);
  const rest = items.length - shown;
  return {
    list: all ? items : items.slice(0, shown),
    more: rest > 0 && (
      <button type="button" className="tr-more" aria-expanded={all} onClick={() => setAll((v) => !v)}>
        {all ? 'Show fewer' : `${rest.toLocaleString('en-US')} more`}
      </button>
    ),
  };
}

function Projects({ onDone }: { onDone: () => void }) {
  const [every, ...projects] = useScopeChoices();
  const filter = useMemoryStore((s) => s.projectFilter);
  const setFilter = useMemoryStore((s) => s.setProjectFilter);
  const regionId = useMapStore((s) => s.regionId);
  const { list, more } = useShort(projects, PROJECTS_SHOWN);
  const pick = (value: typeof filter) => {
    useMapStore.getState().setRegion(null);
    setFilter(value);
    if (UNSCOPED.includes(useRouteStore.getState().route.name)) showMap();
    onDone();
  };
  return (
    <section className="tr-sec" aria-labelledby="tr-projects">
      <h2 id="tr-projects">
        Projects
        {projects.length > 1 && <span>{projects.length.toLocaleString('en-US')}</span>}
      </h2>
      <button type="button" className="tr-row" aria-pressed={filter === undefined && !regionId} onClick={() => pick(undefined)}>
        <Icon name="layers" size={17} />
        <span className="tr-name">All memories</span>
        <span className="tr-n">{every!.count.toLocaleString('en-US')}</span>
      </button>
      {/* One bucket is the same as all of them: nothing to choose. */}
      {projects.length > 1 &&
        list.map((c) => (
          <button key={String(c.value)} type="button" className="tr-row" title={c.detail} aria-pressed={c.value === filter} onClick={() => pick(c.value)}>
            <Icon name="folder" size={17} />
            <span className="tr-name">{c.label}</span>
            <span className="tr-n">{c.count.toLocaleString('en-US')}</span>
          </button>
        ))}
      {projects.length > 1 && more}
    </section>
  );
}

function Regions({ onDone }: { onDone: () => void }) {
  const model = useMapStore((s) => s.model);
  const regionId = useMapStore((s) => s.regionId);
  const given = useMapStore((s) => s.names);
  const names = useMemo(() => namesFor(model?.nodes ?? [], given), [model, given]);
  // Where things happen first: new this week, then by size.
  const regions = useMemo(() => [...(model?.regions ?? [])].sort((a, b) => b.newThisWeek - a.newThisWeek || b.count - a.count), [model]);
  const { list, more } = useShort(regions, REGIONS_SHOWN);
  if (regions.length === 0) return null;
  const top = Math.max(1, regions[0]!.newThisWeek);
  return (
    <section className="tr-sec" aria-labelledby="tr-regions">
      <h2 id="tr-regions">
        Regions
        <span>new this week</span>
      </h2>
      {list.map((r) => (
        <button
          key={r.id}
          type="button"
          className="tr-row"
          title={r.topTags.join(', ') || undefined}
          aria-pressed={r.id === regionId}
          style={{ '--share': `${(100 * r.newThisWeek) / top}%` } as CSSProperties}
          onClick={() => {
            useMapStore.getState().setRegion(r.id === regionId ? null : r.id);
            showMap();
            onDone();
          }}
        >
          <Icon name="area" size={17} />
          <span className="tr-name">{regionName(r, names)}</span>
          <span className="tr-n">{r.newThisWeek > 0 ? `+${r.newThisWeek.toLocaleString('en-US')}` : ''}</span>
        </button>
      ))}
      {more}
    </section>
  );
}

function CodeProjects({ onDone }: { onDone: () => void }) {
  const projects = useCodeStore((s) => s.projects);
  const error = useCodeStore((s) => s.projectsError);
  const current = useCodeProject();
  const onCode = useRouteStore((s) => s.route.name === 'code');
  useEffect(() => {
    void useCodeStore.getState().loadProjects();
  }, []);
  if (error) return <p className="tr-note">Could not load the code maps: {error}</p>;
  if (!projects) return <p className="tr-note">Loading…</p>;
  return (
    <section className="tr-sec" aria-labelledby="tr-code">
      <h2 id="tr-code">
        Projects with a code map
        <span>memories</span>
      </h2>
      {projects.length === 0 && (
        <Row icon="code" href="#/code" current={onCode} onDone={onDone}>
          How to index a project
        </Row>
      )}
      {projects.map((p) => (
        <Row
          key={p.ns}
          icon="code"
          href="#/code"
          title={p.ns}
          current={onCode && p.ns === current?.ns}
          count={p.memories.toLocaleString('en-US')}
          onDone={() => {
            // As in Code's own picker: memories and code stay on one project.
            useMemoryStore.getState().setProjectFilter(p.ns);
            onDone();
          }}
        >
          {p.name}
        </Row>
      ))}
    </section>
  );
}
