import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useRouteStore } from '../../shell/routeStore.js';
import { useMemoryStore } from '../../store/memoryStore.js';
import { useNeuralStore } from '../../store/neuralStore.js';
import { keyOf } from '../../lib/keys.js';
import { formatShortDate } from '../../lib/dates.js';
import { namedText, toPlainText } from '../../lib/plainText.js';
import type { RecallItem } from '../../lib/api.js';
import Cue from '../list/Cue.js';
import Grab, { useSnap } from '../list/Grab.js';
import { useMapStore } from '../map/mapStore.js';
import { answerOrder, explain, forgetAnswer, leaveAnswer, useRecall } from './recallStore.js';
import { contextSpans, memorySpan } from './routeLayout.js';
import './recall.css';

const TABS = [
  { tab: 'why', label: 'Why these' },
  { tab: 'exact', label: 'Exact text' },
] as const;
type Tab = (typeof TABS)[number]['tab'];
/** The title of a memory in the answer; the rest of its text is one click away. */
const TITLE_MAX = 110;

/**
 * The answer, in the right column: what an AI that asks this would be told,
 * in order, and why each memory is in it. The map marks the same memories with
 * the same numbers (`marks` in recallStore.ts), and the strip under it holds
 * the limit. The question is in the one field of the window.
 */
