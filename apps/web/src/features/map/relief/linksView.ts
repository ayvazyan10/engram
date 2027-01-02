import { Color, ExtrudeGeometry, Group, InstancedMesh, Mesh, MeshStandardMaterial, Path, Shape } from 'three';
import { oneFurther, type Link, type Links } from '../lib/links.js';
import type { MapModel } from '../lib/model.js';
import { isAsked } from '../lenses.js';
import { LINKS_TURN, type Look, type Point, type ReliefCamera } from './camera.js';
import type { Ground } from './ground.js';
import { AROUND, ring, textWidth, type Box, type Label } from './labels.js';
import { EASE, RING_HEIGHT, THREAD, alongCord, layOutLinks, type Cord, type Hub, type LinkLayout } from './linkLayout.js';
import type { Palette } from './palette.js';
import { isFiltered, type Tone } from './pose.js';
import type { Shown, SidePeg, SidePose, Stage, TableView } from './side.js';
import { makeThreads, threadUniforms, type Threads } from './threads.js';
import { put, release } from './world.js';

/** How flat the ground lies under the links, and how thick the plate is that it becomes. */
const FLAT_SCALE = 0.1;
const PLATE = 0.16;
/** The net of one memory has no more threads than this; the closest come first. */
const NET_MAX = 1400;
const TURN_MS = 620;
const COUNT = new Intl.NumberFormat('en-US');

/** One thread of a net: from a memory to another, direct or one step further, and when it starts to grow. */
interface NetThread {
  from: number;
  to: number;
  further: boolean;
  at: number;
  clash: boolean;
  radius?: number;
}

const clamp = (v: number, low = 0, high = 1) => Math.max(low, Math.min(high, v));

/**
 * The links: the same pegs on ground sunk to a flat plate, a cord from ring to
 * ring for every road between two regions, a fine weave inside them, and the
 * memories without links on a tray of their own. A chosen memory raises its
 * own net and everything else lies down; two memories show the way between them.
 */
export class LinksView implements TableView {
  readonly root = new Group();
  readonly xs: Float32Array;
  readonly ys: Float32Array;
  readonly zs: Float32Array;
  readonly leaping: ReadonlySet<number>;
  readonly plate: TableView['plate'];
  readonly home: TableView['home'];
  private readonly layout: LinkLayout;
  private readonly uniforms = threadUniforms();
  private readonly cords: Threads;
  private readonly weave: Threads;
  private readonly net: Threads;
  /** The link each thread stands for. */
  private readonly cordLinks: number[] = [];
  private readonly weaveLinks: number[] = [];
  /** How many cord threads can be seen while the cords are closed: the outer ones, first in the row. */
  private outer = 0;
  /** Strengths of the weave inside the regions, strongest first. */
  private readonly strengths: number[] = [];
  private readonly rings: InstancedMesh;
  private readonly ringLit: [number, number][];
  private readonly tray: Mesh | null;
  private readonly pegTones: Color[];
  private k = 0;
  private turnedAt = -1;
  private grownAt = -1;
  private netEnd = 1;
  private netKey = '';
  /** All roads are lit, or none: then only the outer threads need drawing. */
  private whole = true;
  /** Points along the threads of the net, for names to keep off. */
  private netPoints: [x: number, y: number, z: number, weight: number][] = [];

