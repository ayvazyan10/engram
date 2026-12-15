import type { CodeOverview } from '../../lib/api.js';
import { fmt, shade } from './parts.js';

/** Most areas the matrix shows, and the import count under which a pair stays blank. */
export const MATRIX_SIZE = 14;
export const MATRIX_FLOOR = 10;
/** Cells this full print their number. */
const LABEL_AT = 40;

interface Props {
  overview: CodeOverview;
  selectedId: string | null;
  onSelect: (id: string) => void;
}

/** A column label short enough for a 20px cell: initials of a hyphenated name, else its first three letters. */
export function abbreviate(name: string): string {
  const parts = name.split(/[-_\s.]+/).filter(Boolean);
  return parts.length > 1 ? parts.map((p) => p[0]).join('').slice(0, 3) : name.slice(0, 3);
}

export interface Matrix {
  ids: string[];
  /** `from>to` → imports. */
  imports: ReadonlyMap<string, number>;
  /** The area most imported into, by every area. */
  hub: string | null;
  inbound: { id: string; n: number }[];
}

/**
 * The areas with the most imports at or above the floor, importers first and
 * the most imported last, so the flow reads from the top left down to the hub.
 */
export function buildMatrix(overview: CodeOverview): Matrix {
  const imports = new Map<string, number>();
  const volume = new Map<string, number>();
  const balance = new Map<string, number>();
  const inbound = new Map<string, number>();
  for (const link of overview.links) {
    if (!link.imports) continue;
    imports.set(`${link.from}>${link.to}`, link.imports);
    inbound.set(link.to, (inbound.get(link.to) ?? 0) + link.imports);
    if (link.imports < MATRIX_FLOOR) continue;
    for (const id of [link.from, link.to]) volume.set(id, (volume.get(id) ?? 0) + link.imports);
    balance.set(link.from, (balance.get(link.from) ?? 0) + link.imports);
    balance.set(link.to, (balance.get(link.to) ?? 0) - link.imports);
  }
  const ids = [...volume]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MATRIX_SIZE)
    .map(([id]) => id)
    .sort((a, b) => (balance.get(b) ?? 0) - (balance.get(a) ?? 0));
  const ranked = [...inbound].map(([id, n]) => ({ id, n })).sort((a, b) => b.n - a.n);
  return { ids, imports, hub: ranked[0]?.id ?? null, inbound: ranked.slice(0, 3) };
}

/** Imports between areas: row imports column. The hub is outlined in ink, cycles in fault orange. */
export default function ImportMatrix({ overview, selectedId, onSelect }: Props) {
  const { ids, imports, hub, inbound } = buildMatrix(overview);
  const names = new Map(overview.areas.map((a) => [a.id, a.name]));
  const nameOf = (id: string) => names.get(id) ?? id;
  const cycles = new Set(overview.cycles.flatMap(([a, b]) => [`${a}>${b}`, `${b}>${a}`]));

  if (ids.length < 2) {
    return (
      <section className="cd-sheet cd-mx" aria-label="Imports between areas">
        <h2 className="cd-h3">Imports between areas</h2>
        <p className="cd-quiet">No two areas import each other {MATRIX_FLOOR} times or more yet.</p>
      </section>
    );
  }

  return (
    <section className="cd-sheet cd-mx" aria-label="Imports between areas">
      <div className="cd-h3-row">
        <h2 className="cd-h3">Imports between areas</h2>
        <span className="cd-quiet">row imports column</span>
      </div>
      <div className="cd-mx-grid" style={{ gridTemplateColumns: `minmax(84px, max-content) repeat(${ids.length}, 20px)` }}>
        <span />
        {ids.map((id) => (
          <span key={id} className="cd-mx-cl" data-hub={id === hub || undefined} title={nameOf(id)}>
            {abbreviate(nameOf(id))}
          </span>
        ))}
        {ids.map((row) => (
          <Row key={row} row={row} ids={ids} imports={imports} cycles={cycles} hub={hub} nameOf={nameOf} current={row === selectedId} onSelect={onSelect} />
        ))}
      </div>
      <div className="cd-mx-notes">
        <div>
          <h3 className="cd-h4">
            <i data-k="hub" aria-hidden="true" />
            Hub
          </h3>
          {inbound.map((h) => (
            <p key={h.id}>
              <span>{nameOf(h.id)}</span>
              <b>{fmt(h.n)} in</b>
            </p>
          ))}
        </div>
        <div>
          <h3 className="cd-h4">
            <i data-k="cycle" aria-hidden="true" />
            {overview.cycles.length === 1 ? '1 cycle' : `${fmt(overview.cycles.length)} cycles`}
          </h3>
          {overview.cycles.slice(0, 3).map(([a, b]) => (
            <p key={`${a}>${b}`}>
              <span>
                {nameOf(a)} ⇄ {nameOf(b)}
              </span>
              <b>
                {fmt(imports.get(`${a}>${b}`) ?? 0)} / {fmt(imports.get(`${b}>${a}`) ?? 0)}
              </b>
            </p>
          ))}
          {overview.cycles.length === 0 && <p>No two areas import each other.</p>}
        </div>
      </div>
      <p className="cd-quiet cd-mx-foot">
        {ids.length} of {fmt(overview.areas.length)} areas. Pairs under {MATRIX_FLOOR} imports stay blank.
      </p>
    </section>
  );
}

interface RowProps {
  row: string;
  ids: string[];
  imports: ReadonlyMap<string, number>;
  cycles: ReadonlySet<string>;
  hub: string | null;
  nameOf: (id: string) => string;
  current: boolean;
  onSelect: (id: string) => void;
}

function Row({ row, ids, imports, cycles, hub, nameOf, current, onSelect }: RowProps) {
  return (
    <>
      <button type="button" className="cd-mx-rl" data-hub={row === hub || undefined} aria-current={current ? 'true' : undefined} onClick={() => onSelect(row)}>
        {nameOf(row)}
      </button>
      {ids.map((col) => {
        if (col === row) return <span key={col} className="cd-x" data-self aria-hidden="true" />;
        const raw = imports.get(`${row}>${col}`) ?? 0;
        const n = raw >= MATRIX_FLOOR ? raw : 0;
        return (
          <span
            key={col}
            className="cd-x"
            data-s={shade(n)}
            data-cycle={n && cycles.has(`${row}>${col}`) ? true : undefined}
            data-hub={col === hub ? (n ? 'cell' : 'col') : undefined}
            title={`${nameOf(row)} imports ${nameOf(col)}: ${fmt(raw)}`}
          >
            {n >= LABEL_AT ? n : ''}
          </span>
        );
      })}
    </>
  );
}
