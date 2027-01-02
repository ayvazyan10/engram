import { Color, type WebGLRenderer } from 'three';
import type { Links } from '../../lib/links.js';
import type { MapModel } from '../../lib/model.js';
import { isAsked } from '../../lenses.js';
import type { Look, Point, ReliefCamera, SideHome } from '../../relief/camera.js';
import type { Ground } from '../../relief/ground.js';
import { ring, textWidth, type Box, type Label } from '../../relief/labels.js';
import { isFiltered, type Tone } from '../../relief/pose.js';
import type { Shown, SidePose, SkyView, Stage } from '../../relief/side.js';
import { along, clamp, hull, layOutGalaxy, smooth, wrap, type Order } from './order.js';
import { GalaxyPicture, LIFT, NIGHT, SWING, type Impulse, type Lit, type Mark } from './picture.js';

const LENS = 38;
const ROLL = -0.2;
/** px a unit takes at which the sizes of the stars are as they were chosen. */
const USUAL_SCALE = 41;
/** From here on, or when there are only a few, the brightest stars say their own names. */
const NEAR_PX = 62;
const VERY_NEAR_PX = 110;
/** How far the light of a chosen memory runs, and how many links it takes from each on its way. */
const STEPS = [
  { most: 60, takes: 0.62, rank: 'direct', gain: 3 },
  { most: 5, takes: 0.5, rank: 'second', gain: 0.9 },
  { most: 2, takes: 0.45, rank: 'third', gain: 0.35 },
] as const;
const STEP_S = 0.32;
const COUNT = new Intl.NumberFormat('en-US');

type Lights = Lit & { /** The links the camera keeps in sight, as pairs. */ runs: (readonly [number, number])[] };

/**
 * The galaxy: the memory as one living thing. Every memory is a star and every
 * link a filament; what it turns round is what is best linked and most used. A
 * light starts at a chosen memory and runs on over its real links, and through
 * an answer in the order it is given.
 */
export class GalaxyView implements SkyView {
  readonly sky = { night: new Color(NIGHT) };
  readonly xs: Float32Array;
  readonly ys: Float32Array;
  readonly zs: Float32Array;
  readonly home: SideHome;
  private readonly order: Order;
  private readonly picture: GalaxyPicture;
  /** The same places on the relief, round the same axis. */
  private readonly from: { radius: number; angle: number }[];
  private readonly byWeight: number[];
  private lights: Lights;
  /** The first memory of the answer that was run through last: it runs only once. */
  private answered = -1;

  constructor(private readonly links: Links, private readonly model: MapModel, ground: Ground, now: number, phone: boolean, renderer: WebGLRenderer) {
    const { nodes } = model;
    this.order = layOutGalaxy(links, model, ground, now);
    ({ xs: this.xs, ys: this.ys, zs: this.zs } = this.order);
    this.picture = new GalaxyPicture(this.order, links, nodes, ground, renderer);
    this.from = nodes.map((_, i) => ({ radius: Math.hypot(ground.xs[i]!, ground.zs[i]!), angle: Math.atan2(ground.zs[i]!, ground.xs[i]!) }));
    const weight = (i: number) => nodes[i]!.importance * (0.4 + nodes[i]!.retention);
    this.byWeight = nodes.map((_, i) => i).sort((a, b) => weight(b) - weight(a));
    this.home = { points: hull(this.order), turn: 0, eye: { tilt: phone ? 0.68 : 0.6, lens: LENS, roll: ROLL, pad: (phone ? 2 : 0) + (this.order.few ? 26 : 0), nearest: 8 } };
    this.lights = { marks: new Map(), dim: 1, hidden: new Set(), on: null, net: [], runs: [] };
  }

  dispose(): void {
    this.picture.dispose();
  }

  path(i: number, k: number, from: number): readonly [number, number, number, number] {
    const { radius, angle, height } = this.order;
    const start = this.from[i]!;
    const e = k >= 1 ? 1 : smooth(k * 1.2 - 0.02 * radius[i]!, 0, 1);
    const over = Math.sin(Math.PI * e);
    const a = start.angle + wrap(angle[i]! - start.angle) * e + SWING * over;
    const r = start.radius + (radius[i]! - start.radius) * e;
    return [r * Math.cos(a), from + (height[i]! - from) * e + over * LIFT, r * Math.sin(a), 1 - smooth(e, 0.2, 0.75)];
  }

