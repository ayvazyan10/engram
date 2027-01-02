import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import RecallView from '../RecallView.js';
import Limit from '../Limit.js';
import { useRecall } from '../recallStore.js';
import { api, type RecallExplanation, type RecallItem } from '../../../lib/api.js';
import { parseHash, useRouteStore } from '../../../shell/routeStore.js';
import { useMapStore } from '../../map/mapStore.js';
import { buildModel } from '../../map/lib/model.js';
import { payload } from '../../map/__tests__/payload.js';
import { useMemoryStore } from '../../../store/memoryStore.js';
import { useNeuralStore } from '../../../store/neuralStore.js';

const base: RecallItem = { id: 'a', rank: 3, position: 1, offset: 0, section: 'knowledge', type: 'semantic', source: null,
  via: 'graph', similarity: 0.5, score: 0.8, chars: 0, tokens: 12, included: true };
function explanation(): RecallExplanation {
  const first = 'Use encryption 🧠\nKeep keys local.';
  const second = 'Ship by pushing a tag.';
  const header = '[KNOWLEDGE]\n';
  const a = `• [aaaaaaaa · 2026-10-19] ${first}`;
  const middle = '\n\n[PATTERNS & SKILLS]\n';
  const d = `• [dddddddd · 2026-10-19] ${second}`;
  return { context: header + a + middle + d, latencyMs: 7, candidates: 3, budget: { maxTokens: 2000, usedTokens: 14 }, items: [
    { ...base, offset: header.length, chars: first.length },
    { ...base, id: 'd', rank: 1, position: 2, offset: header.length + a.length + middle.length, chars: second.length, tokens: 6, via: 'vector', section: 'patterns', type: 'procedural' },
    { ...base, id: 'b', rank: 2, position: null, offset: null, included: false, reason: 'over_budget', chars: 10000, tokens: 2500 },
  ] };
}
const onStore = vi.fn();
const show = () => render(<><RecallView onStore={onStore} /><Limit /></>);
const list = (name: RegExp) => within(screen.getByRole('list', { name }));
const row = (text: RegExp) => screen.getByRole('button', { name: text });
const panel = () => screen.getByRole('tabpanel');
const current = () => useMapStore.getState().focusId;
const open = () => useNeuralStore.getState().selectedNeuronId;
function go(hash: string) {
  window.history.replaceState(null, '', hash);
  useRouteStore.setState({ route: parseHash(hash) });
}
beforeEach(() => {
  onStore.mockReset();
  go('#/recall?q=deploy');
  const p = payload();
  useMapStore.setState({ status: 'ready', model: buildModel(p), payload: p, scopeKey: '*', error: null, focusId: null, hoverId: null });
  useMemoryStore.setState({ projectFilter: undefined, records: [] });
  useNeuralStore.setState({ selectedNeuronId: null });
  useRecall.setState({ limit: 2000 });
  vi.spyOn(api, 'explainRecall').mockResolvedValue(explanation());
  vi.spyOn(api, 'recall');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('The answer', () => {
  it('uses explain, numbers what is given in rank order, lists what was left out with why, and marks the same for the map', async () => {
    const { unmount } = show();
    await screen.findByRole('heading', { name: 'Your AI would get 2 memories' });
    expect(screen.getByText('3 matched, these were taken. Found in 7 ms.')).toBeInTheDocument();
    expect(api.explainRecall).toHaveBeenCalledWith('deploy', 2000, undefined);
    expect(api.recall).not.toHaveBeenCalled();
    expect(list(/Memories given/).getAllByRole('button').map((b) => b.textContent?.slice(0, 12))).toEqual(['1Ship by pus', '2Use encrypt']);
    // The lines before them in the exact text are not counted, so this is not the length of the answer.
    expect(screen.getByRole('heading', { name: 'The memories take about 56 characters' })).toBeInTheDocument();
    expect(list(/left out/).getByRole('button')).toHaveTextContent('Trend analysislonger than the room left');
    expect(useRecall.getState().marks).toEqual({ ids: ['d', 'a', 'b'], cut: 2 });
    unmount();
    expect(useRecall.getState()).toMatchObject({ marks: null, data: null, limit: 2000 });
  });

  it('says why a memory is in it once it is current, and opens it from there', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: /^2 ?Use encryption/ }));
    expect(current()).toBe('a');
    expect(row(/^2 ?Use encryption/)).toHaveAttribute('aria-expanded', 'true');
    const facts = screen.getByText('Close in meaning').closest('li')!;
    const said = [...facts.querySelectorAll('dt')].map((dt) => `${dt.textContent}: ${dt.nextElementSibling!.textContent}`);
    expect(said).toEqual(['Close in meaning: 50%', 'Found: through a link', 'Importance: 90%', 'Overall score: 80%', 'Takes: 34 characters']);
    expect(open()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open memory' }));
    expect(open()).toBe('a');
    fireEvent.click(row(/^2 ?Use encryption/));
    expect(current()).toBeNull();
  });

  it('keeps the exact text verbatim and shares hover and the current memory between text, rows and map', async () => {
    show();
    const encryption = (await screen.findByRole('button', { name: /^2 ?Use encryption/ })).closest('li')!;
    fireEvent.mouseEnter(encryption);
    expect(useMapStore.getState().hoverId).toBe('a');
    fireEvent.mouseLeave(encryption);
    expect(useMapStore.getState().hoverId).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Exact text' }));
    expect(screen.getByLabelText('Exact text', { selector: 'pre' }).textContent).toBe(explanation().context);
    const span = screen.getByRole('button', { name: 'Open memory a' });
    fireEvent.mouseEnter(span);
    expect(useMapStore.getState().hoverId).toBe('a');
    fireEvent.mouseLeave(span);
    fireEvent.focus(span);
    expect(current()).toBe('a');
    act(() => useMapStore.getState().setHover('d'));
    expect(screen.getByRole('button', { name: 'Open memory d' })).toHaveAttribute('data-current', 'true');
    fireEvent.keyDown(span, { key: ' ' });
    expect(open()).toBe('a');
    fireEvent.click(screen.getByRole('button', { name: 'Open memory d' }));
    expect(open()).toBe('d');
    fireEvent.click(screen.getByRole('tab', { name: 'Why these' }));
    expect(row(/Ship by pushing/).closest('li')).toHaveAttribute('data-hover', 'true');
  });

  it('follows the question, the limit and the project; ignores stale responses and keeps the answer while a limit is asked about', async () => {
    let resolveOld!: (data: RecallExplanation) => void;
    vi.mocked(api.explainRecall).mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    show();
    expect(screen.getByText(/^Finding the memories/)).toBeInTheDocument();
    act(() => go('#/recall?q=encryption'));
    await screen.findByRole('button', { name: /^1 ?Ship/ });
    await act(async () => resolveOld({ ...explanation(), context: 'Stale', items: [] }));
    expect(row(/^1 ?Ship/)).toBeInTheDocument();
    const limit = screen.getByRole('slider', { name: 'Longest answer' });
    expect(limit).toHaveAttribute('aria-valuetext', '8,000 characters, 2 memories fit');
    fireEvent.change(limit, { target: { value: '600' } });
    fireEvent.change(limit, { target: { value: '500' } });
    expect(row(/^1 ?Ship/)).toBeInTheDocument();
    await waitFor(() => expect(api.explainRecall).toHaveBeenLastCalledWith('encryption', 500, undefined));
    expect(api.explainRecall).toHaveBeenCalledTimes(3);
    act(() => useMemoryStore.setState({ projectFilter: '/project' }));
    await waitFor(() => expect(api.explainRecall).toHaveBeenLastCalledWith('encryption', 500, '/project'));
    act(() => go('#/recall?q=back'));
    await waitFor(() => expect(api.explainRecall).toHaveBeenLastCalledWith('back', 500, '/project'));
    fireEvent.change(limit, { target: { value: '0' } });
    await waitFor(() => expect(api.explainRecall).toHaveBeenLastCalledWith('back', 300, '/project'));
    act(() => go('#/recall'));
    expect(screen.getByText(/^Type a question/)).toBeInTheDocument();
  });

  it('steps with j and k from anywhere but a field, opens with Enter, copies with c, leaves with Escape, and switches tabs with arrows', async () => {
    show();
    await screen.findByRole('button', { name: /^1 ?Ship/ });
    fireEvent.keyDown(document.body, { key: 'k' });
    expect(current()).toBe('a');
    expect(panel()).toHaveFocus();
    fireEvent.keyDown(panel(), { key: 'j' });
    expect(current()).toBe('d');
    fireEvent.keyDown(document.body, { key: 'j', ctrlKey: true });
    expect(current()).toBe('d');
    fireEvent.keyDown(panel(), { key: 'Enter' });
    expect(open()).toBe('d');
    fireEvent.keyDown(document.body, { key: 'c' });
    await screen.findByRole('button', { name: 'Copied' });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(explanation().context);
    const [why, exact] = [screen.getByRole('tab', { name: 'Why these' }), screen.getByRole('tab', { name: 'Exact text' })];
    fireEvent.keyDown(why, { key: 'ArrowRight' });
    expect(exact).toHaveFocus();
    fireEvent.keyDown(exact, { key: 'Home' });
    expect(why).toHaveFocus();
    fireEvent.keyDown(why, { key: 'End' });
    expect(exact).toHaveFocus();
    fireEvent.keyDown(exact, { key: 'ArrowLeft' });
    expect(why).toHaveFocus();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(useRouteStore.getState().route.name).toBe('map');
  });

  it.each(['missing', 'blocked'])('provides a selectable text when the clipboard is %s', async (mode) => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: mode === 'missing' ? undefined : { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    show();
    await screen.findByRole('button', { name: /^1 ?Ship/ });
    fireEvent.click(screen.getByRole('button', { name: 'Copy text' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Select the text below and copy it.');
    expect(screen.getByLabelText('Exact text', { selector: 'pre' }).textContent).toBe(explanation().context);
    expect(screen.getByRole('tab', { name: 'Exact text' })).toHaveAttribute('aria-selected', 'true');
    const span = screen.getByRole('button', { name: 'Open memory a' });
    const range = document.createRange();
    range.selectNodeContents(span);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.click(span);
    expect(open()).toBeNull();
    window.getSelection()!.removeAllRanges();
  });

  it('shows idle, no-results, loading, errors and retry without writing recall', async () => {
    go('#/recall');
    show();
    expect(screen.getByText(/^Type a question/)).toBeInTheDocument();
    expect(api.explainRecall).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Copy text' })).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'c' });
    vi.mocked(api.explainRecall).mockRejectedValueOnce(new Error('Offline'));
    act(() => go('#/recall?q=none'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Recall failed: Offline');
    vi.mocked(api.explainRecall).mockResolvedValueOnce({ context: '', items: [], candidates: 0, latencyMs: 0, budget: { maxTokens: 2000, usedTokens: 0 } });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('No memories to hand back');
    fireEvent.click(screen.getByRole('button', { name: 'Store a memory' }));
    expect(onStore).toHaveBeenCalled();
    expect(api.recall).not.toHaveBeenCalled();
  });

  it('says which memories have no place on the map, and that the first is given even past the limit', async () => {
    const data = explanation();
    data.budget = { usedTokens: 600, maxTokens: 500 };
    data.items[0]!.id = 'off-map';
    data.items[2]!.reason = undefined;
    vi.mocked(api.explainRecall).mockResolvedValue(data);
    show();
    await screen.findByRole('button', { name: /^1 ?Ship/ });
    expect(screen.getByText(/1 of them has no place on the map yet/)).toBeInTheDocument();
    expect(screen.getByText(/The first memory is always given/)).toBeInTheDocument();
    expect(row(/Trend analysis/)).toHaveTextContent('not included');
  });

  it('is whole before the map is there', async () => {
    useMapStore.setState({ model: null, payload: null, status: 'pending' });
    show();
    expect(await screen.findByRole('button', { name: /^1 ?Ship/ })).toBeInTheDocument();
    expect(screen.queryByText(/no place on the map/)).not.toBeInTheDocument();
  });

  it('limits what is announced of a long memory', async () => {
    const data = explanation();
    data.context = 'x'.repeat(300);
    data.items = [{ ...base, offset: 0, chars: 300 }];
    vi.mocked(api.explainRecall).mockResolvedValue(data);
    const { container } = show();
    fireEvent.click(await screen.findByRole('button', { name: /^1 ?xxx/ }));
    expect(container.querySelector('.at-sr[aria-live="polite"]')?.textContent).toHaveLength(80);
  });
});
