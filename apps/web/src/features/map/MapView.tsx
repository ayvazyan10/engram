import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useMemoryStore } from '../../store/memoryStore.js';
import { useNeuralStore } from '../../store/neuralStore.js';
import { useMediaQuery } from '../../hooks/useMediaQuery.js';
import { formatRelative } from '../../lib/dates.js';
import { keyOf } from '../../lib/keys.js';
import { TYPE_NAME } from '../memory/MemoryRow.js';
import { loadPolicy } from '../memory/MemorySheet.js';
import MapCanvas, { type MapCanvasHandle } from './MapCanvas.js';
import { toHash, useRouteStore } from '../../shell/routeStore.js';
import { LensBar, Legend, ZoomControls } from './MapControls.js';
import { loadFaults, loadMap, useMapStore } from './mapStore.js';
import { describeNode, faultLines, honesty, namesFor, pickable, regionName, type LensState } from './lenses.js';
import { step, type Direction } from './lib/hitTest.js';
import { placeLabels } from './lib/labels.js';
import { toLayoutPoint, type Rect, type View } from './lib/project.js';
import { PHONE_QUERY } from '../../shell/frame.js';
import './map.css';

interface Props {
  /** The part of the window the frame leaves free (shell/frame.ts). The map is
   *  drawn over the whole window and keeps what matters inside this. */
  area: Rect;
}

const VIEWS = [
  { id: 'sky', label: 'Sky', load: () => import('./views/SkyView.js') },
  { id: 'landscape', label: 'Landscape', load: () => import('./views/LandscapeView.js') },
  { id: 'river', label: 'River', load: () => import('./views/RiverView.js') },
  { id: 'pulse', label: 'Pulse', load: () => import('./views/PulseView.js') },
].map((view) => ({ ...view, Component: lazy(view.load) }));

const ARROWS: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
/** The server's default archive threshold, used until its policy arrives. */
const DEFAULT_THRESHOLD = 0.05;

/**
 * The centre of the window: the map of every memory, placed by meaning, and
 * its tools. The list beside it (features/list), the tree and the field share
 * its state through mapStore and memoryStore. Search drops pins; an opened
 * region is flown to; the keyboard walks from memory to memory and a live
 * region says where it is.
 */
