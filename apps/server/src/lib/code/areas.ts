import { posix } from 'node:path';
import { getDb, type CodeMap } from '@engram-ai-memory/core';
import { sql } from 'drizzle-orm';
import { brain } from '../../index.js';

type Db = CodeMap['db'];
const layers = ['page', 'api', 'logic', 'ui', 'other'] as const;
type Layer = typeof layers[number];

function classify(path: string): { id: string; layer: Layer } {
  const parts = path.replace(/^src\//, '').split('/');
  const root = parts[0]!;
  let layer: Layer = 'other';
  let stem = root;
  if ((root === 'apps' || root === 'packages') && parts.length > 2) {
    stem = parts[1]!;
    layer = classify(parts.slice(2).join('/')).layer;
    if (layer === 'other') layer = 'logic';
  } else {
    if (root === 'app' || root === 'pages') layer = parts[1] === 'api' ? 'api' : 'page';
    if (root === 'components') layer = 'ui';
    if (['lib', 'hooks', 'server', 'services'].includes(root)) layer = 'logic';
    if (layer !== 'other') {
      const index = layer === 'api' ? 2 : 1;
      stem = parts.length > index + 1 ? parts[index]! : 'shared';
      if (layer === 'page') stem = stem.replace(/^\((.+)\)$/, '$1');
    }
  }
  return { id: stem.toLowerCase().replace(/-(page|view|panel)s?$/, ''), layer };
}

/** Doc lines often go on after the dash in lower case ("— selects events …"); Atlas shows a sentence. */
export function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export type Override = {
  ns: string; action: 'rename' | 'merge' | 'unmerge' | 'keep_apart' | 'reset'; a: string; b?: string; name?: string;
};

export function overrides(db: Db, ns: string) {
  // The table exists once an area of any project was changed.
  const changed = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'code_area_overrides'").get();
  const rows = (changed ? db.prepare('SELECT action, a, b, name FROM code_area_overrides WHERE ns = ?').all(ns) : []) as Omit<Override, 'ns'>[];
  const names = new Map<string, string>();
  const parents = new Map<string, string>();
  const apart = new Set<string>();
  for (const row of rows) {
    if (row.action === 'rename') names.set(row.a, row.name!);
    if (row.action === 'merge') parents.set(row.b!, row.a);
    if (row.action === 'keep_apart') apart.add([row.a, row.b].sort().join('\0'));
  }
  function resolve(id: string) {
    while (parents.has(id)) id = parents.get(id)!;
    return id;
  }
  function locate(path: string) {
    const { id, layer } = classify(path);
    return { id: resolve(id), layer };
  }
  const merged = new Map<string, string[]>();
  for (const child of parents.keys()) {
    const id = resolve(child);
    const ids = merged.get(id) ?? [];
    ids.push(child);
    merged.set(id, ids);
  }
  return { names, merged, apart, locate };
}

export function visibleIds(ids: string[]) {
  const rows = getDb().all<{ id: string; namespace: string | null }>(sql`
    SELECT id, namespace FROM memories WHERE archived_at IS NULL
      AND id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`);
  return new Set(rows.filter((row) => brain.canAccessNamespace(row.namespace)).map((row) => row.id));
}

export function projectRefs(db: Db, ns: string) {
  const refs = db.prepare('SELECT memory_id AS id, path FROM memory_code_refs WHERE namespace = ?')
    .all(ns) as { id: string; path: string }[];
  const live = visibleIds(refs.map((r) => r.id));
  const byPath = new Map<string, Set<string>>();
  let count = 0;
  for (const { id, path } of refs) {
    if (!live.has(id)) continue;
    count++;
    const ids = byPath.get(path) ?? new Set<string>();
    ids.add(id);
    byPath.set(path, ids);
  }
  return { byPath, memories: live.size, refs: count };
}

type FileRow = { path: string; name: string; symbols: number; importers: number };
type FileInfo = FileRow & { layer: Layer; memories: number };
type Area = {
  id: string; name: string; renamed: boolean; merged: string[];
  description?: string;
  files: number; symbols: number; memories: number;
  cells: Partial<Record<Layer, { files: number; memories: number }>>;
};

export function areaData(map: CodeMap, ns: string) {
  const { db } = map;
  const descriptions = new Map([...map.descriptions(ns)].map(([path, text]) => [path, sentence(text)]));
  const { names, merged, apart, locate } = overrides(db, ns);
  const { byPath, memories, refs } = projectRefs(db, ns);
  const rows = db.prepare(`
    SELECT f.path, f.name,
      (SELECT count(*) FROM nodes s WHERE s.namespace = f.namespace AND s.path = f.path AND s.kind = 'symbol') AS symbols,
      (SELECT count(*) FROM edges WHERE dst = f.id AND kind = 'imports') AS importers
    FROM nodes f WHERE f.namespace = ? AND f.kind = 'file' ORDER BY f.path
  `).all(ns) as FileRow[];
  const areas = new Map<string, Area>();
  const files = new Map<string, FileInfo[]>();
  const ids = new Map<string, string>();
  const seen = new Map<object, Set<string>>();
  function countMemories(target: { memories: number }, linked: Set<string>) {
    const unique = seen.get(target) ?? new Set<string>();
    for (const id of linked) unique.add(id);
    seen.set(target, unique);
    target.memories = unique.size;
  }
  let symbols = 0;
  for (const row of rows) {
    const { id, layer } = locate(row.path);
    ids.set(row.path, id);
    let area = areas.get(id);
    if (!area) {
      area = { id, name: names.get(id) ?? id, renamed: names.has(id), merged: merged.get(id) ?? [],
        files: 0, symbols: 0, memories: 0, cells: {} };
      areas.set(id, area);
      files.set(id, []);
    }
    const linked = byPath.get(row.path);
    files.get(id)!.push({ ...row, layer, memories: linked?.size ?? 0 });
    const cell = area.cells[layer] ??= { files: 0, memories: 0 };
    cell.files++;
    area.files++;
    area.symbols += row.symbols;
    symbols += row.symbols;
    if (linked) {
      countMemories(area, linked);
      countMemories(cell, linked);
    }
  }
  for (const area of areas.values()) {
    const folders = [area.id, ...area.merged].flatMap((id) =>
      ['lib', 'components', 'app', 'app/api', 'apps', 'packages'].map((prefix) => `${prefix}/${id}`));
    const folder = folders.find((path) => descriptions.has(path) && !ids.has(path));
    if (folder) area.description = descriptions.get(folder);
  }
  return { files, areas, ids, apart, symbols, memories, refs, descriptions };
}

export function foldersFor(files: FileInfo[], descriptions: Map<string, string>) {
  const folders = new Map<string, FileInfo[]>();
  for (const file of files) {
    const path = posix.dirname(file.path);
    const group = folders.get(path) ?? [];
    group.push(file);
    folders.set(path, group);
  }
  return [...folders].sort(([a], [b]) => a.localeCompare(b)).map(([path, files]) => ({
    path, description: descriptions.get(path === '.' ? '' : path),
    files: files.map((file) => ({ ...file, description: descriptions.get(file.path) })),
  }));
}

type Link = { from: string; to: string; imports: number; calls: number };
type Pair = { a: string; b: string; imports: number; calls: number };

export function overview(map: CodeMap, ns: string) {
  const { db } = map;
  const { areas, ids, apart, symbols, memories, refs } = areaData(map, ns);
  const { name, modules } = db.prepare(`
    SELECT name, (SELECT count(*) FROM nodes WHERE namespace = p.namespace AND kind = 'module') AS modules
    FROM nodes p WHERE namespace = ? AND kind = 'project'
  `).get(ns) as { name: string; modules: number };
  const project = { ns, name, files: ids.size, modules, symbols, imports: 0, calls: 0, memories, refs };
  const links = new Map<string, Link>();
  const external = new Map<string, number>();
  const edges = db.prepare(`
    SELECT s.path AS src, d.path AS dst, e.kind FROM edges e
    JOIN nodes s ON s.id = e.src JOIN nodes d ON d.id = e.dst
    WHERE s.namespace = ? AND d.namespace = s.namespace AND e.kind IN ('imports', 'calls')
  `).iterate(ns) as Iterable<{ src: string; dst: string; kind: 'imports' | 'calls' }>;
  for (const { src, dst, kind } of edges) {
    project[kind]++;
    const from = ids.get(src)!;
    const to = ids.get(dst)!;
    if (from === to) continue;
    const key = from + '\0' + to;
    const link = links.get(key) ?? { from, to, imports: 0, calls: 0 };
    link[kind]++;
    links.set(key, link);
    external.set(from, (external.get(from) ?? 0) + 1);
    external.set(to, (external.get(to) ?? 0) + 1);
  }

  const cycles: [string, string][] = [];
  const suggestions: (Pair & { reason: string })[] = [];
  for (const link of links.values()) {
    const { from, to } = link;
    const reverse = links.get(to + '\0' + from);
    if (reverse && from > to) continue;
    const [a, b] = from < to ? [from, to] : [to, from];
    if (link.imports && reverse?.imports) cycles.push([a, b]);
    const imports = link.imports + (reverse?.imports ?? 0);
    const calls = link.calls + (reverse?.calls ?? 0);
    const total = imports + calls;
    const smaller = Math.min(external.get(a)!, external.get(b)!);
    if (total < 30 || apart.has(a + '\0' + b)) continue;
    const [cellsA, cellsB] = [areas.get(a)!.cells, areas.get(b)!.cells];
    const share = Math.round(100 * total / smaller);
    // dev-chat (ui) + dev-agent (logic): one feature split by its folder names.
    if (a.split('-')[0] === b.split('-')[0] && !cellsA.logic !== !cellsB.logic) {
      suggestions.push({ a, b, imports, calls,
        reason: `The names start alike and only one of them holds logic. They share ${total} links.` });
      continue;
    }
    if (total * 4 < smaller || layers.some((layer) => cellsA[layer] && cellsB[layer])) continue;
    suggestions.push({ a, b, imports, calls,
      reason: `The areas cover different layers. Their ${total} links account for ${share}% of the less connected area's external links.` });
  }
  return { project, layers, areas: [...areas.values()].sort((a, b) => b.files - a.files),
    links: [...links.values()], cycles, suggestions };
}