  constructor(private readonly links: Links, private readonly model: MapModel, ground: Ground, private readonly palette: Palette) {
    const { nodes } = model;
    this.layout = layOutLinks(links, nodes, ground);
    const { tray, hubs, cords } = this.layout;
    this.leaping = new Set(tray?.seats.keys());
    this.xs = Float32Array.from(ground.xs, (x, i) => tray?.seats.get(i)?.[0] ?? x);
    this.zs = Float32Array.from(ground.zs, (z, i) => tray?.seats.get(i)?.[1] ?? z);
    this.ys = Float32Array.from(ground.base, (y, i) => (this.leaping.has(i) ? PLATE : y > 0 ? y * FLAT_SCALE + PLATE : 0));
    this.plate = { scale: FLAT_SCALE, lift: PLATE, low: palette.plateLow, high: palette.plateHigh };
    this.home = { points: nodes.map((_, i): Point => [this.xs[i]!, 0.3, this.zs[i]!]), turn: LINKS_TURN };
    this.uniforms.uPlate.value.copy(palette.plateThread);
    this.uniforms.uUnlit.value.set(palette.dark ? 1.45 : 0.82, palette.dark ? 0.56 : 0);
    this.pegTones = nodes.map((node, i) => (links.bonds[i]!.length === 0 ? palette.lonePeg : node.type === 'semantic' ? palette.linkPegs[0] : node.type === 'episodic' ? palette.linkPegs[1] : palette.linkPegs[2]));

    const threads = cords.reduce((sum, cord) => sum + cord.threads, 0);
    this.cords = makeThreads('cord', threads, 30, 5, this.uniforms);
    this.weave = makeThreads('weave', links.links.length * 2, 6, 3, this.uniforms);
    this.net = makeThreads('net', NET_MAX, 26, 6, this.uniforms);
    this.layCords();
    this.layWeave();
    this.net.draw(0);

    this.rings = this.makeRings(hubs);
    this.ringLit = hubs.map(() => [1, 1]);
    this.root.add(this.cords.mesh, this.weave.mesh, this.net.mesh, this.rings);
    this.tray = tray && this.makeTray(tray.width, tray.depth);
    if (this.tray) {
      this.tray.position.set(tray!.x, 0, tray!.z);
      this.root.add(this.tray);
    }
    this.travel(0);
  }

  dispose(): void {
    release(this.root);
  }

  /* ─── What is drawn once ───────────────────────────────────────────────── */

  private layCords(): void {
    const { palette } = this;
    const { cords } = this.layout;
    const inside = (cord: Cord, k: number) => k < Math.max(0, Math.sqrt(cord.threads) - 2.2) ** 2;
    let at = 0;
    for (const hidden of [false, true]) {
      if (hidden) this.outer = at;
      cords.forEach((cord, c) => {
        const colour = palette.cordLow.clone().lerp(palette.cordMid, clamp((cord.threads - 1) / 26) ** 1.3).lerp(palette.cordLead, cord.lead);
        for (let k = 0; k < cord.threads; k++) {
          if (inside(cord, k) !== hidden) continue;
          // Sunflower order: the threads fill the round of the cord evenly.
          const off = cord.threads > 1 ? THREAD * 1.04 * Math.sqrt(k + 0.35) : 0;
          this.cords.put(at, [cord.a[0], RING_HEIGHT, cord.a[1], PLATE + 0.08], [cord.b[0], RING_HEIGHT, cord.b[1], PLATE + 0.08],
            [cord.rise, THREAD * (cord.threads > 3 ? 1 : 0.78), k * 2.39996, off], [1, 1, c, EASE], colour);
          this.cordLinks.push(cord.road.links[k]!);
          at++;
        }
      });
    }
    this.cords.changed();
  }

  private layWeave(): void {
    const { links, model, xs, ys, zs, palette } = this;
    const cordOf = new Map(this.layout.cords.map((cord) => [cord.road.key, cord]));
    const top = (i: number) => ys[i]! + this.rest(i);
    const order = links.links.map((link, l) => ({ link, l })).sort((p, q) => q.link.strength - p.link.strength);
    let at = 0;
    for (const { link: { a, b, strength }, l } of order) {
      if (model.nodes[a]!.regionId !== model.nodes[b]!.regionId) continue;
      const rise = 0.03 + 0.05 * Math.hypot(xs[a]! - xs[b]!, zs[a]! - zs[b]!);
      this.weave.put(at++, [xs[a]!, top(a) - 0.01, zs[a]!, ys[a]!], [xs[b]!, top(b) - 0.01, zs[b]!, ys[b]!], [rise, 0.0062, strength, 0], [1, 1, -1, 0], palette.weave);
      this.weaveLinks.push(l);
      this.strengths.push(strength);
    }
    // From the rings down to the pegs, seen from near.
    for (const { link: { a, b }, l } of order) {
      const [p, q] = [model.nodes[a]!.regionId, model.nodes[b]!.regionId];
      if (p === q) continue;
      const cord = cordOf.get([p, q].sort().join(' '))!;
      for (const i of [a, b]) {
        const end = model.nodes[i]!.regionId === cord.road.a ? cord.a : cord.b;
        this.weave.put(at++, [end[0], RING_HEIGHT - 0.02, end[1], PLATE + 0.08], [xs[i]!, top(i), zs[i]!, ys[i]!], [0, 0.008, 2, 0], [1, 1, -1, 0], palette.cordMid);
        this.weaveLinks.push(l);
      }
    }
    this.weave.changed();
  }

