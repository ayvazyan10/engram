import { getStoredApiKey } from './apiKey.js';
import { useAuthStore } from '../store/authStore.js';
import type { AnalyticsData } from '../store/analyticsStore.js';

const BASE = '/api';

// One timeout for every call in the app. The 3D scene's own copy of this
// helper used to run on 20s; /graph/layout is the slowest route here and
// measures ~160ms warm and under a second cold against a 651-memory store, so
// 15s is already ~15x the cold figure and the 20s was never measured against
// anything. Kept as one constant rather than a per-call option: a second
// timeout is a second behaviour to reason about, and no caller is asking for
// one.
const REQUEST_TIMEOUT_MS = 15000;

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/** True when the server sent a JSON `{ error: string }` body we can surface. */
function errorMessageFromBody(body: unknown): string | null {
  if (body && typeof body === 'object' && 'error' in body) {
    const message = (body as { error: unknown }).error;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return null;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
  if (init?.body) headers['Content-Type'] = 'application/json';
  const apiKey = getStoredApiKey();
  if (apiKey) headers['X-API-Key'] = apiKey;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response | undefined;
  let body: unknown;
  try {
    res = await fetch(`${BASE}${path}`, { ...init, headers, signal: controller.signal });
    if (res.status === 401) {
      useAuthStore.getState().lock(Boolean(apiKey));
    } else if (res.ok && path !== '/health') {
      useAuthStore.getState().unlock();
    }
    if (res.status === 204) return undefined as T;

    body = await res.json();
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw new ApiError(0, `Request timed out after ${REQUEST_TIMEOUT_MS}ms: ${path}`);
    }
    if (res) {
      throw new ApiError(res.status, res.ok ? `Invalid JSON response: ${path}` : `API ${res.status}: ${path}`);
    }
    const message = err instanceof Error ? err.message : 'Network error';
    throw new ApiError(0, `${message}: ${path}`);
  } finally {
    clearTimeout(timeoutId);
  }
  if (!res.ok) throw new ApiError(res.status, errorMessageFromBody(body) ?? `API ${res.status}: ${path}`, body);
  return body as T;
}

/** One memory on the map, as `GET /api/map` places it. `x` and `y` lie in
 *  [-1, 1]; `retention` and `protected` are the server's decay verdict. */
export interface MapNode {
  id: string;
  x: number;
  y: number;
  type: 'episodic' | 'semantic' | 'procedural';
  importance: number;
  retention: number;
  protected: boolean;
  createdAt: string;
  lastAccessedAt: string | null;
  namespace: string | null;
  source: string | null;
  isReflection: boolean;
  regionId: string;
  degree: number;
  contradictCount: number;
  label: string;
}

/** A named region of the map. Its id is its medoid memory's, so it stays put
 *  across recomputes; `name` is the server's automatic name. */
export interface MapRegion {
  id: string;
  name: string;
  autoName: string;
  count: number;
  x: number;
  y: number;
  reflectionShare: number;
  contradictions: number;
  newThisWeek: number;
  topTags: string[];
}

/** GET /api/map. A 503 `{ error: 'map not ready', retryAfterMs }` means the
 *  first layout is still being computed; ask again after that delay. */
export interface MapPayload {
  fingerprint: string;
  generatedAt: string;
  computeMs: number;
  method: 'pca2+knn' | 'fallback';
  explainedVariance: [number, number];
  embeddingModel: string | null;
  nodes: MapNode[];
  regions: MapRegion[];
}

/** Read-only recall plan. Offsets count UTF-16 units; omitted items have no span. */
export interface RecallItem {
  id: string;
  rank: number;
  position: number | null;
  offset: number | null;
  section: 'knowledge' | 'patterns' | 'events';
  type: MapNode['type'];
  source: string | null;
  via: 'vector' | 'graph';
  similarity: number;
  score: number;
  chars: number;
  tokens: number;
  included: boolean;
  reason?: 'over_budget';
}

export interface RecallExplanation {
  context: string;
  latencyMs: number;
  budget: { maxTokens: number; usedTokens: number };
  candidates: number;
  items: RecallItem[];
}

/** GET /api/graph/edges — the edge set plus the counts the scene key needs to
 *  state what is on screen and what is not. */
export interface EdgeSummary {
  /** Edges whose endpoints are both on screen — the honest denominator. */
  total: number;
  /** Connection rows in the store, including ones onto archived memories. */
  stored: number;
  matching: number;
  returned: number;
  truncated: boolean;
  minStrength: number;
  limit: number;
  edges: Array<{
    id: string;
    sourceId: string;
    targetId: string;
    relationship: string;
    strength: number;
  }>;
}

