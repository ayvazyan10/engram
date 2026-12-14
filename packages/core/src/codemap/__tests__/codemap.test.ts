/** Protect incremental indexing, cross-language call resolution and namespace isolation. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeMap, defaultCodeMapPath } from '../CodeMap.js';

const namespace = 'demo';
let root: string;
let map: CodeMap;

function write(file: string, source: string) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codemap-'));
  map = CodeMap.open(join(root, 'codemap.db'));
  write('a.ts', `export function alpha() {}
export class K { m() { alpha(); } }
function shared() {}
function common() {}`);
  write('b.ts', `import { alpha } from './a.js';
export function beta() { alpha(); new K(); shared(); common(); }
function alphabet() {}
function aAlpha() {}`);
  write('c.ts', `import { beta } from './b';
export default function gamma() { beta(); }
function shared() {}
function common() {}`);
  write('ui/view.tsx', `import run from '../c';
export const View = () => { run(); return <div />; };
function common() {}`);
  write('legacy.js', `const api = require('./a');
const { alpha: start } = require('./a');
function legacy() { api.alpha(); start(); }
function common() {}`);
  write('pkg/__init__.py', 'from . import mod\n');
  write('pkg/mod.py', 'def f():\n    pass\n');
  write('main.py', 'from pkg.mod import f\nf()\n');
  write('node_modules/lib/index.ts', 'function ignored() {}');
  write('large.ts', ' '.repeat(1024 * 1024 + 1));
});

afterEach(() => {
  map.close();
  rmSync(root, { recursive: true, force: true });
});

describe('CodeMap', () => {
  it('indexes untracked Git sources, respects exclusions and skips unchanged files', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root, timeout: 10_000 });
    write('.gitignore', 'gitOnly.ts\nnode_modules/\n');
    write('gitOnly.ts', 'function excluded() {}');
    const report = await map.index({ root, namespace });
    expect(report.filesSeen).toBeGreaterThan(report.filesParsed);
    expect(report.filesParsed).toBe(8);
    expect(report.nodes).toBeGreaterThan(report.filesParsed);
    expect(report.edges).toBeGreaterThan(0);
    expect(report.ms).toBeGreaterThanOrEqual(0);
    for (const path of ['gitOnly.ts', 'node_modules/lib/index.ts', 'large.ts']) {
      expect(map.outline({ namespace, path }).node).toBeNull();
    }
    expect(await map.index({ root, namespace })).toMatchObject({
      filesParsed: 0, filesRemoved: 0, nodes: report.nodes, edges: report.edges,
    });
  });

  it('walks a plain directory and prunes missing files and empty modules on rescan', async () => {
    expect(await map.index({ root, namespace })).toMatchObject({ filesParsed: 8 });
    expect(map.outline({ namespace, path: 'node_modules' }).node).toBeNull();
    expect(map.outline({ namespace, path: 'large.ts' }).node).toBeNull();
    unlinkSync(join(root, 'ui/view.tsx'));
    expect(await map.index({ root, namespace })).toMatchObject({ filesRemoved: 1, filesParsed: 0 });
    expect(map.outline({ namespace, path: 'ui' }).node).toBeNull();
  });

  it('relinks unchanged importers after a targeted edit and drops incoming edges on deletion', async () => {
    await map.index({ root, namespace });
    write('a.ts', 'export function alpha() { return 42; }');
    const update = { root, namespace, files: ['a.ts'] };
    expect(await map.index(update)).toMatchObject({ filesParsed: 1, filesRemoved: 0 });
    expect(map.whoCalls({ namespace, symbol: 'K' }).target).toEqual([]);
    expect(map.impact({ namespace, target: 'a.ts' }).affected).toContainEqual(
      expect.objectContaining({ via: 'imports', node: expect.objectContaining({ path: 'b.ts' }) })
    );
    unlinkSync(join(root, 'a.ts'));
    expect(await map.index(update)).toMatchObject({ filesParsed: 0, filesRemoved: 1 });
    expect(map.outline({ namespace, path: 'a.ts' }).node).toBeNull();
    expect(map.whoCalls({ namespace, symbol: 'alpha' }).target).toEqual([]);
    const db = new Database(join(root, 'codemap.db'), { readonly: true });
    try {
      expect(db.prepare(`SELECT src FROM edges JOIN nodes ON nodes.id = edges.src
        WHERE nodes.path = 'b.ts' AND edges.kind = 'imports'`).all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('ranks case-insensitive exact, prefix and substring matches before limiting', async () => {
    await map.index({ root, namespace });
    const query = { namespace, name: 'ALPHA' };
    expect(map.where(query).nodes.map((n) => n.name)).toEqual(['alpha', 'alphabet', 'aAlpha']);
    expect(map.where({ ...query, limit: 1 }).nodes).toMatchObject([{ name: 'alpha' }]);
    expect(map.where({ namespace, name: 'view', kind: 'file' }).nodes).toMatchObject([
      { path: 'ui/view.tsx' },
    ]);
  });

  it('scores local, bound, unique and ambiguous calls and omits four-way matches', async () => {
    await map.index({ root, namespace });
    const calls = map.whoCalls({ namespace, symbol: 'alpha' }).callers;
    expect(calls.find((c) => c.node.name === 'm')).toMatchObject({ confidence: 0.9, depth: 1 });
    for (const name of ['beta', 'legacy']) {
      expect(calls.find((c) => c.node.name === name)?.confidence).toBe(0.8);
    }
    expect(map.whoCalls({ namespace, symbol: 'K' }).callers).toMatchObject([
      { node: { name: 'beta' }, confidence: 0.5 },
    ]);
    for (const path of ['a.ts', 'c.ts']) {
      expect(map.whoCalls({ namespace, symbol: 'shared', path }).callers).toMatchObject([
        { node: { name: 'beta' }, confidence: 0.3 },
      ]);
    }
    const common = map.whoCalls({ namespace, symbol: 'common' });
    expect(common.target).toHaveLength(4);
    expect(common.callers).toEqual([]);
    unlinkSync(join(root, 'legacy.js'));
    await map.index({ root, namespace, files: ['legacy.js'] });
    expect(map.whoCalls({ namespace, symbol: 'common' }).callers).toMatchObject([
      { node: { name: 'beta' }, confidence: 0.3 },
    ]);
  });

  it('multiplies confidence across hops and resolves default and Python imports', async () => {
    await map.index({ root, namespace });
    const { callers } = map.whoCalls({ namespace, symbol: 'alpha', depth: 2 });
    const gamma = callers.find((c) => c.node.name === 'gamma');
    expect(gamma?.depth).toBe(2);
    expect(gamma?.confidence).toBeCloseTo(0.64);
    expect(map.whoCalls({ namespace, symbol: 'gamma' }).callers).toMatchObject([
      { node: { name: 'View', lang: 'tsx' }, confidence: 0.8 },
    ]);
    expect(map.whoCalls({ namespace, symbol: 'f' }).callers).toMatchObject([
      { node: { kind: 'file', path: 'main.py' }, confidence: 0.8 },
    ]);
  });

  it.each(['a.ts', 'alpha'])('includes importers and callers of %s within depth', async (target) => {
    await map.index({ root, namespace });
    const direct = map.impact({ namespace, target, depth: 1 }).affected;
    expect(direct.find((r) => r.node.path === 'b.ts' && r.via === 'imports')).toMatchObject({
      depth: 1, confidence: 1,
    });
    expect(direct.find((r) => r.node.name === 'beta')).toMatchObject({
      via: 'calls', depth: 1, confidence: 0.8,
    });
    expect(direct.some((r) => r.node.path === 'c.ts')).toBe(false);
    const { affected } = map.impact({ namespace, target });
    expect(affected.find((r) => r.node.name === 'c.ts')).toMatchObject({ via: 'imports', depth: 2 });
    expect(affected.find((r) => r.node.name === 'gamma')).toMatchObject({ via: 'calls', depth: 2 });
  });

  it('outlines top-level modules, directories and files including nested methods', async () => {
    write('pkg/sub/helper.py', 'value = 1');
    await map.index({ root, namespace });
    const project = map.outline({ namespace });
    expect(project.node?.kind).toBe('project');
    expect(project.children).toMatchObject([
      { kind: 'module', path: '' }, { kind: 'module', path: 'pkg' }, { kind: 'module', path: 'ui' },
    ]);
    expect(map.outline({ namespace, path: './pkg/' }).children).toMatchObject([
      { path: 'pkg/__init__.py' }, { path: 'pkg/mod.py' }, { path: 'pkg/sub', kind: 'module' },
    ]);
    const file = map.outline({ namespace, path: 'a.ts' });
    expect(file.node).toMatchObject({ kind: 'file', lang: 'typescript' });
    expect(file.children.find((n) => n.name === 'm')).toMatchObject({
      symbolKind: 'method', startLine: 2, endLine: 2,
    });
    expect(map.outline({ namespace, path: 'missing' })).toEqual({ node: null, children: [] });
  });

  it('checks freshness per query and isolates two indexes in one database', async () => {
    await map.index({ root, namespace });
    const query = { namespace, symbol: 'alpha' };
    expect(map.whoCalls(query).target[0]?.stale).toBe(false);
    write('a.ts', 'export function replacement() {}');
    await map.index({ root, namespace: 'other' });
    const { target, callers } = map.whoCalls(query);
    expect(target[0]?.stale).toBe(true);
    expect(callers.find((c) => c.node.name === 'beta')?.node.stale).toBe(false);
    expect(map.whoCalls({ ...query, namespace: 'other' }).target).toEqual([]);
    expect(map.where({ namespace, name: 'replacement' }).nodes).toEqual([]);
    expect(map.where({ namespace: 'other', name: 'replacement' }).nodes).toMatchObject([
      { name: 'replacement', stale: false },
    ]);
  });

  it('looks up memory references by path or symbol and removes them by memory ID', () => {
    const file = { path: 'a.ts' };
    const symbol = { path: 'b.ts', symbol: 'beta' };
    map.addMemoryRefs('one', namespace, [file, file, symbol]);
    map.addMemoryRefs('two', 'other', [file]);
    expect(map.memoryRefsFor(namespace, ['a.ts'], [])).toEqual([{ memoryId: 'one', ...file }]);
    expect(map.memoryRefsFor(namespace, [], ['beta'])).toEqual([{ memoryId: 'one', ...symbol }]);
    map.removeMemoryRefs('one');
    expect(map.memoryRefsFor(namespace, ['a.ts'], ['beta'])).toEqual([]);
    expect(map.memoryRefsFor('other', ['a.ts'], [])).toEqual([{ memoryId: 'two', ...file }]);
  });

  it('aggregates usage by operation across all namespaces or just one', () => {
    map.logUsage({
      namespace, op: 'where', query: 'alpha', hit: true, resultCount: 1, latencyMs: 2, client: 'cli',
    });
    map.logUsage({
      namespace: 'other', op: 'where', query: 'none', hit: false, resultCount: 0, latencyMs: 6,
    });
    map.logUsage({
      namespace, op: 'outline', query: '.', hit: true, resultCount: 3, latencyMs: 1,
    });
    const outline = { op: 'outline', calls: 1, hits: 1, avgLatencyMs: 1 };
    expect(map.usageStats(namespace)).toEqual([
      outline, { op: 'where', calls: 1, hits: 1, avgLatencyMs: 2 },
    ]);
    expect(map.usageStats()).toEqual([
      outline, { op: 'where', calls: 2, hits: 1, avgLatencyMs: 4 },
    ]);
  });

  it('places the default map beside the supplied database', () => {
    expect(defaultCodeMapPath(join(root, 'custom.db'))).toBe(join(root, 'codemap.db'));
  });
});
