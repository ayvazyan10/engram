/**
 * The code_map tool and the ENGRAM_CODEMAP branches around it.
 *
 * Driven through a real MCP Client over an in-memory transport. Protects the
 * four ops and their result shape, the "not indexed" answer, the missing-field
 * error, memories linked by store_memory's code_refs (and unlinked by forget)
 * or inferred from the memory text when none are given, explicit links listed
 * first, that a failing link never fails the store, and that every call is logged.
 *
 * codeMapEnabled() is read when the tools register and getCodeMap() opens
 * codemap.db next to ENGRAM_DB_PATH once, so the env is set before the server
 * is imported and the database lives in its own temp directory.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { getCodeMap } from '../codemap-tool.js';
import { cleanupTestDb } from '../test-helpers/cleanupTestDb.js';

const NAMESPACE = 'codemap-tool-project';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-mcp-codemap-'));
const dbPath = path.join(tmpDir, 'engram.db');
const repo = path.join(tmpDir, 'repo');

let client: Client;
let brain: typeof import('../server.js')['brain'];

type CallResult = { isError?: boolean; text: string };

async function call(name: string, args: Record<string, unknown> = {}): Promise<CallResult> {
  const result = await client.callTool({ name, arguments: args }) as {
    isError?: boolean; content?: Array<{ type: string; text?: string }>;
  };
  return { isError: result.isError, text: (result.content ?? []).map((c) => c.text ?? '').join('\n') };
}

type Node = { kind: string; name: string; path: string };
type MapResult = {
  message?: string;
  nodes?: Node[];
  target?: Node[];
  callers?: { node: Node }[];
  affected?: { node: Node }[];
  node?: Node | null;
  children?: Node[];
  memories?: { id: string; inferred?: boolean }[];
};

async function codeMap(args: Record<string, unknown>): Promise<MapResult> {
  const result = await call('code_map', args);
  expect(result.isError, result.text).toBeFalsy();
  return JSON.parse(result.text) as MapResult;
}

beforeAll(async () => {
  vi.stubEnv('ENGRAM_DB_PATH', dbPath);
  vi.stubEnv('ENGRAM_CODEMAP', '1');
  vi.stubEnv('ENGRAM_NAMESPACE_MODE', 'project');
  vi.stubEnv('ENGRAM_NAMESPACE', NAMESPACE);

  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'util.ts'), 'export function helper() {\n  return 1;\n}\n');
  fs.writeFileSync(path.join(repo, 'src', 'main.ts'),
    "import { helper } from './util.js';\n\nexport function run() {\n  return helper();\n}\n");

  const mod = await import('../server.js');
  brain = mod.brain;

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([mod.server.connect(serverTransport), client.connect(clientTransport)]);
});

afterAll(async () => {
  await client?.close().catch(() => {});
  try { brain?.shutdown(); } catch { /* best effort */ }
  try { getCodeMap().close(); } catch { /* best effort */ }
  cleanupTestDb(dbPath);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('before indexing', () => {
  it('lists code_map and the code_refs field on store_memory', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('code_map');
    const store = tools.find((t) => t.name === 'store_memory');
    expect(Object.keys(store?.inputSchema.properties ?? {})).toContain('code_refs');
  });

  it('answers with the NOT_INDEXED message for a namespace with no index', async () => {
    expect(brain.getNamespace()).toBe(NAMESPACE);
    const result = await codeMap({ op: 'where', query: 'helper' });
    expect(result.message).toMatch(/no code map yet/);
    expect(result.nodes).toBeUndefined();
  });
});