  private makeRings(hubs: readonly Hub[]): InstancedMesh {
    const shape = new Shape();
    shape.absarc(0, 0, 1, 0, Math.PI * 2);
    const hole = new Path();
    hole.absarc(0, 0, 0.8, 0, Math.PI * 2, true);
    shape.holes.push(hole);
    const geometry = new ExtrudeGeometry(shape, { depth: 1, curveSegments: 40, bevelEnabled: true, bevelThickness: 0.18, bevelSize: 0.03, bevelSegments: 2 }).rotateX(-Math.PI / 2);
    const mesh = new InstancedMesh(geometry, new MeshStandardMaterial({ roughness: 0.6 }), Math.max(1, hubs.length));
    mesh.count = hubs.length;
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    return mesh;
  }

  private makeTray(width: number, depth: number): Mesh {
    const r = 0.16;
    const [x, y] = [width / 2, depth / 2];
    const shape = new Shape();
    shape.moveTo(-x + r, -y).lineTo(x - r, -y);
    shape.absarc(x - r, -y + r, r, -Math.PI / 2, 0).lineTo(x, y - r);
    shape.absarc(x - r, y - r, r, 0, Math.PI / 2).lineTo(-x + r, y);
    shape.absarc(-x + r, y - r, r, Math.PI / 2, Math.PI).lineTo(-x, -y + r);
    shape.absarc(-x + r, -y + r, r, Math.PI, Math.PI * 1.5);
    const geometry = new ExtrudeGeometry(shape, { depth: PLATE - 0.05, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2 }).rotateX(-Math.PI / 2);
    const mesh = new Mesh(geometry, new MeshStandardMaterial({ color: this.palette.tray, roughness: 0.9 }));
    mesh.castShadow = mesh.receiveShadow = true;
    return mesh;
  }

  /* ─── What is asked ────────────────────────────────────────────────────── */

  /** More links, more height; a memory without any stands on the tray in one size with the others there. */
  rest(i: number): number {
    const count = this.links.bonds[i]!.length;
    return count > 0 ? 0.03 + 0.052 * Math.sqrt(count) : 0.11;
  }

  colour(i: number, tone: Tone): Color {
    const { palette } = this;
    if (tone === 'rest') return this.pegTones[i]!;
    return tone === 'quiet' ? palette.linkQuiet : tone === 'lit' ? palette.linkLit : palette[tone];
  }

  private clashes(): Link[] {
    return this.links.links.filter((link) => link.clash);
  }

  /** The contradictions are red while nothing else is asked, and under the Faults lens. */
  private showsFaults({ asked, way, road }: Pick<Shown, 'asked' | 'way' | 'road'>): boolean {
    return way === null && road === null && asked.selected < 0 && asked.lens.hits === null && (!isFiltered(asked) || asked.lens.lens === 'faults');
  }

