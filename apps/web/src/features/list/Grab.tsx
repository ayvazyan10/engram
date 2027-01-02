import { useRef, type PointerEvent, type RefObject } from 'react';
import { create } from 'zustand';
import { PHONE_QUERY } from '../../shell/frame.js';
import { useMediaQuery } from '../../hooks/useMediaQuery.js';
import './list.css';

/** Phone: a sheet rests at one of three heights (share of the space under the field). */
const SNAPS = [0.3, 0.46, 1] as const;

/** One height for the list, the open memory and the answer: they take each
 *  other's place, and the map above keeps the same room. */
export const useSnap = create<{ snap: number }>(() => ({ snap: 1 }));

/** The handle on top of a phone's bottom sheet: drag it, or tap it to step through the heights. */
export default function Grab({ sheet, label }: { sheet: RefObject<HTMLElement | null>; label: string }) {
  const phone = useMediaQuery(PHONE_QUERY);
  const drag = useRef<{ y: number; h: number; moved: boolean } | null>(null);
  /** A drag ends in a click too; that click must not also step the height. */
  const dragged = useRef(false);

  const onDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (!sheet.current) return;
    drag.current = { y: event.clientY, h: sheet.current.offsetHeight, moved: false };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    sheet.current.dataset.dragging = 'true';
  };
  const onMove = (event: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!sheet.current || !d) return;
    const dy = event.clientY - d.y;
    if (Math.abs(dy) > 4) d.moved = true;
    sheet.current.style.height = `${Math.max(120, d.h - dy)}px`;
  };
  const onUp = () => {
    const el = sheet.current;
    const d = drag.current;
    drag.current = null;
    if (!el || !d) return;
    dragged.current = d.moved;
    delete el.dataset.dragging;
    if (d.moved) {
      const share = el.offsetHeight / (el.parentElement?.clientHeight || 1);
      const away = SNAPS.map((s) => Math.abs(s - share));
      useSnap.setState({ snap: away.indexOf(Math.min(...away)) });
    }
    el.style.height = '';
  };

  if (!phone) return null;
  return (
    <button
      type="button"
      className="mp-grab"
      aria-label={label}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onClick={() => {
        if (!dragged.current) useSnap.setState((s) => ({ snap: (s.snap + 1) % SNAPS.length }));
        dragged.current = false;
      }}
    >
      <i />
    </button>
  );
}
