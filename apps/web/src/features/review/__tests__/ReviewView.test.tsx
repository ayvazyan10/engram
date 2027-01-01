import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { api, ApiError, type ReviewItem, type ReviewMemory, type ReviewQueue } from '../../../lib/api.js';
import { useMemoryStore } from '../../../store/memoryStore.js';
import { useRouteStore } from '../../../shell/routeStore.js';
import Toasts, { useToasts } from '../../../shell/Toasts.js';
import ReviewView from '../ReviewView.js';
import { flushDeferred, UNDO_MS } from '../../memory/deferredAction.js';
import { settleMany } from '../triage.js';
import { PAGE_SIZE, holdsAny, itemKey, useReviewStore } from '../queues.js';

vi.mock('../../../lib/api.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/api.js')>();
  return {
    ...real,
    api: {
      getReviewSummary: vi.fn(),
      getReviewQueue: vi.fn(),
      dismissReview: vi.fn(),
      redactMemory: vi.fn(),
      resolveContradiction: vi.fn(),
      bulkResolveContradictions: vi.fn(),
      addTag: vi.fn(),
      bulkTag: vi.fn(),
      bulkArchive: vi.fn(),
      getDecayPolicy: vi.fn(),
      // Nothing in Review may read a memory's full record: that is where an
      // unmasked secret would come from.
      listMemories: vi.fn(),
      getGraph: vi.fn(),
    },
  };
});

function memory(id: string, content: string, extra: Partial<ReviewMemory> = {}): ReviewMemory {
  return { id, type: 'semantic', content, concept: null, summary: null, importance: 0.7, createdAt: '2026-10-01T10:00:00.000Z', ...extra };
}

function pair(n: number, a = `The app uses Postgres ${n}`, b = `The app uses MongoDB ${n}`): ReviewItem {
  return {
    kind: 'pair',
    a: memory(`a${n}`, a, { createdAt: '2026-10-02T10:00:00.000Z' }),
    b: memory(`b${n}`, b, { createdAt: '2026-10-01T10:00:00.000Z' }),
    edgeId: `e${n}`,
    strength: 0.82,
    sharedWordRatio: 0.4,
    identical: a === b,
  };
}

function fading(n: number): ReviewItem {
  return { kind: 'single', memory: memory(`f${n}`, `Deploy runbook ${n}`, { importance: 0.9 }), retention: 0.07, reason: 'fading-but-important' };
}

/** A real-looking token the server would never send: it must not reach the screen. */
const RAW = 'ghp_' + 'Q7'.repeat(18);

function secret(n: number): ReviewItem {
  return {
    kind: 'single',
    memory: memory(`s${n}`, 'CI deploy token: [REDACTED] with repo scope', { concept: 'Token [REDACTED]' }),
    retention: 0.5,
    reason: 'possible-secret',
    findings: [
      { rule: 'github-token', field: 'content', start: 18, end: 58, length: 40, preview: 'ghp_****Q7Q7' },
      { rule: 'keyword-assignment', field: 'concept', start: 6, end: 30, length: 24, preview: '****ab12' },
    ],
  };
}

const SUMMARY = { contradictions: 3, duplicates: 2, fading: 1, secrets: 1, fingerprint: 'f' };

function serve(queues: Partial<Record<ReviewQueue, ReviewItem[]>>, totals: Partial<Record<ReviewQueue, number>> = {}) {
  vi.mocked(api.getReviewQueue).mockImplementation(async (queue, params = {}) => {
    const all = queues[queue] ?? [];
    const offset = params.offset ?? 0;
    return { total: totals[queue] ?? all.length, items: all.slice(offset, offset + (params.limit ?? PAGE_SIZE)) };
  });
}

function go(hash: string) {
  act(() => useRouteStore.getState().navigate(hash));
}

function press(key: string, target: Element | Window = window) {
  act(() => {
    fireEvent.keyDown(target, { key });
  });
}

function view() {
  return render(
    <>
      <ReviewView />
      <Toasts />
    </>
  );
}

const toast = () => useToasts.getState().toast?.message;

