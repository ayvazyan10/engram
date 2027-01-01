/**
 * ContextAssembler — assembles "working memory" for an AI query.
 *
 * The 7-step recall algorithm:
 * 1. Embed the query
 * 2. Vector search across all memory types, optionally fused with BM25
 * 3. Graph traversal: expand to connected memories (depth 2)
 * 4. Importance scoring: combine similarity + recency + importance + access freq
 * 5. Rank and deduplicate
 * 6. Truncate to maxTokens
 * 7. Log to context_assemblies
 */

import { and, inArray, isNull, sql } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { getDb, schema } from '../db/index.js';
import type { Memory, MemoryType } from '../db/schema.js';
import { embed, getEmbeddingModelId, packFP16, similarityLimits, unpackFP16 } from '../embedding/Embedder.js';
import { KnowledgeGraph } from '../graph/KnowledgeGraph.js';
import { contentDates, contentUpdatedAt, statementDate } from '../lifecycle/contradictionResolution.js';
import { memoryName, memoryStatement } from '../memory/statement.js';
import { scoreMemory } from './ImportanceScorer.js';
import { cosineSimilarity, VectorSearch, type SearchResult } from './VectorSearch.js';
import { hybridSearch } from './HybridSearch.js';

/** Phase of the streaming recall pipeline */
export type RecallPhase = 'vector' | 'graph' | 'complete';

/** A single chunk emitted during streaming recall */
export interface RecallChunk {
  /** Phase that produced this chunk */
  phase: RecallPhase;
  /** The memory with its scores */
  memory: RecalledMemory;
  /** Running total of memories yielded so far */
  rank: number;
  /** Partial context string assembled so far (updated each chunk) */
  contextSoFar: string;
}

/** Final event emitted when streaming recall completes */
export interface RecallStreamComplete {
  phase: 'complete';
  /** Full assembled context */
  context: string;
  /** All memories in final scored order */
  memories: RecallResult['memories'];
  /** Total latency */
  latencyMs: number;
}

export interface RecallOptions {
  /** Maximum number of tokens to include in assembled context (approx 4 chars/token) */
  maxTokens?: number;
  /** Update access statistics and log the recall (default: true). */
  touch?: boolean;
  /** Filter by source system */
  sources?: string[];
  /** Filter by memory type */
  types?: MemoryType[];
  /** Inclusive lower bound on the date recall shows (see `shownDate`). */
  since?: string;
  /** Inclusive upper bound on the date recall shows (see `shownDate`). */
  until?: string;
  /** Every supplied tag must be present. */
  tags?: string[];
  /** Minimum similarity threshold for vector search. Defaults to the limit of the embedding model. */
  threshold?: number;
  /** Number of initial vector search candidates */
  topK?: number;
  /** Depth for graph expansion */
  graphDepth?: number;
  /** Source tag for logging */
  source?: string;
  /** Session ID for logging */
  sessionId?: string;
  /** If true, recall across all namespaces regardless of brain's namespace setting */
  crossNamespace?: boolean;
  /** Narrow to an exact project without widening the brain's access scope. */
  namespace?: string;
  /** Narrow to memories whose namespace is NULL. */
  global?: true;
  /** With `namespace`: also the global memories, as a client in that project receives them. */
  includeGlobal?: boolean;
}

export interface RecalledMemory {
  id: string;
  type: MemoryType;
  /** The name it was stored under, unless the content begins with it (see `memoryName`). */
  concept?: string;
  content: string;
  summary: string | null;
  /** Its project, when the recall covers several. A global memory has none. */
  namespace?: string;
  score: number;
  similarity: number;
  source: string | null;
}

export interface RecallResult {
  /** Formatted context string ready for injection into AI prompt */
  context: string;
  /** Raw memories used, with scores */
  memories: Array<RecalledMemory & { createdAt: string; contentUpdatedAt?: string }>;
  /** Time taken in milliseconds */
  latencyMs: number;
}