export default function MapView({ area }: Props) {
  const route = useRouteStore((s) => s.route);
  const active = VIEWS.find((view) => view.id === route.params.view);
  const isMap = !active;
  const changeView = (id: string) => {
    const params = { ...route.params };
    if (id === 'map') delete params.view;
    else params.view = id;
    useRouteStore.getState().navigate(toHash({ ...route, params }));
  };
  const { status, error, model, payload, lens, cutDays, regionId, focusId, hoverId, names: given, arrivals, faults, faultError, faultsTruncated } = useMapStore();
  const { setLens, setRegion, setFocus, setHover } = useMapStore.getState();
  const { searchQuery, searchScope, searchResults, weakerResults, projectFilter, hiddenIds } = useMemoryStore();
  const selectedId = useNeuralStore((s) => s.selectedNeuronId);
  const selectNeuron = useNeuralStore((s) => s.selectNeuron);
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const phone = useMediaQuery(PHONE_QUERY);
  const [threshold, setThreshold] = useState(DEFAULT_THRESHOLD);
  const [tip, setTip] = useState<{ id: string; at: [number, number] } | null>(null);
  const [said, say] = useState('');
  const [now] = useState(() => Date.now());
  const canvas = useRef<MapCanvasHandle>(null);
  const lastView = useRef<View>({ k: 1, x: 0, y: 0 });
  const labelEls = useRef(new Map<string, HTMLButtonElement>());
  const labelSize = useRef(new Map<string, [number, number]>());

  // The archive threshold sets how faint a fading memory is drawn. Until the
  // policy arrives (or if it cannot), the server's default stands in.
  useEffect(() => {
    loadPolicy()
      .then((p) => setThreshold(p.archiveThreshold))
      .catch(() => setThreshold(DEFAULT_THRESHOLD));
  }, []);

  // The Faults lens loads its lines the first time it opens on this map.
  useEffect(() => {
    if (lens === 'faults' && faults === null && model) void loadFaults();
  }, [lens, faults, model]);

  const scopedSearch = searchQuery && searchScope === projectFilter;
  const hits = useMemo(
    () => (scopedSearch ? new Set([...searchResults, ...weakerResults].map((r) => r.id)) : null),
    [scopedSearch, searchResults, weakerResults]
  );
  const pins = useMemo(() => (hits && model ? [...hits].filter((id) => model.at.has(id)) : []), [hits, model]);
  const weak = useMemo(() => new Set(scopedSearch ? weakerResults.map((r) => r.id) : []), [scopedSearch, weakerResults]);
  const lensState = useMemo<LensState>(
    () => ({ lens, cutDays, now, hits, regionId, hidden: hiddenIds }),
    [lens, cutDays, now, hits, regionId, hiddenIds]
  );
  const lines = useMemo(
    () => (lens === 'faults' && model && faults ? faultLines(faults, model.at, model.nodes, selectedId, regionId) : null),
    [lens, model, faults, selectedId, regionId]
  );
  const names = useMemo(() => namesFor(model?.nodes ?? [], given), [model, given]);
  // Sky, Landscape, River and Pulse show the reader's own names too.
  const named = useMemo(
    () => payload && { ...payload, regions: payload.regions.map((r) => (names[r.id] ? { ...r, name: names[r.id]! } : r)) },
    [payload, names]
  );
  const regionById = useMemo(() => new Map(model?.regions.map((r) => [r.id, r]) ?? []), [model]);
  const nameOf = useCallback(
    (id: string | null | undefined) => {
      const r = id ? regionById.get(id) : undefined;
      return r ? regionName(r, names) : null;
    },
    [regionById, names]
  );

  // Labels are measured once per name, then only moved.
  useLayoutEffect(() => {
    labelEls.current.forEach((el, id) => labelSize.current.set(id, [el.offsetWidth, el.offsetHeight]));
  }, [model, names, phone]);

  const onFrame = useCallback(
    (view: View) => {
      lastView.current = view;
      if (!model) return;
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
    [model, area]
  );

  // A memory that arrives while the map is open is said as well as shown.
  const heard = useRef(0);
  useEffect(() => {
    const ids = [...arrivals.keys()].slice(heard.current);
    heard.current = arrivals.size;
    const last = ids.length > 0 && model ? model.nodes[model.at.get(ids[ids.length - 1]!) ?? -1] : undefined;
    if (!last) return;
    say(ids.length === 1 ? `New memory on the map. ${describeNode(last, nameOf(last.regionId))}` : `${ids.length} new memories on the map.`);
  }, [arrivals, model, nameOf]);

  // A memory opened from the list (or a link) is brought into view.
  useEffect(() => {
    const i = selectedId && model ? model.at.get(selectedId) : undefined;
    if (i !== undefined) canvas.current?.reveal(i);
  }, [selectedId, model]);

  // A region opened anywhere (its label, the tree, the list, before the map was
  // here) is flown to, and left again. A column that comes or goes moves the
  // middle of the free part, so the region is shown anew.
  const shownRegion = useRef<string | null>(null);
  useEffect(() => {
    if (regionId) canvas.current?.showRegion(regionId);
    else if (shownRegion.current) canvas.current?.fit();
    shownRegion.current = regionId;
  }, [regionId, area.left, area.right]);

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!model || event.altKey || event.ctrlKey || event.metaKey) return;
    const dir = ARROWS[event.key];
    if (dir) {
      event.preventDefault();
      const shown = (i: number) => pickable(model.created[i]!, lensState) && !hiddenIds.has(model.nodes[i]!.id);
      const from = focusId ? (model.at.get(focusId) ?? -1) : -1;
      let next: number;
      if (from !== -1) next = step(model.index, model.xs, model.ys, from, dir, shown);
      else {
        // The first step lands on the open memory, or on the one nearest the middle.
        const [lx, ly] = toLayoutPoint(lastView.current, (area.left + area.right) / 2, (area.top + area.bottom) / 2);
        next = selectedId && model.at.has(selectedId) ? model.at.get(selectedId)! : model.index.find(lx, ly);
      }
      if (next === -1) {
        say('No memory further that way.');
        return;
      }
      const node = model.nodes[next]!;
      setFocus(node.id);
      canvas.current?.reveal(next);
      say(describeNode(node, nameOf(node.regionId)));
    } else if ((event.key === 'Enter' || event.key === ' ') && focusId) {
      event.preventDefault();
      selectNeuron(focusId);
    } else if (event.key === '+' || event.key === '=') {
      canvas.current?.zoomBy(1.5);
    } else if (event.key === '-' || event.key === '_') {
      canvas.current?.zoomBy(1 / 1.5);
    } else if (event.key === '0') {
      canvas.current?.fit();
    } else if (keyOf(event).toLowerCase() === 'r' && model.regions.length > 0) {
      const at = model.regions.findIndex((r) => r.id === regionId);
      const n = (at + 1) % model.regions.length;
      const next = model.regions[n]!;
      setRegion(next.id);
      say(`${regionName(next, names)}, ${next.count.toLocaleString('en-US')} memories. Region ${n + 1} of ${model.regions.length}.`);
    } else if (event.key === 'Escape' && regionId) {
      event.preventDefault();
      setRegion(null);
      say('All regions.');
    }
  };

  const tipNode = tip && model ? model.nodes[model.at.get(tip.id) ?? -1] : undefined;
  const count = model?.nodes.length ?? 0;
  const ready = status === 'ready' && model !== null && count > 0;
  const faultNote =
    lens !== 'faults'
      ? null
      : faultError
        ? `Could not load the fault lines: ${faultError}`
        : lines === null
          ? 'Loading the fault lines…'
          : `${lines.length.toLocaleString('en-US')} fault ${lines.length === 1 ? 'line' : 'lines'} ${
              selectedId && model?.at.has(selectedId) ? 'touch the open memory' : regionId ? 'touch this region' : 'on the map'
            }. Each joins two memories that contradict each other.${
              faultsTruncated ? ' Only the strongest links were returned, so some lines may be missing.' : ''
            }`;

  return (
    <div className="mp-view" data-lens={lens} data-view={active?.id ?? 'map'}>
      <h1 className="at-sr">Memory map</h1>
      <div className="mp-tools">
        <div className="mp-lens" role="group" aria-label="View">
          <button type="button" aria-pressed={isMap} onClick={() => changeView('map')}>Map</button>
          {VIEWS.map((view) => <button key={view.id} type="button" aria-pressed={active === view} onClick={() => changeView(view.id)}>{view.label}</button>)}
        </div>
        {isMap && ready && <LensBar lens={lens} onLens={setLens} />}
      </div>
      {active && named ? (
        <div className="mp-alternate"><Suspense fallback={<p className="mp-view-loading">Loading…</p>}><active.Component payload={named} /></Suspense></div>
      ) : ready ? (
        <div
          className="mp-map"
          role="application"
          aria-roledescription="map"
          aria-label={`Memory map, ${count.toLocaleString('en-US')} memories in ${model.regions.length} regions`}
          aria-describedby="mp-keys"
          tabIndex={0}
          onKeyDown={onKey}
        >
          <MapCanvas
            ref={canvas}
            model={model}
            area={area}
            lens={lensState}
            threshold={threshold}
            selectedId={selectedId}
            focusId={focusId}
            hoverId={hoverId}
            faults={lines}
            pins={pins}
            weak={weak}
            arrivals={arrivals}
            reduced={reduced}
            onHover={(id, at) => {
              setHover(id);
              setTip(id && at ? { id, at } : null);
            }}
            onPick={(id) => {
              if (!id) return;
              setFocus(id);
              selectNeuron(id);
            }}
            onFrame={onFrame}
          />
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
                data-big={r.count >= count / 8 || undefined}
                aria-pressed={regionId === r.id}
                tabIndex={-1}
                onClick={() => setRegion(regionId === r.id ? null : r.id)}
              >
                {regionName(r, names)}
                <small>{r.count.toLocaleString('en-US')} memories</small>
              </button>
            ))}
          </div>
          {tipNode && tip && (
            <div
              className="mp-tip"
              style={{ left: Math.max(8, Math.min(tip.at[0] + 14, area.right - 290)), top: tip.at[1] + 80 > area.bottom ? tip.at[1] - 80 : tip.at[1] + 16 }}
            >
              <b>{tipNode.label}</b>
              <span>
                {tipNode.isReflection ? `${TYPE_NAME[tipNode.type]} reflection` : TYPE_NAME[tipNode.type]}, {nameOf(tipNode.regionId)},{' '}
                {formatRelative(tipNode.createdAt)}
                {tipNode.protected ? ', protected' : ''}
                {tipNode.contradictCount > 0 ? `, ${tipNode.contradictCount} contradictions` : ''}
              </span>
            </div>
          )}
          <p id="mp-keys" className="at-sr">
            Arrow keys move between memories, Enter opens one, plus and minus zoom, 0 shows the whole map, R steps through the
            regions. The list beside the map holds the same memories.
          </p>
        </div>
      ) : (
        <Ground status={status} error={error} scoped={projectFilter !== undefined} onRetry={() => void loadMap(projectFilter)} />
      )}

      {isMap && ready && payload && (
        <>
          {lens !== 'time' && <Legend note={honesty(payload)} faults={faultNote} />}
          <ZoomControls onZoom={(f) => canvas.current?.zoomBy(f)} onFit={() => canvas.current?.fit()} />
        </>
      )}

      <p className="at-sr" aria-live="polite">
        {said}
      </p>
    </div>
  );
}