  pose({ asked, way, road: chosen }: Shown): SidePose {
    const { links, model } = this;
    const { selected, lens, hits, weak } = asked;
    const up = new Map<number, SidePeg>();
    const faults = (height: number) => {
      for (const { a, b } of this.clashes()) for (const i of [a, b]) up.set(i, { height, tone: 'fault' });
    };
    const hide = (pose: SidePose): SidePose => {
      model.nodes.forEach((node, i) => lens.hidden?.has(node.id) && pose.up.set(i, { height: -0.04, tone: 'rest' }));
      return pose;
    };
    if (way) {
      // The two ends stand tall, the steps between them lower.
      way.forEach((i, k) => up.set(i, { height: k === 0 || k === way.length - 1 ? 1.9 : 0.95, width: k === 0 || k === way.length - 1 ? 1.7 : 1, tone: 'asked', delay: k * 130 }));
      return hide({ up, sink: true });
    }
    if (selected >= 0) {
      const far = this.reach(selected);
      for (const i of oneFurther(links, selected).keys()) up.set(i, { height: 0.13, tone: 'lit', delay: 480 });
      links.bonds[selected]!.forEach(({ to, link }, k) => up.set(to, { height: 0.2 + 0.6 * far, tone: links.links[link]!.clash ? 'fault' : 'asked', delay: 160 + Math.min(k, 20) * 12 }));
      up.set(selected, { height: 2.3 * far, width: 1.25, tone: 'asked' });
      return hide({ up, sink: true });
    }
    const road = links.roads.find((r) => r.key === chosen);
    if (road) {
      for (const l of road.links) for (const i of [links.links[l]!.a, links.links[l]!.b]) up.set(i, { height: this.rest(i) * 1.25 + 0.1, tone: 'lit' });
      return hide({ up, sink: true });
    }
    if (lens.hits) {
      hits.forEach((i, rank) => up.set(i, weak.has(i) ? (asked.answer ? { height: 0.3, tone: 'rest' } : { height: 0.5, tone: 'lit' }) : { height: Math.max(0.6, 1.5 - rank * 0.045), tone: 'asked', delay: Math.min(rank * 45, 600) }));
      return hide({ up, sink: true });
    }
    const sink = isFiltered(asked);
    if (sink) {
      model.nodes.forEach((node, i) => {
        if (isAsked(node, model.created[i]!, lens)) up.set(i, lens.lens === 'time' && !lens.regionId && !lens.span ? { height: this.rest(i), tone: 'rest' } : { height: this.rest(i) * 1.25 + 0.06, tone: 'lit' });
      });
    }
    if (this.showsFaults({ asked, way, road: chosen })) faults(0.62);
    return hide({ up, sink });
  }

  /** How far a memory's own links reach, from a half to one: a narrow net stays low. */
  private reach(i: number): number {
    const { links, xs, zs } = this;
    const widest = Math.max(0, ...links.bonds[i]!.map(({ to }) => Math.hypot(xs[to]! - xs[i]!, zs[to]! - zs[i]!)));
    return clamp(widest / 4, 0.5, 1);
  }

  settle(shown: Shown, heights: Float32Array, now: number, still: boolean): void {
    this.light(this.litLinks(shown), now, still);
    this.grow(this.netOf(shown), this.showsFaults(shown), heights, now, still);
  }

  /** Which links stay lit. */
  private litLinks({ asked, way, road }: Shown): (link: number) => boolean {
    const { links, model } = this;
    const { lens, selected } = asked;
    if (way || selected >= 0 || lens.hits) return () => false;
    const chosen = links.roads.find((r) => r.key === road);
    if (chosen) {
      const own = new Set(chosen.links);
      return (l) => own.has(l);
    }
    if (!isFiltered(asked)) return () => true;
    const inside = model.nodes.map((node, i) => isAsked(node, model.created[i]!, lens));
    // A region keeps all its roads; any other choice only the links with both ends in it.
    return lens.regionId ? (l) => inside[links.links[l]!.a]! || inside[links.links[l]!.b]! : (l) => inside[links.links[l]!.a]! && inside[links.links[l]!.b]!;
  }

  private light(lit: (link: number) => boolean, now: number, still: boolean): void {
    const turn = this.uniforms.uTurn.value;
    let changed = false;
    const set = (threads: Threads, of: readonly number[]) => {
      const state = threads.state.array as Float32Array;
      of.forEach((link, i) => {
        const k = i * 4;
        const next = lit(link) ? 1 : 0;
        // From wherever the last turn had come to.
        state[k] = state[k]! + (state[k + 1]! - state[k]!) * turn;
        if (state[k + 1] !== next) changed = true;
        state[k + 1] = next;
      });
      threads.state.needsUpdate = true;
    };
    set(this.cords, this.cordLinks);
    set(this.weave, this.weaveLinks);
    const on = this.cordLinks.filter(lit).length;
    this.whole = on === 0 || on === this.cordLinks.length;
    this.layout.hubs.forEach((hub, i) => {
      const state = this.ringLit[i]!;
      state[0] += (state[1] - state[0]) * turn;
      state[1] = hub.cords.some((cord) => cord.road.links.some(lit)) ? 1 : 0;
    });
    this.uniforms.uTurn.value = changed && !still ? 0 : 1;
    this.turnedAt = changed && !still ? now : -1;
    this.placeRings();
  }

