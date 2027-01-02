import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import MapSheet, { foldStreams, streamOf } from '../MapSheet.js';
import SearchBar, { searchWithFallback } from '../../ask/SearchBar.js';
import { highlight } from '../../memory/MemoryRow.js';
import { useMemoryStore, type MemoryRecord } from '../../../store/memoryStore.js';
import { useNeuralStore } from '../../../store/neuralStore.js';
import { useMapStore } from '../../map/mapStore.js';
import { buildModel } from '../../map/lib/model.js';
import { node, payload } from '../../map/__tests__/payload.js';
import { useDays } from '../../days/daysStore.js';
import { useRouteStore } from '../../../shell/routeStore.js';
import { resetServerStats } from '../../../lib/serverStats.js';
import { api } from '../../../lib/api.js';

vi.mock('../../../lib/api.js', () => ({
  api: {
    search: vi.fn(),
    stats: vi.fn(),
  },
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
}));

/** The file of the panel cannot be fetched, as after an update of the server. */
vi.mock('../../map/LinksPanel.js', () => {
  throw new Error('the file is gone');
});

let seq = 0;
function memory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  seq += 1;
  return {
    id: `m${seq}`,
    type: 'semantic',
    content: `A memory, number ${seq}.`,
    summary: null,
    importance: 0.5,
    source: 'claude-code',
    concept: null,
    tags: '[]',
    createdAt: new Date(Date.now() - seq * 60_000).toISOString(),
    ...overrides,
  };
}

const report = (status: string, overrides: Partial<MemoryRecord> = {}) =>
  memory({ type: 'episodic', source: 'ci', content: `[Nightly Build] ${status} — step "x" finished.`, ...overrides });
const reflection = (kind: string) => memory({ source: 'reflection', content: '# Trend Analysis', tags: `["reflection","reflection:${kind}"]` });

const props = { loading: false, error: null, onRetry: vi.fn(), onLoadMore: vi.fn(), loadingMore: false, onRegion: vi.fn() };

beforeEach(() => {
  seq = 0;
  resetServerStats();
  vi.mocked(api.stats).mockReset().mockResolvedValue({ total: 2, byType: {}, bySource: {} });
  vi.mocked(api.search).mockReset();
  useNeuralStore.setState({ selectedNeuronId: null });
  useMemoryStore.setState({
    records: [],
    searchResults: [],
    weakerResults: [],
    searchQuery: '',
    searchScope: undefined,
    isSearching: false,
    projectFilter: undefined,
    hiddenIds: new Set(),
    highlightedIds: new Set(),
  });
});

describe('foldStreams', () => {
  it('folds a run of three or more reports of one program into one line, counting by status', () => {
    const people = memory();
    const items = foldStreams([people, report('DONE'), report('DONE'), report('BLOCKED'), report('REVIEW'), memory()]);
    expect(items.map((i) => i.kind)).toEqual(['memory', 'stream', 'memory']);
    const stream = items[1]!;
    if (stream.kind !== 'stream') throw new Error('expected a stream');
    expect(stream.title).toBe('4 reports from Nightly Build');
    expect(stream.detail).toMatch(/^2 done, 1 blocked, 1 review, /);
    expect(stream.records).toHaveLength(4);
  });

  it('leaves runs shorter than three alone', () => {
    const items = foldStreams([report('DONE'), report('DONE'), memory(), report('DONE')]);
    expect(items.every((i) => i.kind === 'memory')).toBe(true);
  });

  it('knows a report by its text, whoever stored it, and no note that only begins with a bracket', () => {
    expect(streamOf({ source: 'consolidation', content: '[Nightly Build] DONE: 14 files' })).toBe('reports from Nightly Build');
    expect(streamOf({ source: 'claude-code', content: '[Decision] Ship on Fridays' })).toBeNull();
    expect(streamOf({ source: 'claude-code', content: '[REDACTED] is the staging key' })).toBeNull();
    expect(streamOf({ source: 'claude-code', content: '[Billing] API keys rotate monthly' })).toBeNull();
  });

  it('folds reflection bursts by kind and task outcomes by result', () => {
    const items = foldStreams([
      reflection('pattern'),
      reflection('trend'),
      reflection('trend'),
      memory(),
      memory({ content: "Task outcome: 'a'. Success: True." }),
      memory({ content: "Task outcome: 'b'. Success: False." }),
      memory({ content: "Task outcome: 'c'. Success: False." }),
    ]);
    const streams = items.filter((i) => i.kind === 'stream');
    expect(streams.map((s) => s.title)).toEqual(['The reflection engine wrote 3 reports', '3 task outcomes']);
    expect(streams[0]!.detail).toMatch(/^1 pattern, 2 trends, /);
    expect(streams[1]!.detail).toMatch(/^1 succeeded, 2 failed, /);
  });

  it('does not join two different streams that touch', () => {
    const items = foldStreams([report('DONE'), report('DONE'), report('DONE'), reflection('trend'), reflection('trend'), reflection('trend')]);
    expect(items.map((i) => i.kind)).toEqual(['stream', 'stream']);
  });
});