/** Before the map can be drawn: being charted, failed, or nothing to chart. */
function Ground({ status, error, scoped, onRetry }: { status: string; error: string | null; scoped: boolean; onRetry: () => void }) {
  return (
    <div className="mp-ground" role={status === 'error' ? 'alert' : undefined}>
      <svg viewBox="0 0 400 260" className="mp-contours" aria-hidden="true">
        <path d="M60 170c10-60 70-110 150-110s120 40 112 92-62 88-140 88S50 220 60 170z" />
        <path d="M104 166c6-38 46-70 100-70s82 26 76 60-42 58-94 58-88-18-82-48z" />
        <path d="M146 162c4-20 26-36 56-36s44 14 40 32-24 30-50 30-50-8-46-26z" />
      </svg>
      {status === 'error' ? (
        <>
          <p>Could not chart the map: {error}</p>
          <button type="button" className="at-btn sec" onClick={onRetry}>
            Try again
          </button>
        </>
      ) : status === 'ready' ? (
        <p>{scoped ? 'Nothing charted in this project yet.' : 'Nothing charted yet.'} Every memory your AI stores becomes a place on this map.</p>
      ) : (
        <p aria-live="polite">
          {status === 'pending' ? 'The map is being charted. Until it is, every memory is in the list.' : 'Opening the map…'}
        </p>
      )}
    </div>
  );
}
