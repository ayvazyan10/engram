import type { Links } from '../../lib/links.js';
import type { MapModel } from '../../lib/model.js';
import type { Ground } from '../../relief/ground.js';

/**
 * Where every memory stands in the galaxy, without any drawing. The best linked
 * and most used are the core. The regions are its arms, and along an arm time
 * runs outwards. Groups that no link joins to the rest float beside the disc as
 * islands, and a memory linked to nothing drifts alone in the halo. The same
 * store gives the same galaxy every time.
 */
export const KIND = { core: 0, arm: 1, island: 2, halo: 3 } as const;

export interface Isle {
  region: string;
  /** The best linked first. */
  members: number[];
  centre: readonly [x: number, y: number, z: number];
  size: number;
  /** Large enough to carry the name of its region. */
  named: boolean;
}

export interface Order {
  /** Round the axis: how far from it, at which angle, how high over the disc. */
  radius: Float32Array;
  angle: Float32Array;
  height: Float32Array;
  kind: Uint8Array;
  xs: Float32Array;
  ys: Float32Array;
  zs: Float32Array;
  /** So few that every one of them stands in the core or an arm, larger and brighter. */
  few: boolean;
  /** The size of the store against the one the sizes are made for. */
  share: number;
  /** Where the disc ends, half the length of the axis, and where this day begins (null when nothing was stored on it). */
  rim: number;
  axis: number;
  today: number | null;
  isles: Isle[];
  lone: number[];
  /** Of every region the memories its name may stand at, best first. */
  seats: Map<string, number[]>;
}

const TAU = 2 * Math.PI;
/** Where the core ends and the arms begin, and where they end. */
export const CORE = 1.9;
const RIM = 10;
/** How tightly the arms are wound. */
export const TURNS = 1.075;
/** The store the sizes are made for; below FEW all stand together. */
const FULL = 3000;
const FEW = 150;
/** The largest linked group carries the disc only when it is at least this much of the store. */
const MAIN_SHARE = 0.4;
const RELAX = 14;
/** Places for the large islands beside the disc: angle, height, distance. Those below it stay further in, so that none leaves the window while it turns. */
const ISLANDS = [[-2.35, 3.5, 8.6], [-0.72, 3.3, 8.6], [2.5, -3, 6.9], [-1.5, 3.9, 8], [0.62, -2.9, 7], [3.05, 2.5, 8.4], [1.5, -3.3, 6]] as const;

export const clamp = (v: number, low = 0, high = 1) => Math.max(low, Math.min(high, v));
export const smooth = (v: number, from: number, to: number) => {
  const t = clamp((v - from) / (to - from));
  return t * t * (3 - 2 * t);
};
/** The shortest way round from one angle to another. */
export const wrap = (angle: number) => angle - TAU * Math.floor(angle / TAU + 0.5);
/** How far an arm has turned at a distance from the axis. */
export const wind = (radius: number) => TURNS * Math.log(1 + (radius * radius) / (CORE * CORE));
/** Retention as brightness: most of it lies below a third. */
export const kept = (retention: number) => Math.sqrt(Math.min(1, retention / 0.3));

