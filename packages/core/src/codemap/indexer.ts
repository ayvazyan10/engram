import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path, { posix } from 'node:path';
import type { Database } from 'better-sqlite3';
import { resolveEdges, resolveRequests } from './graph.js';
import { getParser, languages, type Lang } from './parser.js';
import type { IndexReport } from './types.js';

const extensions = new Map<string, Lang>(Object.entries(languages));
const jsExtensions = Object.keys(languages).filter((ext) => /\.[cm]?[jt]sx?$/.test(ext));
const ignored = new Set(['node_modules', 'dist', 'build']);
const docName = /(?:^|\/)(?:AGENTS|README|CLAUDE)\.md$/i;

function walk(root: string, dir = ''): string[] {
  const paths: string[] = [];
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ignored.has(entry.name)) continue;
    const file = posix.join(dir, entry.name);
    if (entry.isDirectory()) paths.push(...walk(root, file));
    else if (entry.isFile() && (extensions.has(posix.extname(file)) || docName.test(file))) {
      paths.push(file);
    }
  }
  return paths;
}

function listFiles(root: string) {
  const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (git.status === 0) return git.stdout.split('\0');
  if (git.error && (git.error as NodeJS.ErrnoException).code !== 'ENOENT') throw git.error;
  return walk(root);
}

function relative(root: string, file: string) {
  const rel = path.relative(root, path.resolve(root, file));
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return '';
  return rel.split(path.sep).join('/');
}

function readBytes(root: string, file: string, maxSize = Infinity) {
  const full = path.join(root, file);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > maxSize || !relative(root, realpathSync(full))) return;
  return readFileSync(full);
}

export function readSource(root: string, file: string) {
  const bytes = readBytes(root, file, 1024 * 1024);
  if (!bytes) return;
  // Invalidate pre-request JS/TS entries once, including unchanged callers.
  const hash = createHash('sha256');
  if (jsExtensions.includes(posix.extname(file))) hash.update('next-routes-v1\0');
  return { hash: hash.update(bytes).digest('hex'), bytes };
}

