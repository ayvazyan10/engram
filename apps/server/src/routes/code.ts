import { existsSync } from 'node:fs';
import type { FastifyPluginAsync } from 'fastify';
import { CodeMap, defaultCodeMapPath, resolveDbPath, type CodeNodeRef } from '@engram-ai-memory/core';
import { linkedMemories } from '@engram-ai-memory/mcp/dist/codemap-tool.js';
import { brain } from '../index.js';
import { codeHint, type Hint } from '../lib/code/hint.js';
import { strictObjectBody, strictQueryString } from '../lib/strictBody.js';
import { areaData, foldersFor, overrides, overview, projectRefs, sentence, type Override } from '../lib/code/areas.js';

type Scope = { ns: string };
type FileQuery = Scope & { path: string };
const requiredString = { type: 'string', minLength: 1 };
const notFound = { error: 'not_found' };

function query(...keys: string[]) {
  return {
    preValidation: strictQueryString(keys),
    schema: { tags: ['code'], querystring: {
      type: 'object', additionalProperties: false, required: keys,
      properties: Object.fromEntries(keys.map((key) => [key, requiredString])),
    } },
  };
}

async function memoriesFor(map: CodeMap, ns: string, nodes: CodeNodeRef[], occurrence?: CodeNodeRef) {
  const { memories } = await linkedMemories(map, brain, ns, nodes, Infinity, false);
  // The symbols of these files each memory is linked to, so a file screen can group them.
  const symbols = new Map<string, Set<string>>();
  for (const ref of map.memoryRefsFor(ns, [...new Set(nodes.map((n) => n.path))])) {
    if (ref.symbol) symbols.set(ref.memoryId, (symbols.get(ref.memoryId) ?? new Set()).add(ref.symbol));
  }
  return memories.filter((m) => {
    if (!occurrence) return true;
    if (m.lines?.length) return m.lines.some(({ line, now }) => {
      const at = now === undefined ? line : now;
      return at !== null && at >= occurrence.startLine! && at <= occurrence.endLine!;
    });
    // File-wide and name-only links have no finer location.
    const names = symbols.get(m.id);
    return !names || names.has(occurrence.name);
  }).map((m) => {
    const names = symbols.get(m.id);
    return names ? { ...m, symbols: [...names] } : m;
  });
}

type Outline = Pick<CodeNodeRef, 'name' | 'symbolKind' | 'startLine' | 'endLine'> & { children?: Outline[] };

function fileOutline(db: CodeMap['db'], ns: string, path: string) {
  const symbols = db.prepare(`
    SELECT id, parent, name, symbol_kind AS symbolKind, start_line AS startLine, end_line AS endLine
    FROM nodes WHERE namespace = ? AND path = ? AND kind = 'symbol' ORDER BY start_line, id
  `).all(ns, path) as (Outline & { id: number; parent: number })[];
  const outline: Outline[] = [];
  const byId = new Map<number, Outline>();
  for (const { id, parent, ...symbol } of symbols) {
    const owner = byId.get(parent);
    if (owner) (owner.children ??= []).push(symbol);
    else outline.push(symbol);
    byId.set(id, symbol);
  }
  return outline;
}

