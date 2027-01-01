import { and, eq, inArray, isNull } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { assertSyncText, getDb, schema } from '../db/index.js';
import type { Memory, NewMemory, NewMemoryConnection, RelationshipType } from '../db/schema.js';
import { memoryEmbeddingText, embed, getEmbeddingModelId, packFP16 } from '../embedding/Embedder.js';
import { assertValidImportance } from '../retrieval/ImportanceScorer.js';
import { editedAt } from '../sync/conflict.js';
import { deviceIdForWrite, getDeviceId } from '../sync/deviceId.js';
import { upsertConnections } from '../graph/connectionStore.js';
import { withContentUpdatedAt } from '../lifecycle/contradictionResolution.js';
import type { MemoryIndexSink } from './MemoryIndexSink.js';
import { namespaceScope } from './namespaceScope.js';
import { conceptAfterEdit } from './statement.js';

export interface StoreSemanticInput {
  concept: string;
  content: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  importance?: number;
  confidence?: number;
  /** Namespace to scope this memory to. Defaults to the instance namespace. */
  namespace?: string;
  /** Auto-link to existing concepts by relationship */
  relatesTo?: Array<{ conceptId: string; relationship: RelationshipType; strength?: number }>;
}

/**
 * SemanticMemory — stores facts, knowledge, and concepts in a knowledge graph.
 *
 * Analogous to the temporal and parietal lobes: knows what things are,
 * how they relate, and maintains a web of interconnected knowledge.
 */
