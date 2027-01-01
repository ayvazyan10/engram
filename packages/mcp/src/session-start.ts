#!/usr/bin/env node
/** Recall project memory for Claude Code without holding up a session. */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import type { Memory } from '@engram-ai-memory/core';
import type { NamespaceEnv } from './namespaceEnv.ts';
import type * as NamespaceModule from './namespaceEnv.ts';
import type * as StoreModule from './store-session.ts';
import type * as VersionModule from './versionNotice.ts';

// This package emits CommonJS without rewriting .ts specifiers. Load the
// emitted siblings lazily, keeping core/model loading inside the worker.
const storeModulePath = './store-session.js';
const namespaceModulePath = './namespaceEnv.js';
const versionModulePath = './versionNotice.js';

export function buildRecallQuery(cwd: string, branch = ''): string {
  return [path.basename(path.resolve(cwd)), branch.trim()].filter(Boolean).join(' ');
}

type SessionMemory = Pick<Memory, 'id' | 'content' | 'summary' | 'type' | 'tags' | 'source' | 'importance' | 'createdAt'>
  & { /** What the text alone would not say, see memoryName in core. */ name?: string | undefined };

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// A list number, "e.g.", «т. е.», «см.» or a version prefix like "v. 22" does not end the sentence.
const FIRST_SENTENCE = /^(?:\d+\.\s+)?[^\n]*?(?:[.!?](?=\s|$)(?<!(?<!\p{L})(?:vs?|см|напр|\p{L}\.\s?\p{L}|т(?=\.\s\p{L}\.))\.)|。|$)/imu;

function digestExcerpt(text: string, limit: number, suffix: string, preferSentence = false): string {
  if (text.length <= limit) return text;
  let cut = 0;
  if (preferSentence) {
    cut = 1 + Math.max(...['. ', '。', '\n'].map((end) => text.lastIndexOf(end, limit - 1)));
  }
  if (!cut) {
    const space = text.lastIndexOf(' ', limit);
    cut = space < 0 ? limit : space;
  }
  return text.slice(0, cut).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + suffix;
}

