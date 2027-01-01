import { create } from 'zustand';
import { parseHash, toHash, useRouteStore } from '../routeStore.js';
import { SIDES, sideOf, type Side } from './sides.js';

const END: Record<Side, 0 | 1> = { relief: 0, second: 1 };
/** A full crossing; a shorter way takes the square root of its share. */
const CROSSING_MS = 660;
const SHORTEST_MS = 240;
/** A hand faster than this (crossings per ms) throws the plate to the far side. */
const THROW = 0.0016;

interface SwitchState {
  /**
   * How far the switch is between its sides: 0 is the first, 1 the second.
   * Written once per frame while something moves, so read it per frame with
   * `useSwitch.subscribe` or `getState`. A component that renders selects a
   * fact that flips at the ends (`(s) => s.p > 0`), never `p` itself.
   */
  p: number;
  /** The side it moves to, or rests on. */
  to: 0 | 1;
  /** A hand holds the plate, and `p` follows it. */
  dragging: boolean;
  /** Where the map was left, as a hash, so that leaving a page returns there. */
  place: string;
}

const first = useRouteStore.getState().route;

export const useSwitch = create<SwitchState>(() => {
  const end = END[sideOf(first) ?? 'relief'];
  return { p: end, to: end, dragging: false, place: first.name === 'map' ? toHash(first) : '#/' };
});

export function prefersStill(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/* ─── Time: one curve that keeps the speed of the hand and can turn round anywhere ─── */

interface Run {
  from: number;
  /** The speed it starts with, in crossings per run. */
  v: number;
  ms: number;
  t0: number | null;
}

let run: Run | null = null;
let raf = 0;

function clamp(x: number, a = 0, b = 1): number {
  return x < a ? a : x > b ? b : x;
}

function tick(now: number): void {
  raf = 0;
  if (!run) return;
  run.t0 ??= now;
  const { to } = useSwitch.getState();
  const t = clamp((now - run.t0) / run.ms);
  if (t >= 1) {
    run = null;
    useSwitch.setState({ p: to });
    return;
  }
  useSwitch.setState({ p: clamp(run.from + (to - run.from) * t * t * (3 - 2 * t) + run.v * t * (1 - t) * (1 - t)) });
  raf = requestAnimationFrame(tick);
}

/** Crossings per ms at this moment, so a turn half way starts at the speed it has. */
function speed(): number {
  if (!run || run.t0 === null) return 0;
  const t = clamp((performance.now() - run.t0) / run.ms);
  return ((6 * t - 6 * t * t) * (useSwitch.getState().to - run.from) + (1 - 4 * t + 3 * t * t) * run.v) / run.ms;
}

/** Rests on a side at once: after a page, or under reduced motion. */
function jump(to: 0 | 1): void {
  run = null;
  useSwitch.setState({ p: to, to, dragging: false });
}

function head(to: 0 | 1, v = speed()): void {
  const state = useSwitch.getState();
  if (to === state.to && (run || state.p === to)) return;
  if (prefersStill() || state.p === to) {
    jump(to);
    return;
  }
  const ms = clamp(CROSSING_MS * Math.sqrt(Math.abs(to - state.p)), SHORTEST_MS, CROSSING_MS);
  run = { from: state.p, v: clamp(v * ms, -2.4, 2.4), ms, t0: null };
  useSwitch.setState({ to });
  if (!raf) raf = requestAnimationFrame(tick);
}

/* ─── The address holds the side, so links and Back work ─── */

/** To a side, with the open memory; from a page, to the map as it was left. */
export function goTo(side: Side): void {
  const { route, navigate } = useRouteStore.getState();
  if (sideOf(route) === side) {
    head(END[side]);
    return;
  }
  const { params } = parseHash(useSwitch.getState().place);
  delete params.view;
  const view = SIDES.find((s) => s.side === side)!.view;
  navigate(toHash({ name: 'map', sub: null, params: view === null ? params : { ...params, view } }));
}

/** V: the other side, or from a page back to the map as it was left. */
export function toggleSide(): void {
  const { route, navigate } = useRouteStore.getState();
  const { to, place } = useSwitch.getState();
  if (route.name !== 'map') navigate(place);
  else if (sideOf(route) === null) goTo(to === 1 ? 'second' : 'relief');
  else goTo(to === 1 ? 'relief' : 'second');
}

useRouteStore.subscribe(({ route }, { route: before }) => {
  if (route.name === 'map') useSwitch.setState({ place: toHash(route) });
  const side = sideOf(route);
  const was = sideOf(before);
  if (side === was) return;
  if (side && was) head(END[side]);
  else jump(side ? END[side] : useSwitch.getState().to);
});

/* ─── The hand ─── */

export function grab(): void {
  run = null;
  useSwitch.setState({ dragging: true });
}

export function dragTo(p: number): void {
  useSwitch.setState({ p: clamp(p) });
}

/** Lets go with a speed: a throw goes where it was thrown, a rest to the nearer side. */
export function release(v: number): void {
  const { p } = useSwitch.getState();
  useSwitch.setState({ dragging: false });
  const side = v > THROW ? 'second' : v < -THROW ? 'relief' : p > 0.5 ? 'second' : 'relief';
  head(END[side], v);
  goTo(side);
}
