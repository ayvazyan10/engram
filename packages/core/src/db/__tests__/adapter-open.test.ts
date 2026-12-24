import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NeuralBrain } from '../../NeuralBrain.ts';
import { closeDb, getDatabaseConnection, getDb, schema } from '../index.ts';

vi.mock('../../embedding/Embedder.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../embedding/Embedder.ts')>(),
  embed: async () => new Float32Array(384).fill(1),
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
