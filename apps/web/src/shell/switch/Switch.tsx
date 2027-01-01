import { useEffect, useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useRouteStore } from '../routeStore.js';
import { SIDES, sideOf, type Side } from './sides.js';
import { dragTo, goTo, grab, prefersStill, release, useSwitch } from './switchStore.js';
import './switch.css';

/** Where a word starts when the drawing stands before it. */
const WORD_AT = 59;
/** Less than this is a click, not a drag. */
const SLOP_PX = 4;
/** A hand still for this long lets go without a throw. */
const STILL_MS = 90;
/** How far the plate leans towards the side under the pointer. */
const LEAN_PX = 4;
const KEY_TO: Record<string, Side> = { ArrowRight: 'second', ArrowDown: 'second', ArrowLeft: 'relief', ArrowUp: 'relief' };

/** Four height lines round one summit, the steps between them even, as on a map. */
const HEIGHT_LINES = [
  [0.97, 0, 0, 1],
  [0.72, -1.6, -0.5, 0.95],
  [0.47, -3.2, -1, 0.8],
  [0.22, -4.6, -1.5, 0.5],
].map(([size, dx, dy, wobble]) => {
  const points = Array.from({ length: 48 }, (_, i) => {
    const t = (i / 48) * 2 * Math.PI;
    const r = 1 + wobble! * (0.13 * Math.cos(2 * t + 0.5) + 0.1 * Math.cos(3 * t - 0.9) + 0.045 * Math.cos(5 * t + 1.7));
    return `${(23 + dx! + 19.6 * size! * r * Math.cos(t)).toFixed(1)} ${(15 + dy! + 13.2 * size! * r * Math.sin(t)).toFixed(1)}`;
  });
  return `M${points.join('L')}Z`;
});

interface Drag {
  id: number;
  /** Where the hand and the plate were when the drag began. */
  x: number;
  p: number;
  moved: boolean;
  lastX: number;
  lastT: number;
  /** Crossings per ms, smoothed. */
  v: number;
}

