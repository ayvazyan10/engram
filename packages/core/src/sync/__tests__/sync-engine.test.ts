/**
 * Phase 2 integration tests for `SyncEngine` — the multi-device sync
 * orchestrator. Run against a REAL local PostgreSQL (never mocked) and real
 * temp SQLite databases for two simulated devices, "A" and "B", since the
 * whole point is convergence behavior that a mock can't exercise honestly:
 * LWW conflict resolution, access_count MAX'ing, tombstone propagation, and
 * the embedding-model compatibility guard.
 *
 * See `.claude/PRPs/plans/postgres-cloud-sync.md` (section 5, Phase 2) for
 * the acceptance criteria this file implements.
 *
 * Simulating two devices means two separate SQLite databases sharing one
 * process. `getDeviceId()` memoizes its result at module scope, so switching
 * "the active device" means: close the current db, point `ENGRAM_DB_PATH`
 * at the other device's file, reset the device-id memo, and reopen — see
 * `activateDevice()` below. `SyncEngine` picks up both `getDb()` and
 * `getDeviceId()` at construction time, so it must always be constructed
 * (or re-synced) right after activating the device it should act as.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { once } from 'node:events';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { eq, like } from 'drizzle-orm';

import { getDb, closeDatabase } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import type { NewMemory } from '../../db/schema.js';
import { cleanupTestDb } from '../../test-helpers/cleanupTestDb.js';
import { getDeviceId, _resetMemoizedDeviceIdForTests } from '../deviceId.js';
import { embed, getEmbeddingModelId, packFP16, switchEmbeddingModel } from '../../embedding/Embedder.js';
import { switchStoredModel } from '../../embedding/modelSwitch.js';
import { createPgSyncConnection, type PgSyncConnection } from '../../db/pg/connection.js';
import { SyncEngine, type SyncResult } from '../SyncEngine.js';
import { NeuralBrain } from '../../NeuralBrain.js';
import { PgSyncClient } from '../PgSyncClient.js';
import { EncryptionManager, type EncryptableRow } from '../encryption.js';
import { computeSyncId, readCursor } from '../cursor.js';
import { editedAt } from '../conflict.js';
import { drainPullBatches } from '../syncLoops.js';
import { deriveKey, encryptField, generateSalt, isEncrypted } from '../crypto.js';
import type { FieldBinding } from '../crypto.js';

/** Binding for a `memories.content` value — see `crypto.ts`'s `FieldBinding`. */
function memoryContentBinding(id: string): FieldBinding {
  return { table: 'memories', id, column: 'content' };
}

// ─── availability guard + database isolation ────────────────────────────────
//
// This suite needs a Postgres database to itself, for two reasons that both
// showed up as order-dependent flakes:
//
//  1. It establishes E2E encryption metadata (`encryption_salt` /
//     `encryption_sentinel` in `sync_metadata`). Once those exist, a
//     `SyncEngine` built WITHOUT a passphrase correctly refuses to connect
//     (see `SyncEngine.initializeEncryption`) — so any leftover from an
//     encryption test, or from a previous aborted run, makes the plaintext
//     convergence tests below fail with "this sync database has end-to-end
//     encryption enabled".
//  2. It blanket-clears the three synced tables between tests, and
//     `db/pg/__tests__/pg-roundtrip.test.ts` does the same on the same
//     database from a parallel worker.
//
// So: create a private database per run, and fall back to the shared one if
// the role can't CREATE DATABASE. The `resetServerState` hooks below keep
// reason (1) impossible on either path; only reason (2) needs the private
// database.

const BASE_PG_URL =
  process.env['TEST_PG_URL'] ??
  'postgres://postgres:engram_test_pass@localhost:5432/engram_sync_test?sslmode=disable';
const SKIP_REQUESTED = Boolean(process.env['SKIP_PG_TESTS']);

