import { useRef, type ReactNode } from 'react';
import { TypeMark } from '../memory/MemoryRow.js';
import { LENSES, type Lens } from './lenses.js';

/** The lens switch: pressed-or-not buttons, with how many memories New and Used would show. */
export function LensBar({ lens, counts, onLens }: { lens: Lens; counts: Partial<Record<Lens, number>>; onLens: (lens: Lens) => void }) {
  return (
    <div className="mp-lens" role="group" aria-label="Lens">
      {LENSES.map((l) => (
        <button key={l.lens} type="button" data-lens={l.lens} aria-pressed={lens === l.lens} title={l.hint} onClick={() => onLens(l.lens)}>
          {l.label}
          {counts[l.lens] !== undefined && <small>{counts[l.lens]!.toLocaleString('en-US')}</small>}
        </button>
      ))}
    </div>
  );
}

/** The map's views that have no place on the switch, behind one button that names the open one. */
export function ViewMenu({ views, active, onView }: { views: readonly { id: string; label: string }[]; active: string | null; onView: (id: string) => void }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const close = () => {
    if (menu.current) menu.current.open = false;
  };
  return (
    <details
      ref={menu}
      className="mp-more-views"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) close();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !menu.current?.open) return;
        // Escape closes this menu alone, not the open memory behind it.
        event.preventDefault();
        close();
        menu.current.querySelector('summary')!.focus();
      }}
    >
      <summary data-on={active !== null || undefined}>
        {views.find((v) => v.id === active)?.label ?? 'More views'}
        <Glyph d="M4.5 6.5 8 10l3.5-3.5" />
      </summary>
      <div role="group" aria-label="View">
        {views.map((view) => (
          <button
            key={view.id}
            type="button"
            aria-pressed={active === view.id}
            onClick={() => {
              close();
              onView(view.id);
            }}
          >
            {view.label}
          </button>
        ))}
      </div>
    </details>
  );
}

function Glyph({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" strokeWidth="1.5" className="mp-glyph" aria-hidden="true" focusable="false">
      <path d={d} />
    </svg>
  );
}

/** Zoom in, out, and back to the whole map (+, - and 0). A relief can be turned (Q) and seen from above (T) as well. */
export function ZoomControls({
  onZoom,
  onFit,
  onTurn,
  fromAbove,
  onAbove,
}: {
  onZoom: (factor: number) => void;
  onFit: () => void;
  /** Left out on the flat map. */
  onTurn?: () => void;
  fromAbove?: boolean;
  onAbove?: () => void;
}) {
  return (
    <div className="mp-zoom" role="group" aria-label="Zoom">
      <button type="button" aria-label="Zoom in" aria-keyshortcuts="+" title="Zoom in (+)" onClick={() => onZoom(1.5)}>
        <Glyph d="M8 3v10M3 8h10" />
      </button>
      <button type="button" aria-label="Zoom out" aria-keyshortcuts="-" title="Zoom out (-)" onClick={() => onZoom(1 / 1.5)}>
        <Glyph d="M3 8h10" />
      </button>
      <button type="button" data-fit aria-label="Fit the whole map" aria-keyshortcuts="0" title="Fit the whole map (0)" onClick={onFit}>
        <Glyph d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
      </button>
      {onTurn && (
        <>
          <i />
          <button type="button" aria-label="Turn the map" aria-keyshortcuts="Q" title="Turn the map (Q)" onClick={onTurn}>
            <Glyph d="M13 5.5A5.7 5.7 0 1 0 13.7 9M13.5 2v3.7H9.8" />
          </button>
          <button type="button" aria-label="See it from above" aria-keyshortcuts="T" aria-pressed={fromAbove} title="See it from above (T)" onClick={onAbove}>
            <Glyph d="M3 3h10v10H3zM3 8h10M8 3v10" />
          </button>
        </>
      )}
    </div>
  );
}

/**
 * What the flat map's marks mean: type is a shape as well as a shade, hollow is
 * a reflection, the stud is protected, and how far to trust a distance. The
 * Faults lens adds the line and how many are drawn.
 */
export function FlatLegend({ note, faults }: { note: string; faults: string | null }) {
  return (
    <div className="mp-legend">
      <ul aria-label="Legend">
        <li>
          <TypeMark type="semantic" size={12} />
          Semantic
        </li>
        <li>
          <TypeMark type="episodic" size={12} />
          Episodic
        </li>
        <li>
          <TypeMark type="procedural" size={12} />
          Procedural
        </li>
        <li>
          <TypeMark type="semantic" hollow size={12} />
          Reflection
        </li>
        {faults !== null && <FaultLine />}
      </ul>
      <Reading faults={faults}>{note} Size is importance; faded marks are fading from memory, a dot marks a protected one.</Reading>
    </div>
  );
}

/** What the relief's pegs say. */
export function ReliefLegend({ note, faults, answer }: { note: string; faults: string | null; answer: boolean }) {
  if (answer) {
    return (
      <div className="mp-legend">
        <ul aria-label="Legend">
          <li data-swatch="asked">Given to your AI, in order</li>
          <li data-swatch="earlier">Matched, left out</li>
          <li data-swatch="rest">Everything else</li>
        </ul>
      </div>
    );
  }
  return (
    <div className="mp-legend">
      <ul aria-label="Legend">
        <li data-swatch="fresh">Stored this week</li>
        <li data-swatch="earlier">Earlier</li>
        <li data-swatch="fading">Fading</li>
        {faults === null ? <li data-swatch="fault">Contradiction</li> : <FaultLine />}
        <li>
          <Glyph d="M2 13.5h12M4 13.5V8.5h3v5M9 13.5v-11h3v11" />
          Taller, more important
        </li>
      </ul>
      <Reading faults={faults}>
        {note} The ground is high where much is known. A square peg is semantic, a round one episodic, a triangle procedural; from
        near, a dot marks a protected memory and a hollow a reflection.
      </Reading>
    </div>
  );
}