function part(p: number, a: number, b: number): number {
  const t = Math.min(1, Math.max(0, (p - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function mix(a: number, b: number, k: number): number {
  return a + (b - a) * k;
}

/**
 * The switch between the two sides of the map: a plate in a slot. Click a
 * side, drag the plate, or press V or an arrow key. Beside the two sides (a
 * page, another map view) neither is chosen, and the plate waits where the
 * reader came from.
 */
export default function Switch() {
  const at = sideOf(useRouteStore((s) => s.route));
  const resting = useSwitch((s) => s.to);
  const root = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  /** The click that ends a drag is not a choice. */
  const swallow = useRef(false);
  /** The middles of the two sides, in px apart: a full crossing of the plate. */
  const travel = useRef(1);
  const lean = useRef<(to: number) => void>(() => {});

  // Moved outside React: one write per frame while something moves.
  useEffect(() => {
    const el = root.current!;
    const buttons = [...el.querySelectorAll<HTMLElement>('[data-side]')];
    const words = buttons.map((b) => b.firstElementChild as HTMLElement);
    const plate = el.querySelector<HTMLElement>('.sw-plate')!;
    const tile = el.querySelector<HTMLElement>('.sw-tile')!;
    let size = { x: [0, 0], w: [0, 0], word: [0, 0] };
    let leaning = 0;
    let leanTo = 0;
    let raf = 0;

    const draw = () => {
      const { p } = useSwitch.getState();
      const x = `translateX(${(mix(size.x[0]!, size.x[1]!, p) + leaning).toFixed(2)}px)`;
      plate.style.transform = x;
      plate.style.width = `${mix(size.w[0]!, size.w[1]!, part(p, 0, 1)).toFixed(2)}px`;
      tile.style.transform = x;
      // A word makes room for the drawing as the plate comes, and returns to the middle after it.
      const middle = (i: number) => (size.w[i]! - size.word[i]!) / 2;
      const at0 = mix(WORD_AT, middle(0), part(p, 0.15, 0.8)) + (p === 0 ? leaning : 0);
      const at1 = mix(middle(1), WORD_AT, part(p, 0.2, 0.85)) + (p === 1 ? leaning : 0);
      words[0]!.style.transform = `translateX(${at0.toFixed(2)}px)`;
      words[1]!.style.transform = `translateX(${at1.toFixed(2)}px)`;
      el.dataset.at = p > 0.5 ? 'second' : 'relief';
    };
    const settleLean = () => {
      leaning = Math.abs(leanTo - leaning) > 0.05 ? leaning + (leanTo - leaning) * 0.22 : leanTo;
      draw();
      raf = leaning === leanTo ? 0 : requestAnimationFrame(settleLean);
    };
    lean.current = (to) => {
      leanTo = to * LEAN_PX;
      if (leaning !== leanTo && !raf) raf = requestAnimationFrame(settleLean);
    };
    const measure = () => {
      size = { x: buttons.map((b) => b.offsetLeft), w: buttons.map((b) => b.offsetWidth), word: words.map((w) => w.offsetWidth) };
      travel.current = size.x[1]! + size.w[1]! / 2 - size.x[0]! - size.w[0]! / 2 || 1;
      draw();
    };
    measure();
    const observer = new ResizeObserver(measure);
    // The words too: a face that arrives late changes where they start.
    [el, ...words].forEach((e) => observer.observe(e));
    const unsubscribe = useSwitch.subscribe(draw);
    return () => {
      observer.disconnect();
      unsubscribe();
      cancelAnimationFrame(raf);
    };
  }, []);

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || event.pointerId !== d.id) {
      const over = (event.target as HTMLElement).closest<HTMLElement>('[data-side]')?.dataset.side;
      const { p } = useSwitch.getState();
      const to = over === 'second' && p === 0 ? 1 : over === 'relief' && p === 1 ? -1 : 0;
      lean.current(event.pointerType === 'touch' || prefersStill() ? 0 : to);
      return;
    }
    if (!d.moved) {
      if (Math.abs(event.clientX - d.x) < SLOP_PX) return;
      d.moved = true;
      d.x = event.clientX;
      d.p = useSwitch.getState().p;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      event.currentTarget.dataset.hand = 'drag';
      lean.current(0);
      grab();
      return;
    }
    const dt = Math.max(1, event.timeStamp - d.lastT);
    d.v = d.v * 0.6 + (0.4 * (event.clientX - d.lastX)) / dt / travel.current;
    d.lastT = event.timeStamp;
    d.lastX = event.clientX;
    dragTo(d.p + (event.clientX - d.x) / travel.current);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || event.pointerId !== d.id) return;
    drag.current = null;
    delete event.currentTarget.dataset.hand;
    if (!d.moved) return;
    swallow.current = true;
    setTimeout(() => (swallow.current = false));
    release(event.timeStamp - d.lastT > STILL_MS ? 0 : d.v);
  };

  const choose = (side: Side) => {
    lean.current(0);
    goTo(side);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const side = KEY_TO[event.key];
    if (!side || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    choose(side);
    root.current?.querySelector<HTMLElement>(`[data-side="${side}"]`)?.focus();
  };

  return (
    <div
      ref={root}
      className="sw"
      role="radiogroup"
      aria-label="Map view"
      data-away={at === null || undefined}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        drag.current = { id: event.pointerId, x: event.clientX, p: 0, moved: false, lastX: event.clientX, lastT: event.timeStamp, v: 0 };
        event.currentTarget.dataset.hand = 'press';
      }}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerLeave={(event) => {
        lean.current(0);
        // A press that slid off before it became a drag is over: its end is not seen here.
        if (drag.current && !drag.current.moved) {
          drag.current = null;
          delete event.currentTarget.dataset.hand;
        }
      }}
      onKeyDown={onKeyDown}
    >
      <span className="sw-plate" />
      {SIDES.map(({ side, label }, i) => (
        <button
          key={side}
          type="button"
          role="radio"
          data-side={side}
          aria-checked={at === side}
          aria-keyshortcuts="V"
          title={`${label} (V)`}
          tabIndex={(at === null ? resting === i : at === side) ? 0 : -1}
          onClick={() => {
            if (!swallow.current) choose(side);
          }}
        >
          <span>{label}</span>
        </button>
      ))}
      <span className="sw-tile">
        <svg viewBox="0 0 46 30" width="46" height="30" aria-hidden="true" focusable="false">
          {HEIGHT_LINES.map((d) => (
            <path key={d} d={d} />
          ))}
        </svg>
      </span>
    </div>
  );
}
