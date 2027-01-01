/** Protect incremental indexing, cross-language call resolution and namespace isolation. */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeMap } from '../CodeMap.js';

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
});

afterEach(() => {
  map.close();
  rmSync(root, { recursive: true, force: true });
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

  it('rebuilds a legacy map on a partial update and excludes URL symbols from unique names', async () => {
    const path = 'app/page.ts';
    const source = "fetch('/api/a');";
    write(path, source);
    write('app/api/a/route.js', 'export var GET = handler;');
    await map.index({ root, namespace });
    expect(map.db.prepare("SELECT content_hash FROM nodes WHERE kind = 'file' AND path = ?").pluck().get(path))
      .toBe(createHash('sha256').update(source).digest('hex'));
    map.db.exec("UPDATE nodes SET content_hash = NULL WHERE kind = 'project'; DELETE FROM nodes WHERE symbol_kind = 'route'");
    write('README.md', '# Migrated');
    write('deploy.sh', 'publish() { :; }');
    expect(await map.index({ root, namespace, files: [path] })).toMatchObject({ filesParsed: 4 });
    expect(map.where({ namespace, name: 'Migrated' }).nodes).toHaveLength(1);
    expect(map.where({ namespace, name: 'publish' }).nodes).toHaveLength(1);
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
      "function ignored() { console.log('/api/tasks'); pathname.slice('/api/tasks'); start('/api/tasks'); }",
      "function deep() { api.users.list('/api/tasks'); }",
      "function wrapper() { client.api.list('/api/tasks'); }",
      "function stream() { new EventSource('/api/tasks'); }",
      "function missing() { axios.delete('/api/tasks'); }",
    ].join('\n'));
    await map.index({ root, namespace });
    for (const method of ['GET', 'POST']) {
      const { callers } = map.whoCalls({ namespace, symbol: method + ' /api/tasks' });
      expect(callers.map(c => [c.node.name, c.confidence])).toEqual([
        ['mixed', method === 'GET' ? 0.9 : 0.6], ['dynamic', 0.6], ['interpolated', 0.6], ['shorthand', 0.6],
        ['spread', 0.6], ['config', 0.6], ['wrapper', 0.6], ['stream', 0.6],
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

describe('incremental resolution', () => {
  it('links imports under baseUrl without paths and keeps missing packages external', async () => {
    write('src/users.ts', 'export function lookupUser() {}');
    write('orders.ts', "import { lookupUser } from 'users'; function order() { lookupUser(); }");
    write('other.ts', "import { lookupUser } from 'outside'; function other() { lookupUser(); }");
    await map.index({ root, namespace });
    expect(map.whoCalls({ namespace, symbol: 'lookupUser' }).callers).toEqual([]);

    write('tsconfig.json', '{"compilerOptions":{"baseUrl":"src"}}');
    await map.index({ root, namespace, files: ['tsconfig.json'] });
    expect(map.whoCalls({ namespace, symbol: 'lookupUser' }).callers).toMatchObject([{ node: { name: 'order' } }]);
    expect(map.impact({ namespace, target: 'src/users.ts' }).affected)
      .toContainEqual(expect.objectContaining({ via: 'imports', node: expect.objectContaining({ path: 'orders.ts' }) }));
  });

  it('keeps an alias of the root config for a folder whose own config has only a baseUrl', async () => {
    write('tsconfig.json', '{"compilerOptions":{"paths":{"@/*":["lib/*"]}}}');
    write('lib/users.ts', 'export function lookupUser() {}');
    write('app/tsconfig.json', '{"extends":"../tsconfig.json","compilerOptions":{"baseUrl":"."}}');
    write('app/orders.ts', "import { lookupUser } from '@/users'; function order() { lookupUser(); }");
    await map.index({ root, namespace });
    expect(map.whoCalls({ namespace, symbol: 'lookupUser' }).callers).toMatchObject([{ node: { name: 'order' } }]);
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

  it('retargets unchanged alias imports and rolls the fingerprint back with a failed reparse', async () => {
    const config = (dir: string) => write('tsconfig.json', JSON.stringify({
      compilerOptions: { paths: { '@/*': [dir + '/*'] } },
    }));
    const target = (path: string) => map.whoCalls({ namespace, symbol: 'send', path }).callers;
    config('one');
    write('one/lib.ts', 'export function send() {}');
    write('two/lib.ts', 'export function send() {}');
    write('main.ts', "import { send } from '@/lib'; function run() { send(); }");
    const update = { root, namespace, files: ['tsconfig.json'] };
    expect(await map.index(update)).toMatchObject({ filesParsed: 3 });
    expect(target('one/lib.ts')).toHaveLength(1);
    config('two');
    map.db.exec("CREATE TRIGGER fail BEFORE INSERT ON nodes BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    await expect(map.index(update)).rejects.toThrow('blocked');
    map.db.exec('DROP TRIGGER fail');
    expect(target('one/lib.ts')).toHaveLength(1);
    expect(await map.index(update)).toMatchObject({ filesParsed: 3 });
    expect(target('one/lib.ts')).toEqual([]);
    expect(target('two/lib.ts')).toMatchObject([{ node: { name: 'run' }, confidence: 0.8 }]);
    expect(await map.index(update)).toMatchObject({ filesSeen: 0, filesParsed: 0 });
  });

  it('replaces a namespace when its canonical root changes despite a partial request', async () => {
    write('first/a.ts', 'function alpha() {}');
    write('first/b.ts', 'function bravo() {}');
    write('second/a.ts', 'function alpha() {}');
    write('second/c.ts', 'function charlie() {}');
    await map.index({ namespace, root: join(root, 'first') });
    expect(await map.index({ namespace, root: join(root, 'second'), files: ['a.ts'] }))
      .toMatchObject({ filesParsed: 2, filesRemoved: 1 });
    expect(map.where({ namespace, name: 'bravo' }).nodes).toEqual([]);
    expect(map.where({ namespace, name: 'charlie' }).nodes).toHaveLength(1);
  });

  it('requires a listed wildcard candidate or a valid top-level workspace name', async () => {
    write('jsconfig.json', '{"compilerOptions":{"paths":{"*":["src/*"]}}}');
    write('src/local.ts', 'export function Local() {}');
    write('kit.ts', 'export function Panel() {}');
    write('main.tsx', `import { Panel } from '@demo/kit';
      import { Local } from 'local';
      function Page() { return <><Panel /><Local /></>; }`);
    const update = { namespace, root, files: ['package.json'] };
    const callers = () => map.whoCalls({ namespace, symbol: 'Panel' }).callers;
    write('package.json', '{"nested":{"name":"@demo/kit"}}');
    await map.index(update);
    expect(callers()).toEqual([]);
    expect(map.whoCalls({ namespace, symbol: 'Local' }).callers).toHaveLength(1);
    expect(map.db.prepare('SELECT count(*) FROM sources WHERE target IS NULL').pluck().get()).toBe(1);
    const target = 'src/@demo/kit.ts';
    write(target, 'export function Panel() {}');
    await map.index({ namespace, root, files: [target] });
    expect(callers()).toMatchObject([{ node: { name: 'Page' }, confidence: 0.8 }]);
    unlinkSync(join(root, target));
    await map.index({ namespace, root, files: [target] });
    expect(callers()).toEqual([]);
    write('package.json', '{"name":"@demo/kit"}');
    expect(await map.index(update)).toMatchObject({ filesParsed: 3 });
    expect(callers()).toHaveLength(1);
    write('package.json', '{\n  "name": "@demo/kit"\n}');
    expect(await map.index(update)).toMatchObject({ filesParsed: 0 });
    write('package.json', '{\n  "name": "@demo/kit"');
    await map.index(update);
    expect(callers()).toEqual([]);
  });

  it('bounds Markdown links, references, descriptions and their continuations', async () => {
    write('a.ts', '');
    write('b.ts', '');
    write('c.ts', '');
    write('README.md', [
      '['.repeat(2001) + '](a.ts)', '[ref]: b.ts ' + 'x'.repeat(2000),
      '# ' + '['.repeat(2001) + '](b.ts)', '[ok](c.ts)'.padEnd(2000),
      '`a.ts` - ' + 'x'.repeat(2000), '`b.ts` - short', '  ' + 'x'.repeat(2000),
    ].join('\n'));
    write('AGENTS.md', '`c.ts` - oversized\n' + ' '.repeat(1024 * 1024));
    await map.index({ root, namespace });
    expect(map.descriptions(namespace)).toEqual(new Map([['b.ts', 'short']]));
    expect(map.db.prepare('SELECT candidates FROM sources').pluck().all()).toEqual(['["c.ts"]']);
  });

  it('opens the last committed graph while a second connection holds the write lock', async () => {
    write('a.ts', 'function alpha() {}');
    await map.index({ root, namespace });
    map.db.exec("BEGIN IMMEDIATE; DELETE FROM nodes");
    try {
      const reader = CodeMap.open(join(root, 'codemap.db'), 0);
      try {
        expect(reader.where({ namespace, name: 'alpha' }).nodes).toHaveLength(1);
      } finally {
        reader.close();
      }
    } finally {
      map.db.exec('ROLLBACK');
    }
  });

  it('rolls back schema creation and closes the handle after a migration failure', () => {
    const file = join(root, 'broken.db');
    const db = new Database(file);
    db.exec('CREATE TABLE memory_code_refs (wrong TEXT)');
    db.close();
    const close = vi.spyOn(Database.prototype, 'close');
    try {
      expect(() => CodeMap.open(file)).toThrow(/namespace/);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      close.mockRestore();
    }
    const reader = new Database(file, { readonly: true });
    try {
      expect(reader.prepare("SELECT 1 FROM sqlite_master WHERE name = 'nodes'").get()).toBeUndefined();
    } finally {
      reader.close();
    }
  });

  it.each(['whoCalls', 'impact'])('keeps %s on the target snapshot across row ID reuse', async (op) => {
    write('a.ts', 'function selected() {}\nfunction firstCaller() { selected(); }');
    await map.index({ root, namespace });
    const writer = new Database(join(root, 'codemap.db'));
    const prepare = map.db.prepare.bind(map.db);
    let changed = false;
    const spy = vi.spyOn(map.db, 'prepare').mockImplementation((sql) => {
      if (!changed && sql.includes('WITH frontier')) {
        changed = true;
        writer.exec("UPDATE nodes SET namespace = 'other', name = 'otherCaller' WHERE name = 'firstCaller'");
      }
      return prepare(sql);
    });
    try {
      const result = op === 'whoCalls' ? map.whoCalls({ namespace, symbol: 'selected' }).callers
        : map.impact({ namespace, target: 'selected' }).affected;
      expect(changed).toBe(true);
      expect(result).toMatchObject([{ node: { name: 'firstCaller' } }]);
    } finally {
      spy.mockRestore();
      writer.close();
    }
  });
});
