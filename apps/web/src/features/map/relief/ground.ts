import { contours } from 'd3-contour';
import type { MapModel } from '../lib/model.js';
import { LAYOUT_SIZE } from '../lib/project.js';

/**
 * The relief's ground, without any drawing: where each memory's peg stands so
 * that no two cover each other, and how high the ground is under it. The
 * height is how much is known there. Units are the scene's own: a store of a
 * few thousand memories is about twenty across, x to the right and z towards
 * the reader. The server's y grows towards the reader here, so the relief is
 * the flat map seen from its other edge.
 */

/** Scene units from the middle of the server's [-1, 1] to its edge. */
const HALF = 10;
/** Room one peg needs, and how many pegs of that size the ground holds. */
const SPACING = 0.196;
const ROOM = 3800;
/** In a small store the pegs are this much larger at most, so that a few are seen at all. */
const LARGEST_PEG = 2.6;
const SPREAD_TRIES = 90;
/** Cells along one side of the density field. */
export const GRID = 240;
/** Memories per square unit at which the ground takes another step. */
const LEVELS = [0.28, 1.6, 3.2, 5, 7, 9, 11.2, 13.6, 16, 18.6, 21.2];
/** The densest place of a large store; a smaller one is measured against its own. */
const FULL = 23.5;
export const STEP = 0.2;

type Ring = [number, number][];

export interface Ground {
  xs: Float64Array;
  zs: Float64Array;
  /** A peg's size, 1 in a store of a few thousand: smaller where there is no room, larger where there are few. */
  peg: number;
  /** Half the side of the square the field covers. */
  half: number;
  field: Float64Array;
  levels: number[];
  /** The ground's height under each memory. */
  base: Float32Array;
}

export function buildGround({ xs, ys }: Pick<MapModel, 'xs' | 'ys'>): Ground {
  const n = xs.length;
  const scale = (2 * 1.1 * HALF) / LAYOUT_SIZE;
  const px = Float64Array.from(xs, (x) => (x - LAYOUT_SIZE / 2) * scale);
  const pz = Float64Array.from(ys, (y) => (LAYOUT_SIZE / 2 - y) * scale);
  const peg = Math.min(n > 1200 ? 1 : LARGEST_PEG, Math.sqrt((n > 1200 ? ROOM : 1200) / Math.max(1, n)));
  spread(px, pz, SPACING * peg);

  // A small store gets wider, lower hills: a few memories are a rise, not a spike each.
  const sigma = 0.44 * Math.min(2.4, Math.max(1, (600 / Math.max(1, n)) ** 0.25));
  const half = Math.max(0, ...extent(px), ...extent(pz)) + 3 * sigma + 0.3;
  const field = density(px, pz, half, sigma, Math.min(1, peg * peg));
  let peak = 0;
  for (const d of field) if (d > peak) peak = d;
  const steps = Math.min(LEVELS.length, Math.round(2 + 3 * Math.log10(Math.max(1, n))));
  const share = Math.min(1, peak / FULL);
  const levels = Array.from({ length: steps }, (_, i) => LEVELS[Math.floor((i * LEVELS.length) / steps)]! * share);
  const ground: Ground = { xs: px, zs: pz, peg, half, field, levels, base: new Float32Array(n) };
  for (let i = 0; i < n; i++) ground.base[i] = heightAt(ground, px[i]!, pz[i]!);
  return ground;
}

function extent(values: Float64Array): [number, number] {
  let low = 0;
  let high = 0;
  for (const v of values) {
    if (v < low) low = v;
    if (v > high) high = v;
  }
  return [-low, high];
}

/** Pushes places closer than `gap` apart until each has room: a dense place becomes a comb of pegs. */
export function spread(xs: Float64Array, zs: Float64Array, gap: number): void {
  const n = xs.length;
  // Memories at one and the same place need a direction to part in.
  for (let i = 0; i < n; i++) {
    xs[i]! += Math.cos(i * 2.4) * gap * 0.002 * Math.sqrt(i % 1000);
    zs[i]! += Math.sin(i * 2.4) * gap * 0.002 * Math.sqrt(i % 1000);
  }
  const next = new Int32Array(n);
  for (let pass = 0; pass < SPREAD_TRIES; pass++) {
    const [left, right] = extent(xs);
    const [far, near] = extent(zs);
    // A rim of empty cells, so that every place has eight neighbours to look into.
    const wide = Math.ceil((left + right) / gap) + 3;
    const cells = new Int32Array(wide * (Math.ceil((far + near) / gap) + 3)).fill(-1);
    const cellOf = (i: number) => (Math.floor((zs[i]! + far) / gap) + 1) * wide + Math.floor((xs[i]! + left) / gap) + 1;
    for (let i = 0; i < n; i++) {
      const k = cellOf(i);
      next[i] = cells[k]!;
      cells[k] = i;
    }
    let worst = 0;
    for (let i = 0; i < n; i++) {
      const home = cellOf(i);
      for (let c = 0; c < 9; c++) {
        for (let j = cells[home + (Math.floor(c / 3) - 1) * wide + (c % 3) - 1] ?? -1; j !== -1; j = next[j]!) {
          if (j <= i) continue;
          const dx = xs[j]! - xs[i]!;
          const dz = zs[j]! - zs[i]!;
          const square = dx * dx + dz * dz;
          if (square >= gap * gap) continue;
          const d = Math.sqrt(square) || 1e-9;
          const push = (gap - d) / 2 / d;
          xs[i]! -= dx * push;
          zs[i]! -= dz * push;
          xs[j]! += dx * push;
          zs[j]! += dz * push;
          if (gap - d > worst) worst = gap - d;
        }
      }
    }
    if (worst < gap * 0.04) return;
  }
}