beforeEach(() => {
  vi.clearAllMocks();
  // Reduced motion: a settled card leaves at once, so no test waits on the exit.
  window.matchMedia = vi.fn((query: string) => ({ matches: query.includes('reduce') }) as MediaQueryList);
  useReviewStore.setState({ scope: undefined, summary: null, summaryLoading: false, summaryFailed: false, queues: {}, cleared: 0 });
  useMemoryStore.setState({ projectFilter: undefined, records: [], hiddenIds: new Set() });
  useToasts.setState({ toast: null, visible: false, queued: null });
  vi.mocked(api.getReviewSummary).mockResolvedValue(SUMMARY);
  vi.mocked(api.getDecayPolicy).mockResolvedValue({ halfLifeDays: 7, archiveThreshold: 0.05 });
  vi.mocked(api.bulkArchive).mockResolvedValue({ archived: 1, total: 1 });
  vi.mocked(api.bulkTag).mockResolvedValue({ modified: 1, total: 1 });
  vi.mocked(api.dismissReview).mockResolvedValue(undefined);
  vi.mocked(api.resolveContradiction).mockResolvedValue({ resolved: true });
  vi.mocked(api.addTag).mockResolvedValue({ id: 'f1', tags: ['pinned'] });
  serve({ contradictions: [pair(1), pair(2), pair(3)], duplicates: [pair(4), pair(5)], fading: [fading(1)], secrets: [secret(1)] });
  go('/review/contradictions');
});

