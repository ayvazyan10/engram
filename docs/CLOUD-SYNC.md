# Cloud Sync

Multi-device synchronization for Engram, via a shared PostgreSQL database.

---

## 1. Overview

Engram is **local-first**: SQLite is the primary store for memory records, and searches use a local index. Cloud sync runs alongside local reads and writes.

Cloud sync is an **explicit opt-in** on top of that. In the default `auto` mode, when you set `ENGRAM_SYNC_URL`, Engram starts replicating memories, sessions, and memory connections through a shared PostgreSQL instance so multiple devices — your laptop, your desktop, a server — can converge on the same brain over time.

A few things worth being precise about:

- **Any Postgres provider works.** Neon, Supabase, Railway, Render, a self-hosted instance — Engram needs nothing beyond standard Postgres. It doesn't require `pgvector` or any extension.
- **Without a sync URL, storage stays local.** MCP and the REST server create a sync engine only when they receive a URL. The CLI reads its saved `syncUrl` for `engram cloud` commands.
- **Sync is not backup.** It's bidirectional replication: writes from every connected device eventually appear on every other device. There's no separate "backup" copy and no single source of truth other than "whatever the devices converge to." If you want backups, use your Postgres provider's backup/snapshot feature, or use `engram export` for a portable copy of active memories.

---

## 2. Quick Start

### Step 1 — Create a PostgreSQL database

