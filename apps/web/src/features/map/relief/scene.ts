import { Color, DirectionalLight, HemisphereLight, PCFShadowMap, Scene, WebGLRenderer, type MeshStandardMaterial } from 'three';
import { STEP, buildGround, heightAt, regionOutline, type Ground } from './ground.js';
import { HOT_MAX, buildWorld, put, type World } from './world.js';
import { ReliefCamera, type Point } from './camera.js';
import { NEAR, FLAT, isFiltered, reliefPose, restHeight, type Peg, type Tone } from './pose.js';
import { LinksView } from './linksView.js';
import { GalaxyView } from '../views/galaxy/galaxyView.js';
import type { Shown, SideView, SkyView, Stage, TableView } from './side.js';
import { AROUND, LabelElements, ON_GROUND, Placer, awayFrom, forgetWidths, textWidth, type Box, type Label, type Slot } from './labels.js';
import { readPalette, type Palette } from './palette.js';
import { isAsked, isFading, isNew } from '../lenses.js';
import { nearestTo, regionMembers, type MapModel } from '../lib/model.js';
import { step, type Direction } from '../lib/hitTest.js';
import { easeCubicInOut, type Rect } from '../lib/project.js';

export interface SceneEvents {
  onHover: (index: number, at: [number, number] | null) => void;
  onPick: (index: number) => void;
  onRegion: (regionId: string) => void;
  /** A road between two regions was picked. */
  onRoad: (key: string) => void;
  onRoadHover: (key: string | null) => void;
  /** The picture is there for the first time. */
  onReady: () => void;
  /** The graphics card took the picture away and did not give it back. */
  onLost: () => void;
}

interface Region {
  id: string;
  count: number;
  fresh: number;
  members: number[];
  /** The middle of its own ground. */
  x: number;
  z: number;
  /** Places on its ground from the middle outwards, where its name may stand. */
  spots: number[];
}

const RISE_MS = 620;
const PULSE_MS = 1400;
/** A context that does not come back in this time will not. */
const LOST_MS = 4000;
const PICK_PX = { mouse: 13, touch: 22 };
/** From here on a name of a memory fits beside its peg, and from here the pegs' marks can be seen. */
const NEAR_PX = 62;
const VERY_NEAR_PX = 105;
/** A view whose data come while it is open already grows out of the relief in this time. */
const GROW_MS = 1100;
/** How far the table sinks while the night comes, and how the pegs glow before they are lights. */
const SINK = 3.2;
const GLEAM = '#8fa3c2';
/** The galaxy turns this much in a second, and rests a minute after the last touch. It is drawn no more often than needed for that. */
const TURN = 0.0175;
const REST_MS = 60_000;
const TURN_FRAME_MS = 30;
/** So many frames in a row that took this long, and the computer is spared the turning. */
const LATE_FRAME_MS = 90;
const LATE_FRAMES = 6;
/** How long the picture rests before what the switch may ask for next is made. */
const AHEAD_MS = 2500;
/** How long after the last step of the switch a movement counts as over. */
const STEP_MS = 160;
const TONES: readonly Tone[] = ['rest', 'quiet', 'lit', 'asked', 'fault'];
const COUNT = new Intl.NumberFormat('en-US');

/** A renderer with a canvas of its own, or null where the browser cannot draw in 3D. */
function createRenderer(): WebGLRenderer | null {
  try {
    return new WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  } catch {
    return null;
  }
}

/** How bright the room, the window and the light from behind are. */
const lightOf = (dark: boolean) => (dark ? [1.15, 3.5, 0.9] : [1.75, 1.9, 0.35]) as [number, number, number];

/** Every peg's height in one picture: where it came from, where it goes, when it starts, and how it is lit. */
class Heights {
  readonly now: Float32Array;
  readonly from: Float32Array;
  readonly to: Float32Array;
  readonly delay: Float32Array;
  readonly width: Float32Array;
  readonly tone: Uint8Array;

  constructor(count: number) {
    this.now = new Float32Array(count);
    this.from = new Float32Array(count);
    this.to = new Float32Array(count);
    this.delay = new Float32Array(count);
    this.width = new Float32Array(count).fill(1);
    this.tone = new Uint8Array(count);
  }

  /** Sets where every peg goes, from where it is. */
  aim(pose: { up: ReadonlyMap<number, Peg & { width?: number }>; sink: boolean }, rest: (i: number) => number, tall: number): void {
    this.from.set(this.now);
    for (let i = 0; i < this.now.length; i++) {
      const peg = pose.up.get(i);
      this.to[i] = (peg?.height ?? (pose.sink ? FLAT : rest(i))) * tall;
      this.delay[i] = peg?.delay ?? 0;
      this.width[i] = peg?.width ?? 1;
      this.tone[i] = TONES.indexOf(peg?.tone ?? (pose.sink ? 'quiet' : 'rest'));
    }
  }

  /** One step of the way, `passed` ms after it began; false when all have arrived. */
  move(passed: number): boolean {
    let run = false;
    for (let i = 0; i < this.now.length; i++) {
      const t = Math.max(0, Math.min(1, (passed - this.delay[i]!) / RISE_MS));
      if (t < 1) run = true;
      this.now[i] = this.from[i]! + (this.to[i]! - this.from[i]!) * (1 - (1 - t) ** 4);
    }
    return run;
  }
}

/**
 * The relief: every memory a peg on ground whose height is how much is known
 * there. Beside it a view it turns into (side.ts): one number leads every peg
 * from its place here to its place there and back. Draws only when something changes, and keeps going only while
 * something moves; the shadows are drawn again only when a peg or the ground
 * has moved. React hands it what is shown (`show`), where it may be (`resize`)
 * and the reader's moves; it answers through its events.
 */
export class ReliefScene {
  readonly camera = new ReliefCamera();
  private readonly canvas: HTMLCanvasElement;
  private readonly lines: Record<string, SVGElement> = {};
  private readonly svg: SVGSVGElement;
  private readonly labelHost: HTMLElement;
  private readonly labels: LabelElements;
  private readonly placer = new Placer();
  private readonly scene = new Scene();
  private readonly sky = new HemisphereLight();
  private readonly sun = new DirectionalLight();
  private readonly fill = new DirectionalLight();
  private readonly abort = new AbortController();
  private palette: Palette = readPalette();
  private world: World | null = null;
  private ground: Ground | null = null;
  private model: MapModel | null = null;
  private regions: Region[] = [];
  private outlines = new Map<string, [number, number][][]>();
  private shown: Shown | null = null;
  private blocks: readonly Box[] = [];
  private byWeight: number[] = [];

  /** The pegs on the relief, and in the view beside it. */
  private heights = new Heights(0);
  private sideHeights = new Heights(0);
  /** Where every peg stands right now, and the top of it. */
  private x = new Float32Array();
  private y = new Float32Array();
  private z = new Float32Array();
  private top = new Float32Array();
  private land = 1;
  private landFrom = 1;
  private landTo = 1;
  private movedAt = -1;

