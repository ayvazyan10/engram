/**
 * Sync cursor state — bookkeeping persisted in the local `sync_state` table
 * for one configured Postgres sync target. Exactly one row per target (see
 * `computeSyncId`); this table is device-local and is never itself synced
 * (see `db/schema.ts`).
 *
 * See `.claude/PRPs/plans/postgres-cloud-sync.md` (section 4) for the
 * push/pull protocol this cursor drives: `pullCursor` tracks Postgres's own
 * clock (`server_updated_at`), not any device's local clock, specifically so
 * pull progress never depends on clock sync between devices.
 */

import { createHash } from 'node:crypto';
import { eq, gt, or, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema.js';
import { parseSyncUrl } from '../db/pg/connection.js';
import { getDeviceId } from './deviceId.js';

/** Pull overlap window — see `pullCursorWithOverlap`. */
const PULL_OVERLAP_MS = 5 * 60 * 1000;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Everything in a connection URL that identifies *which* database this is,
 * with the password left out on purpose.
 *
 * pg-connection-string takes the last query value and falls back to the
 * authority for empty overrides. Only DNS names are case-insensitive.
 */
function syncIdentity(url: string): string {
  const parsed = parseSyncUrl(url);
  const params = parsed.searchParams;
  const queryHost = params.getAll('host').at(-1);
  const host = queryHost || decodeURIComponent(parsed.hostname) || process.env['PGHOST'] || 'localhost';
  const port = params.getAll('port').at(-1) || parsed.port || process.env['PGPORT'] || '5432';
  const user = params.getAll('user').at(-1) || decodeURIComponent(parsed.username) ||
    process.env['PGUSER'] || process.env[process.platform === 'win32' ? 'USERNAME' : 'USER'];
  if (queryHost && /^%2f/i.test(parsed.hostname)) {
    parsed.pathname = parsed.hostname + parsed.pathname;
  }
  const database = decodeURI(parsed.pathname.slice(1)) || process.env['PGDATABASE'] || user;
  const hostname = host.startsWith('/') ? host : host.toLowerCase();
  return JSON.stringify([parsed.protocol, user, hostname, Number.parseInt(port, 10), database]);
}

/** `url` with the password removed, for URLs `new URL()` cannot parse. */
function stripPassword(url: string): string {
  return url.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/[^:@/]*):[^@/]*@/, '$1@');
}

/**
 * Compute a stable ID for a sync target from the NON-SECRET parts of its
 * connection URL — scheme, user, host, port and database name.
 *
 * The password is deliberately excluded, and this is the whole point. The
 * previous implementation hashed the entire URL, which turned
 * `sync_state.id` into an offline-crackable password hash: a single
 * unsalted SHA-256 round whose only unknown is the password, when the host,
 * user and database name are all sitting in the CLI config next to it.
 * Anyone holding a copy of `engram.db` — a backup, a stolen laptop — could
 * brute-force the Postgres password out of it, and the old
 * `.toLowerCase()` shrank the search space further by collapsing the
 * password's case.
 *
 * Two URLs that differ only by password now share one id. That is correct:
 * they address the same database, so they should share one cursor row.
 *
 * The tuple encoding also distinguishes these keys from older ones that
 * omitted query overrides and could describe a different target.
 */
