import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { addDays, format, startOfDay } from 'date-fns';
import { useMapStore } from '../map/mapStore.js';
import { DAY_MS, dayCounts, spanDays } from '../map/lenses.js';
import { TYPE_NAME, TypeMark } from '../memory/MemoryRow.js';
import { daysFrom, inSpan, spanLabel, useDays } from './daysStore.js';
import './days.css';

/** The days shown, today last. */
const DAYS = 64;
/** The last days stand out: what is new. */
const WEEK = 7;
const TYPES = ['semantic', 'episodic', 'procedural'] as const;

/** Memories stored on each of the last local calendar days, today last. */
export function perDay(created: ArrayLike<number>, now: number, days: number): number[] {
  const today = startOfDay(now).getTime();
  const counts = new Array<number>(days).fill(0);
  for (let i = 0; i < created.length; i++) {
    // Rounded: a day with a clock change is an hour off.
    const ago = Math.round((today - startOfDay(created[i]!).getTime()) / DAY_MS);
    if (ago >= 0 && ago < days) counts[days - 1 - ago]!++;
  }
  return counts;
}

/**
 * The strip under the map: what was stored day by day, and how much of each
 * type. A day, or a span dragged over several, leaves only what was stored
 * then on the map and in the list. Under the Time lens the strip is the
 * lens's scrubber.
 */
export default function Days() {
  const model = useMapStore((s) => s.model);
  const lens = useMapStore((s) => s.lens);
  const cutDays = useMapStore((s) => s.cutDays);
  const setCut = useMapStore((s) => s.setCut);
  // Taken again with every new memory: a page left open overnight has a new today.
  const now = useMemo(() => (model ? Date.now() : 0), [model]);
  // The scrubber has no bars to show a span on: it starts from every day.
  useEffect(() => {
    if (lens === 'time') useDays.setState({ span: null });
  }, [lens]);
  if (!model) return null;
  return lens === 'time' ? (
    <TimeScrubber created={model.created} now={now} span={spanDays(model.created, now)} cut={cutDays} onCut={setCut} />
  ) : (
    <DayBars created={model.created} now={now} types={model.nodes} />
  );
}

