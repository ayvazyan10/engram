import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import TopBar from './TopBar.js';
import StateLine from './StateLine.js';
import Switch from './switch/Switch.js';
import { mapView } from './switch/sides.js';
import { toggleSide } from './switch/switchStore.js';
import { PHONE_QUERY, useFreeArea } from './frame.js';
import ScopeSwitch from './ScopeSwitch.js';
import CommandPalette, { GO_KEYS } from './CommandPalette.js';
import Toasts, { showToast } from './Toasts.js';
import { useRouteStore, type Route } from './routeStore.js';
import StoreMemoryModal from '../components/ui/StoreMemoryModal.js';
import UnlockGate from '../components/ui/UnlockGate.js';
// The map is the landing view, so it is in the main chunk rather than split.
import MapView from '../features/map/MapView.js';
import { loadMap, useMapStore } from '../features/map/mapStore.js';
import MapSheet from '../features/list/MapSheet.js';
import Tree from '../features/tree/Tree.js';
import Days from '../features/days/Days.js';
import Limit from '../features/recall/Limit.js';
import RecallView from '../features/recall/RecallView.js';
import MemorySheet from '../features/memory/MemorySheet.js';
import Welcome from '../features/onboarding/Welcome.js';
import TimelineView from '../features/timeline/TimelineView.js';
import SettingsView from '../features/settings/SettingsView.js';
import ReviewView from '../features/review/ReviewView.js';
import CodeBar from '../features/code/CodeBar.js';
import { useReviewCount } from '../features/review/queues.js';
import { useNeuralStore } from '../store/neuralStore.js';
import { useMemoryStore, type MemoryRecord } from '../store/memoryStore.js';
import { useAuthStore } from '../store/authStore.js';
import { api, ApiError } from '../lib/api.js';
import { keyOf } from '../lib/keys.js';
import { refreshServerStats, useServerStats } from '../lib/serverStats.js';
import { useWebSocket, asMemoryRecord } from '../hooks/useWebSocket.js';
import { useMediaQuery } from '../hooks/useMediaQuery.js';
import './shell.css';
import './frame.css';

// recharts is the bulk of Insights' weight: fetched only when it opens.
const InsightsView = lazy(() => import('../features/insights/InsightsView.js'));
// Code is a destination of its own, not part of the first load.
const CodeView = lazy(() => import('../features/code/CodeView.js'));

/** The server's page cap for GET /memory (`limit` maximum 200). */
const PAGE_SIZE = 200;
const SEARCH_INPUT = 'input[aria-label="Search memories"]';
/** Code's own field: the overview's search, or a file's jump to symbol. */
const CODE_SEARCH_INPUT = '.cd input[type="search"]';

const TITLES: Record<Route['name'], string> = {
  map: 'Map',
  recall: 'Recall',
  review: 'Review',
  timeline: 'Timeline',
  insights: 'Insights',
  code: 'Code',
  settings: 'Settings',
  welcome: 'Connect an AI',
};

/**
 * The window: one frame (top bar, switch, tree, state line) round the map with
 * its list and days strip, or round a page; the palette, toasts, the memory
 * sheet, the store dialog and the unlock gate over it. It also owns the loads
 * every screen shares (the memory list and the map) so moving between routes
 * refetches nothing.
 */