  /** The views to the left and to the right of the relief, and which of them the switch is turned to. */
  private sides: [SideView | null, SideView | null] = [null, null];
  private towards: 0 | 1 = 1;
  /** How far the switch has gone towards it, and how far the picture has. */
  private wanted = 0;
  private k = 0;
  private grownFrom = -1;
  private steppedAt = -Infinity;

  private overRegion: string | null = null;
  private overRoad: string | null = null;
  private raf = 0;
  private moveShadow = true;
  /** Without a graphics card the shadows are coarser, and wait until the movement has come to rest. */
  private slow: boolean;
  private lastBusy = 0;
  private lost: ReturnType<typeof setTimeout> | undefined;
  private ready = false;
  private ahead: ReturnType<typeof setTimeout> | undefined;

  /** The galaxy's own turning: how fast it goes now, when it was last turned and touched, and how many frames came late. */
  private speed = 0;
  private turnedAt = 0;
  private touchedAt = performance.now();
  private held = false;
  private pointed = false;
  private turning = false;
  private late = 0;
  /** There is no graphics card: the galaxy stands still. */
  private readonly weak: boolean;

  static create(host: HTMLElement, events: SceneEvents): ReliefScene | null {
    const renderer = createRenderer();
    return renderer && new ReliefScene(host, renderer, events);
  }

  private constructor(private readonly host: HTMLElement, private readonly renderer: WebGLRenderer, private readonly events: SceneEvents) {
    this.canvas = renderer.domElement;
    this.canvas.setAttribute('aria-hidden', 'true');
    host.prepend(this.canvas);
    this.svg = host.querySelector('svg')!;
    this.svg.querySelectorAll<SVGElement>('[data-line]').forEach((el) => (this.lines[el.dataset.line!] = el));
    this.labelHost = host.querySelector<HTMLElement>('.rl-labels')!;
    this.labels = new LabelElements(this.labelHost);
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    const info = renderer.getContext().getExtension('WEBGL_debug_renderer_info');
    this.slow = info !== null && /swiftshader|llvmpipe|software/i.test(String(renderer.getContext().getParameter(info.UNMASKED_RENDERER_WEBGL)));
    this.weak = this.slow;
    this.light();
    this.listen();
  }

  /* ─── What React tells it ──────────────────────────────────────────────── */

  show(next: Shown): void {
    const before = this.shown;
    this.shown = next;
    const { model } = next.asked;
    const rebuilt = !this.model || this.model.xs !== model.xs;
    if (rebuilt) this.build(model);
    this.model = model;
    if (rebuilt || before?.links !== next.links) this.buildSides(!rebuilt && before !== null);
    const chosen = before?.asked.selected !== next.asked.selected || before.road !== next.road || before.way !== next.way;
    if (!before || rebuilt || before.asked !== next.asked || before.links !== next.links || chosen) this.pose(!before, this.ready && (rebuilt || before?.links !== next.links));
    if (this.side && this.k > 0.5 && before && chosen) this.follow(before.road !== null || before.way !== null);
    // The eye goes to what an answer gives, once for each question, and home when it is left.
    const given = (s: Shown | null) => (s?.asked.answer ? s.asked.hits[0] : undefined);
    if (given(before) !== given(next)) {
      if (given(next) === undefined) this.fit();
      else if (next.asked.selected < 0 && this.night) this.follow();
      else if (next.asked.selected < 0) this.seeAll(next.asked.hits.filter((i) => !next.asked.weak.has(i)));
    }
    this.request();
  }

  /** The camera takes in some memories and the height they rise to. */
  private seeAll(list: readonly number[]): void {
    const points = list.flatMap((i): Point[] => [0.1, 1.6].map((y) => [this.x[i]!, y, this.z[i]!]));
    if (points.length > 0) this.camera.glideTo(this.camera.fit(points, this.shown!.phone ? 40 : 64, 30), this.still);
  }

  /** The camera goes to what was chosen in the view beside the relief, and home when a road or a way is given up. */
  private follow(leave = false): void {
    const look = this.side!.look(this.camera, this.shown!);
    if (look) this.camera.glideTo(look, this.still);
    else if (leave || this.night) this.camera.goHome(this.still);
  }

  /** The view beside the relief that the switch is turned to, once it is there. */
  private get side(): SideView | null {
    return this.sides[this.towards];
  }

  private get table(): TableView | null {
    return this.side?.sky ? null : (this.side as TableView | null);
  }

  private get night(): SkyView | null {
    return this.side?.sky ? this.side : null;
  }

  /** Where the switch is: 0 on the relief, -1 on the view to its left, 1 on that to its right. */
  travel(to: number): void {
    const towards = to === 0 ? this.towards : to < 0 ? 0 : 1;
    if (Math.abs(to) === this.wanted && towards === this.towards) return;
    this.wanted = Math.abs(to);
    if (towards !== this.towards) {
      // From one side to the other the picture passes through the relief.
      this.table?.travel(0);
      this.towards = towards;
      this.makeSide(towards);
      this.k = -1;
      this.camera.side = 0;
      this.settleHome();
      this.pose(this.still);
    }
    this.steppedAt = performance.now();
    this.lead();
    this.request();
  }

  /** Leads the picture to where the switch is; a view that came late catches up with it. `anew`: it was there already, and the reader with it. */
  private lead(now = performance.now(), anew = false): boolean {
    const grown = this.grownFrom < 0 ? 1 : Math.min(1, (now - this.grownFrom) / GROW_MS);
    if (grown === 1) this.grownFrom = -1;
    const k = this.side ? this.wanted * easeCubicInOut(grown) : 0;
    if (k !== this.k) {
      const arrived = k === 1;
      const { camera, night } = this;
      if (night && (this.k <= 0 || this.k === 1)) camera.depart();
      this.k = k;
      camera.side = k;
      if (night && (k === 0 || arrived)) camera.arrive();
      this.table?.travel(k);
      this.nightfall();
      this.paint();
      this.place();
      // What was chosen on the relief is shown in the view's own way once it is there.
      if (arrived && night && !anew && this.shown && night.look(camera, this.shown)) {
        this.pose(this.still);
        this.follow();
      } else if (arrived && !night && !camera.atHome && this.shown) this.follow();
    }
    return grown < 1;
  }

  /** The free part of the window, and what floats in it that names keep off. */
  resize(area: Rect, blocks: readonly Box[]): void {
    const { width, height } = this.host.getBoundingClientRect();
    const { camera } = this;
    this.blocks = blocks;
    const same = camera.width === width && camera.height === height && camera.area === area;
    this.request();
    if (same || width === 0) return;
    camera.width = width;
    camera.height = height;
    camera.area = area;
    this.renderer.setSize(width, height, false);
    for (const side of this.sides) if (side?.sky) side.resize(width, height, this.renderer.getPixelRatio());
    this.svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    this.settleHome();
  }

