import type { Database } from 'better-sqlite3';

export const schema = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS nodes (
    id INTEGER PRIMARY KEY,
    namespace TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    parent INTEGER REFERENCES nodes ON DELETE CASCADE,
    root TEXT,
    content_hash TEXT,
    lang TEXT,
    symbol_kind TEXT,
    start_line INTEGER,
    end_line INTEGER,
    is_default INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS locations ON nodes(namespace, kind, path) WHERE kind <> 'symbol';
  CREATE INDEX IF NOT EXISTS symbols ON nodes(namespace, kind, name, path);
  CREATE INDEX IF NOT EXISTS by_path ON nodes(namespace, path, kind);
  CREATE INDEX IF NOT EXISTS children ON nodes(parent);

  CREATE TABLE IF NOT EXISTS code_descriptions (
    namespace TEXT NOT NULL, path TEXT NOT NULL, description TEXT NOT NULL, doc TEXT NOT NULL,
    PRIMARY KEY(namespace, path)
  );

  CREATE TABLE IF NOT EXISTS edges (
    src INTEGER NOT NULL REFERENCES nodes ON DELETE CASCADE,
    dst INTEGER NOT NULL REFERENCES nodes ON DELETE CASCADE,
    kind TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 1,
    PRIMARY KEY(src, dst, kind)
  );
  CREATE INDEX IF NOT EXISTS incoming ON edges(dst, kind, src);
  CREATE TRIGGER IF NOT EXISTS containment AFTER INSERT ON nodes WHEN new.parent IS NOT NULL
  BEGIN
    INSERT INTO edges(src, dst, kind) VALUES(new.parent, new.id, 'contains');
  END;

  -- Keep the parser's observations separate from links that can change when
  -- a different file is added, edited or removed.
  CREATE TABLE IF NOT EXISTS sources (
    file_id INTEGER NOT NULL REFERENCES nodes ON DELETE CASCADE,
    candidates TEXT NOT NULL,
    bindings TEXT NOT NULL,
    target INTEGER REFERENCES nodes ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS source_file ON sources(file_id);
  CREATE INDEX IF NOT EXISTS source_target ON sources(target);
  CREATE TABLE IF NOT EXISTS calls (
    file_id INTEGER NOT NULL REFERENCES nodes ON DELETE CASCADE,
    caller INTEGER NOT NULL REFERENCES nodes ON DELETE CASCADE,
    name TEXT NOT NULL,
    receiver TEXT NOT NULL,
    PRIMARY KEY(file_id, caller, name, receiver)
  );
  CREATE INDEX IF NOT EXISTS by_caller ON calls(caller);

  CREATE TABLE IF NOT EXISTS memory_code_refs (
    memory_id TEXT NOT NULL, namespace TEXT NOT NULL, path TEXT NOT NULL, symbol TEXT NOT NULL,
    inferred INTEGER NOT NULL DEFAULT 0,
    line INTEGER, line_text TEXT,
    PRIMARY KEY(memory_id, namespace, path, symbol)
  );
  CREATE INDEX IF NOT EXISTS refs_namespace ON memory_code_refs(namespace, path);
  CREATE TABLE IF NOT EXISTS usage_log (
    namespace TEXT NOT NULL, op TEXT NOT NULL, query TEXT NOT NULL,
    hit INTEGER NOT NULL, result_count INTEGER NOT NULL, latency_ms REAL NOT NULL,
    client TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`;

// Re-link the namespace in SQL. Even files with no direct import can gain or
// lose a candidate when the number of definitions of a name changes.
export function resolveEdges(db: Database, namespace: string) {
  db.prepare(
    `
      DELETE FROM edges WHERE kind <> 'contains' AND src IN
        (SELECT id FROM nodes WHERE namespace = ?)
    `
  ).run(namespace);

  db.prepare(
    `
      UPDATE sources SET target = (
        SELECT f.id FROM json_each(sources.candidates) candidate
        CROSS JOIN nodes f ON f.path = candidate.value AND f.namespace = @ns AND f.kind = 'file'
        ORDER BY candidate.key LIMIT 1
      ) WHERE file_id IN (SELECT id FROM nodes WHERE namespace = @ns AND kind = 'file')
    `
  ).run({ ns: namespace });

  db.prepare(
    `
      INSERT OR IGNORE INTO edges(src, dst, kind)
      SELECT s.file_id, s.target, 'imports' FROM sources s
      JOIN nodes f ON f.id = s.file_id WHERE f.namespace = ? AND s.target IS NOT NULL
    `
  ).run(namespace);

  // Prefer same-file definitions (.9), then resolved bindings (.8). Otherwise
  // use a unique project name (.5), 2–3 candidates (.3 each), or omit the call.
  // Shell commands only match local or uniquely named Bash functions.
  db.prepare(
    `
      WITH sites AS MATERIALIZED (
        SELECT c.rowid AS site, c.*, f.path, f.lang FROM calls c JOIN nodes f ON f.id = c.file_id
        WHERE f.namespace = @ns
      ), bindings AS MATERIALIZED (
        SELECT s.file_id, f.path, b.value ->> 'local' AS local, b.value ->> 'imported' AS imported
        FROM sources s JOIN nodes f ON s.target = f.id, json_each(s.bindings) b
        WHERE f.namespace = @ns
      ), candidates AS (
        SELECT c.site, c.caller, c.lang, n.id, CASE WHEN n.path = c.path THEN 0.9 ELSE 0.5 END AS score
        FROM sites c JOIN nodes n ON n.namespace = @ns AND n.kind = 'symbol' AND n.name = c.name
          AND n.symbol_kind <> 'heading' AND (c.lang = 'bash') = (n.lang = 'bash')
        UNION ALL
        SELECT c.site, c.caller, c.lang, n.id, 0.8
        FROM sites c JOIN bindings b ON b.file_id = c.file_id
          AND b.local = CASE WHEN c.receiver = '' THEN c.name ELSE c.receiver END
        JOIN nodes n ON n.namespace = @ns AND n.path = b.path AND n.kind = 'symbol'
          AND n.symbol_kind <> 'heading'
          AND CASE WHEN c.receiver <> '' OR b.imported = '*' THEN n.name = c.name
                   WHEN b.imported = 'default' THEN n.is_default
                   ELSE n.name = b.imported END
      ), ranked AS (
        SELECT *, max(score) OVER (PARTITION BY site) AS best,
          count(*) OVER (PARTITION BY site) AS total FROM candidates
      )
      INSERT INTO edges(src, dst, kind, confidence)
      SELECT caller, id, 'calls', max(CASE WHEN best = 0.5 AND total > 1 THEN 0.3 ELSE best END)
      FROM ranked WHERE score = best
        AND (best > 0.5 OR total = 1 OR (lang <> 'bash' AND total <= 3))
      GROUP BY caller, id
    `
  ).run({ ns: namespace });
}
