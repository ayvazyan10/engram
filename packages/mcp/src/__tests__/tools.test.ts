/**
 * MCP tool-contract tests.
 *
 * Driven through a real MCP Client over an in-memory transport, so these
 * exercise the same path a connected AI client uses — tool registration,
 * argument validation and response shape — rather than calling handlers
 * directly.
 *
 * packages/mcp previously had no tests, while the audit found contract defects
 * here: get_reflections filtering after the DB LIMIT, the 'reflected' event
 * missing from the subscribe enum, decay_policy wiping consolidation settings,
 * and a cached rejected init promise bricking the server.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'path';
import os from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { getDb, schema } from '@engram-ai-memory/core';
import { cleanupTestDb } from '../test-helpers/cleanupTestDb.js';

const dbPath = path.join(os.tmpdir(), `engram-mcp-test-${Date.now()}.db`);

let client: Client;
let brain: typeof import('../server.js')['brain'];

/** Text payload of a tool result. */
function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((c) => c.text ?? '').join('\n');
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  return textOf(result);
}

/**
 * The SDK reports tool input-validation failures as a RESULT with isError:true
 * (or a rejected promise, depending on where validation trips) — not always a
 * rejection. Accept either, but require a failure.
 */
async function expectToolError(name: string, args: Record<string, unknown>): Promise<void> {
  const isError = await client.callTool({ name, arguments: args })
    .then((result) => (result as { isError?: boolean }).isError, () => true);
  expect(isError, `${name} should report an error`).toBe(true);
}

beforeAll(async () => {
  process.env['ENGRAM_DB_PATH'] = dbPath;
  vi.stubEnv('ENGRAM_NAMESPACE_MODE', 'project');
  vi.stubEnv('ENGRAM_NAMESPACE', 'mcp-tool-project');
  vi.stubEnv('ENGRAM_ADMIN_TOOLS', '1');

  const mod = await import('../server.js');
  brain = mod.brain;

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '1.0.0' });

  await Promise.all([
    mod.server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
});

afterAll(async () => {
  await client?.close().catch(() => {});
  try { brain?.shutdown(); } catch { /* best effort */ }
  cleanupTestDb(dbPath);
  vi.unstubAllEnvs();
});

describe('tool registration', () => {
  it('exposes the documented reflection tool set', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);

    // The LLM layer was removed — these must be gone.
    expect(names).not.toContain('trigger_reflection');
    expect(names).not.toContain('llm_status');

    // ...and replaced by the AI-driven pair.
    expect(names).toContain('request_reflection');
    expect(names).toContain('store_reflection');
    expect(names).toContain('get_reflections');
  });

  it('exposes the core memory tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);

    for (const expected of ['store_memory', 'search_memory', 'recall_context', 'memory_stats', 'forget']) {
      expect(names, expected).toContain(expected);
    }
  });

  it('reports the real package version, not a hardcoded 0.1.0', async () => {
    const version = client.getServerVersion();
    expect(version?.version).not.toBe('0.1.0');
    expect(version?.version).toMatch(/^\d+\.\d+\.\d+/);
  });
});

/** Stores a memory as if it were that day. */
async function storeOn(date: string, args: Record<string, unknown>): Promise<{ id: string }> {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(date) });
  try {
    return JSON.parse(await call('store_memory', args)) as { id: string };
  } finally {
    vi.useRealTimers();
  }
}