  /** The threads of what is asked: the net of a memory, the steps of a way, what joins the results. */
  private netOf({ asked, way }: Shown): NetThread[] {
    const { links } = this;
    const { selected, lens, hits, weak } = asked;
    const clash = (a: number, b: number) => links.bonds[a]!.some((bond) => bond.to === b && links.links[bond.link]!.clash);
    if (way) return way.slice(1).map((to, k) => ({ from: way[k]!, to, further: false, at: k * 0.22, clash: clash(way[k]!, to), radius: 0.03 }));
    if (selected >= 0) {
      const direct = links.bonds[selected]!.map(({ to, link }, k): NetThread => ({ from: selected, to, further: false, at: 0.05 + Math.min(k, 24) * 0.012, clash: links.links[link]!.clash }));
      const further = [...oneFurther(links, selected)].map(([to, { over }], k): NetThread => ({ from: over, to, further: true, at: 0.5 + (0.2 * (k % 7)) / 7, clash: false }));
      return [...direct, ...further];
    }
    if (lens.hits) {
      const strong = hits.filter((i) => !weak.has(i));
      const among = new Set(strong);
      return strong.flatMap((from, k) => links.bonds[from]!.filter(({ to }) => to > from && among.has(to)).map(({ to }): NetThread => ({ from, to, further: false, at: 0.25 + k * 0.03, clash: clash(from, to) })));
    }
    return [];
  }

  private grow(net: readonly NetThread[], faults: boolean, heights: Float32Array, now: number, still: boolean): void {
    const { palette, xs, ys, zs, uniforms } = this;
    const head = (i: number) => [xs[i]!, ys[i]! + heights[i]! - 0.02, zs[i]!, ys[i]!] as const;
    let at = 0;
    this.netPoints = [];
    if (faults) {
      for (const { a, b } of this.clashes().slice(0, NET_MAX)) {
        const [p, q] = [head(a), head(b)];
        this.net.put(at++, p, q, [0.35 + 0.5 * Math.sqrt(Math.hypot(p[0] - q[0], p[2] - q[2])), 0.034, 0, 0], [0, 3, -1, 0.5], palette.fault);
      }
    }
    for (const thread of net.slice(0, NET_MAX)) {
      const [p, q] = [head(thread.from), head(thread.to)];
      const reach = Math.sqrt(Math.hypot(p[0] - q[0], p[2] - q[2]));
      const rise = thread.further ? 0.06 + 0.3 * reach : 0.1 + 0.34 * reach;
      const steps = thread.further ? 5 : 9;
      for (let k = 1; k < steps; k++) {
        const u = k / steps;
        this.netPoints.push([p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u + rise * Math.sin(Math.PI * u), p[2] + (q[2] - p[2]) * u, thread.further ? 1.6 : 4]);
      }
      // The pegs a name must not hide stand under the ends.
      if (!thread.further) for (const u of [0, 0.35, 0.7]) this.netPoints.push([q[0], q[1] - (q[1] - q[3]) * u, q[2], 4]);
      this.net.put(at++, p, q, [rise, thread.radius ?? (thread.further ? 0.0042 : 0.0185), 0, 0], [thread.at, thread.further ? 2 : 1, thread.further ? thread.from : -1, 0.45],
        thread.clash ? palette.fault : thread.further ? palette.cordLead : palette.asked);
    }
    this.net.draw(at);
    this.net.changed();
    this.netEnd = Math.max(0, ...net.map((thread) => thread.at)) + 0.42;
    const key = net.map((thread) => `${thread.from}.${thread.to}`).join();
    if (key === this.netKey) {
      if (this.grownAt < 0) uniforms.uNet.value = this.netEnd;
      return;
    }
    this.netKey = key;
    this.grownAt = still || net.length === 0 ? -1 : now;
    uniforms.uNet.value = this.grownAt < 0 ? this.netEnd : 0;
  }

