import { useRef, type ReactNode } from 'react';
import { format } from 'date-fns';
import { Icon } from '../../shell/icons.js';
import { useRouteStore } from '../../shell/routeStore.js';
import { sideOf } from '../../shell/switch/sides.js';
import { useMemoryStore } from '../../store/memoryStore.js';
import { useNeuralStore } from '../../store/neuralStore.js';
import { useDays } from '../days/daysStore.js';
import Cue from '../list/Cue.js';
import Grab, { useSnap } from '../list/Grab.js';
import { TypeMark } from '../memory/MemoryRow.js';
import { useRecall } from '../recall/recallStore.js';
import { nearness, oneFurther, type Link, type Links, type Road } from './lib/links.js';
import type { MapModel } from './lib/model.js';
import { namesFor, regionName } from './lenses.js';
import { loadFaults, useMapStore } from './mapStore.js';
import { useLinks, useTitles, useWay } from './useLinks.js';
import './links.css';

/** Roads, and links of one road, listed at most: the busiest and the closest are what one comes for. */
const LISTED = 40;

const number = (n: number) => n.toLocaleString('en-US');
const links_ = (n: number) => `${number(n)} ${n === 1 ? 'link' : 'links'}`;

function useRegionNames(): (id: string) => string {
  const model = useMapStore((s) => s.model);
  const given = useMapStore((s) => s.names);
  const names = namesFor(model?.nodes ?? [], given);
  return (id) => {
    const region = model?.regions.find((r) => r.id === id);
    return region ? regionName(region, names) : '';
  };
}

/** One memory in these lists: its type, what it is called, and a word about it. */
function LinkedRow({ i, model, title, children, rank, end }: { i: number; model: MapModel; title: string; children?: ReactNode; rank?: number; end?: boolean }) {
  const node = model.nodes[i]!;
  return (
    <button type="button" className="lk-row" data-id={node.id} onClick={() => useNeuralStore.getState().selectNeuron(node.id)}>
      {rank === undefined ? <TypeMark type={node.type} hollow={node.isReflection} size={12} /> : <b className="lk-rank" data-end={end || undefined}>{rank}</b>}
      <span>
        <span className="lk-title">{title}</span>
        {children}
      </span>
    </button>
  );
}

