import path from 'node:path';
import Database from 'better-sqlite3';
import { schema } from './graph.js';
import { inferRefs, lineResolver, type MemoryText } from './infer.js';
import { indexFiles, readSource } from './indexer.js';
import type { CodeEdgeKind, CodeMapOp, CodeNodeKind, CodeNodeRef, IndexReport } from './types.js';

export function defaultCodeMapPath(engramDbPath: string): string {
  return path.join(path.dirname(engramDbPath), 'codemap.db');
}

interface Row {
  id: number;
  kind: CodeNodeKind;
  name: string;
  path: string;
  symbol_kind: string | null;
  start_line: number | null;
  end_line: number | null;
  lang: string | null;
}

/** Lower-case camelCase, snake_case and kebab-case parts of at least three characters. */
function nameParts(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part.length >= 3);
}

type Route = { id: number; via: Exclude<CodeEdgeKind, 'contains'>; confidence: number };
type Affected = { node: CodeNodeRef; depth: number; confidence: number; via: Route['via'] };

export class CodeMap {
  // Atlas runs aggregate queries on the same connection as the graph lookups.
  private constructor(readonly db: Database.Database) {}

  /** Read-only probe. null means declined, undefined means not indexed. */
  static projectCounts(dbPath: string, namespace: string) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      // Older maps have no opt-out table until their first writable open.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'code_map_declined'").get()
        && new CodeMap(db).isDeclined(namespace)) return null;
      return db.prepare<[string], { files: number; symbols: number; root: string }>(`
        SELECT p.root, (SELECT count(*) FROM nodes WHERE namespace = p.namespace AND kind = 'file') AS files,
               (SELECT count(*) FROM nodes WHERE namespace = p.namespace AND kind = 'symbol') AS symbols
        FROM nodes p WHERE namespace = ? AND kind = 'project'
      `).get(namespace);
    } finally {
      db.close();
    }
  }

  static open(dbPath: string, timeout = 5000): CodeMap {
    const db = new Database(dbPath, { timeout });
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      try {
        db.transaction(() => {
          db.exec(schema);
          const columns = db.prepare<[], { name: string }>('PRAGMA table_info(memory_code_refs)').all();
          for (const [name, type] of [
            ['inferred', 'INTEGER NOT NULL DEFAULT 0'], ['line', 'INTEGER'], ['line_text', 'TEXT'],
          ]) {
            if (!columns.some((c) => c.name === name)) {
              db.exec(`ALTER TABLE memory_code_refs ADD COLUMN ${name} ${type}`);
            }
          }
        }).immediate();
      } catch (err) {
        if (!(err instanceof Database.SqliteError) || err.code !== 'SQLITE_BUSY') throw err;
        // A reindex owns the write lock. Only use the committed map if migration already finished.
        db.prepare('SELECT inferred, line, line_text FROM memory_code_refs LIMIT 0').get();
        db.prepare('SELECT 1 FROM unassigned_calls LIMIT 0').get();
      }
      // SQLite's built-in lower() only handles ASCII.
      db.function('fold', { deterministic: true }, (value) => String(value).toLowerCase());
      return new CodeMap(db);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  isDeclined(namespace: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM code_map_declined WHERE namespace = ?').get(namespace);
  }

  setDeclined(namespace: string, declined: boolean): void {
    this.db.prepare(declined
      ? 'INSERT OR IGNORE INTO code_map_declined (namespace) VALUES (?)'
      : 'DELETE FROM code_map_declined WHERE namespace = ?').run(namespace);
  }

  index(opts: { root: string; namespace: string; files?: string[] }): Promise<IndexReport> {
    return indexFiles(this.db, opts);
  }

  private projectRoot(namespace: string) {
    return this.db
      .prepare<
        [string],
        { root: string }
      >("SELECT root FROM nodes WHERE namespace = ? AND kind = 'project'")
      .get(namespace)?.root;
  }

  /** Documented files and folders, optionally restricted to the given paths. */
  descriptions(namespace: string, paths?: string[]): Map<string, string> {
    const rows = this.db
      .prepare<[object], { path: string; description: string }>(
        `SELECT path, description FROM code_descriptions WHERE namespace = @namespace
         AND (@paths IS NULL OR path IN (SELECT value FROM json_each(@paths)))`
      )
      .all({ namespace, paths: JSON.stringify(paths) ?? null });
    return new Map(rows.map((row) => [row.path, row.description]));
  }

  // Cache the on-disk comparison for one query only, even for many symbols in a file.
  private formatter(namespace: string) {
    const root = this.projectRoot(namespace);
    const hashes = this.db.prepare<[string, string], { content_hash: string }>(
      "SELECT content_hash FROM nodes WHERE namespace = ? AND kind = 'file' AND path = ?"
    );
    const descriptions = this.db.prepare<[string, string], { description: string }>(
      'SELECT description FROM code_descriptions WHERE namespace = ? AND path = ?'
    );
    const stale = new Map<string, boolean>();
    return (row: Row): CodeNodeRef => {
      if (root && (row.kind === 'file' || row.kind === 'symbol') && !stale.has(row.path)) {
        const hash = hashes.get(namespace, row.path)?.content_hash;
        try {
          stale.set(row.path, readSource(root, row.path)?.hash !== hash);
        } catch {
          stale.set(row.path, true);
        }
      }
      const description = row.kind === 'file' || row.kind === 'module'
        ? descriptions.get(namespace, row.path)?.description
        : undefined;
      return {
        id: String(row.id),
        kind: row.kind,
        name: row.name,
        path: row.path,
        ...(description ? { description } : {}),
        symbolKind: row.symbol_kind ?? undefined,
        startLine: row.start_line ?? undefined,
        endLine: row.end_line ?? undefined,
        lang: row.lang ?? undefined,
        stale: stale.get(row.path) ?? false,
      };
    };
  }

  where(q: { namespace: string; name: string; kind?: CodeNodeKind; limit?: number }): {
    nodes: CodeNodeRef[];
  } {
    const rows = this.db
      .prepare<[object], Row>(
        `
          SELECT *, instr(fold(name), @name) AS position FROM nodes
          WHERE namespace = @ns AND (@kind IS NULL OR kind = @kind) AND position > 0
          ORDER BY CASE WHEN fold(name) = @name THEN 0 WHEN position = 1 THEN 1 ELSE 2 END,
            name COLLATE NOCASE, path, start_line
          LIMIT @limit
        `
      )
      .all({
        ns: q.namespace,
        name: q.name.toLowerCase(),
        kind: q.kind ?? null,
        limit: Math.max(0, q.limit ?? 20),
      });
    return { nodes: rows.map(this.formatter(q.namespace)) };
  }

  /**
   * Near names for a query that `where` missed: names the query starts with,
   * or that share a camelCase, snake_case or kebab-case part of at least three
   * characters with it. Most shared parts first, then the closest length.
   */
  suggest(q: { namespace: string; name: string; limit?: number }): {
    name: string;
    kind: CodeNodeKind;
    path: string;
  }[] {
    const query = q.name.toLowerCase();
    const queryParts = nameParts(q.name);
    const rows = this.db
      .prepare<[object], { name: string; kind: CodeNodeKind; path: string }>(
        `
          SELECT DISTINCT name, kind, path FROM nodes
          WHERE namespace = @ns AND (
            (length(name) >= 3 AND instr(@query, fold(name)) = 1) OR
            EXISTS (SELECT 1 FROM json_each(@parts) WHERE instr(fold(name), value) > 0)
          )
        `
      )
      .all({ ns: q.namespace, query, parts: JSON.stringify(queryParts) });
    return rows
      .map((row) => ({
        row,
        shared: nameParts(row.name).filter((part) => queryParts.includes(part)).length,
        prefix: query.startsWith(row.name.toLowerCase()),
      }))
      .filter((s) => s.shared > 0 || s.prefix)
      .sort(
        (a, b) =>
          b.shared - a.shared ||
          Math.abs(a.row.name.length - query.length) - Math.abs(b.row.name.length - query.length) ||
          a.row.name.localeCompare(b.row.name) ||
          a.row.path.localeCompare(b.row.path)
      )
      .slice(0, q.limit ?? 5)
      .map((s) => s.row);
  }

  /** Number of symbols in each of the given files; files without symbols are absent. */
  symbolCounts(namespace: string, paths: string[]): Map<string, number> {
    const rows = this.db
      .prepare<[string, string], { path: string; n: number }>(
        `
          SELECT path, count(*) AS n FROM nodes
          WHERE namespace = ? AND kind = 'symbol' AND path IN (SELECT value FROM json_each(?))
          GROUP BY path
        `
      )
      .all(namespace, JSON.stringify(paths));
    return new Map(rows.map((r) => [r.path, r.n]));
  }

  whoCalls(q: { namespace: string; symbol: string; path?: string; line?: number; depth?: number }): {
    target: CodeNodeRef[];
    callers: Affected[];
    /** Callers of this name that are not listed, because the call may mean another definition. */
    unassigned: number;
  } {
    return this.db.transaction(() => {
      const rows = this.targets(q.namespace, q.symbol, false, q.path, q.line);
      const format = this.formatter(q.namespace);
      return { target: rows.map(format), callers: this.reverse(rows, q.depth ?? 1, false, format).results,
        unassigned: this.unassigned(rows) };
    })();
  }

  impact(q: { namespace: string; target: string; path?: string; line?: number; depth?: number }): {
    target: CodeNodeRef[];
    affected: Affected[];
    /** More nodes depend on the target than this answer holds. */
    truncated: boolean;
    /** Callers of its names that are not listed, because the call may mean another definition. */
    unassigned: number;
  } {
    return this.db.transaction(() => {
      const rows = this.targets(q.namespace, q.target, true, q.path, q.line);
      const format = this.formatter(q.namespace);
      const { results: affected, truncated } = this.reverse(rows, q.depth ?? 2, true, format);
      return { target: rows.map(format), affected, truncated, unassigned: this.unassigned(rows) };
    })();
  }

  private unassigned(rows: Row[]): number {
    return this.db.prepare<[string], { n: number }>(`
      SELECT count(DISTINCT u.caller) AS n FROM json_each(?) j JOIN nodes t ON t.id = j.value
      JOIN nodes s ON s.namespace = t.namespace AND s.kind = 'symbol' AND s.path = t.path
        AND (t.kind = 'file' OR s.id = t.id) AND s.symbol_kind NOT IN ('heading', 'route', 'page')
      JOIN unassigned_calls u ON u.name = s.name
      JOIN nodes c ON c.id = u.caller AND c.namespace = s.namespace AND (c.lang = 'bash') = (s.lang = 'bash')
      WHERE NOT EXISTS (SELECT 1 FROM edges e WHERE e.src = u.caller AND e.dst = s.id AND e.kind = 'calls')
    `).get(JSON.stringify(rows.map((row) => row.id)))!.n;
  }

  private targets(ns: string, name: string, includeFile: boolean, file?: string, line?: number) {
    const rows = this.db.prepare<[object], Row>(`
      SELECT * FROM nodes WHERE namespace = @ns AND
        ((kind = 'file' AND path = @file)
          OR (kind = 'symbol' AND name = @name AND (@path IS NULL OR path = @path)))
      ORDER BY path, start_line, id
    `).all({ ns, name, file: includeFile && file === undefined ? name : null, path: file ?? null });
    if (line === undefined || !rows.length) return rows;
    return [rows.find((row) => row.start_line === line) ?? rows[0]!];
  }

  private reverse(rows: Row[], depth: number, impact: boolean, format: (row: Row) => CodeNodeRef) {
    // Expand a file to its symbols for calls, or a symbol to its file for
    // imports, without counting containment as an extra hop.
    const step = this.db.prepare<[string], Row & Route>(`
      WITH frontier AS (
        SELECT n.*, j.value ->> 'confidence' AS score
        FROM json_each(?) j JOIN nodes n ON n.id = j.value ->> 'id'
      ), targets AS (
        SELECT id, score FROM frontier WHERE kind = 'symbol'
        ${
          impact
            ? `UNION ALL
          SELECT n.id, f.score FROM frontier f JOIN nodes n
            ON n.namespace = f.namespace AND n.path = f.path
          WHERE n.kind = 'file' OR (f.kind = 'file' AND n.kind = 'symbol')`
            : ''
        }
      )
      SELECT n.*, e.kind AS via, max(t.score * e.confidence) AS confidence
      FROM targets t JOIN edges e ON e.dst = t.id JOIN nodes n ON n.id = e.src
      WHERE e.kind IN ('calls', 'requests'${impact ? ", 'imports'" : ''})
      GROUP BY n.id ORDER BY confidence DESC, n.path, n.start_line, n.id
      ${impact ? 'LIMIT 201' : ''}
    `);
    const seen = new Map(rows.map((row) => [row.id, 1]));
    const results = new Map<number, Affected>();
    let frontier = rows.map(({ id }) => ({ id, confidence: 1 }));
    let truncated = false;
    for (let hop = 1; hop <= Math.min(5, depth) && frontier.length; hop++) {
      const next = step.all(JSON.stringify(frontier));
      if (impact && next.length > 200) truncated = true;
      frontier = [];
      for (const row of next) {
        if ((seen.get(row.id) ?? 0) >= row.confidence) continue;
        if (impact && results.size >= 200 && !results.has(row.id)) {
          truncated = true;
          continue;
        }
        seen.set(row.id, row.confidence);
        // A stronger route at a later hop can also improve downstream scores.
        const minDepth = results.get(row.id)?.depth ?? hop;
        results.set(row.id, {
          node: format(row),
          depth: minDepth,
          via: row.via,
          confidence: row.confidence,
        });
        frontier.push({ id: row.id, confidence: row.confidence });
      }
    }
    return { results: [...results.values()], truncated };
  }

  outline(q: { namespace: string; path?: string }): {
    node: CodeNodeRef | null;
    children: CodeNodeRef[];
  } {
    const target =
      q.path === undefined ? undefined : path.posix.normalize(q.path).replace(/\/$/, '');
    const location = target === '.' ? '' : target;
    const row = this.db
      .prepare<[string, string, string], Row>(
        `
          SELECT * FROM nodes WHERE namespace = ? AND path = ?
            AND (kind = ? OR (kind = 'file' AND path <> ''))
        `
      )
      .get(q.namespace, location ?? '', location === undefined ? 'project' : 'module');
    if (!row) return { node: null, children: [] };
    const format = this.formatter(q.namespace);
    const prefix = row.path ? row.path + '/' : '';
    const children = this.db
      .prepare<[object], Row>(
        `
          SELECT * FROM nodes WHERE namespace = @ns AND (
            (@kind = 'project' AND kind = 'module' AND instr(path, '/') = 0) OR
            (@kind = 'file' AND kind = 'symbol' AND path = @path) OR
            (@kind = 'module' AND (parent = @id OR (
              kind = 'module' AND path <> @path AND instr(path, @prefix) = 1
              AND instr(substr(path, length(@prefix) + 1), '/') = 0
            )))
          ) ORDER BY path, start_line, id
        `
      )
      .all({ ns: q.namespace, kind: row.kind, path: row.path, id: row.id, prefix });
    return { node: format(row), children: children.map(format) };
  }

  addMemoryRefs(
    memoryId: string,
    namespace: string,
    refs: { path: string; symbol?: string }[]
  ): void {
    // An explicit ref replaces an inferred one for the same file or symbol.
    const add = this.db.prepare(`
      INSERT INTO memory_code_refs(memory_id, namespace, path, symbol, inferred) VALUES(?, ?, ?, ?, 0)
      ON CONFLICT DO UPDATE SET inferred = 0, line = NULL, line_text = NULL
    `);
    this.db.transaction(() => {
      for (const ref of refs) add.run(memoryId, namespace, ref.path, ref.symbol ?? '');
    })();
  }

  /**
   * Link memories to the files and symbols their text names (see infer.ts)
   * and return the number of refs added. `replace` first drops every inferred
   * ref of the namespace, so pass all memories in scope for a full rescan.
   */
  inferMemoryRefs(namespace: string, memories: MemoryText[], opts?: { replace?: boolean }): number {
    return inferRefs(this.db, namespace, memories, opts);
  }

  /**
   * Full rescan from the memory database, opened read-only: memories of the
   * namespace, of the root's basename and global ones, archived ones skipped.
   */
  relinkMemories(engramDbPath: string, namespace: string): { memories: number; refs: number } {
    const root = this.outline({ namespace }).node?.name ?? '';
    const memoryDb = new Database(engramDbPath, { readonly: true, fileMustExist: true });
    let rows: MemoryText[];
    try {
      rows = memoryDb
        .prepare<[string, string], MemoryText>(
          `
            SELECT id, content, namespace FROM memories
            WHERE archived_at IS NULL AND (namespace IS NULL OR namespace IN (?, ?))
          `
        )
        .all(namespace, root);
    } finally {
      memoryDb.close();
    }
    const refs = this.inferMemoryRefs(namespace, rows, { replace: true });
    const memories = this.db
      .prepare<[string], { n: number }>(
        'SELECT count(DISTINCT memory_id) AS n FROM memory_code_refs WHERE namespace = ? AND inferred = 1'
      )
      .get(namespace)!.n;
    return { memories, refs };
  }

  /** All refs in the given files, plus any individually requested symbols. */
  memoryRefsFor(
    namespace: string,
    paths: string[],
    symbols: { path: string; name: string }[] = []
  ): {
    memoryId: string;
    path: string;
    symbol?: string;
    inferred: boolean;
    line?: number;
    now?: number | null;
  }[] {
    const resolveLine = lineResolver(this.projectRoot(namespace));
    return this.db
      .prepare<
        [string, string, string],
        {
          memoryId: string;
          path: string;
          symbol: string;
          inferred: number;
          line: number | null;
          line_text: string | null;
        }
      >(
        `
          SELECT memory_id AS memoryId, path, symbol, inferred, line, line_text FROM memory_code_refs
          WHERE namespace = ? AND (path IN (SELECT value FROM json_each(?))
            OR (path, symbol) IN (SELECT value ->> 'path', value ->> 'name' FROM json_each(?)))
          ORDER BY inferred, rowid
        `
      )
      .all(namespace, JSON.stringify(paths), JSON.stringify(symbols))
      .map(({ memoryId, path, symbol, inferred, line, line_text }) => {
        const ref = { memoryId, path, ...(symbol ? { symbol } : {}), inferred: inferred === 1 };
        if (line === null) return ref;
        const { now } = resolveLine(path, line, line_text);
        return { ...ref, line, ...(now !== line ? { now } : {}) };
      });
  }

  removeMemoryRefs(memoryId: string): void {
    this.db.prepare('DELETE FROM memory_code_refs WHERE memory_id = ?').run(memoryId);
  }

  logUsage(e: {
    namespace: string;
    op: CodeMapOp;
    query: string;
    hit: boolean;
    resultCount: number;
    latencyMs: number;
    client?: string;
  }): void {
    this.db
      .prepare(
        `
          INSERT INTO usage_log(namespace, op, query, hit, result_count, latency_ms, client)
          VALUES(?, ?, ?, ?, ?, ?, ?)
        `
      )
      .run(e.namespace, e.op, e.query, Number(e.hit), e.resultCount, e.latencyMs, e.client ?? null);
  }

  usageStats(
    namespace?: string
  ): { op: CodeMapOp; calls: number; hits: number; avgLatencyMs: number }[] {
    return this.db
      .prepare<
        [string | null, string | null],
        {
          op: CodeMapOp;
          calls: number;
          hits: number;
          avgLatencyMs: number;
        }
      >(
        `
          SELECT op, count(*) AS calls, sum(hit) AS hits, avg(latency_ms) AS avgLatencyMs
          FROM usage_log WHERE ? IS NULL OR namespace = ? GROUP BY op ORDER BY op
        `
      )
      .all(namespace ?? null, namespace ?? null);
  }
}
