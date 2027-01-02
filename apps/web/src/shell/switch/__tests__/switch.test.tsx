import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import Switch from '../Switch.js';
import { drawingAt } from '../drawing.js';
import { mapView, sideOf } from '../sides.js';
import { dragTo, goTo, grab, release, showMap, toggleSide, useSwitch } from '../switchStore.js';
import { parseHash, useRouteStore } from '../../routeStore.js';

/** Frames by hand: the movement is asked for its place at exact moments. */
let now = 0;
let frames: FrameRequestCallback[] = [];
function pass(ms: number) {
  const end = now + ms;
  while (now < end) {
    now = Math.min(end, now + 16);
    const due = frames;
    frames = [];
    act(() => due.forEach((f) => f(now)));
  }
}

const p = () => useSwitch.getState().p;
const hash = () => window.location.hash;

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  // By way of a page, so that whatever ran in the last test rests.
  useRouteStore.setState({ route: parseHash('#/settings') });
  useRouteStore.getState().navigate('#/?view=relief');
  pass(16);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the sides', () => {
  it('reads the side from the route, and the default from a route that names none', () => {
    expect(sideOf(parseHash('#/'))).toBe('galaxy');
    expect(sideOf(parseHash('#/?view=crystal'))).toBe('galaxy');
    expect(sideOf(parseHash('#/?view=relief'))).toBe('relief');
    expect(sideOf(parseHash('#/?view=links'))).toBe('links');
    expect(sideOf(parseHash('#/?view=galaxy'))).toBe('galaxy');
    expect(['sky', 'river', 'flat'].map((view) => sideOf(parseHash(`#/?view=${view}`)))).toEqual([null, null, null]);
    expect(sideOf(parseHash('#/review'))).toBeNull();
  });

  it('tells the views that take the map’s place from those the map draws', () => {
    expect(['sky', 'pulse'].map((view) => mapView(parseHash(`#/?view=${view}`)))).toEqual(['sky', 'pulse']);
    expect(['', '?view=galaxy', '?view=links', '?view=flat', '?view=crystal'].map((query) => mapView(parseHash(`#/${query}`)))).toEqual([null, null, null, null, null]);
    expect(mapView(parseHash('#/settings?view=sky'))).toBeNull();
  });
});

