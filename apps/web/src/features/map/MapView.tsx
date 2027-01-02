import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useMemoryStore } from '../../store/memoryStore.js';
import { useNeuralStore } from '../../store/neuralStore.js';
import { useMediaQuery } from '../../hooks/useMediaQuery.js';
import { formatRelative } from '../../lib/dates.js';
import { keyOf } from '../../lib/keys.js';
import { TYPE_NAME } from '../memory/MemoryRow.js';
import { loadPolicy } from '../memory/MemorySheet.js';
import type { MapCanvasHandle } from './MapCanvas.js';
import FlatMap from './FlatMap.js';
import type { ReliefHandle } from './relief/ReliefMap.js';
import type { Shown } from './relief/side.js';
import { toHash, useRouteStore } from '../../shell/routeStore.js';
import { FlatLegend, GalaxyLegend, LensBar, LinksLegend, ReliefLegend, ViewMenu, ZoomControls } from './MapControls.js';
import { loadFaults, loadMap, loadTitles, useMapStore } from './mapStore.js';
import { useLinks, useTitles, useWay } from './useLinks.js';
import { describeNode, faultLines, honesty, inLens, namesFor, pickable, regionName, type Lens, type LensState } from './lenses.js';
import { step, type Direction } from './lib/hitTest.js';
import { toLayoutPoint, type Rect, type View } from './lib/project.js';
import { PHONE_QUERY } from '../../shell/frame.js';
import { mapView, sideOf } from '../../shell/switch/sides.js';
import { markDays, useDays } from '../days/daysStore.js';
import { useRecall } from '../recall/recallStore.js';
import { routeLayout } from '../recall/routeLayout.js';
import './map.css';

interface Props {
  /** The part of the window the frame leaves free (shell/frame.ts). The map is
   *  drawn over the whole window and keeps what matters inside this. */
  area: Rect;
}

/** The views drawn by a part of their own. */
const VIEWS = [
  { id: 'sky', label: 'Sky', load: () => import('./views/SkyView.js') },
  { id: 'landscape', label: 'Landscape', load: () => import('./views/LandscapeView.js') },
  { id: 'river', label: 'River', load: () => import('./views/RiverView.js') },
  { id: 'pulse', label: 'Pulse', load: () => import('./views/PulseView.js') },
].map((view) => ({ ...view, Component: lazy(view.load) }));
/** All that are picked on the map rather than with the switch. */
const MORE_VIEWS = [{ id: 'flat', label: 'Flat map' }, ...VIEWS];

/** three.js comes with the relief, so it is fetched when the map is there to be drawn. If it cannot be, the flat map stays. */
const ReliefMap = lazy(() => import('./relief/ReliefMap.js').catch(() => ({ default: NoRelief as never })));

function NoRelief({ onLost }: { onLost: () => void }) {
  // Once: whoever shows the relief takes it away.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(onLost, []);
  return null;
}

/** What each side is called where it cannot be drawn yet. */
const SAID = { galaxy: ['galaxy is', 'galaxy needs'], relief: ['relief is', 'relief needs'], links: ['links are', 'links need'] } as const;

/** The flat map steps in when the relief takes longer than this; a shorter wait would only flicker. */
const PATIENCE_MS = 500;

const NO_PINS: readonly string[] = [];
const ARROWS: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
/** How much nearer a memory opened from elsewhere is brought. */
const CLOSE_UP = 2.5;
/** The server's default archive threshold, used until its policy arrives. */
const DEFAULT_THRESHOLD = 0.05;

/**
 * The centre of the window: the map of every memory, placed by meaning, and
 * its tools. It is a galaxy, a relief, or the links between the memories, all
 * drawn from the same model; the flat map stands in while that is on its way and where there
 * is no 3D. The list beside it (features/list), the tree
 * and the field share its state through mapStore and memoryStore. Search
 * raises its results; an opened region is flown to; the keyboard walks from
 * memory to memory and a live region says where it is.
 */
