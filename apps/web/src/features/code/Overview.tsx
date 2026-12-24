import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type CodeOverview } from '../../lib/api.js';
import { keyOf } from '../../lib/keys.js';
import { useRouteStore } from '../../shell/routeStore.js';
import { Icon } from '../../shell/icons.js';
import AreaTable from './AreaTable.js';
import ImportMatrix from './ImportMatrix.js';
import AreaInspector from './AreaInspector.js';
import SearchPanel, { type SearchResult } from './SearchPanel.js';
import { messageOf, useCodeStore } from './codeStore.js';
import { showToast } from '../../shell/Toasts.js';
import { Hint, Ring, areaHref, fmt, hitHref, ignoreKey, plural, pressKey } from './parts.js';

/** Areas listed before "Show more". */
export const FIRST_AREAS = 18;
/** The pause after typing before the search runs. */
const SEARCH_DELAY_MS = 250;
export const SEARCH_LABEL = 'Search code';

interface Props {
  ns: string;
  overview: CodeOverview;
}

/** What the lede says: how to read the table, or what the search found. */
export function searchNote(result: SearchResult | null, hits: ReadonlyMap<string, number> | null): string {
  if (!result || !hits) return 'Each area is one folder name found across layers. Shade is file count; the last column counts linked memories.';
  if (result.hits.length === 0) {
    return result.suggestions.length ? `Nothing is named ${result.q}. The near names share its parts.` : `Nothing is named ${result.q}.`;
  }
  return `${plural(result.hits.length, 'match', 'matches')} in ${plural(hits.size, 'area')}. Areas without one step back.`;
}

/** The search field and its answer, run as you type. */
function useCodeSearch(ns: string) {
  const [q, setQ] = useState('');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const query = q.trim();
    setError(null);
    if (query.length < 2) {
      setResult(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      api
        .codeSearch(ns, query)
        .then((res) => live && setResult({ q: query, ...res }))
        .catch((err: unknown) => live && setError(messageOf(err)));
    }, SEARCH_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ns, q]);
  return { q, setQ, result, error };
}

/**
 * The Code overview: every area by layer on the left, the imports between the
 * busiest areas beside it, and the selected area (or the search) in the
 * inspector on the right.
 */
