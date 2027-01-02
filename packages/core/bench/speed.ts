/**
 * Speed of the real pipeline with default settings and the default model: recall, store,
 * embedding, start and storage. Every run uses new temporary databases filled with invented texts.
 *
 *   pnpm build && pnpm bench:speed --sizes 10,20 --queries 10 --out speed.json
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { NeuralBrain, embed, embedBatch, getDb, getEmbeddingModelId, packFP16, schema, similarityLimits } from '../src/index.ts';
import type { Memory } from '../src/index.ts';
import { memoryEmbeddingText } from '../src/embedding/Embedder.ts';
import { extractConcept } from '../src/memory/statement.ts';

const SEED = 20270102;
/** Sizes above this load every CPU core for minutes. */
const HEAVY_SIZE = 200;
/** Store speed is measured while filling up to this many memories. */
const STORE_SAMPLES = 1_000;
/** Each store() scans the whole index three times, so filling 50,000 through it would take well over an hour. */
const FULL_STORE_LIMIT = 10_000;
const WARMUP_QUERIES = 20;
/** The MCP server binds its brain to the project it runs in. */
const NAMESPACE = '/home/dev/projects/example';

// ─── Invented texts ──────────────────────────────────────────────────────────

const PROJECTS = [
  'Lantern', 'Harbor', 'Quillpad', 'Mosswood', 'Tidepool', 'Brasswing', 'Cinderblock', 'Foxglove', 'Gridiron', 'Halcyon',
  'Inkwell', 'Juniper', 'Kestrel', 'Larkspur', 'Meridian', 'Nightjar', 'Orchard', 'Pinwheel', 'Quarry', 'Riverbend',
  'Saltmarsh', 'Thornbury', 'Umbra', 'Vellum', 'Windrose', 'Yarrow', 'Zephyr', 'Copperleaf', 'Driftwood', 'Emberline',
];
/** [parts], [options], [problems] of one field of work. */
const TOPICS: [string[], string[], string[]][] = [
  [['checkout form', 'refund job', 'invoice export', 'tax table', 'payout ledger'], ['Stripe webhooks', 'a nightly reconciliation', 'integer cents', 'a double-entry table'], ['charged a card twice after a timeout', 'rounded the tax per line instead of per invoice', 'lost refunds when the webhook came first']],
  [['login page', 'session cookie', 'password reset mail', 'role matrix', 'single sign-on bridge'], ['short-lived JWTs', 'server-side sessions', 'passkeys', 'an OpenID provider'], ['logged everybody out after a deploy', 'accepted an expired reset link', 'redirected in a loop on Safari']],
  [['thumbnail worker', 'photo importer', 'colour profile step', 'watermark layer', 'image proxy'], ['WebP at quality 82', 'AVIF with a JPEG fallback', 'libvips', 'a resize on request'], ['rotated portrait photos', 'ran out of memory on panoramas', 'dropped the colour profile of prints']],
  [['search box', 'synonym list', 'ranking formula', 'index rebuild', 'autocomplete'], ['trigram matching', 'BM25', 'a Postgres GIN index', 'a separate Meilisearch node'], ['hid products without a description', 'returned stale results for an hour', 'ignored accents in French names']],
  [['offline queue', 'push notification', 'onboarding screens', 'app icon badge', 'background refresh'], ['React Native', 'SQLite on the phone', 'silent pushes', 'native Swift modules'], ['drained the battery overnight', 'showed the badge of another account', 'lost edits made in the underground']],
  [['pathfinding grid', 'save file', 'particle system', 'level editor', 'controller mapping'], ['a fixed timestep', 'an entity component system', 'A* with a jump table', 'binary saves with a version byte'], ['let enemies walk through doors', 'corrupted saves on a full disk', 'dropped to 20 frames near waterfalls']],
  [['moisture sensor', 'gateway firmware', 'valve controller', 'battery report', 'radio link'], ['LoRa at 868 MHz', 'MQTT with retained messages', 'deep sleep between readings', 'over-the-air updates'], ['opened valves in the rain', 'reported minus forty after a brownout', 'flooded the broker on reconnect']],
  [['route planner', 'driver schedule', 'parcel label', 'warehouse map', 'delivery window'], ['the OR-Tools solver', 'a greedy insertion', 'Code 128 barcodes', 'hexagonal zones'], ['sent two vans to one street', 'ignored the lunch break of drivers', 'printed labels off by three millimetres']],
  [['build pipeline', 'release script', 'preview environment', 'dependency cache', 'flaky test list'], ['one runner per package', 'a merge queue', 'signed tags', 'content-addressed caching'], ['published an empty package', 'kept a broken lockfile in the cache', 'skipped tests on renamed folders']],
  [['style guide', 'glossary', 'API reference', 'tutorial series', 'translation memory'], ['Markdown in the repository', 'generated reference pages', 'one sentence per line', 'screenshots from tests'], ['described a flag that was removed', 'broke links after a rename', 'mixed formal and informal address']],
  [['training loop', 'feature store', 'label tool', 'evaluation set', 'model registry'], ['gradient accumulation', 'a frozen backbone', 'stratified folds', 'ONNX export'], ['leaked test rows into training', 'diverged with mixed precision', 'forgot the scaler at inference']],
  [['booking calendar', 'room inventory', 'cancellation rule', 'guest message', 'price table'], ['time slots in UTC', 'an exclusion constraint', 'iCal feeds', 'seasonal price bands'], ['booked one room twice at midnight', 'shifted stays by a day in summer time', 'sent reminders after departure']],
  [['audio mixer', 'subtitle editor', 'render queue', 'waveform view', 'loudness meter'], ['FFmpeg filters', 'segments of ten seconds', 'the EBU R128 target', 'proxies in half resolution'], ['drifted out of sync after an hour', 'clipped the first word', 'rendered black frames between cuts']],
  [['patient form', 'consent record', 'lab import', 'appointment reminder', 'audit trail'], ['HL7 messages', 'append-only tables', 'field-level encryption', 'pseudonymous ids'], ['swapped units of two lab values', 'showed the record of a namesake', 'deleted consent with the account']],
  [['recipe parser', 'shopping list', 'unit converter', 'meal plan', 'pantry scanner'], ['a small grammar', 'grams as the base unit', 'barcode lookup', 'drag and drop'], ['read half a cup as twelve cups', 'merged onions with spring onions', 'forgot the servings when scaling']],
  [['message broker', 'retry policy', 'dead letter queue', 'outbox table', 'consumer group'], ['exponential backoff with jitter', 'RabbitMQ', 'Kafka with compacted topics', 'idempotency keys'], ['processed an order three times', 'blocked on one poisoned message', 'lost events during a rebalance']],
  [['map tiles', 'elevation profile', 'GPS recorder', 'trail import', 'offline region'], ['vector tiles', 'GPX files', 'Douglas-Peucker simplification', 'a tile cache of 500 MB'], ['drew rivers above bridges', 'cut corners on switchbacks', 'counted climbs while standing still']],
  [['dashboard chart', 'metric rollup', 'alert rule', 'log shipper', 'uptime page'], ['Prometheus histograms', 'hourly rollups', 'structured JSON logs', 'a burn-rate alert'], ['averaged percentiles', 'paged at night for a planned restart', 'filled the disk with debug lines']],
  [['quiz engine', 'grade book', 'course import', 'certificate', 'discussion board'], ['spaced repetition', 'SCORM packages', 'partial credit', 'PDF from HTML templates'], ['graded blank answers as correct', 'lost progress on a second device', 'cut long names on certificates']],
  [['theme switcher', 'keyboard navigation', 'data grid', 'date picker', 'toast messages'], ['CSS custom properties', 'a roving tabindex', 'virtual scrolling', 'the native dialog element'], ['flashed white before the dark theme', 'trapped the focus in a closed menu', 'jumped while scrolling fast']],
];
const REASONS = [
  'It was the only option that survived the load test', 'The team already runs it elsewhere and knows how it fails', 'It keeps the code small enough to read in one sitting',
  'The alternative needed a second server that nobody wanted to look after', 'Support had asked for it since spring', 'It can be undone with one migration',
  'The licence of the other candidate does not allow commercial use', 'Measured on production traffic, it cut the waiting time by a third',
];
const RULES = [
  'Write the test before touching this code', 'Never edit the generated files by hand', 'Ask the owner of the module before changing its public types', 'Put the feature behind a flag for the first week',
  'Log the request id with every error', 'Keep the old column until the next release', 'Run the migration on a copy of the data first', 'Prefer a plain function over another class here',
];
const PEOPLE = ['the backend team', 'the designer', 'the on-call engineer', 'our contractor', 'the product owner', 'the QA lead', 'two reviewers', 'the data analyst'];
const WHEN = ['in the planning meeting', 'after the March outage', 'during the security review', 'before the public beta', 'while pairing on a Friday', 'in the retrospective', 'a week before the audit', 'on the last day of the sprint'];

