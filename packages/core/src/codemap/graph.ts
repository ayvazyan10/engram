import type { Database } from 'better-sqlite3';

export const schema = `
  CREATE TABLE IF NOT EXISTS code_map_declined (namespace TEXT PRIMARY KEY NOT NULL);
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
  -- Calls that fit too many definitions of their name, or a nearer one without being certain.
  CREATE TABLE IF NOT EXISTS unassigned_calls (
    caller INTEGER NOT NULL REFERENCES nodes ON DELETE CASCADE,
    name TEXT NOT NULL,
    PRIMARY KEY(caller, name)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS requests (
    caller INTEGER NOT NULL REFERENCES nodes ON DELETE CASCADE,
    url TEXT NOT NULL,
    method TEXT
  );
  CREATE INDEX IF NOT EXISTS request_caller ON requests(caller);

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

// `import logging` means Python's own module, not some logging.py of the project.
const pythonModules = new Set((
  'abc aifc antigravity argparse array ast asyncio atexit audioop base64 bdb binascii bisect ' +
  'builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys ' +
  'compileall concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses ' +
  'dataclasses datetime dbm decimal difflib dis doctest email encodings ensurepip enum errno ' +
  'faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt ' +
  'getpass gettext glob graphlib grp gzip hashlib heapq hmac html http idlelib imaplib imghdr ' +
  'importlib inspect io ipaddress itertools json keyword lib2to3 linecache locale logging lzma ' +
  'mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis ' +
  'nntplib nt ntpath nturl2path numbers opcode operator optparse os ossaudiodev pathlib pdb pickle ' +
  'pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd ' +
  'py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re readline reprlib resource ' +
  'rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtplib sndhdr ' +
  'socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string ' +
  'stringprep struct subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib ' +
  'tempfile termios textwrap this threading time timeit tkinter token tokenize tomllib trace ' +
  'traceback tracemalloc tty turtle turtledemo types typing unicodedata unittest urllib uu uuid ' +
  'venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile ' +
  'zipimport zlib zoneinfo'
).split(' '));

/**
 * Python resolves an absolute import from any folder on its path, such as the
 * script's own or src/. Take the nearest one above the importing file, else the
 * only one that holds the module. Folders that are packages are never on the path.
 * Returns every module path some folder could provide.
 */
function linkPythonModules(db: Database, namespace: string, listed: string[]): Set<string> {
  const files = new Set(listed);
  const known = new Set(listed);
  const folders = new Map<string, string[]>();
  for (const file of listed) {
    if (!file.endsWith('.py')) continue;
    const parts = file.split('/');
    for (let i = 0; i < parts.length; i++) {
      const name = parts.slice(i).join('/');
      const folder = parts.slice(0, i).map((part) => part + '/').join('');
      known.add(name);
      if (i < parts.length - 1) known.add(parts.slice(i, -1).join('/') + '/__init__.py');
      if (folder && files.has(folder + '__init__.py')) continue;
      const found = folders.get(name);
      if (found) found.push(folder);
      else folders.set(name, [folder]);
    }
  }

  const imports = db.prepare<[string], { id: number; path: string; candidates: string }>(`
    SELECT s.rowid AS id, f.path, s.candidates FROM sources s JOIN nodes f ON f.id = s.file_id
    WHERE f.namespace = ? AND f.lang = 'python' AND s.bindings ->> '$[0].aliasOnly'
  `).all(namespace);
  const link = db.prepare(`
    UPDATE sources SET target = (SELECT id FROM nodes WHERE namespace = ? AND kind = 'file' AND path = ?) WHERE rowid = ?
  `);
  for (const { id, path, candidates } of imports) {
    const names = JSON.parse(candidates) as string[];
    if (pythonModules.has(names[0]!.split('/')[0]!.replace(/\.py$/, ''))) continue;
    const matches = names.flatMap((name) => (folders.get(name) ?? []).map((folder) => ({ folder, file: folder + name })))
      .filter(({ file }) => file !== path)
      .filter(({ folder }, i, all) => all.findIndex((other) => other.folder === folder) === i);
    const above = matches.filter(({ folder }) => path.startsWith(folder)).sort((a, b) => b.folder.length - a.folder.length)[0];
    const match = above ?? (matches.length === 1 ? matches[0] : undefined);
    if (match) link.run(namespace, match.file, id);
  }
  return known;
}

// Re-link the namespace in SQL. Even files with no direct import can gain or
// lose a candidate when the number of definitions of a name changes.
export function resolveEdges(db: Database, namespace: string, listed: string[]) {
  db.prepare(
    `
      DELETE FROM edges WHERE kind IN ('imports', 'calls') AND src IN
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

  const known = linkPythonModules(db, namespace, listed);

  db.prepare(
    `
      INSERT OR IGNORE INTO edges(src, dst, kind)
      SELECT s.file_id, s.target, 'imports' FROM sources s
      JOIN nodes f ON f.id = s.file_id WHERE f.namespace = ? AND s.target IS NOT NULL
    `
  ).run(namespace);

  // Prefer same-file definitions (.9), then resolved bindings (.8). Otherwise
  // use a unique project name (.5), 2–3 candidates (.3 each), or only note the call.
  // What is called on an imported name is never defined in the same file. On any other
  // object but `this` it may be: link it, and note it if other files define the name too.
  // Shell commands only match local or uniquely named Bash functions.
  db.prepare('DELETE FROM unassigned_calls WHERE caller IN (SELECT id FROM nodes WHERE namespace = ?)').run(namespace);
  db.prepare(
    `
      CREATE TEMP TABLE linked AS
      WITH external AS MATERIALIZED (
        SELECT s.file_id, b.value ->> 'local' AS local
        FROM sources s JOIN nodes f ON f.id = s.file_id, json_each(s.bindings) b
        WHERE f.namespace = @ns AND s.target IS NULL AND b.value ->> 'aliasOnly'
          AND NOT EXISTS (
            SELECT 1 FROM json_each(s.candidates) WHERE value IN (SELECT value FROM json_each(@listed))
          )
      ), imported AS MATERIALIZED (
        SELECT s.file_id, b.value ->> 'local' AS local
        FROM sources s JOIN nodes f ON f.id = s.file_id, json_each(s.bindings) b WHERE f.namespace = @ns
      ), sites AS MATERIALIZED (
        SELECT c.rowid AS site, c.*, f.path, f.lang, (c.file_id, c.receiver) IN (SELECT file_id, local FROM imported) AS on_import
        FROM calls c JOIN nodes f ON f.id = c.file_id
        LEFT JOIN external x ON x.file_id = c.file_id
          AND x.local = CASE WHEN c.receiver = '' THEN c.name ELSE c.receiver END
        WHERE f.namespace = @ns AND x.file_id IS NULL
      ), bindings AS MATERIALIZED (
        SELECT s.file_id, f.path, b.value ->> 'local' AS local, b.value ->> 'imported' AS imported
        FROM sources s JOIN nodes f ON s.target = f.id, json_each(s.bindings) b
        WHERE f.namespace = @ns
      ), candidates AS (
        SELECT c.site, c.caller, c.lang, c.receiver, n.id, CASE WHEN n.path = c.path THEN 0.9 ELSE 0.5 END AS score
        FROM sites c JOIN nodes n ON n.namespace = @ns AND n.kind = 'symbol' AND n.name = c.name
          AND n.symbol_kind NOT IN ('heading', 'route', 'page') AND (c.lang = 'bash') = (n.lang = 'bash')
          AND NOT (c.on_import AND n.path = c.path)
        UNION ALL
        SELECT c.site, c.caller, c.lang, c.receiver, n.id, 0.8
        FROM sites c JOIN bindings b ON b.file_id = c.file_id
          AND b.local = CASE WHEN c.receiver = '' THEN c.name ELSE c.receiver END
        JOIN nodes n ON n.namespace = @ns AND n.path = b.path AND n.kind = 'symbol'
          AND n.symbol_kind NOT IN ('heading', 'route', 'page')
          AND CASE WHEN c.receiver <> '' OR b.imported = '*' THEN n.name = c.name
                   WHEN b.imported = 'default' THEN n.is_default
                   ELSE n.name = b.imported END
      ), ranked AS (
        SELECT *, max(score) OVER (PARTITION BY site) AS best, min(score) OVER (PARTITION BY site) AS worst,
          count(*) OVER (PARTITION BY site) AS total,
          row_number() OVER (PARTITION BY site) AS place FROM candidates
      ), judged AS (
        SELECT *, best > 0.5 OR total = 1 OR (lang <> 'bash' AND total <= 3) AS assigned FROM ranked
      )
      SELECT caller, id, assigned, best = 0.9 AND worst < best AND receiver NOT IN ('', 'this', 'self', 'cls') AS unsure,
        CASE WHEN best = 0.5 AND total > 1 THEN 0.3 ELSE best END AS confidence
      FROM judged WHERE CASE WHEN assigned THEN score = best ELSE place = 1 END
    `
  ).run({ ns: namespace, listed: JSON.stringify([...known]) });
  db.exec(`
    INSERT INTO edges(src, dst, kind, confidence)
    SELECT caller, id, 'calls', max(confidence) FROM linked WHERE assigned GROUP BY caller, id;
    INSERT OR IGNORE INTO unassigned_calls(caller, name)
    SELECT caller, n.name FROM linked l JOIN nodes n ON n.id = l.id WHERE NOT assigned OR unsure;
    DROP TABLE linked;
  `);
}

