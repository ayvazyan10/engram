import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodeMap, defaultCodeMapPath, getDb, schema } from '@engram-ai-memory/core';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { cleanupTestDb } from '../test-helpers/cleanupTestDb.js';

const directory = mkdtempSync(join(tmpdir(), 'atlas-code-'));
const dbPath = join(directory, 'engram.db');
const mapPath = defaultCodeMapPath(dbPath);
const root = join(directory, 'repo');
const ns = 'work';
const headers = { 'x-api-key': 'code-test-key' };
const engine = 'lib/Orders/engine.ts';
const panel = 'components/cart/panel.ts';
const page = 'app/(orders-pages)/page.ts';
const source = 'export function computeTotal() { return 42; }';
let app: FastifyInstance;
let brain: typeof import('../index.js')['brain'];
let buildApp: typeof import('../index.js')['buildApp'];
let map: CodeMap | undefined;

beforeAll(async () => {
  vi.stubEnv('ENGRAM_DB_PATH', dbPath);
  vi.stubEnv('ENGRAM_DECAY_INTERVAL', '0');
  vi.stubEnv('ENGRAM_API_KEY', headers['x-api-key']);
  vi.stubEnv('ENGRAM_NAMESPACE_MODE', 'none');
  vi.stubEnv('ENGRAM_NAMESPACE', '');
  vi.stubEnv('ENGRAM_SYNC_URL', '');
  ({ brain, buildApp } = await import('../index.js'));
  await brain.initialize();
});
beforeEach(async () => {
  getDb().delete(schema.memories).run();
  app = await buildApp();
  await app.ready();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  map?.close();
  map = undefined;
  cleanupTestDb(mapPath);
  rmSync(root, { recursive: true, force: true });
});
afterAll(async () => {
  await brain.shutdown();
  rmSync(directory, { force: true, recursive: true });
  vi.unstubAllEnvs();
});

