import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type EdgeSummary } from '../../../lib/api.js';
import { parseHash, useRouteStore } from '../../../shell/routeStore.js';
import { useMemoryStore } from '../../../store/memoryStore.js';
import { useNeuralStore } from '../../../store/neuralStore.js';
import MapSheet from '../../list/MapSheet.js';
import { useDays } from '../../days/daysStore.js';
import LinksPanel, { LinkedWith } from '../LinksPanel.js';
import { buildModel } from '../lib/model.js';
import { loadTitles, useMapStore } from '../mapStore.js';
import { payload } from './payload.js';

vi.mock('../../../lib/api.js', () => ({ api: { getGraphEdges: vi.fn(), getGraph: vi.fn(), stats: vi.fn().mockResolvedValue({ total: 5, byType: {}, bySource: {} }) }, ApiError: class extends Error {} }));

const edge = (sourceId: string, targetId: string, strength: number, relationship = 'relates_to'): EdgeSummary['edges'][number] => ({ id: sourceId + targetId, sourceId, targetId, strength, relationship });
/** a and b in the first region, d and e in the second; c is linked to nothing. */
const EDGES = [edge('a', 'b', 0.95), edge('b', 'd', 0.82), edge('d', 'e', 0.5), edge('a', 'd', 0.6, 'contradicts')];

const column = () => render(<LinksPanel />);

beforeEach(() => {
  const p = payload();
  useRouteStore.setState({ route: parseHash('#/?view=links') });
  useMemoryStore.setState({ searchQuery: '' });
  useDays.setState({ span: null });
  useNeuralStore.setState({ selectedNeuronId: null });
  useMapStore.setState({ status: 'ready', payload: p, model: buildModel(p), edges: EDGES, faultError: null, faultsTruncated: false, road: null, path: null, regionId: null, lens: 'meaning', names: {}, titles: new Map(), hoverId: null, overRoad: null });
});

