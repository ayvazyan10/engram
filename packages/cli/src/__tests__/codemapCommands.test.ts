/**
 * Protect the map CLI's shared namespace and database, usage reporting,
 * and coexistence with other tools in the post-commit hook.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { CodeMap } from '@engram-ai-memory/core';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerMapCommands } from '../codemapCommands.js';

describe('engram map', () => {
  let tmp: string;
  let repo: string;
  let db: string;
  let hook: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engram-map-')));
    repo = path.join(tmp, 'repo');
    db = path.join(tmp, 'codemap.db');
    hook = path.join(repo, '.git', 'hooks', 'post-commit');
    vi.stubEnv('ENGRAM_NAMESPACE', undefined);
    // Keep Git from redirecting hook writes to a shared core.hooksPath.
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(tmp, 'gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    execFileSync('git', ['init', '-q', repo], { timeout: 5000 });
    fs.writeFileSync(path.join(repo, 'math.ts'), 'export function twice(n: number) { return n * 2; }\n');
    fs.writeFileSync(path.join(repo, 'main.ts'),
      "import { twice } from './math.js';\nexport function run() { return twice(3); }\n");
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function map(...args: string[]) {
    const program = new Command().exitOverride();
    registerMapCommands(program, () => path.join(tmp, 'engram.db'));
    return program.parseAsync(['node', 'engram', 'map', ...args]);
  }

  it('indexes both files under the real repo root and persists cross-file calls', async () => {
    await map('index', repo);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(
      `Indexed ${repo}: 2 files seen, 2 parsed,`,
    ));
    expect(fs.existsSync(db)).toBe(true);
    const codeMap = CodeMap.open(db);
    try {
      const { callers } = codeMap.whoCalls({ namespace: repo, symbol: 'twice' });
      expect(callers).toMatchObject([{ node: { name: 'run', path: 'main.ts' } }]);
    } finally {
      codeMap.close();
    }
  });

  it('honours ENGRAM_NAMESPACE and re-indexes only the file passed to --files', async () => {
    vi.stubEnv('ENGRAM_NAMESPACE', 'custom');
    await map('index', repo);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Indexed custom: 2 files seen'));
    const file = path.join(repo, 'main.ts');
    fs.appendFileSync(file, 'run();\n');
    await map('index', repo, '--files', file);
    expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining(
      'Indexed custom: 1 files seen, 1 parsed,',
    ));
  });

  it('re-links in-scope memories after indexing, only when the memory database exists', async () => {
    fs.mkdirSync(path.join(repo, 'lib'));
    fs.writeFileSync(path.join(repo, 'lib', 'shared.ts'), 'export const shared = 1;\n');
    await map('index', repo);
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Linked'));

    const memories = new DatabaseSync(path.join(tmp, 'engram.db'));
    memories.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT NOT NULL, namespace TEXT, archived_at TEXT)');
    const add = memories.prepare('INSERT INTO memories VALUES (?, ?, ?, ?)');
    add.run('project', 'see ./math.ts and ./main.ts', repo, null);
    add.run('legacy', 'see repo/main.ts', 'repo', null);
    add.run('global', 'see lib/shared.ts and ./math.ts', null, null);
    add.run('archived', 'see ./math.ts', repo, '2026-01-01');
    add.run('foreign', 'see ./math.ts', 'elsewhere', null);
    memories.close();

    await map('index', repo);
    expect(console.log).toHaveBeenLastCalledWith('Linked 3 memories (4 refs)');
    const codeMap = CodeMap.open(db);
    try {
      const ids = codeMap.memoryRefsFor(repo, ['math.ts', 'main.ts', 'lib/shared.ts'], [])
        .map((r) => `${r.memoryId}:${r.path}`).sort();
      expect(ids).toEqual(['global:lib/shared.ts', 'legacy:main.ts', 'project:main.ts', 'project:math.ts']);
    } finally {
      codeMap.close();
    }
  });

  it('rejects a directory outside git', async () => {
    await expect(map('index', tmp)).rejects.toThrow(/not inside a git repository/);
  });

  it('remembers a no without indexing, then enables, disables and restores one namespace', async () => {
    await map('off', repo);
    expect(fs.existsSync(hook)).toBe(false);
    expect(CodeMap.projectCounts(db, repo)).toBeNull();
    expect(CodeMap.projectCounts(db, 'other')).toBeUndefined();
    const codeMap = CodeMap.open(db);
    try {
      expect(codeMap.outline({ namespace: repo }).node).toBeFalsy();
      fs.writeFileSync(hook, '#!/bin/sh\necho foreign\n');
      await map('on', repo);
      expect(CodeMap.projectCounts(db, repo)).toEqual({ files: 2, symbols: 2 });
      expect(fs.readFileSync(hook, 'utf8')).toContain(' map index --files ');
      await map('off', repo);
      expect(fs.readFileSync(hook, 'utf8').trimEnd()).toBe('#!/bin/sh\necho foreign');
      expect(CodeMap.projectCounts(db, repo)).toBeNull();
      expect(codeMap.where({ namespace: repo, name: 'twice' }).nodes).toHaveLength(1);
      await map('on', repo);
      expect(codeMap.isDeclined(repo)).toBe(false);
      expect(fs.readFileSync(hook, 'utf8')).toContain(' map index --files ');
    } finally {
      codeMap.close();
    }
  });

  it('installs one executable block and removes it without losing the existing hook', async () => {
    const foreign = '#!/bin/sh\necho foreign\n';
    fs.writeFileSync(hook, foreign);
    await map('hook', 'install', repo);
    await map('hook', 'install', repo);
    const installed = fs.readFileSync(hook, 'utf8');
    expect(installed.startsWith(foreign)).toBe(true);
    expect(installed.match(/# >>> engram code map >>>/g)).toHaveLength(1);
    expect(installed.match(/# <<< engram code map <<</g)).toHaveLength(1);
    expect(installed).toContain(`'${process.execPath}'`);
    expect(installed).toContain(' map index --files ');
    expect(fs.statSync(hook).mode & 0o111).not.toBe(0);

    await map('hook', 'uninstall', repo);
    expect(fs.readFileSync(hook, 'utf8').trimEnd()).toBe(foreign.trimEnd());
  });

  it('allows uninstall without a hook and creates a shell script on install', async () => {
    await map('hook', 'uninstall', repo);
    expect(fs.existsSync(hook)).toBe(false);
    await map('hook', 'install', repo);
    expect(fs.readFileSync(hook, 'utf8')).toMatch(/^#!\/bin\/sh\n/);
  });

  it('reports missing indexes, unused indexes and recorded calls', async () => {
    await map('stats', repo);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Not indexed yet'));

    await map('index', repo);
    vi.mocked(console.log).mockClear();
    await map('stats', repo);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Modules:'));
    expect(console.log).toHaveBeenCalledWith('No code_map calls yet.');

    const codeMap = CodeMap.open(db);
    try {
      codeMap.logUsage({
        namespace: repo, op: 'hint', query: '', hit: true, resultCount: 2, latencyMs: 3, client: 'hook:prompt',
      });
      codeMap.logUsage({
        namespace: repo, op: 'where', query: 'twice', hit: true, resultCount: 1, latencyMs: 7,
      });
    } finally {
      codeMap.close();
    }
    await map('stats', repo);
    expect(console.log).toHaveBeenCalledWith('  Hints shown: 1  avg 3 ms');
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(
      /^\s*where\s+calls 1\s+hits 1\s+avg 7 ms$/,
    ));
  });
});
