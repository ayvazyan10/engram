import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { api, ApiError, type CodeAreaDetail } from '../../../lib/api.js';
import { parseHash, useRouteStore } from '../../../shell/routeStore.js';
import { useToasts } from '../../../shell/Toasts.js';
import { useMemoryStore } from '../../../store/memoryStore.js';
import { useNeuralStore } from '../../../store/neuralStore.js';
import CodeView from '../CodeView.js';
import CodeBar from '../CodeBar.js';
import { useCodeStore } from '../codeStore.js';
import { AREA, FILE, MERGED, OVERVIEW, PATH, PROJECT, SYMBOL } from './fixtures.js';

vi.mock('../../../lib/api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/api.js')>();
  return {
    ...real,
    api: {
      codeProjects: vi.fn(),
      codeOverview: vi.fn(),
      changeCodeAreas: vi.fn(),
      codeArea: vi.fn(),
      codeFile: vi.fn(),
      codeSymbol: vi.fn(),
      codeSearch: vi.fn(),
    },
  };
});

function go(hash: string) {
  window.history.replaceState(null, '', hash);
  act(() => useRouteStore.setState({ route: parseHash(hash) }));
}

function inspector() {
  return screen.getByRole('complementary', { name: 'Selected area' });
}

beforeEach(() => {
  useCodeStore.setState({ projects: null, projectsError: null, ns: null, overview: null, overviewError: null });
  useMemoryStore.setState({ projectFilter: undefined });
  useNeuralStore.setState({ selectedNeuronId: null });
  useToasts.setState({ toast: null, visible: false, queued: null });
  for (const fn of Object.values(api)) vi.mocked(fn).mockReset();
  vi.mocked(api.codeProjects).mockResolvedValue({ projects: [PROJECT] });
  vi.mocked(api.codeOverview).mockResolvedValue(OVERVIEW);
  vi.mocked(api.codeArea).mockResolvedValue(AREA);
  vi.mocked(api.codeFile).mockResolvedValue(FILE);
  vi.mocked(api.codeSymbol).mockResolvedValue(SYMBOL);
  go('#/code');
});

