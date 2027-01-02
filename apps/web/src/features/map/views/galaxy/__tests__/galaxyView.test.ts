import type { WebGLRenderer } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LensState } from '../../../lenses.js';
import { buildLinks } from '../../../lib/links.js';
import { buildModel } from '../../../lib/model.js';
import { NOW, node, payload, region } from '../../../__tests__/payload.js';
import { ReliefCamera } from '../../../relief/camera.js';
import { buildGround } from '../../../relief/ground.js';
import { Placer, type Label } from '../../../relief/labels.js';
import { readPalette } from '../../../relief/palette.js';
import type { Shown, Stage } from '../../../relief/side.js';
import { GalaxyView } from '../galaxyView.js';

/** Two regions of a hundred, each a chain. n0 is joined to n1, n2 and, in contradiction, n100; n199 to nothing. */
const nodes = Array.from({ length: 200 }, (_, i) =>
  node(`n${i}`, { regionId: i < 100 ? 'r1' : 'r2', x: (i < 100 ? -0.5 : 0.5) + 0.2 * Math.cos(i), y: 0.2 * Math.sin(i), label: `Memory ${i}`, contradictCount: i === 0 || i === 100 ? 1 : 0, createdAt: new Date(NOW - (200 - i) * 3_600_000).toISOString() })
);
const model = buildModel(payload({ nodes, regions: [region('r1', { count: 100, newThisWeek: 60 }), region('r2', { count: 100, newThisWeek: 7 })] }));
const edge = (a: number, b: number, strength = 0.6, relationship = 'relates_to') => ({ sourceId: `n${a}`, targetId: `n${b}`, strength, relationship });
const links = buildLinks([edge(0, 1, 0.9), edge(0, 2, 0.8), edge(0, 100, 0.5, 'contradicts'), ...Array.from({ length: 196 }, (_, i) => edge(i + 2, i + 3)).filter((e) => e.targetId !== 'n100')], model);
const ground = buildGround(model);

const meaning: LensState = { lens: 'meaning', cutDays: 30, now: NOW, hits: null, regionId: null };
const shown = (more: Partial<Shown> = {}, lens: Partial<LensState> = {}, asked: Partial<Shown['asked']> = {}): Shown => ({
  asked: { model, lens: { ...meaning, ...lens }, threshold: 0.05, selected: -1, hits: [], weak: new Set(), answer: false, ...asked },
  focus: -1, hover: -1, nameOf: (id) => (id === 'r1' ? 'Sync' : 'Release'), titleOf: (i) => nodes[i]!.label, faults: null, arrivals: new Map(), links, road: null, overRoad: null, way: null, still: true, phone: false, ...more,
});
const answer = (ids: number[], weak: number[] = []) => shown({}, { hits: new Set(ids.map((i) => `n${i}`)) }, { hits: ids, weak: new Set(weak), answer: true });

let view: GalaxyView;
beforeEach(() => {
  // jsdom draws no text: the labels' widths are then worked out from their length.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  view = new GalaxyView(links, model, ground, NOW, false, { extensions: { has: () => true } } as unknown as WebGLRenderer);
});
afterEach(() => view.dispose());

const tones = (s: Shown) => {
  const { up, sink } = view.pose(s);
  return { sink, up: [...up].map(([i, peg]) => `${i}:${peg.tone}`).sort() };
};
function eye() {
  const camera = new ReliefCamera();
  Object.assign(camera, { width: 1400, height: 900, area: { left: 0, top: 0, right: 1400, bottom: 900 }, side: 1 });
  camera.setHomes(view.home.points, view.home, ground.half, 30);
  camera.aim();
  return camera;
}