  /* ─── What is asked ────────────────────────────────────────────────────── */

  pose(shown: Shown): SidePose {
    this.lights = this.lightsOf(shown);
    const tone = (mark: Mark): Tone => (mark.tone === 'own' ? 'lit' : mark.tone);
    return { up: new Map([...this.lights.marks].map(([i, mark]) => [i, { height: 0, tone: tone(mark) }])), sink: this.lights.dim < 1 };
  }

  settle(_shown: Shown, _heights: Float32Array, now: number, still: boolean): void {
    this.picture.show(this.lights, now, still);
  }

  private lightsOf({ asked, way }: Shown): Lights {
    const { links, model } = this;
    const { lens, selected, hits, weak } = asked;
    const marks = new Map<number, Mark>();
    const net: Impulse[] = [];
    const runs: [number, number][] = [];
    const hidden = new Set(model.nodes.flatMap((node, i) => (lens.hidden?.has(node.id) ? [i] : [])));
    const clash = (a: number, b: number) => links.bonds[a]!.some((bond) => bond.to === b && links.links[bond.link]!.clash);
    const among = (list: { has: (i: number) => boolean }) => (l: number) => list.has(links.links[l]!.a) && list.has(links.links[l]!.b);
    if (!asked.answer) this.answered = -1;

    if (way) {
      way.forEach((i, k) => {
        marks.set(i, { tone: 'asked', gain: k === 0 || k === way.length - 1 ? 14 : 3.4, at: 0.02 + k * STEP_S });
        if (k === 0) return;
        runs.push([way[k - 1]!, i]);
        net.push({ from: way[k - 1]!, to: i, rank: clash(way[k - 1]!, i) ? 'fault' : 'direct', at: (k - 1) * STEP_S, takes: 0.36 });
      });
      return { marks, dim: 0.1, hidden, on: null, net, runs };
    }
    if (selected >= 0) {
      // The direct links are strong and can be counted, the second step is thin, the third only a breath.
      marks.set(selected, { tone: 'asked', gain: 14, at: 0.02 });
      let front: [number, number][] = [[selected, 0.06]];
      for (const { most, takes, rank, gain } of STEPS) {
        const next: [number, number][] = [];
        for (const [from, begun] of front) {
          let taken = 0;
          for (const { to, link } of links.bonds[from]!) {
            if (marks.has(to)) continue;
            if (taken >= most) break;
            const red = rank === 'direct' && links.links[link]!.clash;
            const at = begun + taken++ * 0.018;
            if (rank === 'direct') runs.push([from, to]);
            net.push({ from, to, rank: red ? 'fault' : rank, at, takes });
            marks.set(to, { tone: red ? 'fault' : rank === 'direct' ? 'asked' : 'own', gain, at: at + takes });
            next.push([to, at + takes]);
          }
        }
        front = next;
      }
      return { marks, dim: 0.1, hidden, on: null, net, runs };
    }
    if (lens.hits) {
      const given = hits.filter((i) => !weak.has(i));
      if (asked.answer) this.runThrough(given, marks, net, runs);
      else given.forEach((i, rank) => marks.set(i, { tone: 'asked', gain: 4.9 - Math.min(rank, 12) * 0.14, at: Math.min(rank * 0.045, 0.6) }));
      for (const i of hits) if (!marks.has(i)) marks.set(i, { tone: 'own', gain: asked.answer ? 0.9 : 2.2 });
      return { marks, dim: 0.12, hidden, on: asked.answer ? null : among(marks), net, runs };
    }
    const filtered = isFiltered(asked);
    const time = lens.lens === 'time' && !lens.regionId && !lens.span;
    if (filtered) {
      model.nodes.forEach((node, i) => {
        // Under Time what is left in stays as it is; the other questions light their answer.
        if (isAsked(node, model.created[i]!, lens)) marks.set(i, { tone: 'own', gain: time ? 1 : 1.35 });
      });
    }
    const on = filtered ? among(new Set(marks.keys())) : null;
    if (!filtered || lens.lens === 'faults') {
      // The contradictions are red while nothing else is asked, and under the Faults lens.
      for (const { a, b, clash: red } of links.links) {
        if (!red || (filtered && !marks.has(a) && !marks.has(b))) continue;
        for (const i of [a, b]) marks.set(i, { tone: 'fault', gain: 2.6 });
        net.push({ from: a, to: b, rank: 'fault', at: 0, takes: 0.5 });
      }
    }
    return { marks, dim: filtered ? 0.1 : 1, hidden, on, net, runs };
  }

