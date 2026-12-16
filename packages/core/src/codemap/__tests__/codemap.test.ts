/** Protect incremental indexing, cross-language call resolution and namespace isolation. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeMap, defaultCodeMapPath } from '../CodeMap.js';
import * as indexer from '../indexer.js';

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
  it('resolves local and unique Bash calls from functions and top level', async () => {
    write('ops/run.sh', [
      'function launch {',
      '  prepare',
      '  from_lib',
      '  alpha',
      '}',
      'prepare() { echo ready; }',
      'launch',
    ].join('\n'));
    write('ops/lib.bash', 'from_lib() { :; }\nprepare() { :; }');
    await map.index({ root, namespace });
    expect(map.outline({ namespace, path: 'ops/run.sh' }).children).toMatchObject([
      { name: 'launch', symbolKind: 'function', lang: 'bash', startLine: 1, endLine: 5 },
      { name: 'prepare', symbolKind: 'function', lang: 'bash', startLine: 6, endLine: 6 },
    ]);
    expect(map.whoCalls({ namespace, symbol: 'launch' }).callers).toMatchObject([
      { node: { kind: 'file', name: 'run.sh' }, confidence: 0.9 },
    ]);
    expect(map.whoCalls({ namespace, symbol: 'prepare', path: 'ops/run.sh' }).callers)
      .toMatchObject([{ node: { name: 'launch' }, confidence: 0.9 }]);
    expect(map.whoCalls({ namespace, symbol: 'prepare', path: 'ops/lib.bash' }).callers).toEqual([]);
    expect(map.whoCalls({ namespace, symbol: 'alpha' }).callers.some(c => c.node.lang === 'bash')).toBe(false);
    const query = { namespace, symbol: 'from_lib' };
    expect(map.whoCalls(query).callers).toMatchObject([
      { node: { name: 'launch' }, confidence: 0.5 },
    ]);
    write('other.sh', 'from_lib() { :; }');
    await map.index({ root, namespace, files: ['other.sh'] });
    expect(map.whoCalls(query).callers).toEqual([]);
  });

  it('imports literal Bash sources and script-relative prefixes only', async () => {
    const targets = ['common.sh', 'ops/a.sh', 'ops/b.bash', 'ops/c.sh', 'ops/d.sh', 'ops/e.sh'];
    for (const path of targets) write(path, '');
    write('ops/run.bash', [
      'source ../common.sh',
      ". './a.sh'",
      'source "b.bash" arg',
      'source "$(dirname "$0")/c.sh"',
      '. "$(dirname "${BASH_SOURCE[0]}")/d.sh"',
      'source "${BASH_SOURCE%/*}/e.sh"',
      'source /common.sh',
      'source "$DIR/a.sh"',
      'source "$(pwd)/a.sh"',
      'source "${BASH_SOURCE%/*}/$file"',
      'source *.sh',
      'source',
    ].join('\n'));
    await map.index({ root, namespace });
    const rows = map.db.prepare(`
      SELECT t.path FROM sources s JOIN nodes f ON f.id = s.file_id
      LEFT JOIN nodes t ON t.id = s.target WHERE f.path = 'ops/run.bash' ORDER BY t.path
    `).all();
    expect(rows).toEqual(targets.map(path => ({ path })));
    expect(map.impact({ namespace, target: 'ops/c.sh' }).affected).toMatchObject([
      { via: 'imports', node: { path: 'ops/run.bash', lang: 'bash' } },
    ]);
  });

  it('nests ATX headings and closes their ranges at peers, ancestors and EOF', async () => {
    write('guide.md', [
      '# **Setup** for `some_name` ###',
      '### [Install](a.ts)',
      '###### _Details_',
      '````sh',
      '# hidden',
      '```',
      '## still hidden',
      '````',
      '  ### Next',
      '#not a heading',
      '####### too deep',
      '# End',
      'text',
      '',
    ].join('\r\n'));
    await map.index({ root, namespace });
    const outline = map.outline({ namespace, path: 'guide.md' });
    expect(outline.node?.lang).toBe('markdown');
    expect(outline.children).toMatchObject([
      { name: 'Setup for some_name', symbolKind: 'heading', startLine: 1, endLine: 11 },
      { name: 'Install', startLine: 2, endLine: 8 },
      { name: 'Details', startLine: 3, endLine: 8 },
      { name: 'Next', startLine: 9, endLine: 11 },
      { name: 'End', startLine: 12, endLine: 13 },
    ]);
    expect(map.db.prepare(`
      SELECT p.name FROM nodes h JOIN nodes p ON p.id = h.parent
      WHERE h.path = 'guide.md' AND h.kind = 'symbol' ORDER BY h.start_line
    `).all()).toEqual(['guide.md', 'Setup for some_name', 'Install', 'Setup for some_name', 'guide.md']
      .map(name => ({ name })));
  });

  it('links relative Markdown destinations outside fences to exact indexed files', async () => {
    write('docs/run.sh', '');
    write('docs/guide.md', [
      '[script](run.sh?mode=fast#start) and [code](../a.ts#L1 "title")',
      '[id]: ../pkg/mod.py?raw=1',
      '[other]: <./more notes.md#top> "More"',
      '[abs](/docs/run.sh) [host](//docs/run.sh) [local](#top)',
      '[external](https://example.org) [mail](mailto:a@example.org)',
      '[missing](../c.js) [short](../b)',
      '```',
      '[code](../legacy.js)',
      '[id]: ../b.ts',
      '```',
      '~~~',
      '[hidden](../main.py)',
      '~~~',
    ].join('\n'));
    write('docs/more notes.md', 'more');
    await map.index({ root, namespace });
    expect(map.db.prepare(`
      SELECT t.path FROM edges e JOIN nodes f ON f.id = e.src JOIN nodes t ON t.id = e.dst
      WHERE f.path = 'docs/guide.md' AND f.kind = 'file' AND e.kind = 'imports' ORDER BY t.path
    `).all()).toEqual(['a.ts', 'docs/more notes.md', 'docs/run.sh', 'pkg/mod.py'].map(path => ({ path })));
    expect(map.db.prepare(`
      SELECT count(*) AS n FROM sources s JOIN nodes f ON f.id = s.file_id WHERE f.path = 'docs/guide.md'
    `).get()).toEqual({ n: 6 });
  });

  it('excludes headings from named and bound calls and JS extension guessing', async () => {
    write('guide.md', '# Overview\n# alpha');
    write('run.sh', 'Overview');
    write('caller.ts', "import { Overview } from './guide.md'; Overview();");
    write('other.ts', "import './guide'; import './run'; Overview();");
    await map.index({ root, namespace });
    expect(map.whoCalls({ namespace, symbol: 'Overview' }).callers).toEqual([]);
    expect(map.whoCalls({ namespace, symbol: 'alpha', path: 'guide.md' }).callers).toEqual([]);
    expect(map.impact({ namespace, target: 'guide.md' }).affected)
      .toMatchObject([{ node: { path: 'caller.ts' }, via: 'imports' }]);
    expect(map.impact({ namespace, target: 'run.sh' }).affected).toEqual([]);
  });

  it('resolves local paths before root paths and keeps the deepest doc and first entry', async () => {
    write('view.tsx', '');
    write('AGENTS.md', '- `ui/view.tsx` — root copy\n- `ui/` — screens');
    write('ui/ReAdMe.MD', [
      '* **`./view.tsx`**: Renders   the [main view](docs/view.md) with `View`',
      '  and **shared** _controls_. [`guide.md`](guide.md)',
      '  - nested list item',
      '1. `view.tsx` – later copy',
      '`pkg/mod.py` - root fallback',
      '  `../a.ts` — relative parent',
      '    second line',
      '',
      '    separate paragraph',
      '`/view.tsx` — route',
      '`GET /x` — endpoint',
      '`missing.ts` — missing',
      '`b.ts` — [`guide.md`](guide.md)',
    ].join('\r\n'));
    write('ui/claude.Md', '- `main.py` — runs Python');
    write('notes.md', '`c.ts`: unrelated');
    await map.index({ root, namespace });
    expect(map.descriptions(namespace)).toEqual(new Map([
      ['ui', 'screens'],
      ['ui/view.tsx', 'Renders the main view with View and shared controls.'],
      ['pkg/mod.py', 'root fallback'],
      ['a.ts', 'relative parent second line'],
      ['main.py', 'runs Python'],
    ]));
    expect(map.db.prepare('SELECT doc FROM code_descriptions WHERE path = ?').get('ui/view.tsx'))
      .toEqual({ doc: 'ui/ReAdMe.MD' });
    expect(map.descriptions(namespace, ['missing', 'ui'])).toEqual(new Map([['ui', 'screens']]));
    expect(map.descriptions(namespace, []).size).toBe(0);
  });

  it('prefers local docs over equally deep references from other folders', async () => {
    write('docs/agents.md', '`ui/view.tsx`: migration note');
    write('ui/AGENTS.md', '`ui/view.tsx`: draws the screen\n`.`: screens');
    write('ui/README.md', '`view.tsx`: another local entry');
    write('z/README.md', '`ui`: unrelated note');
    await map.index({ root, namespace });
    expect(map.descriptions(namespace)).toEqual(new Map([
      ['ui/view.tsx', 'draws the screen'], ['ui', 'screens'],
    ]));
  });

  it('caps descriptions at 200 characters including the ellipsis', async () => {
    write('README.md', [
      '`a.ts`: ' + 'a'.repeat(200),
      '`b.ts`: ' + 'word '.repeat(41),
      '`c.ts`: ' + 'x'.repeat(201),
    ].join('\n'));
    await map.index({ root, namespace });
    const descriptions = map.descriptions(namespace);
    expect(descriptions.get('a.ts')).toBe('a'.repeat(200));
    expect(descriptions.get('b.ts')).toBe('word '.repeat(40).trimEnd() + '…');
    expect(descriptions.get('c.ts')).toBe('x'.repeat(199) + '…');
  });

  it('refreshes all docs on scoped and unchanged runs without crossing namespaces', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root, timeout: 10_000 });
    write('.gitignore', 'node_modules/\nCLAUDE.md\n');
    write('CLAUDE.md', '`a.ts`: ignored');
    write('README.md', '`a.ts`: original\n`ui`: screens\n`ui/view.tsx`: view');
    execFileSync('git', ['add', 'README.md'], { cwd: root, timeout: 10_000 });
    await map.index({ root, namespace });
    await map.index({ root, namespace: 'other' });
    write('README.md', '`a.ts`: updated\n`ui`: screens\n`ui/view.tsx`: view');
    unlinkSync(join(root, 'ui/view.tsx'));
    await map.index({ root, namespace, files: ['ui/view.tsx'] });
    expect(map.descriptions(namespace)).toEqual(new Map([['a.ts', 'updated']]));
    write('README.md', '`b.ts`: new');
    expect(await map.index({ root, namespace })).toMatchObject({ filesParsed: 1 });
    expect(await map.index({ root, namespace })).toMatchObject({ filesParsed: 0 });
    expect(map.descriptions(namespace)).toEqual(new Map([['b.ts', 'new']]));
    unlinkSync(join(root, 'README.md'));
    await map.index({ root, namespace, files: [] });
    expect(map.descriptions(namespace).size).toBe(0);
    expect(map.descriptions('other').get('a.ts')).toBe('original');
  });

  it('describes only files and modules across graph queries', async () => {
    write('README.md', '`.`: root\n`pkg`: package\n`pkg/mod.py`: defines f\n`main.py`: calls f');
    await map.index({ root, namespace });
    expect(map.outline({ namespace }).node).not.toHaveProperty('description');
    expect(map.outline({ namespace, path: '.' }).node?.description).toBe('root');
    expect(map.where({ namespace, name: 'pkg', kind: 'module' }).nodes[0]?.description).toBe('package');
    const folder = map.outline({ namespace, path: 'pkg' });
    expect(folder.node?.description).toBe('package');
    expect(folder.children.find((n) => n.name === 'mod.py')?.description).toBe('defines f');
    expect(folder.children.find((n) => n.name === '__init__.py')).not.toHaveProperty('description');
    const calls = map.whoCalls({ namespace, symbol: 'f' });
    expect(calls.target[0]).not.toHaveProperty('description');
    expect(calls.callers[0]?.node.description).toBe('calls f');
    const impact = map.impact({ namespace, target: 'pkg/mod.py' });
    expect(impact.target[0]?.description).toBe('defines f');
    expect(impact.affected[0]?.node.description).toBe('calls f');
  });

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

  it('suggests names by shared camel, snake or kebab part or as a prefix of the query', async () => {
    write('d.ts', 'function common() {}');
    write('e.ts', 'function common() {}');
    await map.index({ root, namespace });
    const suggest = (name: string) => map.suggest({ namespace, name });
    expect(suggest('betaRunner')).toEqual([{ name: 'beta', kind: 'symbol', path: 'b.ts' }]);
    expect(suggest('alphaz')).toEqual([{ name: 'alpha', kind: 'symbol', path: 'a.ts' }]);
    expect(suggest('zzz-alpha-kit').map((s) => s.name)).toEqual(['aAlpha', 'alpha']);
    // Six `common` symbols share the snake part; five come back, by path.
    expect(suggest('common_helper').map((s) => s.path)).toEqual([
      'a.ts', 'c.ts', 'd.ts', 'e.ts', 'legacy.js',
    ]);
    // One shared part beats a prefix; among equals the closer length wins.
    expect(suggest('alphaBeta').map((s) => s.name)).toEqual(['aAlpha', 'alpha', 'beta', 'alphabet']);
    expect(map.suggest({ namespace, name: 'alphaBeta', limit: 1 })).toHaveLength(1);
    expect(suggest('xyQ')).toEqual([]);
    expect(map.suggest({ namespace: 'other', name: 'betaRunner' })).toEqual([]);
  });

  it('counts symbols per file in one query', async () => {
    await map.index({ root, namespace });
    expect(map.symbolCounts(namespace, ['a.ts', 'pkg/__init__.py', 'pkg/mod.py', 'missing'])).toEqual(
      new Map([['a.ts', 5], ['pkg/mod.py', 1]])
    );
    expect(map.symbolCounts(namespace, []).size).toBe(0);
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
    const explicit = { inferred: false };
    expect(map.memoryRefsFor(namespace, ['a.ts'], [])).toEqual([{ memoryId: 'one', ...file, ...explicit }]);
    const symbols = [{ path: 'b.ts', name: 'beta' }];
    expect(map.memoryRefsFor(namespace, [], symbols)).toEqual([
      { memoryId: 'one', ...symbol, ...explicit },
    ]);
    map.removeMemoryRefs('one');
    expect(map.memoryRefsFor(namespace, ['a.ts'], symbols)).toEqual([]);
    expect(map.memoryRefsFor('other', ['a.ts'], [])).toEqual([{ memoryId: 'two', ...file, ...explicit }]);
  });

  it('matches symbol refs by path and name together', () => {
    map.addMemoryRefs('right', namespace, [{ path: 'a.ts', symbol: 'shared' }]);
    map.addMemoryRefs('wrong', namespace, [{ path: 'c.ts', symbol: 'shared' }]);
    const symbols = [{ path: 'a.ts', name: 'shared' }, { path: 'c.ts', name: 'gamma' }];
    expect(map.memoryRefsFor(namespace, ['b.ts'], symbols)).toEqual([
      { memoryId: 'right', path: 'a.ts', symbol: 'shared', inferred: false },
    ]);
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

describe('Next.js', () => {
  it('indexes exported HTTP methods and aliases at their export lines', async () => {
    const path = 'src/app/(ops)/api/@panel/tasks/[id]/route.mts';
    write(path, [
      'async function handle() {}',
      'export async function GET() {',
      '  return handle();',
      '}',
      'export const POST = () => handle(), PUT = handle;',
      'export { handle as PATCH, handle as DELETE };',
      'export { HEAD, OPTIONS } from "./methods";',
      'export const runtime = "nodejs";',
      'export type { GET };',
      'export { type POST };',
      'export default function DELETE() {}',
      'function OPTIONS() {}',
      'export interface Extra {}',
    ].join('\n'));
    await map.index({ root, namespace });
    const routes = map.outline({ namespace, path }).children.filter(n => n.symbolKind === 'route');
    expect(routes.map(n => [n.name, n.startLine, n.endLine])).toEqual([
      ['GET /api/tasks/[id]', 2, 4], ['POST /api/tasks/[id]', 5, 5],
      ['PUT /api/tasks/[id]', 5, 5], ['PATCH /api/tasks/[id]', 6, 6],
      ['DELETE /api/tasks/[id]', 6, 6], ['HEAD /api/tasks/[id]', 7, 7],
      ['OPTIONS /api/tasks/[id]', 7, 7],
    ]);
    expect(map.where({ namespace, name: '/api/tasks' }).nodes).toHaveLength(7);
    expect(map.db.prepare(`SELECT count(*) FROM nodes s JOIN nodes p ON s.parent = p.id
      WHERE s.symbol_kind = 'route' AND p.kind = 'file'`).pluck().get()).toBe(7);
    expect(map.whoCalls({ namespace, symbol: 'handle' }).callers.map(c => c.node.name))
      .toEqual(['GET', 'POST']);
  });

  it('refreshes pre-request hashes once and excludes URL symbols from unique names', async () => {
    const path = 'app/page.ts';
    const source = "fetch('/api/a');";
    write(path, source);
    write('app/api/a/route.js', 'export var GET = handler;');
    await map.index({ root, namespace });
    map.db.prepare("UPDATE nodes SET content_hash = ? WHERE kind = 'file' AND path = ?")
      .run(createHash('sha256').update(source).digest('hex'), path);
    expect(await map.index({ root, namespace })).toMatchObject({ filesParsed: 1 });
    expect(await map.index({ root, namespace })).toMatchObject({ filesParsed: 0 });
    expect(map.whoCalls({ namespace, symbol: 'GET /api/a' }).callers).toMatchObject([
      { node: { kind: 'file', path, stale: false } },
    ]);
    // Use identifier-shaped names so the code-token regexp cannot mask the kind filter.
    map.db.exec("UPDATE nodes SET name = symbol_kind || 'Example' WHERE symbol_kind IN ('page', 'route')");
    expect(map.inferMemoryRefs(namespace, [
      { id: 'names', content: 'pageExample() routeExample()' },
    ])).toBe(0);
  });

  it('maps root, grouped and dynamic pages and Pages API files to whole-file symbols', async () => {
    const pages = [
      ['app/page.tsx', '/'], ['src/app/(main)/@left/blog/[...slug]/page.js', '/blog/[...slug]'],
      ['pages/index.jsx', '/'], ['src/pages/users/[id]/index.ts', '/users/[id]'],
      ['pages/blog/[[...slug]].tsx', '/blog/[[...slug]]'],
      ['pages/api/items/index.js', 'ANY /api/items'], ['src/pages/api/[id].ts', 'ANY /api/[id]'],
    ] as const;
    for (const [path] of pages) write(path, '// one\n// two\n');
    for (const path of ['pages/_app.tsx', 'src/pages/_document.js', 'app/page.mts',
      'app/route.mjs', 'app/layout.tsx', 'lib/app/page.jsx', 'pages/about.py']) write(path, '');
    await map.index({ root, namespace });
    for (const [path, name] of pages) {
      expect(map.outline({ namespace, path }).children).toMatchObject([{
        name, symbolKind: name.startsWith('ANY') ? 'route' : 'page', startLine: 1, endLine: 2,
      }]);
    }
    expect(map.where({ namespace, name: '/', kind: 'symbol' }).nodes).toHaveLength(pages.length);
  });

  it('infers literal fetch methods, member verbs and wrapper prefixes', async () => {
    write('app/api/items/route.jsx', 'export { GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS };');
    write('ui/items.tsx', [
      "function read() { fetch(/* path */ '/api/items?sort=asc#top'); }",
      "function load() { window.fetch('/api/items/', { headers }); }",
      "function create() { fetch('/api/items', { ...opts, 'method': 'post' }); }",
      "function save() { fetch('/api/items', { method: `POST` }); }",
      "function send() { PoStJson('/api/items'); }",
      "function change() { axios.put('/api/items'); }",
      "function edit() { patchRecord('/api/items'); }",
      "function remove() { client.deleteItem('/api/items'); }",
      "function info() { client.head('/api/items'); }",
      "function check() { client.options('/api/items'); }",
    ].join('\n'));
    await map.index({ root, namespace });
    const byMethod = { GET: ['read', 'load'], POST: ['create', 'save', 'send'], PUT: ['change'],
      PATCH: ['edit'], DELETE: ['remove'], HEAD: ['info'], OPTIONS: ['check'] };
    for (const [method, names] of Object.entries(byMethod)) {
      expect(map.whoCalls({ namespace, symbol: method + ' /api/items' }).callers)
        .toMatchObject(names.map(name => ({ node: { name }, confidence: 0.9, via: 'requests' })));
    }
  });

  it('fans out unknown methods and keeps the strongest edge per caller', async () => {
    write('app/api/tasks/route.js', 'export function GET() {}\nexport const POST = handler;');
    write('app/tasks/page.jsx', [
      "function mixed() { request('/api/tasks'); getTasks('/api/tasks'); request('/api/tasks'); }",
      "function dynamic() { fetch('/api/tasks', { method: action }); }",
      "function interpolated() { fetch('/api/tasks', { method: `${action}` }); }",
      "function shorthand() { fetch('/api/tasks', { method }); }",
      "function spread() { fetch('/api/tasks', { ...options }); }",
      "function config() { fetch('/api/tasks', options); }",
      "function other() { factory()('/api/tasks'); }",
      "function missing() { axios.delete('/api/tasks'); }",
    ].join('\n'));
    await map.index({ root, namespace });
    for (const method of ['GET', 'POST']) {
      const { callers } = map.whoCalls({ namespace, symbol: method + ' /api/tasks' });
      expect(callers.map(c => [c.node.name, c.confidence])).toEqual([
        ['mixed', method === 'GET' ? 0.9 : 0.6], ['dynamic', 0.6], ['interpolated', 0.6], ['shorthand', 0.6],
        ['spread', 0.6], ['config', 0.6], ['other', 0.6],
      ]);
    }
  });

  it('accepts only first-argument API literals in JS and TS calls', async () => {
    write('pages/api/tasks.ts', 'export default handler;');
    write('client.js', [
      "postJson('/api/tasks#new');", "fetch(base, '/api/tasks');", "fetch('/api/' + name);",
      "fetch('https://example.org/api/tasks');", "fetch('/tasks');", "new Client('/api/tasks');",
      'fetch`/api/tasks`;', 'fetch(`${base}/api/tasks`);', 'fetch();',
      "if (url.startsWith('/api/tasks')) {}", "/^x/.test('/api/tasks');",
    ].join('\n'));
    write('script.py', "fetch('/api/tasks')");
    write('other.mts', "function proxy() { request('/api/tasks'); }");
    await map.index({ root, namespace });
    expect(map.db.prepare('SELECT count(*) FROM requests').pluck().get()).toBe(2);
    expect(map.whoCalls({ namespace, symbol: 'ANY /api/tasks' }).callers).toMatchObject([
      { node: { kind: 'file', name: 'client.js' }, confidence: 0.9, via: 'requests' },
      { node: { name: 'proxy' }, confidence: 0.6, via: 'requests' },
    ]);
  });

  it('ranks static, dynamic and catch-all paths before filtering methods', async () => {
    for (const part of ['items/new', 'items/[id]', 'items/[...path]', 'docs/[[...slug]]',
      'info', 'info/[[...rest]]', 'links/[id]/[key]']) {
      write('app/api/' + part + '/route.ts', 'export function GET() {}');
    }
    write('app/api/items/[id]/route.ts', 'export { GET, POST };');
    write('client.ts', [
      "function exact() { fetch('/api/items/new'); }",
      "function blocked() { postJson('/api/items/new'); }",
      "function detail() { fetch('/api/items/42'); }",
      'function template() { fetch(`/api/items/${x ? a : b}#${hash}`); }',
      "function none() { fetch('/api/items'); }",
      'function many() { fetch(`/api/items/${id}/extra`); }',
      "function empty() { fetch('/api/docs'); }",
      "function nested() { fetch('/api/docs/a/b'); }",
      "function direct() { fetch('/api/info'); }",
      'function two() { fetch(`/api/links/${a}/${b}?p=${page}`); }',
    ].join('\n'));
    await map.index({ root, namespace });
    const callers = (symbol: string) => map.whoCalls({ namespace, symbol }).callers.map(c => c.node.name);
    expect(callers('GET /api/items/new')).toEqual(['exact']);
    expect(callers('GET /api/items/[id]')).toEqual(['detail', 'template']);
    expect(callers('POST /api/items/[id]')).toEqual([]);
    expect(callers('GET /api/items/[...path]')).toEqual(['many']);
    expect(callers('GET /api/docs/[[...slug]]')).toEqual(['empty', 'nested']);
    expect(callers('GET /api/info')).toEqual(['direct']);
    expect(callers('GET /api/info/[[...rest]]')).toEqual([]);
    expect(callers('GET /api/links/[id]/[key]')).toEqual(['two']);
  });

  it('traverses requests, calls and imports from routes and files', async () => {
    const path = 'app/api/items/route.tsx';
    write(path, 'export const GET = () => null;');
    write('client.ts', "export function loadItems() { fetch('/api/items'); }");
    write('app/items/page.tsx', "import { loadItems } from '../../client';\nfunction Items() { loadItems(); }");
    await map.index({ root, namespace });
    const symbol = 'GET /api/items';
    const direct = { node: { name: 'loadItems' }, via: 'requests', depth: 1, confidence: 0.9 };
    const indirect = { node: { name: 'Items' }, via: 'calls', depth: 2, confidence: 0.9 * 0.8 };
    expect(map.whoCalls({ namespace, symbol, depth: 2 }).callers).toMatchObject([direct, indirect]);
    for (const target of [path, symbol]) {
      expect(map.impact({ namespace, target }).affected).toMatchObject([
        direct, { node: { name: 'page.tsx' }, via: 'imports', confidence: 0.9 }, indirect,
      ]);
    }
  });

  it('relinks unchanged callers on route changes and isolates namespaces', async () => {
    const path = 'app/api/a/route.ts';
    const query = { namespace, symbol: 'GET /api/a' };
    write('client.ts', "fetch('/api/a');");
    await map.index({ root, namespace });
    write(path, 'export function GET() {}');
    await map.index({ root, namespace: 'other' });
    expect(map.whoCalls(query).callers).toEqual([]);
    const update = { root, namespace, files: [path] };
    expect(await map.index(update)).toMatchObject({ filesParsed: 1 });
    expect(map.whoCalls(query).callers).toHaveLength(1);
    map.db.prepare("DELETE FROM edges WHERE kind = 'requests' AND src IN (SELECT id FROM nodes WHERE namespace = ?)").run(namespace);
    expect(await map.index(update)).toMatchObject({ filesParsed: 0 });
    expect(map.whoCalls(query).callers).toHaveLength(1);
    write(path, 'export function POST() {}');
    await map.index(update);
    expect(map.whoCalls({ namespace, symbol: 'POST /api/a' }).callers).toEqual([]);
    unlinkSync(join(root, path));
    await map.index(update);
    expect(map.whoCalls(query).target).toEqual([]);
    write('client.ts', '');
    await map.index({ root, namespace, files: ['client.ts'] });
    expect(map.db.prepare('SELECT count(*) FROM requests').pluck().get()).toBe(1);
    expect(map.whoCalls({ ...query, namespace: 'other' }).callers).toHaveLength(1);
  });
});