export default function RecallView({ onStore }: { onStore: () => void }) {
  const query = useRouteStore((s) => s.route.params.q ?? '').trim();
  const records = useMemoryStore((s) => s.records);
  const projectFilter = useMemoryStore((s) => s.projectFilter);
  const model = useMapStore((s) => s.model);
  const currentId = useMapStore((s) => s.focusId);
  const { setHover, setFocus } = useMapStore.getState();
  const hoverId = useMapStore((s) => s.hoverId);
  const selectNeuron = useNeuralStore((s) => s.selectNeuron);
  const { status, error, data } = useRecall();
  const snap = useSnap((s) => s.snap);
  const [tab, setTab] = useState<Tab>('why');
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const sheet = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setFocus(null);
    if (query) void explain(query, projectFilter);
    else forgetAnswer();
  }, [query, projectFilter, setFocus]);
  useEffect(() => setCopied('idle'), [data]);
  useEffect(
    () => () => {
      forgetAnswer();
      setHover(null);
      setFocus(null);
    },
    [setHover, setFocus]
  );

  const { given, left } = useMemo(() => answerOrder(data), [data]);
  const spans = useMemo(() => (data ? contextSpans(data) : []), [data]);
  // What the AI is given of each memory; of one left out, what the dashboard has.
  const texts = useMemo(
    () =>
      new Map(
        (data?.items ?? []).map((item) => {
          const span = memorySpan(data!.context, item);
          const record = records.find((r) => r.id === item.id);
          const node = model?.nodes[model.at.get(item.id) ?? -1];
          const text = span ? toPlainText(data!.context.slice(span.textStart, span.end)) : record ? namedText(record) : node?.label;
          return [item.id, text || `Memory ${item.id}`];
        })
      ),
    [data, records, model]
  );
  const offMap = model ? given.filter((item) => !model.at.has(item.id)).length : 0;
  const tooLong = data !== null && data.budget.usedTokens > data.budget.maxTokens;

  // The row of the memory that is current (by key, or by its number on the map) is brought into view.
  useEffect(() => {
    if (!currentId) return;
    [...(panel.current?.querySelectorAll<HTMLElement>('[data-memory]') ?? [])]
      .find((el) => el.dataset.memory === currentId)
      ?.scrollIntoView({ block: 'nearest' });
  }, [currentId, tab]);

  const copy = useCallback(async () => {
    if (!data?.context) return;
    try {
      await navigator.clipboard.writeText(data.context);
      setCopied('copied');
    } catch {
      setCopied('failed');
      setTab('exact');
    }
  }, [data]);

  // While the answer is open its keys work wherever the focus is, except in a field and under an open memory.
  const lastKey = useRef({ key: '', at: 0 });
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement;
      const key = keyOf(event);
      const previous = lastKey.current;
      lastKey.current = { key, at: Date.now() };
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (target.closest?.('textarea, select, [contenteditable="true"], input:not([type="range"])') || document.querySelector('[aria-modal="true"]')) return;
      // The second key of a `g` jump is the window's.
      if (previous.key === 'g' && Date.now() - previous.at < 1200) return;
      if ((key === 'j' || key === 'k') && given.length > 0) {
        const at = given.findIndex((item) => item.id === currentId);
        const next = at === -1 ? (key === 'j' ? 0 : given.length - 1) : (at + (key === 'j' ? 1 : -1) + given.length) % given.length;
        setHover(null);
        setFocus(given[next]!.id);
        // Enter on a button presses that button: stepping leaves it for the panel, where Enter opens the memory.
        panel.current?.focus({ preventScroll: true });
      } else if (key === 'c' && data?.context) void copy();
      else if (event.key === 'Enter' && currentId && target === panel.current) selectNeuron(currentId);
      else if (event.key === 'Escape') leaveAnswer();
      else return;
      event.preventDefault();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [given, data, currentId, copy, selectNeuron, setFocus, setHover]);

  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = event.key === 'Home' ? 'why' : event.key === 'End' ? 'exact' : ['ArrowLeft', 'ArrowRight'].includes(event.key) ? (tab === 'why' ? 'exact' : 'why') : null;
    if (!next) return;
    event.preventDefault();
    setTab(next);
    document.getElementById(`rc-tab-${next}`)?.focus();
  };

  const row = (item: RecallItem, number: number | null) => (
    <Row
      key={item.id}
      item={item}
      number={number}
      text={texts.get(item.id)!}
      current={item.id === currentId}
      hovered={item.id === hoverId}
      onCurrent={() => setFocus(item.id === currentId ? null : item.id)}
      onHover={(on) => setHover(on ? item.id : null)}
      onOpen={() => selectNeuron(item.id)}
    />
  );

  const head = !data
    ? 'What my AI would be told'
    : given.length === 0
      ? 'No memories to hand back'
      : `Your AI would get ${given.length} ${given.length === 1 ? 'memory' : 'memories'}`;

  return (
    <section ref={sheet} className="mp-sheet rc-view" data-snap={snap} aria-labelledby="rc-title">
      <Grab sheet={sheet} label="Raise or lower the answer" />
      <header className="mp-head">
        <h2 id="rc-title">{head}</h2>
        <p aria-live="polite">
          {status === 'loading' && !data
            ? 'Finding the memories your AI would receive…'
            : !query
              ? 'Type a question in the field on top, as your AI might ask it, to see which memories it would receive.'
              : data &&
                (given.length === 0
                  ? `For “${query}” your AI would get no memories back.`
                  : `${left.length > 0 ? `${data.candidates} matched, these were taken` : 'Everything that matched is in it'}. Found in ${data.latencyMs}\u00a0ms.`)}
        </p>
        {tooLong && <p>The first memory is always given, even when it alone is longer than the limit.</p>}
        {offMap > 0 && <p>{offMap === 1 ? '1 of them has' : `${offMap} of them have`} no place on the map yet, but the answer holds {offMap === 1 ? 'it' : 'them'}.</p>}
        {data && given.length === 0 && (
          <button type="button" className="at-btn sec" onClick={onStore}>
            Store a memory
          </button>
        )}
        {status === 'error' && (
          <div role="alert">
            <p>Recall failed: {error}</p>
            <button type="button" className="at-btn sec" onClick={() => void explain(query, projectFilter)}>
              Try again
            </button>
          </div>
        )}
      </header>

      {data && data.items.length > 0 && (
        <>
          <div className="mp-tabs" role="tablist" aria-label="Answer" onKeyDown={onTabKey}>
            {TABS.map((t) => (
              <button
                key={t.tab}
                type="button"
                role="tab"
                id={`rc-tab-${t.tab}`}
                aria-controls="rc-panel"
                aria-selected={tab === t.tab}
                tabIndex={tab === t.tab ? 0 : -1}
                onClick={() => setTab(t.tab)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div ref={panel} className="mp-body" role="tabpanel" id="rc-panel" aria-labelledby={`rc-tab-${tab}`} tabIndex={0} aria-busy={status === 'loading'}>
            {copied === 'failed' && (
              <p role="alert" className="rc-blocked">
                The browser blocked the clipboard. Select the text below and copy it.
              </p>
            )}
            {tab === 'why' ? (
              <>
                <ol aria-label="Memories given, in order">{given.map((item, i) => row(item, i + 1))}</ol>
                {left.length > 0 && (
                  <>
                    <h3 className="rc-left" id="rc-left">
                      Matched, but left out
                      <span>{left.length}</span>
                    </h3>
                    <ol aria-labelledby="rc-left">{left.map((item) => row(item, null))}</ol>
                  </>
                )}
              </>
            ) : (
              <pre className="rc-exact" aria-label="Exact text">
                {spans.map((part, i) =>
                  part.id === null ? (
                    part.text
                  ) : (
                    <span
                      key={i}
                      role="button"
                      tabIndex={0}
                      data-memory={part.id}
                      data-current={part.id === currentId || part.id === hoverId || undefined}
                      aria-label={`Open memory ${part.id}`}
                      // A click that ends a selection is for the text, not for the memory.
                      onClick={() => window.getSelection()?.isCollapsed !== false && selectNeuron(part.id)}
                      onFocus={() => setFocus(part.id)}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        event.preventDefault();
                        selectNeuron(part.id);
                      }}
                      onMouseEnter={() => setHover(part.id)}
                      onMouseLeave={() => setHover(null)}
                    >
                      {part.text}
                    </span>
                  )
                )}
              </pre>
            )}
            <Cue />
          </div>
        </>
      )}

      <footer className="mp-foot">
        {data?.context && (
          <button type="button" className="at-btn sec" aria-keyshortcuts="c" onClick={() => void copy()}>
            {copied === 'copied' ? 'Copied' : 'Copy text'}
            <kbd aria-hidden="true">C</kbd>
          </button>
        )}
        <button type="button" className="at-btn sec" aria-keyshortcuts="Escape" onClick={leaveAnswer}>
          Show everything
          <kbd aria-hidden="true">Esc</kbd>
        </button>
      </footer>
      <p className="at-sr" aria-live="polite">
        {copied === 'copied' ? 'The text is copied.' : currentId ? texts.get(currentId)?.slice(0, 80) : ''}
      </p>
    </section>
  );
}

/** One memory of the answer. Current, it says all the server says about why it is here. */
function Row({
  item,
  number,
  text,
  current,
  hovered,
  onCurrent,
  onHover,
  onOpen,
}: {
  item: RecallItem;
  /** Its place in the answer, which is also its number on the map; null when it was left out. */
  number: number | null;
  text: string;
  current: boolean;
  hovered: boolean;
  onCurrent: () => void;
  onHover: (on: boolean) => void;
  onOpen: () => void;
}) {
  const node = useMapStore((s) => s.model?.nodes[s.model.at.get(item.id) ?? -1]);
  const more = `rc-more-${item.id}`;
  const percent = (share: number) => `${Math.round(share * 100)}%`;
  const why = number === null ? (item.reason === 'over_budget' ? 'longer than the room left' : 'not included') : item.via === 'graph' ? 'through a link' : 'by meaning';
  return (
    <li className="rc-row" data-memory={item.id} data-current={current || undefined} data-hover={hovered || undefined} onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)}>
      <button type="button" aria-expanded={current} aria-controls={current ? more : undefined} onClick={onCurrent}>
        <span className="rc-num" data-left={number === null || undefined}>
          {number}
        </span>
        <span className="rc-row-main">
          <span className="rc-row-t">{text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX).trimEnd()}…` : text}</span>
          <span className="rc-why">
            <span className="rc-score" aria-hidden="true">
              <i style={{ width: percent(Math.min(1, item.score)) }} />
            </span>
            <span>
              {why}
              {node && `, ${formatShortDate(node.createdAt)}`}
            </span>
          </span>
        </span>
      </button>
      {current && (
        <div className="rc-more" id={more}>
          {text.length > TITLE_MAX && <p>{text}</p>}
          <dl className="mm-kv">
            <dt>Close in meaning</dt>
            <dd>{percent(item.similarity)}</dd>
            {item.via === 'graph' && (
              <>
                <dt>Found</dt>
                <dd>through a link</dd>
              </>
            )}
            {node && (
              <>
                <dt>Importance</dt>
                <dd>{percent(node.importance)}</dd>
              </>
            )}
            <dt title="Meaning, age, importance and use together">Overall score</dt>
            <dd>{percent(item.score)}</dd>
            <dt>{number === null ? 'Would take' : 'Takes'}</dt>
            <dd>{item.chars.toLocaleString('en-US')} characters</dd>
          </dl>
          <button type="button" className="mm-quiet" onClick={onOpen}>
            Open memory
          </button>
        </div>
      )}
    </li>
  );
}