export interface RouteItem {
  id: string;
  /** One-based score order, including omitted candidates. */
  rank: number;
  /** One-based context order; null when omitted. */
  position: number | null;
  /** Zero-based UTF-16 offset of the bullet in context; null when omitted. */
  offset: number | null;
  section: 'knowledge' | 'patterns' | 'events';
  type: MemoryType;
  source: string | null;
  via: 'vector' | 'graph';
  similarity: number;
  score: number;
  /** Length of the name with the summary or content, as used by recall's budget, excluding formatting. */
  chars: number;
  tokens: number;
  included: boolean;
  reason?: 'over_budget';
}

export interface RecallExplanation {
  context: string;
  latencyMs: number;
  budget: { maxTokens: number; usedTokens: number };
  items: RouteItem[];
  /** Number of scored candidates after filters, before budget/topK selection. */
  candidates: number;
}

export interface RecallPlan extends RecallExplanation {
  memories: RecallResult['memories'];
  query: string;
  queryVec: Float32Array;
  options: RecallOptions;
  startTime: number;
  /** Preserve recall's no-audit fast path when retrieval found no candidates. */
  hasCandidates: boolean;
  selected: Array<{ record: Memory; score: number; similarity: number }>;
}

export const FILTER_CANDIDATE_MULTIPLIER = 4;

/** An AI often fills an unused filter with an empty list: that means no filter, not no result. */
export function withoutEmptyFilters<T extends Pick<RecallOptions, 'types' | 'sources' | 'tags'>>(options: T): T {
  const given = <V>(list?: V[]) => list?.length ? list : undefined;
  return { ...options, types: given(options.types), sources: given(options.sources), tags: given(options.tags) };
}

export function hasRecallFilters(options: RecallOptions): boolean {
  return options.since !== undefined || options.until !== undefined || options.tags !== undefined
    || options.sources !== undefined || options.types !== undefined
    || options.namespace !== undefined || options.global === true;
}

/**
 * The date recall shows, and `since` and `until` go by. An event keeps the day
 * it happened when its text is corrected; a fact or a pattern holds from then.
 * A summary of coming events has their day, which is later than what was said.
 */
function shownDate(memory: Memory): string {
  const corrected = memory.type === 'episodic' ? undefined : contentUpdatedAt(memory);
  const day = memory.eventAt ?? memory.createdAt;
  return corrected && Date.parse(corrected) > Date.parse(day) ? corrected : day;
}

/** Shared by search, recall, and both streaming phases. */
export function matchesMemoryFilters(memory: Memory, options: RecallOptions): boolean {
  if (options.namespace !== undefined && memory.namespace !== options.namespace
    && !(options.includeGlobal && memory.namespace === null)) return false;
  if (options.global === true && memory.namespace !== null) return false;
  const effectiveDate = new Date(shownDate(memory)).getTime();
  if (options.since !== undefined && effectiveDate < new Date(options.since).getTime()) return false;
  if (options.until !== undefined && effectiveDate > new Date(options.until).getTime()) return false;
  if (options.sources === undefined || options.tags?.length) {
    const tags: string[] = JSON.parse(memory.tags);
    if (options.sources === undefined && tags.includes('auto-stored') && !options.tags?.includes('auto-stored')) return false;
    if (options.tags?.some((tag) => !tags.includes(tag))) return false;
  }
  return true;
}

export class ContextAssembler {
  constructor(
    private readonly vectorSearch: VectorSearch,
    private readonly graph: KnowledgeGraph,
    private readonly namespace?: string,
    private readonly includeGlobal = false,
    private readonly hybridSearch = false
  ) {}

  async recall(query: string, options: RecallOptions = {}): Promise<RecallResult> {
    return this.commit(await this.plan(query, options));
  }

  private matchesScope(record: Memory, options: RecallOptions): boolean {
    if (!matchesMemoryFilters(record, options)) return false;
    if (options.sources && !options.sources.includes(record.source ?? '')) return false;
    if (options.types && !options.types.includes(record.type)) return false;
    return options.crossNamespace === true || (this.namespace === undefined && !this.includeGlobal)
      || record.namespace === this.namespace || (this.includeGlobal && record.namespace === null);
  }

