/**
 * `engram model`: what it tells, what it refuses and what it leaves behind in
 * the config. Core moves the vectors and has its own tests, so here it is asked
 * with a stand-in.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { stripVTControlCharacters } from 'node:util';
import * as core from '@engram-ai-memory/core';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../engramConfig.js';
import type { EngramConfig } from '../engramConfig.js';
import { modelHint, registerModelCommands, switchObstacles } from '../modelCommands.js';

const cloud = vi.hoisted(() => ({ model: null as string | null, pages: [] as unknown[][], error: undefined as Error | undefined, closed: 0 }));

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));
vi.mock('@engram-ai-memory/core', async (importOriginal) => ({
  ...await importOriginal<typeof core>(),
  switchStoredModel: vi.fn(),
  createPgSyncConnection: async () => {
    if (cloud.error) throw cloud.error;
    return { close: async () => { cloud.closed++; } };
  },
  PgSyncClient: class {
    async getSharedEmbeddingModel() { return cloud.model; }
    async *memoriesWithModel() { yield* cloud.pages; }
  },
}));

const OLD = 'Xenova/all-MiniLM-L6-v2';
const NEW = 'someone/new-model';

let home: string;
let config: EngramConfig;
let output: string[];
let api: ReturnType<typeof vi.fn>;
const text = () => stripVTControlCharacters(output.join('\n'));

function store(models: (string | null)[]): void {
  const db = core.getDb(config.dbPath);
  for (const [i, embeddingModel] of models.entries()) {
    db.insert(core.schema.memories).values({
      id: `memory-${i}`, type: 'semantic', content: `Note ${i}`, embedding: Buffer.alloc(768), embeddingModel,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }).run();
  }
  core.closeDb();
}

async function model(...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerModelCommands(program, {
    loadConfig: () => config, saveConfig: (next) => { config = next; }, api: api as never,
  });
  await program.parseAsync(['node', 'engram', 'model', ...args]);
}

/** Core that calculates two memories and then changes the store. */
function movingCore(): void {
  vi.mocked(core.switchStoredModel).mockImplementation(async (_model, options = {}) => {
    for await (const _page of options.known ?? []) { /* core saves them */ }
    options.onProgress?.({ total: 2, done: 0, share: 0 });
    options.onProgress?.({ total: 2, done: 2, share: 1 });
    await options.beforeSwap?.();
    return { changed: 2, calculated: 2 };
  });
}

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engram-model-')));
  config = defaultConfig(home);
  output = [];
  api = vi.fn(async (_method: string, route: string) => route === '/api/embeddings/status' ? { currentModel: NEW } : []);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('ENGRAM_DB_PATH', undefined);
  vi.stubEnv('ENGRAM_EMBEDDING_MODEL', '');
  vi.spyOn(console, 'log').mockImplementation((line = '') => { output.push(String(line)); });
  Object.assign(cloud, { model: null, pages: [], error: undefined, closed: 0 });
  vi.mocked(core.switchStoredModel).mockReset();
  movingCore();
});

