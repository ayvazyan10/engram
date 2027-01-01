import { useCallback, useLayoutEffect, useRef } from 'react';
import { useMediaQuery } from '../../hooks/useMediaQuery.js';
import { PHONE_QUERY } from '../../shell/frame.js';
import MapCanvas, { type MapCanvasProps } from './MapCanvas.js';
import { placeLabels } from './lib/labels.js';
import { regionName } from './lenses.js';
import type { View } from './lib/project.js';

interface Props extends Omit<MapCanvasProps, 'onFrame'> {
  names: Readonly<Record<string, string>>;
  onRegion: (id: string) => void;
  /** After every frame, with the view it was drawn at. */
  onView: (view: View) => void;
}

/** The flat map: its canvas, and the regions' names as buttons where the canvas drew them. */
export default function FlatMap({ names, onRegion, onView, ...canvas }: Props) {
  const { model, area, lens } = canvas;
  const phone = useMediaQuery(PHONE_QUERY);
  const labelEls = useRef(new Map<string, HTMLButtonElement>());
  const labelSize = useRef(new Map<string, [number, number]>());

  // Labels are measured once per name, then only moved.
  useLayoutEffect(() => {
    labelEls.current.forEach((el, id) => labelSize.current.set(id, [el.offsetWidth, el.offsetHeight]));
  }, [model, names, phone]);

  const onFrame = useCallback(
    (view: View) => {
      onView(view);
      const boxes = model.regions.map((r) => {
        const [lx, ly] = model.anchors.get(r.id)!;
        const [w, h] = labelSize.current.get(r.id) ?? [120, 34];
        return { id: r.id, x: lx * view.k + view.x, y: ly * view.k + view.y, w, h };
      });
      const spots = placeLabels(boxes, area);
      labelEls.current.forEach((el, id) => {
        const at = spots.get(id);
        el.style.visibility = at ? '' : 'hidden';
        if (at) el.style.transform = `translate(${Math.round(at.x)}px, ${Math.round(at.y)}px) translate(-50%, -50%)`;
      });
    },
    [model, area, onView]
  );

  return (
    <>
      <MapCanvas {...canvas} onFrame={onFrame} />
      <div className="mp-labels">
        {model.regions.map((r) => (
          <button
            key={r.id}
            ref={(el) => {
              if (el) labelEls.current.set(r.id, el);
              else labelEls.current.delete(r.id);
            }}
            type="button"
            className="mp-lbl"
            data-big={r.count >= model.nodes.length / 8 || undefined}
            aria-pressed={lens.regionId === r.id}
            tabIndex={-1}
            onClick={() => onRegion(r.id)}
          >
            {regionName(r, names)}
            <small>{r.count.toLocaleString('en-US')} memories</small>
          </button>
        ))}
      </div>
    </>
  );
}
