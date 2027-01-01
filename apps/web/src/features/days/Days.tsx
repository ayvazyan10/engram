import { useMemo, useState } from 'react';
import { addDays, format, startOfDay } from 'date-fns';
import { useRouteStore } from '../../shell/routeStore.js';
import { useMapStore } from '../map/mapStore.js';
import { DAY_MS, dayCounts, spanDays } from '../map/lenses.js';
import { TYPE_NAME, TypeMark } from '../memory/MemoryRow.js';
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
 * type. A day opens the Timeline there. Under the Time lens the strip is the
 * lens's scrubber.
 */
export default function Days() {
  const model = useMapStore((s) => s.model);
  const lens = useMapStore((s) => s.lens);
  const cutDays = useMapStore((s) => s.cutDays);
  const setCut = useMapStore((s) => s.setCut);
  const [now] = useState(() => Date.now());
  if (!model) return null;
  return lens === 'time' ? (
    <TimeScrubber created={model.created} now={now} span={spanDays(model.created, now)} cut={cutDays} onCut={setCut} />
  ) : (
    <DayBars created={model.created} now={now} types={model.nodes} />
  );
}

function DayBars({ created, now, types }: { created: ArrayLike<number>; now: number; types: readonly { type: (typeof TYPES)[number] }[] }) {
  const navigate = useRouteStore((s) => s.navigate);
  const [over, setOver] = useState<number | null>(null);
  const counts = useMemo(() => perDay(created, now, DAYS), [created, now]);
  const byType = useMemo(() => TYPES.map((type) => [type, types.filter((n) => n.type === type).length] as const), [types]);
  const top = Math.max(1, ...counts);
  const dateOf = (i: number) => addDays(startOfDay(now), i - DAYS + 1);
  const dayAt = (event: { clientX: number; currentTarget: Element }) => {
    const box = event.currentTarget.getBoundingClientRect();
    return Math.min(DAYS - 1, Math.max(0, Math.floor(((event.clientX - box.left) / (box.width || 1)) * DAYS)));
  };
  // A date under the first of a month and each week after it, where there is room.
  const ticks = counts.flatMap((_, i) => {
    const day = dateOf(i).getDate();
    return [1, 8, 15, 22].includes(day) && i < DAYS - 5 ? [i] : [];
  });
  return (
    <>
      <header className="dy-head">
        <h2>Stored by day</h2>
        <span className="dy-over">{over !== null && `${format(dateOf(over), 'd MMM')}: ${counts[over]!.toLocaleString('en-US')}`}</span>
        <ul aria-label="Memories by type">
          {byType.map(([type, n]) => (
            <li key={type}>
              <TypeMark type={type} size={12} />
              {TYPE_NAME[type]} {n.toLocaleString('en-US')}
            </li>
          ))}
        </ul>
        <nav aria-label="Time and numbers">
          <a href="#/timeline">Timeline</a>
          <a href="#/insights">Numbers</a>
        </nav>
      </header>
      {/* The Timeline link is the keyboard's way to a date; the bars are a short cut for the pointer. */}
      <svg
        className="dy-bars"
        viewBox={`0 0 ${DAYS} 50`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Memories stored per day over the last ${DAYS} days, ${counts.reduce((a, b) => a + b, 0).toLocaleString('en-US')} in all`}
        onPointerMove={(event) => setOver(dayAt(event))}
        onPointerLeave={() => setOver(null)}
        onClick={(event) => navigate(`/timeline?before=${format(dateOf(dayAt(event)), 'yyyy-MM-dd')}`)}
      >
        {counts.map((n, i) => {
          const h = n > 0 ? Math.max(1.5, (48 * n) / top) : 1;
          return <rect key={i} x={i + 0.08} width={0.84} y={50 - h} height={h} data-new={i >= DAYS - WEEK || undefined} data-over={i === over || undefined} />;
        })}
      </svg>
      <div className="dy-ticks" aria-hidden="true">
        {ticks.map((i) => (
          <span key={i} style={{ left: `${(100 * i) / DAYS}%` }}>
            {format(dateOf(i), 'd MMM')}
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