async function index(files: Record<string, string>, namespace = ns) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  map ??= CodeMap.open(mapPath);
  await map.index({ root, namespace, files: Object.keys(files) });
  return map;
}
function memory(id: string, extra: Partial<typeof schema.memories.$inferInsert> = {}) {
  const now = '2026-01-01T00:00:00Z';
  getDb().insert(schema.memories).values({ id, type: 'semantic', content: id, namespace: ns,
    importance: 0.7, createdAt: now, updatedAt: now, ...extra }).run();
}
function get(path: string) {
  return app.inject({ method: 'GET', url: '/api/code/' + path, headers });
}
function post(body: unknown, query = '') {
  return app.inject({ method: 'POST', url: '/api/code/areas' + query,
    headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
}
async function read(path: string) {
  const response = await get(path);
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

describe('Atlas Code routes', () => {
  it('answers a first visit while an index run holds the write lock (D-24)', async () => {
    const { db } = await index({ [engine]: source, [panel]: '' });
    db.exec('BEGIN IMMEDIATE');
    try {
      expect((await read('projects')).projects).toHaveLength(1);
      expect((await read('overview?ns=work')).areas.length).toBeGreaterThan(0);
    } finally { db.exec('ROLLBACK'); }
    expect((await post({ ns, action: 'rename', a: 'cart', name: 'Basket' })).statusCode).toBe(200);
    expect((await read('overview?ns=work')).areas.map((a: { name: string }) => a.name)).toContain('Basket');
  });

  it('returns area, folder and file descriptions only in the contracted fields', async () => {
    await index({
      'AGENTS.md': [
        '`components/cart` — Cart panel',
        '`lib/cart` — Cart logic',
        '`components/cart/panel.ts` — draws the `cart`',
        '`lib/index.ts` — Library entry point',
        '`.` — Root sources',
      ].join('\n'),
      [panel]: source, 'lib/cart/items.ts': '', 'app/cart/page.ts': '', 'index.ts': '', 'lib/index.ts': '',
    });
    const result = await read('overview?ns=work');
    expect(result.areas[0]).toMatchObject({ id: 'cart', description: 'Cart logic' });
    const entry = await read('area?ns=work&id=index.ts');
    expect(entry.area).not.toHaveProperty('description');
    expect(entry.folders[0].description).toBe('Root sources');
    const { area, folders } = await read('area?ns=work&id=cart');
    expect(area).toEqual(result.areas[0]);
    expect(folders[0]).not.toHaveProperty('description');
    expect(folders[1]).toMatchObject({ path: 'components/cart', description: 'Cart panel',
      files: [{ path: panel, description: 'Draws the cart' }] });
    expect(folders[2].files[0]).not.toHaveProperty('description');
    const { file, outline } = await read('file?ns=work&path=' + panel);
    expect(file.description).toBe('Draws the cart');
    expect(outline[0]).not.toHaveProperty('description');
    expect((await read('file?ns=work&path=app/cart/page.ts')).file).not.toHaveProperty('description');
    expect((await read('search?ns=work&q=panel.ts')).hits[0]).not.toHaveProperty('description');
  });

  it('prefers the area’s own folders in order before falling back to merged ids', async () => {
    await index({
      'README.md': [
        '`components/shop`: Shop UI', '`app/shop`: Shop page',
        '`app/store`: Store page', '`app/api/store`: Store API',
        '`app/api/orders`: Order API', '`apps/orders`: Order app',
        '`apps/kit`: Kit app', '`packages/kit`: Kit package',
        '`packages/base`: Base package', '`lib/cart`: Cart logic',
      ].join('\n'),
      'components/shop/view.ts': '', 'app/shop/page.ts': '',
      'app/store/page.ts': '', 'app/api/store/route.ts': '',
      'app/api/orders/route.ts': '', 'apps/orders/main.ts': '',
      'apps/kit/main.ts': '', 'packages/kit/main.ts': '',
      'packages/base/index.ts': '', 'lib/cart/run.ts': '', 'hooks/plain/run.ts': '',
    });
    const { areas } = await read('overview?ns=work');
    expect(areas).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'shop', description: 'Shop UI' }),
      expect.objectContaining({ id: 'store', description: 'Store page' }),
      expect.objectContaining({ id: 'orders', description: 'Order API' }),
      expect.objectContaining({ id: 'kit', description: 'Kit app' }),
      expect.objectContaining({ id: 'base', description: 'Base package' }),
    ]));
    const merged = (await post({ ns, action: 'merge', a: 'base', b: 'cart' })).json();
    expect(merged.areas).toContainEqual(expect.objectContaining({ id: 'base', description: 'Base package' }));
    await post({ ns, action: 'merge', a: 'plain', b: 'shop' });
    await post({ ns, action: 'merge', a: 'plain', b: 'store' });
    const { area } = await read('area?ns=work&id=plain');
    expect(area.description).toBe(area.merged[0] === 'shop' ? 'Shop UI' : 'Store page');
  });

  it('returns an empty project list until the first index and reuses the open map', async () => {
    expect(await read('projects')).toEqual({ projects: [] });
    expect(existsSync(mapPath)).toBe(false);
    const missing = await get('overview?ns=work');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'not_indexed' });
    await index({ [engine]: source });
    const open = vi.spyOn(CodeMap, 'open');
    expect(await read('projects')).toEqual({ projects: [{ ns, name: 'repo', files: 1, symbols: 1, memories: 0, indexedAt: null }] });
    expect((await read('overview?ns=work')).project).toEqual({
      ns, name: 'repo', files: 1, modules: 3, symbols: 1, imports: 0, calls: 0, memories: 0, refs: 0,
    });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('requires authentication and strictly validates query strings and override bodies', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/code/projects' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/code/areas' })).statusCode).toBe(401);
    for (const path of ['projects?x=1', 'overview', 'overview?ns=', 'overview?ns=a&ns=b',
      'area?ns=work', 'file?ns=work&path=a&extra=x', 'symbol?ns=work&path=a', 'search?ns=work&q=']) {
      expect((await get(path)).statusCode, path).toBe(400);
    }
    await index({ [engine]: source });
    const rename = { ns, a: 'orders', action: 'rename' };
    for (const body of [[], {}, rename, { ...rename, name: ' ' }, { ...rename, name: 1 }, { ...rename, name: ['x'] },
      { ...rename, name: 'x'.repeat(61) }, { ...rename, name: 'x', extra: true }, { ...rename, action: 'other' },
      { ...rename, action: 'merge' }, { ...rename, action: 'keep_apart', b: 'orders' }]) {
      expect((await post(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await post({ ...rename, name: 'x' }, '?extra=x')).statusCode).toBe(400);
  });

  it('hides inaccessible projects and excludes archived, deleted and out-of-scope memories', async () => {
    const db = await index({ [engine]: source, [page]: '', 'lib/Orders/more.ts': '' });
    await index({ [engine]: source }, 'secret');
    vi.spyOn(brain, 'canAccessNamespace').mockImplementation((scope) => scope === ns || scope === null);
    memory('live');
    memory('global', { namespace: null });
    memory('archived', { archivedAt: '2026-04-01T00:00:00Z' });
    memory('private', { namespace: 'secret' });
    db.addMemoryRefs('live', ns, [{ path: engine }, { path: engine, symbol: 'computeTotal' },
      { path: page }, { path: 'lib/Orders/more.ts' }]);
    for (const id of ['global', 'archived', 'private', 'deleted']) db.addMemoryRefs(id, ns, [{ path: engine }]);
    expect((await read('projects')).projects).toEqual([{ ns, name: 'repo', files: 3, symbols: 2, memories: 2, indexedAt: null }]);
    const overview = await read('overview?ns=work');
    expect(overview.project).toMatchObject({ memories: 2, refs: 5 });
    expect(overview.areas).toEqual([{ id: 'orders', name: 'orders', merged: [], renamed: false, files: 3, symbols: 2,
      memories: 2, cells: { logic: { files: 2, memories: 2 }, page: { files: 1, memories: 1 } } }]);
    for (const path of [`file?ns=work&path=${engine}`, `symbol?ns=work&path=${engine}&name=computeTotal`]) {
      expect((await read(path)).memories.map((m: { id: string }) => m.id)).toEqual(['live', 'global']);
    }
    for (const response of [await get('overview?ns=secret'), await get('search?ns=absent&q=x'),
      await post({ ns: 'secret', action: 'reset', a: 'orders' })]) {
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'not_indexed' });
    }
  });

  it('derives ordered layers, shared files, route groups and workspace areas from paths', async () => {
    await index(Object.fromEntries([
      page, 'src/pages/orders-view/index.ts', 'pages/api/ORDERS/p.ts', 'app/api/orders/a.ts',
      'components/Orders-Panels/c.ts', 'hooks/orders/a.ts', 'services/orders/b.ts', 'server/orders/c.ts',
      'lib/db.ts', 'src/app/api/status.ts', 'scripts/tool.py', 'packages/kit/src/components/a.ts',
      'apps/kit/index.ts', 'apps/kit/src/app/x/page.ts',
    ].map((path) => [path, ''])));
    const { layers, areas } = await read('overview?ns=work');
    expect(layers).toEqual(['page', 'api', 'logic', 'ui', 'other']);
    expect(areas).toMatchObject([
      { id: 'orders', files: 8, cells: { page: { files: 2 }, api: { files: 2 }, logic: { files: 3 }, ui: { files: 1 } } },
      { id: 'kit', files: 3, cells: { logic: { files: 1 }, ui: { files: 1 }, page: { files: 1 } } },
      { id: 'shared', files: 2, cells: { api: { files: 1 }, logic: { files: 1 } } },
      { id: 'scripts', files: 1, cells: { other: { files: 1 } } },
    ]);
  });

  it('counts directed links, mutual imports and sorted area folders', async () => {
    const db = await index({
      [engine]: "import '../../components/cart/panel';\n" + source,
      [panel]: "import { computeTotal } from '../../lib/Orders/engine'; export function show() { computeTotal(); }",
      [page]: "import '../../lib/Orders/engine';",
    });
    memory('linked');
    db.addMemoryRefs('linked', ns, [{ path: engine }]);
    const result = await read('overview?ns=work');
    expect(result.project).toMatchObject({ files: 3, symbols: 3, imports: 3, calls: 1 });
    expect(result.links).toHaveLength(2);
    expect(result.links).toEqual(expect.arrayContaining([
      { from: 'cart', to: 'orders', imports: 1, calls: 1 },
      { from: 'orders', to: 'cart', imports: 1, calls: 0 },
    ]));
    expect(result.cycles).toEqual([['cart', 'orders']]);
    expect(result.suggestions).toEqual([]);
    expect(await read('area?ns=work&id=orders')).toEqual({ area: result.areas[0], folders: [
      { path: 'app/(orders-pages)', files: [{ path: page, name: 'page.ts', layer: 'page', symbols: 1, memories: 0, importers: 0 }] },
      { path: 'lib/Orders', files: [{ path: engine, name: 'engine.ts', layer: 'logic', symbols: 1, memories: 1, importers: 2 }] },
    ] });
  });

  it('suggests complementary layers at both thresholds and honors keep_apart in either order', async () => {
    const calls = (count: number, prefix: string, target: string) => Array.from({ length: count }, (_, i) =>
      `function ${prefix}${i}() { ${target}(); }`).join('\n');
    // The extra area overlaps both layers. Its links set each denominator to 120.
    const extra = (count: number) => ({
      'lib/extra/a.ts': calls(count, 'load', 'computeTotal'),
      'components/extra/b.ts': calls(count, 'show', 'display0'),
    });
    const files = {
      [engine]: source + "\nimport '../../components/cart/panel';",
      [panel]: "import { computeTotal } from '../../lib/Orders/engine';\n" + calls(28, 'display', 'computeTotal'),
      ...extra(90),
    };
    await index(files);
    const result = await read('overview?ns=work');
    expect(result.suggestions).toEqual([{ a: 'cart', b: 'orders', imports: 2, calls: 28, reason: expect.any(String) }]);
    expect((await post({ ns, action: 'keep_apart', a: 'orders', b: 'cart' })).json().suggestions).toEqual([]);
    expect((await post({ ns, action: 'reset', a: 'cart' })).json()).toEqual(result);
    await index(extra(91));
    expect((await read('overview?ns=work')).suggestions).toEqual([]);
  });

  it('suggests areas named alike when only one of them holds logic, even with shared layers', async () => {
    const calls = Array.from({ length: 30 }, (_, i) => `function show${i}() { runAgent(); }`).join('\n');
    await index({
      'lib/dev-agent/run.ts': 'export function runAgent() {}',
      'app/api/dev-agent/route.ts': "import { runAgent } from '../../../lib/dev-agent/run';",
      'app/api/dev-chat/route.ts': '',
      'components/dev-chat/view.ts': "import { runAgent } from '../../lib/dev-agent/run';\n" + calls,
    });
    expect((await read('overview?ns=work')).suggestions).toEqual([
      expect.objectContaining({ a: 'dev-agent', b: 'dev-chat', reason: expect.stringContaining('start alike') }),
    ]);
  });

  it('persists scoped renames and chained merges and resets either side', async () => {
    const files = { [engine]: source, [panel]: 'export function showPanel() { computeTotal(); }', 'docs/help.ts': '' };
    await index(files);
    await index(files, 'other');
    const rename = await post({ ns, action: 'rename', a: 'orders', name: 'Checkout' });
    expect(rename.json().areas).toContainEqual(expect.objectContaining({ id: 'orders', name: 'Checkout', renamed: true }));
    const merged = (await post({ ns, action: 'merge', a: 'orders', b: 'cart' })).json();
    expect(merged.areas[0]).toMatchObject({ id: 'orders', name: 'Checkout', merged: ['cart'], files: 2 });
    expect(merged.links).toEqual([]);
    await app.close();
    app = await buildApp();
    expect(await read('overview?ns=work')).toEqual(merged);
    expect((await read('overview?ns=other')).areas).toHaveLength(3);
    expect((await read(`file?ns=work&path=${panel}`)).file.area).toBe('orders');
    expect((await read('search?ns=work&q=showPanel')).hits[0].area).toBe('orders');
    const chain = (await post({ ns, action: 'merge', a: 'docs', b: 'orders' })).json();
    expect(chain.areas).toMatchObject([{ id: 'docs', files: 3, merged: expect.arrayContaining(['cart', 'orders']) }]);
    expect((await post({ ns, action: 'reset', a: 'cart' })).json().areas).toHaveLength(2);
    const reset = (await post({ ns, action: 'reset', a: 'orders' })).json();
    expect(reset.areas).toHaveLength(3);
    expect(reset.areas).toContainEqual(expect.objectContaining({ id: 'orders', name: 'orders', renamed: false }));
  });

  it('undoes a merge without the name and the answers given to the area (APPS-15)', async () => {
    const { db } = await index({ [engine]: source, [panel]: 'export function showPanel() { computeTotal(); }', 'docs/help.ts': '' });
    await post({ ns, action: 'rename', a: 'orders', name: 'Checkout' });
    const before = (await post({ ns, action: 'keep_apart', a: 'orders', b: 'docs' })).json();
    await post({ ns, action: 'merge', a: 'orders', b: 'cart' });
    expect((await post({ ns, action: 'unmerge', a: 'orders' })).json()).toEqual(before);
    expect(db.prepare('SELECT action FROM code_area_overrides WHERE ns = ? ORDER BY action').pluck().all(ns)).toEqual(['keep_apart', 'rename']);
  });

  it('returns nested file outlines, stale flags and ranked previews with moved or missing lines', async () => {
    const text = source + '\nexport class Cart {\n  submit() { return 1; }\n}';
    const db = await index({ [engine]: text, [panel]: "import '../../lib/Orders/engine';" });
    memory('line');
    memory('whole', { content: 'word '.repeat(70), createdAt: '2026-02-01T00:00:00Z' });
    memory('auto', { content: 'Claude Code session abc: ' + engine });
    db.inferMemoryRefs(ns, [{ id: 'line', content: engine + ':3' }, { id: 'auto', content: 'Claude Code session abc: ' + engine }]);
    db.addMemoryRefs('whole', ns, [{ path: engine }]);
    const url = `file?ns=work&path=${engine}`;
    const result = await read(url);
    expect(result.file).toEqual({ path: engine, lang: 'typescript', area: 'orders', layer: 'logic', symbols: 3, importers: 1, stale: false });
    expect(result.outline).toEqual([
      { name: 'computeTotal', symbolKind: 'function', startLine: 1, endLine: 1 },
      { name: 'Cart', symbolKind: 'class', startLine: 2, endLine: 4,
        children: [{ name: 'submit', symbolKind: 'method', startLine: 3, endLine: 3 }] },
    ]);
    expect(result.memories).toMatchObject([
      { id: 'line', inferred: true, lines: [{ path: engine, line: 3 }], symbols: ['submit'] },
      { id: 'whole', inferred: false, file: true },
    ]);
    expect(result.memories[1]).not.toHaveProperty('symbols');
    expect(result.memories[0].lines[0]).not.toHaveProperty('now');
    expect(result.memories[1].content.length).toBeLessThanOrEqual(160);
    expect(result.memories[1].content.endsWith('…')).toBe(true);
    writeFileSync(join(root, engine), '\n' + text);
    const moved = await read(url);
    expect(moved.file.stale).toBe(true);
    expect(moved.memories[0].lines[0].now).toBe(4);
    writeFileSync(join(root, engine), source);
    expect((await read(url)).memories[0].lines[0].now).toBeNull();
  });

  it('scopes callers and two-hop impact to the selected symbol and ranks exact links first', async () => {
    const db = await index({
      [engine]: source + '\nfunction local() { computeTotal(); }',
      [panel]: "import { computeTotal } from '../../lib/Orders/engine'; computeTotal(); export function showPanel() { computeTotal(); }",
      [page]: "import { showPanel } from '../../components/cart/panel'; function visit() { showPanel(); }",
      'tools/other.ts': source + '\nfunction unrelated() { computeTotal(); }',
    });
    memory('exact');
    memory('newer', { createdAt: '2026-03-01T00:00:00Z' });
    memory('whole', { createdAt: '2026-04-01T00:00:00Z' });
    memory('inferred');
    for (const id of ['exact', 'newer']) db.addMemoryRefs(id, ns, [{ path: engine, symbol: 'computeTotal' }]);
    db.addMemoryRefs('whole', ns, [{ path: engine }]);
    db.inferMemoryRefs(ns, [{ id: 'inferred', content: engine }]);
    const result = await read(`symbol?ns=work&path=${engine}&name=computeTotal`);
    expect(result.symbol).toEqual({ name: 'computeTotal', path: engine, symbolKind: 'function', startLine: 1, endLine: 1 });
    expect(result.unassigned).toBe(0);
    expect(result.callers).toEqual([
      { name: 'local', path: engine, symbolKind: 'function', startLine: 2, confidence: 0.9, depth: 1 },
      { name: 'panel.ts', path: panel, symbolKind: 'file', startLine: null, confidence: 0.8, depth: 1 },
      { name: 'showPanel', path: panel, symbolKind: 'function', startLine: 1, confidence: 0.8, depth: 1 },
    ]);
    expect(result.impact).toContainEqual({ name: 'visit', path: page, kind: 'symbol', depth: 2, confidence: 0.8, via: 'calls' });
    expect(result.impact).toContainEqual({ name: 'panel.ts', path: panel, kind: 'file', depth: 1, confidence: 1, via: 'imports' });
    expect(result.impact).not.toContainEqual(expect.objectContaining({ name: 'unrelated' }));
    expect(result.memories).toMatchObject([{ id: 'newer' }, { id: 'exact' }, { id: 'whole', file: true },
      { id: 'inferred', file: true, inferred: true }]);
  });

  it('selects duplicate definitions, their incoming edges and line citations by start line', async () => {
    const db = await index({ [engine]: [
      'class A {', '  save() { return 1; }', '}',
      'class B {', '  save() {', '    return 2;', '  }', '}',
      'function firstCaller() {}', 'function secondCaller() {}',
    ].join('\n') });
    // Supply unambiguous edges independently of the parser's name-based fallback.
    db.db.exec(`INSERT INTO edges (src, dst, kind)
      SELECT c.id, t.id, 'calls' FROM nodes c, nodes t WHERE t.name = 'save' AND
        ((t.start_line = 2 AND c.name = 'firstCaller') OR (t.start_line = 5 AND c.name = 'secondCaller'))`);
    memory('first');
    memory('second');
    db.inferMemoryRefs(ns, [{ id: 'first', content: engine + ':2' }, { id: 'second', content: engine + ':6' }]);
    const url = `symbol?ns=work&path=${engine}&name=save`;
    expect((await read(url)).symbol.startLine).toBe(2);
    for (const line of [2, 5, 6, 50]) {
      const second = line === 5;
      const name = second ? 'secondCaller' : 'firstCaller';
      expect(await read(url + '&line=' + line)).toMatchObject({
        symbol: { startLine: second ? 5 : 2, endLine: second ? 7 : 2 },
        callers: [{ name }], impact: [{ name }], memories: [{ id: second ? 'second' : 'first' }],
      });
    }
    for (const invalid of ['0', '-1', '2.5', 'abc', '2&line=5']) {
      expect((await get(url + '&line=' + invalid)).statusCode).toBe(400);
    }
  });

  it('limits search hits and resolves near names to source lines and areas only on misses', async () => {
    await index({ [engine]: source + '\n' + Array.from({ length: 24 }, (_, i) => `const item${i} = 1;`).join('\n') });
    const hit = { name: 'computeTotal', kind: 'symbol', path: engine, line: 1, area: 'orders' };
    expect(await read('search?ns=work&q=computetotal')).toEqual({ hits: [hit], suggestions: [] });
    expect(await read('search?ns=work&q=computeTotalLater')).toEqual({ hits: [], suggestions: [hit] });
    expect(await read('search?ns=work&q=zzzz')).toEqual({ hits: [], suggestions: [] });
    expect((await read('search?ns=work&q=item')).hits).toHaveLength(20);
    expect((await read('search?ns=work&q=engine.ts')).hits[0]).toMatchObject({ kind: 'file', line: null, area: 'orders' });
    expect((await read('search?ns=work&q=Orders')).hits[0]).toMatchObject({ kind: 'module', area: 'orders' });
  });

  it('returns not_found for unknown areas, non-file paths and missing symbols', async () => {
    await index({ [engine]: source });
    for (const path of ['area?ns=work&id=x', 'file?ns=work&path=lib', 'file?ns=work&path=x',
      `symbol?ns=work&path=${engine}&name=x`]) {
      const response = await get(path);
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'not_found' });
    }
    for (const body of [{ action: 'merge', a: 'orders', b: 'missing' }, { action: 'rename', a: 'x', name: 'X' },
      { action: 'reset', a: 'x' }]) {
      const response = await post({ ns, ...body });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'not_found' });
    }
  });
});