describe('the movement', () => {
  it('runs from side to side in its time, and the address changes at once', () => {
    act(() => goTo('links'));
    expect(hash()).toBe('#/?view=links');
    expect(p()).toBe(1);
    pass(560);
    expect(p()).toBeGreaterThan(1.3);
    expect(p()).toBeLessThan(1.7);
    pass(600);
    expect(p()).toBe(2);
  });

  it('passes over the middle side without a stop', () => {
    act(() => goTo('galaxy'));
    pass(1200);
    expect(p()).toBe(0);
    act(() => goTo('links'));
    const seen: number[] = [];
    for (let i = 0; i < 100; i++) {
      pass(16);
      seen.push(p());
    }
    expect(p()).toBe(2);
    const steps = seen.map((v, i) => v - (seen[i - 1] ?? 0));
    const middle = seen.findIndex((v) => v >= 1);
    expect(steps[middle]!).toBeGreaterThan(0.02);
    expect(hash()).toBe('#/?view=links');
  });

  it('turns round half way without a jump, still moving the old way for a moment', () => {
    act(() => goTo('links'));
    pass(520);
    const turn = p();
    act(() => goTo('relief'));
    pass(32);
    expect(p()).toBeGreaterThanOrEqual(turn);
    expect(p() - turn).toBeLessThan(0.15);
    pass(1200);
    expect(p()).toBe(1);
    expect(hash()).toBe('#/?view=relief');
  });

  it('follows Back and a typed address as it follows a click', () => {
    act(() => {
      window.history.replaceState(null, '', '#/?view=links');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    pass(1200);
    expect(p()).toBe(2);
  });

  it('is there at once under reduced motion, and after a page', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    act(() => goTo('links'));
    expect(p()).toBe(2);
    act(() => useRouteStore.getState().navigate('/timeline'));
    act(() => useRouteStore.getState().navigate('/'));
    expect(p()).toBe(0);
  });

  it('keeps the open memory on every side, goes round with V, and returns from a page to the map as it was left', () => {
    act(() => useRouteStore.getState().navigate('#/?m=a&view=relief'));
    act(() => toggleSide());
    expect(hash()).toBe('#/?m=a&view=links');
    act(() => useRouteStore.getState().navigate('/settings'));
    act(() => toggleSide());
    expect(hash()).toBe('#/?m=a&view=links');
    act(() => toggleSide());
    expect(hash()).toBe('#/?m=a');
    act(() => toggleSide());
    expect(hash()).toBe('#/?m=a&view=relief');
  });
});

describe('what every side can show', () => {
  const go = (to: string) => act(() => useRouteStore.getState().navigate(to));

  it('opens on the side the reader is on, and on the default from a page or a view in the map’s place', () => {
    for (const [from, to] of [['#/?view=links', '#/?view=links'], ['#/?view=relief', '#/?view=relief'], ['#/?view=flat', '#/?view=flat'], ['#/?view=river', '#/'], ['/settings', '#/'], ['#/', '#/']] as const) {
      go(from);
      act(() => showMap());
      expect([from, hash()]).toEqual([from, to]);
    }
  });

  it('answers a question on the side it was asked from, turns with the answer, and is found there when it is left', () => {
    go('#/?view=links');
    go('/recall?q=releases');
    expect(hash()).toBe('#/recall?q=releases&view=links');
    expect(sideOf(useRouteStore.getState().route)).toBe('links');
    act(() => goTo('relief'));
    expect(hash()).toBe('#/recall?q=releases&view=relief');
    expect(useSwitch.getState().place).toBe('#/?view=relief');
    act(() => goTo('links'));
    expect(useSwitch.getState().place).toBe('#/?view=links');
    act(() => showMap());
    expect(hash()).toBe('#/?view=links');
    go('/settings');
    go('/recall');
    expect(hash()).toBe('#/recall');
  });
});

describe('the hand', () => {
  it('stays where it is held, and goes to the nearest side when let go', () => {
    act(() => grab());
    act(() => dragTo(1.4));
    pass(500);
    expect(p()).toBe(1.4);
    expect(useSwitch.getState().dragging).toBe(true);
    act(() => release(0));
    pass(1200);
    expect(p()).toBe(1);
    expect(hash()).toBe('#/?view=relief');

    act(() => grab());
    act(() => dragTo(0.3));
    act(() => release(0));
    expect(hash()).toBe('#/');
    pass(1200);
    expect(p()).toBe(0);
  });

  it('goes to the next side where it is thrown, and never past the end', () => {
    act(() => grab());
    act(() => dragTo(1.2));
    act(() => release(0.01));
    for (let i = 0; i < 80; i++) {
      pass(16);
      expect(p()).toBeLessThanOrEqual(2);
    }
    expect(p()).toBe(2);
    act(() => grab());
    act(() => dragTo(1.8));
    act(() => release(-0.01));
    expect(hash()).toBe('#/?view=relief');
  });
});

describe('the drawing', () => {
  it('is height lines on the relief, dots round an axis on the galaxy, cords between knots on the links', () => {
    expect(drawingAt(1)).toMatchObject({ core: 0, knots: 0 });
    expect(drawingAt(1).lines.every((l) => l.dash === 'none' && l.fill === 1)).toBe(true);
    expect(drawingAt(0)).toMatchObject({ core: 1, knots: 0 });
    expect(drawingAt(0).lines.every((l) => l.dash.startsWith('0.01 '))).toBe(true);
    expect(drawingAt(2)).toMatchObject({ core: 0, knots: 1 });
    // Every cord ends where it began: it was a closed line.
    for (const { d } of drawingAt(2).lines) expect(d.slice(1, d.indexOf('L'))).toBe(d.slice(d.lastIndexOf('L') + 1));
  });
});

describe('Switch', () => {
  const sides = () => screen.getAllByRole('radio');

  it('is one stop with three sides, and says which one is chosen', () => {
    render(<Switch />);
    expect(screen.getByRole('radiogroup', { name: 'Map view' })).toBeInTheDocument();
    expect(sides().map((s) => [s.textContent, s.getAttribute('aria-checked'), s.tabIndex])).toEqual([['Galaxy', 'false', -1], ['Relief', 'true', 0], ['Links', 'false', -1]]);
    fireEvent.click(screen.getByRole('radio', { name: 'Links' }));
    expect(sides().map((s) => s.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true']);
    expect(hash()).toBe('#/?view=links');
  });

  it('chooses none on a page, and stays reachable', () => {
    useRouteStore.getState().navigate('/review');
    render(<Switch />);
    expect(sides().map((s) => s.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false']);
    expect(sides().map((s) => s.tabIndex)).toEqual([-1, 0, -1]);
    fireEvent.click(screen.getByRole('radio', { name: 'Relief' }));
    expect(useRouteStore.getState().route.name).toBe('map');
  });

  it('moves with the arrow keys, and the focus with it', () => {
    render(<Switch />);
    sides()[1]!.focus();
    fireEvent.keyDown(sides()[1]!, { key: 'ArrowRight' });
    expect(hash()).toBe('#/?view=links');
    expect(screen.getByRole('radio', { name: 'Links' })).toHaveFocus();
    fireEvent.keyDown(sides()[2]!, { key: 'ArrowRight' });
    fireEvent.keyDown(sides()[2]!, { key: 'ArrowLeft', ctrlKey: true });
    expect(hash()).toBe('#/?view=links');
    fireEvent.keyDown(sides()[2]!, { key: 'ArrowLeft' });
    fireEvent.keyDown(sides()[1]!, { key: 'ArrowLeft' });
    expect(hash()).toBe('#/');
    expect(screen.getByRole('radio', { name: 'Galaxy' })).toHaveFocus();
  });

  it('is dragged, and the click that ends a drag chooses nothing', () => {
    // jsdom has no PointerEvent, so an event would carry neither a button nor a place.
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 0;
      }
    });
    // Words 50 wide give a plate of 122; the row's other 200 are the way from side to side.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.className === 'sw-row' ? 322 : 50;
    });
    render(<Switch />);
    const group = screen.getByRole('radiogroup');
    fireEvent.pointerDown(sides()[1]!, { pointerId: 1, button: 0, clientX: 150 });
    fireEvent.pointerMove(group, { pointerId: 1, clientX: 152 });
    expect(useSwitch.getState().dragging).toBe(false);
    fireEvent.pointerMove(group, { pointerId: 1, clientX: 160 });
    fireEvent.pointerMove(group, { pointerId: 1, clientX: 180 });
    expect(p()).toBeCloseTo(1.2);
    fireEvent.pointerMove(group, { pointerId: 1, clientX: 80 });
    expect(p()).toBeCloseTo(0.2);
    expect(document.querySelector<HTMLElement>('.sw-plate')!.style.transform).toBe('translateX(20.00px)');
    expect(sides().map((s) => s.style.width)).toEqual(['117.6px', '104.4px', '100px']);
    fireEvent.pointerUp(group, { pointerId: 1, clientX: 80 });
    fireEvent.click(sides()[1]!);
    expect(hash()).toBe('#/');
  });
});