export class SemanticMemory {
  /**
   * @param namespace Scopes writes and reads. NeuralBrain passes its own
   *   namespace so `brain.semantic` cannot leak across tenants — these getters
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

  async store(input: StoreSemanticInput): Promise<Memory> {
    // Bounds-checked before anything is embedded or written — see
    // assertValidImportance for what an unchecked value does downstream.
    if (input.importance !== undefined) assertValidImportance(input.importance);

    const db = getDb();

    const fullText = memoryEmbeddingText({ ...input, type: 'semantic' });
    await this.indexSink?.followStoredModel?.();
    const embeddingModel = getEmbeddingModelId();
    const embedding = await embed(fullText);
    const embeddingBuf = packFP16(embedding);

    const record: NewMemory = {
      id: uuidv4(),
      type: 'semantic',
      content: input.content,
      concept: input.concept,
      embedding: embeddingBuf,
      embeddingDim: embedding.length,
      embeddingModel,
      importance: input.importance ?? 0.7, // semantic memories are generally more important
      confidence: input.confidence ?? 1.0,
      namespace: this.storeNamespace(input.namespace),
      tags: JSON.stringify(input.tags ?? []),
      metadata: JSON.stringify(input.metadata ?? {}),
    };

    const connections: NewMemoryConnection[] = (input.relatesTo ?? []).map((rel) => ({
      id: uuidv4(),
      sourceId: record.id!,
      targetId: rel.conceptId,
      relationship: rel.relationship,
      strength: rel.strength ?? 1.0,
      bidirectional: rel.relationship === 'relates_to',
      metadata: '{}',
    }));

    if (this.namespaceMode === 'isolated' && connections.length > 0) {
      const targetIds = connections.map((connection) => connection.targetId);
      const targets = await db.select({ id: schema.memories.id, namespace: schema.memories.namespace })
        .from(schema.memories)
        .where(inArray(schema.memories.id, targetIds));
      if (targets.length !== new Set(targetIds).size || targets.some((target) => target.namespace !== this.namespace)) {
        throw new Error('cannot link memories across isolated namespaces');
      }
    }

    // Atomic. targetId is a NOT NULL foreign key, so a caller-supplied
    // relatesTo.conceptId that does not reference an existing memory used to
    // throw AFTER the memory row was already committed: store() rejected while
    // leaving an orphaned, edge-less memory behind, and a retry then created a
    // duplicate. Embedding happens above because the callback must stay sync.
    assertSyncText(record);
    this.indexSink?.beforeMemoryWrite?.();
    const now = new Date().toISOString();
    record.createdAt = now;
    record.updatedAt = now;
    for (const connection of connections) {
      connection.createdAt = now;
      connection.updatedAt = now;
    }
    db.transaction((tx) => {
      record.deviceId = getDeviceId();
      for (const connection of connections) connection.deviceId = record.deviceId;
      tx.insert(schema.memories).values(record).run();
      if (connections.length > 0) {
        // upsertConnections rather than a raw insert — see
        // graph/connectionStore.ts: it resurrects a tombstoned row that
        // occupies the same (source, target, relationship) slot instead of
        // throwing the UNIQUE constraint violation a naive insert would.
        upsertConnections(tx, connections);
      }
    }, { behavior: 'immediate' });

    // Index and graph only after the durable write succeeded, so in-memory
    // state can never run ahead of the database. The edges travel with it:
    // relatesTo links belong in the graph as much as in memory_connections.
    await this.indexSink?.onMemoryWritten({
      id: record.id!,
      type: 'semantic',
      namespace: record.namespace ?? null,
      concept: record.concept ?? null,
      vector: embedding,
      embeddingModel,
      edges: connections.map((connection) => ({
        sourceId: connection.sourceId,
        targetId: connection.targetId,
        relationship: connection.relationship as RelationshipType,
        strength: connection.strength ?? 1.0,
        bidirectional: Boolean(connection.bidirectional),
      })),
    });

    const [inserted] = await db
      .select()
      .from(schema.memories)
      .where(eq(schema.memories.id, record.id!))
      .limit(1);

    return inserted!;
  }

  async getByConcept(concept: string): Promise<Memory | undefined> {
    const db = getDb();
    const conditions = [
      eq(schema.memories.type, 'semantic'),
      eq(schema.memories.concept, concept),
      isNull(schema.memories.archivedAt),
      namespaceScope(this.namespaceMode, this.namespace),
    ];

    const [record] = await db
      .select()
      .from(schema.memories)
      .where(and(...conditions))
      .limit(1);
    return record;
  }

  async update(id: string, updates: { content?: string; confidence?: number; importance?: number }): Promise<void> {
    assertSyncText(updates);
    if (updates.importance !== undefined) assertValidImportance(updates.importance);

    const db = getDb();
    // The same rows brain.updateMemory may write: this project and the shared ones.
    const writable = and(eq(schema.memories.id, id), isNull(schema.memories.archivedAt), namespaceScope(this.namespaceMode, this.namespace, true));
    const updateData: Partial<NewMemory> = {
    };

    // Held for the sink below: re-embedding writes a new vector to the row, and
    // an index still holding the old one outranks every fresher memory for the
    // old content — a staleness that shutdown() then persists.
    let reindex: { vector: Float32Array; embeddingModel: string; namespace: string | null; concept: string | null } | null = null;
    let corrected = false;

    if (updates.content !== undefined) {
      updateData.content = updates.content;

      // Re-embed with the SAME template store() uses (`concept: content`).
      // Embedding the bare content desynced the vector from every sibling — and
      // from the record's own original vector — so a concept-bearing query
      // scored the freshest fact lower than stale ones.
      const [existing] = await db
        .select({ content: schema.memories.content, concept: schema.memories.concept, namespace: schema.memories.namespace })
        .from(schema.memories)
        .where(writable)
        .limit(1);

      if (!existing) {
        throw new Error(`Memory ${id} not found`);
      }
      corrected = existing.content !== updates.content;

      const concept = conceptAfterEdit(existing.concept, existing.content, updates.content);
      if (concept !== existing.concept) updateData.concept = concept;
      const embeddable = memoryEmbeddingText({ type: 'semantic', concept, content: updates.content });

      await this.indexSink?.followStoredModel?.();
      const embeddingModel = getEmbeddingModelId();
      const embedding = await embed(embeddable);
      updateData.embedding = packFP16(embedding);
      updateData.embeddingDim = embedding.length;
      updateData.embeddingModel = embeddingModel;
      reindex = {
        embeddingModel,
        vector: embedding,
        namespace: existing.namespace ?? null,
        concept,
      };
    }
    if (updates.confidence !== undefined) updateData.confidence = updates.confidence;
    if (updates.importance !== undefined) updateData.importance = updates.importance;

    this.indexSink?.beforeMemoryWrite?.();
    const now = new Date().toISOString();
    const { changes } = db.update(schema.memories).set({
      ...updateData, updatedAt: editedAt(schema.memories.updatedAt, now), deviceId: deviceIdForWrite(),
      // A summary tells the text it was made from, as in brain.updateMemory.
      ...(corrected ? { summary: null, metadata: withContentUpdatedAt(now) } : {}),
    }).where(writable).run();
    // It can also have been forgotten while the new text was embedded.
    if (changes === 0) throw new Error(`Memory ${id} not found`);

    if (reindex) {
      await this.indexSink?.onMemoryWritten({
        id,
        type: 'semantic',
        ...reindex,
      });
    }
  }
}