describe('Code states', () => {
  it('tells the user to index a repository when there is no code map', async () => {
    vi.mocked(api.codeProjects).mockResolvedValue({ projects: [] });
    render(<CodeView />);
    expect(await screen.findByText('No code map yet')).toBeInTheDocument();
    expect(screen.getByText('engram map index')).toBeInTheDocument();
    expect(api.codeOverview).not.toHaveBeenCalled();
  });

  it('says the project has no code map yet when the server has none for it', async () => {
    vi.mocked(api.codeOverview).mockRejectedValue(new ApiError(404, 'not_indexed'));
    render(<CodeView />);
    expect(await screen.findByText('app has no code map yet')).toBeInTheDocument();
  });

  it('says a failed load, and loads again on Try again', async () => {
    vi.mocked(api.codeProjects).mockRejectedValueOnce(new Error('Engram is down'));
    render(<CodeView />);
    expect(await screen.findByText('Engram is down')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Code' })).toBeInTheDocument();
  });

  it('says a failed overview and asks again', async () => {
    vi.mocked(api.codeOverview).mockRejectedValueOnce(new ApiError(500, 'API 500'));
    render(<CodeView />);
    expect(await screen.findByText('Could not load the overview')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Code' })).toBeInTheDocument();
  });
});

describe('Code overview', () => {
  it('lists areas by layer and opens on the suggested merge', async () => {
    render(<CodeView />);
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Area', 'logic', 'ui', 'files', 'mem']);
    expect(within(table).getByRole('button', { name: /^dev-chat\s*, probably one feature with dev-agent/ })).toHaveAttribute('aria-current', 'true');
    expect(within(inspector()).getByText('Probably one feature with dev-agent')).toBeInTheDocument();
    expect(within(inspector()).getByText('dev-chat calls into dev-agent 40 times.')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Imports between areas' })).toHaveTextContent('1 cycle');
  });

  it('selects an area from the table, the matrix and the keyboard, and opens it with Enter', async () => {
    render(<CodeView />);
    const table = await screen.findByRole('table');
    fireEvent.click(within(table).getByRole('button', { name: /^facebook/ }));
    expect(within(inspector()).getByRole('heading', { level: 2 })).toHaveTextContent('facebook');
    fireEvent.keyDown(window, { key: 'j' });
    expect(within(inspector()).getByRole('heading', { level: 2 })).toHaveTextContent('dev-chat');
    fireEvent.click(within(screen.getByRole('region', { name: 'Imports between areas' })).getByRole('button', { name: 'dev-agent' }));
    expect(within(inspector()).getByRole('heading', { level: 2 })).toHaveTextContent('dev-agent');
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(useRouteStore.getState().route.params).toEqual({ area: 'dev-agent' });
  });

  it('leaves Enter to the focused button, except on the row already selected (D-14)', async () => {
    render(<CodeView />);
    const table = await screen.findByRole('table');
    const more = within(inspector()).getAllByRole('button')[0]!;
    fireEvent.keyDown(more, { key: 'Enter' });
    expect(useRouteStore.getState().route.params).toEqual({});
    const row = within(table).getByRole('button', { name: /^facebook/ });
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(useRouteStore.getState().route.params).toEqual({});
    fireEvent.click(row);
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(useRouteStore.getState().route.params).toEqual({ area: 'facebook' });
  });

  it('leaves the letter after g to the jump: g m does not merge (D-15)', async () => {
    render(<CodeView />);
    await screen.findByRole('table');
    fireEvent.keyDown(window, { key: 'g' });
    fireEvent.keyDown(window, { key: 'm' });
    expect(api.changeCodeAreas).not.toHaveBeenCalled();
  });

  it('merges a suggested pair, says so, and keeps the merged area selected', async () => {
    vi.mocked(api.changeCodeAreas).mockResolvedValue(MERGED);
    render(<CodeView />);
    await screen.findByRole('table');
    fireEvent.click(within(inspector()).getByRole('button', { name: /Merge into dev-chat/ }));
    await waitFor(() => expect(useToasts.getState().toast?.message).toBe('Merged dev-agent into dev-chat'));
    expect(api.changeCodeAreas).toHaveBeenCalledWith('/r/app', { action: 'merge', a: 'dev-chat', b: 'dev-agent' });
    expect(within(inspector()).getByText('merged')).toBeInTheDocument();
    expect(within(inspector()).getByText('dev-chat + dev-agent')).toBeInTheDocument();
  });

  it('keeps a pair apart with x, and says when a change fails', async () => {
    vi.mocked(api.changeCodeAreas).mockRejectedValue(new Error('rate limited'));
    render(<CodeView />);
    await screen.findByRole('table');
    fireEvent.keyDown(window, { key: 'x' });
    await waitFor(() => expect(useToasts.getState().toast?.message).toBe('Could not change the area: rate limited'));
    expect(api.changeCodeAreas).toHaveBeenCalledWith('/r/app', { action: 'keep_apart', a: 'dev-chat', b: 'dev-agent' });
  });

  it('renames an area from its inspector', async () => {
    vi.mocked(api.changeCodeAreas).mockResolvedValue(OVERVIEW);
    render(<CodeView />);
    await screen.findByRole('table');
    fireEvent.keyDown(window, { key: 'r' });
    const field = within(inspector()).getByLabelText('Area name');
    fireEvent.change(field, { target: { value: 'Dev chat' } });
    fireEvent.click(within(inspector()).getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(api.changeCodeAreas).toHaveBeenCalledWith('/r/app', { action: 'rename', a: 'dev-chat', name: 'Dev chat' }));
    expect(useToasts.getState().toast?.message).toBe('Renamed to Dev chat');
  });

  it('marks the areas a search found, steps the rest back, and opens the best match on Enter', async () => {
    vi.mocked(api.codeSearch).mockResolvedValue({ hits: [{ name: 'setApprovalMode', kind: 'symbol', path: PATH, line: 438, area: 'dev-agent' }], suggestions: [] });
    render(<CodeView />);
    const table = await screen.findByRole('table');
    const field = screen.getByRole('searchbox', { name: 'Search code' });
    fireEvent.change(field, { target: { value: 'setApprovalMode' } });
    expect(await screen.findByText('Best match')).toBeInTheDocument();
    expect(api.codeSearch).toHaveBeenCalledWith('/r/app', 'setApprovalMode');
    expect(within(table).getByText('dev-agent', { selector: 'mark' })).toBeInTheDocument();
    expect(within(table).getByRole('button', { name: /^facebook/ }).closest('tr')).toHaveAttribute('data-dim', 'true');
    expect(screen.getByText('1 match in 1 area. Areas without one step back.')).toBeInTheDocument();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(useRouteStore.getState().route.params).toEqual({ file: PATH, sym: 'setApprovalMode' });
  });

  it('opens a found file as a file and a found folder as its area', async () => {
    vi.mocked(api.codeSearch).mockResolvedValue({
      hits: [
        { name: 'http.ts', kind: 'file', path: 'lib/dev-agent/http.ts', line: null, area: 'dev-agent' },
        { name: 'dev-agent', kind: 'module', path: 'lib/dev-agent', line: null, area: 'dev-agent' },
      ],
      suggestions: [],
    });
    render(<CodeView />);
    await screen.findByRole('table');
    const field = screen.getByRole('searchbox', { name: 'Search code' });
    fireEvent.change(field, { target: { value: 'http.ts' } });
    expect(await screen.findByRole('link', { name: /^Open file/ })).toHaveAttribute('href', '#/code?file=lib%2Fdev-agent%2Fhttp.ts');
    expect(screen.getByText('file in lib/dev-agent/http.ts')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /module, lib\/dev-agent/ })).toHaveAttribute('href', '#/code?area=dev-agent');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(useRouteStore.getState().route.params).toEqual({ file: 'lib/dev-agent/http.ts' });
  });

  it('offers near names on a miss, and Escape clears the search', async () => {
    vi.mocked(api.codeSearch).mockResolvedValue({
      hits: [],
      suggestions: [{ name: 'serve', kind: 'symbol', path: 'lib/dev-agent/http.ts', line: 215, area: 'dev-agent' }],
    });
    render(<CodeView />);
    await screen.findByRole('table');
    const field = screen.getByRole('searchbox', { name: 'Search code' });
    fireEvent.change(field, { target: { value: 'createDevAgentServer' } });
    expect(await screen.findByText('Nothing named createDevAgentServer')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /serve/ })).toHaveAttribute('href', '#/code?file=lib%2Fdev-agent%2Fhttp.ts&sym=serve');
    expect(screen.getByRole('link', { name: 'Ask what my AI knows about it' })).toHaveAttribute('href', '#/recall?q=createDevAgentServer');
    fireEvent.keyDown(field, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('Nothing named createDevAgentServer')).not.toBeInTheDocument());
  });

  it('says when the search fails', async () => {
    vi.mocked(api.codeSearch).mockRejectedValue(new Error('timed out'));
    render(<CodeView />);
    await screen.findByRole('table');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search code' }), { target: { value: 'serve' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Search failed: timed out');
  });
});

