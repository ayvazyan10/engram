import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import MemorySheet, { daysLeft, predictLoser, resetPolicyCache } from '../MemorySheet.js';
import { useMapStore } from '../../map/mapStore.js';
import { buildModel } from '../../map/lib/model.js';
import { node, payload } from '../../map/__tests__/payload.js';
import Toasts, { useToasts } from '../../../shell/Toasts.js';
import { useNeuralStore } from '../../../store/neuralStore.js';
import { useMemoryStore, type MemoryRecord } from '../../../store/memoryStore.js';
import { api } from '../../../lib/api.js';
import { flushDeferred, UNDO_MS } from '../deferredAction.js';

vi.mock('../../../lib/api.js', () => ({
  api: {
    getGraph: vi.fn(),
    getDecayPolicy: vi.fn(),
    deleteMemory: vi.fn(),
    resolveContradiction: vi.fn(),
    addTag: vi.fn(),
    removeTag: vi.fn(),
    updateMemory: vi.fn(),
    stats: vi.fn().mockResolvedValue({ total: 3, byType: {}, bySource: {} }),
  },
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
}));


function record(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: 'a',
    type: 'semantic',
    content: 'Sync encryption is optional and off by default in the cloud.',
    summary: null,
    importance: 0.75,
    source: 'claude-code',
    concept: 'sync encryption',
    tags: '["sync","cloud"]',
    createdAt: '2026-10-01T10:00:00.000Z',
    accessCount: 3,
    lastAccessedAt: '2026-10-10T10:00:00.000Z',
    ...overrides,
  };
}

const other = record({
  id: 'b',
  type: 'episodic',
  content: 'Sync encryption is on by default in the cloud.',
  importance: 0.5,
  createdAt: '2026-10-05T10:00:00.000Z',
});
const neighbour = record({ id: 'c', type: 'procedural', content: 'Rotate the sync key every quarter.' });

function graph(node: MemoryRecord = record()) {
  return {
    node,
    connections: [
      { id: 'e1', sourceId: 'a', targetId: 'b', relationship: 'contradicts', strength: 0.9 },
      { id: 'e2', sourceId: 'c', targetId: 'a', relationship: 'relates_to', strength: 0.7 },
    ],
    neighbors: [other, neighbour],
  };
}

function open(id = 'a') {
  act(() => useNeuralStore.getState().selectNeuron(id));
}

function renderSheet() {
  return render(
    <>
      <button type="button">opener</button>
      <MemorySheet />
      <Toasts />
    </>
  );
}

beforeEach(() => {
  resetPolicyCache();
  mapScore(0.2);
  useNeuralStore.setState({ selectedNeuronId: null });
  useMemoryStore.setState({ records: [record(), other, neighbour], searchResults: [], weakerResults: [], hiddenIds: new Set() });
  useToasts.setState({ toast: null, visible: false, queued: null });
  vi.mocked(api.getGraph).mockReset().mockResolvedValue(graph() as never);
  vi.mocked(api.getDecayPolicy).mockReset().mockResolvedValue({ halfLifeDays: 7, archiveThreshold: 0.05 });
  vi.mocked(api.deleteMemory).mockReset().mockResolvedValue(undefined);
  vi.mocked(api.resolveContradiction).mockReset().mockResolvedValue({ resolved: true, archivedId: 'b', keptId: 'a' });
  vi.mocked(api.updateMemory).mockReset();
  vi.mocked(api.addTag).mockReset();
  vi.mocked(api.removeTag).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  flushDeferred();
});

describe('daysLeft', () => {
  const policy = { halfLifeDays: 7, archiveThreshold: 0.05 };

  it('counts the halvings left before the archive threshold, negative once past it', () => {
    expect(daysLeft(0.2, policy)).toBeCloseTo(14, 5);
    expect(daysLeft(0.05, policy)).toBe(0);
    expect(daysLeft(0.025, policy)).toBeCloseTo(-7, 5);
    expect(daysLeft(0, policy)).toBe(-Infinity);
  });
});

/** The retention the sheet shows is the server's, read off the map payload. */
function mapScore(retention: number, protectedMemory = false) {
  const p = payload({ nodes: [node('a', { retention, protected: protectedMemory })] });
  useMapStore.setState({ payload: p, model: buildModel(p) });
}

