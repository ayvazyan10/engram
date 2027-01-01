import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { eq, like } from 'drizzle-orm';
import { NeuralBrain } from '../../NeuralBrain.ts';
import { closeDb, getDb, schema } from '../../db/index.ts';
import { DecayEngine } from '../DecayEngine.ts';
import { clearSyncState } from '../../sync/cursor.ts';

let directory: string;
let dbPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'engram-decay-regression-'));
  dbPath = join(directory, 'test.db');
});

afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

it('claims before sweeping and becomes due again at the exact interval boundary', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const first = new NeuralBrain({ dbPath });
  const second = new NeuralBrain({ dbPath });
  await first.initialize();
  await second.initialize();
  first.updateDecayPolicy({ decayIntervalMs: 1000 });
  const start = Date.now();
  await first.runDecaySweep(true);
  const pending = first.runDecaySweepIfDue();
  expect(await second.runDecaySweepIfDue()).toBeNull();
  expect(await pending).toMatchObject({ scannedCount: 0 });
  vi.setSystemTime(start + 999);
  expect(await second.runDecaySweepIfDue()).toBeNull();
  vi.setSystemTime(start + 1000);
  expect(await second.runDecaySweepIfDue()).not.toBeNull();
});

it('disables automatic sweeps at zero but still records manual sweeps', async () => {
  const brain = new NeuralBrain({ dbPath, decayPolicy: { decayIntervalMs: 0 } });
  await brain.initialize();
  expect(await brain.runDecaySweepIfDue()).toBeNull();
  brain.updateDecayPolicy({ decayIntervalMs: 3600000 });
  expect(await brain.runDecaySweepIfDue()).not.toBeNull();
  brain.updateDecayPolicy({ decayIntervalMs: 0 });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 3600000);
  await brain.runDecaySweep();
  brain.updateDecayPolicy({ decayIntervalMs: 3600000 });
  expect(await brain.runDecaySweepIfDue()).toBeNull();
});

it('keeps named and NULL scopes separate and respects a newer all-memories sweep', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const named = new NeuralBrain({ dbPath, namespace: 'all' });
  const other = new NeuralBrain({ dbPath, namespace: 'null' });
  const unassigned = new NeuralBrain({ dbPath, namespaceMode: 'filter' });
  const all = new NeuralBrain({ dbPath, namespaceMode: 'none' });
  for (const brain of [named, other, unassigned, all]) await brain.initialize();
  for (const brain of [named, other, unassigned]) {
    expect(await brain.runDecaySweepIfDue()).not.toBeNull();
    expect(await brain.runDecaySweepIfDue()).toBeNull();
  }
  vi.setSystemTime(Date.now() + 1000);
  expect(await all.runDecaySweepIfDue()).not.toBeNull();
  vi.setSystemTime(Date.now() + 3600000 - 1000);
  expect(await named.runDecaySweepIfDue()).toBeNull();
  expect(await unassigned.runDecaySweepIfDue()).toBeNull();
  vi.setSystemTime(Date.now() + 1000);
  expect(await named.runDecaySweepIfDue()).not.toBeNull();
});

it('syncs before an automatic sweep, and does not sweep when that fails (CORE-13)', async () => {
  const brain = new NeuralBrain({ dbPath });
  await brain.initialize();
  const db = getDb();
  const long = '2026-01-01T00:00:00.000Z';
  db.insert(schema.memories).values(['corrected', 'faded'].map((id) => ({
    id, type: 'episodic' as const, content: 'The printer stands on floor 2', importance: 0.1, createdAt: long, updatedAt: long,
  }))).run();
  db.insert(schema.syncState).values({
    id: 'cloud', deviceId: 'this-device', createdAt: long, lastSyncAt: new Date(Date.now() - 1000).toISOString(),
  }).run();
  const offline = vi.fn().mockRejectedValue(new Error('offline'));
  expect(await brain.runDecaySweepIfDue(offline)).toBeNull();
  const sync = vi.fn(async () => {
    db.update(schema.memories).set({ content: 'The printer stands on floor 5', tags: '["pinned"]' }).where(eq(schema.memories.id, 'corrected')).run();
  });
  expect(await brain.runDecaySweepIfDue(sync)).toMatchObject({ archivedIds: ['faded'] });
  // Not due again: no need to sync either.
  expect(await brain.runDecaySweepIfDue(sync)).toBeNull();
  expect(sync).toHaveBeenCalledOnce();
});

it('without sync settings sweeps a synced store only right after a sync, until sync is disconnected', async () => {
  const brain = new NeuralBrain({ dbPath });
  await brain.initialize();
  const db = getDb();
  const synced = (id: string, minutesAgo: number | null) => db.insert(schema.syncState).values({
    id, deviceId: 'this-device', createdAt: new Date().toISOString(),
    lastSyncAt: minutesAgo === null ? null : new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  }).run();
  synced('abandoned', 60 * 24 * 90);
  synced('never-reached', null);
  db.insert(schema.localMeta).values({ key: 'sync_access_seeded:abandoned', value: '1' }).run();
  expect(await brain.runDecaySweepIfDue()).toBeNull();
  synced('current', 1);
  expect(await brain.runDecaySweepIfDue()).not.toBeNull();

  // A process that syncs itself comes first.
  const lastRun = (minutesAgo: number) => db.update(schema.localMeta).set({ value: new Date(Date.now() - minutesAgo * 60_000).toISOString() })
    .where(eq(schema.localMeta.key, 'decay_last_run:all')).run();
  lastRun(64);
  expect(await brain.runDecaySweepIfDue()).toBeNull();
  expect(await brain.runDecaySweepIfDue(async () => {})).not.toBeNull();
  lastRun(66);
  expect(await brain.runDecaySweepIfDue()).not.toBeNull();

  lastRun(600);
  db.delete(schema.syncState).where(eq(schema.syncState.id, 'current')).run();
  synced('current', 2);
  expect(await brain.runDecaySweepIfDue()).toBeNull();
  clearSyncState(db);
  expect(db.select().from(schema.localMeta).where(like(schema.localMeta.key, 'sync_access%')).all()).toEqual([]);
  expect(await brain.runDecaySweepIfDue()).not.toBeNull();
});

