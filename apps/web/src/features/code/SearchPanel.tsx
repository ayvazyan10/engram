import type { CodeHit } from '../../lib/api.js';
import { Marked, areaHref, fileHref, fmt } from './parts.js';

export interface SearchResult {
  q: string;
  hits: CodeHit[];
  suggestions: CodeHit[];
}

interface Props {
  result: SearchResult;
  nameOf: (areaId: string) => string;
}

function HitRow({ hit, q, nameOf }: { hit: CodeHit; q: string; nameOf: (id: string) => string }) {
  return (
    <li>
      <a className="cd-hit" href={fileHref(hit.path, hit.name)}>
        <span className="cd-hit-t">
          <Marked text={hit.name} query={q} />
          <em>
            {hit.kind}, {hit.path}:{hit.line}
          </em>
        </span>
        <span className="cd-quiet">{nameOf(hit.area)}</span>
      </a>
    </li>
  );
}

/**
 * The inspector while a search is on: the best match and how to open it, the
 * rest of the matches, or on a miss the near names that share its parts.
 */
export default function SearchPanel({ result, nameOf }: Props) {
  const { q, hits, suggestions } = result;
  const best = hits[0];

  if (!best) {
    return (
      <div className="cd-search-panel">
        <div className="cd-insp-h">
          <h2 className="cd-miss-h">Nothing named {q}</h2>
          <p>It is not a symbol, file or area in this project. It may have been renamed, or never written.</p>
        </div>
        {suggestions.length > 0 && (
          <div className="cd-ps">
            <h3>
              Near names <small>shared name parts</small>
            </h3>
            <ul className="cd-hits">
              {suggestions.map((s) => (
                <HitRow key={`${s.path}:${s.line}:${s.name}`} hit={s} q={q} nameOf={nameOf} />
              ))}
            </ul>
          </div>
        )}
        <div className="cd-ps">
          <a className="at-btn sec" href={`#/recall?${new URLSearchParams({ q })}`}>
            Ask what my AI knows about it
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="cd-search-panel">
      <div className="cd-insp-h">
        <p className="cd-quiet">Best match</p>
        <h2>{best.name}</h2>
        <p>
          {best.kind} in {best.path}:{best.line}
        </p>
        <div className="cd-btns">
          <a className="at-btn" href={fileHref(best.path, best.name)}>
            Open symbol<kbd>↵</kbd>
          </a>
          <a className="at-btn sec" href={areaHref(best.area)}>
            Open {nameOf(best.area)}
          </a>
        </div>
      </div>
      {hits.length > 1 && (
        <div className="cd-ps">
          <h3>
            All matches <small>{fmt(hits.length)}</small>
          </h3>
          <ul className="cd-hits">
            {hits.map((h) => (
              <HitRow key={`${h.path}:${h.line}:${h.name}`} hit={h} q={q} nameOf={nameOf} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
