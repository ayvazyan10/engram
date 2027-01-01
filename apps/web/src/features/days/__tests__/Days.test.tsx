import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import Days, { perDay } from '../Days.js';
import { useMapStore } from '../../map/mapStore.js';
import { buildModel } from '../../map/lib/model.js';
import { NOW, payload } from '../../map/__tests__/payload.js';
import { parseHash, useRouteStore } from '../../../shell/routeStore.js';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  useRouteStore.setState({ route: parseHash('#/') });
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
    expect(screen.getByRole('img', { name: /Memories stored per day over the last 64 days, \d+ in all/ })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Memories by type' })).toHaveTextContent(/Semantic \d+Episodic \d+Procedural \d+/);
    expect(screen.getByRole('link', { name: 'Timeline' })).toHaveAttribute('href', '#/timeline');
    expect(screen.getByRole('link', { name: 'Numbers' })).toHaveAttribute('href', '#/insights');
  });

  it('opens the Timeline at the day that was clicked', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 640 } as DOMRect);
    render(<Days />);
    fireEvent.click(screen.getByRole('img'), { clientX: 635 });
    const { route } = useRouteStore.getState();
    const today = new Date(NOW);
    expect(route.name).toBe('timeline');
    expect(route.params.before).toBe(`${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`);
    vi.restoreAllMocks();
  });

  it('is nothing before the map is there', () => {
    useMapStore.setState({ model: null });
    const { container } = render(<Days />);
    expect(container).toBeEmptyDOMElement();
  });
});
