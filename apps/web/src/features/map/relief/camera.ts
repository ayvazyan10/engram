import { Matrix4, PerspectiveCamera, Vector3 } from 'three';
import { easeCubicInOut, type Rect } from '../lib/project.js';

/** Where the eye is: over a point of the ground, this far away, turned and tilted. */
export interface Look {
  x: number;
  z: number;
  distance: number;
  turn: number;
  tilt: number;
}

export type Point = readonly [x: number, y: number, z: number];

const TILT = 0.9;
/** From above, as good as straight down. */
const TOP_TILT = 1.52;
/** The view beside the relief is read from a little lower. */
const SIDE_TILT = 0.13;
/** And the links a little from the side. */
export const LINKS_TURN = 0.3;
const GLIDE_MS = 700;
const NEAREST = 13;

const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v));
const mix = (a: number, b: number, k: number) => a + (b - a) * k;

/**
 * The camera over the table. What matters stays inside `area`, the part of the
 * window nothing lies on, and the picture is drawn under all of it. At home it
 * shows everything, and the switch leads it from the relief's home to that of
 * the view beside it; once the reader has moved it, it stays where they put it.
 */
export class ReliefCamera {
  readonly lens = new PerspectiveCamera(22, 1, 3, 2400);
  look: Look = { x: 0, z: 0, distance: 50, turn: 0, tilt: TILT };
  width = 1;
  height = 1;
  area: Rect = { left: 0, top: 0, right: 1, bottom: 1 };
  /** 0 on the relief, 1 on the view beside it. */
  side = 0;
  atHome = true;
  /** How close the smallest pegs may be brought. */
  nearest = NEAREST;
  private reliefHome: Look | null = null;
  private sideHome: Look | null = null;
  private half = 10;
  private glide: { from: Look; to: Look; t0: number; home: boolean } | null = null;
  private readonly matrix = new Matrix4();
  private readonly v = new Vector3();

  aim(): void {
    if (this.atHome && this.reliefHome && !this.glide) {
      const a = this.reliefHome;
      const b = this.sideHome ?? a;
      const k = this.side;
      this.look = { x: mix(a.x, b.x, k), z: mix(a.z, b.z, k), distance: mix(a.distance, b.distance, k), turn: mix(a.turn, b.turn, k), tilt: TILT };
    }
    const { x, z, distance, turn } = this.look;
    const tilt = this.look.tilt < 1.3 ? this.look.tilt - SIDE_TILT * this.side : this.look.tilt;
    const { lens, area, width, height } = this;
    lens.position.set(x + distance * Math.cos(tilt) * Math.sin(turn), distance * Math.sin(tilt), z + distance * Math.cos(tilt) * Math.cos(turn));
    lens.lookAt(x, 0, z);
    lens.aspect = width / height;
    lens.setViewOffset(width, height, width / 2 - (area.left + area.right) / 2, height / 2 - (area.top + area.bottom) / 2, width, height);
    lens.updateMatrixWorld();
    this.matrix.multiplyMatrices(lens.projectionMatrix, lens.matrixWorldInverse);
  }

  project(x: number, y: number, z: number): [number, number] {
    this.v.set(x, y, z).applyMatrix4(this.matrix);
    return [((this.v.x + 1) / 2) * this.width, ((1 - this.v.y) / 2) * this.height];
  }

  /** Pixels one unit of the ground takes across, in the middle of the picture. */
  get scale(): number {
    const { x, z, turn } = this.look;
    const dx = Math.cos(turn) / 2;
    const dz = -Math.sin(turn) / 2;
    const a = this.project(x - dx, 0, z - dz);
    const b = this.project(x + dx, 0, z + dz);
    return Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
  }

