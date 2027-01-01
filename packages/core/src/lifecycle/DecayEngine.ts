/**
 * DecayEngine — runs memory decay sweeps and auto-consolidation.
 *
 * This is a stateless, timer-free engine. Callers (REST server, MCP, CLI)
 * are responsible for scheduling. The engine just runs a single pass when asked.
 */

import { setImmediate as nextTurn } from 'timers/promises';
import { and, asc, eq, isNull, lt, sql, type SQL } from 'drizzle-orm';
import { getDb, schema } from '../db/index.js';
import type { Memory } from '../db/schema.js';
import { computeRetentionScore, decayImportance } from '../retrieval/ImportanceScorer.js';
import { deviceIdForWrite } from '../sync/deviceId.js';
import { DEFAULT_DECAY_CONFLICT_WINDOW_MS } from './DecayPolicy.js';
import type { DecayPolicyConfig } from './DecayPolicy.js';

const CONTEXT_ASSEMBLY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// ─── Result Types ────────────────────────────────────────────────────────────

export interface DecaySweepResult {
  /** Total memories evaluated */
  scannedCount: number;
  /** Memories archived (soft-deleted) */
  archivedCount: number;
  /** IDs of archived memories */
  archivedIds: string[];
  /** Memories whose importance was reduced but not archived */
  decayedCount: number;
  /** Memories skipped due to protection rules */
  protectedCount: number;
  /** Episodic memories consolidated into semantic */
  consolidatedCount: number;
  /** IDs of new semantic memories from consolidation */
  newSemanticIds: string[];
  /** Sweep duration in milliseconds */
  durationMs: number;
}

// ─── Decay Engine ────────────────────────────────────────────────────────────

export class DecayEngine {
  constructor(private policy: DecayPolicyConfig) {}

  /** Replace the active policy at runtime. */
  updatePolicy(policy: DecayPolicyConfig): void {
    this.policy = policy;
  }

  /** Get the current policy (read-only copy). */
  getPolicy(): DecayPolicyConfig {
    return { ...this.policy };
  }

  /**
   * Check whether a memory is protected from decay.
   */
  isProtected(memory: Memory): boolean {
    if (this.policy.protectionRules.some((rule) => rule.predicate(memory))) return true;
    // A pending session is still the input to a distillation task.
    try {
      return JSON.parse(memory.tags).includes('pending-distill');
    } catch {
      return false;
    }
  }

  /**
   * Compute the retention score for a memory.
   */
  computeRetention(memory: Memory, now: Date = new Date()): number {
    return computeRetentionScore(
      {
        importance: memory.importance ?? 0.5,
        createdAt: memory.createdAt,
        lastAccessedAt: memory.lastAccessedAt,
        accessCount: memory.accessCount ?? 0,
        halfLifeDays: this.policy.halfLifeDays,
      },
      now
    );
  }

