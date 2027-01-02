import { describe, expect, it } from 'vitest';
import { buildLinks, nearness, oneFurther, wayBetween } from '../lib/links.js';
import { buildModel } from '../lib/model.js';
import { node, payload } from './payload.js';

const model = buildModel(payload({ nodes: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => node(id, { regionId: 'abc'.includes(id) ? 'r1' : 'r2' })) }));
const edge = (sourceId: string, targetId: string, strength = 0.8, relationship = 'relates_to') => ({ sourceId, targetId, strength, relationship });
const at = (id: string) => model.at.get(id)!;
const ids = (way: number[] | null) => way?.map((i) => model.nodes[i]!.id).join('');

describe('links of a map', () => {
  const built = buildLinks([edge('a', 'b', 0.6), edge('b', 'a', 0.9), edge('b', 'c', 0.7), edge('c', 'd', 0.8), edge('b', 'd', 0.5, 'contradicts'), edge('a', 'gone'), edge('d', 'd')], model);

  it('count a pair once, leave out what is not on the map, and put contradictions first', () => {
    expect(built.links.map((l) => [model.nodes[l.a]!.id + model.nodes[l.b]!.id, l.strength, l.clash])).toEqual([
      ['bd', 0.5, true], ['ab', 0.9, false], ['cd', 0.8, false], ['bc', 0.7, false],
    ]);
    expect(built.bonds[at('b')]!.map((b) => model.nodes[b.to]!.id)).toEqual(['d', 'a', 'c']);
    expect(built.lone).toEqual([at('e'), at('f')]);
  });

  it('make one road of all links between two regions', () => {
    expect(built.roads).toEqual([{ key: 'r1 r2', a: 'r1', b: 'r2', links: [0, 2] }]);
  });

  it('say what is one step further, over the strongest link', () => {
    expect([...oneFurther(built, at('a'))].map(([i, { over }]) => [model.nodes[i]!.id, model.nodes[over]!.id])).toEqual([['d', 'b'], ['c', 'b']]);
    expect(oneFurther(built, at('e')).size).toBe(0);
  });

  it('find the way with the fewest steps, and of equal ones the closest', () => {
    expect(ids(wayBetween(built, at('a'), at('d')))).toBe('abd');
    const two = buildLinks([edge('a', 'b', 0.5), edge('b', 'd', 0.5), edge('a', 'c', 0.9), edge('c', 'd', 0.9), edge('d', 'e')], model);
    expect(ids(wayBetween(two, at('a'), at('e')))).toBe('acde');
    expect(wayBetween(two, at('a'), at('f'))).toBeNull();
    expect(ids(wayBetween(two, at('a'), at('a')))).toBe('a');
  });

  it('are told in words', () => {
    expect([0.95, 0.85, 0.75, 0.5].map((strength) => nearness({ a: 0, b: 1, strength, clash: false }))).toEqual(['Almost the same', 'Very close', 'Close', 'Something in common']);
    expect(nearness({ a: 0, b: 1, strength: 1, clash: true })).toBe('In contradiction');
  });
});
