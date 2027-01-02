import { StrictMode } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import Shell from '../Shell.js';
import { useMemoryStore, type MemoryRecord } from '../../store/memoryStore.js';
import { useNeuralStore } from '../../store/neuralStore.js';
import { useRouteStore, parseHash } from '../routeStore.js';
import { useAuthStore } from '../../store/authStore.js';
import { useMapStore } from '../../features/map/mapStore.js';
import { payload } from '../../features/map/__tests__/payload.js';
import { useReviewStore } from '../../features/review/queues.js';
import { api, ApiError } from '../../lib/api.js';
import { refreshServerStats, resetServerStats } from '../../lib/serverStats.js';
import { useToasts } from '../Toasts.js';
import { useCodeStore } from '../../features/code/codeStore.js';
import { useDays } from '../../features/days/daysStore.js';
import { OVERVIEW, PROJECT } from '../../features/code/__tests__/fixtures.js';

/** The map's canvas draws only, and jsdom cannot draw; the map's own tests
 *  cover what it is handed. */
vi.mock('../../features/map/MapCanvas.js', () => ({ default: () => <canvas data-testid="map-canvas" /> }));
vi.mock('../../features/map/views/SkyView.js', () => ({ default: () => <div data-testid="sky" /> }));
vi.mock('../../hooks/useWebSocket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useWebSocket.js')>()),
  useWebSocket: () => {},
}));
// Timeline and Insights have their own tests; stub them so this file asserts
// which screen each route mounts rather than what they happen to render.
vi.mock('../../features/timeline/TimelineView.js', () => ({
  default: () => <div data-testid="timeline" />,
}));
vi.mock('../../features/insights/InsightsView.js', () => ({
  default: (p: { tab: string }) => <div data-testid="insights">{p.tab}</div>,
}));
vi.mock('../../lib/api.js', () => ({
  api: {
    listMemories: vi.fn(),
    stats: vi.fn().mockResolvedValue({ total: 0, byType: {}, bySource: {} }),
    health: vi.fn().mockResolvedValue({ status: 'ok', version: '0.5.0', uptime: 1 }),
    deleteMemory: vi.fn(),
    storeMemory: vi.fn(),
    search: vi.fn(),
    recall: vi.fn(),
    explainRecall: vi.fn(),
    getMap: vi.fn(),
    getGraphEdges: vi.fn(),
    getDecayPolicy: vi.fn(),
    // The memory sheet fetches the selected memory's neighbourhood, and these
    // tests select memories.
    getGraph: vi.fn().mockResolvedValue({ node: null, connections: [], neighbors: [] }),
    // The Review badge and screen.
    getReviewSummary: vi.fn(),
    getReviewQueue: vi.fn(),
    // Settings and health reads.
    getSyncStatus: vi.fn().mockResolvedValue({ enabled: false }),
    getEmbeddingStatus: vi.fn().mockRejectedValue(new Error('not stubbed')),
    getIndexStatus: vi.fn().mockRejectedValue(new Error('not stubbed')),
    // Code.
    codeProjects: vi.fn(),
    codeOverview: vi.fn(),
    codeSearch: vi.fn(),
  },
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
}));

const getMap = vi.mocked(api.getMap);
const getDecayPolicy = vi.mocked(api.getDecayPolicy);

