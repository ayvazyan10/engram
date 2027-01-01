import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { getDb, schema } from '../../core/src/db/index.ts';

// Exercise the edited core source rather than a previously built dist tree.
vi.mock('@engram-ai-memory/core', () => import('../../core/src/index.ts'));
vi.mock('../../core/src/embedding/Embedder.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../core/src/embedding/Embedder.ts')>(),
  embed: async () => new Float32Array(384).fill(1),
}));

const directory = mkdtempSync(join(tmpdir(), 'engram-mcp-dedup-'));
let client: Client;
let brain: typeof import('./server.ts')['brain'];

beforeAll(async () => {
  vi.stubEnv('ENGRAM_DB_PATH', join(directory, 'test.db'));
  vi.stubEnv('ENGRAM_SYNC_URL', '');
  vi.stubEnv('ENGRAM_DEDUP_THRESHOLD', '0.97');
  vi.stubEnv('ENGRAM_DECAY_INTERVAL', '1000');
  vi.stubEnv('ENGRAM_DECAY_THRESHOLD', '0.15');
  const mod = await import('./server.ts');
  brain = mod.brain;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'dedup-test', version: '1.0.0' });
  await Promise.all([mod.server.connect(serverTransport), client.connect(clientTransport)]);
});

it('defers stdio decay, retries after errors and notifies sync only for changes', async () => {
  const { ensureInitialized, scheduleDecayChecks } = await import('./server.ts');
  const empty = { scannedCount: 0, archivedCount: 0, archivedIds: [], decayedCount: 0,
    protectedCount: 0, consolidatedCount: 0, newSemanticIds: [], durationMs: 0 };
  const error = new Error('busy');
  const sweep = vi.spyOn(brain, 'runDecaySweepIfDue')
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(empty)
    .mockResolvedValueOnce({ ...empty, decayedCount: 1 })
    .mockResolvedValueOnce({ ...empty, archivedCount: 1 })
    .mockResolvedValueOnce({ ...empty, consolidatedCount: 1 });
  const notify = vi.fn();
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let stop: (() => void) | undefined;
  try {
    await ensureInitialized();
    expect(brain.getDecayPolicy()).toMatchObject({ decayIntervalMs: 1000, archiveThreshold: 0.15 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sweep).not.toHaveBeenCalled();
    const syncFirst = vi.fn();
    stop = scheduleDecayChecks(notify, () => syncFirst);
    await vi.advanceTimersByTimeAsync(499);
    expect(sweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stderr).toHaveBeenCalledWith('[engram-mcp] decay sweep failed:', error);
    expect(sweep).toHaveBeenCalledWith(syncFirst);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sweep).toHaveBeenCalledTimes(3);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    expect(notify).toHaveBeenCalledTimes(3);
    stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sweep).toHaveBeenCalledTimes(6);
  } finally {
    stop?.();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it('stops checking when decay is disabled or shutdown interrupts a sweep', async () => {
  const { ensureInitialized, scheduleDecayChecks } = await import('./server.ts');
  await ensureInitialized();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const policy = brain.getDecayPolicy();
  const read = vi.spyOn(brain, 'getDecayPolicy').mockReturnValueOnce({ ...policy, decayIntervalMs: 0 });
  const sweep = vi.spyOn(brain, 'runDecaySweepIfDue');
  try {
    scheduleDecayChecks(vi.fn());
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(sweep).not.toHaveBeenCalled();
    let finish!: () => void;
    sweep.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(null); }));
    const stop = scheduleDecayChecks(vi.fn());
    await vi.advanceTimersByTimeAsync(500);
    stop();
    finish();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sweep).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

afterAll(async () => {
  await client?.close();
  brain?.shutdown();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function store(): Promise<{ id: string; deduplicated: boolean; message: string }> {
  const result = await client.callTool({
    name: 'store_memory', arguments: { content: 'The service uses TypeScript', type: 'semantic' },
  });
  const content = result.content as Array<{ type: string; text?: string }>;
  return JSON.parse(content.find((item) => item.type === 'text')!.text!);
}

it('includes deduplicated in store_memory response text', async () => {
  const first = await store();
  const second = await store();
  expect(first.deduplicated).toBe(false);
  expect(second).toMatchObject({ id: first.id, deduplicated: true });
  expect(first.message).toBe('Memory stored successfully');
  expect(second.message).toMatch(/^Not stored again/);
});

it('advertises update_memory as a write tool and respects explicit user instructions', async () => {
  const { tools } = await client.listTools();
  expect(tools.find((tool) => tool.name === 'update_memory')?.annotations).toMatchObject({
    readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false,
  });
  expect(client.getInstructions()).toContain('the instructions win.');
  expect(client.getInstructions()).toContain('update_memory');
});

it('updates a memory through its recall prefix and forgets full-id/prefix aliases once', async () => {
  const memory = await brain.episodic.store({ content: 'Old fact' });
  const id = memory.id.slice(0, 8);
  const updated = await client.callTool({
    name: 'update_memory', arguments: { id, content: 'Corrected fact', importance: 0.7, tags: ['fixed'], concept: 'Fact' },
  });
  expect(updated.isError).not.toBe(true);
  const content = updated.content as Array<{ type: string; text: string }>;
  expect(JSON.parse(content[0]!.text)).toMatchObject({
    id: memory.id, content: 'Corrected fact', importance: 0.7, tags: ['fixed'], concept: 'Fact',
  });
  const forgotten = await client.callTool({ name: 'forget', arguments: { ids: [id, memory.id, id] } });
  expect(forgotten.isError).not.toBe(true);
  const report = forgotten.content as Array<{ type: string; text: string }>;
  expect(JSON.parse(report[0]!.text)).toMatchObject({ archived: 1, notFound: [] });
  const archived = await client.callTool({ name: 'update_memory', arguments: { id, content: 'Too late' } });
  expect(archived.isError).toBe(true);
});

it('reports ambiguous prefixes as missing in update_memory and forget', async () => {
  const memory = await brain.episodic.store({ content: 'Prefix collision' });
  for (const id of ['12345678-1111-4111-8111-111111111111', '12345678-2222-4222-8222-222222222222']) {
    getDb().insert(schema.memories).values({ ...memory, id }).run();
  }
  const updated = await client.callTool({ name: 'update_memory', arguments: { id: '12345678', content: 'Ambiguous' } });
  expect(updated.isError).toBe(true);
  const forgotten = await client.callTool({ name: 'forget', arguments: { ids: ['12345678'] } });
  expect(forgotten.isError).toBe(true);
  const report = forgotten.content as Array<{ type: string; text: string }>;
  expect(JSON.parse(report[0]!.text)).toMatchObject({ archived: 0, notFound: ['12345678'] });
});

it('advertises date-time filters and forwards them through both recall modes and search', async () => {
  const filters = { since: '2026-01-01T00:00:00Z', until: '2026-02-01T00:00:00+02:00', tags: ['project', 'release'] };
  const { tools } = await client.listTools();
  for (const name of ['search_memory', 'recall_context']) {
    const properties = tools.find((tool) => tool.name === name)?.inputSchema.properties;
    expect(properties).toMatchObject({
      since: { type: 'string', format: 'date-time' },
      until: { type: 'string', format: 'date-time' },
      tags: { type: 'array', items: { type: 'string' } },
    });
  }
  const search = vi.spyOn(brain, 'search').mockResolvedValue([]);
  const recall = vi.spyOn(brain, 'recall').mockResolvedValue({ context: '', memories: [], latencyMs: 0 });
  const stream = vi.spyOn(brain, 'recallStream').mockImplementation(async function* () {
    yield { phase: 'complete', context: '', memories: [], latencyMs: 0 };
  });
  try {
    for (const [name, extra, spy] of [
      ['search_memory', {}, search],
      ['recall_context', {}, recall],
      ['recall_context', { progressive: true }, stream],
    ] as const) {
      const result = await client.callTool({ name, arguments: { query: 'query', ...filters, ...extra } });
      expect(result.isError).not.toBe(true);
      expect(spy).toHaveBeenCalledWith('query', expect.objectContaining(filters));
    }
    const invalid = await client.callTool({ name: 'search_memory', arguments: { query: 'query', since: 'yesterday' } });
    expect(invalid.isError).toBe(true);
  } finally {
    search.mockRestore();
    recall.mockRestore();
    stream.mockRestore();
  }
});