/** Numbers between 0 and 1 that belong to a memory, so that the picture is the same every time. */
export function chance(id: string): (k: number) => number {
  let seed = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) seed = Math.imul(seed ^ id.charCodeAt(i), 0x01000193);
  return (k) => {
    let h = (seed ^ Math.imul(k + 1, 0x9e3779b1)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
}

/** From an even share of a row to its place under a bell. */
function bell(p: number): number {
  const t = Math.sqrt(-2 * Math.log(Math.max(Math.min(p, 1 - p), 1e-4)));
  const z = t - (2.30753 + 0.27061 * t) / (1 + 0.99229 * t + 0.04481 * t * t);
  return p < 0.5 ? -z : z;
}

/** The groups of memories joined by links, largest first. */
function groupsOf(links: Links): number[][] {
  const up = links.bonds.map((_, i) => i);
  const find = (i: number) => {
    while (up[i] !== i) i = up[i] = up[up[i]!]!;
    return i;
  };
  for (const { a, b } of links.links) up[find(a)] = find(b);
  const groups = new Map<number, number[]>();
  up.forEach((_, i) => {
    const root = find(i);
    const group = groups.get(root);
    if (group) group.push(i);
    else groups.set(root, [i]);
  });
  return [...groups.values()].sort((p, q) => q.length - p.length);
}

export function layOutGalaxy(links: Links, model: Pick<MapModel, 'nodes' | 'created'>, ground: Pick<Ground, 'xs' | 'zs'>, now: number): Order {
  const { nodes, created } = model;
  const n = nodes.length;
  const share = n / FULL;
  const radius = new Float32Array(n);
  const angle = new Float32Array(n);
  const height = new Float32Array(n);
  const kind = new Uint8Array(n);
  const luck = nodes.map((node) => chance(node.id));
  const place = (i: number, x: number, y: number, z: number) => {
    radius[i] = Math.hypot(x, z);
    angle[i] = Math.atan2(z, x);
    height[i] = y;
  };

  // The disc: the largest linked group, or where links are few all that have any, or everything.
  const groups = groupsOf(links);
  const linked = groups.filter((group) => group.length > 1);
  const few = n < FEW;
  const all = few || linked.reduce((sum, group) => sum + group.length, 0) < n * MAIN_SHARE;
  const apart = !all && linked[0]!.length >= n * MAIN_SHARE;
  const main = all ? nodes.map((_, i) => i) : apart ? linked[0]! : linked.flat();
  const lone = all ? [] : groups.filter((group) => group.length === 1).map((group) => group[0]!);

  const weight = (i: number) => links.bonds[i]!.length + 7 * kept(nodes[i]!.retention) + (nodes[i]!.lastAccessedAt ? 2 : 0);
  const order = [...main].sort((a, b) => weight(b) - weight(a));
  const inner = Math.ceil(Math.min(main.length * 0.13, 330 * Math.max(1, Math.sqrt(share))));
  order.slice(0, inner).forEach((i, k) => {
    const r = 0.06 + 2.15 * ((k + 0.5) / inner) ** 0.74;
    const c = 2 * luck[i]!(1) - 1;
    const s = Math.sqrt(1 - c * c);
    const a = luck[i]!(2) * TAU;
    kind[i] = KIND.core;
    place(i, r * s * Math.cos(a), r * c * 0.62, r * s * Math.sin(a));
  });

  // From time to distance: as many stars for a day as were stored on it, and as much room as a disc has there.
  const disc = order.slice(inner).sort((a, b) => created[a]! - created[b]! || luck[a]!(3) - luck[b]!(3));
  const rim = few ? 5 + 5 * Math.sqrt(n / FEW) : RIM;
  const rings = 600;
  const room = new Float32Array(rings + 1);
  for (let k = 1; k <= rings; k++) {
    const r = CORE + ((rim - CORE) * (k - 0.5)) / rings;
    room[k] = room[k - 1]! + r * Math.exp(-r / 5.2);
  }
  const distance = (part: number) => {
    const wanted = clamp(part) * room[rings]!;
    let low = 0;
    let high = rings;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (room[middle]! < wanted) low = middle;
      else high = middle;
    }
    return CORE + ((rim - CORE) * (low + (wanted - room[low]!) / Math.max(1e-6, room[high]! - room[low]!))) / rings;
  };
  disc.forEach((i, k) => {
    radius[i] = distance((k + 0.5) / disc.length);
    kind[i] = KIND.arm;
  });
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const before = disc.findIndex((i) => created[i]! >= midnight);

  const regions = new Map<string, number[]>();
  for (const i of disc) {
    const members = regions.get(nodes[i]!.regionId);
    if (members) members.push(i);
    else regions.set(nodes[i]!.regionId, [i]);
  }
  // Neighbours on the relief stay neighbours here, so that nobody has to cross the whole sky.
  const arms = [...regions.values()]
    .map((members) => ({
      members,
      from: Math.atan2(members.reduce((sum, i) => sum + ground.zs[i]!, 0), members.reduce((sum, i) => sum + ground.xs[i]!, 0)),
      width: (members.length + 6) ** 0.72,
      at: 0,
    }))
    .sort((p, q) => p.from - q.from);
  const whole = arms.reduce((sum, arm) => sum + arm.width, 0);
  let passed = 0;
  for (const arm of arms) {
    arm.width = (arm.width / whole) * TAU;
    arm.at = passed + arm.width / 2;
    passed += arm.width;
  }
  let x = 0;
  let z = 0;
  for (const { members, at } of arms) {
    for (const i of members) {
      const turn = Math.atan2(ground.zs[i]!, ground.xs[i]!) - at - wind(radius[i]!);
      x += Math.cos(turn);
      z += Math.sin(turn);
    }
  }
  const turned = Math.atan2(z, x);

  // Across an arm linked memories lie in one strand, the best linked near its middle.
  const wide = new Float32Array(n);
  const high = new Float32Array(n);
  for (const { members, at, width } of arms) {
    const region = nodes[members[0]!]!.regionId;
    for (const i of members) {
      wide[i] = luck[i]!(4) * 2 - 1;
      high[i] = luck[i]!(5) * 2 - 1;
    }
    for (let pass = 0; pass < RELAX; pass++) {
      for (const i of members) {
        let sum = 0;
        let p = 0;
        let q = 0;
        for (const { to, link } of links.bonds[i]!) {
          if (kind[to] !== KIND.arm || nodes[to]!.regionId !== region) continue;
          const { strength } = links.links[link]!;
          sum += strength;
          p += wide[to]! * strength;
          q += high[to]! * strength;
        }
        if (sum === 0) continue;
        wide[i] = wide[i]! * 0.42 + (0.58 * p) / sum;
        high[i] = high[i]! * 0.42 + (0.58 * q) / sum;
      }
    }
    for (const values of [wide, high]) {
      [...members].sort((a, b) => values[a]! - values[b]!).forEach((i, k) => (values[i] = bell((k + 0.5) / members.length)));
    }
    for (const i of members) {
      const r = radius[i]!;
      const spread = Math.min(0.3, width * 0.2) * (1 + 0.5 * Math.max(0, 1 - r / 4));
      angle[i] = at + turned + wind(r) + (wide[i]! * 0.85 + (luck[i]!(6) - 0.5) * 0.5) * spread;
      height[i] = (high[i]! * 0.8 + (luck[i]!(7) - 0.5) * 0.5) * (0.13 + 0.25 * Math.exp(-(r - CORE) / 1.6) + 0.012 * r);
    }
  }

  const grain = Math.min(1, 1 / Math.sqrt(share));
  const isles = (apart ? linked.slice(1) : []).map((group, k): Isle => {
    const own = luck[group[0]!]!;
    const named = k < 14 && group.length > Math.max(3, 10 * share);
    const [a0, y0, r0] = ISLANDS[k % ISLANDS.length]!;
    const a = named ? a0 + (k >= ISLANDS.length ? 0.5 : 0) : own(3) * TAU;
    const r = named ? r0 : 5.5 + 3.5 * own(1);
    const y = named ? y0 : (k % 2 ? -1 : 1) * (1.6 + 1.6 * own(2));
    const size = (0.16 * Math.sqrt(group.length) + 0.05) * grain;
    const centre = [r * Math.cos(a), y, r * Math.sin(a)] as const;
    const members = [...group].sort((p, q) => links.bonds[q]!.length - links.bonds[p]!.length);
    members.forEach((i, j) => {
      const away = size * ((j + 0.4) / members.length) ** 0.62;
      const c = 2 * luck[i]!(1) - 1;
      const s = Math.sqrt(1 - c * c);
      const b = luck[i]!(2) * TAU;
      kind[i] = KIND.island;
      place(i, centre[0] + away * s * Math.cos(b), centre[1] + away * c * 0.8, centre[2] + away * s * Math.sin(b));
    });
    return { region: nodes[members[0]!]!.regionId, members, centre, size, named };
  });
  lone.forEach((i, k) => {
    const a = k * 2.399 + luck[i]!(1);
    const t = ((k + 0.5) / lone.length) * 2 - 1;
    const y = Math.sign(t) * (1.1 + 3.6 * Math.abs(t));
    const r = Math.sqrt(Math.max(4, 98 - y * y * 2.2)) * (0.62 + 0.38 * luck[i]!(2));
    kind[i] = KIND.halo;
    place(i, r * Math.cos(a), y, r * Math.sin(a));
  });

  // A name stands along its arm, rather outside than in, and for an island at its best linked memory.
  const seats = new Map<string, number[]>();
  for (const { members } of arms) {
    // The disc is in the order of time, and so from the axis outwards.
    const wanted = radius[members[Math.floor(members.length * 0.72)]!]!;
    const off = (i: number) => Math.abs(radius[i]! - wanted) + Math.abs(wide[i]!) * 0.5;
    seats.set(nodes[members[0]!]!.regionId, [...members].sort((p, q) => off(p) - off(q)).slice(0, 28).filter((_, k) => k % 4 === 0));
  }
  for (const { named, region, members } of isles) if (named && members.length > (regions.get(region)?.length ?? 0)) seats.set(region, members.slice(0, 1));
  // A region that has no arm is named at its best memory.
  for (const i of [...order, ...nodes.keys()]) if (!seats.has(nodes[i]!.regionId)) seats.set(nodes[i]!.regionId, [i]);

  return {
    radius, angle, height, kind, few, share, rim, isles, lone, seats,
    xs: radius.map((r, i) => r * Math.cos(angle[i]!)),
    ys: height,
    zs: radius.map((r, i) => r * Math.sin(angle[i]!)),
    axis: few ? rim * 0.58 : 5.6,
    today: before === -1 ? null : distance(before / disc.length),
  };
}