  /** Whether the answer can hold memories of several projects. */
  private acrossProjects(options: RecallOptions): boolean {
    return options.namespace === undefined && options.global !== true
      && (options.crossNamespace === true || (this.namespace === undefined && !this.includeGlobal));
  }

  /** Select, rank, budget and format using reads and embedding only. */
  async plan(query: string, given: RecallOptions = {}): Promise<RecallPlan> {
    const startTime = Date.now();
    const options = withoutEmptyFilters(given);
    const {
      maxTokens = 2000,
      types,
      threshold = similarityLimits().recall,
      topK = 20,
      graphDepth = 2,
      crossNamespace,
    } = options;

    const db = getDb();

    // Step 1: Embed the query
    const model = getEmbeddingModelId();
    const queryVec = await embed(query);
    this.vectorSearch.assertModel(model);

    // Step 2: Retrieval (namespace-scoped when configured)
    const filtered = hasRecallFilters(options);
    const candidateLimit = filtered ? topK * FILTER_CANDIDATE_MULTIPLIER : topK;
    const exactNamespace = options.namespace !== undefined || options.global === true;
    const namespace = options.global === true ? null : options.namespace ?? this.namespace;
    const includeGlobal = exactNamespace ? options.global !== true && options.includeGlobal === true : this.includeGlobal;
    const rankingLimit = topK >= 1 ? Number.MAX_SAFE_INTEGER : 0;
    const ranked: Array<SearchResult & { relevance?: number }> = this.hybridSearch
      ? hybridSearch(this.vectorSearch, query, queryVec, rankingLimit, threshold, types,
        namespace, !exactNamespace && crossNamespace, includeGlobal)
      : this.vectorSearch.search(queryVec, rankingLimit, threshold, types,
        namespace === undefined && includeGlobal ? null : namespace,
        !exactNamespace && crossNamespace, includeGlobal);
    const entries = this.vectorSearch.entriesById();
    const records = new Map<string, Memory>();
    const loadRecords = async (ids: string[]) => {
      const rows = await db.select().from(schema.memories).where(inArray(schema.memories.id, ids));
      return rows.filter((row) => !row.archivedAt && row.embeddingModel === model && this.matchesScope(row, options));
    };

    // Fill the original vector window with eligible rows before choosing graph seeds.
    const vectorResults: typeof ranked = [];
    for (let i = 0; i < ranked.length && vectorResults.length < candidateLimit; i += 50) {
      const batch = ranked.slice(i, i + 50);
      const rows = await loadRecords(batch.map((r) => r.id));
      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const result of batch) {
        const row = byId.get(result.id);
        if (!row) continue;
        records.set(row.id, row);
        vectorResults.push(result);
        if (vectorResults.length >= candidateLimit) break;
      }
    }

    const neighbors = this.graph.expand(vectorResults.slice(0, 10).map((r) => r.id), graphDepth)
      .filter((neighbor) => !records.has(neighbor.id));
    for (let i = 0; i < neighbors.length; i += 50) {
      const rows = await loadRecords(neighbors.slice(i, i + 50).map((neighbor) => neighbor.id));
      for (const row of rows) records.set(row.id, row);
    }

    // Step 4 cont: Score each memory
    // Linked memories get their own rank score too: in hybrid mode a raw cosine
    // would lift them above better direct hits.
    const relevance = new Map(ranked.map((r) => [r.id, r.relevance]));
    const scored = [...records.values()].flatMap((record) => {
      const vectorResult = vectorResults.find((r) => r.id === record.id);
      const entry = entries.get(record.id);
      const similarity = vectorResult?.similarity ?? (entry
        ? cosineSimilarity(queryVec, entry.vector, queryVec.length) : 0);
      if (!vectorResult && (!entry || similarity < threshold)) return [];

      const score = scoreMemory({
        similarity: relevance.get(record.id) ?? similarity,
        createdAt: statementDate(record),
        lastAccessedAt: null,
        importance: record.importance,
        accessCount: record.accessCount,
      });

      return [{ record, score, similarity }];
    });

