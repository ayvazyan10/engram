import { describe, expect, it } from 'vitest';
import { buildLinks } from '../../../lib/links.js';
import { buildModel } from '../../../lib/model.js';
import { NOW, node, payload } from '../../../__tests__/payload.js';
import { buildGround } from '../../../relief/ground.js';
import { KIND, along, hull, layOutGalaxy } from '../order.js';

const DAY = 86_400_000;

/** A store of `n` in six regions, each memory linked to the one before it in its region; every twentieth to nothing, and twelve that only know each other. */
function store(n: number) {
  const nodes = Array.from({ length: n }, (_, i) =>
    node(`n${i}`, { regionId: `r${i % 6}`, x: 0.6 * Math.cos(i % 6) + 0.1 * Math.cos(i), y: 0.6 * Math.sin(i % 6) + 0.1 * Math.sin(i), retention: (i % 10) / 10, createdAt: new Date(NOW - ((n - i) / n) * 60 * DAY).toISOString() })
  );
  const model = buildModel(payload({ nodes }));
  const lonely = (i: number) => i % 20 === 7;
  const apart = (i: number) => i >= 24 && i < 36;
  const edges = nodes.flatMap((_, i) => {
    if (lonely(i) || apart(i)) return [];
    const before = [6, 12, 18, 1].map((d) => i - d).filter((j) => j >= 0 && !lonely(j) && !apart(j));
    return before.map((j) => ({ sourceId: `n${j}`, targetId: `n${i}`, strength: 0.5 + (i % 5) / 10, relationship: 'relates_to' }));
  });
  for (let i = 25; i < 36; i++) if (!lonely(i)) edges.push({ sourceId: 'n24', targetId: `n${i}`, strength: 0.7, relationship: 'relates_to' });
  const links = buildLinks(edges, model);
  return { links, model, ground: buildGround(model) };
}
const lay = ({ links, model, ground }: ReturnType<typeof store>) => layOutGalaxy(links, model, ground, NOW);

describe('the order of the galaxy', () => {
  const big = store(1200);
  const order = lay(big);

  it('gives the same store the same galaxy', () => {
    expect([...lay(store(1200)).xs]).toEqual([...order.xs]);
    expect([...order.xs, ...order.ys, ...order.zs].every(Number.isFinite)).toBe(true);
  });

  it('holds the best linked and most kept in the core, and lets time run outwards along the arms', () => {
    const of = (kind: number) => big.model.nodes.flatMap((_, i) => (order.kind[i] === kind ? [i] : []));
    const core = of(KIND.core);
    const arms = of(KIND.arm);
    const kept = (list: number[]) => list.reduce((sum, i) => sum + big.model.nodes[i]!.retention, 0) / list.length;
    expect(core.length).toBeGreaterThan(50);
    expect(kept(core)).toBeGreaterThan(kept(arms));
    expect(Math.max(...core.map((i) => order.radius[i]!))).toBeLessThan(Math.max(...arms.map((i) => order.radius[i]!)) / 3);
    const byTime = [...arms].sort((a, b) => big.model.created[a]! - big.model.created[b]!);
    byTime.slice(1).forEach((i, k) => expect(order.radius[i]!).toBeGreaterThanOrEqual(order.radius[byTime[k]!]!));
  });

  it('floats a group that knows only itself beside the disc, and what is linked to nothing alone', () => {
    expect(order.isles[0]!.members).toHaveLength(11);
    expect(order.isles[0]!.members[0]).toBe(24);
    expect(order.lone).toHaveLength(60);
    expect(order.lone.every((i) => order.kind[i] === KIND.halo && Math.abs(order.ys[i]!) > 1)).toBe(true);
  });

  it('keeps everything that has a name inside what home shows, and has a place for the name of every region', () => {
    const wide = Math.max(...hull(order).map(([x, , z]) => Math.hypot(x, z)));
    for (let i = 0; i < 1200; i++) if (order.kind[i]! <= KIND.arm) expect(order.radius[i]!).toBeLessThan(wide);
    expect([...order.seats.keys()].sort()).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
  });

  it('shows where this day begins only when something was stored on it', () => {
    expect(order.today).not.toBeNull();
    const old = store(200);
    old.model.created.forEach((t, i) => (old.model.created[i] = t - 9 * DAY));
    expect(lay(old).today).toBeNull();
  });

  it('puts all of a small store, and of one with hardly any links, into the core and the arms', () => {
    for (const n of [1, 20]) expect(lay(store(n))).toMatchObject({ few: true, isles: [], lone: [] });
    const { model, ground } = store(400);
    const unlinked = layOutGalaxy(buildLinks([], model), model, ground, NOW);
    expect(unlinked).toMatchObject({ few: false, isles: [], lone: [] });
    expect([...unlinked.kind].every((kind) => kind <= KIND.arm)).toBe(true);
    expect(lay(store(0)).xs).toHaveLength(0);
  });

  it('runs a link from the one star to the other', () => {
    for (const { a, b } of big.links.links.slice(0, 200)) {
      for (const [t, i] of [[0, a], [1, b]] as const) along(order, a, b, t).forEach((v, axis) => expect(v).toBeCloseTo([order.xs, order.ys, order.zs][axis]![i]!, 3));
    }
  });
});