describe('store_memory & search_memory', () => {
  it('stores global: true as NULL even with an explicit namespace', async () => {
    const stored = JSON.parse(await call('store_memory', {
      content: 'The user prefers concise answers in all projects',
      global: true, namespace: 'mcp-tool-project',
    })) as { id: string };
    const rows = await getDb().select().from(schema.memories);
    expect(rows.find((row) => row.id === stored.id)?.namespace).toBeNull();
  });

  it.each([undefined, false])('keeps project storage when global is %s', async (global) => {
    const stored = JSON.parse(await call('store_memory', {
      content: `Project memory with global set to ${String(global)}`, global,
    })) as { id: string };
    const rows = await getDb().select().from(schema.memories);
    expect(rows.find((row) => row.id === stored.id)?.namespace).toBe('mcp-tool-project');
  });

  it('stores a memory and finds it again', async () => {
    const stored = await call('store_memory', {
      content: 'Engram stores embeddings as FP16 blobs',
      type: 'semantic',
      importance: 0.7,
    });
    expect(stored).toContain('"id"');

    const found = await call('search_memory', { query: 'FP16 embeddings', topK: 5, threshold: 0.1 });
    expect(found).toContain('FP16');
  });

  it('search_memory takes limit as an alias of topK, topK winning, default 10', async () => {
    const search = vi.spyOn(brain, 'search').mockResolvedValue([]);
    try {
      for (const [args, topK] of [
        [{ limit: 3 }, 3], [{ limit: 3, topK: 7 }, 7], [{}, 10],
      ] as const) {
        await call('search_memory', { query: 'anything', ...args });
        expect(search).toHaveBeenLastCalledWith('anything', expect.objectContaining({ topK }));
      }
      await expectToolError('search_memory', { query: 'anything', limit: 51 });
    } finally {
      search.mockRestore();
    }
  });

  it('stores a memory without a type as a fact, which does not fade', async () => {
    const stored = JSON.parse(await call('store_memory', { content: 'The user is allergic to penicillin' })) as { type: string };
    expect(stored.type).toBe('semantic');
  });

  it('treats an empty namespace as not given', async () => {
    await call('store_memory', { content: 'The greenhouse is watered at dawn', namespace: '' });
    const found = JSON.parse(await call('search_memory', { query: 'When is the greenhouse watered?' })) as { count: number };
    expect(found.count).toBe(1);
  });

  it('returns a memory in full when the query is its id, as the session digest writes it', async () => {
    const content = 'Release checklist. ' + 'Look at every page once more. '.repeat(40);
    const { id } = JSON.parse(await call('store_memory', { content })) as { id: string };
    for (const query of [id, id.slice(0, 8), `id ${id.slice(0, 8)}`]) {
      const found = JSON.parse(await call('search_memory', { query })) as { results: { id: string; content: string }[] };
      expect(found.results).toMatchObject([{ id, content }]);
    }
    const none = JSON.parse(await call('search_memory', { query: 'ffffffff', threshold: 1 })) as { count: number };
    expect(none.count).toBe(0);
  });

  it('tells from when a corrected text holds, in every answer that carries a date (A2-05)', async () => {
    const { id } = await storeOn('2026-01-10T00:00:00.000Z', { content: 'The orchard sensor reports on channel 11' });
    const dates = async (query: string) => (JSON.parse(await call('search_memory', { query })) as {
      results: { id: string; createdAt: string; contentUpdatedAt?: string }[];
    }).results.find((m) => m.id === id)!;
    expect(await dates('orchard sensor channel')).not.toHaveProperty('contentUpdatedAt');
    await call('update_memory', { id, content: 'The orchard sensor reports on channel 12' });
    const today = new Date().toISOString().slice(0, 10);
    for (const query of ['orchard sensor channel', id]) {
      expect(await dates(query)).toMatchObject({ createdAt: '2026-01-10T00:00:00.000Z', contentUpdatedAt: expect.stringContaining(today) });
    }
    const conflict = JSON.parse(await call('store_memory', { content: 'The orchard sensor reports on channel 13' })) as {
      contradictionCandidates: { items: Record<string, unknown>[] };
    };
    expect(conflict.contradictionCandidates.items).toEqual([expect.objectContaining({
      existingMemoryId: id, createdAt: '2026-01-10T00:00:00.000Z', contentUpdatedAt: expect.stringContaining(today),
    })]);
    await call('forget', { ids: getDb().select().from(schema.memories).all().filter((m) => m.content.includes('orchard')).map((m) => m.id) });
  });

  it('does not let a fact out of an older session replace a later decision (A2-01)', async () => {
    const session = await storeOn('2026-01-10T00:00:00.000Z', {
      content: 'User: which port does the billing API use?\nAssistant: The billing API runs on port 4901.', type: 'episodic', tags: ['pending-distill'],
    });
    const decision = JSON.parse(await call('store_memory', { content: 'The billing API runs on port 4902.' })) as { id: string };
    const { storedIds: [fact] } = JSON.parse(await call('complete_distill', {
      id: session.id, facts: [{ content: 'The billing API runs on port 4901.' }],
    })) as { storedIds: string[] };
    const { tasks } = JSON.parse(await call('get_contradiction_tasks', { limit: 100 })) as {
      tasks: { source: { id: string; contentUpdatedAt?: string }; target: { id: string; contentUpdatedAt?: string } }[];
    };
    const pair = tasks.find((task) => task.source.id === fact && task.target.id === decision.id)!;
    expect(pair.source.contentUpdatedAt).toBe('2026-01-10T00:00:00.000Z');
    expect(pair.target).not.toHaveProperty('contentUpdatedAt');
    const { resolution } = JSON.parse(await call('complete_contradiction_check', {
      sourceId: fact!, targetId: decision.id, verdict: 'contradiction', strategy: 'keep_newest',
    })) as { resolution: { keptId: string } };
    expect(resolution.keptId).toBe(decision.id);
  });

  it('does not take an old fact that an AI repeated in a session for a new statement', async () => {
    // Recall showed the AI 4901, it repeated it, and the nightly run finds that sentence in the session.
    const old = await storeOn('2026-01-10T00:00:00.000Z', { content: 'The invoice API runs on port 4901.' });
    const decision = await storeOn('2026-02-10T00:00:00.000Z', { content: 'The invoice API runs on port 4902.' });
    const session = await storeOn('2026-03-10T00:00:00.000Z', {
      content: 'Assistant: as noted before, the invoice API runs on port 4901.', type: 'episodic', tags: ['pending-distill'],
    });
    const { storedIds } = JSON.parse(await call('complete_distill', {
      id: session.id, facts: [{ content: 'The invoice API runs on port 4901.' }],
    })) as { storedIds: string[] };
    expect(storedIds).toEqual([old.id]);
    const { resolution } = JSON.parse(await call('complete_contradiction_check', {
      sourceId: decision.id, targetId: old.id, verdict: 'contradiction', strategy: 'keep_newest',
    })) as { resolution: { keptId: string } };
    expect(resolution.keptId).toBe(decision.id);
  });

  it('names the open conflict of a text that is stored again', async () => {
    const old = await storeOn('2026-01-10T00:00:00.000Z', { content: 'The parcel API runs on port 4901.' });
    const decision = await storeOn('2026-02-10T00:00:00.000Z', { content: 'The parcel API runs on port 4902.' });
    const again = JSON.parse(await call('store_memory', { content: 'The parcel API runs on port 4901.' })) as Record<string, unknown>;
    expect(again).toMatchObject({
      id: old.id, deduplicated: true, message: expect.stringMatching(/^Not stored again: .*Possible conflicts: 1 existing/),
      contradictionCandidates: { count: 1, items: [{
        existingMemoryId: decision.id, content: 'The parcel API runs on port 4902.', createdAt: '2026-02-10T00:00:00.000Z',
        signals: ['value_change'], suggestedStrategy: expect.any(String),
      }] },
    });
    await call('complete_contradiction_check', { sourceId: decision.id, targetId: old.id, verdict: 'none' });
    const settled = JSON.parse(await call('store_memory', { content: 'The parcel API runs on port 4901.' })) as Record<string, unknown>;
    expect(settled).not.toHaveProperty('contradictionCandidates');
    expect(settled.message).toMatch(/^Not stored again/);
  });

  it('refuses a webhook without events', async () => {
    await expectToolError('webhook_subscribe', { url: 'https://93.184.216.34/hook', events: [] });
  });

  it('rejects an out-of-range importance', async () => {
    await expectToolError('store_memory', { content: 'x', importance: 42 });
  });

  it('recall_context returns assembled context', async () => {
    await call('store_memory', { content: 'The dashboard runs on port 4902', type: 'semantic' });
    const ctx = await call('recall_context', { query: 'dashboard port', maxTokens: 500 });
    expect(typeof ctx).toBe('string');
  });
});