describe('Code area', () => {
  it('shows the folders, the biggest folder’s files by symbols, and the chosen file', async () => {
    go('#/code?area=dev-agent');
    render(<CodeView />);
    expect(await screen.findByRole('heading', { level: 1, name: 'dev-agent' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /lib\/dev-agent\s*2/ })).toHaveAttribute('aria-current', 'true');
    const rows = within(screen.getByRole('region', { name: 'lib/dev-agent' })).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.querySelector('th')?.textContent)).toEqual(['conversations.ts', 'http.ts']);
    const summary = screen.getByRole('complementary', { name: 'Selected file' });
    expect(within(summary).getByRole('heading', { level: 2 })).toHaveTextContent('conversations.ts');
    expect(await within(summary).findByText('HttpError')).toBeInTheDocument();
    expect(within(summary).getByRole('button', { name: /Engine parity/ })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'j' });
    expect(within(summary).getByRole('heading', { level: 2 })).toHaveTextContent('http.ts');
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(useRouteStore.getState().route.params).toEqual({ file: 'lib/dev-agent/http.ts' });
  });

  it('opens another folder', async () => {
    go('#/code?area=dev-agent');
    render(<CodeView />);
    fireEvent.click(await screen.findByRole('button', { name: /lib\/dev-agent\/engines/ }));
    expect(screen.getByRole('region', { name: 'lib/dev-agent/engines' })).toHaveTextContent('codex.ts');
  });

  it('says an area that is not there, and a failed one', async () => {
    vi.mocked(api.codeArea).mockRejectedValueOnce(new ApiError(404, 'not_found')).mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(AREA);
    go('#/code?area=gone');
    const { unmount } = render(<CodeView />);
    expect(await screen.findByText('No such area')).toBeInTheDocument();
    unmount();
    go('#/code?area=dev-agent');
    render(<CodeView />);
    expect(await screen.findByText('Could not load this area')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'dev-agent' })).toBeInTheDocument();
  });

  it('undoes a merge from the area', async () => {
    vi.mocked(api.codeArea).mockResolvedValue({ ...AREA, area: MERGED.areas[1]! });
    vi.mocked(api.changeCodeAreas).mockResolvedValue(OVERVIEW);
    go('#/code?area=dev-chat');
    render(<CodeView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(api.changeCodeAreas).toHaveBeenCalledWith('/r/app', { action: 'unmerge', a: 'dev-chat' }));
    expect(useToasts.getState().toast?.message).toBe('Merge undone');
  });

  it('undoes a merge from the overview without touching the rest of the area (APPS-15)', async () => {
    vi.mocked(api.codeOverview).mockResolvedValue(MERGED);
    vi.mocked(api.changeCodeAreas).mockResolvedValue(OVERVIEW);
    render(<CodeView />);
    fireEvent.click(within(await screen.findByRole('table')).getByRole('button', { name: /^dev-chat/ }));
    fireEvent.click(within(inspector()).getByRole('button', { name: 'Undo merge' }));
    await waitFor(() => expect(api.changeCodeAreas).toHaveBeenCalledWith('/r/app', { action: 'unmerge', a: 'dev-chat' }));
    await waitFor(() => expect(useToasts.getState().toast?.message).toBe('Merge undone'));
  });
});

