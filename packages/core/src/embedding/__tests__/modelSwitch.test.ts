/**
 * Moving a store to another model. Every `process_()` below is a fresh copy of
 * core with its own connection and its own active model, like the server, an AI
 * client and the CLI that share one database file.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const OLD = 'Xenova/all-MiniLM-L6-v2';
const NEW = 'Xenova/bge-base-en-v1.5';
const DIMENSIONS: Record<string, number> = { [OLD]: 384, [NEW]: 768 };

/** Texts embedded so far, and something to do before each. */
const engine = vi.hoisted(() => ({ texts: [] as string[], before: undefined as ((text: string) => void) | undefined, broken: '' }));

vi.mock('#transformers', () => ({
  env: {},
  pipeline: async (_task: string, model: string) => {
    if (model === engine.broken) throw new Error('fetch failed');
    // Words decide the place in the vector, and another model uses other places.
    return async (text: string) => {
      engine.before?.(text);
      if (text !== 'x') engine.texts.push(text);
      const data = new Float32Array(DIMENSIONS[model]!);
      for (const word of text.toLowerCase().match(/\w+/g) ?? []) {
        let place = model.length;
        for (const char of word) place = (place * 31 + char.charCodeAt(0)) % data.length;
        data[place]! += 1;
      }
      const length = Math.hypot(...data);
      return { data: data.map((value) => value / length) };
    };
  },
}));

let dir: string;
let dbPath: string;
const cleanups: (() => void)[] = [];

async function process_() {
  vi.resetModules();
  const core = await import('../../index.js');
  cleanups.push(() => core.closeDb());
  return core;
}

async function openBrain(core: Awaited<ReturnType<typeof process_>>) {
  const brain = new core.NeuralBrain({ dbPath, contradictionConfig: { enabled: false } });
  await brain.initialize();
  cleanups.unshift(() => brain.shutdown());
  return brain;
}

/** What `engram model switch` does, in a process of its own. */
async function switchTo(model: string, options: import('../modelSwitch.js').ModelSwitchOptions = {}) {
  const core = await process_();
  core.getDb(dbPath);
  try {
    return await core.switchStoredModel(model, { background: false, ...options });
  } finally {
    core.closeDb();
  }
}

interface Row { id: string; content: string; embedding: Buffer; embedding_dim: number; embedding_model: string | null; updated_at: string }
function query<T = Row>(sql: string, ...values: unknown[]): T[] {
  const db = new Database(dbPath);
  try {
    const statement = db.prepare(sql);
    return (statement.reader ? statement.all(...values) : (statement.run(...values), [])) as T[];
  } finally {
    db.close();
  }
}
const rows = () => query('SELECT * FROM memories ORDER BY rowid');
const models = () => [...new Set(rows().map((row) => row.embedding_model))];

const TEXTS = ['The kettle boils water', 'Trains leave every hour', 'Paint dries slowly in winter', 'Apples ripen in autumn'];