describe('the right column of the Links view', () => {
  it('is the usual list in every other view, and when a search, a region, a lens or picked days have the answer', async () => {
    useRouteStore.setState({ route: parseHash('#/') });
    render(<MapSheet loading={false} error={null} onRetry={vi.fn()} onLoadMore={vi.fn()} loadingMore={false} onRegion={vi.fn()} />);
    const usual = screen.getByRole('region', { name: 'Recent memories' });
    expect(usual).not.toHaveAttribute('inert');
    act(() => useRouteStore.setState({ route: parseHash('#/?view=links') }));
    expect(await screen.findByRole('heading', { name: 'Roads between regions' })).toBeInTheDocument();
    expect(usual).toHaveAttribute('inert');
    const roads = () => screen.queryByRole('heading', { name: 'Roads between regions' });
    act(() => useMapStore.getState().setRegion('r1'));
    expect(roads()).not.toBeInTheDocument();
    expect(usual).not.toHaveAttribute('inert');
    act(() => useMapStore.setState({ regionId: null, lens: 'new', panel: 'recent' }));
    expect(roads()).not.toBeInTheDocument();
    act(() => useMapStore.setState({ lens: 'meaning' }));
    expect(await screen.findByRole('heading', { name: 'Roads between regions' })).toBeInTheDocument();
    act(() => useDays.setState({ span: { from: 0, to: 1 } }));
    expect(roads()).not.toBeInTheDocument();
  });

  it('lists the roads, points at one on the map, and opens it with its links', async () => {
    column();
    const road = await screen.findByRole('button', { name: /Sync · encryption Release · npm 2/ });
    expect(screen.getByText('4 links in all, 2 of them between two regions.')).toBeInTheDocument();
    fireEvent.pointerEnter(road);
    expect(useMapStore.getState().overRoad).toBe('r1 r2');
    fireEvent.click(road);
    expect(screen.getByText('2 links, the closest first')).toBeInTheDocument();
    expect(screen.getByText('In contradiction')).toHaveAttribute('data-clash');
    expect(screen.getByText('Very close')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close the road' }));
    expect(screen.getByRole('heading', { name: 'Roads between regions' })).toBeInTheDocument();
  });

  it('tells the way between two memories step by step, and opens one of them', async () => {
    useMapStore.getState().setPath({ from: 'b', to: 'e' });
    column();
    expect(await screen.findByRole('heading', { name: 'A way of 3 memories' })).toBeInTheDocument();
    expect(screen.getByText('Very close')).toBeInTheDocument();
    const steps = screen.getAllByRole('button').filter((b) => b.dataset.id);
    expect(steps.map((b) => b.dataset.id)).toEqual(['b', 'd', 'e']);
    fireEvent.pointerOver(steps[1]!);
    expect(useMapStore.getState().hoverId).toBe('d');
    fireEvent.click(steps[1]!);
    expect(useNeuralStore.getState().selectedNeuronId).toBe('d');
    fireEvent.click(screen.getByRole('button', { name: 'Clear the way' }));
    expect(useMapStore.getState().path).toBeNull();
  });

  it('says when no links join the two', async () => {
    useMapStore.getState().setPath({ from: 'a', to: 'c' });
    column();
    expect(await screen.findByRole('heading', { name: 'No way' })).toBeInTheDocument();
  });

  it('says that the links are coming, that they are cut, or why they did not come, and asks again', async () => {
    useMapStore.setState({ edges: null });
    column();
    expect(await screen.findByText('Loading the links…')).toHaveAttribute('role', 'status');
    act(() => useMapStore.setState({ faultError: 'offline' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the links: offline');
    vi.mocked(api.getGraphEdges).mockResolvedValue({ total: 9, stored: 9, matching: 9, returned: 4, truncated: true, minStrength: 0, limit: 4, edges: EDGES });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText(/Only the strongest links were returned/)).toBeInTheDocument());
  });
});

describe('what an open memory is linked with', () => {
  it('lists the nearest first, with the words for it and how many are one step further; a contradiction has a section of its own', () => {
    render(<LinkedWith id="b" />);
    expect(screen.getByRole('heading')).toHaveTextContent('Linked with 2one step further 1 more');
    const rows = screen.getAllByRole('button');
    expect(rows.map((r) => r.dataset.id)).toEqual(['a', 'd']);
    expect(rows[0]).toHaveTextContent(/Almost the same, 18 Oct/);
    expect(rows[1]).toHaveTextContent('Very close, Release · npm');
  });

  it('promises the way to a second memory only while nothing else is asked', () => {
    render(<LinkedWith id="b" />);
    const hint = () => screen.queryByText(/Pick a second memory/);
    expect(hint()).toBeInTheDocument();
    act(() => useMemoryStore.setState({ searchQuery: 'sync' }));
    expect(hint()).not.toBeInTheDocument();
    act(() => useMemoryStore.setState({ searchQuery: '' }));
    act(() => useDays.setState({ span: { from: 0, to: 1 } }));
    expect(hint()).not.toBeInTheDocument();
  });

  it('says so when it is linked to nothing', () => {
    render(<LinkedWith id="c" />);
    expect(screen.getByText(/Not linked to any other/)).toBeInTheDocument();
  });

  it('tells memories with one label apart by their first words, and by their day until those are known', async () => {
    const p = payload();
    for (const node of p.nodes) node.label = 'Trend analysis';
    useMapStore.setState({ payload: p, model: buildModel(p) });
    const { container } = render(<LinkedWith id="e" />);
    expect(within(container).getByRole('button')).toHaveTextContent(/^Trend analysis, 18 Oct \d\d:\d\d/);
    vi.mocked(api.getGraph).mockResolvedValue({ node: null, connections: [], neighbors: [{ id: 'd', type: 'episodic', content: '# Trend analysis\nReleases got faster in May.', concept: 'Trend analysis', source: 'reflection' }] });
    await act(() => loadTitles('e'));
    expect(within(container).getByRole('button')).toHaveTextContent(/^Releases got faster in May/);
  });
});
