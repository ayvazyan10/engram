import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { CodeMap, codeMapLanguages, contentDates, defaultCodeMapPath, getDb, resolveDbPath } from '@engram-ai-memory/core';
import type { CodeNodeRef } from '@engram-ai-memory/core';
import type { ToolContext } from './tools.ts';

/** True when the code map is switched on for this process. */
export function codeMapEnabled(): boolean {
  return process.env['ENGRAM_CODEMAP'] === '1';
}

const cli = path.resolve(__dirname, '../../cli/dist/cli.js');
export const codeMapOffer = (root: string) => `- This repository has no code map yet. If you are talking to the user directly (not a subagent, not a headless run), ask once, before your first code search: "Build a code map of ${root}? Engram will index it and try to install a git post-commit hook." Ask in the user's language. Pass the answer to the code_map_setup tool (load it with tool search); never enable it without a yes.`;

function mapPath(): string {
  return defaultCodeMapPath(resolveDbPath(process.env['ENGRAM_DB_PATH']));
}

export function codeMapInstruction(namespace: string | undefined): string {
  if (!codeMapEnabled() || !namespace) return '';
  try {
    const file = mapPath();
    if (fs.statSync(file, { throwIfNoEntry: false })) {
      const counts = CodeMap.projectCounts(file, namespace);
      if (counts === null) return '';
      if (counts) return `- This repository has a code map (${counts.files} files, ${counts.symbols} symbols). For where a name is defined, who calls it, what a change may affect, or what a file or folder holds, use the code_map tool before grep; answers carry the linked memories. Grep stays right for plain text. If code_map is not in your tool list, load it with tool search.`;
    }
    if (process.env['ENGRAM_NAMESPACE'] || !path.isAbsolute(namespace) || !fs.existsSync(path.join(namespace, '.git')) || !fs.statSync(cli).isFile()) return '';
    const tracked = execFileSync('git', ['ls-files', '-z', '--deduplicate'], {
      cwd: namespace, encoding: 'utf8', timeout: 1000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    let count = 0;
    for (const name of tracked.split('\0')) {
      if (Object.hasOwn(codeMapLanguages, path.posix.extname(name)) && ++count === 20) return codeMapOffer(namespace);
    }
    return '';
  } catch {
    return '';
  }
}

export function refreshCodeMap(namespace: string | undefined): void {
  if (!codeMapEnabled() || !namespace) return;
  try {
    if (!fs.statSync(cli).isFile()) return;
    const project = CodeMap.projectCounts(mapPath(), namespace);
    if (!project?.root) return;
    const child = spawn(process.execPath, [cli, 'map', 'index', project.root], {
      detached: true, stdio: 'ignore',
    });
    child.on('error', () => {}).unref();
  } catch {
    // Missing map or CLI, or a failed spawn. Startup never depends on refresh.
  }
}

export function registerCodeMapSetup(server: ToolContext['server'], namespace: string): void {
  const setup = server.registerTool('code_map_setup', {
    description: 'Record the user’s answer to the code map offer for this repository. Only pass yes with explicit consent to index and install the post-commit hook.',
    inputSchema: z.strictObject({ answer: z.enum(['yes', 'no']) }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, async ({ answer }) => {
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [cli, 'map', answer === 'yes' ? 'on' : 'off', namespace], {
        env: process.env, timeout: 300_000,
      });
      let text = 'Engram will not ask again for this project. Run `engram map on` to enable it later.';
      if (answer === 'yes') {
        const counts = CodeMap.projectCounts(mapPath(), namespace);
        if (!counts) throw new Error('The CLI did not create a code map for this project.');
        const hook = stdout.split('\n').find((line) => line.startsWith('Hook skipped:')) ?? 'Git post-commit hook installed.';
        text = `Indexed ${counts.files} files and ${counts.symbols} symbols. ${hook} code_map is ready now.`;
      }
      setup.remove();
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
    }
  });
}

let codeMap: CodeMap | undefined;

/** The one codemap.db handle, opened next to the memory database on first use. */
export function getCodeMap(): CodeMap {
  // Long enough to outlast a routine refresh, so explicit code_refs are kept; a first
  // index holds the lock for longer, and then the optional ref or usage write is dropped.
  codeMap ??= CodeMap.open(mapPath(), 1500);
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
  memory_limit?: number | undefined;
};

/**
 * A node as the tool prints it: no id (no op takes one), no lang (the path's
 * extension says it), `stale` only when true, `path` omitted when the caller
 * says it equals the parent's.
 */
function slim(n: CodeNodeRef, omitPath = false) {
  return {
    kind: n.kind,
    name: n.name,
    path: omitPath ? undefined : n.path,
    description: n.description,
    symbolKind: n.symbolKind,
    startLine: n.startLine,
    endLine: n.endLine,
    stale: n.stale || undefined,
  };
}

/** The checkout a path lies in, and the main folder of its repository. They differ in a linked worktree. */
function checkoutOf(file: string): { top: string; repo: string } | undefined {
  for (let top = file; ; top = path.dirname(top)) {
    const git = path.join(top, '.git');
    if (fs.existsSync(git)) {
      const linked = fs.statSync(git).isFile() && /^gitdir: (.+)[/\\]worktrees[/\\][^/\\]+$/.exec(fs.readFileSync(git, 'utf8').trim())?.[1];
      if (!linked) return { top, repo: top };
      const common = path.resolve(top, linked);
      return { top, repo: path.basename(common) === '.git' ? path.dirname(common) : common };
    }
    if (top === path.dirname(top)) return undefined;
  }
}

/** A path as the map stores it: relative to the project root, also from a linked worktree. A symbol name comes back unchanged. */
export function repoPath(namespace: string, name: string): string {
  if (path.isAbsolute(name)) {
    const root = CodeMap.projectCounts(mapPath(), namespace)?.root ?? namespace;
    const mapped = checkoutOf(root);
    const given = checkoutOf(name);
    const file = mapped && given?.repo === mapped.repo
      ? path.join(mapped.top, path.relative(given.top, name)) : name;
    return path.relative(root, file).split(path.sep).join('/') || '.';
  }
  return /^\.\.?\//.test(name) ? path.posix.normalize(name) : name;
}

/** Most callers one answer lists; `impact` has the same bound in core. */
const MAX_RESULTS = 200;

function unknownTarget(name: string) {
  return { message: `"${name}" is not in the code map, so nothing is known about it. Pass a symbol name or a repo-relative file path.` };
}

/** An empty or short list must not read as "nobody calls it" when calls were left out. */
function unassignedCallers(unassigned: number, name: string) {
  return unassigned ? {
    unassigned,
    message: `${unassigned} caller${unassigned === 1 ? '' : 's'} cannot be matched to one definition, because more than three share the name (${name}). Search the text for them before you change it.`,
  } : {};
}

function runOp(map: CodeMap, namespace: string, a: Args): { result: object; nodes: CodeNodeRef[] } {
  const need = (value: string | undefined, field: string): string => {
    if (!value) throw new Error(`op "${a.op}" needs "${field}".`);
    return value;
  };
  switch (a.op) {
    case 'where': {
      const name = need(a.query, 'query');
      const { nodes } = map.where({ namespace, name, kind: a.kind, limit: a.limit });
      const result = nodes.length
        ? { nodes: nodes.map((n) => slim(n)) }
        : { nodes: [], suggestions: map.suggest({ namespace, name }) };
      return { result, nodes };
    }
    case 'who_calls': {
      const symbol = need(a.query, 'query');
      const { target, callers: all, unassigned } = map.whoCalls({ namespace, symbol, path: a.path, depth: a.depth });
      const callers = all.slice(0, a.limit ?? MAX_RESULTS);
      return {
        result: {
          target: target.map((n) => slim(n)),
          callers: callers.map((c) => ({ ...c, node: slim(c.node) })),
          ...(callers.length < all.length ? { truncated: true } : {}),
          ...(target.length ? unassignedCallers(unassigned, symbol) : unknownTarget(symbol)),
        },
        nodes: [...target, ...callers.map((c) => c.node)],
      };
    }
    case 'impact': {
      const name = need(a.query ?? a.path, 'query');
      const { target, affected: all, truncated, unassigned } = map.impact({ namespace, target: name, depth: a.depth });
      const affected = a.limit ? all.slice(0, a.limit) : all;
      return {
        result: {
          target: target.map((n) => slim(n)),
          affected: affected.map((x) => ({ ...x, node: slim(x.node) })),
          ...(truncated || affected.length < all.length ? { truncated: true } : {}),
          ...(target.length ? unassignedCallers(unassigned, name) : unknownTarget(name)),
        },
        nodes: [...target, ...affected.map((x) => x.node)],
      };
    }
    case 'outline': {
      const { node, children } = map.outline({ namespace, path: a.path ?? a.query });
      if (!node) return { result: { node: null, children: [], ...unknownTarget(a.path ?? a.query ?? '') }, nodes: [] };
      const isFile = node.kind === 'file';
      const counts = isFile ? new Map<string, number>()
        : map.symbolCounts(namespace, children.filter((c) => c.kind === 'file').map((c) => c.path));
      // Children repeat what the parent implies: a file's symbols share its path, and a
      // directory child's path is the parent's path plus its name. Print kind only when
      // it differs from the usual child (symbols of a file, files of a directory).
      const usualKind = isFile ? 'symbol' : 'file';
      const prefix = node.path ? node.path + '/' : '';
      const result = {
        node: slim(node),
        children: children.map((c) => ({
          ...slim(c, isFile || c.path === prefix + c.name),
          kind: c.kind === usualKind ? undefined : c.kind,
          ...(c.kind === 'file' ? { symbols: counts.get(c.path) ?? 0 } : {}),
        })),
      };
      return { result, nodes: [node, ...children] };
    }
  }
}

const PREVIEW_CHARS = 160;
/** A Claude memory-file mirror starts "[slug] description" and a "(file memory, last edited …)" line. */
const MIRROR_HEADER = /^\[[^\]\n]+\] ([^\n]*)\n\(file memory, last edited [^)\n]*\)/;

