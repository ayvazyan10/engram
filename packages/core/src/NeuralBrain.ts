/**
 * NeuralBrain — unified API for storing and recalling memories.
 *
 * This is the primary class that integration adapters (MCP, REST, Ollama)
 * should instantiate and use.
 *
 * Usage:
 *   const brain = new NeuralBrain();
 *   await brain.initialize();
 *   await brain.store({ content: "User prefers TypeScript", type: "semantic" });
 *   const ctx = await brain.recall("what language does the user prefer?");
 */

import fs from 'fs';
import { createHash } from 'crypto';
import { setImmediate as nextTurn } from 'timers/promises';
import { and, desc, eq, gt, gte, inArray, isNull, like, lt, lte, ne, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { v4 as uuidv4, v5 as uuidv5 } from 'uuid';
import { assertSyncText, deleteAssembliesForMemories, releaseDatabase, getDatabaseConnection, getDb, schema, walCheckpoint } from './db/index.js';
import { resolveDbPath } from './db/adapter.js';
import type { Memory, MemoryType, NewMemory, NewMemoryConnection, NewSession, RelationshipType } from './db/schema.js';
import {
  embed, embedBatch, memoryEmbeddingText, packFP16, unpackFP16,
  getEmbeddingModelId, getModelDimension, getEmbeddingDimension, switchEmbeddingModel, DEFAULT_MODEL_ID, MODEL_DIMENSIONS,
  similarityLimits,
} from './embedding/Embedder.js';
import { KnowledgeGraph } from './graph/KnowledgeGraph.js';
import { contradictionStatus, insertContradictionCandidate, upsertConnections, visibleConnection } from './graph/connectionStore.js';
import { editedAt } from './sync/conflict.js';
import { rescanAfterClockFault } from './sync/cursor.js';
import { deviceIdForWrite, getDeviceId, getMirrorOrigin } from './sync/deviceId.js';
import { EpisodicMemory } from './memory/EpisodicMemory.js';
import { ProceduralMemory } from './memory/ProceduralMemory.js';
import { SemanticMemory } from './memory/SemanticMemory.js';
import { conceptAfterEdit, extractConcept, memoryName, memoryStatement, sameStatement } from './memory/statement.js';
import type { MemoryIndexSink, MemoryIndexWrite } from './memory/MemoryIndexSink.js';
import { namespaceScope } from './memory/namespaceScope.js';
import { DecayEngine } from './lifecycle/DecayEngine.js';
import type { DecaySweepResult } from './lifecycle/DecayEngine.js';
import type { DecayPolicyConfig } from './lifecycle/DecayPolicy.js';
import { mergePolicy } from './lifecycle/DecayPolicy.js';
import { readDedupThreshold, readEnvString } from './lifecycle/envConfig.js';
import { ContradictionDetector } from './lifecycle/ContradictionDetector.js';
import {
  compareStatements, contentDates, decideResolution, statementDate, statementDateSql, withContentUpdatedAt, writeResolution,
} from './lifecycle/contradictionResolution.js';
import type {
  Contradiction,
  ContradictionCheckResult,
  ContradictionConfig,
  ResolutionStrategy,
} from './lifecycle/ContradictionDetector.js';
import { WebhookManager } from './webhooks/WebhookManager.js';
import { PluginRegistry } from './plugins/PluginRegistry.js';
import type { EngramPlugin, PluginInfo } from './plugins/PluginRegistry.js';
import { assertValidImportance, clampImportance } from './retrieval/ImportanceScorer.js';
import { ContextAssembler, matchesMemoryFilters, withoutEmptyFilters } from './retrieval/ContextAssembler.js';
import type { RecallOptions, RecallResult, RecallExplanation, RecallChunk, RecallStreamComplete } from './retrieval/ContextAssembler.js';
import { cosineSimilarity, VectorSearch } from './retrieval/VectorSearch.js';
import { hybridSearch } from './retrieval/HybridSearch.js';
import type { VectorEntry } from './retrieval/VectorSearch.js';
import { indexEntryIsCurrent, mixedEmbeddingModels, storedDimension, storedVector, upsertIfCompatible } from './retrieval/indexEntry.js';
import { appliedMemoryIdsSince, baselineMatches, countersMatch, readChangeCounters, readEdgeRevision, readStoreBaseline, sameCounters } from './retrieval/indexBaseline.js';
import type { ChangeCounters, StoreBaseline } from './retrieval/indexBaseline.js';
import { ReflectionEngine } from './reflection/ReflectionEngine.js';
import type { ReflectionConfig, ReflectionTask, ReflectionType } from './reflection/ReflectionEngine.js';

/** The only model of the versions that did not record one. */
const LEGACY_MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
/** Cleanup is checked every minute, so a check finds a sync that is at most this old. */
const SYNCED_JUST_NOW_MS = 90_000;
/** How long a due sweep waits for a process that can sync first. */
const SWEEP_HANDOVER_MS = 5 * 60_000;

/**
 * A vector may be written only while its embedding inputs still match, and no
 * other program has moved the row to another model. Compared
 * as read, under the write lock: SQLite returns half an emoji as other
 * characters, so a text bound to a query can differ from the row it came from.
 */
function writeIfSameText<T>(memory: Memory, live: SQL | undefined, write: () => T): T | undefined {
  return getDb().transaction((tx) => {
    const current = tx.select().from(schema.memories).where(live).get();
    return current && (['type', 'content', 'concept', 'triggerPattern', 'actionPattern', 'embeddingModel'] as const)
      .every((field) => current[field] === memory[field]) ? write() : undefined;
  }, { behavior: 'immediate' });
}

export type NamespaceMode = 'none' | 'filter' | 'isolated';

export interface BrainConfig {
  /** Path to SQLite database file. Defaults to ./engram.db */
  dbPath?: string;
  /** Default source tag for stored memories */
  defaultSource?: string;
  /** Memory decay and garbage collection policy */
  decayPolicy?: Partial<DecayPolicyConfig>;
  /**
   * Namespace behavior. Defaults to `none`.
   * - none: read across projects by default and preserve an explicit namespace on store
   * - filter: optional namespace filtering with per-request overrides
   * - isolated: require one fixed namespace and reject overrides/cross-namespace access
   */
  namespaceMode?: NamespaceMode;
  /** Namespace used by `filter` and `isolated` modes. */
  namespace?: string;
  /** Contradiction detection configuration */
  contradictionConfig?: Partial<ContradictionConfig>;
  /** Path to persist the vector index for fast startup. Defaults to {dbPath}.index */
  indexPath?: string;
  /** Enable hybrid vector + BM25 retrieval. Defaults to ENGRAM_HYBRID_SEARCH (1/true), otherwise false. */
  hybridSearch?: boolean;
  /** Reflection engine configuration */
  reflection?: Partial<ReflectionConfig>;
}

export interface StoreInput {
  content: string;
  type?: MemoryType;
  source?: string;
  sessionId?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  importance?: number;
  /** When the event occurred, or the date of the source a fact was taken from */
  eventAt?: Date;
  /** Found by an AI in an old session, not said now: a fact that is already known does not get newer. */
  extracted?: boolean;
  /** For semantic: concept label */
  concept?: string;
  /** For procedural: trigger condition */
  triggerPattern?: string;
  /** For procedural: action to take */
  actionPattern?: string;
  /** Override the default namespace; null stores globally in filter mode. */
  namespace?: string | null;
}

export interface StoreResult {
  /** The stored memory */
  memory: Memory;
  /** True when the write reused an existing live memory. */
  deduplicated?: boolean;
  /** Unverified heuristic candidates (empty if detection is disabled). */
  contradictions: ContradictionCheckResult;
  /**
   * True when contradiction auto-resolution archived this memory immediately
   * (keep_oldest / keep_important). The returned record is already archived and
   * will never be recalled — no 'stored' event is fired for it.
   */
  discarded?: boolean;
}

export interface EmbeddingStatus {
  mixedEmbeddingModels?: ReturnType<typeof mixedEmbeddingModels>;
  /** Currently active embedding model */
  currentModel: string;
  /** Dimension of the current model's embeddings */
  currentDimension: number;
  /** Total memories with embeddings */
  totalEmbedded: number;
  /** Memories embedded with the current model */
  currentModelCount: number;
  /** Memories embedded with a different (stale) model */
  staleCount: number;
  /** Memories with no model ID recorded (legacy) */
  legacyCount: number;
  /**
   * Memories whose stored vector has a different dimension than the active
   * model produces. These are readable but can never be searched — the index
   * cannot hold a vector it cannot compare — so `re_embed` is the only way to
   * bring them back into retrieval.
   */
  dimensionMismatchCount: number;
  /** Whether a re-embedding is needed */
  needsReEmbed: boolean;
}

export interface ReEmbedProgress {
  /** Total memories to re-embed */
  total: number;
  /** Memories processed so far */
  processed: number;
  /** Memories that failed to re-embed */
  failed: number;
  /** IDs that failed */
  failedIds: string[];
  /** Duration in milliseconds */
  durationMs: number;
}

export interface IndexStatus {
  /** How the index was loaded on last init */
  loadedFrom: 'disk' | 'database' | 'not_loaded';
  /**
   * Number of entries in the vector index right now.
   *
   * Live, not a snapshot from init: two processes over one database reported
   * different counts for the same file because each kept answering with what it
   * had loaded at startup.
   */
  entryCount: number;
  /** Embedding dimension */
  dimension: number;
  /** Path to the persisted index file (if configured) */
  indexPath: string | null;
  /** Whether a persisted index file exists on disk */
  indexFileExists: boolean;
  /** How many memories were added incrementally at init (0 if full rebuild) */
  incrementalCount: number;
  /** Init duration in milliseconds */
  initDurationMs: number;
  /** How many reconciles pulled in work committed by another process */
  externalSyncCount: number;
  /** Entries added by those reconciles since init */
  externalAdded: number;
  /** Entries dropped by those reconciles since init */
  externalRemoved: number;
  /**
   * Entries those reconciles re-indexed because the stored vector had changed
   * under an id the index already held — a pulled update, or a re-embed by
   * another process.
   */
  externalRefreshed: number;
  /**
   * Memories those reconciles could not index because their vector came from a
   * different embedding model. Non-zero means `re_embed` is due — the memories
   * exist and are readable, but no search will surface them.
   */
  externalSkipped: number;
  /**
   * Vectors the index could not hold because they came from a model of another
   * dimension: what the last full pass (initialize or rebuildIndex) counted,
   * plus anything refused by a write since. Like `externalSkipped` this is a
   * `re_embed` signal — these memories are stored but unsearchable. The
   * authoritative total is `embeddingStatus().dimensionMismatchCount`, which
   * counts the database rather than one pass over it.
   */
  dimensionMismatched: number;
}

/** What the vector index was last reconciled against. */
interface IndexClaim {
  /**
   * Counters as of the moment the fingerprint below was taken, or null when the
   * two could not be shown to belong to the same instant — a commit in that
   * window may be in the fingerprint without having reached the index, so the
   * fast path must not trust them.
   */
  counters: ChangeCounters | null;
  /** Fingerprint of the live rows at that moment. */
  baseline: StoreBaseline;
  /**
   * The connection the counters came from. `total_changes()` restarts at zero
   * on a reopen, so counters from a previous connection say nothing.
   */
  connection: unknown;
}

export interface TagInfo {
  tag: string;
  count: number;
}

export interface Collection {
  name: string;
  prefix: string;
  tags: TagInfo[];
  totalMemories: number;
}

function collectionPrefix(tag: string): string {
  const colon = tag.indexOf(':');
  return colon > 0 ? tag.slice(0, colon) : 'default';
}

/** A search result: the stored memory plus cosine similarity, ordered by retrieval relevance. */
export type SearchHit = Memory & { score: number };

export interface SearchOptions extends Pick<RecallOptions, 'since' | 'until' | 'tags'> {
  topK?: number;
  /** Lowest cosine similarity to return. Defaults to the limit of the embedding model. */
  threshold?: number;
  types?: MemoryType[];
  sources?: string[];
  /** Narrow results to this exact namespace without changing access scope. */
  namespace?: string;
  /** Narrow results to memories whose namespace is NULL. */
  global?: true;
  /** If true, search across all namespaces (only meaningful when brain has a namespace configured) */
  crossNamespace?: boolean;
}

export interface MemoryStats {
  mixedEmbeddingModels?: ReturnType<typeof mixedEmbeddingModels>;
  total: number;
  byType: Record<MemoryType, number>;
  bySource: Record<string, number>;
  byNamespace: { namespace: string | null; count: number }[];
  dbPath: string;
  indexSize: number;
  graphNodes: number;
  graphEdges: number;
  /** Active namespace, or null for shared pool */
  namespace: string | null;
  /** Active namespace behavior. */
  namespaceMode: NamespaceMode;
}

export class NeuralBrain {
  private config: BrainConfig;
  private readonly namespaceMode: NamespaceMode;
  private readonly activeNamespace?: string;
  private vectorSearch: VectorSearch;
  private graph: KnowledgeGraph;
  private assembler: ContextAssembler;
  private decayEngine: DecayEngine;
  private contradictionDetector: ContradictionDetector;
  private webhookManager: WebhookManager;
  private pluginRegistry: PluginRegistry;
  private reflectionEngine: ReflectionEngine;

  readonly episodic: EpisodicMemory;
  readonly semantic: SemanticMemory;
  readonly procedural: ProceduralMemory;

  private initialized = false;
  private indexStatus: IndexStatus = {
    loadedFrom: 'not_loaded',
    entryCount: 0,
    dimension: getEmbeddingDimension(),
    indexPath: null,
    indexFileExists: false,
    incrementalCount: 0,
    initDurationMs: 0,
    externalSyncCount: 0,
    externalAdded: 0,
    externalRemoved: 0,
    externalRefreshed: 0,
    externalSkipped: 0,
    dimensionMismatched: 0,
  };

  /**
   * The database state the in-memory index is known to match. See
   * syncIndexFromStore for how each part is used, and retrieval/indexBaseline
   * for why one marker alone is not enough.
   */
  private indexClaim: IndexClaim | null = null;
  private edgeRevision = 0;

  /**
   * In-flight reconcile, shared by concurrent readers so a burst of requests
   * triggers one pass rather than one per request.
   */
  private pendingSync: Promise<number> | null = null;
  private reEmbedding = false;

  constructor(config: BrainConfig = {}) {
    // Backwards compatibility: before namespaceMode existed, providing a
    // namespace enabled filtering. Keep that behavior for existing callers,
    // while an entirely unconfigured brain still defaults to `none`.
    const namespaceMode = config.namespaceMode ?? (config.namespace?.trim() ? 'filter' : 'none');
    if (!['none', 'filter', 'isolated'].includes(namespaceMode)) {
      throw new Error('namespaceMode must be one of: none, filter, isolated');
    }
    this.namespaceMode = namespaceMode;
    if (this.namespaceMode === 'isolated' && !config.namespace?.trim()) {
      throw new Error('namespace is required when namespaceMode is "isolated"');
    }
    this.activeNamespace = this.namespaceMode === 'none' ? undefined : config.namespace?.trim() || undefined;
    this.config = {
      ...config, namespaceMode: this.namespaceMode, namespace: this.activeNamespace,
      hybridSearch: config.hybridSearch ?? ['1', 'true'].includes(readEnvString(process.env, 'ENGRAM_HYBRID_SEARCH') ?? ''),
    };
    // Use the ACTIVE model's dimension, not the frozen module constant, so a
    // configured model switch cannot leave the index sized for the default. The
    // model id travels into the saved index so a cache from another model is
    // refused on load instead of scoring against incomparable vectors.
    this.vectorSearch = new VectorSearch(getEmbeddingDimension(), getEmbeddingModelId());
    this.graph = new KnowledgeGraph();
    this.assembler = new ContextAssembler(this.vectorSearch, this.graph, this.activeNamespace, this.namespaceMode === 'filter', this.config.hybridSearch);
    this.decayEngine = new DecayEngine(mergePolicy(config.decayPolicy ?? {}));
    this.contradictionDetector = new ContradictionDetector(config.contradictionConfig ?? {});
    this.webhookManager = new WebhookManager();
    this.pluginRegistry = new PluginRegistry();
    this.reflectionEngine = new ReflectionEngine(config.reflection);
    // Pass the namespace down: these classes are public (brain.episodic etc.)
    // and previously wrote to the shared null-namespace pool while their getters
    // read across every tenant.
    //
    // The sink is the second half of that: they also wrote to SQLite alone, so a
    // memory stored through them was counted by stats() but could never be
    // searched or walked in the graph. Everything they commit now lands in the
    // same in-memory state store() maintains.
    const indexSink: MemoryIndexSink = {
      followStoredModel: () => this.syncIndexFromStore(),
      beforeMemoryWrite: () => this.checkIndexClaimBeforeWrite(),
      onMemoryWritten: (write) => this.applyMemoryWrite(write),
    };
    this.episodic = new EpisodicMemory(this.activeNamespace, this.namespaceMode, indexSink);
    this.semantic = new SemanticMemory(this.activeNamespace, this.namespaceMode, indexSink);
    this.procedural = new ProceduralMemory(this.activeNamespace, this.namespaceMode, indexSink);
  }

  private resolveStoreNamespace(requested?: string | null): string | null {
    if (this.namespaceMode === 'none') return requested ?? null;
    if (this.namespaceMode === 'isolated') {
      if (requested !== undefined && requested !== this.activeNamespace) {
        throw new Error('namespace override is not allowed in isolated mode');
      }
      return this.activeNamespace!;
    }
    return requested === undefined ? this.activeNamespace ?? null : requested;
  }

  private resolveCrossNamespace(requested?: boolean): boolean {
    if (requested && this.namespaceMode === 'isolated') {
      throw new Error('cross-namespace access is not allowed in isolated mode');
    }
    return this.namespaceMode === 'filter' && requested === true;
  }

  /** Whether a read covers several projects, so that every memory has to name its own. */
  readsAcrossProjects(crossNamespace?: boolean): boolean {
    return this.namespaceMode === 'none' || this.resolveCrossNamespace(crossNamespace);
  }

  /** Whether a database row is visible to this brain instance. */
  canAccessNamespace(namespace: string | null | undefined): boolean {
    return this.namespaceMode === 'none' || namespace === this.activeNamespace
      || (this.namespaceMode === 'filter' && namespace == null);
  }

  private memoryScope(includeGlobal = false): SQL | undefined {
    return namespaceScope(this.namespaceMode, this.activeNamespace, includeGlobal);
  }

  /**
   * The rows this brain's index is expected to mirror.
   *
   * Shared by initialize, the reconcile, the rebuild and the staleness
   * fingerprint — a fingerprint taken over a different predicate than the
   * reconcile uses would hide changes inside the reconcile's own scope.
   */
  private liveConditions(): SQL[] {
    const conditions: SQL[] = [isNull(schema.memories.archivedAt)];
    // Isolated instances keep only their own tenant in memory. Filter mode keeps
    // the full index because its explicit crossNamespace option needs it.
    if (this.namespaceMode === 'isolated') {
      conditions.push(eq(schema.memories.namespace, this.activeNamespace!));
    }
    return conditions;
  }

  /** Probe once for models whose output dimension is unknown. */
  private async resolveModelDimension(model: string): Promise<number> {
    if (MODEL_DIMENSIONS[model] === undefined) {
      MODEL_DIMENSIONS[model] = (await embed('x', model)).length;
    }
    return MODEL_DIMENSIONS[model];
  }

  /**
   * Prefer the live store's majority tracked model, or the legacy model for untracked rows.
   * An isolated project without memories starts on the model of the other projects, or the
   * dashboard and every client that is not bound to it could not find what it stores.
   */
  private detectStoredEmbeddingModel(ownOnly = false): string | undefined {
    const count = (conditions: SQL[]) => getDb()
      .select({ model: schema.memories.embeddingModel, count: sql<number>`count(*)` })
      .from(schema.memories)
      .where(and(...conditions, sql`${schema.memories.embedding} IS NOT NULL`))
      .groupBy(schema.memories.embeddingModel)
      .orderBy(desc(sql`count(*)`), schema.memories.embeddingModel).all();
    const own = count(this.liveConditions());
    const modelCounts = own.length > 0 || ownOnly ? own : count([isNull(schema.memories.archivedAt)]);
    return modelCounts.find((row) => row.model !== null)?.model
      ?? (modelCounts.length > 0 ? LEGACY_MODEL_ID : undefined);
  }

  /**
   * Add a vector to the index, counting rather than throwing when it came from
   * a model of another dimension.
   *
   * upsert() rejects a length mismatch on purpose — cosine similarity over
   * mixed dimensions scores garbage — but a write path that lets that reach the
   * caller turns one incompatible row into a failed store or an
   * un-initialisable database. Returns false when the vector was refused.
   */
  private indexVector(entry: VectorEntry, model: string): boolean {
    if (model !== this.vectorSearch.embeddingModel) {
      this.vectorSearch.remove(entry.id);
      return false;
    }
    if (upsertIfCompatible(this.vectorSearch, entry)) return true;
    this.indexStatus.dimensionMismatched++;
    return false;
  }

  /**
   * Take a row committed by brain.episodic / .semantic / .procedural into the
   * index and graph. See memory/MemoryIndexSink.
   */
  private async applyMemoryWrite(write: MemoryIndexWrite): Promise<void> {
    this.indexVector({
      id: write.id,
      vector: write.vector,
      type: write.type,
      namespace: write.namespace,
    }, write.embeddingModel);
    this.graph.addNode({ id: write.id, type: write.type, concept: write.concept ?? undefined });
    for (const edge of write.edges ?? []) {
      this.graph.addEdge({
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        relationship: edge.relationship,
        strength: edge.strength,
        bidirectional: edge.bidirectional,
      });
    }
    // This write moved the store fingerprint, and the index is already in step
    // with it — claim it so the next read does not pay for a reconcile that
    // would find nothing to do.
    await this.refreshIndexBaseline();
  }

  /**
   * Drop the claim if it was already stale before this write. A local write
   * can advance a valid claim, but cannot vouch for unseen earlier commits.
   */
  private checkIndexClaimBeforeWrite(): void {
    if (!this.claimHolds(readChangeCounters(getDb()))) this.indexClaim = null;
  }

  private async refreshIndexBaseline(scanStart?: ChangeCounters): Promise<void> {
    const db = getDb();
    const before = scanStart ?? readChangeCounters(db);
    const claim = this.indexClaim;
    const pendingEdges = this.edgeRevision !== readEdgeRevision(db);
    if (pendingEdges || (!scanStart && (!claim?.counters || claim.connection !== getDatabaseConnection()
      || claim.counters.dataVersion !== before.dataVersion
      || appliedMemoryIdsSince(db, claim.counters.localChanges).length > 0))) {
      this.indexClaim = null;
      return;
    }
    const baseline = await readStoreBaseline(db, this.liveConditions());
    this.claimIndexState(before, baseline);
  }

  /**
   * Claim `baseline` as the state the index matches, pairing it with the
   * counters only if nothing committed while the two were being read.
   *
   * That check is the important part. A commit landing between the counter read
   * and the fingerprint read would be inside the fingerprint but not inside the
   * index — claiming that pair would let the fast path vouch for a memory that
   * never got indexed. Dropping the claim instead costs one reconcile.
   *
   * A counter that cannot be read at all is a different matter: nothing has
   * necessarily changed, so the fingerprint is still claimed and only the O(1)
   * path is given up (countersMatch refuses an unknown counter).
   */
  private claimIndexState(before: ChangeCounters, baseline: StoreBaseline): void {
    const after = readChangeCounters(getDb());
    if (!sameCounters(before, after)) {
      this.indexClaim = null;
      return;
    }
    this.indexClaim = { counters: after, baseline, connection: getDatabaseConnection() };
  }

  /**
   * Initialize the brain: connect to DB, load vector index and graph.
   * Must be called before any other method.
   *
   * If a persisted index exists on disk, loads it and only adds new memories
   * incrementally. Otherwise, does a full rebuild from the database.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    const initStart = Date.now();

    const db = this.openDb();
    getDatabaseConnection().users.add(this);
    rescanAfterClockFault(db);
    // Before the model is chosen: a program that changes it from here on is noticed by the next call.
    const scanStart = readChangeCounters(db);
    if (!readEnvString(process.env, 'ENGRAM_EMBEDDING_MODEL')) {
      const storedModel = this.detectStoredEmbeddingModel();
      if (storedModel && storedModel !== getEmbeddingModelId()) {
        // One model per process: switching it would leave the other brain without a single hit.
        for (const other of getDatabaseConnection().users) {
          const otherModel = other !== this && other instanceof NeuralBrain && other.detectStoredEmbeddingModel(true);
          if (!otherModel || otherModel === storedModel) continue;
          releaseDatabase(this);
          throw new Error(`Another brain in this process searches memories embedded with ${otherModel}, and these use ${storedModel}. `
            + 'Shut that brain down first, use a separate process, or run re_embed on one of them.');
        }
        switchEmbeddingModel(storedModel);
        const migrationHint = storedModel === DEFAULT_MODEL_ID ? ''
          : ` To move to ${DEFAULT_MODEL_ID}, run: engram model switch`;
        console.error(`[engram] Existing embeddings use ${storedModel}; keeping it.${migrationHint}`);
      }
    }
    const currentModel = getEmbeddingModelId();
    const excluded = db.select({ n: sql<number>`count(*)` }).from(schema.memories).where(and(
      ...this.liveConditions(), sql`${schema.memories.embedding} IS NOT NULL`,
      sql`${schema.memories.embeddingModel} IS NOT ${currentModel}`)).get()!.n;
    if (excluded > 0) {
      // Only a fixed model differs from the one of the store. re_embed would move everybody else to it.
      const help = this.detectStoredEmbeddingModel() === currentModel ? 'run re_embed to bring them back.'
        : `ENGRAM_EMBEDDING_MODEL fixes ${currentModel} here. Remove it to search with the model of the store.`;
      console.error(`[engram] ${excluded} memories use another or an unrecorded embedding model and are excluded from search; ${help}`);
    }
    this.vectorSearch.setDimension(await this.resolveModelDimension(currentModel));
    this.vectorSearch.setModelId(currentModel);
    this.indexStatus.dimension = this.vectorSearch.dimension;
    this.decayEngine.updatePolicy(this.readDecayPolicy());
    const indexPath = this.resolveIndexPath();

    this.vectorSearch.clear();

    // Try loading persisted vector index from disk
    let cachedIds: Set<string> | null = null;
    if (indexPath) {
      this.indexStatus.indexPath = indexPath;
      this.indexStatus.indexFileExists = fs.existsSync(indexPath);

      if (this.indexStatus.indexFileExists) {
        try {
          const meta = this.vectorSearch.loadFromDisk(indexPath);
          if (meta) {
            cachedIds = meta.ids;
            this.indexStatus.loadedFrom = 'disk';
            this.indexStatus.entryCount = meta.entryCount;
          }
        } catch {
          // Corrupt or incompatible index — fall through to full rebuild
          cachedIds = null;
          this.vectorSearch.clear();
        }
      }
    }

    const allMemories = await db
      .select()
      .from(schema.memories)
      .where(and(...this.liveConditions()));

    // Keyed once: a per-id lookup over the entry array would make loading an
    // index of n entries cost O(n^2), which is the whole reason the cache exists.
    const cachedEntries = cachedIds ? this.vectorSearch.entriesById() : null;

    let incrementalCount = 0;
    let dimensionMismatched = 0;

    for (const memory of allMemories) {
      const compatibleModel = memory.embeddingModel === currentModel;
      if (memory.embedding && !compatibleModel
        && storedDimension(memory.embedding) !== this.vectorSearch.dimension) {
        dimensionMismatched++;
      }
      if (memory.embedding && compatibleModel) {
        // The cache is checked against the row, not merely for the id. Trusting
        // it blindly is how a vector the database had already replaced — a
        // semantic.update(), a re-embed by another process — survived every
        // restart: the id was present, so the stale vector was kept and then
        // written back out at shutdown.
        const current = indexEntryIsCurrent(cachedEntries?.get(memory.id), {
          embedding: memory.embedding,
          type: memory.type,
          namespace: memory.namespace ?? null,
        });
        if (!current) {
          const indexed = this.indexVector({
            id: memory.id,
            vector: storedVector(memory.embedding),
            type: memory.type as MemoryType,
            namespace: memory.namespace ?? undefined,
          }, currentModel);
          if (indexed) incrementalCount++;
          else dimensionMismatched++;
        }
      }
    }

    // Only live rows with a compatible stored vector can retain a cached entry.
    if (cachedIds) {
      const activeIds = new Set(allMemories
        .filter((m) => m.embedding && m.embeddingModel === currentModel
          && storedDimension(m.embedding) === this.vectorSearch.dimension)
        .map((m) => m.id));
      for (const id of cachedIds) {
        if (!activeIds.has(id)) {
          this.vectorSearch.remove(id);
        }
      }
    }

    this.reloadGraph(allMemories);

    // Update status
    if (!cachedIds) {
      this.indexStatus.loadedFrom = 'database';
    }
    this.indexStatus.entryCount = this.vectorSearch.size;
    this.indexStatus.incrementalCount = incrementalCount;
    // A full pass just counted every incompatible row, so this replaces rather
    // than adds to whatever a previous pass or write recorded.
    this.indexStatus.dimensionMismatched = dimensionMismatched;
    this.indexStatus.initDurationMs = Date.now() - initStart;

    // Starting point for later reconciles: the index now matches what the
    // database held at this moment, so only commits after it need catching up.
    // The claim covers both connections — the pragma sees the others, and
    // total_changes() sees this one, which is the one a sync pull writes through.
    await this.refreshIndexBaseline(scanStart);

    this.initialized = true;

    // Fire plugin onStartup hooks
    void this.pluginRegistry.runHook('onStartup', {
      entryCount: this.vectorSearch.size,
      loadedFrom: this.indexStatus.loadedFrom,
      initDurationMs: this.indexStatus.initDurationMs,
    });
  }

  private reloadGraph(memories: Pick<Memory, 'id' | 'type' | 'concept'>[]): void {
    const connections = schema.memoryConnections;
    // Read before the edges, so a pull landing mid-load triggers the next reload.
    this.edgeRevision = readEdgeRevision(getDb());
    const edges = getDb().select({
      sourceId: connections.sourceId, targetId: connections.targetId, relationship: connections.relationship,
      strength: connections.strength, bidirectional: connections.bidirectional,
    }).from(connections).where(and(isNull(connections.deletedAt), visibleConnection())).all();
    this.graph.clear();
    for (const { id, type, concept } of memories) {
      this.graph.addNode({ id, type, concept: concept ?? undefined });
    }
    for (const edge of edges) {
      if (this.graph.getNode(edge.sourceId) && this.graph.getNode(edge.targetId)) {
        this.graph.addEdge(edge);
      }
    }
  }

  /**
   * Reconcile the in-memory vector index with memories committed since the last
   * pass, and report how many entries changed.
   *
   * Engram routinely runs several processes — REST server, MCP server, CLI —
   * against one SQLite file, each holding its own index built at startup. A
   * memory stored through one of them landed in SQLite immediately but stayed
   * unfindable everywhere else until that process restarted: `stats()` counted
   * it (that reads the database) while `search()` could not see it (that reads
   * the index).
   *
   * Detection used to be `PRAGMA data_version` alone. That pragma moves only
   * for commits by OTHER connections, which was exactly wrong for the case that
   * matters most: `SyncEngine` applies every pulled row through `getDb()` — this
   * brain's own connection — so the pragma stayed put, the post-pull
   * `onIndexRebuildNeeded -> syncIndexFromStore()` hook reconciled nothing, and
   * pulled memories stayed unsearchable until restart.
   *
   * So the check is now two counters — that pragma for other connections, plus
   * SQLite's `total_changes()` for this one — and neither moving is proof there
   * is nothing to do. That keeps the early-out as cheap as it was: two O(1)
   * reads, no table touched. When one HAS moved, a fingerprint of the live rows
   * (row count + newest `updated_at`) decides whether a memory actually changed,
   * because `total_changes()` also fires for session rows, webhook rows and
   * recall access stats, and reconciling on each of those would cost far more
   * than the bug being fixed. See retrieval/indexBaseline.
   *
   * Idempotent and safe to call on any read path.
   */
  async syncIndexFromStore(): Promise<number> {
    if (!this.initialized) return 0;

    // Join an in-flight pass before looking at anything. Checked the other way
    // round, a second reader would see the markers the running reconcile has
    // already claimed, conclude there was nothing to do, and search a
    // half-reconciled index. Everything up to assigning pendingSync stays
    // synchronous for that reason — an await in here would let two callers both
    // start a pass.
    if (this.pendingSync) return this.pendingSync;

    const counters = readChangeCounters(getDb());
    if (this.vectorSearch.embeddingModel !== getEmbeddingModelId()) this.indexClaim = null;
    if (this.claimHolds(counters)) return 0;

    const pass = this.reconcileIfStale(counters).catch((error: unknown) => {
      this.indexClaim = null;
      throw error;
    }).finally(() => {
      this.pendingSync = null;
    });
    this.pendingSync = pass;
    return pass;
  }

  /**
   * Whether nothing has committed on either side since the claim — the O(1)
   * early-out. Counters from a different connection are never trusted: see
   * IndexClaim.connection.
   */
  private claimHolds(current: ChangeCounters): boolean {
    const claim = this.indexClaim;
    if (!claim || claim.connection !== getDatabaseConnection()) return false;
    return countersMatch(claim.counters, current);
  }

  /** The staleness check — see syncIndexFromStore for what each marker covers. */
  private async reconcileIfStale(counters: ChangeCounters): Promise<number> {
    // Read before the reconcile's own query, so a commit landing mid-pass is
    // left unclaimed and retried by the next read rather than marked handled.
    const baseline = await readStoreBaseline(getDb(), this.liveConditions());

    // Any commit by another connection is reconciled outright, as it always
    // was: the fingerprint is a summary and a summary can repeat itself
    // (a delete and an insert carrying an older timestamp, say), which is a
    // risk worth taking for this connection's own chatter and not for
    // somebody else's data arriving. A null version means the backend cannot
    // report one — "unknown", so the fingerprint decides alone.
    const claimed = this.indexClaim;
    const externalCommit = counters.dataVersion !== null && counters.dataVersion !== claimed?.counters?.dataVersion;
    const db = getDb();
    const localChanges = claimed?.counters?.localChanges ?? null;
    const appliedIds = appliedMemoryIdsSince(db, localChanges);
    // Pulled edges (possibly by another process) leave the memory fingerprint unchanged.
    const pendingEdges = this.edgeRevision !== readEdgeRevision(db);
    if (appliedIds.length === 0 && !externalCommit && !pendingEdges
      && baselineMatches(claimed?.baseline ?? null, baseline)) {
      // Only other tables moved, or rows the index already agrees with. Re-claim
      // so the next read is back on the O(1) path.
      this.claimIndexState(counters, baseline);
      return 0;
    }

    return this.reconcileIndex(counters, baseline, appliedIds, externalCommit);
  }

  /** The reconcile itself — see syncIndexFromStore for why and when. */
  private async reconcileIndex(
    counters: ChangeCounters, baseline: StoreBaseline, appliedIds: string[], externalCommit: boolean,
  ): Promise<number> {
    const db = getDb();

    // An external writer can change any row without advancing the store-wide maximum.
    const previous = externalCommit ? null : this.indexClaim?.baseline ?? null;

    // Halfway through a re-embed most rows still carry the old model.
    if (!this.reEmbedding && this.vectorSearch.embeddingModel === getEmbeddingModelId()
      && !readEnvString(process.env, 'ENGRAM_EMBEDDING_MODEL')) {
      const storedModel = this.detectStoredEmbeddingModel();
      if (storedModel && storedModel !== getEmbeddingModelId()) switchEmbeddingModel(storedModel);
    }

    const currentModel = getEmbeddingModelId();
    if (this.vectorSearch.embeddingModel !== currentModel) {
      this.vectorSearch.setDimension(await this.resolveModelDimension(currentModel));
      this.vectorSearch.setModelId(currentModel);
    }

    const liveRows = await db
      .select({
        id: schema.memories.id,
        type: schema.memories.type,
        concept: schema.memories.concept,
        model: schema.memories.embeddingModel,
        dimension: sql<number | null>`length(${schema.memories.embedding}) / 2`,
      })
      .from(schema.memories)
      .where(and(...this.liveConditions()));

    const live = new Map(liveRows.map((r) => [r.id, r]));
    // Keyed rather than a bare id set: the refresh pass below has to compare the
    // indexed vector against the stored one, and this costs the same to build.
    const indexed = this.vectorSearch.entriesById();

    let removed = 0;
    for (const id of indexed.keys()) {
      const row = live.get(id);
      if (row?.dimension !== this.vectorSearch.dimension || row.model !== currentModel) {
        this.vectorSearch.remove(id);
        indexed.delete(id);
        removed++;
      }
    }

    const missing = liveRows
      .filter(({ id, model, dimension }) => dimension === this.vectorSearch.dimension
        && model === currentModel && !indexed.has(id))
      .map(({ id }) => id);
    let added = 0;
    let skipped = liveRows.filter(({ model, dimension }) => dimension !== null
      && (model !== currentModel || dimension !== this.vectorSearch.dimension)).length;

    // Chunked: SQLite caps variables per statement, and a process that has been
    // idle for a while can come back to thousands of new memories.
    const CHUNK = 400;
    for (let i = 0; i < missing.length; i += CHUNK) {
      const rows = await db
        .select()
        .from(schema.memories)
        .where(inArray(schema.memories.id, missing.slice(i, i + CHUNK)));

      for (const memory of rows) {
        if (memory.embedding && memory.embeddingModel === this.vectorSearch.embeddingModel) {
          const ok = upsertIfCompatible(this.vectorSearch, {
            id: memory.id,
            vector: storedVector(memory.embedding),
            type: memory.type as MemoryType,
            namespace: memory.namespace ?? undefined,
          });
          if (ok) added++;
          else skipped++;
        }
      }
    }

    const refreshed = await this.refreshChangedVectors(previous, baseline, indexed, appliedIds);

    this.reloadGraph(liveRows);
    this.claimIndexState(counters, baseline);

    const changed = added + removed + refreshed;
    if (changed > 0 || skipped !== this.indexStatus.externalSkipped) {
      this.indexStatus.externalSyncCount++;
      this.indexStatus.externalAdded += added;
      this.indexStatus.externalRemoved += removed;
      this.indexStatus.externalRefreshed += refreshed;
    }
    this.indexStatus.externalSkipped = skipped;

    return changed;
  }

  /**
   * Re-index rows whose vector changed under an id the index already holds.
   *
   * A sync pull applies updates as well as inserts — the same row id coming
   * back with different content — and so does a re-embed run by another
   * process. An add/remove-only reconcile sees no membership change for those
   * and leaves the superseded vector in place, which then outranks fresher
   * memories for the old content.
   *
   * Refresh newer rows plus the exact ids applied by sync, whose remote clocks
   * can be older than the local maximum. Without a valid prior claim, compare
   * all live vectors because no timestamp boundary is known to be safe.
   */
  private async refreshChangedVectors(
    previous: StoreBaseline | null,
    baseline: StoreBaseline,
    indexed: Map<string, VectorEntry>,
    appliedIds: string[],
  ): Promise<number> {
    const since = previous?.maxUpdatedAt ?? null;
    const advanced = since === null || (baseline.maxUpdatedAt !== null && baseline.maxUpdatedAt > since);
    if (!advanced && appliedIds.length === 0) return 0;

    const select = (condition?: SQL) => getDb().select().from(schema.memories).where(and(...this.liveConditions(), condition)).all();
    const rows = since === null ? select() : advanced ? select(gt(schema.memories.updatedAt, since)) : [];
    // Chunked like the added ones: a first sync applies more rows than SQLite takes variables.
    const CHUNK = 400;
    for (let i = 0; since !== null && i < appliedIds.length; i += CHUNK) {
      rows.push(...select(and(inArray(schema.memories.id, appliedIds.slice(i, i + CHUNK)),
        advanced ? lte(schema.memories.updatedAt, since) : undefined)));
    }

    let refreshed = 0;
    for (const memory of rows) {
      const entry = indexed.get(memory.id);
      // Ids the index did not have are the add path's job, and were handled above.
      if (!entry || !memory.embedding
        || memory.embeddingModel !== this.vectorSearch.embeddingModel) continue;
      const current = indexEntryIsCurrent(entry, {
        embedding: memory.embedding,
        type: memory.type,
        namespace: memory.namespace ?? null,
      });
      if (current) continue;
      if (upsertIfCompatible(this.vectorSearch, {
        id: memory.id,
        vector: storedVector(memory.embedding),
        type: memory.type as MemoryType,
        namespace: memory.namespace ?? undefined,
      })) {
        refreshed++;
      }
    }
    return refreshed;
  }

  private defaultImportance(type: string, source: string | null): number {
    const aiClient = source === 'claude-code' || source === 'ollama';
    if (type === 'semantic') return aiClient ? 0.85 : 0.7;
    if (type === 'procedural') return aiClient ? 0.8 : 0.5;
    return aiClient ? 0.75 : 0.5;
  }

  /**
   * Store a new memory.
   */
  async store(input: StoreInput): Promise<StoreResult> {
    return this.storeWithEmbedding(input);
  }

  /** Embed once, then store in order so deduplication and links see earlier writes. */
  async storeBatch(inputs: StoreInput[]): Promise<StoreResult[]> {
    this.assertInitialized();
    if (inputs.length === 0) return [];
    for (const input of inputs) assertSyncText(input);
    await this.syncIndexFromStore();
    const model = getEmbeddingModelId();
    const embeddings = await embedBatch(inputs.map((input) => memoryEmbeddingText({
      ...input, concept: input.concept ?? extractConcept(input.content),
    })));
    const results: StoreResult[] = [];
    for (const [index, input] of inputs.entries()) {
      results.push(await this.storeWithEmbedding(input, { vector: embeddings[index]!, model }));
    }
    return results;
  }

  private async storeWithEmbedding(
    input: StoreInput, precomputed?: { vector: Float32Array; model: string }, id?: string,
  ): Promise<StoreResult> {
    this.assertInitialized();
    const dedupThreshold = readDedupThreshold(process.env);
    // Checked before anything is embedded or written. `input.importance ??
    // default` let any number through — NaN is not nullish, so it reached
    // SQLite, which stores NaN as NULL and then rejects the row on a NOT NULL
    // constraint. Out-of-range values were accepted outright: importance 100
    // outranks every other memory in recall and can never fall below the
    // archive threshold, so the memory becomes permanent and always first.
    if (input.importance !== undefined) assertValidImportance(input.importance);

    const db = getDb();
    const type = input.type ?? 'episodic';
    const source = input.source ?? this.config.defaultSource ?? null;

    const { dataVersion } = readChangeCounters(db);
    await this.syncIndexFromStore();
    const concept = input.concept ?? extractConcept(input.content);
    const model = getEmbeddingModelId();
    const embedding = precomputed?.model === model ? precomputed.vector : await embed(memoryEmbeddingText({ ...input, type, concept }));
    this.assertInitialized();
    this.vectorSearch.assertModel(model);
    const embeddingBuf = packFP16(embedding);
    // No awaits before the transaction: a slow embed must not backdate the
    // memory and its auto-link edges behind another process's sync cursor.
    const now = new Date().toISOString();
    const taken = id && db.select({ id: schema.memories.id }).from(schema.memories).where(eq(schema.memories.id, id)).get();
    const record: NewMemory = {
      id: id && !taken ? id : uuidv4(),
      type,
      content: input.content,
      concept,
      triggerPattern: input.triggerPattern ?? null,
      actionPattern: input.actionPattern ?? null,
      embedding: embeddingBuf,
      embeddingDim: embedding.length,
      embeddingModel: model,
      importance: input.importance ?? this.defaultImportance(type, source),
      source,
      sessionId: input.sessionId ?? null,
      eventAt: input.eventAt?.toISOString() ?? now,
      namespace: this.resolveStoreNamespace(input.namespace),
      tags: JSON.stringify(input.tags ?? []),
      metadata: JSON.stringify(input.metadata ?? {}),
      createdAt: now,
      updatedAt: now,
    };

    assertSyncText(record);
    const file = input.metadata?.['claudeMemoryFile'];
    const mirror = source === 'claude-code' && type === 'semantic' && typeof file === 'string' && input.tags?.includes('memory-file');
    const duplicate = mirror ? undefined : this.deduplicateStore(record, embedding, dedupThreshold ?? similarityLimits().merge, input.extracted);
    if (duplicate) {
      await this.refreshIndexBaseline();
      return duplicate;
    }

    // ── Auto-link: pick the most similar neighbours to connect to.
    // This builds the neural network organically — every new memory connects to
    // its closest neighbours. The new memory is not in the index yet, so it
    // cannot match itself.
    let edges: NewMemoryConnection[] = [];
    try {
      // Namespace-scoped: the shared in-memory index holds every tenant's
      // vectors, so an unscoped search created cross-namespace graph edges.
      const similar = this.vectorSearch.search(embedding, 4, similarityLimits().link, undefined, record.namespace);
      edges = similar
        .filter((s) => s.id !== record.id)
        .slice(0, 3)
        .map((n) => ({
          id: uuidv4(),
          sourceId: record.id!,
          targetId: n.id,
          relationship: 'relates_to' as RelationshipType,
          strength: Math.round(n.similarity * 100) / 100,
          bidirectional: true,
          metadata: '{}',
          createdAt: now,
          updatedAt: now,
        }));
    } catch {
      // Auto-link is best-effort — don't fail the store
      edges = [];
    }

    // Atomic: the memory row and its auto-link edges land together or not at
    // all. They used to be separate awaited statements, so a crash between them
    // left a memory with no edges, and an edge insert that hit the targetId
    // foreign key threw only after the row was already committed.
    //
    // The callback MUST stay synchronous — better-sqlite3 transactions do not
    // await, so every async step (embedding) happens above.
    this.checkIndexClaimBeforeWrite();
    let moved = false;
    const mirroredId = db.transaction((tx) => {
      // Under the lock: while the text was embedded, another program may have moved the store to another
      // model, and a memory on the earlier one would be hidden from every search.
      if (!readEnvString(process.env, 'ENGRAM_EMBEDDING_MODEL') && readChangeCounters(db).dataVersion !== dataVersion) {
        moved = (this.detectStoredEmbeddingModel() ?? model) !== model;
        if (moved) return undefined;
      }
      // Check under the insert lock so simultaneous first saves claim one row.
      if (mirror) {
        const m = schema.memories;
        // Another computer can have its own file of this name for a project at the same path.
        // A backup brings the mark of the computer it is from.
        const own = getMirrorOrigin();
        const given = input.metadata?.['claudeMemoryOrigin'];
        const origin = typeof given === 'string' ? given : own;
        const mark = sql<string | null>`json_extract(${m.metadata}, '$.claudeMemoryOrigin')`;
        const existing = tx.select({ id: m.id, mark }).from(m).where(and(
          isNull(m.archivedAt), eq(m.source, source), eq(m.type, type),
          sql`${m.namespace} IS ${record.namespace}`, sql`json_extract(${m.metadata}, '$.claudeMemoryFile') = ${file}`,
          or(sql`${mark} = ${origin}`, and(sql`${mark} IS NULL`, origin === own ? undefined : eq(m.content, input.content))),
        )).orderBy(sql`${mark} IS NULL`).get();
        if (existing && existing.mark === null && origin === own) {
          // Up to 0.22.1 records had no mark. The first computer that saves the file again takes them over.
          tx.update(m).set({
            metadata: sql`json_set(${m.metadata}, '$.claudeMemoryOrigin', ${own})`,
            updatedAt: editedAt(m.updatedAt, now), deviceId: getDeviceId(),
          }).where(eq(m.id, existing.id)).run();
        }
        if (existing) return existing.id;
        record.metadata = JSON.stringify({ ...input.metadata, claudeMemoryOrigin: origin });
      }
      record.deviceId = getDeviceId();
      for (const edge of edges) edge.deviceId = record.deviceId;
      tx.insert(schema.memories).values(record).run();
      if (edges.length > 0) {
        // upsertConnections rather than a raw insert: the source id is fresh
        // here, but going through the shared helper keeps every
        // memory_connections write path consistent with the tombstone
        // resurrection rule (see graph/connectionStore.ts).
        upsertConnections(tx, edges);
      }
      return undefined;
    }, { behavior: 'immediate' });
    if (moved) return this.storeWithEmbedding(input, undefined, id);
    if (mirroredId) {
      const current = db.select().from(schema.memories).where(eq(schema.memories.id, mirroredId)).get();
      // A backup brings the file as it was then. What the hook sends has no date: the file says it now.
      const saidAt = input.eventAt && statementDate(record as Memory);
      const memory = saidAt && current && Date.parse(saidAt) < Date.parse(statementDate(current))
        ? current : await this.updateMemory(mirroredId, { content: input.content, ...(saidAt ? { saidAt } : {}) });
      return {
        memory, deduplicated: true,
        contradictions: { hasContradictions: false, contradictions: [], candidatesChecked: 0, latencyMs: 0 },
      };
    }

    // In-memory state is updated only after the durable write succeeded —
    // previously the index and graph were advanced before the edges were
    // written, so a failure left them ahead of the database.
    //
    // Guarded, because this runs AFTER the commit: a switchEmbeddingModel() at
    // runtime leaves the index sized for the previous model, and an unguarded
    // upsert threw here with the row already durable — a store() that reported
    // failure while leaving the memory behind. The row is kept and counted
    // instead; it is readable but unsearchable until re_embed resizes the index.
    this.indexVector({ id: record.id!, vector: embedding, type, namespace: record.namespace }, model);
    this.graph.addNode({ id: record.id!, type, concept: record.concept ?? undefined });
    for (const edge of edges) {
      this.graph.addEdge({
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        relationship: edge.relationship as RelationshipType,
        strength: edge.strength ?? 1.0,
        bidirectional: true,
      });
    }

    // ── Contradiction detection ──
    let contradictionResult: ContradictionCheckResult = {
      hasContradictions: false,
      contradictions: [],
      candidatesChecked: 0,
      latencyMs: 0,
    };

    try {
      contradictionResult = await this.contradictionDetector.check(
        input.content,
        embedding,
        record.id!,
        this.vectorSearch,
        record.namespace,
        record.source,
        record.tags,
      );

      // Persist nominations only; verification adds them to the live graph.
      if (contradictionResult.hasContradictions) {
        const queued = [];
        for (const c of contradictionResult.contradictions) {
          const edgeId = uuidv4();
          const edge: NewMemoryConnection = {
            id: edgeId,
            sourceId: c.newMemoryId,
            targetId: c.existingMemoryId,
            relationship: 'contradicts' as RelationshipType,
            strength: c.confidence,
            bidirectional: true,
            metadata: JSON.stringify({
              status: 'candidate',
              signals: c.signals.map((s) => s.type),
              suggestedStrategy: c.suggestedStrategy,
            }),
            createdAt: now,
            updatedAt: now,
          };

          const inserted = db.transaction((tx) => insertContradictionCandidate(tx, { ...edge, deviceId: getDeviceId() }),
            { behavior: 'immediate' });
          if (inserted) queued.push(c);
        }
        contradictionResult = { ...contradictionResult, contradictions: queued, hasContradictions: queued.length > 0 };
      }
    } catch (error: unknown) {
      console.error('[engram] Contradiction candidate detection failed:', error);
    }

    const [inserted] = await db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, record.id!))
      .limit(1);

    // Another writer may have archived the row while detection was running.
    if (inserted!.archivedAt) {
      await this.refreshIndexBaseline();
      return { memory: inserted!, contradictions: contradictionResult, discarded: true };
    }

    // ── Fire webhooks ──
    this.webhookManager.fire('stored', {
      id: inserted!.id,
      type: inserted!.type,
      source: inserted!.source,
      importance: inserted!.importance,
    });

    // Fire plugin hooks
    void this.pluginRegistry.runHook('onStore', {
      memory: inserted!,
      contradictions: 0,
    });

    // Count the store toward reflection. When it becomes due, the connected AI
    // picks it up via getReflectionTasks() (request_reflection) — Engram runs no
    // LLM of its own.
    if (inserted!.source !== 'reflection') {
      this.reflectionEngine.notifyStore();
    }

    // This write (and anything auto-resolution archived along with it) moved the
    // store fingerprint, and the index already reflects it — claim it so the
    // next read early-outs instead of paying for a reconcile with nothing to do.
    await this.refreshIndexBaseline();

    return { memory: inserted!, contradictions: contradictionResult };
  }

  private deduplicateStore(record: NewMemory, embedding: Float32Array, threshold: number, extracted = false): StoreResult | undefined {
    if (embedding.length !== this.vectorSearch.dimension) return undefined;
    const db = getDb();
    const neighbours = this.vectorSearch.search(embedding, this.vectorSearch.size, threshold, undefined, record.namespace ?? null);
    const liveRow = (id: string) => and(eq(schema.memories.id, id), isNull(schema.memories.archivedAt),
      record.source === 'reflection'
        ? and(eq(schema.memories.source, 'reflection'), eq(schema.memories.metadata, record.metadata ?? '{}'))
        : sql`${schema.memories.source} IS NOT 'reflection'`);
    // Only the closest live neighbour in this namespace is eligible; never fall
    // through to a less similar memory. Long texts with the same beginning share
    // one vector, so every memory tied for closest counts.
    const existing = neighbours.filter((n) => n.similarity > neighbours[0]!.similarity - 1e-4)
      .map((n) => db.select().from(schema.memories).where(liveRow(n.id)).get())
      // Similar is not the same: another name or weekday also scores above the
      // threshold, and merging would drop the new memory.
      .find((m) => m && this.canAccessNamespace(m.namespace) && m.type === record.type
        && m.namespace === (record.namespace ?? null) && sameStatement(m, record));
    if (!existing) return undefined;
    const live = liveRow(existing.id);
    const oldTags: string[] = JSON.parse(existing.tags);
    const newTags: string[] = JSON.parse(record.tags ?? '[]');
    // Said again, it holds anew, and an event happened again. Not when notes, a backup or an old session are
    // read, nor within a second (a retry), nor when a reflection repeats an insight from the same memories, nor
    // when a session ends once more with the same text: it was only opened again.
    const saidAt = statementDate(record as Memory);
    const saidAgain = !extracted && !newTags.includes('pending-distill') && !['import', 'reflection'].includes(record.source ?? '')
      && Date.parse(saidAt) - Date.parse(statementDate(existing)) >= 1000;
    // An event still to come keeps its day, unless the repetition gives one.
    const comingUp = record.eventAt === record.createdAt && Date.parse(existing.eventAt ?? '') > Date.parse(record.createdAt!);
    this.checkIndexClaimBeforeWrite();
    const memory = db.update(schema.memories).set({
      tags: JSON.stringify([...new Set([...oldTags, ...newTags])]),
      importance: Math.max(existing.importance, record.importance ?? existing.importance),
      // Said again counts as used, or the next sweep archives it by its old age.
      lastAccessedAt: record.updatedAt,
      ...(saidAgain ? { eventAt: comingUp ? existing.eventAt : record.eventAt, metadata: withContentUpdatedAt(saidAt) } : {}),
      updatedAt: editedAt(schema.memories.updatedAt, record.updatedAt!),
      deviceId: deviceIdForWrite(),
    }).where(live).returning().get();
    if (!memory) return undefined;
    const contradictions = this.openContradictions(memory, embedding);
    return {
      memory,
      deduplicated: true,
      contradictions: { hasContradictions: contradictions.length > 0, contradictions, candidatesChecked: 1, latencyMs: 0 },
    };
  }

  /** The conflicts of a memory nobody has settled yet. Storing its text again must name them, like those of a new text. */
  private openContradictions(memory: Memory, embedding: Float32Array): Contradiction[] {
    const { memories, memoryConnections: edge } = schema;
    return getDb().select({ other: memories, confidence: edge.strength, metadata: edge.metadata }).from(edge)
      .innerJoin(memories, and(or(eq(memories.id, edge.sourceId), eq(memories.id, edge.targetId)), ne(memories.id, memory.id)))
      .where(and(eq(edge.relationship, 'contradicts'), isNull(edge.deletedAt), isNull(memories.archivedAt), this.memoryScope(true),
        or(eq(edge.sourceId, memory.id), eq(edge.targetId, memory.id))))
      .orderBy(desc(edge.strength)).all()
      .map(({ other, confidence, metadata }) => ({
        newMemoryId: memory.id, existingMemoryId: other.id, confidence,
        similarity: other.embedding ? Math.round(cosineSimilarity(embedding, storedVector(other.embedding), embedding.length) * 1000) / 1000 : 0,
        signals: this.contradictionDetector.analyzeContradiction(memory.content, other.content),
        suggestedStrategy: (JSON.parse(metadata) as { suggestedStrategy?: ResolutionStrategy }).suggestedStrategy ?? 'manual',
      }));
  }

  /**
   * Recall the most relevant context for a query.
   * Returns a formatted string ready to inject into an AI prompt.
   */
  async recall(query: string, options?: RecallOptions): Promise<RecallResult> {
    this.assertInitialized();
    await this.syncIndexFromStore();
    const result = await this.assembler.recall(query, {
      ...options,
      crossNamespace: this.resolveCrossNamespace(options?.crossNamespace),
    });

    const hookContext = {
      query,
      memoriesUsed: result.memories.length,
      latencyMs: result.latencyMs,
      context: result.context,
    };
    await this.pluginRegistry.runHook('onRecall', hookContext);
    result.context = hookContext.context;

    return result;
  }

  /** Preview recall without access-statistic, audit or plugin-hook writes. */
  async explainRecall(query: string, options?: RecallOptions): Promise<RecallExplanation> {
    this.assertInitialized();
    await this.syncIndexFromStore();
    const { context, latencyMs, budget, items, candidates } = await this.assembler.plan(query, {
      ...options,
      crossNamespace: this.resolveCrossNamespace(options?.crossNamespace),
    });
    return { context, latencyMs, budget, items, candidates };
  }

  /**
   * Streaming recall — yields memories progressively as they're found.
   * High-confidence vector results first, then graph-expanded neighbors, then final context.
   */
  async *recallStream(
    query: string,
    options?: RecallOptions
  ): AsyncGenerator<RecallChunk | RecallStreamComplete> {
    this.assertInitialized();
    await this.syncIndexFromStore();
    for await (const chunk of this.assembler.recallStream(query, {
      ...options,
      crossNamespace: this.resolveCrossNamespace(options?.crossNamespace),
    })) {
      yield chunk;
      // The reader may take its time, and the last step writes.
      if (chunk.phase !== 'complete') this.assertInitialized();
    }
  }

  /**
   * Semantic search across memories, with optional hybrid full-text ranking.
   */
  async search(query: string, given: SearchOptions = {}): Promise<SearchHit[]> {
    this.assertInitialized();
    const options = withoutEmptyFilters(given);
    await this.syncIndexFromStore();

    const model = getEmbeddingModelId();
    const queryVec = await embed(query);
    this.assertInitialized();
    this.vectorSearch.assertModel(model);
    const crossNamespace = this.resolveCrossNamespace(options.crossNamespace);
    const topK = options.topK ?? 10;
    if (!(topK >= 1)) return [];
    const exactNamespace = options.global ? null : options.namespace;
    if (exactNamespace !== undefined && !crossNamespace && !this.canAccessNamespace(exactNamespace)) return [];
    const includeGlobal = exactNamespace === undefined && this.namespaceMode === 'filter';
    const namespace = exactNamespace !== undefined ? exactNamespace : this.activeNamespace ?? (includeGlobal ? null : undefined);
    const acrossProjects = exactNamespace === undefined && crossNamespace;
    // Tags live on stored rows. Keep the ranking until enough visible rows have been loaded.
    const candidateLimit = Number.MAX_SAFE_INTEGER;
    const threshold = options.threshold ?? similarityLimits().search;
    const results = this.config.hybridSearch
      ? hybridSearch(this.vectorSearch, query, queryVec, candidateLimit, threshold,
        options.types, namespace, acrossProjects, includeGlobal)
      : this.vectorSearch.search(queryVec, candidateLimit, threshold,
        options.types, namespace, acrossProjects, includeGlobal);

    const db = getDb();
    const hits: SearchHit[] = [];
    for (let i = 0; i < results.length && hits.length < topK; i += 400) {
      const batch = results.slice(i, i + 400);
      const rows = await db.select().from(schema.memories)
        .where(and(inArray(schema.memories.id, batch.map((r) => r.id)), isNull(schema.memories.archivedAt)));
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const result of batch) {
        const m = byId.get(result.id);
        if (!m || m.embeddingModel !== model || !matchesMemoryFilters(m, options)) continue;
        if (options.sources && !options.sources.includes(m.source ?? '')) continue;
        if (!crossNamespace && !this.canAccessNamespace(m.namespace)) continue;
        hits.push({ ...m, score: result.similarity });
        if (hits.length >= topK) break;
      }
    }
    return hits.slice(0, topK);
  }

  /**
   * Archive (soft-delete) a memory by ID.
   */
  /**
   * Archive memories and prune their edges in ONE transaction.
   *
   * Soft-deleting a memory and deleting its connections are two writes; done
   * separately, a failure between them leaves archived rows whose edges are
   * still reloaded into the graph at startup. Batching also turns an N-memory
   * archive (consolidation) into two statements instead of 2N.
   *
   * Synchronous by necessity — better-sqlite3 transactions do not await.
   * In-memory state and events are the caller's responsibility, so they only
   * run after this returns.
   */
  private archiveAtomic(ids: string[], condition?: SQL, eligible?: (memory: Memory) => boolean): boolean {
    if (ids.length === 0) return true;
    const db = getDb();
    const archivedAt = new Date().toISOString();
    this.checkIndexClaimBeforeWrite();
    return db.transaction((tx) => {
      const deviceId = getDeviceId();
      const matches = and(inArray(schema.memories.id, ids), condition);
      if (eligible) {
        const live = tx.select().from(schema.memories).where(matches).all();
        if (live.length !== ids.length || !live.every(eligible)) return false;
      }
      const archived = tx.update(schema.memories)
        // Archival must advance the sync timestamp as well as the tombstone.
        .set({ archivedAt, updatedAt: editedAt(schema.memories.updatedAt, archivedAt), deviceId })
        .where(matches).run();
      if (!archived.changes) return false;

      deleteAssembliesForMemories(tx, ids);

      // Tombstone instead of hard-delete: a physical DELETE can't be
      // represented in a `WHERE updated_at > cursor` sync query either, so a
      // deleted edge would never propagate and would reappear on the next
      // pull. `isNull(deletedAt)` keeps this from re-touching (and re-dating)
      // edges that are already tombstoned.
      tx.update(schema.memoryConnections)
        .set({ deletedAt: archivedAt, updatedAt: editedAt(schema.memoryConnections.updatedAt, archivedAt), deviceId })
        .where(
          and(
            or(
              inArray(schema.memoryConnections.sourceId, ids),
              inArray(schema.memoryConnections.targetId, ids)
            ),
            isNull(schema.memoryConnections.deletedAt)
          )
        )
        .run();
      return true;
    }, { behavior: 'immediate' });
  }

  /** Resolve a full id or a unique prefix of at least eight characters. Only reads may pass `crossNamespace`. */
  resolveMemoryId(id: string, crossNamespace?: boolean): string | undefined {
    this.assertInitialized();
    const match = id.length >= 8
      ? sql`substr(${schema.memories.id}, 1, ${id.length}) = ${id}`
      : eq(schema.memories.id, id);
    const matches = getDb().select({ id: schema.memories.id })
      .from(schema.memories)
      .where(and(isNull(schema.memories.archivedAt), this.readsAcrossProjects(crossNamespace) ? undefined : this.memoryScope(true), match))
      .limit(2).all();
    return matches.length === 1 ? matches[0]!.id : undefined;
  }

  async updateMemory(
    id: string,
    /** `redaction`: the text loses a secret and says nothing new. As a function it works out the texts from the
     *  stored memory, again when that changes meanwhile. `saidAt`: the date a restored text is from, otherwise now. */
    input: Partial<Pick<StoreInput, 'content' | 'importance' | 'tags' | 'concept'>> & {
      summary?: string; redaction?: boolean | ((memory: Memory) => { content?: string; concept?: string; summary?: string }); saidAt?: string;
    },
  ): Promise<Memory> {
    const resolvedId = this.resolveMemoryId(id);
    if (!resolvedId) throw new Error(`Memory not found: ${id}`);
    if (input.importance !== undefined) assertValidImportance(input.importance);
    const db = getDb();
    const live = and(eq(schema.memories.id, resolvedId), isNull(schema.memories.archivedAt), this.memoryScope(true));
    const { importance, tags } = input;
    for (;;) {
      // Another process may have moved the store to another embedding model, also since the last try.
      await this.syncIndexFromStore();
      const existing = db.select().from(schema.memories).where(live).get();
      if (!existing) throw new Error(`Memory not found: ${id}`);
      const { content, concept, summary } = typeof input.redaction === 'function' ? input.redaction(existing) : input;
      assertSyncText({ content, concept, summary });
      const updates: Partial<Omit<NewMemory, 'metadata'>> & { metadata?: SQL } = {};
      if (content !== undefined) updates.content = content;
      if (importance !== undefined) updates.importance = importance;
      if (tags !== undefined) updates.tags = JSON.stringify(tags);
      if (concept !== undefined) updates.concept = concept;
      if (summary !== undefined) updates.summary = summary;
      if (content !== undefined && content !== existing.content) {
        if (concept === undefined) updates.concept = conceptAfterEdit(existing.concept, existing.content, content);
        if (summary === undefined) updates.summary = null;
        // A corrected memory starts to age anew and holds from now on: see statementDate.
        if (!input.redaction) {
          const correctedAt = new Date().toISOString();
          updates.lastAccessedAt = correctedAt;
          updates.metadata = withContentUpdatedAt(input.saidAt ?? correctedAt);
        }
      }
      const text = memoryEmbeddingText({ ...existing, ...updates });
      const model = getEmbeddingModelId();
      const newVector = text !== memoryEmbeddingText(existing) ? await embed(text) : null;
      this.assertInitialized();
      if (newVector) {
        updates.embedding = packFP16(newVector);
        updates.embeddingDim = newVector.length;
        updates.embeddingModel = model;
      }
      const memory = writeIfSameText(existing, live, () => db.update(schema.memories).set({
        ...updates, updatedAt: editedAt(schema.memories.updatedAt, sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`), deviceId: deviceIdForWrite(),
      }).where(live).returning().get());
      if (!memory) continue;
      if (newVector) {
        this.indexVector({
          id: resolvedId, vector: newVector, type: memory.type,
          namespace: memory.namespace ?? undefined,
        }, model);
      }
      this.graph.addNode({ id: resolvedId, type: memory.type, concept: memory.concept ?? undefined });
      return memory;
    }
  }

  /**
   * Archive a memory. With `inFavourOf`, the memory kept instead of it, only
   * while that one is there: another AI may have archived it meanwhile, and
   * then neither would be left.
   */
  async forget(id: string, inFavourOf?: string): Promise<void> {
    this.assertInitialized();
    const resolvedId = this.resolveMemoryId(id);
    if (!resolvedId) throw new Error(`Memory not found: ${id}`);
    if (inFavourOf === undefined) await this.forgetResolved(resolvedId);
    // Checked by the statement that archives, so no other process can come in between.
    else if (inFavourOf === resolvedId || !await this.forgetResolved(resolvedId,
      sql`EXISTS (SELECT 1 FROM memories AS kept WHERE kept.id = ${inFavourOf} AND kept.archived_at IS NULL)`)) {
      throw new Error(`Memory not found: ${inFavourOf}`);
    }
  }

  private async forgetResolved(id: string, condition?: SQL): Promise<boolean> {
    if (!this.archiveAtomic([id], condition)) return false;

    this.vectorSearch.remove(id);
    this.graph.removeNode(id);
    // The archive moved the store fingerprint and the index is already in step,
    // so claim it rather than making the next read reconcile for nothing.
    await this.refreshIndexBaseline();

    this.webhookManager.fire('forgotten', { id });
    void this.pluginRegistry.runHook('onForget', { memoryId: id });
    return true;
  }

  /**
   * Create a new session.
   */
  async createSession(source: string, context?: Record<string, unknown>): Promise<string> {
    const db = getDb();
    const now = new Date().toISOString();
    const session: NewSession = {
      id: uuidv4(),
      source,
      context: context ? JSON.stringify(context) : null,
      namespace: this.activeNamespace ?? null,
      // Explicit ISO timestamp — the column's `CURRENT_TIMESTAMP` default
      // yields "2026-08-25 14:23:01" (second precision, no T/Z), which breaks
      // any last-write-wins comparison against the millisecond ISO strings
      // every other write site produces.
      startedAt: now,
      updatedAt: now,
    };
    assertSyncText(session);
    await db.insert(schema.sessions).values({ ...session, deviceId: deviceIdForWrite() });
    return session.id;
  }

  /**
   * End a session.
   */
  async endSession(sessionId: string): Promise<void> {
    const db = getDb();
    const now = new Date().toISOString();
    await db
      .update(schema.sessions)
      .set({ endedAt: now, updatedAt: editedAt(schema.sessions.updatedAt, now), deviceId: deviceIdForWrite() })
      .where(this.activeNamespace
        ? and(eq(schema.sessions.id, sessionId), eq(schema.sessions.namespace, this.activeNamespace))
        : eq(schema.sessions.id, sessionId));
  }

  /**
   * Get statistics about the brain's current state.
   */
  async stats(): Promise<MemoryStats> {
    this.assertInitialized();
    walCheckpoint();
    // Otherwise total (read from the database) and indexSize (read from memory)
    // disagree whenever another process has written.
    await this.syncIndexFromStore();
    const db = getDb();

    const all = await db
      .select()
      .from(schema.memories)
      .where(and(isNull(schema.memories.archivedAt), this.memoryScope(true)));

    const byType: Record<MemoryType, number> = { episodic: 0, semantic: 0, procedural: 0 };
    const bySource: Record<string, number> = {};
    const byNamespace = new Map<string | null, number>();

    for (const m of all) {
      byType[m.type as MemoryType]++;
      byNamespace.set(m.namespace, (byNamespace.get(m.namespace) ?? 0) + 1);
      if (m.source) {
        bySource[m.source] = (bySource[m.source] ?? 0) + 1;
      }
    }

    return {
      mixedEmbeddingModels: mixedEmbeddingModels(all),
      dbPath: getDatabaseConnection().path,
      byNamespace: [...byNamespace].map(([namespace, count]) => ({ namespace, count })),
      total: all.length,
      byType,
      bySource,
      indexSize: this.vectorSearch.size,
      graphNodes: this.graph.nodeCount,
      graphEdges: this.graph.edgeCount,
      namespace: this.activeNamespace ?? null,
      namespaceMode: this.namespaceMode,
    };
  }

  /**
   * Consolidate episodic memories into semantic summaries.
   *
   * Like sleep consolidation in the human brain: clusters of similar
   * episodic memories are merged into a single semantic fact. The
   * original episodes are archived (not deleted).
   *
   * @param minClusterSize Minimum episodes to form a cluster (default: 3)
   * @param threshold Similarity threshold for clustering (default: the limit of the embedding model)
   * @param olderThanIso Only consider episodes created before this timestamp.
   *   Auto-consolidation passes its minEpisodicAgeMs cutoff here; without it,
   *   brand-new memories were clustered and archived immediately.
   * @returns Array of newly created semantic memories
   */
  async consolidate(minClusterSize = 3, threshold?: number, olderThanIso?: string): Promise<Memory[]> {
    return this.consolidateEpisodes(minClusterSize, threshold, olderThanIso, false);
  }

  private async consolidateEpisodes(
    minClusterSize: number, threshold: number | undefined, olderThanIso: string | undefined, automatic: boolean, sharedId = false,
  ): Promise<Memory[]> {
    this.assertInitialized();
    const db = getDb();

    // Get all episodic memories (scoped by namespace if configured)
    const consolidateConditions = [eq(schema.memories.type, 'episodic'), isNull(schema.memories.archivedAt), this.memoryScope()];
    if (olderThanIso) {
      consolidateConditions.push(lt(schema.memories.createdAt, olderThanIso));
    }
    // In an order every synced computer shares, so that they merge the same events.
    const rows = await db.select().from(schema.memories).where(and(...consolidateConditions))
      .orderBy(schema.memories.createdAt, schema.memories.id);
    const kept = (m: Memory) => automatic ? this.decayEngine.isProtected(m)
      : (JSON.parse(m.tags) as string[]).some((tag) => ['pinned', 'protected', 'pending-distill'].includes(tag));
    const episodes = rows.filter((m) => !kept(m));
    if (episodes.length < minClusterSize) return [];
    await this.syncIndexFromStore();
    const limit = threshold ?? similarityLimits().consolidation;

    const available = new Map(episodes.map((m) => [m.id, m]));
    const clusters: Memory[][] = [];
    for (const ep of available.values()) {
      if (!ep.embedding || ep.embeddingModel !== this.vectorSearch.embeddingModel
        || storedDimension(ep.embedding) !== this.vectorSearch.dimension) continue;

      // Each search covers the whole index: let requests through in between.
      await nextTurn();
      this.assertInitialized();
      const vec = unpackFP16(Buffer.from(ep.embedding as ArrayBuffer));
      const similar = this.vectorSearch.search(vec, this.vectorSearch.size, limit, ['episodic'], ep.namespace);
      // Apply the limit to eligible, unused episodes in the seed's stored namespace.
      const cluster: Memory[] = [];
      for (const hit of similar) {
        const candidate = available.get(hit.id);
        if (candidate && candidate.namespace === ep.namespace) cluster.push(candidate);
        if (cluster.length >= Math.max(10, minClusterSize)) break;
      }
      const members = [ep, ...cluster.filter((m) => m.id !== ep.id)];
      if (members.length >= minClusterSize) {
        for (const m of members) available.delete(m.id);
        clusters.push(members);
      }
    }

    // For each cluster, create a semantic summary
    const results: Memory[] = [];
    let archivedAny = false;

    for (const members of clusters) {
      await nextTurn();
      // As they happened: of two states of one thing, the summary tells the last one last.
      const cluster = members.sort((a, b) => Date.parse(a.eventAt ?? a.createdAt) - Date.parse(b.eventAt ?? b.createdAt) || compareStatements(a, b));
      // Clamped, not asserted: this is derived from stored rows, and a database
      // written before importance was validated can hold values outside [0, 1].
      // A derivation must not be the thing that makes consolidation throw.
      const avgImportance = cluster.reduce((s, m) => s + (m.importance ?? 0.5), 0) / cluster.length;
      const importance = clampImportance(avgImportance + 0.1);

      const summary = this.summarizeCluster(cluster);
      // The summary replaces its sources, and search_memory shows the first 500
      // characters of a hit. What does not fit stays as separate memories.
      if (!summary || summary.length > 500) continue;
      // A label of one event would name the others as well, unless the text shows whose it is.
      const concept = cluster.find((m) => m.concept && !memoryName({ content: summary, concept: m.concept }))?.concept ?? undefined;
      const sources = new Map(cluster.map((m) => [m.id, m]));
      const episodeIds = [...sources.keys()];
      const newest = (date: (m: Memory) => string) => new Date(Math.max(...cluster.map((m) => Date.parse(date(m)) || 0)));

      const input: StoreInput = {
        content: summary,
        type: 'semantic',
        concept,
        importance,
        source: 'consolidation',
        namespace: cluster[0]!.namespace,
        eventAt: newest((m) => m.eventAt ?? m.createdAt),
        tags: [...new Set(['consolidated', ...cluster.flatMap((m) => JSON.parse(m.tags) as string[])])]
          // Engram's own marks on raw sessions do not describe the summary.
          .filter((tag) => !['session-summary', 'auto-stored', 'pending-distill'].includes(tag)),
        // It says nothing newer than its events did, however late they are merged and whenever they take place.
        metadata: { episodeCount: cluster.length, episodeIds, contentUpdatedAt: newest(statementDate).toISOString() },
      };
      // Another computer can merge the same events before it hears of this summary. With one id, sync makes them one.
      const { memory: semantic, discarded, deduplicated } = await (sharedId
        ? this.storeWithEmbedding(input, undefined, uuidv5(JSON.stringify([input.namespace, ...[...episodeIds].sort()]), uuidv5.URL))
        : this.store(input));
      if (discarded || semantic.source !== 'consolidation') continue;

      const archivedIds = db.transaction((tx) => {
        const current = tx.select().from(schema.memories).where(and(
          eq(schema.memories.id, semantic.id), eq(schema.memories.type, 'semantic'),
          eq(schema.memories.source, 'consolidation'), isNull(schema.memories.archivedAt),
          sql`${schema.memories.namespace} IS ${cluster[0]!.namespace}`,
          sql`json_valid(${schema.memories.metadata})`,
        )).get();
        if (!current) return [];
        const metadata = JSON.parse(current.metadata);
        if (deduplicated) {
          // Dedup can match an unrelated summary. Verify the sources and
          // regenerate the text in their original order before taking over.
          const ids: unknown = metadata?.episodeIds;
          if (!Array.isArray(ids) || ids.length !== sources.size || new Set(ids).size !== sources.size
            || !ids.every((id) => sources.has(id))
            || current.content !== this.summarizeCluster(ids.map((id) => sources.get(id)!))) return [];
        } else if (metadata?.episodesArchived === true) {
          // A retry completed our archive while store() was still returning.
          results.push(current);
          return [];
        }

        if (!this.archiveAtomic(episodeIds, isNull(schema.memories.archivedAt), (m) => {
          const source = sources.get(m.id)!;
          return m.updatedAt === source.updatedAt && m.content === source.content
            && m.concept === source.concept && m.importance === source.importance
            && m.namespace === current.namespace && !kept(m);
        })) {
          return !deduplicated && this.archiveAtomic([current.id]) ? [current.id] : [];
        }

        if (deduplicated) {
          tx.update(schema.memories).set({
            metadata: JSON.stringify({ ...metadata, episodesArchived: true }),
            updatedAt: editedAt(schema.memories.updatedAt, new Date().toISOString()), deviceId: getDeviceId(),
          }).where(eq(schema.memories.id, current.id)).run();
        } else {
          results.push(current);
        }
        return episodeIds;
      }, { behavior: 'immediate' });

      if (archivedIds.length > 0) archivedAny = true;
      for (const id of archivedIds) {
        this.vectorSearch.remove(id);
        this.graph.removeNode(id);
        this.webhookManager.fire('forgotten', { id });
        void this.pluginRegistry.runHook('onForget', { memoryId: id });
      }
    }

    if (archivedAny) await this.refreshIndexBaseline();
    if (results.length > 0) {
      this.webhookManager.fire('consolidated', {
        count: results.length,
        ids: results.map((m) => m.id),
      });
    }

    return results;
  }

  /**
   * One event after the other, each whole: a line without the lines around it
   * says something else. Of equal events the last one stays, as it holds longest.
   * Engram runs no LLM; richer summarization is left to the AI connected to it.
   */
  private summarizeCluster(events: Memory[]): string {
    const texts = events.map((m) => memoryStatement(m).trim()).filter(Boolean);
    return texts.filter((text, i) => texts.lastIndexOf(text) === i)
      .join(texts.some((text) => text.includes('\n')) ? '\n\n' : '\n');
  }

  /** Get the reflection engine instance */
  getReflectionEngine(): ReflectionEngine {
    return this.reflectionEngine;
  }

  /**
   * Get the in-memory vector index. Callers that write an embedding directly to
   * the DB must upsert here too, or search will keep using the stale vector.
   */
  getVectorSearch(): VectorSearch {
    return this.vectorSearch;
  }

  /**
   * Get the in-memory knowledge graph. Callers that insert a connection row
   * directly must add the edge here too — recall traverses this graph, which is
   * refreshed from storage during index reconciliation.
   */
  getGraph(): KnowledgeGraph {
    return this.graph;
  }

  /**
   * Build reflection tasks for the AI connected to Engram to reason over.
   * Engram selects and summarizes the memories and returns prompts; the AI
   * produces the insights and writes them back via {@link storeReflection}.
   * Clears the pending flag once tasks are handed out.
   */
  async getReflectionTasks(): Promise<ReflectionTask[]> {
    this.assertInitialized();
    const db = getDb();

    const { maxMemoriesToAnalyze, minImportance } = this.reflectionEngine.getConfig();

    const conditions = [isNull(schema.memories.archivedAt), this.memoryScope()];
    // Filtered in SQL so LIMIT applies AFTER the filter — the same ordering
    // getReflections() was fixed for. Taking the newest N rows and letting the
    // engine drop the ones below minImportance afterwards returned zero tasks
    // whenever a burst of low-importance writes filled the window, while
    // qualifying memories sat just outside it. Only applied when there is a
    // floor to apply: `importance >= 0` in SQL would also drop NULL rows, which
    // the engine's own filter treats as 0 and therefore admits.
    if (minImportance > 0) {
      conditions.push(gte(schema.memories.importance, minImportance));
    }

    const memories = await db
      .select()
      .from(schema.memories)
      .where(and(...conditions))
      .orderBy(desc(statementDateSql()))
      .limit(maxMemoriesToAnalyze);

    const tasks = this.reflectionEngine.buildTasks(memories);
    if (tasks.length > 0) this.reflectionEngine.clearPending();
    return tasks;
  }

  /**
   * Store an insight produced by the connected AI as a semantic memory tagged
   * `reflection:<type>`. Returns null when the insight is empty or NO_INSIGHT.
   */
  async storeReflection(input: {
    type: ReflectionType;
    insight: string;
    relatedMemoryIds?: string[];
    confidence?: number;
  }): Promise<Memory | null> {
    this.assertInitialized();

    const result = this.reflectionEngine.buildResult(
      input.type,
      input.insight,
      input.relatedMemoryIds ?? [],
      input.confidence,
    );
    if (!result) return null;

    const { memory, discarded } = await this.store({
      content: result.insight,
      type: 'semantic',
      source: 'reflection',
      tags: ['reflection', `reflection:${result.type}`],
      // Clamped for the same reason as consolidate(): confidence is supplied by
      // the connected AI, and a derived importance must not throw the caller's
      // own validation error back at them.
      importance: clampImportance(Math.min(0.9, 0.6 + result.confidence * 0.3)),
      metadata: {
        reflectionType: result.type,
        confidence: result.confidence,
        relatedMemoryIds: result.relatedMemoryIds,
      },
    });

    if (discarded) return null;
    this.reflectionEngine.clearPending();

    this.webhookManager.fire('reflected', {
      count: 1,
      types: [result.type],
    });

    void this.pluginRegistry.runHook('onReflect', {
      insights: 1,
      types: [result.type],
    });

    return memory;
  }

  /**
   * Get stored reflection insights, newest first.
   *
   * @param limit Maximum rows to return
   * @param type  Optional reflection type. Filtered in SQL so LIMIT applies
   *   AFTER the filter — filtering the limited rows in memory could return
   *   zero results while matching reflections existed.
   */
  async getReflections(limit = 20, type?: ReflectionType): Promise<Memory[]> {
    this.assertInitialized();
    const db = getDb();

    const conditions = [
      eq(schema.memories.source, 'reflection'),
      isNull(schema.memories.archivedAt),
      this.memoryScope(),
    ];
    if (type) {
      conditions.push(like(schema.memories.tags, `%"reflection:${type}"%`));
    }

    return db
      .select()
      .from(schema.memories)
      .where(and(...conditions))
      .orderBy(desc(schema.memories.createdAt))
      .limit(limit);
  }

  /**
   * Run a memory decay sweep — evaluate all memories and archive stale ones.
   * Optionally triggers auto-consolidation of old episodic memories.
   *
   * @param dryRun  If true, compute what would happen without modifying data
   */
  async runDecaySweep(dryRun = false): Promise<DecaySweepResult> {
    this.assertInitialized();
    if (dryRun) this.decayEngine.updatePolicy(this.readDecayPolicy());
    else this.claimDecaySweep(false);
    return this.performDecaySweep(dryRun);
  }

  /**
   * Run a live sweep only when this scope is due and no other process claimed it.
   *
   * Cleanup judges by the local copy, and its writes would undo corrections, pins
   * and uses this copy has not heard of. So a process that syncs passes `sync`:
   * it runs first, and without its success there is no sweep.
   */
  async runDecaySweepIfDue(sync?: () => Promise<unknown>): Promise<DecaySweepResult | null> {
    this.assertInitialized();
    rescanAfterClockFault(this.openDb());
    if (sync) {
      if (!this.isDecayDue(this.getDecayPolicy(), true)) return null;
      try {
        await sync();
      } catch {
        return null; // The engine has recorded and reported it. The next check tries again.
      }
      this.assertInitialized();
    }
    if (!this.claimDecaySweep(true, sync !== undefined)) return null;
    return this.performDecaySweep(false, true);
  }

  private decayRunKey(): string {
    return this.namespaceMode === 'none' ? 'decay_last_run:all'
      : this.activeNamespace ? `decay_last_run:namespace:${this.activeNamespace}` : 'decay_last_run:null';
  }

  private isDecayDue({ decayIntervalMs }: DecayPolicyConfig, syncs: boolean, now = Date.now()): boolean {
    if (decayIntervalMs === 0) return false;
    const db = this.openDb();
    let wait = decayIntervalMs;
    const targets = syncs ? [] : db.select({ at: schema.syncState.lastSyncAt }).from(schema.syncState).all();
    if (targets.length > 0) {
      // A process without sync settings leaves the sweep to one that has them, and steps in where only
      // `engram cloud sync` syncs the store: right after it. The newest target counts, an abandoned one never syncs.
      const age = now - Math.max(...targets.map(({ at }) => at ? Date.parse(at) : 0));
      if (age < 0 || age >= SYNCED_JUST_NOW_MS) return false;
      wait += SWEEP_HANDOVER_MS;
    }
    return db.select().from(schema.localMeta)
      .where(inArray(schema.localMeta.key, [this.decayRunKey(), 'decay_last_run:all'])).all()
      .every(({ value }) => {
        const age = now - Date.parse(value);
        return !(age >= 0 && age < wait);
      });
  }

  private claimDecaySweep(onlyIfDue: boolean, syncs = false): boolean {
    const key = this.decayRunKey();
    const db = this.openDb();
    const policy = db.transaction((tx) => {
      const current = this.readDecayPolicy();
      const now = Date.now();
      if (onlyIfDue && !this.isDecayDue(current, syncs, now)) return null;
      // Commit before the asynchronous work. A failed sweep retries next interval.
      const value = new Date(now).toISOString();
      tx.insert(schema.localMeta).values({ key, value })
        .onConflictDoUpdate({ target: schema.localMeta.key, set: { value } }).run();
      return current;
    }, { behavior: 'immediate' });
    if (!policy) return false;
    this.decayEngine.updatePolicy(policy);
    return true;
  }

  private async performDecaySweep(dryRun: boolean, scheduled = false): Promise<DecaySweepResult> {
    const namespace = this.namespaceMode === 'none' ? undefined : this.activeNamespace ?? null;
    const result = await this.decayEngine.sweep(
      (id, unchanged) => {
        this.assertInitialized();
        return this.forgetResolved(id, unchanged);
      },
      dryRun,
      namespace
    );
    if (dryRun) return result;

    const newIds = await this.decayEngine.autoConsolidate(
      async (minClusterSize, threshold, olderThanIso) => {
        // Not for a sweep started by hand: it may run on an old copy, and must not win over a corrected summary.
        const consolidated = await this.consolidateEpisodes(minClusterSize, threshold, olderThanIso, true, scheduled);
        return consolidated.map((m) => ({ id: m.id }));
      },
      namespace
    );
    result.consolidatedCount = newIds.length;
    result.newSemanticIds = newIds;

    if (result.archivedCount > 0 || result.consolidatedCount > 0) {
      this.webhookManager.fire('decayed', {
        scannedCount: result.scannedCount,
        archivedCount: result.archivedCount,
        decayedCount: result.decayedCount,
        consolidatedCount: result.consolidatedCount,
        durationMs: result.durationMs,
      });
    }

    void this.pluginRegistry.runHook('onDecay', {
      scannedCount: result.scannedCount,
      archivedCount: result.archivedCount,
      decayedCount: result.decayedCount,
      consolidatedCount: result.consolidatedCount,
      durationMs: result.durationMs,
    });

    // Mark reflection due after a decay sweep if configured; the connected AI
    // picks it up via getReflectionTasks() (request_reflection).
    this.reflectionEngine.notifyDecay();

    return result;
  }

  /** Get the active namespace, or undefined for shared pool. */
  getNamespace(): string | undefined {
    return this.activeNamespace;
  }

  /** Get the configured namespace behavior. */
  getNamespaceMode(): NamespaceMode {
    return this.namespaceMode;
  }

  /** Get the current decay policy configuration. */
  getDecayPolicy(): DecayPolicyConfig {
    const policy = this.readDecayPolicy();
    return { ...policy, consolidation: {
      ...policy.consolidation,
      similarityThreshold: policy.consolidation.similarityThreshold ?? similarityLimits().consolidation,
    } };
  }

  /** As set: a similarity threshold nobody gave is left out, so that it is not saved and follows the model. */
  private readDecayPolicy(): DecayPolicyConfig {
    const current = this.decayEngine.getPolicy();
    const stored = this.openDb().select().from(schema.localMeta)
      .where(eq(schema.localMeta.key, 'decay_policy')).get();
    if (!stored) return current;
    const persisted = JSON.parse(stored.value) as Partial<DecayPolicyConfig>;
    return mergePolicy({ ...current, ...persisted,
      consolidation: { ...current.consolidation, ...persisted.consolidation },
      // Predicates are executable code, so protection rules stay process-local.
      protectionRules: current.protectionRules,
    });
  }

  /** Update the decay policy at runtime. */
  updateDecayPolicy(partial: Omit<Partial<DecayPolicyConfig>, 'consolidation'> & {
    consolidation?: Partial<DecayPolicyConfig['consolidation']>;
  }): void {
    const db = this.openDb();
    const policy = db.transaction((tx) => {
      const current = this.readDecayPolicy();
      const merged = mergePolicy({ ...current, ...partial,
        consolidation: { ...current.consolidation, ...partial.consolidation },
      });
      const { protectionRules: _rules, ...persisted } = merged;
      const value = JSON.stringify(persisted);
      tx.insert(schema.localMeta).values({ key: 'decay_policy', value })
        .onConflictDoUpdate({ target: schema.localMeta.key, set: { value } }).run();
      return merged;
    }, { behavior: 'immediate' });
    this.decayEngine.updatePolicy(policy);
  }

  // ─── Tagging & Collections ───────────────────────────────────────────────

  /**
   * Get a tag cloud — all unique tags with their memory counts.
   */
  async getTags(): Promise<TagInfo[]> {
    return this.countTags();
  }

  private async countTags(collectionTotals?: Map<string, number>): Promise<TagInfo[]> {
    this.assertInitialized();
    const db = getDb();

    const all = await db
      .select({ tags: schema.memories.tags })
      .from(schema.memories)
      .where(and(isNull(schema.memories.archivedAt), this.memoryScope(true)));

    const counts = new Map<string, number>();
    for (const row of all) {
      const tags: string[] = JSON.parse(row.tags);
      for (const tag of tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
      if (collectionTotals) {
        for (const prefix of new Set(tags.map(collectionPrefix))) {
          collectionTotals.set(prefix, (collectionTotals.get(prefix) ?? 0) + 1);
        }
      }
    }

    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count);
  }

  /**
   * Get all memories that have a specific tag.
   */
  async getByTag(tag: string, limit = 50, offset = 0): Promise<Memory[]> {
    this.assertInitialized();
    const db = getDb();

    const all = await db
      .select()
      .from(schema.memories)
      .where(and(isNull(schema.memories.archivedAt), this.memoryScope(true)));

    // Filter by tag in the JSON array
    const filtered = all.filter((m) => {
      const tags: string[] = JSON.parse(m.tags);
      return tags.includes(tag);
    });

    return filtered.slice(offset, offset + limit);
  }

  /**
   * Add a tag to a memory.
   */
  async addTag(memoryId: string, tag: string): Promise<string[]> {
    return this.editTag(memoryId, tag, 'add');
  }

  /**
   * Remove a tag from a memory.
   */
  async removeTag(memoryId: string, tag: string): Promise<string[]> {
    return this.editTag(memoryId, tag, 'remove');
  }

  private editTag(memoryId: string, tag: string, operation: 'add' | 'remove'): string[] {
    this.assertInitialized();
    const match = and(eq(schema.memories.id, memoryId), isNull(schema.memories.archivedAt), this.memoryScope(true));
    return getDb().transaction((tx) => {
      const memory = tx.select({ tags: schema.memories.tags }).from(schema.memories).where(match).get();
      if (!memory) throw new Error(`Memory ${memoryId} not found`);
      const tags: string[] = JSON.parse(memory.tags);
      if (operation === 'add' && tags.includes(tag)) return tags;
      const updated = operation === 'add' ? [...tags, tag] : tags.filter((t) => t !== tag);
      tx.update(schema.memories)
        .set({ tags: JSON.stringify(updated), updatedAt: editedAt(schema.memories.updatedAt, new Date().toISOString()), deviceId: deviceIdForWrite() })
        .where(match).run();
      return updated;
    }, { behavior: 'immediate' });
  }

  /**
   * Get collections — groups tags by prefix (e.g. "project:foo", "topic:bar").
   * Tags without a prefix go into a "default" collection.
   */
  async getCollections(): Promise<Collection[]> {
    const totals = new Map<string, number>();
    const allTags = await this.countTags(totals);
    const collections = new Map<string, Collection>();

    for (const tagInfo of allTags) {
      const prefix = collectionPrefix(tagInfo.tag);
      const entry = collections.get(prefix) ?? { name: prefix, prefix, tags: [], totalMemories: totals.get(prefix)! };
      entry.tags.push(tagInfo);
      collections.set(prefix, entry);
    }

    return [...collections.values()]
      .sort((a, b) => b.totalMemories - a.totalMemories);
  }

  // ─── Embedding Management ────────────────────────────────────────────────

  /**
   * Get the status of embeddings — how many are current vs stale.
   */
  async embeddingStatus(): Promise<EmbeddingStatus> {
    this.assertInitialized();
    await this.syncIndexFromStore(); // Another program may have moved the store to another model.
    const db = getDb();
    const currentModel = getEmbeddingModelId();

    const all = await db
      .select()
      .from(schema.memories)
      .where(and(...this.liveConditions()));

    const currentDimension = getModelDimension();

    let totalEmbedded = 0;
    let currentModelCount = 0;
    let staleCount = 0;
    let legacyCount = 0;
    let dimensionMismatchCount = 0;

    for (const m of all) {
      if (!m.embedding) continue;
      totalEmbedded++;
      if (!m.embeddingModel) {
        legacyCount++;
      } else if (m.embeddingModel === currentModel) {
        currentModelCount++;
      } else {
        staleCount++;
      }
      // Measured from the stored blob rather than the model id: this is the
      // reason a row is skipped by initialize, rebuildIndex and the reconcile,
      // and it is what tells an operator why a memory that plainly exists never
      // comes back from a search.
      if (storedDimension(m.embedding) !== currentDimension) dimensionMismatchCount++;
    }

    return {
      mixedEmbeddingModels: mixedEmbeddingModels(all),
      currentModel,
      currentDimension,
      totalEmbedded,
      currentModelCount,
      staleCount,
      legacyCount,
      dimensionMismatchCount,
      needsReEmbed: staleCount > 0 || legacyCount > 0 || dimensionMismatchCount > 0,
    };
  }

  /**
   * Re-embed all memories (or only stale/legacy ones) with the current model.
   *
   * @param onlyStale  If true, only re-embed vectors with a missing or different model ID or a mismatched dimension. Default: true.
   * @param batchSize  Number of memories to process per batch. Default: 32.
   * @param onProgress Optional callback fired after each batch.
   */
  async reEmbed(
    onlyStale = true,
    batchSize = 32,
    onProgress?: (progress: ReEmbedProgress) => void,
  ): Promise<ReEmbedProgress> {
    this.assertInitialized();
    // Otherwise this takes the rows back to the model that another program moved them away from.
    await this.syncIndexFromStore();
    this.reEmbedding = true;
    try {
      return await this.reEmbedRows(onlyStale, batchSize, onProgress);
    } finally {
      this.reEmbedding = false;
    }
  }

  private async reEmbedRows(
    onlyStale: boolean, batchSize: number, onProgress?: (progress: ReEmbedProgress) => void,
  ): Promise<ReEmbedProgress> {
    const start = Date.now();
    const db = getDb();
    const currentModel = getEmbeddingModelId();
    const currentDim = await this.resolveModelDimension(currentModel);

    // A reset drops even rows already embedded with the target model. A stale-only
    // pass skips those rows, so the next read must reconcile them from storage.
    if (currentDim !== this.vectorSearch.dimension || currentModel !== this.vectorSearch.embeddingModel) {
      this.indexClaim = null;
      this.vectorSearch.setDimension(currentDim);
      this.vectorSearch.setModelId(currentModel);
    }

    // Select memories to re-embed
    const all = await db
      .select()
      .from(schema.memories)
      .where(and(...this.liveConditions()));

    const toReEmbed = all.filter((m) => m.embedding && (!onlyStale || m.embeddingModel !== currentModel
      || m.embeddingDim !== currentDim || storedDimension(m.embedding) !== currentDim));

    const progress: ReEmbedProgress = {
      total: toReEmbed.length,
      processed: 0,
      failed: 0,
      failedIds: [],
      durationMs: 0,
    };

    // Process in batches
    for (let i = 0; i < toReEmbed.length; i += batchSize) {
      const batch = toReEmbed.slice(i, i + batchSize);
      const contents = batch.map(memoryEmbeddingText);

      try {
        const embeddings = await embedBatch(contents, currentModel);
        this.assertInitialized();

        for (let j = 0; j < batch.length; j++) {
          const memory = batch[j]!;
          const newEmbedding = embeddings[j]!;
          const embeddingBuf = packFP16(newEmbedding);

          try {
            this.checkIndexClaimBeforeWrite();
            const live = and(eq(schema.memories.id, memory.id), isNull(schema.memories.archivedAt));
            const updated = writeIfSameText(memory, live, () => db
              .update(schema.memories)
              .set({
                embedding: embeddingBuf,
                embeddingDim: newEmbedding.length,
                embeddingModel: currentModel,
                updatedAt: editedAt(schema.memories.updatedAt, new Date().toISOString()),
                deviceId: deviceIdForWrite(),
              })
              .where(live)
              .run());
            if (updated?.changes !== 1) continue;

            // Update in-memory vector index
            this.indexVector({
              id: memory.id,
              vector: newEmbedding,
              type: memory.type as MemoryType,
              namespace: memory.namespace ?? undefined,
            }, currentModel);

            progress.processed++;
          } catch {
            progress.failed++;
            progress.failedIds.push(memory.id);
          }
        }
      } catch {
        // Entire batch failed
        for (const m of batch) {
          progress.failed++;
          progress.failedIds.push(m.id);
        }
      }

      progress.durationMs = Date.now() - start;
      onProgress?.(progress);
      // Embedding and SQLite both block: let requests through between batches.
      await nextTurn();
      this.assertInitialized();
    }

    // Every row's updated_at moved and the index already holds the new vectors,
    // so claim the fingerprint — otherwise the next read re-reads every row this
    // pass touched only to find the index correct.
    if (progress.processed > 0) await this.refreshIndexBaseline();

    // Persist the refreshed vectors now. Until shutdown writes them, the cached
    // index on disk still holds the pre-re-embed vectors, and deserialize() only
    // validates dimension — so a restart (or another process saving its own
    // index over this file) would silently resurrect them.
    //
    // Checking the path first (as shutdown and rebuildIndex do) keeps the catch
    // narrow: it covers a failed write, not a store that simply runs without
    // persistence.
    if (progress.processed > 0 && this.resolveIndexPath()) {
      try {
        await this.saveIndexAsync();
      } catch {
        // Best-effort — a full disk or a read-only path must not fail a
        // re-embed that already succeeded. SQLite and the in-memory index hold
        // the correct vectors; shutdown will retry the write.
      }
    }

    progress.durationMs = Date.now() - start;
    return progress;
  }

  /**
   * Backfill legacy memories that have no embeddingModel recorded.
   * Tags them with the model of the versions that recorded none, without
   * re-embedding. The active model would be a guess, and once it is written a
   * stale-only re-embed skips the rows for good.
   */
  async backfillEmbeddingModel(): Promise<number> {
    this.assertInitialized();
    const db = getDb();
    const now = new Date().toISOString();
    const result = db
      .update(schema.memories)
      // updatedAt/deviceId must move with the change — this write silently
      // mutated embeddingModel with no updatedAt bump, so a backfill would
      // never propagate to another device's sync cursor.
      .set({ embeddingModel: LEGACY_MODEL_ID, updatedAt: editedAt(schema.memories.updatedAt, now), deviceId: deviceIdForWrite() })
      .where(
        and(
          ...this.liveConditions(),
          isNull(schema.memories.embeddingModel),
        )
      ).run();
    return result.changes;
  }

  /** Get the currently active embedding model ID. */
  getEmbeddingModel(): string {
    return getEmbeddingModelId();
  }

  // ─── Contradiction Detection ──────────────────────────────────────────────

  /**
   * Check a specific memory for contradictions against the existing memory store.
   */
  async checkContradictions(memoryId: string): Promise<ContradictionCheckResult> {
    this.assertInitialized();
    await this.syncIndexFromStore();
    const db = getDb();

    const memory = db
      .select()
      .from(schema.memories)
      .where(and(eq(schema.memories.id, memoryId), isNull(schema.memories.archivedAt), this.memoryScope(true)))
      .get();

    if (!memory) throw new Error(`Memory ${memoryId} not found`);
    if (!memory.embedding) throw new Error(`Memory ${memoryId} has no embedding`);

    this.vectorSearch.assertModel(memory.embeddingModel);
    const vec = unpackFP16(Buffer.from(memory.embedding as ArrayBuffer));
    return this.contradictionDetector.check(
      memory.content,
      vec,
      memory.id,
      this.vectorSearch,
      memory.namespace,
      memory.source,
      memory.tags,
    );
  }

  /**
   * Get all unresolved contradictions (memories linked by 'contradicts' edges).
   */
  private contradictionConditions(namespace?: string, global?: boolean, status = 'confirmed'): SQL[] {
    const conditions = [isNull(schema.memories.archivedAt), this.memoryScope(true)];
    // Existing core callers use soft filter-mode visibility (project + shared).
    // REST supplies the global selector, even when false, for exact list scope.
    if (global !== undefined) {
      if (this.activeNamespace && !global) conditions.push(eq(schema.memories.namespace, this.activeNamespace));
      if (namespace !== undefined) conditions.push(eq(schema.memories.namespace, namespace));
      if (global) conditions.push(isNull(schema.memories.namespace));
    }
    const visible = getDb().select({ id: schema.memories.id }).from(schema.memories).where(and(...conditions));
    const edges = [
      eq(schema.memoryConnections.relationship, 'contradicts'),
      eq(contradictionStatus(), status),
      isNull(schema.memoryConnections.deletedAt),
      inArray(schema.memoryConnections.sourceId, visible),
      inArray(schema.memoryConnections.targetId, visible),
    ];
    if (global === undefined && this.namespaceMode === 'filter' && namespace) {
      const project = getDb().select({ id: schema.memories.id }).from(schema.memories).where(eq(schema.memories.namespace, namespace));
      edges.push(or(inArray(schema.memoryConnections.sourceId, project), inArray(schema.memoryConnections.targetId, project))!);
    }
    return edges;
  }

  async getContradictionCount(namespace?: string, global = false): Promise<number> {
    this.assertInitialized();
    return getDb().select({ total: sql<number>`count(*)` }).from(schema.memoryConnections)
      .where(and(...this.contradictionConditions(namespace, global))).get()!.total;
  }

  async getContradictions(namespace?: string, limit?: number, offset = 0, global?: boolean) {
    return this.getContradictionPairs(namespace, limit, offset, global);
  }

  private async getContradictionPairs(namespace?: string, limit?: number, offset = 0, global?: boolean, status = 'confirmed'): Promise<Array<{
    edge: { id: string; sourceId: string; targetId: string; strength: number; metadata: string };
    source: Memory;
    target: Memory;
  }>> {
    this.assertInitialized();
    const db = getDb();
    const edges = db.select({
      id: schema.memoryConnections.id, sourceId: schema.memoryConnections.sourceId,
      targetId: schema.memoryConnections.targetId, strength: schema.memoryConnections.strength, metadata: schema.memoryConnections.metadata,
    }).from(schema.memoryConnections)
      .where(and(...this.contradictionConditions(namespace, global, status)))
      .orderBy(schema.memoryConnections.id).limit(limit ?? -1).offset(offset).all();
    const referencedIds = [...new Set(edges.flatMap((e) => [e.sourceId, e.targetId]))];
    const rows = referencedIds.length ? db.select().from(schema.memories)
      .where(inArray(schema.memories.id, referencedIds)).all() : [];
    const byId = new Map(rows.map((m) => [m.id, m]));
    return edges.map((edge) => ({ edge, source: byId.get(edge.sourceId)!, target: byId.get(edge.targetId)! }));
  }

  /** Pending nominations include legacy edges with no explicit status. */
  async getContradictionTasks(limit = 20) {
    const pairs = await this.getContradictionPairs(undefined, limit, 0, undefined, 'candidate');
    return pairs.map(({ edge, source, target }) => {
      const metadata = JSON.parse(edge.metadata) as { signals?: string[]; suggestedStrategy?: ResolutionStrategy };
      const side = (m: Memory) => ({
        id: m.id, concept: memoryName(m), content: m.content, ...contentDates(m), source: m.source,
        ...(this.readsAcrossProjects() ? { namespace: m.namespace } : {}),
      });
      return {
        source: side(source), target: side(target),
        confidence: edge.strength, signals: metadata.signals ?? [], suggestedStrategy: metadata.suggestedStrategy,
      };
    });
  }

  /**
   * Queues only a connected AI can clear, in this brain's scope. Reports nothing
   * when a nightly run cleared a batch of this scope in the last two days.
   * Readable before initialize(), because MCP instructions are sent first.
   */
  getPendingUpkeep(): { sessions: number; contradictions: number } {
    const db = this.openDb();
    const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const nightly = db.select().from(schema.localMeta).where(and(gt(schema.localMeta.value, since),
      this.namespaceMode === 'none' ? sql`${schema.localMeta.key} GLOB 'nightly_last_run:*'`
        : inArray(schema.localMeta.key, ['nightly_last_run:all', `nightly_last_run:namespace:${this.activeNamespace ?? ''}`]),
    )).get();
    if (nightly) return { sessions: 0, contradictions: 0 };
    const total = sql<number>`count(*)`;
    const sessions = db.select({ total }).from(schema.memories).where(and(
      isNull(schema.memories.archivedAt), this.memoryScope(true),
      sql`EXISTS (SELECT 1 FROM json_each(${schema.memories.tags}) WHERE value = 'pending-distill')`,
    )).get()!.total;
    const contradictions = db.select({ total }).from(schema.memoryConnections)
      .where(and(...this.contradictionConditions(undefined, undefined, 'candidate'))).get()!.total;
    return { sessions, contradictions };
  }

  /** Only a visible, live candidate can receive the client's verdict. */
  async completeContradictionCheck(sourceId: string, targetId: string, verdict: 'contradiction' | 'none'): Promise<void> {
    const pairs = await this.getContradictionPairs(undefined, undefined, 0, undefined, 'candidate');
    const pair = pairs.find(({ edge }) =>
      (edge.sourceId === sourceId && edge.targetId === targetId) ||
      (edge.sourceId === targetId && edge.targetId === sourceId));
    if (!pair || !this.canAccessNamespace(pair.source.namespace) || !this.canAccessNamespace(pair.target.namespace)) {
      throw new Error('Contradiction candidate not found');
    }
    const { edge } = pair;
    const now = new Date().toISOString();
    const updated = getDb().update(schema.memoryConnections).set({
      metadata: JSON.stringify({ ...JSON.parse(edge.metadata), status: verdict === 'contradiction' ? 'confirmed' : 'dismissed' }),
      deletedAt: verdict === 'none' ? now : null, updatedAt: editedAt(schema.memoryConnections.updatedAt, now), deviceId: deviceIdForWrite(),
    }).where(and(eq(schema.memoryConnections.id, edge.id),
      ...this.contradictionConditions(undefined, undefined, 'candidate'))).run();
    if (!updated.changes) throw new Error('Contradiction candidate not found');
    if (verdict === 'contradiction') {
      this.graph.addEdge({ sourceId: edge.sourceId, targetId: edge.targetId, relationship: 'contradicts',
        strength: edge.strength, bidirectional: true });
      this.webhookManager.fire('contradiction', { memoryId: edge.sourceId,
        contradictions: [{ existingMemoryId: edge.targetId, confidence: edge.strength }] });
    }
  }

  /**
   * Resolve a contradiction between two memories.
   *
   * @param sourceId  ID of one memory in the contradiction pair
   * @param targetId  ID of the other memory
   * @param strategy  How to resolve it
   */
  async resolveContradiction(
    sourceId: string,
    targetId: string,
    strategy: ResolutionStrategy
  ): Promise<{ resolved: boolean; archivedId?: string; keptId?: string }> {
    this.assertInitialized();
    const db = getDb();

    if (sourceId === targetId) return { resolved: false };
    const outcome = db.transaction((tx) => {
      const source = tx.select().from(schema.memories).where(eq(schema.memories.id, sourceId)).get();
      const target = tx.select().from(schema.memories).where(eq(schema.memories.id, targetId)).get();
      if (!source || !target || !this.canAccessNamespace(source.namespace) || !this.canAccessNamespace(target.namespace)) {
        throw new Error('Memory not found');
      }
      if (source.archivedAt || target.archivedAt) return null;

      const edge = schema.memoryConnections;
      const confirmed = tx.select({ id: edge.id }).from(edge).where(and(
        eq(edge.relationship, 'contradicts'), eq(contradictionStatus(), 'confirmed'), isNull(edge.deletedAt),
        or(and(eq(edge.sourceId, sourceId), eq(edge.targetId, targetId)),
          and(eq(edge.sourceId, targetId), eq(edge.targetId, sourceId))),
      )).get();
      if (!confirmed) return null;
      const decision = decideResolution(source, target, strategy);
      if (decision) writeResolution(tx, sourceId, targetId, decision.archivedId);
      return decision;
    }, { behavior: 'immediate' });
    if (!outcome) return { resolved: false };
    const { archivedId, keptId } = outcome;

    // In-memory state and events only after the durable write succeeded.
    if (archivedId) {
      this.vectorSearch.remove(archivedId);
      this.graph.removeNode(archivedId);
      this.webhookManager.fire('forgotten', { id: archivedId });
      void this.pluginRegistry.runHook('onForget', { memoryId: archivedId });
    } else {
      // Nothing was archived, so removeNode did not take the edge with it.
      // The row is tombstoned and will not be reloaded at startup; drop it from
      // the live graph too rather than leaving the two out of step.
      this.graph.removeEdge(sourceId, targetId, 'contradicts');
      this.graph.removeEdge(targetId, sourceId, 'contradicts');
    }

    return { resolved: true, archivedId, keptId };
  }

  /** Get the current contradiction detection config. */
  getContradictionConfig(): ContradictionConfig {
    return this.contradictionDetector.getConfig();
  }

  /** Update contradiction detection config at runtime. */
  updateContradictionConfig(partial: Partial<ContradictionConfig>): void {
    this.contradictionDetector.updateConfig(partial);
  }

  // ─── Plugins ─────────────────────────────────────────────────────────────

  /** Register a plugin. */
  registerPlugin(plugin: EngramPlugin): void {
    this.pluginRegistry.register(plugin);
  }

  /** Unregister a plugin by ID. */
  unregisterPlugin(id: string): boolean {
    return this.pluginRegistry.unregister(id);
  }

  /** List all registered plugins. */
  listPlugins(): PluginInfo[] {
    return this.pluginRegistry.list();
  }

  /** Get the plugin registry for direct access. */
  getPluginRegistry(): PluginRegistry {
    return this.pluginRegistry;
  }

  // ─── Webhooks ────────────────────────────────────────────────────────────

  /** Get the webhook manager for direct access. */
  getWebhookManager(): WebhookManager {
    return this.webhookManager;
  }

  /** Gracefully shut down — saves index to disk (if configured) and closes DB, unless another brain still uses it. */
  shutdown(): void {
    // Fire plugin onShutdown hooks (sync — we can't await in shutdown)
    void this.pluginRegistry.runHook('onShutdown', {
      entryCount: this.vectorSearch.size,
    });

    // Persist vector index before closing
    const indexPath = this.resolveIndexPath();
    if (indexPath && this.initialized) {
      try {
        this.vectorSearch.saveToDisk(indexPath);
      } catch {
        // Best-effort — don't crash on save failure
      }
    }
    releaseDatabase(this);
    this.initialized = false;
  }

  /**
   * Force save the vector index to disk now, blocking until the write completes.
   *
   * Prefer saveIndexAsync from request handlers and other async paths — the write
   * is proportional to the entire index, not to what changed.
   */
  saveIndex(): void {
    this.assertInitialized();
    const indexPath = this.resolveIndexPath();
    if (!indexPath) throw new Error('No index path configured. Set indexPath in BrainConfig or ENGRAM_INDEX_PATH env var.');
    this.vectorSearch.saveToDisk(indexPath);
    this.indexStatus.indexFileExists = true;
  }

  /** Force save the vector index to disk without blocking the event loop. */
  async saveIndexAsync(): Promise<void> {
    this.assertInitialized();
    const indexPath = this.resolveIndexPath();
    if (!indexPath) throw new Error('No index path configured. Set indexPath in BrainConfig or ENGRAM_INDEX_PATH env var.');
    await this.vectorSearch.saveToDiskAsync(indexPath);
    this.indexStatus.indexFileExists = true;
  }

  /** Force a full index rebuild from the database (discards cached index). */
  async rebuildIndex(): Promise<IndexStatus> {
    this.assertInitialized();
    await this.syncIndexFromStore(); // For the model, which another program may have changed.
    const start = Date.now();
    const db = getDb();

    const scanStart = readChangeCounters(db);
    const allMemories = await db
      .select()
      .from(schema.memories)
      .where(and(...this.liveConditions()));

    // Built aside and swapped in at the end. clear()-then-repopulate left the
    // process searching a half-populated index whenever anything in the loop
    // threw — and one vector from another embedding model was enough to throw.
    const model = getEmbeddingModelId();
    const dimension = await this.resolveModelDimension(model);
    const rebuilt: VectorEntry[] = [];
    let dimensionMismatched = 0;

    for (const memory of allMemories) {
      if (!memory.embedding) continue;
      if (storedDimension(memory.embedding) !== dimension) {
        // Skipped rather than fatal, exactly as the reconcile treats it: the
        // memory is readable but unsearchable until re_embed rewrites it.
        dimensionMismatched++;
        continue;
      }
      if (memory.embeddingModel !== model) continue;
      rebuilt.push({
        id: memory.id,
        vector: storedVector(memory.embedding),
        type: memory.type as MemoryType,
        namespace: memory.namespace ?? undefined,
      });
    }

    this.vectorSearch.setDimension(dimension);
    this.vectorSearch.setModelId(model);
    this.vectorSearch.load(rebuilt);
    this.reloadGraph(allMemories);

    this.indexStatus.loadedFrom = 'database';
    this.indexStatus.entryCount = this.vectorSearch.size;
    this.indexStatus.incrementalCount = 0;
    // A full pass just counted every incompatible row, so this replaces rather
    // than adds to whatever a previous pass or write recorded.
    this.indexStatus.dimensionMismatched = dimensionMismatched;
    this.indexStatus.initDurationMs = Date.now() - start;

    // The index now matches what the database holds, so a reconcile on the next
    // read would find nothing to do.
    await this.refreshIndexBaseline(scanStart);

    // Auto-save if path configured
    const indexPath = this.resolveIndexPath();
    if (indexPath) {
      await this.vectorSearch.saveToDiskAsync(indexPath);
      this.indexStatus.indexFileExists = true;
    }

    return { ...this.indexStatus };
  }

  /** Get the current index status. */
  /**
   * Current index status.
   *
   * `entryCount` and `dimension` are read from the live index rather than
   * replayed from init, so this never reports a count the index stopped having.
   * The reported count is still only as fresh as the last reconcile — await
   * syncIndexFromStore() first for a caller that needs it exact.
   */
  getIndexStatus(): IndexStatus {
    return {
      ...this.indexStatus,
      entryCount: this.vectorSearch.size,
      dimension: this.vectorSearch.dimension,
    };
  }

  /** Resolve the index file path from config or env. */
  private resolveIndexPath(): string | null {
    // Blank means unset for the env var too, so a templated-but-empty
    // ENGRAM_INDEX_PATH falls through to the dbPath-derived default instead of
    // resolving to '' and quietly disabling index persistence.
    const configured = (
      this.config.indexPath ??
      readEnvString(process.env, 'ENGRAM_INDEX_PATH') ??
      (this.config.dbPath ? this.config.dbPath + '.index' : null)
    );
    // Expanded like the database path, or the index lands in a folder named "~".
    const basePath = configured?.startsWith('~/') ? resolveDbPath(configured) : configured;
    if (!basePath || this.namespaceMode !== 'isolated') return basePath;
    const scope = createHash('sha256').update(this.activeNamespace!).digest('hex').slice(0, 12);
    return `${basePath}.${scope}`;
  }

  private assertInitialized(): void {
    if (!this.initialized) {
      throw new Error('NeuralBrain not initialized. Call brain.initialize() first.');
    }
    // closeDb() closes the shared connection under a running brain. Reopen this
    // brain's own file, or its next statement would open the default database.
    this.openDb();
    getDatabaseConnection().users.add(this);
  }

  /** This brain's file. Named even when it is the default one: see getDatabase. */
  private openDb() {
    getDatabaseConnection({ sqlitePath: this.config.dbPath });
    return getDb();
  }
}
