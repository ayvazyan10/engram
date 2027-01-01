import { Icon } from '../../shell/icons.js';
import { TypeMark } from '../memory/MemoryRow.js';
import { LENSES, type Lens } from './lenses.js';

/** The lens switch: three pressed-or-not buttons, word and icon. */
export function LensBar({ lens, onLens }: { lens: Lens; onLens: (lens: Lens) => void }) {
  return (
    <div className="mp-lens" role="group" aria-label="Lens">
      {LENSES.map((l) => (
        <button key={l.lens} type="button" aria-pressed={lens === l.lens} title={l.hint} onClick={() => onLens(l.lens)}>
          <Icon name={l.icon} size={16} />
          <span>{l.label}</span>
        </button>
      ))}
    </div>
  );
}

/** Zoom in, out, and back to the whole map. The keys are +, - and 0. */
export function ZoomControls({ onZoom, onFit }: { onZoom: (factor: number) => void; onFit: () => void }) {
  return (
    <div className="mp-zoom" role="group" aria-label="Zoom">
      <button type="button" aria-label="Zoom in" aria-keyshortcuts="+" onClick={() => onZoom(1.5)}>
        +
      </button>
      <button type="button" aria-label="Zoom out" aria-keyshortcuts="-" onClick={() => onZoom(1 / 1.5)}>
        −
      </button>
      <button type="button" aria-label="Fit the whole map" aria-keyshortcuts="0" onClick={onFit}>
        <Icon name="compass" size={18} />
      </button>
    </div>
  );
}

/**
 * What the marks mean: type is a shape as well as a colour, hollow is a
 * reflection, the stud is protected, and how far to trust a distance. The
 * Faults lens adds the line and how many are drawn.
 */
export function Legend({ note, faults }: { note: string; faults: string | null }) {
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
        {faults !== null && (
          <li>
            <svg width="22" height="12" viewBox="0 0 22 12" aria-hidden="true" className="mp-fault-mark">
              <path d="M1 9c5-1 6-6 10-6s6 4 10 2" />
            </svg>
            Contradiction
          </li>
        )}
      </ul>
      {faults !== null ? (
        <p>{faults}</p>
      ) : (
        <details>
          <summary>How to read it</summary>
          <p>{note} Size is importance; faded marks are fading from memory, a dot marks a protected one.</p>
        </details>
      )}
    </div>
  );
}