/** Mulberry32: the same seed gives the same texts on every machine. */
function picker(seed: number) {
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    pick: <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!,
    number: (min: number, max: number) => min + Math.floor(random() * (max - min + 1)),
  };
}

interface Text { type: 'semantic' | 'episodic'; content: string; tags: string[] }

/** Decisions, conventions and fixes of invented projects, about 320–510 characters, no text twice. */
function* memoryTexts(seed: number): Generator<Text, never> {
  const { pick, number } = picker(seed);
  const seen = new Set<string>();
  for (;;) {
    const project = pick(PROJECTS);
    const [parts, options, problems] = pick(TOPICS);
    const part = pick(parts);
    const option = pick(options);
    const other = pick(options.filter((candidate) => candidate !== option));
    const text = pick<() => Text>([
      () => ({ type: 'semantic', tags: ['decision'], content: `Decision for ${project}: the ${part} uses ${option}, not ${other}. ${pick(REASONS)}. Agreed with ${pick(PEOPLE)} ${pick(WHEN)}, with a limit of ${number(2, 90)} ms per request and a review after ${number(2, 12)} weeks. Earlier it ${pick(problems)}, which cost us ${number(2, 40)} support tickets. ${pick(RULES)}.` }),
      () => ({ type: 'semantic', tags: ['convention'], content: `${project} convention, ${part}: ${pick(RULES).toLowerCase()}. ${pick(RULES)}. This came from ${pick(PEOPLE)} ${pick(WHEN)}, because the code around ${option} ${pick(problems)}. Files belong in packages/${project.toLowerCase()}/${part.replace(/\W+/g, '-')}, at most ${number(150, 900)} lines each. ${pick(REASONS)}, so ${other} stays out.` }),
      () => ({ type: 'episodic', tags: ['fix'], content: `Fixed in ${project} ${number(0, 9)}.${number(0, 40)}.${number(0, 20)}: the ${part} ${pick(problems)}. The cause was ${option} combined with a stale value from ${other}, found by ${pick(PEOPLE)} after ${number(1, 14)} hours. The repair is ${number(3, 220)} lines and one regression test. ${pick(RULES)}. ${pick(REASONS)}, so we kept ${option}.` }),
    ])();
    if (seen.has(text.content)) continue;
    seen.add(text.content);
    yield text;
  }
}

