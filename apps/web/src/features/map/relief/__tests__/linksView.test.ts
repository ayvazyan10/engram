import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LensState } from '../../lenses.js';
import { buildLinks } from '../../lib/links.js';
import { buildModel } from '../../lib/model.js';
import { NOW, node, payload } from '../../__tests__/payload.js';
import { ReliefCamera } from '../camera.js';
import { buildGround } from '../ground.js';
import { Placer, type Label } from '../labels.js';
import { LinksView } from '../linksView.js';
import { readPalette } from '../palette.js';
import type { Shown, Stage } from '../side.js';

/** Two regions of twenty; n0 is joined to n1, n2 and, in contradiction, n20; n39 to nothing. */
const nodes = Array.from({ length: 40 }, (_, i) => node(`n${i}`, { regionId: i < 20 ? 'r1' : 'r2', x: (i < 20 ? -0.5 : 0.5) + 0.2 * Math.cos(i), y: 0.2 * Math.sin(i), label: `Memory ${i}`, contradictCount: i === 0 || i === 20 ? 1 : 0 }));
const model = buildModel(payload({ nodes }));
const edge = (a: number, b: number, strength = 0.8, relationship = 'relates_to') => ({ sourceId: `n${a}`, targetId: `n${b}`, strength, relationship });
const chain = Array.from({ length: 36 }, (_, i) => edge(i + 2, i + 3, 0.6));
const links = buildLinks([edge(0, 1, 0.9), edge(0, 2, 0.7), edge(0, 20, 0.5, 'contradicts'), ...chain], model);
const ground = buildGround(model);

const meaning: LensState = { lens: 'meaning', cutDays: 30, now: NOW, hits: null, regionId: null };
const shown = (more: Partial<Shown> = {}, lens: Partial<LensState> = {}, asked: Partial<Shown['asked']> = {}): Shown => ({
  asked: { model, lens: { ...meaning, ...lens }, threshold: 0.05, selected: -1, hits: [], weak: new Set(), answer: false, ...asked },
  focus: -1, hover: -1, nameOf: (id) => (id === 'r1' ? 'Sync' : 'Release'), titleOf: (i) => nodes[i]!.label, faults: null, arrivals: new Map(), links, road: null, overRoad: null, way: null, still: true, phone: false, ...more,
});

let view: LinksView;
beforeEach(() => {
  // jsdom draws no text: the labels' widths are then worked out from their length.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  view = new LinksView(links, model, ground, readPalette());
});
afterEach(() => view.dispose());

const tones = (s: Shown) => {
  const { up, sink } = view.pose(s);
  return { sink, up: [...up].map(([i, peg]) => `${i}:${peg.tone}`).sort() };
};