describe('reflection tools', () => {
  it('request_reflection returns reasoning tasks, never generated insights', async () => {
    for (let i = 0; i < 5; i++) {
      await call('store_memory', {
        content: `Reflection source memory number ${i} about deployment habits`,
        type: 'semantic',
        importance: 0.6,
      });
    }

    const text = await call('request_reflection');
    // Engram runs no LLM: the tool hands back prompts for the AI to reason over.
    expect(text).toMatch(/reflection task|not enough qualifying memories/i);
    if (text.includes('task')) {
      expect(text).toContain('TASK:');
      expect(text).toContain('store_reflection');
    }
  });

  it('store_reflection persists an insight and get_reflections returns it', async () => {
    const stored = await call('store_reflection', {
      type: 'pattern',
      insight: 'The user consistently deploys late in the evening.',
      confidence: 0.8,
    });
    expect(stored).toMatch(/stored pattern reflection/i);

    const listed = await call('get_reflections', { limit: 10 });
    expect(listed).toContain('deploys late in the evening');
  });

  it('store_reflection ignores a NO_INSIGHT result', async () => {
    const res = await call('store_reflection', { type: 'trend', insight: 'NO_INSIGHT' });
    expect(res).toMatch(/nothing stored/i);
  });

  it('get_reflections filters by type in SQL, so LIMIT cannot hide matches', async () => {
    // Add several non-pattern reflections AFTER the pattern one above. With the
    // old in-memory filtering (applied after the DB LIMIT) a small limit
    // returned zero patterns even though one existed.
    for (let i = 0; i < 5; i++) {
      await call('store_reflection', { type: 'trend', insight: `Trend observation ${i}`, confidence: 0.5 });
    }

    const patterns = await call('get_reflections', { limit: 3, type: 'pattern' });
    expect(patterns).toContain('deploys late in the evening');
  });

  it('rejects an unknown reflection type', async () => {
    await expectToolError('store_reflection', { type: 'nonsense', insight: 'x' });
  });
});