it.each(['invalid', '2999-01-01T00:00:00.000Z'])('replaces a bad last run of %s', async (value) => {
  const brain = new NeuralBrain({ dbPath });
  await brain.initialize();
  getDb().insert(schema.localMeta).values({ key: 'decay_last_run:all', value }).run();
  expect(await brain.runDecaySweepIfDue()).not.toBeNull();
  expect(await brain.runDecaySweepIfDue()).toBeNull();
});

it('keeps the claim after a failed sweep until the next interval', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const brain = new NeuralBrain({ dbPath });
  await brain.initialize();
  vi.spyOn(DecayEngine.prototype, 'sweep').mockRejectedValueOnce(new Error('sweep failed'));
  await expect(brain.runDecaySweepIfDue()).rejects.toThrow('sweep failed');
  expect(await brain.runDecaySweepIfDue()).toBeNull();
  vi.setSystemTime(Date.now() + 3600000);
  expect(await brain.runDecaySweepIfDue()).not.toBeNull();
});

it('shares persisted policy across readers, external writes and restart, preserving nested updates', async () => {
  const writer = new NeuralBrain({ dbPath });
  const reader = new NeuralBrain({ dbPath });
  await writer.initialize();
  await reader.initialize();
  const consolidation = { enabled: true, minClusterSize: 8, similarityThreshold: 0.9, minEpisodicAgeMs: 1234 };
  writer.updateDecayPolicy({ halfLifeDays: 21, consolidation });
  expect.soft(reader.getDecayPolicy().halfLifeDays).toBe(21);
  reader.updateDecayPolicy({ consolidation: { enabled: false } });
  expect.soft(writer.getDecayPolicy().consolidation).toEqual({ ...consolidation, enabled: false });

  // A separate SQLite connection represents a write from another process.
  const external = new Database(dbPath);
  try {
    external.prepare('INSERT INTO local_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('decay_policy', JSON.stringify({ halfLifeDays: 31, archiveThreshold: 0,
        consolidation: { ...consolidation, enabled: false } }));
    getDb().insert(schema.memories).values({ id: 'old', type: 'episodic', content: 'old',
      importance: 0.1, createdAt: '2000-01-01T00:00:00.000Z' }).run();
    expect.soft((await writer.runDecaySweep(true)).archivedCount).toBe(0);
    expect.soft(writer.getDecayPolicy().halfLifeDays).toBe(31);
    writer.updateDecayPolicy({ batchSize: 17 });
    expect.soft(writer.getDecayPolicy().halfLifeDays).toBe(31);
    expect(() => writer.updateDecayPolicy({ batchSize: 1.5 })).toThrow(/batchSize/);
  } finally {
    external.close();
  }
  closeDb();
  const restarted = new NeuralBrain({ dbPath });
  await restarted.initialize();
  expect.soft(restarted.getDecayPolicy()).toMatchObject({ halfLifeDays: 31, batchSize: 17,
    consolidation: { ...consolidation, enabled: false } });
  expect(restarted.getDecayPolicy().protectionRules.every(rule => typeof rule.predicate === 'function')).toBe(true);
});

it('prunes old context assemblies on real sweeps and exact memory references on forget and decay', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-18T12:00:00.000Z'));
  const brain = new NeuralBrain({ dbPath, decayPolicy: {
    protectionRules: [], consolidation: { enabled: false, minClusterSize: 3, similarityThreshold: 0.6, minEpisodicAgeMs: 0 },
  } });
  await brain.initialize();
  const db = getDb();
  const now = new Date().toISOString();
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
  db.insert(schema.memories).values(['forgotten', 'decayed', 'decayed-suffix'].map(id => ({
    id, type: 'episodic' as const, content: id, importance: 0.5,
    createdAt: id === 'decayed' ? '2026-01-01T00:00:00.000Z' : now, updatedAt: now,
  }))).run();
  const logs = [
    { id: 'forget-log', memoryIds: ['forgotten', 'decayed-suffix'], createdAt: now },
    { id: 'decay-log', memoryIds: ['decayed'], createdAt: now },
    { id: 'keep-log', memoryIds: ['decayed-suffix'], createdAt: now },
    { id: 'expired', memoryIds: [], createdAt: new Date(Date.parse(cutoff) - 1).toISOString() },
    { id: 'boundary', memoryIds: [], createdAt: cutoff },
  ];
  db.insert(schema.contextAssemblies).values(logs.map(({ memoryIds, ...row }) => ({
    ...row, query: 'private query', queryEmbedding: Buffer.from([1, 2]),
    assembledContext: JSON.stringify(memoryIds.map(memoryId => ({ memoryId, score: 1, type: 'episodic' }))),
  }))).run();
  await brain.runDecaySweep(true);
  expect(db.select().from(schema.contextAssemblies).all()).toHaveLength(5);
  await brain.forget('forgotten');
  expect.soft(db.select().from(schema.contextAssemblies).all().map(row => row.id)).not.toContain('forget-log');
  const result = await brain.runDecaySweep();
  expect(result.archivedIds).toEqual(['decayed']);
  expect(db.select().from(schema.contextAssemblies).all().map(row => row.id).sort()).toEqual(['boundary', 'keep-log']);
});
