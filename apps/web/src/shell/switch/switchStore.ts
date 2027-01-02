import { create } from 'zustand';
import { parseHash, toHash, useRouteStore, type Route } from '../routeStore.js';
import { DEFAULT_SIDE, SIDES, mapView, onMap, placeOf, sideOf, type Side } from './sides.js';

const LAST = SIDES.length - 1;
/** From one side to the next; a longer or a shorter way takes the square root of its length. */
const CROSSING_MS = 1100;
const SHORTEST_MS = 320;
/** A hand faster than this (crossings per ms) throws the plate to the next side. */
const THROW = 0.0022;

interface SwitchState {
  /**
   * Where the plate is along the row: 0 on the first side, 1 on the second and
   * so on, and between them while it moves. Written once per frame then, so
   * read it per frame with `useSwitch.subscribe` or `getState`. A component
   * that renders selects a fact that flips at a side (`(s) => s.p > 1`), never
   * `p` itself.
   */
  p: number;
  /** The side it moves to, or rests on. */
  to: number;
  /** A hand holds the plate, and `p` follows it. */
  dragging: boolean;
  /** Where the map was left, as a hash, so that leaving a page returns there. */
  place: string;
}

const first = useRouteStore.getState().route;

export const useSwitch = create<SwitchState>(() => {
  const end = placeOf(sideOf(first) ?? DEFAULT_SIDE);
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

function clamp(x: number, a = 0, b = LAST): number {
  return x < a ? a : x > b ? b : x;
}

function tick(now: number): void {
  raf = 0;
  if (!run) return;
  run.t0 ??= now;
  const { to } = useSwitch.getState();
  const t = clamp((now - run.t0) / run.ms, 0, 1);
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
  const t = clamp((performance.now() - run.t0) / run.ms, 0, 1);
  return ((6 * t - 6 * t * t) * (useSwitch.getState().to - run.from) + (1 - 4 * t + 3 * t * t) * run.v) / run.ms;
}

/** Rests on a side at once: after a page, or under reduced motion. */
function jump(to: number): void {
  run = null;
  useSwitch.setState({ p: to, to, dragging: false });
}

function head(to: number, v = speed()): void {
  const state = useSwitch.getState();
  if (to === state.to && (run || state.p === to)) return;
  if (prefersStill() || state.p === to) {
    jump(to);
    return;
  }
  const ms = Math.max(SHORTEST_MS, CROSSING_MS * Math.sqrt(Math.abs(to - state.p)));
  run = { from: state.p, v: clamp(v * ms, -2.4, 2.4), ms, t0: null };
  useSwitch.setState({ to });
  if (!raf) raf = requestAnimationFrame(tick);
}

/* ─── The address holds the side, so links and Back work ─── */

/** The same route on a side. */
function onSide(route: Route, side: Side): Route {
  const { view: _view, ...params } = route.params;
  return { ...route, params: side === DEFAULT_SIDE ? params : { ...params, view: side } };
}

/** To a side, with the open memory or the answer; from a page, to the map as it was left. */
export function goTo(side: Side): void {
  const { route, navigate } = useRouteStore.getState();
  if (sideOf(route) === side) {
    head(placeOf(side));
    return;
  }
  navigate(toHash(onSide(onMap(route) ? route : parseHash(useSwitch.getState().place), side)));
}

/** Makes sure the map is there to show something on. Every side can, and the flat map, so the reader stays there; from a page, or a view in the map's place, the default side opens. An answer is left. */
export function showMap(): void {
  const { route, navigate } = useRouteStore.getState();
  if (route.name === 'map' && !mapView(route)) return;
  const side = mapView(route) ? null : sideOf(route);
  navigate(toHash(onSide({ name: 'map', sub: null, params: {} }, side ?? DEFAULT_SIDE)));
}

/** V: the next side, from the last one the first; or from a page back to the map as it was left. */
export function toggleSide(): void {
  const { route, navigate } = useRouteStore.getState();
  const { to, place } = useSwitch.getState();
  if (!onMap(route)) navigate(place);
  else goTo(SIDES[sideOf(route) === null ? to : (to + 1) % SIDES.length]!.side);
}

useRouteStore.subscribe(({ route, setParam }, { route: before }) => {
  if (route.name === 'recall' && before.name === 'map' && !route.params.view) {
    // A question is answered on the side it was asked from, if that is drawn by the map.
    const from = mapView(before) ? null : sideOf(before);
    if (from && from !== DEFAULT_SIDE) {
      setParam('view', from);
      return;
    }
  }
  if (route.name === 'map') useSwitch.setState({ place: toHash(route) });
  // Turned inside an answer, the map is found on that side when the answer is left.
  else if (route.name === 'recall' && sideOf(route)) useSwitch.setState((s) => ({ place: toHash(onSide(parseHash(s.place), sideOf(route)!)) }));
  const side = sideOf(route);
  const was = sideOf(before);
  if (side === was) return;
  if (side && was) head(placeOf(side));
  else jump(side ? placeOf(side) : useSwitch.getState().to);
});

/* ─── The hand ─── */

export function grab(): void {
  run = null;
  useSwitch.setState({ dragging: true });
}

export function dragTo(p: number): void {
  useSwitch.setState({ p: clamp(p) });
}

/** Lets go with a speed: a throw goes to the next side that way, a rest to the nearest. */
export function release(v: number): void {
  const { p } = useSwitch.getState();
  useSwitch.setState({ dragging: false });
  const to = clamp(v > THROW ? Math.floor(p) + 1 : v < -THROW ? Math.ceil(p) - 1 : Math.round(p));
  head(to, v);
  goTo(SIDES[to]!.side);
}