describe('Code file', () => {
  it('says that callers were left out instead of "nothing calls it" (B2-13)', async () => {
    vi.mocked(api.codeSymbol).mockResolvedValueOnce({ ...SYMBOL, callers: [], impact: [], unassigned: 2 });
    go(`#/code?file=${encodeURIComponent(PATH)}&sym=HttpError`);
    render(<CodeView />);
    expect(await screen.findByText(/^2 callers of HttpError cannot be matched to one definition/)).toBeInTheDocument();
    expect(screen.getByText('2 possible callers')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing in the map calls/)).not.toBeInTheDocument();
  });

  it('shows the outline, who calls the symbol and what a change reaches', async () => {
    go(`#/code?file=${encodeURIComponent(PATH)}&sym=HttpError`);
    render(<CodeView />);
    expect(await screen.findByRole('heading', { level: 1, name: 'conversations.ts' })).toBeInTheDocument();
    expect(await screen.findByText('Who calls it')).toBeInTheDocument();
    expect(api.codeSymbol).toHaveBeenCalledWith('/r/app', PATH, 'HttpError', undefined);
    const callers = screen.getAllByRole('link', { name: /learn|serve/ }).filter((a) => a.closest('.cd-callers'));
    expect(callers.map((a) => a.textContent)).toEqual(['1learnsame file0.9, same file', '2servelib/dev-agent/http.ts0.5, unique name']);
    expect(screen.getByText('one step away,', { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /HttpError/ })).toHaveAttribute('aria-current', 'true');
    const why = screen.getByRole('complementary', { name: 'Why it is like this' });
    expect(within(why).getByText(/No memory names/)).toHaveTextContent('Below are the ones about the rest of this file.');
  });

  it('lists memories on other symbols of the file, and selects their symbol', async () => {
    go(`#/code?file=${encodeURIComponent(PATH)}&sym=HttpError`);
    render(<CodeView />);
    await screen.findByText('Who calls it');
    const why = screen.getByRole('complementary', { name: 'Why it is like this' });
    const counts = within(why).getAllByRole('definition').map((d) => d.textContent);
    expect(counts).toEqual(['0', '1', '0', '1']);
    const elsewhere = within(why).getByRole('heading', { name: /Elsewhere in this file/ }).parentElement!;
    expect(within(elsewhere).getByRole('button', { name: /Engine parity/ })).toBeInTheDocument();
    const whole = within(why).getByRole('heading', { name: /Whole file/ }).parentElement!;
    expect(within(whole).getByRole('button', { name: /Dev chat voice/ })).toBeInTheDocument();
    expect(within(whole).queryByRole('button', { name: /Engine parity/ })).not.toBeInTheDocument();

    fireEvent.click(within(elsewhere).getByRole('button', { name: 'on learn' }));
    expect(useRouteStore.getState().route.params.sym).toBe('learn');
    const on = await within(why).findByRole('heading', { name: /On learn/ });
    expect(within(on.parentElement!).getByRole('button', { name: /Engine parity/ })).toBeInTheDocument();
    expect(within(why).queryByRole('heading', { name: /Elsewhere in this file/ })).not.toBeInTheDocument();
    expect(within(why).getAllByRole('definition').map((d) => d.textContent)).toEqual(['1', '0', '0', '1']);
  });

  it('settles a repeated symbol name by the cited line, for the group and for the click', async () => {
    const twice = {
      ...FILE,
      outline: [
        { name: 'HttpError', symbolKind: 'class', startLine: 71, endLine: 74, children: [{ name: 'constructor', symbolKind: 'method', startLine: 73, endLine: 73 }] },
        { name: 'Conversations', symbolKind: 'class', startLine: 121, endLine: 1591, children: [{ name: 'constructor', symbolKind: 'method', startLine: 140, endLine: 150 }] },
      ],
      memories: [
        { id: 'c1', type: 'episodic', content: 'The conversations constructor wires the engines', createdAt: '2026-12-14T00:00:00.000Z', inferred: true, symbols: ['constructor'], lines: [{ path: PATH, line: 130, now: 145 }] },
      ],
    };
    vi.mocked(api.codeFile).mockResolvedValue(twice);
    vi.mocked(api.codeSymbol).mockResolvedValue({ ...SYMBOL, symbol: { name: 'constructor', path: PATH, symbolKind: 'method', startLine: 73, endLine: 73 }, memories: [] });
    go(`#/code?file=${encodeURIComponent(PATH)}&sym=constructor`);
    render(<CodeView />);
    await screen.findByText('Who calls it');
    const why = screen.getByRole('complementary', { name: 'Why it is like this' });
    const rows = screen.getAllByRole('button', { name: /^m\s*constructor/ });
    expect(rows.map((r) => r.getAttribute('aria-current'))).toEqual(['true', null]);
    expect(within(why).getByRole('heading', { name: /On constructor/ })).toHaveTextContent('0');
    const elsewhere = within(why).getByRole('heading', { name: /Elsewhere in this file/ }).parentElement!;

    fireEvent.click(within(elsewhere).getByRole('button', { name: 'on constructor' }));
    expect(useRouteStore.getState().route.params.sym).toBe('constructor');
    expect(screen.getAllByRole('button', { name: /^m\s*constructor/ }).map((r) => r.getAttribute('aria-current'))).toEqual([null, 'true']);
    const on = within(why).getByRole('heading', { name: /On constructor/ }).parentElement!;
    expect(within(on).getByRole('button', { name: /conversations constructor/ })).toBeInTheDocument();
    // Callers and reach belong to the picked definition, not to the first one of that name.
    await waitFor(() => expect(api.codeSymbol).toHaveBeenLastCalledWith('/r/app', PATH, 'constructor', 140));
    expect(within(why).queryByRole('heading', { name: /Elsewhere in this file/ })).not.toBeInTheDocument();
  });

  it('starts on the first class or function, and moves with j and k', async () => {
    go(`#/code?file=${encodeURIComponent(PATH)}`);
    render(<CodeView />);
    await screen.findByText('Who calls it');
    expect(api.codeSymbol).toHaveBeenCalledWith('/r/app', PATH, 'HttpError', undefined);
    fireEvent.keyDown(window, { key: 'j' });
    expect(useRouteStore.getState().route.params.sym).toBe('status');
    fireEvent.keyDown(window, { key: 'k' });
    expect(useRouteStore.getState().route.params.sym).toBe('HttpError');
  });

  it('jumps to a memory’s cited lines and says which moved or went', async () => {
    go(`#/code?file=${encodeURIComponent(PATH)}&sym=HttpError`);
    render(<CodeView />);
    await screen.findByText('Who calls it');
    const why = screen.getByRole('complementary', { name: 'Why it is like this' });
    fireEvent.click(within(why).getByRole('button', { name: 'cites 217–254, 1 gone' }));
    expect(screen.getByText(/Cited by memory e9d36c4f/)).toBeInTheDocument();
    expect(screen.getByText('unchanged, in learn')).toBeInTheDocument();
    expect(screen.getByText('gone since the memory was written')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^m\s*learn/ })).toHaveAttribute('data-cited', 'true');
  });

  it('opens a memory from the list', async () => {
    go(`#/code?file=${encodeURIComponent(PATH)}&sym=HttpError`);
    render(<CodeView />);
    await screen.findByText('Who calls it');
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Why it is like this' })).getByRole('button', { name: /Dev chat voice/ }));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('a9438d07-1');
  });

  it('filters the outline with Jump to symbol', async () => {
    go(`#/code?file=${encodeURIComponent(PATH)}&sym=HttpError`);
    render(<CodeView />);
    await screen.findByText('Who calls it');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Jump to symbol' }), { target: { value: 'zzz' } });
    expect(screen.getByText('No symbol matches “zzz”.')).toBeInTheDocument();
  });

  it('says a file that is not in the map, and a symbol that will not load', async () => {
    vi.mocked(api.codeFile).mockRejectedValueOnce(new ApiError(404, 'not_found'));
    go('#/code?file=gone.ts');
    const { unmount } = render(<CodeView />);
    expect(await screen.findByText('No such file in the code map')).toBeInTheDocument();
    unmount();
    vi.mocked(api.codeSymbol).mockRejectedValueOnce(new Error('boom'));
    go(`#/code?file=${encodeURIComponent(PATH)}&sym=HttpError`);
    render(<CodeView />);
    expect(await screen.findByText('Could not load HttpError: boom')).toBeInTheDocument();
  });
});

