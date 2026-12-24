import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { NeuralBrain } from '../../NeuralBrain.ts';
import { getDeviceId } from '../../sync/deviceId.ts';
import { closeDb, getDatabaseConnection, getDb, schema } from '../index.ts';

const gate = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined }));

vi.mock('../../embedding/Embedder.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../embedding/Embedder.ts')>(),
  embed: async () => {
    await gate.wait;
    return new Float32Array(384).fill(1);
  },
  embedBatch: async (texts: string[]) => {
    await gate.wait;
    return texts.map(() => new Float32Array(384).fill(1));
  },
}));

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-open-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('ENGRAM_DB_PATH', '');
});
afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it('refuses a second database in one process and keeps the first one in use', async () => {
  const alice = new NeuralBrain({ dbPath: path.join(home, 'alice.db') });
  await alice.initialize();
  const bob = new NeuralBrain({ dbPath: path.join(home, 'bob.db') });
  await expect(bob.initialize()).rejects.toThrow(/already uses the database .*alice\.db/);
  expect(fs.existsSync(path.join(home, 'bob.db'))).toBe(false);

  // Another name for the same file is not a second database.
  fs.symlinkSync(path.join(home, 'alice.db'), path.join(home, 'link.db'));
  const twin = new NeuralBrain({ dbPath: path.join(home, 'link.db') });
  await twin.initialize();
  twin.shutdown();
  await alice.store({ content: 'Alice likes tea' });
  expect(fs.realpathSync(getDatabaseConnection().path)).toBe(fs.realpathSync(path.join(home, 'alice.db')));
  expect(getDb().select().from(schema.memories).all()).toHaveLength(1);
  expect(fs.existsSync(path.join(home, '.engram'))).toBe(false);

  alice.shutdown();
  await bob.initialize();
  expect((await bob.stats()).total).toBe(0);
  bob.shutdown();
});

it.each(['dbPath', 'ENGRAM_INDEX_PATH'])('expands ~/ for the index file given through %s', async (how) => {
  if (how === 'ENGRAM_INDEX_PATH') vi.stubEnv(how, '~/test.db.index');
  const brain = new NeuralBrain({ dbPath: how === 'dbPath' ? '~/test.db' : path.join(home, 'other.db') });
  await brain.initialize();
  brain.shutdown();
  expect(fs.existsSync(path.join(home, 'test.db.index'))).toBe(true);
  expect(fs.existsSync('~')).toBe(false);
});

/** Holds back every embedding until it is released, so that something can happen in between. */
function holdEmbedding(): () => void {
  let release!: () => void;
  gate.wait = new Promise<void>((resolve) => { release = () => { gate.wait = undefined; resolve(); }; });
  return release;
}

it('keeps the shared database open for a second brain when the first one shuts down', async () => {
  const dbPath = path.join(home, 'shared.db');
  const a = new NeuralBrain({ dbPath, namespaceMode: 'isolated', namespace: 'a' });
  const b = new NeuralBrain({ dbPath, namespaceMode: 'isolated', namespace: 'b' });
  await a.initialize();
  await b.initialize();
  const { memory } = await b.store({ content: 'Project b ships on Friday.', type: 'semantic' });

  for (const run of [
    () => b.search('when does project b ship?').then((hits) => hits.length),
    () => b.recall('when does project b ship?').then((result) => result.memories.length),
    () => b.updateMemory(memory.id, { content: 'Project b ships on Monday.' }).then(() => 1),
    () => b.semantic.store({ content: 'Project b has two editors.', concept: 'Editors' }).then(() => 1),
  ]) {
    await a.initialize();
    const release = holdEmbedding();
    const running = run();
    await new Promise((resolve) => setTimeout(resolve, 5));
    a.shutdown();
    release();
    expect(await running).toBe(1);
  }
  expect((await b.stats()).total).toBe(2);
  expect(fs.existsSync(path.join(home, '.engram'))).toBe(false);
  b.shutdown();
});