/** A store on the old model, and the brain that made it. */
async function oldStore() {
  const core = await process_();
  core.switchEmbeddingModel(OLD);
  const brain = await openBrain(core);
  for (const content of TEXTS) await brain.store({ content, type: 'semantic', concept: 'Note' });
  engine.texts.length = 0;
  return brain;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-switch-'));
  dbPath = path.join(dir, 'engram.db');
  vi.stubEnv('ENGRAM_EMBEDDING_MODEL', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  Object.assign(engine, { before: undefined, broken: '' });
  engine.texts.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('switchStoredModel', () => {
  it('lets other processes search the old vectors until the end, and the new ones from then on', async () => {
    const brain = await oldStore();
    const search = async () => (await brain.search('kettle water')).map((hit) => [hit.content, hit.embeddingModel]);
    const during: unknown[] = [];

    const result = await switchTo(NEW, { beforeSwap: async () => { during.push(await search(), models()); } });

    expect(result).toEqual({ changed: 4, calculated: 4 });
    expect(during).toEqual([[[TEXTS[0], OLD]], [OLD]]);
    expect(await search()).toEqual([[TEXTS[0], NEW]]);
    expect(brain.getEmbeddingModel()).toBe(NEW);
    expect(rows().every((row) => row.embedding.length === 768 * 2 && row.embedding_dim === 768)).toBe(true);
    // The text that is embedded is the one that storing embeds.
    expect(engine.texts).toContain(`Note: ${TEXTS[0]}`);
  });

  it('is followed by a process whose next call is an edit', async () => {
    const brain = await oldStore();
    await switchTo(NEW);
    await brain.updateMemory(rows()[1]!.id, { content: 'Trains leave twice a day' });
    expect(models()).toEqual([NEW]);
    expect((await brain.search('trains twice')).map((hit) => hit.content)).toEqual(['Trains leave twice a day']);
  });

  it.each(['embeddingStatus', 'reEmbed', 'rebuildIndex'] as const)('is followed by a process whose next call is %s', async (call) => {
    const brain = await oldStore();
    await switchTo(NEW);
    const result = await brain[call]();
    expect(result).toMatchObject({
      embeddingStatus: { currentModel: NEW, staleCount: 0, needsReEmbed: false }, reEmbed: { total: 0 }, rebuildIndex: { entryCount: 4 },
    }[call]);
    expect(models()).toEqual([NEW]);
    expect((await brain.search('kettle water')).map((hit) => hit.content)).toEqual([TEXTS[0]]);
  });

  // `during` moves the store while the text of this call is being calculated.
  it.each<[string, (brain: Awaited<ReturnType<typeof openBrain>>, during: () => void) => Promise<unknown>]>([
    ['a new memory', (brain, during) => { during(); return brain.store({ content: 'Bread rises overnight' }); }],
    ['a batch', (brain, during) => { during(); return brain.storeBatch([{ content: 'Bread rises overnight' }, { content: 'Snow melts in March' }]); }],
    ['a correction', (brain, during) => { during(); return brain.updateMemory(rows()[1]!.id, { content: 'Bread rises overnight' }); }],
    ['a full re-embed', async (brain, during) => { during(); await brain.reEmbed(false, 2); await brain.store({ content: 'Bread rises overnight' }); }],
  ])('leaves nothing on the old model when it comes during %s', async (_name, work) => {
    const brain = await oldStore();
    await switchTo(NEW);
    await switchTo(OLD); // Both are saved, so the next change needs no time.
    await brain.search('kettle');
    const other = new Database(dbPath);
    const moved = new Database(`${dbPath}.vectors-${encodeURIComponent(NEW)}`);
    const saved = new Map(moved.prepare('SELECT id, embedding FROM vectors').all().map((row) => Object.values(row as object) as [string, Buffer]));
    moved.close();
    await work(brain, () => {
      engine.before = () => {
        engine.before = undefined;
        // What the last step of the command does, in one transaction of another connection.
        other.transaction(() => {
          for (const [id, embedding] of saved) other.prepare('UPDATE memories SET embedding = ?, embedding_dim = 768, embedding_model = ? WHERE id = ?').run(embedding, NEW, id);
        })();
      };
    });
    other.close();
    expect(models()).toEqual([NEW]);
    expect((await brain.search('bread overnight')).map((hit) => hit.content)).toEqual(['Bread rises overnight']);
  });

  it('is followed by the typed stores', async () => {
    const brain = await oldStore();
    for (const [model, store] of [
      [NEW, () => brain.semantic.store({ content: 'Bread rises overnight', concept: 'Baking' })],
      [OLD, () => brain.episodic.store({ content: 'The oven was repaired' })],
      [NEW, () => brain.procedural.store({ content: 'Ovens', triggerPattern: 'oven is cold', actionPattern: 'call the electrician' })],
      [OLD, () => brain.semantic.update(rows()[0]!.id, { content: 'The kettle is broken' })],
    ] as const) {
      await switchTo(model);
      await store();
      expect(models()).toEqual([model]);
    }
    await switchTo(NEW);
    expect(await brain.procedural.getByTrigger('oven is cold')).toHaveLength(1);
  });

  it('is noticed by a process that was just opening the store', async () => {
    await oldStore();
    await switchTo(NEW);
    const core = await process_();
    // Between the choice of the model and the reading of the memories.
    const load = vi.spyOn(core.NeuralBrain.prototype as unknown as { resolveIndexPath(): string | undefined }, 'resolveIndexPath')
      .mockImplementationOnce(() => { query("UPDATE memories SET embedding_model = ?, embedding_dim = 384, embedding = zeroblob(768)", OLD); return undefined; });
    const brain = await openBrain(core);
    expect(load).toHaveBeenCalled();
    await brain.search('kettle');
    expect(brain.getEmbeddingModel()).toBe(OLD);
  });

  it.each(['damaged from the start', 'damaged further on'])('says that the memories are fine when the saved vectors are %s', async (where) => {
    await oldStore();
    await switchTo(NEW);
    await switchTo(OLD);
    const file = `${dbPath}.vectors-${encodeURIComponent(NEW)}`;
    const bytes = fs.readFileSync(file);
    bytes.fill(0x5a, where === 'damaged from the start' ? 0 : 4096);
    fs.writeFileSync(file, bytes);
    await expect(switchTo(NEW)).rejects.toThrow(`The file ${file} is damaged. It only holds calculated vectors: your memories are fine. Delete it`);
    expect(models()).toEqual([OLD]);
    fs.rmSync(file);
    expect(await switchTo(NEW)).toEqual({ changed: 4, calculated: 4 });
  });

  it('does not bring old vectors back from the saved index file', async () => {
    const brain = await oldStore();
    brain.saveIndex();
    await switchTo(NEW);
    const later = await openBrain(await process_());
    expect(later.getEmbeddingModel()).toBe(NEW);
    expect((await later.search('kettle water')).map((hit) => hit.content)).toEqual([TEXTS[0]]);
  });

  it('goes on after an interruption without calculating a memory twice', async () => {
    const brain = await oldStore();
    for (let i = 0; i < 16; i++) await brain.store({ content: `Extra${i} thing${i}` });
    engine.texts.length = 0;
    const before = rows();
    engine.before = () => { if (engine.texts.length === 17) throw new Error('stopped'); };

    await expect(switchTo(NEW)).rejects.toThrow('stopped');
    expect(rows()).toEqual(before);

    engine.before = undefined;
    const progress: number[] = [];
    const result = await switchTo(NEW, { onProgress: ({ done, total, share }) => progress.push(done, total, share) });
    expect(result).toEqual({ changed: 20, calculated: 4 });
    expect(progress).toEqual([0, 4, 0, 4, 4, 1]);
    expect(models()).toEqual([NEW]);
  });

  it('includes memories stored and edited before the change, and keeps their texts', async () => {
    const brain = await oldStore();
    const [, edited] = rows();
    let calls = 0;
    const result = await switchTo(NEW, {
      beforeSwap: async () => {
        if (calls++ > 0) return;
        await brain.updateMemory(edited!.id, { content: 'Ferries cross at noon' });
        await brain.store({ content: 'Bread rises overnight' });
      },
    });
    expect(result).toEqual({ changed: 5, calculated: 6 });
    expect(calls).toBe(2);
    expect(models()).toEqual([NEW]);
    expect((await brain.search('ferries noon')).map((hit) => hit.content)).toEqual(['Ferries cross at noon']);
    expect((await brain.search('bread overnight')).map((hit) => hit.content)).toEqual(['Bread rises overnight']);
    expect(rows().map((row) => row.content)).not.toContain(TEXTS[1]);
  });

  it('goes back to the very same vectors, and calculates only what changed since', async () => {
    const brain = await oldStore();
    const before = rows();
    await switchTo(NEW);
    await brain.updateMemory(before[2]!.id, { content: 'Ink dries fast' });
    await brain.store({ content: 'Snow melts in March' });
    engine.texts.length = 0;

    expect(await switchTo(OLD)).toEqual({ changed: 5, calculated: 2 });

    const after = rows();
    for (const i of [0, 1, 3]) {
      expect(after[i]!.embedding.equals(before[i]!.embedding)).toBe(true);
      expect(after[i]!.content).toBe(before[i]!.content);
    }
    expect(models()).toEqual([OLD]);
    expect(engine.texts.sort()).toEqual(['Note: Ink dries fast', 'Snow melts in March']);
    expect((await brain.search('ink fast')).map((hit) => hit.content)).toEqual(['Ink dries fast']);
  });

  it('leaves everything as it was when it must not change the store, and needs no time for the next try', async () => {
    await oldStore();
    const before = rows();
    await expect(switchTo(NEW, { beforeSwap: () => { throw new Error('restart the server first'); } }))
      .rejects.toThrow('restart the server first');
    expect(rows()).toEqual(before);
    expect(await switchTo(NEW)).toEqual({ changed: 4, calculated: 0 });
  });

  it('changes nothing when the new model cannot be loaded, also with all vectors saved', async () => {
    await oldStore();
    await switchTo(NEW);
    const before = rows();
    engine.broken = OLD;
    await expect(switchTo(OLD)).rejects.toThrow('fetch failed');
    expect(rows()).toEqual(before);
  });

  it('refuses a second run while one is working', async () => {
    await oldStore();
    let second: unknown;
    await switchTo(NEW, { beforeSwap: async () => { second = await switchTo(NEW).catch((err: Error) => err.message); } });
    expect(second).toContain('Another run of this command');
    expect(models()).toEqual([NEW]);
  });

  it('names the file when it cannot save beside the database', async () => {
    await oldStore();
    const file = `${dbPath}.vectors-${encodeURIComponent(NEW)}`;
    fs.mkdirSync(file);
    await expect(switchTo(NEW)).rejects.toThrow(file);
    expect(models()).toEqual([OLD]);
  });

  it('takes vectors that exist elsewhere if they are of the same text', async () => {
    await oldStore();
    const [first, second] = rows();
    const embedding = Buffer.alloc(768 * 2, 1);
    async function* known() {
      const row = { type: 'semantic' as const, concept: 'Note', triggerPattern: null, actionPattern: null, embedding };
      yield [{ ...row, id: first!.id, content: first!.content }, { ...row, id: second!.id, content: 'A newer text from elsewhere' }];
      yield [{ ...row, id: rows()[2]!.id, content: TEXTS[2]!, embedding: Buffer.alloc(10) }];
    }
    expect(await switchTo(NEW, { known: known() })).toEqual({ changed: 4, calculated: 3 });
    expect(rows()[0]!.embedding.equals(embedding)).toBe(true);
    expect(rows()[1]!.content).toBe(TEXTS[1]);
  });

  it('repairs rows without a model, leaves rows without a vector, and moves archived ones for a later sync', async () => {
    await oldStore();
    const [a, b, c] = rows();
    query('UPDATE memories SET embedding_model = NULL WHERE id = ?', a!.id);
    query('UPDATE memories SET embedding = NULL WHERE id = ?', b!.id);
    query("UPDATE memories SET archived_at = '2030-01-01T00:00:00.000Z' WHERE id = ?", c!.id);

    expect(await switchTo(NEW)).toEqual({ changed: 3, calculated: 3 });
    expect(rows().map((row) => row.embedding_model)).toEqual([NEW, OLD, NEW, NEW]);
    expect(rows()[1]!.embedding).toBeNull();
    expect(rows()[2]!.updated_at).toBe('2030-01-01T00:00:00.001Z');
    expect(query('SELECT * FROM local_meta WHERE key GLOB ?', 'sync_decay:*')).toEqual([]);

    query("INSERT INTO sync_state (id, device_id, created_at) VALUES ('target', 'd', '2026-01-01')");
    expect(await switchTo(OLD)).toEqual({ changed: 3, calculated: 1 });
    expect(query('SELECT key FROM local_meta WHERE key GLOB ?', 'sync_decay:*')).toEqual([{ key: 'sync_decay:target' }]);
  });

  it('dates the change one millisecond after the last edit, so that a later correction elsewhere wins', async () => {
    await oldStore();
    query("UPDATE memories SET updated_at = '2026-05-01T10:00:00.000Z', device_id = 'another'");
    await switchTo(NEW);
    const core = await process_();
    core.getDb(dbPath);
    expect(rows().every((row) => row.updated_at === '2026-05-01T10:00:00.001Z')).toBe(true);
    expect(query<{ device_id: string }>('SELECT DISTINCT device_id FROM memories')).toEqual([{ device_id: core.getDeviceId() }]);
  });

  it('works with one engine thread at the lowest priority unless told otherwise', async () => {
    await oldStore();
    const { InferenceSession } = (await import('onnxruntime-node')).default;
    const create = vi.spyOn(InferenceSession, 'create').mockResolvedValue({} as never);
    const priority = vi.spyOn(os, 'setPriority').mockImplementation(() => {});
    await switchTo(NEW, { background: true });
    expect(priority).toHaveBeenCalledWith(os.constants.priority.PRIORITY_LOW);

    const oneThread = { intraOpNumThreads: 1, interOpNumThreads: 1 };
    await InferenceSession.create('model.onnx');
    expect(create).toHaveBeenLastCalledWith('model.onnx', oneThread);
    // The engine ignores the options of a model in memory, so it gets a file for that moment.
    let contents: Buffer | undefined;
    create.mockImplementation((async (file: string) => { contents = fs.readFileSync(file); return {}; }) as never);
    await InferenceSession.create(Buffer.from('a model'), { executionProviders: ['cpu', 'wasm'] });
    expect(contents?.toString()).toBe('a model');
    expect(create).toHaveBeenLastCalledWith(expect.any(String), oneThread);
    expect(fs.existsSync(create.mock.lastCall![0] as unknown as string)).toBe(false);
  });
});

describe('storedModels', () => {
  it('tells which model is used and what can be restored', async () => {
    const empty = await process_();
    empty.getDb(dbPath);
    expect(empty.storedModels()).toEqual({ current: undefined, counts: [], saved: [], newerDefault: undefined });
    empty.closeDb();

    await oldStore();
    const old = await process_();
    old.getDb(dbPath);
    expect(old.storedModels()).toEqual({ current: OLD, counts: [{ model: OLD, count: 4 }], saved: [], newerDefault: old.DEFAULT_MODEL_ID });
    old.closeDb();

    await switchTo(NEW);
    query('UPDATE memories SET embedding_model = NULL WHERE id = ?', rows()[0]!.id);
    const moved = await process_();
    moved.getDb(dbPath);
    // Chosen by the user, so nothing to recommend.
    expect(moved.storedModels()).toEqual({
      current: NEW, counts: [{ model: NEW, count: 3 }, { model: null, count: 1 }], saved: [OLD], newerDefault: undefined,
    });
  });
});