export interface ContradictionResolution {
  sourceId: string;
  targetId: string;
  strategy: 'keep_newest' | 'keep_oldest' | 'keep_important' | 'keep_both' | 'manual';
}

/** Atlas Review (GET /api/review/*). Secret spans arrive already replaced
 *  with `[REDACTED]`; a finding carries only a masked preview. */
export type ReviewQueue = 'contradictions' | 'duplicates' | 'fading' | 'secrets';

export interface ReviewMemory {
  id: string;
  type: 'episodic' | 'semantic' | 'procedural';
  content: string;
  concept: string | null;
  summary: string | null;
  importance: number;
  source?: string | null;
  createdAt: string;
  /** See `textDate`. */
  contentUpdatedAt?: string;
}

export interface ReviewPair {
  kind: 'pair';
  a: ReviewMemory;
  b: ReviewMemory;
  edgeId: string;
  strength: number;
  sharedWordRatio: number;
  /** Name and full text are the same. The server compares them: the texts above are masked. */
  identical: boolean;
}

export interface SecretFinding {
  rule: string;
  field: 'content' | 'concept' | 'summary';
  start: number;
  end: number;
  length: number;
  preview: string;
}

export interface ReviewSingle {
  kind: 'single';
  memory: ReviewMemory;
  retention: number;
  reason: 'fading-but-important' | 'possible-secret';
  findings?: SecretFinding[];
}

export type ReviewItem = ReviewPair | ReviewSingle;

export type ReviewSummary = Record<ReviewQueue, number> & { fingerprint: string };

/** Atlas Code (GET /api/code/*). `ns` is the code map's namespace: the
 *  repository root path. Areas and layers are derived by the server. */
export type CodeLayer = 'page' | 'api' | 'logic' | 'ui' | 'other';

export interface CodeProject {
  ns: string;
  name: string;
  files: number;
  symbols: number;
  memories: number;
  indexedAt: string | null;
}

export interface CodeArea {
  id: string;
  name: string;
  renamed: boolean;
  /** Area ids folded into this one. */
  merged: string[];
  files: number;
  symbols: number;
  memories: number;
  cells: Partial<Record<CodeLayer, { files: number; memories: number }>>;
  /** What it does, from a doc line about its folder (plain text, at most 200 characters). */
  description?: string;
}

export interface CodeOverview {
  project: { ns: string; name: string; files: number; modules: number; symbols: number; imports: number; calls: number; memories: number; refs: number };
  layers: CodeLayer[];
  /** Sorted by files, most first. */
  areas: CodeArea[];
  links: { from: string; to: string; imports: number; calls: number }[];
  /** Pairs that import each other. */
  cycles: [string, string][];
  suggestions: { a: string; b: string; imports: number; calls: number; reason: string }[];
}

export type CodeAreaAction =
  | { action: 'merge' | 'keep_apart'; a: string; b: string }
  | { action: 'rename'; a: string; name: string }
  | { action: 'unmerge' | 'reset'; a: string };

export interface CodeFileEntry {
  path: string;
  name: string;
  layer: CodeLayer;
  symbols: number;
  memories: number;
  importers: number;
  description?: string;
}

export interface CodeAreaDetail {
  area: CodeArea;
  /** Sorted by path. */
  folders: { path: string; description?: string; files: CodeFileEntry[] }[];
}

export interface CodeOutlineNode {
  name: string;
  symbolKind: string;
  startLine: number;
  endLine: number;
  children?: CodeOutlineNode[];
}

/** A memory linked to code, ranked: names the symbol, then whole file
 *  explicit, then whole file inferred; newest first within each. */
export interface CodeMemoryRef {
  id: string;
  type: string;
  /** A preview of at most 160 characters. */
  content: string;
  createdAt: string;
  /** See `textDate`. */
  contentUpdatedAt?: string;
  inferred: boolean;
  /** Linked to the whole file only. */
  file?: true;
  /** The symbols of the answer's files it is linked to; absent when linked to the file only. */
  symbols?: string[];
  /** Cited lines. `now` absent: unchanged; a number: moved there; null: gone. */
  lines?: { path: string; line: number; now?: number | null }[];
}