describe('highlight', () => {
  function marks(text: string, query: string): string[] {
    const { container } = render(<p>{highlight(text, query)}</p>);
    return [...container.querySelectorAll('mark')].map((m) => m.textContent ?? '');
  }

  it('marks the typed words where a word starts, skipping short and common ones', () => {
    expect(marks('How do I deploy the server on Windows', 'how do I deploy the server')).toEqual(['deploy', 'server']);
    expect(marks('Cloud sync and SyncEngine', 'sync')).toEqual(['sync', 'Sync']);
    expect(marks('Ночная копия базы идёт в два, фотокопия нет', 'копия')).toEqual(['копия']);
  });
});

describe('MapSheet: Recent', () => {
  it('lists recent memories with streams folded, and opens a folded line', () => {
    useMemoryStore.setState({ records: [memory({ content: 'Owner asked for a redesign.' }), report('DONE'), report('DONE'), report('DONE')] });
    render(<MapSheet {...props} />);
    expect(screen.getByRole('heading', { name: 'Recent memories' })).toBeInTheDocument();
    const fold = screen.getByRole('button', { name: /3 reports from Nightly Build/ });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryAllByRole('button', { name: /\[Nightly Build\]/ })).toHaveLength(0);
    fireEvent.click(fold);
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('button', { name: /\[Nightly Build\]/ })).toHaveLength(3);
  });

  it('opens a memory from its row, and marks the open one', () => {
    useMemoryStore.setState({ records: [memory({ content: 'First.' }), memory({ content: 'Second.' })] });
    render(<MapSheet {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /Second\./ }));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('m2');
    expect(screen.getByRole('button', { name: /Second\./ })).toHaveAttribute('aria-current', 'true');
  });

  it('leaves out a memory waiting out its archive undo', () => {
    useMemoryStore.setState({ records: [memory({ content: 'Kept.' }), memory({ content: 'Going.' })], hiddenIds: new Set(['m2']) });
    render(<MapSheet {...props} />);
    expect(screen.queryByRole('button', { name: /Going\./ })).not.toBeInTheDocument();
  });

  it('steps through rows with j and k', () => {
    useMemoryStore.setState({ records: [memory({ content: 'One.' }), memory({ content: 'Two.' }), memory({ content: 'Three.' })] });
    render(<MapSheet {...props} />);
    const one = screen.getByRole('button', { name: /One\./ });
    one.focus();
    fireEvent.keyDown(one, { key: 'j' });
    expect(screen.getByRole('button', { name: /Two\./ })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(screen.getByRole('button', { name: /Three\./ })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'k' });
    expect(screen.getByRole('button', { name: /Two\./ })).toHaveFocus();
  });

  it('says how many are shown of the store, and loads older ones on request', async () => {
    vi.mocked(api.stats).mockResolvedValue({ total: 5, byType: {}, bySource: {} });
    useMemoryStore.setState({ records: [memory(), memory()] });
    const onLoadMore = vi.fn();
    render(<MapSheet {...props} onLoadMore={onLoadMore} />);
    expect(await screen.findByText('Showing 2 of 5')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load older' }));
    expect(onLoadMore).toHaveBeenCalled();
  });

  it('states a failed load with a way to try again', () => {
    const onRetry = vi.fn();
    render(<MapSheet {...props} error="offline" onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load your memories: offline');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe('MapSheet: the days picked on the strip', () => {
  const span = { from: new Date(2026, 9, 18).getTime(), to: new Date(2026, 9, 19).getTime() };
  beforeEach(() => {
    const p = payload({
      nodes: [
        node('early', { label: 'Too early', createdAt: new Date(2026, 9, 17, 23).toISOString() }),
        node('noon', { label: 'At noon', createdAt: new Date(2026, 9, 18, 12).toISOString() }),
        node('night', { label: 'At night', createdAt: new Date(2026, 9, 18, 23).toISOString(), regionId: 'r2' }),
      ],
    });
    useMapStore.setState({ payload: p, model: buildModel(p), regionId: null, panel: 'recent' });
    useDays.setState({ span });
  });
  afterEach(() => {
    useDays.setState({ span: null });
    useMapStore.setState({ payload: null, model: null, regionId: null, panel: 'recent' });
  });

  it('lists what was stored then, newest first, leads to the Timeline and gives every day back', () => {
    render(<MapSheet {...props} />);
    expect(screen.getByRole('heading', { name: 'Oct 18' })).toBeInTheDocument();
    expect(screen.getByText('2 memories stored then in all projects.')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Semantic|At / }).map((b) => b.dataset.id)).toEqual(['night', 'noon']);
    expect(screen.getByRole('link', { name: 'Open in the Timeline' })).toHaveAttribute('href', '#/timeline?before=2026-10-18');
    fireEvent.click(screen.getByRole('button', { name: 'Every day' }));
    expect(useDays.getState().span).toBeNull();
    expect(screen.getByRole('heading', { name: 'Recent memories' })).toBeInTheDocument();
  });

  it('narrows an open region and a search to those days', () => {
    useMapStore.getState().setRegion('r1');
    const { unmount } = render(<MapSheet {...props} />);
    expect(screen.getByRole('button', { name: /At noon/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Too early/ })).not.toBeInTheDocument();
    unmount();
    useMemoryStore.setState({
      searchQuery: 'x',
      searchResults: [memory({ content: 'Then.', createdAt: new Date(2026, 9, 18, 9).toISOString() }), memory({ content: 'Now.' })],
    });
    render(<MapSheet {...props} />);
    expect(screen.getByRole('heading', { name: '1 memory matches “x”' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Now\./ })).not.toBeInTheDocument();
  });
});

