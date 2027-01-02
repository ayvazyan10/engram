import { addDays, format, startOfDay, subDays } from 'date-fns';
import { create } from 'zustand';

/** Whole local days, as epoch ms: from the first one's midnight up to, not including, the midnight after the last. */
export interface Span {
  from: number;
  to: number;
}

interface DaysState {
  /** The days picked on the strip. The map and the list show only what was stored then; null is every day. */
  span: Span | null;
  /** What the map wants seen on the strip: how many of the memories it brings forward were stored on each day, by the day's midnight. */
  marked: ReadonlyMap<number, number>;
  /** The days, among them, of the memories picked by hand. */
  chosen: ReadonlySet<number>;
  /** What the marked days are of, in a few words. */
  note: string;
}

export const useDays = create<DaysState>(() => ({ span: null, marked: new Map(), chosen: new Set(), note: '' }));

/** Marks the days of the memories picked by hand and of all that the map brings forward with them, given by when each was stored. */
export function markDays(picked: readonly number[], all: readonly number[], note: string): void {
  const marked = new Map<number, number>();
  for (const at of all) {
    const day = startOfDay(at).getTime();
    marked.set(day, (marked.get(day) ?? 0) + 1);
  }
  useDays.setState({ marked, chosen: new Set(picked.map((at) => startOfDay(at).getTime())), note });
}

/** The days from one midnight to another, whichever comes first. */
export function daysFrom(a: Date, b: Date): Span {
  const [first, last] = a <= b ? [a, b] : [b, a];
  return { from: first.getTime(), to: addDays(last, 1).getTime() };
}

export function inSpan(created: number | string, span: Span | null): boolean {
  if (!span) return true;
  const at = typeof created === 'number' ? created : Date.parse(created);
  return at >= span.from && at < span.to;
}

/** "Nov 12", or "Nov 12 to Nov 18". */
export function spanLabel({ from, to }: Span): string {
  const [first, last] = [format(from, 'MMM d'), format(subDays(to, 1), 'MMM d')];
  return first === last ? first : `${first} to ${last}`;
}
