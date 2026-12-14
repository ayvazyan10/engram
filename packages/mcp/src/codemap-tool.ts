import { z } from 'zod';
import { CodeMap, defaultCodeMapPath, getDb, resolveDbPath } from '@engram-ai-memory/core';
import type { CodeNodeRef } from '@engram-ai-memory/core';
import type { ToolContext } from './tools.ts';

/** True when the code map is switched on for this process. */
export function codeMapEnabled(): boolean {
  return process.env['ENGRAM_CODEMAP'] === '1';
}

let codeMap: CodeMap | undefined;

/** The one codemap.db handle, opened next to the memory database on first use. */
export function getCodeMap(): CodeMap {
  codeMap ??= CodeMap.open(defaultCodeMapPath(resolveDbPath(process.env['ENGRAM_DB_PATH'])));
  return codeMap;
}

const NOT_INDEXED = 'This project has no code map yet. Run `engram map index` in the repository, then retry.';

type Args = {
  op: 'where' | 'who_calls' | 'impact' | 'outline';
  query?: string | undefined;
  path?: string | undefined;
  kind?: 'project' | 'module' | 'file' | 'symbol' | undefined;
  depth?: number | undefined;
  limit?: number | undefined;
};

function runOp(map: CodeMap, namespace: string, a: Args): { result: object; nodes: CodeNodeRef[] } {
  const need = (value: string | undefined, field: string): string => {
    if (!value) throw new Error(`op "${a.op}" needs "${field}".`);
    return value;
  };
  switch (a.op) {
    case 'where': {
      const result = map.where({ namespace, name: need(a.query, 'query'), kind: a.kind, limit: a.limit });
      return { result, nodes: result.nodes };
    }
    case 'who_calls': {
      const result = map.whoCalls({ namespace, symbol: need(a.query, 'query'), path: a.path, depth: a.depth });
      return { result, nodes: [...result.target, ...result.callers.map((c) => c.node)] };
    }
    case 'impact': {
      const result = map.impact({ namespace, target: need(a.query ?? a.path, 'query'), depth: a.depth });
      const affected = a.limit ? result.affected.slice(0, a.limit) : result.affected;
      return { result: { ...result, affected }, nodes: [...result.target, ...affected.map((x) => x.node)] };
    }
    case 'outline': {
      const result = map.outline({ namespace, path: a.path ?? a.query });
      return { result, nodes: result.node ? [result.node, ...result.children] : [] };
    }
  }
}

/** Memories linked to the result's files and symbols: the "why" next to the "where". Explicit links first. */
async function linkedMemories(map: CodeMap, namespace: string, nodes: CodeNodeRef[]) {
  const paths = [...new Set(nodes.map((n) => n.path))];
  const symbols = [...new Set(nodes.filter((n) => n.kind === 'symbol').map((n) => n.name))];
  // Refs come explicit first, so a memory's first ref says whether any link to it is explicit.
  const inferred = new Map<string, boolean>();
  for (const ref of map.memoryRefsFor(namespace, paths, symbols)) {
    if (!inferred.has(ref.memoryId)) inferred.set(ref.memoryId, ref.inferred);
  }
  if (!inferred.size) return [];
  // Explicit first; enough spare ids to fill 10 after archived ones drop out.
  const ids = [...inferred.keys()].slice(0, 50);
  const rows = await getDb().query.memories.findMany({
    columns: { id: true, content: true, type: true, createdAt: true },
    where: (m, { and, inArray, isNull }) => and(inArray(m.id, ids), isNull(m.archivedAt)),
  });
  const byId = new Map(rows.map((m) => [m.id, m]));
  return ids.flatMap((id) => {
    const m = byId.get(id);
    return m ? [{ id, type: m.type, content: m.content.slice(0, 300), createdAt: m.createdAt, inferred: inferred.get(id) }] : [];
  }).slice(0, 10);
}

export function registerCodeMap({ server, brain, ensureInitialized, clientSource }: ToolContext): void {
  server.registerTool(
    'code_map', {
      description: 'Answer code structure questions for the current repository: where a name is defined, who calls a function, what breaks if a file or symbol changes, or the outline of a file or directory, with linked memories explaining why. Prefer it over grepping for structure.',
      inputSchema: z.strictObject({
        op: z.enum(['where', 'who_calls', 'impact', 'outline']).describe('where: find a name; who_calls: callers of a symbol; impact: what depends on a file or symbol; outline: children of a file, directory or the project'),
        query: z.string().optional().describe('Name for where, symbol for who_calls, file path or symbol for impact'),
        path: z.string().optional().describe('Repo-relative path: the file or directory for outline (omit for the project), or a file to narrow who_calls'),
        kind: z.enum(['project', 'module', 'file', 'symbol']).optional().describe('where only: restrict to this node kind'),
        depth: z.number().int().min(1).max(5).optional().describe('Hops for who_calls (default 1) and impact (default 2)'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum results for where and impact'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args) => {
      const namespace = brain.getNamespace();
      if (!namespace) return { content: [{ type: 'text', text: JSON.stringify({ message: NOT_INDEXED }) }] };
      await ensureInitialized();
      const map = getCodeMap();
      const started = performance.now();
      const { result, nodes } = runOp(map, namespace, args);
      const latencyMs = performance.now() - started;
      try {
        map.logUsage({ namespace, op: args.op, query: args.query ?? args.path ?? '', hit: nodes.length > 0,
          resultCount: nodes.length, latencyMs, client: clientSource() });
      } catch (err: unknown) {
        console.error('[engram-mcp] code_map usage log failed:', err);
      }
      if (!nodes.length && !map.outline({ namespace }).node) {
        return { content: [{ type: 'text', text: JSON.stringify({ message: NOT_INDEXED }) }] };
      }
      const memories = await linkedMemories(map, namespace, nodes);
      return { content: [{ type: 'text', text: JSON.stringify({ ...result, memories }) }] };
    });
}