it('fails a call that is still running when its brain shuts down, without opening another database', async () => {
  const brain = new NeuralBrain({ dbPath: path.join(home, 'own.db') });
  await brain.initialize();
  const { memory } = await brain.store({ content: 'The customer number of Anna is 4711.', type: 'semantic' });
  for (const run of [
    () => brain.search('customer number'),
    () => brain.recall('customer number'),
    () => brain.explainRecall('customer number'),
    () => brain.store({ content: 'The customer number of Bert is 4712.' }),
    () => brain.updateMemory(memory.id, { content: 'The customer number of Anna is 4713.' }),
    () => brain.reEmbed(false),
    () => brain.semantic.store({ content: 'Bert pays by card.', concept: 'Payment' }),
  ]) {
    await brain.initialize();
    const release = holdEmbedding();
    const running = run().then(() => 'answered', () => 'refused');
    await new Promise((resolve) => setTimeout(resolve, 5));
    brain.shutdown();
    release();
    expect(await running).toBe('refused');
    expect(fs.existsSync(path.join(home, '.engram'))).toBe(false);
  }
  // A read that is stopped in the middle of its stream does not reopen anything either.
  await brain.initialize();
  const stream = brain.recallStream('customer number');
  expect((await stream.next()).value).toMatchObject({ phase: 'vector' });
  brain.shutdown();
  await expect(stream.next()).rejects.toThrow();
  expect(() => getDb()).toThrow(/closed/);

  // The next brain, on this or on the default file, starts as usual.
  await brain.initialize();
  expect((await brain.stats()).total).toBe(1);
  brain.shutdown();
  const other = new NeuralBrain();
  await other.initialize();
  expect(getDatabaseConnection().path).toBe(path.join(home, '.engram', 'engram.db'));
  other.shutdown();
});

it('protects the facts that 0.20 stored as events, once', () => {
  const at = '2026-12-01T10:00:00.000Z';
  const db = getDb();
  const row = (id: string, given: Partial<typeof schema.memories.$inferInsert> = {}) => db.insert(schema.memories).values({
    id, type: 'episodic', content: id, source: 'codex', createdAt: at, updatedAt: at, deviceId: 'device', ...given,
  }).run();
  row('fact', { tags: '["allergy"]' });
  row('no-source', { source: null });
  row('session', { tags: '["session-summary","auto-stored","pending-distill"]' });
  row('hook', { source: 'claude-code' });
  row('odd-date', { updatedAt: 'long ago' });
  // Stored while the clock ran ahead and corrected after it was put right. Another computer sends its own corrections.
  row('ahead', { createdAt: '2026-12-01T12:00:00.000Z', deviceId: getDeviceId() });
  row('ahead-elsewhere', { createdAt: '2026-12-01T12:00:00.000Z' });
  row('pinned', { tags: '["pinned"]' });
  row('archived', { archivedAt: at });
  row('semantic', { type: 'semantic' });
  db.insert(schema.syncState).values({ id: 'cloud', deviceId: 'device', lastPushAt: '2026-12-20T00:00:00.000Z', createdAt: at }).run();
  db.delete(schema.localMeta).where(eq(schema.localMeta.key, 'untyped_events_protected_v1')).run();
  closeDb();

  const read = () => Object.fromEntries(getDb().select().from(schema.memories).all()
    .map((m) => [m.id, [m.tags, m.updatedAt, m.deviceId].join(' ')]));
  const untouched = (tags = '[]') => `${tags} ${at} device`;
  // One millisecond later wins over the copy in the cloud, but not over an edit on another computer.
  expect(read()).toEqual({
    fact: '["allergy","protected"] 2026-12-01T10:00:00.001Z ',
    'no-source': '["protected"] 2026-12-01T10:00:00.001Z ',
    'odd-date': '["protected"] long ago ',
    ahead: '["protected"] 2026-12-01T12:00:00.002Z ',
    'ahead-elsewhere': '["protected"] 2026-12-01T10:00:00.001Z ',
    session: untouched('["session-summary","auto-stored","pending-distill"]'),
    hook: untouched(), pinned: untouched('["pinned"]'), archived: untouched(), semantic: untouched(),
  });
  expect(JSON.parse(getDb().select().from(schema.localMeta).where(eq(schema.localMeta.key, 'sync_decay:cloud')).get()!.value)[0])
    .toBe('2026-12-01T10:00:00.001Z');

  // An event stored from now on fades as before.
  getDb().insert(schema.memories).values({ id: 'event', type: 'episodic', content: 'event', createdAt: at, updatedAt: at, deviceId: 'device' }).run();
  closeDb();
  expect(read()['event']).toBe(untouched());
});
