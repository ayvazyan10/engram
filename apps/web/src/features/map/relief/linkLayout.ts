import type { Links, Road } from '../lib/links.js';
import type { MapNode } from '../../../lib/api.js';
import { stepsAt, type Ground } from './ground.js';

/**
 * Where the links run, without any drawing: a ring for every region that has
 * links to others, a cord from ring to ring for every road, each on its own
 * place of the ring and lifted over the cords it would touch, and a tray for
 * the memories joined to nothing.
 */
export interface Cord {
  road: Road;
  /** Its ends on the two rings: of the road's first region, then of its second. */
  a: [x: number, z: number];
  b: [x: number, z: number];
  radius: number;
  /** How high it rises in the middle. */
  rise: number;
  /** 0 for a quiet road, 1 for the few that lead. */
  lead: number;
  /** How many of its links are drawn as threads. */
  threads: number;
}

export interface Hub {
  region: string;
  x: number;
  z: number;
  radius: number;
  cords: Cord[];
  /** Links to other regions. */
  out: number;
}

export interface Tray {
  x: number;
  z: number;
  width: number;
  depth: number;
  /** Where each memory without links stands on it. */
  seats: Map<number, [x: number, z: number]>;
}

export interface LinkLayout {
  cords: Cord[];
  hubs: Hub[];
  tray: Tray | null;
}

/** The height of the rings, and the radius of one thread. */
export const RING_HEIGHT = 0.8;
export const THREAD = 0.0178;
/** How much a cord gathers speed in its middle: threads leave the ring steeply. */
export const EASE = 0.62;
/** A road of this many links fills the thickest cord; in a store with busier ones all are drawn with a share of their threads. */
const MOST_THREADS = 94;
/** Lifting cords over each other compares every pair; the quiet rest of a very dense store may touch. */
const LIFTED = 120;

const clamp = (v: number, low = 0, high = 1) => Math.max(low, Math.min(high, v));

function median(values: number[]): number {
  return values.sort((a, b) => a - b)[values.length >> 1]!;
}

export function layOutLinks(links: Links, nodes: readonly MapNode[], ground: Ground): LinkLayout {
  const busiest = links.roads[0]?.links.length ?? 0;
  const share = Math.min(1, MOST_THREADS / Math.max(1, busiest));
  const cords = links.roads.map((road): Cord => {
    const threads = Math.max(1, Math.round(road.links.length * share));
    return { road, a: [0, 0], b: [0, 0], radius: THREAD * (threads > 1 ? 1.02 * Math.sqrt(threads) + 0.5 : 1.15), rise: 0, lead: clamp((threads - 30) / 32) ** 0.8, threads };
  });
  const hubs = placeHubs(cords, links, nodes, ground);
  for (const cord of cords) {
    const length = Math.hypot(cord.a[0] - cord.b[0], cord.a[1] - cord.b[1]);
    // The few busiest roads lead: they rise higher, the others keep low and quiet.
    cord.rise = (0.12 + 0.24 * length ** 0.86) * (cord.threads < 8 ? 0.46 : 0.6 + 0.52 * cord.lead);
  }
  lift(cords.slice(0, LIFTED));
  return { cords, hubs, tray: placeTray(links.lone, nodes, ground) };
}