describe('code hints', () => {
  function hint(text: string, extra: Record<string, unknown> = {}) {
    return app.inject({ method: 'POST', url: '/api/code/hint', headers,
      payload: { ns, source: 'prompt', text, ...extra } });
  }
  async function search(text: string, session?: string) {
    const result = await hint(text, { source: 'search', session });
    expect(result.statusCode, result.body).toBe(200);
    return result.json().text;
  }

  it('answers a search hint during a write lock on the map', async () => {
    const writer = await index({ [engine]: source });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    writer.db.exec('BEGIN IMMEDIATE');
    try {
      const started = performance.now();
      expect(await search('computeTotal')).toBe(`Code map: computeTotal is at ${engine}:1-1`);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(quiet).toHaveBeenCalledWith('[engram-server] code hint usage log failed:', expect.any(Error));
    } finally {
      writer.db.exec('ROLLBACK');
    }
    expect((await read('overview?ns=work')).areas).toHaveLength(1);
  });

  it('reads the hint definition and callers on the same snapshot', async () => {
    const { codeHint } = await import('../lib/code/hint.js');
    const reader = await index({ [engine]: source + '\nfunction firstCaller() { computeTotal(); }' });
    const writer = CodeMap.open(mapPath);
    const prepare = reader.db.prepare.bind(reader.db);
    let changed = false;
    const spy = vi.spyOn(reader.db, 'prepare').mockImplementation((sql) => {
      if (!changed && sql.includes('WITH targets')) {
        changed = true;
        writer.db.exec("UPDATE nodes SET namespace = 'other', name = 'otherCaller' WHERE name = 'firstCaller'");
      }
      return prepare(sql);
    });
    try {
      const line = await codeHint(reader, { ns, source: 'search', text: 'computeTotal' }, new Set());
      expect(changed).toBe(true);
      expect(line).toContain('firstCaller');
      expect(line).not.toContain('otherCaller');
    } finally {
      spy.mockRestore();
      writer.close();
    }
  });

  it('strictly validates bodies and never creates an absent map', async () => {
    for (const extra of [{ ns: '' }, { source: 'unknown' }, { other: true }, { text: 1 }, { text: ['x'] },
      { text: 'x'.repeat(20001) }, { session: 'x'.repeat(201) }, { memoryIds: 'x' }, { memoryIds: [42] },
      { memoryIds: Array(11).fill('id') }]) {
      expect((await hint('computeTotal', extra)).statusCode).toBe(400);
    }
    expect((await hint('computeTotal')).statusCode).toBe(404);
    expect(existsSync(mapPath)).toBe(false);
    await index({ [engine]: source });
    const missing = await hint('computeTotal', { ns: 'elsewhere' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'not_indexed' });
  });

  it('treats a declined map as unindexed for both hint sources until enabled again', async () => {
    const db = await index({ [engine]: source });
    expect(await search('computeTotal')).toContain(engine);
    db.setDeclined(ns, true);
    for (const source of ['prompt', 'search']) {
      const response = await hint('computeTotal', { source });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'not_indexed' });
    }
    db.setDeclined(ns, false);
    expect(await search('computeTotal')).toContain(engine);
  });

  it('matches paths, unique filenames and code names in order without guessing prose or tests', async () => {
    const db = await index({
      'README.md': '`components/cart/panel.ts` — Cart panel',
      [engine]: source + '\nfunction render() {}\nconst SAVE_ALL = true;',
      [panel]: '', [page]: '', 'other/engine.ts': '', 'orders.test.ts': source + '\nfunction onlyTest() {}',
    });
    expect((await hint('Check engine.ts render SAVE_ALL onlyTest')).json()).toEqual({ text: null });
    expect((await hint(`Check panel.ts, computeTotal, computeTotal and ${page} before ${engine}`)).json()).toEqual({
      text: `Code map, places for this prompt:\n- ${panel}: Cart panel\n- ${engine}:1 computeTotal\n- ${page}`,
    });
    expect((await hint('`render` and SAVE_ALL(')).json().text).toBe(
      `Code map, places for this prompt:\n- ${engine}:2 render\n- ${engine}:3 SAVE_ALL`);
    expect(db.db.prepare('SELECT op, client, query, result_count FROM usage_log').all()).toEqual([
      { op: 'hint', client: 'hook:prompt', query: '', result_count: 3 },
      { op: 'hint', client: 'hook:prompt', query: '', result_count: 2 },
    ]);
  });

  it('shows a prompt place once per session', async () => {
    await index({ [engine]: source, [panel]: '' });
    const first = { session: 'one' };
    expect((await hint('computeTotal', first)).json().text).toContain(engine);
    expect((await hint('computeTotal and panel.ts', first)).json().text).toBe(
      `Code map, places for this prompt:\n- ${panel}`);
    expect((await hint('computeTotal', first)).json().text).toBeNull();
    expect((await hint('computeTotal', { session: 'two' })).json().text).toContain(engine);
    expect((await hint('computeTotal')).json().text).toContain(engine);
  });

  it('checks current definitions, link priority, visibility, full IDs and the two-place memory cap', async () => {
    const db = await index({ [engine]: source, [panel]: 'function showPanel() {}', [page]: '', 'old.ts': '' });
    const id = '12345678-1234-4234-8234-123456789012';
    memory(id);
    memory('archived', { archivedAt: '2026-04-01T00:00:00Z' });
    memory('hidden', { namespace: 'secret' });
    vi.spyOn(brain, 'canAccessNamespace').mockImplementation((scope) => scope === ns);
    for (const other of ['hidden', 'archived', 'deleted']) db.addMemoryRefs(other, ns, [{ path: 'old.ts' }]);
    db.addMemoryRefs(id, ns, [{ path: page }, { path: 'gone.ts' }, { path: engine, symbol: 'gone' },
      { path: engine, symbol: 'computeTotal' }]);
    db.inferMemoryRefs(ns, [{ id, content: panel + ':showPanel' }]);
    const memoryIds = ['archived', 'hidden', 'deleted'];
    expect((await hint('Places', { memoryIds: [...memoryIds, id.slice(0, 8)] })).json()).toEqual({ text: null });
    expect((await hint('Places', { memoryIds: [...memoryIds, id] })).json().text).toBe(
      `Code map, places for this prompt:\n- ${engine}:1 computeTotal (memory 12345678)\n- ${panel}:1 showPanel (memory 12345678)`);
    expect((await hint('computeTotal', { memoryIds: [id] })).json().text).toBe(
      `Code map, places for this prompt:\n- ${engine}:1 computeTotal\n- ${panel}:1 showPanel (memory 12345678)\n- ${page} (memory 12345678)`);
  });

  it('reports the top callers, an exact live preview and only the first search in each session', async () => {
    const db = await index({
      [engine]: source + '\nfunction local() { computeTotal(); }',
      [panel]: "import { computeTotal } from '../../lib/Orders/engine';\n" +
        ['alpha', 'beta', 'gamma'].map((name) => `function ${name}() { computeTotal(); }`).join('\n'),
    });
    memory('12345678-live', { content: 'Round\nthe result.' });
    memory('archived', { archivedAt: '2026-04-01T00:00:00Z' });
    memory('hidden', { namespace: 'secret', createdAt: '2026-02-01T00:00:00Z' });
    vi.spyOn(brain, 'canAccessNamespace').mockImplementation((scope) => scope === ns);
    for (const id of ['hidden', 'archived', '12345678-live']) db.addMemoryRefs(id, ns, [{ path: engine, symbol: 'computeTotal' }]);
    memory('file');
    db.addMemoryRefs('file', ns, [{ path: engine }]);
    const line = `Code map: computeTotal is at ${engine}:1-1, 4 callers: local (${engine}:2), alpha (${panel}:2), beta (${panel}:3), +1 more: code_map who_calls computeTotal`;
    expect(await search("rg -n -g '*.ts' '\\bcomputeTotal\\b' . | head", 'one')).toBe(line + '\n  memory 12345678: Round the result.');
    expect(await search('git grep -n computeTotal', 'one')).toBeNull();
    getDb().update(schema.memories).set({ concept: 'Orders' }).where(eq(schema.memories.id, '12345678-live')).run();
    expect(await search('git grep -n computeTotal', 'named')).toBe(line + '\n  memory 12345678: Orders: Round the result.');
    db.removeMemoryRefs('12345678-live');
    expect(await search('^function computeTotal\\(', 'two')).toBe(line);
    expect(db.db.prepare('SELECT op, client, query FROM usage_log').all()).toEqual(
      Array(3).fill({ op: 'hint', client: 'hook:search', query: '' }));
  });

  it('puts production callers first and calls a match by name alone only possible', async () => {
    const use = (name: string) => `import { computeTotal } from './lib/Orders/engine';\nfunction ${name}() { computeTotal(); }`;
    const files = { [engine]: source, 'guess.ts': 'function guess(list) { list.computeTotal(); }' };
    await index(files);
    expect(await search('rg computeTotal src')).toBe(
      `Code map: computeTotal is at ${engine}:1-1, 1 possible caller: guess (guess.ts:1)`);
    await index({ ...files, 'a.test.ts': use('checks'), 'b.ts': use('works') });
    expect(await search('rg computeTotal src')).toBe(
      `Code map: computeTotal is at ${engine}:1-1, 2 callers: works (b.ts:2), checks (a.test.ts:2)`);
  });

  it('parses multiple file searches and raw alternations, excluding pipe filters and common definitions', async () => {
    const common = 'function tooCommon() {}';
    await index({
      [engine]: source + '\nfunction save_item() {}\nfunction thirdName() {}\nfunction plain() {}\n' + common,
      'a.ts': common, 'b.ts': common, '__tests__/mock.ts': source,
    });
    const first = `Code map: computeTotal is at ${engine}:1-1`;
    const second = `Code map: save_item is at ${engine}:2-2`;
    expect(await search('cat log | grep computeTotal 2>/dev/null')).toBeNull();
    expect(await search('rg "tooCommon|plain|computeTot|.*Name"')).toBeNull();
    expect(await search('computeTotal|save_item|thirdName')).toBe(first + '\n' + second);
    expect(await search("grep -En '^const computeTotal\\|save_item(' src")).toBe(first + '\n' + second);
    expect(await search('git grep -e computeTotal | rg thirdName && egrep -- save_item src')).toBe(first + '\n' + second);
    expect(await search('rg --regexp=computeTotal --regexp save_item .')).toBe(first + '\n' + second);
  });

  it('includes both non-test locations and handles dotted calls and file operands after a pipe', async () => {
    await index({ 'a.ts': source, 'b.ts': source, 'c.spec.ts': source });
    expect((await hint('cart.computeTotal()')).json().text).toBe(
      'Code map, places for this prompt:\n- a.ts:1 computeTotal\n- b.ts:1 computeTotal');
    expect(await search("cat log | rg --glob='*.ts' '^computeTotal$' src")).toBe(
      'Code map: computeTotal is at a.ts:1-1, b.ts:1-1');
  });
});
