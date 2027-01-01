import { addDays, format, subDays } from 'date-fns';
import { create } from 'zustand';

/** Whole local days, as epoch ms: from the first one's midnight up to, not including, the midnight after the last. */
export interface Span {
  from: number;
  to: number;
}

/** The days picked on the strip. The map and the list show only what was stored then; null is every day. */
export const useDays = create<{ span: Span | null }>(() => ({ span: null }));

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