function placeHubs(cords: readonly Cord[], links: Links, nodes: readonly MapNode[], ground: Ground): Hub[] {
  const members = new Map<string, number[]>();
  nodes.forEach((node, i) => {
    if (links.bonds[i]!.length === 0) return;
    const list = members.get(node.regionId);
    if (list) list.push(i);
    else members.set(node.regionId, [i]);
  });
  const hubs = [...members].flatMap(([region, list]): (Hub & { home: [number, number] })[] => {
    const own = cords.filter((c) => c.road.a === region || c.road.b === region);
    if (own.length === 0) return [];
    const x = median(list.map((i) => ground.xs[i]!));
    const z = median(list.map((i) => ground.zs[i]!));
    const round = own.reduce((sum, c) => sum + 2 * c.radius + 0.05, 0);
    return [{ region, x, z, home: [x, z], radius: Math.max(0.15, (round / (2 * Math.PI)) * 1.12), cords: own, out: own.reduce((sum, c) => sum + c.road.links.length, 0) }];
  });
  // Rings part where they would touch, and lean back towards the middle of their own ground.
  for (let pass = 0; pass < 400; pass++) {
    for (const hub of hubs) {
      hub.x += (hub.home[0] - hub.x) * 0.02;
      hub.z += (hub.home[1] - hub.z) * 0.02;
    }
    for (let i = 0; i < hubs.length; i++) {
      for (let j = i + 1; j < hubs.length; j++) {
        const a = hubs[i]!;
        const b = hubs[j]!;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const d = Math.hypot(dx, dz) || 1e-3;
        const room = a.radius + b.radius + 0.72;
        if (d >= room) continue;
        const push = (room - d) / d / 2;
        a.x -= dx * push;
        a.z -= dz * push;
        b.x += dx * push;
        b.z += dz * push;
      }
    }
  }
  // Round each ring the cords stand side by side, each on the side it leaves for.
  const byRegion = new Map(hubs.map((hub) => [hub.region, hub]));
  for (const hub of hubs) {
    const ends = hub.cords
      .map((cord) => {
        const other = byRegion.get(cord.road.a === hub.region ? cord.road.b : cord.road.a)!;
        return { cord, angle: Math.atan2(other.z - hub.z, other.x - hub.x), half: (cord.radius * 2 + 0.04) / hub.radius / 2 };
      })
      .sort((p, q) => p.angle - q.angle);
    for (let pass = 0; pass < 300 && ends.length > 1; pass++) {
      ends.forEach((end, i) => {
        const next = ends[(i + 1) % ends.length]!;
        const gap = next.angle - end.angle + (i === ends.length - 1 ? 2 * Math.PI : 0);
        const push = (end.half + next.half - gap) / 2;
        if (push <= 0) return;
        end.angle -= push;
        next.angle += push;
      });
    }
    for (const { cord, angle } of ends) cord[cord.road.a === hub.region ? 'a' : 'b'] = [hub.x + Math.cos(angle) * hub.radius, hub.z + Math.sin(angle) * hub.radius];
  }
  return hubs;
}

/** A place on a cord, from its first end (0) to its second (1). */
export function alongCord({ a, b, rise }: Pick<Cord, 'a' | 'b' | 'rise'>, t: number): [number, number, number] {
  const s = t + (0.5 - 0.5 * Math.cos(Math.PI * t) - t) * EASE;
  return [a[0] + (b[0] - a[0]) * s, RING_HEIGHT + rise * Math.sin(Math.PI * t), a[1] + (b[1] - a[1]) * s];
}

/** Lifts a cord that would touch another one over it. */
function lift(cords: readonly Cord[]): void {
  const SAMPLES = 22;
  const top = cords.map((cord) => cord.rise * 1.45 + 0.1);
  const pairs: [number, number][] = [];
  cords.forEach((p, i) => {
    // Most pairs never come near each other on the ground: those are left out at once.
    for (let j = i + 1; j < cords.length; j++) if (near(p, cords[j]!)) pairs.push([i, j]);
  });
  for (let pass = 0; pass < 10; pass++) {
    let lifted = false;
    const points = cords.map((cord) => Array.from({ length: SAMPLES - 5 }, (_, i) => alongCord(cord, (i + 3) / SAMPLES)));
    for (const [i, j] of pairs) {
      const room = cords[i]!.radius + cords[j]!.radius + 0.07;
      let low = room;
      let up = -1;
      let slope = 0;
      points[i]!.forEach((p, k) => points[j]!.forEach((q, l) => {
        if (Math.hypot(p[0] - q[0], p[2] - q[2]) >= room * 0.8) return;
        const gap = Math.abs(p[1] - q[1]);
        if (gap >= low) return;
        low = gap;
        const first = p[1] >= q[1];
        up = first ? i : j;
        slope = Math.sin((Math.PI * ((first ? k : l) + 3)) / SAMPLES);
      }));
      if (up === -1 || slope <= 0.3 || cords[up]!.rise >= top[up]!) continue;
      cords[up]!.rise = Math.min(top[up]!, cords[up]!.rise + ((room - low) / slope) * 0.8);
      lifted = true;
    }
    if (!lifted) return;
  }
}

