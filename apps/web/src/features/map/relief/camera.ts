import { Matrix4, PerspectiveCamera, Vector3 } from 'three';
import { easeCubicInOut, type Rect } from '../lib/project.js';

/** Where the eye is: over a point of the ground, this far away, turned and tilted. */
export interface Look {
  x: number;
  /** How high over the ground the point is. */
  y: number;
  z: number;
  distance: number;
  turn: number;
  tilt: number;
}

export type Point = readonly [x: number, y: number, z: number];

/** A view that is not read like a table, but hangs free: seen through a wider lens for its depth, lying a little aslant. */
export interface Eye {
  tilt: number;
  /** Degrees from the upper to the lower edge of the window. */
  lens: number;
  roll: number;
  /** Room round it at home, in px. */
  pad: number;
  nearest: number;
}

/** What home shows on a view beside the relief, and from where. */
export interface SideHome {
  points: readonly Point[];
  turn: number;
  /** Set for a view that hangs free; what it shows stands round the middle of the scene. */
  eye?: Eye;
}

const TILT = 0.9;
/** From above, as good as straight down. */
const TOP_TILT = 1.52;
/** The view beside the relief is read from a little lower. */
const SIDE_TILT = 0.13;
/** And the links a little from the side. */
export const LINKS_TURN = 0.3;
const GLIDE_MS = 700;
const FREE_GLIDE_MS = 1100;
/** How much of the speed of a throw is left after a second, as the power of e. */
const DRAG = 3.2;
const LENS = 22;
const NEAREST = 13;

const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v));
const mix = (a: number, b: number, k: number) => a + (b - a) * k;
const between = (a: Look, b: Look, k: number): Look => ({
  x: mix(a.x, b.x, k), y: mix(a.y, b.y, k), z: mix(a.z, b.z, k), distance: mix(a.distance, b.distance, k), turn: mix(a.turn, b.turn, k), tilt: mix(a.tilt, b.tilt, k),
});
/** Half the height a lens sees at a distance of 1. */
const reachOf = (degrees: number) => Math.tan((degrees * Math.PI) / 360);
/** The same turn without the whole rounds. */
const shortest = (turn: number) => turn - 2 * Math.PI * Math.floor(turn / (2 * Math.PI) + 0.5);

/**
 * The camera over the table. What matters stays inside `area`, the part of the
 * window nothing lies on, and the picture is drawn under all of it. At home it
 * shows everything, and the switch leads it from the relief's home to that of
 * the view beside it; once the reader has moved it, it stays where they put it.
 */
export class ReliefCamera {
  readonly lens = new PerspectiveCamera(LENS, 1, 3, 2400);
  look: Look = { x: 0, y: 0, z: 0, distance: 50, turn: 0, tilt: TILT };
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
  private eye: Eye | null = null;
  private half = 10;
  private glide: { from: Look; to: Look; t0: number; ms: number; home: boolean } | null = null;
  /** The homes as they are, while the way from one to the other starts where the reader stood. */
  private left: { relief: Look | null; side: Look | null; at: 0 | 1; atHome: boolean } | null = null;
  /** The speed the hand left it with, in turn and tilt per second. */
  private thrown: [turn: number, tilt: number] = [0, 0];
  private advanced = 0;
  private readonly matrix = new Matrix4();
  private readonly v = new Vector3();

  aim(): void {
    if (this.atHome && this.reliefHome && !this.glide) {
      this.look = between(this.reliefHome, this.sideHome ?? this.reliefHome, this.side);
    }
    const { x, y, z, turn } = this.look;
    const { lens, area, width, height, eye } = this;
    const tilt = this.look.tilt < 1.3 && !eye ? this.look.tilt - SIDE_TILT * this.side : this.look.tilt;
    lens.fov = eye ? mix(LENS, eye.lens, this.side) : LENS;
    const away = this.away;
    lens.position.set(x + away * Math.cos(tilt) * Math.sin(turn), y + away * Math.sin(tilt), z + away * Math.cos(tilt) * Math.cos(turn));
    lens.lookAt(x, y, z);
    if (eye) lens.rotateZ(eye.roll * this.side);
    lens.aspect = width / height;
    lens.setViewOffset(width, height, width / 2 - (area.left + area.right) / 2, height / 2 - (area.top + area.bottom) / 2, width, height);
    lens.updateMatrixWorld();
    this.matrix.multiplyMatrices(lens.projectionMatrix, lens.matrixWorldInverse);
  }

  /** How far the eye really is: a wider lens stands nearer to show the same. */
  get away(): number {
    return (this.look.distance * reachOf(LENS)) / reachOf(this.lens.fov);
  }