/** Questions a person would ask about such memories, no question twice. */
function questions(seed: number, count: number): string[] {
  const { pick } = picker(seed);
  const found = new Set<string>();
  while (found.size < count) {
    const project = pick(PROJECTS);
    const [parts, options, problems] = pick(TOPICS);
    const part = pick(parts);
    found.add(pick([
      `Why does the ${part} in ${project} use ${pick(options)}?`,
      `What did we decide about the ${part} of ${project}?`,
      `How was it fixed when the ${part} ${pick(problems)}?`,
      `Which rules apply before I change the ${part} in ${project}?`,
      `Has ${pick(options)} caused trouble with the ${part} before?`,
      `${project} ${part} ${pick(options)} current status`,
    ]));
  }
  return [...found];
}

// ─── Measuring ───────────────────────────────────────────────────────────────

const round = (value: number) => Math.round(value * 100) / 100;

function summary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p: number) => round(sorted[Math.ceil(p * sorted.length) - 1]!);
  return {
    count: samples.length,
    p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99),
    mean: round(samples.reduce((sum, value) => sum + value, 0) / samples.length),
    samples: samples.map(round),
  };
}

async function timed(work: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await work();
  return performance.now() - start;
}

/** What the MCP server creates when nothing is configured. */
const newBrain = (dbPath: string) => new NeuralBrain({ dbPath, defaultSource: 'bench', namespaceMode: 'filter', namespace: NAMESPACE });

