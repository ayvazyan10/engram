import type { Rect } from '../lib/project.js';

/** A name on the map. Its kind is how it looks and who gives way to whom. */
export interface Label {
  key: string;
  kind: 'region' | 'open' | 'tip' | 'rank' | 'fault' | 'memory' | 'near' | 'end' | 'step' | 'note';
  text: string;
  /** Written quieter after the name. */
  count?: string;
  /** Written before the name: a rank. */
  rank?: number;
  width: number;
  /** What it names, on screen. */
  at: readonly [number, number];
  /** Where it may stand, best first. */
  slots: readonly Slot[];
  /** Shown even where it must lie on another. */
  must?: boolean;
  /** How much a place would cover of what should stay in view; the cheapest free place wins. */
  cost?: (box: Box, at: readonly [number, number]) => number;
  /** A place that covers more than this is no place. */
  limit?: number;
  /** What a click opens. */
  region?: string;
  index?: number;
  pressed?: boolean;
  /** The one of its kind the keyboard or the column is on. */
  current?: boolean;
}

/** An offset from the named point: to its side or over it, or, `centred`, of the label's middle. */
export type Slot = readonly [dx: number, dy: number, centred?: boolean];
export type Box = readonly [left: number, top: number, right: number, bottom: number];

export interface Placed {
  label: Label;
  box: Box;
  /** Where its line meets it; the line starts at `label.at`. */
  join: [number, number];
}

interface Found {
  slot: number;
  box: Box;
  cost: number;
}

/** How much better another point must be before a name leaves the one it stands at. */
const STAY = 46;
const HEIGHT = 20;
const AIR = 3;
/** Kept free round a name, so that two do not read as one. */
const MARGIN: Partial<Record<Label['kind'], [number, number]>> = { region: [6, 5], fault: [9, 7], near: [14, 18] };

/** Over the point, then to its sides, then farther and farther out. */
export const AROUND: readonly Slot[] = [
  [0, 12], [10, 2], [-10, 2], [0, 28], [14, 20], [-14, 20], [0, 46], [18, 40], [-18, 40], [0, 66],
  [0, 90], [24, 70], [-24, 70], [44, 26], [-44, 26], [60, 6], [-60, 6], [0, 112], [50, 50], [-50, 50],
];
/** For a region: on the middle of its own ground. */
export const ON_GROUND: readonly Slot[] = [
  [0, -10, true], [0, 2, true], [0, -22, true], [26, -10, true], [-26, -10, true], [24, 4, true],
  [-24, 4, true], [24, -24, true], [-24, -24, true], [0, 14, true], [0, -34, true],
];

/** All round the point, near first, for a name that must keep off what runs there. */
export function ring(halfWidth: number, distances: readonly number[] = [26, 46, 70, 96, 130, 170, 215]): Slot[] {
  const out: Slot[] = [];
  for (const d of distances) {
    for (let a = 0; a < 12; a++) {
      const c = Math.cos((a * Math.PI) / 6);
      const s = Math.sin((a * Math.PI) / 6);
      out.push([c * (d + halfWidth * 0.9), s * d - 10, true]);
    }
  }
  return out;
}

/** Away from the other points near this one, so that the lines of a group do not cross. */
export function awayFrom(points: readonly (readonly [number, number])[], k: number, width: number): Slot[] {
  const [x, y] = points[k]!;
  const close = points.filter((q, j) => j !== k && Math.hypot(q[0] - x, q[1] - y) < 170);
  let vx = 0;
  let vy = -1;
  if (close.length > 0) {
    vx = x - close.reduce((sum, q) => sum + q[0], 0) / close.length;
    vy = y - close.reduce((sum, q) => sum + q[1], 0) / close.length - 14;
  }
  const start = Math.atan2(vy, vx);
  const out: Slot[] = [];
  for (const d of [22, 38, 58, 82, 110, 140]) {
    for (const t of [0, 0.35, -0.35, 0.7, -0.7, 1.05, -1.05, 1.5, -1.5]) {
      const c = Math.cos(start + t);
      const s = Math.sin(start + t);
      out.push([c * d + (Math.abs(c) > 0.3 ? (Math.sign(c) * width) / 2 : 0), -s * d - 10 + (s > 0.3 ? -10 : s < -0.3 ? 10 : 0), true]);
    }
  }
  return out;
}

/**
 * Places names without one on another, in the order they are offered: a name
 * tries its places in turn and is left out when none is free. It prefers the
 * place it had in the last frame, so that names do not jump while the map moves.
 */
export class Placer {
  readonly placed: Placed[] = [];
  private busy: Box[] = [];
  private seen = new Map<string, number>();
  private last = new Map<string, number>();
  private area: Rect = { left: 0, top: 0, right: 0, bottom: 0 };

  begin(area: Rect, blocks: readonly Box[]): void {
    this.area = area;
    this.busy = [...blocks];
    this.placed.length = 0;
    this.last = this.seen;
    this.seen = new Map();
  }

  /** Keeps a part of the screen free of names. */
  block(box: Box): void {
    this.busy.push(box);
  }

  private covered(box: Box): boolean {
    return this.busy.some((b) => box[0] < b[2] + AIR && box[2] > b[0] - AIR && box[1] < b[3] + AIR && box[3] > b[1] - AIR);
  }

  put(label: Label): boolean {
    const best = this.seek(label, this.last.get(label.key));
    if (best) this.take(label, best, best.slot);
    return best !== null;
  }