function DayBars({ created, now, types }: { created: ArrayLike<number>; now: number; types: readonly { type: (typeof TYPES)[number] }[] }) {
  const span = useDays((s) => s.span);
  const marked = useDays((s) => s.marked);
  const chosen = useDays((s) => s.chosen);
  const note = useDays((s) => s.note);
  const [over, setOver] = useState<number | null>(null);
  /** The day a drag or a Shift selection started on, and the day it is at. */
  const from = useRef<number | null>(null);
  const [at, setAt] = useState(DAYS - 1);
  const [dragging, setDragging] = useState(false);
  const counts = useMemo(() => perDay(created, now, DAYS), [created, now]);
  const byType = useMemo(() => TYPES.map((type) => [type, types.filter((n) => n.type === type).length] as const), [types]);
  const top = Math.max(1, ...counts);
  const total = (list: number[]) => list.reduce((a, b) => a + b, 0).toLocaleString('en-US');
  const dateOf = (i: number) => addDays(startOfDay(now), i - DAYS + 1);
  const picked = (i: number) => inSpan(dateOf(i).getTime(), span);
  const pick = (a: number, b: number) => useDays.setState({ span: daysFrom(dateOf(a), dateOf(b)) });
  const clear = () => useDays.setState({ span: null });
  const dayAt = (event: { clientX: number; currentTarget: Element }) => {
    const box = event.currentTarget.getBoundingClientRect();
    return Math.min(DAYS - 1, Math.max(0, Math.floor(((event.clientX - box.left) / (box.width || 1)) * DAYS)));
  };

  // Escape gives every day back from anywhere, once nothing nearer took it.
  useEffect(() => {
    if (!span) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      const typing = (event.target as HTMLElement).closest?.('input, textarea, select, [contenteditable="true"]');
      if (event.key !== 'Escape' || event.defaultPrevented || typing || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      clear();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [span]);

  const onKey = (event: KeyboardEvent) => {
    const last = DAYS - 1;
    const next = { ArrowLeft: at - 1, ArrowRight: at + 1, PageUp: at + WEEK, PageDown: at - WEEK, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    // The first step lands on today, the day the strip ends with.
    const day = span ? Math.min(last, Math.max(0, next)) : at;
    if (!event.shiftKey || from.current === null) from.current = day;
    setAt(day);
    pick(from.current, day);
  };

  // A date under the first of a month and each week after it, where there is room.
  const ticks = counts.flatMap((_, i) => {
    const day = dateOf(i).getDate();
    return [1, 8, 15, 22].includes(day) && i < DAYS - 5 ? [i] : [];
  });
  // The map's own days step back while others are picked here.
  const marks = !span && marked.size > 0;
  const earlier = [...marked].reduce((sum, [day, n]) => (day < dateOf(0).getTime() ? sum + n : sum), 0);
  const markOf = (i: number) => {
    const day = dateOf(i).getTime();
    if (!marks || !marked.has(day)) return null;
    const own = chosen.has(day);
    const h = Math.max(1.5, (48 * counts[i]!) / top);
    // As high as its share of the day, never too low to be seen; the day of the one picked by hand is marked whole.
    return { own, height: own ? Math.max(h, 6) : Math.min(Math.max(h, 4), Math.max(4, (48 * marked.get(day)!) / top)) };
  };
  const shown = span ? `${spanLabel(span)}: ${total(counts.filter((_, i) => picked(i)))} memories` : `Every day, ${created.length.toLocaleString('en-US')} memories`;
  return (
    <>
      <header className="dy-head">
        <h2>Stored by day</h2>
        <span className="dy-over">
          {over !== null && !dragging ? `${format(dateOf(over), 'MMM d')}: ${counts[over]!.toLocaleString('en-US')}` : span ? shown : marks ? `Blue: ${note}${earlier > 0 ? `, ${earlier.toLocaleString('en-US')} earlier` : ''}` : ''}
        </span>
        {span && (
          <button type="button" aria-keyshortcuts="Escape" onClick={clear}>
            Every day
            <kbd aria-hidden="true">Esc</kbd>
          </button>
        )}
        {/* Of every day: beside a span they would seem to be its own. */}
        {!span && (
          <ul aria-label="Memories by type">
            {byType.map(([type, n]) => (
              <li key={type}>
                <TypeMark type={type} size={12} />
                {TYPE_NAME[type]} {n.toLocaleString('en-US')}
              </li>
            ))}
          </ul>
        )}
        <nav aria-label="Time and numbers">
          <a href="#/timeline">Timeline</a>
          <a href="#/insights">Numbers</a>
        </nav>
      </header>
      <svg
        className="dy-bars"
        viewBox={`0 0 ${DAYS} 50`}
        preserveAspectRatio="none"
        role="slider"
        tabIndex={0}
        aria-label={`Memories stored per day over the last ${DAYS} days. Arrow keys pick a day, with Shift several`}
        aria-valuemin={0}
        aria-valuemax={DAYS - 1}
        aria-valuenow={at}
        aria-valuetext={shown}
        onKeyDown={onKey}
        onPointerDown={(event) => {
          const day = dayAt(event);
          event.currentTarget.setPointerCapture?.(event.pointerId);
          setDragging(true);
          // The one day already picked, pressed again, gives every day back.
          const again = span && picked(day) && !(day > 0 && picked(day - 1)) && !(day < DAYS - 1 && picked(day + 1));
          from.current = again ? null : day;
          setAt(day);
          if (again) clear();
          else pick(day, day);
        }}
        onPointerMove={(event) => {
          const day = dayAt(event);
          setOver(day);
          if (!dragging || from.current === null || day === at) return;
          setAt(day);
          pick(from.current, day);
        }}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        onPointerLeave={() => setOver(null)}
      >
        {/* The whole height answers, not only the bars. */}
        <rect className="dy-hit" width={DAYS} height={50} />
        {counts.map((n, i) => {
          const h = n > 0 ? Math.max(1.5, (48 * n) / top) : 1;
          const mark = markOf(i);
          return (
            <g key={i}>
              <rect
                x={i + 0.08}
                width={0.84}
                y={50 - h}
                height={h}
                data-new={i >= DAYS - WEEK || undefined}
                data-over={i === over || undefined}
                data-picked={span ? picked(i) : undefined}
                data-back={marks || undefined}
              />
              {mark && <rect x={i + 0.08} width={0.84} y={50 - mark.height} height={mark.height} data-mark={mark.own ? 'own' : 'joined'} />}
            </g>
          );
        })}
      </svg>
      <div className="dy-ticks" aria-hidden="true">
        {counts.map((_, i) => {
          const mark = markOf(i);
          return mark?.own && <i key={i} style={{ left: `${(100 * (i + 0.5)) / DAYS}%`, bottom: `calc(100% + ${2 * mark.height}%)` }} />;
        })}
        {ticks.map((i) => (
          <span key={i} style={{ left: `${(100 * i) / DAYS}%` }}>
            {format(dateOf(i), 'MMM d')}
          </span>
        ))}
        <b>today</b>
      </div>
    </>
  );
}

/** At most this many bars; a longer span groups days into each. */
const MAX_BARS = 120;

/**
 * The Time lens's scrubber: memories stored per day as bars (today on the
 * right), and a slider for how many days back to show. Older memories fade
 * to a trace on the map.
 */
function TimeScrubber({
  created,
  now,
  span,
  cut,
  onCut,
}: {
  created: ArrayLike<number>;
  now: number;
  span: number;
  cut: number;
  onCut: (days: number) => void;
}) {
  const per = Math.max(1, Math.ceil(span / MAX_BARS));
  const bars = useMemo(() => {
    const days = dayCounts(created, now, span);
    const out: number[] = [];
    for (let i = 0; i < days.length; i += per) out.push(days.slice(i, i + per).reduce((a, b) => a + b, 0));
    return out;
  }, [created, now, span, per]);
  const top = Math.max(1, ...bars);
  const shown = dayCounts(created, now, Math.min(span, cut)).reduce((a, b) => a + b, 0);
  const w = 100 / bars.length;
  return (
    <div className="dy-scrub">
      <svg viewBox="0 0 100 26" preserveAspectRatio="none" aria-hidden="true">
        {bars.map((n, i) =>
          n > 0 ? (
            <rect
              key={i}
              x={100 - (i + 1) * w + w * 0.12}
              width={w * 0.76}
              y={26 - Math.max(2, 24 * Math.sqrt(n / top))}
              height={Math.max(2, 24 * Math.sqrt(n / top))}
              data-in={i * per < cut}
            />
          ) : null
        )}
      </svg>
      <input
        type="range"
        min={1}
        max={span}
        value={Math.min(cut, span)}
        onChange={(e) => onCut(Number(e.target.value))}
        aria-label="Show memories up to this many days old"
        aria-valuetext={`${cut} ${cut === 1 ? 'day' : 'days'}, ${shown} memories`}
      />
      <div className="dy-scrub-l">
        <span>{span} days ago</span>
        <span>
          <b>{shown.toLocaleString('en-US')}</b> {shown === 1 ? 'memory' : 'memories'} from the last <b>{cut}</b> {cut === 1 ? 'day' : 'days'}
        </span>
        <span>Today</span>
      </div>
    </div>
  );
}
