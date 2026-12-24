/**
 * The session-summary writer must land in the namespace the user configured.
 *
 * `store-session` read only ENGRAM_SOURCE and the database path, so it always
 * wrote with `namespace: null` and built the non-namespaced index beside the
 * isolated one. With ENGRAM_NAMESPACE_MODE=isolated ENGRAM_NAMESPACE=work the
 * summary written by scripts/claude-code-hook.sh was invisible to the isolated
 * brain and visible to every other namespace — the opposite of isolation.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { NeuralBrain, getDb, closeDb, schema } from '@engram-ai-memory/core';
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

describe('engram-store-memory-file', () => {
  it.each([
    ['.claude', '', true],
    ['accounts/work', 'accounts/work/', true],
    ['.claude', 'accounts/work', true],
    ['accounts/work', '', false],
    ['client/projects/app', 'accounts/work', false],
  ])('mirrors a file in %s with CLAUDE_CONFIG_DIR=%s: %s', async (folder, configDir, mirrored) => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engram-memory-file-')));
    const file = path.join(home, folder, 'projects/-work/memory/deploy.md');
    const dbPath = path.join(home, 'memory.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'Deploys go through the release branch.');
    try {
      // The built program: it reads stdin and stores as soon as it starts.
      const result = spawnSync(process.execPath, [path.join(__dirname, '../../dist/store-memory-file.js')], {
        input: file, encoding: 'utf8', cwd: home,
        env: { ...process.env, ENGRAM_DB_PATH: dbPath, ENGRAM_NAMESPACE: 'test', CLAUDE_CONFIG_DIR: configDir && path.join(home, configDir) + (configDir.endsWith('/') ? '/' : '') },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(fs.existsSync(dbPath)).toBe(mirrored);
      if (!mirrored) return;
      const rows = await getDb(dbPath).select().from(schema.memories);
      expect(rows.map((row) => JSON.parse(row.metadata))).toEqual([{ claudeMemoryFile: '-work/memory/deploy.md' }]);
      expect(JSON.parse(rows[0]!.tags)).toEqual(['memory-file', 'memory-file:deploy.md']);
    } finally {
      closeDb();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
