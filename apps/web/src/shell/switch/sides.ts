import type { Route } from '../routeStore.js';

export type Side = 'galaxy' | 'relief' | 'links';

/**
 * The sides of the switch, left to right: three views of the one memory map.
 * The relief stands in the middle because both others are drawn from it: on
 * the way from the galaxy to the links the picture passes through it.
 */
export const SIDES: readonly { side: Side; label: string }[] = [
  { side: 'galaxy', label: 'Galaxy' },
  { side: 'relief', label: 'Relief' },
  { side: 'links', label: 'Links' },
];

/** The side `#/` opens. The others are `#/?view=<side>`, and so is this one in a link that names it. */
export const DEFAULT_SIDE: Side = 'relief';

/** The views that take the map's place and bring controls of their own, by their `?view=` value. */
const OTHER_VIEWS = ['galaxy', 'sky', 'landscape', 'river', 'pulse'];

/** The view a route asks for in the map's place, or null for the map itself and for pages. */
export function mapView(route: Route): string | null {
  const view = sideOf(route) ?? route.params.view;
  return onMap(route) ? (OTHER_VIEWS.find((v) => v === view) ?? null) : null;
}

/** The answer to a question is a state of the map: it has the same sides. */
export function onMap({ name }: Pick<Route, 'name'>): boolean {
  return name === 'map' || name === 'recall';
}

/** The side a route shows, or null on a page, another view or the flat map. An unknown view is the default. */
export function sideOf({ name, params }: Route): Side | null {
  if (!onMap({ name })) return null;
  const side = SIDES.find((s) => s.side === params.view);
  if (side) return side.side;
  return params.view === 'flat' || OTHER_VIEWS.includes(params.view ?? '') ? null : DEFAULT_SIDE;
}

/** Where a side stands in the row. */
export function placeOf(side: Side): number {
  return SIDES.findIndex((s) => s.side === side);
}
