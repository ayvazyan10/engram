import type { Route } from '../routeStore.js';

export type Side = 'relief' | 'second';

/**
 * The two sides of the switch, both views of the one memory map. A side is a
 * word and the `?view=` value that opens it: to put another view on the second
 * side, change its entry here and add the view to VIEWS in features/map/MapView.
 */
export const SIDES: readonly { side: Side; label: string; view: string | null }[] = [
  { side: 'relief', label: 'Relief', view: null },
  { side: 'second', label: 'Sky', view: 'sky' },
];

/** The map's other views by their `?view=` value; anything else is the map itself. Those on neither side are picked on the map. */
const MAP_VIEWS = ['sky', 'landscape', 'river', 'pulse'];

/** The view a route asks for, or null for the map itself and for pages. */
export function mapView({ name, params }: Route): string | null {
  return name === 'map' ? (MAP_VIEWS.find((v) => v === params.view) ?? null) : null;
}

/** The side a route shows, or null on a page (or a map view) beside the two. */
export function sideOf(route: Route): Side | null {
  if (route.name !== 'map') return null;
  const view = mapView(route);
  return SIDES.find((s) => s.view === view)?.side ?? null;
}
