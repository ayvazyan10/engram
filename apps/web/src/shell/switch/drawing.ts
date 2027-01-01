/**
 * The plate's drawing: height lines on the relief, a dotted spiral round its
 * axis on the galaxy, three cords between knots on the links. They are the
 * same four lines, and the progress of the switch turns one figure into the
 * next, as the window does with the map.
 */

/** Points along each line, and the length its dashes are counted in. */
export const LINE_LENGTH = 72;
type Line = [number, number][];

const line = (at: (i: number) => [number, number]): Line => Array.from({ length: LINE_LENGTH + 1 }, (_, i) => at(i));
const mix = (a: number, b: number, k: number) => a + (b - a) * k;

/** A share of a movement with an easy start and end. */
export function part(p: number, from: number, to: number): number {
  const t = Math.min(1, Math.max(0, (p - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

/** Four height lines round one summit, the steps between them even, as on a map. */
const HEIGHTS = ([[0.97, 0, 0, 1], [0.72, -1.6, -0.5, 0.95], [0.47, -3.2, -1, 0.8], [0.22, -4.6, -1.5, 0.5]] as const).map(([size, dx, dy, wobble]) =>
  line((i) => {
    const t = Math.PI + (i / LINE_LENGTH) * 2 * Math.PI;
    const r = 1 + wobble * (0.13 * Math.cos(2 * t + 0.5) + 0.1 * Math.cos(3 * t - 0.9) + 0.045 * Math.cos(5 * t + 1.7));
    return [23 + dx + 19.6 * size * r * Math.cos(t), 15 + dy + 13.2 * size * r * Math.sin(t)];
  })
);

/** Two arms and two small rings round the middle, seen from the side. */
const SPIRAL = ([[0.15, 0.2, 1, 3.9], [1.15, 0.2, 1, 3.9], [0, 0.1, 0.1, 6.28], [0, 0.05, 0.05, 6.28]] as const).map(([start, from, to, turn]) =>
  line((i) => {
    const u = i / LINE_LENGTH;
    const r = from + (to - from) * u ** 0.9;
    const t = Math.PI * start + turn * u;
    const x = 20.5 * r * Math.cos(t);
    const y = 10.4 * r * Math.sin(t);
    return [23 + x * 0.97 + y * 0.12, 15 - x * 0.14 + y];
  })
);
/** How many dots each line of the spiral falls apart into. */
const DOTS = [15, 15, 6, 4];

export const KNOTS = [[5.5, 21.5], [20, 25.5], [40.5, 18.5]] as const;
/** A cord is drawn there and back along one line, so that a closed height line can turn into it. */
const cord = (a: readonly [number, number], b: readonly [number, number], up: number) =>
  line((i) => {
    const t = (i / LINE_LENGTH) * 2;
    const u = t < 1 ? t : 2 - t;
    const x = u + (0.5 - 0.5 * Math.cos(Math.PI * u) - u) * 0.5;
    return [mix(a[0], b[0], x), mix(a[1], b[1], x) - up * Math.sin(Math.PI * u)];
  });
const CORDS = [
  cord(KNOTS[0], KNOTS[2], 17),
  cord(KNOTS[1], KNOTS[2], 11),
  cord(KNOTS[0], KNOTS[1], 8),
  line((i) => {
    const t = Math.PI + (i / LINE_LENGTH) * 2 * Math.PI;
    return [KNOTS[1][0] + 2.3 * Math.cos(t), KNOTS[1][1] + 2.3 * Math.sin(t)];
  }),
];

export interface Drawing {
  lines: { d: string; dash: string; width: number; fill: number }[];
  /** The galaxy's middle and its axis, and the knots at the cords' outer ends, from 0 to 1. */
  core: number;
  knots: number;
}

/** The drawing at a place of the row: 0 the galaxy, 1 the relief, 2 the links. */
export function drawingAt(p: number): Drawing {
  const galaxy = Math.min(1, Math.max(0, 1 - p));
  const links = Math.min(1, Math.max(0, p - 1));
  const dots = part(galaxy, 0.1, 0.8);
  const knots = part(links, 0.35, 0.95);
  const filled = 1 - part(Math.max(galaxy, links), 0, 0.3);
  return {
    core: part(galaxy, 0.4, 1),
    knots,
    lines: HEIGHTS.map((from, k) => {
      const to = galaxy > 0 ? SPIRAL[k]! : CORDS[k]!;
      const e = galaxy > 0 ? part(galaxy, 0.03 * k, 0.86 + 0.04 * k) : part(links, 0.04 * k, 0.8 + 0.05 * k);
      // The height lines turn as they wind up into the spiral.
      const turn = galaxy > 0 ? Math.sin(Math.PI * e) * 0.35 : 0;
      const d = from.map(([x, y], i) => {
        const dx = mix(x, to[i]![0], e) - 23;
        const dy = mix(y, to[i]![1], e) - 15;
        return `${(23 + dx * Math.cos(turn) - dy * Math.sin(turn)).toFixed(2)} ${(15 + dx * Math.sin(turn) * 0.6 + dy * Math.cos(turn)).toFixed(2)}`;
      });
      const gap = LINE_LENGTH / DOTS[k]!;
      return {
        d: `M${d.join('L')}`,
        dash: dots > 0 ? `${(gap * (1 - dots) + 0.01).toFixed(2)} ${(gap * dots).toFixed(2)}` : 'none',
        width: mix(1.15, k < 2 ? 1.75 : 1.2, dots),
        // The summit becomes the knot the cords meet in.
        fill: k === 3 && links > 0 ? Math.max(filled, knots) : filled,
      };
    }),
  };
}
