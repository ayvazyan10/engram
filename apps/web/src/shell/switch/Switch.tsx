import { useEffect, useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useRouteStore } from '../routeStore.js';
import { KNOTS, LINE_LENGTH, drawingAt, part } from './drawing.js';
import { SIDES, sideOf, type Side } from './sides.js';
import { dragTo, goTo, grab, prefersStill, release, useSwitch } from './switchStore.js';
import './switch.css';

/** Where a word starts when the drawing stands before it. */
const WORD_AT = 59;
const WORD_END = 13;
/** Less than this is a click, not a drag. */
const SLOP_PX = 4;
/** A hand still for this long lets go without a throw. */
const STILL_MS = 90;
/** How far the plate leans towards the side under the pointer. */
const LEAN_PX = 4;
const KEY_STEP: Record<string, 1 | -1> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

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

function mix(a: number, b: number, k: number): number {
  return a + (b - a) * k;
}

/**
 * The switch between the sides of the map: a plate in a slot. Click a side,
 * drag the plate along the row, or press V or an arrow key. Beside them (a
 * page, another map view) none is chosen, and the plate waits where the reader
 * came from. The side under the plate is wider than the others, because it
 * carries the drawing too.
 */
export default function Switch() {
  const at = sideOf(useRouteStore((s) => s.route));
  const resting = useSwitch((s) => s.to);
  const root = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  /** The click that ends a drag is not a choice. */
  const swallow = useRef(false);
  /** How far the plate goes from one side to the next, in px. */
  const travel = useRef(1);
  const lean = useRef<(to: number) => void>(() => {});

  // Moved outside React: one write per frame while something moves.
  useEffect(() => {
    const el = root.current!;
    const buttons = [...el.querySelectorAll<HTMLElement>('[data-side]')];
    const words = buttons.map((b) => b.firstElementChild as HTMLElement);
    const row = el.querySelector<HTMLElement>('.sw-row')!;
    const plate = el.querySelector<HTMLElement>('.sw-plate')!;
    const tile = el.querySelector<HTMLElement>('.sw-tile')!;
    const lines = [...el.querySelectorAll<SVGPathElement>('.sw-line')];
    const axis = el.querySelector<SVGPathElement>('.sw-axis')!;
    const core = el.querySelector<SVGCircleElement>('.sw-core')!;
    const knots = [...el.querySelectorAll<SVGCircleElement>('.sw-knot')];
    let open = 0;
    let closed = 0;
    let word: number[] = [];
    let leaning = 0;
    let leanTo = 0;
    let raf = 0;

    const draw = () => {
      const { p } = useSwitch.getState();
      const x = `translateX(${(p * closed + leaning).toFixed(2)}px)`;
      plate.style.transform = x;
      plate.style.width = `${open.toFixed(2)}px`;
      tile.style.transform = x;
      buttons.forEach((button, i) => {
        const under = Math.max(0, 1 - Math.abs(p - i));
        button.style.width = `${mix(closed, open, under).toFixed(2)}px`;
        // A word makes room for the drawing as the plate comes, and returns to the middle after it.
        const at = mix((closed - word[i]!) / 2, WORD_AT, part(under, 0.2, 0.85)) + (under === 1 ? leaning : 0);
        words[i]!.style.transform = `translateX(${at.toFixed(2)}px)`;
        button.toggleAttribute('data-under', i === Math.round(p));
      });
      const drawing = drawingAt(p);
      drawing.lines.forEach((line, k) => {
        lines[k]!.setAttribute('d', line.d);
        Object.assign(lines[k]!.style, { strokeDasharray: line.dash, strokeWidth: line.width.toFixed(2), fillOpacity: line.fill.toFixed(2) });
      });
      axis.style.strokeDasharray = `${drawing.core} 2`;
      axis.style.strokeDashoffset = String((drawing.core - 1) / 2);
      axis.style.opacity = String(drawing.core);
      core.setAttribute('r', (2.7 * drawing.core).toFixed(2));
      knots.forEach((knot) => knot.setAttribute('r', (2.3 * drawing.knots).toFixed(2)));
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
      word = words.map((w) => w.offsetWidth);
      // The word under the plate is set bolder: the widest of them all gives the plate its width, once.
      open = Math.max(open, ...word.map((w) => w + WORD_AT + WORD_END));
      closed = Math.max(0, (row.offsetWidth - open) / (SIDES.length - 1));
      travel.current = closed || 1;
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
      const over = SIDES.findIndex((s) => s.side === (event.target as HTMLElement).closest<HTMLElement>('[data-side]')?.dataset.side);
      const { p } = useSwitch.getState();
      // Only a plate at rest leans: one on its way goes there already.
      lean.current(event.pointerType === 'touch' || prefersStill() || over === -1 || !Number.isInteger(p) ? 0 : Math.sign(over - p));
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
    const step = KEY_STEP[event.key];
    if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const { side } = SIDES[Math.min(SIDES.length - 1, Math.max(0, resting + step))]!;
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
      <div className="sw-row">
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
      </div>
      <span className="sw-tile">
        <svg viewBox="0 0 46 30" width="46" height="30" aria-hidden="true" focusable="false">
          <path className="sw-axis" d="M25.6 1.4 20.4 28.6" pathLength={1} />
          {[0, 1, 2, 3].map((k) => (
            <path key={k} className="sw-line" pathLength={LINE_LENGTH} />
          ))}
          <circle className="sw-core" cx="23" cy="15" />
          {[KNOTS[0], KNOTS[2]].map(([x, y]) => (
            <circle key={x} className="sw-knot" cx={x} cy={y} />
          ))}
        </svg>
      </span>
    </div>
  );
}
