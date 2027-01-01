import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { getDb, schema } from '../../../../packages/core/src/db/index.ts';
import { DEFAULT_MODEL_ID, embed, packFP16, switchEmbeddingModel } from '../../../../packages/core/src/embedding/Embedder.ts';
import { tiersFor } from '../security/rateLimit.js';
import { memoryStatement } from '../../../../packages/core/src/memory/statement.ts';
import { compareTexts } from '../../../web/src/lib/dates.ts';
import { namedText } from '../../../web/src/lib/plainText.ts';

vi.mock('@engram-ai-memory/core', () => import('../../../../packages/core/src/index.ts'));
vi.mock('../../../../packages/core/src/embedding/Embedder.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../packages/core/src/embedding/Embedder.ts')>(),
  embed: vi.fn(async () => new Float32Array(384).fill(0.5)),
}));
const directory = mkdtempSync(join(tmpdir(), 'engram-review-'));
let app: FastifyInstance;
let brain: typeof import('../index.js')['brain'];
let buildApp: typeof import('../index.js')['buildApp'];
const headers = { 'x-api-key': 'review-test-key' };
const secret = 'ghp_AbCdEf0123456789AbCdEf0123456789AbCdEf12';
const aiSecret = 'sk-ant-api03-S3cretAbCdEf0123456789Qwerty';
const now = '2026-10-01T00:00:00.000Z';

beforeAll(async () => {
  vi.stubEnv('ENGRAM_DB_PATH', join(directory, 'test.db'));
  vi.stubEnv('ENGRAM_SYNC_URL', '');
  vi.stubEnv('ENGRAM_DECAY_INTERVAL', '0');
  vi.stubEnv('ENGRAM_API_KEY', 'review-test-key');
  vi.stubEnv('ENGRAM_NAMESPACE_MODE', 'none');
  vi.stubEnv('ENGRAM_NAMESPACE', '');
  ({ brain, buildApp } = await import('../index.js'));
  switchEmbeddingModel('Xenova/paraphrase-multilingual-MiniLM-L12-v2');
  await brain.initialize();
});
beforeEach(async () => {
  await app?.close();
  vi.restoreAllMocks();
  const db = getDb();
  db.delete(schema.memoryConnections).run();
  db.delete(schema.memories).run();
  db.delete(schema.localMeta).where(eq(schema.localMeta.key, 'review.dismissed.v1')).run();
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await brain?.shutdown();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
function memory(id: string, values: Partial<typeof schema.memories.$inferInsert> = {}) {
  getDb().insert(schema.memories).values({ id, content: 'shared words first', type: 'episodic', importance: 0.7, createdAt: '2020-01-01T00:00:00.000Z', updatedAt: now, ...values }).run();
}
function edge(id: string, sourceId: string, targetId: string, values: Partial<typeof schema.memoryConnections.$inferInsert> = {}) {
  getDb().insert(schema.memoryConnections).values({ id, sourceId, targetId, relationship: 'relates_to', strength: 0.95, metadata: JSON.stringify({ status: 'confirmed' }), ...values }).run();
}
function get(url: string) { return app.inject({ method: 'GET', url, headers }); }
function post(url: string, payload: unknown) { return app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(payload) }); }

