/**
 * The code_map tool and the ENGRAM_CODEMAP branches around it.
 *
 * Driven through a real MCP Client over an in-memory transport. Protects the
 * four ops and their result shape, the "not indexed" answer, the missing-field
 * error, memories linked by store_memory's code_refs (and unlinked by forget)
 * or inferred from the memory text when none are given, memory ranking and
 * citations, that a failing link never fails the store, and that every call is logged.
 *
 * codeMapEnabled() is read when the tools register and getCodeMap() opens
 * codemap.db next to ENGRAM_DB_PATH once, so the env is set before the server
 * is imported and the database lives in its own temp directory.
 */

import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { CodeMap, getDb, schema } from '@engram-ai-memory/core';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { codeMapOffer, codeMapInstruction, getCodeMap, refreshCodeMap, repoPath } from '../codemap-tool.js';
import { cleanupTestDb } from '../test-helpers/cleanupTestDb.js';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), spawn: vi.fn(),
}));

const NAMESPACE = 'codemap-tool-project';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-mcp-codemap-'));
const dbPath = path.join(tmpDir, 'engram.db');
const repo = path.join(tmpDir, 'repo');

let client: Client;
let brain: typeof import('../server.js')['brain'];

type CallResult = { isError?: boolean; text: string };

async function call(name: string, args: Record<string, unknown> = {}): Promise<CallResult> {
  const result = await client.callTool({ name, arguments: args }) as {
    isError?: boolean; content?: Array<{ type: string; text?: string }>;
  };
  return { isError: result.isError, text: (result.content ?? []).map((c) => c.text ?? '').join('\n') };
}

type Node = { kind: string; name: string; path?: string } & Record<string, unknown>;
type MapResult = {
  message?: string;
  nodes?: Node[];
  suggestions?: { name: string; kind: string; path: string }[];
  target?: Node[];
  callers?: { node: Node }[];
  affected?: { node: Node }[];
  truncated?: true;
  node?: Node | null;
  children?: Node[];
  memories?: {
    id: string; content: string; createdAt: string; contentUpdatedAt?: string; inferred: boolean; file?: true;
    lines?: { path: string; line: number; now?: number | null }[];
  }[];
  moreMemories?: number;
};

async function codeMap(args: Record<string, unknown>): Promise<MapResult> {
  const result = await call('code_map', args);
  expect(result.isError, result.text).toBeFalsy();
  return JSON.parse(result.text) as MapResult;
}

beforeAll(async () => {
  vi.stubEnv('ENGRAM_DB_PATH', dbPath);
  vi.stubEnv('ENGRAM_CODEMAP', '1');
  vi.stubEnv('ENGRAM_NAMESPACE_MODE', 'project');
  vi.stubEnv('ENGRAM_NAMESPACE', NAMESPACE);

  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'util.ts'), 'export function helper() {\n  return 1;\n}\n');
  fs.writeFileSync(path.join(repo, 'src', 'main.ts'),
    "import { helper } from './util.js';\n\nexport function run() {\n  return helper();\n}\n");

  const mod = await import('../server.js');
  brain = mod.brain;

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([mod.server.connect(serverTransport), client.connect(clientTransport)]);
});

