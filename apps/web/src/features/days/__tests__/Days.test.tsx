import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startOfDay, subDays } from 'date-fns';
import { act, fireEvent, render, screen } from '@testing-library/react';
import Days, { perDay } from '../Days.js';
import { useMapStore } from '../../map/mapStore.js';
import { buildModel } from '../../map/lib/model.js';
import { NOW, node, payload } from '../../map/__tests__/payload.js';
import { useDays } from '../daysStore.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  useDays.setState({ span: null });
  const p = payload();
  useMapStore.setState({ payload: p, model: buildModel(p), lens: 'meaning', cutDays: 30 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('perDay', () => {
  it('counts by the reader’s calendar day, today last, and leaves out what is older or not yet', () => {
    const at = (day: number, hour: number) => new Date(2026, 9, day, hour).getTime();
    expect(perDay([at(20, 1), at(20, 23), at(19, 23), at(18, 0), at(10, 12), at(21, 1)], at(20, 12), 3)).toEqual([1, 1, 2]);
  });
});

describe('Days', () => {
  it('shows what was stored by day and type, and leads to the Timeline and the numbers', () => {
    render(<Days />);
    expect(screen.getByRole('slider', { name: /Memories stored per day over the last 64 days/ })).toHaveAttribute('aria-valuetext', expect.stringMatching(/^Every day, \d+ memories$/));
    expect(screen.getByRole('list', { name: 'Memories by type' })).toHaveTextContent(/Semantic \d+Episodic \d+Procedural \d+/);
    expect(screen.getByRole('link', { name: 'Timeline' })).toHaveAttribute('href', '#/timeline');
    expect(screen.getByRole('link', { name: 'Numbers' })).toHaveAttribute('href', '#/insights');
  });

  const day = (ago: number) => startOfDay(subDays(NOW, ago)).getTime();
  // jsdom has no PointerEvent, and drops the position from what stands in for it.
  const point = (type: string, bar: number) =>
    fireEvent(screen.getByRole('slider'), new MouseEvent(type, { bubbles: true, clientX: bar * 10 + 5 }));

  it('picks a day, or the span dragged over, and gives every day back', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 640 } as DOMRect);
    render(<Days />);
    const bars = screen.getByRole('slider');
    point('pointerdown', 63);
    point('pointerup', 63);
    expect(useDays.getState().span).toEqual({ from: day(0), to: day(-1) });
    // Dragged to the left: the earlier day is still the first one.
    point('pointerdown', 62);
    point('pointermove', 58);
    point('pointerup', 58);
    point('pointermove', 40);
    expect(useDays.getState().span).toEqual({ from: day(5), to: day(0) });
    expect(bars).toHaveAttribute('aria-valuetext', 'Oct 14 to Oct 18: 4 memories');
    fireEvent.click(screen.getByRole('button', { name: 'Every day' }));
    expect(useDays.getState().span).toBeNull();
    // The one day that is picked, pressed again.
    for (let i = 0; i < 2; i++) {
      point('pointerdown', 60);
      point('pointerup', 60);
    }
    expect(useDays.getState().span).toBeNull();
    vi.restoreAllMocks();
  });

  it('picks by keyboard, several with Shift, and Escape gives every day back', () => {
    render(<Days />);
    const bars = screen.getByRole('slider');
    fireEvent.keyDown(bars, { key: 'ArrowLeft' });
    expect(useDays.getState().span).toEqual({ from: day(0), to: day(-1) });
    fireEvent.keyDown(bars, { key: 'ArrowLeft' });
    fireEvent.keyDown(bars, { key: 'ArrowLeft', shiftKey: true });
    fireEvent.keyDown(bars, { key: 'ArrowLeft', shiftKey: true });
    expect(useDays.getState().span).toEqual({ from: day(3), to: day(0) });
    fireEvent.keyDown(bars, { key: 'Escape' });
    expect(useDays.getState().span).toBeNull();
  });

  it('starts from every day under the Time lens, which has a slider of its own', () => {
    useDays.setState({ span: { from: day(3), to: day(0) } });
    useMapStore.setState({ lens: 'time' });
    render(<Days />);
    expect(screen.getByRole('slider', { name: /up to this many days old/ })).toBeInTheDocument();
    expect(useDays.getState().span).toBeNull();
  });

  it('counts every memory for “Every day”, also those from before the strip, and what is stored after midnight while the page stays open', () => {
    render(<Days />);
    const bars = screen.getByRole('slider');
    expect(bars).toHaveAttribute('aria-valuetext', 'Every day, 5 memories');
    vi.setSystemTime(NOW + 86_400_000);
    const p = payload();
    p.nodes.push(node('late', { createdAt: new Date(NOW + 86_400_000).toISOString() }));
    act(() => useMapStore.setState({ payload: p, model: buildModel(p) }));
    expect(bars).toHaveAttribute('aria-valuetext', 'Every day, 6 memories');
  });

  it('is nothing before the map is there', () => {
    useMapStore.setState({ model: null });
    const { container } = render(<Days />);
    expect(container).toBeEmptyDOMElement();
  });
});