    // Step 5: Sort by score, deduplicate
    scored.sort((a, b) => b.score - a.score);

    // Step 6: Truncate to maxTokens (approx 4 chars per token)
    const maxChars = maxTokens * 4;
    let totalChars = 0;
    const selected: typeof scored = [];
    const acrossProjects = this.acrossProjects(options);
    const selectedTexts = new Set<string>();
    const overBudget = new Set<string>();

    for (const item of scored) {
      if (filtered && selected.length >= topK) break;
      const said = statement(item.record).trim();
      // The same words in another project are another fact.
      const text = acrossProjects ? JSON.stringify([item.record.namespace, said]) : said;
      if (selectedTexts.has(text)) continue;
      // formatContext emits the same statement, so budget against what is
      // actually rendered. Skip (not break) oversized entries so smaller,
      // lower-ranked memories can still fill the budget, and always admit the
      // top-scored memory so recall never returns an empty context.
      const charLen = statement(item.record).length;
      if (selected.length > 0 && totalChars + charLen > maxChars) {
        overBudget.add(item.record.id);
        continue;
      }
      selected.push(item);
      selectedTexts.add(text);
      totalChars += charLen;
    }

    const selectedIds = new Set(selected.map(({ record }) => record.id));
    const vectorIds = new Set(vectorResults.map(({ id }) => id));
    const items: RouteItem[] = scored.map(({ record, score, similarity }, index) => {
      const chars = statement(record).length;
      return {
        id: record.id,
        rank: index + 1,
        position: null,
        offset: null,
        section: record.type === 'semantic' ? 'knowledge' : record.type === 'procedural' ? 'patterns' : 'events',
        type: record.type as MemoryType,
        source: record.source,
        via: vectorIds.has(record.id) ? 'vector' : 'graph',
        similarity,
        score,
        chars,
        tokens: Math.ceil(chars / 4),
        included: selectedIds.has(record.id),
        ...(overBudget.has(record.id) ? { reason: 'over_budget' as const } : {}),
      };
    });
    const context = formatContext(selected.map((s) => s.record), acrossProjects, new Map(items.map((item) => [item.id, item])));

