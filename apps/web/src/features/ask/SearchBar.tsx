import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../lib/api.js';
import { asMemoryRecord } from '../../hooks/useWebSocket.js';
import { useMapStore } from '../map/mapStore.js';
import { useMemoryStore, type MemoryRecord, type ProjectFilter } from '../../store/memoryStore.js';
import { useRouteStore } from '../../shell/routeStore.js';
import { showMap } from '../../shell/switch/switchStore.js';
import { Icon } from '../../shell/icons.js';
import { explain, leaveAnswer } from '../recall/recallStore.js';
import './ask.css';

/** The search the field asks for, and the looser second pass when it finds
 *  fewer than three (questions in plain words often score under 0.3). */
const TOP_K = 20;
const WEAK_UNDER = 3;
const WEAK_TOP_K = 10;
const WEAK_THRESHOLD = 0.15;
/** Typing pauses this long before the search runs by itself. */
const TYPE_PAUSE_MS = 300;

function records(rows: unknown[]): MemoryRecord[] {
  return rows.map(asMemoryRecord).filter((r): r is MemoryRecord => r !== null);
}

/**
 * One search with its fallback: when the server's usual threshold finds
 * fewer than three memories, ask once more with a lower one and return the
 * extra hits apart, as weaker matches.
 */
export async function searchWithFallback(
  query: string,
  scope: ProjectFilter
): Promise<{ strong: MemoryRecord[]; weaker: MemoryRecord[] }> {
  const strong = records((await api.search(query, TOP_K, undefined, scope)).results);
  if (strong.length >= WEAK_UNDER) return { strong, weaker: [] };
  const seen = new Set(strong.map((r) => r.id));
  const loose = records((await api.search(query, WEAK_TOP_K, undefined, scope, WEAK_THRESHOLD)).results);
  return { strong, weaker: loose.filter((r) => !seen.has(r.id)) };
}

/**
 * The one field of the window, for a search and for a question. It searches as
 * you type (after a short pause) or at once on Enter, and shows the map, where
 * the results are pins and a list. Ask takes the words as a question instead:
 * the map then shows what an AI would be told, the field holds the question,
 * and Enter asks it as it was changed. Escape clears, or leaves the answer. A
 * project change runs an active search again for that project; a region picked
 * ends it, since the map flies there and the list shows that region.
 */