  /* ─── A frame ──────────────────────────────────────────────────────────── */

  travel(k: number): void {
    this.k = k;
    this.uniforms.uRise.value = k;
    this.root.visible = k > 0;
    if (this.tray) this.tray.position.y = -0.2 + 0.22 * Math.min(1, k * 1.6);
    this.placeRings();
  }

  private placeRings(): void {
    const { k, rings, palette } = this;
    const turn = this.uniforms.uTurn.value;
    const colour = new Color();
    this.layout.hubs.forEach((hub, i) => {
      const [from, to] = this.ringLit[i]!;
      const lit = from + (to - from) * turn;
      const y = PLATE * k + 0.08 + (RING_HEIGHT - PLATE - 0.08) * k * (0.14 + 0.86 * lit) - 0.03;
      put(rings.instanceMatrix.array, i, hub.radius * k + 1e-4, 0.08 * k + 1e-4, hub.x, y, hub.z);
      rings.setColorAt(i, colour.copy(palette.ringLow).lerp(palette.ring, lit));
    });
    rings.instanceMatrix.needsUpdate = true;
    if (rings.instanceColor) rings.instanceColor.needsUpdate = true;
  }

  tick(now: number): boolean {
    let busy = false;
    if (this.turnedAt >= 0) {
      const t = clamp((now - this.turnedAt) / TURN_MS);
      this.uniforms.uTurn.value = 1 - (1 - t) ** 3;
      this.placeRings();
      if (t === 1) this.turnedAt = -1;
      busy = true;
    }
    if (this.grownAt >= 0) {
      this.uniforms.uNet.value = Math.max(0, (now - this.grownAt) / 1000);
      if (this.uniforms.uNet.value > this.netEnd) this.grownAt = -1;
      busy = true;
    }
    return busy;
  }

  /** Nearer, the roads open into their single threads and the weave shows its weaker links too. */
  scale(pixels: number): void {
    const { uniforms: u, strengths } = this;
    u.uPixel.value = 1 / pixels;
    const open = clamp((pixels - 58) / 70);
    u.uSpread.value = open * open * (3 - 2 * open);
    u.uFar.value = 1 - clamp((pixels - 46) / 44);
    u.uEnds.value = clamp((pixels - 44) / 44, 0, 0.6);
    u.uWeakest.value = 0.955 - 0.6 * clamp((pixels - 60) / 110);
    this.cords.draw(this.whole && this.turnedAt < 0 && open === 0 ? this.outer : this.cordLinks.length);
    let shown = this.weaveLinks.length;
    if (u.uEnds.value === 0) {
      shown = 0;
      while (shown < strengths.length && strengths[shown]! >= u.uWeakest.value - 0.03) shown++;
    }
    this.weave.draw(shown);
  }

  /* ─── Names ────────────────────────────────────────────────────────────── */

