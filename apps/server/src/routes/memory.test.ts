import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { StoreResult } from '../../../../packages/core/src/NeuralBrain.ts';
import { getDb, schema } from '../../../../packages/core/src/db/index.ts';

vi.mock('@engram-ai-memory/core', () => import('../../../../packages/core/src/index.ts'));
vi.mock('../../../../packages/core/src/embedding/Embedder.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../packages/core/src/embedding/Embedder.ts')>(),
  embed: async () => new Float32Array(384).fill(1),
  embedBatch: async (texts: string[]) => texts.map(() => new Float32Array(384).fill(1)),
}));

const directory = mkdtempSync(join(tmpdir(), 'engram-rest-dedup-'));
let app: FastifyInstance;
let brain: typeof import('../index.ts')['brain'];

beforeAll(async () => {
  vi.stubEnv('ENGRAM_DB_PATH', join(directory, 'test.db'));
  vi.stubEnv('ENGRAM_SYNC_URL', '');
  vi.stubEnv('ENGRAM_DECAY_INTERVAL', '0');
  vi.stubEnv('ENGRAM_DEDUP_THRESHOLD', '0.97');
  vi.stubEnv('ENGRAM_NAMESPACE_MODE', 'none');
  const mod = await import('../index.ts');
  brain = mod.brain;
  await brain.initialize();
  app = await mod.buildApp();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  brain?.shutdown();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it('exposes deduplicated and the existing memory in POST /api/memory', async () => {
  const request = {
    method: 'POST' as const, url: '/api/memory',
    payload: { content: 'The service uses TypeScript', type: 'semantic' },
  };
  const first = await app.inject(request);
  const second = await app.inject(request);
  expect(first.statusCode).toBe(201);
  expect(first.json().deduplicated).toBe(false);
  expect(second.statusCode).toBe(201);
  expect(second.json()).toMatchObject({
    memory: { id: first.json().memory.id }, deduplicated: true,
  });
});

it('POST /api/memory takes the date from which a restored memory holds (A2-15)', async () => {
  const store = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/memory', payload: { type: 'semantic', ...payload } });
  const restored = await store({ content: 'A fact out of a backup', eventAt: '2026-01-10T10:00:00.000Z' });
  expect(restored.statusCode).toBe(201);
  const { id, eventAt, createdAt } = restored.json().memory;
  expect(eventAt).toBe('2026-01-10T10:00:00.000Z');
  expect(createdAt > eventAt).toBe(true);
  expect((await app.inject({ method: 'GET', url: `/api/graph/${id}` })).json().node).toMatchObject({ contentUpdatedAt: eventAt });
  // "Not set" and wrong values, as for every other field.
  expect((await store({ content: 'A fact of today', eventAt: null })).json().memory.eventAt > createdAt).toBe(true);
  expect((await store({ content: 'A fact with a wrong date', eventAt: 'yesterday' })).statusCode).toBe(400);
});

it('POST /api/memory/batch delegates once and preserves fields and positional ids', async () => {
  const storeBatch = vi.spyOn(brain, 'storeBatch');
  const memories = [
    { content: 'Batch service listens on port 4901', type: 'episodic', source: 'import', importance: 0.9,
      tags: ['batch'], concept: 'Batch service' },
    { content: 'Batch service listens on port 4902', type: 'episodic' },
    { content: 'Batch service moved to a new host', type: 'episodic', eventAt: '2026-05-01T10:00:00.000Z' },
  ];
  try {
    const response = await app.inject({ method: 'POST', url: '/api/memory/batch', payload: { memories } });
    expect(response.statusCode).toBe(201);
    expect(storeBatch).toHaveBeenCalledExactlyOnceWith(memories.map((m) => ({ ...m, eventAt: m.eventAt && new Date(m.eventAt) })));
    const results: StoreResult[] = await storeBatch.mock.results[0]!.value;
    expect(response.json()).toEqual({
      count: 3, latencyMs: expect.any(Number), ids: results.map((result) => result.memory.id),
      contradictions: results.filter((result) => result.contradictions.hasContradictions).length,
    });
    expect(results[0]!.memory).toMatchObject({ source: 'import', importance: 0.9, tags: '["batch"]', concept: 'Batch service' });
    expect(results[2]!.memory.eventAt).toBe(memories[2]!.eventAt);
    const wrong = await app.inject({ method: 'POST', url: '/api/memory/batch', payload: { memories: [{ content: 'A wrong date', eventAt: 'yesterday' }] } });
    expect(wrong.statusCode).toBe(400);
  } finally {
    storeBatch.mockRestore();
  }
});

it('POST /api/memory/batch accepts empty batches and retains validation and the 1000 item limit', async () => {
  const empty = await app.inject({ method: 'POST', url: '/api/memory/batch', payload: { memories: [] } });
  expect(empty.statusCode).toBe(201);
  expect(empty.json()).toMatchObject({ count: 0, ids: [], contradictions: 0 });
  for (const memories of [
    [{ content: '' }], [{ content: 'Invalid importance', importance: 2 }],
    Array.from({ length: 1001 }, () => ({ content: 'Too many' })),
  ]) {
    const response = await app.inject({ method: 'POST', url: '/api/memory/batch', payload: { memories } });
    expect(response.statusCode).toBe(400);
  }
});

it('GET /api/memory ANDs exact namespace and global filters with existing filters', async () => {
  expect(brain.getNamespaceMode()).toBe('none');
  const source = 'namespace-list';
  const a = await brain.episodic.store({ content: 'Project A memory', source, namespace: 'A' });
  const b = await brain.episodic.store({ content: 'Project B memory', source, namespace: 'B' });
  const global = await brain.episodic.store({ content: 'Global memory', source });
  for (const [query, expected] of [
    ['', [{ id: a.id, namespace: 'A' }, { id: b.id, namespace: 'B' }, { id: global.id, namespace: null }]],
    ['&namespace=A', [{ id: a.id, namespace: 'A' }]],
    ['&global=true', [{ id: global.id, namespace: null }]],
    ['&namespace=A&global=true', []],
    ['&namespace=a', []],
    ['&namespace=A&type=semantic', []],
  ] as const) {
    const response = await app.inject({ method: 'GET', url: `/api/memory?source=${source}${query}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      count: expected.length,
      memories: expect.arrayContaining(expected.map((memory) => expect.objectContaining({
        id: memory.id, namespace: memory.namespace,
      }))),
    });
  }
});

it('GET /api/memory validates namespace filters with the existing query schema', async () => {
  for (const query of ['global=false', 'global=1', 'global=', 'global=TRUE', 'namespce=A']) {
    const response = await app.inject({ method: 'GET', url: `/api/memory?${query}` });
    expect(response.statusCode).toBe(400);
  }
});

it('GET /api/stats passes through namespace counts and the database path', async () => {
  const stats = await brain.stats();
  const response = await app.inject({ method: 'GET', url: '/api/stats' });
  expect(response.statusCode).toBe(200);
  expect(stats.byNamespace.length).toBeGreaterThan(0);
  expect(response.json()).toMatchObject({
    byNamespace: stats.byNamespace,
    dbPath: join(directory, 'test.db'),
  });
});

it('PATCH delegates an exact id to core and returns the updated memory without its embedding', async () => {
  const memory = await brain.episodic.store({ content: 'Old fact' });
  const update = vi.spyOn(brain, 'updateMemory');
  const payload = { content: 'Corrected fact', importance: 0.8, tags: ['fixed'], concept: 'Fact' };
  try {
    const response = await app.inject({ method: 'PATCH', url: `/api/memory/${memory.id}`, payload });
    expect(response.statusCode).toBe(200);
    expect(update).toHaveBeenCalledWith(memory.id, payload);
    expect(response.json()).toMatchObject({ ...payload, id: memory.id, tags: '["fixed"]' });
    expect(response.json()).not.toHaveProperty('embedding');
  } finally {
    update.mockRestore();
  }
});

it('PATCH returns the same 404 body for unique prefixes, ambiguous, missing, short, and archived ids', async () => {
  const memory = await brain.episodic.store({ content: 'Prefix collision' });
  for (const id of ['12345678-1111-4111-8111-111111111111', '12345678-2222-4222-8222-222222222222']) {
    getDb().insert(schema.memories).values({ ...memory, id }).run();
  }
  await brain.forget(memory.id);
  for (const id of ['12345678-1111', '12345678', '1234567', 'missing-id', memory.id, memory.id.slice(0, 8)]) {
    const response = await app.inject({ method: 'PATCH', url: `/api/memory/${id}`, payload: { content: 'Changed' } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Memory not found' });
  }
});

it('PATCH preserves validation failures', async () => {
  const memory = await brain.episodic.store({ content: 'Validation' });
  for (const payload of [{}, { importance: 2 }, { content: '' }]) {
    const response = await app.inject({ method: 'PATCH', url: `/api/memory/${memory.id}`, payload });
    expect(response.statusCode).toBe(400);
  }
});

it('GET /api/memory filters before exclusively and tags exactly, combined with pagination and scope', async () => {
  const base = { type: 'episodic' as const, content: 'Timeline entry', source: 'timeline', updatedAt: '2026-01-01T00:00:00.000Z' };
  getDb().insert(schema.memories).values([
    { ...base, id: 'timeline-1', createdAt: '2026-01-01T00:00:00.000Z', tags: '["topic"]', namespace: 'A' },
    { ...base, id: 'timeline-2', createdAt: '2026-01-02T00:00:00.000Z', tags: '["topic"]', namespace: 'A' },
    { ...base, id: 'timeline-3', createdAt: '2026-01-03T00:00:00.000Z', tags: '["topic"]', namespace: 'A' },
    { ...base, id: 'timeline-4', createdAt: '2026-01-01T00:00:00.000Z', tags: '["topic-more"]', namespace: 'A' },
    { ...base, id: 'timeline-5', createdAt: '2026-01-01T00:00:00.000Z', tags: '["topic"]', namespace: 'B' },
  ]).run();
  const response = await app.inject({ method: 'GET', url: '/api/memory?source=timeline&namespace=A&tag=topic&before=2026-01-03T00:00:00Z&offset=1&limit=1' });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ count: 1, memories: [{ id: 'timeline-1' }] });
  const timezone = await app.inject({ method: 'GET', url: '/api/memory?source=timeline&namespace=A&tag=topic&before=2026-01-03T02:00:00%2B02:00' });
  expect(timezone.json().memories.map((m: { id: string }) => m.id)).toEqual(['timeline-2', 'timeline-1']);
  for (const query of ['before=bad', 'before=2026-01-01', 'before=2026-01-01T00:00:00Z&before=2026-01-02T00:00:00Z', 'tag=a&tag=b']) {
    expect((await app.inject({ method: 'GET', url: `/api/memory?${query}` })).statusCode).toBe(400);
  }
});

it('treats null optional fields as not set, one by one and in a batch (D-05)', async () => {
  const nulls = { type: null, source: null, tags: null, importance: null, concept: null, namespace: null };
  const one = await app.inject({ method: 'POST', url: '/api/memory', payload: { content: 'Every field sent, one', ...nulls, metadata: null, sessionId: null } });
  expect(one.statusCode, one.body).toBe(201);
  const batch = await app.inject({ method: 'POST', url: '/api/memory/batch', payload: { memories: [{ content: 'Every field sent, batch', ...nulls }] } });
  expect(batch.statusCode, batch.body).toBe(201);
  const plain = await app.inject({ method: 'POST', url: '/api/memory', payload: { content: 'Only the content sent' } });
  const { type, source, tags, importance, namespace } = plain.json().memory;
  for (const id of [one.json().memory.id, batch.json().ids[0]]) {
    expect((await app.inject({ method: 'GET', url: `/api/memory/${id}` })).json()).toMatchObject({
      type, source, tags, importance, namespace, concept: expect.stringContaining('Every field sent'),
    });
  }
  expect((await app.inject({ method: 'POST', url: '/api/memory', payload: { content: null } })).statusCode).toBe(400);
});

it('bulk archive answers an error when the database refused, and skips a memory already gone (D-06)', async () => {
  const a = await brain.episodic.store({ content: 'Bulk archive one' });
  const b = await brain.episodic.store({ content: 'Bulk archive two' });
  const forget = vi.spyOn(brain, 'forget').mockRejectedValueOnce(new Error('database is locked'));
  const request = () => app.inject({ method: 'POST', url: '/api/memory/bulk/archive', payload: { ids: [a.id, b.id] } });
  try {
    expect((await request()).statusCode).toBe(500);
    forget.mockRejectedValueOnce(new Error(`Memory not found: ${a.id}`));
    const retried = await request();
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toEqual({ archived: 1, total: 2 });
  } finally { forget.mockRestore(); }
});

it('bulk tag keeps a tag another writer adds in between (D-19)', async () => {
  const memory = await brain.episodic.store({ content: 'Tagged from two sides', tags: ['first'] });
  const canAccess = vi.spyOn(brain, 'canAccessNamespace').mockImplementationOnce(() => {
    // After the route has read the row, another process pins it.
    getDb().update(schema.memories).set({ tags: '["first","protected"]' }).where(eq(schema.memories.id, memory.id)).run();
    return true;
  });
  try {
    const response = await app.inject({ method: 'POST', url: '/api/memory/bulk/tag', payload: { ids: [memory.id], tag: 'pinned' } });
    expect(response.json()).toEqual({ modified: 1, total: 1 });
  } finally { canAccess.mockRestore(); }
  const row = getDb().select().from(schema.memories).where(eq(schema.memories.id, memory.id)).get()!;
  expect(JSON.parse(row.tags)).toEqual(['first', 'protected', 'pinned']);
});

it('reflection is no longer due once any process stored one after the last memory (D-16)', async () => {
  const status = async () => (await app.inject({ method: 'GET', url: '/api/reflection/status' })).json();
  brain.getReflectionEngine().notifyDecay();
  const before = await status();
  expect(before.due).toBe(true);
  expect(before.counter).toBeGreaterThanOrEqual(before.threshold);
  // Another process: only the store knows about it.
  const base = { type: 'semantic' as const, importance: 0.8, updatedAt: '2099-01-01T00:00:00.000Z' };
  getDb().insert(schema.memories).values({ ...base, id: 'reflection-1', content: 'A finding', source: 'reflection', createdAt: '2099-01-01T00:00:00.000Z' }).run();
  expect(await status()).toMatchObject({ due: false, counter: 0 });
  getDb().insert(schema.memories).values({ ...base, id: 'after-reflection', content: 'Something new', createdAt: '2099-01-02T00:00:00.000Z' }).run();
  expect((await status()).counter).toBe(1);
  getDb().delete(schema.memories).where(inArray(schema.memories.id, ['reflection-1', 'after-reflection'])).run();
});

it('a filter-mode server without a project lists and counts only the global memories (APPS-6)', async () => {
  const shared = await brain.episodic.store({ content: 'Listed in every project' });
  const foreign = await brain.semantic.store({ content: 'A fact of project b', concept: 'b', namespace: '/work/project-b' });
  const mode = vi.spyOn(brain, 'getNamespaceMode').mockReturnValue('filter');
  try {
    for (const query of ['', '&includeGlobal=true']) {
      const ids = (await app.inject({ method: 'GET', url: `/api/memory?limit=200${query}` })).json().memories.map((m: { id: string }) => m.id);
      expect(ids).toContain(shared.id);
      expect(ids).not.toContain(foreign.id);
      const totals = getDb().select().from(schema.memories).all().filter((m) => m.namespace === null && m.archivedAt === null).length;
      expect((await app.inject({ method: 'GET', url: `/api/analytics?days=30${query}` })).json().allTime.total).toBe(totals);
    }
  } finally { mode.mockRestore(); }
});
