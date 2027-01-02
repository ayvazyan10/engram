import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { buildModel } from '../../lib/model.js';
import { NOW, payload } from '../../__tests__/payload.js';
import ReliefMap from '../ReliefMap.js';
import type { Shown } from '../side.js';

it('says that it cannot draw where the browser has no WebGL, and goes without a trace', () => {
  // jsdom has none, as an old browser or a blocked graphics card has none.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const model = buildModel(payload());
  const shown: Shown = {
    asked: { model, lens: { lens: 'meaning', cutDays: 30, now: NOW, hits: null, regionId: null }, threshold: 0.05, selected: -1, hits: [], weak: new Set(), answer: false },
    focus: -1, hover: -1, nameOf: () => '', titleOf: () => '', faults: null, arrivals: new Map(), links: null, road: null, overRoad: null, way: null, still: true, phone: false,
  };
  const onLost = vi.fn();
  const onReady = vi.fn();
  const { unmount, container } = render(
    <div className="mp-view">
      <ReliefMap shown={shown} area={{ left: 0, top: 0, right: 800, bottom: 600 }} onHover={vi.fn()} onPick={vi.fn()} onRegion={vi.fn()} onRoad={vi.fn()} onRoadHover={vi.fn()} onReady={onReady} onLost={onLost} />
    </div>
  );
  expect(onLost).toHaveBeenCalledTimes(1);
  expect(onReady).not.toHaveBeenCalled();
  expect(container.querySelector('canvas')).toBeNull();
  unmount();
});