export function computeSyncId(url: string): string {
  try {
    return sha256Hex(syncIdentity(url));
  } catch {
    // Not a parseable URL. Still never hash the password — a malformed
    // connection string is exactly the case where a naive fallback would
    // reintroduce the offline oracle this function exists to remove.
    return sha256Hex(stripPassword(url.trim().replace(/[?#].*$/s, '')));
  }
}

/**
 * The pre-fix sync id: SHA-256 of the whole lowercased URL, password
 * included. Kept only so `migrateLegacySyncState` can find and retire rows
 * written under it — never used for new writes.
 */
function legacySyncId(url: string): string {
  return sha256Hex(url.trim().toLowerCase());
}

export interface CursorState {
  syncId: string;
  deviceId: string;
  pullCursor: string | null; // server_updated_at of last accepted row (ISO string)
  lastPushAt: string | null; // local start time of the last successful push scan
  lastSyncAt: string | null; // timestamp of last successful sync cycle
  lastError: string | null; // last sync error message (password-redacted)
  embeddingModel: string | null; // guards against incompatible embeddings
}

function toCursorState(row: schema.SyncState): CursorState {
  return {
    syncId: row.id,
    deviceId: row.deviceId,
    pullCursor: row.pullCursor,
    lastPushAt: row.lastPushAt,
    lastSyncAt: row.lastSyncAt,
    lastError: row.lastError,
    embeddingModel: row.embeddingModel,
  };
}

function selectRawRow(
  db: BetterSQLite3Database<typeof schema>,
  syncId: string,
): schema.SyncState | undefined {
  return db.select().from(schema.syncState).where(eq(schema.syncState.id, syncId)).get();
}

/** Read the cursor state for a sync target. Returns null if never synced. */
export function readCursor(
  db: BetterSQLite3Database<typeof schema>,
  syncId: string,
): CursorState | null {
  const row = selectRawRow(db, syncId);
  return row ? toCursorState(row) : null;
}

/**
 * An authority-only checkpoint has no record of whether a query redirected
 * the driver. Retire it and its access queue; the next scan seeds both.
 * The older, lowercased full-URL key is reusable only when the target is
 * explicit and folding its case could not have changed it.
 */
export function migrateLegacySyncState(
  db: BetterSQLite3Database<typeof schema>,
  url: string,
): void {
  const newId = computeSyncId(url);
  const oldId = legacySyncId(url);
  let parsed: URL;
  let authorityId: string;
  try {
    parsed = new URL(url.trim());
    const user = decodeURIComponent(parsed.username);
    const database = decodeURIComponent(parsed.pathname);
    authorityId = sha256Hex(`${parsed.protocol}//${user}@${parsed.hostname.toLowerCase()}:${parsed.port}${database}`);
  } catch {
    return;
  }

  db.transaction((tx) => {
    if (tx.delete(schema.syncState).where(eq(schema.syncState.id, authorityId)).run().changes > 0) {
      const key = schema.localMeta.key;
      tx.delete(schema.localMeta).where(or(eq(key, `sync_access_seeded:${authorityId}`),
        sql`${key} GLOB ${'sync_access:' + authorityId + ':*'}`)).run();
    }
    const legacy = selectRawRow(tx, oldId);
    if (!legacy) return;

    // A row under the new id wins — it is the live one. The legacy row is
    // then just a leftover and gets dropped either way.
    const current = selectRawRow(tx, newId);
    const hasOverride = [...parsed.searchParams.keys()].some((key) => /^(host|port|user)$/i.test(key));
    const explicitTarget = parsed.username && parsed.hostname && parsed.port && parsed.pathname.length > 1;
    if (!current && explicitTarget && !hasOverride &&
        syncIdentity(url.toLowerCase()) === syncIdentity(url.toUpperCase())) {
      tx.insert(schema.syncState).values({ ...legacy, id: newId }).onConflictDoNothing().run();
    }
    tx.delete(schema.syncState).where(eq(schema.syncState.id, oldId)).run();
  }, { behavior: 'immediate' });
}

/**
 * Drop every sync target with its queues, for a store that stops syncing.
 * A remaining row would keep automatic cleanup waiting for the next sync.
 */
export function clearSyncState(db: BetterSQLite3Database<typeof schema>): void {
  db.transaction((tx) => {
    tx.delete(schema.syncState).run();
    const key = schema.localMeta.key;
    tx.delete(schema.localMeta).where(or(sql`${key} GLOB 'sync_access*'`, sql`${key} GLOB 'sync_decay:*'`)).run();
  }, { behavior: 'immediate' });
}

/**
 * A push time that is still to come is from a clock that ran ahead. Once that
 * time has passed nobody can tell it from a right one, and what was edited after
 * the clock was put right would sort below it for good. So note now that the next
 * push looks through everything, as an outstanding decay write makes it do.
 */
export function rescanAfterClockFault(db: BetterSQLite3Database<typeof schema>): void {
  const ahead = gt(schema.syncState.lastPushAt, new Date().toISOString());
  for (const { id } of db.select({ id: schema.syncState.id }).from(schema.syncState).where(ahead).all()) {
    const value = sql<string>`json_array('1970-01-01T00:00:00.000Z', random())`;
    db.insert(schema.localMeta).values({ key: `sync_decay:${id}`, value })
      .onConflictDoUpdate({ target: schema.localMeta.key, set: { value } }).run();
  }
}

/**
 * Create or update the cursor state.
 *
 * Only the fields actually present in `updates` are written. That is a
 * correctness requirement, not an optimization: this used to read the row,
 * merge in memory, and write every column back, and Engram routinely runs
 * the MCP server's auto-sync and an `engram cloud sync` invocation against
 * one database file. Two such writers interleaving around the read lost
 * whichever field the other had just committed — a stale `last_push_at`
 * re-pushes rows (harmless) but a stale `pull_cursor` was luck rather than
 * design. One statement that names only the touched columns cannot lose an
 * update it never read.
 *
 * `deviceId` and `createdAt` are supplied for the INSERT branch (both are
 * NOT NULL) but are left out of the conflict branch unless the caller asked
 * for them, so an existing row keeps its original values.
 */
export function writeCursor(
  db: BetterSQLite3Database<typeof schema>,
  syncId: string,
  updates: Partial<Omit<CursorState, 'syncId'>>,
): void {
  const set: Partial<typeof schema.syncState.$inferInsert> = {};
  if (updates.deviceId !== undefined) set.deviceId = updates.deviceId;
  if (updates.pullCursor !== undefined) set.pullCursor = updates.pullCursor;
  if (updates.lastPushAt !== undefined) set.lastPushAt = updates.lastPushAt;
  if (updates.lastSyncAt !== undefined) set.lastSyncAt = updates.lastSyncAt;
  if (updates.lastError !== undefined) set.lastError = updates.lastError;
  if (updates.embeddingModel !== undefined) set.embeddingModel = updates.embeddingModel;

  const insert: typeof schema.syncState.$inferInsert = {
    id: syncId,
    deviceId: updates.deviceId ?? getDeviceId(),
    pullCursor: updates.pullCursor ?? null,
    lastPushAt: updates.lastPushAt ?? null,
    lastSyncAt: updates.lastSyncAt ?? null,
    lastError: updates.lastError ?? null,
    embeddingModel: updates.embeddingModel ?? null,
    createdAt: new Date().toISOString(),
  };

  const statement = db.insert(schema.syncState).values(insert);

  // Drizzle rejects an empty `set`, and "update nothing" is exactly what a
  // no-field call means anyway.
  if (Object.keys(set).length === 0) {
    statement.onConflictDoNothing().run();
    return;
  }
  statement.onConflictDoUpdate({ target: schema.syncState.id, set }).run();
}

/**
 * Compute the pull overlap window — subtract 5 minutes from the cursor
 * to catch commits that started before but landed after our last read.
 */
export function pullCursorWithOverlap(cursor: string | null): string | null {
  if (cursor === null) {
    return null; // first sync — pull everything, nothing to overlap against
  }

  const parsed = new Date(cursor);
  if (Number.isNaN(parsed.getTime())) {
    // Malformed/unparseable cursor — nothing safe to subtract from. Treat as
    // "pull everything" rather than propagate an invalid timestamp string.
    return null;
  }

  return new Date(parsed.getTime() - PULL_OVERLAP_MS).toISOString();
}
