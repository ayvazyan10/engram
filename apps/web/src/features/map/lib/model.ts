import type { Delaunay } from 'd3-delaunay';
import type { MapNode, MapPayload, MapRegion } from '../../../lib/api.js';
import { boundsOf, toLayout, type Rect } from './project.js';
import { terrain, type TerrainLevel } from './terrain.js';
import { buildIndex } from './hitTest.js';
import { toPlainText } from '../../../lib/plainText.js';

/**
 * A payload made ready to draw, once per payload: layout positions in typed
 * arrays, the hit index, the terrain, and the regions biggest first. Nothing
 * here depends on the screen, so a resize or a zoom reuses all of it.
 */
export interface MapModel {
  nodes: MapNode[];
  at: Map<string, number>;
  xs: Float64Array;
  ys: Float64Array;
  /** createdAt as epoch ms, parsed once rather than per frame. */
  created: Float64Array;
  index: Delaunay<number>;
  terrain: TerrainLevel[];
  regions: MapRegion[];
  /** Where each region's label is anchored, in layout units. */
  anchors: Map<string, [number, number]>;
  bounds: Rect | null;
}

export function buildModel(payload: Pick<MapPayload, 'nodes' | 'regions'>, layout?: MapModel): MapModel {
  // Labels are cut from the memory's text, Markdown and all; shown plain.
  const nodes = payload.nodes.map((node) => ({ ...node, label: toPlainText(node.label) }));
  const regions = [...payload.regions].sort((a, b) => b.count - a.count);
  if (layout) return { ...layout, nodes, regions };

  const n = payload.nodes.length;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const created = new Float64Array(n);
  const at = new Map<string, number>();
  payload.nodes.forEach((node, i) => {
    [xs[i], ys[i]] = toLayout(node.x, node.y);
    created[i] = Date.parse(node.createdAt) || 0;
    at.set(node.id, i);
  });
  return {
    nodes,
    at,
    xs,
    ys,
    created,
    index: buildIndex(xs, ys),
    terrain: terrain(xs, ys),
    regions,
    anchors: new Map(payload.regions.map((r) => [r.id, toLayout(r.x, r.y)])),
    bounds: boundsOf(xs, ys),
  };
}

/** The members of one region, as model indices. */
export function regionMembers(model: MapModel, regionId: string): number[] {
  const out: number[] = [];
  model.nodes.forEach((node, i) => {
    if (node.regionId === regionId) out.push(i);
  });
  return out;
}

/** The memories closest to one on the map, nearest first. */
export function nearestTo(model: Pick<MapModel, 'xs' | 'ys'>, index: number, count: number): number[] {
  const out: { i: number; d: number }[] = [];
  for (let i = 0; i < model.xs.length; i++) {
    if (i === index) continue;
    const d = Math.hypot(model.xs[i]! - model.xs[index]!, model.ys[i]! - model.ys[index]!);
    if (out.length === count && d >= out[count - 1]!.d) continue;
    out.push({ i, d });
    out.sort((a, b) => a.d - b.d);
    if (out.length > count) out.pop();
  }
  return out.map((o) => o.i);
}