describe('Code descriptions', () => {
  const AREA_DOES = 'Dev chat sessions, tools, permissions and page guides.';
  const FOLDER_DOES = 'Sessions, tools and permissions for Dev chat.';
  const FILE_DOES = 'Owns the index, event logs, live sessions and turn scheduling.';

  it('says what an area does under its name in the inspector, and nothing for an area without one', async () => {
    vi.mocked(api.codeOverview).mockResolvedValue({
      ...OVERVIEW,
      areas: OVERVIEW.areas.map((a) => (a.id === 'dev-chat' ? { ...a, description: AREA_DOES } : a)),
    });
    render(<CodeView />);
    const table = await screen.findByRole('table');
    const does = within(inspector()).getByText(AREA_DOES);
    expect(does).toHaveAttribute('title', AREA_DOES);
    fireEvent.click(within(table).getByRole('button', { name: /^facebook/ }));
    expect(within(inspector()).queryByText(AREA_DOES)).not.toBeInTheDocument();
    expect(inspector().querySelector('.cd-desc')).toBeNull();
  });

  it('says what the area, its folder and its files do in the area view', async () => {
    const [folder, engines] = AREA.folders as [CodeAreaDetail['folders'][number], CodeAreaDetail['folders'][number]];
    vi.mocked(api.codeArea).mockResolvedValue({
      area: { ...AREA.area, description: AREA_DOES },
      folders: [{ ...folder, description: FOLDER_DOES, files: folder.files.map((f) => (f.name === 'conversations.ts' ? { ...f, description: FILE_DOES } : f)) }, engines],
    });
    go('#/code?area=dev-agent');
    render(<CodeView />);
    await screen.findByRole('heading', { level: 1, name: 'dev-agent' });
    expect(screen.getByText(AREA_DOES)).toHaveAttribute('title', AREA_DOES);
    const sheet = screen.getByRole('region', { name: 'lib/dev-agent' });
    expect(within(sheet).getByText(FOLDER_DOES)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /lib\/dev-agent\s*2/ })).toHaveAttribute('title', FOLDER_DOES);
    const row = within(sheet).getByText(FILE_DOES);
    expect(row).toHaveAttribute('title', FILE_DOES);
    expect(row.closest('tr')).toHaveTextContent('conversations.ts');
    const summary = screen.getByRole('complementary', { name: 'Selected file' });
    expect(within(summary).getByText(FILE_DOES)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /lib\/dev-agent\/engines/ }));
    expect(screen.getByRole('region', { name: 'lib/dev-agent/engines' }).querySelector('.cd-desc, .cd-row-desc')).toBeNull();
  });

  it('says what the file does under its name, and nothing when no doc line describes it', async () => {
    vi.mocked(api.codeFile).mockResolvedValueOnce({ ...FILE, file: { ...FILE.file, description: FILE_DOES } });
    go(`#/code?file=${encodeURIComponent(PATH)}&sym=HttpError`);
    const { container, unmount } = render(<CodeView />);
    await screen.findByRole('heading', { level: 1, name: 'conversations.ts' });
    const does = screen.getByText(FILE_DOES);
    expect(does).toHaveClass('cd-file-desc');
    expect(does).toHaveAttribute('title', FILE_DOES);
    unmount();

    render(<CodeView />);
    await screen.findByRole('heading', { level: 1, name: 'conversations.ts' });
    expect(container.ownerDocument.querySelector('.cd-file-desc')).toBeNull();
  });
});