  /** The light goes through an answer: from the first memory most of the others can be reached from, over real links, to each in the order they are given. */
  private runThrough(given: readonly number[], marks: Map<number, Mark>, net: Impulse[], runs: [number, number][]): void {
    const again = this.answered === given[0];
    this.answered = given[0] ?? -1;
    let start = -1;
    let before = new Int32Array();
    let most = -1;
    for (const i of given.slice(0, 6)) {
      const reached = this.treeFrom(i);
      const count = given.filter((j) => reached[j]! >= 0).length;
      if (count > most + 2) [most, start, before] = [count, i, reached];
    }
    const drawn = new Set<string>();
    const chosen = new Set(given);
    given.forEach((i, rank) => {
      const arrival = 0.12 + rank * 0.13;
      const steps: number[] = [];
      if (i !== start && before[i]! >= 0) for (let j = i; j !== start; j = before[j]!) steps.unshift(j);
      let from = start;
      const begun = Math.max(0.08, arrival - 0.25 - 0.22 * steps.length);
      const pace = (arrival - begun) / Math.max(1, steps.length) + 0.1;
      steps.forEach((to, k) => {
        const key = `${from} ${to}`;
        if (!drawn.has(key)) {
          drawn.add(key);
          runs.push([from, to]);
          net.push({ from, to, rank: 'direct', at: again ? -9 : begun + pace * k, takes: pace });
          if (!chosen.has(to) && !marks.has(to)) marks.set(to, { tone: 'own', gain: 0.8, at: again ? 0 : begun + pace * (k + 1) });
        }
        from = to;
      });
      marks.set(i, { tone: 'asked', gain: 4.9 - Math.min(rank, 12) * 0.14, at: again ? 0 : arrival + 0.1 });
    });
  }

  /** For every memory the one before it on a shortest way from `from`, or -1. */
  private treeFrom(from: number): Int32Array {
    const { bonds } = this.links;
    const before = new Int32Array(bonds.length).fill(-1);
    before[from] = from;
    const queue = [from];
    for (const i of queue) {
      for (const { to } of bonds[i]!) {
        if (before[to] !== -1) continue;
        before[to] = i;
        queue.push(to);
      }
    }
    return before;
  }

  /* ─── A frame ──────────────────────────────────────────────────────────── */

  tick(now: number): boolean {
    return this.picture.tick(now);
  }

  resize(width: number, height: number, ratio: number): void {
    this.picture.resize(width, height, ratio);
  }

  draw(camera: ReliefCamera, k: number, now: number): void {
    this.picture.draw(camera.lens, k, now, { distance: camera.away, zoom: camera.scale / USUAL_SCALE, face: Math.sin(camera.look.tilt) });
  }

  /* ─── Names ────────────────────────────────────────────────────────────── */