describe('inferred memory refs', () => {
  const refsOf = (id: string) => {
    const db = new Database(join(root, 'codemap.db'), { readonly: true });
    try {
      return db
        .prepare('SELECT path, symbol, inferred FROM memory_code_refs WHERE memory_id = ? ORDER BY path, symbol')
        .all(id);
    } finally {
      db.close();
    }
  };
  const fileRef = (path: string) => ({ path, symbol: '', inferred: 1 });
  const symbolRef = (path: string, symbol: string) => ({ path, symbol, inferred: 1 });

  beforeEach(async () => {
    write('lib/dev-agent/presence.ts', `export function buildPresence() {}
export function handler() {}
export function presencecheck() {}
export function ambiguousName() {}`);
    write('x/lib/util.ts', 'export function ambiguousName() {}\nexport function uniqueHelper() {}');
    write('y/lib/util.ts', 'export function ambiguousName() {}');
    write('src/__tests__/mock.test.ts', 'function mockedThing() {}');
    await map.index({ root, namespace });
  });

  it('links doc and script paths and cited headings without treating headings as unique names', async () => {
    write('AGENTS.md', '# Overview\n## Steps\nSee below\n# uniqueHelper');
    write('ops/x.sh', 'deploy_app() { :; }');
    write('init.bash', '');
    await map.index({ root, namespace });
    const content = 'AGENTS.md:3 ops/x.sh init.bash a.ts';
    map.inferMemoryRefs(namespace, [
      { id: 'paths', content },
      { id: 'global', content, namespace: null },
      { id: 'names', content: '`Overview` `deploy_app` uniqueHelper()' },
    ]);
    expect(refsOf('paths')).toEqual([
      fileRef('AGENTS.md'), symbolRef('AGENTS.md', 'Steps'), fileRef('init.bash'), fileRef('ops/x.sh'),
    ]);
    expect(refsOf('global')).toEqual([fileRef('ops/x.sh')]);
    expect(refsOf('names')).toEqual([
      symbolRef('ops/x.sh', 'deploy_app'), symbolRef('x/lib/util.ts', 'uniqueHelper'),
    ]);
  });

  it('skips auto session summaries and clears their old inferred refs on rescan', () => {
    const content = 'Claude Code session abc-123: ./a.ts:2 and uniqueHelper()';
    map.inferMemoryRefs(namespace, [{ id: 'old', content: './a.ts:2' }]);
    expect(map.inferMemoryRefs(namespace, [{ id: 'new', content }])).toBe(0);
    map.inferMemoryRefs(namespace, [
      { id: 'old', content }, { id: 'quoted', content: 'Quoted ' + content },
    ], { replace: true });
    expect(refsOf('old')).toEqual([]);
    expect(refsOf('quoted')).toHaveLength(3);
  });

  it('links the first cited line per innermost symbol and ignores columns and global lines', async () => {
    const path = 'src/nested.ts';
    write(path, 'class Box {\n  handler() {\n    return "café";  \r\n  }\n  other() {}\n}');
    await map.index({ root, namespace, files: [path] });
    const content = 'src/nested.ts:3:12 src/nested.ts:2 src/nested.ts:5 ./a.ts:2';
    map.inferMemoryRefs(namespace, [
      { id: 'local', content }, { id: 'global', content, namespace: null },
    ]);
    expect(map.memoryRefsFor(namespace, [path, 'a.ts'])).toEqual([
      { memoryId: 'local', path, inferred: true },
      { memoryId: 'local', path, inferred: true, symbol: 'handler', line: 3 },
      { memoryId: 'local', path, inferred: true, symbol: 'other', line: 5 },
      { memoryId: 'local', path: 'a.ts', inferred: true },
      { memoryId: 'local', path: 'a.ts', inferred: true, symbol: 'm', line: 2 },
      { memoryId: 'global', path, inferred: true },
    ]);
    const db = new Database(join(root, 'codemap.db'), { readonly: true });
    try {
      expect(db.prepare("SELECT line_text FROM memory_code_refs WHERE symbol = 'handler'").get())
        .toEqual({ line_text: 'return "café";' });
    } finally {
      db.close();
    }
  });

  it('keeps short lines without snapshots and file citations outside symbols', async () => {
    const path = 'pkg/mod.py';
    write(path, '# header\ndef f():\n    x=1\n');
    await map.index({ root, namespace, files: [path] });
    const memory = { id: 'short', content: 'pkg/mod.py:3 and pkg/mod.py:1' };
    map.inferMemoryRefs(namespace, [memory]);
    write(path, '# changed\ndef f():\n    pass\n');
    await map.index({ root, namespace, files: [path] });
    map.inferMemoryRefs(namespace, [memory], { replace: true });
    write(path, '# changed\ndef f():\n    return 1\n    pass\n');
    expect(map.memoryRefsFor(namespace, [path])).toEqual([
      { memoryId: 'short', path, inferred: true, line: 1, now: null },
      { memoryId: 'short', path, inferred: true, symbol: 'f', line: 3 },
    ]);
  });

  it('relocates to the nearest matching line and keeps lost snapshots across rescans', async () => {
    const path = 'src/move.ts';
    const memory = { id: 'move', content: 'src/move.ts:5' };
    const rescan = async (source: string) => {
      write(path, source);
      await map.index({ root, namespace, files: [path] });
      map.inferMemoryRefs(namespace, [memory], { replace: true });
    };
    const ref = { memoryId: memory.id, path, inferred: true };
    const refs = () => map.memoryRefsFor(namespace, [path]);
    await rescan('\n\n\nfunction first() {\n    return 42;\n}');
    expect(refs()).toEqual([ref, { ...ref, symbol: 'first', line: 5 }]);
    const moved = 'function far() {\n return 42;\n}\nfunction near() {\n // new\n return 42;\n}';
    write(path, moved);
    expect(refs()).toEqual([ref, { ...ref, symbol: 'first', line: 5, now: 6 }]);
    await rescan(moved);
    expect(refs()).toEqual([ref, { ...ref, symbol: 'near', line: 5, now: 6 }]);
    await rescan('\n\n\nfunction wrong() {\n return 17;\n}');
    expect(refs()).toEqual([{ ...ref, line: 5, now: null }]);
    await rescan('function back() {\n return 42;\n}');
    expect(refs()).toEqual([ref, { ...ref, symbol: 'back', line: 5, now: 2 }]);
    unlinkSync(join(root, path));
    expect(refs()).toEqual([ref, { ...ref, symbol: 'back', line: 5, now: null }]);
  });

  it('reads each cited file once per query even when reading fails', () => {
    map.inferMemoryRefs(namespace, [{ id: 'pair', content: './a.ts:1 ./a.ts:3' }]);
    const read = vi.spyOn(indexer, 'readSource').mockImplementationOnce(() => { throw new Error('denied'); });
    try {
      const refs = () => map.memoryRefsFor(namespace, ['a.ts']).filter((r) => r.line);
      expect(refs().map((r) => r.now)).toEqual([null, null]);
      expect(read).toHaveBeenCalledTimes(1);
      expect(refs().map((r) => r.now)).toEqual([undefined, undefined]);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      read.mockRestore();
    }
  });

  it('clears citations when an explicit ref replaces an inferred ref', () => {
    const memory = { id: 'upgrade', content: './a.ts:1' };
    map.inferMemoryRefs(namespace, [memory]);
    map.addMemoryRefs(memory.id, namespace, [{ path: 'a.ts', symbol: 'alpha' }]);
    map.inferMemoryRefs(namespace, [memory], { replace: true });
    expect(map.memoryRefsFor(namespace, ['a.ts'])).toEqual([
      { memoryId: memory.id, path: 'a.ts', symbol: 'alpha', inferred: false },
      { memoryId: memory.id, path: 'a.ts', inferred: true },
    ]);
  });

  it('links file paths written relative, absolute, under the root name or by a unique suffix', () => {
    const base = basename(root);
    const content = `Fix ./lib/dev-agent/presence.ts:12:3 and ${root}/a.ts, see ${base}/ui/view.tsx`
      + ' and dev-agent/presence.ts. Not c.ts, lib/util.ts, /elsewhere/b.ts or a.tsx.';
    expect(map.inferMemoryRefs(namespace, [{ id: 'paths', content }])).toBe(3);
    expect(refsOf('paths')).toEqual([
      fileRef('a.ts'), fileRef('lib/dev-agent/presence.ts'), fileRef('ui/view.tsx'),
    ]);
  });

  it('links a symbol after its path only when that file defines it', () => {
    const content = '`lib/dev-agent/presence.ts:buildPresence` and lib/dev-agent/presence.ts#missingName,'
      + ' `./a.ts` alpha, ./b.ts handler, pkg/mod.py:f and ./c.ts#beta.';
    map.inferMemoryRefs(namespace, [{ id: 'symbols', content }]);
    expect(refsOf('symbols')).toEqual([
      fileRef('a.ts'), symbolRef('a.ts', 'alpha'), fileRef('b.ts'), fileRef('c.ts'),
      fileRef('lib/dev-agent/presence.ts'), symbolRef('lib/dev-agent/presence.ts', 'buildPresence'),
      fileRef('pkg/mod.py'), symbolRef('pkg/mod.py', 'f'),
    ]);
  });

  it('links a bare name written as code only when long, specific and defined once outside tests', () => {
    const content = 'Call `buildPresence` and uniqueHelper(x); skip `alpha`, `handler`, `mockedThing`,'
      + ' `presencecheck`, ambiguousName() and plain buildPresence.';
    expect(map.inferMemoryRefs(namespace, [{ id: 'names', content }])).toBe(2);
    expect(refsOf('names')).toEqual([
      symbolRef('lib/dev-agent/presence.ts', 'buildPresence'), symbolRef('x/lib/util.ts', 'uniqueHelper'),
    ]);
  });

  it('scopes by memory namespace: global paths of two segments only, others skipped', () => {
    const content = 'lib/dev-agent/presence.ts:buildPresence `uniqueHelper` ./a.ts';
    map.inferMemoryRefs(namespace, [
      { id: 'global', content, namespace: null },
      { id: 'foreign', content, namespace: 'unrelated' },
      { id: 'legacy', content, namespace: basename(root) },
    ]);
    expect(refsOf('global')).toEqual([fileRef('lib/dev-agent/presence.ts')]);
    expect(refsOf('foreign')).toEqual([]);
    expect(refsOf('legacy')).toHaveLength(4);
    expect(map.inferMemoryRefs('not-indexed', [{ id: 'x', content }])).toBe(0);
  });

  it('never downgrades or duplicates an explicit ref and lists explicit refs first', () => {
    map.addMemoryRefs('kept', namespace, [{ path: 'a.ts' }]);
    expect(map.inferMemoryRefs(namespace, [{ id: 'kept', content: 'see ./a.ts' }])).toBe(0);
    expect(map.inferMemoryRefs(namespace, [{ id: 'upgraded', content: 'see ./b.ts and ./a.ts' }])).toBe(2);
    map.addMemoryRefs('upgraded', namespace, [{ path: 'b.ts' }]);
    expect(refsOf('kept')).toEqual([{ path: 'a.ts', symbol: '', inferred: 0 }]);
    expect(refsOf('upgraded')).toEqual([fileRef('a.ts'), { path: 'b.ts', symbol: '', inferred: 0 }]);
    expect(map.memoryRefsFor(namespace, ['a.ts', 'b.ts'], [])).toEqual([
      { memoryId: 'kept', path: 'a.ts', inferred: false },
      { memoryId: 'upgraded', path: 'b.ts', inferred: false },
      { memoryId: 'upgraded', path: 'a.ts', inferred: true },
    ]);
  });

  it('replace drops every inferred ref of the namespace and keeps explicit ones', () => {
    map.addMemoryRefs('explicit', namespace, [{ path: 'a.ts' }]);
    map.inferMemoryRefs(namespace, [{ id: 'old', content: './a.ts' }]);
    expect(map.inferMemoryRefs(namespace, [{ id: 'new', content: './b.ts' }], { replace: true })).toBe(1);
    expect(refsOf('old')).toEqual([]);
    expect(refsOf('new')).toEqual([fileRef('b.ts')]);
    expect(refsOf('explicit')).toEqual([{ path: 'a.ts', symbol: '', inferred: 0 }]);
  });

  it('links rendered components, tsconfig aliases and workspace packages, but not outside packages', async () => {
    write('tsconfig.json', `{
  // "@/*" below is a pattern, not a comment
  "compilerOptions": { "paths": { "@/*": ["./*"], "~panel": ["./ui/panel"], }, },
}`);
    write('web/tsconfig.json', '{ "compilerOptions": { "baseUrl": "src", "paths": { "@/*": ["*"] } } }');
    write('broken/jsconfig.json', '{ nope');
    write('packages/kit/package.json', '{\n  "name": "@demo/kit"\n}');
    write('packages/kit/index.ts', 'export function fromKit() {}');
    write('ui/panel.tsx', 'export function Panel() { return <div />; }\nexport function Check() { return null; }\nexport function div() {}');
    write('web/src/ui/panel.tsx', 'export function Panel() { return null; }');
    write('ui/screen.tsx', `import { Panel } from '@/ui/panel';
import { Check } from 'icons';
import * as Ui from '~panel';
import { fromKit } from '@demo/kit';
export function Screen() { fromKit(); return <div><Panel /><Check /><Ui.Check>x</Ui.Check></div>; }`);
    write('web/src/home.tsx', "import { Panel } from '@/ui/panel';\nexport const Home = () => <Panel></Panel>;");
    write('ui/icon.tsx', "import { Check } from 'icons';\nexport const Icon = () => <Check />;");
    await map.index({ root, namespace });

    const callers = (symbol: string, path: string) => map.whoCalls({ namespace, symbol, path }).callers
      .map(({ node, confidence }) => [node.name, confidence]);
    expect(callers('Panel', 'ui/panel.tsx')).toEqual([['Screen', 0.8]]);
    expect(callers('Panel', 'web/src/ui/panel.tsx')).toEqual([['Home', 0.8]]);
    expect(callers('Check', 'ui/panel.tsx')).toEqual([['Screen', 0.8]]);
    expect(callers('fromKit', 'packages/kit/index.ts')).toEqual([['Screen', 0.5]]);
    expect(callers('div', 'ui/panel.tsx')).toEqual([]);
    expect(map.impact({ namespace, target: 'web/src/ui/panel.tsx', depth: 1 }).affected)
      .toMatchObject(expect.arrayContaining([expect.objectContaining({ via: 'imports' })]));
  });

  it('relinks from a read-only memory database, skipping archived and foreign memories', () => {
    const memoryPath = join(root, 'engram.db');
    const db = new Database(memoryPath);
    db.exec('CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT NOT NULL, namespace TEXT, archived_at TEXT)');
    const add = db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?)');
    add.run('project', 'uses `buildPresence` in ./a.ts', namespace, null);
    add.run('legacy', 'see x/lib/util.ts', basename(root), null);
    add.run('global', 'see lib/dev-agent/presence.ts and `uniqueHelper`', null, null);
    add.run('foreign', 'see ./a.ts', 'unrelated', null);
    add.run('archived', 'see ./a.ts', namespace, '2026-01-01');
    db.close();
    map.inferMemoryRefs(namespace, [{ id: 'stale', content: './b.ts' }]);
    expect(map.relinkMemories(memoryPath, namespace)).toEqual({ memories: 3, refs: 4 });
    expect(refsOf('stale')).toEqual([]);
    expect(refsOf('global')).toEqual([fileRef('lib/dev-agent/presence.ts')]);
    expect(refsOf('archived')).toEqual([]);
  });

  it('adds inferred and citation columns to a legacy code map only once', () => {
    map.close();
    const file = join(root, 'old.db');
    const db = new Database(file);
    db.exec(`CREATE TABLE memory_code_refs (
      memory_id TEXT NOT NULL, namespace TEXT NOT NULL, path TEXT NOT NULL, symbol TEXT NOT NULL,
      PRIMARY KEY(memory_id, namespace, path, symbol))`);
    db.prepare("INSERT INTO memory_code_refs VALUES ('m', ?, 'a.ts', '')").run(namespace);
    db.close();
    map = CodeMap.open(file);
    expect(map.memoryRefsFor(namespace, ['a.ts'], [])).toEqual([
      { memoryId: 'm', path: 'a.ts', inferred: false },
    ]);
    map.close();
    const migrated = new Database(file);
    migrated.prepare(`INSERT INTO memory_code_refs
      (memory_id, namespace, path, symbol, inferred, line, line_text)
      VALUES ('cited', ?, 'a.ts', 'alpha', 1, 1, 'function alpha() {}')`).run(namespace);
    migrated.close();
    map = CodeMap.open(file);
    expect(map.memoryRefsFor(namespace, ['a.ts'])).toEqual([
      { memoryId: 'm', path: 'a.ts', inferred: false },
      { memoryId: 'cited', path: 'a.ts', symbol: 'alpha', inferred: true, line: 1, now: null },
    ]);
  });
});
