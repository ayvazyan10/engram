import { describe, expect, it } from 'vitest';
import type { LensState } from '../../lenses.js';
import { buildModel } from '../../lib/model.js';
import { NOW, node, payload } from '../../__tests__/payload.js';
import { GONE, reliefPose, restHeight, type Asked } from '../pose.js';

const model = buildModel(payload());
const meaning: LensState = { lens: 'meaning', cutDays: 30, now: NOW, hits: null, regionId: null };
const ask = (lens: Partial<LensState> = {}, more: Partial<Asked> = {}) =>
  reliefPose({ model, lens: { ...meaning, ...lens }, threshold: 0.05, selected: -1, hits: [], weak: new Set(), answer: false, ...more });
const tones = (pose: ReturnType<typeof ask>) => [...pose.up].map(([i, peg]) => `${model.nodes[i]!.id}:${peg.tone}`).sort();

describe('what rises on the relief', () => {
  it('leaves the store at rest but for its contradictions', () => {
    const pose = ask();
    expect(pose).toMatchObject({ sink: false, land: 1 });
    expect(tones(pose)).toEqual(['c:fault', 'd:fault']);
  });

  it('lights the members of an open region, and what the lens names', () => {
    expect(tones(ask({ regionId: 'r1' }))).toEqual(['a:lit', 'b:lit', 'c:fault']);
    expect(tones(ask({ lens: 'faults' }))).toEqual(['c:fault', 'd:fault']);
    expect(tones(ask({ lens: 'new', regionId: 'r2' }))).toEqual(['d:fault', 'e:lit']);
  });

  it('takes out what the Time lens has cut, and leaves the rest as it was', () => {
    const pose = ask({ lens: 'time', cutDays: 30 });
    expect(tones(pose)).toEqual(['a:rest', 'b:rest', 'd:fault', 'e:rest']);
    expect(pose.up.get(0)!.height).toBe(restHeight(model, 0, 0.05));
  });

  it('raises search results in rank order, weaker ones lower and not in the accent', () => {
    const pose = ask({ hits: new Set(['e', 'a', 'b']) }, { hits: [4, 0, 1], weak: new Set([1]) });
    expect(tones(pose)).toEqual(['a:asked', 'b:lit', 'e:asked']);
    expect(pose.up.get(4)!.height).toBeGreaterThan(pose.up.get(0)!.height);
    expect(pose.up.get(0)!.height).toBeGreaterThan(pose.up.get(1)!.height);
    expect(pose).toMatchObject({ sink: true, land: 0.6 });
  });

  it('raises a search result outside of the open region too: the list and its number on the map name it', () => {
    const pose = ask({ hits: new Set(['e', 'a']), regionId: 'r1' }, { hits: [4, 0] });
    expect(tones(pose)).toEqual(['a:asked', 'e:asked']);
  });

  it('numbers what an answer gives, leaves what it left out low, and lowers the ground under both', () => {
    const pose = ask({ hits: new Set(['e', 'a', 'd']) }, { hits: [4, 0, 3], weak: new Set([3]), answer: true });
    expect(tones(pose)).toEqual(['a:asked', 'd:rest', 'e:asked']);
    expect(pose.up.get(3)!.height).toBeLessThan(0.5);
    expect(pose.land).toBeLessThan(0.5);
  });

  it('lights what was stored on the days picked', () => {
    const day = NOW - 86_400_000;
    expect(tones(ask({ span: { from: day - 3_600_000, to: day + 3_600_000 } }))).toEqual(['a:lit', 'b:lit', 'd:fault', 'e:lit']);
  });

  it('raises the open memory above its nearest ones, and hides what waits to be archived', () => {
    const pose = ask({ hidden: new Set(['b']) }, { selected: 0 });
    expect(pose.up.get(0)).toMatchObject({ tone: 'asked' });
    expect(pose.up.get(0)!.height).toBeGreaterThan(1);
    expect(pose.up.get(1)).toEqual({ height: GONE, tone: 'rest' });
  });

  it('gives an important memory more height, and takes it from one that fades', () => {
    const m = buildModel(payload({ nodes: [node('a', { importance: 1, retention: 1 }), node('b', { importance: 1, retention: 0.05 }), node('c', { importance: 0.2, retention: 1 })] }));
    const [full, fading, slight] = [0, 1, 2].map((i) => restHeight(m, i, 0.05));
    expect(full).toBeGreaterThan(fading! * 3);
    expect(full).toBeGreaterThan(slight! * 10);
  });
});
