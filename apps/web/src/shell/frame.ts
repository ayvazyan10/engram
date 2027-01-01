import { useLayoutEffect, useState, type RefObject } from 'react';
import type { Rect } from '../features/map/lib/project.js';

/** At this width and below the frame is the phone's: no side columns, the switch under the thumb. */
export const PHONE_QUERY = '(max-width: 800px)';
/** The row of tools along the top of the map. */
const TOOLS_ROOM = 48;

/**
 * The part of the window the map can use. The map is drawn over the whole
 * window, and the bar, the columns and the days strip lie on top of it. Read
 * from where the frame really stands, so a list raised by hand counts too.
 */
export function useFreeArea(shell: RefObject<HTMLElement | null>, phone: boolean, slots: string): Rect {
  const [area, setArea] = useState<Rect>({ left: 0, top: 0, right: 0, bottom: 0 });
  useLayoutEffect(() => {
    const root = shell.current!;
    const find = (selector: string) => root.querySelector<HTMLElement>(selector);
    const [top, left, right, list, dock, foot] = ['.fr-top', '.fr-left', '.fr-right', '.fr-right > *', '.fr-dock', '.fr-state'].map(find);
    const measure = () => {
      const dockTop = dock && dock.offsetHeight > 0 ? dock.offsetTop : Infinity;
      const listTop = phone && right && list && list.offsetHeight > 0 ? right.offsetTop + list.offsetTop : Infinity;
      const next = {
        left: phone ? 0 : (left?.offsetWidth ?? 0),
        top: (top?.offsetHeight ?? 0) + TOOLS_ROOM,
        right: root.offsetWidth - (phone ? 0 : (right?.offsetWidth ?? 0)),
        bottom: Math.min(root.offsetHeight - (phone ? 0 : (foot?.offsetHeight ?? 0)), dockTop, listTop),
      };
      // The strip and the map's own buttons stand on the list, wherever the reader left it.
      root.style.setProperty('--list', listTop === Infinity ? '0px' : `${right!.offsetTop + right!.offsetHeight - listTop}px`);
      setArea((prev) => (prev.left === next.left && prev.top === next.top && prev.right === next.right && prev.bottom === next.bottom ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    [root, top, left, right, list, dock].forEach((el) => el && observer.observe(el));
    return () => observer.disconnect();
    // `slots` names what is mounted: a column that comes or goes is measured again.
  }, [shell, phone, slots]);
  return area;
}
