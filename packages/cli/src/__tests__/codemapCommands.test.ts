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
      expect(CodeMap.projectCounts(db, repo)).toEqual({ files: 2, symbols: 2, root: repo });
      expect(fs.readFileSync(hook, 'utf8')).toContain(` map index '${repo}'`);
      await map('off', repo);
      expect(fs.readFileSync(hook, 'utf8').trimEnd()).toBe('#!/bin/sh\necho foreign');
      expect(CodeMap.projectCounts(db, repo)).toBeNull();
      expect(codeMap.where({ namespace: repo, name: 'twice' }).nodes).toHaveLength(1);
      await map('on', repo);
      expect(codeMap.isDeclined(repo)).toBe(false);
      expect(fs.readFileSync(hook, 'utf8')).toContain(` map index '${repo}'`);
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
    expect(installed).toContain(`(ENGRAM_DB_PATH='${path.join(tmp, 'engram.db')}' '${process.execPath}' '${fs.realpathSync(process.argv[1]!)}' map index '${repo}') </dev/null >/dev/null 2>&1 &`);
    expect(installed).not.toMatch(/--files|diff-tree/);
    expect(fs.statSync(hook).mode & 0o111).not.toBe(0);

    await map('hook', 'uninstall', repo);
    expect(fs.readFileSync(hook, 'utf8').trimEnd()).toBe(foreign.trimEnd());
  });

  it('replaces an old block and skips rebase and cherry-pick steps without skipping other hooks', async () => {
    fs.writeFileSync(hook, '#!/bin/sh\n\n# >>> engram code map >>>\necho old\n# <<< engram code map <<<\n');
    await map('hook', 'install', repo);
    const script = fs.readFileSync(hook, 'utf8').replace(/^\s*\(ENGRAM_DB_PATH=.*&$/m, '\necho index') + 'echo after\n';
    const gitDir = path.join(repo, '.git');
    for (const state of ['rebase-merge', 'rebase-apply', 'sequencer', 'CHERRY_PICK_HEAD']) {
      const file = path.join(gitDir, state);
      if (state === 'CHERRY_PICK_HEAD') fs.writeFileSync(file, 'commit');
      else fs.mkdirSync(file);
      expect(execFileSync('sh', ['-c', script], { cwd: repo, encoding: 'utf8' })).toBe('after\n');
      fs.rmSync(file, { recursive: true });
    }
    expect(execFileSync('sh', ['-c', script], { cwd: repo, encoding: 'utf8' })).toBe('index\nafter\n');
  });

  it('allows uninstall without a hook and creates a shell script on install', async () => {
    await map('hook', 'uninstall', repo);
    expect(fs.existsSync(hook)).toBe(false);
    await map('hook', 'install', repo);
    expect(fs.readFileSync(hook, 'utf8')).toMatch(/^#!\/bin\/sh\n/);
  });

  it('pins the main checkout even for a linked worktree and a custom namespace', async () => {
    const linked = path.join(tmp, 'second');
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { timeout: 5000 });
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
    git('worktree', 'add', '-q', '--detach', linked);
    fs.writeFileSync(path.join(linked, 'math.ts'), 'function unrelated() {}');
    await map('index', linked);
    expect(CodeMap.projectCounts(db, repo)).toMatchObject({ root: repo });
    vi.stubEnv('ENGRAM_NAMESPACE', "team's map");
    await map('on', linked);
    const script = fs.readFileSync(hook, 'utf8');
    expect(script).toContain("ENGRAM_NAMESPACE='team'\\''s map'");
    expect(script).toContain(`map index '${repo}') </dev/null >/dev/null 2>&1 &`);
    expect(script).not.toContain(linked);
    await map('index', linked, '--files', path.join(linked, 'math.ts'));
    const codeMap = CodeMap.open(db);
    try {
      expect(codeMap.whoCalls({ namespace: "team's map", symbol: 'twice' }).callers).toHaveLength(1);
      expect(codeMap.where({ namespace: "team's map", name: 'unrelated' }).nodes).toEqual([]);
    } finally {
      codeMap.close();
    }
    await map('off', linked);
    expect(fs.readFileSync(hook, 'utf8')).not.toContain('engram code map');
    expect(CodeMap.projectCounts(db, "team's map")).toBeNull();
  });

  it.each(['shared', 'tracked', 'directory symlink'])('leaves %s hook paths untouched on install and opt-out', async (mode) => {
    const outside = path.join(tmp, 'shared');
    const hooks = mode === 'tracked' ? '.husky' : mode === 'shared' ? outside : '.git/link';
    const dir = mode === 'tracked' ? path.join(repo, hooks) : outside;
    fs.mkdirSync(dir);
    if (mode === 'directory symlink') fs.symlinkSync(outside, path.join(repo, hooks), 'dir');
    execFileSync('git', ['-C', repo, 'config', 'core.hooksPath', hooks], { timeout: 5000 });
    const file = path.join(dir, 'post-commit');
    const original = '#!/bin/sh\n\n# >>> engram code map >>>\necho other\n# <<< engram code map <<<\n';
    fs.writeFileSync(file, original);
    await expect(map('hook', 'install', repo)).rejects.toThrow(/outside/);
    await map('on', repo);
    expect(console.log).toHaveBeenLastCalledWith(expect.stringMatching(/outside.*the map refreshes when a session starts/));
    expect(CodeMap.projectCounts(db, repo)).toMatchObject({ files: 2 });
    await map('off', repo);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(fs.existsSync(hook)).toBe(false);
  });

  it('allows a private non-default hook directory and creates it if missing', async () => {
    const hooks = path.join(repo, '.git', 'private', 'hooks');
    execFileSync('git', ['-C', repo, 'config', 'core.hooksPath', hooks], { timeout: 5000 });
    await map('hook', 'install', repo);
    expect(fs.readFileSync(path.join(hooks, 'post-commit'), 'utf8')).toContain(' map index ');
  });

  it.each(['symlink', 'directory', 'python', 'missing shebang'])('refuses a %s post-commit', async (kind) => {
    const original = kind === 'python' ? '#!/usr/bin/env python3\n' : 'echo hello\n';
    if (kind === 'directory') fs.mkdirSync(hook);
    else if (kind === 'symlink') fs.symlinkSync(path.join(repo, 'main.ts'), hook);
    else fs.writeFileSync(hook, original);
    const before = kind === 'directory' ? null : fs.readFileSync(hook);
    await expect(map('hook', 'install', repo)).rejects.toThrow(/regular file|shebang/);
    await map('on', repo);
    expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining('the map refreshes when a session starts'));
    if (before) expect(fs.readFileSync(hook)).toEqual(before);
  });

  it.each(['#!/bin/sh', '#!/usr/bin/env bash', '#!/bin/dash -e', '#!/usr/bin/env zsh'])(
    'restores original bytes and adds only execute bits for %s', async (shebang) => {
      const original = Buffer.concat([Buffer.from(shebang + '\n\n\n# data '), Buffer.from([255])]);
      fs.writeFileSync(hook, original);
      fs.chmodSync(hook, 0o640);
      await map('hook', 'install', repo);
      expect(fs.statSync(hook).mode & 0o777).toBe(0o751);
      const tail = '\n\n\necho after\n';
      fs.appendFileSync(hook, tail);
      await map('hook', 'uninstall', repo);
      expect(fs.readFileSync(hook)).toEqual(Buffer.concat([original, Buffer.from(tail)]));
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