/** Fill a new database and return the time of each store() up to STORE_SAMPLES. */
async function fill(dbPath: string, size: number): Promise<number[]> {
  const brain = newBrain(dbPath);
  await brain.initialize();
  const texts = memoryTexts(SEED);
  const samples: number[] = [];
  const shapes = {} as Record<Text['type'], Memory>;
  for (let i = 0; i < Math.min(size, FULL_STORE_LIMIT); i++) {
    const text = texts.next().value;
    const start = performance.now();
    const { memory } = await brain.store(text);
    if (i < STORE_SAMPLES) samples.push(performance.now() - start);
    shapes[text.type] = memory;
  }

  // The rest directly: a row like the ones store() wrote, its own vector, and the links store() would make.
  const index = brain.getVectorSearch();
  for (let i = FULL_STORE_LIMIT; i < size; i++) {
    const { type, content, tags } = texts.next().value;
    const now = new Date().toISOString();
    const row: Memory = {
      ...shapes[type], id: randomUUID(), content, concept: extractConcept(content), tags: JSON.stringify(tags),
      eventAt: now, createdAt: now, updatedAt: now,
    };
    const vector = await embed(memoryEmbeddingText(row));
    row.embedding = packFP16(vector);
    const links = index.search(vector, 3, similarityLimits().link, undefined, NAMESPACE).map((neighbour) => ({
      id: randomUUID(), sourceId: row.id, targetId: neighbour.id, relationship: 'relates_to' as const,
      strength: round(neighbour.similarity), bidirectional: true, metadata: '{}', createdAt: now, updatedAt: now, deviceId: row.deviceId,
    }));
    getDb().transaction((tx) => {
      tx.insert(schema.memories).values(row).run();
      if (links.length > 0) tx.insert(schema.memoryConnections).values(links).run();
    });
    index.upsert({ id: row.id, vector, type, namespace: NAMESPACE });
  }
  brain.shutdown(); // Writes the index, and closing the database moves its WAL into the file.
  return samples;
}

/** Child process: one start of a brain, then one load of the model. */
async function startOnce(dbPath: string): Promise<void> {
  const brain = newBrain(dbPath);
  const startMs = await timed(() => brain.initialize());
  const { loadedFrom } = brain.getIndexStatus();
  const modelLoadMs = await timed(() => embed('The first text loads the model.'));
  brain.shutdown();
  process.stdout.write(JSON.stringify({ startMs, modelLoadMs, loadedFrom }));
}

async function measureStarts(dbPath: string, runs: number) {
  const samples = { database: [] as number[], disk: [] as number[] };
  const modelLoad: number[] = [];
  for (let i = 0; i < runs; i++) {
    await rm(`${dbPath}.index`, { force: true });
    // The first start scans the database and writes the index at shutdown, the second one reads it.
    for (const expected of ['database', 'disk'] as const) {
      const output = execFileSync(process.execPath, [...process.execArgv, process.argv[1]!, '--start', dbPath], { encoding: 'utf8' });
      const { startMs, modelLoadMs, loadedFrom } = JSON.parse(output) as { startMs: number; modelLoadMs: number; loadedFrom: string };
      if (loadedFrom !== expected) throw new Error(`Expected a start from ${expected}, got ${loadedFrom}`);
      samples[expected].push(startMs);
      modelLoad.push(modelLoadMs);
    }
  }
  return { coldStartMs: summary(samples.database), cachedStartMs: summary(samples.disk), modelLoadMs: summary(modelLoad) };
}

