import { lazy, Suspense, type ReactNode } from 'react';
import { sideOf } from '../../shell/switch/sides.js';
import { useRouteStore } from '../../shell/routeStore.js';
import { useMemoryStore } from '../../store/memoryStore.js';
import { useMapStore } from './mapStore.js';

const LinksPanel = lazy(() => import('./LinksPanel.js'));

/**
 * The right column. While the Links view is open it tells of the roads between
 * regions, of one road, or of the way between two memories. With a search, a
 * region or a lens the usual column (`children`) has the answer, and it stands
 * here in every other view too. It stays in its place under what the links
 * say: the frame measures it, and it keeps how far it was scrolled.
 */
export default function LinksColumn({ children }: { children: ReactNode }) {
  const onLinks = useRouteStore((s) => sideOf(s.route)) === 'links';
  const searching = useMemoryStore((s) => s.searchQuery !== '');
  const empty = useMapStore((s) => !s.model || s.model.nodes.length === 0);
  const regionId = useMapStore((s) => s.regionId);
  const lens = useMapStore((s) => s.lens);
  const told = onLinks && !empty && !searching && !regionId && (lens === 'meaning' || lens === 'faults');
  return (
    <>
      {children}
      {told && (
        <Suspense fallback={null}>
          <LinksPanel />
        </Suspense>
      )}
    </>
  );
}
