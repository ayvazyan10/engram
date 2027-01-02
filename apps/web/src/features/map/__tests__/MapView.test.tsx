import { useImperativeHandle } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useRouteStore } from '../../../shell/routeStore.js';
import MapView from '../MapView.js';
import { GalaxyLegend } from '../MapControls.js';
import MapSheet from '../../list/MapSheet.js';
import Days from '../../days/Days.js';
import { useMapStore } from '../mapStore.js';
import { buildModel } from '../lib/model.js';
import { useMemoryStore, type MemoryRecord } from '../../../store/memoryStore.js';
import { useNeuralStore } from '../../../store/neuralStore.js';
import { resetServerStats } from '../../../lib/serverStats.js';
import { resetPolicyCache } from '../../memory/MemorySheet.js';
import { api } from '../../../lib/api.js';
import { useDays } from '../../days/daysStore.js';
import { forgetAnswer, useRecall } from '../../recall/recallStore.js';
import { NOW, node, payload } from './payload.js';

/** The canvas is drawing only (and jsdom cannot draw): a stand-in records
 *  what MapView hands it and answers its camera calls. */
vi.mock('../views/SkyView.js', () => ({ default: () => <div>Sky scene</div> }));
vi.mock('../views/LandscapeView.js', () => ({ default: () => <div>Landscape scene</div> }));
const camera = { zoomBy: vi.fn(), fit: vi.fn(), reveal: vi.fn(), showRegion: vi.fn() };
let drawn: Record<string, unknown> = {};
vi.mock('../MapCanvas.js', () => ({
  default: (props: Record<string, unknown> & { ref?: unknown }) => {
    drawn = props;
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useImperativeHandle(props.ref as never, () => camera);
    return <canvas data-testid="canvas" />;
  },
}));
vi.mock('../../../lib/api.js', () => ({
  api: {
    getMap: vi.fn(),
    getGraphEdges: vi.fn(),
    getGraph: vi.fn().mockRejectedValue(new Error('not stubbed')),
    getDecayPolicy: vi.fn(),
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

const area = { left: 0, top: 0, right: 1000, bottom: 800 };

/** The map with what the window puts beside it: they share its state. */
function View() {
  return (
    <>
      <MapView area={area} />
      <MapSheet loading={false} error={null} onRetry={vi.fn()} onLoadMore={vi.fn()} loadingMore={false} onRegion={useMapStore.getState().setRegion} />
      <Days />
    </>
  );
}

function ready(p = payload()) {
  useMapStore.setState({ status: 'ready', error: null, payload: p, model: buildModel(p), scopeKey: '*' });
}

function record(id: string): MemoryRecord {
  return { id, type: 'semantic', content: `Memory ${id}`, summary: null, importance: 0.5, source: null, concept: null, tags: '[]', createdAt: '2026-10-18T00:00:00.000Z' };
}

const map = () => screen.getByRole('application');
const live = () => document.querySelector('[aria-live="polite"].at-sr')!;

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  // The fixture's dates are relative to NOW; the Time lens counts from the clock.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.history.replaceState(null, '', '#/');
  useRouteStore.setState({ route: { name: 'map', sub: null, params: {} } });
  drawn = {};
  Object.values(camera).forEach((f) => f.mockReset());
  resetServerStats();
  resetPolicyCache();
  vi.mocked(api.stats).mockReset().mockResolvedValue({ total: 5, byType: {}, bySource: {} });
  vi.mocked(api.getDecayPolicy).mockReset().mockResolvedValue({ halfLifeDays: 7, archiveThreshold: 0.05 });
  vi.mocked(api.getGraphEdges).mockReset();
  vi.mocked(api.getMap).mockReset();
  useNeuralStore.setState({ selectedNeuronId: null });
  useMemoryStore.setState({ records: [], searchQuery: '', searchScope: undefined, searchResults: [], weakerResults: [], projectFilter: undefined, hiddenIds: new Set() });
  useMapStore.setState({
    status: 'loading',
    error: null,
    payload: null,
    model: null,
    scopeKey: null,
    arrivals: new Map(),
    faults: null,
    faultError: null,
    lens: 'meaning',
    cutDays: 30,
    regionId: null,
    panel: 'recent',
    focusId: null,
    hoverId: null,
    names: {},
  });
});

describe('MapView before the map can be drawn', () => {
  it('says the map is being charted while the server computes it', () => {
    useMapStore.setState({ status: 'pending' });
    render(<View />);
    expect(screen.getByText(/The map is being charted/)).toBeInTheDocument();
    expect(screen.queryByRole('application')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Lens' })).not.toBeInTheDocument();
  });

  it('says why it failed, and charts again on Try again', async () => {
    useMapStore.setState({ status: 'error', error: 'offline', scopeKey: '*' });
    vi.mocked(api.getMap).mockResolvedValue(payload());
    render(<View />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not chart the map: offline');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole('application')).toBeInTheDocument());
  });

  it('invites the first memory on an empty store', () => {
    ready(payload({ nodes: [], regions: [] }));
    render(<View />);
    expect(screen.getByText(/Nothing charted yet/)).toBeInTheDocument();
  });
});

describe('MapView', () => {
  it('names the map for a screen reader and draws the store with the server’s threshold', async () => {
    ready();
    render(<View />);
    expect(map()).toHaveAccessibleName('Memory map, 5 memories in 2 regions');
    expect(map()).toHaveAccessibleDescription(/Arrow keys move between memories/);
    await waitFor(() => expect(drawn.threshold).toBe(0.05));
    expect(screen.getByRole('button', { name: /Sync · encryption/ })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText(/two axes keep 31%/)).toBeInTheDocument();
  });

  it('switches lenses: Faults loads its lines and says how many, Time shows the scrubber', async () => {
    ready();
    vi.mocked(api.getGraphEdges).mockResolvedValue({
      total: 1, stored: 1, matching: 1, returned: 1, truncated: false, minStrength: 0, limit: 1,
      edges: [{ id: 'f', sourceId: 'c', targetId: 'd', relationship: 'contradicts', strength: 0.9 }],
    });
    render(<View />);
    const lenses = screen.getByRole('group', { name: 'Lens' });
    fireEvent.click(within(lenses).getByRole('button', { name: 'Faults' }));
    expect(within(lenses).getByRole('button', { name: 'Faults' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(screen.getByText(/1 fault line on the map/)).toBeInTheDocument());
    expect(drawn.faults).toEqual([[2, 3]]);

    fireEvent.click(within(lenses).getByRole('button', { name: 'Time' }));
    const slider = screen.getByRole('slider', { name: 'Show memories up to this many days old' });
    expect(slider).toHaveValue('30');
    expect(screen.getByText(/from the last/)).toHaveTextContent('4 memories from the last 30 days');
    fireEvent.change(slider, { target: { value: '200' } });
    expect(useMapStore.getState().cutDays).toBe(90);
  });

  it('drops a pin for every search result on the map, weaker ones hollow, and the list holds the same', () => {
    ready();
    useMemoryStore.setState({ searchQuery: 'sync', searchResults: [record('a'), record('off-map')], weakerResults: [record('d')] });
    render(<View />);
    expect(drawn.pins).toEqual(['a', 'd']);
    expect([...(drawn.weak as Set<string>)]).toEqual(['d']);
    const list = screen.getByRole('region', { name: 'Search results' });
    expect(within(list).getAllByRole('button', { name: /Memory (a|off-map|d)/ })).toHaveLength(3);
  });

  it('opens a memory picked on the map, and brings one opened elsewhere into view', () => {
    ready();
    render(<View />);
    act(() => (drawn.onPick as (id: string | null) => void)('d'));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('d');
    expect(camera.reveal).toHaveBeenLastCalledWith(3);
    act(() => (drawn.onPick as (id: string | null) => void)(null));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('d');
  });

  it('shows a summary of the memory under the pointer and marks it in the list', () => {
    ready();
    render(<View />);
    act(() => (drawn.onHover as (id: string, at: [number, number]) => void)('d', [100, 100]));
    expect(screen.getByText('Release by pushing a tag')).toBeInTheDocument();
    expect(useMapStore.getState().hoverId).toBe('d');
    act(() => (drawn.onHover as (id: null, at: null) => void)(null, null));
    expect(screen.queryByText('Release by pushing a tag')).not.toBeInTheDocument();
  });

  it('moves its region labels where the canvas drew them, hiding the ones off the map', () => {
    ready();
    render(<View />);
    act(() => (drawn.onFrame as (v: { k: number; x: number; y: number }) => void)({ k: 0.6, x: 0, y: 0 }));
    const left = screen.getByRole('button', { name: /Sync · encryption/ });
    expect(left.style.visibility).toBe('');
    expect(left.style.transform).toMatch(/^translate\(\d+px, \d+px\) translate\(-50%, -50%\)$/);
    act(() => (drawn.onFrame as (v: { k: number; x: number; y: number }) => void)({ k: 0.6, x: -2000, y: 0 }));
    expect(left.style.visibility).toBe('hidden');
  });

  it('flies to a region from its label, and back out from it', () => {
    ready();
    render(<View />);
    fireEvent.click(screen.getByRole('button', { name: /Release · npm/ }));
    expect(camera.showRegion).toHaveBeenCalledWith('r2');
    expect(useMapStore.getState()).toMatchObject({ regionId: 'r2', panel: 'regions' });
    expect(screen.getByRole('heading', { name: 'Release · npm' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Release · npm/, pressed: true }));
    expect(camera.fit).toHaveBeenCalled();
    expect(useMapStore.getState().regionId).toBeNull();
  });

  it('announces a memory that arrives while the map is open', () => {
    ready();
    render(<View />);
    const grown = payload();
    grown.nodes.push(node('new', { label: 'Fresh from the socket' }));
    act(() => useMapStore.setState({ payload: grown, model: buildModel(grown), arrivals: new Map([['new', 1]]) }));
    expect(live()).toHaveTextContent('New memory on the map. Semantic, Sync · encryption: Fresh from the socket');
    expect(drawn.arrivals).toEqual(new Map([['new', 1]]));
  });
});

describe('MapView keyboard', () => {
  it('starts on the memory nearest the middle, steps with the arrows and says where it is', () => {
    ready();
    render(<View />);
    fireEvent.keyDown(map(), { key: 'ArrowRight' });
    const first = useMapStore.getState().focusId!;
    expect(first).not.toBeNull();
    expect(live().textContent).toMatch(/: /);
    act(() => useMapStore.setState({ focusId: 'a' }));
    fireEvent.keyDown(map(), { key: 'ArrowRight' });
    expect(useMapStore.getState().focusId).toBe('d');
    expect(live()).toHaveTextContent('Procedural, Release · npm: Release by pushing a tag. 1 contradiction.');
    expect(camera.reveal).toHaveBeenLastCalledWith(3);
    fireEvent.keyDown(map(), { key: 'ArrowRight' });
    fireEvent.keyDown(map(), { key: 'ArrowRight' });
    expect(live()).toHaveTextContent('No memory further that way.');
  });

  it('starts on the open memory when there is one, and opens the focused one with Enter', () => {
    ready();
    useNeuralStore.setState({ selectedNeuronId: 'c' });
    render(<View />);
    fireEvent.keyDown(map(), { key: 'ArrowDown' });
    expect(useMapStore.getState().focusId).toBe('c');
    fireEvent.keyDown(map(), { key: 'ArrowRight' });
    fireEvent.keyDown(map(), { key: 'Enter' });
    expect(useNeuralStore.getState().selectedNeuronId).toBe(useMapStore.getState().focusId);
  });

  it('zooms with + and -, fits with 0, and leaves modified keys alone', () => {
    ready();
    render(<View />);
    fireEvent.keyDown(map(), { key: '+' });
    fireEvent.keyDown(map(), { key: '-' });
    fireEvent.keyDown(map(), { key: '0' });
    fireEvent.keyDown(map(), { key: 'ArrowRight', ctrlKey: true });
    expect(camera.zoomBy.mock.calls).toEqual([[1.5], [1 / 1.5]]);
    expect(camera.fit).toHaveBeenCalledTimes(1);
    expect(useMapStore.getState().focusId).toBeNull();
  });

  it('steps through the regions with R and leaves them with Escape', () => {
    ready();
    render(<View />);
    fireEvent.keyDown(map(), { key: 'r' });
    expect(useMapStore.getState().regionId).toBe('r1');
    expect(live()).toHaveTextContent('Sync · encryption, 3 memories. Region 1 of 2.');
    fireEvent.keyDown(map(), { key: 'R' });
    expect(live()).toHaveTextContent('Release · npm, 2 memories. Region 2 of 2.');
    fireEvent.keyDown(map(), { key: 'r' });
    expect(useMapStore.getState().regionId).toBe('r1');
    fireEvent.keyDown(map(), { key: 'Escape' });
    expect(useMapStore.getState().regionId).toBeNull();
    expect(live()).toHaveTextContent('All regions.');
  });

  it('does not step onto what the Time lens has faded', () => {
    ready();
    useMapStore.setState({ lens: 'time', cutDays: 30, focusId: 'a' });
    render(<View />);
    fireEvent.keyDown(map(), { key: 'ArrowDown' });
    expect(useMapStore.getState().focusId).not.toBe('c');
  });
});

describe('the Links view', () => {
  const edges = [
    { id: '1', sourceId: 'a', targetId: 'b', relationship: 'relates_to', strength: 0.9 },
    { id: '2', sourceId: 'b', targetId: 'd', relationship: 'relates_to', strength: 0.8 },
  ];
  beforeEach(() => {
    useMapStore.setState({ edges: null, road: null, path: null, titles: new Map() });
    vi.mocked(api.getGraphEdges).mockResolvedValue({ total: 2, stored: 2, matching: 2, returned: 2, truncated: false, minStrength: 0, limit: 2, edges });
    useRouteStore.setState({ route: { name: 'map', sub: null, params: { view: 'links' } } });
  });

  it('loads the links when it opens, and gives a chosen road up on Escape and for a memory', async () => {
    ready();
    render(<View />);
    await waitFor(() => expect(useMapStore.getState().edges).toHaveLength(2));
    expect(api.getGraphEdges).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/the links need 3D drawing/)).toBeInTheDocument();
    act(() => useMapStore.getState().setRoad('r1 r2'));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(useMapStore.getState().road).toBeNull();
    act(() => useMapStore.getState().setRoad('r1 r2'));
    act(() => useNeuralStore.getState().selectNeuron('a'));
    expect(useMapStore.getState().road).toBeNull();
  });

  it('marks the days of the open memory and of its links, and of a way', async () => {
    ready();
    useNeuralStore.setState({ selectedNeuronId: 'b' });
    const { unmount } = render(<View />);
    const marked = () => [...useDays.getState().marked.values()].reduce((a, b) => a + b, 0);
    await waitFor(() => expect(marked()).toBe(3));
    expect(useDays.getState().chosen.size).toBe(1);
    act(() => {
      useNeuralStore.getState().selectNeuron(null);
      useMapStore.getState().setPath({ from: 'c', to: 'd' });
    });
    // Nothing joins the two: only their own days are left.
    expect(marked()).toBe(2);
    expect(useDays.getState().chosen.size).toBe(2);
    expect(document.querySelectorAll('.dy-bars [data-mark="own"]')).toHaveLength(1);
    expect(screen.getByText('Blue: this way, 1 earlier')).toBeInTheDocument();
    unmount();
    expect(marked()).toBe(0);
  });
});

describe('the galaxy', () => {
  const view = (name?: string) => act(() => useRouteStore.setState({ route: { name: 'map', sub: null, params: name ? { view: name } : {} } }));
  beforeEach(() => {
    useMapStore.setState({ edges: null, road: null, path: null, titles: new Map() });
    vi.mocked(api.getGraphEdges).mockResolvedValue({ total: 1, stored: 1, matching: 1, returned: 1, truncated: true, minStrength: 0, limit: 1, edges: [{ id: '1', sourceId: 'a', targetId: 'b', relationship: 'relates_to', strength: 0.9 }] });
  });

  it('is what the map opens on: it loads the links, and keeps a way but no road when it is turned to', async () => {
    ready();
    render(<View />);
    await waitFor(() => expect(useMapStore.getState().edges).toHaveLength(1));
    act(() => useMapStore.getState().setPath({ from: 'a', to: 'b' }));
    expect(await screen.findByRole('region', { name: 'Way between two memories' }, { timeout: 5000 })).toBeInTheDocument();
    view('links');
    expect(useMapStore.getState().path).toEqual({ from: 'a', to: 'b' });
    act(() => useMapStore.getState().setRoad('r1 r2'));
    view();
    expect(useMapStore.getState().road).toBeNull();
    expect(screen.queryByRole('region', { name: 'Roads between regions' })).not.toBeInTheDocument();
    act(() => useMapStore.getState().setPath({ from: 'a', to: 'b' }));
    view('relief');
    expect(useMapStore.getState().path).toBeNull();
  });

  it('explains itself when asked, says what is lit, and when links are missing', () => {
    const { rerender } = render(<GalaxyLegend asked={null} faults={null} truncated unlinked={null} />);
    expect(screen.getByText('How to read it').closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText('Larger, more important')).toBeInTheDocument();
    expect(screen.getByText(/Only the strongest links were returned/)).toBeInTheDocument();
    rerender(<GalaxyLegend asked={null} faults={null} truncated={false} unlinked="offline" />);
    expect(screen.getByText(/The links could not be loaded: offline/)).toBeInTheDocument();
    rerender(<GalaxyLegend asked="memory" faults={null} truncated={false} unlinked={null} />);
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Linked directly', 'One step further']);
    rerender(<GalaxyLegend asked={null} faults="2 fault lines on the map." truncated={false} unlinked={null} />);
    expect(screen.getByText('2 fault lines on the map.')).toBeInTheDocument();
  });
});

describe('an answer on the map', () => {
  beforeEach(() => {
    useRouteStore.setState({ route: { name: 'recall', sub: null, params: { q: 'releases' } } });
    useRecall.setState({ marks: { ids: ['d', 'a', 'b'], cut: 2 } });
  });
  afterEach(() => forgetAnswer());

  it('takes the place of the lenses, and a click on one of its memories says why it is there before it opens', () => {
    ready();
    useMapStore.setState({ lens: 'faults', faults: [] });
    render(<MapView area={area} />);
    expect(screen.queryByRole('group', { name: 'Lens' })).not.toBeInTheDocument();
    expect(drawn.lens).toMatchObject({ lens: 'meaning', hits: new Set(['d', 'a', 'b']) });
    act(() => (drawn.onPick as (id: string) => void)('d'));
    expect(useMapStore.getState().focusId).toBe('d');
    expect(useNeuralStore.getState().selectedNeuronId).toBeNull();
    fireEvent.keyDown(map(), { key: 'Enter' });
    expect(useNeuralStore.getState().selectedNeuronId).toBe('d');
  });

  it('is left for a view that cannot show it, and kept on the flat map', () => {
    ready();
    render(<MapView area={area} />);
    fireEvent.click(screen.getByText('More views'));
    fireEvent.click(screen.getByRole('button', { name: 'Flat map' }));
    expect(window.location.hash).toBe('#/recall?q=releases&view=flat');
    fireEvent.click(screen.getByRole('button', { name: 'Sky' }));
    expect(window.location.hash).toBe('#/?view=sky');
  });
});

describe('the lenses', () => {
  it('bring forward what is new, used or fading, and say how many are new and used', () => {
    ready();
    render(<View />);
    const lenses = within(screen.getByRole('group', { name: 'Lens' }));
    expect(lenses.getAllByRole('button').map((b) => b.textContent)).toEqual(['All', 'New4', 'Used0', 'Fading', 'Faults', 'Time']);
    fireEvent.keyDown(map(), { key: 'n' });
    expect(lenses.getByRole('button', { name: /^New/ })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(map(), { key: 'n' });
    expect(useMapStore.getState().lens).toBe('meaning');
  });
});

describe('view switcher', () => {
  it('pushes the view route, preserves the memory param, and lists every view', async () => {
    ready();
    useRouteStore.setState({ route: { name: 'map', sub: null, params: { m: 'a' } } });
    render(<View />);
    const views = within(screen.getByRole('group', { name: 'View' }));
    expect(views.getAllByRole('button').map((b) => b.textContent)).toEqual(['Flat map', 'Sky', 'Landscape', 'River', 'Pulse']);
    fireEvent.click(views.getByRole('button', { name: 'Sky' }));
    expect(await screen.findByText('Sky scene')).toBeInTheDocument();
    expect(window.location.hash).toBe('#/?m=a&view=sky');
    expect(views.getByRole('button', { name: 'Sky' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('group', { name: 'Lens' })).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Legend' })).not.toBeInTheDocument();
    expect(document.querySelector('.mp-field')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Zoom' })).not.toBeInTheDocument();
    fireEvent.click(views.getByRole('button', { name: 'Flat map' }));
    expect(window.location.hash).toBe('#/?m=a&view=flat');
    expect(screen.getByRole('group', { name: 'Lens' })).toBeInTheDocument();
    expect(screen.queryByText(/This is the flat map/)).not.toBeInTheDocument();
  });
  it('loads a direct landscape link and follows history hash changes', async () => {
    ready();
    useMapStore.setState({ lens: 'time' });
    window.history.replaceState(null, '', '#/?view=landscape');
    useRouteStore.setState({ route: { name: 'map', sub: null, params: { view: 'landscape' } } });
    render(<View />);
    expect(await screen.findByText('Landscape scene')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Lens' })).not.toBeInTheDocument();
    act(() => {
      window.history.replaceState(null, '', '#/?view=sky');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByText('Sky scene')).toBeInTheDocument();
    act(() => {
      window.history.replaceState(null, '', '#/');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.getByRole('group', { name: 'Lens' })).toBeInTheDocument();
  });
  it('shows a renamed region by its new name in the other views, and keeps the automatic one to ask with (APPS-13)', async () => {
    vi.mocked(api.getGraphEdges).mockResolvedValue({ total: 0, stored: 0, matching: 0, returned: 0, truncated: false, minStrength: 0, limit: 100, edges: [] });
    // The views load on demand, which takes a busy CI runner more than the default second.
    ready();
    useMapStore.setState({ names: { r1: 'Deployments' } });
    useRouteStore.setState({ route: { name: 'map', sub: null, params: { view: 'river' } } });
    render(<View />);
    const regions = within(await screen.findByLabelText('Follow a region', {}, { timeout: 5000 }));
    expect(regions.getAllByRole('button').map((b) => b.textContent)).toEqual(['Deployments', 'release · npm']);
    fireEvent.click(screen.getByRole('button', { name: 'Pulse' }));
    const suggested = within(await screen.findByLabelText('Suggested questions', {}, { timeout: 5000 }));
    expect(suggested.getAllByRole('button').map((b) => b.textContent)).toEqual(['place · r1', 'place · r2']);
  });
  it('falls back to the default side for an unknown view, and says when it cannot be drawn', () => {
    ready();
    useRouteStore.setState({ route: { name: 'map', sub: null, params: { view: 'crystal' } } });
    render(<View />);
    expect(screen.getByRole('application')).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'View' })).queryByRole('button', { pressed: true })).not.toBeInTheDocument();
    // jsdom has no WebGL, as a browser without 3D drawing has none.
    expect(screen.getByText(/the galaxy needs 3D drawing/)).toHaveAttribute('role', 'status');
  });
});