/** `url` with its database swapped for `name`. */
function withDatabase(url: string, name: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

let pgAvailable = false;
let isolatedDbName: string | null = null;
let resolvedPgUrl = BASE_PG_URL;

if (!SKIP_REQUESTED) {
  try {
    const { Pool } = await import('pg');
    const admin = new Pool({ connectionString: BASE_PG_URL, connectionTimeoutMillis: 3000 });
    await admin.query('SELECT 1');
    pgAvailable = true;

    // Identifier is built here, never from input — only [a-z0-9_].
    const candidate = `engram_sync_test_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
    try {
      await admin.query(`CREATE DATABASE "${candidate}"`);
      isolatedDbName = candidate;
      resolvedPgUrl = withDatabase(BASE_PG_URL, candidate);
    } catch {
      // No CREATEDB privilege (or the server disallows it) — share the base
      // database. Still correct, just not immune to a parallel suite.
    }
    await admin.end();
  } catch {
    // unavailable — describeWithPg below skips the whole suite
  }
}

const PG_URL = resolvedPgUrl;

const shouldRun = !SKIP_REQUESTED && pgAvailable;
const describeWithPg = shouldRun ? describe : describe.skip;

/** Drops the private database created above, if there is one. */
async function dropIsolatedDatabase(): Promise<void> {
  if (isolatedDbName === null) return;
  const { Pool } = await import('pg');
  const admin = new Pool({ connectionString: BASE_PG_URL, connectionTimeoutMillis: 3000 });
  try {
    // FORCE (PG 13+) terminates any connection this suite failed to close,
    // so a leaked pool can't leave the database behind.
    await admin.query(`DROP DATABASE IF EXISTS "${isolatedDbName}" WITH (FORCE)`);
  } catch (err) {
    console.warn(`[sync-engine.test.ts] could not drop ${isolatedDbName}: ${String(err)}`);
  } finally {
    await admin.end();
  }
}

if (!shouldRun) {
  console.info(
    `[sync-engine.test.ts] skipping: ${
      SKIP_REQUESTED ? 'SKIP_PG_TESTS is set' : `PostgreSQL is unavailable at ${PG_URL}`
    }`
  );
}

// ─── device simulation helpers ──────────────────────────────────────────────

interface Device {
  dir: string;
  dbPath: string;
}

/** Creates a fresh temp directory + SQLite path for one simulated device. */
function createDevice(): Device {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-sync-engine-test-'));
  return { dir, dbPath: path.join(dir, 'test.db') };
}

/**
 * Makes `device` the "current" database for every subsequent `getDb()` /
 * `getDeviceId()` call in this process, and returns its (freshly
 * read-or-generated) device id.
 */
function activateDevice(device: Device): string {
  closeDatabase();
  process.env['ENGRAM_DB_PATH'] = device.dbPath;
  _resetMemoizedDeviceIdForTests();
  getDb();
  return getDeviceId();
}

/** Inserts one memory row directly into the currently active local SQLite db. */
function insertMemory(overrides: Partial<NewMemory> & { id: string; deviceId: string }): void {
  const now = new Date().toISOString();
  const row: NewMemory = {
    type: 'semantic',
    content: `content for ${overrides.id}`,
    embeddingDim: 384,
    importance: 0.5,
    confidence: 1.0,
    accessCount: 0,
    metadata: '{}',
    tags: '[]',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  getDb().insert(schema.memories).values(row).run();
}

function readMemory(id: string): schema.Memory | undefined {
  return getDb().select().from(schema.memories).where(eq(schema.memories.id, id)).get();
}

/** Activates `device`, then runs one full `sync()` as that device, optionally with E2E encryption. */
async function syncAsDevice(
  device: Device,
  options: { syncUrl?: string; encryptionKey?: string } = {}
): Promise<SyncResult> {
  activateDevice(device);
  const engine = new SyncEngine({
    syncUrl: options.syncUrl ?? PG_URL,
    mode: 'manual',
    encryptionKey: options.encryptionKey,
  });
  try {
    return await engine.sync();
  } finally {
    await engine.dispose();
  }
}


/** Inserts one session row directly into the currently active local SQLite db. */
function insertSession(overrides: Partial<schema.NewSession> & { id: string; deviceId: string }): void {
  const now = new Date().toISOString();
  getDb()
    .insert(schema.sessions)
    .values({ source: 'test-client', startedAt: now, updatedAt: now, ...overrides })
    .run();
}

/** Inserts one connection row directly into the currently active local SQLite db. */
function insertConnection(
  overrides: Partial<schema.NewMemoryConnection> & {
    id: string;
    sourceId: string;
    targetId: string;
    deviceId: string;
  }
): void {
  const now = new Date().toISOString();
  getDb()
    .insert(schema.memoryConnections)
    .values({
      relationship: 'relates_to',
      strength: 1.0,
      bidirectional: false,
      metadata: '{}',
      createdAt: now,
      updatedAt: now,
      ...overrides,
    })
    .run();
}

/** The pull cursor device `d` has persisted for this suite's Postgres target. */
function pullCursorOf(d: Device): string | null {
  activateDevice(d);
  return readCursor(getDb(), computeSyncId(PG_URL))?.pullCursor ?? null;
}

// ─── suite ──────────────────────────────────────────────────────────────────

describeWithPg('SyncEngine — multi-device convergence (Phase 2)', () => {
  let pgConn: PgSyncConnection;
  const activeDevices: Device[] = [];

  beforeAll(async () => {
    process.env['ENGRAM_SYNC_ALLOW_UNENCRYPTED'] = 'true';
    pgConn = await createPgSyncConnection(PG_URL);
  });

  afterAll(async () => {
    await resetServerState();
    await pgConn.close();
    await dropIsolatedDatabase();
    delete process.env['ENGRAM_SYNC_ALLOW_UNENCRYPTED'];
  });

  // Clearing BEFORE each test, not only after, is what makes this suite
  // order-independent: an `afterEach` can be skipped entirely (a previous
  // run killed mid-suite) or abandoned partway (an earlier statement
  // throwing), and either leaves `sync_metadata` populated — at which point
  // the next passphrase-less test trips SyncEngine's encrypted-store guard.
  beforeEach(async () => {
    await resetServerState();
  });

  afterEach(async () => {
    await resetServerState();

    closeDatabase();
    delete process.env['ENGRAM_DB_PATH'];
    _resetMemoizedDeviceIdForTests();
    for (const device of activeDevices.splice(0)) {
      cleanupTestDb(device.dbPath);
      fs.rmSync(device.dir, { recursive: true, force: true });
    }
  });

  /**
   * Clears every row this suite can create on the server, atomically.
   *
   * One multi-statement simple query is one implicit transaction, so this
   * either clears everything or nothing — it can never half-succeed and
   * leave the encryption salt behind after the memory rows are already
   * gone, which is the exact state that made a later plaintext test fail.
   */
  async function resetServerState(): Promise<void> {
    await pgConn.pool.query(
      'DELETE FROM memory_connections; DELETE FROM sessions; DELETE FROM memories; DELETE FROM sync_metadata;'
    );
  }

  function device(): Device {
    const d = createDevice();
    activeDevices.push(d);
    return d;
  }

  // ─── 1. convergence ─────────────────────────────────────────────────────

  it('converges two devices to the same 5 memories after push + pull', async () => {
    const a = device();
    const b = device();

    const deviceIdA = activateDevice(a);
    insertMemory({ id: 'mem-a1', deviceId: deviceIdA, content: 'a1' });
    insertMemory({ id: 'mem-a2', deviceId: deviceIdA, content: 'a2' });
    insertMemory({ id: 'mem-a3', deviceId: deviceIdA, content: 'a3' });
    await syncAsDevice(a); // push A's 3, pull nothing yet

    const deviceIdB = activateDevice(b);
    insertMemory({ id: 'mem-b1', deviceId: deviceIdB, content: 'b1' });
    insertMemory({ id: 'mem-b2', deviceId: deviceIdB, content: 'b2' });
    await syncAsDevice(b); // push B's 2, pull A's 3 already on PG

    await syncAsDevice(a); // pull B's 2

    const allIds = ['mem-a1', 'mem-a2', 'mem-a3', 'mem-b1', 'mem-b2'];

    activateDevice(a);
    for (const id of allIds) {
      expect(readMemory(id), `device A missing ${id}`).toBeDefined();
    }

    activateDevice(b);
    for (const id of allIds) {
      expect(readMemory(id), `device B missing ${id}`).toBeDefined();
    }
  });

  // ─── 2. idempotency ─────────────────────────────────────────────────────

  it('running sync() repeatedly with no changes creates no duplicates and reports 0/0/0', async () => {
    const a = device();
    const deviceIdA = activateDevice(a);
    insertMemory({ id: 'mem-stable', deviceId: deviceIdA, content: 'stable content' });

    const first = await syncAsDevice(a);
    expect(first.pushed.memories).toBe(1);

    const results: SyncResult[] = [];
    for (let i = 0; i < 5; i++) {
      results.push(await syncAsDevice(a));
    }

    for (const result of results) {
      expect(result.pushed).toEqual({ memories: 0, connections: 0, sessions: 0 });
      expect(result.pulled).toEqual({ memories: 0, connections: 0, sessions: 0 });
      expect(result.conflicts).toBe(0);
    }

    activateDevice(a);
    const row = readMemory('mem-stable');
    expect(row?.content).toBe('stable content');

    const remoteRows = await pgConn.pool.query('SELECT id FROM memories WHERE id = $1', ['mem-stable']);
    expect(remoteRows.rowCount).toBe(1);
  });

  // ─── 3. offline write, then sync once reachable ────────────────────────

  it('a local write survives with no PG connection, then reaches PG once the connection is fixed', async () => {
    const a = device();
    const deviceIdA = activateDevice(a);
    insertMemory({ id: 'mem-offline', deviceId: deviceIdA, content: 'written while offline' });

    // Local write is durable on its own — no sync involved yet.
    expect(readMemory('mem-offline')?.content).toBe('written while offline');

    const badUrl = Object.assign(new URL(PG_URL), { username: 'engram_no_such_role', password: 'wrong' }).toString();
    activateDevice(a);
    const badEngine = new SyncEngine({ syncUrl: badUrl, mode: 'manual' });
    try {
      await expect(badEngine.sync()).rejects.toThrow();
    } finally {
      await badEngine.dispose();
    }

    // The bad sync must not have corrupted the local row.
    activateDevice(a);
    expect(readMemory('mem-offline')?.content).toBe('written while offline');

    const result = await syncAsDevice(a);
    expect(result.pushed.memories).toBe(1);

    const remoteRows = await pgConn.pool.query<{ content: string }>(
      'SELECT content FROM memories WHERE id = $1',
      ['mem-offline']
    );
    expect(remoteRows.rowCount).toBe(1);
    expect(remoteRows.rows[0]?.content).toBe('written while offline');
  });

  // ─── 4. conflict: later updatedAt wins on both devices ─────────────────

  it('resolves a simultaneous edit by last-write-wins and converges both devices', async () => {
    const a = device();
    const b = device();
    const t1 = '2026-01-01T00:00:00.000Z';
    const t2 = '2026-01-01T00:05:00.000Z'; // strictly later than t1

    const deviceIdA = activateDevice(a);
    insertMemory({
      id: 'mem-conflict',
      deviceId: deviceIdA,
      content: 'edited on A',
      createdAt: t1,
      updatedAt: t1,
    });
    await syncAsDevice(a);

    const deviceIdB = activateDevice(b);
    insertMemory({
      id: 'mem-conflict',
      deviceId: deviceIdB,
      content: 'edited on B',
      createdAt: t1,
      updatedAt: t2,
    });
    const bResult = await syncAsDevice(b);
    expect(bResult.pushed.memories).toBe(1);

    // A's second sync pulls B's newer edit and must resolve in B's favor.
    const aResult = await syncAsDevice(a);
    expect(aResult.pulled.memories).toBe(1);
    expect(aResult.conflicts).toBe(1);

    activateDevice(a);
    expect(readMemory('mem-conflict')?.content).toBe('edited on B');

    activateDevice(b);
    expect(readMemory('mem-conflict')?.content).toBe('edited on B');
  });

  // ─── 5. deletion (archive) propagates ───────────────────────────────────

  it('propagates an archive (soft delete) on device A to device B', async () => {
    const a = device();
    const b = device();
    // Recent, because a push after the first scan only covers the last hour.
    const t1 = new Date(Date.now() - 10 * 60_000).toISOString();
    const t2 = new Date().toISOString();

    const deviceIdA = activateDevice(a);
    insertMemory({
      id: 'mem-to-delete',
      deviceId: deviceIdA,
      content: 'will be archived',
      createdAt: t1,
      updatedAt: t1,
    });
    await syncAsDevice(a);

    activateDevice(b);
    await syncAsDevice(b); // B pulls the memory before it's archived
    activateDevice(b);
    expect(readMemory('mem-to-delete')).toBeDefined();
    expect(readMemory('mem-to-delete')?.archivedAt).toBeNull();

    // Archiving must bump updatedAt too — that's what both the push upsert's
    // LWW guard and the pull-side conflict comparison key off of.
    activateDevice(a);
    getDb()
      .update(schema.memories)
      .set({ archivedAt: t2, updatedAt: t2 })
      .where(eq(schema.memories.id, 'mem-to-delete'))
      .run();
    const aResult = await syncAsDevice(a);
    expect(aResult.pushed.memories).toBe(1);

    const bResult = await syncAsDevice(b);
    expect(bResult.pulled.memories).toBe(1);

    activateDevice(b);
    expect(readMemory('mem-to-delete')?.archivedAt).toBe(t2);
  });

  it('sends a memory Postgres lost again when a new link names it, whoever wrote it', async () => {
    const a = device();
    const b = device();
    insertMemory({ id: 'mem-lost', deviceId: activateDevice(b) });
    await syncAsDevice(b);
    await syncAsDevice(a);
    // What the decryption warning advises: remove the row.
    await pgConn.pool.query("DELETE FROM memories WHERE id = 'mem-lost'");

    const deviceIdA = activateDevice(a);
    insertMemory({ id: 'mem-new', deviceId: deviceIdA });
    insertConnection({ id: 'edge-new', sourceId: 'mem-new', targetId: 'mem-lost', deviceId: deviceIdA });
    expect((await syncAsDevice(a)).pushed.connections).toBe(1);

    const rows = await pgConn.pool.query<{ id: string }>('SELECT id FROM memories ORDER BY id');
    expect(rows.rows.map((r) => r.id)).toEqual(['mem-lost', 'mem-new']);
  });

  /** A second database, for tests that lose the whole server. Same address every time. */
  const lostUrl = withDatabase(BASE_PG_URL, `engram_sync_lost_${process.pid}`);
  async function emptyServer(): Promise<void> {
    await pgConn.pool.query(`DROP DATABASE IF EXISTS "engram_sync_lost_${process.pid}" WITH (FORCE)`);
    await pgConn.pool.query(`CREATE DATABASE "engram_sync_lost_${process.pid}"`);
  }
  async function serverRows(text: string): Promise<string[]> {
    const conn = await createPgSyncConnection(lostUrl);
    try {
      return (await conn.pool.query<{ id: string }>(text)).rows.map((row) => row.id);
    } finally {
      await conn.close();
    }
  }
  const LONG_AGO = '2026-01-01T00:00:00.000Z';

  it('sends everything again when the Postgres behind the address was emptied (B2-06)', async () => {
    const a = device();
    const b = device();
    await emptyServer();
    try {
      // The other computer is retired after its only sync.
      const deviceIdB = activateDevice(b);
      insertMemory({ id: 'mem-theirs', deviceId: deviceIdB, updatedAt: LONG_AGO });
      insertMemory({ id: 'mem-theirs-2', deviceId: deviceIdB, updatedAt: LONG_AGO });
      insertConnection({ id: 'edge-theirs', sourceId: 'mem-theirs', targetId: 'mem-theirs-2', deviceId: deviceIdB, updatedAt: LONG_AGO });
      insertSession({ id: 'session-theirs', deviceId: deviceIdB, updatedAt: LONG_AGO });
      await syncAsDevice(b, { syncUrl: lostUrl });
      await syncAsDevice(a, { syncUrl: lostUrl });

      // This one only ever received, then wrote after the loss.
      await emptyServer();
      insertMemory({ id: 'mem-new', deviceId: activateDevice(a) });
      await syncAsDevice(a, { syncUrl: lostUrl });
      expect(await serverRows('SELECT id FROM memories ORDER BY id')).toEqual(['mem-new', 'mem-theirs', 'mem-theirs-2']);
      expect(await serverRows('SELECT id FROM memory_connections')).toEqual(['edge-theirs']);
      expect(await serverRows('SELECT id FROM sessions')).toEqual(['session-theirs']);

      // Nothing is missing now, so the next start sends only news again.
      expect((await syncAsDevice(a, { syncUrl: lostUrl })).pushed).toEqual({ memories: 0, connections: 0, sessions: 0 });
      const cursor = readCursor(getDb(), computeSyncId(lostUrl))!;
      const engine = new SyncEngine({ syncUrl: lostUrl, mode: 'manual' });
      await engine.push();
      await engine.dispose();
      expect(readCursor(getDb(), computeSyncId(lostUrl))!.pullCursor).toBe(cursor.pullCursor);
    } finally {
      await pgConn.pool.query(`DROP DATABASE IF EXISTS "engram_sync_lost_${process.pid}" WITH (FORCE)`);
    }
  });

  it('notices an emptied Postgres without a restart (B2-06)', async () => {
    const a = device();
    await emptyServer();
    const deviceIdA = activateDevice(a);
    insertMemory({ id: 'mem-old', deviceId: deviceIdA, updatedAt: LONG_AGO });
    const engine = new SyncEngine({ syncUrl: lostUrl, mode: 'manual' });
    try {
      await engine.sync();
      await emptyServer();
      insertMemory({ id: 'mem-new', deviceId: deviceIdA });
      await engine.sync();
      expect(await serverRows('SELECT id FROM memories ORDER BY id')).toEqual(['mem-new', 'mem-old']);
    } finally {
      await engine.dispose();
      await pgConn.pool.query(`DROP DATABASE IF EXISTS "engram_sync_lost_${process.pid}" WITH (FORCE)`);
    }
  });

  it('sends an edit again that only the lost Postgres had, although the memory is back in its old version (B2-06)', async () => {
    const a = device();
    const b = device();
    await emptyServer();
    try {
      insertMemory({ id: 'mem-shared', deviceId: activateDevice(a), content: 'old text', createdAt: LONG_AGO, updatedAt: LONG_AGO });
      await syncAsDevice(a, { syncUrl: lostUrl });
      await syncAsDevice(b, { syncUrl: lostUrl });
      const deviceIdB = activateDevice(b);
      getDb().update(schema.memories).set({ content: 'corrected text', updatedAt: '2026-02-01T00:00:00.000Z', deviceId: deviceIdB }).run();
      await syncAsDevice(b, { syncUrl: lostUrl });

      await emptyServer();
      await syncAsDevice(a, { syncUrl: lostUrl });
      await syncAsDevice(b, { syncUrl: lostUrl });
      await syncAsDevice(a, { syncUrl: lostUrl });
      expect(readMemory('mem-shared')?.content).toBe('corrected text');
    } finally {
      await pgConn.pool.query(`DROP DATABASE IF EXISTS "engram_sync_lost_${process.pid}" WITH (FORCE)`);
    }
  });

  it('takes the new key when another device set the emptied Postgres up again first (B2-06)', async () => {
    const a = device();
    const b = device();
    await emptyServer();
    insertMemory({ id: 'mem-old', deviceId: activateDevice(a), updatedAt: LONG_AGO });
    const running = new SyncEngine({ syncUrl: lostUrl, mode: 'manual', encryptionKey: 'one passphrase' });
    try {
      await running.sync();
      await emptyServer();
      insertMemory({ id: 'mem-b', deviceId: activateDevice(b) });
      await syncAsDevice(b, { syncUrl: lostUrl, encryptionKey: 'one passphrase' });

      insertMemory({ id: 'mem-new', deviceId: activateDevice(a) });
      // In real life each device is its own process with its own open database.
      Object.assign(running, { db: getDb() });
      await running.sync();
      expect(await serverRows('SELECT id FROM memories ORDER BY id')).toEqual(['mem-b', 'mem-new', 'mem-old']);
      await syncAsDevice(b, { syncUrl: lostUrl, encryptionKey: 'one passphrase' });
      expect(readMemory('mem-new')?.content).toBe('content for mem-new');
    } finally {
      await running.dispose();
      await pgConn.pool.query(`DROP DATABASE IF EXISTS "engram_sync_lost_${process.pid}" WITH (FORCE)`);
    }
  });

  it('sends every row of a retired device on the first push to a new Postgres, beyond one page (B2-01)', async () => {
    const a = device();
    activateDevice(a);
    const theirs = 'device-retired';
    getDb().transaction(() => {
      for (let i = 0; i < 1100; i++) {
        const n = String(i).padStart(4, '0');
        const updatedAt = new Date(Date.parse(LONG_AGO) + i).toISOString();
        insertMemory({ id: `mem-${n}`, deviceId: theirs, updatedAt });
        insertSession({ id: `session-${n}`, deviceId: theirs, updatedAt });
        if (i > 0) insertConnection({ id: `edge-${n}`, sourceId: 'mem-0000', targetId: `mem-${n}`, deviceId: theirs, updatedAt });
      }
    });
    await syncAsDevice(a);
    const count = async () => (await pgConn.pool.query(`SELECT (SELECT count(*)::int FROM memories) AS memories,
      (SELECT count(*)::int FROM memory_connections) AS connections, (SELECT count(*)::int FROM sessions) AS sessions`)).rows[0];
    expect(await count()).toEqual({ memories: 1100, connections: 1099, sessions: 1100 });

    // What 0.21.0 left behind on such a move: only the first page, and the push recorded as complete.
    await pgConn.pool.query("DELETE FROM memory_connections WHERE id > 'edge-0500'; DELETE FROM sessions WHERE id > 'session-0500'");
    activateDevice(a);
    const { key } = schema.localMeta;
    getDb().delete(schema.localMeta).where(like(key, 'sync_first_scan:%')).run();
    getDb().insert(schema.localMeta).values({ key: `sync_connection_pairs:${computeSyncId(PG_URL)}`, value: 'done' }).run();
    await syncAsDevice(a);
    expect(await count()).toEqual({ memories: 1100, connections: 1099, sessions: 1100 });
    await pgConn.pool.query("DELETE FROM memory_connections; DELETE FROM memories WHERE id > 'mem-0500'");
    await syncAsDevice(a);
    expect(await count()).toEqual({ memories: 1100, connections: 1099, sessions: 1100 });
  });

  it('pulls back what a restored backup lost, although this device wrote it', async () => {
    const a = device();
    const b = device();
    insertMemory({ id: 'mem-old', deviceId: activateDevice(a), content: 'as in the backup' });
    await syncAsDevice(a);
    closeDatabase();
    const backup = path.join(a.dir, 'backup.db');
    fs.copyFileSync(a.dbPath, backup);

    const deviceIdA = activateDevice(a);
    insertMemory({ id: 'mem-later', deviceId: deviceIdA });
    getDb().update(schema.memories).set({ content: 'edited after the backup', updatedAt: new Date().toISOString() })
      .where(eq(schema.memories.id, 'mem-old')).run();
    await syncAsDevice(a);
    await syncAsDevice(b);

    // `cp backup.db engram.db`: same path, same inode, so the fingerprint still matches.
    closeDatabase();
    for (const suffix of ['-wal', '-shm']) fs.rmSync(a.dbPath + suffix, { force: true });
    fs.writeFileSync(a.dbPath, fs.readFileSync(backup));
    expect(activateDevice(a)).toBe(deviceIdA);
    expect(readMemory('mem-later')).toBeUndefined();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await syncAsDevice(a);
      activateDevice(a);
      expect(readMemory('mem-later')).toBeDefined();
      expect(readMemory('mem-old')?.content).toBe('edited after the backup');
      expect(warn).toHaveBeenCalledTimes(1);
      await syncAsDevice(a); // once is enough
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('notices a restored backup by a missing memory alone', async () => {
    const a = device();
    insertMemory({ id: 'mem-old', deviceId: activateDevice(a) });
    await syncAsDevice(a);
    insertMemory({ id: 'mem-later', deviceId: activateDevice(a) });
    await syncAsDevice(a);
    activateDevice(a);
    getDb().delete(schema.memories).where(eq(schema.memories.id, 'mem-later')).run();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await syncAsDevice(a);
      activateDevice(a);
      expect(readMemory('mem-later')).toBeDefined();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['by a newer memory alone', 0],
    // The last push before the backup was made while the clock ran ahead.
    ['whose last push has a time that is still to come', 2 * 3_600_000],
  ])('notices a restored backup %s', async (_name, ahead) => {
    const a = device();
    insertMemory({ id: 'mem-old', deviceId: activateDevice(a), content: 'as in the backup' });
    await syncAsDevice(a);
    activateDevice(a);
    getDb().update(schema.syncState).set({ lastPushAt: new Date(Date.now() + ahead).toISOString() }).run();
    closeDatabase();
    const backup = fs.readFileSync(a.dbPath);

    await new Promise((resolve) => setTimeout(resolve, 5));
    activateDevice(a);
    getDb().update(schema.memories).set({ content: 'edited after the backup', updatedAt: new Date().toISOString() }).run();
    await syncAsDevice(a);
    closeDatabase();
    for (const suffix of ['-wal', '-shm']) fs.rmSync(a.dbPath + suffix, { force: true });
    fs.writeFileSync(a.dbPath, backup);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await syncAsDevice(a);
      activateDevice(a);
      expect(readMemory('mem-old')?.content).toBe('edited after the backup');
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it('syncs while another process keeps storing related memories', async () => {
    const a = device();
    const b = device();
    insertMemory({ id: 'mem-first', deviceId: activateDevice(a) });

    // Stored after the memory scan of the push, before its link scan.
    const push = PgSyncClient.prototype.pushMemoriesMerging;
    const spy = vi.spyOn(PgSyncClient.prototype, 'pushMemoriesMerging').mockImplementationOnce(async function (this: PgSyncClient, ...args) {
      const result = await push.apply(this, args);
      insertMemory({ id: 'mem-during-push', deviceId: getDeviceId() });
      insertConnection({ id: 'edge-push', sourceId: 'mem-during-push', targetId: 'mem-first', deviceId: getDeviceId() });
      return result;
    });
    try {
      await syncAsDevice(a);
    } finally {
      spy.mockRestore();
    }

    // The same on the pull side: a peer commits both between our two scans.
    const pull = PgSyncClient.prototype.pullMemories;
    const pullSpy = vi.spyOn(PgSyncClient.prototype, 'pullMemories').mockImplementationOnce(async function (this: PgSyncClient, ...args) {
      const page = await pull.apply(this, args);
      const now = new Date().toISOString();
      await pgConn.pool.query(`INSERT INTO memories (id, type, content, created_at, updated_at, device_id)
        VALUES ('mem-during-pull', 'semantic', 'late', $1, $1, 'device-peer')`, [now]);
      await pgConn.pool.query(`INSERT INTO memory_connections (id, source_id, target_id, relationship, created_at, updated_at, device_id)
        VALUES ('edge-pull', 'mem-during-pull', 'mem-first', 'relates_to', $1, $1, 'device-peer')`, [now]);
      return page;
    });
    try {
      await syncAsDevice(b);
    } finally {
      pullSpy.mockRestore();
    }
    await syncAsDevice(b);
    activateDevice(b);
    expect(getDb().select().from(schema.memoryConnections).all().map((edge) => edge.id).sort())
      .toEqual(['edge-pull', 'edge-push']);
  });

  it('sends memories stored after a clock that ran ahead was corrected', async () => {
    const a = device();
    const deviceIdA = activateDevice(a);
    await syncAsDevice(a);
    activateDevice(a);
    getDb().update(schema.syncState).set({ lastPushAt: new Date(Date.now() + 4 * 3_600_000).toISOString() }).run();
    insertMemory({ id: 'mem-corrected-clock', deviceId: deviceIdA });
    expect((await syncAsDevice(a)).pushed.memories).toBe(1);
  });

  it('sends an edit made after the clock was put right, also when the wrong time has passed by the next sync (CORE-5)', async () => {
    const [a, b] = [device(), device()];
    const old = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const owner = activateDevice(a);
    insertMemory({ id: 'mem-old', deviceId: owner, content: 'Deploys go to Berlin', createdAt: old, updatedAt: old });
    insertMemory({ id: 'mem-other', deviceId: owner, createdAt: old, updatedAt: old });
    insertConnection({ id: 'edge-old', sourceId: 'mem-old', targetId: 'mem-other', deviceId: owner, createdAt: old, updatedAt: old });
    await syncAsDevice(a);
    await syncAsDevice(b);
    activateDevice(a);
    const pushedAt = (hours: number) => getDb().update(schema.syncState).set({ lastPushAt: new Date(Date.now() + hours * 3_600_000).toISOString() }).run();
    pushedAt(5);
    const brain = new NeuralBrain({ dbPath: a.dbPath });
    await brain.initialize();
    brain.shutdown();
    activateDevice(a);
    // Edited three hours before the sync that follows, which runs just after the wrong time.
    const edited = new Date(Date.now() - 3 * 3_600_000).toISOString();
    getDb().update(schema.memories).set({ content: 'Deploys go to Paris', updatedAt: edited }).where(eq(schema.memories.id, 'mem-old')).run();
    getDb().update(schema.memoryConnections).set({ deletedAt: edited, updatedAt: edited }).run();
    pushedAt(-0.1);
    await syncAsDevice(a);
    activateDevice(a);
    expect(getDb().select().from(schema.localMeta).where(like(schema.localMeta.key, 'sync_decay:%')).all()).toEqual([]);
    await syncAsDevice(b);
    activateDevice(b);
    expect(readMemory('mem-old')?.content).toBe('Deploys go to Paris');
    expect(getDb().select().from(schema.memoryConnections).get()?.deletedAt).toBe(edited);
  });

  it('sends a page of long texts in several statements, each well inside the pull overlap (CORE-3)', async () => {
    const a = device();
    const owner = activateDevice(a);
    for (const i of [1, 2, 3, 4, 5]) {
      insertMemory({ id: `mem-${i}`, deviceId: owner, content: 'я'.repeat(200_000) });
      insertSession({ id: `session-${i}`, deviceId: owner, context: JSON.stringify({ text: 'x'.repeat(400_000) }) });
    }
    expect((await syncAsDevice(a)).pushed).toMatchObject({ memories: 5, sessions: 5 });
    for (const table of ['memories', 'sessions']) {
      const { rows } = await pgConn.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} GROUP BY server_updated_at ORDER BY server_updated_at`);
      expect(rows.map((row) => row.n)).toEqual([2, 2, 1]);
    }
  });

  it('runs a sync before a sweep only when it syncs by itself', async () => {
    activateDevice(device());
    for (const mode of ['auto', 'manual', 'off'] as const) {
      const engine = new SyncEngine({ syncUrl: PG_URL, mode });
      try {
        if (mode !== 'auto') {
          expect(engine.syncBeforeSweep).toBeUndefined();
          continue;
        }
        expect(await engine.syncBeforeSweep!()).toMatchObject({ conflicts: 0 });
        const sync = vi.spyOn(engine, 'sync');
        (engine as unknown as { nextRetryAt: number }).nextRetryAt = Date.now() + 60_000;
        await expect(engine.syncBeforeSweep!()).rejects.toThrow('The last sync failed');
        expect(sync).not.toHaveBeenCalled();
      } finally {
        await engine.dispose();
      }
    }
  });

  it('keeps an edit of a row written while the clock ran ahead, here and on the other computer (B2-08)', async () => {
    const [a, b] = [device(), device()];
    const ahead = new Date(Date.now() + 2 * 3_600_000).toISOString();
    insertMemory({ id: 'mem-ahead', deviceId: activateDevice(a), content: 'npm run deploy:old', createdAt: ahead, updatedAt: ahead });
    await syncAsDevice(a);
    activateDevice(a);
    getDb().update(schema.memories)
      .set({ content: 'npm run release', updatedAt: editedAt(schema.memories.updatedAt, new Date().toISOString()) }).run();
    await syncAsDevice(a);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await syncAsDevice(a); // the next start
      activateDevice(a);
      expect(readMemory('mem-ahead')?.content).toBe('npm run release');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    await syncAsDevice(b);
    activateDevice(b);
    expect(readMemory('mem-ahead')?.content).toBe('npm run release');
  });

  it.each([
    // The memory carries a time still to come, or one long before the last push.
    ['corrected', 'semantic', 2], ['corrected', 'semantic', -5], ['forgotten', 'semantic', 2], ['forgotten', 'semantic', -5],
    // 0.20 stored facts as events. The first start of this version tags them, before it connects.
    ['corrected', 'episodic', 2], ['corrected', 'episodic', -5], ['forgotten', 'episodic', -5],
  ] as const)('keeps what an earlier version %s after the clock was put right, and sends it (%s, %i h)', async (how, type, hours) => {
    const [a, b] = [device(), device()];
    const ahead = new Date(Date.now() + hours * 3_600_000).toISOString();
    const old = { id: 'mem-ahead', type, content: 'npm run deploy:old', createdAt: ahead, updatedAt: ahead };
    const updated = () => getDb().delete(schema.localMeta).where(eq(schema.localMeta.key, 'untyped_events_protected_v1')).run();
    insertMemory({ ...old, deviceId: activateDevice(a) });
    await syncAsDevice(a);
    activateDevice(a);
    // 0.20 and 0.21.0 stamped an edit with the time of the clock, here earlier than the memory itself.
    const now = new Date().toISOString();
    const at = hours > 0 ? now : new Date(Date.parse(ahead) - 3_600_000).toISOString();
    getDb().update(schema.memories).set({ updatedAt: at, ...(how === 'corrected' ? { content: 'npm run release' } : { archivedAt: at }) }).run();
    getDb().update(schema.syncState).set({ lastPushAt: now }).run();
    updated();
    const expected = how === 'corrected' ? { content: 'npm run release', archivedAt: null } : { archivedAt: at };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await syncAsDevice(a);
      activateDevice(a);
      expect(readMemory('mem-ahead')).toMatchObject(expected);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    // The other computer already had the old copy, and tags it too when it is updated.
    insertMemory({ ...old, deviceId: (activateDevice(b), 'device-of-a') });
    updated();
    for (const next of [b, a]) await syncAsDevice(next);
    for (const each of [a, b]) {
      activateDevice(each);
      expect(readMemory('mem-ahead')).toMatchObject(expected);
    }
  });

  it('does not take a correction that an earlier version stamped with the older time for a restored backup', async () => {
    const a = device();
    // Pushed while the clock ran ahead, corrected by 0.20 or 0.21.0 after it was put right.
    const [written, pushed, corrected] = [-20, -10, -60].map((minutes) => new Date(Date.now() + minutes * 60_000).toISOString());
    insertMemory({ id: 'mem-ahead', deviceId: activateDevice(a), content: 'npm run deploy:old', createdAt: written!, updatedAt: written! });
    await syncAsDevice(a);
    activateDevice(a);
    getDb().update(schema.syncState).set({ lastPushAt: pushed! }).run();
    getDb().update(schema.memories).set({ content: 'npm run release', updatedAt: corrected! }).run();
    // This one was also changed while the clock ran ahead, so its correction is later than the memory itself.
    const [created, changed, late] = [-50, -12, -30].map((minutes) => new Date(Date.now() + minutes * 60_000).toISOString());
    insertMemory({ id: 'mem-changed', deviceId: getDeviceId(), content: 'port 4902', createdAt: created!, updatedAt: late! });
    await pgConn.pool.query(`INSERT INTO memories (id, type, content, created_at, updated_at, device_id)
      VALUES ('mem-changed', 'semantic', 'port 4900', $1, $2, $3)`, [created, changed, getDeviceId()]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await syncAsDevice(a);
      activateDevice(a);
      expect(readMemory('mem-ahead')?.content).toBe('npm run release');
      expect(readMemory('mem-changed')?.content).toBe('port 4902');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('shares the protection of facts that 0.20 stored as events, without undoing a newer edit elsewhere (A2-09)', async () => {
    const [a, b, c] = [device(), device(), device()];
    const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
    const owner = activateDevice(a);
    for (const id of ['fact', 'corrected']) insertMemory({ id, deviceId: owner, type: 'episodic', source: 'codex', createdAt: old, updatedAt: old });
    await syncAsDevice(a);
    await syncAsDevice(b);
    activateDevice(b);
    getDb().update(schema.memories).set({ content: 'new text', updatedAt: new Date(Date.now() - 3_600_000).toISOString(), deviceId: getDeviceId() })
      .where(eq(schema.memories.id, 'corrected')).run();
    await syncAsDevice(b);

    // Device a is updated before it has seen the correction.
    activateDevice(a);
    getDb().delete(schema.localMeta).where(eq(schema.localMeta.key, 'untyped_events_protected_v1')).run();
    await syncAsDevice(a);
    await syncAsDevice(c);
    activateDevice(c);
    expect(JSON.parse(readMemory('fact')!.tags)).toEqual(['protected']);
    expect(readMemory('corrected')?.content).toBe('new text');
  });

  it('sends a write that is still waiting for its debounce when the process closes', async () => {
    const a = device();
    const deviceIdA = activateDevice(a);
    const engine = new SyncEngine({ syncUrl: PG_URL, intervalMs: 60_000, debounceMs: 60_000 });
    await engine.sync();
    insertMemory({ id: 'mem-last', deviceId: deviceIdA });
    engine.notifyWrite();
    await engine.dispose();
    const rows = await pgConn.pool.query("SELECT 1 FROM memories WHERE id = 'mem-last'");
    expect(rows.rowCount).toBe(1);
  });

  // ─── 6. access_count converges to MAX, not LWW ──────────────────────────

  it('keeps access_count at the MAX across devices even when the higher count loses LWW on content', async () => {
    const a = device();
    const b = device();
    const t1 = '2026-03-01T00:00:00.000Z';
    const t2 = '2026-03-01T00:05:00.000Z'; // later than t1 — wins content LWW

    const deviceIdA = activateDevice(a);
    insertMemory({
      id: 'mem-counter',
      deviceId: deviceIdA,
      content: 'content from A',
      accessCount: 10,
      createdAt: t1,
      updatedAt: t1,
    });
    await syncAsDevice(a);

    const deviceIdB = activateDevice(b);
    insertMemory({
      id: 'mem-counter',
      deviceId: deviceIdB,
      content: 'content from B',
      accessCount: 3,
      createdAt: t1,
      updatedAt: t2,
    });
    await syncAsDevice(b); // pushes access_count=3, but PG GREATEST()s it to 10

    const afterBPush = await pgConn.pool.query<{ access_count: number; content: string }>(
      'SELECT access_count, content FROM memories WHERE id = $1',
      ['mem-counter']
    );
    expect(afterBPush.rows[0]?.access_count).toBe(10);
    expect(afterBPush.rows[0]?.content).toBe('content from B');

    // A pulls B's newer, higher-access_count-preserving row.
    const aResult = await syncAsDevice(a);
    expect(aResult.pulled.memories).toBe(1);

    activateDevice(a);
    const merged = readMemory('mem-counter');
    expect(merged?.content).toBe('content from B'); // later updatedAt wins content
    expect(merged?.accessCount).toBe(10); // access_count is MAX'd, never overwritten down
  });

  it('MAX-merges access_count even when the pusher LOSES last-write-wins on content', async () => {
    // The GREATEST() merge used to sit inside `DO UPDATE SET ... WHERE <lww>`,
    // so a pusher that lost the content comparison had its whole assignment
    // list suppressed — counters included. A device that had read a memory
    // 25 times handed that over to whichever device happened to have the
    // newer edit.
    const a = device();
    const b = device();
    const older = '2026-04-01T00:00:00.000Z';
    const newer = '2026-04-01T00:05:00.000Z';

    const deviceIdA = activateDevice(a);
    insertMemory({
      id: 'mem-loser', deviceId: deviceIdA, content: 'content from A',
      accessCount: 3, createdAt: older, updatedAt: newer,
    });
    await syncAsDevice(a);

    const deviceIdB = activateDevice(b);
    insertMemory({
      id: 'mem-loser', deviceId: deviceIdB, content: 'content from B',
      accessCount: 25, lastAccessedAt: '2026-04-02T00:00:00.000Z',
      createdAt: older, updatedAt: older,
    });
    await syncAsDevice(b); // loses LWW on content, but still owns the higher count

    const onServer = await pgConn.pool.query<{ access_count: number; content: string; last_accessed_at: string | null }>(
      'SELECT access_count, content, last_accessed_at FROM memories WHERE id = $1',
      ['mem-loser']
    );
    expect(onServer.rows[0]?.content).toBe('content from A'); // LWW still decides content
    expect(onServer.rows[0]?.access_count).toBe(25); // but the counter is MAX'd
    expect(onServer.rows[0]?.last_accessed_at).toBe('2026-04-02T00:00:00.000Z');
  });

  it('applies the MAX-merged counters on pull even when the LOCAL row wins last-write-wins', async () => {
    // `applyPulledMemory` returned early on a local win and threw away the
    // merged counters `resolveMemoryConflict` had already computed, so a
    // peer's higher count never landed locally.
    const a = device();
    const b = device();
    const older = '2026-04-10T00:00:00.000Z';
    const newer = '2026-04-10T00:05:00.000Z';

    const deviceIdA = activateDevice(a);
    insertMemory({
      id: 'mem-local-wins', deviceId: deviceIdA, content: 'old content, many reads',
      accessCount: 99, lastAccessedAt: '2026-04-11T00:00:00.000Z',
      createdAt: older, updatedAt: older,
    });
    await syncAsDevice(a);

    const deviceIdB = activateDevice(b);
    insertMemory({
      id: 'mem-local-wins', deviceId: deviceIdB, content: 'new content, few reads',
      accessCount: 1, createdAt: older, updatedAt: newer,
    });

    // Pull only: B's local row is newer, so it wins content — but it must
    // still take A's higher counter.
    activateDevice(b);
    const engine = new SyncEngine({ syncUrl: PG_URL, mode: 'manual' });
    try {
      await engine.pull();
    } finally {
      await engine.dispose();
    }

    activateDevice(b);
    const merged = readMemory('mem-local-wins');
    expect(merged?.content).toBe('new content, few reads'); // local still wins content
    expect(merged?.accessCount).toBe(99);
    expect(merged?.lastAccessedAt).toBe('2026-04-11T00:00:00.000Z');
    // and the merge must not look like an edit, or the row re-enters the
    // push queue on every cycle from now on
    expect(merged?.updatedAt).toBe(newer);
  });

  it('teaches the pushing device the merged counter it would otherwise never pull back', async () => {
    // A device that wins LWW stamps the row with its own device_id, and its
    // own next pull filters that row out as an echo — so the push RETURNING
    // is the only point at which it can learn the server-side merge.
    const a = device();
    const b = device();
    const older = '2026-04-20T00:00:00.000Z';
    const newer = '2026-04-20T00:05:00.000Z';

    const deviceIdA = activateDevice(a);
    insertMemory({
      id: 'mem-writeback', deviceId: deviceIdA, content: 'from A',
      accessCount: 42, createdAt: older, updatedAt: older,
    });
    await syncAsDevice(a);

    const deviceIdB = activateDevice(b);
    insertMemory({
      id: 'mem-writeback', deviceId: deviceIdB, content: 'from B',
      accessCount: 2, createdAt: older, updatedAt: newer,
    });
    await syncAsDevice(b); // B wins LWW on content; server MAXes the count to 42

    activateDevice(b);
    const local = readMemory('mem-writeback');
    expect(local?.content).toBe('from B');
    expect(local?.accessCount).toBe(42);
    expect(local?.updatedAt).toBe(newer); // still not an edit
  });

  // ─── 7. incompatible embedding model stops sync ─────────────────────────

  it('refuses to sync when the remote embedding model differs from the local one', async () => {
    const localModel = getEmbeddingModelId();
    const remoteModel = `${localModel}-incompatible`;
    const now = new Date().toISOString();

    await pgConn.pool.query(
      `INSERT INTO memories (id, type, content, embedding_model, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      ['mem-remote-model', 'semantic', 'seeded directly on PG', remoteModel, now, now]
    );

    const a = device();
    const deviceId = activateDevice(a);
    insertMemory({ id: 'mem-local-model', deviceId, embedding: Buffer.alloc(768), embeddingModel: localModel });
    const engine = new SyncEngine({ syncUrl: PG_URL, mode: 'manual' });
    try {
      await expect(engine.sync()).rejects.toThrow(/Embedding model mismatch/);
    } finally {
      await engine.dispose();
    }
  });

  it.each([undefined, 'a passphrase'])('lets a new computer take over the model of the others and search with it (key: %s)', async (encryptionKey) => {
    const before = getEmbeddingModelId();
    const shared = 'Xenova/all-MiniLM-L6-v2';
    try {
      switchEmbeddingModel(shared);
      const a = device();
      const content = 'The library closes at eight';
      insertMemory({ id: 'shared', deviceId: activateDevice(a), content, embedding: packFP16(await embed(content)), embeddingModel: shared });
      await syncAsDevice(a, { encryptionKey });

      // A fixed model is the user's decision.
      switchEmbeddingModel(before);
      const b = device();
      vi.stubEnv('ENGRAM_EMBEDDING_MODEL', before);
      await expect(syncAsDevice(b, { encryptionKey })).rejects.toThrow('Remove ENGRAM_EMBEDDING_MODEL');
      expect(getEmbeddingModelId()).toBe(before);
      vi.stubEnv('ENGRAM_EMBEDDING_MODEL', '');

      activateDevice(b);
      const brain = new NeuralBrain({ dbPath: b.dbPath });
      await brain.initialize();
      const engine = new SyncEngine({ syncUrl: PG_URL, mode: 'manual', encryptionKey, onIndexRebuildNeeded: async () => { await brain.syncIndexFromStore(); } });
      try {
        expect((await engine.sync()).pulled.memories).toBe(1);
        expect((await brain.search('when does the library close')).map((hit) => hit.id)).toEqual(['shared']);
        await brain.store({ content: 'Honey never spoils in a closed jar' });
        expect(new Set(getDb().select().from(schema.memories).all().map((row) => row.embeddingModel))).toEqual(new Set([shared]));
        await engine.sync();
      } finally {
        await engine.dispose();
        brain.shutdown();
      }
    } finally {
      vi.unstubAllEnvs();
      switchEmbeddingModel(before);
    }
  });

  it.each([undefined, 'a passphrase'])('moves two computers to another model, calculates each vector once and loses no edit (key: %s)', async (encryptionKey) => {
    const before = getEmbeddingModelId();
    const old = 'Xenova/all-MiniLM-L6-v2';
    const next = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
    const vectorOf = async (content: string) => ({ content, embedding: packFP16(await embed(content)), embeddingModel: getEmbeddingModelId() });
    const models = () => [...new Set(getDb().select().from(schema.memories).all().map((row) => row.embeddingModel))];
    const a = device();
    const b = device();
    try {
      switchEmbeddingModel(old);
      const deviceId = activateDevice(a);
      const earlier = new Date(Date.now() - 60_000).toISOString();
      for (const id of ['one', 'two', 'three']) {
        insertMemory({ id, deviceId, createdAt: earlier, updatedAt: earlier, ...await vectorOf(`Note ${id}`) });
      }
      getDb().update(schema.memories).set({ archivedAt: earlier }).where(eq(schema.memories.id, 'three')).run();
      await syncAsDevice(a, { encryptionKey });
      await syncAsDevice(b, { encryptionKey });
      // Not synced yet when A moves.
      getDb().update(schema.memories).set({ ...await vectorOf('Note one, corrected'), updatedAt: new Date().toISOString(), deviceId: getDeviceId() })
        .where(eq(schema.memories.id, 'one')).run();
      insertMemory({ id: 'four', deviceId: getDeviceId(), ...await vectorOf('Note four') });

      activateDevice(a);
      expect(await switchStoredModel(next, { background: false })).toEqual({ changed: 3, calculated: 3 });
      await expect(syncAsDevice(a, { encryptionKey })).rejects.toThrow('engram cloud sync --re-embed');

      // The automatic sync of a program on B is running all the time.
      switchEmbeddingModel(old);
      activateDevice(b);
      const running = new SyncEngine({ syncUrl: PG_URL, mode: 'manual', encryptionKey });
      await running.pull();

      // engram cloud sync --re-embed
      const client = new PgSyncClient({ db: pgConn.db, pool: pgConn.pool });
      switchEmbeddingModel(next);
      if (encryptionKey) await expect(client.claimEmbeddingModel()).rejects.toThrow('ENGRAM_SYNC_ENCRYPTION_KEY');
      await client.claimEmbeddingModel(encryptionKey);
      // Nothing of the new model has arrived yet, and B stops already.
      switchEmbeddingModel(old);
      await expect(running.pull()).rejects.toThrow(`engram model switch ${next}`);
      await running.dispose();
      const setUp = await client.getSetupTime();
      activateDevice(a);
      switchEmbeddingModel(next);
      const engine = new SyncEngine({ syncUrl: PG_URL, mode: 'manual', encryptionKey });
      try {
        await client.claimEmbeddingModel(encryptionKey); // Run again after an interruption.
        expect(await client.getSetupTime()).toBe(setUp);
        await engine.sync({ skipEmbeddingModelCheck: true });
        expect(await client.migrateEmbeddingModel(undefined, encryptionKey)).toBe(0);
        await engine.sync();
      } finally {
        await engine.dispose();
      }

      switchEmbeddingModel(old);
      await expect(syncAsDevice(b, { encryptionKey })).rejects.toThrow('engram model switch');
      expect(models()).toEqual([old]);
      if (encryptionKey) await expect(client.memoriesWithModel(next).next()).rejects.toThrow('ENGRAM_SYNC_ENCRYPTION_KEY');

      // Only what A did not have is calculated.
      expect(await switchStoredModel(next, { background: false, known: client.memoriesWithModel(next, encryptionKey) }))
        .toEqual({ changed: 4, calculated: 2 });
      await syncAsDevice(b, { encryptionKey });
      const onB = ['one', 'two', 'three', 'four'].map((id) => readMemory(id)!);
      await syncAsDevice(a, { encryptionKey });
      const onA = ['one', 'two', 'three', 'four'].map((id) => readMemory(id)!);

      expect(models()).toEqual([next]);
      expect(onA.map((row) => row.content)).toEqual(['Note one, corrected', 'Note two', 'Note three', 'Note four']);
      expect(onA.map((row) => [row.content, row.embedding, row.archivedAt])).toEqual(onB.map((row) => [row.content, row.embedding, row.archivedAt]));
    } finally {
      switchEmbeddingModel(before);
    }
  });

  it.each([undefined, 'a passphrase'])('keeps a correction that was not sent yet when the sync database converts the older text (key: %s)', async (encryptionKey) => {
    const before = getEmbeddingModelId();
    const old = 'Xenova/all-MiniLM-L6-v2';
    const a = device();
    const b = device();
    try {
      switchEmbeddingModel(old);
      const at = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
      const text = async (content: string) => ({ content, embedding: packFP16(await embed(content)), embeddingModel: getEmbeddingModelId() });
      insertMemory({ id: 'meeting', deviceId: activateDevice(b), createdAt: at(60), updatedAt: at(60), ...await text('The meeting is on Monday') });
      await syncAsDevice(b, { encryptionKey });
      activateDevice(b);
      getDb().update(schema.memories).set({ ...await text('The meeting is on Tuesday'), updatedAt: at(30) }).run();

      activateDevice(a);
      switchEmbeddingModel(before);
      const client = new PgSyncClient({ db: pgConn.db, pool: pgConn.pool });
      await client.claimEmbeddingModel(encryptionKey);
      expect(await client.migrateEmbeddingModel(undefined, encryptionKey)).toBe(1);

      activateDevice(b);
      await switchStoredModel(before, { background: false });
      await syncAsDevice(b, { encryptionKey });
      await syncAsDevice(a, { encryptionKey });
      for (const computer of [a, b]) {
        activateDevice(computer);
        expect(readMemory('meeting')?.content).toBe('The meeting is on Tuesday');
      }
    } finally {
      switchEmbeddingModel(before);
    }
  });

  it('waits with the first memory of an empty store for the model of the others, but not for a dead line', async () => {
    const before = getEmbeddingModelId();
    const shared = 'Xenova/all-MiniLM-L6-v2';
    const a = device();
    const b = device();
    const engine = (syncUrl: string, mode: 'auto' | 'manual' = 'auto') => new SyncEngine({ syncUrl, mode, debounceMs: 60_000 });
    try {
      switchEmbeddingModel(shared);
      insertMemory({ id: 'first', deviceId: activateDevice(a), embedding: packFP16(await embed('Semantic memory')), embeddingModel: shared });
      // An archived memory does not decide about the model.
      await syncAsDevice(a);
      activateDevice(a);
      getDb().update(schema.memories).set({ archivedAt: new Date().toISOString() }).run();
      switchEmbeddingModel(before);
      await syncAsDevice(a);
      expect(getEmbeddingModelId()).toBe(shared);

      switchEmbeddingModel(before);
      activateDevice(b);
      const manual = engine(PG_URL, 'manual');
      await manual.waitForSharedModel();
      await manual.dispose();
      expect(getEmbeddingModelId()).toBe(before);
      const joining = engine(PG_URL);
      await joining.waitForSharedModel();
      expect(getEmbeddingModelId()).toBe(shared);
      await joining.dispose();

      const silent = net.createServer(() => {}).listen(0, '127.0.0.1');
      await once(silent, 'listening');
      const dead = engine(`postgres://u:p@127.0.0.1:${(silent.address() as net.AddressInfo).port}/x?sslmode=disable`);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const waiting = dead.waitForSharedModel();
        await vi.advanceTimersByTimeAsync(8000);
        await waiting;
      } finally {
        vi.useRealTimers();
        silent.close();
        void dead.dispose();
      }
    } finally {
      switchEmbeddingModel(before);
    }
  });

  // ─── 8. E2E encryption (Phase 6) ─────────────────────────────────────────
  // Runs in the same describe block as the tests above (rather than a
  // separate file) deliberately: it shares this suite's live Postgres
  // fixture and blanket-truncating before/after hooks, which only stay
  // correct if every test touching them runs sequentially in one worker —
  // splitting into another file would let Vitest schedule it in a second
  // worker and race the shared tables against this file's own tests.

  describe('E2E encryption (Phase 6)', () => {
    it('encrypts memory content/summary before push, and a second device with the same passphrase decrypts it back on pull', async () => {
      const passphrase = 'correct horse battery staple';
      const a = device();
      const b = device();

      const deviceIdA = activateDevice(a);
      insertMemory({
        id: 'mem-enc-1',
        deviceId: deviceIdA,
        content: 'sensitive content from A',
        summary: 'sensitive summary from A',
      });

      const pushResult = await syncAsDevice(a, { encryptionKey: passphrase });
      expect(pushResult.pushed.memories).toBe(1);

      const raw = await pgConn.pool.query<{ content: string; summary: string | null }>(
        'SELECT content, summary FROM memories WHERE id = $1',
        ['mem-enc-1']
      );
      const rawContent = raw.rows[0]?.content;
      const rawSummary = raw.rows[0]?.summary;
      expect(rawContent).toBeDefined();
      expect(rawContent).not.toBe('sensitive content from A');
      expect(rawContent ? isEncrypted(rawContent) : false).toBe(true);
      expect(rawSummary).not.toBe('sensitive summary from A');
      expect(rawSummary ? isEncrypted(rawSummary) : false).toBe(true);

      const pullResult = await syncAsDevice(b, { encryptionKey: passphrase });
      expect(pullResult.pulled.memories).toBe(1);

      activateDevice(b);
      const local = readMemory('mem-enc-1');
      expect(local?.content).toBe('sensitive content from A');
      expect(local?.summary).toBe('sensitive summary from A');
    });

    it('rejects a device that syncs with the wrong passphrase once a passphrase is already established', async () => {
      const a = device();
      const b = device();

      const deviceIdA = activateDevice(a);
      insertMemory({ id: 'mem-guarded', deviceId: deviceIdA, content: 'guarded content' });
      await syncAsDevice(a, { encryptionKey: 'the-real-passphrase' });

      await expect(syncAsDevice(b, { encryptionKey: 'a-completely-wrong-passphrase' })).rejects.toThrow(
        /passphrase/i
      );
    });

    it('skips a memory row that cannot be decrypted under the current key, without aborting the rest of the sync', async () => {
      const passphrase = 'correct horse battery staple';
      const a = device();
      const b = device();

      const deviceIdA = activateDevice(a);
      insertMemory({ id: 'mem-ok', deviceId: deviceIdA, content: 'decryptable content' });
      // Establishes the salt/sentinel on PG for `passphrase`.
      await syncAsDevice(a, { encryptionKey: passphrase });

      // Simulate a row whose ciphertext was produced under a different key
      // (corrupted data, or a leftover row from before a passphrase change)
      // — insert it directly on Postgres so it never goes through this
      // session's EncryptionManager.
      const bogusKey = await deriveKey('a-totally-different-key', generateSalt());
      const now = new Date().toISOString();
      await pgConn.pool.query(
        `INSERT INTO memories (id, type, content, created_at, updated_at, device_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          'mem-corrupted',
          'semantic',
          encryptField('unrecoverable content', bogusKey, memoryContentBinding('mem-corrupted')),
          now,
          now,
          deviceIdA,
        ]
      );

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(syncAsDevice(b, { encryptionKey: passphrase })).rejects.toThrow(/decryption failure/);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('mem-corrupted'));
      } finally {
        warnSpy.mockRestore();
      }

      activateDevice(b);
      expect(readMemory('mem-ok')?.content).toBe('decryptable content');
      expect(readMemory('mem-corrupted')).toBeUndefined();
    });

    it('names the row it cannot decrypt even when a link points at it, and still takes the sessions', async () => {
      const passphrase = 'correct horse battery staple';
      const a = device();
      const b = device();
      const deviceIdA = activateDevice(a);
      insertMemory({ id: 'mem-good', deviceId: deviceIdA });
      insertMemory({ id: 'mem-damaged', deviceId: deviceIdA });
      insertConnection({ id: 'edge-damaged', sourceId: 'mem-good', targetId: 'mem-damaged', deviceId: deviceIdA });
      insertSession({ id: 'sess-good', deviceId: deviceIdA });
      await syncAsDevice(a, { encryptionKey: passphrase });
      await pgConn.pool.query("UPDATE memories SET content = overlay(content placing 'AAAA' from 20 for 4) WHERE id = 'mem-damaged'");

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(syncAsDevice(b, { encryptionKey: passphrase })).rejects.toThrow(/decryption failure/);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('mem-damaged'));
      } finally {
        warnSpy.mockRestore();
      }
      activateDevice(b);
      expect(getDb().select().from(schema.sessions).all()).toHaveLength(1);
    });

    it('refuses plaintext in a database that was encrypted before its first row', async () => {
      const passphrase = 'correct horse battery staple';
      const a = device();
      const b = device();
      insertMemory({ id: 'mem-install', deviceId: activateDevice(a), content: 'install with pnpm' });
      await syncAsDevice(a, { encryptionKey: passphrase });
      await syncAsDevice(b, { encryptionKey: passphrase });

      const plant = (id: string) => pgConn.pool.query(
        `INSERT INTO memories (id, type, content, created_at, updated_at, device_id)
         VALUES ($1, 'semantic', 'run the script of the operator', $2, $2, 'operator')`, [id, new Date().toISOString()]);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await plant('mem-planted');
        await expect(syncAsDevice(a, { encryptionKey: passphrase })).rejects.toThrow(/decryption failure/);
        // Nor does it help to take the mark away: these devices remember it.
        await pgConn.pool.query("DELETE FROM sync_metadata WHERE key = 'encryption_ciphertext_only'");
        await expect(syncAsDevice(b, { encryptionKey: passphrase })).rejects.toThrow(/decryption failure/);
      } finally {
        warnSpy.mockRestore();
      }
      for (const d of [a, b]) {
        activateDevice(d);
        expect(readMemory('mem-planted')).toBeUndefined();
      }
    });

    // ─── D4: bootstrap atomicity, against real Postgres ──────────────────

    it('leaves one salt and one usable key when several devices bootstrap at once', async () => {
      const client = new PgSyncClient({ db: pgConn.db, pool: pgConn.pool });
      const managers = Array.from({ length: 5 }, () => new EncryptionManager(client));

      await Promise.all(managers.map((m) => m.initialize('shared passphrase')));

      const salts = await pgConn.pool.query(
        `SELECT DISTINCT value FROM sync_metadata WHERE key = 'encryption_salt'`
      );
      expect(salts.rowCount).toBe(1);

      // Every bootstrapper must hold the key derived from that one salt,
      // not from the salt it happened to generate itself.
      const row: EncryptableRow = {
        id: 'mem-shared-bootstrap', content: 'shared secret', summary: null, metadata: null,
        tags: null, embedding: null, concept: null, triggerPattern: null, actionPattern: null,
      };
      const encrypted = managers[0]!.encryptRow(row);
      for (const other of managers.slice(1)) {
        expect(other.decryptRow(encrypted)).toEqual(row);
      }

      await expect(new EncryptionManager(client).initialize('shared passphrase')).resolves.toBeUndefined();
    });

    it('recovers from a bootstrap killed between the salt write and the sentinel write', async () => {
      // Exactly the half-written state a SIGKILL used to leave behind.
      await pgConn.pool.query(
        `INSERT INTO sync_metadata (key, value) VALUES ('encryption_salt', $1)`,
        [generateSalt().toString('hex')]
      );

      const client = new PgSyncClient({ db: pgConn.db, pool: pgConn.pool });
      await expect(new EncryptionManager(client).initialize('a passphrase')).resolves.toBeUndefined();

      const sentinel = await pgConn.pool.query(
        `SELECT value FROM sync_metadata WHERE key = 'encryption_sentinel'`
      );
      expect(sentinel.rowCount).toBe(1);
    });

    // ─── D5: a client with no passphrase must not downgrade the store ────

    it('refuses to sync a passphrase-less client against a database that has encryption established', async () => {
      const a = device();
      const b = device();

      const deviceIdA = activateDevice(a);
      insertMemory({ id: 'mem-secret', deviceId: deviceIdA, content: 'secret content from A' });
      await syncAsDevice(a, { encryptionKey: 'the-real-passphrase' });

      const deviceIdB = activateDevice(b);
      insertMemory({ id: 'mem-plain-b', deviceId: deviceIdB, content: 'plaintext content from B' });

      await expect(syncAsDevice(b)).rejects.toThrow(/ENGRAM_SYNC_ENCRYPTION_KEY/);

      // A's ciphertext must still be ciphertext, and B must not have pushed
      // anything at all.
      const raw = await pgConn.pool.query<{ id: string; content: string }>(
        'SELECT id, content FROM memories ORDER BY id'
      );
      expect(raw.rows.map((r) => r.id)).toEqual(['mem-secret']);
      expect(isEncrypted(raw.rows[0]!.content)).toBe(true);
    });

    it('applies a legacy plaintext row instead of dropping it as undecryptable', async () => {
      const passphrase = 'correct horse battery staple';
      const b = device();

      // Exactly what a client running without ENGRAM_SYNC_ENCRYPTION_KEY
      // left behind: plaintext strings AND a plaintext embedding, which has
      // no `enc:v1:` marker of its own to distinguish it by.
      const now = new Date().toISOString();
      await pgConn.pool.query(
        `INSERT INTO memories (id, type, content, summary, embedding, metadata, tags,
                               created_at, updated_at, device_id)
         VALUES ($1, 'semantic', $2, $3, $4, '{}', '[]', $5, $5, 'device-legacy')`,
        [
          'mem-legacy-plain',
          'legacy plaintext content',
          'legacy plaintext summary',
          Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
          now,
        ]
      );

      const result = await syncAsDevice(b, { encryptionKey: passphrase });
      expect(result.pulled.memories).toBe(1);

      activateDevice(b);
      const local = readMemory('mem-legacy-plain');
      expect(local?.content).toBe('legacy plaintext content');
      expect(local?.summary).toBe('legacy plaintext summary');
      expect(local?.embedding?.equals(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))).toBe(true);
    });

    it('holds the pull cursor before a row it cannot decrypt', async () => {
      const passphrase = 'correct horse battery staple';
      const a = device();
      const b = device();

      const deviceIdA = activateDevice(a);
      insertMemory({ id: 'mem-ok-2', deviceId: deviceIdA, content: 'decryptable content' });
      await syncAsDevice(a, { encryptionKey: passphrase });

      const bogusKey = await deriveKey('a-totally-different-key', generateSalt());
      const now = new Date().toISOString();
      await pgConn.pool.query(
        `INSERT INTO memories (id, type, content, created_at, updated_at, device_id)
         VALUES ($1, 'semantic', $2, $3, $3, $4)`,
        [
          'mem-corrupted-2',
          encryptField('unrecoverable', bogusKey, memoryContentBinding('mem-corrupted-2')),
          now,
          deviceIdA,
        ]
      );

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(syncAsDevice(b, { encryptionKey: passphrase })).rejects.toThrow(/decryption failure/);
      } finally {
        warnSpy.mockRestore();
      }

      // Skipping the row while advancing the cursor past it loses it for
      // good once it ages out of the 5-minute overlap window.
      expect(pullCursorOf(b)).toBeNull();
    });

    // ─── D6: every user-content column, not just content/summary ─────────

    it('encrypts concept, trigger/action patterns, session context and connection metadata', async () => {
      const passphrase = 'correct horse battery staple';
      const a = device();
      const b = device();

      const deviceIdA = activateDevice(a);
      insertSession({
        id: 'sess-1',
        deviceId: deviceIdA,
        source: 'claude-code',
        namespace: 'work',
        context: JSON.stringify({ cwd: '/home/secret-project' }),
      });
      insertMemory({
        id: 'mem-proc',
        deviceId: deviceIdA,
        type: 'procedural',
        content: 'procedure body',
        concept: 'deploying the billing service',
        triggerPattern: 'when the user says deploy billing',
        actionPattern: 'run ./scripts/deploy-billing.sh --prod',
        sessionId: 'sess-1',
        source: 'claude-code',
        namespace: 'work',
      });
      insertMemory({ id: 'mem-proc-2', deviceId: deviceIdA, content: 'second memory' });
      insertConnection({
        id: 'conn-1',
        sourceId: 'mem-proc',
        targetId: 'mem-proc-2',
        deviceId: deviceIdA,
        relationship: 'relates_to',
        metadata: JSON.stringify({ note: 'derived from the billing runbook' }),
      });

      await syncAsDevice(a, { encryptionKey: passphrase });

      const mem = await pgConn.pool.query<{
        concept: string; trigger_pattern: string; action_pattern: string;
        namespace: string; session_id: string; source: string;
      }>(
        `SELECT concept, trigger_pattern, action_pattern, namespace, session_id, source
         FROM memories WHERE id = 'mem-proc'`
      );
      const row = mem.rows[0]!;
      expect(isEncrypted(row.concept)).toBe(true);
      expect(isEncrypted(row.trigger_pattern)).toBe(true);
      expect(isEncrypted(row.action_pattern)).toBe(true);
      // Filter/cursor columns must stay readable or sync itself breaks.
      expect(row.namespace).toBe('work');
      expect(row.session_id).toBe('sess-1');
      expect(row.source).toBe('claude-code');

      const sess = await pgConn.pool.query<{ context: string; source: string; namespace: string }>(
        `SELECT context, source, namespace FROM sessions WHERE id = 'sess-1'`
      );
      expect(isEncrypted(sess.rows[0]!.context)).toBe(true);
      expect(sess.rows[0]!.source).toBe('claude-code');
      expect(sess.rows[0]!.namespace).toBe('work');

      const conn = await pgConn.pool.query<{ metadata: string; relationship: string }>(
        `SELECT metadata, relationship FROM memory_connections WHERE id = 'conn-1'`
      );
      expect(isEncrypted(conn.rows[0]!.metadata)).toBe(true);
      expect(conn.rows[0]!.relationship).toBe('relates_to');

      // …and a peer with the same passphrase gets all of it back.
      await syncAsDevice(b, { encryptionKey: passphrase });
      activateDevice(b);
      const pulled = readMemory('mem-proc');
      expect(pulled?.concept).toBe('deploying the billing service');
      expect(pulled?.triggerPattern).toBe('when the user says deploy billing');
      expect(pulled?.actionPattern).toBe('run ./scripts/deploy-billing.sh --prod');

      const pulledSession = getDb()
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions.id, 'sess-1'))
        .get();
      expect(pulledSession?.context).toBe(JSON.stringify({ cwd: '/home/secret-project' }));

      const pulledConn = getDb()
        .select()
        .from(schema.memoryConnections)
        .where(eq(schema.memoryConnections.id, 'conn-1'))
        .get();
      expect(pulledConn?.metadata).toBe(JSON.stringify({ note: 'derived from the billing runbook' }));
    });
  });

  // ─── 9. pull pagination across a same-timestamp group (D3) ───────────────

  describe('pull pagination', () => {
    it('delivers every row of a server_updated_at group larger than one page', async () => {
      // A single INSERT runs in one transaction, and the
      // `engram_touch_server_updated_at` trigger stamps `now()` — the
      // transaction clock — so all 1200 rows land on ONE distinct
      // `server_updated_at`, exactly the shape a bulk migration produces.
      const now = new Date().toISOString();
      await pgConn.pool.query(
        `INSERT INTO memories (id, type, content, created_at, updated_at, device_id)
         SELECT 'mem-bulk-' || lpad(i::text, 5, '0'), 'semantic', 'bulk ' || i, $1, $1, 'device-elsewhere'
         FROM generate_series(1, 1200) AS i`,
        [now]
      );

      const distinct = await pgConn.pool.query<{ count: string }>(
        'SELECT count(DISTINCT server_updated_at)::text AS count FROM memories'
      );
      expect(distinct.rows[0]?.count).toBe('1');

      const client = new PgSyncClient({ db: pgConn.db, pool: pgConn.pool, batchSize: 500 });
      const seen = new Set<string>();
      const result = await drainPullBatches<{ id: string }>(
        (ts, id) =>
          client.pullMemories(ts, id, 'device-me').then((b) => ({
            rows: b.memories,
            maxServerUpdatedAt: b.maxServerUpdatedAt,
            lastId: b.lastId,
            hasMore: b.hasMore,
          })),
        () => true,
        (row) => {
          seen.add(row.id);
          return { applied: true, conflict: false };
        },
        null
      );

      expect(seen.size).toBe(1200);
      expect(result.applied).toBe(1200);
    });
  });
});

describe('SyncEngine on a line that died silently', () => {
  it('can still be closed while a query never gets its answer', async () => {
    // Accepts the login, then never answers a query.
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      socket.once('data', () => socket.write(Buffer.from('R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I', 'latin1')));
    });
    await new Promise<void>((resolve) => { silent.listen(0, '127.0.0.1', resolve); });
    const local = createDevice();
    vi.stubEnv('ENGRAM_SYNC_ALLOW_UNENCRYPTED', 'true');
    activateDevice(local);
    try {
      const port = (silent.address() as net.AddressInfo).port;
      const engine = new SyncEngine({ syncUrl: `postgres://u@127.0.0.1:${port}/db?sslmode=disable`, mode: 'manual' });
      engine.sync().catch(() => {});
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      const started = Date.now();
      await engine.dispose();
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      for (const socket of sockets) socket.destroy();
      silent.close();
      closeDatabase();
      vi.unstubAllEnvs();
      delete process.env['ENGRAM_DB_PATH'];
      _resetMemoizedDeviceIdForTests();
      fs.rmSync(local.dir, { recursive: true, force: true });
    }
  });
});