// Compare matches left to right, lowest first. An exact path sorts before
// the same path with an empty optional catch-all.
function matchRank(pattern: string[], path: string[]) {
  let rank = '';
  for (const [i, part] of pattern.entries()) {
    if (part.startsWith('[[...')) return rank + '3';
    if (!path[i]) return;
    if (part.startsWith('[...')) return rank + '2';
    if (part.startsWith('[')) rank += '1';
    else if (part === path[i]) rank += '0';
    else return;
  }
  return path.length === pattern.length ? rank : undefined;
}

export function resolveRequests(db: Database, namespace: string) {
  db.prepare(`DELETE FROM edges WHERE kind = 'requests' AND src IN
    (SELECT id FROM nodes WHERE namespace = ?)`).run(namespace);

  type Handler = { id: number; method: string };
  const routes = new Map<string, Handler[]>();
  const symbols = db.prepare<[string], { id: number; name: string }>(
    "SELECT id, name FROM nodes WHERE namespace = ? AND kind = 'symbol' AND symbol_kind = 'route'"
  );
  for (const { id, name } of symbols.iterate(namespace)) {
    const space = name.indexOf(' ');
    const url = name.slice(space + 1);
    const handlers = routes.get(url) ?? [];
    handlers.push({ id, method: name.slice(0, space) });
    routes.set(url, handlers);
  }
  const patterns = Array.from(routes, ([url, handlers]) => ({ parts: url.slice(1).split('/'), handlers }));
  const requests = db.prepare<[string], { caller: number; url: string; method: string | null }>(`
    SELECT r.* FROM requests r JOIN nodes n ON n.id = r.caller WHERE n.namespace = ?
  `);
  const link = db.prepare(`
    INSERT INTO edges(src, dst, kind, confidence) VALUES (?, ?, 'requests', ?)
    ON CONFLICT DO UPDATE SET confidence = max(confidence, excluded.confidence)
  `);
  for (const { caller, url, method } of requests.all(namespace)) {
    const path = url.slice(1).replace(/\/$/, '').split('/');
    let best: string | undefined;
    let matched: Handler[] = [];
    // Pick the path before checking the verb. A missing verb cannot fall
    // through to a less specific route.
    for (const { parts, handlers } of patterns) {
      const rank = matchRank(parts, path);
      if (rank !== undefined && (best === undefined || rank < best)) {
        best = rank;
        matched = handlers;
      }
    }
    for (const handler of matched) {
      if (method === null || handler.method === 'ANY' || handler.method === method) {
        link.run(caller, handler.id, method === null ? 0.6 : 0.9);
      }
    }
  }
}
