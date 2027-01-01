import { create } from 'zustand';
import { api, ApiError, type EdgeSummary, type MapPayload } from '../../lib/api.js';
import { asMemoryRecord } from '../../hooks/useWebSocket.js';
import { memoryRowText, toPlainText } from '../../lib/plainText.js';
import type { ProjectFilter } from '../../store/memoryStore.js';
import { buildModel, type MapModel } from './lib/model.js';
import type { Lens } from './lenses.js';

/** Region renames live on this device only (owner decision 2026-10-19). */
export const NAMES_KEY = 'engram.map.regionNames.v1';
/** How long the client keeps asking while the server charts the first map. */
const PENDING_TRIES = 120;
const PENDING_MAX_WAIT_MS = 2000;
/** The Time lens opens on the last month. */
export const DEFAULT_CUT_DAYS = 30;

export type MapStatus = 'loading' | 'pending' | 'ready' | 'error';
export type SheetPanel = 'recent' | 'regions';

export function readNames(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(NAMES_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

function writeNames(names: Record<string, string>): void {
  try {
    localStorage.setItem(NAMES_KEY, JSON.stringify(names));
  } catch {
    // Storage is blocked (private window): the rename lasts this visit.
  }
}

interface MapState {
  status: MapStatus;
  error: string | null;
  payload: MapPayload | null;
  model: MapModel | null;
  /** Which scope the payload is for, so a refresh can tell arrivals from a new scope. */
  scopeKey: string | null;
  /** Memories that appeared since the page opened, with when they did
   *  (performance.now), for the arrival highlight. */
  arrivals: ReadonlyMap<string, number>;
  /** The `contradicts` edges, fetched the first time the Faults lens opens. */
  faults: [string, string][] | null;
  /** Every link between live memories, from the same answer: what the Links view draws. */
  edges: EdgeSummary['edges'] | null;
  /** The road between two regions that is chosen in the Links view, and the one pointed at, by key. */
  road: string | null;
  overRoad: string | null;
  /** The two memories whose way is shown in the Links view. */
  path: { from: string; to: string } | null;
  /** When the memories that the Links view brings forward were stored (epoch ms), for the days strip to mark: the chosen one or the two ends of a way, and all that belong to them. */
  dayMarks: { kind: 'memory' | 'way'; own: number[]; joined: number[] } | null;
  /** First words of memories whose label other memories carry too, by id. */
  titles: ReadonlyMap<string, string>;
  /** Why the links could not be loaded, said in the Faults legend and by the Links view. */
  faultError: string | null;
  /** The server returned only its strongest edges, so some lines may be missing. */
  faultsTruncated: boolean;
  lens: Lens;
  cutDays: number;
  regionId: string | null;
  panel: SheetPanel;
  /** The memory the arrow keys are on (not the same as the open one). */
  focusId: string | null;
  /** The memory under the pointer, on the map or in the list. */
  hoverId: string | null;
  names: Record<string, string>;

  setLens: (lens: Lens) => void;
  setCut: (days: number) => void;
  /** Opens a region (the sheet shows it) or closes it with null. */
  setRegion: (id: string | null) => void;
  setPanel: (panel: SheetPanel) => void;
  /** Chooses a road or a way, or gives both up. */
  setRoad: (key: string | null) => void;
  setPath: (path: { from: string; to: string } | null) => void;
  setFocus: (id: string | null) => void;
  setHover: (id: string | null) => void;
  /** An empty name gives the region its automatic name back. */
  rename: (regionId: string, name: string) => void;
}

export const useMapStore = create<MapState>((set) => ({
  status: 'loading',
  error: null,
  payload: null,
  model: null,
  scopeKey: null,
  arrivals: new Map(),
  faults: null,
  faultError: null,
  faultsTruncated: false,
  edges: null,
  road: null,
  overRoad: null,
  path: null,
  dayMarks: null,
  titles: new Map(),
  lens: 'meaning',
  cutDays: DEFAULT_CUT_DAYS,
  regionId: null,
  panel: 'recent',
  focusId: null,
  hoverId: null,
  names: readNames(),

  setLens: (lens) => set({ lens, road: null, path: null }),
  setCut: (days) => set({ cutDays: days }),
  setRegion: (id) => set(id ? { regionId: id, panel: 'regions', road: null, path: null } : { regionId: null }),
  setRoad: (key) => set({ road: key, path: null }),
  setPath: (path) => set({ path, road: null }),
  setPanel: (panel) => set({ panel }),
  setFocus: (id) => set({ focusId: id }),
  setHover: (id) => set((s) => (s.hoverId === id ? s : { hoverId: id })),
  rename: (regionId, name) =>
    set((s) => {
      const names = { ...s.names };
      // The region may carry a name given under another member's id (namesFor).
      for (const node of s.payload?.nodes ?? []) if (node.regionId === regionId) delete names[node.id];
      const clean = name.trim().slice(0, 60);
      if (clean) names[regionId] = clean;
      else delete names[regionId];
      writeNames(names);
      return { names };
    }),
}));

function keyOf(scope: ProjectFilter): string {
  return scope === undefined ? '*' : scope === null ? 'global' : `ns:${scope}`;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let generation = 0;

/**
 * Loads the map for a scope. While the server is still charting it (503 with
 * `retryAfterMs`) the status is `pending` and the call asks again after that
 * delay. A later call supersedes an earlier one. A refresh of the same scope
 * keeps the map on screen and notes which memories are new; a new scope
 * starts over.
 */
export async function loadMap(scope: ProjectFilter, sleep: (ms: number) => Promise<void> = wait): Promise<void> {
  const mine = ++generation;
  const key = keyOf(scope);
  const before = useMapStore.getState();
  if (before.scopeKey !== key) {
    useMapStore.setState({ status: 'loading', error: null, payload: null, model: null, scopeKey: key, arrivals: new Map(), regionId: null, focusId: null, road: null, path: null });
  }
  for (let attempt = 0; attempt < PENDING_TRIES; attempt++) {
    try {
      const payload = await api.getMap(scope);
      if (mine !== generation) return;
      const { payload: prev, model } = useMapStore.getState();
      // A cached layout still carries fresh decay scores and weekly counts.
      if (prev && model && prev.fingerprint === payload.fingerprint && prev.generatedAt === payload.generatedAt) {
        const changed = payload.nodes.some((n, i) => n.retention !== prev.nodes[i]!.retention || n.protected !== prev.nodes[i]!.protected)
          || payload.regions.some((r, i) => r.newThisWeek !== prev.regions[i]!.newThisWeek);
        useMapStore.setState({
          status: 'ready', error: null,
          ...(changed ? { payload, model: buildModel(payload, model) } : {}),
        });
        return;
      }
      const arrivals = new Map(useMapStore.getState().arrivals);
      if (prev) {
        const known = new Set(prev.nodes.map((n) => n.id));
        const now = performance.now();
        for (const node of payload.nodes) if (!known.has(node.id)) arrivals.set(node.id, now);
      }
      useMapStore.setState({
        status: 'ready',
        error: null,
        payload,
        model: buildModel(payload),
        arrivals,
        faults: null,
        // A region the new map no longer has would keep every mark dimmed for it.
        ...(payload.regions.some((r) => r.id === useMapStore.getState().regionId) ? {} : { regionId: null }),
      });
      return;
    } catch (err) {
      if (mine !== generation) return;
      if (err instanceof ApiError && err.status === 503) {
        if (!useMapStore.getState().payload) useMapStore.setState({ status: 'pending' });
        const body = err.body as { retryAfterMs?: unknown } | undefined;
        const after = typeof body?.retryAfterMs === 'number' ? body.retryAfterMs : 250;
        await sleep(Math.min(PENDING_MAX_WAIT_MS, Math.max(100, after) * (1 + attempt / 10)));
        if (mine !== generation) return;
        continue;
      }
      // A 401 is the unlock gate's; anything else is said on the map.
      if (err instanceof ApiError && err.status === 401) return;
      if (!useMapStore.getState().payload) {
        useMapStore.setState({ status: 'error', error: err instanceof Error ? err.message : 'Could not reach Engram API' });
      }
      return;
    }
  }
  if (mine === generation && !useMapStore.getState().payload) {
    useMapStore.setState({ status: 'error', error: 'The map is taking too long to chart. Try again in a minute.' });
  }
}

/** Every link, ids only: the Links view's, and among them the Faults lens's lines. */
export async function loadFaults(): Promise<void> {
  try {
    const res = await api.getGraphEdges();
    const faults = res.edges.filter((e) => e.relationship === 'contradicts').map((e): [string, string] => [e.sourceId, e.targetId]);
    useMapStore.setState({ edges: res.edges, faults, faultError: null, faultsTruncated: res.truncated });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return;
    useMapStore.setState({ faults: [], faultError: err instanceof Error ? err.message : 'Could not reach Engram API', faultsTruncated: false });
  }
}

/** As much of a memory's text as the server puts into a label. */
const TITLE_LENGTH = 80;
const asked = new Set<string>();

/**
 * The first words of a memory and of those linked to it, for names on the map:
 * a label many memories share, such as the name of a kind of report, says
 * nothing about the one it stands on. Asked once per memory; a failure leaves
 * the label.
 */
export async function loadTitles(id: string): Promise<void> {
  if (asked.has(id)) return;
  asked.add(id);
  try {
    const { node, neighbors } = await api.getGraph(id);
    const titles = new Map(useMapStore.getState().titles);
    for (const row of [node, ...neighbors]) {
      const record = asMemoryRecord(row);
      if (!record) continue;
      // After the shared label comes what this one says.
      titles.set(record.id, (record.concept && memoryRowText(record).secondary) || toPlainText(record.content).slice(0, TITLE_LENGTH));
    }
    useMapStore.setState({ titles });
  } catch {
    asked.delete(id);
  }
}