function near(p: Cord, q: Cord): boolean {
  const side = (o: [number, number], a: [number, number], b: [number, number]) => (b[0] - a[0]) * (o[1] - a[1]) - (b[1] - a[1]) * (o[0] - a[0]);
  if (side(q.a, p.a, p.b) * side(q.b, p.a, p.b) < 0 && side(p.a, q.a, q.b) * side(p.b, q.a, q.b) < 0) return true;
  const away = (o: [number, number], a: [number, number], b: [number, number]) => {
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const t = clamp(((o[0] - a[0]) * dx + (o[1] - a[1]) * dz) / (dx * dx + dz * dz || 1));
    return Math.hypot(a[0] + dx * t - o[0], a[1] + dz * t - o[1]);
  };
  return Math.min(away(p.a, q.a, q.b), away(p.b, q.a, q.b), away(q.a, p.a, p.b), away(q.b, p.a, p.b)) <= p.radius + q.radius + 0.07;
}

const TYPE_ORDER: Record<MapNode['type'], number> = { semantic: 0, episodic: 1, procedural: 2 };

/** Memories joined to nothing stand on a tray of their own beside the ground, in rows that can be counted. */
function placeTray(lone: readonly number[], nodes: readonly MapNode[], ground: Ground): Tray | null {
  // A store without any link at all stays where it is: a tray would only move it.
  if (lone.length === 0 || lone.length === nodes.length) return null;
  const step = Math.max(0.2 * ground.peg, Math.min(0.36 * Math.max(1, ground.peg), Math.sqrt(40 / lone.length)));
  const columns = Math.ceil(Math.sqrt(lone.length * 2.3));
  const rows = Math.ceil(lone.length / columns);
  const width = columns * step + 0.34;
  const depth = rows * step + 0.34;

  // Of the places round the ground, the one that covers the least of it; the far right first, where the eye ends.
  let best = { x: 0, z: 0, cost: Infinity };
  const reach = ground.half + Math.max(width, depth) / 2;
  for (let i = 0; i <= 24; i++) {
    for (let j = 0; j <= 24; j++) {
      const x = -reach + (2 * reach * i) / 24;
      const z = -reach + (2 * reach * j) / 24;
      let covered = 0;
      for (let u = -3; u <= 3; u++) {
        for (let v = -2; v <= 2; v++) {
          const px = x + (u / 6) * width;
          const pz = z + (v / 4) * depth;
          if (Math.abs(px) < ground.half && Math.abs(pz) < ground.half) covered += stepsAt(ground, px, pz);
        }
      }
      const cost = covered * 0.8 + Math.hypot(x, z * 1.2) + z * 0.12 - x * 0.06;
      if (cost < best.cost) best = { x, z, cost };
    }
  }
  const seats = new Map<number, [number, number]>();
  [...lone]
    .sort((p, q) => TYPE_ORDER[nodes[p]!.type] - TYPE_ORDER[nodes[q]!.type] || nodes[q]!.importance - nodes[p]!.importance)
    .forEach((i, k) => seats.set(i, [best.x + ((k % columns) - (columns - 1) / 2) * step, best.z + (Math.floor(k / columns) - (rows - 1) / 2) * step]));
  return { x: best.x, z: best.z, width, depth, seats };
}