describe('the galaxy of a map', () => {
  it('leads every peg from its place on the relief to its star, where nothing is left of it', () => {
    for (const i of [0, 57, 199]) {
      const [x, y, z, peg] = view.path(i, 0, 0.7);
      expect([x, y, z, peg]).toEqual([expect.closeTo(ground.xs[i]!, 4), expect.closeTo(0.7, 4), expect.closeTo(ground.zs[i]!, 4), 1]);
      const end = view.path(i, 1, 0.7);
      expect(end).toEqual([expect.closeTo(view.xs[i]!, 3), expect.closeTo(view.ys[i]!, 4), expect.closeTo(view.zs[i]!, 3), 0]);
    }
  });

  it('shows the contradictions in red while nothing is asked, and under the Faults lens', () => {
    expect(tones(shown())).toEqual({ sink: false, up: ['0:fault', '100:fault'] });
    expect(tones(shown({}, { lens: 'faults' }))).toEqual({ sink: true, up: ['0:fault', '100:fault'] });
    expect(tones(shown({}, { regionId: 'r2' })).up).not.toContain('0:fault');
  });

  it('runs from an open memory over its own links, and then further', () => {
    const { sink, up } = tones(shown({}, {}, { selected: 0 }));
    expect(sink).toBe(true);
    expect(up).toEqual(['0:asked', '100:fault', '101:lit', '102:lit', '1:asked', '2:asked', '3:lit', '4:lit'].sort());
  });

  it('lights a way, an answer with what led to it, a search, a region and what a lens names', () => {
    expect([...view.pose(shown({ way: [1, 0, 2] })).up.keys()]).toEqual([1, 0, 2]);
    // n1 and n4 hang together over n0, n2 and n3, which were not given.
    expect(tones(answer([4, 1, 150], [150])).up).toEqual(['0:lit', '150:lit', '1:asked', '2:lit', '3:lit', '4:asked']);
    expect(tones(shown({}, { hits: new Set(['n7', 'n9']) }, { hits: [7, 9], weak: new Set([9]) })).up).toEqual(['7:asked', '9:lit']);
    expect(tones(shown({}, { regionId: 'r2' })).up).toHaveLength(100);
    expect(tones(shown({}, { lens: 'new' })).up.length).toBeLessThan(200);
  });

  it('comes to rest when the lights have arrived, at once where nothing should move', () => {
    const heights = new Float32Array(nodes.length);
    const settle = (s: Shown, now: number, still: boolean) => {
      view.pose(s);
      view.settle(s, heights, now, still);
    };
    const now = performance.now();
    settle(shown({}, {}, { selected: 0 }), now, false);
    expect(view.tick(now + 1500)).toBe(true);
    view.tick(now + 9000);
    expect(view.tick(now + 9001)).toBe(false);
  });

  it('names the regions, both ends of a contradiction once, the ends of a way, and what is lit', () => {
    const camera = eye();
    const named = (s: Shown) => {
      const placer = new Placer();
      placer.begin(camera.area, []);
      const head = (i: number) => camera.project(view.xs[i]!, view.ys[i]!, view.zs[i]!);
      const name = (kind: Label['kind'], i: number, limit: number, slots: Label['slots'] = [[0, 12]]): Label => ({ key: `${kind}${i}`, kind, text: s.titleOf(i), width: Math.min(limit, 80), at: head(i), slots, index: i });
      const stage: Stage = { camera, placer, palette: readPalette(), ground, model, overRegion: null, area: camera.area, head, foot: head, name };
      view.pose(s);
      view.label(stage, s);
      return placer.placed.map(({ label }) => [label.rank, label.text, label.count].filter((v) => v !== undefined && v !== '').join(' '));
    };
    const rest = named(shown());
    expect(rest).toContain('Memory 0');
    expect(rest).not.toContain('Memory 100');
    expect(rest).toEqual(expect.arrayContaining(['Sync 100', 'Release 100', 'Today', 'Not linked to anything 1']));
    expect(named(shown({}, { lens: 'new' }))).toContain('Release +7');
    expect(named(shown({ way: [1, 0, 2] }))).toEqual(['1 Memory 1', '3 Memory 2', '2']);
    expect(named(shown({}, {}, { selected: 0 }))[0]).toBe('Memory 0');
  });

  it('looks at what is chosen without losing the galaxy, and stays where nothing is', () => {
    const camera = eye();
    expect(view.look(camera, shown())).toBeNull();
    for (const s of [shown({ way: [1, 0, 2] }), shown({}, {}, { selected: 0 }), answer([4, 1]), shown({}, { regionId: 'r1' })]) {
      view.pose(s);
      const look = view.look(camera, s)!;
      expect(look.distance).toBeGreaterThanOrEqual(camera.homeDistance * 0.5 - 1e-6);
      expect(look.distance).toBeLessThanOrEqual(camera.homeDistance * 1.15 + 1e-6);
      for (const [x, y] of camera.seenFrom(look, [1, 2].map((i) => [view.xs[i]!, view.ys[i]!, view.zs[i]!]))) expect(x > 0 && x < 1400 && y > 0 && y < 900).toBe(true);
    }
  });
});