  /** One name that may stand at any of several points: the cheapest place of all wins, and the one it had keeps it. */
  putAny(label: Label, points: readonly (readonly [number, number])[]): boolean {
    const size = label.slots.length;
    const before = this.last.get(label.key) ?? -1;
    let best: (Found & { point: number }) | null = null;
    for (const [point, at] of points.entries()) {
      const own = Math.floor(before / size) === point;
      const found = this.seek({ ...label, at }, own ? before % size : undefined);
      if (!found) continue;
      const cost = found.cost - (own && found.slot === before % size ? STAY : 0);
      if (!best || cost < best.cost) best = { ...found, cost, point };
    }
    if (best) this.take({ ...label, at: points[best.point]! }, best, best.point * size + best.slot);
    return best !== null;
  }

  /** The best free place for a name at its point. */
  private seek(label: Label, before: number | undefined): Found | null {
    const { area } = this;
    const [x, y] = label.at;
    if (x < area.left || x > area.right || y < area.top - 10 || y > area.bottom + 20) return null;
    const order = label.slots.map((_, s) => s);
    if (before !== undefined && before < order.length) order.unshift(before);
    let best: Found | null = null;
    let lowest = Infinity;
    for (const slot of order) {
      const [dx, dy, centred] = label.slots[slot]!;
      const left = centred ? x - label.width / 2 + dx : dx === 0 ? x - label.width / 2 : dx > 0 ? x + dx : x + dx - label.width;
      const top = y - dy - HEIGHT;
      const box: Box = [left, top, left + label.width, top + HEIGHT];
      if (box[0] < area.left + 6 || box[2] > area.right - 6 || box[1] < area.top + 6 || box[3] > area.bottom - 4) continue;
      if (this.covered(box)) {
        if (label.must && !best) best = { slot, box, cost: Infinity };
        continue;
      }
      if (!label.cost) {
        best = { slot, box, cost: 0 };
        break;
      }
      const covers = label.cost(box, label.at);
      if (covers > (label.limit ?? Infinity)) continue;
      const cost = covers + Math.hypot(box[0] + label.width / 2 - x, box[1] + HEIGHT / 2 - y) * 0.5 - (slot === before ? 14 : 0);
      if (cost < lowest) {
        lowest = cost;
        best = { slot, box, cost };
      }
    }
    return best;
  }

  /** Writes a name down at the place found, and keeps others off it. */
  private take(label: Label, { box }: Found, remember: number): void {
    const [x, y] = label.at;
    this.seen.set(label.key, remember);
    const [mx, my] = MARGIN[label.kind] ?? [0, 0];
    this.busy.push([box[0] - mx, box[1] - my, box[2] + mx, box[3] + my]);
    const beside = y > box[1] && y < box[3];
    this.placed.push({
      label,
      box,
      join: [
        beside ? (x < box[0] ? box[0] : x > box[2] ? box[2] : x) : Math.max(box[0] + 4, Math.min(box[2] - 4, x)),
        y > box[3] ? box[3] : y < box[1] ? box[1] : (box[1] + box[3]) / 2,
      ],
    });
  }
}

let pen: CanvasRenderingContext2D | null | undefined;
const widths = new Map<string, number>();

/** How wide a text is set at the labels' size. */
export function textWidth(text: string, weight: 400 | 500 | 600 = 500): number {
  const key = `${weight}${text}`;
  let width = widths.get(key);
  if (width === undefined) {
    if (pen === undefined) pen = document.createElement('canvas').getContext('2d');
    if (pen) pen.font = `${weight} 12px 'Golos Text', system-ui, sans-serif`;
    width = pen ? pen.measureText(text).width : text.length * 6.6;
    // Names come and go with every search; the cache does not grow without end.
    if (widths.size > 4000) widths.clear();
    widths.set(key, width);
  }
  return width;
}

/** Widths taken in a fallback face are wrong once the real one is here. */
export function forgetWidths(): void {
  widths.clear();
}

/** The drawn names: buttons kept from frame to frame and only moved. Their text is set as text. */
export class LabelElements {
  private readonly pool = new Map<string, HTMLButtonElement>();
  readonly shown = new WeakMap<Element, Label>();

  constructor(private readonly host: HTMLElement) {}

  draw(placed: readonly Placed[]): void {
    const keep = new Set<string>();
    for (const { label, box } of placed) {
      keep.add(label.key);
      let el = this.pool.get(label.key);
      if (!el) {
        el = document.createElement('button');
        el.type = 'button';
        // The map itself is the one stop of the keyboard: arrows, R and Enter reach what the names do.
        el.tabIndex = -1;
        this.host.append(el);
        this.pool.set(label.key, el);
      }
      const before = this.shown.get(el);
      if (before?.kind !== label.kind) el.className = `rl-lb rl-${label.kind}`;
      if (before?.text !== label.text || before.count !== label.count || before.rank !== label.rank) {
        el.replaceChildren();
        if (label.rank !== undefined) el.append(Object.assign(document.createElement('b'), { textContent: String(label.rank) }));
        el.append(Object.assign(document.createElement('span'), { textContent: label.text }));
        if (label.count !== undefined) el.append(Object.assign(document.createElement('small'), { textContent: label.count }));
      }
      if (label.region !== undefined) el.setAttribute('aria-pressed', String(label.pressed ?? false));
      el.toggleAttribute('data-current', label.current ?? false);
      this.shown.set(el, label);
      el.style.width = `${Math.ceil(box[2] - box[0])}px`;
      el.style.transform = `translate(${Math.round(box[0])}px, ${Math.round(box[1])}px)`;
    }
    for (const [key, el] of this.pool) {
      if (keep.has(key)) continue;
      el.remove();
      this.pool.delete(key);
    }
  }
}