afterEach(async () => {
  await act(async () => flushDeferred());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Review: queues and counts', () => {
  it('counts what waits in each queue and opens the first pair with its differences highlighted', async () => {
    view();
    expect(await screen.findByRole('heading', { name: 'Do these really disagree?' })).toBeInTheDocument();
    expect(screen.getByText('7')).toBeInTheDocument();
    const queues = screen.getByRole('navigation', { name: 'Review queues' });
    expect(within(queues).getByRole('link', { name: /Contradictions\s*3/ })).toHaveAttribute('aria-current', 'page');
    expect(within(queues).getByRole('link', { name: /Near-duplicates\s*2/ })).toHaveAttribute('href', '#/review/duplicates');
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
    const first = screen.getByRole('region', { name: 'First memory' });
    expect(within(first).getByText('Postgres').tagName).toBe('MARK');
    expect(within(screen.getByRole('region', { name: 'Second memory' })).getByText('MongoDB').tagName).toBe('MARK');
    expect(within(first).getByRole('link', { name: 'Open the first memory' })).toHaveAttribute('href', '#/review/contradictions?m=a1');
  });

  it.each<[string, Partial<ReviewMemory>, Partial<ReviewMemory>, string[]]>([
    ['their names', { content: 'Port 4901', concept: 'web-1' }, { content: 'Port 4901', concept: 'web-2' }, ['web-1:', 'web-2:']],
    ['Markdown marks', { content: 'Ignore **/dist** here' }, { content: 'Ignore /dist here' }, ['**/dist**', '/dist']],
    ['the end of a long note', { content: 'word '.repeat(700) + 'done' }, { content: 'word '.repeat(700) + 'done and archived' }, ['and archived']],
  ])('shows two notes that differ only in %s as different (D2-02)', async (_, a, b, marks) => {
    serve({ duplicates: [{ ...pair(4), a: memory('a4', '', a), b: memory('b4', '', b), identical: false } as ReviewItem] });
    go('/review/duplicates');
    view();
    expect(await screen.findByRole('heading', { name: 'Nearly the same note' })).toBeInTheDocument();
    expect(Array.from(document.querySelectorAll('mark'), (mark) => mark.textContent)).toEqual(marks);
    expect(screen.queryByText(/identical/i)).not.toBeInTheDocument();
  });

  it('does not call two notes identical whose only difference is hidden (D2-02)', async () => {
    const hidden = { ...pair(4, 'Password: [REDACTED]', 'Password: [REDACTED]'), sharedWordRatio: 1, identical: false } as ReviewItem;
    serve({ contradictions: [hidden], duplicates: [hidden] });
    view();
    expect(await screen.findByRole('heading', { name: 'These look like the same note' })).toBeInTheDocument();
    expect(screen.getByText(/differ in something this card does not show/)).toBeInTheDocument();
    go('/review/duplicates');
    expect(await screen.findByRole('heading', { name: 'Nearly the same note' })).toBeInTheDocument();
    expect(screen.getByText(/differ in something this card does not show/)).toBeInTheDocument();
    expect(screen.queryByText(/identical/i)).not.toBeInTheDocument();
  });

  it('says when the two texts are identical, with nothing to highlight', async () => {
    serve({ contradictions: [pair(1, 'Same words here', 'Same words here')], duplicates: [pair(2, 'x y', 'x y')] });
    view();
    expect(await screen.findByRole('heading', { name: 'The same note, stored twice' })).toBeInTheDocument();
    expect(screen.getByText(/but the text is identical/)).toBeInTheDocument();
    expect(document.querySelector('mark')).toBeNull();
    go('/review/duplicates');
    expect(await screen.findByText(/near-duplicates \(similarity 0.82\)\. The text is identical/)).toBeInTheDocument();
  });

  it('opens the first queue with something waiting when no queue is named', async () => {
    vi.mocked(api.getReviewSummary).mockResolvedValue({ ...SUMMARY, contradictions: 0 });
    serve({ duplicates: [pair(4)] });
    go('/review');
    view();
    expect(await screen.findByRole('heading', { name: 'Nearly the same note' })).toBeInTheDocument();
  });

  it('asks for the queue in the current project scope', async () => {
    useMemoryStore.setState({ projectFilter: null });
    view();
    await screen.findByRole('heading', { name: 'Do these really disagree?' });
    expect(api.getReviewSummary).toHaveBeenCalledWith(null);
    expect(api.getReviewQueue).toHaveBeenCalledWith('contradictions', { namespace: null, limit: PAGE_SIZE, offset: 0 });
  });

  it('loads the next page as the reader nears the end of this one, and on Show more', async () => {
    const many = Array.from({ length: PAGE_SIZE + 4 }, (_, i) => pair(i + 1));
    serve({ contradictions: many });
    view();
    await screen.findByText(`1 of ${PAGE_SIZE + 4}`);
    expect(screen.getByRole('button', { name: 'Show 4 more' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show 4 more' }));
    await waitFor(() => expect(api.getReviewQueue).toHaveBeenLastCalledWith('contradictions', { namespace: undefined, limit: PAGE_SIZE, offset: PAGE_SIZE }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /more$/ })).not.toBeInTheDocument());
    expect(within(screen.getByRole('list', { name: /Contradictions/ })).getAllByRole('listitem')).toHaveLength(PAGE_SIZE + 4);
  });

  it('prefetches when j reaches the last loaded items', async () => {
    serve({ contradictions: [pair(1), pair(2), pair(3), pair(4), pair(5)] }, { contradictions: 9 });
    vi.mocked(api.getReviewQueue).mockResolvedValueOnce({ total: 9, items: [pair(1), pair(2), pair(3), pair(4), pair(5)] });
    view();
    await screen.findByText('1 of 9');
    expect(api.getReviewQueue).toHaveBeenCalledTimes(1);
    press('j');
    press('j');
    await waitFor(() => expect(api.getReviewQueue).toHaveBeenCalledWith('contradictions', { namespace: undefined, limit: PAGE_SIZE, offset: 5 }));
  });

  it('states a failed load and tries again', async () => {
    vi.mocked(api.getReviewQueue).mockRejectedValueOnce(new ApiError(429, 'Rate limit exceeded. Retry in 60s.'));
    view();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load contradictions');
    expect(screen.getByRole('alert')).toHaveTextContent('Retry in 60s.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Do these really disagree?' })).toBeInTheDocument();
  });

  it('shows the load in progress, then says all clear and points at the next queue', async () => {
    let answer: (v: { total: number; items: ReviewItem[] }) => void = () => {};
    vi.mocked(api.getReviewQueue).mockImplementationOnce(() => new Promise((r) => (answer = r)));
    view();
    expect(await screen.findByText('Loading contradictions…')).toBeInTheDocument();
    await act(async () => answer({ total: 0, items: [] }));
    expect(await screen.findByRole('heading', { name: 'All clear' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Next: Near-duplicates (2)' })).toHaveAttribute('href', '#/review/duplicates');
  });
});

describe('Review: keyboard triage', () => {
  it('moves with j and k, and selects with x', async () => {
    view();
    await screen.findByText('1 of 3');
    press('j');
    expect(screen.getByText('2 of 3')).toBeInTheDocument();
    press('j');
    press('j');
    expect(screen.getByText('3 of 3')).toBeInTheDocument();
    press('k');
    expect(screen.getByText('2 of 3')).toBeInTheDocument();
    press('x');
    expect(screen.getByRole('toolbar', { name: '1 selected' })).toBeInTheDocument();
    press('Escape');
    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument();
  });

  it('keeps the first with 1: the second is archived and the count goes down', async () => {
    view();
    await screen.findByText('1 of 3');
    press('1');
    await waitFor(() => expect(screen.getByText('1 of 2')).toBeInTheDocument());
    expect(api.bulkArchive).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(toast()).toBe('Kept the first memory. The other is archived.');
    expect(screen.getByText('6')).toBeInTheDocument();
    expect(screen.getByText(/cleared/)).toHaveTextContent('1 cleared');
  });

  it('never offers a memory again once an earlier card archived it (D-03)', async () => {
    // Three versions of one note: a–b, a–c, b–c.
    const link = (x: string, y: string): ReviewItem => ({ ...pair(1), a: memory(x, `Version ${x}`), b: memory(y, `Version ${y}`), edgeId: x + y }) as ReviewItem;
    serve({ duplicates: [link('a', 'b'), link('a', 'c'), link('b', 'c')], contradictions: [link('a', 'd')] }, {});
    go('/review/duplicates');
    view();
    await screen.findByText('1 of 3');
    press('2');
    // a is gone, and with it the pair a–c: only b–c is left to decide.
    await screen.findByText('1 of 1');
    expect(screen.getByRole('region', { name: 'First memory' })).toHaveTextContent('Version b');
    // The server still lists a while its undo window runs: no other queue offers it.
    go('/review/contradictions');
    expect(await screen.findByRole('heading', { name: 'All clear' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('1 of 1')).toBeInTheDocument();
    expect(useReviewStore.getState().queues.duplicates!.items).toHaveLength(3);
  });

  it('hands focus to the next card, and drops a settled item from the selection', async () => {
    view();
    await screen.findByText('1 of 3');
    press('x');
    screen.getAllByRole('button', { name: /Keep this one/ })[0]!.focus();
    press('1');
    await waitFor(() => expect(document.activeElement).toHaveClass('rv-card'));
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument();
  });

  it('keeps the second with 2', async () => {
    view();
    await screen.findByText('1 of 3');
    press('2');
    await waitFor(() => expect(toast()).toBe('Kept the second memory. The other is archived.'));
    expect(api.bulkArchive).not.toHaveBeenCalled();
    await act(async () => window.dispatchEvent(new Event('pagehide')));
    // The server archives it only while the kept one is still there.
    expect(api.bulkArchive).toHaveBeenCalledWith(['a1'], true, ['b1'], undefined);
  });

  it('resolves "not a contradiction" with d as keep-both', async () => {
    view();
    await screen.findByText('1 of 3');
    press('d');
    await waitFor(() => expect(api.resolveContradiction).toHaveBeenCalledWith('a1', 'b1', 'keep_both'));
    await waitFor(() => expect(toast()).toBe('Marked as not a contradiction.'));
  });

  it('dismisses a near-duplicate pair with d, both ids', async () => {
    go('/review/duplicates');
    view();
    await screen.findByText('1 of 2');
    press('d');
    await waitFor(() => expect(api.dismissReview).toHaveBeenCalledWith('duplicates', ['a4', 'b4']));
    await waitFor(() => expect(toast()).toBe('Kept both.'));
  });

  it('pins a fading memory with p, and lets one fade with d', async () => {
    serve({ fading: [fading(1), fading(2)] });
    go('/review/fading');
    view();
    expect(await screen.findByRole('heading', { name: 'Important, but fading' })).toBeInTheDocument();
    expect(await screen.findByText(/Below 5% the decay sweep archives it/)).toBeInTheDocument();
    press('p');
    await waitFor(() => expect(api.addTag).toHaveBeenCalledWith('f1', 'pinned'));
    await screen.findByText('1 of 1');
    press('d');
    await waitFor(() => expect(api.dismissReview).toHaveBeenCalledWith('fading', ['f2']));
    await waitFor(() => expect(toast()).toBe('Left to fade.'));
  });

  it('opens the memory with o, over the current route', async () => {
    view();
    await screen.findByText('1 of 3');
    press('o');
    expect(useRouteStore.getState().route.params.m).toBe('a1');
    expect(useRouteStore.getState().route.name).toBe('review');
  });

  it('switches queues with [ and ]', async () => {
    view();
    await screen.findByText('1 of 3');
    press(']');
    expect(useRouteStore.getState().route.sub).toBe('duplicates');
    press('[');
    press('[');
    expect(useRouteStore.getState().route.sub).toBe('secrets');
  });

  it('ignores keys while typing, with a modifier, or as the second key of a g jump', async () => {
    view();
    await screen.findByText('1 of 3');
    press('x');
    const input = screen.getByRole('button', { name: 'Tag…' });
    fireEvent.click(input);
    press('j', screen.getByRole('textbox', { name: 'Tag' }));
    act(() => {
      fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    });
    press('g');
    press('j');
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
  });

  it('says so when the action fails, and keeps the item', async () => {
    vi.mocked(api.resolveContradiction).mockRejectedValueOnce(new ApiError(500, 'Database is locked'));
    view();
    await screen.findByText('1 of 3');
    press('d');
    await waitFor(() => expect(toast()).toBe('Could not do that: Database is locked'));
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
  });

  it('drops an item whose memory is already gone', async () => {
    vi.mocked(api.resolveContradiction).mockRejectedValueOnce(new ApiError(404, 'Memory not found'));
    view();
    await screen.findByText('1 of 3');
    fireEvent.click(screen.getByRole('button', { name: /Not a contradiction/ }));
    await waitFor(() => expect(toast()).toBe('That memory is no longer there.'));
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
  });
});

describe('Review: redact', () => {
  it('asks first, showing only masked previews, and never puts a secret on screen', async () => {
    vi.mocked(api.redactMemory).mockResolvedValue({ id: 's1', redacted: 2 });
    // The list's copy predates the redaction; afterwards it is the redacted row.
    const listed = { ...memory('s1', 'CI deploy token: (stale copy)'), source: null, tags: '[]' };
    useMemoryStore.setState({ records: [listed] });
    go('/review/secrets');
    view();
    expect(await screen.findByRole('heading', { name: 'This looks like a secret' })).toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: 'hidden value' })).toHaveLength(2);
    expect(screen.getAllByText('ghp_****Q7Q7')).toHaveLength(1);

    press('r');
    const confirm = screen.getByRole('group', { name: 'Confirm redaction' });
    expect(confirm).toHaveTextContent('Replace these 2 values with [REDACTED]?');
    expect(within(confirm).getByText('ghp_****Q7Q7')).toBeInTheDocument();
    expect(within(confirm).getByText('****ab12')).toBeInTheDocument();
    expect(within(confirm).getByRole('button', { name: 'Redact 2 values' })).toHaveFocus();
    expect(api.redactMemory).not.toHaveBeenCalled();

    // Whatever is on screen, the raw value never is, and nothing fetched a full memory.
    expect(document.body.textContent).not.toContain(RAW);
    expect(document.body.textContent).not.toMatch(/ghp_[A-Za-z0-9]{20,}/);
    expect(api.listMemories).not.toHaveBeenCalled();
    expect(api.getGraph).not.toHaveBeenCalled();

    vi.mocked(api.getGraph).mockResolvedValue({
      node: { ...listed, content: 'CI deploy token: [REDACTED] with repo scope' },
      connections: [],
      neighbors: [],
    });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Redact 2 values' }));
    await waitFor(() => expect(api.redactMemory).toHaveBeenCalledWith('s1'));
    await waitFor(() => expect(toast()).toBe('Redacted 2 values. The memory stays.'));
    expect(await screen.findByRole('heading', { name: 'All clear' })).toBeInTheDocument();
    await waitFor(() => expect(useMemoryStore.getState().records[0]!.content).toBe('CI deploy token: [REDACTED] with repo scope'));
  });

  it('cancels with Escape or Cancel and sends nothing', async () => {
    go('/review/secrets');
    view();
    await screen.findByRole('heading', { name: 'This looks like a secret' });
    fireEvent.click(screen.getByRole('button', { name: /^Redact/ }));
    press('Escape', screen.getByRole('group', { name: 'Confirm redaction' }));
    expect(screen.queryByRole('group', { name: 'Confirm redaction' })).not.toBeInTheDocument();
    press('r');
    // Keys other than the dialog's own do nothing while it is open.
    press('d');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(api.redactMemory).not.toHaveBeenCalled();
    expect(api.dismissReview).not.toHaveBeenCalled();
  });

  it('drops the item when there is nothing left to redact', async () => {
    vi.mocked(api.redactMemory).mockRejectedValue(new ApiError(409, 'Nothing to redact'));
    go('/review/secrets');
    view();
    await screen.findByRole('heading', { name: 'This looks like a secret' });
    press('r');
    fireEvent.click(screen.getByRole('button', { name: 'Redact 2 values' }));
    await waitFor(() => expect(toast()).toBe('Nothing left to redact.'));
  });

  it('marks not a secret with d, and archives with a', async () => {
    serve({ secrets: [secret(1), secret(2)] });
    go('/review/secrets');
    view();
    await screen.findByText('1 of 2');
    press('d');
    await waitFor(() => expect(api.dismissReview).toHaveBeenCalledWith('secrets', ['s1']));
    await screen.findByText('1 of 1');
    press('a');
    await screen.findByRole('button', { name: 'Undo' });
    expect(api.bulkArchive).not.toHaveBeenCalled();
    await act(async () => flushDeferred());
    expect(api.bulkArchive).toHaveBeenCalledWith(['s2'], true, undefined, undefined);
    await waitFor(() => expect(toast()).toBe('Archived.'));
  });
});

describe('Review: bulk', () => {
  it('tags both sides of every selected pair', async () => {
    view();
    await screen.findByText('1 of 3');
    fireEvent.click(screen.getByRole('checkbox', { name: /Select The app uses Postgres 1/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Select The app uses Postgres 2/ }));
    const bar = screen.getByRole('toolbar', { name: '2 selected' });
    fireEvent.click(within(bar).getByRole('button', { name: 'Tag…' }));
    fireEvent.change(within(bar).getByRole('textbox', { name: 'Tag' }), { target: { value: 'checked' } });
    fireEvent.click(within(bar).getByRole('button', { name: 'Add tag' }));
    await waitFor(() => expect(api.bulkTag).toHaveBeenCalledWith(['a1', 'b1', 'a2', 'b2'], 'checked'));
    await waitFor(() => expect(toast()).toBe('Tagged 4 memories “checked”.'));
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
  });

  it('archives the older of each selected pair', async () => {
    view();
    await screen.findByText('1 of 3');
    fireEvent.click(screen.getByRole('checkbox', { name: /Postgres 1/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Select all loaded' }));
    fireEvent.click(screen.getByRole('button', { name: 'Archive older' }));
    expect(await screen.findByRole('heading', { name: 'All clear' })).toBeInTheDocument();
    expect(toast()).toBe('Kept the newer of 3 pairs; the older ones are archived.');
    expect(api.bulkArchive).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
    expect(useReviewStore.getState().cleared).toBe(0);
  });

  it('keeps the memory a chain of pairs was archived in favour of (D-07)', async () => {
    const at = (id: string, day: string) => memory(id, `Version ${id}`, { createdAt: `2026-12-${day}T10:00:00.000Z` });
    const [a, b, c] = [at('a', '01'), at('b', '05'), at('c', '09')];
    const link = (x: ReviewMemory, y: ReviewMemory): ReviewItem => ({ ...pair(1), a: x, b: y, edgeId: x.id + y.id }) as ReviewItem;
    // b is the newer of the first pair and the older of the second: only b goes.
    const { archiveIds, message } = await settleMany('duplicates', [link(b, a), link(c, b)], 'archive', itemKey);
    expect(archiveIds).toEqual(['b']);
    expect(message).toBe('Kept the newer of 1 pair; the older ones are archived.');
  });

  it('goes by the date from which each text holds, and shows that date (A2-06)', async () => {
    // a1 was stored first and corrected last; b1 was taken out of an old session today.
    const corrected = memory('a1', 'The release is cut on Thursday', { createdAt: '2026-10-01T10:00:00.000Z', contentUpdatedAt: '2026-10-20T09:30:00.000Z' });
    const plain = memory('b1', 'The release is cut on Monday', { createdAt: '2026-10-05T10:00:00.000Z' });
    const distilled = memory('c1', 'The release is cut on Sunday', { createdAt: '2026-10-21T10:00:00.000Z', contentUpdatedAt: '2026-09-30T10:00:00.000Z' });
    const link = (a: ReviewMemory, b: ReviewMemory): ReviewItem => ({ ...pair(1), a, b, edgeId: a.id + b.id }) as ReviewItem;
    for (const item of [link(corrected, plain), link(plain, corrected)]) {
      expect((await settleMany('contradictions', [item], 'archive', itemKey)).archiveIds).toEqual(['b1']);
    }
    expect((await settleMany('duplicates', [link(distilled, plain)], 'archive', itemKey)).archiveIds).toEqual(['c1']);
    serve({ contradictions: [link(corrected, plain)] });
    view();
    const first = await screen.findByRole('region', { name: 'First memory' });
    expect(within(first).getByText(/^Oct 20, 2026/)).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Second memory' })).getByText(/^Oct 5, 2026/)).toBeInTheDocument();
  });

  it('archives the text stored first when both are from the same session', async () => {
    const said = { contentUpdatedAt: '2026-10-01T10:00:00.000Z' };
    const first = memory('z1', 'The release is cut on Monday', { createdAt: '2026-10-05T10:00:00.000Z', ...said });
    const last = memory('a1', 'The release is cut on Thursday', { createdAt: '2026-10-05T10:00:01.000Z', ...said });
    for (const [a, b] of [[first, last], [last, first]] as const) {
      const item = { ...pair(1), a, b, edgeId: a.id + b.id } as ReviewItem;
      expect((await settleMany('contradictions', [item], 'archive', itemKey)).archiveIds).toEqual(['z1']);
    }
  });

  it('marks many as not contradictions in one batch, and reports any that failed', async () => {
    vi.mocked(api.bulkResolveContradictions).mockResolvedValueOnce({
      results: [{ ok: true }, { ok: false, error: 'busy' }], summary: { total: 2, resolved: 1, failed: 1 },
    });
    view();
    await screen.findByText('1 of 3');
    fireEvent.click(screen.getByRole('checkbox', { name: /Postgres 1/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Postgres 2/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Not contradictions' }));
    await waitFor(() => expect(toast()).toBe('Marked as not a contradiction: 1 pair. 1 could not be changed: busy'));
    expect(api.bulkResolveContradictions).toHaveBeenCalledExactlyOnceWith([
      { sourceId: 'a1', targetId: 'b1', strategy: 'keep_both' },
      { sourceId: 'a2', targetId: 'b2', strategy: 'keep_both' },
    ]);
    expect(api.resolveContradiction).not.toHaveBeenCalled();
    expect(screen.getByRole('checkbox', { name: /Postgres 2/ })).toBeInTheDocument();
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
  });

  it('pins and archives selected fading memories', async () => {
    serve({ fading: [fading(1), fading(2), fading(3)] });
    go('/review/fading');
    view();
    await screen.findByText('1 of 3');
    press('x');
    press('j');
    press('x');
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }));
    await waitFor(() => expect(api.bulkTag).toHaveBeenCalledWith(['f1', 'f2'], 'pinned'));
    await waitFor(() => expect(toast()).toBe('Pinned 2 memories.'));
    press('x');
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(toast()).toBe('Archived 1 memory.'));
  });

  it('says so when a bulk call fails', async () => {
    vi.mocked(api.bulkArchive).mockRejectedValueOnce(new Error('Too many'));
    view();
    await screen.findByText('1 of 3');
    press('x');
    fireEvent.click(screen.getByRole('button', { name: 'Archive older' }));
    await waitFor(() => expect(toast()).toBe('Kept the newer of 1 pair; the older ones are archived.'));
    // By the time the call is sent its Undo toast has gone; a plain toast
    // would otherwise wait behind it.
    act(() => useToasts.getState().dismiss());
    await act(async () => flushDeferred());
    expect(toast()).toBe('Could not archive: Too many');
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
    expect(useMemoryStore.getState().hiddenIds.size).toBe(0);
    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument();
  });
});


describe('Review: deferred archive', () => {
  it.each(['button', 'Control', 'Meta'])('restores the item and counts with %s Undo, with exactly one toast', async (method) => {
    const show = vi.spyOn(useToasts.getState(), 'show');
    view();
    await screen.findByText('1 of 3');
    press('1');
    await screen.findByRole('button', { name: 'Undo' });
    expect(show).toHaveBeenCalledTimes(1);
    expect(useMemoryStore.getState().hiddenIds.has('b1')).toBe(true);
    if (method === 'button') fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    else fireEvent.keyDown(window, { key: 'z', ctrlKey: method === 'Control', metaKey: method === 'Meta' });
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
    expect(useReviewStore.getState().summary?.contradictions).toBe(3);
    expect(useReviewStore.getState().cleared).toBe(0);
    expect(useMemoryStore.getState().hiddenIds.size).toBe(0);
    await act(async () => flushDeferred());
    expect(api.bulkArchive).not.toHaveBeenCalled();
  });

  it.each(['card', 'bulk'])('keeps the last living copy when the kept one was archived elsewhere, from a %s (D2-03)', async (how) => {
    // An AI archived b1 while the queue was open.
    vi.mocked(api.bulkArchive).mockImplementation(async (ids, _keepalive, keep) => ({
      archived: 0, total: ids.length, refused: ids.filter((_, i) => keep?.[i] === (how === 'card' ? 'b1' : 'a1')),
    }));
    const twin = { ...pair(9), a: memory('a1', 'The app uses Postgres 1'), edgeId: 'e9' } as ReviewItem;
    const other = { ...pair(8), a: memory('b1', 'The app uses MongoDB 1'), edgeId: 'e8' } as ReviewItem;
    serve({ contradictions: how === 'card' ? [pair(1), twin, other] : [pair(1), pair(2)] });
    view();
    if (how === 'card') {
      await screen.findByText('1 of 3');
      press('2');
    } else {
      await screen.findByText('1 of 2');
      press('x');
      fireEvent.click(screen.getByRole('button', { name: 'Archive older' }));
    }
    await screen.findByRole('button', { name: 'Undo' });
    act(() => useToasts.getState().dismiss());
    await act(async () => flushDeferred());
    expect(api.bulkArchive).toHaveBeenCalledWith(how === 'card' ? ['a1'] : ['b1'], true, how === 'card' ? ['b1'] : ['a1'], how === 'card' ? undefined : true);
    expect(toast()).toBe('Not archived: the memory to keep is no longer there, so this one stays.');
    // What is left can be decided; no card offers the archived one.
    const { hiddenIds } = useMemoryStore.getState();
    expect(useReviewStore.getState().queues.contradictions!.items.filter((item) => !holdsAny(item, hiddenIds)).map(itemKey)).toEqual(how === 'card' ? ['e9'] : ['e2']);
    expect([...hiddenIds]).toEqual([how === 'card' ? 'b1' : 'a1']);
  });

  it('asks for the queue again when a memory was corrected in the sheet over it (APPS-19)', async () => {
    view();
    await screen.findByText('1 of 3');
    const [first, ...rest] = [pair(1), pair(2), pair(3)];
    const corrected = { ...first, b: memory('b1', 'The app moved to SQLite', { contentUpdatedAt: '2026-10-20T09:30:00.000Z' }) } as ReviewItem;
    serve({ contradictions: [corrected, ...rest] });
    act(() => useMemoryStore.getState().updateRecord({ ...memory('b1', 'The app moved to SQLite'), source: null, tags: '[]', summary: null, concept: null }));
    const second = await screen.findByRole('region', { name: 'Second memory' });
    await waitFor(() => expect(within(second).getByText(/^Oct 20, 2026/)).toBeInTheDocument());
    press('x');
    fireEvent.click(screen.getByRole('button', { name: 'Archive older' }));
    await screen.findByRole('button', { name: 'Undo' });
    await act(async () => flushDeferred());
    expect(api.bulkArchive).toHaveBeenCalledWith(['a1'], true, ['b1'], true);
  });

  it('keeps a memory an AI corrected meanwhile, and shows its new text (APPS-19)', async () => {
    view();
    await screen.findByText('1 of 3');
    vi.mocked(api.bulkArchive).mockResolvedValue({ archived: 0, total: 1, refused: [], notOlder: ['b1'] });
    serve({ contradictions: [pair(1, undefined, 'The app moved to SQLite'), pair(2), pair(3)] });
    press('x');
    fireEvent.click(screen.getByRole('button', { name: 'Archive older' }));
    await screen.findByText('1 of 2');
    act(() => useToasts.getState().dismiss());
    await act(async () => flushDeferred());
    expect(toast()).toBe('Not archived: this memory was corrected meanwhile, so it is no longer the older one.');
    expect(useMemoryStore.getState().hiddenIds.size).toBe(0);
    await waitFor(() => expect(screen.getByRole('region', { name: 'Second memory' })).toHaveTextContent('The app moved to SQLite'));
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
  });

  it('waits six seconds to archive a secret, then sends once', async () => {
    go('/review/secrets');
    view();
    await screen.findByRole('heading', { name: 'This looks like a secret' });
    vi.useFakeTimers();
    press('a');
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(UNDO_MS - 2));
    expect(api.bulkArchive).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(api.bulkArchive).toHaveBeenCalledExactlyOnceWith(['s1'], false, undefined, undefined);
    // Archived, it stays hidden, so no list that keeps its own rows shows it again.
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(useMemoryStore.getState().hiddenIds.has('s1')).toBe(true);
  });
});

describe('Review: bulk resolution limits', () => {
  it('chunks 501 pairs into 500 and 1, preserving per-item failures', async () => {
    vi.mocked(api.bulkResolveContradictions)
      .mockResolvedValueOnce({
        results: Array.from({ length: 500 }, (_, i) => i === 42 ? { ok: false, error: 'Memory not found' } : { ok: true }),
        summary: { total: 500, resolved: 499, failed: 1 },
      })
      .mockResolvedValueOnce({ results: [{ ok: true }], summary: { total: 1, resolved: 1, failed: 0 } });
    const result = await settleMany('contradictions', Array.from({ length: 501 }, (_, i) => pair(i)), 'dismiss', itemKey);
    expect(vi.mocked(api.bulkResolveContradictions).mock.calls.map(([items]) => items.length)).toEqual([500, 1]);
    expect(api.bulkResolveContradictions).toHaveBeenLastCalledWith([{ sourceId: 'a500', targetId: 'b500', strategy: 'keep_both' }]);
    expect(result.removed).toHaveLength(500);
    expect(result.removed).not.toContain('e42');
    expect(result.message).toContain('1 could not be changed: Memory not found');
    expect(api.resolveContradiction).not.toHaveBeenCalled();
  });

  it('retains successful earlier batches if a later request fails', async () => {
    vi.mocked(api.bulkResolveContradictions)
      .mockResolvedValueOnce({ results: Array.from({ length: 500 }, () => ({ ok: true })), summary: { total: 500, resolved: 500, failed: 0 } })
      .mockRejectedValueOnce(new Error('offline'));
    const result = await settleMany('contradictions', Array.from({ length: 501 }, (_, i) => pair(i)), 'dismiss', itemKey);
    expect(result.removed).toHaveLength(500);
    expect(result.message).toContain('1 could not be changed: offline');
  });
});