  label(stage: Stage, shown: Shown): void {
    const { placer } = stage;
    const { asked, way, phone } = shown;
    const { selected, lens } = asked;
    this.picture.point(stage.overRegion);
    const cost = this.costOf(stage, selected >= 0 || way !== null);

    if (way) {
      const last = way.length - 1;
      way
        .map((i, k): Label => {
          const end = k === 0 || k === last;
          const base = stage.name('end', i, phone ? 170 : 300);
          const width = end ? base.width * 1.06 + 22 : k > 8 ? 28 : 22;
          return end
            ? { ...base, key: `way:${k}`, rank: k + 1, width, slots: ring(width / 2), cost, must: true }
            : { key: `way:${k}`, kind: 'step', text: '', rank: k + 1, width, at: stage.head(i), slots: ring(width / 2, [16, 28, 42, 60, 84]), cost, index: i };
        })
        .sort((a, b) => Number(a.kind === 'step') - Number(b.kind === 'step'))
        .forEach((label) => placer.put(label));
      return;
    }
    if (selected >= 0) {
      const [x, y] = stage.head(selected);
      placer.block([x - 13, y - 13, x + 13, y + 13]);
      const open = stage.name('open', selected, 260);
      placer.put({ ...open, slots: ring(open.width / 2), cost, must: true });
      let left = phone ? 2 : 5;
      for (const { to } of this.links.bonds[selected]!.slice(0, 24)) {
        if (left === 0) break;
        const label = stage.name('near', to, phone ? 170 : 220);
        // In the crowd round the chosen star nobody else is named.
        if (Math.hypot(label.at[0] - x, label.at[1] - y) < 80) continue;
        if (placer.put({ ...label, slots: ring(label.width / 2, [18, 30, 44, 62, 84]), cost })) left--;
      }
      return;
    }
    if (lens.hits) return;

    const only = isFiltered(asked) ? new Set<string>() : null;
    if (only) this.model.nodes.forEach((node, i) => isAsked(node, this.model.created[i]!, lens) && only.add(node.regionId));
    this.labelFaults(stage, shown, cost);
    const px = stage.camera.scale;
    if (!only && px < 90) this.labelToday(stage);
    if (px < 150) this.labelRegions(stage, shown, only, cost);
    if (px < NEAR_PX && !this.order.few) return;
    let left = px > VERY_NEAR_PX ? 12 : 6;
    for (const i of this.byWeight) {
      if (left === 0) break;
      if (only && !isAsked(this.model.nodes[i]!, this.model.created[i]!, lens)) continue;
      if (placer.put(stage.name('memory', i, 190, [[12, -10], [-12, -10], [0, 12], [14, 8], [-14, 8]]))) left--;
    }
  }

  /** Outside rather than in, off the core, and with air to the names that stand already. */
  private costOf({ camera, placer }: Stage, chosen: boolean): NonNullable<Label['cost']> {
    const [cx, cy] = camera.project(0, 0, 0);
    const core = Math.min(150, camera.scale * 3.6);
    return (box: Box, [x, y]) => {
      const [mx, my] = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
      const away = Math.hypot(x - cx, y - cy) || 1;
      const outward = ((mx - x) * (x - cx) + (my - y) * (y - cy)) / away;
      const inCore = Math.max(0, core - Math.hypot(Math.max(0, Math.abs(mx - cx) - (box[2] - box[0]) / 2), (my - cy) * 1.4));
      let sum = inCore * (chosen ? 0.45 : 0.9) - outward * 0.3;
      for (const { box: other } of placer.placed) {
        const dx = Math.max(0, box[0] - other[2], other[0] - box[2]);
        const dy = Math.max(0, box[1] - other[3], other[1] - box[3]);
        if (dx < 26 && dy < 26) sum += (26 - dx) * (26 - dy) * 0.07;
      }
      return sum;
    };
  }

  /** What contradicts has a name while there are few; the Faults lens names more of them. One name for the two sides. */
  private labelFaults(stage: Stage, { asked: { lens }, phone }: Shown, cost: Label['cost']): void {
    const faulty = this.lights.net.filter((impulse) => impulse.rank === 'fault');
    if (faulty.length > 6 && lens.lens !== 'faults') return;
    for (const { from } of faulty.slice(0, lens.lens === 'faults' ? 8 : 3)) {
      const label = stage.name('fault', from, phone ? 130 : 200);
      stage.placer.put({ ...label, slots: ring(label.width / 2, [16, 28, 42, 60, 84]), cost: cost! });
    }
  }

  /** The ring where this day begins carries its word where it comes nearest to the eye. */
  private labelToday({ camera, placer }: Stage): void {
    const { today } = this.order;
    if (today === null) return;
    const text = 'Today';
    for (const off of [2.25, 2.5, 1.95, 1.62, 1.3, 0.9]) {
      const a = off - camera.look.turn;
      if (placer.put({ key: 'today', kind: 'note', text, width: textWidth(text) + 15, at: camera.project(today * Math.cos(a), 0, today * Math.sin(a)), slots: [[0, -10, true]] })) return;
    }
  }

