import path from 'node:path';
import type { Database } from 'better-sqlite3';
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
const exts = Object.keys(languages)
  .map((ext) => ext.slice(1))
  .sort((a, b) => b.length - a.length)
  .join('|');
const segment = String.raw`(?:[\w@~+$.-]|\[[\w.-]+\]|\([\w.-]+\))+`;
const filePath = new RegExp(
  String.raw`(?<![\w@~+$./-])(\/?(?:${segment}\/)*${segment}\.(?:${exts}))(?!\.?[\w$])` +
    String.raw`(?::\d+(?::\d+)?|[:#]([A-Za-z_$][\w$]*))?`,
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
  const symbolsByFile = new Map<string, Set<string>>();
  const unique = new Map<string, string | null>();
  const symbols = db
    .prepare<[string], { name: string; path: string }>(
      "SELECT name, path FROM nodes WHERE namespace = ? AND kind = 'symbol'"
    )
    .all(namespace);
  for (const { name, path: file } of symbols) {
    const names = symbolsByFile.get(file) ?? new Set<string>();
    symbolsByFile.set(file, names.add(name));
    // Tests define mocks named after real APIs: a name defined there is never unique.
    unique.set(name, unique.has(name) || testFile.test(file) ? null : file);
  }
  return { root, base: path.basename(root), files, suffixes, symbolsByFile, unique };
}

type Index = ReturnType<typeof loadIndex>;

/** Map a written path to an indexed file, or undefined. Bare basenames never link. */
function resolveFile(index: Index, token: string, global: boolean): string | undefined {
  if (!token.includes('/')) return undefined;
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

/** `path` with '' for a file ref or a symbol name, keyed as path\0symbol. */
function findRefs(index: Index, content: string, global: boolean): Set<string> {
  const refs = new Set<string>();
  const addSymbol = (file: string, name: string | undefined) => {
    if (name && !generic.has(name) && index.symbolsByFile.get(file)?.has(name)) {
      refs.add(`${file}\0${name}`);
    }
  };
  for (const match of content.matchAll(filePath)) {
    const file = resolveFile(index, match[1]!, global);
    if (!file) continue;
    refs.add(`${file}\0`);
    if (global) continue;
    addSymbol(file, match[2]);
    nameAfterPath.lastIndex = match.index + match[0].length;
    addSymbol(file, nameAfterPath.exec(content)?.[1]);
  }
  if (global) return refs;
  for (const match of content.matchAll(codeName)) {
    const name = (match[1] ?? match[2])!;
    const file = index.unique.get(name);
    if (!file || name.length < 6 || generic.has(name)) continue;
    if (match[1] && plainWord.test(name)) continue;
    refs.add(`${file}\0${name}`);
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
    'INSERT OR IGNORE INTO memory_code_refs(memory_id, namespace, path, symbol, inferred) VALUES(?, ?, ?, ?, 1)'
  );
  return db.transaction(() => {
    if (opts.replace) {
      db.prepare('DELETE FROM memory_code_refs WHERE namespace = ? AND inferred = 1').run(namespace);
    }
    let added = 0;
    for (const memory of memories) {
      const scope = memory.namespace;
      if (scope !== undefined && scope !== null && scope !== namespace && scope !== index.base) continue;
      for (const ref of findRefs(index, memory.content, scope === null)) {
        const [file, symbol] = ref.split('\0');
        added += add.run(memory.id, namespace, file, symbol).changes;
      }
    }
    return added;
  })();
}