describe('predictLoser', () => {
  const older = { id: 'old', createdAt: '2026-01-01T00:00:00Z', importance: 0.9 };
  const newer = { id: 'new', createdAt: '2026-02-01T00:00:00Z', importance: 0.4 };

  it('follows the server: newest keeps the newer, oldest the older, important the weightier', () => {
    expect(predictLoser(older, newer, 'keep_newest')).toBe('old');
    expect(predictLoser(newer, older, 'keep_oldest')).toBe('new');
    expect(predictLoser(newer, older, 'keep_important')).toBe('new');
    expect(predictLoser(older, newer, 'keep_both')).toBeNull();
  });

  it('takes the date from which a text holds, not the day it was stored (A2-06)', () => {
    const corrected = { ...older, contentUpdatedAt: '2026-03-01T00:00:00.000Z' };
    expect(predictLoser(corrected, newer, 'keep_newest')).toBe('new');
    expect(predictLoser(newer, corrected, 'keep_oldest')).toBe('old');
    const fromBackup = { ...newer, contentUpdatedAt: '2025-12-01T00:00:00.000Z' };
    expect(predictLoser(fromBackup, older, 'keep_newest')).toBe('new');
  });

  it('keeps the text stored last when both are from the same date, whichever is named first', () => {
    const said = { contentUpdatedAt: '2025-12-01T00:00:00.000Z' };
    const [first, last] = [{ ...older, ...said }, { ...newer, ...said }];
    expect([predictLoser(first, last, 'keep_newest'), predictLoser(last, first, 'keep_newest')]).toEqual(['old', 'old']);
    const twin = { ...older, id: 'twin' };
    expect([predictLoser(older, twin, 'keep_newest'), predictLoser(twin, older, 'keep_newest')]).toEqual(['old', 'old']);
  });

  it('keeps the source on an importance tie', () => {
    expect(predictLoser({ ...older, importance: 0.5 }, { ...newer, importance: 0.5 }, 'keep_important')).toBe('new');
  });
});

