import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../../../lib/api.js';
import { NOT_INDEXED, pickProject, useCodeStore } from '../codeStore.js';
import { MERGED, OVERVIEW, PROJECT } from './fixtures.js';

vi.mock('../../../lib/api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/api.js')>();
  return { ...real, api: { codeProjects: vi.fn(), codeOverview: vi.fn(), changeCodeAreas: vi.fn() } };
});

const OTHER = { ...PROJECT, ns: '/r/other', name: 'other' };

describe('pickProject', () => {
  it('follows the Atlas scope by path, then by folder name, else the first', () => {
    expect(pickProject(null, undefined)).toBeNull();
    expect(pickProject([], '/r/app')).toBeNull();
    expect(pickProject([PROJECT, OTHER], '/r/other')).toBe(OTHER);
    expect(pickProject([PROJECT, OTHER], '/home/me/other')).toBe(OTHER);
    expect(pickProject([PROJECT, OTHER], undefined)).toBe(PROJECT);
    expect(pickProject([PROJECT, OTHER], null)).toBe(PROJECT);
  });
});

describe('useCodeStore', () => {
  beforeEach(() => {
    useCodeStore.setState({ projects: null, projectsError: null, ns: null, overview: null, overviewError: null });
    vi.mocked(api.codeProjects).mockReset();
    vi.mocked(api.codeOverview).mockReset();
    vi.mocked(api.changeCodeAreas).mockReset();
  });

  it('loads the projects once, and again only on retry', async () => {
    vi.mocked(api.codeProjects).mockResolvedValue({ projects: [PROJECT] });
    await useCodeStore.getState().loadProjects();
    await useCodeStore.getState().loadProjects();
    expect(api.codeProjects).toHaveBeenCalledTimes(1);
    expect(useCodeStore.getState().projects).toEqual([PROJECT]);
    await useCodeStore.getState().loadProjects(true);
    expect(api.codeProjects).toHaveBeenCalledTimes(2);
  });

  it('asks again while no project has a code map', async () => {
    vi.mocked(api.codeProjects).mockResolvedValueOnce({ projects: [] }).mockResolvedValue({ projects: [PROJECT] });
    await useCodeStore.getState().loadProjects();
    await useCodeStore.getState().loadProjects();
    expect(useCodeStore.getState().projects).toEqual([PROJECT]);
  });

  it('keeps the reason a project list failed', async () => {
    vi.mocked(api.codeProjects).mockRejectedValue(new Error('down'));
    await useCodeStore.getState().loadProjects();
    expect(useCodeStore.getState().projectsError).toBe('down');
  });

  it('tells a project with no code map from a failure', async () => {
    vi.mocked(api.codeOverview).mockRejectedValueOnce(new ApiError(404, 'not_indexed'));
    await useCodeStore.getState().loadOverview('/r/app');
    expect(useCodeStore.getState().overviewError).toBe(NOT_INDEXED);

    vi.mocked(api.codeOverview).mockRejectedValueOnce(new ApiError(500, 'API 500'));
    await useCodeStore.getState().loadOverview('/r/app', true);
    expect(useCodeStore.getState().overviewError).toBe('API 500');

    vi.mocked(api.codeOverview).mockResolvedValueOnce(OVERVIEW);
    await useCodeStore.getState().loadOverview('/r/app', true);
    expect(useCodeStore.getState().overview).toBe(OVERVIEW);
    expect(useCodeStore.getState().overviewError).toBeNull();
  });

  it('drops an overview that arrives for a project no longer shown', async () => {
    let resolve: (o: typeof OVERVIEW) => void = () => {};
    vi.mocked(api.codeOverview).mockReturnValueOnce(new Promise((r) => (resolve = r))).mockResolvedValueOnce(MERGED);
    const first = useCodeStore.getState().loadOverview('/r/app');
    await useCodeStore.getState().loadOverview('/r/other');
    resolve(OVERVIEW);
    await first;
    expect(useCodeStore.getState().ns).toBe('/r/other');
    expect(useCodeStore.getState().overview).toBe(MERGED);
  });

  it('replaces the overview with the answer to an area change', async () => {
    vi.mocked(api.codeOverview).mockResolvedValue(OVERVIEW);
    vi.mocked(api.changeCodeAreas).mockResolvedValue(MERGED);
    await useCodeStore.getState().loadOverview('/r/app');
    await useCodeStore.getState().changeAreas('/r/app', { action: 'merge', a: 'dev-chat', b: 'dev-agent' });
    expect(api.changeCodeAreas).toHaveBeenCalledWith('/r/app', { action: 'merge', a: 'dev-chat', b: 'dev-agent' });
    expect(useCodeStore.getState().overview).toBe(MERGED);
  });
});
