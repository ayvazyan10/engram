import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { readSource } from './indexer.js';
import { languages } from './parser.js';

/**
 * A memory to scan. `namespace` decides the rules: undefined, the code map
 * namespace or the root's basename use all rules; null (global) uses file
 * paths of at least two segments only; any other namespace is skipped.
 */
export interface MemoryText {
  id: string;
  content: string;
  namespace?: string | null;
}

// Prepared once: inference runs from the post-commit hook over every memory.
const sessionSummary = /^(?:Claude Code session \S+: |Session summary:)/i;
const exts = Object.keys(languages)
  .map((ext) => ext.slice(1))
  .sort((a, b) => b.length - a.length)
  .join('|');
const segment = String.raw`(?:[\w@~+$.-]|\[[\w.-]+\]|\([\w.-]+\))+`;
const filePath = new RegExp(
  String.raw`(?<![\w@~+$./-])(\/?(?:${segment}\/)*${segment}\.(?:${exts}))(?!\.?[\w$])` +
    String.raw`(?::(\d+)(?::\d+)?|[:#]([A-Za-z_$][\w$]*))?`,
  'g'
);
const nameAfterPath = /[\s`'"*,;:()>→-]{1,6}([A-Za-z_$][\w$]*)/y;
const codeName = /`([A-Za-z_$][\w$]*)(?:\(\))?`|(?<![\w$])([A-Za-z_$][\w$]*)\(/g;
const testFile = /(^|\/)__tests__\/|\.(test|spec)\.\w+$/;
// A plain lowercase word in backticks is usually prose, a CLI or a field name.
const plainWord = /^[a-z]+$/;
const generic = new Set([
  'handler', 'default', 'config', 'constructor', 'render', 'create', 'update', 'delete',
  'remove', 'client', 'server', 'router', 'module', 'export', 'import', 'return', 'request',
  'response', 'result', 'options', 'params', 'context', 'callback', 'toString', 'toJSON',
  'execute', 'process', 'string', 'number', 'object', 'promise', 'resolve', 'reject',
]);

/**
 * Cache trimmed source lines only for this scan or query. An absent snapshot
 * means a new citation, while null means the original line was too short.
 */
export function lineResolver(root: string | undefined) {
  const cache = new Map<string, string[]>();
  return (file: string, line: number, snapshot?: string | null) => {
    if (snapshot === null) return { text: null, now: line };
    let lines = cache.get(file);
    if (!lines) {
      try {
        const source = root ? readSource(root, file) : undefined;
        lines = source?.bytes.toString('utf8').split('\n').map((s) => s.trim()) ?? [];
      } catch {
        lines = [];
      }
      cache.set(file, lines);
    }
    const current = lines[line - 1] ?? '';
    const text = snapshot ?? (current.length >= 4 ? current : null);
    if (!text || text === current) return { text, now: line };

    let now: number | null = null;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] === text && (now === null || Math.abs(i + 1 - line) < Math.abs(now - line))) {
        now = i + 1;
      }
    }
    return { text, now };
  };
}

/** Indexed files and symbols of one namespace, loaded once per call. */
function loadIndex(db: Database, namespace: string, root: string) {
  const files = new Set(
    db
      .prepare<[string], { path: string }>("SELECT path FROM nodes WHERE namespace = ? AND kind = 'file'")
      .all(namespace)
      .map((row) => row.path)
  );
  // Suffix after any '/' → the one file ending with it, or null when ambiguous.
  const suffixes = new Map<string, string | null>();
  for (const file of files) {
    for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) {
      const suffix = file.slice(i + 1);
      suffixes.set(suffix, suffixes.has(suffix) ? null : file);
    }
  }
  type SymbolRow = { name: string; path: string; symbol_kind: string; start_line: number; end_line: number };
  const symbolsByFile = new Map<string, SymbolRow[]>();
  const unique = new Map<string, string | null>();
  // Smallest enclosing span first. The parser inserts parents before children on a tie.
  const symbols = db
    .prepare<[string], SymbolRow>(`
      SELECT name, path, symbol_kind, start_line, end_line FROM nodes WHERE namespace = ? AND kind = 'symbol'
      ORDER BY end_line - start_line, id DESC
    `)
    .all(namespace);
  for (const symbol of symbols) {
    const { name, path: file } = symbol;
    const ranges = symbolsByFile.get(file) ?? [];
    ranges.push(symbol);
    symbolsByFile.set(file, ranges);
    if (['heading', 'route', 'page'].includes(symbol.symbol_kind)) continue;
    // Tests define mocks named after real APIs: a name defined there is never unique.
    unique.set(name, unique.has(name) || testFile.test(file) ? null : file);
  }
  return {
    root, base: path.basename(root), files, suffixes, symbolsByFile, unique,
    resolveLine: lineResolver(root),
  };
}

type Index = ReturnType<typeof loadIndex>;

/** Bare doc and script names must match a file at the project root. */
function resolveFile(index: Index, token: string, global: boolean): string | undefined {
  if (!token.includes('/') && !/\.(md|sh|bash)$/.test(token)) return undefined;
  let file = token.startsWith('./') ? token.slice(2) : token;
  const { root, base } = index;
  if (file.startsWith(root + '/')) file = file.slice(root.length + 1);
  else if (file.startsWith(base + '/')) file = file.slice(base.length + 1);
  else if (/^~?\//.test(file) && file.includes(`/${base}/`)) {
    file = file.slice(file.lastIndexOf(`/${base}/`) + base.length + 2);
  }
  const twoSegments = file.includes('/') && !file.startsWith('/');
  if (global && !twoSegments) return undefined;
  if (index.files.has(file)) return file;
  return twoSegments ? (index.suffixes.get(file) ?? undefined) : undefined;
}

/** One citation per path\0symbol, keeping the first even if the name also appears alone. */
function findRefs(index: Index, memory: MemoryText, snapshots: Map<string, string | null>) {
  const { id, content } = memory;
  const global = memory.namespace === null;
  type Citation = { line: number; text: string | null };
  const refs = new Map<string, Citation | undefined>();
  const add = (file: string, symbol = '', citation?: Citation) => {
    const key = `${file}\0${symbol}`;
    if (!refs.get(key)) refs.set(key, citation);
  };
  const addSymbol = (file: string, name: string | undefined) => {
    if (name && !generic.has(name) && index.symbolsByFile.get(file)?.some((s) => s.name === name)) {
      add(file, name);
    }
  };
  for (const match of content.matchAll(filePath)) {
    const file = resolveFile(index, match[1]!, global);
    if (!file) continue;
    add(file);
    if (global) continue;
    if (match[2]) {
      const line = Number(match[2]);
      const snapshot = snapshots.get(`${id}\0${file}\0${line}`);
      const { text, now } = index.resolveLine(file, line, snapshot);
      const symbol = now === null
        ? undefined
        : index.symbolsByFile.get(file)?.find((s) => s.start_line <= now && now <= s.end_line);
      add(file, symbol?.name, { line, text });
    }
    addSymbol(file, match[3]);
    nameAfterPath.lastIndex = match.index + match[0].length;
    addSymbol(file, nameAfterPath.exec(content)?.[1]);
  }
  if (global) return refs;
  for (const match of content.matchAll(codeName)) {
    const name = (match[1] ?? match[2])!;
    const file = index.unique.get(name);
    if (!file || name.length < 6 || generic.has(name)) continue;
    if (match[1] && plainWord.test(name)) continue;
    add(file, name);
  }
  return refs;
}

/**
 * Store refs found in memory text with inferred = 1 and return how many were
 * added. An existing explicit ref is kept as it is. With `replace`, every
 * inferred ref of the namespace is deleted first: a full rescan.
 */
export function inferRefs(
  db: Database,
  namespace: string,
  memories: MemoryText[],
  opts: { replace?: boolean } = {}
): number {
  const root = db
    .prepare<[string], { root: string }>("SELECT root FROM nodes WHERE namespace = ? AND kind = 'project'")
    .get(namespace)?.root;
  if (!root) return 0;
  const index = loadIndex(db, namespace, root);
  const add = db.prepare(
    `INSERT OR IGNORE INTO memory_code_refs(memory_id, namespace, path, symbol, inferred, line, line_text)
     VALUES(?, ?, ?, ?, 1, ?, ?)`
  );
  return db.transaction(() => {
    const snapshots = new Map<string, string | null>();
    if (opts.replace) {
      const rows = db.prepare<
        [string],
        { memory_id: string; path: string; line: number; line_text: string | null }
      >(`
        SELECT memory_id, path, line, line_text FROM memory_code_refs
        WHERE namespace = ? AND inferred = 1 AND line IS NOT NULL
      `);
      for (const row of rows.iterate(namespace)) {
        snapshots.set(`${row.memory_id}\0${row.path}\0${row.line}`, row.line_text);
      }
      db.prepare('DELETE FROM memory_code_refs WHERE namespace = ? AND inferred = 1').run(namespace);
    }
    let added = 0;
    for (const memory of memories) {
      if (sessionSummary.test(memory.content)) continue;
      const scope = memory.namespace;
      if (scope !== undefined && scope !== null && scope !== namespace && scope !== index.base) continue;
      for (const [ref, citation] of findRefs(index, memory, snapshots)) {
        const [file, symbol] = ref.split('\0');
        added += add.run(
          memory.id, namespace, file, symbol, citation?.line ?? null, citation?.text ?? null
        ).changes;
      }
    }
    return added;
  })();
}
