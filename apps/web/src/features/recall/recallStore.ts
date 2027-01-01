import { create } from 'zustand';
import { api, type RecallExplanation, type RecallItem } from '../../lib/api.js';
import { useMemoryStore, type ProjectFilter } from '../../store/memoryStore.js';
import { parseHash, toHash, useRouteStore } from '../../shell/routeStore.js';
import { useSwitch } from '../../shell/switch/switchStore.js';

/** The limit is the server's, in its own units; people are told characters. */
export const CHARS_PER_TOKEN = 4;
export const LIMIT_MIN = 300;
export const LIMIT_MAX = 4000;
export const LIMIT_STEP = 50;
/** A hand on the limit rests this long before the server is asked again. */
const LIMIT_PAUSE_MS = 200;

interface RecallState {
  query: string;
  scope: ProjectFilter;
  status: 'idle' | 'loading' | 'done' | 'error';
  error: string | null;
  /** The last answer to this question. It stays while a new limit is asked about. */
  data: RecallExplanation | null;
  limit: number;
  /**
   * What the map marks: the memories the AI would be given in their order,
   * then those that matched and were left out. The first `cut` are given, and
   * carry their place (1, 2, …) as their number. Null when nothing is asked.
   */
  marks: { ids: readonly string[]; cut: number } | null;
}

const NOTHING = { query: '', scope: undefined, status: 'idle', error: null, data: null, marks: null } as const;

export const useRecall = create<RecallState>(() => ({ ...NOTHING, limit: 2000 }));

/** The answer's memories by rank: the ones given, and the ones that matched but were left out. */
export function answerOrder(data: RecallExplanation | null): { given: RecallItem[]; left: RecallItem[] } {
  const ranked = [...(data?.items ?? [])].sort((a, b) => a.rank - b.rank);
  return { given: ranked.filter((item) => item.included), left: ranked.filter((item) => !item.included) };
}

let latest = 0;
let pause: ReturnType<typeof setTimeout> | undefined;

/** Asks what an AI would be told. Reads only: recall itself would count as a use of each memory. */
export async function explain(query: string, scope: ProjectFilter): Promise<void> {
  const mine = ++latest;
  clearTimeout(pause);
  const before = useRecall.getState();
  const same = before.query === query && before.scope === scope;
  useRecall.setState({ query, scope, status: 'loading', error: null, ...(same ? {} : { data: null, marks: null }) });
  try {
    const data = await api.explainRecall(query, before.limit, scope);
    if (mine !== latest) return;
    const { given, left } = answerOrder(data);
    useRecall.setState({ status: 'done', data, marks: { ids: [...given, ...left].map((item) => item.id), cut: given.length } });
  } catch (err) {
    if (mine !== latest) return;
    useRecall.setState({ status: 'error', error: err instanceof Error ? err.message : 'Recall failed', data: null, marks: null });
  }
}

/** Moves the limit, and asks again once it rests. */
export function setLimit(limit: number): void {
  useRecall.setState({ limit });
  clearTimeout(pause);
  const { query, scope } = useRecall.getState();
  if (query) pause = setTimeout(() => void explain(query, scope), LIMIT_PAUSE_MS);
}

/** Nothing is asked any more; the limit stays as it was set. */
export function forgetAnswer(): void {
  ++latest;
  clearTimeout(pause);
  useRecall.setState(NOTHING);
}

/** From the answer back to the whole map, as it was left, with no search and no memory open. */
export function leaveAnswer(): void {
  useMemoryStore.setState({ searchQuery: '', searchResults: [], weakerResults: [], highlightedIds: new Set() });
  const place = parseHash(useSwitch.getState().place);
  delete place.params.m;
  useRouteStore.getState().navigate(toHash(place));
}

/** A length as a person reads it, to the nearest hundred. */
export function aboutChars(chars: number): string {
  return chars < 100 ? String(chars) : (Math.round(chars / 100) * 100).toLocaleString('en-US');
}