function density(xs: Float64Array, zs: Float64Array, half: number, sigma: number, weight: number, only?: readonly number[]): Float64Array {
  const field = new Float64Array(GRID * GRID);
  const cell = (2 * half) / GRID;
  const reach = Math.ceil((sigma * 3) / cell);
  const top = weight / (2 * Math.PI * sigma * sigma);
  const count = only?.length ?? xs.length;
  for (let n = 0; n < count; n++) {
    const i = only ? only[n]! : n;
    const cx = (xs[i]! + half) / cell;
    const cz = (zs[i]! + half) / cell;
    for (let z = Math.max(0, Math.floor(cz) - reach); z <= Math.min(GRID - 1, Math.floor(cz) + reach); z++) {
      for (let x = Math.max(0, Math.floor(cx) - reach); x <= Math.min(GRID - 1, Math.floor(cx) + reach); x++) {
        const dx = (x + 0.5 - cx) * cell;
        const dz = (z + 0.5 - cz) * cell;
        field[z * GRID + x]! += top * Math.exp(-(dx * dx + dz * dz) / (2 * sigma * sigma));
      }
    }
  }
  return field;
}

/** How many steps up the ground is at a place. */
export function stepsAt({ field, half, levels }: Ground, x: number, z: number): number {
  const cell = (2 * half) / GRID;
  const fx = Math.min(GRID - 2, Math.max(0, (x + half) / cell - 0.5));
  const fz = Math.min(GRID - 2, Math.max(0, (z + half) / cell - 0.5));
  const i = Math.floor(fx);
  const j = Math.floor(fz);
  const u = fx - i;
  const v = fz - j;
  const at = (cx: number, cz: number) => field[cz * GRID + cx]!;
  const d = (at(i, j) * (1 - u) + at(i + 1, j) * u) * (1 - v) + (at(i, j + 1) * (1 - u) + at(i + 1, j + 1) * u) * v;
  let k = 0;
  while (k < levels.length && d > levels[k]!) k++;
  return k;
}

export function heightAt(ground: Ground, x: number, z: number): number {
  return stepsAt(ground, x, z) * STEP;
}

function ringArea(ring: Ring): number {
  return Math.abs(ring.reduce((sum, [x, z], i) => {
    const [nx, nz] = ring[(i + 1) % ring.length]!;
    return sum + (x * nz - nx * z) / 2;
  }, 0));
}

/** One polygon of a height step: its outline, then its holes, in scene units. */
export type Outline = Ring[];

/** The shape of every step of the ground, lowest first. Specks too small to carry a peg are left out. */
export function stepOutlines({ field, half, levels }: Ground): Outline[][] {
  const cell = (2 * half) / GRID;
  return contours().size([GRID, GRID]).smooth(true).thresholds(levels)(field as unknown as number[]).map((step) =>
    step.coordinates
      .map((polygon) => polygon.map((ring): Ring => ring.slice(0, -1).map(([x, z]) => [x! * cell - half, z! * cell - half])).filter((ring) => ringArea(ring) > 0.05))
      .filter((polygon) => polygon.length > 0)
  );
}

/** The line round the members of one region, drawn on the ground when it is chosen. */
export function regionOutline(ground: Ground, members: readonly number[]): Ring[] {
  const { half, peg } = ground;
  const cell = (2 * half) / GRID;
  const field = density(ground.xs, ground.zs, half, 0.34 * Math.max(1, peg), Math.min(1, peg * peg), members);
  let peak = 0;
  for (const d of field) if (d > peak) peak = d;
  const line = contours().size([GRID, GRID]).thresholds([Math.min(1.15, peak * 0.3)])(field as unknown as number[])[0]!;
  const rings = line.coordinates.map((polygon): Ring => polygon[0]!.map(([x, z]) => [x! * cell - half, z! * cell - half]));
  // Strays far from the rest would each get a circle of their own.
  const large = rings.filter((ring) => ringArea(ring) > 2);
  return large.length > 0 ? large : rings;
}
