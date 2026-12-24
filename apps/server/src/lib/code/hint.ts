import type { CodeMap } from '@engram-ai-memory/core';
import { linkedMemories } from '@engram-ai-memory/mcp/dist/codemap-tool.js';
import { brain } from '../../index.js';
import { visibleIds } from './areas.js';

export type Hint = {
  ns: string;
  source: 'prompt' | 'search';
  text: string;
  memoryIds?: string[];
  session?: string;
};

type Definition = { id: number; path: string; start: number; end: number };
const testFile = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.\w+$|(^|\/)test_.*\.py$|_test\.\w+$/;
const hump = /[a-z][A-Z]/;

function promptPlaces(map: CodeMap, { ns, text, memoryIds }: Hint, definitions: (name: string) => Definition[]) {
  const file = map.db.prepare<[string, string], { path: string }>(
    "SELECT path FROM nodes WHERE namespace = ? AND kind = 'file' AND path = ?");
  const basename = map.db.prepare<[string, string], { path: string }>(
    "SELECT path FROM nodes WHERE namespace = ? AND kind = 'file' AND name = ? LIMIT 2");
  const description = map.db.prepare<[string, string], { description: string }>(
    'SELECT description FROM code_descriptions WHERE namespace = ? AND path = ?');
  const places = new Map<string, string>();
  function add(path: string, symbol = '', start?: number, id?: string) {
    const key = path + '\0' + symbol;
    if (places.has(key)) return;
    const doc = !symbol && description.get(ns, path)?.description;
    const location = symbol ? `${path}:${start} ${symbol}` : doc ? `${path}: ${doc.replace(/\s+/g, ' ')}` : path;
    places.set(key, '- ' + location + (id ? ` (memory ${id.slice(0, 8)})` : ''));
  }

  // Consume a path as a unit, so its components cannot become unrelated symbol hits.
  const tokens = /(?<![\w$./-])(?:(?:[\w@~+$.[\]-]+|\([\w.-]+\))\/)*[\w$.[\]-]+\.\w+|(?<![\w$])[A-Za-z_$][\w$]*/g;
  for (const match of text.matchAll(tokens)) {
    if (places.size === 3) break;
    let token = match[0];
    if (token.includes('/')) {
      const row = file.get(ns, token.replace(/^\.\//, ''));
      if (row) add(row.path);
      continue;
    }
    if (token.includes('.')) {
      const files = basename.all(ns, token);
      if (files.length === 1) add(files[0]!.path);
      if (files.length) continue;
      // A dotted expression like channel.parseFeed() can also look like a filename.
      token = token.slice(token.lastIndexOf('.') + 1);
    }
    if (token.length >= 5) {
      const after = text[match.index + match[0].length];
      if (!hump.test(token) && after !== '(' && !(text[match.index - 1] === '`' && after === '`')) continue;
      for (const row of definitions(token)) {
        add(row.path, token, row.start);
        if (places.size === 3) break;
      }
    }
  }

  if (places.size < 3 && memoryIds?.length) {
    const live = visibleIds(memoryIds);
    // Keep the ID lookup first. Otherwise SQLite can scan the namespace for each ID.
    const refs = map.db.prepare<[string, string], { id: string; path: string; symbol: string; start: number }>(`
      SELECT r.memory_id AS id, r.path, r.symbol, n.start_line AS start
      FROM json_each(?) ids CROSS JOIN memory_code_refs r ON r.memory_id = ids.value
      CROSS JOIN nodes n ON n.namespace = r.namespace AND n.path = r.path
        AND n.kind = CASE WHEN r.symbol = '' THEN 'file' ELSE 'symbol' END
        AND (r.symbol = '' OR n.name = r.symbol)
      WHERE r.namespace = ?
      ORDER BY r.symbol = '', r.inferred, ids.key, r.rowid, n.start_line
    `).all(JSON.stringify(memoryIds.filter((id) => live.has(id))), ns);
    const counts = new Map<string, number>();
    for (const { id, path, symbol, start } of refs) {
      const count = counts.get(id) ?? 0;
      if (count >= 2) continue;
      const before = places.size;
      add(path, symbol, start, id);
      if (places.size > before) counts.set(id, count + 1);
      if (places.size === 3) break;
    }
  }
  return [...places.values()];
}

// Keep quoted alternations inside a word, and distinguish a pipeline from ||.
function patterns(text: string): string[] {
  const words = text.match(/\|\||&&|[;|\n]|(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s;|&"'\\])+/g) ?? [];
  const separator = /^(?:;|\||\|\||&&|\n)$/;
  const takesValue = /^(-[gGtTmABCf]|--(glob|iglob|type|type-not|include|exclude|exclude-dir|max-count|context|before-context|after-context|file))$/;
  const found: string[] = [];
  let command = false;
  for (let i = 0; i < words.length; i++) {
    if (i && !separator.test(words[i - 1]!)) continue;
    const piped = words[i - 1] === '|';
    if (words[i] === 'git') {
      i++;
      if (words[i] === '-C') i += 2;
    }
    if (!/^(?:.*\/)?(?:grep|egrep|rg)$/.test(words[i] ?? '')) continue;
    command = true;
    const args: string[] = [];
    const explicit: string[] = [];
    let options = true;
    while (++i < words.length && !separator.test(words[i]!)) {
      const arg = words[i]!.replace(/(['"])(.*?)\1/gs, '$2');
      if (/^\d*>>?/.test(arg)) {
        if (/^\d*>>?$/.test(arg)) i++;
        continue;
      }
      if (!options || !arg.startsWith('-') || arg === '-') args.push(arg);
      else if (arg === '--') options = false;
      else if (arg === '-e' || arg === '--regexp') explicit.push((words[++i] ?? '').replace(/^(['"])(.*)\1$/s, '$2'));
      else if (/^(?:-e.|--regexp=)/.test(arg)) explicit.push(arg.replace(/^(?:-e|--regexp=)/, ''));
      else if (takesValue.test(arg)) i++;
    }
    if (!explicit.length && args.length) explicit.push(args.shift()!);
    if (!piped || args.some((arg) => arg !== '-')) found.push(...explicit);
  }
  return command ? found : [text];
}

function searchLine(map: CodeMap, name: string, rows: Definition[]) {
  // Only the first three callers need formatting. Avoid hashing every caller's source on disk.
  const callers = map.db.prepare<[string], { path: string; name: string; start: number | null; confidence: number }>(`
    WITH targets AS (SELECT value AS id FROM json_each(?))
    SELECT n.path, n.name, n.start_line AS start, max(e.confidence) AS confidence FROM edges e JOIN nodes n ON n.id = e.src
    WHERE e.dst IN targets AND e.kind IN ('calls', 'requests') AND e.src NOT IN targets
    GROUP BY n.id ORDER BY max(e.confidence) DESC, n.path, n.start_line, n.id
  `).all(JSON.stringify(rows.map((row) => row.id)))
    // Three names are shown: production callers say more than the tests.
    .sort((a, b) => Number(testFile.test(a.path)) - Number(testFile.test(b.path)));
  const locations = rows.map((r) => `${r.path}:${r.start}-${r.end}`).join(', ');
  let line = `Code map: ${name} is at ${locations}`;
  // Below 0.8 the call was matched by name alone, so `list.indexOf()` can point at our own indexOf.
  // No caller line at all for none: the map has no edge for JSX and constant uses.
  const sure = callers.filter((c) => c.confidence >= 0.8);
  const listed = sure.length ? sure : callers;
  if (listed.length) {
    const first = listed.slice(0, 3).map((c) => `${c.name} (${c.path}${c.start ? ':' + c.start : ''})`);
    if (listed.length > 3) first.push(`+${listed.length - 3} more: code_map who_calls ${name}`);
    line += `, ${listed.length} ${sure.length ? '' : 'possible '}caller${listed.length === 1 ? '' : 's'}: ${first.join(', ')}`;
  }
  return line;
}

export async function codeHint(map: CodeMap, body: Hint, shown: Set<string>) {
  const { ns, source, text, session } = body;
  const started = performance.now();
  const lookup = map.db.prepare<[string, string], Definition>(`
    SELECT id, path, start_line AS start, end_line AS end FROM nodes
    WHERE namespace = ? AND kind = 'symbol' AND name = ? ORDER BY path, start_line, id
  `);
  function definitions(name: string) {
    const rows = lookup.all(ns, name).filter((row) => !testFile.test(row.path));
    return new Set(rows.map((r) => r.path)).size > 2 ? [] : rows;
  }

  function firstInSession(key: string) {
    if (!session) return true;
    if (shown.has(key)) return false;
    if (shown.size >= 4096) shown.delete(shown.values().next().value!);
    shown.add(key);
    return true;
  }

  const lines = source === 'prompt'
    ? map.db.transaction(() => promptPlaces(map, body, definitions))().filter((line) => firstInSession(JSON.stringify([session, line])))
    : [];
  if (source === 'search') {
    const names = new Set<string>();
    for (const part of patterns(text).flatMap((p) => p.split(/\\?\|/))) {
      const pattern = part.trim().replace(/^(?:\^|\\b|(?:function|const|class|def|let|var)\s+)+/, '');
      const name = /^([A-Za-z_$][\w$]{4,})(?:\\b|\\?\()*$/.exec(pattern.replace(/\$$/, ''))?.[1];
      if (!name || !(hump.test(name) || name.includes('_'))) continue;
      const key = JSON.stringify([session, name]);
      if (names.has(name) || (session && shown.has(key))) continue;
      const match = map.db.transaction(() => {
        const rows = definitions(name);
        if (!rows.length) return;
        return { line: searchLine(map, name, rows), targets: rows.map(({ path }) => ({ kind: 'symbol' as const, path, name })) };
      })();
      if (!match) continue;
      const { memories: [memory] } = await linkedMemories(map, brain, ns, match.targets, 1, false);
      if (memory && !memory.file) match.line += `\n  memory ${memory.id.slice(0, 8)}: ${memory.concept ? `${memory.concept}: ` : ''}${memory.content}`;
      if (!firstInSession(key)) continue;
      names.add(name);
      lines.push(match.line);
      if (lines.length === 2) break;
    }
  }
  if (!lines.length) return null;
  // Prompts and shell commands can contain secrets. Only count the places shown.
  try {
    map.logUsage({ namespace: ns, op: 'hint', query: '', client: 'hook:' + source,
      hit: true, resultCount: lines.length, latencyMs: performance.now() - started });
  } catch (err: unknown) {
    console.error('[engram-server] code hint usage log failed:', err);
  }
  return (source === 'prompt' ? 'Code map, places for this prompt:\n' : '') + lines.join('\n');
}
