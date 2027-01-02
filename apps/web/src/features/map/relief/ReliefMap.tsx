import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import type { MapCanvasHandle } from '../MapCanvas.js';
import type { Direction } from '../lib/hitTest.js';
import type { Rect } from '../lib/project.js';
import { useSwitch } from '../../../shell/switch/switchStore.js';
import { placeOf } from '../../../shell/switch/sides.js';
import { ReliefScene, type SceneEvents } from './scene.js';
import type { Shown } from './side.js';
import type { Box } from './labels.js';
import './relief.css';

/** The flat map's camera calls, and what only a relief can do. */
export interface ReliefHandle extends MapCanvasHandle {
  turn: () => void;
  fromAbove: (on: boolean) => void;
  /** The next memory in a direction of the screen, or -1. */
  step: (from: number, direction: Direction, shown: (i: number) => boolean) => number;
  /** The memory nearest the middle of the free part of the window. */
  middle: (shown: (i: number) => boolean) => number;
}

interface Props extends Omit<SceneEvents, 'onLost'> {
  shown: Shown;
  area: Rect;
  /** No 3D here: the browser has none, or the graphics card was lost. */
  onLost: () => void;
  ref?: Ref<ReliefHandle>;
}

/** The lines over the picture, in the order they are drawn. */
const LINES = ['region-open', 'region-over', 'region', 'faults', 'near', 'leader', 'leader-asked', 'leader-fault', 'dots', 'arrived', 'pulse', 'hover', 'focus', 'open'];

/** The relief in React's hands. Fetched on its own, because it brings three.js. */
export default function ReliefMap({ shown, area, ref, ...events }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<ReliefScene | null>(null);
  const live = useRef(events);
  live.current = events;

  useEffect(() => {
    const made = ReliefScene.create(host.current!, {
      onHover: (...args) => live.current.onHover(...args),
      onPick: (index) => live.current.onPick(index),
      onRegion: (id) => live.current.onRegion(id),
      onRoad: (key) => live.current.onRoad(key),
      onRoadHover: (key) => live.current.onRoadHover(key),
      onReady: () => live.current.onReady(),
      onLost: () => live.current.onLost(),
    });
    if (!made) {
      live.current.onLost();
      return;
    }
    scene.current = made;
    const travel = ({ p }: { p: number }) => made.travel(p - placeOf('relief'));
    travel(useSwitch.getState());
    const unsubscribe = useSwitch.subscribe(travel);
    const recolour = () => made.recolour();
    const observer = new MutationObserver(recolour);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const scheme = window.matchMedia('(prefers-color-scheme: dark)');
    scheme.addEventListener('change', recolour);
    return () => {
      unsubscribe();
      observer.disconnect();
      scheme.removeEventListener('change', recolour);
      scene.current = null;
      made.dispose();
    };
  }, []);

  const { asked, way } = shown;
  /** The legend says something else for each of these, and takes another place. */
  const legend = `${asked.lens.lens} ${asked.selected >= 0} ${way !== null} ${asked.hits.length > 0}`;
  useEffect(() => {
    const el = host.current!;
    const place = () => {
      // Taken out of the page it is measured once more before the observer goes.
      const view = el.closest('.mp-view');
      if (!view) return;
      const root = el.getBoundingClientRect();
      const floats = view.querySelectorAll('.mp-tools > *, .mp-zoom, .mp-legend');
      const blocks = [...floats].map((f) => f.getBoundingClientRect()).filter((b) => b.width > 0)
        .map((b): Box => [b.left - root.left, b.top - root.top, b.right - root.left, b.bottom - root.top]);
      scene.current?.resize(area, blocks);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    // Unfolded it covers more; a toggle does not bubble.
    const view = el.closest('.mp-view')!;
    view.addEventListener('toggle', place, true);
    return () => {
      observer.disconnect();
      view.removeEventListener('toggle', place, true);
    };
  }, [area, legend]);

  useEffect(() => scene.current?.show(shown), [shown]);

  useImperativeHandle(ref, () => ({
    zoomBy: (factor) => scene.current?.zoomBy(factor),
    fit: () => scene.current?.fit(),
    reveal: (index, minZoom) => scene.current?.reveal(index, minZoom),
    showRegion: (id) => scene.current?.showRegion(id),
    turn: () => scene.current?.turn(),
    fromAbove: (on) => scene.current?.fromAbove(on),
    step: (...args) => scene.current?.step(...args) ?? -1,
    middle: (shownNow) => scene.current?.middle(shownNow) ?? -1,
  }), []);

  return (
    <div ref={host} className="rl">
      <svg aria-hidden="true" focusable="false">
        {LINES.map((line) => <path key={line} data-line={line} />)}
      </svg>
      <div className="rl-labels" />
    </div>
  );
}