function record(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: 'mem-1',
    type: 'semantic',
    content: 'hello world',
    summary: null,
    importance: 0.9,
    source: null,
    concept: null,
    tags: '[]',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Routes the way a link does. */
function go(to: string) {
  useRouteStore.getState().navigate(to);
}

function resetAll() {
  window.location.hash = '';
  useRouteStore.setState({ route: parseHash('') });
  useMemoryStore.setState({
    records: [], loadedCount: 0, projectFilter: undefined, searchQuery: '', searchScope: undefined, searchResults: [], weakerResults: [], hiddenIds: new Set(),
  });
  useNeuralStore.setState({ selectedNeuronId: null, isConnected: false });
  // The census is module state: a total left by an earlier test would read as
  // growth to a new Shell and reload its list.
  resetServerStats();
  useToasts.setState({ toast: null, visible: false, queued: null });
  useMapStore.setState({ status: 'loading', payload: null, model: null, scopeKey: null, arrivals: new Map(), regionId: null, panel: 'recent' });
  go('/');
  useAuthStore.setState({ locked: false, hadKey: false });
  vi.mocked(api.listMemories).mockReset();
  getMap.mockReset();
  getDecayPolicy.mockReset();
  getMap.mockResolvedValue(payload());
  getDecayPolicy.mockResolvedValue({ halfLifeDays: 7, archiveThreshold: 0.05 });
  useReviewStore.setState({ scope: undefined, summary: null, summaryLoading: false, summaryFailed: false, queues: {}, cleared: 0 });
  vi.mocked(api.getReviewSummary).mockResolvedValue({ contradictions: 0, duplicates: 0, fading: 0, secrets: 0, fingerprint: 'f' });
  vi.mocked(api.getReviewQueue).mockResolvedValue({ total: 0, items: [] });
}

/** What the server says an AI would be given: the one memory there is. */
const ANSWER: Awaited<ReturnType<typeof api.explainRecall>> = {
  context: '## Knowledge\n• [mem-1 · 2026-01-01] hello world',
  items: [{ id: 'mem-1', rank: 1, position: 1, offset: 13, section: 'knowledge', type: 'semantic', source: null,
    via: 'vector', similarity: 0.9, score: 0.9, chars: 34, tokens: 9, included: true }],
  candidates: 1, budget: { maxTokens: 2000, usedTokens: 9 }, latencyMs: 4,
};

/** Opens the answer to a question, as its link does. */
async function openAnswer() {
  vi.mocked(api.explainRecall).mockResolvedValue(ANSWER);
  go('/recall?q=deploy');
  render(<Shell />);
  await screen.findByRole('heading', { name: 'Your AI would get 1 memory' });
}

/** Finds memories from the field, at once. */
async function search(words: string) {
  const field = await screen.findByLabelText(/search memories/i);
  fireEvent.change(field, { target: { value: words } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await screen.findByRole('heading', { name: new RegExp(`match(es)? “${words}”`) });
  return field;
}

describe('Shell effect wiring (W12)', () => {
  beforeEach(resetAll);

  it('refetches the map when a memory arrives, so it lands on the map', async () => {
    vi.mocked(api.listMemories).mockResolvedValueOnce({ count: 1, memories: [record({ id: 'a' })] });

    render(<Shell />);
    await waitFor(() => expect(getMap).toHaveBeenCalledTimes(1));

    // Simulates a socket 'memory:stored' broadcast adding a new record.
    vi.mocked(api.stats).mockResolvedValue({ total: 1, byType: {}, bySource: {} });
    act(() => {
      useMemoryStore.getState().addRecord(record({ id: 'b' }));
    });

    await waitFor(() => expect(getMap).toHaveBeenCalledTimes(2));
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  });

  it('loads the map once on a cold load, and not again when the list pages', async () => {
    vi.mocked(api.stats).mockResolvedValue({ total: 201, byType: { semantic: 201 }, bySource: {} });
    // A full first page: a shorter one is the whole list, with nothing older to load.
    const page = Array.from({ length: 200 }, (_, i) => record({ id: `r${i}` }));
    vi.mocked(api.listMemories)
      .mockResolvedValueOnce({ count: 200, memories: page })
      .mockResolvedValueOnce({ count: 1, memories: [record({ id: 'c' })] });

    render(<Shell />);
    expect(await screen.findByLabelText('Memory map, 5 memories in 2 regions')).toBeInTheDocument();
    // By text: role queries over 200 rows take many seconds in jsdom and timed out in CI.
    fireEvent.click(await screen.findByText('Load older', { selector: 'button' }));

    await waitFor(() => expect(useMemoryStore.getState().records).toHaveLength(201));
    expect(useMemoryStore.getState().records[200]!.id).toBe('c');
    expect(api.listMemories).toHaveBeenLastCalledWith({ limit: 200, offset: 200 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getMap).toHaveBeenCalledTimes(1);
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  });

  it('stops offering older memories once a page adds nothing, whatever the census says', async () => {
    vi.mocked(api.stats).mockResolvedValue({ total: 202, byType: { semantic: 202 }, bySource: {} });
    const page = Array.from({ length: 200 }, (_, i) => record({ id: `r${i}` }));
    vi.mocked(api.listMemories)
      .mockResolvedValueOnce({ count: 200, memories: page })
      // The rows shifted under a write no socket event announced: the page holds only a known row.
      .mockResolvedValueOnce({ count: 1, memories: [record({ id: 'r199' })] });

    render(<Shell />);
    fireEvent.click(await screen.findByText('Load older', { selector: 'button' }));

    await waitFor(() => {
      expect(screen.queryByText('Load older', { selector: 'button' })).not.toBeInTheDocument();
      expect(screen.queryByText('Loading…', { selector: 'button' })).not.toBeInTheDocument();
    });
    expect(api.listMemories).toHaveBeenCalledTimes(2);
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  });

  it('reloads the list for the picked project, and keeps the scope on leaving the map', async () => {
    go('/');
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });

    render(<Shell />);
    await waitFor(() => expect(api.listMemories).toHaveBeenCalledTimes(1));

    act(() => useMemoryStore.getState().setProjectFilter('/code/api'));
    await waitFor(() => expect(api.listMemories).toHaveBeenCalledTimes(2));
    expect(api.listMemories).toHaveBeenLastCalledWith({ limit: 200, namespace: '/code/api' });
    await waitFor(() => expect(getMap).toHaveBeenLastCalledWith('/code/api'));

    // The scope is global now: the timeline lists the same project.
    act(() => go('/timeline'));
    await screen.findByTestId('timeline');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(useMemoryStore.getState().projectFilter).toBe('/code/api');
    expect(api.listMemories).toHaveBeenCalledTimes(2);
  });

  it('asks the server for a fresh census when a memory arrives instead of waiting for the poll', async () => {
    vi.mocked(api.listMemories).mockResolvedValueOnce({ count: 1, memories: [record({ id: 'a' })] });

    render(<Shell />);
    await waitFor(() => expect(getMap).toHaveBeenCalled());
    const before = vi.mocked(api.stats).mock.calls.length;

    vi.mocked(api.stats).mockResolvedValue({ total: 1, byType: {}, bySource: {} });
    act(() => {
      useMemoryStore.getState().addRecord(record({ id: 'b' }));
    });
    await waitFor(() => expect(vi.mocked(api.stats).mock.calls.length).toBe(before + 1));
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  });

  it('does not reload the map on every return to it when nothing changed', async () => {
    vi.mocked(api.listMemories).mockResolvedValueOnce({ count: 1, memories: [record({ id: 'a' })] });

    render(<Shell />);
    await waitFor(() => expect(getMap).toHaveBeenCalled());

    for (let i = 0; i < 5; i++) {
      act(() => go('/timeline'));
      act(() => go('/'));
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(getMap).toHaveBeenCalledTimes(1);
  });

  it('reloads the list and the map when the census grows with no socket event, as after an MCP write', async () => {
    vi.mocked(api.stats).mockResolvedValue({ total: 1, byType: { semantic: 1 }, bySource: {} });
    vi.mocked(api.listMemories)
      .mockResolvedValueOnce({ count: 1, memories: [record({ id: 'a' })] })
      .mockResolvedValueOnce({ count: 2, memories: [record({ id: 'b' }), record({ id: 'a' })] });

    render(<Shell />);
    await waitFor(() => expect(getMap).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.stats).toHaveBeenCalled());
    await act(() => refreshServerStats());

    vi.mocked(api.stats).mockResolvedValue({ total: 2, byType: { semantic: 2 }, bySource: {} });
    await act(() => refreshServerStats());

    await waitFor(() => expect(useMemoryStore.getState().records.map((r) => r.id)).toEqual(['b', 'a']));
    expect(api.listMemories).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(getMap).toHaveBeenCalledTimes(2));
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  });

  it('keeps the older pages the reader loaded when a memory arrives from another process (D-23)', async () => {
    const at = (n: number) => new Date(Date.parse('2026-06-01T00:00:00.000Z') - n * 60_000).toISOString();
    const first = Array.from({ length: 200 }, (_, i) => record({ id: `r${i}`, createdAt: at(i) }));
    const older = Array.from({ length: 50 }, (_, i) => record({ id: `old${i}`, createdAt: at(200 + i) }));
    vi.mocked(api.stats).mockResolvedValue({ total: 250, byType: {}, bySource: {} });
    vi.mocked(api.listMemories)
      .mockResolvedValueOnce({ count: 200, memories: first })
      .mockResolvedValueOnce({ count: 50, memories: older })
      // Afterwards: one new memory on top, r5 archived elsewhere.
      .mockResolvedValue({ count: 200, memories: [record({ id: 'new', createdAt: at(-1) }), ...first.filter((r) => r.id !== 'r5')] });
    render(<Shell />);
    fireEvent.click(await screen.findByText('Load older', { selector: 'button' }));
    await waitFor(() => expect(useMemoryStore.getState().records).toHaveLength(250));
    vi.mocked(api.stats).mockResolvedValue({ total: 251, byType: {}, bySource: {} });
    await act(async () => { await refreshServerStats(); });
    await waitFor(() => expect(useMemoryStore.getState().records[0]!.id).toBe('new'));
    const ids = useMemoryStore.getState().records.map((r) => r.id);
    expect(ids).toHaveLength(250);
    expect(ids).toContain('old49');
    expect(ids).not.toContain('r5');
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  });

  it('loads every older memory after an old one was stored again (APPS-8)', async () => {
    const store = Array.from({ length: 450 }, (_, i) => record({ id: `r${i}`, createdAt: new Date(Date.parse('2026-06-01T00:00:00.000Z') - i * 60_000).toISOString() }));
    vi.mocked(api.stats).mockResolvedValue({ total: 450, byType: {}, bySource: {} });
    vi.mocked(api.listMemories).mockImplementation(async ({ limit = 50, offset = 0 } = {}) => {
      const memories = store.slice(offset, offset + limit);
      return { count: memories.length, memories };
    });
    render(<Shell />);
    await screen.findByText('Load older', { selector: 'button' });
    await act(() => refreshServerStats());
    // The census stays as it was, so the newest page is asked for again and the old row ends below it.
    act(() => useMemoryStore.getState().addRecord(store[300]!));
    await act(() => refreshServerStats());
    for (const loaded of [400, 450]) {
      fireEvent.click(await screen.findByText('Load older', { selector: 'button' }));
      await waitFor(() => expect(useMemoryStore.getState().records.length).toBeGreaterThanOrEqual(loaded));
    }
    expect(new Set(useMemoryStore.getState().records.map((r) => r.id))).toEqual(new Set(store.map((r) => r.id)));
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  });

  it.each([
    ['an edit', 2, () => useMemoryStore.getState().updateRecord(record({ id: 'a', content: 'edited' }))],
    ['a memory the socket announced at the same moment', 3, () => useMemoryStore.getState().addRecord(record({ id: 'own' }))],
    ['an archive that leaves the total as it was', 1, () => useMemoryStore.getState().removeRecord('a')],
  ])('lists what another process stored after %s (D2-06)', async (_what, total, change) => {
    vi.mocked(api.stats).mockResolvedValue({ total: 1, byType: { semantic: 1 }, bySource: {} });
    vi.mocked(api.listMemories).mockResolvedValueOnce({ count: 1, memories: [record({ id: 'a' })] });
    render(<Shell />);
    await waitFor(() => expect(getMap).toHaveBeenCalledTimes(1));
    await act(() => refreshServerStats());

    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'other' })] });
    vi.mocked(api.stats).mockResolvedValue({ total, byType: {}, bySource: {} });
    act(change);
    await act(() => refreshServerStats());

    await waitFor(() => expect(useMemoryStore.getState().records.map((r) => r.id)).toContain('other'));
    await waitFor(() => expect(getMap.mock.calls.length).toBeGreaterThanOrEqual(3));
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  });

  it('does not reload the list when the census grows because of a memory the socket announced', async () => {
    vi.mocked(api.stats).mockResolvedValue({ total: 1, byType: { semantic: 1 }, bySource: {} });
    vi.mocked(api.listMemories).mockResolvedValueOnce({ count: 1, memories: [record({ id: 'a' })] });

    render(<Shell />);
    await waitFor(() => expect(getMap).toHaveBeenCalledTimes(1));
    await act(() => refreshServerStats());

    // The arrival bumps storeChanges, which asks for the census itself.
    vi.mocked(api.stats).mockResolvedValue({ total: 2, byType: { semantic: 2 }, bySource: {} });
    act(() => {
      useMemoryStore.getState().addRecord(record({ id: 'b' }));
    });
    await waitFor(() => expect(getMap).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(api.listMemories).toHaveBeenCalledTimes(1);
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  });
});

