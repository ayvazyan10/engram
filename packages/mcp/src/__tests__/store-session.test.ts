/**
 * The session-summary writer must land in the namespace the user configured.
 *
 * `store-session` read only ENGRAM_SOURCE and the database path, so it always
 * wrote with `namespace: null` and built the non-namespaced index beside the
 * isolated one. With ENGRAM_NAMESPACE_MODE=isolated ENGRAM_NAMESPACE=work the
 * summary written by scripts/claude-code-hook.sh was invisible to the isolated
 * brain and visible to every other namespace — the opposite of isolation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { NeuralBrain, getDb, getEmbeddingModelId, closeDb, schema, statementDate } from '@engram-ai-memory/core';
import { cleanupTestDb } from '../test-helpers/cleanupTestDb.js';
import { resolveDbPath, readContent, storeSession } from '../store-session.ts';

const dbs: string[] = [];

function tempDb(name: string): string {
  const dbPath = path.join(os.tmpdir(), `engram-session-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  dbs.push(dbPath);
  return dbPath;
}

afterEach(() => {
  for (const db of dbs.splice(0)) cleanupTestDb(db);
});

/** Search a namespaced view of the same database file. */
async function searchAs(
  dbPath: string,
  namespaceMode: 'none' | 'filter' | 'isolated',
  namespace: string | undefined,
  query: string,
): Promise<string[]> {
  const brain = new NeuralBrain({ dbPath, namespaceMode, ...(namespace ? { namespace } : {}) });
  await brain.initialize();
  try {
    // Session summaries are tagged auto-stored, which default search skips.
    const results = await brain.search(query, { topK: 20, threshold: 0.1, tags: ['auto-stored'] });
    return results.map((m) => m.content);
  } finally {
    brain.shutdown();
  }
}

describe('resolveDbPath', () => {
  it('passes a configured path through byte-for-byte', () => {
    expect(resolveDbPath('/tmp/somewhere/engram.db')).toBe('/tmp/somewhere/engram.db');
  });

  it('expands ~ and a leading ~/ to the home directory', () => {
    expect(resolveDbPath('~', '/home/tester')).toBe('/home/tester');
    expect(resolveDbPath('~/.engram/engram.db', '/home/tester')).toBe(path.join('/home/tester', '.engram', 'engram.db'));
  });

  it('treats blank as unset — an empty string is a temp database that is deleted on close', () => {
    expect(resolveDbPath('', '/home/tester')).toBe(path.join('/home/tester', '.engram', 'engram.db'));
    expect(resolveDbPath('   ', '/home/tester')).toBe(path.join('/home/tester', '.engram', 'engram.db'));
    expect(resolveDbPath(undefined, '/home/tester')).toBe(path.join('/home/tester', '.engram', 'engram.db'));
  });
});

describe('readContent', () => {
  it('prefers the command line, joined so a multi-word summary survives', async () => {
    const content = await readContent(['node', 'store-session.js', 'a', 'session', 'summary'], emptyStdin());
    expect(content).toBe('a session summary');
  });

  it('falls back to stdin when no argument was given', async () => {
    const content = await readContent(['node', 'store-session.js'], stdinOf('  piped summary text  '));
    expect(content).toBe('piped summary text');
  });
});

async function* emptyStdin(): AsyncIterable<Buffer> {
  // nothing piped
}

async function* stdinOf(text: string): AsyncIterable<Buffer> {
  yield Buffer.from(text, 'utf8');
}

describe('the date of a session', () => {
  const rows = (dbPath: string) => {
    try { return getDb(dbPath).select().from(schema.memories).all(); } finally { closeDb(); }
  };
  const summary = 'Session summary: The billing API runs on port 4901.';

  it('is that of its last message, however late or often its window is closed', async () => {
    const env = { ENGRAM_DB_PATH: tempDb('ended'), ENGRAM_NAMESPACE_MODE: 'none', ENGRAM_SESSION_ENDED_AT: '2026-01-12T18:00:00.000Z' };
    await storeSession(summary, env);
    await storeSession(summary, env);
    const [row, ...others] = rows(env.ENGRAM_DB_PATH);
    expect(others).toEqual([]);
    expect(row!.createdAt > row!.eventAt!).toBe(true);
    expect(statementDate(row!)).toBe('2026-01-12T18:00:00.000Z');
  });

  it.each([undefined, '', 'yesterday'])('is today when the hook does not know it (%j)', async (at) => {
    const env = { ENGRAM_DB_PATH: tempDb('undated'), ENGRAM_NAMESPACE_MODE: 'none', ENGRAM_SESSION_ENDED_AT: at };
    await storeSession(summary, env);
    const [row] = rows(env.ENGRAM_DB_PATH);
    expect(statementDate(row!)).toBe(row!.createdAt);
  });
});