describe('MemorySheet: reading', () => {
  it('opens for the selected memory with its text, type, weight and facts', async () => {
    renderSheet();
    open();
    const sheet = await screen.findByRole('dialog', { name: /semantic memory/i });
    expect(within(sheet).getByText(/Sync encryption is optional/)).toBeInTheDocument();
    expect(within(sheet).getByRole('slider', { name: 'Importance' })).toHaveValue('75');
    expect(await within(sheet).findByRole('meter', { name: 'Retention' })).toBeInTheDocument();
    expect(within(sheet).getByRole('meter', { name: 'Retention' })).toHaveAttribute('aria-valuenow', '20');
    expect(within(sheet).getByText(/archive threshold in 14 days/)).toBeInTheDocument();
    expect(within(sheet).getByText(/^3 times, last/)).toBeInTheDocument();
    expect(within(sheet).getByRole('heading', { name: 'sync encryption' })).toBeInTheDocument();
  });

  it('says a protected memory is never archived, one below the threshold is next, and shows none off the map', async () => {
    mapScore(0.0001, true);
    renderSheet();
    open();
    const sheet = await screen.findByRole('dialog', { name: /semantic memory/i });
    expect(await within(sheet).findByText(/Protected: the decay sweep never archives it/)).toBeInTheDocument();
    act(() => mapScore(0.01));
    expect(within(sheet).getByText(/Below the 5% archive threshold/)).toBeInTheDocument();
    act(() => useMapStore.setState({ model: null }));
    expect(within(sheet).queryByRole('meter', { name: 'Retention' })).not.toBeInTheDocument();
  });

  it('lists its own links while the map has only the strongest ones', async () => {
    useMapStore.setState({ edges: [], faultsTruncated: true });
    renderSheet();
    open();
    const sheet = await screen.findByRole('dialog', { name: /semantic memory/i });
    expect(await within(sheet).findByText(/Connected to 1/)).toBeInTheDocument();
    expect(within(sheet).queryByText(/Not linked to any other/)).not.toBeInTheDocument();
    act(() => useMapStore.setState({ faultsTruncated: false }));
    expect(await within(sheet).findByText(/Not linked to any other/)).toBeInTheDocument();
    act(() => useMapStore.setState({ edges: null }));
  });

  it('takes focus when it opens and gives it back to what opened it when it closes', async () => {
    renderSheet();
    const opener = screen.getByRole('button', { name: 'opener' });
    opener.focus();
    open();
    const sheet = await screen.findByRole('dialog');
    expect(sheet).toHaveFocus();

    fireEvent.keyDown(sheet, { key: 'Escape' });
    expect(useNeuralStore.getState().selectedNeuronId).toBeNull();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it('keeps Tab inside the sheet', async () => {
    renderSheet();
    open();
    const sheet = await screen.findByRole('dialog');
    await within(sheet).findByText(/Connected to 1/);
    const buttons = within(sheet).getAllByRole('button');
    const last = buttons[buttons.length - 1]!;
    last.focus();
    fireEvent.keyDown(sheet, { key: 'Tab' });
    expect(within(sheet).getByRole('button', { name: 'Close' })).toHaveFocus();
  });

  it('names the memory at the other end of every link, and opens it', async () => {
    const node = graph();
    vi.mocked(api.getGraph).mockResolvedValue({ ...node, neighbors: [{ ...other, concept: 'Staging' }, neighbour] } as never);
    renderSheet();
    open();
    const sheet = await screen.findByRole('dialog');
    expect(await within(sheet).findByText('Contradicts 1 memory')).toBeInTheDocument();
    // With the name it was stored under, or two servers read like one.
    expect(within(sheet).getByText('Staging: Sync encryption is on by default in the cloud.')).toBeInTheDocument();
    expect(within(sheet).getByText('Connected to 1')).toBeInTheDocument();
    fireEvent.click(within(sheet).getByRole('button', { name: /Rotate the sync key/ }));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('c');
    await waitFor(() => expect(api.getGraph).toHaveBeenLastCalledWith('c', 1));
  });

  it('folds a long memory and shows all of it on request', async () => {
    const long = 'word '.repeat(200).trim();
    useMemoryStore.setState({ records: [record({ content: long })] });
    vi.mocked(api.getGraph).mockResolvedValue({ node: record({ content: long }), connections: [], neighbors: [] } as never);
    renderSheet();
    open();
    const more = await screen.findByRole('button', { name: `Show all ${long.length} characters` });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens a memory the lists never loaded, from its own row', async () => {
    useMemoryStore.setState({ records: [] });
    renderSheet();
    open();
    expect(await screen.findByText(/Sync encryption is optional/)).toBeInTheDocument();
  });

  it('shows the fetched memory over a stale list copy, so a redaction made elsewhere shows', async () => {
    useMemoryStore.setState({ records: [record({ content: 'The key is sk-live-123.' })] });
    vi.mocked(api.getGraph).mockResolvedValue({ node: record({ content: 'The key is [REDACTED].' }), connections: [], neighbors: [] } as never);
    renderSheet();
    open();
    expect(await screen.findByText(/\[REDACTED\]/)).toBeInTheDocument();
    expect(screen.queryByText(/sk-live-123/)).not.toBeInTheDocument();
  });

  it('says so when the memory is no longer in the store', async () => {
    useMemoryStore.setState({ records: [] });
    vi.mocked(api.getGraph).mockRejectedValue(Object.assign(new Error('Memory not found'), { status: 404 }));
    renderSheet();
    open('gone');
    expect(await screen.findByText(/not in the store any more/)).toBeInTheDocument();
  });
});

describe('MemorySheet: tags', () => {
  it('adds a tag on Enter and removes one, writing through to the list', async () => {
    vi.mocked(api.addTag).mockResolvedValue({ id: 'a', tags: ['sync', 'cloud', 'crypto'] });
    vi.mocked(api.removeTag).mockResolvedValue({ id: 'a', tags: ['cloud', 'crypto'] });
    renderSheet();
    open();
    const input = await screen.findByLabelText('Add tag');
    fireEvent.change(input, { target: { value: ' crypto ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.addTag).toHaveBeenCalledWith('a', 'crypto'));
    expect(await screen.findByText('crypto')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Remove tag sync' }));
    await waitFor(() => expect(useMemoryStore.getState().records[0]!.tags).toBe('["cloud","crypto"]'));
    expect(await screen.findByText('Removed the tag “sync”')).toBeInTheDocument();
  });

  it('says when a tag could not be added', async () => {
    vi.mocked(api.addTag).mockRejectedValue(new Error('offline'));
    renderSheet();
    open();
    const input = await screen.findByLabelText('Add tag');
    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not add that tag: offline');
  });
});

describe('MemorySheet: edit', () => {
  it('switches to Edit, saves only what changed, and comes back to Read', async () => {
    vi.mocked(api.updateMemory).mockResolvedValue({
      id: 'a',
      content: record().content,
      importance: 0.9,
      tags: '["sync","cloud"]',
      concept: 'sync encryption',
      updatedAt: 'now',
    });
    renderSheet();
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const slider = screen.getByLabelText(/Importance/);
    fireEvent.change(slider, { target: { value: '90' } });
    fireEvent.keyDown(slider, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(api.updateMemory).toHaveBeenCalledWith('a', { importance: 0.9 }));
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Edit memory' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveFocus();
    expect(useMemoryStore.getState().records[0]!.importance).toBe(0.9);
  });

  it('Escape leaves Edit for Read before it closes the sheet', async () => {
    renderSheet();
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const sheet = screen.getByRole('dialog');
    fireEvent.keyDown(screen.getByLabelText('Content'), { key: 'Escape' });
    expect(screen.queryByRole('form', { name: 'Edit memory' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveFocus();
    fireEvent.keyDown(sheet, { key: 'Escape' });
    expect(useNeuralStore.getState().selectedNeuronId).toBeNull();
  });
});

describe('MemorySheet: unsaved changes (D-13)', () => {
  async function draft(text = 'A new wording') {
    renderSheet();
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Content'), { target: { value: text } });
  }

  it('keeps the draft through Read and back, and says it is waiting', async () => {
    await draft();
    fireEvent.click(screen.getByRole('tab', { name: 'Read' }));
    expect(screen.getByText('Unsaved changes are waiting in Edit.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Archive/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: 'Edit' }));
    expect(screen.getByLabelText('Content')).toHaveValue('A new wording');
  });

  it('asks before anything closes it: keeps the text, or lets it go', async () => {
    await draft();
    // As the rail does: the address loses the memory.
    act(() => useNeuralStore.getState().selectNeuron(null));
    expect(screen.getByRole('alert')).toHaveTextContent('Your changes are not saved.');
    // A button of its own, not the Save button with another label.
    const keepEditing = screen.getByRole('button', { name: 'Keep editing' });
    expect(keepEditing).toHaveFocus();
    fireEvent.click(keepEditing);
    expect(keepEditing).not.toBeInTheDocument();
    expect(useNeuralStore.getState().selectedNeuronId).toBe('a');
    expect(screen.getByLabelText('Content')).toHaveValue('A new wording');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.updateMemory).not.toHaveBeenCalled();
  });

  it('Cancel drops the draft, and a tag added in Read is not undone by the form', async () => {
    await draft();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Content')).toHaveValue(record().content);

    fireEvent.change(screen.getByLabelText('Concept'), { target: { value: 'encryption' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Read' }));
    vi.mocked(api.addTag).mockResolvedValue({ id: 'a', tags: ['sync', 'cloud', 'new'] });
    fireEvent.change(screen.getByLabelText('Add tag'), { target: { value: 'new' } });
    fireEvent.keyDown(screen.getByLabelText('Add tag'), { key: 'Enter' });
    await screen.findByText('new');
    vi.mocked(api.updateMemory).mockResolvedValue({ id: 'a', content: record().content, importance: 0.75, tags: '["sync","cloud","new"]', concept: 'encryption', updatedAt: 'now' });
    fireEvent.click(screen.getByRole('tab', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.updateMemory).toHaveBeenCalledWith('a', { concept: 'encryption' }));
  });
});

describe('MemorySheet: archive with undo', () => {
  it('hides the memory at once, sends the archive after the undo window, then drops it and keeps it hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderSheet();
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Archive/ }));

    expect(useMemoryStore.getState().hiddenIds.has('a')).toBe(true);
    expect(useNeuralStore.getState().selectedNeuronId).toBeNull();
    expect(screen.getByText('Archived. It no longer reaches your AI.')).toBeInTheDocument();
    expect(api.deleteMemory).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(UNDO_MS);
    });
    expect(api.deleteMemory).toHaveBeenCalledWith('a', false);
    await waitFor(() => expect(useMemoryStore.getState().records.map((r) => r.id)).not.toContain('a'));
    // A list with its own rows (the Timeline) must not show it again.
    expect(useMemoryStore.getState().hiddenIds.has('a')).toBe(true);
  });

  it('Undo (the button or Ctrl+Z) puts it back and never sends the call', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderSheet();
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Archive/ }));
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });

    expect(useMemoryStore.getState().hiddenIds.has('a')).toBe(false);
    expect(useNeuralStore.getState().selectedNeuronId).toBe('a');
    await act(async () => {
      vi.advanceTimersByTime(UNDO_MS * 2);
    });
    expect(api.deleteMemory).not.toHaveBeenCalled();
  });

  it('sends a pending archive with keepalive when the page goes away', async () => {
    renderSheet();
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Archive/ }));
    window.dispatchEvent(new Event('pagehide'));
    expect(api.deleteMemory).toHaveBeenCalledWith('a', true);
  });

  it('puts the memory back and says so when the archive fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.deleteMemory).mockRejectedValue(new Error('offline'));
    renderSheet();
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Archive/ }));
    await act(async () => {
      vi.advanceTimersByTime(UNDO_MS);
    });
    expect(await screen.findByText('Could not archive that memory: offline')).toBeInTheDocument();
    expect(useMemoryStore.getState().hiddenIds.has('a')).toBe(false);
  });
});