/** Up to 160 characters on one line, cut at a word boundary; a mirror starts at its description. */
export function preview(content: string): string {
  const text = content.replace(MIRROR_HEADER, '$1').replace(/\s+/g, ' ').trim();
  if (text.length <= PREVIEW_CHARS) return text;
  const space = text.slice(0, PREVIEW_CHARS).lastIndexOf(' ');
  return text.slice(0, space > 0 ? space : PREVIEW_CHARS - 1).trimEnd() + '…';
}

/** Prefer an exact symbol match unless the caller asked for a whole outline. */
export async function linkedMemories(
  map: CodeMap, brain: Pick<ToolContext['brain'], 'canAccessNamespace'>, namespace: string,
  nodes: Pick<CodeNodeRef, 'kind' | 'path' | 'name'>[], limit: number, outline: boolean
) {
  if (!limit) return { memories: [], more: 0 };
  const paths = [...new Set(nodes.map((n) => n.path))];
  const symbols = new Set(nodes.filter((n) => n.kind === 'symbol').map((n) => `${n.path}\0${n.name}`));
  const matches = new Map<string, {
    file: boolean;
    inferred: boolean;
    lines?: { path: string; line: number; now?: number | null }[];
  }>();
  for (const { memoryId, path, symbol, inferred, line, now } of map.memoryRefsFor(namespace, paths)) {
    const file = !outline && (!symbol || !symbols.has(`${path}\0${symbol}`));
    const match = matches.get(memoryId) ?? { file, inferred };
    // Refs arrive explicit first, so only a better symbol match can supersede the first ref.
    if (match.file && !file) {
      match.file = false;
      match.inferred = inferred;
    }
    if (line !== undefined) (match.lines ??= []).push({ path, line, now });
    matches.set(memoryId, match);
  }
  if (!matches.size) return { memories: [], more: 0 };
  const ids = [...matches.keys()];
  const rows = await getDb().query.memories.findMany({
    columns: { id: true, content: true, type: true, createdAt: true, eventAt: true, metadata: true, namespace: true },
    where: (m, { and, inArray, isNull }) => and(inArray(m.id, ids), isNull(m.archivedAt)),
  });
  const byId = new Map(rows.filter((m) => brain.canAccessNamespace(m.namespace))
    .map((m) => [m.id, { id: m.id, content: m.content, type: m.type, ...contentDates(m) }]));
  // Walk ids, not rows, so equal timestamps keep the ref order.
  const live = ids
    .flatMap((id) => {
      const m = byId.get(id);
      return m ? [{ ...m, ...matches.get(id)! }] : [];
    })
    .sort((a, b) => Number(a.file) - Number(b.file) || Number(a.inferred) - Number(b.inferred)
      || (b.contentUpdatedAt ?? b.createdAt).localeCompare(a.contentUpdatedAt ?? a.createdAt));
  const memories = live.slice(0, limit).map((m) => ({
    ...m, content: preview(m.content), file: m.file || undefined,
  }));
  return { memories, more: live.length - memories.length };
}