afterAll(async () => {
  await client?.close().catch(() => {});
  try { brain?.shutdown(); } catch { /* best effort */ }
  try { getCodeMap().close(); } catch { /* best effort */ }
  cleanupTestDb(dbPath);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('before indexing', () => {
  it('does not advertise a map or create the database on startup', () => {
    expect(client.getInstructions()).not.toContain('code map');
    expect(fs.existsSync(path.join(tmpDir, 'codemap.db'))).toBe(false);
    expect(codeMapInstruction(undefined)).toBe('');
  });

  it('lists code_map and the code_refs field on store_memory', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('code_map');
    expect(tools.find((t) => t.name === 'code_map')?._meta).toBeUndefined();
    expect(tools.map((t) => t.name)).not.toContain('code_map_setup');
    const store = tools.find((t) => t.name === 'store_memory');
    expect(Object.keys(store?.inputSchema.properties ?? {})).toContain('code_refs');
  });

  it('answers with the NOT_INDEXED message for a namespace with no index', async () => {
    expect(brain.getNamespace()).toBe(NAMESPACE);
    const result = await codeMap({ op: 'where', query: 'helper' });
    expect(result.message).toMatch(/no code map yet/);
    expect(result.nodes).toBeUndefined();
  });
});

describe('indexed repository', () => {
  beforeAll(async () => {
    await getCodeMap().index({ root: repo, namespace: NAMESPACE, files: ['src/util.ts', 'src/main.ts'] });
  });

  it('advertises only an enabled map for the process namespace and fits the client limit', async () => {
    expect(codeMapInstruction('unindexed')).toBe('');
    vi.stubEnv('ENGRAM_CODEMAP', '0');
    try {
      expect(codeMapInstruction(NAMESPACE)).toBe('');
    } finally {
      vi.stubEnv('ENGRAM_CODEMAP', '1');
    }
    const notice = 'Engram v0.18.0 is available (installed v0.17.0). Offer the user to run `engram update`.';
    const { createServer } = await import('../server.js');
    const server = createServer(notice);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const other = new Client({ name: 'instructions', version: '1' });
    try {
      await server.connect(b);
      await other.connect(a);
      const instructions = other.getInstructions()!;
      expect(instructions.slice(0, 247)).toContain('This repo has a code map: before you change a function, type or export, ask code_map who_calls or impact.');
      expect(instructions).toContain('- This repository has a code map (2 files, 2 symbols). For where a name is defined, who calls it, what a change may affect, or what a file or folder holds, use the code_map tool before grep; answers carry the linked memories. Grep stays right for plain text. If code_map is not in your tool list, load it with tool search.');
      expect((await other.listTools()).tools.map((t) => t.name)).not.toContain('code_map_setup');
      expect(instructions).toContain(notice);
      expect(instructions.length).toBeLessThan(2048);
    } finally {
      await other.close();
      await server.close();
    }
  });

  it('where finds a symbol by name, honouring limit', async () => {
    const result = await codeMap({ op: 'where', query: 'helper', limit: 5 });
    expect(result.nodes?.some((n) => n.name === 'helper' && n.path === 'src/util.ts')).toBe(true);
    expect(result.memories).toEqual([]);
    expect(result.suggestions).toBeUndefined();
    expect(result.moreMemories).toBeUndefined();
  });

  it('prints nodes without id or lang, and with stale only when true', async () => {
    const [helper] = (await codeMap({ op: 'where', query: 'helper', kind: 'symbol' })).nodes ?? [];
    expect(helper).toEqual({
      kind: 'symbol', name: 'helper', path: 'src/util.ts', symbolKind: helper?.['symbolKind'],
      startLine: helper?.['startLine'], endLine: helper?.['endLine'],
    });
    const file = path.join(repo, 'src', 'util.ts');
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original + '// edited after indexing\n');
    try {
      const stale = await codeMap({ op: 'outline', path: 'src/util.ts' });
      expect(stale.node?.['stale']).toBe(true);
      expect(stale.children?.every((n) => n['stale'] === true)).toBe(true);
    } finally {
      fs.writeFileSync(file, original);
    }
  });

  it('who_calls returns the target symbol', async () => {
    const result = await codeMap({ op: 'who_calls', query: 'helper', path: 'src/util.ts', depth: 2 });
    expect(result.target?.[0]).toMatchObject({ name: 'helper' });
    expect(result.target?.[0]).not.toHaveProperty('id');
    expect(result.target?.[0]).not.toHaveProperty('lang');
    const run = result.callers?.find((c) => c.node.name === 'run')?.node;
    expect(run).toMatchObject({ kind: 'symbol', path: 'src/main.ts' });
    expect(run).not.toHaveProperty('lang');
    expect(run).not.toHaveProperty('stale');
  });

  it('impact works by symbol query and by path, and limit caps affected', async () => {
    const bySymbol = await codeMap({ op: 'impact', query: 'helper' });
    expect(bySymbol.target?.some((n) => n.name === 'helper')).toBe(true);

    const byPath = await codeMap({ op: 'impact', path: 'src/util.ts', limit: 1 });
    expect(byPath.target?.some((n) => n.kind === 'file' && n.path === 'src/util.ts')).toBe(true);
    expect(byPath.affected?.length ?? 0).toBeLessThanOrEqual(1);
    expect(byPath.target?.[0]).not.toHaveProperty('id');
    expect(byPath.target?.[0]).not.toHaveProperty('lang');
    for (const { node } of bySymbol.affected ?? []) expect(node).not.toHaveProperty('lang');
  });

  it('takes absolute and ./ paths, and says when a target is unknown', async () => {
    const wanted = await codeMap({ op: 'impact', query: 'src/util.ts' });
    expect(wanted.affected?.length).toBeGreaterThan(0);
    for (const file of [path.join(fs.realpathSync(repo), 'src/util.ts'), './src/util.ts']) {
      expect(await codeMap({ op: 'impact', query: file })).toEqual(wanted);
      expect((await codeMap({ op: 'who_calls', query: 'helper', path: file })).callers).toHaveLength(1);
      expect((await codeMap({ op: 'outline', path: file })).node?.name).toBe('util.ts');
    }
    expect((await codeMap({ op: 'outline', path: fs.realpathSync(repo) })).node).toBeTruthy();
    for (const op of ['impact', 'who_calls', 'outline']) {
      const unknown = await codeMap({ op, query: 'src/missing.ts' });
      expect(unknown.message).toContain('"src/missing.ts" is not in the code map');
    }
  });

  it('says when an answer is cut short', async () => {
    const file = path.join(repo, 'src', 'many.ts');
    fs.writeFileSync(file, "import { helper } from './util.js';\n"
      + Array.from({ length: 220 }, (_, i) => `export function user${i}() { helper(); }`).join('\n'));
    try {
      await getCodeMap().index({ root: repo, namespace: NAMESPACE, files: ['src/many.ts'] });
      const impact = await codeMap({ op: 'impact', query: 'helper', depth: 1 });
      expect(impact.affected).toHaveLength(200);
      expect(impact.truncated).toBe(true);
      const callers = await codeMap({ op: 'who_calls', query: 'helper', limit: 10 });
      expect(callers.callers).toHaveLength(10);
      expect(callers.truncated).toBe(true);
    } finally {
      fs.rmSync(file);
      await getCodeMap().index({ root: repo, namespace: NAMESPACE, files: ['src/many.ts'] });
    }
    expect(await codeMap({ op: 'who_calls', query: 'helper' })).not.toHaveProperty('truncated');
  });

  it('says how many callers it could not assign to one of many definitions (B2-13)', async () => {
    const files = ['one', 'two', 'three', 'four'].map((name) => `src/${name}.ts`);
    for (const file of files) fs.writeFileSync(path.join(repo, file), 'export class Store {\n  flushAll() {}\n}\n');
    fs.writeFileSync(path.join(repo, 'src/night.ts'), 'export function nightly(store: any) { store.flushAll(); }\n');
    files.push('src/night.ts');
    try {
      await getCodeMap().index({ root: repo, namespace: NAMESPACE, files });
      for (const op of ['who_calls', 'impact']) {
        const result = await codeMap({ op, query: 'flushAll' });
        expect(result).toMatchObject({ unassigned: 1 });
        expect(result.message).toMatch(/^1 caller cannot be matched to one definition.*flushAll/);
      }
    } finally {
      for (const file of files) fs.rmSync(path.join(repo, file));
      await getCodeMap().index({ root: repo, namespace: NAMESPACE, files });
    }
    const known = await codeMap({ op: 'who_calls', query: 'helper' });
    expect(known).not.toHaveProperty('unassigned');
    expect(known).not.toHaveProperty('message');
  });

  it('links absolute code_refs and refuses files outside the project', async () => {
    const root = fs.realpathSync(repo);
    const stored = JSON.parse((await call('store_memory', {
      content: 'The helper returns one on purpose', code_refs: [{ path: path.join(root, 'src/util.ts'), symbol: 'helper' }],
    })).text) as { id: string; codeRefsError?: string };
    expect(stored.codeRefsError).toBeUndefined();
    const linked = await codeMap({ op: 'where', query: 'helper', kind: 'symbol' });
    expect(linked.memories?.map((m) => m.id)).toContain(stored.id);
    await call('forget', { ids: [stored.id] });
    const outside = JSON.parse((await call('store_memory', {
      content: 'The hosts file maps the printer', code_refs: [{ path: '/etc/hosts' }],
    })).text) as { id: string; codeRefsError?: string };
    expect(outside.codeRefsError).toMatch(/must name files of this project/);
    await call('forget', { ids: [outside.id] });
  });

  it('knows a file of the project by its path in a linked worktree (B2-03)', async () => {
    const root = path.join(fs.realpathSync(tmpDir), 'worktree-project');
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args], { stdio: 'ignore' });
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/auth.ts'), 'export function validateToken() {}\n');
    git('init'); git('add', '-A'); git('commit', '-m', 'x');
    const inside = path.join(root, '.claude/worktrees/fix');
    const beside = path.join(fs.realpathSync(tmpDir), 'worktree-beside');
    git('worktree', 'add', '-b', 'one', inside); git('worktree', 'add', '-b', 'two', beside);
    const foreign = path.join(root, 'vendor/other');
    fs.mkdirSync(foreign, { recursive: true });
    execFileSync('git', ['init', foreign], { stdio: 'ignore' });
    // The project's namespace is its folder, or a name the user chose.
    for (const namespace of [root, 'worktree-name']) {
      await getCodeMap().index({ root, namespace });
      for (const checkout of [root, inside, beside]) {
        expect(repoPath(namespace, path.join(checkout, 'src/auth.ts'))).toBe('src/auth.ts');
        expect(repoPath(namespace, path.join(checkout, 'src/new/file.ts'))).toBe('src/new/file.ts');
        expect(repoPath(namespace, checkout)).toBe('.');
      }
      expect(repoPath(namespace, path.join(foreign, 'src/auth.ts'))).toBe('vendor/other/src/auth.ts');
      expect(repoPath(namespace, '/etc/hosts')).toMatch(/^\.\.\//);
    }
  });

  it('outline returns the project without a path and a file with one', async () => {
    const project = await codeMap({ op: 'outline' });
    expect(project.node?.kind).toBe('project');
    expect(project.children?.length).toBeGreaterThan(0);

    const file = await codeMap({ op: 'outline', path: 'src/util.ts' });
    expect(file.node).toEqual({ kind: 'file', name: 'util.ts', path: 'src/util.ts' });
    // Symbols of a file leave out the file's path.
    const helper = file.children?.find((n) => n.name === 'helper');
    expect(helper).toMatchObject({ name: 'helper', symbolKind: 'function' });
    for (const key of ['id', 'kind', 'path', 'lang', 'stale', 'symbols']) expect(helper).not.toHaveProperty(key);
  });

  it('outline of a directory gives each file its symbol count', async () => {
    const dir = await codeMap({ op: 'outline', path: 'src' });
    expect(dir.node).toEqual({ kind: 'module', name: 'src', path: 'src' });
    // A file child's kind and path follow from the directory.
    expect(dir.children).toEqual([
      { name: 'main.ts', symbols: 1 },
      { name: 'util.ts', symbols: 1 },
    ]);
    const project = await codeMap({ op: 'outline' });
    for (const child of project.children ?? []) expect(child).not.toHaveProperty('symbols');
  });

  it('prints descriptions on documented compact nodes only', async () => {
    const doc = path.join(repo, 'README.md');
    const update = { root: repo, namespace: NAMESPACE, files: [] };
    fs.writeFileSync(doc, '- `src/` — Sources\n- `src/util.ts` — Defines `helper`');
    try {
      await getCodeMap().index(update);
      const dir = await codeMap({ op: 'outline', path: 'src' });
      expect(dir.node).toMatchObject({ description: 'Sources' });
      expect(dir.children).toEqual([
        { name: 'main.ts', symbols: 1 },
        { name: 'util.ts', symbols: 1, description: 'Defines helper' },
      ]);
      const file = await codeMap({ op: 'where', query: 'util.ts' });
      expect(file.nodes?.[0]).toMatchObject({ description: 'Defines helper' });
      const calls = await codeMap({ op: 'who_calls', query: 'helper' });
      expect(calls.target?.[0]).not.toHaveProperty('description');
    } finally {
      fs.unlinkSync(doc);
      await getCodeMap().index(update);
    }
  });

  it('reports the missing field instead of guessing', async () => {
    const result = await call('code_map', { op: 'who_calls' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('needs "query"');
  });

  it('returns empty results, not NOT_INDEXED, for a miss in an indexed namespace', async () => {
    const result = await codeMap({ op: 'where', query: 'doesNotExistAnywhere' });
    expect(result.nodes).toEqual([]);
    expect(result.suggestions).toEqual([]);
    expect(result.message).toBeUndefined();
  });

  it('suggests near names when where misses', async () => {
    const result = await codeMap({ op: 'where', query: 'runHelper' });
    expect(result.nodes).toEqual([]);
    expect(result.suggestions).toEqual([
      { name: 'helper', kind: 'symbol', path: 'src/util.ts' },
      { name: 'run', kind: 'symbol', path: 'src/main.ts' },
    ]);
  });

  it('still answers when the usage log fails', async () => {
    const spy = vi.spyOn(getCodeMap(), 'logUsage').mockImplementationOnce(() => { throw new Error('log down'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await codeMap({ op: 'where', query: 'run' });
      expect(result.nodes?.some((n) => n.name === 'run')).toBe(true);
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
  });

  it('refreshes an active map by stored root without waiting for the CLI', async () => {
    const child = new ChildProcess();
    const unref = vi.spyOn(child, 'unref').mockImplementation(() => {});
    const launch = vi.mocked(spawn).mockReturnValue(child);
    try {
      const { createServer } = await import('../server.js');
      const server = createServer('');
      await server.close();
      refreshCodeMap(undefined);
      refreshCodeMap('not indexed');
      getCodeMap().setDeclined(NAMESPACE, true);
      refreshCodeMap(NAMESPACE);
      getCodeMap().setDeclined(NAMESPACE, false);
      vi.stubEnv('ENGRAM_CODEMAP', '0');
      refreshCodeMap(NAMESPACE);
      expect(launch).not.toHaveBeenCalled();
      vi.stubEnv('ENGRAM_CODEMAP', '1');
      refreshCodeMap(NAMESPACE);
      expect(launch).toHaveBeenCalledWith(process.execPath,
        [path.resolve(__dirname, '../../../cli/dist/cli.js'), 'map', 'index', fs.realpathSync(repo)],
        { detached: true, stdio: 'ignore' });
      expect(unref).toHaveBeenCalledOnce();
      child.emit('error', new Error('launch failed'));
      launch.mockImplementationOnce(() => { throw new Error('spawn failed'); });
      expect(() => refreshCodeMap(NAMESPACE)).not.toThrow();
    } finally {
      vi.stubEnv('ENGRAM_CODEMAP', '1');
      getCodeMap().setDeclined(NAMESPACE, false);
      launch.mockReset();
      unref.mockRestore();
    }
  });

  it('keeps the stored memory and answers during a write lock on the map', async () => {
    const writer = CodeMap.open(path.join(tmpDir, 'codemap.db'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    writer.db.exec('BEGIN IMMEDIATE');
    try {
      const result = await call('store_memory', {
        content: 'The recovery procedure uses a dedicated transaction for each account.',
        code_refs: [{ path: 'src/main.ts' }],
      });
      expect(result.isError).toBeFalsy();
      const { id, codeRefsError } = JSON.parse(result.text);
      expect(codeRefsError).toMatch(/locked/);
      expect(await getDb().select({ id: schema.memories.id }).from(schema.memories)).toContainEqual({ id });
      expect((await codeMap({ op: 'where', query: 'helper' })).nodes).toHaveLength(1);
      expect(quiet).toHaveBeenCalledWith('[engram-mcp] code_map usage log failed:', expect.any(Error));
    } finally {
      writer.db.exec('ROLLBACK');
      writer.close();
      quiet.mockRestore();
    }
  });

  it('filters forbidden global and basename refs before ranking, truncation and moreMemories', async () => {
    const map = getCodeMap();
    const now = new Date().toISOString();
    const ids = ['global-restricted', 'basename-restricted', 'visible-project'];
    const visibility = vi.spyOn(brain, 'canAccessNamespace').mockImplementation((ns) => ns === NAMESPACE);
    try {
      for (const [i, id] of ids.entries()) {
        getDb().insert(schema.memories).values({
          id, content: id, namespace: [null, path.basename(repo), NAMESPACE][i],
          type: 'semantic', importance: 0.7, createdAt: now, updatedAt: now,
        }).run();
        map.addMemoryRefs(id, NAMESPACE, [{ path: 'src/util.ts', symbol: i === 2 ? undefined : 'helper' }]);
      }
      const result = await codeMap({ op: 'where', query: 'helper', memory_limit: 1 });
      expect(result.memories).toMatchObject([{ id: 'visible-project' }]);
      expect(result.memories![0]).not.toHaveProperty('namespace');
      expect(result.moreMemories).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('restricted');
    } finally {
      visibility.mockRestore();
      for (const id of ids) map.removeMemoryRefs(id);
    }
  });

  it('lists the memory whose text is newer first, not the one stored later (A2-05)', async () => {
    const map = getCodeMap();
    const [old, middle, today] = ['2026-01-10', '2026-02-10', '2026-03-10'].map((day) => `${day}T10:00:00.000Z`);
    const rows = [
      { id: 'dated-corrected', createdAt: old!, metadata: JSON.stringify({ contentUpdatedAt: today }) },
      { id: 'dated-plain', createdAt: middle! },
      { id: 'dated-from-backup', createdAt: today!, eventAt: old! },
      { id: 'dated-from-backup-later', createdAt: today!.replace('10:00:00', '10:00:01'), eventAt: old! },
    ];
    try {
      for (const row of rows) {
        getDb().insert(schema.memories).values({ ...row, content: row.id, namespace: NAMESPACE, type: 'semantic', importance: 0.7, updatedAt: today! }).run();
        map.addMemoryRefs(row.id, NAMESPACE, [{ path: 'src/util.ts', symbol: 'helper' }]);
      }
      const { memories } = await codeMap({ op: 'where', query: 'helper', memory_limit: 10 });
      expect(memories!.filter((m) => m.id.startsWith('dated-')).map(({ id, createdAt, contentUpdatedAt }) => [id, createdAt, contentUpdatedAt])).toEqual([
        ['dated-corrected', old, today], ['dated-plain', middle, undefined],
        ['dated-from-backup-later', today!.replace('10:00:00', '10:00:01'), old], ['dated-from-backup', today, old],
      ]);
    } finally {
      for (const { id } of rows) map.removeMemoryRefs(id);
    }
  });

  it('logs usage for every op', () => {
    const ops = getCodeMap().usageStats(NAMESPACE).map((s) => s.op);
    expect(ops).toEqual(expect.arrayContaining(['where', 'who_calls', 'impact', 'outline']));
    const where = getCodeMap().usageStats(NAMESPACE).find((s) => s.op === 'where');
    expect(where?.hits).toBeGreaterThan(0);
  });
});

describe('memories linked by code_refs', () => {
  it('links a stored memory and returns it from code_map until it is forgotten', async () => {
    const stored = JSON.parse((await call('store_memory', {
      content: 'helper in util.ts must stay pure because the cache relies on it',
      code_refs: [{ path: 'src/util.ts', symbol: 'helper' }],
    })).text) as { id: string; codeRefsError?: string };
    expect(stored.id).toBeTruthy();
    expect(stored.codeRefsError).toBeUndefined();

    const linked = await codeMap({ op: 'where', query: 'helper' });
    expect(linked.memories?.map((m) => m.id)).toContain(stored.id);

    const forgot = await call('forget', { ids: [stored.id] });
    expect(forgot.isError).toBeFalsy();
    expect(getCodeMap().memoryRefsFor(NAMESPACE, ['src/util.ts'])
      .map((r) => r.memoryId)).not.toContain(stored.id);

    const after = await codeMap({ op: 'where', query: 'helper' });
    expect(after.memories?.map((m) => m.id) ?? []).not.toContain(stored.id);
  });

  it('keeps the memory and reports codeRefsError when linking fails', async () => {
    const spy = vi.spyOn(getCodeMap(), 'addMemoryRefs').mockImplementationOnce(() => { throw new Error('refs down'); });
    try {
      const stored = JSON.parse((await call('store_memory', {
        content: 'main.ts run() is the only entry point of the fixture repository',
        code_refs: [{ path: 'src/main.ts', symbol: 'run' }],
      })).text) as { id: string; codeRefsError?: string };
      expect(stored.id).toBeTruthy();
      expect(stored.codeRefsError).toBe('refs down');
    } finally {
      spy.mockRestore();
    }
  });

  it('forget still succeeds when clearing the refs fails', async () => {
    const stored = JSON.parse((await call('store_memory', {
      content: 'the fixture repository has exactly two source files under src',
      code_refs: [{ path: 'src/main.ts' }],
    })).text) as { id: string };
    const spy = vi.spyOn(getCodeMap(), 'removeMemoryRefs').mockImplementationOnce(() => { throw new Error('cleanup down'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const forgot = await call('forget', { ids: [stored.id] });
      expect(forgot.isError).toBeFalsy();
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
  });
});

describe('memories linked by inference', () => {
  const refsOf = (id: string) => getCodeMap().memoryRefsFor(NAMESPACE, ['src/main.ts', 'src/util.ts'], [])
    .filter((r) => r.memoryId === id);

  it('infers refs from the text of a memory stored without code_refs, listed after explicit ones', async () => {
    const inferred = JSON.parse((await call('store_memory', {
      content: 'The `src/main.ts:run` entry point delegates all arithmetic to src/util.ts for now',
    })).text) as { id: string };
    const explicit = JSON.parse((await call('store_memory', {
      content: 'run is exported so the integration fixture can import it directly from main',
      code_refs: [{ path: 'src/main.ts', symbol: 'run' }],
    })).text) as { id: string };
    expect(refsOf(inferred.id).map((r) => `${r.path}:${r.symbol ?? ''}:${r.inferred}`).sort()).toEqual([
      'src/main.ts::true', 'src/main.ts:run:true', 'src/util.ts::true',
    ]);

    const result = await codeMap({ op: 'outline', path: 'src/main.ts' });
    const ids = result.memories?.map((m) => m.id) ?? [];
    expect(ids).toContain(inferred.id);
    expect(ids.indexOf(explicit.id)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(explicit.id)).toBeLessThan(ids.indexOf(inferred.id));
    expect(result.memories?.find((m) => m.id === inferred.id)?.inferred).toBe(true);
    expect(result.memories?.find((m) => m.id === explicit.id)?.inferred).toBe(false);
  });

  it('skips inference when code_refs are given', async () => {
    const stored = JSON.parse((await call('store_memory', {
      content: 'Only src/util.ts matters here even though src/main.ts imports it at startup',
      code_refs: [{ path: 'src/util.ts' }],
    })).text) as { id: string };
    expect(refsOf(stored.id)).toEqual([{ memoryId: stored.id, path: 'src/util.ts', inferred: false }]);
  });

  it('keeps the memory when inference fails', async () => {
    const spy = vi.spyOn(getCodeMap(), 'inferMemoryRefs').mockImplementationOnce(() => { throw new Error('infer down'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const stored = JSON.parse((await call('store_memory', {
        content: 'src/main.ts is rebuilt from scratch on every fixture run',
      })).text) as { id: string; codeRefsError?: string };
      expect(stored.id).toBeTruthy();
      expect(stored.codeRefsError).toBeUndefined();
      expect(quiet).toHaveBeenCalledWith('[engram-mcp] code ref inference failed:', expect.any(Error));
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
  });
});

describe('symbol relevance and line citations', () => {
  const file = 'ranking/choices.ts';
  const other = 'ranking/other.ts';
  const source = 'export function chooseMode() {\n  return 7;\n}\nexport function fallback() {}\n';
  const store = async (content: string, code_refs?: { path: string; symbol?: string }[]) => {
    const result = await call('store_memory', { content, code_refs });
    expect(result.isError, result.text).toBeFalsy();
    return (JSON.parse(result.text) as { id: string }).id;
  };
  let exact: string, mixed: string, whole: string, sibling: string, unrelated: string, inferredFile: string;

  beforeAll(async () => {
    fs.mkdirSync(path.join(repo, 'ranking'));
    fs.writeFileSync(path.join(repo, file), source);
    fs.writeFileSync(path.join(repo, other),
      "import { chooseMode as select } from './choices';\nfunction caller() { select(); }\nfunction chooseMode() {}");
    const map = getCodeMap();
    await map.index({ root: repo, namespace: NAMESPACE, files: [file, other] });
    // Dead refs must neither crowd out a later symbol match nor count toward moreMemories.
    for (let i = 0; i < 50; i++) map.addMemoryRefs(`missing-${i}`, NAMESPACE, [{ path: file }]);
    exact = await store('The mode selector must stay deterministic for offline use.', [
      { path: file, symbol: 'chooseMode' },
    ]);
    mixed = await store('The default in ranking/choices.ts:2 and ranking/choices.ts:4 share a policy.');
    map.addMemoryRefs(mixed, NAMESPACE, [{ path: file }]);
    whole = await store('Keep all mode definitions together for the settings screen.', [{ path: file }]);
    sibling = await store('The recovery path handles expired preferences.', [{ path: file, symbol: 'fallback' }]);
    unrelated = await store('A separate selector is used for imports.', [{ path: other, symbol: 'chooseMode' }]);
    inferredFile = await store('The documentation generator reads ranking/choices.ts during release builds.');
  });

  it('ranks the best symbol ref above file refs before limiting and excludes namesakes', async () => {
    const args = { op: 'where', query: 'chooseMode', limit: 1 };
    const result = await codeMap(args);
    expect(result.memories?.map((m) => m.id)).toEqual([exact, mixed, sibling]);
    expect(result.moreMemories).toBe(2);
    const { memories = [] } = await codeMap({ ...args, memory_limit: 10 });
    expect(memories.map((m) => m.id)).toEqual([exact, mixed, sibling, whole, inferredFile]);
    expect(memories[0]).not.toHaveProperty('lines');
    expect(memories[0]).not.toHaveProperty('file');
    expect(memories[1]).toMatchObject({ inferred: true });
    expect(memories[1]).not.toHaveProperty('file');
    expect(memories.slice(2).every((m) => m.file)).toBe(true);
  });

  it('treats a namesake in a caller file as a file match', async () => {
    const result = await codeMap({ op: 'who_calls', query: 'chooseMode', path: file, memory_limit: 10 });
    expect(result.callers?.map((c) => c.node.path)).toContain(other);
    expect(result.memories?.map((m) => m.id)).toEqual([exact, mixed, unrelated, sibling, whole, inferredFile]);
    expect(result.memories?.find((m) => m.id === unrelated)).toMatchObject({ file: true });
  });

  it('keeps explicit links first and omits file flags for file and directory outlines', async () => {
    for (const target of [file, 'ranking']) {
      const { memories = [] } = await codeMap({ op: 'outline', path: target, memory_limit: 10 });
      const ids = [sibling, whole, mixed, exact, inferredFile];
      if (target === 'ranking') ids.unshift(unrelated);
      expect(memories.map((m) => m.id)).toEqual(ids);
      expect(memories.every((m) => !('file' in m))).toBe(true);
      expect(memories.filter((m) => m.inferred).map((m) => m.id)).toEqual([inferredFile]);
    }
  });

  it('returns unchanged, moved and missing lines together with the best match', async () => {
    const args = { op: 'who_calls', query: 'chooseMode', path: file };
    const find = async () => (await codeMap(args)).memories?.find((m) => m.id === mixed);
    expect((await find())?.lines).toEqual([{ path: file, line: 2 }, { path: file, line: 4 }]);
    fs.writeFileSync(path.join(repo, file), '// inserted\n' + source.replace('fallback', 'renamed'));
    try {
      expect((await find())?.lines).toEqual([
        { path: file, line: 2, now: 3 }, { path: file, line: 4, now: null },
      ]);
      const result = await codeMap({ op: 'where', query: 'choices.ts', kind: 'file', memory_limit: 10 });
      expect(result.memories?.find((m) => m.id === mixed)).toMatchObject({
        file: true, inferred: false, lines: [{ line: 2, now: 3 }, { line: 4, now: null }],
      });
    } finally {
      fs.writeFileSync(path.join(repo, file), source);
    }
  });
});

describe('memory list size and previews', () => {
  const store = async (content: string): Promise<string> => (JSON.parse((await call('store_memory', {
    content, code_refs: [{ path: 'src/extra.ts' }],
  })).text) as { id: string }).id;
  const ids: string[] = [];

  beforeAll(async () => {
    fs.writeFileSync(path.join(repo, 'src', 'extra.ts'), 'export function extraThing() {\n  return 2;\n}\n');
    await getCodeMap().index({ root: repo, namespace: NAMESPACE, files: ['src/extra.ts'] });
    for (const content of [
      '[feedback_small_diffs] Prefer small diffs in reviews\n(file memory, last edited 2026-09-29)\n\nKeep each change focused.',
      '[draft] the bracket prefix of an ordinary memory stays in its preview',
      `Long  preview\n\n${'lorem '.repeat(60)}`,
      'The deploy script for extra.ts runs on the staging host every night',
      'Database backups of the fixture rotate weekly and keep four copies',
    ]) ids.push(await store(content));
  });

  it('returns three memories by default, newest first, and counts the rest', async () => {
    const result = await codeMap({ op: 'outline', path: 'src/extra.ts' });
    expect(result.memories?.map((m) => m.id)).toEqual([ids[4], ids[3], ids[2]]);
    expect(result.moreMemories).toBe(2);
  });

  it('memory_limit 10 returns all five and 0 returns none', async () => {
    const all = await codeMap({ op: 'outline', path: 'src/extra.ts', memory_limit: 10 });
    expect(all.memories?.map((m) => m.id)).toEqual([...ids].reverse());
    expect(all.moreMemories).toBeUndefined();

    const none = await codeMap({ op: 'outline', path: 'src/extra.ts', memory_limit: 0 });
    expect(none.memories).toEqual([]);
    expect(none.moreMemories).toBeUndefined();

    const tooMany = await call('code_map', { op: 'outline', path: 'src/extra.ts', memory_limit: 11 });
    expect(tooMany.isError).toBe(true);
  });

  it('cuts previews at a word boundary and strips the header of a memory-file mirror', async () => {
    const { memories = [] } = await codeMap({ op: 'outline', path: 'src/extra.ts', memory_limit: 10 });
    const preview = (id: string | undefined) => memories.find((m) => m.id === id)?.content;
    expect(preview(ids[0])).toBe('Prefer small diffs in reviews Keep each change focused.');
    expect(preview(ids[1])).toBe('[draft] the bracket prefix of an ordinary memory stays in its preview');
    expect(preview(ids[2])).toBe(`Long preview ${Array(24).fill('lorem').join(' ')}…`);
    expect(preview(ids[2])?.length).toBeLessThanOrEqual(160);
  });
});

describe('code map offer', () => {
  const notice = 'Engram v0.18.0 is available (installed v0.17.0). Offer the user to run `engram update`.';
  let project: string;
  let hook: string;
  let session: Client;
  let server: typeof import('../server.js')['server'];

  beforeEach(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, 'git project ')));
    hook = path.join(project, '.git', 'hooks', 'post-commit');
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(tmpDir, 'gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('ENGRAM_NAMESPACE', undefined);
    vi.spyOn(brain, 'getNamespace').mockReturnValue(project);
    execFileSync('git', ['init', '-q', project], { timeout: 5000 });
    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(path.join(project, `file ${i}.ts`), `export function item${i}() {}\n`);
    }
    fs.writeFileSync(path.join(project, 'notes.txt'), 'not indexed');
    execFileSync('git', ['-C', project, 'add', '.'], { timeout: 5000 });
  });

  afterEach(async () => {
    await session?.close();
    await server?.close();
    vi.restoreAllMocks();
    vi.stubEnv('ENGRAM_NAMESPACE', NAMESPACE);
    vi.stubEnv('ENGRAM_CODEMAP', '1');
    vi.stubEnv('ENGRAM_DB_PATH', dbPath);
  });

  async function connect() {
    const { createServer } = await import('../server.js');
    server = createServer(notice);
    const [a, b] = InMemoryTransport.createLinkedPair();
    session = new Client({ name: 'offer', version: '1' });
    await server.connect(b);
    await session.connect(a);
    return (await session.listTools()).tools.find((t) => t.name === 'code_map_setup');
  }

  it('requires 20 tracked supported files and never indexes while offering', async () => {
    vi.stubEnv('ENGRAM_DB_PATH', path.join(project, 'engram.db'));
    expect(codeMapInstruction(project)).toContain(`Build a code map of ${project}?`);
    expect(fs.existsSync(path.join(project, 'codemap.db'))).toBe(false);
    expect(fs.existsSync(hook)).toBe(false);
    execFileSync('git', ['-C', project, 'rm', '--cached', '-q', 'file 0.ts'], { timeout: 5000 });
    expect(await connect()).toBeUndefined();
    expect(session.getInstructions()).not.toContain('code map');
  });

  it('skips disabled, absent, non-git and invalid git projects and missing CLI builds', async () => {
    expect(codeMapInstruction(undefined)).toBe('');
    expect(codeMapInstruction(path.join(tmpDir, 'missing'))).toBe('');
    expect(codeMapInstruction(tmpDir)).toBe('');
    const invalid = path.join(tmpDir, 'invalid');
    fs.mkdirSync(path.join(invalid, '.git'), { recursive: true });
    expect(codeMapInstruction(invalid)).toBe('');
    const stat = fs.statSync;
    const spy = vi.spyOn(fs, 'statSync').mockImplementation((file, options) => {
      if (file === path.resolve(__dirname, '../../../cli/dist/cli.js')) throw new Error('No local CLI');
      return stat(file, options);
    });
    expect(codeMapInstruction(project)).toBe('');
    spy.mockRestore();
    vi.stubEnv('ENGRAM_CODEMAP', '0');
    expect(await connect()).toBeUndefined();
    expect(session.getInstructions()).not.toContain('code map');
  });

  it('fails closed when the map database cannot be read', async () => {
    vi.stubEnv('ENGRAM_DB_PATH', path.join(project, 'engram.db'));
    fs.writeFileSync(path.join(project, 'codemap.db'), 'corrupt');
    expect(await connect()).toBeUndefined();
    expect(session.getInstructions()).not.toContain('code map');
  });

  it('marks code_map always-load only for an indexed project', async () => {
    expect(await connect()).toBeDefined();
    expect(session.getInstructions()).not.toContain('ask code_map who_calls or impact.');
    expect((await session.listTools()).tools.find((t) => t.name === 'code_map')?._meta).toBeUndefined();
    await session.close();
    await server.close();

    await getCodeMap().index({ root: project, namespace: project, files: ['file 0.ts'] });
    expect(await connect()).toBeUndefined();
    expect((await session.listTools()).tools.find((t) => t.name === 'code_map')?._meta).toEqual({ 'anthropic/alwaysLoad': true });
  });

  it('accepts yes and immediately answers code_map in the same session', async () => {
    const tool = await connect();
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.inputSchema.required).toEqual(['answer']);
    const instructions = session.getInstructions()!;
    expect(instructions.split('\n')[1]).toBe(codeMapOffer(project));
    expect(instructions).toContain(notice);
    expect(instructions.length).toBeLessThan(2048);
    expect((await session.callTool({ name: 'code_map_setup', arguments: { answer: 'maybe' } })).isError).toBe(true);
    expect(fs.existsSync(hook)).toBe(false);
    const result = await session.callTool({ name: 'code_map_setup', arguments: { answer: 'yes' } });
    expect(result.content).toEqual([{ type: 'text', text: 'Indexed 20 files and 20 symbols. Git post-commit hook installed. code_map is ready now.' }]);
    expect(fs.readFileSync(hook, 'utf8')).toContain(` map index '${project}'`);
    const where = await session.callTool({ name: 'code_map', arguments: { op: 'where', query: 'item3' } });
    expect(JSON.stringify(where.content)).toContain('file 3.ts');
    expect((await session.listTools()).tools.map((t) => t.name)).not.toContain('code_map_setup');
    expect(codeMapInstruction(project)).toContain('has a code map (20 files, 20 symbols)');
    getCodeMap().setDeclined(project, true);
    expect(codeMapInstruction(project)).toBe('');
  });

  it('does not offer setup when an explicit namespace names an eligible checkout', async () => {
    vi.stubEnv('ENGRAM_NAMESPACE', project);
    expect(await connect()).toBeUndefined();
    expect(session.getInstructions()).not.toContain('Build a code map');
  });

  it('relays a skipped hook without claiming installation', async () => {
    fs.writeFileSync(hook, '#!/usr/bin/python3\n');
    await connect();
    const result = await session.callTool({ name: 'code_map_setup', arguments: { answer: 'yes' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toMatch(/Indexed 20 files.*shebang.*the map refreshes when a session starts/);
    expect(JSON.stringify(result.content)).not.toContain('hook installed');
    expect(fs.readFileSync(hook, 'utf8')).toBe('#!/usr/bin/python3\n');
  });

  it('records no without installing a hook or creating an index and suppresses the next offer', async () => {
    await connect();
    const result = await session.callTool({ name: 'code_map_setup', arguments: { answer: 'no' } });
    expect(result.content).toEqual([{ type: 'text', text: 'Engram will not ask again for this project. Run `engram map on` to enable it later.' }]);
    expect(fs.existsSync(hook)).toBe(false);
    expect(getCodeMap().outline({ namespace: project }).node).toBeFalsy();
    expect(getCodeMap().isDeclined(project)).toBe(true);
    await session.close();
    await server.close();
    expect(await connect()).toBeUndefined();
    expect(session.getInstructions()).not.toContain('code map');
  });

  it('returns the CLI failure as a tool error', async () => {
    await connect();
    fs.renameSync(path.join(project, '.git'), path.join(project, 'moved'));
    const result = await session.callTool({ name: 'code_map_setup', arguments: { answer: 'yes' } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('not inside a git repository');
  });
});