describe('MemorySheet: contradictions', () => {
  it('resolves after the undo window and archives the predicted loser', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderSheet();
    open();
    const card = (await screen.findByRole('button', { name: /on by default/ })).closest('.mm-fault') as HTMLElement;
    // Keep oldest: this memory (Oct 1) is older than b (Oct 5), so b goes.
    fireEvent.click(within(card).getByRole('button', { name: 'Keep oldest' }));
    expect(useMemoryStore.getState().hiddenIds.has('b')).toBe(true);
    expect(screen.getByText('Kept this memory; the other one is archived.')).toBeInTheDocument();
    expect(api.resolveContradiction).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(UNDO_MS);
    });
    expect(api.resolveContradiction).toHaveBeenCalledWith('a', 'b', 'keep_oldest', false);
    await waitFor(() => expect(useMemoryStore.getState().records.map((r) => r.id)).not.toContain('b'));
    expect(useMemoryStore.getState().hiddenIds.has('b')).toBe(true);
  });

  it('keeps the corrected memory open on "Keep newest", and says from when the texts are (A2-06)', async () => {
    const node = record({ contentUpdatedAt: '2026-10-09T10:00:00.000Z' });
    vi.mocked(api.getGraph).mockResolvedValue({ ...graph(node), neighbors: [{ ...other, contentUpdatedAt: '2026-10-07T10:00:00.000Z' }, neighbour] } as never);
    renderSheet();
    open();
    const card = (await screen.findByRole('button', { name: /on by default/ })).closest('.mm-fault') as HTMLElement;
    expect(within(card).getByText(/^Oct 7, importance/)).toBeInTheDocument();
    const facts = within(screen.getByRole('region', { name: 'Details' }));
    expect(facts.getByText('Text from').nextElementSibling).toHaveTextContent(/^Oct 9, 2026/);
    expect(facts.getByText('Stored').nextElementSibling).toHaveTextContent(/^Oct 1, 2026/);
    fireEvent.click(within(card).getByRole('button', { name: 'Keep newest' }));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('a');
    expect(screen.getByText('Kept this memory; the other one is archived.')).toBeInTheDocument();
  });

  it('goes by the date of a correction made in this sheet (APPS-1)', async () => {
    const content = 'Sync encryption is always on.';
    vi.mocked(api.updateMemory).mockResolvedValue({
      id: 'a', content, importance: 0.75, tags: '["sync","cloud"]', concept: 'sync encryption', updatedAt: 'now', contentUpdatedAt: '2026-10-09T10:00:00.000Z',
    });
    renderSheet();
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Content'), { target: { value: content } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved and re-indexed for search');
    expect(screen.getByText('Text from').nextElementSibling).toHaveTextContent(/^Oct 9, 2026/);
    const card = screen.getByRole('button', { name: /on by default/ }).closest('.mm-fault') as HTMLElement;
    // Stored first, but its text is now the newer one: b stays.
    fireEvent.click(within(card).getByRole('button', { name: 'Keep oldest' }));
    expect([...useMemoryStore.getState().hiddenIds]).toEqual(['a']);
  });

  it('puts the loser back and says so when the server did not resolve the pair', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.resolveContradiction).mockResolvedValue({ resolved: false });
    renderSheet();
    open();
    const card = (await screen.findByRole('button', { name: /on by default/ })).closest('.mm-fault') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Keep oldest' }));
    await act(async () => {
      vi.advanceTimersByTime(UNDO_MS);
    });
    expect(await screen.findByText('Could not resolve that contradiction: Contradiction not resolved')).toBeInTheDocument();
    expect(useMemoryStore.getState().hiddenIds.has('b')).toBe(false);
    expect(useMemoryStore.getState().records.map((r) => r.id)).toContain('b');
  });

  it('closes the sheet when this memory is the one archived, and Undo reopens it', async () => {
    renderSheet();
    open();
    const card = (await screen.findByRole('button', { name: /on by default/ })).closest('.mm-fault') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: 'Keep newest' }));
    expect(useNeuralStore.getState().selectedNeuronId).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('a');
    expect(useMemoryStore.getState().hiddenIds.size).toBe(0);
  });
});