  /**
   * Run a full decay sweep.
   *
   * @param forgetFn  Callback to archive a memory (typically brain.forget)
   * @param dryRun    If true, compute results without modifying anything
   */
  async sweep(
    forgetFn: (id: string, unchanged: SQL) => Promise<void | boolean>,
    dryRun = false,
    namespace?: string | null
  ): Promise<DecaySweepResult> {
    const start = Date.now();
    const now = new Date();
    // The instant an importance-decay write measures to AND stamps `updated_at`
    // with. Held behind `now` because `updated_at` doubles as the sync clock:
    // stamping wall-clock `now` made a bookkeeping write on a locally-stale row
    // outrank a genuine content edit made on another device moments earlier, so
    // the edit was overwritten on the server and pulled back as stale content.
    // Measuring to the same instant it stamps keeps decay exactly linear — each
    // sweep applies precisely the interval between consecutive stamps. See
    // DecayPolicy.decayConflictWindowMs. The field is optional on the interface,
    // so a policy built without mergePolicy() falls back to the same default
    // here — an omitted window must mean one hour, never zero.
    const window = this.policy.decayConflictWindowMs ?? DEFAULT_DECAY_CONFLICT_WINDOW_MS;
    const decayStamp = new Date(now.getTime() - window);
    const db = getDb();

    if (!dryRun) {
      const expired = [lt(schema.contextAssemblies.createdAt,
        new Date(now.getTime() - CONTEXT_ASSEMBLY_RETENTION_MS).toISOString())];
      if (namespace !== undefined) expired.push(namespace === null
        ? isNull(schema.contextAssemblies.namespace) : eq(schema.contextAssemblies.namespace, namespace));
      await db.delete(schema.contextAssemblies).where(and(...expired));
    }

    const result: DecaySweepResult = {
      scannedCount: 0,
      archivedCount: 0,
      archivedIds: [],
      decayedCount: 0,
      protectedCount: 0,
      consolidatedCount: 0,
      newSemanticIds: [],
      durationMs: 0,
    };

    // Process in batches, oldest-touched first
    let offset = 0;
    let hasMore = true;

    while (hasMore) {
      const sweepConditions = [isNull(schema.memories.archivedAt)];
      if (namespace !== undefined) sweepConditions.push(namespace === null
        ? isNull(schema.memories.namespace) : eq(schema.memories.namespace, namespace));

      const batch = await db
        .select()
        .from(schema.memories)
        .where(and(...sweepConditions))
        .orderBy(asc(schema.memories.lastAccessedAt))
        .limit(this.policy.batchSize)
        .offset(offset);

      if (batch.length === 0) {
        hasMore = false;
        break;
      }

      // Rows archived in this batch drop out of the next query's result set,
      // so the offset must not advance past them.
      let archivedInBatch = 0;

      for (const memory of batch) {
        // SQLite blocks: let requests through. Every write below rechecks its row.
        await nextTurn();
        result.scannedCount++;

        // Check protection rules
        if (this.isProtected(memory)) {
          result.protectedCount++;
          continue;
        }

        const retention = this.computeRetention(memory, now);
        // Recalls change access fields without advancing the sync revision.
        const unchanged = and(
          eq(schema.memories.id, memory.id), isNull(schema.memories.archivedAt),
          eq(schema.memories.updatedAt, memory.updatedAt), eq(schema.memories.accessCount, memory.accessCount),
          sql`${schema.memories.lastAccessedAt} IS ${memory.lastAccessedAt}`,
          sql`${schema.memories.namespace} IS ${memory.namespace}`,
          eq(schema.memories.importance, memory.importance), eq(schema.memories.tags, memory.tags),
        )!;

        if (retention < this.policy.archiveThreshold) {
          // Archive this memory
          if (!dryRun) {
            if (await forgetFn(memory.id, unchanged) === false) continue;
            archivedInBatch++;
          }
          result.archivedCount++;
          result.archivedIds.push(memory.id);
        } else {
          // Decay importance progressively.
          //
          // The elapsed interval must be measured from the last decay
          // checkpoint, not from lastAccessedAt: decayImportance subtracts
          // rate*days from the ALREADY decayed stored value, so measuring from
          // the last access made every sweep re-apply the whole idle period and
          // importance collapsed quadratically (floor in ~2 days instead of
          // ~45). `updatedAt` is advanced by the decay write below, so each
          // sweep now only applies the time that actually elapsed since the
          // previous one — making decay frequency-independent.
          //
          // Measured to `decayStamp` rather than `now`, which also means a row
          // whose checkpoint already sits inside the conflict window yields
          // daysSince = 0 and is left entirely alone this pass — the next sweep
          // picks it up once the window has moved past it.
          const checkpoint = memory.updatedAt ?? memory.lastAccessedAt ?? memory.createdAt;
          const daysSince = Math.max(
            0,
            (decayStamp.getTime() - new Date(checkpoint).getTime()) / (24 * 60 * 60 * 1000)
          );

          if (daysSince > 0) {
            const newImportance = decayImportance(
              memory.importance ?? 0.5,
              daysSince,
              this.policy.importanceDecayRate,
              this.policy.importanceFloor
            );

            if (newImportance < (memory.importance ?? 0.5)) {
              if (!dryRun) {
                const stamp = decayStamp.toISOString();
                const written = db.transaction((tx) => {
                  // `device_id` too: the push query only selects rows this
                  // device owns, so a decayed peer-written row would otherwise
                  // never propagate its new importance anywhere.
                  const write = tx.update(schema.memories).set({
                    importance: newImportance, updatedAt: stamp, deviceId: deviceIdForWrite(),
                  }).where(unchanged).run();
                  if (!write.changes) return false;
                  // Each target needs to scan back to the earliest outstanding decay write.
                  // Even writes sharing a stamp must invalidate an in-flight acknowledgement.
                  tx.run(sql`INSERT INTO local_meta (key, value)
                    SELECT 'sync_decay:' || id, json_array(${stamp}, random()) FROM sync_state WHERE id IS NOT NULL
                    ON CONFLICT(key) DO UPDATE SET value = json_array(
                      min(json_extract(local_meta.value, '$[0]'), ${stamp}), random())`);
                  return true;
                }, { behavior: 'immediate' });
                if (!written) continue;
              }
              result.decayedCount++;
            }
          }
        }
      }

      if (batch.length < this.policy.batchSize) {
        hasMore = false;
      } else {
        // Advance by the rows that REMAIN in the result set. Archiving inside a
        // batch removes those rows from `WHERE archivedAt IS NULL`, so adding
        // the full batchSize skipped exactly as many unscanned memories as were
        // archived — they were silently never evaluated in this pass.
        offset += this.policy.batchSize - archivedInBatch;
      }
    }

    result.durationMs = Date.now() - start;
    return result;
  }

  /**
   * Run auto-consolidation on old episodic memories.
   *
   * @param consolidateFn  Callback to consolidate (typically brain.consolidate)
   * @returns IDs of new semantic memories created
   */
  async autoConsolidate(
    consolidateFn: (
      minClusterSize: number,
      threshold: number | undefined,
      olderThanIso: string
    ) => Promise<{ id: string }[]>,
    namespace?: string | null
  ): Promise<string[]> {
    const config = this.policy.consolidation;
    if (!config.enabled) return [];

    const db = getDb();

    const cutoff = new Date(Date.now() - config.minEpisodicAgeMs).toISOString();

    // Count only. Previously this materialised every episodic row (embedding
    // blobs included, no LIMIT) purely to compare a length, and ignored the
    // namespace that consolidate() actually scopes to.
    const conditions = [
      eq(schema.memories.type, 'episodic'),
      isNull(schema.memories.archivedAt),
      lt(schema.memories.createdAt, cutoff),
    ];
    if (namespace !== undefined) conditions.push(namespace === null
      ? isNull(schema.memories.namespace) : eq(schema.memories.namespace, namespace));

    const [row] = await db
      .select({ n: sql<number>`count(*)` })
      .from(schema.memories)
      .where(and(...conditions));

    const eligibleCount = Number(row?.n ?? 0);
    if (eligibleCount < config.minClusterSize) return [];

    // The cutoff must reach consolidate() itself — using it only as a run/no-run
    // gate let consolidation fold in (and archive) brand-new memories.
    const results = await consolidateFn(config.minClusterSize, config.similarityThreshold, cutoff);
    return results.map((m) => m.id);
  }
}