export default function Overview({ ns, overview }: Props) {
  const navigate = useRouteStore((s) => s.navigate);
  const { q, setQ, result, error } = useCodeSearch(ns);
  const [showAll, setShowAll] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const { areas, suggestions } = overview;
  const layers = overview.layers.filter((l) => areas.some((a) => a.cells[l]?.files));
  const shown = showAll ? areas : areas.slice(0, FIRST_AREAS);
  const fallback = suggestions[0]?.a ?? areas[0]?.id ?? null;
  const selectedId = picked && areas.some((a) => a.id === picked) ? picked : fallback;
  const selected = areas.find((a) => a.id === selectedId) ?? null;
  const nameOf = (id: string) => areas.find((a) => a.id === id)?.name ?? id;

  const pairs = useMemo(() => {
    const byId = new Map(areas.map((a) => [a.id, a.name]));
    const map = new Map<string, string>();
    for (const s of suggestions) {
      map.set(s.a, byId.get(s.b) ?? s.b);
      map.set(s.b, byId.get(s.a) ?? s.a);
    }
    return map;
  }, [areas, suggestions]);

  const hits = useMemo(() => {
    if (!result) return null;
    const map = new Map<string, number>();
    for (const h of result.hits) if (h.area) map.set(h.area, (map.get(h.area) ?? 0) + 1);
    return map;
  }, [result]);

  // j/k move, Enter opens, and the inspector's lettered buttons answer their keys.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (ignoreKey(event)) return;
      const at = shown.findIndex((a) => a.id === selectedId);
      const move = (by: number) => setPicked(shown[Math.max(0, Math.min(shown.length - 1, at + by))]?.id ?? null);
      const best = result?.hits[0];
      const handlers: Record<string, () => void> = {
        j: () => move(1),
        k: () => move(-1),
        Enter: () => {
          if (best) navigate(hitHref(best));
          else if (selectedId) navigate(areaHref(selectedId));
        },
        Escape: () => setQ(''),
      };
      const key = keyOf(event);
      const handler = handlers[key];
      if (handler) {
        if (event.key === 'Escape' && !q) return;
        event.preventDefault();
        handler();
      } else if (['m', 'r', 'x'].includes(key) && pressKey(key)) {
        event.preventDefault();
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [shown, selectedId, result, q, setQ, navigate]);

  const searching = Boolean(result);
  return (
    <div className="cd cd-ov" data-searching={searching || undefined}>
      <div className="cd-main">
        <header className="cd-head">
          <div className="cd-title-row">
            <h1 className="cd-title">Code</h1>
            <p className="cd-count">
              <b>{fmt(areas.length)}</b> areas
            </p>
            <span className="cd-chip" data-inferred>
              Inferred from folder names
            </span>
          </div>
          <label className="cd-find" data-on={q ? true : undefined}>
            <Icon name="search" size={18} />
            <input
              ref={inputRef}
              type="search"
              aria-label={SEARCH_LABEL}
              placeholder="Find a symbol or file"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && q) {
                  e.preventDefault();
                  setQ('');
                }
                if (e.key === 'Enter' && result?.hits[0]) navigate(hitHref(result.hits[0]));
              }}
            />
            {q ? <kbd>esc</kbd> : <kbd>/</kbd>}
          </label>
          <p className="cd-lede">
            {searchNote(result, hits)}
          </p>
          {error && (
            <p className="cd-error" role="alert">
              Search failed: {error}
            </p>
          )}
        </header>

        {!searching && <PhoneSuggestion ns={ns} overview={overview} />}

        <div className="cd-ov-body">
          <div className="cd-tbl-wrap">
            <AreaTable
              areas={shown}
              layers={layers}
              selectedId={selectedId}
              onSelect={(id) => (window.matchMedia?.('(max-width: 720px)').matches ? navigate(areaHref(id)) : setPicked(id))}
              onOpen={(id) => navigate(areaHref(id))}
              hits={hits}
              pairs={pairs}
            />
            {areas.length > FIRST_AREAS && (
              <button type="button" className="cd-more" onClick={() => setShowAll((v) => !v)}>
                {showAll ? 'Show the largest only' : `Show ${fmt(areas.length - FIRST_AREAS)} more areas, smallest last`}
              </button>
            )}
          </div>
          <ImportMatrix overview={overview} selectedId={selectedId} onSelect={setPicked} />
        </div>

        <footer className="cd-foot">
          <p className="cd-key">
            <span>Files</span>
            <span className="cd-ramp" aria-hidden="true">
              {[1, 2, 3, 4, 5].map((s) => (
                <i key={s} data-s={s} />
              ))}
            </span>
            <span>1 → 200+</span>
            <Ring />
            <span>linked memories</span>
          </p>
          <p className="cd-hints">
            <Hint keys={['j', 'k']}>move</Hint>
            <Hint keys={['↵']}>open</Hint>
            {suggestions.length > 0 && <Hint keys={['m']}>merge</Hint>}
            <Hint keys={['r']}>rename</Hint>
            <Hint keys={['/']}>search</Hint>
          </p>
        </footer>
      </div>

      <aside className="cd-insp" aria-label={searching ? 'Search results' : 'Selected area'}>
        {result ? <SearchPanel result={result} nameOf={nameOf} /> : selected && <AreaInspector ns={ns} overview={overview} area={selected} onChanged={setPicked} />}
      </aside>
    </div>
  );
}

/** On a phone the inspector is gone; the first merge suggestion sits over the list instead. */
function PhoneSuggestion({ ns, overview }: { ns: string; overview: CodeOverview }) {
  const changeAreas = useCodeStore((s) => s.changeAreas);
  const [busy, setBusy] = useState(false);
  const suggestion = overview.suggestions[0];
  if (!suggestion) return null;
  const nameOf = (id: string) => overview.areas.find((a) => a.id === id)?.name ?? id;
  const run = async (action: 'merge' | 'keep_apart') => {
    setBusy(true);
    try {
      await changeAreas(ns, { action, a: suggestion.a, b: suggestion.b });
      showToast(action === 'merge' ? `Merged ${nameOf(suggestion.b)} into ${nameOf(suggestion.a)}` : 'Kept apart');
    } catch (err) {
      showToast(`Could not change the area: ${messageOf(err)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="cd-callout cd-phone-only">
      <h3>
        {nameOf(suggestion.a)} and {nameOf(suggestion.b)} look like one feature
      </h3>
      <p>{suggestion.reason}</p>
      <div className="cd-btns">
        <button type="button" className="at-btn" disabled={busy} onClick={() => void run('merge')}>
          Merge into {nameOf(suggestion.a)}
        </button>
        <button type="button" className="at-btn sec" disabled={busy} onClick={() => void run('keep_apart')}>
          Keep apart
        </button>
      </div>
    </div>
  );
}