it('connects the Read/Edit tabs, there while the form is, to their panel and supports keyboard navigation', async () => {
  renderSheet();
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  const read = screen.getByRole('tab', { name: 'Read' });
  const edit = screen.getByRole('tab', { name: 'Edit' });
  expect(edit).toHaveAttribute('tabindex', '0');
  expect(read).toHaveAttribute('tabindex', '-1');
  expect(document.getElementById(edit.getAttribute('aria-controls')!)).toBe(screen.getByRole('tabpanel', { name: 'Edit' }));
  fireEvent.keyDown(read, { key: 'End' });
  expect(edit).toHaveFocus();
  fireEvent.keyDown(edit, { key: 'Home' });
  expect(read).toHaveFocus();
  fireEvent.change(screen.getByLabelText('Content'), { target: { value: 'A new wording' } });
  fireEvent.click(read);
  expect(screen.getByRole('tabpanel', { name: 'Read' })).toHaveAttribute('id', read.getAttribute('aria-controls'));
});

describe('MemorySheet: in the column', () => {
  it('names a memory stored without a name by its first words', async () => {
    vi.mocked(api.getGraph).mockResolvedValue({ ...graph(record({ concept: null })) } as never);
    renderSheet();
    open();
    expect(await screen.findByRole('heading', { name: 'Sync encryption is optional and off by default in the cloud.' })).toBeInTheDocument();
  });

  it('saves the importance once the hand rests, or when the sheet closes before that', async () => {
    vi.mocked(api.updateMemory).mockImplementation((id, body) =>
      Promise.resolve({ id, content: '', importance: body.importance!, tags: '[]', concept: null, updatedAt: 'now' })
    );
    renderSheet();
    open();
    await screen.findByText(/Connected to 1/);
    const slider = screen.getByRole('slider', { name: 'Importance' });
    fireEvent.change(slider, { target: { value: '60' } });
    fireEvent.change(slider, { target: { value: '55' } });
    expect(api.updateMemory).not.toHaveBeenCalled();
    await waitFor(() => expect(api.updateMemory).toHaveBeenCalledTimes(1));
    expect(api.updateMemory).toHaveBeenCalledWith('a', { importance: 0.55 }, false);
    await waitFor(() => expect(useMemoryStore.getState().records[0]).toMatchObject({ importance: 0.55, tags: '["sync","cloud"]' }));

    fireEvent.change(slider, { target: { value: '90' } });
    act(() => useNeuralStore.getState().selectNeuron(null));
    await waitFor(() => expect(api.updateMemory).toHaveBeenLastCalledWith('a', { importance: 0.9 }, false));
  });

  it('puts the slider back and says so when the importance could not be saved', async () => {
    vi.mocked(api.updateMemory).mockRejectedValue(new Error('offline'));
    renderSheet();
    open();
    const slider = await screen.findByRole('slider', { name: 'Importance' });
    fireEvent.change(slider, { target: { value: '10' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the importance: offline');
    expect(slider).toHaveValue('75');
  });

  /** Moves the importance of the open memory, as the hand does. */
  const weigh = async (value: string) => {
    await screen.findByText(/Connected to 1/);
    const slider = screen.getByRole('slider', { name: 'Importance' });
    fireEvent.change(slider, { target: { value } });
    return slider;
  };
  type Saved = Awaited<ReturnType<typeof api.updateMemory>>;
  const saved = (importance: number): Saved => ({ id: 'a', content: '', importance, tags: '[]', concept: null, updatedAt: 'now' });

  it('sends an importance still waiting when the page goes away, and only once', async () => {
    vi.mocked(api.updateMemory).mockResolvedValue(saved(0.1));
    renderSheet();
    open();
    await weigh('10');
    window.dispatchEvent(new Event('pagehide'));
    expect(api.updateMemory).toHaveBeenCalledWith('a', { importance: 0.1 }, true);
    act(() => useNeuralStore.getState().selectNeuron(null));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.updateMemory).toHaveBeenCalledTimes(1);
  });

  it('says that the importance could not be saved after the sheet was closed', async () => {
    vi.mocked(api.updateMemory).mockRejectedValue(new Error('offline'));
    renderSheet();
    open();
    await weigh('10');
    act(() => useNeuralStore.getState().selectNeuron(null));
    expect(await screen.findByText('Could not save the importance: offline')).toBeInTheDocument();
  });

  it('shows what the server holds when the second of two saves fails', async () => {
    let first = (_: Saved) => {};
    vi.mocked(api.updateMemory)
      .mockImplementationOnce(() => new Promise((resolve) => { first = resolve; }))
      .mockRejectedValueOnce(new Error('offline'));
    renderSheet();
    open();
    const slider = await weigh('60');
    await waitFor(() => expect(api.updateMemory).toHaveBeenCalledTimes(1));
    await weigh('90');
    await act(async () => first(saved(0.6)));
    expect(slider).toHaveValue('90');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the importance: offline');
    expect(slider).toHaveValue('60');
  });

  it('shows the new importance when the memory was opened again before it was saved', async () => {
    let reply = (_: Saved) => {};
    vi.mocked(api.updateMemory).mockImplementation(() => new Promise((resolve) => { reply = resolve; }));
    renderSheet();
    open();
    await weigh('10');
    open('b');
    open('a');
    await screen.findByText(/Connected to 1/);
    await act(async () => reply(saved(0.1)));
    expect(screen.getByRole('slider', { name: 'Importance' })).toHaveValue('10');
  });

  it('opens its region on the map, and the memories that lie near it', async () => {
    const p = payload();
    useMapStore.setState({ payload: p, model: buildModel(p), regionId: null });
    renderSheet();
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Trend analysis Oct 18' }));
    expect(useNeuralStore.getState().selectedNeuronId).toBe('b');
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Sync · encryption' }));
    expect(useMapStore.getState().regionId).toBe('r1');
    expect(useNeuralStore.getState().selectedNeuronId).toBeNull();
  });

  it('edits with E and archives with Delete from anywhere but a field, and not while changes wait', async () => {
    renderSheet();
    open();
    await screen.findByText(/Connected to 1/);
    fireEvent.keyDown(screen.getByLabelText('Add tag'), { key: 'e' });
    expect(screen.queryByRole('form', { name: 'Edit memory' })).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'e' });
    fireEvent.change(screen.getByLabelText('Content'), { target: { value: 'A new wording' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Read' }));
    fireEvent.keyDown(document.body, { key: 'Delete' });
    expect(useNeuralStore.getState().selectedNeuronId).toBe('a');
    fireEvent.click(screen.getByRole('tab', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(document.body, { key: 'Delete' });
    expect(useNeuralStore.getState().selectedNeuronId).toBeNull();
    expect(useMemoryStore.getState().hiddenIds.has('a')).toBe(true);
  });
});
