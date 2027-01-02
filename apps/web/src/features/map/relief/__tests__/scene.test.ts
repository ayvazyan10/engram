import { beforeEach, expect, it, vi } from 'vitest';
import type { WebGLRenderer } from 'three';
import { ReliefScene } from '../scene.js';

/** jsdom has no graphics card: a stand-in takes what the scene asks of it. Nothing is drawn here. */
const card = vi.hoisted(() => ({ name: 'A card', compile: vi.fn(), compileAsync: vi.fn() }));
vi.mock('three', async (original) => ({
  ...(await original<typeof import('three')>()),
  WebGLRenderer: function (this: WebGLRenderer) {
    Object.assign(this, card, {
      domElement: document.createElement('canvas'),
      shadowMap: {},
      setPixelRatio: vi.fn(),
      dispose: vi.fn(),
      forceContextLoss: vi.fn(),
      getContext: () => ({ getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 1 }), getParameter: () => card.name }),
    });
  },
}));

const onRegion = vi.fn();
const onPick = vi.fn();
function make() {
  const host = document.createElement('div');
  host.innerHTML = '<svg></svg><div class="rl-labels"><button>Billing</button></div>';
  const canPoint = { setPointerCapture: vi.fn() };
  const scene = ReliefScene.create(host, { onHover: vi.fn(), onPick, onRegion, onRoad: vi.fn(), onRoadHover: vi.fn(), onReady: vi.fn(), onLost: vi.fn() })!;
  const label = host.querySelector('button')!;
  for (const el of [label, host.querySelector('canvas')!]) Object.assign(el, canPoint);
  scene['labels'].shown.set(label, { region: 'r1' } as never);
  return { scene, label };
}
/** What the scene does once its picture has come to rest. */
function rest(scene: ReliefScene) {
  const makeSide = vi.fn();
  Object.assign(scene, { shown: { links: {} }, raise: vi.fn(), makeSide });
  scene['prepare']();
  vi.advanceTimersByTime(3000);
  return makeSide;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  card.name = 'A card';
  return () => void vi.useRealTimers();
});

it('makes the other sides ahead, and asks the card for their programs without waiting for an answer that a scene taken away cannot give', () => {
  expect(rest(make().scene)).toHaveBeenCalledTimes(2);
  expect(card.compile).toHaveBeenCalledTimes(1);
  expect(card.compileAsync).not.toHaveBeenCalled();
});

it('makes nothing ahead without a graphics card: the page would stand still for it', () => {
  card.name = 'Google SwiftShader';
  expect(rest(make().scene)).not.toHaveBeenCalled();
  expect(card.compile).not.toHaveBeenCalled();
});

it('answers the wheel and a drag over a name as beside it, and a click on the name alone', () => {
  const { scene, label } = make();
  const glide = vi.spyOn(scene.camera, 'glideTo');
  const pan = vi.spyOn(scene.camera, 'pan');
  label.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 }));
  expect(glide).toHaveBeenCalledTimes(1);

  const point = (type: string, x: number) => label.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX: x }), { pointerId: 1 }));
  point('pointerdown', 10);
  point('pointerup', 10);
  label.click();
  expect(onRegion).toHaveBeenCalledWith('r1');
  expect(onPick).not.toHaveBeenCalled();
  expect(pan).not.toHaveBeenCalled();
  point('pointerdown', 10);
  point('pointermove', 60);
  point('pointerup', 60);
  expect(pan).toHaveBeenCalledWith(50, 0);
  expect(onPick).not.toHaveBeenCalled();
});
