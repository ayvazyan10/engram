import type { EdgeSummary } from '../../../lib/api.js';
import type { MapModel } from './model.js';

/**
 * The links between the memories of one map, ready to draw and to ask: who is
 * joined to whom, the roads they make between regions, and the way from one
 * memory to another. A memory is meant by its index in the model.
 */
export interface Link {
  a: number;
  b: number;
  /** From 0 to 1, how near the two are. */
  strength: number;
  /** The two contradict each other. */
  clash: boolean;
}

/** One end of a link, seen from the other. */
export interface Bond {
  to: number;
  link: number;
}

/** All links between two regions. */
export interface Road {
  key: string;
  a: string;
  b: string;
  /** Strongest first. */
  links: number[];
}

export interface Links {
  links: Link[];
  /** For each memory its links, contradictions first, then the strongest. */
  bonds: Bond[][];
  /** Busiest first. */
  roads: Road[];
  /** Memories joined to nothing. */
  lone: number[];
}

type Edge = Pick<EdgeSummary['edges'][number], 'sourceId' | 'targetId' | 'relationship' | 'strength'>;

/** Links with an end off the map (another project, archived) are left out. Two memories joined twice are one link. */
export function buildLinks(edges: readonly Edge[], { at, nodes }: Pick<MapModel, 'at' | 'nodes'>): Links {
  const byPair = new Map<string, Link>();
  for (const { sourceId, targetId, relationship, strength } of edges) {
    const i = at.get(sourceId);
    const j = at.get(targetId);
    if (i === undefined || j === undefined || i === j) continue;
    const a = Math.min(i, j);
    const b = Math.max(i, j);
    const clash = relationship === 'contradicts';
    const known = byPair.get(`${a} ${b}`);
    if (known) {
      known.strength = Math.max(known.strength, strength);
      known.clash ||= clash;
    } else byPair.set(`${a} ${b}`, { a, b, strength, clash });
  }
  const links = [...byPair.values()].sort((x, y) => Number(y.clash) - Number(x.clash) || y.strength - x.strength);
  const bonds: Bond[][] = nodes.map(() => []);
  const roads = new Map<string, Road>();
  links.forEach(({ a, b }, link) => {
    bonds[a]!.push({ to: b, link });
    bonds[b]!.push({ to: a, link });
    const [p, q] = [nodes[a]!.regionId, nodes[b]!.regionId].sort() as [string, string];
    if (p === q) return;
    const key = `${p} ${q}`;
    const road = roads.get(key);
    if (road) road.links.push(link);
    else roads.set(key, { key, a: p, b: q, links: [link] });
  });
  return {
    links,
    bonds,
    roads: [...roads.values()].sort((x, y) => y.links.length - x.links.length),
    lone: nodes.flatMap((_, i) => (bonds[i]!.length === 0 ? [i] : [])),
  };
}

/** What is one step further than a memory's own links: each once, over its strongest link, with what it is reached over. */
export function oneFurther({ links, bonds }: Links, from: number): Map<number, { over: number; link: number }> {
  const direct = new Set(bonds[from]!.map((bond) => bond.to));
  const out = new Map<number, { over: number; link: number }>();
  for (const { to: over } of bonds[from]!) {
    for (const { to, link } of bonds[over]!) {
      if (to === from || direct.has(to)) continue;
      const known = out.get(to);
      if (!known || links[known.link]!.strength < links[link]!.strength) out.set(to, { over, link });
    }
  }
  return out;
}

/** The shortest way from one memory to another: fewest steps, and of those the closest links. Null when there is none. */
export function wayBetween({ links, bonds }: Links, from: number, to: number): number[] | null {
  const before = new Map<number, number>([[from, -1]]);
  let edge = new Map<number, number>([[from, 0]]);
  while (edge.size > 0 && !before.has(to)) {
    const next = new Map<number, number>();
    for (const [i, distance] of edge) {
      for (const bond of bonds[i]!) {
        const d = distance + 1 - links[bond.link]!.strength;
        // Reached in fewer steps already, or as soon over closer links.
        if ((before.has(bond.to) && !next.has(bond.to)) || d >= (next.get(bond.to) ?? Infinity)) continue;
        next.set(bond.to, d);
        before.set(bond.to, i);
      }
    }
    edge = next;
  }
  if (!before.has(to)) return null;
  const way = [to];
  while (way[0] !== from) way.unshift(before.get(way[0]!)!);
  return way;
}

/** How near two linked memories are, in words. */
export function nearness({ strength, clash }: Link): string {
  if (clash) return 'In contradiction';
  if (strength >= 0.9) return 'Almost the same';
  if (strength >= 0.8) return 'Very close';
  if (strength >= 0.7) return 'Close';
  return 'Something in common';
}