export default function MapView({ area }: Props) {
  const route = useRouteStore((s) => s.route);
  const active = VIEWS.find((view) => view.id === mapView(route));
  const isMap = !active;
  const flat = route.params.view === 'flat';
  const side = sideOf(route);
  const onLinks = side === 'links';
  /** The sides that draw the links: there an open memory shows its own, and a second one the way to it. */
  const linked = onLinks || side === 'galaxy';
  const asking = route.name === 'recall';
  const marks = useRecall((s) => s.marks);
  const answer = useRecall((s) => s.data);
  const span = useDays((s) => s.span);
  const changeView = (view: string) => {
    // The flat map shows an answer as the relief does; the views with a part of their own do not.
    const { q: _q, ...params } = route.params;
    useRouteStore.getState().navigate(toHash(view === 'flat' ? { ...route, params: { ...route.params, view } } : { name: 'map', sub: null, params: { ...params, view } }));
  };
  const { status, error, model, payload, lens, cutDays, regionId, focusId, hoverId, names: given, arrivals, faults, faultError, faultsTruncated, road, overRoad, path } = useMapStore();
  const { setLens, setRegion, setFocus, setHover, setRoad, setPath } = useMapStore.getState();
  const links = useLinks(side === 'galaxy');
  const way = useWay(links);
  const titleOf = useTitles();
  const { searchQuery, searchScope, searchResults, weakerResults, projectFilter, hiddenIds } = useMemoryStore();
  const selectedId = useNeuralStore((s) => s.selectedNeuronId);
  const selectNeuron = useNeuralStore((s) => s.selectNeuron);
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const phone = useMediaQuery(PHONE_QUERY);
  const [threshold, setThreshold] = useState(DEFAULT_THRESHOLD);
  const [tip, setTip] = useState<{ id: string; at: [number, number] } | null>(null);
  const [said, say] = useState('');
  const [now] = useState(() => Date.now());
  /** Whether the relief is drawn, on its way, late, or cannot be drawn here. */
  const [relief, setRelief] = useState<'coming' | 'late' | 'drawn' | 'none'>(() => (typeof WebGL2RenderingContext === 'undefined' ? 'none' : 'coming'));
  const [above, setAbove] = useState(false);
  const canvas = useRef<MapCanvasHandle>(null);
  const solid = useRef<ReliefHandle>(null);
  const lastView = useRef<View>({ k: 1, x: 0, y: 0 });

  const count = model?.nodes.length ?? 0;
  const ready = status === 'ready' && model !== null && count > 0;
  /** The relief is what the reader sees and moves. */
  const inRelief = isMap && !flat && relief === 'drawn';
  const camera = useCallback(() => (inRelief ? solid.current : canvas.current), [inRelief]);

  // The archive threshold sets how faint a fading memory is drawn. Until the
  // policy arrives (or if it cannot), the server's default stands in.
  useEffect(() => {
    loadPolicy()
      .then((p) => setThreshold(p.archiveThreshold))
      .catch(() => setThreshold(DEFAULT_THRESHOLD));
  }, []);

  // Leaving the relief drops its scene, so the next visit starts again.
  const wanted = isMap && !flat && ready;
  useEffect(() => {
    if (!wanted) return;
    // A frame later: a picture that is ready by then is drawn in that frame, and comes first.
    const late = setTimeout(() => requestAnimationFrame(() => setRelief((r) => (r === 'coming' ? 'late' : r))), PATIENCE_MS);
    return () => {
      clearTimeout(late);
      setRelief((r) => (r === 'none' ? r : 'coming'));
      setAbove(false);
    };
  }, [wanted]);

  // The views that draw them and the Faults lens load the links the first time one opens on this map.
  useEffect(() => {
    if ((lens === 'faults' || linked) && faults === null && model) void loadFaults();
  }, [lens, linked, faults, model]);

  const scopedSearch = searchQuery && searchScope === projectFilter;
  // An answer takes the search's place: what is given first, then what was left out.
  const hits = useMemo(
    () => (marks ? new Set(marks.ids) : scopedSearch ? new Set([...searchResults, ...weakerResults].map((r) => r.id)) : null),
    [marks, scopedSearch, searchResults, weakerResults]
  );
  const pins = useMemo(() => (hits && model ? [...hits].filter((id) => model.at.has(id)) : []), [hits, model]);
  const weak = useMemo(
    () => new Set(marks ? marks.ids.slice(marks.cut) : scopedSearch ? weakerResults.map((r) => r.id) : []),
    [marks, scopedSearch, weakerResults]
  );
  const lensState = useMemo<LensState>(
    () =>
      marks
        ? { lens: 'meaning', cutDays, now, hits, regionId: null, threshold, hidden: hiddenIds }
        : { lens, cutDays, now, hits, regionId, threshold, span, hidden: hiddenIds },
    [lens, cutDays, now, hits, regionId, threshold, span, hiddenIds, marks]
  );
  const stops = useMemo(() => (answer ? routeLayout(answer.items, model) : undefined), [answer, model]);
  const counts = useMemo<Partial<Record<Lens, number>>>(() => {
    const of = (l: Lens) => model?.nodes.filter((node, i) => inLens(node, model.created[i]!, { lens: l, cutDays: 0, now, hits: null, regionId: null })).length;
    return { new: of('new'), used: of('used') };
  }, [model, now]);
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

  const asked = useMemo(
    () =>
      model && {
        model,
        lens: lensState,
        threshold,
        selected: selectedId === null ? -1 : (model.at.get(selectedId) ?? -1),
        hits: pins.map((id) => model.at.get(id)!),
        weak: new Set(pins.filter((id) => weak.has(id)).map((id) => model.at.get(id)!)),
        answer: marks !== null,
      },
    [model, lensState, threshold, selectedId, pins, weak, marks]
  );
  // The memory under the pointer has its summary beside it; one a row of the list points at gets its name on the map.
  const pointed = hoverId !== null && hoverId !== tip?.id ? hoverId : null;
  const shown = useMemo<Shown | null>(
    () =>
      asked && {
        asked,
        focus: focusId === null ? -1 : (asked.model.at.get(focusId) ?? -1),
        hover: pointed === null ? -1 : (asked.model.at.get(pointed) ?? -1),
        nameOf: (id) => nameOf(id) ?? '',
        titleOf,
        faults: lines,
        links,
        road: onLinks && links?.roads.some((r) => r.key === road) ? road : null,
        overRoad,
        way: linked ? (way?.steps ?? null) : null,
        arrivals,
        still: reduced,
        phone,
      },
    [asked, focusId, pointed, nameOf, titleOf, lines, onLinks, linked, links, road, overRoad, way, arrivals, reduced, phone]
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
  const pickedHere = useRef<string | null>(null);
  useEffect(() => {
    const i = selectedId && model ? model.at.get(selectedId) : undefined;
    if (i !== undefined) {
      // One picked on the relief is under the reader's eyes already.
      if (inRelief && pickedHere.current !== selectedId) solid.current?.reveal(i, CLOSE_UP);
      else camera()?.reveal(i);
    }
    pickedHere.current = null;
    // Only a memory newly opened, not the relief's arrival, moves the camera.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, model]);

  // A region opened anywhere (its label, the tree, the list, before the map was
  // here) is flown to, and left again. A column that comes or goes moves the
  // middle of the free part, so the region is shown anew.
  const shownRegion = useRef<string | null>(null);
  useEffect(() => {
    if (regionId) camera()?.showRegion(regionId);
    else if (shownRegion.current) camera()?.fit();
    shownRegion.current = regionId;
  }, [regionId, area.left, area.right, camera]);

  // A chosen road or way gives way to a memory, a search, and a view that cannot show it.
  useEffect(() => {
    if (selectedId || hits || span || !linked || (!onLinks && useMapStore.getState().road)) setRoad(null);
  }, [selectedId, hits, span, linked, onLinks, setRoad]);

  // Escape gives up a road or a way, wherever the focus is.
  const chosen = road !== null || path !== null;
  useEffect(() => {
    if (!chosen) return;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !(event.target instanceof HTMLInputElement)) setRoad(null);
    };
    addEventListener('keydown', onEscape);
    return () => removeEventListener('keydown', onEscape);
  }, [chosen, setRoad]);

  // The days strip marks when the open memory was stored, and where links are drawn what belongs to it, or to a way.
  useEffect(() => {
    const at = selectedId && model ? model.at.get(selectedId) : undefined;
    const days = (list: readonly number[]) => list.map((i) => model!.created[i]!);
    if (linked && links && way) markDays(days([way.from, way.to]), days(way.steps ?? [way.from, way.to]), 'this way');
    else if (at !== undefined && linked && links) markDays(days([at]), days([at, ...links.bonds[at]!.map((bond) => bond.to)]), 'it and its links');
    else if (at !== undefined) markDays(days([at]), days([at]), 'the open memory');
    return () => markDays([], [], '');
  }, [linked, links, model, way, selectedId]);

  // Names that several memories share are told apart by their first words, where they will be read.
  useEffect(() => {
    if (!linked || !model) return;
    if (selectedId) void loadTitles(selectedId);
    for (const i of way?.steps ?? []) void loadTitles(model.nodes[i]!.id);
  }, [linked, model, selectedId, way]);

  /** A memory picked on the map. Where links are drawn a second one asks for the way from the first, while nothing else is asked. */
  const open = (id: string) => {
    // The picture moves from under the pointer.
    setTip(null);
    if (linked && inRelief && !hits && !span && selectedId && selectedId !== id && model?.at.has(selectedId)) {
      selectNeuron(null);
      setPath({ from: selectedId, to: id });
      setFocus(id);
      return;
    }
    pickedHere.current = id;
    setFocus(id);
    selectNeuron(id);
  };
  /** A click: in an answer a memory says first why it is there, in the column. */
  const pick = (id: string) => {
    if (!marks?.ids.includes(id)) return open(id);
    // An open memory would lie over what the column says.
    selectNeuron(null);
    setFocus(id);
  };
  const toggleRegion = (id: string) => setRegion(regionId === id ? null : id);
  const fit = () => {
    setAbove(false);
    camera()?.fit();
  };
  const turnAbove = () => {
    setAbove(!above);
    solid.current?.fromAbove(!above);
  };

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!model || event.altKey || event.ctrlKey || event.metaKey) return;
    const dir = ARROWS[event.key];
    const key = keyOf(event).toLowerCase();
    if (dir) {
      event.preventDefault();
      const canStep = (i: number) => pickable(model.created[i]!, lensState) && !hiddenIds.has(model.nodes[i]!.id);
      const from = focusId ? (model.at.get(focusId) ?? -1) : -1;
      let next: number;
      if (from !== -1) next = inRelief ? solid.current!.step(from, dir, canStep) : step(model.index, model.xs, model.ys, from, dir, canStep);
      // The first step lands on the open memory, or on the one nearest the middle.
      else if (selectedId && model.at.has(selectedId)) next = model.at.get(selectedId)!;
      else if (inRelief) next = solid.current!.middle(canStep);
      else {
        const [lx, ly] = toLayoutPoint(lastView.current, (area.left + area.right) / 2, (area.top + area.bottom) / 2);
        next = model.index.find(lx, ly);
      }
      if (next === -1) {
        say('No memory further that way.');
        return;
      }
      const node = model.nodes[next]!;
      setFocus(node.id);
      camera()?.reveal(next);
      say(describeNode(node, nameOf(node.regionId)));
    } else if ((event.key === 'Enter' || event.key === ' ') && focusId) {
      event.preventDefault();
      open(focusId);
    } else if (event.key === '+' || event.key === '=') {
      camera()?.zoomBy(1.5);
    } else if (event.key === '-' || event.key === '_') {
      camera()?.zoomBy(1 / 1.5);
    } else if (event.key === '0') {
      fit();
    } else if (key === 'q' && inRelief) {
      solid.current!.turn();
    } else if (key === 't' && inRelief) {
      turnAbove();
    } else if (key === 'n') {
      setLens(lens === 'new' ? 'meaning' : 'new');
    } else if (key === 'r' && model.regions.length > 0) {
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
  const faultNote =
    lens !== 'faults' || marks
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
    <div className="mp-view" data-lens={lens} data-view={active?.id ?? (inRelief ? 'relief' : 'map')}>
      <h1 className="at-sr">Memory map</h1>
      <div className="mp-tools">
        {isMap && ready && !asking && <LensBar lens={lens} counts={counts} onLens={setLens} />}
        <ViewMenu views={MORE_VIEWS} active={MORE_VIEWS.find((v) => v.id === route.params.view)?.id ?? null} onView={changeView} />
      </div>
      {active && named ? (
        <div className="mp-alternate"><Suspense fallback={<p className="mp-view-loading">Loading…</p>}><active.Component payload={named} /></Suspense></div>
      ) : ready ? (
        <div
          className="mp-map"
          data-night={(side === 'galaxy' && (relief === 'coming' || relief === 'drawn')) || undefined}
          role="application"
          aria-roledescription="map"
          aria-label={`Memory map, ${count.toLocaleString('en-US')} memories in ${model.regions.length} regions`}
          aria-describedby="mp-keys"
          tabIndex={0}
          onKeyDown={onKey}
        >
          {(flat || relief === 'late' || relief === 'none') && (
            <FlatMap
              ref={canvas}
              model={model}
              area={area}
              lens={lensState}
              threshold={threshold}
              selectedId={selectedId}
              focusId={focusId}
              hoverId={hoverId}
              faults={lines}
              // The answer's own badges stand on its memories.
              pins={stops ? NO_PINS : pins}
              {...(stops ? { route: stops } : {})}
              weak={weak}
              arrivals={arrivals}
              reduced={reduced}
              names={names}
              onRegion={toggleRegion}
              onHover={(id, at) => {
                setHover(id);
                setTip(id && at ? { id, at } : null);
              }}
              onPick={(id) => {
                if (id) pick(id);
              }}
              onView={(view) => {
                lastView.current = view;
              }}
            />
          )}
          {!flat && relief !== 'none' && shown && (
            <Suspense fallback={null}>
              <ReliefMap
                ref={solid}
                shown={shown}
                area={area}
                onHover={(i, at) => {
                  const id = model.nodes[i]?.id ?? null;
                  setHover(id);
                  setTip(id && at ? { id, at } : null);
                }}
                onPick={(i) => {
                  const id = model.nodes[i]?.id;
                  if (id) pick(id);
                  else {
                    selectNeuron(null);
                    setRoad(null);
                  }
                }}
                onRoad={setRoad}
                onRoadHover={(key) => useMapStore.setState({ overRoad: key })}
                onRegion={toggleRegion}
                onReady={() => setRelief('drawn')}
                onLost={() => setRelief('none')}
              />
            </Suspense>
          )}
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
            regions, N shows what is new{inRelief ? ', Q turns the map, T shows it from above' : ''}. The list beside the map holds
            the same memories.
          </p>
        </div>
      ) : (
        <Ground status={status} error={error} scoped={projectFilter !== undefined} onRetry={() => void loadMap(projectFilter)} />
      )}

      {isMap && ready && payload && (
        <>
          {!flat && (relief === 'late' || relief === 'none') && (
            <p className="mp-instead" role="status">
              {relief === 'late' ? `This is the flat map. The ${SAID[side!][0]} on the way.` : `This is the flat map: the ${SAID[side!][1]} 3D drawing, which is not available here.`}
            </p>
          )}
          {lens === 'time' ? null : inRelief && onLinks ? (
            <LinksLegend asked={way ? 'way' : selectedId && model.at.has(selectedId) ? 'memory' : marks ? 'answer' : hits ? 'search' : null} faults={faultNote} />
          ) : inRelief && side === 'galaxy' ? (
            <GalaxyLegend asked={way ? 'way' : selectedId && model.at.has(selectedId) ? 'memory' : marks ? 'answer' : hits ? 'search' : null} faults={faultNote} truncated={faultsTruncated} unlinked={faultError} />
          ) : inRelief ? (
            <ReliefLegend note={honesty(payload)} faults={faultNote} answer={marks !== null} />
          ) : (
            <FlatLegend note={honesty(payload)} faults={faultNote} />
          )}
          <ZoomControls
            onZoom={(f) => camera()?.zoomBy(f)}
            onFit={fit}
            {...(inRelief ? { onTurn: () => solid.current?.turn(), fromAbove: above, onAbove: turnAbove } : {})}
          />
        </>
      )}

      <p className="at-sr" aria-live="polite">
        {said}
      </p>
    </div>
  );
}

/** Before the map can be drawn: being drawn, failed, or nothing to draw. */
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
        <p>{scoped ? 'Nothing on the map in this project yet.' : 'Nothing on the map yet.'} Every memory your AI stores becomes a place on this map.</p>
      ) : (
        <p aria-live="polite">
          {status === 'pending' ? 'The map is being drawn. Until it is, every memory is in the list.' : 'Opening the map…'}
        </p>
      )}
    </div>
  );
}
