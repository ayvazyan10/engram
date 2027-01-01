import type { CodeSymbolDetail } from '../../lib/api.js';
import { at, fileHref, lineSpan, plural } from './parts.js';

/** What each confidence step means, as the code map ranks a caller. */
export const CONFIDENCE: { value: number; label: string }[] = [
  { value: 0.9, label: 'same file' },
  { value: 0.8, label: 'resolved import' },
  { value: 0.5, label: 'unique name' },
  { value: 0.3, label: 'one of 2–3 candidates' },
];

function confidenceLabel(c: number): string {
  return CONFIDENCE.find((s) => c >= s.value - 0.001)?.label ?? 'a guess';
}

/** Symbol name, then where: "same file" when the caller lives in the file on screen. */
function where(path: string, here: string): string {
  return path === here ? 'same file' : path;
}

export function SymbolHead({ detail }: { detail: CodeSymbolDetail }) {
  const { symbol, callers, unassigned } = detail;
  return (
    <div className="cd-sym-h">
      <span className="cd-quiet">{symbol.symbolKind}</span>
      <h2>{symbol.name}</h2>
      <span className="cd-chip">{lineSpan(symbol.startLine, symbol.endLine)}</span>
      <span className="cd-chip">{plural(callers.length + unassigned, unassigned ? 'possible caller' : 'caller')}</span>
    </div>
  );
}

/** Callers the map had to leave out, so that a short list is not taken for the whole one. */
function Unassigned({ detail: { symbol, callers, unassigned } }: { detail: CodeSymbolDetail }) {
  if (!unassigned) return null;
  return (
    <p className={callers.length ? 'cd-legend' : 'cd-empty'}>
      {plural(unassigned, 'caller')} of {symbol.name} cannot be matched to one definition, because several share this name. Search the code for the name before you change it.
    </p>
  );
}

/** "Who calls it": direct callers, most certain first. */
export function Callers({ detail }: { detail: CodeSymbolDetail }) {
  const { callers, symbol, unassigned } = detail;
  if (callers.length === 0 && unassigned) return <Unassigned detail={detail} />;
  if (callers.length === 0) {
    return <p className="cd-empty">Nothing in the map calls {symbol.name}. It may be an entry point, called by name from outside, or unused.</p>;
  }
  const steps = CONFIDENCE.filter((s) => callers.some((c) => confidenceLabel(c.confidence) === s.label));
  return (
    <>
      <ol className="cd-callers">
        {callers.map((c, i) => (
          <li key={`${c.path}:${c.startLine}:${c.name}`}>
            <a href={fileHref(c.path, c.symbolKind === 'file' ? null : c.name)} title={`${c.symbolKind}, ${at(c.path, c.startLine)}`}>
              <span className="cd-ix">{i + 1}</span>
              <span className="cd-nm">{c.name}</span>
              <span className="cd-where">
                <bdi>{where(c.path, symbol.path)}</bdi>
              </span>
              <span className="cd-conf" style={{ ['--c' as string]: `${Math.round(c.confidence * 100)}%` }}>
                <i aria-hidden="true" />
                {c.confidence.toFixed(1)}
                <span className="at-sr">, {confidenceLabel(c.confidence)}</span>
              </span>
            </a>
          </li>
        ))}
      </ol>
      <p className="cd-legend">
        {steps.map((s) => (
          <span key={s.value}>
            <b>{s.value.toFixed(1)}</b> {s.label}
          </span>
        ))}
      </p>
      <Unassigned detail={detail} />
    </>
  );
}

/** "What a change reaches": everything one and two steps away. */
export function Impact({ detail }: { detail: CodeSymbolDetail }) {
  const levels = [1, 2].map((depth) => detail.impact.filter((i) => i.depth === depth));
  if (detail.impact.length === 0) return <p className="cd-empty">A change here reaches nothing else the map knows about.</p>;
  return (
    <ol className="cd-levels">
      {levels.map((items, i) =>
        items.length ? (
          <li key={i}>
            <span className="cd-depth" aria-hidden="true">
              {i + 1}
            </span>
            <div>
              <p className="cd-level-t">
                <b>{plural(items.length, 'symbol')}</b> {i === 0 ? 'one step away' : 'two steps away'},{' '}
                in {plural(new Set(items.map((x) => x.path)).size, 'file')}
              </p>
              <ul className="cd-chips">
                {items.map((x) => (
                  <li key={`${x.path}:${x.name}`}>
                    <a href={fileHref(x.path, x.kind === 'file' ? null : x.name)} title={`${x.kind} in ${x.path}, via ${x.via}, confidence ${x.confidence.toFixed(1)}`}>
                      {x.name}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          </li>
        ) : null
      )}
    </ol>
  );
}