describe('CodeBar', () => {
  it('names the project and its size, and a pick sets the Atlas scope', async () => {
    const other = { ...PROJECT, ns: '/r/other', name: 'other', files: 3 };
    useCodeStore.setState({ projects: [PROJECT, other] });
    render(<CodeBar />);
    expect(screen.getByText('memories linked', { exact: false })).toHaveTextContent('30 files 340 symbols 5 memories linked');
    fireEvent.click(screen.getByRole('button', { name: 'Code of app' }));
    fireEvent.click(screen.getByRole('button', { name: /other/ }));
    expect(useMemoryStore.getState().projectFilter).toBe('/r/other');
    expect(await screen.findByRole('button', { name: 'Code of other' })).toBeInTheDocument();
  });

  it.each(['file=' + PATH, 'area=dev-agent'])('goes to the overview of another project picked on %s (APPS-14)', async (param) => {
    vi.mocked(api.codeProjects).mockResolvedValue({ projects: [PROJECT, { ...PROJECT, ns: '/r/other', name: 'other' }] });
    go('#/code?' + param);
    render(<><CodeBar /><CodeView /></>);
    await screen.findByRole('link', { name: /Code/ });
    expect(useRouteStore.getState().route.params).not.toEqual({});
    fireEvent.click(screen.getByRole('button', { name: 'Code of app' }));
    fireEvent.click(screen.getByRole('button', { name: /other/ }));
    await waitFor(() => expect(useRouteStore.getState().route).toEqual({ name: 'code', sub: null, params: {} }));
    expect(await screen.findByRole('button', { name: 'Code of other' })).toBeInTheDocument();
  });

  it('shows a single project as a fact, and nothing before the list arrives', () => {
    const { container, rerender } = render(<CodeBar />);
    expect(container).toBeEmptyDOMElement();
    act(() => useCodeStore.setState({ projects: [PROJECT] }));
    rerender(<CodeBar />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText('app')).toBeInTheDocument();
  });
});
