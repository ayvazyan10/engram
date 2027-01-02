import type { Color, Object3D } from 'three';
import type { Rect } from '../lib/project.js';
import type { Links } from '../lib/links.js';
import type { MapModel } from '../lib/model.js';
import type { Look, ReliefCamera, SideHome } from './camera.js';
import type { Ground } from './ground.js';
import type { Label, Placer, Slot } from './labels.js';
import type { Palette } from './palette.js';
import type { Asked, Peg, Tone } from './pose.js';

/** What the map shows right now, by memory index where a memory is meant. */
export interface Shown {
  asked: Asked;
  /** The keyboard's memory, and the one a row of the list points at. */
  focus: number;
  hover: number;
  nameOf: (regionId: string) => string;
  /** What a memory is called on the map. */
  titleOf: (index: number) => string;
  /** Pairs to join with a line: the Faults lens. */
  faults: readonly (readonly [number, number])[] | null;
  /** Memories that appeared while the map was open, with when. */
  arrivals: ReadonlyMap<string, number>;
  /** The links, once they have been loaded. */
  links: Links | null;
  /** The chosen road between two regions, and the one a row of the list points at, by key. */
  road: string | null;
  overRoad: string | null;
  /** The way between two memories, from the first to the last. */
  way: readonly number[] | null;
  still: boolean;
  phone: boolean;
}

/** What the scene lends a view: where things are on the screen, and how names and lines get there. */
export interface Stage {
  readonly camera: ReliefCamera;
  readonly placer: Placer;
  readonly palette: Palette;
  readonly ground: Ground;
  readonly model: MapModel;
  /** The region whose name the pointer is on. */
  readonly overRegion: string | null;
  /** The top and the foot of a memory's peg on the screen. */
  head: (i: number) => [number, number];
  foot: (i: number) => [number, number];
  /** A memory's name as a label of this kind, cut at `limit` px. */
  name: (kind: Label['kind'], i: number, limit: number, slots?: readonly Slot[]) => Label;
  area: Rect;
}

export interface SidePeg extends Peg {
  /** Against the usual width, 1. */
  width?: number;
}

/** What every peg does in a view: those in `up` stand out, the others rest, or lie down when `sink`. */
export interface SidePose {
  up: Map<number, SidePeg>;
  sink: boolean;
}

/**
 * A view the relief turns into, and back. The scene owns the pegs, the ground,
 * the camera and the names; a view says where each memory stands in it, and
 * brings what it adds to the picture. One number leads from the relief (0) to
 * the view (1): the scene moves every peg along it, and the view draws its own
 * things for it.
 */
interface View {
  /** Where each memory stands here. */
  readonly xs: Float32Array;
  readonly ys: Float32Array;
  readonly zs: Float32Array;
  /** What home shows here, and from where it is seen. */
  readonly home: SideHome;
  /** What the pegs do in answer to what is asked. */
  pose: (shown: Shown) => SidePose;
  /** The pegs have their new heights: everything joined to them follows. */
  settle: (shown: Shown, heights: Float32Array, now: number, still: boolean) => void;
  /** Its own movement in a frame; false when it rests. */
  tick: (now: number) => boolean;
  /** Places this view's names, in the order of their weight. */
  label: (stage: Stage, shown: Shown) => void;
  /** Where the camera goes for what is chosen, or null to stay. */
  look: (camera: ReliefCamera, shown: Shown) => Look | null;
  dispose: () => void;
}

/** A view that stays on the table: the same pegs on the same ground, laid another way. */
export interface TableView extends View {
  readonly sky?: undefined;
  /** What the view adds to the scene. */
  readonly root: Object3D;
  /** Memories that leave their region on the way: they travel in an arc. */
  readonly leaping: ReadonlySet<number>;
  /** The ground here: how flat, how high it lies, and its colours from the lowest step to the highest. */
  readonly plate: { scale: number; lift: number; low: Color; high: Color };
  /** A peg's height here when nothing is asked of it. */
  rest: (i: number) => number;
  colour: (i: number, tone: Tone) => Color;
  travel: (k: number) => void;
  /** How many pixels a unit of the ground takes, before each frame is drawn. */
  scale: (pixels: number) => void;
  /** A road under the pointer, where no memory is: its key. */
  roadAt: (camera: ReliefCamera, x: number, y: number) => string | null;
}

/** A view without a table: the ground sinks into the night, every peg shrinks to a light on its way, and the view draws those itself. */
export interface SkyView extends View {
  readonly sky: { night: Color };
  /** Where a memory is on its way from a height on the relief, and how much of its peg is left. */
  path: (i: number, k: number, from: number) => readonly [x: number, y: number, z: number, peg: number];
  resize: (width: number, height: number, ratio: number) => void;
  /** Lays the lights over what the scene has drawn. */
  draw: (camera: ReliefCamera, k: number, now: number) => void;
}

export type SideView = TableView | SkyView;