describe('Review API', () => {
  it('returns all queue shapes, counts, stable fingerprints and pages', async () => {
    memory('a', { content: `shared ${secret}`, concept: aiSecret, summary: `token=${secret}` });
    memory('b', { content: `shared ${secret}` }); memory('c');
    edge('dup1', 'a', 'b'); edge('dup2', 'b', 'c'); edge('weak', 'a', 'c', { strength: 0.949 });
    edge('contra', 'a', 'b', { relationship: 'contradicts', strength: 0.8 });
    const summary = (await get('/api/review/summary')).json();
    expect(summary).toMatchObject({ contradictions: 1, duplicates: 2, fading: 3, secrets: 2, fingerprint: expect.any(String) });
    expect((await get('/api/review/summary')).json()).toEqual(summary);
    for (const queue of ['contradictions', 'duplicates', 'fading', 'secrets']) {
      const response = await get(`/api/review/${queue}?limit=1&offset=0`);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).not.toContain(secret); expect(response.body).not.toContain(aiSecret);
      expect(response.json().items).toHaveLength(1);
      expect(response.json().total).toBe(summary[queue]);
      expect((await get(`/api/review/${queue}?offset=100`)).json()).toEqual({ total: summary[queue], items: [] });
    }
    const duplicates = (await get('/api/review/duplicates')).json();
    expect(duplicates.items[0]).toMatchObject({ kind: 'pair', edgeId: 'dup1', strength: 0.95, sharedWordRatio: 1, a: { content: 'shared [REDACTED]', concept: '[REDACTED]' } });
    const secrets = (await get('/api/review/secrets')).json();
    expect(secrets.items[0]).toMatchObject({ kind: 'single', reason: 'possible-secret', retention: expect.any(Number), findings: expect.arrayContaining([expect.objectContaining({ rule: 'github-token', field: 'content', start: 7, end: 7 + secret.length, length: secret.length, preview: expect.stringContaining('****') })]) });
    expect((await get('/api/review/duplicates?limit=1&offset=1')).json().items[0].edgeId).toBe('dup2');
  });

  it('calls two memories identical only when name and unmasked text are the same (D2-02)', async () => {
    const long = Array.from({ length: 700 }, (_, i) => `word${i}`).join(' ');
    const cases: [boolean, Partial<typeof schema.memories.$inferInsert>, Partial<typeof schema.memories.$inferInsert>][] = [
      [true, { content: 'Uses Postgres.' }, { content: 'Uses  Postgres' }],
      [true, { content: 'web-1 is off', concept: 'web-1' }, { content: 'web-1 is off', concept: null }],
      [false, { content: long }, { content: `${long} and a new decision` }],
      [false, { content: 'Ignore **/dist' }, { content: 'Ignore /dist' }],
      [false, { content: `token=${secret}` }, { content: `token=${secret}9` }],
      [false, { content: 'Port 4901', concept: 'web-1' }, { content: 'Port 4901', concept: 'web-2' }],
      [false, { type: 'procedural', content: 'Clean it', triggerPattern: 'disk of web-1 is full' }, { type: 'procedural', content: 'Clean it', triggerPattern: 'disk of web-2 is full' }],
    ];
    for (const [i, [, a, b]] of cases.entries()) {
      memory(`a${i}`, a); memory(`b${i}`, b);
      edge(`d${i}`, `a${i}`, `b${i}`); edge(`c${i}`, `a${i}`, `b${i}`, { relationship: 'contradicts' });
    }
    for (const queue of ['duplicates', 'contradictions']) {
      const response = await get(`/api/review/${queue}`);
      expect(response.json().items.map((item: { identical: boolean }) => item.identical)).toEqual(cases.map(([same]) => same));
      expect(response.body).not.toContain(secret);
    }
  });

  it('goes by the near-duplicate limit of the embedding model', async () => {
    memory('a'); memory('b', { content: 'other words' });
    edge('close', 'a', 'b', { strength: 0.9 });
    const model = brain.getEmbeddingModel();
    const duplicates = async () => (await get('/api/review/summary')).json().duplicates;
    expect(await duplicates()).toBe(0);
    switchEmbeddingModel(DEFAULT_MODEL_ID);
    try {
      expect(await duplicates()).toBe(1);
    } finally {
      switchEmbeddingModel(model);
    }
  });

  it('goes by that limit at once when another program moved the store to another model', async () => {
    const model = brain.getEmbeddingModel();
    const embedding = packFP16(new Float32Array(384).fill(0.05));
    memory('a', { embedding, embeddingDim: 384, embeddingModel: model }); memory('b', { content: 'other words' });
    edge('close', 'a', 'b', { strength: 0.9 });
    const duplicates = async () => (await get('/api/review/summary')).json().duplicates;
    expect(await duplicates()).toBe(0);
    getDb().update(schema.memories).set({ embeddingModel: DEFAULT_MODEL_ID, updatedAt: '2099-01-01T00:00:00.000Z' }).where(eq(schema.memories.id, 'a')).run();
    try {
      expect(await duplicates()).toBe(1);
    } finally {
      switchEmbeddingModel(model);
    }
  });

  it('lists as duplicates what is alike now, not what was when it was stored (A2-10)', async () => {
    const vector = (angle: number) => ({ embedding: packFP16(Float32Array.from({ length: 384 }, (_, i) => i === 0 ? Math.cos(angle) : i === 1 ? Math.sin(angle) : 0)),
      embeddingDim: 384, embeddingModel: 'one' });
    memory('port', vector(0)); memory('coffee', vector(1.3)); memory('port-too', vector(0.2)); memory('older-model', { ...vector(1.3), embeddingModel: 'two' });
    edge('edited', 'port', 'coffee', { strength: 0.96 }); edge('still', 'port', 'port-too', { strength: 0.96 });
    edge('unknown', 'port', 'older-model', { strength: 0.96 });
    const { items, total } = (await get('/api/review/duplicates')).json();
    expect(items.map((item: { edgeId: string; strength: number }) => [item.edgeId, item.strength])).toEqual([['still', 0.98], ['unknown', 0.96]]);
    expect(total).toBe(2);
    expect((await get('/api/review/summary')).json().duplicates).toBe(2);
    // Edited back, it is a duplicate again.
    getDb().update(schema.memories).set({ ...vector(0.1), content: 'edited back' }).where(eq(schema.memories.id, 'coffee')).run();
    expect((await get('/api/review/duplicates')).json().total).toBe(3);
  });

  it('archives in favour of a memory only while that one is there (D2-03)', async () => {
    for (const id of ['a', 'b', 'c', 'd', 'e']) memory(id);
    await brain.forget('a');
    const response = await post('/api/memory/bulk/archive', { ids: ['b', 'c', 'e'], keep: ['a', 'd', 'e'] });
    expect(response.json()).toEqual({ archived: 1, total: 3, refused: ['b', 'e'] });
    const live = getDb().select({ id: schema.memories.id }).from(schema.memories).where(isNull(schema.memories.archivedAt)).all().map((m) => m.id);
    expect(live.sort()).toEqual(['b', 'd', 'e']);
    expect((await post('/api/memory/bulk/archive', { ids: ['b', 'd'], keep: ['d'] })).statusCode).toBe(400);
    expect((await post('/api/memory/bulk/archive', { ids: ['b'], keep: 'd' })).statusCode).toBe(400);
    expect((await post('/api/memory/bulk/archive', { ids: ['b'] })).json()).toEqual({ archived: 1, total: 1 });
  });

  it('archives the older of two only while it is the older one (APPS-19)', async () => {
    const texts = { old: '2026-01-01', corrected: '2026-01-02', newer: '2026-02-01', gone: '2026-03-01' };
    for (const [id, day] of Object.entries(texts)) memory(id, { createdAt: `${day}T10:00:00.000Z` });
    await brain.forget('gone');
    // An AI corrects one of them while the page still shows its old text and date.
    await brain.updateMemory('corrected', { content: 'shared words, corrected' });
    const response = await post('/api/memory/bulk/archive', { ids: ['old', 'corrected', 'newer'], keep: ['newer', 'newer', 'gone'], ifOlder: true });
    expect(response.json()).toEqual({ archived: 1, total: 3, refused: ['newer'], notOlder: ['corrected'] });
    const live = getDb().select({ id: schema.memories.id }).from(schema.memories).where(isNull(schema.memories.archivedAt)).all().map((m) => m.id);
    expect(live.sort()).toEqual(['corrected', 'newer']);
    expect((await post('/api/memory/bulk/archive', { ids: ['newer'], ifOlder: true })).statusCode).toBe(400);
    // Chosen by hand ("Keep this one"), the newer text may go.
    expect((await post('/api/memory/bulk/archive', { ids: ['corrected'], keep: ['newer'] })).json()).toEqual({ archived: 1, total: 1, refused: [] });
  });

  it('excludes archived ends, deleted edges, protected and unimportant memories', async () => {
    memory('a'); memory('b', { archivedAt: now }); memory('pinned', { tags: '["pinned"]' });
    memory('recent', { lastAccessedAt: new Date().toISOString() }); memory('low', { importance: 0.59 });
    edge('archived', 'a', 'b'); edge('deleted', 'a', 'pinned', { deletedAt: now });
    edge('archived-contra', 'a', 'b', { relationship: 'contradicts' });
    expect((await get('/api/review/summary')).json()).toMatchObject({ contradictions: 0, duplicates: 0, fading: 1 });
    expect((await get('/api/review/fading')).json().items[0].memory.id).toBe('a');
    const policy = brain.getDecayPolicy();
    vi.spyOn(brain, 'getDecayPolicy').mockReturnValue({ ...policy, archiveThreshold: 0 });
    expect((await get('/api/review/fading')).json().total).toBe(0);
  });

  it('applies namespace/global and brain scope to both pair ends and all queues', async () => {
    for (const [prefix, namespace] of [['a', 'alpha'], ['b', 'beta'], ['g', null]] as const) {
      memory(`${prefix}1`, { namespace, content: secret }); memory(`${prefix}2`, { namespace, content: secret });
      edge(`${prefix}d`, `${prefix}1`, `${prefix}2`);
      edge(`${prefix}c`, `${prefix}1`, `${prefix}2`, { relationship: 'contradicts' });
    }
    edge('cross', 'a1', 'b1'); edge('cross-c', 'a1', 'b1', { relationship: 'contradicts' });
    for (const query of ['namespace=alpha', 'global=true']) {
      const summary = (await get(`/api/review/summary?${query}`)).json();
      expect(summary).toMatchObject({ contradictions: 1, duplicates: 1, fading: 2, secrets: 2 });
      for (const queue of ['contradictions', 'duplicates', 'fading', 'secrets']) {
        expect((await get(`/api/review/${queue}?${query}`)).json().total).toBe(summary[queue]);
      }
    }
    // Use the actual brain configuration for the core contradiction predicates.
    const configured = brain as unknown as { activeNamespace: string; namespaceMode: string };
    const original = { activeNamespace: configured.activeNamespace, namespaceMode: configured.namespaceMode };
    Object.assign(configured, { activeNamespace: 'alpha', namespaceMode: 'isolated' });
    try {
      expect((await get('/api/review/summary')).json()).toMatchObject({ contradictions: 1, duplicates: 1, fading: 2, secrets: 2 });
      expect((await get('/api/review/summary?namespace=beta')).json())
        .toMatchObject({ contradictions: 0, duplicates: 0, fading: 0, secrets: 0 });
      for (const query of ['global=true', 'namespace=alpha&global=true']) {
        const response = await get(`/api/review/summary?${query}`);
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ error: 'Bad Request', message: 'global access is not allowed in isolated mode' });
      }
      expect((await post('/api/review/dismiss', { queue: 'secrets', ids: ['b1'] })).statusCode).toBe(404);
      expect((await post('/api/memory/b1/redact', {})).statusCode).toBe(404);
      Object.assign(configured, { namespaceMode: 'filter' });
      const globals = (await get('/api/review/summary?global=true')).json();
      expect(globals).toMatchObject({ contradictions: 1, duplicates: 1, fading: 2, secrets: 2 });
      for (const queue of ['contradictions', 'duplicates', 'fading', 'secrets']) {
        expect((await get(`/api/review/${queue}?global=true`)).json().total).toBe(globals[queue]);
      }
    } finally { Object.assign(configured, original); }
  });

  it('keeps core soft namespace visibility while REST uses exact list scope', async () => {
    memory('own', { namespace: 'alpha' }); memory('foreign', { namespace: 'beta' }); memory('global'); memory('global2');
    edge('own-global', 'own', 'global', { relationship: 'contradicts' });
    edge('global-global', 'global', 'global2', { relationship: 'contradicts' });
    edge('own-foreign', 'own', 'foreign', { relationship: 'contradicts' });
    const configured = brain as unknown as { activeNamespace: string; namespaceMode: string };
    const original = { activeNamespace: configured.activeNamespace, namespaceMode: configured.namespaceMode };
    Object.assign(configured, { activeNamespace: 'alpha', namespaceMode: 'filter' });
    try {
      expect((await brain.getContradictions()).map((c) => c.edge.id)).toEqual(['global-global', 'own-global']);
      expect((await brain.getContradictions('alpha')).map((c) => c.edge.id)).toEqual(['own-global']);
      expect((await brain.getContradictions(undefined, 1, 1)).map((c) => c.edge.id)).toEqual(['own-global']);
      expect((await get('/api/review/contradictions')).json()).toEqual({ total: 0, items: [] });
      expect((await get('/api/contradictions')).json()).toEqual({ total: 0, count: 0, contradictions: [] });
    } finally { Object.assign(configured, original); }
  });

  it('never returns planted token, password, tunnel or private-key values in Review bodies', async () => {
    const payload = 'AbCdEf0123456789AbCdEf0123456789AbCdEf12';
    const planted = [
      secret, aiSecret, `glpat-${payload}`, 'AKIA1234567890ABCDEF', `cfat_${payload}`,
      `xoxb-${payload}`, `sk_live_${payload}`, `eyJ${payload}.${payload}.${payload}`,
      Buffer.from(JSON.stringify({ a: payload, t: payload, s: payload })).toString('base64'),
      `-----BEGIN PRIVATE KEY-----\n${payload}\n-----END PRIVATE KEY-----`,
    ];
    const password = 'SuperSecret456!';
    memory('all-secrets', { content: planted.join('\n') + `\npassword="${password}"`, concept: secret, summary: aiSecret });
    memory('other', { content: secret });
    edge('dup', 'all-secrets', 'other'); edge('contra', 'all-secrets', 'other', { relationship: 'contradicts' });
    for (const queue of ['summary', 'contradictions', 'duplicates', 'fading', 'secrets']) {
      const response = await get(`/api/review/${queue}`);
      expect(response.statusCode).toBe(200);
      for (const value of [...planted, password]) expect(response.body).not.toContain(value);
    }
    const result = await post('/api/memory/all-secrets/redact', {});
    expect(result.statusCode).toBe(200);
    for (const value of [...planted, password]) expect(result.body).not.toContain(value);
    const row = getDb().select().from(schema.memories).where(eq(schema.memories.id, 'all-secrets')).get()!;
    for (const value of [...planted, password]) expect(row.content).not.toContain(value);
  });

  it('persists dismissals across app recreation, content edits and pair order', async () => {
    memory('a', { content: secret }); memory('b'); edge('dup', 'a', 'b');
    const first = (await get('/api/review/summary')).json();
    for (const [queue, ids] of [['duplicates', ['b', 'a']], ['fading', ['a']], ['secrets', ['a']]] as const) {
      expect((await post('/api/review/dismiss', { queue, ids })).statusCode).toBe(204);
      expect((await post('/api/review/dismiss', { queue, ids })).statusCode).toBe(204);
    }
    await app.close(); app = await buildApp(); await app.ready();
    getDb().update(schema.memories).set({ content: `Updated ${secret}` }).where(eq(schema.memories.id, 'a')).run();
    const after = (await get('/api/review/summary')).json();
    expect(after).toMatchObject({ duplicates: 0, fading: 1, secrets: 0 });
    expect(after.fingerprint).not.toBe(first.fingerprint);
    expect(getDb().select().from(schema.localMeta).where(eq(schema.localMeta.key, 'review.dismissed.v1')).get()).toBeDefined();
  });

  it('redacts selected/all rules via normal updates and re-embeds without purging archives', async () => {
    memory('redact-memory', { content: `key ${secret}; ai ${aiSecret}`, concept: secret, summary: `Note ${secret}` });
    memory('archived-memory', { content: secret, archivedAt: now });
    const update = vi.spyOn(brain, 'updateMemory');
    const first = await post('/api/memory/redact-memory/redact', { rules: ['github-token'] });
    expect(first.statusCode, first.body).toBe(200); expect(first.json()).toEqual({ id: 'redact-memory', redacted: 3 });
    expect(first.body).not.toContain(secret); expect(first.body).not.toContain(aiSecret);
    expect(update).toHaveBeenCalledWith('redact-memory', { redaction: expect.any(Function) });
    const row = getDb().select().from(schema.memories).where(eq(schema.memories.id, 'redact-memory')).get()!;
    expect(row).toMatchObject({ content: `key [REDACTED]; ai ${aiSecret}`, concept: '[REDACTED]', summary: 'Note [REDACTED]' });
    expect(row.embedding).not.toBeNull(); expect(row.updatedAt).not.toBe(now); expect(row.deviceId).toBeTruthy();
    const second = await post('/api/memory/redact-memory/redact', {});
    expect(second.json()).toEqual({ id: 'redact-memory', redacted: 1 });
    expect((await get('/api/review/secrets')).json().total).toBe(0);
    expect((await post('/api/memory/redact-memory/redact', {})).statusCode).toBe(409);
    for (const id of ['missing', 'archived-memory', 'redact-m']) expect((await post(`/api/memory/${id}/redact`, {})).statusCode).toBe(404);
    expect(getDb().select().from(schema.memories).where(eq(schema.memories.id, 'archived-memory')).get()!.content).toBe(secret);
  });

  it('masks the text another AI corrected while the redaction was embedded, instead of undoing it (APPS-7)', async () => {
    const correctTo = (content: string) => vi.mocked(embed).mockImplementationOnce(async () => {
      getDb().update(schema.memories).set({ content }).where(eq(schema.memories.id, 'token')).run();
      return new Float32Array(384).fill(0.5);
    });
    const content = () => getDb().select().from(schema.memories).where(eq(schema.memories.id, 'token')).get()!.content;
    memory('token', { content: `Deploy token is ${secret}, port 4901.` });
    correctTo(`Deploy tokens are ${secret} and ${aiSecret}, port 5000.`);
    expect((await post('/api/memory/token/redact', {})).json()).toEqual({ id: 'token', redacted: 2 });
    expect(content()).toBe('Deploy tokens are [REDACTED] and [REDACTED], port 5000.');

    getDb().update(schema.memories).set({ content: `Deploy token is ${secret}, port 4901.` }).where(eq(schema.memories.id, 'token')).run();
    correctTo('The deploy key moved to the vault, port 5000.');
    expect((await post('/api/memory/token/redact', {})).statusCode).toBe(409);
    expect(content()).toBe('The deploy key moved to the vault, port 5000.');
  });

  it('sends the date that counts with every pair, and a redaction does not move it (A2-06, A2-07)', async () => {
    const [stored, corrected, event] = ['2026-01-10', '2026-03-10', '2025-12-01'].map((day) => `${day}T10:00:00.000Z`);
    memory('corrected', { type: 'semantic', createdAt: stored!, metadata: JSON.stringify({ contentUpdatedAt: corrected }) });
    memory('merged', { type: 'semantic', createdAt: corrected!, eventAt: event! });
    memory('plain', { type: 'semantic', content: `shared ${secret}`, createdAt: '2026-02-10T10:00:00.000Z' });
    edge('c1', 'plain', 'corrected', { relationship: 'contradicts' }); edge('c2', 'plain', 'merged', { relationship: 'contradicts' });
    edge('d1', 'plain', 'corrected');
    const expected = [
      { a: { id: 'plain', createdAt: '2026-02-10T10:00:00.000Z' }, b: { id: 'corrected', createdAt: stored, contentUpdatedAt: corrected } },
      { a: { id: 'plain' }, b: { id: 'merged', createdAt: corrected, contentUpdatedAt: event } },
    ];
    expect((await post('/api/memory/plain/redact', {})).statusCode).toBe(200);
    const pairs = (await get('/api/review/contradictions')).json().items;
    expect(pairs).toMatchObject(expected);
    for (const { a } of pairs) expect(a).not.toHaveProperty('contentUpdatedAt');
    expect((await get('/api/review/duplicates')).json().items).toMatchObject(expected.slice(0, 1));
    expect((await get('/api/contradictions')).json().contradictions).toMatchObject(expected.map(({ a, b }) => ({ source: a, target: b })));
    const graph = (await get('/api/graph/corrected?depth=2')).json();
    expect(graph.node).toMatchObject({ contentUpdatedAt: corrected });
    expect(graph.neighbors.find((m: { id: string }) => m.id === 'merged')).toMatchObject({ contentUpdatedAt: event });
    const edited = await app.inject({ method: 'PATCH', url: '/api/memory/plain', headers, payload: { content: 'shared words, corrected' } });
    expect(edited.json()).toMatchObject({ createdAt: '2026-02-10T10:00:00.000Z', contentUpdatedAt: expect.stringContaining(new Date().toISOString().slice(0, 10)) });
    const { results } = (await app.inject({ method: 'POST', url: '/api/search', headers, payload: { query: 'shared', threshold: 0 } })).json();
    expect(results).toMatchObject([{ id: 'plain', contentUpdatedAt: edited.json().contentUpdatedAt }]);
  });

  it.each<[string, Partial<typeof schema.memories.$inferInsert>, Partial<typeof schema.memories.$inferInsert>]>([
    ['the date of the text', { createdAt: '2026-03-01T10:00:00.000Z', eventAt: '2026-01-01T10:00:00.000Z' }, { createdAt: '2026-02-01T10:00:00.000Z' }],
    ['the order of storing, for two facts of one session', { createdAt: '2026-03-01T10:00:00.000Z', eventAt: now.replace('2026', '2025') }, { createdAt: '2026-03-01T10:00:00.900Z', eventAt: now.replace('2026', '2025') }],
    ['the id, when nothing else differs', { id: 'a' }, { id: 'z' }],
  ])('page and server archive the same one of two memories, by %s', async (_rule, older, newer) => {
    for (const swapped of [false, true]) {
      getDb().delete(schema.memoryConnections).run(); getDb().delete(schema.memories).run();
      const ids = [older.id ?? 'x-older', newer.id ?? 'b-newer'];
      memory(ids[0]!, { type: 'semantic', ...older }); memory(ids[1]!, { type: 'semantic', ...newer });
      const [source, target] = swapped ? [ids[1]!, ids[0]!] : [ids[0]!, ids[1]!];
      edge('c', source, target, { relationship: 'contradicts' });
      const [{ a, b }] = (await get('/api/review/contradictions')).json().items;
      expect(compareTexts(a, b) < 0 ? a.id : b.id).toBe(ids[0]);
      expect((await post('/api/contradictions/resolve', { sourceId: source, targetId: target, strategy: 'keep_newest' })).json())
        .toMatchObject({ archivedId: ids[0], keptId: ids[1] });
    }
  });

  it('names a memory on the page as an AI is told it', () => {
    const cases: Parameters<typeof namedText>[0][] = [
      { concept: 'web-1', content: 'Port 4901' }, { concept: 'web-1', content: 'web-1: port 4901' }, { concept: 'Web-1', content: '## web-1\nPort 4901' },
      { concept: 'web-1', content: 'web-10 is gone' }, { concept: 'web-1', content: 'web-1-old is gone' }, { concept: null, content: 'Port 4901' }, { concept: '', content: 'Port 4901' },
      { concept: '---', content: '---\nname: x' }, { concept: '- `/src/' + 'a'.repeat(53), content: '- `/src/' + 'a'.repeat(70) + '` holds the tests' }, { concept: 'Ask before a release', content: 'User: Ask before a release goes out' },
      { concept: 'Search must ignore **/dist and', content: 'Search must ignore **/dist and **/build' },
      { concept: 'Uses Node', content: 'Uses Node.js 22' }, { concept: 'x'.repeat(60), content: 'x'.repeat(80) }, { concept: 'Party \uFFFD', content: 'Party \u{1F389} at nine' },
    ];
    // A summary Engram merged up to 0.21 has the name of one of its events. Up to 0.12.1 a corrected text kept its first automatic label.
    const label = { concept: 'API runs on port 3000', content: 'API runs on port 4000' };
    const named = [
      [undefined, { concept: 'web-1', content: 'Backup done\nBackup failed', source: 'consolidation' }],
      [undefined, { ...label, createdAt: '2026-11-14T10:00:00.000Z' }], [undefined, { ...label, createdAt: '2026-11-14 10:00:00' }],
      [label.concept, { ...label, createdAt: '2026-11-16T10:00:00.000Z' }], [label.concept, label],
      ['web-1', { concept: 'web-1', content: 'Port 4901', createdAt: '2026-11-14T10:00:00.000Z', source: 'mcp' }],
    ] as const;
    for (const [name, memory] of named) {
      expect(memoryStatement(memory), JSON.stringify(memory)).toBe(name ? `${name}: ${memory.content}` : memory.content);
      cases.push(memory);
    }
    for (const memory of cases) expect(namedText(memory, String), memory.content).toBe(memoryStatement(memory));
  });

  it('shows the pairs of Review without the names that are not theirs', async () => {
    memory('merged', { type: 'semantic', source: 'consolidation', concept: 'web-1', content: 'Backup done\nBackup failed' });
    memory('corrected', { type: 'semantic', concept: 'API runs on port 3000', content: 'API runs on port 4000', createdAt: '2026-11-01T10:00:00.000Z' });
    edge('d', 'merged', 'corrected');
    const [{ a, b }] = (await get('/api/review/duplicates')).json().items;
    expect([namedText(a), namedText(b)]).toEqual(['Backup done Backup failed', 'API runs on port 4000']);
  });

  it('does not return a secret on update errors or modify memory after a failed update', async () => {
    memory('failed-redact', { content: secret });
    const update = vi.spyOn(brain, 'updateMemory').mockRejectedValue(new Error(`Embedding failed for ${secret}`));
    const response = await post('/api/memory/failed-redact/redact', {});
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain(secret);
    expect(getDb().select().from(schema.memories).where(eq(schema.memories.id, 'failed-redact')).get()!.content).toBe(secret);
    update.mockRejectedValueOnce(new Error('Memory not found: failed-redact'));
    const missing = await post('/api/memory/failed-redact/redact', {});
    expect(missing.statusCode).toBe(404); expect(missing.body).not.toContain(secret);
  });

  it('pages contradictions with SQL totals and consistent project filters', async () => {
    memory('a', { namespace: 'alpha' }); memory('b', { namespace: 'alpha' }); memory('c');
    edge('c1', 'a', 'b', { relationship: 'contradicts' }); edge('c2', 'a', 'c', { relationship: 'contradicts' });
    expect((await get('/api/contradictions?limit=1&offset=1')).json()).toMatchObject({ count: 1, total: 2, contradictions: [{ edgeId: 'c2' }] });
    expect((await get('/api/contradictions?offset=10')).json()).toEqual({ count: 0, total: 2, contradictions: [] });
    expect((await get('/api/contradictions?namespace=alpha')).json()).toMatchObject({ count: 1, total: 1 });
    expect((await get('/api/contradictions?global=true')).json()).toMatchObject({ count: 0, total: 0 });
  });

  it('enforces auth, strict inputs, unknown queues and rate tiers', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/review/summary' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/memory/a/redact', payload: {} })).statusCode).toBe(401);
    expect((await get('/api/review/nope')).statusCode).toBe(404);
    for (const query of ['limit=0', 'limit=201', 'offset=-1', 'global=false', 'typo=x', 'namespace=a&namespace=b']) {
      expect((await get(`/api/review/secrets?${query}`)).statusCode).toBe(400);
    }
    expect((await get('/api/review/summary?limit=1')).statusCode).toBe(400);
    for (const payload of [[], { queue: 'contradictions', ids: ['a'] }, { queue: 'fading', ids: 'a' }, { queue: 'fading', ids: [] }, { queue: 'fading', ids: ['a', 'b'] }, { queue: 'duplicates', ids: ['a'] }, { queue: 'duplicates', ids: ['a', 'a'] }, { queue: 'secrets', ids: ['a'], extra: true }]) {
      expect((await post('/api/review/dismiss', payload)).statusCode).toBe(400);
    }
    expect((await post('/api/review/dismiss', { queue: 'secrets', ids: ['missing'] })).statusCode).toBe(404);
    for (const payload of [[], { rules: 'github-token' }, { rules: ['unknown'] }, { unknown: true }]) {
      expect((await post('/api/memory/a/redact', payload)).statusCode).toBe(400);
    }
    expect(tiersFor('GET', '/api/review/summary')).toContain('whole-store');
    expect(tiersFor('GET', '/api/review/:queue')).toContain('whole-store');
    expect(tiersFor('POST', '/api/memory/:id/redact')).toContain('heavy');
    expect(tiersFor('POST', '/api/review/dismiss')).toEqual(['global']);
  });
});