describe('Shell map loading', () => {
  beforeEach(resetAll);

  it('says a failed map on the map, and charts it again on Try again', async () => {
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });
    getMap.mockRejectedValueOnce(new Error('offline'));

    render(<Shell />);
    expect(await screen.findByText('Could not chart the map: offline')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('application', { name: /Memory map/ })).toBeInTheDocument();
  });

  /** StrictMode runs every effect twice; the second load supersedes the first. */
  it('loads the map under StrictMode', async () => {
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });

    render(
      <StrictMode>
        <Shell />
      </StrictMode>
    );

    expect(await screen.findByRole('application', { name: 'Memory map, 5 memories in 2 regions' })).toBeInTheDocument();
  });
});

/**
 * Escape is the host's. Several components used to want it — the search
 * field, the modal, and other surfaces with their own window listeners — and
 * one of those listeners quietly wiped the reader's selection every time the
 * search field was cleared.
 */
describe('Shell owns Escape', () => {
  beforeEach(() => {
    resetAll();
    vi.mocked(api.listMemories).mockResolvedValue({ count: 0, memories: [] });
  });

  function pressEscape(target: EventTarget = window) {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  }

  it('clears the selection', async () => {
    render(<Shell />);
    await waitFor(() => expect(api.listMemories).toHaveBeenCalled());
    act(() => useNeuralStore.getState().selectNeuron('a'));

    pressEscape();
    expect(useNeuralStore.getState().selectedNeuronId).toBeNull();
  });

  it('leaves the selection alone when Escape came from a text field', async () => {
    go('/');
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });
    render(<Shell />);
    await waitFor(() => expect(api.listMemories).toHaveBeenCalled());
    act(() => useNeuralStore.getState().selectNeuron('a'));

    pressEscape(screen.getByLabelText(/search memories/i));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('a');
  });

  it('leaves the selection alone while a modal is open — that Escape belongs to the modal', async () => {
    go('/');
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });
    render(<Shell />);
    await waitFor(() => expect(api.listMemories).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Store a memory' }));
    act(() => useNeuralStore.getState().selectNeuron('a'));

    pressEscape();
    expect(useNeuralStore.getState().selectedNeuronId).toBe('a');
  });

  it('lets the open memory sheet take its own Escape, which closes it once', async () => {
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });
    render(<Shell />);
    await waitFor(() => expect(useMemoryStore.getState().records).toHaveLength(1));
    act(() => useNeuralStore.getState().selectNeuron('a'));

    const sheet = await screen.findByRole('dialog', { name: /semantic memory/i });
    pressEscape(sheet);
    expect(useNeuralStore.getState().selectedNeuronId).toBeNull();
  });

  it('stands down for anything a nearer component already handled', async () => {
    render(<Shell />);
    await waitFor(() => expect(api.listMemories).toHaveBeenCalled());
    act(() => useNeuralStore.getState().selectNeuron('a'));

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    event.preventDefault();
    act(() => {
      window.dispatchEvent(event);
    });
    expect(useNeuralStore.getState().selectedNeuronId).toBe('a');
  });
});

