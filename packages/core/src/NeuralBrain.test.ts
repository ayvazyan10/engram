import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { NeuralBrain, type StoreInput } from './NeuralBrain.ts';
import { getDb, schema } from './db/index.ts';
import { memoryName } from './memory/statement.ts';
import { decideResolution, statementDate } from './lifecycle/contradictionResolution.ts';
import { DEFAULT_MODEL_ID, embed, getEmbeddingModelId, packFP16, similarityLimits, switchEmbeddingModel, unpackFP16 } from './embedding/Embedder.ts';
import { getDeviceId, resetDeviceId } from './sync/deviceId.ts';
import { recordAppliedMemory } from './retrieval/indexBaseline.ts';

vi.mock('./embedding/Embedder.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('./embedding/Embedder.ts')>(),
  embed: vi.fn(),
  embedBatch: vi.fn(async (texts: string[]) => texts.map(() => vector())),
}));

let brain: NeuralBrain;
let directory: string;

function vector(similarity = 1): Float32Array {
  const result = new Float32Array(384);
  result[0] = similarity;
  result[1] = Math.sqrt(1 - similarity ** 2);
  return result;
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'engram-dedup-'));
  vi.stubEnv('ENGRAM_DEDUP_THRESHOLD', '');
  vi.mocked(embed).mockReset().mockResolvedValue(vector());
  brain = new NeuralBrain({
    dbPath: join(directory, 'test.db'), namespaceMode: 'filter',
    contradictionConfig: { enabled: false },
  });
  await brain.initialize();
});

