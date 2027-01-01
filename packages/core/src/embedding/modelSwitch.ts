/**
 * Move a whole store to another embedding model, and back.
 *
 * The new vectors are calculated into a file beside the database, one per
 * model, while every process goes on searching with the old ones. Only when
 * none is missing are all rows changed, in one transaction. The vectors they
 * had are saved the same way first, so going back calculates nothing again.
 */

import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Database as SqliteHandle } from 'better-sqlite3';
import { getDatabaseConnection } from '../db/index.js';
import type { Memory } from '../db/schema.js';
import { getDeviceId } from '../sync/deviceId.js';
import { DEFAULT_MODEL_ID, embed, embedBatch, getEmbeddingModelId, memoryEmbeddingText, packFP16, switchEmbeddingModel } from './Embedder.js';

/** What new stores got before the present default. */
const EARLIER_DEFAULTS = ['Xenova/all-MiniLM-L6-v2', 'Xenova/paraphrase-multilingual-MiniLM-L12-v2'];
/** Rows calculated between two saves. */
const BATCH_SIZE = 8;

type EmbeddedText = Pick<Memory, 'id' | 'type' | 'content' | 'concept' | 'triggerPattern' | 'actionPattern' | 'embedding'>;

const textHash = (memory: EmbeddedText): string =>
  createHash('sha256').update(memoryEmbeddingText(memory)).digest('hex');

const sqlite = (): SqliteHandle => getDatabaseConnection().db.$client as SqliteHandle;

/** The file name carries the model, in characters that every file system takes. */
const vectorsPrefix = (): string => `${path.resolve(getDatabaseConnection().path)}.vectors-`;