  label(stage: Stage, shown: Shown): void {
    const { placer, camera, area } = stage;
    const { asked, way, phone } = shown;
    const { selected, lens } = asked;
    this.uniforms.uNext.value = shown.hover;
    this.uniforms.uRoad.value = shown.overRoad === null ? -1 : this.layout.cords.findIndex((cord) => cord.road.key === shown.overRoad);

    const quiet = way !== null || selected >= 0 || lens.hits !== null;
    const points = (quiet ? this.netPoints : this.layout.cords.filter((c) => c.threads > 1).flatMap((c) => Array.from({ length: 15 }, (_, k): [number, number, number, number] => [...alongCord(c, (k + 0.5) / 15), Math.min(9, Math.sqrt(c.threads) * 1.5)])))
      .map(([x, y, z, weight]) => [...camera.project(x, y, z), weight] as const);
    // A name keeps off the threads, and its line crosses as few of them as it can.
    const cost = (box: Box, [x, y]: readonly [number, number]) => {
      const dx = clamp(x, box[0], box[2]) - x;
      const dy = (y < box[1] ? box[1] : y > box[3] ? box[3] : (box[1] + box[3]) / 2) - y;
      const square = dx * dx + dy * dy || 1;
      let sum = 0;
      for (const [px, py, weight] of points) {
        if (px > box[0] - 4 && px < box[2] + 4 && py > box[1] - 4 && py < box[3] + 4) sum += weight;
        else {
          const u = ((px - x) * dx + (py - y) * dy) / square;
          if (u > 0.15 && u < 1 && Math.hypot(x + dx * u - px, y + dy * u - py) < 7) sum += weight * 0.3;
        }
      }
      return sum * 2.4;
    };

    if (way) {
      const last = way.length - 1;
      const ends = [0, last].map((k) => {
        const label = stage.name('end', way[k]!, phone ? 190 : 330);
        const width = Math.min(label.width, phone ? 190 : 330) * 1.06 + 22;
        return { ...label, key: `way:${k}`, rank: k + 1, width, slots: ring(width / 2), must: true, cost };
      });
      const steps = way.slice(1, last).map((i, n): Label => ({ key: `way:${n + 1}`, kind: 'step', text: '', rank: n + 2, width: n > 7 ? 28 : 22, at: stage.head(i), slots: ring(11, [18, 30, 44, 62, 84]), cost, index: i }));
      for (const label of [...ends, ...steps]) placer.put(label);
      return;
    }
    if (selected >= 0) {
      placer.put({ ...stage.name('open', selected, 260, [[0, 22], [0, 40], [20, 24], [-20, 24], [0, 64]]), must: true });
      let left = phone ? 2 : 6;
      for (const { to } of this.links.bonds[selected]!.slice(0, 14)) {
        if (left === 0) break;
        const label = stage.name('near', to, 250);
        // Only where it can stand beside its own peg and off the threads.
        if (placer.put({ ...label, slots: ring(label.width / 2, [18, 30, 44, 62, 84]), cost, limit: phone ? 12 : 20 })) left--;
      }
      return;
    }
    if (shown.overRoad && shown.hover < 0) {
      const cord = this.layout.cords.find((c) => c.road.key === shown.overRoad);
      if (cord) {
        const text = `${shown.nameOf(cord.road.a)} and ${shown.nameOf(cord.road.b)}`;
        const count = `${COUNT.format(cord.road.links.length)} ${cord.road.links.length === 1 ? 'link' : 'links'}`;
        placer.put({ key: 'road', kind: 'tip', text, count, width: Math.min(420, textWidth(text) + textWidth(count, 400) + 24), at: camera.project(...alongCord(cord, 0.5)), slots: AROUND, must: true });
      }
    }
    if (lens.hits) return;
    this.labelRegions(stage, shown, area, cost);
  }

  private labelRegions(stage: Stage, shown: Shown, area: Stage['area'], cost: NonNullable<Label['cost']>): void {
    const { placer, camera, ground } = stage;
    const { lens } = shown.asked;
    const px = camera.scale / Math.max(1, ground.peg);
    if (px >= 150) return;
    const { tray, hubs } = this.layout;
    if (tray) {
      const [w, d] = [tray.width / 2, tray.depth / 2];
      const text = 'Not linked to anything';
      const count = COUNT.format(tray.seats.size);
      placer.put({ key: 'tray', kind: 'note', text, count, width: textWidth(text) + textWidth(count, 400) + 24, at: camera.project(tray.x - w * 0.6, 0.1, tray.z - d), slots: [[0, 8, true], [0, 22, true]] });
      const corners = [[-w, -d], [w, -d], [-w, d], [w, d]].map(([x, z]) => camera.project(tray.x + x!, 0.1, tray.z + z!));
      placer.block([Math.min(...corners.map((c) => c[0])) + 12, Math.min(...corners.map((c) => c[1])) + 12, Math.max(...corners.map((c) => c[0])) - 12, Math.max(...corners.map((c) => c[1])) - 12]);
    }
    const free = (area.right - area.left) * (area.bottom - area.top);
    const room = Math.max(1, px < 46 ? Math.min(8, Math.round(free / 66_000)) : Math.min(26, Math.round((free / 52_000) * (px / 36))));
    const chosen = this.links.roads.find((r) => r.key === shown.road);
    const order = [...hubs].filter((hub) => !chosen || hub.region === chosen.a || hub.region === chosen.b).sort((a, b) => Number(b.region === lens.regionId) - Number(a.region === lens.regionId) || b.out - a.out);
    let count = 0;
    for (const hub of order) {
      if (count >= room) break;
      const text = shown.nameOf(hub.region);
      const number = COUNT.format(hub.out);
      const width = Math.min(260, textWidth(text) + textWidth(number, 400) + 24);
      const label: Label = { key: `region:${hub.region}`, kind: 'region', text, count: number, width, at: camera.project(hub.x, RING_HEIGHT, hub.z), slots: ring(width / 2), cost, region: hub.region, pressed: hub.region === lens.regionId };
      if (placer.put(label)) count++;
    }
  }