describe('indexed repository', () => {
  beforeAll(async () => {
    await getCodeMap().index({ root: repo, namespace: NAMESPACE, files: ['src/util.ts', 'src/main.ts'] });
  });

  it('where finds a symbol by name, honouring limit', async () => {
    const result = await codeMap({ op: 'where', query: 'helper', limit: 5 });
    expect(result.nodes?.some((n) => n.name === 'helper' && n.path === 'src/util.ts')).toBe(true);
    expect(result.memories).toEqual([]);
  });

  it('who_calls returns the target symbol', async () => {
    const result = await codeMap({ op: 'who_calls', query: 'helper', path: 'src/util.ts', depth: 2 });
    expect(result.target?.[0]?.name).toBe('helper');
    expect(Array.isArray(result.callers)).toBe(true);
  });

  it('impact works by symbol query and by path, and limit caps affected', async () => {
    const bySymbol = await codeMap({ op: 'impact', query: 'helper' });
    expect(bySymbol.target?.some((n) => n.name === 'helper')).toBe(true);

    const byPath = await codeMap({ op: 'impact', path: 'src/util.ts', limit: 1 });
    expect(byPath.target?.some((n) => n.kind === 'file' && n.path === 'src/util.ts')).toBe(true);
    expect(byPath.affected?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it('outline returns the project without a path and a file with one', async () => {
    const project = await codeMap({ op: 'outline' });
    expect(project.node?.kind).toBe('project');
    expect(project.children?.length).toBeGreaterThan(0);

    const file = await codeMap({ op: 'outline', path: 'src/util.ts' });
    expect(file.node?.kind).toBe('file');
    expect(file.children?.some((n) => n.name === 'helper')).toBe(true);
  });

  it('reports the missing field instead of guessing', async () => {
    const result = await call('code_map', { op: 'who_calls' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('needs "query"');
  });

  it('returns empty results, not NOT_INDEXED, for a miss in an indexed namespace', async () => {
    const result = await codeMap({ op: 'where', query: 'doesNotExistAnywhere' });
    expect(result.nodes).toEqual([]);
    expect(result.message).toBeUndefined();
  });

  it('still answers when the usage log fails', async () => {
    const spy = vi.spyOn(getCodeMap(), 'logUsage').mockImplementationOnce(() => { throw new Error('log down'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await codeMap({ op: 'where', query: 'run' });
      expect(result.nodes?.some((n) => n.name === 'run')).toBe(true);
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
  });

  it('logs usage for every op', () => {
    const ops = getCodeMap().usageStats(NAMESPACE).map((s) => s.op);
    expect(ops).toEqual(expect.arrayContaining(['where', 'who_calls', 'impact', 'outline']));
    const where = getCodeMap().usageStats(NAMESPACE).find((s) => s.op === 'where');
    expect(where?.hits).toBeGreaterThan(0);
  });
});

describe('memories linked by code_refs', () => {
  it('links a stored memory and returns it from code_map until it is forgotten', async () => {
    const stored = JSON.parse((await call('store_memory', {
      content: 'helper in util.ts must stay pure because the cache relies on it',
      code_refs: [{ path: 'src/util.ts', symbol: 'helper' }],
    })).text) as { id: string; codeRefsError?: string };
    expect(stored.id).toBeTruthy();
    expect(stored.codeRefsError).toBeUndefined();

    const linked = await codeMap({ op: 'where', query: 'helper' });
    expect(linked.memories?.map((m) => m.id)).toContain(stored.id);

    const forgot = await call('forget', { ids: [stored.id] });
    expect(forgot.isError).toBeFalsy();
    expect(getCodeMap().memoryRefsFor(NAMESPACE, ['src/util.ts'], ['helper'])
      .map((r) => r.memoryId)).not.toContain(stored.id);

    const after = await codeMap({ op: 'where', query: 'helper' });
    expect(after.memories?.map((m) => m.id) ?? []).not.toContain(stored.id);
  });

  it('keeps the memory and reports codeRefsError when linking fails', async () => {
    const spy = vi.spyOn(getCodeMap(), 'addMemoryRefs').mockImplementationOnce(() => { throw new Error('refs down'); });
    try {
      const stored = JSON.parse((await call('store_memory', {
        content: 'main.ts run() is the only entry point of the fixture repository',
        code_refs: [{ path: 'src/main.ts', symbol: 'run' }],
      })).text) as { id: string; codeRefsError?: string };
      expect(stored.id).toBeTruthy();
      expect(stored.codeRefsError).toBe('refs down');
    } finally {
      spy.mockRestore();
    }
  });

  it('forget still succeeds when clearing the refs fails', async () => {
    const stored = JSON.parse((await call('store_memory', {
      content: 'the fixture repository has exactly two source files under src',
      code_refs: [{ path: 'src/main.ts' }],
    })).text) as { id: string };
    const spy = vi.spyOn(getCodeMap(), 'removeMemoryRefs').mockImplementationOnce(() => { throw new Error('cleanup down'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const forgot = await call('forget', { ids: [stored.id] });
      expect(forgot.isError).toBeFalsy();
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
  });
});

describe('memories linked by inference', () => {
  const refsOf = (id: string) => getCodeMap().memoryRefsFor(NAMESPACE, ['src/main.ts', 'src/util.ts'], [])
    .filter((r) => r.memoryId === id);

  it('infers refs from the text of a memory stored without code_refs, listed after explicit ones', async () => {
    const inferred = JSON.parse((await call('store_memory', {
      content: 'The `src/main.ts:run` entry point delegates all arithmetic to src/util.ts for now',
    })).text) as { id: string };
    const explicit = JSON.parse((await call('store_memory', {
      content: 'run is exported so the integration fixture can import it directly from main',
      code_refs: [{ path: 'src/main.ts', symbol: 'run' }],
    })).text) as { id: string };
    expect(refsOf(inferred.id).map((r) => `${r.path}:${r.symbol ?? ''}:${r.inferred}`).sort()).toEqual([
      'src/main.ts::true', 'src/main.ts:run:true', 'src/util.ts::true',
    ]);

    const result = await codeMap({ op: 'outline', path: 'src/main.ts' });
    const ids = result.memories?.map((m) => m.id) ?? [];
    expect(ids).toContain(inferred.id);
    expect(ids.indexOf(explicit.id)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(explicit.id)).toBeLessThan(ids.indexOf(inferred.id));
    expect(result.memories?.find((m) => m.id === inferred.id)?.inferred).toBe(true);
    expect(result.memories?.find((m) => m.id === explicit.id)?.inferred).toBe(false);
  });

  it('skips inference when code_refs are given', async () => {
    const stored = JSON.parse((await call('store_memory', {
      content: 'Only src/util.ts matters here even though src/main.ts imports it at startup',
      code_refs: [{ path: 'src/util.ts' }],
    })).text) as { id: string };
    expect(refsOf(stored.id)).toEqual([{ memoryId: stored.id, path: 'src/util.ts', inferred: false }]);
  });

  it('keeps the memory when inference fails', async () => {
    const spy = vi.spyOn(getCodeMap(), 'inferMemoryRefs').mockImplementationOnce(() => { throw new Error('infer down'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const stored = JSON.parse((await call('store_memory', {
        content: 'src/main.ts is rebuilt from scratch on every fixture run',
      })).text) as { id: string; codeRefsError?: string };
      expect(stored.id).toBeTruthy();
      expect(stored.codeRefsError).toBeUndefined();
      expect(quiet).toHaveBeenCalledWith('[engram-mcp] code ref inference failed:', expect.any(Error));
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
  });
});