describe('webhook_subscribe', () => {
  it('accepts the reflected event', async () => {
    process.env['ENGRAM_WEBHOOK_ALLOW_PRIVATE'] = 'true';
    try {
      const res = await call('webhook_subscribe', {
        url: 'http://127.0.0.1:9999/hook',
        events: ['reflected', 'stored'],
      });
      expect(res).toContain('Webhook subscribed');
    } finally {
      delete process.env['ENGRAM_WEBHOOK_ALLOW_PRIVATE'];
    }
  });

  it('rejects an unknown event name', async () => {
    await expectToolError('webhook_subscribe', { url: 'https://example.com/h', events: ['not-an-event'] });
  });
});

describe('decay_policy', () => {
  it('merges consolidation settings instead of replacing them', async () => {
    const before = (JSON.parse(await call('decay_policy', { action: 'get' })) as {
      policy: { consolidation: { minClusterSize: number; minEpisodicAgeMs: number; enabled: boolean } };
    }).policy;
    expect(before.consolidation.minClusterSize).toBeGreaterThan(0);

    await call('decay_policy', { action: 'update', consolidationEnabled: false });

    const after = (JSON.parse(await call('decay_policy', { action: 'get' })) as {
      policy: typeof before;
    }).policy;
    expect(after.consolidation.enabled).toBe(false);
    // Regression: replacing the object wiped these back to undefined.
    expect(after.consolidation.minClusterSize).toBe(before.consolidation.minClusterSize);
    expect(after.consolidation.minEpisodicAgeMs).toBe(before.consolidation.minEpisodicAgeMs);
  });
});

describe('stats & forget', () => {
  it('memory_stats reports totals', async () => {
    const stats = await call('memory_stats');
    expect(stats).toContain('total');
  });

  it('forget archives a memory', async () => {
    const stored = await call('store_memory', { content: 'Temporary note to forget', type: 'episodic' });
    const id = (JSON.parse(stored) as { id: string }).id;

    const res = await call('forget', { ids: [id] });
    expect(res.toLowerCase()).toMatch(/forgot|archiv/);
  });
});