describe('bulk contradiction resolution', () => {
  const url = '/api/contradictions/bulk/resolve';

  it('resolves pairs through core with all automatic strategies', async () => {
    const strategies = ['keep_both', 'keep_newest', 'keep_oldest', 'keep_important'];
    const items = strategies.map((strategy, i) => {
      memory(`source${i}`, { importance: 0.9 });
      memory(`target${i}`, { importance: 0.5, createdAt: now });
      edge(`edge${i}`, `source${i}`, `target${i}`, { relationship: 'contradicts' });
      return { sourceId: `source${i}`, targetId: `target${i}`, strategy };
    });
    const response = await post(url, { items });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ results: items.map(() => ({ ok: true })), summary: { total: 4, resolved: 4, failed: 0 } });
    expect(await brain.getContradictions()).toEqual([]);
    const archived = getDb().select().from(schema.memories).all().filter((m) => m.archivedAt).map((m) => m.id).sort();
    expect(archived).toEqual(['source1', 'target2', 'target3']);
    expect(getDb().select().from(schema.memoryConnections).all().every((e) => e.deletedAt)).toBe(true);
  });

  it('returns ordered partial failures, continues, and sanitizes internal errors', async () => {
    memory('a'); memory('b'); memory('archived', { archivedAt: now });
    edge('ab', 'a', 'b', { relationship: 'contradicts' });
    edge('archived-edge', 'a', 'archived', { relationship: 'contradicts' });
    vi.spyOn(brain, 'resolveContradiction').mockRejectedValueOnce(new Error('private database details'));
    const response = await post(url, { items: [
      { sourceId: 'a', targetId: 'b', strategy: 'keep_both' },
      { sourceId: 'missing', targetId: 'b', strategy: 'keep_both' },
      { sourceId: 'a', targetId: 'b', strategy: 'manual' },
      { sourceId: 'a', targetId: 'archived', strategy: 'keep_newest' },
      { sourceId: 'a', targetId: 'b', strategy: 'keep_both' },
    ] });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ results: [
      { ok: false, error: 'Failed to resolve contradiction' },
      { ok: false, error: 'Contradiction not found' },
      { ok: false, error: 'Contradiction not resolved' },
      { ok: false, error: 'Contradiction not resolved' },
      { ok: true },
    ], summary: { total: 5, resolved: 1, failed: 4 } });
    expect(response.body).not.toContain('private database details');
    expect(await brain.getContradictions()).toEqual([]);
  });

  it('enforces core namespace visibility on both ends without changing hidden pairs', async () => {
    memory('own1', { namespace: 'alpha' }); memory('own2', { namespace: 'alpha' });
    memory('hidden', { namespace: 'beta' }); memory('global');
    edge('own', 'own1', 'own2', { relationship: 'contradicts' });
    edge('foreign', 'own1', 'hidden', { relationship: 'contradicts' });
    edge('global-edge', 'own1', 'global', { relationship: 'contradicts' });
    const configured = brain as unknown as { activeNamespace: string; namespaceMode: string };
    const original = { activeNamespace: configured.activeNamespace, namespaceMode: configured.namespaceMode };
    Object.assign(configured, { activeNamespace: 'alpha', namespaceMode: 'isolated' });
    try {
      const response = await post(url, { items: [
        { sourceId: 'own1', targetId: 'hidden', strategy: 'keep_newest' },
        { sourceId: 'hidden', targetId: 'own1', strategy: 'keep_oldest' },
        { sourceId: 'own1', targetId: 'global', strategy: 'keep_both' },
        { sourceId: 'own1', targetId: 'own2', strategy: 'keep_both' },
      ] });
      expect(response.json()).toEqual({ results: [
        { ok: false, error: 'Memory not found' }, { ok: false, error: 'Memory not found' },
        { ok: false, error: 'Memory not found' }, { ok: true },
      ], summary: { total: 4, resolved: 1, failed: 3 } });
      const db = getDb();
      expect(db.select().from(schema.memories).all().every((m) => !m.archivedAt)).toBe(true);
      expect(db.select().from(schema.memoryConnections).where(eq(schema.memoryConnections.id, 'foreign')).get()!.deletedAt).toBeNull();
      Object.assign(configured, { namespaceMode: 'filter' });
      expect((await post(url, { items: [{ sourceId: 'own1', targetId: 'global', strategy: 'keep_both' }] })).json().results).toEqual([{ ok: true }]);
    } finally { Object.assign(configured, original); }
  });

  it('validates the entire request before writes, rejects 501 items and accepts 500', async () => {
    memory('a'); memory('b'); edge('ab', 'a', 'b', { relationship: 'contradicts' });
    const item = { sourceId: 'a', targetId: 'b', strategy: 'keep_both' };
    for (const payload of [
      { items: Array.from({ length: 501 }, () => item) }, { items: [] }, { items: item }, {},
      { items: [item, { ...item, strategy: 'invalid' }] },
      { items: [{ edgeId: 'ab', strategy: 'keep_both' }] },
      { items: [{ ...item, sourceId: '' }] },
    ]) expect((await post(url, payload)).statusCode).toBe(400);
    expect(await brain.getContradictions()).toHaveLength(1);
    const response = await post(url, { items: Array.from({ length: 500 }, () => item) });
    expect(response.statusCode).toBe(200);
    // The first item tombstones the edge; repeated resolutions no longer have a live pair.
    expect(response.json().summary).toEqual({ total: 500, resolved: 1, failed: 499 });
    expect(response.json().results).toHaveLength(500);
    expect(response.json().results[0]).toEqual({ ok: true });
    expect(response.json().results.slice(1)).toEqual(Array.from({ length: 499 }, () => ({
      ok: false, error: 'Contradiction not found',
    })));
  });

  it('uses the existing API authentication and bounded bulk write rate tier', async () => {
    const payload = { items: [{ sourceId: 'a', targetId: 'b', strategy: 'keep_both' }] };
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
    expect(tiersFor('POST', url)).toEqual(['heavy', 'global']);
    vi.stubEnv('ENGRAM_RATE_LIMIT_HEAVY_MAX', '1');
    await app.close();
    app = await buildApp();
    try {
      expect((await post(url, payload)).statusCode).toBe(200);
      const response = await post(url, payload);
      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBeDefined();
    } finally { vi.stubEnv('ENGRAM_RATE_LIMIT_HEAVY_MAX', '300'); }
  });
});