describe('storeSession in isolated mode', () => {
  it('stores a default session summary in the current project namespace', async () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engram-session-project-')));
    const dbPath = path.join(directory, 'memory.db');
    try {
      execFileSync('git', ['init', '--quiet', directory], { stdio: 'ignore' });
      vi.spyOn(process, 'cwd').mockReturnValue(directory);
      await storeSession('Implemented project scoped session memory', { ENGRAM_DB_PATH: dbPath });
      const rows = await getDb(dbPath).select().from(schema.memories);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        namespace: directory, content: 'Implemented project scoped session memory',
      });
      expect(JSON.parse(rows[0]!.tags)).toEqual(['session-summary', 'auto-stored', 'pending-distill']);
    } finally {
      vi.restoreAllMocks();
      closeDb();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('writes into the configured namespace, where the isolated brain can see it', async () => {
    const dbPath = tempDb('isolated');
    await storeSession('Refactored the sync engine and fixed the pull cursor', {
      ENGRAM_DB_PATH: dbPath,
      ENGRAM_NAMESPACE_MODE: 'isolated',
      ENGRAM_NAMESPACE: 'work',
    });

    const visible = await searchAs(dbPath, 'isolated', 'work', 'sync engine pull cursor');
    expect(visible.join('\n')).toContain('Refactored the sync engine');
  });

  it('does not leak the summary into a different isolated namespace', async () => {
    const dbPath = tempDb('leak');
    await storeSession('Private notes about the work namespace only', {
      ENGRAM_DB_PATH: dbPath,
      ENGRAM_NAMESPACE_MODE: 'isolated',
      ENGRAM_NAMESPACE: 'work',
    });

    const other = await searchAs(dbPath, 'isolated', 'personal', 'private notes work namespace');
    expect(other.join('\n')).not.toContain('Private notes about the work namespace');
  });

  it('still works with no namespace configured at all', async () => {
    const dbPath = tempDb('plain');
    await storeSession('A plain session summary with no namespace', {
      ENGRAM_DB_PATH: dbPath, ENGRAM_NAMESPACE_MODE: 'none',
    });

    const visible = await searchAs(dbPath, 'none', undefined, 'plain session summary');
    expect(visible.join('\n')).toContain('A plain session summary');
  });

  it('creates the database directory rather than failing on SQLITE_CANTOPEN', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-session-dir-'));
    const dbPath = path.join(dir, 'nested', 'deeper', 'engram.db');
    dbs.push(dbPath);

    await storeSession('A summary stored under a directory that did not exist', { ENGRAM_DB_PATH: dbPath });
    expect(fs.existsSync(dbPath)).toBe(true);
  });

  it('refuses an invalid namespace mode instead of silently writing to none', async () => {
    await expect(
      storeSession('A summary that must not be stored under a bogus mode', {
        ENGRAM_DB_PATH: tempDb('bogus'),
        ENGRAM_NAMESPACE_MODE: 'nonsense',
      }),
    ).rejects.toThrow(/ENGRAM_NAMESPACE_MODE/);
  });
});

/**
 * Run a built program as a hook does, from another folder than the project.
 * Not spawnSync: it stops this process, and Vitest fails the run with
 * «Timeout calling "onTaskUpdate"» once that adds up to 60 seconds.
 */
async function program(name: string, home: string, input: string, env: NodeJS.ProcessEnv) {
  const running = promisify(execFile)(process.execPath, [path.join(__dirname, '../../dist', name)], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, ENGRAM_DB_PATH: path.join(home, 'memory.db'), CLAUDE_CONFIG_DIR: '',
      ENGRAM_EMBEDDING_MODEL: getEmbeddingModelId(), ...env },
  });
  running.child.stdin!.end(input);
  // Rejects with the program's stderr when it exits with an error.
  expect((await running).stderr).not.toContain('failed');
}

describe('the programs of the plugin hooks', () => {
  let home: string;
  const rows = async () => (await getDb(path.join(home, 'memory.db')).select().from(schema.memories))
    .map(({ namespace, content, metadata }) => ({ namespace, content, key: JSON.parse(metadata).claudeMemoryFile }));
  const write = (folder: string, text: string) => {
    const file = path.join(home, folder, 'projects/-work/memory/deploy.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engram-programs-')));
    // The model is in the ordinary cache already.
    fs.mkdirSync(path.join(home, '.engram'));
    const models = path.join(process.env['ENGRAM_HOME'] || path.join(os.homedir(), '.engram'), 'models');
    if (fs.existsSync(models)) fs.symlinkSync(models, path.join(home, '.engram', 'models'));
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('take the project from ENGRAM_CWD, and a folder that is gone for no project', async () => {
    const project = path.join(home, "client's project");
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
    execFileSync('git', ['init', '--quiet', project], { stdio: 'ignore' });
    await program('store-session.js', home, 'Session summary: we keep the old queue', { ENGRAM_CWD: path.join(project, 'src') });
    await program('store-session.js', home, 'Session summary: the worktree is merged', { ENGRAM_CWD: path.join(project, 'gone') });
    await program('store-memory-file.js', home, write('.claude', 'Deploys go through the release branch.'), { ENGRAM_CWD: project });
    expect((await rows()).map((row) => row.namespace)).toEqual([project, null, project]);
  });

  it('keep the memory files of two Claude accounts apart', async () => {
    const env = { ENGRAM_NAMESPACE: 'test' };
    await program('store-memory-file.js', home, write('.claude', 'Private: short answers.'), env);
    const second = { ...env, CLAUDE_CONFIG_DIR: path.join(home, 'accounts/work') + '/' };
    const work = write('accounts/work', 'Work: invoices go to the blue queue.');
    await program('store-memory-file.js', home, work, second);
    await program('store-memory-file.js', home, write('accounts/work', 'Work: invoices go to the red queue.'), second);
    // The ordinary folder keeps its key, also when it is named explicitly.
    await program('store-memory-file.js', home, write('.claude', 'Private: long answers.'), { ...env, CLAUDE_CONFIG_DIR: path.join(home, '.claude') });
    expect(await rows()).toEqual([
      { namespace: 'test', content: 'Private: long answers.', key: '-work/memory/deploy.md' },
      { namespace: 'test', content: 'Work: invoices go to the red queue.', key: work },
    ]);
  });

  it.each([['accounts/work', ''], ['client/projects/app', 'accounts/work']])(
    'leave a file in %s alone with CLAUDE_CONFIG_DIR=%s', async (folder, configDir) => {
      await program('store-memory-file.js', home, write(folder, 'No memory of Claude Code.'), { CLAUDE_CONFIG_DIR: configDir && path.join(home, configDir) });
      expect(fs.existsSync(path.join(home, 'memory.db'))).toBe(false);
    });
});