describe('MapSheet: Results', () => {
  it('dates a hit by its text, so that a corrected memory does not look outdated (A2-05)', () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    useMemoryStore.setState({
      searchQuery: 'port',
      searchResults: [
        memory({ content: 'The port is 4903.', createdAt: daysAgo(80), contentUpdatedAt: daysAgo(2) }),
        memory({ content: 'The port is 4902.', createdAt: daysAgo(20) }),
      ],
    });
    render(<MapSheet {...props} />);
    expect(screen.getByText('2 days ago')).toBeInTheDocument();
    expect(screen.getByText('20 days ago')).toBeInTheDocument();
  });

  it('lists the matches with the words marked, then the way to Recall', () => {
    useMemoryStore.setState({
      searchQuery: 'sync',
      searchResults: [memory({ content: 'Cloud sync is on.' }), memory({ content: 'Sync conflicts resolve by time.' })],
    });
    render(<MapSheet {...props} />);
    expect(screen.getByRole('heading', { name: '2 memories match “sync”' })).toBeInTheDocument();
    expect(screen.queryByText('Weaker matches')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ask what my AI would be told' })).toHaveAttribute('href', '#/recall?q=sync');
  });

  it('labels the weaker matches apart from the close ones', () => {
    useMemoryStore.setState({
      searchQuery: 'how do I deploy',
      searchResults: [memory({ content: 'Deploy with the release workflow.' })],
      weakerResults: [memory({ content: 'Servers run under pm2.' })],
    });
    render(<MapSheet {...props} />);
    expect(screen.getByRole('heading', { name: '1 memory matches “how do I deploy”' })).toBeInTheDocument();
    const weak = screen.getByRole('heading', { name: 'Weaker matches' });
    expect(within(weak.parentElement!).getByText(/Only 1 matched closely/)).toBeInTheDocument();
    const close = screen.getByRole('button', { name: /Deploy with/ });
    const looser = screen.getByRole('button', { name: /Servers run/ });
    expect(close.compareDocumentPosition(weak) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(weak.compareDocumentPosition(looser) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('with nothing at all, explains, offers Recall first and a wider search when scoped', () => {
    useMemoryStore.setState({ searchQuery: 'kubernetes', projectFilter: '/code/api' });
    render(<MapSheet {...props} />);
    expect(screen.getByRole('heading', { name: 'Nothing matches “kubernetes”' })).toBeInTheDocument();
    expect(screen.getByText(/may still know something about this/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Search all projects' }));
    expect(useMemoryStore.getState().projectFilter).toBeUndefined();
  });
});

describe('searchWithFallback (weaker matches)', () => {
  it('does not ask twice when the first search finds three or more', async () => {
    vi.mocked(api.search).mockResolvedValue({ count: 3, results: [memory(), memory(), memory()] });
    const res = await searchWithFallback('sync', undefined);
    expect(res.strong).toHaveLength(3);
    expect(res.weaker).toEqual([]);
    expect(api.search).toHaveBeenCalledTimes(1);
  });

  it('asks once more at a lower threshold when it finds fewer, keeping only the new hits', async () => {
    const hit = memory();
    const loose = memory();
    vi.mocked(api.search)
      .mockResolvedValueOnce({ count: 1, results: [hit] })
      .mockResolvedValueOnce({ count: 2, results: [hit, loose] });
    const res = await searchWithFallback('how do I deploy the server', '/code/api');
    expect(api.search).toHaveBeenNthCalledWith(1, 'how do I deploy the server', 20, undefined, '/code/api');
    expect(api.search).toHaveBeenNthCalledWith(2, 'how do I deploy the server', 10, undefined, '/code/api', 0.15);
    expect(res.strong.map((r) => r.id)).toEqual([hit.id]);
    expect(res.weaker.map((r) => r.id)).toEqual([loose.id]);
  });
});

describe('SearchBar with the sheet', () => {
  function renderBoth() {
    return render(
      <>
        <SearchBar />
        <MapSheet {...props} />
      </>
    );
  }

  it('searches on Enter and shows the weaker matches under their label', async () => {
    vi.mocked(api.search)
      .mockResolvedValueOnce({ count: 0, results: [] })
      .mockResolvedValueOnce({ count: 1, results: [memory({ content: 'Deploy notes.' })] });
    renderBoth();
    const input = screen.getByLabelText('Search memories');
    fireEvent.change(input, { target: { value: 'how do I deploy' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('heading', { name: 'No close matches for “how do I deploy”' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Weaker matches' })).toBeInTheDocument();
    expect(screen.getByText(/Nothing matched closely/)).toBeInTheDocument();
  });

  it('searches by itself after a pause in typing, and Escape goes back to Recent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.search).mockResolvedValue({ count: 3, results: [memory(), memory(), memory()] });
    renderBoth();
    const input = screen.getByLabelText('Search memories');
    fireEvent.change(input, { target: { value: 'sync' } });
    expect(api.search).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(await screen.findByRole('heading', { name: '3 memories match “sync”' })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getByRole('heading', { name: 'Recent memories' })).toBeInTheDocument();
    expect(input).toHaveValue('');
    vi.useRealTimers();
  });

  it('drops a reply that a newer search overtook', async () => {
    let first!: (v: { count: number; results: unknown[] }) => void;
    vi.mocked(api.search)
      .mockReturnValueOnce(new Promise((r) => (first = r)))
      .mockResolvedValueOnce({ count: 3, results: [memory({ content: 'New A.' }), memory(), memory()] });
    renderBoth();
    const input = screen.getByLabelText('Search memories');
    fireEvent.change(input, { target: { value: 'old' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: 'new' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('heading', { name: '3 memories match “new”' })).toBeInTheDocument();
    await act(async () => first({ count: 3, results: [memory(), memory(), memory()] }));
    expect(useMemoryStore.getState().searchQuery).toBe('new');
  });

  it('runs the search again for a new project scope', async () => {
    vi.mocked(api.search).mockResolvedValue({ count: 3, results: [memory(), memory(), memory()] });
    renderBoth();
    const input = screen.getByLabelText('Search memories');
    fireEvent.change(input, { target: { value: 'sync' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByRole('heading', { name: '3 memories match “sync”' });
    act(() => useMemoryStore.getState().setProjectFilter('/code/api'));
    await waitFor(() => expect(api.search).toHaveBeenLastCalledWith('sync', 20, undefined, '/code/api'));
  });

  it('runs the search again for a scope picked on another route while the field was away', async () => {
    vi.mocked(api.search).mockResolvedValue({ count: 3, results: [memory(), memory(), memory()] });
    const { unmount } = renderBoth();
    const input = screen.getByLabelText('Search memories');
    fireEvent.change(input, { target: { value: 'sync' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByRole('heading', { name: '3 memories match “sync”' });
    unmount();

    act(() => useMemoryStore.getState().setProjectFilter('/code/api'));
    renderBoth();
    await waitFor(() => expect(api.search).toHaveBeenLastCalledWith('sync', 20, undefined, '/code/api'));
  });

  it('says when the server cannot be reached', async () => {
    const { ApiError } = await import('../../../lib/api.js');
    vi.mocked(api.search).mockRejectedValue(new ApiError(0, 'Failed to fetch: /search'));
    renderBoth();
    const input = screen.getByLabelText('Search memories');
    fireEvent.change(input, { target: { value: 'sync' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Search failed. Is the Engram server running?');
  });
});

it('gives up only the column when the panel of the links cannot be fetched', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const p = payload();
  useMapStore.setState({ payload: p, model: buildModel(p), regionId: null, lens: 'meaning' });
  useDays.setState({ span: null });
  useRouteStore.setState({ route: { name: 'map', sub: null, params: { view: 'links' } } });
  render(
    <>
      <p>The map</p>
      <MapSheet {...props} />
    </>
  );
  expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong');
  expect(screen.getByText('The map')).toBeInTheDocument();
  useRouteStore.setState({ route: { name: 'map', sub: null, params: {} } });
});
