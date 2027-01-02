import { describe, expect, it } from 'vitest';
import { buildLinks } from '../../lib/links.js';
import { buildModel } from '../../lib/model.js';
import { node, payload } from '../../__tests__/payload.js';
import { buildGround, stepsAt } from '../ground.js';
import { RING_HEIGHT, alongCord, layOutLinks } from '../linkLayout.js';

/** Four regions in the corners, every one joined to every other, and ten memories joined to nothing. */
const nodes = Array.from({ length: 210 }, (_, i) => {
  const r = i % 4;
  return node(`n${i}`, { regionId: `r${r}`, x: (r % 2 ? 0.6 : -0.6) + 0.1 * Math.cos(i), y: (r > 1 ? 0.6 : -0.6) + 0.1 * Math.sin(i * 1.7) });
});
const model = buildModel(payload({ nodes }));
const edges = Array.from({ length: 400 }, (_, i) => ({ sourceId: `n${i % 200}`, targetId: `n${(i * 7 + 1) % 200}`, relationship: 'relates_to', strength: 0.5 + (i % 50) / 100 }));
const ground = buildGround(model);
const links = buildLinks(edges, model);
const layout = layOutLinks(links, model.nodes, ground);

describe('where the links run', () => {
  it('gives each region with roads a ring that holds all its cords, none on another', () => {
    expect(layout.hubs).toHaveLength(4);
    for (const hub of layout.hubs) {
      const ends = hub.cords.map((cord) => (cord.road.a === hub.region ? cord.a : cord.b));
      for (const end of ends) expect(Math.hypot(end[0] - hub.x, end[1] - hub.z)).toBeCloseTo(hub.radius);
      ends.forEach((p, i) => ends.slice(0, i).forEach((q, j) => {
        expect(Math.hypot(p[0] - q[0], p[1] - q[1])).toBeGreaterThan((hub.cords[i]!.radius + hub.cords[j]!.radius) * 0.9);
      }));
    }
  });

  it('draws a busier road thicker, from ring to ring and up between them', () => {
    const [first] = layout.cords;
    const last = layout.cords[layout.cords.length - 1]!;
    expect(first!.radius).toBeGreaterThanOrEqual(last.radius);
    expect(alongCord(first!, 0)).toEqual([first!.a[0], RING_HEIGHT, first!.a[1]]);
    expect(alongCord(first!, 0.5)[1]).toBeCloseTo(RING_HEIGHT + first!.rise);
  });

  it('puts what is joined to nothing on a tray beside the ground, each in its own place', () => {
    const { tray } = layout;
    expect([...tray!.seats.keys()].sort((a, b) => a - b)).toEqual(links.lone);
    expect(new Set([...tray!.seats.values()].map((p) => p.map((v) => v.toFixed(3)).join())).size).toBe(links.lone.length);
    expect(stepsAt(ground, tray!.x, tray!.z)).toBeLessThan(2);
  });

  it('keeps a store without links where it is', () => {
    const none = layOutLinks(buildLinks([], model), model.nodes, ground);
    expect(none).toMatchObject({ cords: [], hubs: [], tray: null });
  });

  it('never makes a cord thicker than the thickest, however many links it stands for', () => {
    const many = Array.from({ length: 2000 }, (_, i) => ({ sourceId: `n${(i % 50) * 4}`, targetId: `n${Math.floor(i / 50) * 4 + 1}`, relationship: 'relates_to', strength: 0.6 }));
    const wide = layOutLinks(buildLinks(many, model), model.nodes, ground);
    expect(wide.cords[0]!.road.links).toHaveLength(2000);
    expect(wide.cords[0]!.threads).toBe(94);
  });
});
