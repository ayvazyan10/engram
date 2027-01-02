import { describe, expect, it } from 'vitest';
import { LAYOUT_SIZE } from '../../lib/project.js';
import { STEP, buildGround, regionOutline, spread, stepOutlines, stepsAt } from '../ground.js';

/** A store of `n` memories in four crowded places, the same every time. */
function store(n: number) {
  let seed = 11;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = LAYOUT_SIZE * (0.3 + 0.4 * (i % 2) + 0.12 * (random() + random() - 1));
    ys[i] = LAYOUT_SIZE * (0.3 + 0.4 * ((i >> 1) % 2) + 0.12 * (random() + random() - 1));
  }
  return { xs, ys };
}

function nearest(xs: Float64Array, zs: Float64Array): number {
  let low = Infinity;
  for (let i = 0; i < xs.length; i++) for (let j = 0; j < i; j++) low = Math.min(low, Math.hypot(xs[i]! - xs[j]!, zs[i]! - zs[j]!));
  return low;
}

describe('the ground', () => {
  it('gives every peg room, also where the store put many at one place', () => {
    const xs = new Float64Array(60).fill(1);
    const zs = new Float64Array(60).fill(2);
    spread(xs, zs, 0.2);
    expect(nearest(xs, zs)).toBeGreaterThan(0.17);
    const ground = buildGround(store(1500));
    expect(nearest(ground.xs, ground.zs)).toBeGreaterThan(0.15);
    expect(ground.peg).toBe(1);
  });

  it('is the flat map seen from its other edge, and is highest where most is known', () => {
    const ground = buildGround(store(1500));
    // The second place of the store: right of the middle, in the upper half of the flat map and the near one here.
    expect(ground.xs[1]).toBeGreaterThan(0);
    expect(ground.zs[1]).toBeGreaterThan(0);
    expect(stepsAt(ground, 4.4, 4.4)).toBeGreaterThan(7);
    expect(stepsAt(ground, 0, 0)).toBeLessThan(3);
    expect(Math.max(...ground.base)).toBeCloseTo(ground.levels.length * STEP);
  });

  it('draws one low rise for one memory, and more steps the more there are', () => {
    const one = buildGround({ xs: Float64Array.of(500), ys: Float64Array.of(500) });
    expect(one.levels).toHaveLength(2);
    expect(stepOutlines(one).map((step) => step.length)).toEqual([1, 1]);
    expect(buildGround(store(20)).levels).toHaveLength(6);
    expect(buildGround(store(1500)).levels).toHaveLength(11);
    expect(buildGround({ xs: new Float64Array(0), ys: new Float64Array(0) }).base).toHaveLength(0);
  });

  it('makes the pegs narrower where twenty thousand must stand on the same ground', () => {
    const ground = buildGround(store(20_000));
    expect(ground.peg).toBeCloseTo(0.436, 2);
    expect(ground.half).toBeLessThan(13);
  });

  it('draws a line round the members of a region', () => {
    const ground = buildGround(store(400));
    const members = Array.from({ length: 100 }, (_, i) => i * 4);
    const rings = regionOutline(ground, members);
    expect(rings).toHaveLength(1);
    expect(rings[0]!.every(([x, z]) => x < 0 && z > 0)).toBe(true);
  });
});