describe('the links of a map', () => {
  it('leave every peg over its own place but those linked to nothing, which stand on the tray', () => {
    expect([...view.leaping]).toEqual([39]);
    expect(view.xs[5]).toBeCloseTo(ground.xs[5]!);
    expect(view.xs[39]).not.toBeCloseTo(ground.xs[39]!);
    expect(view.rest(0)).toBeGreaterThan(view.rest(1));
  });

  it('show the contradictions in red while nothing is asked, and under the Faults lens', () => {
    expect(tones(shown())).toEqual({ sink: false, up: ['0:fault', '20:fault'] });
    expect(tones(shown({}, { lens: 'faults' })).up).toEqual(['0:fault', '20:fault']);
    expect(tones(shown({}, { lens: 'new', regionId: 'r2' })).up).not.toContain('0:fault');
  });

  it('raise the net of an open memory: its own links, then one step further', () => {
    const { sink, up } = tones(shown({}, {}, { selected: 0 }));
    expect(sink).toBe(true);
    expect(up).toEqual(['0:asked', '19:lit', '1:asked', '20:fault', '21:lit', '2:asked', '3:lit']);
    const pose = view.pose(shown({}, {}, { selected: 0 }));
    expect(pose.up.get(0)!.height).toBeGreaterThan(pose.up.get(1)!.height);
    expect(pose.up.get(1)!.height).toBeGreaterThan(pose.up.get(3)!.height);
  });

  it('raise a way with its ends tallest, and a road by the memories at both ends', () => {
    const way = view.pose(shown({ way: [1, 0, 2] }));
    expect([...way.up.keys()]).toEqual([1, 0, 2]);
    expect(way.up.get(1)!.height).toBeGreaterThan(way.up.get(0)!.height);
    expect(tones(shown({ road: 'r1 r2' })).up).toEqual(['0:lit', '19:lit', '20:lit']);
  });

  it('let the net grow and then rest, at once where nothing should move', () => {
    const heights = new Float32Array(nodes.length);
    const open = shown({}, {}, { selected: 0 });
    view.settle(open, heights, 1000, false);
    expect(view.tick(1010)).toBe(true);
    view.tick(9000);
    expect(view.tick(9001)).toBe(false);
    view.settle(shown(), heights, 9100, true);
    expect(view.tick(9101)).toBe(false);
  });

  it('name the regions with their links to others, the road pointed at, the ends of a way and its steps', () => {
    const camera = new ReliefCamera();
    Object.assign(camera, { width: 1400, height: 900, area: { left: 0, top: 0, right: 1400, bottom: 900 }, side: 1 });
    camera.setHomes(view.home.points, view.home, ground.half, 30);
    view.travel(1);
    const named = (s: Shown) => {
      const placer = new Placer();
      placer.begin(camera.area, []);
      const head = (i: number) => camera.project(view.xs[i]!, 1, view.zs[i]!);
      const name = (kind: Label['kind'], i: number, limit: number, slots: Label['slots'] = [[0, 12]]): Label => ({ key: `${kind}${i}`, kind, text: s.titleOf(i), width: Math.min(limit, 80), at: head(i), slots, index: i });
      const stage: Stage = { camera, placer, palette: readPalette(), ground, model, overRegion: null, area: camera.area, head, foot: head, name };
      view.settle(s, new Float32Array(nodes.length), 0, true);
      view.label(stage, s);
      return placer.placed.map(({ label }) => [label.rank, label.text, label.count].filter((v) => v !== undefined && v !== '').join(' '));
    };
    expect(named(shown())).toEqual(['Not linked to anything 1', 'Sync 2', 'Release 2']);
    expect(named(shown({ overRoad: 'r1 r2' }))[0]).toBe('Sync and Release 2 links');
    expect(named(shown({ way: [1, 0, 2] }))).toEqual(['1 Memory 1', '3 Memory 2', '2']);
    expect(named(shown({}, {}, { selected: 0 }))[0]).toBe('Memory 0');
  });

  it('find the road under the pointer, and look at what is chosen', () => {
    const camera = new ReliefCamera();
    Object.assign(camera, { width: 1400, height: 900, area: { left: 0, top: 0, right: 1400, bottom: 900 }, side: 1 });
    camera.setHomes(view.home.points, view.home, ground.half, 30);
    camera.aim();
    let found: string | null = null;
    for (let x = 0; x < 1400 && !found; x += 6) found = view.roadAt(camera, x, 420);
    expect(found).toBe('r1 r2');
    expect(view.roadAt(camera, -500, -500)).toBeNull();
    expect(view.look(camera, shown())).toBeNull();
    for (const s of [shown({ way: [1, 0, 2] }), shown({}, {}, { selected: 0 })]) {
      const look = view.look(camera, s)!;
      for (const [x, y] of camera.seenFrom(look, [0, 1, 2].map((i) => [view.xs[i]!, 0.1, view.zs[i]!]))) {
        expect(x > 0 && x < 1400 && y > 0 && y < 900).toBe(true);
      }
    }
    // A road is not looked at from nearer than its two ends need.
    expect(view.look(camera, shown({ road: 'r1 r2' }))!.distance).toBe(24);
  });
});
