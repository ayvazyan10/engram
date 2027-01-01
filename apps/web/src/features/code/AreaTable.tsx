import type { CodeArea, CodeLayer } from '../../lib/api.js';
import { Ring, fmt, shade } from './parts.js';

interface Props {
  areas: CodeArea[];
  layers: CodeLayer[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  /** Area id → matches, while a search is on: the rest step back. */
  hits: ReadonlyMap<string, number> | null;
  /** Area id → the name of the area it probably belongs with. */
  pairs: ReadonlyMap<string, string>;
}

/** The fork glyph for "probably one feature with …". */
export function PairGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M6 4v4c0 3.5 6 4.5 6 8.5V20M18 4v4c0 3.5-6 4.5-6 8.5" />
    </svg>
  );
}

/**
 * Areas down, layers across: each cell is how many files the area has in that
 * layer, shaded on the Atlas ramp; the margin counts linked memories.
 */
export default function AreaTable({ areas, layers, selectedId, onSelect, onOpen, hits, pairs }: Props) {
  const max = Math.max(1, ...areas.map((a) => a.files));
  return (
    <table className="cd-tbl">
      <caption className="at-sr">Areas by layer: files in each layer and linked memories</caption>
      <thead>
        <tr>
          <th scope="col">Area</th>
          {layers.map((l) => (
            <th key={l} scope="col" className="cd-c-h">
              {l}
            </th>
          ))}
          <th scope="col" className="cd-files">files</th>
          <th scope="col" className="cd-mem-h">mem</th>
        </tr>
      </thead>
      <tbody>
        {areas.map((area) => {
          const hitCount = hits?.get(area.id) ?? 0;
          const pair = pairs.get(area.id);
          return (
            <tr
              key={area.id}
              data-current={area.id === selectedId || undefined}
              data-dim={hits && !hitCount ? true : undefined}
              onDoubleClick={() => onOpen(area.id)}
            >
              <th scope="row" className="cd-n">
                <button
                  type="button"
                  aria-current={area.id === selectedId ? 'true' : undefined}
                  onClick={() => onSelect(area.id)}
                  title={area.merged.length ? `Merged: ${[area.id, ...area.merged].join(' + ')}` : area.id}>
                  <span className="cd-n-t">{hitCount ? <mark>{area.name}</mark> : area.name}</span>
                  {pair && (
                    <span className="cd-pair" title={`Probably one feature with ${pair}`}>
                      <PairGlyph />
                      <span className="at-sr">, probably one feature with {pair}</span>
                    </span>
                  )}
                  <small>{fmt(area.files)} files</small>
                </button>
              </th>
              {layers.map((l) => {
                const n = area.cells[l]?.files ?? 0;
                return (
                  <td key={l} className="cd-c" data-s={shade(n)}>
                    {n ? fmt(n) : <span aria-label="none">·</span>}
                  </td>
                );
              })}
              <td className="cd-files">
                <i style={{ width: `${Math.max(2, (area.files / max) * 46)}px` }} aria-hidden="true" />
                {fmt(area.files)}
              </td>
              <td className="cd-mem" data-none={area.memories ? undefined : true}>
                {area.memories ? (
                  <>
                    <Ring />
                    {fmt(area.memories)}
                    {hitCount > 0 && <span className="at-sr">, {hitCount} matches</span>}
                  </>
                ) : (
                  '–'
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