async function measureSize(size: number, queryCount: number, startRuns: number) {
  const directory = await mkdtemp(join(os.tmpdir(), 'engram-speed-'));
  const dbPath = join(directory, 'memory.sqlite');
  try {
    const storeMs = summary(await fill(dbPath, size));
    if (existsSync(`${dbPath}-wal`)) throw new Error('The database was not checkpointed');
    const dbBytes = statSync(dbPath).size;
    const indexBytes = statSync(`${dbPath}.index`).size;
    const starts = await measureStarts(dbPath, startRuns);

    const brain = newBrain(dbPath);
    await brain.initialize();
    const { total, indexSize, graphEdges } = await brain.stats();
    if (total !== size || indexSize !== size) throw new Error(`Wanted ${size} memories, got ${total} rows and ${indexSize} indexed`);
    const queries = questions(SEED + 1, WARMUP_QUERIES + queryCount);
    const recallMs: number[] = [];
    let recalled = 0;
    for (const [i, query] of queries.entries()) {
      const start = performance.now();
      const { memories } = await brain.recall(query, { maxTokens: 2000, source: 'bench', crossNamespace: false });
      if (i < WARMUP_QUERIES) continue;
      recallMs.push(performance.now() - start);
      recalled += memories.length;
    }
    brain.shutdown();
    return {
      memories: size,
      filledDirectly: Math.max(0, size - FULL_STORE_LIMIT),
      linksPerMemory: round(graphEdges / size),
      recallMs: summary(recallMs),
      memoriesPerRecall: round(recalled / queryCount),
      storeMs: { ...storeMs, perSecond: round(1000 / storeMs.mean) },
      ...starts,
      storage: { dbBytes, indexBytes, dbBytesPerMemory: Math.round(dbBytes / size), indexBytesPerMemory: Math.round(indexBytes / size) },
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Texts of memory length that no database of this run holds. */
async function measureEmbedding(count: number) {
  const generator = memoryTexts(SEED + 2);
  const texts = Array.from({ length: count }, () => generator.next().value.content);
  const single: number[] = [];
  for (const text of texts) single.push(await timed(() => embed(text)));
  const batchMs = await timed(() => embedBatch(texts));
  const embedMs = summary(single);
  return {
    averageCharacters: Math.round(texts.join('').length / count),
    embed: { ...embedMs, perSecond: round(1000 / embedMs.mean) },
    embedBatch: { count, totalMs: round(batchMs), msPerText: round(batchMs / count), perSecond: round(count / batchMs * 1000) },
  };
}

// ─── Output ──────────────────────────────────────────────────────────────────

type SizeResult = Awaited<ReturnType<typeof measureSize>>;
type EmbeddingResult = Awaited<ReturnType<typeof measureEmbedding>>;
interface Result {
  version: string; commit: string; date: string; model: string; node: string;
  machine: { cpu: string; cpus: number; ramGiB: number; os: string };
  settings: Record<string, unknown>;
  embedding: EmbeddingResult;
  sizes: SizeResult[];
}

function markdown({ version, commit, date, model, node, machine, settings, embedding, sizes }: Result): string {
  const table = (rows: (string | number)[][]) => rows.map((row, i) =>
    `| ${row.join(' | ')} |${i === 0 ? `\n|${row.map(() => '---|').join('')}` : ''}`).join('\n');
  return `## Engram ${version} speed

${model} · ${machine.cpu} × ${machine.cpus} · ${machine.ramGiB} GiB · ${machine.os} · Node ${node} · ${commit.slice(0, 7)} · ${date}

${table([
    ['Memories', 'Recall p50, ms', 'p95', 'p99', 'Store, ms', 'Stores/s', 'Cold start, ms', 'Cached start, ms', 'DB bytes/memory', 'Index bytes/memory', 'Links/memory'],
    ...sizes.map((s) => [s.memories, s.recallMs.p50, s.recallMs.p95, s.recallMs.p99, s.storeMs.mean, s.storeMs.perSecond,
      s.coldStartMs.p50, s.cachedStartMs.p50, s.storage.dbBytesPerMemory, s.storage.indexBytesPerMemory, s.linksPerMemory]),
  ])}

${table([
    ['Embedding', 'ms/text', 'Texts/s'],
    ['embed(), one at a time', embedding.embed.mean, embedding.embed.perSecond],
    ['embedBatch()', embedding.embedBatch.msPerText, embedding.embedBatch.perSecond],
  ])}

Model load, not part of any start above: ${sizes[0]!.modelLoadMs.p50} ms (median of ${sizes[0]!.modelLoadMs.count} new processes, files on disk).

- Recall: ${sizes[0]!.recallMs.count} different questions per size after ${WARMUP_QUERIES} to warm up, query embedding included.
- Store: mean of the first ${STORE_SAMPLES} memories (or all, if fewer), one at a time. Embedding texts average ${embedding.averageCharacters} characters.
- Start: median of ${settings['startRuns']} new processes each. Cold has no saved index, cached reads it.
${sizes.filter((s) => s.filledDirectly > 0).map((s) => `- ${s.memories} memories: the first ${FULL_STORE_LIMIT} went through store(), the other ${s.filledDirectly} were written directly with real vectors and automatic links, but without the check for duplicates and contradictions.\n`).join('')}`;
}

function positive(name: string, value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`--${name} must be a positive integer`);
  return number;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      sizes: { type: 'string', default: '10,100' },
      queries: { type: 'string', default: '500' },
      'start-runs': { type: 'string', default: '5' },
      out: { type: 'string' },
      'allow-heavy-load': { type: 'boolean' },
      start: { type: 'string' }, // Internal: the child process of measureStarts.
    },
    allowPositionals: false,
  });
  if (values.start) return startOnce(values.start);

  const configured = Object.keys(process.env).filter((name) => name.startsWith('ENGRAM_'));
  if (configured.length > 0) throw new Error(`This bench measures the default settings. Unset ${configured.join(', ')}`);
  const sizes = values.sizes.split(',').map((size) => positive('sizes', size));
  const queries = positive('queries', values.queries);
  const startRuns = positive('start-runs', values['start-runs']);
  if (Math.max(...sizes) > HEAVY_SIZE && !values['allow-heavy-load'] && process.env['CI'] !== 'true') {
    throw new Error(`Refusing to run: sizes above ${HEAVY_SIZE} load every CPU core and have crashed the host. Pass --allow-heavy-load only on a human's explicit request.`);
  }

  await embed('The model is downloaded and loaded before anything is measured.');
  const embedding = await measureEmbedding(queries);
  const results: SizeResult[] = [];
  for (const size of sizes) {
    console.error(`Measuring ${size} memories`);
    results.push(await measureSize(size, queries, startRuns));
  }
  const { version } = JSON.parse(await readFile(join(__dirname, '../package.json'), 'utf8')) as { version: string };
  const result: Result = {
    version,
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', cwd: __dirname }).trim(),
    date: new Date().toISOString(),
    model: getEmbeddingModelId(),
    node: process.version,
    machine: {
      cpu: os.cpus()[0]!.model, cpus: os.cpus().length, ramGiB: Math.round(os.totalmem() / 2 ** 30),
      os: `${os.type()} ${os.release()} ${os.arch()}`,
    },
    settings: { sizes, queries, startRuns, warmupQueries: WARMUP_QUERIES, storeSamples: STORE_SAMPLES, fullStoreLimit: FULL_STORE_LIMIT, seed: SEED, namespaceMode: 'filter' },
    embedding,
    sizes: results,
  };
  if (values.out) await writeFile(values.out, `${JSON.stringify(result, null, 2)}\n`);
  const report = markdown(result);
  console.log(report);
  if (process.env['GITHUB_STEP_SUMMARY']) await appendFile(process.env['GITHUB_STEP_SUMMARY'], `${report}\n`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
