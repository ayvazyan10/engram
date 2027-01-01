import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path, { posix } from 'node:path';
import type { Database } from 'better-sqlite3';
import { resolveEdges, resolveRequests } from './graph.js';
import { getParser, languages, type Lang } from './parser.js';
import type { IndexReport } from './types.js';

// Bump when stored parser observations or resolution rules change.
const INDEX_FORMAT = 4;
const extensions = new Map<string, Lang>(Object.entries(languages));
const jsExtensions = Object.keys(languages).filter((ext) => /\.[cm]?[jt]sx?$/.test(ext));
const ignored = new Set(['node_modules', 'dist', 'build']);
const docName = /(?:^|\/)(?:AGENTS|README|CLAUDE)\.md$/i;

const configName = /^(?:[tj]sconfig|package)\.json$/;

function walk(root: string, dir = ''): string[] {
  const paths: string[] = [];
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ignored.has(entry.name)) continue;
    const file = posix.join(dir, entry.name);
    if (entry.isDirectory()) paths.push(...walk(root, file));
    else if (entry.isFile() && (extensions.has(posix.extname(file)) || docName.test(file) || configName.test(posix.basename(file)))) {
      paths.push(file);
    }
  }
  return paths;
}

function listFiles(root: string) {
  const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined },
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

function readBytes(root: string, file: string) {
  const full = path.join(root, file);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 1024 * 1024 || !relative(root, realpathSync(full))) return;
  return readFileSync(full);
}