afterEach(() => {
  core.closeDb();
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('engram model', () => {
  it('says that there is no store yet without creating one', async () => {
    await model();
    expect(text()).toContain(`No memories at ${config.dbPath} yet`);
    await model('switch');
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(config.dbPath)).toBe(false);
  });

  it('shows the model in use, hidden memories, a fixed model and what can be restored', async () => {
    store([OLD, OLD, NEW, null]);
    config.embeddingModel = OLD;
    fs.writeFileSync(`${config.dbPath}.vectors-${encodeURIComponent(NEW)}`, '');
    await model();
    expect(text()).toContain(`In use:                   ${OLD} (2 memories)`);
    expect(text()).toContain(`1 memories use ${NEW}, so search cannot find them. Fix: engram model switch ${OLD}`);
    expect(text()).toContain('1 memories use an unrecorded model');
    expect(text()).toContain(`Fixed in the config:      ${OLD}`);
    expect(text()).toContain(`Saved vectors:            ${NEW} → engram model switch ${NEW}`);
    expect(text()).toContain('Move to the default:      engram model switch\n');
  });
});

describe('engram model switch', () => {
  it('moves the store, frees a fixed model and checks the running server', async () => {
    store([OLD, OLD]);
    config.embeddingModel = OLD;
    await model('switch', NEW);
    expect(vi.mocked(core.switchStoredModel).mock.calls.map(([name]) => name)).toEqual([NEW, NEW]);
    expect(config.embeddingModel).toBe('');
    expect(text()).toContain(`2 memories now use ${NEW}`);
    expect(text()).toContain('The running Engram server uses it too');
    expect(text()).toContain(`To go back: engram model switch ${OLD}`);
    expect(process.exitCode).toBeUndefined();
  });

  it('goes to the default model when none is named', async () => {
    store([OLD]);
    vi.mocked(core.switchStoredModel).mockResolvedValue({ changed: 0, calculated: 0 });
    await model('switch');
    expect(core.switchStoredModel).toHaveBeenCalledWith(core.DEFAULT_MODEL_ID, expect.anything());
    expect(text()).toContain(`already use ${core.DEFAULT_MODEL_ID}`);
  });

  it.each([
    ['still uses the old model', async (_method: string, route: string) => route === '/api/embeddings/status' ? { currentModel: OLD } : [], `still uses ${OLD}. Restart it`],
    ['fails to search', async () => { throw new Error('API 500: /api/search'); }, 'cannot search with it. Restart it'],
    ['does not run', async () => { throw new TypeError('fetch failed'); }, undefined],
  ])('reports a server that %s', async (_name, answer, expected) => {
    store([OLD]);
    api.mockImplementation(answer);
    await model('switch', NEW);
    if (expected) expect(text()).toContain(expected);
    else expect(text()).not.toContain('The running Engram server');
  });

  it('refuses the change while something would stop finding memories, and says what was needed from the start', async () => {
    store([OLD]);
    vi.stubEnv('ENGRAM_EMBEDDING_MODEL', OLD);
    await model('switch', NEW);
    expect(process.exitCode).toBe(1);
    expect(core.switchStoredModel).toHaveBeenCalledTimes(1);
    expect(text().match(/This terminal sets ENGRAM_EMBEDDING_MODEL/g)).toHaveLength(2);
    expect(text()).toContain('Not changed yet');
    expect(text()).not.toContain('now use');
  });

  it('looks for finished vectors in the cloud and tells how the other computers follow', async () => {
    store([OLD]);
    config.syncUrl = 'postgres://u:p@127.0.0.1:1/engram?sslmode=disable';
    Object.assign(cloud, { model: OLD, pages: [[{}, {}], [{}]] });
    await model('switch', NEW);
    expect(text()).toContain('Found 3 finished vectors in the sync database');
    expect(text()).toContain(`the sync database still uses ${OLD}`);
    expect(text()).toContain('engram cloud sync --re-embed');
    expect(text()).toContain(`On every other computer: engram model switch ${NEW}`);
    expect(cloud.closed).toBe(2);

    output = [];
    cloud.model = NEW;
    await model('switch', NEW);
    expect(text()).toContain('Cloud sync goes on');

    output = [];
    cloud.error = new Error('connect ECONNREFUSED');
    await model('switch', NEW);
    expect(text()).toContain('Cannot look for finished vectors in the sync database: connect ECONNREFUSED');
    expect(text()).toContain('Cloud sync not checked: connect ECONNREFUSED');
    expect(process.exitCode).toBeUndefined();
  });

  it('warns when only a server or an AI app knows the sync address', async () => {
    store([OLD]);
    core.getDb(config.dbPath).insert(core.schema.syncState).values({ id: 'target', deviceId: 'd', createdAt: '2026-01-01' }).run();
    core.closeDb();
    await model('switch', NEW);
    expect(text()).toContain('This store syncs with a cloud database that the CLI does not know');
  });
});

describe('switchObstacles', () => {
  const write = (file: string, contents: unknown): void => {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), typeof contents === 'string' ? contents : JSON.stringify(contents));
  };

  it('finds the model that each AI client fixes, and ignores blank, equal and foreign ones', () => {
    store([OLD]);
    const entry = (pin: string) => ({ command: 'node', env: { ENGRAM_EMBEDDING_MODEL: pin } });
    write('.claude.json', { history: 'ENGRAM_EMBEDDING_MODEL', mcpServers: { engram: entry(''), other: entry(OLD) } });
    write('.cursor/mcp.json', { mcpServers: { engram: entry(OLD) } });
    write('.codeium/windsurf/mcp_config.json', '{ broken');
    write('.codex/config.toml', `[mcp_servers.engram.env]\n# ENGRAM_EMBEDDING_MODEL = "x"\n"ENGRAM_EMBEDDING_MODEL" = "${OLD}"\n`);
    write('.config/opencode/opencode.json', { mcp: { engram: { environment: { ENGRAM_EMBEDDING_MODEL: NEW } } } });
    expect(switchObstacles(NEW, config.dbPath, home)).toEqual([
      `Cursor fixes the model ${OLD}. Remove ENGRAM_EMBEDDING_MODEL from ${path.join(home, '.cursor/mcp.json')} and restart Cursor.`,
      `Codex CLI fixes the model ${OLD}. Remove ENGRAM_EMBEDDING_MODEL from ${path.join(home, '.codex/config.toml')} and restart Codex CLI.`,
    ]);
  });

  it.runIf(process.platform === 'linux')('finds running programs with a fixed model, or older than this version', async () => {
    store([OLD]);
    const open = async (pin: string) => {
      const child = spawn(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(config.dbPath)}); console.log('open'); setInterval(() => {}, 1000)`],
        { env: { PATH: process.env['PATH'], ENGRAM_EMBEDDING_MODEL: pin }, stdio: ['ignore', 'pipe', 'ignore'] });
      await new Promise((resolve) => child.stdout.once('data', resolve));
      return child;
    };
    const fixed = await open(OLD);
    const free = await open('');
    try {
      const obstacles = switchObstacles(NEW, config.dbPath, home);
      expect(obstacles).toHaveLength(1);
      expect(obstacles[0]).toMatch(new RegExp(`^PID ${fixed.pid} .*was started with the fixed model ${OLD}`));

      // Engram installed after they started.
      const installed = () => vi.spyOn(fs, 'statSync').mockReturnValueOnce({ mtimeMs: Date.now() + 60_000 } as never);
      installed();
      expect(switchObstacles(NEW, config.dbPath, home)[1]).toMatch(new RegExp(`^PID ${free.pid} .*started before this version`));
      installed();
      // Every version runs the earlier models, so going back is always possible.
      expect(switchObstacles(OLD, config.dbPath, home)).toEqual([]);
    } finally {
      fixed.kill();
      free.kill();
    }
  });
});

describe('modelHint', () => {
  it('names the command once for a store on an earlier default, and never fails', async () => {
    await modelHint(config);
    expect(output).toEqual([]);
    store([OLD]);
    await modelHint(config);
    expect(text()).toContain(`Your memories use the search model ${OLD}. This version has a better one: engram model switch`);
    output = [];
    config.dbPath = home; // A folder is no database.
    await modelHint(config);
    expect(output).toEqual([]);
  });

  it('says nothing about a model that the user chose', async () => {
    store([NEW]);
    await modelHint(config);
    expect(output).toEqual([]);
  });
});