export function sessionLines(hits: SessionMemory[], source: string, now = Date.now()): string {
  const transcript = /^\s*(?:user\s*:|assistant\s*:|claude code session [^:\n]+:|session summary\s*:)/i;
  const candidates = hits.flatMap((hit) => {
    const tags: string[] = JSON.parse(hit.tags);
    if (tags.includes('import:markdown') && tags.some((tag) => tag.toLowerCase() === 'memory.md')) return [];
    // Raw transcripts are noise whatever their type (consolidation stores them as semantic).
    if (transcript.test(hit.content) || transcript.test(hit.summary ?? '')) return [];
    if (hit.type === 'episodic'
      && (hit.source !== source || tags.includes('pending-distill') || tags.includes('session-summary'))) return [];

    const fileMirror = tags.some((tag) => tag.startsWith('memory-file:')) && /^---\r?\n/.test(hit.content);
    const mirror = fileMirror && tags.some((tag) => tag.startsWith('memory-file:handover-'));
    // Other memory-file mirrors stand for their one-line frontmatter description.
    const description = fileMirror && !mirror
      ? /^description:[ \t]*(.+)$/m.exec(hit.content)?.[1]?.trim().replace(/^(["'])(.*)\1$/, '$2') ?? '' : '';
    const body = mirror ? hit.content.replace(/^---\r?\n[\s\S]*?^---[ \t]*(?:\r?\n|$)/m, '')
      : fileMirror ? description : hit.summary ?? hit.content;
    const note = body.trim().replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n');
    const prefix = hit.name && note ? `${hit.name}: `.replace(/[ \t]+/g, ' ') : '';
    const text = prefix + note;
    const pinned = tags.includes('pinned');
    const handover = mirror || tags.includes('handover') || tags.includes('handoff')
      || [text, body.trimStart(), hit.content.trimStart()].some((start) => /^hand(?:over|off)\b/i.test(start));
    const created = Date.parse(hit.createdAt.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z'));
    // Written on a computer whose clock is ahead, it can be from later than now.
    const recent = Math.abs(now - created) <= WEEK_MS;
    if (!text || !(pinned || (recent && (handover || hit.importance >= 0.8)))) return [];
    return [{ hit, text, note, prefix, pinned, handover, mirror, recent, created }];
  }).sort((a, b) => b.created - a.created);

  const lines: string[] = [];
  const ids = new Set<string>();
  const texts = new Set<string>();
  function group(header: string, rows: typeof candidates, count: number, limit: number): void {
    let added = 0;
    for (const { hit, text, note, prefix, handover, pinned } of rows) {
      const flat = text.replaceAll('\n', ' ');
      if (ids.has(hit.id) || texts.has(flat)) continue;
      ids.add(hit.id);
      texts.add(flat);
      const id = hit.id.slice(0, 8);
      const sentence = pinned || handover ? text : prefix + note.match(FIRST_SENTENCE)![0].trimEnd();
      const excerpt = digestExcerpt(sentence, handover ? 1500 : limit, pinned || handover ? ` … (full: search_memory id ${id})` : '…', pinned || handover);
      const origin = (hit.source || 'unknown').replace(/[\r\n]+/g, ' ');
      if (!added) lines.push(header);
      lines.push(`[${id} · ${hit.createdAt.slice(0, 10)} · ${origin}] ${excerpt.replaceAll('\n', ' ')}`);
      if (++added === count) break;
    }
  }

  group('Pinned:', candidates.filter((c) => c.pinned).sort((a, b) =>
    Number(b.handover) - Number(a.handover) || b.hit.importance - a.hit.importance), 3, 800);
  const handovers = candidates.filter((c) => c.recent && c.handover).sort((a, b) =>
    Math.floor(b.created / 86400000) - Math.floor(a.created / 86400000)
    || Number(a.mirror) - Number(b.mirror) || b.created - a.created);
  group('Latest handover:', handovers.slice(0, 1), 1, 1500);
  group('Recent decisions (7 days):', candidates.filter((c) => c.recent && !c.handover && !c.pinned && c.hit.importance >= 0.8), 5, 220);
  return lines.join('\n');
}

async function recallContext(cwd: string | undefined, env: NamespaceEnv): Promise<string> {
  const { resolveNamespaceSettings }: typeof NamespaceModule = await import(namespaceModulePath);
  const { namespaceMode, namespace } = resolveNamespaceSettings(env, cwd);
  if (!namespace || namespaceMode === 'none') return '';
  const { compareStatements, getDb, closeDb, memoryName, resolveDbPath, statementDate } = await import('@engram-ai-memory/core');
  const dbPath = resolveDbPath(env['ENGRAM_DB_PATH']);
  mkdirSync(path.dirname(dbPath), { recursive: true, mode: dbPath === resolveDbPath(undefined) ? 0o700 : undefined });
  const source = env['ENGRAM_SOURCE'] || 'mcp-client';
  try {
    const memories = await getDb(dbPath).query.memories.findMany({
      columns: {
        id: true, content: true, summary: true, type: true, tags: true, source: true, importance: true,
        createdAt: true, eventAt: true, metadata: true, concept: true, triggerPattern: true, actionPattern: true,
      },
      where: (m, { sql }) => sql`${m.namespace} = ${namespace} AND ${m.archivedAt} IS NULL`,
    });
    // The digest goes by the date from which a text holds: a handover kept up to date stays the latest.
    memories.sort((a, b) => compareStatements(b, a));
    return sessionLines(memories.map((m) => ({ ...m, createdAt: statementDate(m), name: memoryName(m) })), source);
  } finally {
    closeDb();
  }
}

/** Returns the hook exit code; errors never publish partial context. */
export async function runSessionStart(
  input: string,
  env: NamespaceEnv = process.env,
  write: (output: string) => void = (output) => { process.stdout.write(output); },
): Promise<0> {
  try {
    const payload: unknown = JSON.parse(input);
    const cwd = payload && typeof payload === 'object' && 'cwd' in payload
      && typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : undefined;
    const parts = [
      await recallContext(env['CLAUDE_PROJECT_DIR'] || cwd, env).catch(() => ''),
      await (import(versionModulePath) as Promise<typeof VersionModule>)
        .then((module) => module.versionNotice()).catch(() => ''),
    ];
    const additionalContext = parts.filter(Boolean).join('\n\n');
    if (additionalContext) {
      write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
      }) + '\n');
    }
  } catch {
    // Recall is optional: invalid input, DB/model failures and shutdown errors
    // all leave the session usable, with no hook output.
  }
  return 0;
}

/* v8 ignore start -- process boundary; the handler above is unit-tested. */
async function workerMain(): Promise<void> {
  const { readContent }: typeof StoreModule = await import(storeModulePath);
  const input = await readContent([], process.stdin);
  await runSessionStart(input, process.env, (output) => parentPort?.postMessage(output));
  parentPort?.close();
}

function main(): void {
  // A separate event loop enforces the deadline even during synchronous model
  // or SQLite work. Worker stdout is withheld so only successful JSON escapes.
  setTimeout(() => process.exit(0), 8000);
  try {
    const worker = new Worker(__filename, { stdin: true, stdout: true, stderr: true });
    worker.stdout.resume();
    worker.stderr.resume();
    process.stdin.pipe(worker.stdin!);
    worker.stdin!.on('error', () => process.exit(0));
    worker.once('message', (output: string) => {
      process.stdout.write(output, () => process.exit(0));
    });
    worker.once('error', () => process.exit(0));
    worker.once('exit', () => process.exit(0));
    process.stdin.once('error', () => process.exit(0));
  } catch {
    process.exit(0);
  }
}

if (require.main === module) {
  if (isMainThread) main();
  else workerMain().catch(() => parentPort?.close());
}
/* v8 ignore stop */
