import { and, desc, eq, gt, isNull, sql, type SQL } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { assertSyncText, getDb, schema } from '../db/index.js';
import type { Memory, NewMemory } from '../db/schema.js';
import { embed, getEmbeddingModelId, packFP16 } from '../embedding/Embedder.js';
import { assertValidImportance } from '../retrieval/ImportanceScorer.js';
import { deviceIdForWrite } from '../sync/deviceId.js';
import type { MemoryIndexSink } from './MemoryIndexSink.js';
import { namespaceScope } from './namespaceScope.js';

export interface StoreEpisodicInput {
  content: string;
  source?: string;
  sessionId?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  importance?: number;
  eventAt?: Date;
  /** Namespace to scope this memory to. Defaults to the instance namespace. */
  namespace?: string;
}

/** A repeated or restored event is as recent as its day, not as its row. */
const happenedAt = () => sql`coalesce(${schema.memories.eventAt}, ${schema.memories.createdAt})`;

/**
 * EpisodicMemory — stores and retrieves time-stamped events and conversations.
 *
 * Analogous to the hippocampus: records what happened, when, and in what context.
 */
export class EpisodicMemory {
  /**
   * @param namespace Scopes writes and reads. NeuralBrain passes its own
   *   namespace so `brain.episodic` cannot leak across tenants — these getters
   *   previously spanned every namespace.
   * @param indexSink Receives every committed row so it reaches the brain's
   *   vector index and graph. Without it a memory written here is stored but
   *   unsearchable — see MemoryIndexSink.
   */
  constructor(
    private readonly namespace?: string,
    namespaceMode?: 'none' | 'filter' | 'isolated',
    private readonly indexSink?: MemoryIndexSink,
  ) {
    this.namespaceMode = namespaceMode ?? (namespace ? 'filter' : 'none');
    if (this.namespaceMode === 'isolated' && !namespace) throw new Error('namespace is required in isolated mode');
  }

  private readonly namespaceMode: 'none' | 'filter' | 'isolated';

  private storeNamespace(requested?: string): string | null {
    if (this.namespaceMode === 'none') return requested ?? null;
    if (this.namespaceMode === 'isolated' && requested && requested !== this.namespace) {
      throw new Error('namespace override is not allowed in isolated mode');
    }
    return this.namespaceMode === 'isolated' ? this.namespace! : requested ?? this.namespace ?? null;
  }

  async store(input: StoreEpisodicInput): Promise<Memory> {
    // Bounds-checked before anything is embedded or written — see
    // assertValidImportance for what an unchecked value does downstream.
    if (input.importance !== undefined) assertValidImportance(input.importance);

    const db = getDb();
    await this.indexSink?.followStoredModel?.();
    const now = new Date().toISOString();

    const embeddingModel = getEmbeddingModelId();
    const embedding = await embed(input.content);
    const embeddingBuf = packFP16(embedding);

    const record: NewMemory = {
      id: uuidv4(),
      type: 'episodic',
      content: input.content,
      embedding: embeddingBuf,
      embeddingDim: embedding.length,
      embeddingModel,
      importance: input.importance ?? 0.5,
      source: input.source ?? null,
      sessionId: input.sessionId ?? null,
      eventAt: (input.eventAt ?? new Date()).toISOString(),
      namespace: this.storeNamespace(input.namespace),
      tags: JSON.stringify(input.tags ?? []),
      metadata: JSON.stringify(input.metadata ?? {}),
      createdAt: now,
    };

    assertSyncText(record);
    this.indexSink?.beforeMemoryWrite?.();
    record.updatedAt = new Date().toISOString();
    db.insert(schema.memories).values({ ...record, deviceId: deviceIdForWrite() }).run();

    // Index and graph only after the durable write succeeded, so in-memory
    // state can never run ahead of the database.
    await this.indexSink?.onMemoryWritten({
      id: record.id!,
      type: 'episodic',
      namespace: record.namespace ?? null,
      vector: embedding,
      embeddingModel,
    });

    const [inserted] = await db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, record.id))
      .limit(1);

    return inserted!;
  }

  async getBySession(sessionId: string): Promise<Memory[]> {
    const db = getDb();
    return db
      .select()
      .from(schema.memories)
      .where(and(...this.scoped([
        eq(schema.memories.type, 'episodic'),
        eq(schema.memories.sessionId, sessionId),
        isNull(schema.memories.archivedAt),
      ])))
      .orderBy(desc(schema.memories.eventAt));
  }

  async getBySource(source: string, limit: number = 50): Promise<Memory[]> {
    const db = getDb();
    return db
      .select()
      .from(schema.memories)
      .where(and(...this.scoped([
        eq(schema.memories.type, 'episodic'),
        eq(schema.memories.source, source),
        isNull(schema.memories.archivedAt),
      ])))
      .orderBy(desc(happenedAt()))
      .limit(limit);
  }

  async getRecent(limit: number = 20, since?: Date): Promise<Memory[]> {
    const db = getDb();

    const conditions = this.scoped([
      eq(schema.memories.type, 'episodic'),
      isNull(schema.memories.archivedAt),
    ]);

    if (since) {
      conditions.push(gt(happenedAt(), since.toISOString()));
    }

    return db
      .select()
      .from(schema.memories)
      .where(and(...conditions))
      .orderBy(desc(happenedAt()))
      .limit(limit);
  }

  /** Append the namespace predicate when this instance is scoped. */
  private scoped(conditions: SQL[]): Array<SQL | undefined> {
    return [...conditions, namespaceScope(this.namespaceMode, this.namespace)];
  }
}
