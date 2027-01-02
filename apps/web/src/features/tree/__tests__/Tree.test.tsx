import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import Tree from '../Tree.js';
import { useRouteStore } from '../../../shell/routeStore.js';
import { useMemoryStore } from '../../../store/memoryStore.js';
import { useMapStore } from '../../map/mapStore.js';
import { buildModel } from '../../map/lib/model.js';
import { payload } from '../../map/__tests__/payload.js';
import { useReviewStore } from '../../review/queues.js';
import { useCodeStore } from '../../code/codeStore.js';
import { PROJECT } from '../../code/__tests__/fixtures.js';
import { refreshServerStats, resetServerStats } from '../../../lib/serverStats.js';
import { api } from '../../../lib/api.js';

vi.mock('../../../lib/api.js', () => ({ api: { stats: vi.fn(), codeProjects: vi.fn() }, ApiError: class ApiError extends Error {} }));

const at = (hash: string) => act(() => useRouteStore.getState().navigate(hash));
const section = (name: RegExp) => within(screen.getByRole('region', { name }));
const onDone = vi.fn();
const onCommands = vi.fn();
const show = () => render(<Tree onCommands={onCommands} onDone={onDone} />);

beforeEach(async () => {
  at('#/');
  onDone.mockReset();
  onCommands.mockReset();
  resetServerStats();
  vi.mocked(api.stats).mockResolvedValue({
    total: 1005, byType: {}, bySource: {},
    byNamespace: [{ namespace: null, count: 5 }, ...Array.from({ length: 7 }, (_, i) => ({ namespace: `/code/app-${i}`, count: 100 - i }))],
  });
  await refreshServerStats();
  useMemoryStore.setState({ projectFilter: undefined });
  const p = payload();
  useMapStore.setState({ status: 'ready', payload: p, model: buildModel(p), regionId: null, names: {} });
  useReviewStore.setState({ scope: undefined, summary: { contradictions: 2, duplicates: 1563, fading: 0, secrets: 1, fingerprint: 'f' } });
  useCodeStore.setState({ projects: null, projectsError: null });
  vi.mocked(api.codeProjects).mockResolvedValue({ projects: [PROJECT] });
});

describe('Tree: Memory', () => {
  it('leads to each queue with what waits in it', () => {
    show();
    const links = section(/Waiting for you/).getAllByRole('link');
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['Contradictions2', '#/review/contradictions'],
      ['Possible secrets1', '#/review/secrets'],
      ['Near-duplicates1,563', '#/review/duplicates'],
      ['Fading but important0', '#/review/fading'],
    ]);
    at('#/review/secrets');
    expect(links[1]).toHaveAttribute('aria-current', 'page');
  });

  it('says so when nothing waits, and keeps the way to Review without counts while there are none', () => {
    useReviewStore.setState({ summary: { contradictions: 0, duplicates: 0, fading: 0, secrets: 0, fingerprint: 'f' } });
    show();
    expect(screen.getByText('Nothing waits.')).toBeInTheDocument();
    act(() => useReviewStore.setState({ summary: null }));
    expect(screen.queryByText('Nothing waits.')).not.toBeInTheDocument();
    expect(section(/Waiting for you/).getAllByRole('link').map((l) => l.textContent)).toEqual(['Contradictions', 'Possible secrets', 'Near-duplicates', 'Fading but important']);
  });

  it('picks a project, opens the rest of a long list, and goes to the map from a screen without projects', () => {
    show();
    const projects = section(/Projects/);
    expect(projects.getByRole('button', { name: /All memories/, pressed: true })).toHaveTextContent('1,005');
    expect(projects.queryByRole('button', { name: /app-6/ })).not.toBeInTheDocument();
    fireEvent.click(projects.getByRole('button', { name: '2 more' }));
    fireEvent.click(projects.getByRole('button', { name: /app-6/ }));
    expect(useMemoryStore.getState().projectFilter).toBe('/code/app-6');
    expect(onDone).toHaveBeenCalled();
    at('#/timeline');
    fireEvent.click(projects.getByRole('button', { name: /app-1/ }));
    expect(useRouteStore.getState().route.name).toBe('timeline');
    at('#/settings');
    fireEvent.click(projects.getByRole('button', { name: /All memories/ }));
    expect(useMemoryStore.getState().projectFilter).toBeUndefined();
    expect(useRouteStore.getState().route.name).toBe('map');
  });

  it('opens a region on the map under the reader’s own name for it, and closes it again', () => {
    useMapStore.setState({ names: { r1: 'Deployments' } });
    at('#/timeline');
    show();
    const regions = section(/Regions/);
    expect(regions.getAllByRole('button').map((b) => b.textContent)).toEqual(['Release · npm+2', 'Deployments']);
    fireEvent.click(regions.getByRole('button', { name: /Deployments/ }));
    expect(useMapStore.getState()).toMatchObject({ regionId: 'r1', panel: 'regions' });
    expect(useRouteStore.getState().route.name).toBe('map');
    fireEvent.click(regions.getByRole('button', { name: /Deployments/, pressed: true }));
    expect(useMapStore.getState().regionId).toBeNull();
  });
});

describe('Tree: the other tabs', () => {
  it('turns to Code and Reflections with the screen, and by hand without leaving it', async () => {
    show();
    expect(screen.getByRole('tab', { name: 'Memory' })).toHaveAttribute('aria-selected', 'true');
    at('#/code');
    expect(screen.getByRole('tab', { name: 'Code' })).toHaveAttribute('aria-selected', 'true');
    const project = await screen.findByRole('link', { name: new RegExp(PROJECT.name) });
    expect(project).toHaveAttribute('aria-current', 'page');
    fireEvent.click(project);
    expect(useMemoryStore.getState().projectFilter).toBe(PROJECT.ns);

    fireEvent.keyDown(screen.getByRole('tab', { name: 'Code' }), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Reflections' })).toHaveFocus();
    expect(useRouteStore.getState().route.name).toBe('code');
    at('#/insights/reflections');
    expect(section(/concluded/).getByRole('link', { name: 'Reflections' })).toHaveAttribute('aria-current', 'page');
    expect(section(/concluded/).getByRole('link', { name: 'Numbers' })).toHaveAttribute('href', '#/insights');
  });

  it('says why the code maps did not load', async () => {
    vi.mocked(api.codeProjects).mockRejectedValue(new Error('offline'));
    show();
    fireEvent.click(screen.getByRole('tab', { name: 'Code' }));
    expect(await screen.findByText('Could not load the code maps: offline')).toBeInTheDocument();
  });

  it('holds the commands, and the Timeline at every width', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Commands and keys' }));
    expect(onCommands).toHaveBeenCalled();
    expect(onDone).toHaveBeenCalled();
    const timeline = screen.getByRole('link', { name: 'Timeline' });
    expect(timeline).toHaveAttribute('href', '#/timeline');
    // What stands in it is hidden on a wide screen (tree.css).
    expect(timeline.closest('.tr-phone')).toBeNull();
  });
});