const docEntry = /^(\s*)(?:(?:[-*]|\d+\.)\s+)?(?:\*\*|__)?`([^`]+)`(?:\*\*|__)?\s*[-—–:]\s*(.*)$/;

function plainDescription(text: string) {
  const description = text
    .replace(/\[`[^`]+\.md`\]\([^)]+\)\s*$/i, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`/g, '')
    .replace(/(?<!\w)(\*\*|__|\*|_|~~)(\S.*?)(?<!\s)\1(?!\w)/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (description.length <= 200) return description;
  const space = description.lastIndexOf(' ', 199);
  return description.slice(0, space > 0 ? space : 199) + '…';
}

function replaceDescriptions(db: Database, ns: string, root: string, docs: string[]) {
  const indexed = db.prepare(
    "SELECT 1 FROM nodes WHERE namespace = ? AND path = ? AND kind IN ('file', 'module')"
  );
  const best = new Map<string, { doc: string; depth: number; local: boolean; description: string }>();
  for (const doc of docs.sort()) {
    const source = readBytes(root, doc);
    if (!source) continue;
    const lines = source.toString('utf8').split(/\r?\n/);
    const dir = posix.dirname(doc);
    const depth = doc.split('/').length - 1;
    for (let i = 0; i < lines.length; i++) {
      const match = docEntry.exec(lines[i]!);
      if (!match || posix.isAbsolute(match[2]!)) continue;
      let text = match[3]!;
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (
          next.search(/\S/) <= match[1]!.length ||
          /^\s*(?:[-*]|\d+\.)\s+/.test(next) ||
          docEntry.test(next)
        ) {
          break;
        }
        text += ' ' + next;
        i++;
      }
      const description = plainDescription(text);
      if (!description) continue;
      for (const base of [dir, '.']) {
        const normalized = posix.join(base, match[2]!).replace(/\/$/, '');
        const target = normalized === '.' ? '' : normalized;
        if (!indexed.get(ns, target)) continue;
        // At equal depth prefer a doc whose folder contains the target, then the first entry.
        const local = target === dir || target.startsWith(dir + '/');
        const old = best.get(target);
        if (!old || depth > old.depth || (depth === old.depth && local && !old.local)) {
          best.set(target, { doc, depth, local, description });
        }
        break;
      }
    }
  }
  db.prepare('DELETE FROM code_descriptions WHERE namespace = ?').run(ns);
  const insert = db.prepare(
    'INSERT INTO code_descriptions(namespace, path, description, doc) VALUES(?, ?, ?, ?)'
  );
  for (const [target, { description, doc }] of best) insert.run(ns, target, description, doc);
}

const remap: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

function importPaths(file: string, specifier: string, lang: Lang) {
  const dir = posix.dirname(file);
  if (lang === 'bash' || lang === 'markdown') return [posix.join(dir, specifier)];
  if (lang === 'python') {
    const dots = specifier.match(/^\.*/)?.[0].length ?? 0;
    const base = posix.join(
      dots ? dir : '',
      '../'.repeat(Math.max(0, dots - 1)),
      specifier.slice(dots).replaceAll('.', '/')
    );
    return [base + '.py', posix.join(base, '__init__.py')];
  }
  if (!/^\.{1,2}(\/|$)/.test(specifier)) return [];
  const base = posix.join(dir, specifier);
  const ext = posix.extname(base);
  const mapped = (remap[ext] ?? []).map((suffix) => base.slice(0, -ext.length) + suffix);
  const paths = [base, ...mapped];
  if (!extensions.has(ext)) {
    for (const suffix of jsExtensions) paths.push(base + suffix);
    for (const suffix of jsExtensions) paths.push(posix.join(base, 'index' + suffix));
  }
  return paths;
}

type Options = { namespace: string; root: string; files?: string[] };

export async function indexFiles(db: Database, opts: Options): Promise<IndexReport> {
  const start = performance.now();
  const { namespace: ns, files } = opts;
  const root = realpathSync(opts.root);
  const parse = await getParser();
  const listed = listFiles(root);
  const paths = new Set(
    (files ?? listed)
      .map((file) => relative(opts.root, file))
      .filter((file) => extensions.has(posix.extname(file)))
  );

  const location = db.prepare<[string, string, string], { id: number; content_hash: string }>(
    'SELECT id, content_hash FROM nodes WHERE namespace = ? AND kind = ? AND path = ?'
  );
  const addNode = db.prepare(`
    INSERT INTO nodes(namespace, kind, name, path, parent, lang, content_hash)
    VALUES(?, ?, ?, ?, ?, ?, ?)
  `);
  const addSymbol = db.prepare(`
    INSERT INTO nodes(namespace, kind, name, path, parent, lang, symbol_kind, start_line, end_line, is_default)
    VALUES(?, 'symbol', ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const addSource = db.prepare(
    'INSERT INTO sources(file_id, candidates, bindings) VALUES(?, ?, ?)'
  );
  const addCall = db.prepare('INSERT OR IGNORE INTO calls VALUES(?, ?, ?, ?)');
  const addRequest = db.prepare('INSERT INTO requests(caller, url, method) VALUES(?, ?, ?)');
  const remove = db.prepare('DELETE FROM nodes WHERE id = ?');

  function moduleId(file: string, project: number) {
    let id = project;
    let current = '';
    for (const part of ['.', ...file.split('/').slice(0, -1)]) {
      if (part !== '.') current = posix.join(current, part);
      id =
        location.get(ns, 'module', current)?.id ??
        Number(addNode.run(ns, 'module', part, current, project, null, null).lastInsertRowid);
    }
    return id;
  }

  function insertFile(file: string, lang: Lang, hash: string, bytes: Buffer, project: number) {
    const { symbols, calls, sources, requests } = parse(lang, bytes.toString('utf8'), file);
    const parent = moduleId(file, project);
    const id = addNode.run(
      ns,
      'file',
      posix.basename(file),
      file,
      parent,
      lang,
      hash
    ).lastInsertRowid;
    const ids: (number | bigint)[] = [];
    for (const sym of symbols) {
      const owner = sym.parent === undefined ? id : ids[sym.parent];
      ids.push(
        addSymbol.run(
          ns,
          sym.name,
          file,
          owner,
          lang,
          sym.kind,
          sym.startLine,
          sym.endLine,
          Number(sym.isDefault)
        ).lastInsertRowid
      );
    }
    for (const { caller, name, receiver } of calls) {
      addCall.run(id, caller === undefined ? id : ids[caller], name, receiver);
    }
    for (const { caller, url, method } of requests) {
      addRequest.run(caller === undefined ? id : ids[caller], url, method ?? null);
    }
    for (const { specifier, bindings } of sources) {
      const candidates = importPaths(file, specifier, lang);
      if (candidates.length)
        addSource.run(id, JSON.stringify(candidates), JSON.stringify(bindings));
    }
  }

  return db
    .transaction(() => {
      let filesParsed = 0;
      let filesRemoved = 0;
      const project =
        location.get(ns, 'project', '')?.id ??
        Number(
          addNode.run(ns, 'project', path.basename(root), '', null, null, null).lastInsertRowid
        );
      db.prepare('UPDATE nodes SET root = ?, name = ? WHERE id = ?').run(
        root,
        path.basename(root),
        project
      );

      if (!files) {
        const previous = db
          .prepare<
            [string],
            { id: number; path: string }
          >("SELECT id, path FROM nodes WHERE namespace = ? AND kind = 'file'")
          .all(ns);
        for (const row of previous) {
          if (!paths.has(row.path)) filesRemoved += remove.run(row.id).changes;
        }
      }
      for (const file of paths) {
        const old = location.get(ns, 'file', file);
        const source = readSource(root, file);
        if (old && old.content_hash === source?.hash) continue;
        if (old) remove.run(old.id);
        if (!source) {
          if (old) filesRemoved++;
          continue;
        }
        insertFile(file, extensions.get(posix.extname(file))!, source.hash, source.bytes, project);
        filesParsed++;
      }

      if (filesParsed || filesRemoved) {
        db.prepare(
          `
            DELETE FROM nodes AS m WHERE m.namespace = @ns AND m.kind = 'module'
              AND NOT EXISTS (
                SELECT 1 FROM nodes f WHERE f.namespace = @ns AND f.kind = 'file'
                AND (m.path = '' OR instr(f.path, m.path || '/') = 1)
              )
          `
        ).run({ ns });
        resolveEdges(db, ns);
      }
      resolveRequests(db, ns);
      replaceDescriptions(db, ns, root, listed.filter((file) => docName.test(file)));
      const counts = db
        .prepare<[string, string], { nodes: number; edges: number }>(
          `
            SELECT (SELECT count(*) FROM nodes WHERE namespace = ?) nodes,
              (SELECT count(*) FROM edges e JOIN nodes n ON e.src = n.id WHERE n.namespace = ?) edges
          `
        )
        .get(ns, ns)!;
      return {
        filesSeen: paths.size,
        filesParsed,
        filesRemoved,
        ...counts,
        ms: Math.round(performance.now() - start),
      };
    })
    .immediate();
}
