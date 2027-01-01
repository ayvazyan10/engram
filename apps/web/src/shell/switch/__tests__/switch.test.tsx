import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import Switch from '../Switch.js';
import { sideOf } from '../sides.js';
import { dragTo, goTo, grab, release, toggleSide, useSwitch } from '../switchStore.js';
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
  useRouteStore.getState().navigate('#/');
  pass(16);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sideOf', () => {
  it('reads the side from the route: the map, the second view, or neither', () => {
    expect(sideOf(parseHash('#/'))).toBe('relief');
    expect(sideOf(parseHash('#/?view=crystal'))).toBe('relief');
    expect(sideOf(parseHash('#/?view=sky'))).toBe('second');
    expect(sideOf(parseHash('#/?view=river'))).toBeNull();
    expect(sideOf(parseHash('#/review'))).toBeNull();
  });
});

describe('the movement', () => {
  it('runs from side to side in its time, and the address changes at once', () => {
    act(() => goTo('second'));
    expect(hash()).toBe('#/?view=sky');
    expect(p()).toBe(0);
    pass(340);
    expect(p()).toBeGreaterThan(0.3);
    expect(p()).toBeLessThan(0.7);
    pass(400);
    expect(p()).toBe(1);
  });

  it('turns round half way without a jump, still moving the old way for a moment', () => {
    act(() => goTo('second'));
    pass(320);
    const turn = p();
    act(() => goTo('relief'));
    pass(32);
    expect(p()).toBeGreaterThanOrEqual(turn);
    expect(p() - turn).toBeLessThan(0.15);
    pass(700);
    expect(p()).toBe(0);
    expect(hash()).toBe('#/');
  });

  it('follows Back and a typed address as it follows a click', () => {
    act(() => {
      window.history.replaceState(null, '', '#/?view=sky');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    pass(800);
    expect(p()).toBe(1);
  });

  it('is there at once under reduced motion, and after a page', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    act(() => goTo('second'));
    expect(p()).toBe(1);
    act(() => useRouteStore.getState().navigate('/timeline'));
    act(() => useRouteStore.getState().navigate('/'));
    expect(p()).toBe(0);
  });

  it('keeps the open memory on the other side, and returns from a page to the map as it was left', () => {
    act(() => useRouteStore.getState().navigate('#/?m=a'));
    act(() => toggleSide());
    expect(hash()).toBe('#/?m=a&view=sky');
    act(() => useRouteStore.getState().navigate('/settings'));
    act(() => toggleSide());
    expect(hash()).toBe('#/?m=a&view=sky');
    act(() => toggleSide());
    expect(hash()).toBe('#/?m=a');
  });
});

describe('the hand', () => {
  it('stays where it is held, and goes to the nearer side when let go', () => {
    act(() => grab());
    act(() => dragTo(0.4));
    pass(500);
    expect(p()).toBe(0.4);
    expect(useSwitch.getState().dragging).toBe(true);
    act(() => release(0));
    pass(800);
    expect(p()).toBe(0);
    expect(hash()).toBe('#/');

    act(() => grab());
    act(() => dragTo(0.6));
    act(() => release(0));
    expect(hash()).toBe('#/?view=sky');
    pass(800);
    expect(p()).toBe(1);
  });

  it('goes where it is thrown, and never past the end', () => {
    act(() => grab());
    act(() => dragTo(0.2));
    act(() => release(0.01));
    for (let i = 0; i < 50; i++) {
      pass(16);
      expect(p()).toBeLessThanOrEqual(1);
    }
    expect(p()).toBe(1);
  });
});

describe('Switch', () => {
  const sides = () => screen.getAllByRole('radio');

  it('is one stop with two sides, and says which one is chosen', () => {
    render(<Switch />);
    expect(screen.getByRole('radiogroup', { name: 'Map view' })).toBeInTheDocument();
    expect(sides().map((s) => [s.textContent, s.getAttribute('aria-checked'), s.tabIndex])).toEqual([['Relief', 'true', 0], ['Sky', 'false', -1]]);
    fireEvent.click(screen.getByRole('radio', { name: 'Sky' }));
    expect(sides().map((s) => s.getAttribute('aria-checked'))).toEqual(['false', 'true']);
    expect(hash()).toBe('#/?view=sky');
  });

  it('chooses neither on a page, and stays reachable', () => {
    useRouteStore.getState().navigate('/review');
    render(<Switch />);
    expect(sides().map((s) => s.getAttribute('aria-checked'))).toEqual(['false', 'false']);
    expect(sides().map((s) => s.tabIndex)).toEqual([0, -1]);
    fireEvent.click(screen.getByRole('radio', { name: 'Relief' }));
    expect(useRouteStore.getState().route.name).toBe('map');
  });

  it('moves with the arrow keys, and the focus with it', () => {
    render(<Switch />);
    sides()[0]!.focus();
    fireEvent.keyDown(sides()[0]!, { key: 'ArrowRight' });
    expect(hash()).toBe('#/?view=sky');
    expect(screen.getByRole('radio', { name: 'Sky' })).toHaveFocus();
    fireEvent.keyDown(sides()[1]!, { key: 'ArrowLeft', ctrlKey: true });
    expect(hash()).toBe('#/?view=sky');
    fireEvent.keyDown(sides()[1]!, { key: 'ArrowLeft' });
    expect(hash()).toBe('#/');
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
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.side === 'second' ? 150 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(150);
    render(<Switch />);
    const group = screen.getByRole('radiogroup');
    fireEvent.pointerDown(sides()[0]!, { pointerId: 1, button: 0, clientX: 10 });
    fireEvent.pointerMove(group, { pointerId: 1, clientX: 12 });
    expect(useSwitch.getState().dragging).toBe(false);
    fireEvent.pointerMove(group, { pointerId: 1, clientX: 20 });
    fireEvent.pointerMove(group, { pointerId: 1, clientX: 50 });
    expect(p()).toBeCloseTo(0.2);
    fireEvent.pointerMove(group, { pointerId: 1, clientX: 140 });
    expect(p()).toBeCloseTo(0.8);
    expect(document.querySelector<HTMLElement>('.sw-plate')!.style.transform).toBe('translateX(120.00px)');
    fireEvent.pointerUp(group, { pointerId: 1, clientX: 140 });
    fireEvent.click(sides()[0]!);
    expect(hash()).toBe('#/?view=sky');
  });
});