export default function SearchBar() {
  const { searchQuery, isSearching, projectFilter, setSearchQuery, setSearchResults, setSearching, setHighlightedIds } =
    useMemoryStore();
  const asking = useRouteStore((s) => s.route.name === 'recall');
  const question = useRouteStore((s) => (s.route.name === 'recall' ? (s.route.params.q ?? '') : ''));
  const [input, setInput] = useState(asking ? question : searchQuery);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const latest = useRef(0);
  const asked = useRef<string | null>(null);
  const pause = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearPause = () => {
    if (pause.current) clearTimeout(pause.current);
    pause.current = null;
  };

  const run = useCallback(
    async (query: string) => {
      const id = ++latest.current;
      asked.current = query;
      setSearching(true);
      setError(null);
      try {
        const scope = useMemoryStore.getState().projectFilter;
        const { strong, weaker } = await searchWithFallback(query, scope);
        if (id !== latest.current) return;
        // Committed together, and only on success, so a failed search never
        // relabels the last good results with its own words.
        useMemoryStore.setState({
          searchScope: scope, searchQuery: query, searchResults: strong, weakerResults: weaker,
          highlightedIds: new Set([...strong, ...weaker].map((r) => r.id)),
        });
      } catch (err) {
        if (id !== latest.current) return;
        setError(
          err instanceof ApiError && err.status === 0
            ? 'Search failed. Is the Engram server running?'
            : `Search failed: ${err instanceof Error ? err.message : 'unknown error'}`
        );
      } finally {
        if (id === latest.current) {
          asked.current = null;
          setSearching(false);
        }
      }
    },
    [setSearching]
  );

  const clear = useCallback(() => {
    clearPause();
    ++latest.current;
    asked.current = null;
    if (!asking) setInput('');
    setError(null);
    setSearching(false);
    setSearchQuery('');
    setSearchResults([]);
    setHighlightedIds(new Set());
  }, [asking, setSearchQuery, setSearchResults, setSearching, setHighlightedIds]);

  useEffect(
    () =>
      useMapStore.subscribe((state, prev) => {
        if (state.regionId && state.regionId !== prev.regionId) clear();
      }),
    [clear]
  );

  // The question takes the field over from a search still on its way, and the
  // search (or nothing) has it back when the answer is left.
  useEffect(() => {
    const searched = useMemoryStore.getState().searchQuery;
    if (!asking) setInput(searched);
    // Left for the whole map, the answer takes the search behind it along, also one just run again for another project.
    if (!asking && searched) return;
    clearPause();
    ++latest.current;
    asked.current = null;
    setSearching(false);
    setError(null);
    if (!asking) return;
    setInput(question);
    if (question) return;
    // After the key that led here (G, then R), which the field would take for a letter.
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [asking, question, setSearching]);

  const ask = () => {
    const next = input.trim();
    if (next && next === question) void explain(next, projectFilter);
    else useRouteStore.getState().setParam('q', next || null);
    if (next) inputRef.current?.blur();
  };

  const onChange = (value: string) => {
    setInput(value);
    if (asking) return;
    clearPause();
    const query = value.trim();
    if (!query) {
      clear();
      return;
    }
    // The results are on the map, whatever screen the words were typed over.
    showMap();
    pause.current = setTimeout(() => {
      pause.current = null;
      if (query !== (asked.current ?? useMemoryStore.getState().searchQuery)) void run(query);
    }, TYPE_PAUSE_MS);
  };

  // A new scope asks the same question again of the new project, including
  // one picked on another route while this bar was not mounted.
  const scopeRef = useRef(useMemoryStore.getState().searchScope);
  useEffect(() => {
    if (scopeRef.current === projectFilter) return;
    scopeRef.current = projectFilter;
    const query = asked.current ?? useMemoryStore.getState().searchQuery;
    if (query) void run(query);
  }, [projectFilter, run]);

  useEffect(() => () => {
    clearPause();
    ++latest.current;
    if (asked.current !== null) {
      asked.current = null;
      setSearching(false);
    }
    scopeRef.current = useMemoryStore.getState().searchScope;
  }, [setSearching]);

  return (
    <div className="as-field" role="search" data-asking={asking || undefined}>
      <div className="as-box">
        {isSearching ? <span className="as-spin" aria-hidden="true" /> : <Icon name="search" size={18} />}
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (asking) {
              if (e.key === 'Enter') ask();
              else if (e.key === 'Escape') {
                e.preventDefault();
                inputRef.current?.blur();
                leaveAnswer();
              }
            } else if (e.key === 'Enter') {
              const query = input.trim();
              clearPause();
              if (query) showMap();
              if (query && query !== asked.current) void run(query);
            } else if (e.key === 'Escape') {
              if (input) {
                e.preventDefault();
                clear();
              } else inputRef.current?.blur();
            }
          }}
          placeholder={asking ? 'What might your AI be asked?' : 'Search, or ask what your AI knows'}
          aria-label="Search memories"
          aria-keyshortcuts="/"
          spellCheck={false}
          autoComplete="off"
        />
        {input && !asking && (
          <button
            type="button"
            className="as-clear"
            onClick={() => {
              clear();
              inputRef.current?.focus();
            }}
            aria-label="Clear search"
            title="Clear (Esc)"
          >
            <Icon name="close" size={16} />
          </button>
        )}
        {!asking ? (
          <a className="as-ask" href={`#/recall${input.trim() ? `?${new URLSearchParams({ q: input.trim() })}` : ''}`} title="What my AI would be told">
            Ask
            {!input && <kbd aria-hidden="true">/</kbd>}
          </a>
        ) : input.trim() && input.trim() !== question ? (
          <button type="button" className="as-ask" onClick={ask}>
            Ask
            <kbd aria-hidden="true">Enter</kbd>
          </button>
        ) : (
          <button type="button" className="as-ask as-leave" onClick={leaveAnswer} aria-label="Show everything" aria-keyshortcuts="Escape">
            <span>Show everything</span>
            <kbd aria-hidden="true">Esc</kbd>
            <Icon name="close" size={16} />
          </button>
        )}
      </div>
      {error && (
        <p className="as-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
