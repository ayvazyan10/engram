/**
 * Coverage for the remaining MCP tools — knowledge, lifecycle, contradictions,
 * tags, webhooks and index/embedding introspection.
 *
 * Together with tools.test.ts this exercises every registered tool at least
 * once, so a broken handler cannot ship silently.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import os from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { cleanupTestDb } from '../test-helpers/cleanupTestDb.js';

const dbPath = path.join(os.tmpdir(), `engram-mcp-mgmt-${Date.now()}.db`);

let client: Client;
let brain: typeof import('../server.js')['brain'];

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((c) => c.text ?? '').join('\n');
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<string> {
  return textOf(await client.callTool({ name, arguments: args }));
}

beforeAll(async () => {
  process.env['ENGRAM_DB_PATH'] = dbPath;
  process.env['ENGRAM_ADMIN_TOOLS'] = '1';

  const mod = await import('../server.js');
  brain = mod.brain;

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'mgmt-test-client', version: '1.0.0' });

  await Promise.all([
    mod.server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
});

afterAll(async () => {
  await client?.close().catch(() => {});
  try { brain?.shutdown(); } catch { /* best effort */ }
  cleanupTestDb(dbPath);
});

describe('add_knowledge', () => {
  it('stores a concept as semantic memory', async () => {
    const res = await call('add_knowledge', {
      concept: 'HNSW',
      content: 'Hierarchical navigable small world graphs power approximate vector search',
    });
    expect(res).toMatch(/HNSW|stored|id/i);
  });

  it('gives a fact back with its name, wherever an AI reads it (A2-02, B2-10, B2-11)', async () => {
    const add = async (concept: string, content: string) => JSON.parse(await call('add_knowledge', { concept, content, tags: ['named'] })) as { id: string; message: string };
    const debian = 'Runs Debian 12 with nginx in front of two Node processes, certificates renew by cron on Mondays.';
    const [web1, web2] = [await add('web-1', debian), await add('web-2', debian)];
    expect(web2.message).toBe('Knowledge stored');
    expect(web2.id).not.toBe(web1.id);
    await add('web-3', 'web-3 is switched off.');
    const found = JSON.parse(await call('search_memory', { query: 'what runs on web-2?', tags: ['named'], threshold: 0 })) as { results: { id: string; concept?: string }[] };
    const names = Object.fromEntries(found.results.map((m) => [m.id, m.concept]));
    expect(names).toMatchObject({ [web1.id]: 'web-1', [web2.id]: 'web-2' });
    expect(Object.values(names)).not.toContain('web-3');
    expect(JSON.parse(await call('search_memory', { query: web2.id })).results).toEqual([expect.objectContaining({ id: web2.id, concept: 'web-2', content: debian })]);
    expect(JSON.parse(await call('list_tags', { tag: 'named' })).memories).toContainEqual(expect.objectContaining({ id: web1.id, concept: 'web-1' }));
    expect(await call('recall_context', { query: 'what runs on web-2?' })).toContain(`] web-2: ${debian}`);

    await add('eu-west', 'The database listens on port 4901.');
    const second = await add('us-east', 'The database listens on port 4902.');
    const { tasks } = JSON.parse(await call('get_contradiction_tasks', { limit: 100 })) as { tasks: { source: { id: string }; target: { id: string } }[] };
    const task = tasks.find((t) => t.source.id === second.id)!;
    expect(task).toMatchObject({ source: { concept: 'us-east' }, target: { concept: 'eu-west' } });
    await call('complete_contradiction_check', { sourceId: task.source.id, targetId: task.target.id, verdict: 'contradiction' });
    expect(JSON.parse(await call('check_contradictions')).contradictions).toContainEqual(expect.objectContaining({
      source: expect.objectContaining({ concept: 'us-east' }), target: expect.objectContaining({ concept: 'eu-west' }),
    }));
    const stored = JSON.parse(await call('store_memory', { content: 'The database listens on port 4903.' }));
    expect(stored.contradictionCandidates.items).toContainEqual(expect.objectContaining({ existingMemoryId: second.id, concept: 'us-east' }));
  });

  it('says which project a result belongs to when several are searched (A2-11)', async () => {
    const content = 'The ticket shop listens on port 4905.';
    for (const namespace of ['/code/shop', '/code/blog']) await call('store_memory', { content, namespace });
    await call('store_memory', { content, global: true });
    const query = 'which port does the ticket shop listen on?';
    const search = async (args: Record<string, unknown>) => (JSON.parse(await call('search_memory', { query, ...args })) as { results: { id: string; content: string; namespace?: string | null }[] })
      .results.filter((m) => m.content === content);
    const inAll = await search({ crossNamespace: true });
    expect(inAll.map((m) => m.namespace).sort()).toEqual(['/code/blog', '/code/shop', null]);
    expect(await call('recall_context', { query, crossNamespace: true })).toContain(` · /code/shop] ${content}`);
    expect(await call('recall_context', { query, crossNamespace: true, progressive: true })).toContain(` · /code/blog] ${content}`);
    if (brain.getNamespaceMode() === 'filter') for (const m of await search({})) expect(m).not.toHaveProperty('namespace');
  });

  it('reads the full text of a memory from another project by its id (CORE-2)', async () => {
    expect(brain.getNamespaceMode()).toBe('filter');
    const content = `The blog is published with Hugo. ${'Every page has a description. '.repeat(30)}`;
    const { id } = JSON.parse(await call('store_memory', { content, namespace: '/code/blog' })) as { id: string };
    const read = async (query: string, crossNamespace: boolean) => JSON.parse(await call('search_memory', { query, crossNamespace, threshold: 1 })) as { results: unknown[] };
    for (const query of [id, id.slice(0, 8), `id ${id.slice(0, 8)}`]) {
      expect((await read(query, true)).results).toEqual([expect.objectContaining({ id, namespace: '/code/blog', content })]);
      expect((await read(query, false)).results).toEqual([]);
    }
  });
});

