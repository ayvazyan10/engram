import { describe, expect, it } from 'vitest';
import { AROUND, LabelElements, Placer, awayFrom, type Label } from '../labels.js';

const area = { left: 0, top: 0, right: 600, bottom: 400 };
const label = (key: string, at: [number, number], more: Partial<Label> = {}): Label => ({ key, kind: 'region', text: key, width: 100, at, slots: AROUND, ...more });

describe('names on the relief', () => {
  it('never lie on one another, and the later one gives way', () => {
    const placer = new Placer();
    placer.begin(area, []);
    for (let i = 0; i < 12; i++) placer.put(label(`n${i}`, [300 + i, 200 + i]));
    const boxes = placer.placed.map((p) => p.box);
    expect(boxes.length).toBeGreaterThan(3);
    boxes.forEach((a, i) => boxes.slice(0, i).forEach((b) => expect(a[0] >= b[2] || a[2] <= b[0] || a[1] >= b[3] || a[3] <= b[1]).toBe(true)));
    expect(placer.placed[0]!.label.key).toBe('n0');
  });

  it('stay inside the free area and off what stands there', () => {
    const placer = new Placer();
    placer.begin(area, [[0, 0, 600, 180]]);
    expect(placer.put(label('hidden', [-5, 100]))).toBe(false);
    expect(placer.put(label('low', [300, 210]))).toBe(true);
    expect(placer.placed[0]!.box[1]).toBeGreaterThan(180);
    placer.begin(area, [[0, 0, 600, 400]]);
    expect(placer.put(label('none', [300, 200]))).toBe(false);
    expect(placer.put(label('open', [300, 200], { must: true }))).toBe(true);
  });

  it('keep the place they had while it is free', () => {
    const placer = new Placer();
    placer.begin(area, []);
    placer.put(label('a', [300, 200]));
    placer.put(label('b', [300, 200]));
    const b = placer.placed[1]!.box;
    placer.begin(area, []);
    placer.put(label('b', [300, 200]));
    expect(placer.placed[0]!.box).toEqual(b);
  });

  it('take the free place that covers least', () => {
    const placer = new Placer();
    placer.begin(area, []);
    placer.put(label('a', [300, 200], { cost: (box) => (box[0] < 300 ? 500 : 0) }));
    expect(placer.placed[0]!.box[0]).toBeGreaterThanOrEqual(300);
  });

  it('open away from their neighbours', () => {
    const [first] = awayFrom([[300, 200], [340, 200]], 0, 40);
    expect(first![0]).toBeLessThan(0);
  });

  it('are buttons that hold their text as text, and go when they are not placed', () => {
    const host = document.createElement('div');
    const elements = new LabelElements(host);
    const placer = new Placer();
    placer.begin(area, []);
    placer.put(label('r', [300, 200], { text: '<img src=x onerror=1>', count: '12', region: 'r1', pressed: true }));
    elements.draw(placer.placed);
    const button = host.querySelector('button')!;
    expect(button).toHaveTextContent('<img src=x onerror=1>12');
    expect(host.querySelector('img')).toBeNull();
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(elements.shown.get(button)!.region).toBe('r1');
    elements.draw([]);
    expect(host.children).toHaveLength(0);
  });
});