export const codeRoutes: FastifyPluginAsync = async (app) => {
  const dbPath = defaultCodeMapPath(resolveDbPath(process.env['ENGRAM_DB_PATH']));
  let map: CodeMap;
  let db: CodeMap['db'];
  app.addHook('onClose', async () => map?.close());
  app.addHook('preHandler', async (req, reply) => {
    const { ns } = (req.method === 'POST' ? req.body : req.query) as Partial<Scope>;
    if (!map && existsSync(dbPath)) {
      map = CodeMap.open(dbPath, 250);
      db = map['db'];
    }
    if (ns !== undefined && (!map || !brain.canAccessNamespace(ns) ||
      !db.prepare("SELECT 1 FROM nodes WHERE namespace = ? AND kind = 'project'").get(ns))) {
      return reply.code(404).send({ error: 'not_indexed' });
    }
  });

  const shown = new Set<string>();
  app.post<{ Body: Hint }>('/code/hint', {
    schema: { tags: ['code'], body: {
      type: 'object', required: ['ns', 'source', 'text'], additionalProperties: false,
      properties: {
        ns: requiredString, source: { enum: ['prompt', 'search'] },
        text: { type: 'string', maxLength: 20000 },
        memoryIds: { type: 'array', maxItems: 10, items: requiredString },
        session: { type: 'string', maxLength: 200 },
      },
    } },
    preValidation: [strictQueryString([]), strictObjectBody(['ns', 'source', 'text', 'memoryIds', 'session'], ['memoryIds']),
      async (req, reply) => {
        const { memoryIds, ...fields } = req.body;
        if (Object.values(fields).some((v) => typeof v !== 'string') || memoryIds?.some((id) => typeof id !== 'string')) {
          return reply.code(400).send({ error: 'Expected string values' });
        }
      }],
  }, async (req, reply) => {
    if (map.isDeclined(req.body.ns)) return reply.code(404).send({ error: 'not_indexed' });
    return { text: await codeHint(map, req.body, shown) };
  });

  app.get('/code/projects', query(), async () => {
    if (!map) return { projects: [] };
    const rows = db.prepare(`
      SELECT namespace AS ns, name,
        (SELECT count(*) FROM nodes WHERE namespace = p.namespace AND kind = 'file') AS files,
        (SELECT count(*) FROM nodes WHERE namespace = p.namespace AND kind = 'symbol') AS symbols
      FROM nodes p WHERE kind = 'project' ORDER BY name, namespace
    `).all() as { ns: string; name: string; files: number; symbols: number }[];
    const projects = rows.filter(({ ns }) => brain.canAccessNamespace(ns)).map((row) => ({
      ...row, memories: projectRefs(db, row.ns).memories, indexedAt: null,
    }));
    return { projects };
  });

  function readOverview(ns: string) {
    // Keep the file and edge reads on one snapshot during an incremental index.
    return db.transaction(() => overview(map, ns))();
  }

  app.get<{ Querystring: Scope }>('/code/overview', query('ns'), async (req) => readOverview(req.query.ns));

  app.post<{ Body: Override }>('/code/areas', {
    schema: { tags: ['code'], body: {
      type: 'object', required: ['ns', 'action', 'a'], additionalProperties: false,
      properties: {
        ns: requiredString, action: { enum: ['merge', 'unmerge', 'rename', 'keep_apart', 'reset'] },
        a: requiredString, b: requiredString, name: { ...requiredString, maxLength: 60 },
      },
    } },
    preValidation: [strictQueryString([]), strictObjectBody(['ns', 'action', 'a', 'b', 'name']), async (req, reply) => {
      if (Object.values(req.body).some((v) => typeof v !== 'string')) {
        return reply.code(400).send({ error: 'Expected string values' });
      }
    }],
  }, async (req, reply) => {
    const { ns, action, a, b, name } = req.body;
    const pair = action === 'merge' || action === 'keep_apart';
    if (pair && (!b || b === a)) return reply.code(400).send({ error: 'Two distinct areas are required' });
    if (action === 'rename' && !name?.trim()) return reply.code(400).send({ error: 'A name is required' });
    const updated = db.transaction(() => {
      // Only here: a first read while an index run holds the write lock must not need one.
      db.exec(`CREATE TABLE IF NOT EXISTS code_area_overrides (
        ns TEXT NOT NULL, action TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, name TEXT,
        PRIMARY KEY (ns, action, a, b)
      )`);
      const { areas } = areaData(map, ns);
      if (action === 'reset' || action === 'unmerge') {
        const removed = db.prepare(`DELETE FROM code_area_overrides WHERE ns = ? AND (a = ? OR b = ?)
          ${action === 'unmerge' ? "AND action = 'merge'" : ''}`).run(ns, a, a);
        if (!removed.changes && !areas.has(a)) return false;
      } else {
        if (!areas.has(a) || (pair && !areas.has(b!))) return false;
        db.prepare('INSERT OR REPLACE INTO code_area_overrides (ns, action, a, b, name) VALUES (?, ?, ?, ?, ?)')
          .run(ns, action, a, pair ? b : '', action === 'rename' ? name : null);
      }
      return true;
    }).immediate();
    if (!updated) return reply.code(404).send(notFound);
    return readOverview(ns);
  });

  app.get<{ Querystring: Scope & { id: string } }>('/code/area', query('ns', 'id'), async (req, reply) => {
    const { ns, id } = req.query;
    const { areas, files, descriptions } = areaData(map, ns);
    const area = areas.get(id);
    if (!area) return reply.code(404).send(notFound);
    return { area, folders: foldersFor(files.get(id)!, descriptions) };
  });

  app.get<{ Querystring: FileQuery }>('/code/file', query('ns', 'path'), async (req, reply) => {
    const { ns, path } = req.query;
    const { node, children } = map.outline({ namespace: ns, path });
    if (node?.kind !== 'file' || node.path !== path) return reply.code(404).send(notFound);
    const { id: area, layer } = overrides(db, ns).locate(path);
    const importers = db.prepare("SELECT count(*) FROM edges WHERE dst = ? AND kind = 'imports'").pluck().get(node.id);
    return {
      file: { path, description: node.description && sentence(node.description), lang: node.lang, area, layer, symbols: children.length, importers, stale: node.stale },
      outline: fileOutline(db, ns, path),
      memories: await memoriesFor(map, ns, [node, ...children]),
    };
  });

  app.get<{ Querystring: FileQuery & { name: string; line?: number } }>('/code/symbol', {
    preValidation: strictQueryString(['ns', 'path', 'name', 'line']),
    schema: { tags: ['code'], querystring: {
      type: 'object', additionalProperties: false, required: ['ns', 'path', 'name'],
      properties: { ns: requiredString, path: requiredString, name: requiredString, line: { type: 'integer', minimum: 1 } },
    } },
  }, async (req, reply) => {
    const { ns, path, name, line } = req.query;
    const { target, callers, unassigned } = map.whoCalls({ namespace: ns, path, symbol: name, line, depth: 1 });
    if (!target.length) return reply.code(404).send(notFound);
    const { symbolKind, startLine, endLine } = target[0]!;
    const { affected } = map.impact({ namespace: ns, target: name, path, line, depth: 2 });
    return {
      symbol: { name, path, symbolKind, startLine, endLine },
      callers: callers.map(({ node, confidence, depth }) => ({
        name: node.name, path: node.path, symbolKind: node.symbolKind ?? node.kind,
        startLine: node.startLine ?? null, confidence, depth,
      })),
      unassigned,
      impact: affected.map(({ node, depth, confidence, via }) => ({
        name: node.name, path: node.path, kind: node.kind, depth, confidence, via,
      })),
      memories: await memoriesFor(map, ns, target, line === undefined ? undefined : target[0]),
    };
  });

  app.get<{ Querystring: Scope & { q: string } }>('/code/search', query('ns', 'q'), async (req) => {
    const { ns, q: name } = req.query;
    const { locate } = overrides(db, ns);
    const { nodes } = map.where({ namespace: ns, name, limit: 20 });
    const near = nodes.length ? [] : map.suggest({ namespace: ns, name });
    const firstLine = db.prepare(`
      SELECT min(start_line) FROM nodes WHERE namespace = ? AND kind = 'symbol' AND name = ? AND path = ?
    `).pluck();
    function hit({ name, kind, path, startLine }: Pick<CodeNodeRef, 'name' | 'kind' | 'path' | 'startLine'>) {
      const line = kind === 'symbol' ? startLine ?? firstLine.get(ns, name, path) : null;
      const area = path ? locate(kind === 'module' ? path + '/' : path).id : null;
      return { name, kind, path, line, area };
    }
    return { hits: nodes.map(hit), suggestions: near.map(hit) };
  });
};
