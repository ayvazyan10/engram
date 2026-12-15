import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodeMap, defaultCodeMapPath, getDb, schema } from '@engram-ai-memory/core';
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