    return {
      context,
      memories: selected.map((s) => ({
        id: s.record.id,
        ...contentDates(s.record),
        type: s.record.type as MemoryType,
        concept: memoryName(s.record),
        content: s.record.content,
        summary: s.record.summary,
        score: s.score,
        similarity: s.similarity,
        source: s.record.source,
        ...(acrossProjects && s.record.namespace ? { namespace: s.record.namespace } : {}),
      })),
      latencyMs: Date.now() - startTime,
      budget: { maxTokens, usedTokens: Math.ceil(totalChars / 4) },
      items,
      candidates: scored.length,
      query,
      queryVec,
      options,
      startTime,
      hasCandidates: ranked.length > 0,
      selected,
    };
  }

  /** Persist the access statistics and audit row for a completed plan. */
  async commit(plan: RecallPlan): Promise<RecallResult> {
    const { options, selected } = plan;
    if (!plan.hasCandidates) return { context: plan.context, memories: plan.memories, latencyMs: plan.latencyMs };

    // A stream may have paused after any chunk. Check visibility in the same
    // transaction as the audit so a concurrent forget cannot be logged again.
    return getDb().transaction((tx) => {
      const rows = tx.select().from(schema.memories).where(and(
        inArray(schema.memories.id, selected.map(({ record }) => record.id)),
        isNull(schema.memories.archivedAt),
      )).all().filter((row) => this.matchesScope(row, options));
      const liveIds = new Set(rows.map((row) => row.id));
      const memories = plan.memories.filter((m) => liveIds.has(m.id));
      const context = memories.length === selected.length ? plan.context
        : formatContext(selected.filter(({ record }) => liveIds.has(record.id)).map(({ record }) => record), this.acrossProjects(options));
      if (options.touch === false) return { context, memories, latencyMs: plan.latencyMs };

      const now = new Date().toISOString();
      const accessed = rows.filter((row) => !this.includeGlobal || row.namespace === this.namespace || row.namespace === null);
      if (accessed.length > 0) {
        // Access counts merge independently of the sync revision.
        tx.update(schema.memories).set({
          accessCount: sql`${schema.memories.accessCount} + 1`,
          lastAccessedAt: now,
        }).where(inArray(schema.memories.id, accessed.map((row) => row.id))).run();
      }

      const latencyMs = Date.now() - plan.startTime;
      tx.insert(schema.contextAssemblies).values({
        id: uuidv4(),
        query: plan.query,
        queryEmbedding: packFP16(plan.queryVec),
        assembledContext: JSON.stringify(memories.map(({ id, score, type }) => ({ memoryId: id, score, type }))),
        source: options.source ?? null,
        sessionId: options.sessionId ?? null,
        namespace: this.namespace ?? null,
        latencyMs,
        createdAt: now,
      }).run();
      return { context, memories, latencyMs };
    }, { behavior: options.touch === false ? 'deferred' : 'immediate' });
  }

  /**
   * Streaming recall — yields memories selected and budgeted by plan().
   *
   * Phase 1 (vector): Selected vector search results, in score order.
   * Phase 2 (graph): Selected graph-expanded neighbors, in score order.
   * Phase 3 (complete): Commit the plan and yield the full assembled context.
   *
   * @param query The recall query
   * @param options Standard recall options
   * @yields RecallChunk for each memory, then RecallStreamComplete
   */
  async *recallStream(
    query: string,
    options: RecallOptions = {}
  ): AsyncGenerator<RecallChunk | RecallStreamComplete> {
    const plan = await this.plan(query, options);
    const origins = new Map(plan.items.map(({ id, via }) => [id, via]));
    const yielded: Memory[] = [];

    for (const phase of ['vector', 'graph'] as const) {
      for (const [index, { record }] of plan.selected.entries()) {
        if (origins.get(record.id) !== phase) continue;
        yielded.push(record);
        yield {
          phase,
          memory: plan.memories[index]!,
          rank: yielded.length,
          contextSoFar: formatContext(yielded, this.acrossProjects(plan.options)),
        };
      }
    }

    yield { phase: 'complete', ...await this.commit(plan) };
  }
}

/** What recall says of a memory. */
function statement(memory: Memory): string {
  return memoryStatement(memory, memory.summary ?? memory.content);
}

function formatContext(memories: Memory[], acrossProjects: boolean, items?: Map<string, RouteItem>): string {
  if (memories.length === 0) return '';

  const sections: string[] = ['[NEURAL MEMORY CONTEXT]'];
  let position = 0;
  const appendMemory = (memory: Memory, source = ''): void => {
    const item = items?.get(memory.id);
    if (item) {
      item.position = ++position;
      item.offset = sections.join('\n').length + 1;
    }
    const date = shownDate(memory).slice(0, 10);
    // Of a coming event the date of the text is the day it was last told, not a correction of what happened.
    const corrected = contentUpdatedAt(memory)?.slice(0, 10) ?? date;
    const project = acrossProjects && memory.namespace ? ` · ${memory.namespace}` : '';
    sections.push(`• [${memory.id.slice(0, 8)} · ${date}${corrected > date ? `, corrected ${corrected}` : ''}${project}] ${source}${statement(memory)}`);
  };

  const episodic = memories.filter((m) => m.type === 'episodic');
  const semantic = memories.filter((m) => m.type === 'semantic');
  const procedural = memories.filter((m) => m.type === 'procedural');

  if (semantic.length > 0) {
    sections.push('\n[KNOWLEDGE]');
    for (const m of semantic) appendMemory(m);
  }

  if (procedural.length > 0) {
    sections.push('\n[PATTERNS & SKILLS]');
    for (const m of procedural) appendMemory(m);
  }

  if (episodic.length > 0) {
    sections.push('\n[PAST EVENTS & CONVERSATIONS]');
    for (const m of episodic) appendMemory(m, m.source ? `[${m.source}] ` : '');
  }

  sections.push('\n[END MEMORY CONTEXT]');
  return sections.join('\n');
}

export { unpackFP16 };