  /** The eye of the view beside the relief, once the picture is rather there than here. */
  private get own(): Eye | null {
    return this.side > 0.5 ? this.eye : null;
  }

  /** From how far home is seen. */
  get homeDistance(): number {
    return (this.side > 0.5 ? this.sideHome : this.reliefHome)?.distance ?? this.look.distance;
  }

  project(x: number, y: number, z: number): [number, number] {
    this.v.set(x, y, z).applyMatrix4(this.matrix);
    return [((this.v.x + 1) / 2) * this.width, ((1 - this.v.y) / 2) * this.height];
  }

  /** Pixels one unit of the ground takes across, in the middle of the picture. */
  get scale(): number {
    const { x, y, z, turn } = this.look;
    const dx = Math.cos(turn) / 2;
    const dz = -Math.sin(turn) / 2;
    const a = this.project(x - dx, y, z - dz);
    const b = this.project(x + dx, y, z + dz);
    return Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
  }

  /** The look that shows all the points inside the free area, with room round them. `round` keeps the middle of the scene in the middle and only moves up or down. */
  fit(points: readonly Point[], pad: number, nearest = 0, turn = this.look.turn, tilt = this.look.tilt > 1.3 || this.own ? this.look.tilt : TILT, round = false): Look {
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
    const look: Look = { x: round ? 0 : (x0 + x1) / 2, y: 0, z: round ? 0 : (z0 + z1) / 2, distance: 50, turn, tilt };
    const roll = (this.eye?.roll ?? 0) * this.side;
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
      if (round && s < 1) continue;
      const across = ((box[0] + box[2]) / 2 - (area.left + area.right) / 2) / s * 0.8;
      const down = ((box[1] + box[3]) / 2 - (area.top + area.bottom) / 2) / s * 0.8;
      const u = across * Math.cos(roll) - down * Math.sin(roll);
      const v = across * Math.sin(roll) + down * Math.cos(roll);
      if (round) {
        look.y -= v / Math.max(0.4, Math.cos(tilt));
        continue;
      }
      look.x += u * Math.cos(turn) + v * Math.sin(turn);
      look.z += v * Math.cos(turn) - u * Math.sin(turn);
    }
    look.distance = Math.max(look.distance, nearest);
    Object.assign(this, kept);
    this.aim();
    return look;
  }

  /** What home is on the relief, and on the view beside it once there is one: everything, as large as it fits. */
  setHomes(relief: readonly Point[], side: SideHome | null, half: number, pad: number, nearest = 12): void {
    this.half = half;
    // A view that turns by itself is not turned back because the window or the store has changed.
    const turn = side?.eye && this.eye ? (this.sideHome?.turn ?? side.turn) : (side?.turn ?? 0);
    this.eye = side?.eye ?? null;
    if (relief.length === 0 || this.area.right - this.area.left < 40 || this.area.bottom - this.area.top < 40) return;
    const kept = this.side;
    this.side = 0;
    this.reliefHome = this.fit(relief, pad, nearest, 0, TILT);
    this.side = 1;
    this.sideHome = side && (side.eye ? this.fit(side.points, side.eye.pad, 0, turn, side.eye.tilt, true) : this.fit(side.points, pad, nearest, turn, TILT));
    this.side = kept;
    this.left = null;
    this.aim();
  }

  /** The way to or from a view that hangs free starts where the reader stands, and not with a jump home. */
  depart(): void {
    const at = this.side > 0.5 ? 1 : 0;
    this.left = { relief: this.reliefHome, side: this.sideHome, at, atHome: this.atHome && !this.glide };
    const from = { ...this.look, turn: shortest(this.look.turn) };
    if (at === 1) this.sideHome = from;
    else this.reliefHome = from;
    this.atHome = true;
    this.glide = null;
    this.thrown = [0, 0];
  }

  /** At the other end it is at home; back where it started it stands as it did. */
  arrive(): void {
    const { left } = this;
    if (!left) return;
    this.aim();
    this.left = null;
    this.reliefHome = left.relief;
    this.sideHome = left.side;
    if (this.side === left.at) this.atHome = left.atHome;
    // The next visit starts the right way round again.
    if (this.side === 0 && this.sideHome) this.sideHome.turn = 0;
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
    // What hangs free is whole from every side, so it need not be turned back.
    if (this.own) home.turn = this.look.turn;
    this.glideTo(home, still);
    if (this.glide) this.glide.home = true;
    else this.atHome = true;
  }

  glideTo(to: Partial<Look>, still: boolean, ms = this.own ? FREE_GLIDE_MS : GLIDE_MS): void {
    this.stop();
    if (still) this.look = { ...this.look, ...to };
    else this.glide = { from: { ...this.look }, to: { ...this.look, ...to }, t0: performance.now(), ms, home: false };
  }

  /** The first look: the picture is whole, and settles into its place. */
  settleIn(): void {
    const home = this.sideHome;
    if (!home) return;
    this.look = { ...home, turn: home.turn - 0.16, tilt: home.tilt + 0.1, distance: home.distance * 1.06 };
    this.glide = { from: this.look, to: { ...home }, t0: performance.now(), ms: FREE_GLIDE_MS, home: true };
  }

  /** One frame of a glide, or of what a throw has left; false when nothing moves. */
  advance(now: number): boolean {
    const passed = Math.min(0.05, (now - this.advanced) / 1000);
    this.advanced = now;
    const { glide, thrown } = this;
    if (!glide) {
      if (Math.abs(thrown[0]) + Math.abs(thrown[1]) < 0.004) return false;
      this.swing(thrown[0] * passed, thrown[1] * passed);
      const left = Math.exp(-passed * DRAG);
      this.thrown = [thrown[0] * left, thrown[1] * left];
      return true;
    }
    const t = Math.min(1, Math.max(0, (now - glide.t0) / glide.ms));
    this.look = between(glide.from, glide.to, easeCubicInOut(t));
    if (t === 1) {
      this.glide = null;
      this.atHome = glide.home;
    }
    return true;
  }

  pan(dx: number, dy: number): void {
    this.stop();
    const { look } = this;
    [look.x, look.z] = this.shifted(look, -dx, -dy);
  }

  /** The point looked at, moved over the ground by so many px of the screen. */
  private shifted({ x, z, turn, tilt }: Look, dx: number, dy: number): [number, number] {
    const roll = (this.eye?.roll ?? 0) * this.side;
    const s = 1 / this.scale;
    const mx = (dx * Math.cos(roll) - dy * Math.sin(roll)) * s;
    const mz = ((dx * Math.sin(roll) + dy * Math.cos(roll)) * s) / Math.max(0.3, Math.sin(tilt));
    return [clamp(x + mx * Math.cos(turn) + mz * Math.sin(turn), -this.half, this.half), clamp(z + mz * Math.cos(turn) - mx * Math.sin(turn), -this.half, this.half)];
  }

  /** Nearer (below 1) or farther, keeping what is under the given point there. Coming near, the eye rises. */
  zoomed(factor: number, at?: readonly [number, number]): Look {
    const { look, area } = this;
    const far = Math.max(this.reliefHome?.distance ?? 50, this.sideHome?.distance ?? 0);
    const nearest = Math.min(this.own?.nearest ?? this.nearest, far);
    const distance = clamp(look.distance * factor, nearest, far * 1.25);
    const next = { ...look, distance };
    if (!this.own && look.tilt < 1.3 && look.tilt > 0.8) next.tilt = TILT + 0.28 * clamp((far - distance) / Math.max(1, far - this.nearest), 0, 1);
    if (at) {
      const k = 1 - distance / look.distance;
      [next.x, next.z] = this.shifted(look, (at[0] - (area.left + area.right) / 2) * k, (at[1] - (area.top + area.bottom) / 2) * k);
    }
    return next;
  }

  /** Turned and tilted by hand. */
  orbit(dx: number, dy: number): void {
    this.stop();
    this.look.turn += dx * 0.006;
    this.look.tilt = clamp(this.look.tilt + dy * 0.004, 0.5, TOP_TILT);
  }

  /** What hangs free turns under the hand like a wheel, from its edge to its full face. */
  swing(turn: number, tilt: number): void {
    this.glide = null;
    this.atHome = false;
    this.look.turn += turn;
    this.look.tilt = clamp(this.look.tilt + tilt, 0.02, 1.55);
  }

  /** Let go with a speed, in turn and tilt per second: it runs out by its own weight. */
  throw(turn: number, tilt: number): void {
    this.thrown = [turn, tilt];
  }

  /** Goes round the middle of the scene, which then seems to turn the other way. Home goes with it. */
  revolve(angle: number): void {
    const look = this.atHome && this.sideHome ? this.sideHome : this.look;
    const { x, z } = look;
    look.turn += angle;
    look.x = x * Math.cos(angle) + z * Math.sin(angle);
    look.z = z * Math.cos(angle) - x * Math.sin(angle);
  }

  get gliding(): boolean {
    return this.glide !== null;
  }

  turnBy(angle: number, still: boolean): void {
    this.glideTo({ turn: (this.glide?.to.turn ?? this.look.turn) + angle }, still);
  }

  fromAbove(on: boolean, still: boolean): void {
    this.glideTo({ tilt: on ? TOP_TILT : (this.own?.tilt ?? TILT) }, still);
  }

  private stop(): void {
    this.glide = null;
    this.thrown = [0, 0];
    this.atHome = false;
  }
}