const pointAt = (event: { target: EventTarget }) =>
  useMapStore.getState().setHover((event.target as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset.id ?? null);
const pointAway = () => useMapStore.getState().setHover(null);

/**
 * What an open memory is linked with, closest first, and how close in words.
 * A section for the memory's own column while a view that draws the links is open.
 */
export function LinkedWith({ id }: { id: string }) {
  const model = useMapStore((s) => s.model);
  const links = useLinks();
  const titleOf = useTitles();
  const nameOf = useRegionNames();
  const inGalaxy = useRouteStore((s) => sideOf(s.route)) === 'galaxy';
  // While something else is asked a second memory opens, and no way is shown.
  const searching = useMemoryStore((s) => s.searchQuery !== '');
  const days = useDays((s) => s.span !== null);
  const answer = useRecall((s) => s.marks !== null);
  const i = model?.at.get(id);
  if (!model || !links || i === undefined) return null;
  // What contradicts it has a section of its own in the column, with the way to settle it.
  const bonds = links.bonds[i]!.filter((bond) => !links.links[bond.link]!.clash);
  if (links.bonds[i]!.length === 0) {
    return (
      <section className="mm-sec lk-with">
        <h3>Links</h3>
        <p>Not linked to any other memory. {inGalaxy ? 'It drifts alone, off the arms.' : 'It stands on the tray beside the map.'}</p>
      </section>
    );
  }
  if (bonds.length === 0) return null;
  return (
    <section className="mm-sec lk-with" onPointerOver={pointAt} onPointerLeave={pointAway}>
      <h3>
        Linked with {number(bonds.length)}
        <small>one step further {number(oneFurther(links, i).size)} more</small>
      </h3>
      {!searching && !days && !answer && <p>Pick a second memory on the map to see the way to it.</p>}
      {bonds.map(({ to, link }) => {
        const near = links.links[link]!;
        const { regionId } = model.nodes[to]!;
        return (
          <LinkedRow key={to} i={to} model={model} title={titleOf(to)}>
            <small>
              {nearness(near)}, {regionId === model.nodes[i]!.regionId ? format(model.created[to]!, 'd MMM') : nameOf(regionId)}
            </small>
          </LinkedRow>
        );
      })}
    </section>
  );
}

/** What the right column says while no memory is open: in the Links view the roads, one road, or a way; in the galaxy a way. */
export default function LinksPanel() {
  const { model, road: key, path, faultError, faultsTruncated } = useMapStore();
  const links = useLinks();
  const way = useWay(links);
  const road = links?.roads.find((r) => r.key === key);
  const root = useRef<HTMLElement>(null);
  const snap = useSnap((s) => s.snap);
  if (!model) return null;
  return (
    <section ref={root} className="mp-sheet lk" data-snap={snap} aria-label={way ? 'Way between two memories' : road ? 'Links of a road' : 'Roads between regions'}>
      <Grab sheet={root} label="Raise or lower the links" />
      {!links ? (
        <header className="mp-head">
          <h2>Roads between regions</h2>
          {faultError ? (
            <>
              <p role="alert">Could not load the links: {faultError}</p>
              <button type="button" className="at-btn sec" onClick={() => void loadFaults()}>
                Try again
              </button>
            </>
          ) : (
            <p role="status">Loading the links…</p>
          )}
        </header>
      ) : path && way ? (
        <Way way={way} links={links} model={model} />
      ) : road ? (
        <OneRoad road={road} links={links} model={model} />
      ) : (
        <Roads links={links} truncated={faultsTruncated} />
      )}
    </section>
  );
}

function Roads({ links, truncated }: { links: Links; truncated: boolean }) {
  const nameOf = useRegionNames();
  const across = links.roads.reduce((sum, r) => sum + r.links.length, 0);
  const point = (key: string | null) => useMapStore.setState({ overRoad: key });
  return (
    <>
      <header className="mp-head">
        <h2>Roads between regions</h2>
        <p>
          {links.links.length === 0
            ? 'No links yet. They appear when memories are about the same thing.'
            : `${links_(links.links.length)} in all, ${number(across)} of them between two regions.`}
          {truncated && ' Only the strongest links were returned, so some may be missing.'}
        </p>
      </header>
      <div className="mp-body" onPointerLeave={() => point(null)}>
        {links.roads.slice(0, LISTED).map((road) => (
          <button
            key={road.key}
            type="button"
            className="lk-road"
            onPointerEnter={() => point(road.key)}
            onFocus={() => point(road.key)}
            onBlur={() => point(null)}
            onClick={() => useMapStore.getState().setRoad(road.key)}
          >
            <span>
              {nameOf(road.a)}
              <br />
              {nameOf(road.b)}
            </span>
            <b>{number(road.links.length)}</b>
            <i style={{ width: `${(100 * road.links.length) / links.roads[0]!.links.length}%` }} />
          </button>
        ))}
        <Cue />
      </div>
    </>
  );
}

function OneRoad({ road, links, model }: { road: Road; links: Links; model: MapModel }) {
  const nameOf = useRegionNames();
  const titleOf = useTitles();
  return (
    <>
      <header className="mp-head">
        <button type="button" className="lk-close" aria-label="Close the road" onClick={() => useMapStore.getState().setRoad(null)}>
          <Icon name="close" size={16} />
        </button>
        <h2>
          {nameOf(road.a)}
          <br />
          {nameOf(road.b)}
        </h2>
        <p>{links_(road.links.length)}, the closest first</p>
      </header>
      <div className="mp-body" onPointerOver={pointAt} onPointerLeave={pointAway}>
        {road.links.slice(0, LISTED).map((l) => {
          const link = links.links[l]!;
          return (
            <div key={l} className="lk-pair">
              <LinkedRow i={link.a} model={model} title={titleOf(link.a)} />
              <LinkedRow i={link.b} model={model} title={titleOf(link.b)} />
              <small data-clash={link.clash || undefined}>{nearness(link)}</small>
            </div>
          );
        })}
        <Cue />
      </div>
    </>
  );
}

function Way({ way: { from, to, steps }, links, model }: { way: { from: number; to: number; steps: number[] | null }; links: Links; model: MapModel }) {
  const nameOf = useRegionNames();
  const titleOf = useTitles();
  const joint = (a: number, b: number): Link => links.links[links.bonds[a]!.find((bond) => bond.to === b)!.link]!;
  return (
    <>
      <header className="mp-head">
        <h2>{!steps ? 'No way' : steps.length > 2 ? `A way of ${steps.length} memories` : 'Linked directly'}</h2>
        <p>{steps ? 'The shortest chain of links between the two.' : 'No chain of links joins these two memories.'}</p>
      </header>
      <div className="mp-body" onPointerOver={pointAt} onPointerLeave={pointAway}>
        {(steps ?? [from, to]).map((i, k, all) => (
          <div key={i}>
            {steps && k > 0 && <p className="lk-step" data-clash={joint(all[k - 1]!, i).clash || undefined}>{nearness(joint(all[k - 1]!, i))}</p>}
            <LinkedRow i={i} model={model} title={titleOf(i)} {...(steps ? { rank: k + 1, end: k === 0 || k === all.length - 1 } : {})}>
              <small>
                {nameOf(model.nodes[i]!.regionId)}, {format(model.created[i]!, 'd MMM')}
              </small>
            </LinkedRow>
          </div>
        ))}
        <Cue />
      </div>
      <footer className="mp-foot">
        <button type="button" className="at-btn sec" onClick={() => useMapStore.getState().setPath(null)}>
          Clear the way
        </button>
      </footer>
    </>
  );
}