  /** The look that shows all the points inside the free area, with room round them. */
  fit(points: readonly Point[], pad: number, nearest = 0, turn = this.look.turn, tilt = this.look.tilt > 1.3 ? this.look.tilt : TILT): Look {
    const kept = { look: this.look, atHome: this.atHome, glide: this.glide };
    this.atHome = false;
    this.glide = null;
    const { area } = this;
    const bounds = (of: (p: Point) => [number, number]): [number, number, number, number] => {
      const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const p of points) {
        const [a, b] = of(p);
        box[0] = Math.min(box[0], a);
        box[1] = Math.min(box[1], b);
        box[2] = Math.max(box[2], a);
        box[3] = Math.max(box[3], b);
      }
      return box;
    };
    const [x0, z0, x1, z1] = bounds(([x, , z]) => [x, z]);
    const look: Look = { x: (x0 + x1) / 2, z: (z0 + z1) / 2, distance: 50, turn, tilt };
    this.look = look;
    let low = 6;
    let high = 1200;
    for (let i = 0; i < 22; i++) {
      look.distance = (low + high) / 2;
      this.aim();
      const box = bounds((p) => this.project(...p));
      const fits = box[2] - box[0] < area.right - area.left - 2 * pad && box[3] - box[1] < area.bottom - area.top - 2 * pad;
      if (fits) high = look.distance;
      else low = look.distance;
      const s = this.scale;
      const u = ((box[0] + box[2]) / 2 - (area.left + area.right) / 2) / s * 0.8;
      const v = ((box[1] + box[3]) / 2 - (area.top + area.bottom) / 2) / s * 0.8;
      look.x += u * Math.cos(turn) + v * Math.sin(turn);
      look.z += v * Math.cos(turn) - u * Math.sin(turn);
    }
    look.distance = Math.max(look.distance, nearest);
    Object.assign(this, kept);
    this.aim();
    return look;
  }

  /** What home is on the relief, and on the view beside it once there is one: everything, as large as it fits. */
  setHomes(relief: readonly Point[], side: { points: readonly Point[]; turn: number } | null, half: number, pad: number, nearest = 12): void {
    this.half = half;
    if (relief.length === 0 || this.area.right - this.area.left < 40 || this.area.bottom - this.area.top < 40) return;
    const kept = this.side;
    this.side = 0;
    this.reliefHome = this.fit(relief, pad, nearest, 0, TILT);
    this.side = 1;
    this.sideHome = side && this.fit(side.points, pad, nearest, side.turn, TILT);
    this.side = kept;
    this.aim();
  }

  /** Where points would be on the screen from another look. */
  seenFrom(look: Look, points: readonly Point[]): [number, number][] {
    const kept = { look: this.look, atHome: this.atHome };
    this.look = look;
    this.atHome = false;
    this.aim();
    const seen = points.map((p) => this.project(...p));
    Object.assign(this, kept);
    this.aim();
    return seen;
  }

  goHome(still: boolean): void {
    const home = this.side > 0.5 ? (this.sideHome ?? this.reliefHome) : this.reliefHome;
    if (!home) return;
    this.glideTo({ ...home, tilt: TILT }, still);
    if (this.glide) this.glide.home = true;
    else this.atHome = true;
  }

  glideTo(to: Partial<Look>, still: boolean): void {
    this.atHome = false;
    this.glide = null;
    if (still) this.look = { ...this.look, ...to };
    else this.glide = { from: { ...this.look }, to: { ...this.look, ...to }, t0: performance.now(), home: false };
  }

  /** One frame of a glide; false when nothing moves. */
  advance(now: number): boolean {
    const { glide } = this;
    if (!glide) return false;
    const t = Math.min(1, Math.max(0, (now - glide.t0) / GLIDE_MS));
    const k = easeCubicInOut(t);
    const { from, to } = glide;
    this.look = { x: mix(from.x, to.x, k), z: mix(from.z, to.z, k), distance: mix(from.distance, to.distance, k), turn: mix(from.turn, to.turn, k), tilt: mix(from.tilt, to.tilt, k) };
    if (t === 1) {
      this.glide = null;
      this.atHome = glide.home;
    }
    return true;
  }

  pan(dx: number, dy: number): void {
    this.stop();
    const { look } = this;
    const s = 1 / this.scale;
    const mx = -dx * s;
    const mz = (-dy * s) / Math.sin(look.tilt);
    look.x = clamp(look.x + mx * Math.cos(look.turn) + mz * Math.sin(look.turn), -this.half, this.half);
    look.z = clamp(look.z + mz * Math.cos(look.turn) - mx * Math.sin(look.turn), -this.half, this.half);
  }

  /** Nearer (below 1) or farther, keeping what is under the given point there. Coming near, the eye rises. */
  zoomed(factor: number, at?: readonly [number, number]): Look {
    const { look, area } = this;
    const far = Math.max(this.reliefHome?.distance ?? 50, this.sideHome?.distance ?? 0);
    const distance = clamp(look.distance * factor, Math.min(this.nearest, far), far * 1.25);
    const next = { ...look, distance };
    if (look.tilt < 1.3 && look.tilt > 0.8) next.tilt = TILT + 0.28 * clamp((far - distance) / Math.max(1, far - this.nearest), 0, 1);
    if (at) {
      const k = (1 - distance / look.distance) / this.scale;
      const mx = (at[0] - (area.left + area.right) / 2) * k;
      const mz = ((at[1] - (area.top + area.bottom) / 2) * k) / Math.sin(look.tilt);
      next.x = clamp(look.x + mx * Math.cos(look.turn) + mz * Math.sin(look.turn), -this.half, this.half);
      next.z = clamp(look.z + mz * Math.cos(look.turn) - mx * Math.sin(look.turn), -this.half, this.half);
    }
    return next;
  }

  /** Turned and tilted by hand. */
  orbit(dx: number, dy: number): void {
    this.stop();
    this.look.turn += dx * 0.006;
    this.look.tilt = clamp(this.look.tilt + dy * 0.004, 0.5, TOP_TILT);
  }

  turnBy(angle: number, still: boolean): void {
    this.glideTo({ turn: (this.glide?.to.turn ?? this.look.turn) + angle }, still);
  }

  fromAbove(on: boolean, still: boolean): void {
    this.glideTo({ tilt: on ? TOP_TILT : TILT }, still);
  }

  private stop(): void {
    this.glide = null;
    this.atHome = false;
  }
}