/** All that has to stay in the window while the galaxy turns: the rim of the disc, the islands on their rounds, the ends of the axis. */
export function hull({ rim, axis, isles }: Order): [number, number, number][] {
  const points: [number, number, number][] = [[0, axis, 0], [0, -axis, 0]];
  const ring = (r: number, y: number) => {
    for (let k = 0; k < 20; k++) points.push([r * Math.cos((k * TAU) / 20), y, r * Math.sin((k * TAU) / 20)]);
  };
  ring(rim + 0.1, 0);
  for (const { centre: [x, y, z], size, named } of isles) if (named) ring(Math.hypot(x, z) + size * 0.6, y + Math.sign(y) * size * 0.7);
  return points;
}

/** Where a link runs, from the first memory (0) to the second (1): inside an arm it follows the arm, between two it dives through the core. The same course as in the shader of picture.ts. */
export function along({ radius, angle, height, kind, xs, ys, zs }: Order, i: number, j: number, t: number): [number, number, number] {
  if (kind[i] === KIND.island) return [xs[i]! + (xs[j]! - xs[i]!) * t, ys[i]! + (ys[j]! - ys[i]!) * t, zs[i]! + (zs[j]! - zs[i]!) * t];
  const bow = 4 * t * (1 - t);
  const a = angle[i]! - wind(radius[i]!);
  const turn = wrap(angle[j]! - wind(radius[j]!) - a);
  const across = smooth(Math.abs(turn), 0.1, 1.5);
  const outward = smooth(1 - Math.min(radius[i]!, radius[j]!) / Math.max(radius[i]!, radius[j]!, 1e-6), 0.4, 0.9);
  const early = 1 - 0.66 * outward;
  const e = smooth(radius[i]! < radius[j]! ? t / early : 1 - (1 - t) / early, 0, 1);
  const r = (radius[i]! + (radius[j]! - radius[i]!) * t) * (1 - 0.8 * across * bow * (1 - outward));
  const at = a + turn * (t + (e * e * (3 - 2 * e) - t) * across) + wind(r);
  return [r * Math.cos(at), height[i]! + (height[j]! - height[i]!) * t, r * Math.sin(at)];
}