export interface CodeFileDetail {
  file: { path: string; lang: string; area: string; layer: CodeLayer; symbols: number; importers: number; stale: boolean; description?: string };
  outline: CodeOutlineNode[];
  memories: CodeMemoryRef[];
}

export interface CodeSymbolDetail {
  symbol: { name: string; path: string; symbolKind: string; startLine: number; endLine: number };
  /** Depth 1, ranked by confidence. */
  callers: { name: string; path: string; symbolKind: string; startLine: number | null; confidence: number; depth: number }[];
  /** Callers that are not listed, because the call may mean another definition of this name. */
  unassigned: number;
  /** Two levels deep. */
  impact: { name: string; path: string; kind: string; depth: number; confidence: number; via: string }[];
  memories: CodeMemoryRef[];
}

export interface CodeHit {
  name: string;
  kind: string;
  path: string;
  /** Null for a file or folder. */
  line: number | null;
  /** Null for the project root. */
  area: string | null;
}

function codeQuery(params: Record<string, string>): string {
  return `?${new URLSearchParams(params)}`;
}

/** `namespace`: a path is one project, `null` the global memories, and
 *  leaving it out is every memory. On a server fixed to one project that is
 *  the project and, by `includeGlobal`, the global memories /stats counts. */
function scopeQuery(namespace: string | null | undefined, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams(extra);
  if (typeof namespace === 'string') q.set('namespace', namespace);
  else q.set(namespace === null ? 'global' : 'includeGlobal', 'true');
  return `?${q}`;
}