/** The saved vectors of one model. Only one process can have them open. */
function openVectors(model: string) {
  // Lazy for the same reason as in db/adapter.ts.
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- see above
  const Database = require('better-sqlite3');
  const file = vectorsPrefix() + encodeURIComponent(model);
  /** SQLite's own words would read as if the memories were damaged. */
  const damaged = (err: unknown): Error | undefined => /^SQLITE_(CORRUPT|NOTADB)/.test(String((err as { code?: string }).code))
    ? new Error(`The file ${file} is damaged. It only holds calculated vectors: your memories are fine. Delete it and run the command again.`)
    : undefined;
  const reading = <T>(work: () => T): T => {
    try { return work(); } catch (err) { throw damaged(err) ?? err; }
  };
  let db: SqliteHandle | undefined;
  try {
    db = new Database(file, { timeout: 1000 }) as SqliteHandle;
    // The lock stays until the file is closed, or the process ends in any way.
    db.pragma('locking_mode = EXCLUSIVE');
    db.exec(`BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS vectors (id TEXT PRIMARY KEY, text_hash TEXT NOT NULL, embedding BLOB NOT NULL);
      COMMIT`);
    fs.chmodSync(file, 0o600);
  } catch (err) {
    db?.close();
    if (String((err as { code?: string }).code).startsWith('SQLITE_BUSY')) {
      throw new Error('Another run of this command is still working on this store. Wait for it, or stop it first.');
    }
    throw damaged(err) ?? new Error(`Cannot use ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const insert = db.prepare('INSERT OR REPLACE INTO vectors VALUES (?, ?, ?)');
  const select = db.prepare('SELECT embedding FROM vectors WHERE id = ? AND text_hash = ? AND length(embedding) = ?').pluck();
  const saveAll = db.transaction((rows: EmbeddedText[]) => {
    for (const row of rows) insert.run(row.id, textHash(row), row.embedding);
  });
  return {
    save: (rows: EmbeddedText[]) => reading(() => saveAll(rows)),
    /** The vector of this very text, or undefined. */
    find: (row: EmbeddedText, dimension: number) => reading(() => select.get(row.id, textHash(row), dimension * 2) as Buffer | undefined),
    close: () => { db.close(); },
  };
}

/**
 * Embedded rows that do not use this model. Archived ones too: nothing searches
 * them, but a sync database takes one model only, and the store may join one later.
 */
function rowsToChange(model: string, dimension: number): (EmbeddedText & { model: string | null })[] {
  return sqlite().prepare(`
    SELECT id, type, content, concept, trigger_pattern AS triggerPattern, action_pattern AS actionPattern,
      embedding, embedding_model AS model
    FROM memories
    WHERE embedding IS NOT NULL AND (embedding_model IS NOT ? OR length(embedding) <> ?)
    ORDER BY rowid
  `).all(model, dimension * 2) as (EmbeddedText & { model: string | null })[];
}

/**
 * Give every row its saved vector, all of them or none. Returns the number of
 * rows, or undefined when a text was stored or changed since and has no vector.
 */
function swap(model: string, dimension: number, vectors: ReturnType<typeof openVectors>): number | undefined {
  getDeviceId(); // The statement below needs one to exist.
  return sqlite().transaction(() => {
    const rows = rowsToChange(model, dimension);
    const replacements = rows.map((row) => vectors.find(row, dimension));
    if (replacements.includes(undefined)) return undefined;

    for (const old of new Set(rows.map((row) => row.model))) {
      // Nobody searched vectors without a model, and these have a wrong length.
      if (old === null || old === model) continue;
      const saved = openVectors(old);
      try {
        saved.save(rows.filter((row) => row.model === old));
      } finally {
        saved.close();
      }
    }

    // One millisecond later, so that the row wins over its copy in a sync
    // database but over no correction made on another computer.
    const update = sqlite().prepare(`
      UPDATE memories SET embedding = ?, embedding_dim = ?, embedding_model = ?,
        updated_at = coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', max(updated_at, coalesce(archived_at, '')), '+0.001 seconds'), updated_at),
        device_id = (SELECT value FROM local_meta WHERE key = 'device_id')
      WHERE id = ?
    `);
    rows.forEach((row, i) => update.run(replacements[i], dimension, model, row.id));
    // The next push looks through everything, as rescanAfterClockFault in sync/cursor.ts makes it do.
    if (rows.length > 0) {
      sqlite().exec(`
        INSERT INTO local_meta (key, value)
        SELECT 'sync_decay:' || id, json_array('1970-01-01T00:00:00.000Z', random()) FROM sync_state WHERE id IS NOT NULL
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `);
    }
    return rows.length;
  }).immediate();
}

/** One engine thread and the lowest priority, for the rest of this process. */
async function stayInBackground(): Promise<void> {
  // Before the model loads: its thread takes over the priority.
  os.setPriority(os.constants.priority.PRIORITY_LOW);
  // The thread count is fixed when a session is created, and the bundled runtime passes none.
  const runtime = await import('onnxruntime-node');
  const { InferenceSession } = runtime.default ?? runtime; // As in Embedder.ts.
  const create = InferenceSession.create.bind(InferenceSession);
  const oneThread = { intraOpNumThreads: 1, interOpNumThreads: 1 };
  Object.assign(InferenceSession, {
    create: async (model: string | Uint8Array) => {
      if (typeof model === 'string') return create(model, oneThread);
      // onnxruntime-node 1.14 ignores the options of a model that is not a file.
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'engram-model-'));
      try {
        const file = path.join(dir, 'model.onnx');
        await fs.promises.writeFile(file, model);
        return await create(file, oneThread);
      } finally {
        await fs.promises.rm(dir, { recursive: true, force: true });
      }
    },
  });
}

export interface ModelSwitchProgress {
  /** Memories to calculate in this pass, and how many are done. */
  total: number;
  done: number;
  /** The same as a share of the text, 0 to 1: a long memory takes longer than a short one. */
  share: number;
}

export interface ModelSwitchOptions {
  /** Memories that already carry vectors of this model, such as those in the sync database. Read only when some are missing. */
  known?: AsyncIterable<EmbeddedText[]>;
  onProgress?: (progress: ModelSwitchProgress) => void;
  /** Runs right before the rows change. Throw to leave the store as it is; the calculated vectors stay saved. */
  beforeSwap?: () => void | Promise<void>;
  /** Use one thread at the lowest priority. Default true. It lasts for the whole process. */
  background?: boolean;
}

/** Move the open database to `model`. Until the last step nothing in it changes, and a stopped run goes on where it was. */
export async function switchStoredModel(model: string, options: ModelSwitchOptions = {}): Promise<{ changed: number; calculated: number }> {
  sqlite().exec('UPDATE memories SET id = id WHERE false'); // A database that is read-only fails now, not after all the work.
  if (options.background !== false) await stayInBackground();
  if (getEmbeddingModelId() !== model) switchEmbeddingModel(model);
  // Also when nothing is missing: a model that does not load here must not become the one of the store.
  const { length: dimension } = await embed('x', model).catch((err: unknown) => {
    throw new Error(`Cannot load the model ${model}: ${err instanceof Error ? err.message : String(err)}`);
  });
  const vectors = openVectors(model);
  try {
    const missing = () => rowsToChange(model, dimension).filter((row) => !vectors.find(row, dimension));

    if (options.known && missing().length > 0) {
      for await (const rows of options.known) vectors.save(rows.filter((row) => row.embedding));
    }

    for (let calculated = 0; ;) {
      const rows = missing();
      if (rows.length > 0) {
        const sizes = rows.map((row) => memoryEmbeddingText(row).length + 1);
        const size = sizes.reduce((sum, n) => sum + n, 0);
        options.onProgress?.({ total: rows.length, done: 0, share: 0 });
        for (let i = 0, doneSize = 0; i < rows.length; i += BATCH_SIZE) {
          const batch = rows.slice(i, i + BATCH_SIZE);
          const embedded = await embedBatch(batch.map(memoryEmbeddingText), model);
          vectors.save(batch.map((row, j) => ({ ...row, embedding: packFP16(embedded[j]!) })));
          calculated += batch.length;
          for (const n of sizes.slice(i, i + batch.length)) doneSize += n;
          options.onProgress?.({ total: rows.length, done: i + batch.length, share: doneSize / size });
        }
      }
      if (rowsToChange(model, dimension).length === 0) return { changed: 0, calculated };
      await options.beforeSwap?.();
      const changed = swap(model, dimension, vectors);
      if (changed !== undefined) return { changed, calculated };
    }
  } finally {
    vectors.close();
  }
}

export interface StoredModels {
  /** The model that the store is searched with: the most frequent one. Undefined for a store without vectors. */
  current?: string;
  /** Live memories per model. Null: made before models were recorded. */
  counts: { model: string | null; count: number }[];
  /** Other models whose vectors are saved beside the database. */
  saved: string[];
  /** The default of this version, when the store still has the one of an earlier version. */
  newerDefault?: string;
}

/** Which models the open database uses, and which it can go back to. */
export function storedModels(): StoredModels {
  const counts = sqlite().prepare(`
    SELECT embedding_model AS model, count(*) AS count FROM memories
    WHERE archived_at IS NULL AND embedding IS NOT NULL GROUP BY embedding_model ORDER BY count(*) DESC, embedding_model
  `).all() as StoredModels['counts'];
  const current = counts.find(({ model }) => model !== null)?.model ?? (counts.length > 0 ? EARLIER_DEFAULTS[0] : undefined);
  const prefix = vectorsPrefix();
  const saved = fs.readdirSync(path.dirname(prefix))
    .filter((name) => name.startsWith(path.basename(prefix)) && !name.endsWith('-journal'))
    .map((name) => decodeURIComponent(name.slice(path.basename(prefix).length)))
    .filter((model) => model !== current);
  return {
    current, counts, saved,
    newerDefault: current && current !== DEFAULT_MODEL_ID && EARLIER_DEFAULTS.includes(current) ? DEFAULT_MODEL_ID : undefined,
  };
}