  /* ─── The camera and the hand ──────────────────────────────────────────── */

  look(camera: ReliefCamera, { asked, way, road: chosen, phone }: Shown): Look | null {
    const stand = (list: readonly number[], lift: number): Point[] => list.flatMap((i): Point[] => [[this.xs[i]!, 0.1, this.zs[i]!], [this.xs[i]!, lift, this.zs[i]!]]);
    if (way) return this.apart(camera, way, stand(way, 2), phone ? 34 : 84);
    if (asked.selected >= 0) {
      const own = [asked.selected, ...this.links.bonds[asked.selected]!.map((bond) => bond.to)];
      return camera.fit(stand(own, 2.1), phone ? 44 : 110, 15.5, own.length > 2 ? this.across(own) : undefined);
    }
    const road = this.links.roads.find((r) => r.key === chosen);
    if (!road) return null;
    return camera.fit(stand([...new Set(road.links.flatMap((l) => [this.links.links[l]!.a, this.links.links[l]!.b]))], 1.4), phone ? 30 : 70, 24);
  }

  /** The turn that lays the longer side of a group across the window. */
  private across(list: readonly number[]): number {
    const mean = (of: (i: number) => number) => list.reduce((sum, i) => sum + of(i), 0) / list.length;
    const x = mean((i) => this.xs[i]!);
    const z = mean((i) => this.zs[i]!);
    const xx = mean((i) => (this.xs[i]! - x) ** 2);
    const zz = mean((i) => (this.zs[i]! - z) ** 2);
    const xz = mean((i) => (this.xs[i]! - x) * (this.zs[i]! - z));
    return clamp(-0.5 * Math.atan2(2 * xz, xx - zz), -1.15, 1.15);
  }

  /** The turn and the tilt at which the steps of a way stand farthest from each other on the screen. */
  private apart(camera: ReliefCamera, way: readonly number[], points: readonly Point[], pad: number): Look {
    let best: Look | null = null;
    let top = -Infinity;
    for (const tilt of [0.9, 1.08, 1.24]) {
      for (let turn = -1.5; turn <= 1.5; turn += 0.25) {
        const look = camera.fit(points, pad, 12, turn, tilt);
        const seen = camera.seenFrom(look, way.map((i): Point => [this.xs[i]!, 0.9, this.zs[i]!]));
        let closest = Infinity;
        let all = 0;
        seen.forEach((p, i) => seen.slice(0, i).forEach((q) => {
          const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
          closest = Math.min(closest, d);
          all += Math.min(d, 70);
        }));
        const score = Math.min(closest, 60) * 3 + all / seen.length - Math.abs(turn) * 8;
        if (score > top) [top, best] = [score, look];
      }
    }
    return best!;
  }

  roadAt(camera: ReliefCamera, x: number, y: number): string | null {
    const scale = camera.scale;
    let best: string | null = null;
    let low = 9;
    for (const cord of this.layout.cords) {
      let before: [number, number] | null = null;
      for (let k = 0; k <= 18; k++) {
        const at = camera.project(...alongCord(cord, k / 18));
        if (before) {
          const dx = at[0] - before[0];
          const dy = at[1] - before[1];
          const t = clamp(((x - before[0]) * dx + (y - before[1]) * dy) / (dx * dx + dy * dy || 1));
          const d = Math.hypot(before[0] + dx * t - x, before[1] + dy * t - y) - cord.radius * scale;
          if (d < low) [low, best] = [d, cord.road.key];
        }
        before = at;
      }
    }
    return best;
  }
}