describe('Shell REST payload validation (W10)', () => {
  beforeEach(resetAll);

  it('drops a malformed row instead of crashing the whole dashboard', async () => {
    vi.mocked(api.listMemories).mockResolvedValueOnce({
      count: 2,
      memories: [record({ id: 'good' }), { id: 'bad' /* missing content/type */ }],
    });

    render(<Shell />);
    await waitFor(() => expect(useMemoryStore.getState().records).toHaveLength(1));
    expect(useMemoryStore.getState().records[0]?.id).toBe('good');
  });
});

describe('Shell screens', () => {
  beforeEach(resetAll);

  it.each([
    ['timeline', '/timeline', ''],
    ['insights', '/insights', 'numbers'],
    ['insights', '/insights/reflections', 'reflections'],
  ] as const)('mounts the %s screen for %s', async (view, to, tab) => {
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });
    render(<Shell />);
    await waitFor(() => expect(api.listMemories).toHaveBeenCalled());

    act(() => go(to));
    expect(await screen.findByTestId(view)).toHaveTextContent(tab);
  });
});

describe('Shell store-memory modal integration', () => {
  beforeEach(() => {
    resetAll();
    vi.mocked(api.listMemories).mockResolvedValue({ count: 0, memories: [] });
  });

  it('opens the store-memory modal, and closing it removes the dialog', async () => {
    go('/');
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });
    render(<Shell />);
    await waitFor(() => expect(api.listMemories).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'Store a memory' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('Shell unlock gate', () => {
  beforeEach(() => {
    resetAll();
    vi.mocked(api.listMemories).mockResolvedValue({ count: 0, memories: [] });
  });

  it('shows UnlockGate over the dashboard when locked', async () => {
    useAuthStore.setState({ locked: true, hadKey: false });
    render(<Shell />);
    expect(screen.getByPlaceholderText(/api key/i)).toBeInTheDocument();
  });
});

describe('Shell on a phone', () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    resetAll();
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });
    window.matchMedia = vi.fn().mockReturnValue({
      matches: true,
      media: '',
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  it('shows the map on a phone, above its bottom sheet', async () => {
    render(<Shell />);
    expect(await screen.findByRole('application', { name: /Memory map/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Raise or lower the list' })).toBeInTheDocument();
  });

  it('opens the tree over the window, and closes it with a choice or Escape', async () => {
    render(<Shell />);
    const button = await screen.findByRole('button', { name: 'All projects' });
    const tree = screen.getByRole('navigation', { name: 'Engram' });
    fireEvent.click(button);
    expect(tree).toHaveAttribute('data-open', 'true');
    fireEvent.click(screen.getByRole('button', { name: /All memories/ }));
    expect(tree).toHaveAttribute('data-open', 'false');
    fireEvent.click(button);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(tree).toHaveAttribute('data-open', 'false');
    expect(button).toHaveFocus();
  });

  it('closes the tree when something outside it is pressed, and when another screen opens under it', async () => {
    render(<Shell />);
    const button = await screen.findByRole('button', { name: 'All projects' });
    const tree = screen.getByRole('navigation', { name: 'Engram' });
    fireEvent.click(button);
    fireEvent.pointerDown(within(tree).getByRole('tab', { name: 'Code' }));
    expect(tree).toHaveAttribute('data-open', 'true');
    fireEvent.pointerDown(screen.getByLabelText(/search memories/i));
    expect(tree).toHaveAttribute('data-open', 'false');
    // The button itself closes it with its click, not before it.
    fireEvent.click(button);
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    expect(tree).toHaveAttribute('data-open', 'false');
    fireEvent.click(button);
    act(() => go('/settings'));
    expect(tree).toHaveAttribute('data-open', 'false');
  });

  it('closes only the tree with Escape: the answer and the days picked stay', async () => {
    await openAnswer();
    const tree = screen.getByRole('navigation', { name: 'Engram' });
    fireEvent.click(screen.getByRole('button', { name: 'All projects' }));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(tree).toHaveAttribute('data-open', 'false');
    expect(useRouteStore.getState().route.name).toBe('recall');

    act(() => go('/'));
    const span = { from: 0, to: 1 };
    act(() => useDays.setState({ span }));
    fireEvent.click(screen.getByRole('button', { name: 'All projects' }));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(tree).toHaveAttribute('data-open', 'false');
    expect(useDays.getState().span).toBe(span);
    act(() => useDays.setState({ span: null }));
  });
});

describe('Shell Home', () => {
  beforeEach(resetAll);

  it('opens on the map: search, the map and the recent memories', async () => {
    go('/');
    vi.mocked(api.listMemories).mockResolvedValueOnce({ count: 1, memories: [record({ id: 'a' })] });

    render(<Shell />);
    expect(await screen.findByRole('heading', { name: 'Recent memories' })).toBeInTheDocument();
    expect(await screen.findByTestId('map-canvas')).toBeInTheDocument();
  });

  it('opens on the first-run onboarding when the store is empty, once', async () => {
    go('/');
    vi.mocked(api.listMemories).mockResolvedValue({ count: 0, memories: [] });

    render(<Shell />);
    expect(await screen.findByRole('heading', { name: 'Nothing on the map yet' })).toBeInTheDocument();
    expect(useRouteStore.getState().route.name).toBe('welcome');

    act(() => go('/'));
    expect(await screen.findByRole('heading', { name: 'Recent memories' })).toBeInTheDocument();
    expect(useRouteStore.getState().route.name).toBe('map');
  });

  it('waits for the key before it calls a store empty (D-17)', async () => {
    vi.mocked(api.listMemories).mockImplementationOnce(async () => {
      useAuthStore.getState().lock(false);
      throw new ApiError(401, 'Unauthorized');
    });
    render(<Shell />);
    await waitFor(() => expect(useAuthStore.getState().locked).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useRouteStore.getState().route.name).toBe('map');
  });

  it('does not send a filtered empty list to the onboarding', async () => {
    go('/');
    useMemoryStore.setState({ projectFilter: '/code/api' });
    vi.mocked(api.listMemories).mockResolvedValue({ count: 0, memories: [] });

    render(<Shell />);
    await waitFor(() => expect(api.listMemories).toHaveBeenCalled());
    expect(await screen.findByText('No memories in api yet.')).toBeInTheDocument();
    expect(useRouteStore.getState().route.name).toBe('map');
  });
});

describe('Shell routes', () => {
  beforeEach(() => {
    resetAll();
    go('/');
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });
  });

  it('takes a search on to Recall with its words, where the exact text opens its memories', async () => {
    vi.mocked(api.search).mockResolvedValue({ count: 0, results: [] });
    vi.mocked(api.explainRecall).mockResolvedValue({
      context: '## Knowledge\n• [aaaaaaaa · 2026-10-19] Sync encryption is optional.',
      items: [{ id: 'aaaaaaaa-1111', rank: 1, position: 1, offset: 13, section: 'knowledge', type: 'semantic', source: null,
        via: 'vector', similarity: 0.9, score: 0.9, chars: 28, tokens: 7, included: true }],
      candidates: 1, budget: { maxTokens: 2000, usedTokens: 7 }, latencyMs: 4,
    });
    render(<Shell />);
    const input = await screen.findByLabelText(/search memories/i);
    fireEvent.change(input, { target: { value: 'is sync encrypted' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    const link = await screen.findByRole('link', { name: 'Ask what my AI would be told' });
    expect(link).toHaveAttribute('href', '#/recall?q=is+sync+encrypted');
    act(() => go(link.getAttribute('href')!));
    expect(useRouteStore.getState().route).toMatchObject({ name: 'recall', params: { q: 'is sync encrypted' } });
    expect(document.title).toBe('Recall — Engram');
    expect(api.explainRecall).toHaveBeenCalledWith('is sync encrypted', 2000, undefined);
    expect(api.recall).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('tab', { name: 'Exact text' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Open memory aaaaaaaa-1111' }));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('aaaaaaaa-1111');
  });

  it('runs the words already in the field again with Enter on a page, and shows what they find', async () => {
    vi.mocked(api.search).mockResolvedValue({ count: 1, results: [record()] });
    render(<Shell />);
    const field = await search('sync');
    act(() => go('/settings'));
    expect(field).toHaveValue('sync');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(useRouteStore.getState().route.name).toBe('map');
    expect(await screen.findByRole('heading', { name: '1 memory matches “sync”' })).toBeInTheDocument();
  });

  it('does not bring a search back that was on its way when the answer was left', async () => {
    vi.mocked(api.search).mockResolvedValue({ count: 1, results: [record()] });
    vi.mocked(api.explainRecall).mockResolvedValue(ANSWER);
    render(<Shell />);
    const field = await search('sync');
    act(() => go('/recall?q=sync'));
    // Another project searches it again, for the list behind the answer.
    let reply = (_: Awaited<ReturnType<typeof api.search>>) => {};
    vi.mocked(api.search).mockImplementation(() => new Promise((resolve) => { reply = resolve; }));
    act(() => useMemoryStore.getState().setProjectFilter('/code/api'));
    fireEvent.click(screen.getAllByRole('button', { name: /^Show everything/ })[0]!);
    await act(async () => reply({ count: 3, results: [record(), record({ id: 'x' }), record({ id: 'y' })] }));
    expect(field).toHaveValue('');
    expect(useMemoryStore.getState()).toMatchObject({ searchQuery: '', isSearching: false });
  });

  it('shows a region picked during a search in the list, and ends the search', async () => {
    vi.mocked(api.search).mockResolvedValue({ count: 1, results: [record()] });
    render(<Shell />);
    const field = await search('sync');
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Engram' })).getByRole('button', { name: /^Sync · encryption/ }));
    expect(screen.getByRole('heading', { name: 'Sync · encryption' })).toBeInTheDocument();
    expect(field).toHaveValue('');
    expect(useMemoryStore.getState().searchQuery).toBe('');
  });

  it('keeps the answer in the window under a view that takes the place of the map', async () => {
    go('/recall?q=deploy&view=river');
    vi.mocked(api.explainRecall).mockResolvedValue(ANSWER);
    const { container } = render(<Shell />);
    await screen.findByRole('heading', { name: 'Your AI would get 1 memory' });
    // What a phone hides the list by (frame.css).
    expect(container.firstElementChild).not.toHaveAttribute('data-view');
    act(() => go('/?view=river'));
    expect(container.firstElementChild).toHaveAttribute('data-view', 'river');
  });

  it('opens Settings and the onboarding from their routes', async () => {
    render(<Shell />);
    act(() => go('/settings'));
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    act(() => go('/welcome'));
    expect(await screen.findByRole('heading', { name: 'Connect your AI in 30 seconds' })).toBeInTheDocument();
  });

  it('says what waits in Review in the tree, and opens its queue from there', async () => {
    vi.mocked(api.getReviewSummary).mockResolvedValue({ contradictions: 2, duplicates: 1, fading: 0, secrets: 0, fingerprint: 'f' });
    vi.mocked(api.stats).mockResolvedValue({
      total: 3,
      byType: {},
      bySource: {},
      byNamespace: [{ namespace: null, count: 1 }, { namespace: '/code/api', count: 2 }],
    } as never);
    const memory = (id: string) => ({ id, type: 'semantic' as const, content: `Note ${id}`, concept: null, summary: null, importance: 0.5, createdAt: '2026-10-01T10:00:00.000Z' });
    const pair = (n: number) => ({ kind: 'pair' as const, a: memory(`a${n}`), b: memory(`b${n}`), edgeId: `e${n}`, strength: 0.9, sharedWordRatio: 0.5, identical: false });
    vi.mocked(api.getReviewQueue).mockResolvedValue({ total: 2, items: [pair(1), pair(2)] });
    render(<Shell />);
    act(() => go('/review'));
    expect(await screen.findByRole('heading', { name: 'Review', level: 1 })).toBeInTheDocument();
    const tree = within(screen.getByRole('navigation', { name: 'Engram' }));
    expect(await tree.findByRole('link', { name: 'Contradictions 2' })).toHaveAttribute('href', '#/review/contradictions');
    expect(await screen.findByRole('button', { name: 'Project: All projects' })).toBeInTheDocument();
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
    expect(api.getReviewQueue).toHaveBeenCalledWith('contradictions', { namespace: undefined, limit: 50, offset: 0 });
  });

  it('shows the Insights tabs, and says Insights count every project instead of offering a scope', async () => {
    vi.mocked(api.stats).mockResolvedValue({
      total: 3,
      byType: {},
      bySource: {},
      byNamespace: [{ namespace: null, count: 1 }, { namespace: '/code/api', count: 2 }],
    } as never);
    render(<Shell />);
    expect(await screen.findByRole('button', { name: 'Project: All projects' })).toBeInTheDocument();

    act(() => go('/insights/reflections'));
    const tabs = within(screen.getByRole('navigation', { name: 'Insights' }));
    expect(tabs.getByRole('link', { name: 'Reflections' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('Insights count every project.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Project:/ })).not.toBeInTheDocument();
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  });
});

describe('Shell memory links (?m=)', () => {
  beforeEach(() => {
    resetAll();
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });
  });

  it.each(['/', '/timeline', '/insights/reflections'])('opens the memory named by a %s link', async (route) => {
    go(`${route}?m=a`);
    render(<Shell />);
    await waitFor(() => expect(useNeuralStore.getState().selectedNeuronId).toBe('a'));
    expect(await screen.findByRole('dialog', { name: /semantic memory/i })).toBeInTheDocument();
  });

  it.each(['/', '/timeline?before=2026-10-01', '/insights/reflections'])('keeps the %s route when opening and closing a memory', async (route) => {
    go(route);
    render(<Shell />);
    await waitFor(() => expect(api.listMemories).toHaveBeenCalled());

    act(() => useNeuralStore.getState().selectNeuron('a'));
    expect(window.location.hash).toBe(`#${route}${route.includes('?') ? '&' : '?'}m=a`);
    expect(await screen.findByRole('dialog', { name: /semantic memory/i })).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useNeuralStore.getState().selectedNeuronId).toBeNull();
    expect(window.location.hash).toBe(`#${route}`);
  });

  it('closes the memory when the reader goes somewhere else', async () => {
    go('/?m=a');
    render(<Shell />);
    await waitFor(() => expect(useNeuralStore.getState().selectedNeuronId).toBe('a'));
    act(() => go('/timeline'));
    await waitFor(() => expect(useNeuralStore.getState().selectedNeuronId).toBeNull());
  });
});

describe('Shell keyboard', () => {
  beforeEach(() => {
    resetAll();
    go('/');
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record({ id: 'a' })] });
  });

  function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) {
    act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    });
  }

  it('opens the command palette with Ctrl+K or ⌘K, even from a text field', async () => {
    render(<Shell />);
    await screen.findByRole('heading', { name: 'Recent memories' });

    press('k', { ctrlKey: true }, screen.getByLabelText(/search memories/i));
    expect(screen.getByRole('dialog', { name: 'Commands' })).toBeInTheDocument();

    press('Escape', {}, screen.getByRole('combobox'));
    expect(screen.queryByRole('dialog', { name: 'Commands' })).not.toBeInTheDocument();

    press('k', { metaKey: true });
    expect(screen.getByRole('dialog', { name: 'Commands' })).toBeInTheDocument();
  });

  it('opens the palette with Ctrl+K and jumps with g on a Russian layout (D-27)', async () => {
    render(<Shell />);
    fireEvent.keyDown(document.body, { key: 'п', code: 'KeyG' });
    fireEvent.keyDown(document.body, { key: 'е', code: 'KeyT' });
    expect(useRouteStore.getState().route.name).toBe('timeline');
    fireEvent.keyDown(document.body, { key: 'л', code: 'KeyK', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: 'Commands' })).toBeInTheDocument();
  });

  it('opens the palette from the bar button', async () => {
    render(<Shell />);
    fireEvent.click(screen.getByRole('button', { name: /commands/i }));
    expect(screen.getByRole('dialog', { name: 'Commands' })).toBeInTheDocument();
  });

  it('focuses the one field with / on every screen, and goes to the map once words are typed', async () => {
    render(<Shell />);
    await screen.findByRole('heading', { name: 'Recent memories' });
    press('/');
    const field = screen.getByLabelText(/search memories/i);
    expect(field).toHaveFocus();
    field.blur();

    act(() => go('/settings'));
    press('/');
    expect(field).toHaveFocus();
    expect(useRouteStore.getState().route.name).toBe('settings');
    fireEvent.change(field, { target: { value: 'sync' } });
    expect(useRouteStore.getState().route.name).toBe('map');
    expect(field).toHaveFocus();
  });

  it('turns the switch with V, also back from a page, but not while typing or after g', async () => {
    render(<Shell />);
    await screen.findByRole('heading', { name: 'Recent memories' });
    press('v', {}, screen.getByLabelText(/search memories/i));
    expect(window.location.hash).toBe('#/');
    expect(screen.getByRole('region', { name: 'Days' })).toBeInTheDocument();
    press('v');
    expect(window.location.hash).toBe('#/?view=relief');
    press('v');
    expect(window.location.hash).toBe('#/?view=links');
    expect(screen.getByRole('region', { name: 'Days' })).toBeInTheDocument();
    press('g');
    press('v');
    expect(useRouteStore.getState().route.name).toBe('review');
    press('v');
    expect(window.location.hash).toBe('#/?view=links');
    press('v');
    expect(window.location.hash).toBe('#/');
  });

  it('goes to Code with g c from an answer and copies nothing, also after the palette was open', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    vi.mocked(api.codeProjects).mockResolvedValue({ projects: [] });
    await openAnswer();
    press('k', { ctrlKey: true });
    press('Escape', {}, screen.getByRole('combobox'));
    press('g');
    press('c');
    expect(useRouteStore.getState().route.name).toBe('code');
    expect(writeText).not.toHaveBeenCalled();
  });

  it('keeps V and g for the window after the limit of an answer was moved', async () => {
    await openAnswer();
    const limit = screen.getByRole('slider', { name: 'Longest answer' });
    press('v', {}, limit);
    expect(window.location.hash).toBe('#/recall?q=deploy&view=relief');
    press('g', {}, limit);
    press('t', {}, limit);
    expect(useRouteStore.getState().route.name).toBe('timeline');
  });

  it('leaves the open memory alone while another dialog lies over it', async () => {
    vi.mocked(api.getGraph).mockResolvedValueOnce({ node: record({ id: 'a' }), connections: [], neighbors: [] } as never);
    go('/?m=a');
    render(<Shell />);
    await screen.findByRole('button', { name: /^Edit/ });
    press('k', { ctrlKey: true });
    fireEvent.click(screen.getByText('Store a memory', { selector: '.at-pal-label' }));
    const close = within(screen.getByRole('dialog', { name: /store/i })).getByRole('button', { name: 'Close' });
    press('Delete', {}, close);
    press('e', {}, close);
    expect(useMemoryStore.getState().hiddenIds.has('a')).toBe(false);
    expect(screen.queryByRole('form', { name: 'Edit memory' })).not.toBeInTheDocument();
  });

  it('puts the cursor in the field after Search your memories, wherever the palette was opened from', async () => {
    render(<Shell />);
    const commands = await screen.findByRole('button', { name: /commands/i });
    commands.focus();
    fireEvent.click(commands);
    fireEvent.click(screen.getByText('Search your memories'));
    expect(screen.getByLabelText(/search memories/i)).toHaveFocus();
  });

  it('keeps on the galaxy all that stands round the map: the days, the open memory while one types, the answer and its limit', async () => {
    vi.mocked(api.explainRecall).mockResolvedValue({ context: '', latencyMs: 1, budget: { maxTokens: 2000, usedTokens: 0 }, candidates: 0, items: [] });
    vi.mocked(api.search).mockResolvedValue({ count: 0, results: [] });
    render(<Shell />);
    await screen.findByRole('heading', { name: 'Recent memories' });
    act(() => go('#/?view=galaxy&m=mem-1'));
    // Nothing takes the map's place, so the phone's rule that hides the column for such a view does not hold.
    const shell = document.querySelector('.at-shell')!;
    expect(shell).not.toHaveAttribute('data-view');
    expect(screen.getByRole('region', { name: 'Days' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/search memories/i), { target: { value: 's' } });
    expect(useNeuralStore.getState().selectedNeuronId).toBe('mem-1');
    expect(useRouteStore.getState().route.params.view).toBe('galaxy');

    act(() => go('#/recall?q=deploy&view=galaxy'));
    expect(shell).not.toHaveAttribute('data-view');
    expect(screen.getByRole('region', { name: 'Length of the answer' })).toBeInTheDocument();
  });

  it('opens Code on its route and g c, with its project in the bar, and / keeps to its own search', async () => {
    useCodeStore.setState({ projects: null, projectsError: null, ns: null, overview: null, overviewError: null });
    vi.mocked(api.codeProjects).mockResolvedValue({ projects: [PROJECT] });
    vi.mocked(api.codeOverview).mockResolvedValue(OVERVIEW);
    render(<Shell />);
    await screen.findByRole('heading', { name: 'Recent memories' });
    press('g');
    press('c');
    expect(useRouteStore.getState().route.name).toBe('code');
    // Code loads on demand, which takes a busy machine more than the default second.
    const field = await screen.findByRole('searchbox', { name: 'Search code' }, { timeout: 5000 });
    expect(document.title).toBe('Code — Engram');
    expect(screen.getByText('memories linked', { exact: false })).toHaveTextContent('30 files 340 symbols 5 memories linked');
    press('/');
    expect(field).toHaveFocus();
    expect(useRouteStore.getState().route.name).toBe('code');
  });

  it('goes to a destination with g and a letter, but not while typing', async () => {
    render(<Shell />);
    await screen.findByRole('heading', { name: 'Recent memories' });

    press('g');
    press('t');
    expect(useRouteStore.getState().route.name).toBe('timeline');

    act(() => go('/'));
    const field = await screen.findByLabelText(/search memories/i);
    press('g', {}, field);
    press('s', {}, field);
    expect(useRouteStore.getState().route.name).toBe('map');
  });

  it('says the memory was stored, once the dialog has stored it', async () => {
    vi.mocked(api.storeMemory).mockResolvedValue({
      memory: { ...record({ id: 'n', content: 'A new fact.' }) },
    } as never);
    render(<Shell />);
    await screen.findByRole('heading', { name: 'Recent memories' });
    fireEvent.click(screen.getByRole('button', { name: 'Store a memory' }));
    fireEvent.change(screen.getByPlaceholderText(/what do you want to remember/i), { target: { value: 'A new fact.' } });
    fireEvent.click(screen.getByRole('button', { name: /store memory/i }));
    expect(await screen.findByText('Memory stored')).toBeInTheDocument();
  });
});