export function registerCodeMap({ server, brain, ensureInitialized, clientSource }: ToolContext, indexed = false): void {
  server.registerTool(
    'code_map', {
      ...(indexed ? { _meta: { 'anthropic/alwaysLoad': true } } : {}),
      description: 'Answer code structure questions for the current repository: where a name is defined, who calls a function, what breaks if a file or symbol changes, or the outline of a file or directory, with linked memories explaining why. Prefer it over grepping for structure.',
      inputSchema: z.strictObject({
        op: z.enum(['where', 'who_calls', 'impact', 'outline']).describe('where: find a name; who_calls: callers of a symbol; impact: what depends on a file or symbol; outline: children of a file, directory or the project'),
        query: z.string().optional().describe('Name for where, symbol for who_calls, file path or symbol for impact'),
        path: z.string().optional().describe('Repo-relative path: the file or directory for outline (omit for the project), or a file to narrow who_calls'),
        kind: z.enum(['project', 'module', 'file', 'symbol']).optional().describe('where only: restrict to this node kind'),
        depth: z.number().int().min(1).max(5).optional().describe('Hops for who_calls (default 1) and impact (default 2)'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum results for where, who_calls and impact. An answer cut short carries truncated: true'),
        memory_limit: z.number().int().min(0).max(10).optional().default(3).describe('Linked memories to return (default 3, 0 for none)'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args) => {
      const namespace = brain.getNamespace();
      if (!namespace) return { content: [{ type: 'text', text: JSON.stringify({ message: NOT_INDEXED }) }] };
      await ensureInitialized();
      const map = getCodeMap();
      const started = performance.now();
      const { result, nodes } = runOp(map, namespace, {
        ...args,
        path: args.path && repoPath(namespace, args.path),
        query: args.op === 'where' ? args.query : args.query && repoPath(namespace, args.query),
      });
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
      const { memories, more } = await linkedMemories(map, brain, namespace, nodes, args.memory_limit, args.op === 'outline');
      const text = JSON.stringify({ ...result, memories, ...(more ? { moreMemories: more } : {}) });
      return { content: [{ type: 'text', text }] };
    });
}