The easiest option is **[Neon](https://neon.tech)** — free tier, connection string ready in under a minute, no card required for the free plan. **[Supabase](https://supabase.com)** works just as well if you'd rather use that. Railway, Render, or a self-hosted Postgres are all fine too — Engram only needs a standard `postgres://` connection string.

### Step 2 — Set `ENGRAM_SYNC_URL`

```bash
export ENGRAM_SYNC_URL="postgres://user:pass@host/db?sslmode=require"
```

Direct connections add `sslmode=require` when the URL omits it. Include it explicitly for `engram cloud connect` (see [Security](#7-security)).

`sslmode=require` also checks the server's certificate. A self-hosted Postgres with its own certificate authority therefore needs one more parameter, or sync fails with `self-signed certificate` or `unable to verify the first certificate`:

- `&sslrootcert=/path/to/ca.crt` checks the certificate against your own CA file. This is the safe choice.
- `&uselibpqcompat=true` encrypts without checking the certificate, as `psql` does with the same URL.

### Step 3 — Start Engram

The first connection applies pending sync migrations automatically. A PostgreSQL advisory lock serializes upgrades, and each migration’s SQL and journal entry commit together. Engram keeps its journal in its own table, `drizzle.__engram_migrations`, so it can share a database with an app that uses Drizzle. Versions up to 0.20.1 do not know that table: update Engram on every device before you create a new sync database. Start whichever surface you use normally:

**MCP** — This example uses Claude Code (`~/.claude.json`). For Cursor (`~/.cursor/mcp.json`) set `ENGRAM_SOURCE` to `cursor`. For Windsurf (`~/.codeium/windsurf/mcp_config.json`) use `windsurf`. Use the appropriate identifier for other clients. A copied `claude-code` value overrides detection and can affect decay protection.

```json
{
  "mcpServers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "claude-code",
        "ENGRAM_SYNC_URL": "postgres://user:pass@host/db?sslmode=require"
      }
    }
  }
}
```

**CLI** — configure it once, sync starts automatically on the next launch:

```bash
engram cloud connect "postgres://user:pass@host/db?sslmode=require"
engram start
```

`engram cloud disconnect` clears the saved sync URL, mode and interval, and the local sync progress. Restart a running server and running AI clients to pick up the change, unset any separately exported `ENGRAM_SYNC_URL`, then run `engram cloud disconnect` once more, because a program that is still syncing records its progress again. While progress is recorded, [automatic cleanup waits for the next sync](#3-how-sync-works). Do the same if you stop syncing by removing `ENGRAM_SYNC_URL` alone.

**REST server** — set the same env var before starting `apps/server`:

```bash
ENGRAM_SYNC_URL=postgres://user:pass@host/db?sslmode=require \
  node apps/server/dist/index.js
```

**Smithery** — the [launcher](INTEGRATIONS.md#smithery-stdio-launcher-for-mcp-clients) accepts `syncUrl` and `syncMode`.

Repeat step 2–3 on every device you want in the mesh, pointing at the **same** Postgres database. They'll start converging on the next sync cycle.

---

## 3. How Sync Works

In `auto` mode, the REST server starts the scheduler at startup. The stdio MCP server starts it when its brain first initializes.

- **Interval:** a full sync cycle runs every 30 seconds by default (`ENGRAM_SYNC_INTERVAL`).
- **Debounce:** after a local write, a sync is also triggered a couple of seconds later (independent of the interval), so changes don't sit around for a full 30s before propagating. When the process closes before that, it still tries to send them for up to three seconds.
- **Retries:** the interval and debounced writes share an exponential backoff after failures (1 second up to 60 seconds). An explicit sync can retry immediately. A line that died silently does not stop sync: the first query of a cycle fails after 30 seconds without an answer. A push gets more time the more it sends, enough for a line of 80 kbit/s, and a page that is being received gets five minutes. Overlapping calls on the same engine share the active cycle.
- **Push:** local changes are read from SQLite and sent to Postgres, batched 500 rows at a time. A batch of long texts goes in parts of about 1 MB, so that even a slow line sends each part well within the overlap window below. The first push to a database sends everything this device holds, including rows other devices wrote, so a move to a new Postgres needs only one complete device. The same happens when Postgres turns out to lack a memory this device already exchanged with it, for example after a lost volume. Engram checks this on every connection. A memory you delete by hand in Postgres therefore comes back. Use `forget` instead.
- **Pull:** remote changes are read from Postgres and applied to local SQLite, also batched 500 rows at a time. Pull uses a **5-minute overlap window** behind the last-seen cursor, to catch late commits whose timestamps still fall in that window.

**Sync replicates** memories, sessions and memory connections (the knowledge graph edges between memories). Memory records can sync even when they reference local code.

**Local data** includes the vector index file, `codemap.db` (code index, memory links and usage logs), recall history, the prompt hook’s `logs/recall.log`, the decay policy, webhook subscriptions, the device identity and the sync cursors. See [hook requests and local logs](CONFIGURATION.md#cli-packagescli).

The effects of decay travel with the memory row. The fields `archived_at`, `access_count` and `last_accessed_at` sync with it, so a memory archived by a sweep on one device is archived on all of them. Reflections are memories too, and travel the same way.

Before an automatic cleanup (decay and consolidation), a server or MCP client that syncs in `auto` mode syncs once more, and skips the cleanup when that fails. It first receives the changes of the other devices, so its old copy cannot undo a correction, a pin or a forgotten memory, or archive one that is used elsewhere. Without a connection, cleanup pauses. A program that has no sync settings or syncs only on request leaves the cleanup to one that syncs by itself. It steps in when a cleanup is five minutes overdue, and only within 90 seconds after a successful sync, such as `engram cloud sync`. A cleanup you start yourself is not held back.

If two devices merge the same events before they hear of each other, both give the summary the same ID, and sync keeps one. A device with 0.22.1 or older still makes its own.

[Nightly upkeep](CONFIGURATION.md#nightly-upkeep) also syncs first, and the devices take turns.

**Device identity:** each installation gets a unique `device_id`, generated once (a UUID) and persisted in a local-only table that never itself syncs. Sync uses it to select local writes, skip echoes on pull and break ties between concurrent edits.

> Engram checks whether a copy inherited that identity. Each installation also records a fingerprint of the database file its id was minted for (hostname, resolved path, device and inode numbers), so cloning or restoring a fingerprinted `engram.db` onto a second machine — disk image, backup restore, plain `cp` — is detected on first use and a fresh id is minted automatically, with every locally-owned row re-stamped onto it in the same transaction. Left unhandled, a shared id stalls sync in **both** directions while reporting no error; see [Recovery / Troubleshooting](#10-recovery--troubleshooting) for the mechanism and why it errs toward re-minting.

You can also drive sync manually instead of waiting on the interval — see [Recovery / Troubleshooting](#10-recovery--troubleshooting).

---

## 4. Conflict Resolution

When the same row has changed on two devices, Engram resolves it deterministically — both sides compute the same answer independently, with no coordination required:

- **Last-Write-Wins (LWW) by `updatedAt`.** The row with the newer effective timestamp wins. An edit is always stamped later than the version it changes, so a correction also wins over a copy written while the clock ran ahead. On connecting, this device stamps its edits anew that an earlier version stamped earlier than the memory itself, and then sends everything once. `updatedAt` only decides between two copies of the same memory. Which of two memories says the newer thing is [another question](ARCHITECTURE.md#the-date-a-text-is-from).
- **Ties are broken by `device_id`.** If two updates have the same effective timestamp, the row from the device with the lexicographically greater `device_id` wins. Both devices arrive at the same conclusion without talking to each other.
- **`access_count` and `last_accessed_at` are MAX-merged, not LWW'd.** Recalls that record access can update these on any device, so treating them as a normal LWW field would let one device's read silently erase another's. Instead, Engram always keeps the higher value — access counts never decrease, and the most recent access timestamp always wins, regardless of which side's row "won" the rest of the conflict.
- **Soft deletes (archival) propagate the same way as edits.** A memory's `archivedAt` (or a connection’s or session’s `deletedAt`) is folded into the LWW comparison as the row's "effective" timestamp. That means an unarchive/undelete on one device beats an archive/delete on another **only if its timestamp is newer** — deletion doesn't automatically win, and neither does un-deletion. Whichever change actually happened later wins.

---

## 5. Embedding Model Compatibility

**All devices sharing a sync database must use the same embedding model.** Vectors from different models live in different, incompatible vector spaces — mixing them silently corrupts semantic search.

On connection and after a local model change, normal sync checks the active model against the shared model recorded in Postgres. The first device claims an empty target. A different model, or multiple model labels in a legacy target, stops normal sync. A new computer without memories takes over the shared model by itself, unless `ENGRAM_EMBEDDING_MODEL` fixes another one. If sync is set from the start, its first memory waits up to eight seconds for that, and no longer, so that you can save without a connection. A computer that already has memories of another model is refused: run `engram model switch <shared model>` there, as the message says.

The MCP admin tool `re_embed` (`ENGRAM_ADMIN_TOOLS=1`) and REST `POST /api/embeddings/re-embed` update one device's SQLite vectors. Normal sync refuses a model mismatch, so a local re-embed alone cannot migrate a populated Postgres database.

**To move all computers to another model**

1. Update Engram on every computer and restart the AI apps there. An older version does not know the new model.
2. On one computer, run [`engram model switch`](CONFIGURATION.md#move-existing-memories-to-another-model). Its cloud sync now pauses with a model mismatch. The other computers go on with the old model.
3. On the same computer, run `engram cloud sync --re-embed`. First the sync database takes the new model, then the command sends the finished vectors and calculates only those of memories that another computer changed meanwhile. If it is interrupted, no memory is lost: run the same command again on this computer.
4. On every other computer, run `engram model switch <model>` with the same model. It takes the finished vectors from the sync database and calculates only what was not synced yet. Then sync goes on by itself.

From step 3 until step 4, the other computers pause their sync and report the mismatch, also those with an older Engram. The message of an older Engram advises `engram cloud sync --re-embed`. Do not run it there: it would move everything back and can lose a correction that was not sent yet. Update Engram on that computer, then do step 4. Until then they go on searching and saving with their own vectors, and send what they saved after step 4. Each of them then sends everything once more and logs that Postgres was moved to another search model. That is expected.

For an encrypted sync database, set the usual `ENGRAM_SYNC_ENCRYPTION_KEY` in the terminal for all of these commands.

No edit is lost on the way: for sync, the change of model counts as one millisecond later than the last edit of a memory, so a correction made on another computer wins.

To go back, do steps 2 to 4 with the old model. `engram cloud sync --re-embed` always moves the sync database to the model of the computer where you run it, and with it all others. Do not run it on a new computer, or on one that has not switched yet.

**To convert the sync database without a switched computer**

1. Pause writes and finish a sync on every device using the current model. Stop every Engram server and MCP process before starting the migration.
2. On one device with the CLI configured for this sync database, run `engram cloud migrate-model <source> <target>` with the full old and new model IDs. For an encrypted database, supply its usual `ENGRAM_SYNC_ENCRYPTION_KEY`.
3. Wait for the command to report the number of migrated memories. It checks that every remote vector needing conversion has the source model, including archived memories, and generates replacements on the device. Postgres commits them together after the full count matches. An unexpected model, missing model label, or failed conversion rolls back the vector updates.
4. Run `engram model switch <target>` on every device, then start the servers and clients again.

See [CONFIGURATION.md](CONFIGURATION.md#embedder) for known model IDs and how Engram determines vector dimensions.

---

## 6. Environment Variables

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_SYNC_URL` | *(none)* | PostgreSQL connection string for the server or MCP. The CLI uses `syncUrl` saved by `engram cloud connect`. |
| `ENGRAM_SYNC_MODE` | `auto` | `auto` schedules syncs. `manual` and `off` both leave the scheduler stopped. An explicit trigger can still sync a configured target. |
| `ENGRAM_SYNC_INTERVAL` | `30000` | Background sync interval in ms (`auto` mode only) |
| `ENGRAM_SYNC_ALLOW_UNENCRYPTED` | `false` | Allow non-TLS Postgres connections. Development only — see [Security](#7-security) |
| `ENGRAM_SYNC_ENCRYPTION_KEY` | *(none)* | Passphrase for end-to-end encryption of synced data. Unset = a fresh target receives plaintext fields (TLS in transit by default), **and syncing against an already-encrypted database is refused**. Also read by `engram cloud encrypt` when no passphrase is given on the command line. See [End-to-end encryption](#8-end-to-end-encryption) |

The passphrase is passed **byte-for-byte and never trimmed**. The REST server and one-shot CLI sync reject an empty or whitespace-only value. Stdio MCP treats an empty string as unset and rejects whitespace-only values.

Both servers reject unknown sync modes and require a whole-number interval from 1 through 2147483647 milliseconds.

---

## 7. Security

- **TLS is required by default.** Direct connections add `sslmode=require` if absent. `engram cloud connect` requires it explicitly by default. Duplicate `sslmode` parameters are rejected. For a trusted development database, set `ENGRAM_SYNC_ALLOW_UNENCRYPTED=true`. The CLI sets this override when the URL explicitly specifies `sslmode=disable`.
- **URL redaction.** Configuration and sync status output mask the URL password and omit the query string and fragment, which can also contain credentials.
- **WebSocket auth follows `ENGRAM_API_KEY`.** If you set `ENGRAM_API_KEY` on the REST server, the Socket.io `/neural` namespace requires the same key on connection (passed as `auth.token` in the socket handshake) and checks it with a timing-safe comparison. Exposing a synced Engram server beyond `localhost` without `ENGRAM_API_KEY` set means anyone who can reach it can read and write your memories.
- **Encryption at rest is your Postgres provider's responsibility, unless you enable Engram's own end-to-end encryption.** By default Engram doesn't add at-rest encryption — use a managed provider (Neon, Supabase, etc.) that encrypts data at rest by default, or configure it yourself on a self-hosted instance. For a stronger guarantee that keeps newly synced content fields private from the Postgres operator, see [End-to-end encryption](#8-end-to-end-encryption).

---

## 8. End-to-end encryption

Cloud sync can optionally encrypt memory data client-side before it ever reaches Postgres, so the database — and whoever administers it — receives ciphertext for the content fields on encrypted writes.

### Setup

```bash
# Initialize encryption (first device) — prompts, with the input hidden
engram cloud encrypt

# Set env var for automatic encryption on every sync
export ENGRAM_SYNC_ENCRYPTION_KEY="my-secret-passphrase"

# Or pass when starting
ENGRAM_SYNC_ENCRYPTION_KEY="my-secret-passphrase" engram start
```

`engram cloud encrypt [passphrase]` connects to the `syncUrl` in the CLI configuration, derives a key from the passphrase, and stores the salt, the KDF cost parameters and a verification sentinel in Postgres — all three in one transaction, first-wins, so two devices bootstrapping at once cannot end up with one device's salt and the other's sentinel. It doesn't itself enable encryption on future syncs — that's what `ENGRAM_SYNC_ENCRYPTION_KEY` does, read on every sync connection.

**Where the passphrase comes from**, in order: the command-line argument, then `ENGRAM_SYNC_ENCRYPTION_KEY`, then an interactive prompt with the input hidden. Passing it on the command line still works but prints a warning — it lands in your shell history and is visible in `ps` — so prefer the bare command or the environment variable. With no TTY and neither source set, the command exits 1 rather than prompting into the void. The only validation is that it contains at least one non-whitespace character.

The command never prints the passphrase. Before syncing, set `ENGRAM_SYNC_ENCRYPTION_KEY` in every syncing process, including on the first device. Use the same passphrase you supplied to `engram cloud encrypt`. Leave it unset only for an unencrypted target.

`engram cloud encrypt` writes metadata only. It does **not** re-encrypt rows already pushed in plaintext, and it never touches local SQLite. Running it twice with the same passphrase is a safe no-op; with a different one it reports that the database is already configured and exits 1.

### How it works

- **AES-256-GCM with scrypt key derivation** (`N=2^17`, `r=8`, `p=1`) — a memory-hard KDF that resists brute-forcing on commodity hardware/GPUs. GCM gives both confidentiality and integrity: a tampered ciphertext fails to decrypt rather than silently returning garbage. The cost is **recorded per database** rather than hardcoded, so a database bootstrapped before the cost was raised keeps deriving at its original `N=2^15` — raising it there would invalidate the stored sentinel and lock the owner out of every row already encrypted. Engram accepts only these two profiles from Postgres, both with `r=8` and `p=1`.
- **Per-field encryption.** On a memory row: `content`, `summary`, `metadata`, `tags`, `embedding`, `concept`, `trigger_pattern` and `action_pattern` — the last three hold the actual content of semantic and procedural memories. On a session row: `context`. On a connection row: `metadata`. Everything else stays plaintext because the server filters, cursors or resolves conflicts on it: `namespace`, `session_id`, `source`, `device_id`, `type`, `relationship` and every timestamp. A Postgres operator can therefore see how many memories exist, when they changed, which device wrote them and how they relate — just not what any of them say.
- **Ciphertext is bound to its row and column.** Every value authenticates the table, row id and column it was produced for (AES-GCM associated data), so a database operator cannot lift one row's `content` into another row, or swap `summary` and `content` inside one row. Either move now fails to decrypt instead of decrypting into the wrong place. The plaintext metadata above is deliberately *not* bound: background maintenance rewrites `updated_at`, `archived_at` and `device_id` without touching content, and binding them would turn routine work into undecryptable rows.
- **Encrypted text format:** `enc:v2:<base64(nonce || ciphertext || authTag)>`. Encrypted embeddings use the same `nonce || ciphertext || authTag` layout but stay raw bytes (no prefix, no base64) since embeddings are already stored as a byte column. `enc:v1:` values — the earlier format, with no binding — are still read; nothing writes them any more.
- **Random 12-byte nonce per field.** Every encryption call generates a fresh nonce, so the same plaintext produces different ciphertext each time — rows can't be correlated by comparing ciphertext bytes.
- **Salt stored in Postgres.** A 32-byte random salt is generated once and stored in the `sync_metadata` table (`key='encryption_salt'`), so every device can derive the same key from the same passphrase without the salt itself needing to be shared out-of-band.
- **Sentinel verification.** A fixed plaintext, encrypted under the derived key, is stored alongside the salt (`key='encryption_sentinel'`). Any device initializing encryption decrypts the sentinel to confirm its passphrase is correct *before* trusting the derived key — this is what turns a typo'd passphrase into an immediate, clear error instead of a pile of undecryptable rows.

### Multi-device setup

1. Run `engram cloud encrypt` on the first device. This generates the salt, the KDF parameters and the sentinel, and stores them in Postgres.
2. On every device, including the first, set `ENGRAM_SYNC_ENCRYPTION_KEY` to the **same** passphrase — no need to run `engram cloud encrypt` again on each one.
3. Each device reads the salt from `sync_metadata`, derives the same key locally, and verifies it against the sentinel on connect. A wrong passphrase fails fast with a clear error rather than corrupting or silently dropping data.

> **Upgrade v1-only clients before writing v2 ciphertext.** `enc:v2` rows carry the row-and-column binding described above, and a client that only supports `enc:v1` cannot read them. A mesh where one device is still on a v1-only release will see that device fail to decrypt newly encrypted rows written by the upgraded ones. Old `enc:v1` rows keep decrypting on both, so the migration is one-way and safe in that direction only.

**A device with no passphrase now refuses to sync** against a database that has encryption established, instead of connecting and pushing plaintext over it. Pushing would have sent that device's whole database in the clear, and the last-write-wins upsert would have overwritten ciphertext rows the encrypted peers had already pushed — silently and irreversibly downgrading the store for everyone. The error names `ENGRAM_SYNC_ENCRYPTION_KEY` as the fix. An already-connected plaintext client repeats this check before each push batch.

### Tradeoffs

- **Search runs locally.** PostgreSQL stores embeddings as bytes. Engram searches its local vector index with either sync encryption setting.
- **No passphrase recovery.** The passphrase is never stored anywhere, only verified via the sentinel. If it's lost, encrypted rows in Postgres are permanently unreadable — there is no reset or recovery path. Local SQLite data is unaffected either way, since sync only ever encrypts the copy that leaves the device.
- **Mixed content is handled gracefully, not rejected.** If some rows were pushed before encryption was enabled, they remain plaintext in Postgres and are pulled as-is — the encrypted-value check looks for the `enc:v1:` / `enc:v2:` prefix and leaves unprefixed values alone. In such a database an operator can also add or replace memories with plaintext of their own, and every device takes them over.
- **A database encrypted from the start refuses plaintext.** If encryption was set up while the database was still empty, by a version after 0.20.1, Postgres holds a mark for it and every device remembers it after its first sync. A plaintext value is then treated like a row that cannot be decrypted. Only a device that connects for the first time has to trust the mark in Postgres. To move an older encrypted database to this rule, point your devices at a new, empty one.
- **Rows that cannot be decrypted.** If a row cannot be decrypted, valid rows can still be applied, but the cycle fails and keeps the previous checkpoint for all three tables. The next pull retries from there.
- **Metadata is not authenticated.** Timestamps, `archived_at`, `device_id` and `namespace` stay outside the binding for the reason given above, so a Postgres operator can still reorder or re-attribute rows even though they cannot read or move content. Whether they can add content of their own depends on the point above. Closing that needs a per-row MAC column, which does not exist yet.

---

## 9. Namespace / Tenant Isolation

`ENGRAM_NAMESPACE_MODE` scopes the local brain. Sync replicates rows across namespaces to the shared database and to peers.

- **`none`:** local reads see every namespace. A directly launched REST server defaults to `none` without a namespace and to `filter` with one.
- **`project`:** the default for stdio MCP and CLI setup. MCP resolves the project to a local `filter` scope. `engram start` maps this mode to `none` for the dashboard.
- **`filter`:** normal searches include the configured project and global memories. Callers can request cross-namespace search and specify a namespace on new memories.
- **`isolated`:** the local brain requires a fixed namespace and rejects conflicting overrides and cross-namespace searches.

**The same project on two computers.** In `project` mode a project is the absolute path of its repository. `/home/ann/app` and `/Users/ann/app` are therefore two projects: sync succeeds, the rows arrive, and search on the second computer finds nothing. If the paths differ, set the same `ENGRAM_NAMESPACE` for that project on every device, for example the path or name the first device already uses. It belongs in the project's own MCP configuration, because a global setting would join all projects.

Claude Code keeps its memory files per computer. If both computers have a file of the same name for the project, Engram keeps one memory for each, marked with the computer it is from (`claudeMemoryOrigin` in the metadata). The mark stays when the database is moved or restored or gets a new device ID. A memory that 0.22.1 or older mirrored has no mark and goes to the computer that saves the file next. A database that was copied to a second computer shares the mark with the original.

**Separate tenants need separate databases and credentials.** Even an isolated client replicates other namespaces into its local SQLite file. Anyone with access to that file or the shared Postgres credentials can bypass local scoping.

---

## 10. Recovery / Troubleshooting

**Sync seems stuck**
- Confirm `ENGRAM_SYNC_URL` is reachable from this machine (`psql "$ENGRAM_SYNC_URL" -c 'select 1'`, or just check your provider's connection status).
- Check your Postgres provider's logs/dashboard for connection errors or rejected auth.
- CLI: `engram cloud status` shows last sync time, pending push count (up to 500 per synced table), pull cursor, and the last error (if any). `engram status` and `engram doctor` also show when the running server cannot sync. `engram cloud devices` prints this device’s full ID and display name.

**"Embedding model mismatch" error**
- All devices sharing a sync target must use the same embedding model. See [Embedding Model Compatibility](#5-embedding-model-compatibility) for the fix.

**A push reports a NUL character in a local row**

The error identifies the SQLite table, row ID and column. For a live memory, use `brain.updateMemory(id, { content: replacement })` to supply the intended text. The same method accepts `concept` and `summary` and refreshes the embedding when its input changes.

For a field without an editor, inspect the full bytes in SQLite and replace the field explicitly. This example repairs a session source. Bind `:id` to the reported ID and `:replacement` to the complete corrected value.

```sql
SELECT hex(source) FROM sessions WHERE id = :id;
UPDATE sessions
SET source = :replacement,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    device_id = (SELECT value FROM local_meta WHERE key = 'device_id')
WHERE id = :id AND instr(source, char(0)) > 0;
```

Run `engram cloud sync` after the local edit to retry the pending page.

**Data isn't appearing on another device**
- Verify that both URLs connect to the intended PostgreSQL database. Engram creates tables inside an existing database. A different existing database forms a separate sync target.
- Check the last sync time and errors on both sides (`engram cloud status` or `GET /api/sync/status`). For background sync, also check that each process was started in `auto` mode.
- Check that both devices use the same project name. If the repository has another path on the second computer, its memories arrive but stay invisible there. See [the same project on two computers](#9-namespace--tenant-isolation).
- Give it one full interval (default 30s) — or force it immediately, see below.

**Force a sync cycle manually:**
```bash
# CLI
engram cloud sync

# REST
curl -X POST http://localhost:4901/api/sync/trigger
curl http://localhost:4901/api/sync/status
```

**Two devices sharing one device id (a copied `engram.db`)**

Copying a database to another machine — a backup restore, a disk clone, a plain `cp` — used to duplicate the device id onto both installations. The pull filter is "not written by me", so with a shared id every row from the twin looks like an echo of this device's own push and is skipped, **in both directions**: the two installations sit there exchanging nothing while `engram cloud status` reports no error, because nothing failed.

Each installation now also records a fingerprint of the database file its id was minted for — hostname, resolved path, and the file's device and inode numbers. Older databases without a recorded fingerprint adopt the current fingerprint and keep their ID. A fingerprint that no longer matches means this file is not the one the id belongs to, and a fresh id is minted automatically, with every locally-owned row re-stamped onto it in the same transaction so nothing pending is stranded. Because the resolved path is part of the fingerprint, `mv` to a new path re-mints the id too — even within one filesystem, where device and inode are preserved.

A backup copied over the existing file with `cp` keeps path and inode, so the fingerprint cannot see it. On connecting, Engram therefore also compares the memories Postgres holds under this device's ID with the local ones. If one is missing here, or newer there and edited since this database last pushed, it mints a fresh ID and pulls everything again. A last push that is still to come was stamped by a clock that ran ahead and does not count. As soon as any Engram process on this device sees such a time, it notes that the next push must look through all edits of this device.

A spurious re-mint costs one new UUID and a log line; a missed collision is silent data divergence, which is why the check errs toward re-minting. `resetDeviceId()` in `@engram-ai-memory/core` triggers the same recovery explicitly.

**You can keep working offline.** A connection failure leaves local SQLite available. Once sync resumes, remote edits and archives are applied using the conflict rules above.

---

## 11. Limitations

- **No server-side search.** Sync replicates rows; it doesn't add `pgvector` or any server-side vector search. Semantic search still runs locally, against your local SQLite + vector index, on every device. With encryption enabled this is unavoidable rather than a gap — see [End-to-end encryption](#8-end-to-end-encryption).
- **Encryption is opt-in.** With default TLS and no passphrase, content is readable by the Postgres operator, including on an encrypted disk. Enable [end-to-end encryption](#8-end-to-end-encryption) to protect newly synced content fields.
- **The sync interval has a practical floor.** Every cycle costs a round trip and a transaction against Postgres; pushing `ENGRAM_SYNC_INTERVAL` very low mostly adds load without meaningfully improving propagation latency (the write-triggered debounce already covers the common case of "I just changed something, sync it soon").