afterEach(() => {
  brain?.shutdown();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it('deduplicates near-identical content, unions tags, and preserves the existing record', async () => {
  const first = await brain.store({ content: 'The service uses TypeScript', tags: ['api'], importance: 0.4 });
  getDb().update(schema.memories).set({ updatedAt: '2000-01-01', deviceId: 'old-device' })
    .where(eq(schema.memories.id, first.memory.id)).run();
  vi.mocked(embed).mockResolvedValue(vector(0.99));
  const second = await brain.store({
    content: 'The service uses TypeScript.', tags: ['api', 'backend'], importance: 0.9,
  });
  expect(second.deduplicated).toBe(true);
  expect(second.memory).toMatchObject({
    id: first.memory.id, content: first.memory.content, createdAt: first.memory.createdAt,
    importance: 0.9, deviceId: getDeviceId(),
  });
  expect(second.memory.updatedAt).not.toBe('2000-01-01');
  expect(JSON.parse(second.memory.tags)).toEqual(['api', 'backend']);
  expect(getDb().select().from(schema.memories).all()).toHaveLength(1);
  expect(getDb().select().from(schema.memoryConnections).all()).toHaveLength(0);
  const third = await brain.store({ content: first.memory.content, importance: 0.1 });
  expect(third.memory.importance).toBe(0.9);
});

it.each([
  ['The weekly planning takes place on Tuesday', 'The weekly planning takes place on Thursday'],
  ['The user prefers tabs over spaces', 'The user prefers spaces over tabs'],
  ['Status: the importer works', 'Status: the importer works\nThe exporter drops umlauts'],
])('stores a corrected or longer text as its own memory: %s', async (before, after) => {
  await brain.store({ content: before });
  const second = await brain.store({ content: after });
  expect(second.deduplicated).not.toBe(true);
  // Both have the same vector, so the repeat has to find the equal text among them.
  const repeated = await brain.store({ content: `${after} ` });
  expect(repeated).toMatchObject({ deduplicated: true, memory: { id: second.memory.id } });
  expect(getDb().select().from(schema.memories).all().map((m) => m.content)).toEqual([before, after]);
});

it('does not deduplicate numeric contradictions even when contradiction checking is disabled', async () => {
  const first = await brain.store({ content: 'The service listens on port 4901' });
  const second = await brain.store({ content: 'The service listens on port 4902' });
  expect(second.deduplicated).not.toBe(true);
  expect(second.memory.id).not.toBe(first.memory.id);
  expect(getDb().select().from(schema.memories).all()).toHaveLength(2);
});

it('creates one contradiction edge between distinct memories when numeric detection is enabled', async () => {
  brain.updateContradictionConfig({ enabled: true });
  const first = await brain.store({ content: 'The service listens on port 4901' });
  const second = await brain.store({ content: 'The service listens on port 4902' });
  expect(second.deduplicated).not.toBe(true);
  expect(second.memory.id).not.toBe(first.memory.id);
  expect(second.contradictions.hasContradictions).toBe(true);
  const edges = getDb().select().from(schema.memoryConnections).all();
  expect(edges.every((edge) => edge.sourceId !== edge.targetId)).toBe(true);
  expect(edges.filter((edge) => edge.relationship === 'contradicts')).toEqual([
    expect.objectContaining({ sourceId: second.memory.id, targetId: first.memory.id }),
  ]);
});

it('does not deduplicate a different type', async () => {
  const first = await brain.store({ content: 'The service uses TypeScript', type: 'semantic' });
  const second = await brain.store({ content: first.memory.content, type: 'episodic' });
  expect(second.deduplicated).not.toBe(true);
  expect(second.memory.id).not.toBe(first.memory.id);
});

it.each([undefined, 'other'])('does not deduplicate a different namespace: %s', async (namespace) => {
  const first = await brain.store({ content: 'The service uses TypeScript', namespace: 'project' });
  const second = await brain.store({ content: first.memory.content, namespace });
  expect(second.deduplicated).not.toBe(true);
  expect(second.memory.id).not.toBe(first.memory.id);
});

it('ignores archived neighbours', async () => {
  const first = await brain.store({ content: 'The service uses TypeScript' });
  getDb().update(schema.memories).set({ archivedAt: new Date().toISOString() })
    .where(eq(schema.memories.id, first.memory.id)).run();
  const second = await brain.store({ content: first.memory.content });
  expect(second.deduplicated).not.toBe(true);
  expect(second.memory.id).not.toBe(first.memory.id);
});

it('uses the configured threshold', async () => {
  const first = await brain.store({ content: 'The service uses TypeScript' });
  vi.mocked(embed).mockResolvedValue(vector(0.96));
  const second = await brain.store({ content: 'The service uses TypeScript.' });
  expect(second.memory.id).not.toBe(first.memory.id);
  vi.stubEnv('ENGRAM_DEDUP_THRESHOLD', '0.95');
  vi.mocked(embed).mockResolvedValue(vector(0.90));
  const third = await brain.store({ content: second.memory.content });
  expect(third.deduplicated).toBe(true);
  expect(third.memory.id).toBe(second.memory.id);
});

it('does not fall through to a less similar neighbour of the same type', async () => {
  await brain.store({ content: 'The service uses TypeScript', type: 'semantic' });
  vi.mocked(embed).mockResolvedValue(vector(0.98));
  const closest = await brain.store({ content: 'The service uses TypeScript', type: 'episodic' });
  const result = await brain.store({ content: closest.memory.content, type: 'semantic' });
  expect(result.deduplicated).not.toBe(true);
  expect(getDb().select().from(schema.memories).all()).toHaveLength(3);
});

it('checks raw signals even below the contradiction confidence threshold', async () => {
  brain.updateContradictionConfig({ enabled: true, confidenceThreshold: 1 });
  await brain.store({ content: 'The service uses TypeScript' });
  const result = await brain.store({ content: 'The service currently uses TypeScript' });
  expect(result.deduplicated).not.toBe(true);
  expect(result.contradictions.hasContradictions).toBe(false);
});

it.each([
  ['semantic', 'Release: Ship on Friday'],
  ['episodic', 'Ship on Friday'],
  ['procedural', 'Ready → Deploy. Ship on Friday'],
] as const)('updates %s content with its embedding template and refreshes the index', async (type, text) => {
  const { memory } = await brain.store({
    content: 'Ship on Monday', type, concept: 'Release',
    triggerPattern: 'Ready', actionPattern: 'Deploy',
  });
  getDb().update(schema.memories).set({ embeddingModel: 'old-model', deviceId: 'old-device' })
    .where(eq(schema.memories.id, memory.id)).run();
  vi.mocked(embed).mockClear().mockResolvedValue(vector(0));
  const updated = await brain.updateMemory(memory.id.slice(0, 8), {
    content: 'Ship on Friday', importance: 0.8, tags: ['release'],
  });
  expect(embed).toHaveBeenCalledExactlyOnceWith(text);
  expect(updated).toMatchObject({
    id: memory.id, content: 'Ship on Friday', importance: 0.8, tags: '["release"]',
    embeddingDim: 384, embeddingModel: brain.getEmbeddingModel(), deviceId: getDeviceId(),
  });
  expect(unpackFP16(updated.embedding!)).toEqual(vector(0));
  expect(brain.getVectorSearch().search(vector(0), 1, 0.99)[0]?.id).toBe(memory.id);
});

it('re-embeds a semantic concept change, but skips embedding unchanged text and metadata edits', async () => {
  const { memory } = await brain.store({ content: 'Ship on Monday', type: 'semantic', concept: 'Release' });
  vi.mocked(embed).mockClear();
  await brain.updateMemory(memory.id, { content: memory.content, tags: [], importance: 0 });
  expect(embed).not.toHaveBeenCalled();
  const updated = await brain.updateMemory(memory.id, { concept: 'Schedule' });
  expect(embed).toHaveBeenCalledExactlyOnceWith('Schedule: Ship on Monday');
  expect(updated).toMatchObject({ concept: 'Schedule', importance: 0, tags: '[]' });
});

it('rejects ambiguous, short, missing, and wildcard prefixes without changing memories', async () => {
  const { memory } = await brain.store({ content: 'Original' });
  const db = getDb();
  const ids = ['12345678-1111-4111-8111-111111111111', '12345678-2222-4222-8222-222222222222'];
  for (const id of ids) db.insert(schema.memories).values({ ...memory, id }).run();
  for (const id of ['12345678', '1234567', 'missing-id', '1234567%', '1234567_']) {
    await expect(brain.updateMemory(id, { content: 'Changed' })).rejects.toThrow('Memory not found');
    await expect(brain.forget(id)).rejects.toThrow('Memory not found');
  }
  expect(db.select().from(schema.memories).all().every((row) => row.content === 'Original')).toBe(true);
  expect((await brain.updateMemory(ids[0]!, { content: 'Changed' })).id).toBe(ids[0]);
});

it('forgets a prefix and rejects updates to archived memories by full id or prefix', async () => {
  const { memory } = await brain.store({ content: 'Outdated fact' });
  await brain.forget(memory.id.slice(0, 8));
  const archived = getDb().select().from(schema.memories).where(eq(schema.memories.id, memory.id)).get();
  expect(archived?.archivedAt).toBeTruthy();
  expect(brain.getVectorSearch().getIds().has(memory.id)).toBe(false);
  expect(brain.getGraph().getNode(memory.id)).toBeUndefined();
  for (const id of [memory.id, memory.id.slice(0, 8)]) {
    await expect(brain.updateMemory(id, { content: 'Changed' })).rejects.toThrow('Memory not found');
  }
});

it('enforces isolated namespace access for update and forget prefixes', async () => {
  const foreign = await brain.store({ content: 'Private fact', namespace: 'foreign' });
  brain.shutdown();
  brain = new NeuralBrain({
    dbPath: join(directory, 'test.db'), namespaceMode: 'isolated', namespace: 'local',
    contradictionConfig: { enabled: false },
  });
  await brain.initialize();
  for (const id of [foreign.memory.id, foreign.memory.id.slice(0, 8)]) {
    await expect(brain.updateMemory(id, { content: 'Changed' })).rejects.toThrow('Memory not found');
    await expect(brain.forget(id)).rejects.toThrow('Memory not found');
  }
  const local = await brain.store({ content: 'Local fact' });
  expect((await brain.updateMemory(local.memory.id.slice(0, 8), { tags: ['local'] })).tags).toBe('["local"]');
});

it.each(['semantic', 'procedural', 'episodic'] as const)(
  'prefixes recalled %s bullets with the short id and date', async (type) => {
    const { memory } = await brain.store({ content: 'Recall this fact', type, source: 'test' });
    getDb().update(schema.memories).set({
      createdAt: '2026-10-18 12:00:00', eventAt: '2026-10-17T13:00:00.000Z', summary: 'Saved summary',
    }).where(eq(schema.memories.id, memory.id)).run();
    const result = await brain.recall('Recall this fact');
    // The day it is from, not the day it was stored.
    const date = '2026-10-17';
    const source = type === 'episodic' ? '[test] ' : '';
    expect(result.context).toContain(`• [${memory.id.slice(0, 8)} · ${date}] ${source}Saved summary`);
  },
);

it('uses the creation date for an event without eventAt', async () => {
  const { memory } = await brain.store({ content: 'Undated event', type: 'episodic' });
  getDb().update(schema.memories).set({ createdAt: '2026-10-18T12:00:00.000Z', eventAt: null })
    .where(eq(schema.memories.id, memory.id)).run();
  expect((await brain.recall('Undated event')).context).toContain(`• [${memory.id.slice(0, 8)} · 2026-10-18]`);
});

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

it.each(['repeated', 'corrected'])('lets a %s event age from today, not from its first mention', async (how) => {
  const { memory } = await brain.store({ content: 'The importer failed on the customer file' });
  getDb().update(schema.memories).set({ createdAt: daysAgo(20), updatedAt: daysAgo(20) })
    .where(eq(schema.memories.id, memory.id)).run();
  expect((await brain.runDecaySweep(true)).archivedIds).toEqual([memory.id]);
  if (how === 'repeated') await brain.store({ content: memory.content });
  else await brain.updateMemory(memory.id, { content: 'The importer failed on the supplier file' });
  expect((await brain.runDecaySweep(true)).archivedIds).toEqual([]);
});

it('keeps the memory that was corrected last as the newest, and shows the date to the reviewer', async () => {
  brain.updateContradictionConfig({ enabled: true });
  const first = (await brain.store({ content: 'The service listens on port 4901', metadata: { team: 'shop' } })).memory;
  const second = (await brain.store({ content: 'The service listens on port 4902' })).memory;
  getDb().update(schema.memories).set({ createdAt: '2026-01-10T00:00:00.000Z' }).where(eq(schema.memories.id, first.id)).run();
  const corrected = await brain.updateMemory(first.id, { content: 'The service listens on port 4903' });
  const { contentUpdatedAt } = JSON.parse(corrected.metadata) as { contentUpdatedAt: string };
  expect(JSON.parse(corrected.metadata)).toEqual({ team: 'shop', contentUpdatedAt });
  // Tags move updatedAt, but do not make the text any newer.
  await brain.addTag(second.id, 'port');
  const [task] = await brain.getContradictionTasks();
  expect(task!.target).toMatchObject({ id: first.id, createdAt: '2026-01-10T00:00:00.000Z', contentUpdatedAt });
  expect(task!.source).not.toHaveProperty('contentUpdatedAt');
  await brain.completeContradictionCheck(second.id, first.id, 'contradiction');
  expect(await brain.resolveContradiction(second.id, first.id, 'keep_newest'))
    .toMatchObject({ keptId: first.id, archivedId: second.id });
});

/** A memory as it would be had it been stored that many days ago. */
const storedDaysAgo = async (days: number, input: StoreInput) => {
  const at = daysAgo(days);
  const { memory } = await brain.store({ ...input, eventAt: input.eventAt ?? new Date(at) });
  getDb().update(schema.memories).set({ createdAt: at, updatedAt: at })
    .where(eq(schema.memories.id, memory.id)).run();
  return memory;
};
const day = (days: number) => daysAgo(days).slice(0, 10);
const bullets = async (query: string) => (await brain.recall(query, { touch: false })).context.split('\n').filter((line) => line.startsWith('•'));
/** Which of two memories "keep newest" keeps, whichever side the pair names first. */
const newestOf = (a: string, b: string) => {
  const [first, second] = [a, b].map((id) => getDb().select().from(schema.memories).where(eq(schema.memories.id, id)).get()!);
  const { keptId } = decideResolution(first!, second!, 'keep_newest')!;
  expect(decideResolution(second!, first!, 'keep_newest')!.keptId).toBe(keptId);
  return keptId;
};

it.each(['semantic', 'procedural'] as const)('dates and ranks a corrected %s memory by its correction, and finds it by that date (A2-05)', async (type) => {
  const old = await storedDaysAgo(90, { content: 'The staging server listens on port 4901', type });
  const moved = await storedDaysAgo(30, { content: 'The staging server was moved to port 4902', type });
  await brain.updateMemory(old.id, { content: 'The staging server listens on port 4903' });
  // Same similarity and importance: the newer statement comes first.
  expect(await bullets('staging port')).toEqual([
    `• [${old.id.slice(0, 8)} · ${day(0)}] The staging server listens on port 4903`,
    `• [${moved.id.slice(0, 8)} · ${day(30)}] The staging server was moved to port 4902`,
  ]);
  const found = async (options: { since?: string; until?: string }) => (await brain.search('staging port', options)).map((m) => m.id);
  expect(await found({ since: daysAgo(3) })).toEqual([old.id]);
  expect(await found({ until: daysAgo(3) })).toEqual([moved.id]);
  expect((await brain.recall('staging port', { touch: false })).memories.map(({ createdAt, contentUpdatedAt }) => [createdAt.slice(0, 10), contentUpdatedAt?.slice(0, 10)]))
    .toEqual([[day(90), day(0)], [day(30), undefined]]);
});

it('keeps the day of a corrected event and adds the day of the correction', async () => {
  const event = await storedDaysAgo(8, { content: 'Restored the shop database from the backup of web-1' });
  await brain.updateMemory(event.id, { content: 'Restored the shop database from the backup of web-2' });
  expect(await bullets('shop database')).toEqual([
    `• [${event.id.slice(0, 8)} · ${day(8)}, corrected ${day(0)}] Restored the shop database from the backup of web-2`,
  ]);
  expect(await brain.search('shop database', { since: daysAgo(3) })).toEqual([]);
});

it('shows merged events under the day of the newest one, which does not make them newer than a later fact (A2-04)', async () => {
  for (const [i, text] of ['do not arrive', 'still do not arrive', 'do not arrive since Monday'].entries()) {
    await storedDaysAgo(9 - i, { content: `Payment webhooks ${text}` });
  }
  const fact = await storedDaysAgo(5, { content: 'Payment webhooks arrive again', type: 'semantic' });
  const [summary] = await brain.consolidate();
  expect(newestOf(summary!.id, fact.id)).toBe(fact.id);
  expect((await bullets('payment webhooks')).map((line) => line.split('] ')[0])).toEqual([
    `• [${fact.id.slice(0, 8)} · ${day(5)}`, `• [${summary!.id.slice(0, 8)} · ${day(7)}`,
  ]);
});

it('counts a corrected event inside a summary from its correction', async () => {
  const [first] = [await storedDaysAgo(9, { content: 'Release check 1' }), await storedDaysAgo(8, { content: 'Release check 2' }),
    await storedDaysAgo(7, { content: 'Release check 3' })];
  const fact = await storedDaysAgo(5, { content: 'The release is out', type: 'semantic' });
  await brain.updateMemory(first!.id, { content: 'Release check 1, repeated with the new build' });
  const [summary] = await brain.consolidate();
  expect(newestOf(summary!.id, fact.id)).toBe(summary!.id);
});

it('does not take a hidden password for a correction (A2-07)', async () => {
  const old = await storedDaysAgo(60, { content: 'The shop database runs on db1, password: hunter22', type: 'semantic' });
  const current = await storedDaysAgo(30, { content: 'The shop database runs on db7', type: 'semantic' });
  const redacted = await brain.updateMemory(old.id, { content: 'The shop database runs on db1, password: [REDACTED]', redaction: true });
  expect(redacted).toMatchObject({ content: 'The shop database runs on db1, password: [REDACTED]', lastAccessedAt: null, metadata: '{}' });
  expect(newestOf(old.id, current.id)).toBe(current.id);
});

it('takes only a new text for a correction, in every way to update a memory', async () => {
  const { id, content } = await storedDaysAgo(60, { content: 'Backups run at night', type: 'semantic' });
  const date = () => statementDate(getDb().select().from(schema.memories).where(eq(schema.memories.id, id)).get()!).slice(0, 10);
  await brain.updateMemory(id, { content, importance: 0.9, tags: ['ops'], concept: 'Backups' });
  await brain.semantic.update(id, { content, importance: 0.8 });
  await brain.reEmbed(false);
  expect(date()).toBe(day(60));
  await brain.semantic.update(id, { content: 'Backups run at noon' });
  expect(date()).toBe(day(0));
});

it.each(['episodic', 'semantic'] as const)('counts a repeated %s memory from its repetition (A2-16)', async (type) => {
  const content = 'Restored the shop database from the nightly backup';
  const first = await storedDaysAgo(8, { content, type });
  const between = await storedDaysAgo(4, { content: 'The nightly backup of the shop database is broken', type: 'semantic' });
  expect(await brain.store({ content, type })).toMatchObject({ deduplicated: true, memory: { id: first.id } });
  expect((await brain.search('shop database', { since: daysAgo(3) })).map((m) => m.id)).toEqual([first.id]);
  expect((await bullets('shop database')).find((line) => line.includes(first.id.slice(0, 8)))).toContain(` · ${day(0)}] `);
  expect(newestOf(first.id, between.id)).toBe(first.id);
});

it('counts a memory that was corrected and then said again from the last time, but not from an older source', async () => {
  const memory = await storedDaysAgo(9, { content: 'The API runs on port 4901', type: 'semantic' });
  await brain.updateMemory(memory.id, { content: 'The API runs on port 4902' });
  getDb().update(schema.memories).set({ metadata: JSON.stringify({ contentUpdatedAt: daysAgo(6) }) }).where(eq(schema.memories.id, memory.id)).run();
  const between = await storedDaysAgo(3, { content: 'The API runs on port 4903', type: 'semantic' });
  // The same text found in a session of five days ago says nothing about today.
  await brain.store({ content: 'The API runs on port 4902', type: 'semantic', eventAt: new Date(daysAgo(5)) });
  expect(newestOf(memory.id, between.id)).toBe(between.id);
  await brain.store({ content: 'The API runs on port 4902', type: 'semantic' });
  expect(newestOf(memory.id, between.id)).toBe(memory.id);
});

it('an older backup does not replace a mirrored memory file that was corrected since', async () => {
  const file = (content: string, eventAt?: Date): StoreInput => ({
    content, type: 'semantic', source: 'claude-code', eventAt, tags: ['memory-file', 'memory-file:server.md'],
    metadata: { claudeMemoryFile: 'project/memory/server.md' },
  });
  await brain.store(file('The staging server is 10.1.0.7'));
  const { memory } = await brain.store(file('The staging server moved to 10.9.9.9'));
  expect((await brain.store(file('The staging server is 10.1.0.7', new Date(daysAgo(3))))).memory).toEqual(memory);
  // The hook sends no date: the file says it now, also after a clock that ran ahead was put right.
  getDb().update(schema.memories).set({ metadata: JSON.stringify({ ...JSON.parse(memory.metadata), contentUpdatedAt: daysAgo(-1) }) })
    .where(eq(schema.memories.id, memory.id)).run();
  expect((await brain.store(file('The staging server is 10.5.5.5'))).memory).toMatchObject({ id: memory.id, content: 'The staging server is 10.5.5.5' });
});

const mirrored = (content: string, extra: Partial<StoreInput> = {}): StoreInput => ({
  content, type: 'semantic', source: 'claude-code', tags: ['memory-file', 'memory-file:server.md'],
  ...extra, metadata: { claudeMemoryFile: 'project/memory/server.md', ...extra.metadata },
});

it('dates a mirrored memory file by the backup that brings a newer copy of it (CORE-4)', async () => {
  const old = await storedDaysAgo(20, mirrored('The staging server is 10.1.0.7'));
  const decision = await storedDaysAgo(3, { content: 'The staging server is 10.3.3.3 since the move', type: 'semantic' });
  const { memory } = await brain.store(mirrored('The staging server is 10.2.2.2', { eventAt: new Date(daysAgo(8)) }));
  expect(memory).toMatchObject({ id: old.id, content: 'The staging server is 10.2.2.2' });
  expect(statementDate(memory).slice(0, 10)).toBe(day(8));
  expect(newestOf(memory.id, decision.id)).toBe(decision.id);
});

it('keeps the memory files of two computers apart, and those of one computer together (CORE-14)', async () => {
  const live = () => getDb().select().from(schema.memories).all().map((m) => m.content).sort();
  // Mirrored before records had a mark, and last tagged on another computer.
  const { memory } = await brain.store(mirrored('Port 4901'));
  getDb().update(schema.memories).set({ metadata: '{"claudeMemoryFile":"project/memory/server.md"}', deviceId: 'other' }).run();
  expect((await brain.store(mirrored('Port 4902'))).memory.id).toBe(memory.id);
  // A new device id, as after a move, a restore or a reset.
  getDb().update(schema.memories).set({ deviceId: 'other' }).run();
  resetDeviceId();
  const again = await brain.store(mirrored('Port 4903'));
  expect(again).toMatchObject({ deduplicated: true, memory: { id: memory.id } });
  expect(live()).toEqual(['Port 4903']);

  // The same record pulled by another computer, which has its own file of that name.
  getDb().update(schema.memories).set({ metadata: JSON.stringify({ ...JSON.parse(again.memory.metadata), claudeMemoryOrigin: 'laptop' }) }).run();
  const own = await brain.store(mirrored('Port 5000'));
  expect(own.deduplicated).not.toBe(true);
  expect((await brain.store(mirrored('Port 5001'))).memory.id).toBe(own.memory.id);
  // A backup of the other computer finds the record of that computer.
  const theirs = await brain.store(mirrored('Port 4904', { eventAt: new Date(), metadata: { claudeMemoryOrigin: 'laptop' } }));
  expect(theirs.memory.id).toBe(memory.id);
  expect(live()).toEqual(['Port 4904', 'Port 5001']);
});

it('does not overwrite an unmarked memory file with that of another computer from a backup (CORE-14)', async () => {
  await brain.store(mirrored('The laptop is called falcon'));
  getDb().update(schema.memories).set({ metadata: '{"claudeMemoryFile":"project/memory/server.md"}' }).run();
  const metadata = { claudeMemoryOrigin: 'desktop' };
  await brain.store(mirrored('The desktop is called heron', { eventAt: new Date(), metadata }));
  expect(getDb().select().from(schema.memories).all().map((m) => m.content).sort()).toEqual(['The desktop is called heron', 'The laptop is called falcon']);
});

it('counts a fact from the past session or the backup it was taken from (A2-01, A2-15)', async () => {
  const decision = await storedDaysAgo(2, { content: 'The billing API runs on port 4902', type: 'semantic' });
  const fromSession = await brain.store({ content: 'The billing API runs on port 4901', type: 'semantic', eventAt: new Date(daysAgo(3)) });
  expect(newestOf(fromSession.memory.id, decision.id)).toBe(decision.id);
  // A restored correction is stored before the memory it corrects, as the import sorts by creation.
  const corrected = await brain.store({
    content: 'The billing API runs on port 4903', type: 'semantic', eventAt: new Date(daysAgo(90)), metadata: { contentUpdatedAt: daysAgo(1) },
  });
  expect(newestOf(corrected.memory.id, decision.id)).toBe(corrected.memory.id);
  expect((await bullets('billing API')).map((line) => line.split('] ')[0])).toEqual([
    `• [${corrected.memory.id.slice(0, 8)} · ${day(1)}`, `• [${decision.id.slice(0, 8)} · ${day(2)}`, `• [${fromSession.memory.id.slice(0, 8)} · ${day(3)}`,
  ]);
});

it('does not count a backup or notes that are read in again as said again', async () => {
  const fact = await storedDaysAgo(9, { content: 'The API runs on port 4901', type: 'semantic' });
  const decision = await storedDaysAgo(4, { content: 'The API runs on port 4902', type: 'semantic' });
  // 0.20 and 0.21.0 took the event date a moment after the creation date.
  const exported = new Date(Date.parse(fact.eventAt!) + 1);
  for (const again of [{ eventAt: exported }, { source: 'import' }]) {
    const { memory, deduplicated } = await brain.store({ content: fact.content, type: 'semantic', ...again });
    expect(deduplicated).toBe(true);
    expect(memory).toMatchObject({ id: fact.id, eventAt: fact.eventAt, metadata: '{}' });
    expect(newestOf(fact.id, decision.id)).toBe(decision.id);
  }
  const { memory } = await brain.store({ content: 'Stored without a date', type: 'semantic' });
  expect(memory.eventAt).toBe(memory.createdAt);
});

it('still recognises a reflection that was repeated before', async () => {
  const insight = { type: 'pattern' as const, insight: 'Deployments happen late in the evening', relatedMemoryIds: ['a'], confidence: 0.8 };
  const ids = [];
  for (const days of [9, 6, 3]) {
    ids.push((await brain.storeReflection(insight))!.id);
    getDb().update(schema.memories).set({ createdAt: daysAgo(days), eventAt: daysAgo(days) }).run();
  }
  expect(new Set(ids).size).toBe(1);
});

it('lists recent events by the day they happened, also when repeated or restored (A2-16, A2-15)', async () => {
  const repeated = await storedDaysAgo(8, { content: 'Restored the shop database as a test' });
  const between = await storedDaysAgo(5, { content: 'Renewed the certificate' });
  await brain.store({ content: repeated.content });
  const { memory: restored } = await brain.store({ content: 'Moved the office', eventAt: new Date(daysAgo(400)) });
  expect((await brain.episodic.getRecent()).map((m) => m.id)).toEqual([repeated.id, between.id, restored.id]);
  expect((await brain.episodic.getRecent(20, new Date(daysAgo(3)))).map((m) => m.id)).toEqual([repeated.id]);
  getDb().update(schema.memories).set({ source: 'shop' }).run();
  expect((await brain.episodic.getBySource('shop')).map((m) => m.id)).toEqual([repeated.id, between.id, restored.id]);
});

it('never counts an event that is still to come as newer than what was said later', async () => {
  const plan = await storedDaysAgo(4, { content: 'The release is on Friday', eventAt: new Date(Date.now() + 9 * 86_400_000) });
  const moved = await storedDaysAgo(2, { content: 'The release is cancelled', type: 'semantic' });
  expect(newestOf(plan.id, moved.id)).toBe(moved.id);
});

it('leaves a coming event on its day when it is told again, unless a new day is given', async () => {
  const comingUp = (days: number) => new Date(Date.now() + days * 86_400_000);
  const plan = await storedDaysAgo(20, { content: 'The dentist appointment is at ten', eventAt: comingUp(30) });
  const cancelled = await storedDaysAgo(10, { content: 'The dentist appointment is cancelled', type: 'semantic' });
  const again = await brain.store({ content: plan.content });
  expect(again).toMatchObject({ deduplicated: true, memory: { id: plan.id, eventAt: plan.eventAt } });
  expect((await brain.search('dentist', { since: comingUp(1).toISOString() })).map((m) => m.id)).toEqual([plan.id]);
  // It was said again, so it holds from today, but nobody corrected it.
  expect(newestOf(plan.id, cancelled.id)).toBe(plan.id);
  expect((await bullets('dentist')).find((line) => line.includes(plan.id.slice(0, 8)))).toContain(` · ${plan.eventAt!.slice(0, 10)}] `);

  getDb().update(schema.memories).set({ metadata: '{}' }).where(eq(schema.memories.id, plan.id)).run();
  const moved = await brain.store({ content: plan.content, eventAt: comingUp(12) });
  expect(moved.memory).toMatchObject({ id: plan.id, eventAt: expect.stringContaining(comingUp(12).toISOString().slice(0, 10)) });
});

it('keeps the day of coming events when they are merged, and what was said since then stays newer', async () => {
  const eventAt = new Date(Date.now() + 30 * 86_400_000);
  for (const [i, text] of ['starts at nine', "starts at nine o'clock", 'begins at nine'].entries()) {
    await storedDaysAgo(20 - i, { content: `The team meeting in Berlin ${text}`, eventAt });
  }
  const cancelled = await storedDaysAgo(5, { content: 'The team meeting in Berlin is cancelled', type: 'semantic' });
  const [summary] = await brain.consolidate();
  expect(summary!.eventAt).toBe(eventAt.toISOString());
  expect(newestOf(summary!.id, cancelled.id)).toBe(cancelled.id);
  expect((await brain.search('team meeting', { since: new Date(Date.now() + 86_400_000).toISOString() })).map((m) => m.id)).toEqual([summary!.id]);
  expect((await bullets('team meeting')).find((line) => line.includes(summary!.id.slice(0, 8)))).toContain(` · ${eventAt.toISOString().slice(0, 10)}] `);
});

it('does not count a known fact found in an old session as said again', async () => {
  const old = await storedDaysAgo(40, { content: 'The billing API runs on port 4901', type: 'semantic' });
  const decision = await storedDaysAgo(20, { content: 'The billing API runs on port 4902', type: 'semantic' });
  const { memory, deduplicated } = await brain.store({ content: old.content, type: 'semantic', eventAt: new Date(daysAgo(1)), extracted: true });
  expect(deduplicated).toBe(true);
  expect(memory).toMatchObject({ id: old.id, eventAt: old.eventAt, metadata: '{}' });
  expect(newestOf(old.id, decision.id)).toBe(decision.id);
});

it('does not make a raw session newer when its window is closed a second time', async () => {
  const session = { content: 'Session summary: The billing API runs on port 4901', tags: ['session-summary', 'pending-distill'] };
  const { memory: first } = await brain.store(session);
  getDb().update(schema.memories).set({ createdAt: daysAgo(3), eventAt: daysAgo(4) }).run();
  const { memory, deduplicated } = await brain.store(session);
  expect(deduplicated).toBe(true);
  expect(memory.id).toBe(first.id);
  expect(statementDate(memory).slice(0, 10)).toBe(day(4));
});

it('names the open conflicts of a text that is stored again', async () => {
  brain.updateContradictionConfig({ enabled: true });
  const old = (await brain.store({ content: 'The service listens on port 4901', type: 'semantic' })).memory;
  const decision = (await brain.store({ content: 'The service listens on port 4902', type: 'semantic' })).memory;
  const again = async (content: string) => (await brain.store({ content, type: 'semantic' })).contradictions;
  const named = { hasContradictions: true, contradictions: [{ newMemoryId: old.id, existingMemoryId: decision.id, confidence: expect.any(Number), signals: [{ type: 'value_change' }] }] };
  expect(await again(old.content)).toMatchObject(named);
  expect(await again(decision.content)).toMatchObject({ hasContradictions: true, contradictions: [{ newMemoryId: decision.id, existingMemoryId: old.id }] });
  // Confirmed, but still without a choice between the two.
  await brain.completeContradictionCheck(decision.id, old.id, 'contradiction');
  expect(await again(old.content)).toMatchObject(named);
  await brain.resolveContradiction(decision.id, old.id, 'keep_both');
  expect(await again(old.content)).toMatchObject({ hasContradictions: false, contradictions: [] });
});

it('takes the statement stored last when two are from the same date', async () => {
  // Two facts of one past session: the talk began with 4901 and ended with 4902.
  const said = { type: 'semantic' as const, eventAt: new Date(daysAgo(3)) };
  const { memory: first } = await brain.store({ content: 'The mail relay runs on port 4901', ...said });
  const { memory: last } = await brain.store({ content: 'The mail relay runs on port 4902', ...said });
  const store = (id: string, seconds: number) => getDb().update(schema.memories)
    .set({ createdAt: new Date(Date.parse(daysAgo(0)) + seconds * 1000).toISOString() }).where(eq(schema.memories.id, id)).run();
  for (const [id, other] of [[last.id, first.id], [first.id, last.id]] as const) {
    store(id, -1);
    store(other, -2);
    expect(newestOf(first.id, last.id)).toBe(id);
  }
  getDb().update(schema.memories).set({ createdAt: daysAgo(1) }).run();
  expect(newestOf(first.id, last.id)).toBe([first.id, last.id].sort()[1]);
});

it('lists the memories to reflect on by the same date, a correction first', async () => {
  const old = await storedDaysAgo(90, { content: 'Tabs are preferred', type: 'semantic' });
  await storedDaysAgo(30, { content: 'Reviews happen on Monday', type: 'semantic' });
  await storedDaysAgo(20, { content: 'Reviews happen on Friday', type: 'semantic' });
  await brain.updateMemory(old.id, { content: 'Spaces are preferred' });
  await brain.store({ content: 'Taken from an old session', type: 'semantic', eventAt: new Date(daysAgo(60)) });
  brain.getReflectionEngine().updateConfig({ maxMemoriesToAnalyze: 3, minImportance: 0 });
  const [task] = await brain.getReflectionTasks();
  expect(task!.prompt.split('\n').filter((line) => line.startsWith('•'))).toEqual([
    `• [semantic] [${day(0)}]: Spaces are preferred`, `• [semantic] [${day(20)}]: Reviews happen on Friday`,
    `• [semantic] [${day(30)}]: Reviews happen on Monday`,
  ]);
});

it('consolidates every line with the date and tags of the sources, and leaves long groups alone', async () => {
  const lines = Array.from({ length: 12 }, (_, i) => `Fact ${i}: ok`);
  for (const [i, part] of [lines.slice(0, 4), lines.slice(4, 8), lines.slice(8)].entries()) {
    await brain.store({ content: part.join('\n'), tags: ['call', `call-${i}`, 'auto-stored'], eventAt: new Date(`2026-06-0${i + 1}T10:00:00Z`) });
  }
  const [summary] = await brain.consolidate();
  // An empty line shows where an event of several lines ends.
  expect(summary!.content.split('\n').filter(Boolean).sort()).toEqual([...lines].sort());
  expect(summary!.eventAt).toBe('2026-06-03T10:00:00.000Z');
  expect((JSON.parse(summary!.tags) as string[]).sort()).toEqual(['call', 'call-0', 'call-1', 'call-2', 'consolidated']);

  for (const name of ['Anna', 'Boris', 'Clara']) await brain.store({ content: `${name}: ${'details '.repeat(25)}` });
  expect(await brain.consolidate()).toEqual([]);
  expect(getDb().select().from(schema.memories).all().filter((m) => m.type === 'episodic' && !m.archivedAt)).toHaveLength(3);
});

it('merges events as they were told, in their order, so the last one still counts (A2-14)', async () => {
  const check = (web1: string, web2: string) => `Evening check of the servers\nweb-1: ${web1}\nweb-2: ${web2}`;
  // Told in another order than they happened, and the first state comes back at the end.
  for (const [day, content] of [[3, check('down', 'ok')], [1, check('ok', 'ok')], [2, check('ok', 'down')], [4, check('ok', 'ok')]] as const) {
    getDb().insert(schema.memories).values({
      id: `check-${day}`, type: 'episodic', content, embedding: packFP16(vector()), embeddingDim: 384, embeddingModel: getEmbeddingModelId(),
      eventAt: `2026-06-0${day}T20:00:00.000Z`, createdAt: daysAgo(20 - day), updatedAt: daysAgo(20 - day),
    }).run();
  }
  const [summary] = await brain.consolidate();
  expect(summary!.content).toBe([check('ok', 'down'), check('down', 'ok'), check('ok', 'ok')].join('\n\n'));
  expect(summary!.eventAt).toBe('2026-06-04T20:00:00.000Z');
});

it('merges events with the names they were stored under (A2-02, A2-14)', async () => {
  for (const [i, concept] of ['web-1', 'web-2', 'web-3'].entries()) {
    await storedDaysAgo(9 - i, { content: 'Restarted after an update', concept });
  }
  const [summary] = await brain.consolidate();
  expect(summary!.content).toBe('web-1: Restarted after an update\nweb-2: Restarted after an update\nweb-3: Restarted after an update');
  expect(await bullets('restarted')).toEqual([`• [${summary!.id.slice(0, 8)} · ${day(7)}] ${summary!.content.split('\n')[0]}`]);
});

it.each<[string, Partial<StoreInput>, Partial<StoreInput>]>([
  ['fact with another name', { type: 'semantic', concept: 'web-1' }, { type: 'semantic', concept: 'web-2' }],
  ['event with another name', { type: 'episodic', concept: 'web-1' }, { type: 'episodic', concept: 'web-2' }],
  ['rule with another trigger', { type: 'procedural', triggerPattern: 'the disk of web-1 is full', actionPattern: 'Clean it' }, { type: 'procedural', triggerPattern: 'the disk of web-2 is full', actionPattern: 'Clean it' }],
  ['rule with another action', { type: 'procedural', triggerPattern: 'the disk is full', actionPattern: 'Clean it' }, { type: 'procedural', triggerPattern: 'the disk is full', actionPattern: 'Replace it' }],
  ['fact that got a name', { type: 'semantic' }, { type: 'semantic', concept: 'web-2' }],
])('stores the same text again for a %s, and only that (A2-08, B2-11)', async (_, first, second) => {
  const content = 'Runs Debian 12 with nginx in front of two Node processes';
  const one = await brain.store({ content, ...first });
  const two = await brain.store({ content, ...second });
  expect(two.deduplicated).toBeUndefined();
  expect(await brain.store({ content, ...first })).toMatchObject({ deduplicated: true, memory: { id: one.memory.id } });
  expect(await brain.store({ content: `${content}.`, ...second })).toMatchObject({ deduplicated: true, memory: { id: two.memory.id } });
  // Both are told, each with what tells them apart.
  expect(new Set((await bullets('Debian')).map((line) => line.split('] ').at(-1))).size).toBe(2);
});

it('takes a name the text begins with for the same statement as the text alone', async () => {
  const { memory } = await brain.store({ content: 'web-1 runs Debian 12', type: 'semantic' });
  expect(await brain.store({ content: 'web-1 runs Debian 12', type: 'semantic', concept: 'web-1' })).toMatchObject({ deduplicated: true, memory: { id: memory.id } });
  await brain.updateMemory(memory.id, { concept: '' });
  expect(await brain.store({ content: 'web-1 runs Debian 12', type: 'semantic' })).toMatchObject({ deduplicated: true, memory: { id: memory.id } });
});

it('leaves out front matter marks and labels cut inside a Markdown path, including older labels', async () => {
  const content = '---\nname: ports\ndescription: Which ports the servers use\n---\nThe API listens on 3000.';
  const { memory } = await brain.store({ type: 'semantic', source: 'claude-code', content });
  expect(memory.concept).toBeNull();
  expect(memoryName({ content, concept: '---' })).toBeUndefined();
  expect(memoryName({ content, concept: '東京' })).toBe('東京');
  expect(memoryName({ content, concept: '42' })).toBe('42');
  const path = '- `/src/' + 'a'.repeat(70) + '` holds the tests';
  expect(memoryName({ content: path, concept: path.slice(0, 60) })).toBeUndefined();
});

it('recalls a named memory with its name, once (A2-02, B2-10)', async () => {
  const texts = async () => (await bullets('servers')).map((line) => line.replace(/^• \[[^\]]*\] /, '')).sort();
  await brain.store({ type: 'semantic', concept: 'web-1', content: 'May be restarted at any time' });
  await brain.store({ type: 'semantic', concept: 'web-2', content: 'web-20 is its spare' });
  await brain.store({ type: 'semantic', concept: 'web-3', content: '**Web-3** never restarts' });
  await brain.store({ type: 'semantic', content: 'User: a text that got its label from Engram' });
  await brain.store({ type: 'procedural', triggerPattern: 'the disk is full', actionPattern: 'Clean /var/log', content: 'Clean /var/log and tell Anna' });
  await brain.store({ type: 'procedural', triggerPattern: 'a deploy fails', actionPattern: 'roll back', content: 'When a deploy fails, roll back.' });
  expect(await texts()).toEqual([
    '**Web-3** never restarts', 'User: a text that got its label from Engram', 'When a deploy fails, roll back.',
    'the disk is full → Clean /var/log: Clean /var/log and tell Anna', 'web-1: May be restarted at any time', 'web-2: web-20 is its spare',
  ]);
  const { context, items, memories } = await brain.recall('servers', { touch: false }).then(async (r) => ({ ...r, ...await brain.explainRecall('servers') }));
  // The dashboard finds a passage by its offset and length.
  for (const item of items) expect(context[item.offset! + context.slice(item.offset!).indexOf('] ') + 2 + item.chars]).toBe('\n');
  expect(memories.find((m) => m.content.startsWith('May be'))).toMatchObject({ concept: 'web-1' });
});

it('tells no label of a text that a memory no longer has, and no name of one event for a merged summary', async () => {
  const add = (id: string, values: Partial<typeof schema.memories.$inferInsert>) => getDb().insert(schema.memories).values({
    id, type: 'semantic', content: '', embedding: packFP16(vector()), embeddingDim: 384, embeddingModel: getEmbeddingModelId(), updatedAt: day(0), createdAt: daysAgo(1), ...values,
  }).run();
  // As 0.12.1 left a corrected memory, and as 0.21.0 merged three named events.
  add('corrected', { concept: 'API runs on port 3000', content: 'API runs on port 4000.', createdAt: '2026-11-01T10:00:00.000Z' });
  add('merged', { concept: 'web-1', content: 'Backup done\nBackup failed', source: 'consolidation' });
  await brain.syncIndexFromStore();
  expect((await bullets('API')).map((line) => line.split('] ').at(-1)).sort()).toEqual(['API runs on port 4000.', 'Backup done']);
  // Said again, the corrected one is known, and no row was changed.
  expect(await brain.store({ type: 'semantic', content: 'API runs on port 4000' })).toMatchObject({ deduplicated: true, memory: { id: 'corrected', concept: 'API runs on port 3000' } });
});

it('gives a corrected text its new label in every way to update a memory', async () => {
  const label = async (concept: string | undefined, update: (id: string, content: string) => Promise<unknown>) => {
    const { memory: { id } } = await brain.store({ type: 'semantic', content: 'Backups are kept for 30 days', concept });
    await update(id, 'Backups are kept for 7 days');
    const row = getDb().select().from(schema.memories).where(eq(schema.memories.id, id)).get()!;
    expect(brain.getGraph().getNode(id)?.concept).toBe(row.concept);
    await brain.forget(id);
    return row.concept;
  };
  for (const update of [
    (id: string, content: string) => brain.updateMemory(id, { content }), (id: string, content: string) => brain.semantic.update(id, { content }),
  ]) {
    expect(await label(undefined, update)).toBe('Backups are kept for 7');
    expect(await label('web-1', update)).toBe('web-1');
  }
});

it('hands a possible conflict out with the names of both sides (A2-02)', async () => {
  brain.updateContradictionConfig({ enabled: true });
  await brain.store({ type: 'semantic', concept: 'web-1', content: 'The API listens on port 4901.' });
  await brain.store({ type: 'semantic', concept: 'web-2', content: 'The API listens on port 4902.' });
  const [task] = await brain.getContradictionTasks();
  expect(task).toMatchObject({ source: { concept: 'web-2' }, target: { concept: 'web-1' } });
  brain.getReflectionEngine().updateConfig({ minImportance: 0 });
  await brain.store({ type: 'semantic', content: 'A third one' });
  const prompt = (await brain.getReflectionTasks())[0]!.prompt;
  expect(prompt).toContain(': web-1: The API listens on port 4901.');
  expect(prompt).toContain(': A third one');
});

it('names the project of a memory where several projects are read (A2-11)', async () => {
  const content = 'The API listens on port 4901.';
  for (const namespace of ['/code/shop', '/code/blog', null]) await brain.store({ content, type: 'semantic', namespace });
  const heads = async (options?: Parameters<NeuralBrain['recall']>[1]) => (await brain.recall('port', { touch: false, ...options })).context
    .split('\n').filter((line) => line.startsWith('•')).map((line) => /^• \[\w{8} · [\d-]{10}(.*?)\] The API/.exec(line)![1]).sort();
  // The same words in two projects are two statements.
  expect(await heads({ crossNamespace: true })).toEqual(['', ' · /code/blog', ' · /code/shop']);
  expect((await brain.recall('port', { touch: false, crossNamespace: true })).memories.map((m) => m.namespace).sort()).toEqual(['/code/blog', '/code/shop', undefined]);
  expect(await heads()).toEqual(['']);
  expect(await heads({ crossNamespace: true, namespace: '/code/shop' })).toEqual(['']);
  expect((await brain.explainRecall('port', { crossNamespace: true })).context).toContain('· /code/shop] The API');
  const chunks = [];
  for await (const chunk of brain.recallStream('port', { crossNamespace: true })) chunks.push('contextSoFar' in chunk ? chunk.contextSoFar : chunk.context);
  for (const text of chunks.slice(-2)) expect(text).toContain('· /code/shop] The API');
  brain.shutdown();
  brain = new NeuralBrain({ dbPath: join(directory, 'test.db'), contradictionConfig: { enabled: false } });
  await brain.initialize();
  expect(await heads()).toEqual(['', ' · /code/blog', ' · /code/shop']);
});

it('archives a memory in favour of another one only while that one is there (D2-03)', async () => {
  const [a, b] = [await brain.store({ content: 'One' }), await brain.store({ content: 'Two' })].map((r) => r.memory.id) as [string, string];
  await brain.forget(a);
  await expect(brain.forget(b, a)).rejects.toThrow(`Memory not found: ${a}`);
  expect(brain.resolveMemoryId(b)).toBe(b);
  const { memory: c } = await brain.store({ content: 'Three' });
  await brain.forget(b, c.id);
  expect(brain.resolveMemoryId(b)).toBeUndefined();
});

it('leaves pinned, protected and waiting memories out of a manual consolidation', async () => {
  for (const tag of ['pinned', 'protected', 'pending-distill', 'other', 'another']) {
    await brain.store({ content: `Note about ${tag}`, tags: [tag] });
  }
  expect(await brain.consolidate()).toEqual([]);
  expect((await brain.consolidate(2)).map((m) => m.content.split('\n').sort())).toEqual([['Note about another', 'Note about other']]);
});

it('answers other requests during a sweep and a re-embed', async () => {
  for (let i = 0; i < 5; i++) await brain.store({ content: `Old event ${i}` });
  getDb().update(schema.memories).set({ createdAt: daysAgo(60), updatedAt: daysAgo(60) }).run();
  for (const work of [() => brain.reEmbed(false, 1), () => brain.runDecaySweep()]) {
    let turns = 0;
    let running = true;
    const count = () => { turns++; if (running) setImmediate(count); };
    setImmediate(count);
    await work();
    running = false;
    expect(turns).toBeGreaterThanOrEqual(4);
  }
});

it('finishes a re-embed with a new model while searches run', async () => {
  const actual = await vi.importActual<typeof import('./embedding/Embedder.ts')>('./embedding/Embedder.ts');
  const model = brain.getEmbeddingModel();
  for (let i = 0; i < 4; i++) await brain.store({ content: `Memory ${i}` });
  try {
    actual.switchEmbeddingModel('Xenova/all-MiniLM-L12-v2');
    const work = brain.reEmbed(true, 1);
    await brain.search('Memory');
    expect(await work).toMatchObject({ processed: 4, failed: 0 });
    expect(brain.getEmbeddingModel()).toBe('Xenova/all-MiniLM-L12-v2');
  } finally {
    actual.switchEmbeddingModel(model);
  }
});

it('edits a memory that holds half an emoji instead of retrying for good', async () => {
  // SQLite returns half an emoji as other characters, so the stored text never equals the one read.
  const { memory } = await brain.store({ content: 'The release party is on Friday \ud83d', type: 'semantic', concept: 'Party \ud83d' });
  let calls = 0;
  vi.mocked(embed).mockImplementation(async () => {
    if (++calls > 5) throw new Error('the edit is retried without end');
    return vector(0.9);
  });
  const edited = await brain.updateMemory(memory.id, { content: 'The release party is on Monday' });
  expect(edited.content).toBe('The release party is on Monday');
  expect(calls).toBe(1);

  // A concurrent edit is still noticed: the vector must belong to the text that is stored.
  calls = 0;
  vi.mocked(embed).mockImplementation(async () => {
    if (++calls === 1) getDb().update(schema.memories).set({ concept: 'Office \ud83d' }).where(eq(schema.memories.id, memory.id)).run();
    return vector(0.8);
  });
  await brain.updateMemory(memory.id, { content: 'The release party is on Tuesday' });
  expect(calls).toBe(2);
});

it('re-embeds a memory that holds half an emoji', async () => {
  const { memory } = await brain.store({ content: 'The release party is on Friday \ud83d' });
  getDb().update(schema.memories).set({ embeddingModel: 'other/model' }).where(eq(schema.memories.id, memory.id)).run();
  expect(await brain.reEmbed()).toMatchObject({ total: 1, processed: 1, failed: 0 });
});

it('never cuts the automatic label through an emoji', async () => {
  const content = `${'a'.repeat(59)}😀 is how the long build name of the release starts`;
  const { memory } = await brain.store({ content });
  expect(memory.concept).toBe('a'.repeat(59));
  // A label that an earlier version cut through the emoji still follows the text.
  getDb().update(schema.memories).set({ concept: `${'a'.repeat(59)}\ud83d` }).where(eq(schema.memories.id, memory.id)).run();
  expect((await brain.updateMemory(memory.id, { content: 'The build has a short name' })).concept).toBe('The build has a short');
});

it('starts a new isolated project on the model that the rest of the store uses', async () => {
  const usual = getEmbeddingModelId();
  const former = 'Xenova/bge-small-en-v1.5';
  const isolated = (namespace: string) => new NeuralBrain({ dbPath: join(directory, 'test.db'), namespaceMode: 'isolated', namespace });
  try {
    await brain.store({ content: 'The shop uses Stripe for payments.', type: 'semantic', namespace: '/code/shop' });
    getDb().update(schema.memories).set({ embeddingModel: former }).run();
    brain.shutdown();
    const shop = isolated('/code/shop');
    await shop.initialize();
    expect(await shop.search('payments')).toHaveLength(1);

    switchEmbeddingModel(usual); // another process
    const blog = isolated('/code/blog');
    await blog.initialize();
    const { memory } = await blog.store({ content: 'The blog is published with Hugo.', type: 'semantic' });
    expect(memory.embeddingModel).toBe(former);
    expect(await shop.search('payments')).toHaveLength(1);

    // A project that already has memories keeps its own model.
    getDb().update(schema.memories).set({ embeddingModel: usual }).where(eq(schema.memories.id, memory.id)).run();
    blog.shutdown();
    // One process has one model: opened beside the shop, the blog would leave it without a hit.
    await expect(blog.initialize()).rejects.toThrow(`embedded with ${former}`);
    expect(await shop.search('payments')).toHaveLength(1);
    shop.shutdown();
    await blog.initialize();
    expect(blog.getEmbeddingModel()).toBe(usual);
    blog.shutdown();
  } finally {
    switchEmbeddingModel(usual);
  }
});

it('reads a memory of another project by its id only when asked to read across projects (CORE-2)', async () => {
  const { memory } = await brain.store({ content: 'The blog is published with Hugo', namespace: '/code/blog' });
  brain.shutdown();
  brain = new NeuralBrain({ dbPath: join(directory, 'test.db'), namespaceMode: 'filter', namespace: '/code/shop' });
  await brain.initialize();
  expect(brain.resolveMemoryId(memory.id)).toBeUndefined();
  expect(brain.resolveMemoryId(memory.id.slice(0, 8), true)).toBe(memory.id);
  await expect(brain.updateMemory(memory.id, { content: 'Changed' })).rejects.toThrow('not found');
});

it('semantic.update refuses a forgotten memory and drops the summary of the old text (CORE-7)', async () => {
  const { memory } = await brain.store({ content: 'The gateway listens on port 4901', type: 'semantic' });
  await brain.updateMemory(memory.id, { summary: 'Gateway: 4901' });
  await brain.semantic.update(memory.id, { content: 'The gateway listens on port 5000' });
  expect(getDb().select().from(schema.memories).get()).toMatchObject({ content: 'The gateway listens on port 5000', summary: null });
  await brain.forget(memory.id);
  await expect(brain.semantic.update(memory.id, { content: 'The gateway is gone' })).rejects.toThrow('not found');
  await expect(brain.semantic.update(memory.id, { importance: 0.9 })).rejects.toThrow('not found');
  expect(brain.getVectorSearch().size).toBe(0);
});

it('takes in more pulled memories at once than SQLite has variables (CORE-8)', async () => {
  await brain.store({ content: 'A note of this computer' });
  const db = getDb();
  db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 32770)
    INSERT INTO memories (id, type, content) SELECT 'pulled-' || i, 'semantic', '' FROM n`);
  for (let i = 1; i <= 32_770; i++) recordAppliedMemory(db, `pulled-${i}`);
  await expect(brain.syncIndexFromStore()).resolves.toBeGreaterThanOrEqual(0);
  expect(await brain.search('note')).toHaveLength(1);
});

it('gives the summary of the same events the same id on every computer (CORE-12)', async () => {
  const merge = async (ids: string[], sync?: () => Promise<void>) => {
    brain.shutdown();
    brain = new NeuralBrain({ dbPath: join(directory, `${ids.join('')}${sync ? '' : '-by-hand'}.db`), namespaceMode: 'none' });
    await brain.initialize();
    const at = daysAgo(2);
    for (const id of ids) {
      getDb().insert(schema.memories).values({
        id, type: 'episodic', content: `Release check ${id}`, importance: 0.9, tags: '[]', metadata: '{}', accessCount: 50,
        embedding: packFP16(vector()), embeddingDim: 384, embeddingModel: getEmbeddingModelId(), createdAt: at, updatedAt: at, lastAccessedAt: at,
      }).run();
    }
    const result = sync ? await brain.runDecaySweepIfDue(sync) : await brain.runDecaySweep();
    expect(result!.newSemanticIds).toHaveLength(1);
    return result!.newSemanticIds[0];
  };
  const synced = async () => {};
  const first = await merge(['a', 'b', 'c'], synced);
  expect(await merge(['c', 'a', 'b'], synced)).toBe(first);
  // Started by hand it may run on an old copy, and must not win over a corrected summary.
  expect(await merge(['a', 'b', 'c'])).not.toBe(first);
});

it.each([getEmbeddingModelId(), DEFAULT_MODEL_ID])('takes the cosine limits of %s, unless somebody set one', async (model) => {
  const before = getEmbeddingModelId();
  brain.shutdown();
  switchEmbeddingModel(model);
  try {
    const open = () => new NeuralBrain({ dbPath: join(directory, 'limits.db'), namespaceMode: 'filter' });
    brain = open();
    await brain.initialize();
    const limits = similarityLimits(model);
    const { memory } = await brain.store({ content: 'The service uses TypeScript', type: 'procedural' });
    const at = (similarity: number) => vi.mocked(embed).mockResolvedValue(vector(similarity));
    const found = async (limit: number, find: () => Promise<unknown[]>) => {
      at(limit - 0.01);
      const below = (await find()).length;
      at(limit + 0.01);
      return [below, (await find()).length];
    };
    expect(await found(limits.search, () => brain.search('language'))).toEqual([0, 1]);
    expect(await found(limits.recall, async () => (await brain.recall('language')).memories)).toEqual([0, 1]);
    expect(await found(limits.trigger, () => brain.procedural.getByTrigger('language'))).toEqual([0, 1]);
    at(limits.search - 0.01);
    expect(await brain.search('language', { threshold: 0.01 })).toHaveLength(1);

    const linked = () => getDb().select().from(schema.memoryConnections).all().length;
    at(limits.link - 0.01);
    await brain.forget((await brain.store({ content: 'The garden needs water' })).memory.id);
    expect(linked()).toBe(0);
    at(limits.link + 0.01);
    await brain.forget((await brain.store({ content: 'The garden needs rain' })).memory.id);
    expect(linked()).toBe(1);

    const same = { content: memory.content, type: 'procedural' } as const;
    at(limits.merge + 0.01);
    expect((await brain.store(same)).deduplicated).toBe(true);
    at(limits.merge - 0.01);
    expect((await brain.store(same)).deduplicated).not.toBe(true);

    // A policy saved for another reason must not fix the limit of the model it was saved with.
    brain.updateDecayPolicy({ halfLifeDays: 9 });
    expect(brain.getDecayPolicy().consolidation.similarityThreshold).toBe(limits.consolidation);
    expect(brain.getContradictionConfig().similarityThreshold).toBe(limits.contradiction);
    expect(getDb().select().from(schema.localMeta).where(eq(schema.localMeta.key, 'decay_policy')).get()!.value)
      .not.toContain('similarityThreshold');
    brain.updateDecayPolicy({ consolidation: { similarityThreshold: 0.77 } });
    brain.updateContradictionConfig({ similarityThreshold: 0.78 });
    brain.updateContradictionConfig({ confidenceThreshold: 0.5 });
    expect(brain.getContradictionConfig().similarityThreshold).toBe(0.78);
    brain.shutdown();
    brain = open();
    await brain.initialize();
    expect(brain.getDecayPolicy()).toMatchObject({ halfLifeDays: 9, consolidation: { similarityThreshold: 0.77 } });
  } finally {
    switchEmbeddingModel(before);
  }
});

it('consolidates at the limit of the model', async () => {
  const { consolidation } = similarityLimits();
  const episodes = async (similarity: number) => {
    for (const [i, close] of [1, similarity, similarity].entries()) {
      vi.mocked(embed).mockResolvedValue(vector(close));
      await brain.store({ content: `Walk ${similarity} number ${i}` });
    }
  };
  await episodes(consolidation - 0.01);
  // The two that are alike keep each other company, and two are too few.
  expect(await brain.consolidate()).toHaveLength(0);
  expect(await brain.consolidate(3, consolidation - 0.02)).toHaveLength(1);
});

it('keeps an existing store on its model and names the new default', async () => {
  const before = getEmbeddingModelId();
  await brain.store({ content: 'The service uses TypeScript' });
  brain.shutdown();
  // What a start of this version does before it opens a store.
  switchEmbeddingModel(DEFAULT_MODEL_ID);
  const messages = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    brain = new NeuralBrain({ dbPath: join(directory, 'test.db') });
    await brain.initialize();
    expect(brain.getEmbeddingModel()).toBe(before);
    expect(await brain.search('language')).toHaveLength(1);
    expect(messages.mock.calls.flat().join('\n')).toContain(`Existing embeddings use ${before}; keeping it. To move to ${DEFAULT_MODEL_ID}`);
  } finally {
    messages.mockRestore();
    switchEmbeddingModel(before);
  }
});