export const api = {
  // The header's version badge reads `version` from here: it is the running
  // server's, which is the number a release actually carries.
  health: () => request<{ status: string; version: string; uptime: number }>('/health'),

  stats: () =>
    request<{
      total: number;
      byType: Record<string, number>;
      bySource: Record<string, number>;
      byNamespace?: { namespace: string | null; count: number }[];
      dbPath?: string;
      namespace?: string | null;
    }>('/stats'),

  /** `namespace`: a path lists one project, `null` the global memories, and
   *  leaving it out lists every memory. */
  listMemories: (params?: { type?: string; namespace?: string | null; limit?: number; offset?: number; before?: string }) => {
    const q: Record<string, string> = {};
    if (params?.type) q['type'] = params.type;
    // ISO date-time: only memories stored strictly before it (Timeline paging).
    if (params?.before) q['before'] = params.before;
    if (params?.limit) q['limit'] = String(params.limit);
    if (params?.offset) q['offset'] = String(params.offset);
    return request<{ count: number; memories: unknown[] }>(`/memory${scopeQuery(params?.namespace, q)}`);
  },

  storeMemory: (body: {
    content: string;
    type?: string;
    source?: string;
    tags?: string[];
    importance?: number;
    concept?: string;
    /** A project's path, or `null` for global; left out, the server's own. */
    namespace?: string | null;
  }) => request<{
    memory: {
      id: string; type: string; content: string; importance: number; source: string | null;
      concept: string | null; tags: string; createdAt: string; summary: string | null;
      namespace?: string | null; archivedAt?: string | null;
    };
    discarded?: boolean;
  }>('/memory', { method: 'POST', body: JSON.stringify(body) }),

  /** `keepalive` lets the call outlive the page: a deferred archive still
   *  waiting out its undo window is sent this way when the tab closes. */
  deleteMemory: (id: string, keepalive = false) => request<void>(`/memory/${id}`, { method: 'DELETE', keepalive }),

  recall: (query: string, maxTokens = 2000) =>
    request<{ context: string; memories: unknown[]; latencyMs: number }>('/recall', {
      method: 'POST',
      body: JSON.stringify({ query, maxTokens }),
    }),

  /** With a project: what an AI working there receives, its own memories and
   *  the global ones. */
  explainRecall: (query: string, maxTokens = 2000, namespace?: string | null) =>
    request<RecallExplanation>('/recall/explain', {
      method: 'POST',
      body: JSON.stringify({
        query, maxTokens, namespace: namespace ?? undefined, global: namespace === null ? true : undefined,
        includeGlobal: typeof namespace === 'string' ? true : undefined,
      }),
    }),

  /** `threshold` is the server's cosine floor (0.45 when left out). */
  search: (query: string, topK = 10, types?: string[], namespace?: string | null, threshold?: number) =>
    request<{ count: number; results: unknown[] }>('/search', {
      method: 'POST',
      body: JSON.stringify({ query, topK, threshold, types, namespace: namespace ?? undefined, global: namespace === null ? true : undefined }),
    }),

  // depth is explicit: the server defaults to 2, and the 3D view only draws
  // direct connections — a 2-hop neighbourhood per node produced ~12x the edges.
  getGraph: (id: string, depth = 1) =>
    request<{ node: unknown; connections: Array<{ id: string; sourceId: string; targetId: string; relationship: string; strength: number }>; neighbors: unknown[] }>(`/graph/${id}?depth=${depth}`),

  /** The map for one scope: a path is one project, `null` the global
   *  memories, and leaving it out every memory. */
  getMap: (namespace?: string | null) => request<MapPayload>(`/map${scopeQuery(namespace)}`),

  /**
   * Every edge between live memories, ids only. The map's Faults lens draws
   * the `contradicts` ones from here: GET /contradictions carries both
   * memories' text with each pair, about 1.8 KB a pair, where this is ids.
   */
  getGraphEdges: (minStrength = 0) =>
    request<EdgeSummary>(`/graph/edges${scopeQuery(undefined, { minStrength: String(minStrength) })}`),

  // Tags
  addTag: (memoryId: string, tag: string) =>
    request<{ id: string; tags: string[] }>(`/memory/${memoryId}/tags`, {
      method: 'POST',
      body: JSON.stringify({ tag }),
    }),

  removeTag: (memoryId: string, tag: string) =>
    request<{ id: string; tags: string[] }>(`/memory/${memoryId}/tags/${encodeURIComponent(tag)}`, {
      method: 'DELETE',
    }),

  // Contradictions
  getContradictions: () =>
    request<{
      count: number;
      contradictions: Array<{
        edgeId: string;
        confidence: number;
        source: { id: string; content: string; type: string; importance: number };
        target: { id: string; content: string; type: string; importance: number };
      }>;
    }>('/contradictions'),

  resolveContradiction: (sourceId: string, targetId: string, strategy: string, keepalive = false) =>
    request<{ resolved: boolean; archivedId?: string; keptId?: string }>('/contradictions/resolve', {
      method: 'POST',
      body: JSON.stringify({ sourceId, targetId, strategy }),
      keepalive,
    }),

  bulkResolveContradictions: (items: ContradictionResolution[]) =>
    request<{
      results: Array<{ ok: boolean; error?: string }>;
      summary: { total: number; resolved: number; failed: number };
    }>('/contradictions/bulk/resolve', {
      method: 'POST',
      body: JSON.stringify({ items }),
    }),

  /**
   * GET /api/decay/policy — the server's own decay configuration.
   *
   * The memory sheet and the map read the archive threshold from here, so it
   * is the server's rather than a constant the client picked.
   */
  getDecayPolicy: () =>
    request<{ halfLifeDays: number; archiveThreshold: number; decayIntervalMs?: number }>('/decay/policy'),

  /** GET /api/sync/status — `{ enabled: false }` when ENGRAM_SYNC_URL is unset. */
  getSyncStatus: () =>
    request<{
      enabled: boolean;
      state?: 'idle' | 'pushing' | 'pulling' | 'error';
      lastSyncAt?: string | null;
      pendingPushCount?: number;
      lastError?: string | null;
    }>('/sync/status'),

  /** GET /api/embeddings/status — the model and how many memories it has embedded. */
  getEmbeddingStatus: () =>
    request<{
      currentModel: string;
      currentDimension: number;
      totalEmbedded: number;
      staleCount: number;
      legacyCount: number;
      dimensionMismatchCount: number;
      needsReEmbed: boolean;
    }>('/embeddings/status'),

  /** GET /api/index/status — the vector index search reads. */
  getIndexStatus: () => request<{ entryCount: number; loadedFrom: string; persisted: boolean }>('/index/status'),

  /**
   * GET /api/analytics — windowed and all-time figures, with the window stated.
   *
   * `days` (1-365) and the scope are the ONLY accepted query parameters;
   * anything else is a 400, so no cache-buster may be appended here. The response shape lives in
   * store/analyticsStore.ts, which also owns the boundary guard the view runs
   * before trusting it.
   */
  getAnalytics: (days = 30) => request<AnalyticsData>(`/analytics${scopeQuery(undefined, { days: String(days) })}`),

  // Reflections
  getReflections: (limit = 20, type?: string) => {
    const q = new URLSearchParams({ limit: String(limit) });
    if (type) q.set('type', type);
    return request<{
      count: number;
      reflections: Array<{
        id: string;
        type: string;
        content: string;
        importance: number;
        confidence: number;
        tags: string[];
        createdAt: string;
      }>;
    }>(`/reflections?${q}`);
  },

  // Reflection is AI-driven (via MCP request_reflection / store_reflection).
  // The dashboard only reports scheduling state and lists stored insights.
  getReflectionStatus: () =>
    request<{ enabled: boolean; due: boolean; counter: number; threshold: number }>('/reflection/status'),

  // W15: deliberate future API, not dead code — these three match real,
  // working server routes (PATCH /memory/:id, POST /memory/bulk/tag,
  // POST /memory/bulk/archive) for inline editing and multi-select bulk
  // actions that the dashboard UI doesn't expose yet. Removing the client
  // methods wouldn't shrink the shipped bundle meaningfully (they're a few
  // lines each, no extra dependency), so there's nothing to gain by
  // deleting them ahead of the UI that will call them.

  // Inline edit
  updateMemory: (id: string, body: { content?: string; importance?: number; tags?: string[]; concept?: string }, keepalive = false) =>
    request<{ id: string; content: string; importance: number; tags: string; concept: string | null; summary?: string | null; contentUpdatedAt?: string; updatedAt: string }>(
      `/memory/${id}`,
      { method: 'PATCH', body: JSON.stringify(body), keepalive }
    ),

  // Bulk operations
  bulkTag: (ids: string[], tag: string) =>
    request<{ modified: number; total: number }>('/memory/bulk/tag', {
      method: 'POST',
      body: JSON.stringify({ ids, tag }),
    }),

  /** `keep` names for each id the memory kept instead. When that one is gone, the id comes back in `refused`.
   *  With `ifOlder` an id whose text is now the newer of the two is left alone as well, and comes back in `notOlder`. */
  bulkArchive: (ids: string[], keepalive = false, keep?: string[], ifOlder?: boolean) =>
    request<{ archived: number; total: number; refused?: string[]; notOlder?: string[] }>('/memory/bulk/archive', {
      method: 'POST',
      body: JSON.stringify({ ids, keep, ifOlder }),
      keepalive,
    }),

  // Review
  getReviewSummary: (namespace?: string | null) =>
    request<ReviewSummary>(`/review/summary${scopeQuery(namespace)}`),

  getReviewQueue: (queue: ReviewQueue, params: { namespace?: string | null; limit?: number; offset?: number } = {}) =>
    request<{ total: number; items: ReviewItem[] }>(
      `/review/${queue}${scopeQuery(params.namespace, { limit: String(params.limit ?? 50), offset: String(params.offset ?? 0) })}`
    ),

  /** Drops an item from its queue on this device. Contradictions are not
   *  dismissed: "not a contradiction" is resolveContradiction(keep_both). */
  dismissReview: (queue: Exclude<ReviewQueue, 'contradictions'>, ids: string[]) =>
    request<void>('/review/dismiss', { method: 'POST', body: JSON.stringify({ queue, ids }) }),

  /** Replaces the memory's detected secrets with [REDACTED] on the server.
   *  No text comes back, only how many spans changed. */
  redactMemory: (id: string, rules?: string[]) =>
    request<{ id: string; redacted: number }>(`/memory/${id}/redact`, {
      method: 'POST',
      body: JSON.stringify(rules ? { rules } : {}),
    }),

  // Code
  codeProjects: () => request<{ projects: CodeProject[] }>('/code/projects'),

  codeOverview: (ns: string) => request<CodeOverview>(`/code/overview${codeQuery({ ns })}`),

  /** Merge, unmerge, rename, keep apart or reset an inferred area; answers the new overview. */
  changeCodeAreas: (ns: string, change: CodeAreaAction) =>
    request<CodeOverview>('/code/areas', { method: 'POST', body: JSON.stringify({ ns, ...change }) }),

  codeArea: (ns: string, id: string) => request<CodeAreaDetail>(`/code/area${codeQuery({ ns, id })}`),

  codeFile: (ns: string, path: string) => request<CodeFileDetail>(`/code/file${codeQuery({ ns, path })}`),

  /** `line` picks one definition when the file repeats the name. */
  codeSymbol: (ns: string, path: string, name: string, line?: number) =>
    request<CodeSymbolDetail>(`/code/symbol${codeQuery({ ns, path, name, ...(line ? { line: String(line) } : {}) })}`),

  codeSearch: (ns: string, q: string) =>
    request<{ hits: CodeHit[]; suggestions: CodeHit[] }>(`/code/search${codeQuery({ ns, q })}`),
};