export function readSource(root: string, file: string) {
  const bytes = readBytes(root, file);
  if (!bytes) return;
  return { hash: createHash('sha256').update(bytes).digest('hex'), bytes };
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
      if (lines[i]!.length > 2000) continue;
      const match = docEntry.exec(lines[i]!);
      if (!match || posix.isAbsolute(match[2]!)) continue;
      let text = match[3]!;
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (
          next.length > 2000 ||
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

type Aliases = { dir: string; prefix: string; suffix: string; targets: string[] }[];

/** `compilerOptions.paths` of every tsconfig/jsconfig, nearest folder and longest prefix first, then every `baseUrl`. */
function readAliases(root: string, listed: string[]): Aliases {
  const aliases: Aliases = [];
  const bases: Aliases = [];
  for (const file of listed) {
    if (!configName.test(posix.basename(file)) || posix.basename(file) === 'package.json') continue;
    const text = readBytes(root, file)?.toString('utf8') ?? '';
    // Comments and trailing commas are legal here; "@/*" inside a string is not a comment.
    const json = text
      .replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[\s\S]*?\*\//g, '$1')
      .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, '$1');
    try {
      const { baseUrl, paths = {} } = JSON.parse(json).compilerOptions ?? {};
      const dir = posix.dirname(file);
      const scope = dir === '.' ? '' : dir + '/';
      for (const [pattern, targets] of Object.entries(paths as Record<string, string[]>)) {
        const [prefix, suffix] = pattern.split('*');
        aliases.push({
          dir: scope,
          prefix: prefix!,
          suffix: suffix ?? '\0', // no star: the whole specifier must match
          targets: targets.map((target) => posix.join(dir, baseUrl ?? '.', target)),
        });
      }
      if (typeof baseUrl === 'string') {
        bases.push({ dir: scope, prefix: '', suffix: '', targets: [posix.join(dir, baseUrl, '*')] });
      }
    } catch {
      // A config we cannot read only costs its aliases.
    }
  }
  aliases.sort((a, b) => b.dir.length - a.dir.length || b.prefix.length - a.prefix.length);
  // A base URL matches every name, so it must not hide an alias of a config further up.
  return [...aliases, ...bases.sort((a, b) => b.dir.length - a.dir.length)];
}

/** Repo paths an alias such as `@/lib/a` stands for in this file, without an extension. */
function aliasPaths(file: string, specifier: string, aliases: Aliases) {
  for (const { dir, prefix, suffix, targets } of aliases) {
    if (!file.startsWith(dir)) continue;
    if (suffix === '\0') {
      if (specifier === prefix) return targets;
    } else if (specifier.startsWith(prefix) && specifier.endsWith(suffix)
      && specifier.length >= prefix.length + suffix.length) {
      const rest = specifier.slice(prefix.length, specifier.length - suffix.length);
      return targets.map((target) => posix.normalize(target.replace('*', () => rest)));
    }
  }
  return [];
}

function importPaths(file: string, specifier: string, lang: Lang, aliases: Aliases) {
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
  const bases = /^\.{1,2}(\/|$)/.test(specifier)
    ? [posix.join(dir, specifier)] : aliasPaths(file, specifier, aliases);
  return bases.flatMap((base) => {
    const ext = posix.extname(base);
    const mapped = (remap[ext] ?? []).map((suffix) => base.slice(0, -ext.length) + suffix);
    const paths = [base, ...mapped];
    if (!extensions.has(ext)) {
      for (const suffix of jsExtensions) paths.push(base + suffix);
      for (const suffix of jsExtensions) paths.push(posix.join(base, 'index' + suffix));
    }
    return paths;
  });
}

type Options = { namespace: string; root: string; files?: string[] };

export async function indexFiles(db: Database, opts: Options): Promise<IndexReport> {
  const start = performance.now();
  const { namespace: ns } = opts;
  const root = realpathSync(opts.root);
  const parse = await getParser();
  const listed = listFiles(root).sort();
  const aliases = readAliases(root, listed);
  // Packages of this repository import each other by name; those names stay searchable.
  const packages: string[] = [];
  for (const file of listed) {
    if (posix.basename(file) !== 'package.json') continue;
    const content = readBytes(root, file);
    if (!content) continue;
    try {
      const name = JSON.parse(content.toString('utf8'))?.name;
      if (typeof name === 'string' && name) packages.push(name);
    } catch {
      // Invalid manifests contribute no workspace name.
    }
  }
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([INDEX_FORMAT, aliases, packages.sort(), root])).digest('hex');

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
    // A name imported from an outside package never means a symbol of this project.
    const external = new Set<string>();
    for (const { specifier, bindings } of sources) {
      const candidates = importPaths(file, specifier, lang, aliases);
      // `from shop import config` can name the module shop/config.py.
      const imported = lang === 'python' ? bindings[0]?.imported : undefined;
      if (imported && imported !== '*') candidates.unshift(...importPaths(file, `${specifier}.${imported}`, lang, aliases));
      const bare = lang === 'python' ? !specifier.startsWith('.')
        : (lang === 'typescript' || lang === 'javascript' || lang === 'tsx')
          && !/^\.{1,2}(\/|$)/.test(specifier)
          && !packages.some((name) => specifier === name || specifier.startsWith(name + '/'));
      if (candidates.length) {
        // Recheck alias-only bindings at link time: their target can appear or disappear.
        const names = bare ? bindings.map((b) => ({ ...b, aliasOnly: true })) : bindings;
        addSource.run(id, JSON.stringify(candidates), JSON.stringify(names));
      } else if (bare) {
        for (const { local } of bindings) external.add(local);
      }
    }
    for (const { caller, name, receiver } of calls) {
      if (external.has(receiver || name)) continue;
      addCall.run(id, caller === undefined ? id : ids[caller], name, receiver);
    }
    for (const { caller, url, method } of requests) {
      addRequest.run(caller === undefined ? id : ids[caller], url, method ?? null);
    }
  }

  return db
    .transaction(() => {
      let filesParsed = 0;
      let filesRemoved = 0;
      const previousProject = location.get(ns, 'project', '');
      const rebuild = previousProject?.content_hash !== fingerprint;
      const files = rebuild ? undefined : opts.files;
      const paths = new Set(
        (files ?? listed)
          .map((file) => relative(opts.root, file))
          .filter((file) => extensions.has(posix.extname(file)))
      );
      const project = previousProject?.id ??
        Number(addNode.run(ns, 'project', path.basename(root), '', null, null, null).lastInsertRowid);
      db.prepare('UPDATE nodes SET root = ?, name = ?, content_hash = ? WHERE id = ?')
        .run(root, path.basename(root), fingerprint, project);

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
        if (!rebuild && old && old.content_hash === source?.hash) continue;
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
        resolveEdges(db, ns, listed);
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
