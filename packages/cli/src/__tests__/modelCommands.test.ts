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
import { modelHint, registerModelCommands, storeUsers } from '../modelCommands.js';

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
    ['fails to search', async () => { throw new Error('API 500: /api/search'); }, 'cannot search with it. Run engram update, then engram stop and engram start'],
    ['wants a key', async () => { throw new Error('API 401: /api/search'); }, 'was not checked (API 401: /api/search). It needs the key that ENGRAM_API_KEY does not hold here'],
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

    // A run that was stopped after the change, started again.
    output = [];
    vi.mocked(core.switchStoredModel).mockResolvedValueOnce({ changed: 0, calculated: 0 });
    await model('switch', NEW);
    expect(text()).toContain(`On every other computer: engram model switch ${NEW}`);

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

describe('storeUsers', () => {
  const write = (file: string, contents: unknown): string => {
    const target = path.join(home, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof contents === 'string' ? contents : JSON.stringify(contents));
    return target;
  };
  const obstacles = (model = NEW) => storeUsers(model, config, home).obstacles;

  it('finds the model that each AI client fixes, and ignores blank, equal and foreign ones', () => {
    store([OLD]);
    const entry = (pin: string) => ({ command: 'node', env: { ENGRAM_EMBEDDING_MODEL: pin } });
    write('.claude.json', { history: 'ENGRAM_EMBEDDING_MODEL', mcpServers: { engram: entry(''), other: entry(OLD) } });
    write('.cursor/mcp.json', { mcpServers: { engram: entry(OLD) } });
    write('.codeium/windsurf/mcp_config.json', '{ broken');
    write('.codex/config.toml', `[mcp_servers.engram.env]\n# ENGRAM_EMBEDDING_MODEL = "x"\n"ENGRAM_EMBEDDING_MODEL" = "${OLD}"\n`);
    write('.config/opencode/opencode.json', { mcp: { engram: { environment: { ENGRAM_EMBEDDING_MODEL: NEW } } } });
    vi.stubEnv('APPDATA', path.join(home, 'AppData/Roaming'));
    const folder = { darwin: 'Library/Application Support', win32: 'AppData/Roaming' }[process.platform as string] ?? '.config';
    const desktop = write(`${folder}/Claude/claude_desktop_config.json`,
      { mcpServers: { engram: entry(OLD) } });
    expect(obstacles()).toEqual([
      `Cursor fixes the model ${OLD}. Remove ENGRAM_EMBEDDING_MODEL from ${path.join(home, '.cursor/mcp.json')} and restart Cursor.`,
      `Codex CLI fixes the model ${OLD}. Remove ENGRAM_EMBEDDING_MODEL from ${path.join(home, '.codex/config.toml')} and restart Codex CLI.`,
      `Claude Desktop fixes the model ${OLD}. Remove ENGRAM_EMBEDDING_MODEL from ${desktop} and restart Claude Desktop.`,
    ]);
  });

  /** An Engram in `folder` whose programs only open the database. `update` makes it one that knows the new model. */
  function install(folder: string, scripts: string[]): { update: () => void } {
    const core = `${folder}/@engram-ai-memory/core`;
    write(`${core}/package.json`, { name: '@engram-ai-memory/core', main: './dist/index.js' });
    write(`${core}/dist/index.js`, '');
    for (const script of scripts) {
      write(script, `require('fs').openSync(${JSON.stringify(config.dbPath)}); console.log('open'); setInterval(() => {}, 1000)`);
    }
    return { update: () => { write(`${core}/dist/embedding/tokenizers.mjs`, ''); } };
  }

  it('names each older Engram that would start later, with the update that helps there', () => {
    store([OLD]);
    const repo = install('.engram-repo/node_modules', ['.engram-repo/apps/server/dist/index.js']);
    config.repoPath = path.join(home, '.engram-repo');
    const mcp = 'npm/lib/node_modules/@engram-ai-memory/mcp';
    const global = install(`${mcp}/node_modules`, [`${mcp}/dist/server.js`]);
    fs.mkdirSync(path.join(home, 'npm/bin'));
    fs.symlinkSync(path.join(home, mcp, 'dist/server.js'), path.join(home, 'npm/bin/engram-mcp'));
    vi.stubEnv('PATH', path.join(home, 'npm/bin'));
    write('.cursor/mcp.json', { mcpServers: { engram: { command: 'engram-mcp' } } });
    const npx = install('.npm/_npx/1a2b/node_modules', ['.npm/_npx/1a2b/node_modules/@engram-ai-memory/mcp/dist/server.js']);
    write('.codex/config.toml', `[mcp_servers.engram]\ncommand = "node"\nargs = [${JSON.stringify(path.join(home, '.npm/_npx/1a2b/node_modules/@engram-ai-memory/mcp/dist/server.js'))}]\n`);
    const other = install('work/app/node_modules', ['work/app/start.js']);
    write('.claude.json', { mcpServers: { engram: { command: 'node', args: [path.join(home, 'work/app/start.js')] } } });

    const older = (folder: string) => `The Engram in ${path.join('~', folder)} is older and cannot run the new model.`;
    expect(obstacles()).toEqual([
      `${older('work/app')} Update it there, then restart what uses it.`,
      `${older(mcp)} Run npm install -g @engram-ai-memory/mcp@latest, then restart what uses it.`,
      `${older('.npm/_npx/1a2b')} Restart what uses it. Its settings must name @engram-ai-memory/mcp@latest, or npx takes the old one again.`,
      `${older('.engram-repo')} Update it there, then restart what uses it.`,
    ]);
    // Every version runs the earlier models, so going back is always possible.
    expect(obstacles(OLD)).toEqual([]);
    for (const each of [repo, global, npx, other]) each.update();
    expect(obstacles()).toEqual([]);
  });

  it.runIf(process.platform === 'linux')('judges a running program by the Engram it runs, and groups many sessions', async () => {
    store([OLD]);
    const children: ReturnType<typeof spawn>[] = [];
    const run = async (script: string, folder: string, env: Record<string, string> = {}) => {
      const cwd = path.join(home, folder);
      fs.mkdirSync(cwd, { recursive: true });
      const child = spawn(process.execPath, [...script.startsWith('-e') ? ['-e', script.slice(3)] : [path.join(home, script)]],
        { cwd, env: { PATH: process.env['PATH'], ...env }, stdio: ['ignore', 'pipe', 'ignore'] });
      children.push(child);
      await new Promise((resolve) => child.stdout.once('data', resolve));
      return child.pid;
    };
    const claude = { ENGRAM_SOURCE: 'claude-code' };
    // The layout of a checkout: packages/core, linked from where it is used.
    install('repo/link', ['repo/apps/server/dist/index.js', 'repo/packages/mcp/dist/server.js']);
    fs.renameSync(path.join(home, 'repo/link/@engram-ai-memory/core'), path.join(home, 'repo/packages/core'));
    fs.rmSync(path.join(home, 'repo/link'), { recursive: true });
    fs.mkdirSync(path.join(home, 'repo/node_modules/@engram-ai-memory'), { recursive: true });
    fs.symlinkSync('../../packages/core', path.join(home, 'repo/node_modules/@engram-ai-memory/core'));
    config.repoPath = path.join(home, 'repo');
    try {
      const server = await run('repo/apps/server/dist/index.js', 'repo');
      for (const folder of ['a', 'b', 'c', 'd', 'e', 'f', 'a']) await run('repo/packages/mcp/dist/server.js', `projects/${folder}`, claude);
      const fixed = await run('repo/packages/mcp/dist/server.js', 'projects/g', { ...claude, ENGRAM_EMBEDDING_MODEL: OLD });
      const strange = await run(`-e require('fs').openSync(${JSON.stringify(config.dbPath)}); console.log('open'); setInterval(() => {}, 1000)`, 'projects/h');

      const since = '\\d+ \\w+,? \\d\\d:\\d\\d';
      const sessions = `Claude Code: 7 running, the oldest since ${since}, in ~/projects/a, ~/projects/b, ~/projects/c, ~/projects/d, ~/projects/e and 1 more folders`;
      const http = `Engram server: PID ${server}, since ${since}. Restart it with engram stop and engram start, or through its service.`;
      const fixedOne = `Started with ENGRAM_EMBEDDING_MODEL=${OLD}. Restart. If this comes again, remove the variable .*:\n +Claude Code: PID ${fixed}, since ${since}, in ~/projects/g`;
      const check = ({ obstacles: found, unknown }: ReturnType<typeof storeUsers>, ...expected: string[]) => {
        expect(found).toHaveLength(expected.length);
        for (const [i, pattern] of expected.entries()) expect(found[i]).toMatch(new RegExp(`^${pattern}$`));
        // Said, not counted as an obstacle: nobody could do anything about it.
        expect(unknown).toHaveLength(1);
        expect(unknown![0]).toMatch(new RegExp(`^\\S*node -e require.*…: PID ${strange}, since ${since}, in ~/projects/h$`));
      };
      // An older checkout, however young its programs are.
      check(storeUsers(NEW, config, home),
        `The Engram in ~/repo is older and cannot run the new model. Run engram update, then restart what uses it.\n +${http}\n +${sessions}`, fixedOne);

      // Updated, but they still run what they loaded before.
      await new Promise((resolve) => setTimeout(resolve, 1100)); // Start times come in whole seconds.
      const tokenizers = write('repo/packages/core/dist/embedding/tokenizers.mjs', '');
      check(storeUsers(NEW, config, home), `Started before the last update of Engram. Restart:\n +${http}\n +${sessions}`, fixedOne);

      // Restarted. A later build writes the file again and changes nothing for them.
      for (const child of children.splice(0, 8)) { child.kill(); await new Promise((resolve) => child.once('exit', resolve)); }
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await run('repo/packages/mcp/dist/server.js', 'projects/a', claude);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      fs.writeFileSync(tokenizers, 'built again');
      check(storeUsers(NEW, config, home), fixedOne);
      expect(storeUsers(OLD, config, home)).toEqual({ obstacles: [], unknown: [] });
    } finally {
      for (const child of children) child.kill();
    }
  }, 30_000);

  it('says so where nothing tells who uses the store', async () => {
    store([OLD]);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      await model('switch', NEW);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    expect(process.exitCode).toBeUndefined();
    expect(text().match(/does not tell which programs use your memories/g)).toHaveLength(2);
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