  private labelRegions(stage: Stage, { asked: { lens }, nameOf, phone }: Shown, only: ReadonlySet<string> | null, cost: Label['cost']): void {
    const { placer, camera, area } = stage;
    const { regions } = this.model;
    const { seats, isles, lone } = this.order;
    const places = Math.round((((area.right - area.left) * (area.bottom - area.top)) / (only ? 34_000 : 60_000)) * Math.max(1, camera.scale / 46));
    const room = (phone ? 2 : 3) + places;
    // The islands first: they explain themselves least.
    const apart = new Set(isles.filter((isle) => isle.named).map((isle) => isle.region));
    const listed = regions.filter((r) => !only || only.has(r.id));
    const order = [...listed.filter((r) => r.id === lens.regionId), ...listed.filter((r) => apart.has(r.id)).slice(0, 2), ...listed];
    const named = new Set<string>();
    for (const region of order) {
      if (named.size >= room) break;
      if (named.has(region.id)) continue;
      const text = nameOf(region.id);
      const count = lens.lens === 'new' ? `+${COUNT.format(region.newThisWeek)}` : COUNT.format(region.count);
      const width = Math.min(260, textWidth(text) + textWidth(count, 400) + 24);
      const at = seats.get(region.id)!.map((i) => stage.head(i));
      if (placer.putAny({ key: `region:${region.id}`, kind: 'region', text, count, width, at: at[0]!, slots: ring(width / 2, [26, 46, 70]), cost: cost!, region: region.id, pressed: region.id === lens.regionId }, at)) named.add(region.id);
    }
    if (only || phone || lone.length === 0 || camera.scale >= 90) return;
    const text = 'Not linked to anything';
    const count = COUNT.format(lone.length);
    const width = textWidth(text) + textWidth(count, 400) + 24;
    const free = lone.filter((i) => this.inOpenSky(i, camera)).slice(0, 20);
    const at = (free.length > 0 ? free : lone.slice(0, 9)).map((i) => stage.head(i));
    placer.putAny({ key: 'lone', kind: 'note', text, count, width, at: at[0]!, slots: ring(width / 2, [26, 46, 70]), cost: cost! }, at);
  }

  /** A lonely star that stands before the open sky, and not before the disc, can carry the name of all of them. */
  private inOpenSky(i: number, { lens: { position } }: ReliefCamera): boolean {
    const part = -this.ys[i]! / (position.y - this.ys[i]!);
    return Math.hypot(this.xs[i]! + (position.x - this.xs[i]!) * part, this.zs[i]! + (position.z - this.zs[i]!) * part) > this.order.rim + 1;
  }

  /* ─── The camera ───────────────────────────────────────────────────────── */

  look(camera: ReliefCamera, { asked, way, phone }: Shown): Look | null {
    const { lens, selected, hits, weak } = asked;
    if (way) return this.frame(camera, way, phone, phone ? 0.62 : 0.5, 1, Math.max(camera.look.tilt, 0.92));
    if (selected >= 0) return this.frame(camera, [selected, ...this.links.bonds[selected]!.map((bond) => bond.to)], phone, phone ? 0.62 : 0.5, 1, Math.max(camera.look.tilt, 0.92));
    if (asked.answer && hits.length > 0) return this.frame(camera, hits.filter((i) => !weak.has(i)), phone, 0.6, 1.15, 0.8);
    if (lens.regionId) return this.frame(camera, this.model.nodes.flatMap((node, i) => (node.regionId === lens.regionId ? [i] : [])), phone, 0.6, 1, camera.look.tilt);
    return null;
  }

  /** Everything that is lit, with the whole run of its links, and never so near that the galaxy is lost. */
  private frame(camera: ReliefCamera, list: readonly number[], phone: boolean, least: number, most: number, tilt: number): Look | null {
    const points: Point[] = list.map((i) => [this.xs[i]!, this.ys[i]!, this.zs[i]!]);
    for (const [a, b] of this.lights.runs) for (const t of [0.15, 0.3, 0.5, 0.7, 0.85]) points.push(along(this.order, a, b, t));
    if (points.length === 0) return null;
    const look = camera.fit(points, phone ? 26 : 64, 0, camera.look.turn, tilt);
    return { ...look, distance: clamp(look.distance, camera.homeDistance * least, camera.homeDistance * most) };
  }
}