/**
 * How to read the galaxy, folded so that it covers none of it; or what is lit
 * there. The Faults lens says its count instead.
 */
export function GalaxyLegend({ asked, faults, truncated, unlinked }: { asked: 'memory' | 'way' | 'answer' | 'search' | null; faults: string | null; truncated: boolean; unlinked: string | null }) {
  const thread = (width: number) => <LinkGlyph><path d="M1 11C4 3 10 11 13 3" strokeWidth={width} /></LinkGlyph>;
  const star = (size: number, halo = 0) => <LinkGlyph><g fill="currentColor" stroke="none"><circle cx="7" cy="7" r={size} /><circle cx="7" cy="7" r={halo} fillOpacity="0.22" /></g></LinkGlyph>;
  if (faults !== null) return <div className="mp-legend" data-night><p>{faults}</p></div>;
  if (asked) {
    return (
      <div className="mp-legend" data-night>
        <ul aria-label="Legend">
          {asked === 'search' ? <li data-swatch="asked">Found</li> : <li data-arc="asked">{thread(2.4)}{asked === 'memory' ? 'Linked directly' : asked === 'way' ? 'The way between the two' : 'How the answer is linked'}</li>}
          {asked === 'memory' && <li>{thread(1)}One step further</li>}
        </ul>
      </div>
    );
  }
  return (
    <div className="mp-legend" data-night>
      <details>
        <summary>How to read it</summary>
        <ul aria-label="Legend">
          <li><LinkGlyph><path d="M7 1v12" /><ellipse cx="7" cy="7" rx="6" ry="2.4" /></LinkGlyph>Nearer the axis, used more</li>
          <li>{thread(1.3)}Outwards, newer</li>
          <li>{star(3.8)}Larger, more important</li>
          <li>{star(2.2, 6)}Brighter, retained better</li>
          <li><LinkGlyph><ellipse cx="5.4" cy="9.6" rx="5" ry="2.2" /><circle cx="11" cy="3" r="2" fill="currentColor" stroke="none" /></LinkGlyph>Off the disc, not linked to it</li>
        </ul>
        <p>
          Each arm is a region. White stars are semantic, soft blue ones episodic, warm ones procedural.
        </p>
      </details>
      {(unlinked || truncated) && <p>{unlinked ? `The links could not be loaded: ${unlinked}` : 'Only the strongest links were returned, so some may be missing.'}</p>}
    </div>
  );
}

/** What the links say, or what the chosen memory, way or search has lit among them. */
export function LinksLegend({ asked, faults }: { asked: 'memory' | 'way' | 'answer' | 'search' | null; faults: string | null }) {
  const arc = (width: number) => <path d="M1 12C2 3 12 3 13 12" strokeWidth={width} />;
  return (
    <div className="mp-legend">
      <ul aria-label="Legend">
        {asked ? (
          <>
            <li data-swatch="asked">{asked === 'way' ? 'The two and the steps between' : asked === 'memory' ? 'The open memory' : asked === 'answer' ? 'Given to your AI' : 'Found'}</li>
            <li data-arc="asked"><LinkGlyph>{arc(2.6)}</LinkGlyph>Linked directly</li>
            {asked === 'memory' && (
              <>
                <li><LinkGlyph>{arc(1.4)}</LinkGlyph>One step further</li>
                <li><Glyph d="M2 13.5h12M4 13.5V8.5h3v5M9 13.5v-11h3v11" />Taller, nearer to it</li>
              </>
            )}
            <li data-swatch="rest">Everything else</li>
          </>
        ) : (
          <>
            <li><LinkGlyph>{arc(3.2)}</LinkGlyph>Thicker road, more links</li>
            <li><LinkGlyph><ellipse cx="7" cy="7" rx="6" ry="3.6" strokeWidth="2" /></LinkGlyph>Region, links to others</li>
            <li><Glyph d="M2 13.5h12M4 13.5V8.5h3v5M9 13.5v-11h3v11" />Taller, more links</li>
            <li data-swatch="lone">Not linked to anything</li>
            <li data-swatch="fault">Contradiction</li>
          </>
        )}
      </ul>
      {faults !== null && <p>{faults}</p>}
    </div>
  );
}

function LinkGlyph({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 14 14" width="14" height="14" className="mp-glyph" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

function FaultLine() {
  return (
    <li>
      <svg width="22" height="12" viewBox="0 0 22 12" aria-hidden="true" className="mp-fault-mark">
        <path d="M1 9c5-1 6-6 10-6s6 4 10 2" />
      </svg>
      Contradiction
    </li>
  );
}

/** Under the Faults lens its count, otherwise how to read the map, for those who ask. */
function Reading({ faults, children }: { faults: string | null; children: ReactNode }) {
  return faults !== null ? (
    <p>{faults}</p>
  ) : (
    <details>
      <summary>How to read it</summary>
      <p>{children}</p>
    </details>
  );
}