  /** The colour mode changed: the same model in other light. */
  recolour(): void {
    this.palette = readPalette();
    this.light();
    if (this.model && this.shown) {
      this.build(this.model);
      this.buildSides(false);
      this.pose(true);
    }
    this.request();
  }

  redraw = (): void => this.request();

  dispose(): void {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.lost);
    clearTimeout(this.ahead);
    this.abort.abort();
    for (const side of this.sides) side?.dispose();
    this.world?.dispose();
    this.sun.shadow.map?.dispose();
    this.renderer.dispose();
    // Gives the graphics memory back at once. Without a card that would wait for every frame still to be drawn.
    if (!this.slow) this.renderer.forceContextLoss();
    this.canvas.remove();
  }

  /* ─── The reader's moves ───────────────────────────────────────────────── */

  private get still(): boolean {
    return this.shown?.still ?? false;
  }

  zoomBy(factor: number): void {
    this.camera.glideTo(this.camera.zoomed(1 / factor), this.still);
    this.request();
  }

  fit(): void {
    this.camera.goHome(this.still);
    this.request();
  }

  turn(): void {
    this.camera.turnBy(Math.PI / 8, this.still);
    this.request();
  }

  fromAbove(on: boolean): void {
    this.camera.fromAbove(on, this.still);
    this.request();
  }

  /** Glides so that the memory is in the free part of the window; one that is stays where it is. */
  reveal(index: number, minZoom = 1): void {
    const { camera, ground } = this;
    // In the view beside the relief the camera follows what is chosen by itself.
    if (!ground || index < 0 || (this.k > 0.5 && minZoom > 1)) return;
    camera.aim();
    const { area } = camera;
    const [x, y] = this.head(index);
    const home = minZoom > 1;
    if (!home && x > area.left + 48 && x < area.right - 48 && y > area.top + 48 && y < area.bottom - 24) return;
    camera.glideTo({ x: this.x[index]!, y: this.k > 0.5 && this.night ? this.y[index]! : 0, z: this.z[index]!, distance: Math.min(camera.look.distance, home ? 60 / minZoom : Infinity) }, this.still);
    this.request();
  }

  showRegion(regionId: string): void {
    const region = this.regions.find((r) => r.id === regionId);
    if (!region) return;
    this.camera.glideTo(this.camera.fit(region.members.map((i): Point => (this.k > 0.5 && this.night ? [this.x[i]!, this.y[i]!, this.z[i]!] : this.k > 0.5 ? [this.x[i]!, 0.3, this.z[i]!] : this.standing(i))), this.shown?.phone ? 34 : 60, 16 * (this.ground?.peg ?? 1)), this.still);
    this.request();
  }

  /** The next memory from one in a direction of the screen, however the relief is turned. */
  step(from: number, direction: Direction, shown: (i: number) => boolean): number {
    const { model } = this;
    if (!model) return -1;
    this.camera.aim();
    const n = model.nodes.length;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    for (let i = 0; i < n; i++) [xs[i], ys[i]] = this.foot(i);
    // On the way to another view and in it the neighbours on the ground are not those on the screen.
    return step(this.k === 0 ? model.index : null, xs, ys, from, direction, shown);
  }

  /** The memory in the middle of the free part of the window. */
  middle(shown: (i: number) => boolean): number {
    const { area } = this.camera;
    this.camera.aim();
    return this.nearestOnScreen((area.left + area.right) / 2, (area.top + area.bottom) / 2, Infinity, shown);
  }

  /* ─── The model ────────────────────────────────────────────────────────── */

  private light(): void {
    const { dark } = this.palette;
    // One window from the upper left, and a soft room round it.
    this.sky.color.set(dark ? '#cfdcf0' : '#ffffff');
    this.sky.groundColor.set(dark ? '#1b2027' : '#b9c1ce');
    this.sun.color.set(dark ? '#f3f6ff' : '#fffefb');
    this.sun.position.set(-15, 17, -13);
    this.fill.color.set(dark ? '#9fb4d6' : '#dbe4f3');
    this.fill.position.set(12, 9, 12);
    this.scene.add(this.sky, this.sun, this.fill);
    this.nightfall();
    this.moveShadow = true;
  }

  private build(model: MapModel): void {
    const old = { model: this.model, heights: this.heights, side: this.sideHeights };
    if (this.world) {
      this.scene.remove(this.world.root);
      this.world.dispose();
      this.world = null;
    }
    const ground = this.model?.xs === model.xs && this.ground ? this.ground : buildGround(model);
    this.ground = ground;
    const n = model.nodes.length;
    // A memory that was there keeps its height; a new one grows out of the ground.
    this.heights = new Heights(n);
    this.sideHeights = new Heights(n);
    model.nodes.forEach((node, i) => {
      const before = old.model?.at.get(node.id);
      if (before === undefined) return;
      this.heights.now[i] = old.heights.now[before]!;
      this.sideHeights.now[i] = old.side.now[before]!;
    });
    this.x = new Float32Array(n);
    this.y = new Float32Array(n);
    this.z = new Float32Array(n);
    this.top = new Float32Array(n);
    this.byWeight = Array.from({ length: n }, (_, i) => i).sort((a, b) => weight(b) - weight(a));
    function weight(i: number): number {
      const node = model.nodes[i]!;
      return node.importance * (0.4 + (node.protected ? 1 : node.retention));
    }
    this.outlines.clear();
    this.regions = model.regions.map((region) => {
      const members = regionMembers(model, region.id);
      const median = (values: Float64Array) => members.map((i) => values[i]!).sort((a, b) => a - b)[members.length >> 1] ?? 0;
      const x = median(ground.xs);
      const z = median(ground.zs);
      const spots = [...members].sort((a, b) => Math.hypot(ground.xs[a]! - x, ground.zs[a]! - z) - Math.hypot(ground.xs[b]! - x, ground.zs[b]! - z)).slice(0, 120).filter((_, k) => k % 4 === 0);
      return { id: region.id, count: region.count, fresh: region.newThisWeek, members, x, z, spots };
    });
    // The shadow covers the ground and no more, so that its edges stay fine.
    const { sun } = this;
    sun.castShadow = true;
    const side = this.slow ? 1024 : this.shown?.phone ? 2048 : 4096;
    if (sun.shadow.mapSize.x !== side) {
      sun.shadow.mapSize.set(side, side);
      sun.shadow.map?.dispose();
      sun.shadow.map = null;
    }
    const reach = ground.half * 1.2;
    Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 1, far: 60 });
    sun.shadow.camera.updateProjectionMatrix();
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 0.012;
    sun.shadow.radius = this.palette.dark ? 3.2 : 4.5;
    this.camera.nearest = 13 * ground.peg;
    this.model = model;
    this.settleHome();
  }

  /** Makes the ground and the pegs, unless they are there: under the galaxy nobody sees them. */
  private raise(): void {
    if (this.world || !this.ground || !this.model) return;
    this.world = buildWorld(this.ground, this.model.nodes, this.palette);
    this.scene.add(this.world.root);
    this.nightfall();
    this.paint();
    this.place();
  }

  /** When the picture has come to rest, what the switch may ask for next is made, and its programs for the graphics card too: so nothing holds the switch up, or the first picture. Without a card this would hold up the page itself. */
  private prepare(): void {
    const { links } = this.shown!;
    if (this.weak || this.ahead !== undefined || (this.world && (!links || (this.sides[0] && this.sides[1])))) return;
    this.ahead = setTimeout(() => {
      this.ahead = undefined;
      this.raise();
      this.makeSide(0);
      this.makeSide(1);
      // Not compileAsync: its timer would go on asking a card that is gone once the map is left.
      this.renderer.compile(this.scene, this.camera.lens);
    }, AHEAD_MS);
  }

  /** Makes the view the switch is turned to anew; the other one follows when there is time. */
  private buildSides(arriving: boolean): void {
    const late = this.side === null && arriving;
    for (const side of this.sides) {
      if (!side) continue;
      if (!side.sky) this.scene.remove(side.root);
      side.dispose();
    }
    this.sides = [null, null];
    this.makeSide(this.towards);
    if (late && this.ready && !this.still) this.grownFrom = performance.now();
    this.k = -1;
    this.settleHome();
    this.lead(undefined, this.ready);
  }

  /** A view beside the relief, once its data are there. */
  private makeSide(at: 0 | 1): void {
    const { model, ground, shown, camera, renderer } = this;
    if (this.sides[at] || !model || !ground || !shown?.links) return;
    if (at === 0) {
      const galaxy = new GalaxyView(shown.links, model, ground, shown.asked.lens.now, shown.phone, renderer);
      galaxy.resize(camera.width, camera.height, renderer.getPixelRatio());
      this.sides[at] = galaxy;
    } else {
      const cords = new LinksView(shown.links, model, ground, this.palette);
      this.scene.add(cords.root);
      this.sides[at] = cords;
    }
  }

  /** Where home is, for this store in this window. */
  private settleHome(): void {
    const { ground, model } = this;
    if (!ground || !model) return;
    const points = model.nodes.map((_, i) => this.standing(i));
    const side = this.side?.home ?? null;
    const small = model.nodes.length < 600;
    // The hills of a small store reach well beyond its few pegs.
    const rim: Point[] = [];
    if (small) {
      const room = 0.8 * (ground.half - Math.max(...points.map(([x, , z]) => Math.max(Math.abs(x), Math.abs(z)))));
      for (const [x, , z] of points) rim.push([x - room, 0, z], [x + room, 0, z], [x, 0, z - room], [x, 0, z + room]);
    }
    this.camera.setHomes([...points, ...rim], side && (side.eye ? side : { ...side, points: [...side.points, ...rim] }), ground.half, this.shown?.phone ? 12 : 26, small ? 26 : 12);
  }

  private standing(i: number): Point {
    return [this.ground!.xs[i]!, this.ground!.base[i]! * 0.7, this.ground!.zs[i]!];
  }

  /* ─── What rises ───────────────────────────────────────────────────────── */

  /** `anew`: only the store behind it has changed, so the lights of the galaxy are there at once and do not run again. */
  private pose(instant: boolean, anew = false): void {
    const { shown, model, side } = this;
    if (!shown || !model) return;
    const { threshold } = shown.asked;
    const pose = reliefPose(shown.asked);
    // A larger peg is taller too, but not by as much.
    const tall = Math.max(1, this.ground!.peg) ** 0.6;
    const still = instant || shown.still;
    this.landFrom = this.land;
    this.landTo = pose.land;
    this.heights.aim(pose, (i) => restHeight(model, i, threshold), tall);
    if (side) {
      this.sideHeights.aim(side.pose(shown), (i) => (side.sky ? 0 : side.rest(i)), 1);
      side.settle(shown, this.sideHeights.to, performance.now(), still || this.k < 0.5 || (anew && side.sky !== undefined));
    }
    this.paint();
    if (still) {
      this.heights.now.set(this.heights.to);
      this.sideHeights.now.set(this.sideHeights.to);
      this.land = this.landTo;
      this.movedAt = -1;
    } else this.movedAt = performance.now();
    this.place();
  }

  private paint(): void {
    const { world, ground, model, palette, shown, table: side } = this;
    if (!world || !ground || !model || !shown) return;
    const k = side ? Math.max(0, this.k) : 0;
    const colour = new Color();
    const there = new Color();
    world.flat.value = k;
    for (const { top, side: edge, rise } of world.sheets) {
      top.color.copy(palette.low).lerp(palette.high, rise ** 0.8);
      edge.color.copy(top.color).multiplyScalar(palette.dark ? 1.12 : 0.97);
      if (!side || k === 0) continue;
      there.copy(side.plate.low).lerp(side.plate.high, rise);
      top.color.lerp(there, k);
      edge.color.lerp(there, k * 0.75);
    }
    const tallest = Math.max(1, ground.levels.length - 1);
    const { lens, threshold } = shown.asked;
    model.nodes.forEach((node, i) => {
      const tone = TONES[this.heights.tone[i]!]!;
      if (tone === 'rest') {
        // A peg takes the tone of the ground it stands on: what is new steps out of it, what fades sinks back.
        colour.copy(palette.low).lerp(palette.high, Math.max(0, ground.base[i]! / STEP - 1) / tallest);
        if (isFading(node, threshold)) colour.lerp(palette.fading, palette.dark ? 0.5 : 0.6);
        else if (isNew(model.created[i]!, lens.now)) colour.lerp(palette.fresh, 0.42);
        else colour.lerp(palette.fresh, palette.dark ? 0.05 : 0.22);
      } else colour.copy(palette[tone]);
      if (side && k > 0) colour.lerp(side.colour(i, TONES[this.sideHeights.tone[i]!]!), k);
      const [type, slot] = world.slots[i]!;
      world.pegs[type]!.setColorAt(slot, colour);
    });
    for (const mesh of world.pegs) if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  /** Towards the galaxy the light goes out, the ground sinks into the night, and the pegs begin to glow. */
  private nightfall(): void {
    const { world, night, palette } = this;
    const t = night ? Math.min(1, Math.max(0, this.k) / 0.8) : 0;
    const dark = t * t * (3 - 2 * t);
    const [sky, sun, fill] = lightOf(palette.dark);
    this.sky.intensity = sky * (1 - dark);
    this.sun.intensity = sun * (1 - dark);
    this.fill.intensity = fill * (1 - dark);
    this.scene.background = night ? palette.paper.clone().lerp(night.sky.night, dark) : palette.paper;
    this.host.toggleAttribute('data-night', dark > 0.5);
    if (!world) return;
    world.root.visible = !night || this.k < 1;
    world.table.position.y = -SINK * dark;
    for (const material of [world.table.material, ...world.sheets.flatMap((sheet) => [sheet.top, sheet.side])]) {
      if (night) material.emissive.copy(night.sky.night);
      material.emissiveIntensity = dark;
    }
    for (const material of world.pegs.flatMap((mesh) => mesh.material as MeshStandardMaterial[])) {
      material.emissive.set(GLEAM);
      material.emissiveIntensity = dark * 0.75;
    }
  }

  /** Puts every peg where it stands right now. */
  private place(): void {
    const { world, ground, palette, model, table: side, night, heights, sideHeights } = this;
    if (!ground || !model) return;
    const k = Math.max(0, this.k);
    if (night && k === 1) {
      // There every peg is a light, which the galaxy draws itself.
      this.x.set(night.xs);
      this.y.set(night.ys);
      this.z.set(night.zs);
      this.top.set(night.ys);
      return;
    }
    if (!world) return;
    const arc = Math.sin(Math.PI * k) * 1.5;
    const lit = k < 0.5 || night ? heights : sideHeights;
    const hot = [0, 0, 0];
    for (let i = 0; i < heights.now.length; i++) {
      const [type, slot] = world.slots[i]!;
      let x = ground.xs[i]!;
      let z = ground.zs[i]!;
      let y = ground.base[i]! * this.land;
      let height = heights.now[i]!;
      if (side && k > 0) {
        x += (side.xs[i]! - x) * k;
        z += (side.zs[i]! - z) * k;
        y += (side.ys[i]! - y) * k + (side.leaping.has(i) ? arc : 0);
        height += (sideHeights.now[i]! - height) * k;
      }
      let width = ground.peg * lit.width[i]!;
      if (night && k > 0) {
        let left;
        [x, y, z, left] = night.path(i, k, y);
        width *= left;
        height *= left;
      }
      // A peg goes a little into the ground, so that its foot shows no gap.
      const root = Math.min(0.15, y + 0.02);
      this.x[i] = x;
      this.y[i] = y;
      this.z[i] = z;
      this.top[i] = y + height;
      const tone = TONES[lit.tone[i]!]!;
      const glows = (tone === 'asked' || tone === 'fault') && hot[type]! < HOT_MAX;
      if (glows) {
        const at = hot[type]!++;
        put(world.hot[type]!.instanceMatrix.array, at, width, height + root, x, y - root, z);
        world.hot[type]!.setColorAt(at, palette[tone]);
      }
      put(world.pegs[type]!.instanceMatrix.array, slot, glows || height < 0 ? 0 : width, height + root, x, y - root, z);
    }
    world.hot.forEach((mesh, t) => {
      mesh.count = hot[t]!;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    });
    for (const mesh of world.pegs) mesh.instanceMatrix.needsUpdate = true;

    const scale = this.groundScale;
    const lift = (side?.plate.lift ?? 0) * k;
    world.land.scale.y = scale;
    world.land.position.y = lift + world.table.position.y;
    // The lowest step thickens into a slab, so that the plate keeps its weight.
    const slab = world.land.children[0];
    if (slab) {
      slab.position.y = -lift / scale;
      slab.scale.y = (scale * STEP + lift) / (scale * STEP);
    }
    this.moveShadow = true;
  }

  /** How high a step of the ground stands right now. */
  private get groundScale(): number {
    const { table } = this;
    const k = table ? Math.max(0, this.k) : 0;
    return this.land * (1 - k) + (table?.plate.scale ?? 1) * k;
  }

  /** A place on the ground as it lies right now. */
  private onGround(x: number, z: number, above: number): [number, number] {
    return this.camera.project(x, heightAt(this.ground!, x, z) * this.groundScale + (this.table?.plate.lift ?? 0) * Math.max(0, this.k) + above, z);
  }

  /** The marks on the heads: a dot on what is protected, a hollow in a reflection. Seen on the relief and from near only. */
  private mark(): void {
    const { world, ground, model } = this;
    if (!world || !ground || !model) return;
    world.studs.visible = this.k === 0 && this.camera.scale * ground.peg >= VERY_NEAR_PX;
    if (!world.studs.visible) return;
    let at = 0;
    model.nodes.forEach((node, i) => {
      if (!node.protected && !node.isReflection) return;
      put(world.studs.instanceMatrix.array, at++, this.top[i]! < this.y[i]! ? 0 : ground.peg * (node.isReflection ? 1.75 : 0.7), 0.006, this.x[i]!, this.top[i]!, this.z[i]!);
    });
    world.studs.instanceMatrix.needsUpdate = true;
  }

  /* ─── A frame ──────────────────────────────────────────────────────────── */

  private request(): void {
    if (!this.raf && !document.hidden) this.raf = requestAnimationFrame(this.frame);
  }

  /** The galaxy is asked for and its links are still on their way: nothing else is shown first. */
  private get waiting(): boolean {
    return !this.ready && this.wanted > 0 && this.towards === 0 && this.side === null;
  }

  private frame = (now: number): void => {
    this.raf = 0;
    if (!this.model || this.waiting || this.lost !== undefined || this.camera.width <= 1) return;
    const there = this.night !== null && this.k === 1;
    if (!there) this.raise();
    // While only the slow turning goes on, every second frame is enough for it.
    if (this.turning && now - this.turnedAt < TURN_FRAME_MS) return this.request();
    let busy = this.camera.advance(now);
    if (this.movedAt >= 0) {
      const passed = now - this.movedAt;
      const run = this.heights.move(passed);
      const runThere = this.side !== null && this.sideHeights.move(passed);
      const t = Math.max(0, Math.min(1, passed / RISE_MS));
      this.land = this.landFrom + (this.landTo - this.landFrom) * (1 - (1 - t) ** 3);
      this.place();
      if (run || runThere) busy = true;
      else this.movedAt = -1;
    }
    if (this.grownFrom >= 0 && this.lead(now)) busy = true;
    if (this.side?.tick(now)) {
      this.moveShadow = true;
      busy = true;
    }
    // The switch moves the picture from outside: its last step may have been a moment ago.
    if (now - this.steppedAt < STEP_MS) busy = true;
    this.turning = there && this.revolve(now) && !busy;
    this.camera.aim();
    this.table?.scale(this.camera.scale);
    this.mark();
    // A slow computer shows itself in the first movement; from then on it gets its shadows at the end of each.
    if (busy && this.lastBusy && now - this.lastBusy > 140) this.slow = true;
    this.lastBusy = busy ? now : 0;
    if (this.moveShadow && !there && !(this.slow && busy)) {
      this.renderer.shadowMap.needsUpdate = true;
      this.moveShadow = false;
    }
    // The names first: what the pointer is on lights up in the same picture.
    if (this.drawLabels(now)) busy = true;
    this.renderer.render(this.scene, this.camera.lens);
    if (this.k > 0) this.night?.draw(this.camera, this.k, now);
    if (!this.ready) {
      this.ready = true;
      if (there && !this.still && !this.weak && this.camera.atHome) {
        this.camera.settleIn();
        busy = true;
      }
      this.events.onReady();
    }
    if (busy) {
      clearTimeout(this.ahead);
      this.ahead = undefined;
    } else this.prepare();
    if (busy || this.turning) this.request();
  };

  /** The slow turn round the axis, a round in six minutes. It rests while something is asked, under the hand and the pointer, a minute after the last touch and on a computer that finds it hard. */
  private revolve(now: number): boolean {
    const passed = now - this.turnedAt;
    this.turnedAt = now;
    if (this.turning) this.late = passed > LATE_FRAME_MS ? this.late + 1 : 0;
    const { asked, way, still } = this.shown!;
    const rests = still || this.weak || this.late >= LATE_FRAMES || this.held || this.pointed || this.overRegion !== null || this.camera.gliding || asked.selected >= 0 || way !== null || asked.lens.hits !== null || now - this.touchedAt > REST_MS;
    const seconds = Math.min(0.05, passed / 1000);
    this.speed += (Number(!rests) - this.speed) * Math.min(1, seconds * 1.6);
    if (rests && this.speed < 0.004) {
      this.speed = 0;
      return false;
    }
    this.camera.revolve(-TURN * this.speed * seconds);
    return true;
  }

  private foot(i: number): [number, number] {
    return this.camera.project(this.x[i]!, this.y[i]!, this.z[i]!);
  }

  private head(i: number): [number, number] {
    return this.camera.project(this.x[i]!, this.top[i]!, this.z[i]!);
  }

  /* ─── Names and lines over the picture ─────────────────────────────────── */

  /** True while a new memory still sends out its rings. */
  private drawLabels(now: number): boolean {
    const { shown, model, camera, placer, ground } = this;
    if (!shown || !model || !ground) return false;
    // While the picture is on its way from one view to the other nothing on it has a name.
    const seen = this.k < 0.5 ? Math.max(0, 1 - this.k * 10) : Math.max(0, (this.k - 0.9) / 0.1);
    this.labelHost.style.opacity = this.svg.style.opacity = String(seen);
    this.labelHost.style.visibility = seen > 0 ? '' : 'hidden';
    if (seen === 0) return false;
    const { asked, nameOf, phone } = shown;
    const { lens, selected, hits, weak } = asked;
    const { nodes } = model;
    const { area } = camera;
    const px = camera.scale * ground.peg;
    placer.begin(area, this.blocks);
    const name = (kind: Label['kind'], i: number, limit: number, at = this.head(i), slots: readonly Slot[] = AROUND): Label => {
      const text = shown.titleOf(i);
      return { key: `${kind}:${nodes[i]!.id}`, kind, text, width: Math.min(limit, textWidth(text, kind === 'open' || kind === 'fault' || kind === 'end' ? 600 : 500) + 15), at, slots, index: i };
    };

    const found = hits.filter((i) => !weak.has(i)).slice(0, asked.answer ? 40 : phone ? 6 : 12);
    const hovered = [shown.hover, shown.focus].filter((i, n, all) => i >= 0 && i !== selected && all.indexOf(i) === n && !found.includes(i));
    if (this.side && this.k > 0.5) {
      const stage: Stage = { overRegion: this.overRegion, camera, placer, palette: this.palette, ground, model, area, head: (i) => this.head(i), foot: (i) => this.foot(i), name: (kind, i, limit, slots) => name(kind, i, limit, this.head(i), slots) };
      // A step of a way has its number or its name already.
      for (const i of hovered) if (!shown.way?.includes(i)) placer.put({ ...name('tip', i, 280), must: true });
      if (asked.lens.hits && !shown.way && selected < 0) this.labelRanks(found, name);
      this.side.label(stage, shown.overRoad === null && this.overRoad ? { ...shown, overRoad: this.overRoad } : shown);
      this.labels.draw(placer.placed);
      return this.drawLines(now);
    }

    const only = isFiltered(asked) ? new Set<string>() : null;
    if (only) nodes.forEach((node, i) => isAsked(node, model.created[i]!, lens) && only.add(node.regionId));

    this.labelRanks(found, name);
    if (selected >= 0) {
      const [x, y] = this.head(selected);
      placer.block([x - 12, y, x + 12, this.foot(selected)[1] + 10]);
      if (!found.includes(selected)) placer.put({ ...name('open', selected, 260, [x, y], [[0, 26], [0, 44], [16, 26], [-16, 26], [0, 70]]), must: true });
    }
    for (const i of hovered) placer.put({ ...name('tip', i, 280), must: true });

    // What contradicts has a name while there are few; the Faults lens names more of them.
    if (!lens.hits && !phone) {
      const faulty = this.byWeight.filter((i) => TONES[this.heights.tone[i]!] === 'fault');
      if (faulty.length <= 12 || lens.lens === 'faults') for (const i of faulty.slice(0, lens.lens === 'faults' ? 8 : 3)) placer.put(name('fault', i, 200));
    }

    const openRegion = selected >= 0 ? nodes[selected]!.regionId : null;
    const regions = this.regions.filter((r) => r.members.length > 0 && (!only || only.has(r.id)))
      .sort((a, b) => Number(b.id === lens.regionId || b.id === openRegion) - Number(a.id === lens.regionId || a.id === openRegion) || b.count - a.count);
    if (px / Math.max(1, ground.peg) < 150 && !asked.answer) {
      const free = ((area.right - area.left) * (area.bottom - area.top)) / 68_000;
      const room = Math.min(only ? 16 : px > NEAR_PX ? 24 : 9, Math.max(1, Math.round(free * (only ? 1.8 : 1) * Math.max(1, px / 42))));
      let count = 0;
      for (const region of regions) {
        if (count >= room) break;
        const text = nameOf(region.id);
        const number = lens.lens === 'new' ? `+${COUNT.format(region.fresh)}` : COUNT.format(region.count);
        const pressed = region.id === lens.regionId;
        const at = (x: number, z: number) => this.onGround(x, z, 0.06);
        const label: Label = {
          key: `region:${region.id}`, kind: 'region', text, count: number, width: Math.min(260, textWidth(text, 500) + textWidth(number, 400) + 24),
          at: at(region.x, region.z), slots: region.members.length < 12 ? AROUND : ON_GROUND, region: region.id, pressed,
        };
        // The region of the open memory looks for a free place all over its own ground.
        const placed = placer.put(label) || ((region.id === openRegion || pressed) && region.spots.some((i) => placer.put({ ...label, at: at(ground.xs[i]!, ground.zs[i]!), slots: [[0, -10, true]] })));
        if (placed) count++;
      }
    }
    if (px >= NEAR_PX && !asked.answer) {
      let left = px >= VERY_NEAR_PX ? 18 : 12;
      for (const i of this.byWeight) {
        if (left === 0) break;
        if (i === selected || (only && !isAsked(nodes[i]!, model.created[i]!, lens))) continue;
        if (placer.put(name('memory', i, 190, this.head(i), [[12, -4], [-12, -4], [0, 14], [14, 14], [-14, 14]]))) left--;
      }
    }
    this.labels.draw(placer.placed);
    return this.drawLines(now);
  }

  /** Search results: numbered in rank order, the first three with their names. */
  private labelRanks(found: readonly number[], name: (kind: Label['kind'], i: number, limit: number) => Label): void {
    const { placer } = this;
    const phone = this.shown!.phone;
    const points = found.map((i) => this.head(i));
    found.forEach((i, k) => {
      const [x, y] = points[k]!;
      placer.block([x - 6, y - 3, x + 6, this.foot(i)[1]]);
    });
    found.forEach((i, k) => {
      const label = name('rank', i, 176);
      const long = k < 3 && !phone;
      const width = (long ? label.width : 0) + textWidth(String(k + 1), 600) + 13;
      placer.put({ ...label, current: i === this.shown!.focus || i === this.shown!.hover, text: long ? label.text : '', rank: k + 1, width, slots: awayFrom(points, k, width), must: long });
    });
  }

  private drawLines(now: number): boolean {
    const { shown, model, camera, ground } = this;
    const { asked, faults, arrivals, still } = shown!;
    const { selected, lens } = asked;
    const draw = (key: string, d: string) => this.lines[key]!.setAttribute('d', d);
    const to = (n: number) => n.toFixed(1);
    const line = ([ax, ay]: readonly [number, number], [bx, by]: readonly [number, number]) => `M${to(ax)} ${to(ay)}L${to(bx)} ${to(by)}`;
    const arc = (a: readonly [number, number], b: readonly [number, number], up: number) =>
      `M${to(a[0])} ${to(a[1])}Q${to((a[0] + b[0]) / 2)} ${to(Math.min(a[1], b[1]) - up)} ${to(b[0])} ${to(b[1])}`;
    const oval = ([x, y]: readonly [number, number], rx: number, ry: number) =>
      `M${to(x - rx)} ${to(y)}a${to(rx)} ${to(ry)} 0 1 0 ${to(2 * rx)} 0a${to(rx)} ${to(ry)} 0 1 0 ${to(-2 * rx)} 0`;

    const leaders: Record<'plain' | 'asked' | 'fault', string> = { plain: '', asked: '', fault: '' };
    let dots = '';
    for (const { label, join } of this.placer.placed) {
      if (Math.hypot(join[0] - label.at[0], join[1] - label.at[1]) <= 5) continue;
      leaders[label.kind === 'rank' || label.kind === 'open' || label.kind === 'near' || label.kind === 'end' ? 'asked' : label.kind === 'fault' ? 'fault' : 'plain'] += line(label.at, join);
      if (label.kind === 'region' || label.kind === 'note' || label.kind === 'near') dots += oval(label.at, 2, 2);
    }
    draw('leader', leaders.plain);
    draw('leader-asked', leaders.asked);
    draw('leader-fault', leaders.fault);
    draw('dots', dots);

    const onRelief = this.k < 0.5;
    const openRegion = onRelief && selected >= 0 && !isFiltered(asked) ? model!.nodes[selected]!.regionId : null;
    // In the galaxy a region is no ground to draw a line round.
    const grounded = onRelief || !this.night;
    draw('region', grounded && lens.regionId ? this.regionPath(lens.regionId) : '');
    draw('region-over', grounded && this.overRegion && this.overRegion !== lens.regionId ? this.regionPath(this.overRegion) : '');
    draw('region-open', openRegion && openRegion !== this.overRegion ? this.regionPath(openRegion) : '');

    draw('near', onRelief && selected >= 0 && !isFiltered(asked) ? nearestTo(model!, selected, NEAR).map((j) => arc(this.head(selected), this.head(j), 22)).join('') : '');
    draw('faults', (onRelief ? (faults ?? []) : []).map(([a, b]) => arc(this.head(a), this.head(b), 26)).join(''));
    this.lines.faults!.style.opacity = (faults?.length ?? 0) > 80 ? '0.4' : '';

    // Round a star a ring of one size, seen from the front.
    const flat = grounded ? Math.sin(camera.look.tilt) : 1;
    const reach = grounded ? camera.scale * ground!.peg : 55;
    const round = (i: number, r: number) => oval(this.foot(i), r, r * flat);
    draw('open', selected >= 0 ? round(selected, Math.max(7, 0.2 * reach)) : '');
    draw('focus', shown!.focus >= 0 && shown!.focus !== selected ? round(shown!.focus, Math.max(9, 0.24 * reach)) : '');
    draw('hover', shown!.hover >= 0 && shown!.hover !== selected ? round(shown!.hover, Math.max(7, 0.2 * reach)) : '');

    let rings = '';
    let pulses = '';
    let age = Infinity;
    for (const [id, t0] of arrivals) {
      const i = model!.at.get(id);
      if (i === undefined) continue;
      const r = Math.max(6, 0.18 * reach);
      rings += round(i, r);
      const t = now - t0;
      if (still || t >= PULSE_MS * 2) continue;
      age = Math.min(age, t);
      const k = (t % PULSE_MS) / PULSE_MS;
      pulses += round(i, r + (1 - 2 ** (-10 * k)) * 30);
    }
    draw('arrived', rings);
    draw('pulse', pulses);
    this.lines.pulse!.style.opacity = String(pulses ? 1 - (age % PULSE_MS) / PULSE_MS : 0);
    return pulses !== '';
  }

  private regionPath(regionId: string): string {
    const ground = this.ground!;
    let rings = this.outlines.get(regionId);
    if (!rings) {
      rings = regionOutline(ground, this.regions.find((r) => r.id === regionId)?.members ?? []);
      this.outlines.set(regionId, rings);
    }
    return rings.map((ring) => ring.map(([x, z], i) => {
      const [sx, sy] = this.onGround(x, z, 0.04);
      return `${i === 0 ? 'M' : 'L'}${sx.toFixed(1)} ${sy.toFixed(1)}`;
    }).join('') + 'Z').join('');
  }

  /* ─── The hand ─────────────────────────────────────────────────────────── */

  private nearestOnScreen(x: number, y: number, reach: number, shown: (i: number) => boolean): number {
    let best = -1;
    let low = reach * reach;
    const sky = this.night !== null && this.k === 1;
    for (let i = 0; i < this.top.length; i++) {
      const height = this.top[i]! - this.y[i]!;
      // A peg that lies in the ground gives way to those that stand; of the stars those that are lit come first.
      if (!shown(i) || (!sky && (height < 0 || (height < 0.03 && (this.landTo < 1 || this.k > 0))))) continue;
      const [hx, hy] = this.head(i);
      const d = (hx - x) ** 2 + (hy - y) ** 2 * 0.8 - (sky && this.sideHeights.tone[i]! > 1 ? 90 : 0);
      if (d < low) {
        low = d;
        best = i;
      }
    }
    return best;
  }

  private listen(): void {
    const { canvas, events } = this;
    const signal = { signal: this.abort.signal };
    const hands = new Map<number, [number, number]>();
    let moved = 0;
    let apart = 0;
    /** How fast the hand turns the galaxy, in turn and tilt per second, and when it last moved. */
    let pace: [number, number] = [0, 0];
    let paceAt = 0;
    const place = (event: MouseEvent): [number, number] => {
      const box = canvas.getBoundingClientRect();
      return [event.clientX - box.left, event.clientY - box.top];
    };
    const pick = (event: PointerEvent) => {
      const [x, y] = place(event);
      const lens = this.shown?.asked.lens;
      const nodes = this.model?.nodes ?? [];
      return this.nearestOnScreen(x, y, PICK_PX[event.pointerType === 'touch' ? 'touch' : 'mouse'], (i) => !lens?.hidden?.has(nodes[i]!.id) && (!lens || lens.lens !== 'time' || isAsked(nodes[i]!, this.model!.created[i]!, { ...lens, hits: null, regionId: null })));
    };
    const roadAt = (event: PointerEvent) => {
      const { asked, way } = this.shown!;
      return this.table && this.k === 1 && asked.selected < 0 && !way && !asked.lens.hits ? this.table.roadAt(this.camera, ...place(event)) : null;
    };
    const over = (index: number, road: string | null = null) => {
      // What is pointed at stands still; let go, the galaxy turns on.
      if (this.pointed && index < 0) this.request();
      this.pointed = index >= 0;
      canvas.style.cursor = index >= 0 || road ? 'pointer' : '';
      events.onHover(index, index >= 0 ? this.head(index) : null);
      if (road === this.overRoad) return;
      this.overRoad = road;
      events.onRoadHover(road);
      this.request();
    };
    /** While the switch moves the picture the hand on it would only tear at it. */
    const moving = () => this.k > 0 && this.k < 1;
    // The names lie over the picture: a drag and the wheel begin on one as well.
    const { host } = this;
    host.addEventListener('pointerdown', (event) => {
      if (moving()) return;
      (event.target as Element).setPointerCapture(event.pointerId);
      hands.set(event.pointerId, [event.clientX, event.clientY]);
      moved = 0;
      pace = [0, 0];
      paceAt = event.timeStamp;
      this.held = true;
      this.camera.throw(0, 0);
    }, signal);
    host.addEventListener('pointermove', (event) => {
      const before = hands.get(event.pointerId);
      if (!before) {
        if (event.pointerType === 'touch' || moving() || event.target !== canvas) return;
        const index = pick(event);
        over(index, index < 0 ? roadAt(event) : null);
        return;
      }
      const dx = event.clientX - before[0];
      const dy = event.clientY - before[1];
      hands.set(event.pointerId, [event.clientX, event.clientY]);
      moved += Math.abs(dx) + Math.abs(dy);
      if (moved < 4) return;
      // From a name the picture takes the hand over, so that no click on the name follows.
      canvas.setPointerCapture(event.pointerId);
      canvas.dataset.hand = 'drag';
      over(-1);
      if (hands.size === 2) {
        const [a, b] = [...hands.values()] as [[number, number], [number, number]];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        const box = canvas.getBoundingClientRect();
        if (apart) this.camera.glideTo(this.camera.zoomed(apart / d, [(a[0] + b[0]) / 2 - box.left, (a[1] + b[1]) / 2 - box.top]), true);
        apart = d;
      } else if (this.night && this.k === 1 && !event.shiftKey && event.buttons !== 2) {
        // The galaxy turns under the hand, and keeps its swing when it is let go.
        const seconds = Math.max(8, event.timeStamp - paceAt) / 1000;
        const [turn, tilt] = [-dx * 0.0055, dy * 0.0045];
        paceAt = event.timeStamp;
        pace = [pace[0] * 0.6 + (0.4 * turn) / seconds, pace[1] * 0.6 + (0.4 * tilt) / seconds];
        this.camera.swing(turn, tilt);
      } else if (!(this.night && this.k === 1) && (event.shiftKey || event.buttons === 2)) this.camera.orbit(dx, dy);
      else this.camera.pan(dx, dy);
      this.request();
    }, signal);
    const release = (event: PointerEvent) => {
      if (!hands.delete(event.pointerId)) return;
      apart = 0;
      delete canvas.dataset.hand;
      if (hands.size === 0) {
        this.held = false;
        if (this.night && this.k === 1 && moved >= 4 && !this.still && event.timeStamp - paceAt < 60) this.camera.throw(...pace);
        this.request();
      }
      if (moved >= 4 || event.type !== 'pointerup' || event.button !== 0 || event.target !== canvas) return;
      const index = pick(event);
      const road = index < 0 ? roadAt(event) : null;
      if (road) events.onRoad(road);
      else events.onPick(index);
    };
    host.addEventListener('pointerup', release, signal);
    host.addEventListener('pointercancel', release, signal);
    canvas.addEventListener('pointerleave', () => over(-1), signal);
    canvas.addEventListener('contextmenu', (event) => event.preventDefault(), signal);
    canvas.addEventListener('dblclick', (event) => {
      this.camera.glideTo(this.camera.zoomed(0.55, place(event)), this.still);
      this.request();
    }, signal);
    host.addEventListener('wheel', (event) => {
      event.preventDefault();
      if (moving()) return;
      const lines = event.deltaMode === 1 ? 20 : 1;
      this.camera.glideTo(this.camera.zoomed(Math.exp(Math.max(-60, Math.min(60, event.deltaY * lines)) * 0.0035), place(event)), true);
      over(-1);
      this.request();
    }, { ...signal, passive: false });

    this.labelHost.addEventListener('click', (event) => {
      const label = this.labels.shown.get((event.target as Element).closest('button')!);
      if (label?.region !== undefined) events.onRegion(label.region);
      else if (label?.index !== undefined) events.onPick(label.index);
    }, signal);
    this.labelHost.addEventListener('pointerover', (event) => {
      this.overRegion = this.labels.shown.get((event.target as Element).closest('button')!)?.region ?? null;
      this.request();
    }, signal);
    this.labelHost.addEventListener('pointerout', () => {
      this.overRegion = null;
      this.request();
    }, signal);

    document.addEventListener('visibilitychange', this.redraw, signal);
    // Whoever is at the window sees the galaxy turn.
    for (const type of ['pointermove', 'pointerdown', 'wheel', 'keydown']) {
      addEventListener(type, () => {
        const now = performance.now();
        if (now - this.touchedAt > REST_MS) this.request();
        this.touchedAt = now;
      }, { ...signal, passive: true });
    }
    document.fonts?.addEventListener('loadingdone', () => {
      forgetWidths();
      this.request();
    }, signal);

    canvas.addEventListener('webglcontextlost', (event) => {
      // Without this the browser would not give the context back.
      event.preventDefault();
      this.lost = setTimeout(events.onLost, LOST_MS);
    }, signal);
    canvas.addEventListener('webglcontextrestored', () => {
      clearTimeout(this.lost);
      this.lost = undefined;
      this.moveShadow = true;
      this.request();
    }, signal);
  }
}
