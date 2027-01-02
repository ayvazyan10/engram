import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Welcome, { CLIENTS, ConnectClients } from '../Welcome.js';
import { api } from '../../../lib/api.js';
import { refreshServerStats, resetServerStats } from '../../../lib/serverStats.js';
import { useMemoryStore, type MemoryRecord } from '../../../store/memoryStore.js';
import { useNeuralStore } from '../../../store/neuralStore.js';

vi.mock('../../../lib/api.js', () => ({
  api: { stats: vi.fn(), listMemories: vi.fn() },
}));

function record(id: string, content = `memory ${id}`): MemoryRecord {
  return {
    id,
    type: 'procedural',
    content,
    summary: null,
    importance: 0.5,
    source: 'claude-code',
    concept: null,
    tags: '[]',
    createdAt: '2026-10-19T12:00:00.000Z',
  };
}

const writeText = vi.fn();

beforeEach(() => {
  resetServerStats();
  vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {} });
  vi.mocked(api.listMemories).mockReset().mockResolvedValue({ count: 0, memories: [] });
  useMemoryStore.setState({ records: [], projectFilter: undefined });
  useNeuralStore.setState({ selectedNeuronId: null });
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

describe('ConnectClients', () => {
  it('offers the Claude Code plugin or engram setup, one at a time, and says never both', () => {
    render(<ConnectClients />);
    expect(screen.getByRole('tab', { name: 'Claude Code' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/never both/)).toHaveTextContent(
      'Use the plugin or engram setup, never both: with both, Engram is connected twice and every session is stored twice.'
    );
    expect(screen.getByRole('radio', { name: 'Plugin (recommended)' })).toBeChecked();
    expect(screen.getByText(/\/plugin marketplace add ayvazyan10\/engram/)).toHaveTextContent('/plugin install engram@engram');
    expect(screen.queryByText(/cli setup/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'engram setup' }));
    expect(screen.getByText('npx -y @engram-ai-memory/cli setup --npx --source claude-code')).toBeInTheDocument();
    expect(screen.queryByText(/\/plugin install/)).not.toBeInTheDocument();
  });

  it('has a config for each of the five clients, each naming itself as the source', () => {
    expect(CLIENTS.map((c) => c.name)).toEqual(['Claude Code', 'Claude Desktop', 'Cursor', 'VS Code', 'Codex CLI']);
    render(<ConnectClients />);
    for (const [name, source] of [
      ['Claude Desktop', 'claude-desktop'],
      ['Cursor', 'cursor'],
      ['VS Code', 'vscode'],
      ['Codex CLI', 'codex'],
    ] as const) {
      fireEvent.click(screen.getByRole('tab', { name }));
      expect(screen.getByRole('tabpanel')).toHaveTextContent(source);
      expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    }
    expect(screen.getByRole('tabpanel')).toHaveTextContent('[mcp_servers.engram]');
  });

  it('names the database this server uses, and its address when the file may be out of reach (APPS-23)', async () => {
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {}, dbPath: '/data/engram.db' });
    render(<ConnectClients />);
    expect(await screen.findByText(/This server keeps its memories in/)).toHaveTextContent(
      'This server keeps its memories in /data/engram.db: your AI needs that path in ENGRAM_DB_PATH or, when it cannot open the file (a server in Docker), the address http://localhost:3000/mcp instead.'
    );
    for (const name of ['Claude Desktop', 'Cursor', 'VS Code', 'Codex CLI']) {
      fireEvent.click(screen.getByRole('tab', { name }));
      expect(screen.getByRole('tabpanel').querySelector('code')).toHaveTextContent(/ENGRAM_DB_PATH"?( =|:) "\/data\/engram\.db"/);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(writeText.mock.calls[0]![0]).toContain('"/data/engram.db"'));
  });

  it.each([
    ['~/.engram/engram.db', '~/.engram/engram.db', false],
    ['~\\.engram\\engram.db', '~/.engram/engram.db', false],
    ['~\\memory\\engram.db', '~/memory\\\\engram.db', true],
  ])('writes the path %s as a config can read it (APPS-23)', async (dbPath, written, said) => {
    vi.mocked(api.stats).mockResolvedValue({ total: 0, byType: {}, bySource: {}, dbPath });
    render(<ConnectClients />);
    await act(() => refreshServerStats());
    fireEvent.click(screen.getByRole('tab', { name: 'Cursor' }));
    expect(screen.getByRole('tabpanel').querySelector('code')!.textContent).toContain(`"ENGRAM_DB_PATH": "${written}"`);
    expect(screen.queryByText(/This server keeps its memories in/) !== null).toBe(said);
  });

  it('moves between clients with the arrow keys, Home and End', () => {
    render(<ConnectClients />);
    const first = screen.getByRole('tab', { name: 'Claude Code' });
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Claude Desktop' })).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Claude Desktop' }));
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(screen.getByRole('tab', { name: 'Codex CLI' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Claude Code' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(screen.getByRole('tab', { name: 'Claude Code' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(document.activeElement!, { key: 'x' });
  });

  it('copies the config shown, and says so when the browser blocks the clipboard', async () => {
    render(<ConnectClients />);
    fireEvent.click(screen.getByRole('tab', { name: 'Cursor' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(writeText.mock.calls[0]![0]).toContain('"ENGRAM_SOURCE": "cursor"');

    writeText.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(screen.getByRole('tab', { name: 'VS Code' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The browser blocked the clipboard');
  });
});

/** The census moves; Welcome asks the server for its newest memory again. */
async function census(total: number) {
  vi.mocked(api.stats).mockResolvedValue({ total, byType: {}, bySource: {} });
  await act(() => refreshServerStats());
}

/** Lets the first reads (census and newest memory) land. */
async function settle() {
  await waitFor(() => expect(api.listMemories).toHaveBeenCalled());
  await act(() => refreshServerStats());
  await act(async () => {});
}

describe('Welcome', () => {
  it('waits on an empty store, then shows the first memory as it arrives', async () => {
    const onDone = vi.fn();
    render(<Welcome loading={false} onRefresh={() => {}} onDone={onDone} />);
    await settle();
    expect(screen.getByRole('heading', { name: 'Nothing on the map yet' })).toBeInTheDocument();
    expect(screen.getByText(/Waiting for your first memory/)).toBeInTheDocument();

    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record('first', 'Prefer pnpm over npm')] });
    await census(1);
    expect(await screen.findByRole('heading', { name: 'Your first memory arrived' })).toBeInTheDocument();
    expect(api.listMemories).toHaveBeenLastCalledWith({ limit: 1 });
    fireEvent.click(screen.getByRole('button', { name: /Prefer pnpm over npm/ }));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('first');
    fireEvent.click(screen.getByRole('button', { name: 'Open the map' }));
    expect(onDone).toHaveBeenCalled();
  });

  it('on a store that has memories, waits for the next one, in any project', async () => {
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record('old')] });
    // The list is scoped to one project; the arrival is in another.
    useMemoryStore.setState({ records: [], projectFilter: '/code/api' });
    render(<Welcome loading={false} onRefresh={() => {}} onDone={() => {}} />);
    expect(await screen.findByRole('heading', { name: 'Connect your AI in 30 seconds' })).toBeInTheDocument();
    await settle();
    expect(screen.getByText(/Waiting for the next memory/)).toBeInTheDocument();

    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [{ ...record('new'), namespace: '/code/web' }] });
    await census(2);
    expect(await screen.findByRole('heading', { name: 'A new memory arrived' })).toBeInTheDocument();
  });

  it('does not take the next-newest for an arrival when the newest is archived', async () => {
    vi.mocked(api.listMemories).mockResolvedValue({ count: 1, memories: [record('newest')] });
    render(<Welcome loading={false} onRefresh={() => {}} onDone={() => {}} />);
    expect(await screen.findByRole('heading', { name: 'Connect your AI in 30 seconds' })).toBeInTheDocument();
    await settle();

    vi.mocked(api.listMemories).mockResolvedValue({
      count: 1,
      memories: [{ ...record('older'), createdAt: '2026-10-18T12:00:00.000Z' }],
    });
    await census(5);
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: 'A new memory arrived' })).not.toBeInTheDocument();
    expect(screen.getByText(/Waiting for the next memory/)).toBeInTheDocument();
  });

  it('reloads the list once when the census finds memories the empty list missed', async () => {
    const onRefresh = vi.fn();
    vi.mocked(api.stats).mockResolvedValue({ total: 1, byType: {}, bySource: {} });
    render(<Welcome loading={false} onRefresh={onRefresh} onDone={() => {}} />);
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));

    // Later growth is the shell's to notice, not this page's.
    await census(2);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