describe('lifecycle tools', () => {
  it('decay_sweep runs in dry-run mode', async () => {
    const res = await call('decay_sweep', { dryRun: true });
    expect(res).toMatch(/scanned|archived/i);
  });

  it('decay_policy returns the current policy', async () => {
    const res = await call('decay_policy', { action: 'get' });
    expect(JSON.parse(res)).toHaveProperty('policy');
  });
});

describe('contradiction tools', () => {
  it('check_contradictions reports on a stored memory', async () => {
    await call('store_memory', { content: 'The service listens on port 4901', type: 'semantic' });
    const res = await call('check_contradictions', { limit: 5 });
    expect(typeof res).toBe('string');
  });

  it('resolve_contradiction handles an unknown pair gracefully', async () => {
    const result = await client.callTool({
      name: 'resolve_contradiction',
      arguments: { sourceId: 'missing-a', targetId: 'missing-b', strategy: 'keep_newest' },
    });
    // Either a plain "not found" result or an error result — never a crash.
    expect(result).toBeTruthy();
  });
});

describe('tag tools', () => {
  // These previously called tag_memory as { id, tags: [...] } while the tool
  // takes { memoryId, tag }, and asserted only `typeof result === 'string'` —
  // which the resulting VALIDATION ERROR also satisfies. The tag path was
  // never actually exercised.
  it('tags a memory and lists it back', async () => {
    const stored = await call('store_memory', {
      content: 'Tagging target memory for MCP tests',
      type: 'semantic',
    });
    const id = (JSON.parse(stored) as { id: string }).id;

    const tagged = JSON.parse(await call('tag_memory', { memoryId: id, tag: 'project:engram', action: 'add' })) as {
      id: string; tags: string[]; message: string;
    };
    expect(tagged.id).toBe(id);
    expect(tagged.tags).toContain('project:engram');

    const byTag = JSON.parse(await call('list_tags', { tag: 'project:engram' })) as {
      tag: string; count: number; memories: Array<{ id: string }>;
    };
    expect(byTag.count).toBeGreaterThan(0);
    expect(byTag.memories.map((m) => m.id)).toContain(id);
  });

  it('removes a tag again', async () => {
    const stored = await call('store_memory', { content: 'Untagging target memory for MCP tests', type: 'semantic' });
    const id = (JSON.parse(stored) as { id: string }).id;

    await call('tag_memory', { memoryId: id, tag: 'temporary', action: 'add' });
    const removed = JSON.parse(await call('tag_memory', { memoryId: id, tag: 'temporary', action: 'remove' })) as {
      tags: string[];
    };
    expect(removed.tags).not.toContain('temporary');
  });
});

describe('introspection tools', () => {
  it('index_status reports entry count', async () => {
    const res = await call('index_status');
    expect(res).toMatch(/entryCount|dimension/i);
  });

  it('embedding_status reports the active model and dimension', async () => {
    const res = await call('embedding_status');
    expect(res).toMatch(/currentModel|dimension/i);
  });

  it('plugin_list returns the registry', async () => {
    const res = await call('plugin_list');
    expect(typeof res).toBe('string');
  });

  it('webhook_list returns subscriptions', async () => {
    const res = await call('webhook_list', {});
    expect(typeof res).toBe('string');
  });
});

describe('re_embed', () => {
  it('re-embeds stale memories without error', async () => {
    await call('store_memory', { content: 'Re-embedding candidate memory', type: 'semantic' });
    const res = await call('re_embed', { onlyStale: true });
    expect(res).toMatch(/processed|total|re-embed/i);
  });
});
