import { useEffect, useMemo, useRef, type CSSProperties } from 'react';
import type { ReviewPair } from '../../lib/api.js';
import { namedText } from '../../lib/plainText.js';
import { DIFF_WORD_CAP, wordDiff, type DiffRun } from './diff.js';
import { ActButton, Keys, MemoryMeta, percent, type Action } from './parts.js';

/** The highlighter strokes go down one after another, all down by this. */
const STROKE_STAGGER_MS = 30;
const STROKE_CAP_MS = 400;

type Diff = ReturnType<typeof wordDiff>;

function compare({ a, b, identical }: ReviewPair): Diff {
  const shown = wordDiff(namedText(a), namedText(b));
  // They differ, but not in what is left without Markdown marks: show the texts as they are.
  return shown.changed || identical ? shown : wordDiff(namedText(a, String), namedText(b, String));
}

function headline(queue: 'contradictions' | 'duplicates', { sharedWordRatio, identical }: ReviewPair, { changed }: Diff): string {
  if (identical && changed === 0) return 'The same note, stored twice';
  if (queue === 'duplicates') return 'Nearly the same note';
  return sharedWordRatio >= 0.6 ? 'These look like the same note' : 'Do these really disagree?';
}

function why(queue: 'contradictions' | 'duplicates', item: ReviewPair, { changed, cut }: Diff): string {
  const strength = item.strength.toFixed(2);
  if (item.identical && changed === 0) {
    return queue === 'contradictions'
      ? `Engram linked these as contradicting (strength ${strength}), but the text is identical. Keep one and the other is archived.`
      : `Engram linked these as near-duplicates (similarity ${strength}). The text is identical. Keep one and the other is archived.`;
  }
  const linked = queue === 'contradictions'
    ? `Engram linked these as contradicting (strength ${strength}).`
    : `Engram linked these as near-duplicates (similarity ${strength}).`;
  if (changed === 0) {
    return `${linked} They differ in something this card does not show, such as a hidden password. Open both before you keep one; the other is archived.`;
  }
  const differ = queue === 'contradictions'
    ? `${percent(item.sharedWordRatio)} of their words are shared; the highlighted words are where they differ.`
    : 'The highlighted words differ.';
  return `${linked} ${differ}${cut ? ` Only ${DIFF_WORD_CAP} words are compared, so read the rest yourself.` : ''} Keeping one archives the other.`;
}

function Body({ runs }: { runs: DiffRun[] }) {
  let stroke = 0;
  const body = useRef<HTMLParagraphElement>(null);
  // A long text scrolls in its card: start where the first difference can be seen.
  useEffect(() => {
    const el = body.current;
    const mark = el?.querySelector('mark');
    if (!el || !mark) return;
    const below = mark.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom;
    if (below > 0) el.scrollTop += below + el.clientHeight / 2;
  }, [runs]);
  return (
    <p className="rv-body" ref={body}>
      {runs.map((run, i) => {
        if (!run.changed) return <span key={i}>{run.text}</span>;
        const delay = Math.min(stroke++ * STROKE_STAGGER_MS, STROKE_CAP_MS);
        return (
          <mark key={i} className="rv-hl" style={{ '--d': `${delay}ms` } as CSSProperties}>
            {run.text}
          </mark>
        );
      })}
    </p>
  );
}

/**
 * Two memories side by side, the words that differ under the highlighter.
 * Keep one (the other is archived), or leave both.
 */
export default function PairCard({
  queue,
  item,
  position,
  busy,
  onAct,
}: {
  queue: 'contradictions' | 'duplicates';
  item: ReviewPair;
  position: string;
  busy: boolean;
  onAct: (action: Action) => void;
}) {
  const diff = useMemo(() => compare(item), [item]);
  const leave = queue === 'contradictions' ? 'Not a contradiction' : 'Keep both';

  return (
    <>
      <div className="rv-card-head">
        <h2 className="rv-h">{headline(queue, item, diff)}</h2>
        <span className="rv-pos">{position}</span>
      </div>
      <p className="rv-why">{why(queue, item, diff)}</p>

      <div className="rv-pair">
        <section className="rv-col" data-side="a" aria-label="First memory">
          <MemoryMeta memory={item.a} label="the first memory" />
          <Body runs={diff.a} />
          <ActButton label="Keep this one" keyName="1" onClick={() => onAct('keepA')} disabled={busy} />
        </section>
        <section className="rv-col" data-side="b" aria-label="Second memory">
          <MemoryMeta memory={item.b} label="the second memory" />
          <Body runs={diff.b} />
          <ActButton label="Keep this one" keyName="2" onClick={() => onAct('keepB')} disabled={busy} />
        </section>
      </div>

      <div className="rv-actions">
        <ActButton label={leave} keyName="d" kind={queue === 'contradictions' ? 'pri' : 'sec'} onClick={() => onAct('dismiss')} disabled={busy} />
        <Keys keys={[['j', 'next'], ['k', 'back'], ['o', 'open'], ['x', 'select']]} />
      </div>
    </>
  );
}