export default function Shell() {
  const { setRecords, appendRecords, storeChanges, projectFilter } = useMemoryStore();
  const route = useRouteStore((s) => s.route);
  const navigate = useRouteStore((s) => s.navigate);
  const reviewCount = useReviewCount();
  const locked = useAuthStore((s) => s.locked);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  /** False once a page comes back short or adds nothing new: the list is at
   *  its end, whatever the census says, until the next full load. */
  const [hasMore, setHasMore] = useState(true);
  const [showStoreModal, setShowStoreModal] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** The phone's tree, which lies over the window while it is open. */
  const [menuOpen, setMenuOpen] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const phone = useMediaQuery(PHONE_QUERY);
  const lens = useMapStore((s) => s.lens);
  /** The answer to a question is a state of the map: the same map, with the answer where the list is and the limit where the days are. */
  const asking = route.name === 'recall';
  const onMap = route.name === 'map' || asking;
  const view = mapView(route);
  const area = useFreeArea(shellRef, phone, `${onMap} ${asking} ${view} ${lens}`);

  /** When the last row that came with a page was stored: how far down the list is loaded. */
  const bottom = useRef('');

  useWebSocket();

  // A 401 is the unlock gate's (lib/api.ts locks on every 401); anything else
  // is stated on the list so a failed load never looks like an empty store.
  const loadMemories = useCallback(() => {
    setLoading(true);
    setLoadError(null);
    api.listMemories({ limit: PAGE_SIZE, namespace: projectFilter })
      .then((res) => {
        // A quick second pick must not be overwritten by the first's reply.
        if (useMemoryStore.getState().projectFilter !== projectFilter) return;
        const page = parseMemories(res.memories);
        setRecords(page);
        bottom.current = page[page.length - 1]?.createdAt ?? '';
        setHasMore(res.memories.length >= PAGE_SIZE);
      })
      .catch((err: unknown) => {
        if (useMemoryStore.getState().projectFilter !== projectFilter) return;
        if (err instanceof ApiError && err.status === 401) return;
        setLoadError(err instanceof Error ? err.message : 'Could not reach Engram API');
      })
      .finally(() => {
        if (useMemoryStore.getState().projectFilter === projectFilter) setLoading(false);
      });
  }, [setRecords, projectFilter]);

  // Fires again whenever the scope changes. The scope is global now: it is
  // kept across routes, and every screen that lists memories honours it.
  useEffect(() => {
    loadMemories();
  }, [loadMemories]);

  /** The newest page, folded into the list. The pages the reader has loaded
   *  below it stay, so a memory an AI stores does not send them to the top. */
  const refreshNewest = useCallback(() => {
    api.listMemories({ limit: PAGE_SIZE, namespace: projectFilter })
      .then((res) => {
        const { records, projectFilter: scope } = useMemoryStore.getState();
        if (scope !== projectFilter) return;
        const page = parseMemories(res.memories);
        const ids = new Set(page.map((r) => r.id));
        const oldest = page[page.length - 1]?.createdAt;
        // A short page is the whole store, and one that shares nothing with
        // the list would leave a gap below it: both replace the list. A row
        // newer than the page's oldest but not in it was archived elsewhere.
        const whole = res.memories.length < PAGE_SIZE || oldest === undefined || !records.some((r) => ids.has(r.id));
        setRecords(whole ? page : [...page, ...records.filter((r) => !ids.has(r.id) && r.createdAt <= oldest)]);
        if (whole) {
          bottom.current = oldest ?? '';
          setHasMore(res.memories.length >= PAGE_SIZE);
        }
        setLoadError(null);
      })
      // The list on screen is still good; the next change asks again.
      .catch(() => {});
  }, [setRecords, projectFilter]);

  /** The next page, from the server's own limit/offset. Socket arrivals are
   *  the newest rows, so they already account for the shift they caused. An old
   *  memory stored again arrives too, but lies further down the server's list. */
  const loadMore = useCallback(() => {
    setLoadingMore(true);
    const { records, projectFilter: namespace } = useMemoryStore.getState();
    const offset = records.filter((r) => r.createdAt >= bottom.current).length;
    api.listMemories({ limit: PAGE_SIZE, offset, namespace })
      .then((res) => {
        if (useMemoryStore.getState().projectFilter !== namespace) return;
        const page = parseMemories(res.memories);
        appendRecords(page);
        bottom.current = page[page.length - 1]?.createdAt ?? bottom.current;
        // A page that adds nothing (rows shifted by a write the socket never
        // announced) must not be asked for again and again.
        const added = useMemoryStore.getState().records.length > records.length;
        if (!added || res.memories.length < PAGE_SIZE) setHasMore(false);
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) return;
        setLoadError(err instanceof Error ? err.message : 'Could not reach Engram API');
      })
      .finally(() => setLoadingMore(false));
  }, [appendRecords]);

  // A memory stored or archived changes the census: ask now, not at the next poll.
  useEffect(() => {
    if (storeChanges > 0) void refreshServerStats();
  }, [storeChanges]);

  // Direct MCP writes and archives from another tab can change the census
  // (GET /stats) without a socket event: whatever it counts beyond the memories
  // this page saw join or leave. Read at each census, which counts them too.
  const stats = useServerStats();
  const elsewhere = useRef<number | null>(null);
  useEffect(() => {
    if (!stats) return;
    const before = elsewhere.current;
    elsewhere.current = stats.total - useMemoryStore.getState().joined;
    if (before !== null && before !== elsewhere.current) {
      refreshNewest();
      void loadMap(projectFilter);
    }
  }, [stats, refreshNewest, projectFilter]);

  // The map, for the scope: again when a memory joins or leaves the store, so
  // an arrival lands on the map (the server places it by its neighbours).
  useEffect(() => {
    void loadMap(projectFilter);
  }, [projectFilter, storeChanges]);

  // `?m=<id>` and the selected memory are one value: a link opens the memory,
  // and selecting or closing one rewrites the link in place.
  const memoryParam = route.params.m ?? null;
  useEffect(() => {
    if (useNeuralStore.getState().selectedNeuronId !== memoryParam) useNeuralStore.getState().selectNeuron(memoryParam);
  }, [memoryParam]);
  useEffect(
    () =>
      useNeuralStore.subscribe((state, prev) => {
        if (state.selectedNeuronId !== prev.selectedNeuronId) useRouteStore.getState().setParam('m', state.selectedNeuronId);
      }),
    []
  );

  useEffect(() => {
    document.title = route.name === 'map' ? 'Engram' : `${TITLES[route.name]} — Engram`;
  }, [route.name]);

  // An empty store opens on the steps to connect an AI, once per visit; the
  // map stays reachable from the mark and the switch.
  const welcomed = useRef(false);
  useEffect(() => {
    // Behind the unlock gate nothing was loaded, which is not the same as empty.
    const empty = !locked && !loading && !loadError && projectFilter === undefined && useMemoryStore.getState().records.length === 0;
    if (!empty || welcomed.current || useRouteStore.getState().route.name !== 'map') return;
    welcomed.current = true;
    navigate('/welcome');
  }, [locked, loading, loadError, projectFilter, navigate]);

  /** `/` and the palette's Search: the one field. On Code, `/` keeps to
   *  Code's own field (`toCode`). */
  const focusSearch = useCallback((toCode = false) => {
    setMenuOpen(false);
    const code = toCode && useRouteStore.getState().route.name === 'code' ? document.querySelector<HTMLInputElement>(CODE_SEARCH_INPUT) : null;
    const input = code ?? document.querySelector<HTMLInputElement>(SEARCH_INPUT);
    input?.focus();
    input?.select();
  }, []);

  // The phone's tree lies over everything: it closes with a press anywhere
  // else, and when another screen opens under it. Escape is heard here before
  // the answer or the days hear it, so that it closes the tree and nothing more.
  useEffect(() => setMenuOpen(false), [route]);
  useEffect(() => {
    if (!menuOpen || !phone) return;
    const onDown = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest('#tree, [aria-controls="tree"]')) setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('[aria-modal="true"]:not(.mm-sheet)')) return;
      event.preventDefault();
      setMenuOpen(false);
      shellRef.current?.querySelector<HTMLElement>('[aria-controls="tree"]')?.focus();
    };
    addEventListener('pointerdown', onDown, true);
    addEventListener('keydown', onKey, true);
    return () => {
      removeEventListener('pointerdown', onDown, true);
      removeEventListener('keydown', onKey, true);
    };
  }, [menuOpen, phone]);

  /**
   * The keyboard, owned in one place. Escape clears the selected memory unless
   * something nearer already handled it (a dialog, the scope list, a field).
   * ⌘K / Ctrl+K opens the palette from anywhere; `/`, V (the switch) and `g`
   * then a letter work when no field has focus.
   */
  const pendingGo = useRef(0);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || showStoreModal || locked) return;
      const key = keyOf(event);
      const target = event.target as HTMLElement | null;
      // A slider takes the arrows, no letters.
      const typing = Boolean(target && (target.isContentEditable || target.matches?.('input:not([type="range"]), textarea, select')));
      if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (typing || paletteOpen || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'Escape') {
        useNeuralStore.getState().selectNeuron(null);
      } else if (key === '/') {
        event.preventDefault();
        focusSearch(true);
      } else if (Date.now() - pendingGo.current < 1200 && GO_KEYS[key]) {
        pendingGo.current = 0;
        navigate(GO_KEYS[key]!);
      } else if (key === 'v') {
        toggleSide();
      } else {
        pendingGo.current = key === 'g' ? Date.now() : 0;
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [showStoreModal, locked, paletteOpen, focusSearch, navigate]);

  const openStore = useCallback(() => setShowStoreModal(true), []);
  const openPalette = useCallback(() => setPaletteOpen(true), []);

  return (
    // On a phone a view of its own takes the list's room (frame.css), but never an answer's.
    <div ref={shellRef} className="at-shell" data-page={onMap ? undefined : route.name} data-view={(!asking && view) || undefined}>
      <TopBar phone={phone} menuOpen={menuOpen} onMenu={() => setMenuOpen((v) => !v)} waiting={reviewCount} onStore={openStore} />
      <div className="fr-switch">
        <Switch />
      </div>

      <nav id="tree" className="fr-left" data-open={menuOpen} aria-label="Engram">
        <Tree onCommands={openPalette} onDone={() => setMenuOpen(false)} />
      </nav>

      <main tabIndex={-1} className="at-main" aria-label={TITLES[route.name]}>
        {onMap ? (
          <MapView area={area} />
        ) : (
          <>
            {(route.name === 'insights' || route.name === 'code') && (
              <header className="at-bar">
                {route.name === 'code' ? (
                  <CodeBar />
                ) : (
                  <>
                    <span className="at-where" aria-hidden="true">
                      Insights
                    </span>
                    <nav className="at-tabs" aria-label="Insights">
                      <a href="#/insights" aria-current={route.sub !== 'reflections' ? 'page' : undefined}>Numbers</a>
                      <a href="#/insights/reflections" aria-current={route.sub === 'reflections' ? 'page' : undefined}>Reflections</a>
                    </nav>
                    <ScopeSwitch fixedNote="Insights count every project." />
                  </>
                )}
              </header>
            )}
            <div className="fr-page">
              {route.name === 'welcome' ? (
                <Welcome loading={loading} onRefresh={loadMemories} onDone={() => navigate('/')} />
              ) : route.name === 'timeline' ? (
                <div className="at-scroll">
                  <TimelineView />
                </div>
              ) : route.name === 'settings' ? (
                <div className="at-scroll">
                  <SettingsView />
                </div>
              ) : route.name === 'review' ? (
                <ReviewView />
              ) : route.name === 'code' ? (
                <Suspense fallback={<p className="at-wait">Loading…</p>}>
                  <CodeView />
                </Suspense>
              ) : (
                <div className="at-scroll">
                  <Suspense fallback={<p className="at-wait">Loading…</p>}>
                    <InsightsView tab={route.sub === 'reflections' ? 'reflections' : 'numbers'} />
                  </Suspense>
                </div>
              )}
            </div>
          </>
        )}
      </main>

      {onMap && (
        <div className="fr-right">
          {asking ? (
            <RecallView onStore={openStore} />
          ) : (
            <MapSheet
              loading={loading}
              error={loadError}
              onRetry={loadMemories}
              onLoadMore={loadMore}
              loadingMore={loadingMore}
              hasMore={hasMore}
              onRegion={useMapStore.getState().setRegion}
            />
          )}
        </div>
      )}
      {/* The map's other views have controls of their own where the strip stands. */}
      {onMap && !view && (
        <section className="fr-dock" data-lens={asking ? 'ask' : lens} aria-label={asking ? 'Length of the answer' : 'Days'}>
          {asking ? <Limit /> : <Days />}
        </section>
      )}
      <StateLine />

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onSearch={() => focusSearch()} onStore={openStore} />
      <MemorySheet />
      <Toasts />

      {showStoreModal && (
        <StoreMemoryModal
          onClose={() => setShowStoreModal(false)}
          onStored={(record) => {
            setShowStoreModal(false);
            useMemoryStore.getState().addRecord(record);
            showToast('Memory stored');
          }}
        />
      )}

      {locked && <UnlockGate />}
    </div>
  );
}

/** Rows that lack a field the views read (id, content, type) are dropped
 *  rather than allowed to crash a whole screen. */
function parseMemories(rows: unknown[]): MemoryRecord[] {
  return rows.map(asMemoryRecord).filter((r): r is MemoryRecord => r !== null);
}
