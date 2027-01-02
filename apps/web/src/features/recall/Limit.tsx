import { useMemo, type CSSProperties } from 'react';
import { useMapStore } from '../map/mapStore.js';
import { aboutChars, answerOrder, CHARS_PER_TOKEN, LIMIT_MAX, LIMIT_MIN, LIMIT_STEP, setLimit, useRecall } from './recallStore.js';
import './recall.css';

const MAX_CHARS = LIMIT_MAX * CHARS_PER_TOKEN;
const TICKS = Array.from({ length: 9 }, (_, i) => (i * MAX_CHARS) / 8);
const at = (chars: number) => `${(100 * chars) / MAX_CHARS}%`;

/**
 * The strip under the map while an answer is shown: each memory as long as
 * the room it takes, and the limit to drag through them. What no longer fits
 * is outlined at once; the server then says what the answer is.
 */
export default function Limit() {
  const limit = useRecall((s) => s.limit);
  const data = useRecall((s) => s.data);
  const currentId = useMapStore((s) => s.focusId);
  const limitChars = limit * CHARS_PER_TOKEN;
  const { given, pieces, used } = useMemo(() => {
    const { given, left } = answerOrder(data);
    let from = 0;
    const pieces = [...given, ...left].map((item, i) => {
      const piece = { item, from, number: i < given.length ? i + 1 : null };
      from += item.chars;
      return piece;
    });
    return { given, pieces: pieces.filter((p) => p.from < MAX_CHARS), used: given.reduce((sum, item) => sum + item.chars, 0) };
  }, [data]);
  return (
    <div className="rc-limit">
      <header>
        <h2>{given.length > 0 ? `The memories take about ${aboutChars(used)} characters` : 'How long the answer may be'}</h2>
        <span>limit {aboutChars(limitChars)}</span>
        <span className="rc-limit-hint">Drag the limit: what does not fit drops out</span>
      </header>
      <div className="rc-bar" style={{ '--at': at(limitChars) } as CSSProperties}>
        <div className="rc-pieces" aria-hidden="true">
          {pieces.map(({ item, from, number }) => (
            <i
              key={item.id}
              // The first is given even when it alone is longer than the limit.
              data-in={(number !== null && (number === 1 || from + item.chars <= limitChars)) || undefined}
              data-current={item.id === currentId || undefined}
              style={{ left: at(from), width: at(Math.min(item.chars, MAX_CHARS - from)) }}
            >
              <span>{number}</span>
            </i>
          ))}
        </div>
        <b className="rc-handle" aria-hidden="true" />
        <input
          type="range"
          min={0}
          max={LIMIT_MAX}
          step={LIMIT_STEP}
          value={limit}
          aria-label="Longest answer"
          aria-valuetext={`${limitChars.toLocaleString('en-US')} characters${data ? `, ${given.length} memories fit` : ''}`}
          onChange={(event) => setLimit(Math.max(LIMIT_MIN, Number(event.target.value)))}
        />
      </div>
      <div className="rc-ticks" aria-hidden="true">
        {TICKS.map((chars) => (
          <span key={chars} style={{ left: at(chars) }}>
            {chars.toLocaleString('en-US')}
          </span>
        ))}
      </div>
    </div>
  );
}
