/**
 * `engram model …` — which search model the memories use, and moving them to
 * another one. Core does the work (embedding/modelSwitch.ts). This file knows
 * who else uses the store, and refuses a move that would leave them searching
 * with a model that no memory has, or one that they cannot load.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Command } from 'commander';
import { configObject, readJson } from './claudeSetup.js';
import { applyDbPathEnv, disablesSyncTls } from './engramConfig.js';
import type { EngramConfig } from './engramConfig.js';
import { KNOWN_CLIENT_IDS, codexMcpCommand, resolveMcpClient } from './mcpClients.js';
import type { McpClientTarget } from './mcpClients.js';
import { coreOf, processesUsing, startedWith } from './serverControl.js';
import type { DatabaseUser } from './serverControl.js';
import { B, C, D, X, detail, fail, ok, step, warn } from './ui.js';

const PIN = 'ENGRAM_EMBEDDING_MODEL';

interface ModelCommandDeps {
  loadConfig: (forWrite?: boolean) => EngramConfig;
  saveConfig: (config: EngramConfig) => void;
  api: <T>(method: string, path: string, body?: unknown) => Promise<T>;
}

const message = (err: unknown): string => err instanceof Error ? err.message : String(err);

/** Core with the configured database open. Undefined while there is no database. */
async function openStore(config: EngramConfig) {
  // Never let core fall back to another path: see applyDbPathEnv.
  applyDbPathEnv(process.env, config.dbPath);
  if (!fs.existsSync(config.dbPath)) return undefined;
  const core = await import('@engram-ai-memory/core');
  core.getDb();
  return core;
}

// ─── who else uses the store ─────────────────────────────────────────────────

/** The model that a client's own config file fixes for Engram, and the command line it starts Engram with. */
function clientEntry(target: Extract<McpClientTarget, { kind: 'file' }>): { pin?: string; command: string } {
  if (!fs.existsSync(target.path)) return { command: '' };
  if (target.format === 'toml') {
    const contents = fs.readFileSync(target.path, 'utf8');
    return {
      // Only Engram reads this variable, so its table need not be found first.
      pin: new RegExp(`^[^#\\n]*\\b${PIN}["']?\\s*=\\s*["']([^"'\\n]*)["']`, 'm').exec(contents)?.[1],
      command: codexMcpCommand(contents)?.join(' ') ?? '',
    };
  }
  const entry = configObject(configObject(readJson(target.path)[target.key], target.key).engram, 'engram');
  const pin = configObject(entry.env ?? entry.environment, 'env')[PIN];
  return { pin: typeof pin === 'string' ? pin : undefined, command: [entry.command, entry.args].flat().filter(Boolean).join(' ') };
}

/** The clients that setup knows, and Claude Desktop, which people set up by hand. */
function clientTargets(home: string): Extract<McpClientTarget, { kind: 'file' }>[] {
  const folder = process.platform === 'win32' ? process.env['APPDATA'] ?? path.join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config');
  return [
    ...KNOWN_CLIENT_IDS.map((id) => resolveMcpClient(id, home)).filter((target) => target.kind === 'file'),
    { kind: 'file', id: 'claude-desktop', label: 'Claude Desktop', path: path.join(folder, 'Claude', 'claude_desktop_config.json'), key: 'mcpServers', format: 'json', activation: '' },
  ];
}

/** When a core that runs every model came to this place, or undefined for an older one. Not its last change: each build writes the file again. */
const currentSince = (core: string): number | undefined => {
  const file = fs.statSync(path.join(path.dirname(core), 'embedding', 'tokenizers.mjs'), { throwIfNoEntry: false });
  return file && (file.birthtimeMs || file.mtimeMs); // Some file systems, such as Windows drives in WSL, keep no creation date.
};

const shortPath = (file: string, home: string): string => file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;

/** What the user does about an older Engram, by where it is. */
function updateAdvice(core: string, repoPath: string, home: string): string {
  // <checkout>/packages/core/dist/index.js or <folder>/node_modules/@engram-ai-memory/core/dist/index.js
  const folder = path.resolve(core, '../../../..');
  const older = (place: string): string => `The Engram in ${shortPath(place, home)} is older and cannot run the new model.`;
  if (fs.existsSync(repoPath) && folder === fs.realpathSync(repoPath)) return `${older(folder)} Run engram update, then restart what uses it.`;
  // npm gives each globally installed package its own copy of core.
  const [, owner, name] = /^(.*[\\/]@engram-ai-memory[\\/](\w+))[\\/]node_modules[\\/]/.exec(core) ?? [];
  if (owner) return `${older(owner)} Run npm install -g @engram-ai-memory/${name}@latest, then restart what uses it.`;
  if (/[\\/]_npx[\\/]/.test(core)) {
    return `${older(path.dirname(folder))} Restart what uses it. Its settings must name @engram-ai-memory/mcp@latest, or npx takes the old one again.`;
  }
  return `${older(path.basename(folder) === 'node_modules' ? path.dirname(folder) : folder)} Update it there, then restart what uses it.`;
}

/** One line per app, however many sessions it has: how many, since when, and in which folders. */
function listPrograms(programs: DatabaseUser[], home: string): string[] {
  const apps = new Map<string, DatabaseUser[]>();
  for (const program of programs) {
    const source = startedWith(program.pid)?.['ENGRAM_SOURCE'];
    const client = source ? resolveMcpClient(source, home) : undefined;
    const name = /[\\/]server[\\/]dist[\\/]index\.js/.test(program.args) ? 'Engram server'
      : client?.kind === 'file' ? client.label : source ?? (program.args.length > 90 ? `${program.args.slice(0, 90)}…` : program.args);
    apps.set(name, [...(apps.get(name) ?? []), program]);
  }
  return [...apps].map(([name, members]) => {
    const since = new Date(Math.min(...members.map(({ startedAt }) => startedAt)))
      .toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const count = members.length === 1 ? `PID ${members[0]!.pid}, since ${since}` : `${members.length} running, the oldest since ${since}`;
    if (name === 'Engram server') return `${name}: ${count}. Restart it with engram stop and engram start, or through its service.`;
    const folders = [...new Set(members.flatMap(({ cwd }) => cwd ? [shortPath(cwd, home)] : []))];
    const more = folders.length > 5 ? ` and ${folders.length - 5} more folders` : '';
    return `${name}: ${count}${folders.length > 0 ? `, in ${folders.slice(0, 5).join(', ')}${more}` : ''}`;
  });
}

export interface StoreUsers {
  /** What would find no memories, or fail, once they use the model. One instruction each. */
  obstacles: string[];
  /** Programs that nothing here can judge. Null: the system does not tell who uses the store, as on Windows. */
  unknown: string[] | null;
}

/** Who else uses the store, and what has to happen before its memories use `model`. */
export function storeUsers(model: string, { dbPath, repoPath }: Pick<EngramConfig, 'dbPath' | 'repoPath'>, home = os.homedir()): StoreUsers {
  const other = (pin: string | undefined): boolean => Boolean(pin?.trim()) && pin !== model;
  const obstacles: string[] = [];
  const groups = new Map<string, DatabaseUser[]>();
  const group = (instruction: string, ...programs: DatabaseUser[]): void => {
    groups.set(instruction, [...(groups.get(instruction) ?? []), ...programs]);
  };
  const unknown: DatabaseUser[] = [];
  // Every version of Engram runs these models. Others need a version that is as new as this one.
  const anyVersion = model.startsWith('Xenova/');
  // What is closed now and starts later.
  const installed = (core: string | undefined): void => {
    if (!anyVersion && core && currentSince(core) === undefined) group(updateAdvice(core, repoPath, home));
  };

  if (other(process.env[PIN])) {
    obstacles.push(`This terminal sets ${PIN}=${process.env[PIN]}. Remove it where it is set and open a new terminal.`);
  }
  for (const target of clientTargets(home)) {
    try {
      const { pin, command } = clientEntry(target);
      if (other(pin)) obstacles.push(`${target.label} fixes the model ${pin}. Remove ${PIN} from ${target.path} and restart ${target.label}.`);
      // A globally installed engram-mcp is a script for node, found through PATH.
      const program = command.startsWith('engram-mcp') && (process.env['PATH'] ?? '').split(path.delimiter)
        .map((dir) => path.join(dir, 'engram-mcp')).find((file) => fs.existsSync(file));
      installed(coreOf(program ? `node ${program}` : command));
    } catch { /* A file that cannot be read starts no Engram either. `engram doctor` reports it. */ }
  }
  installed(coreOf(`node ${path.join(repoPath, 'apps/server/dist/index.js')}`));

  const programs = processesUsing(dbPath);
  for (const program of programs ?? []) {
    const pin = startedWith(program.pid)?.[PIN];
    if (other(pin)) { group(`Started with ${PIN}=${pin}. Restart. If this comes again, remove the variable where it is set (an MCP config of the app or the project, a service):`, program); continue; }
    if (anyVersion) continue;
    const core = coreOf(program.args, program.cwd);
    if (!core) { unknown.push(program); continue; }
    const since = currentSince(core);
    if (since === undefined) group(updateAdvice(core, repoPath, home), program);
    else if (program.startedAt < since) group('Started before the last update of Engram. Restart:', program);
  }
  for (const [instruction, members] of groups) {
    obstacles.push([instruction, ...listPrograms(members, home)].join('\n        '));
  }
  return { obstacles, unknown: anyVersion || programs ? listPrograms(unknown, home) : null };
}

/** Said before the change and after it, because nothing else tells. */
function reportUnknown(unknown: string[] | null): void {
  if (unknown === null) {
    warn('This system does not tell which programs use your memories. An AI app with an older Engram, or started before its update, fails with the new model:');
    detail(['update Engram wherever you installed it, and restart those apps.']);
  } else if (unknown.length > 0) {
    warn('Not checked, because nothing shows which Engram these use. Update and restart those that belong to Engram:');
    detail(unknown);
  }
}

// ─── cloud ───────────────────────────────────────────────────────────────────

async function connectCloud(syncUrl: string) {
  const { createPgSyncConnection, PgSyncClient } = await import('@engram-ai-memory/core');
  if (disablesSyncTls(syncUrl)) process.env['ENGRAM_SYNC_ALLOW_UNENCRYPTED'] = 'true';
  const conn = await createPgSyncConnection(syncUrl);
  return { client: new PgSyncClient(conn), close: () => conn.close() };
}

/** What another computer has calculated already. Without it this computer only needs longer. */
async function* cloudVectors(syncUrl: string, model: string) {
  try {
    const { syncEncryptionKey } = await import('./syncOptions.js');
    const cloud = await connectCloud(syncUrl);
    try {
      let count = 0;
      for await (const rows of cloud.client.memoriesWithModel(model, syncEncryptionKey())) {
        count += rows.length;
        yield rows;
      }
      if (count > 0) ok(`Found ${count} finished vectors in the sync database.`);
    } finally {
      await cloud.close();
    }
  } catch (err) {
    warn(`Cannot look for finished vectors in the sync database: ${message(err)}`);
  }
}

/** What the user has to do for cloud sync after the move. */
async function reportCloud(syncUrl: string, model: string): Promise<void> {
  let cloudModel: string | null;
  try {
    const cloud = await connectCloud(syncUrl);
    try {
      cloudModel = await cloud.client.getSharedEmbeddingModel();
    } finally {
      await cloud.close();
    }
  } catch (err) {
    warn(`Cloud sync not checked: ${message(err)}`);
    console.log(`  When it is reachable, run ${C}engram cloud sync${X}. If it uses another model, the message says what to do.`);
    return;
  }
  if (cloudModel === null) return; // Empty: the first sync decides.
  if (cloudModel === model) { ok('Cloud sync goes on: the sync database uses the same model.'); return; }
  warn(`Cloud sync pauses now, because the sync database still uses ${cloudModel}. To go on:`);
  detail([
    '1. Update Engram on every other computer and restart its AI apps.',
    '2. On this computer: engram cloud sync --re-embed',
    `3. On every other computer: engram model switch ${model}`,
    '   It takes the finished vectors from the sync database.',
    `Or keep this computer on the model of the others: engram model switch ${cloudModel}`,
  ]);
}

// ─── commands ────────────────────────────────────────────────────────────────

/** One line that shows the work is moving: rewritten in a terminal, now and then in a log. */
function progressLine(): { update: (done: number, total: number, share: number) => void; end: () => void } {
  const startedAt = Date.now();
  let printedAt = startedAt;
  return {
    update(done, total, share) {
      if (done === total) return;
      const elapsed = Date.now() - startedAt;
      // The first few say little about the speed.
      const left = elapsed < 10_000 ? 'estimating the time' : `about ${Math.ceil(elapsed * (1 - share) / share / 60_000)} min left`;
      const line = `  ${done} of ${total}, ${left}`;
      if (process.stdout.isTTY) process.stdout.write(`\r\x1b[K${line}`);
      else if (Date.now() - printedAt >= 30_000) { printedAt = Date.now(); console.log(line); }
    },
    end: () => { if (process.stdout.isTTY) process.stdout.write('\r\x1b[K'); },
  };
}

async function switchModel(target: string | undefined, { loadConfig, saveConfig, api }: ModelCommandDeps): Promise<void> {
  const config = loadConfig(true);
  const core = await openStore(config);
  if (!core) throw new Error(`There are no memories at ${config.dbPath} yet. A new store starts with the default model by itself.`);
  const stop = (): void => {
    console.log('\n  Stopped. What was calculated is kept: run the command again to go on.');
    process.exit(130);
  };
  const finishing = (): void => { console.log('  The change is done. One moment, this looks for memories that were saved during it.'); };
  process.once('SIGINT', stop);
  try {
    const model = target ?? core.DEFAULT_MODEL_ID;
    const previous = core.storedModels().current;
    if (config.embeddingModel) {
      // Blank follows the store: the present model now, the new one after the change.
      saveConfig({ ...config, embeddingModel: '' });
      ok(`Removed the fixed model ${config.embeddingModel} from the Engram config. Engram now follows the model of your memories.`);
    }

    let progress: ReturnType<typeof progressLine> | undefined;
    let unchecked: string[] | null = [];
    step(`Loading ${model}. The first time it is downloaded.`);
    const { changed } = await core.switchStoredModel(model, {
      known: config.syncUrl ? cloudVectors(config.syncUrl, model) : undefined,
      onProgress: ({ done, total, share }) => {
        if (done > 0) { progress?.update(done, total, share); return; }
        step(`Calculating ${total} memories with ${model}, on one processor core at the lowest priority.`);
        console.log(`  ${D}Search goes on with the present model. You can stop with Ctrl+C and run the command again: finished ones are kept.${X}`);
        const { obstacles, unknown } = storeUsers(model, config);
        if (obstacles.length > 0) {
          warn('Meanwhile, do this. The change at the end needs it:');
          for (const obstacle of obstacles) console.log(`    - ${obstacle}`);
        }
        reportUnknown(unknown);
        progress = progressLine();
      },
      beforeSwap: () => {
        progress?.end();
        const { obstacles, unknown } = storeUsers(model, config);
        unchecked = unknown;
        if (obstacles.length === 0) return;
        throw new Error(['Not changed yet. These would stop finding your memories:', ...obstacles.map((obstacle) => `    - ${obstacle}`),
          '  Everything is calculated and saved. Do this, then run the command again: the last step takes seconds.',
          // Programs are listed below their instruction.
          ...(obstacles.some((obstacle) => obstacle.includes('\n')) ? [
            '  There is no hurry. Search works as before, and you can also wait until old sessions have ended by themselves.',
            '  Ending only the programs listed here loses no saved memory.'] : [])].join('\n'));
      },
    });
    if (changed === 0) {
      ok(previous ? `Your memories already use ${model}.` : 'There are no memories to move yet. The first one is stored with the default model.');
      if (previous && config.syncUrl) await reportCloud(config.syncUrl, model);
      return;
    }
    process.removeListener('SIGINT', stop);
    process.once('SIGINT', finishing); // A second Ctrl+C ends it.
    ok(`${changed} memories now use ${model}.`);

    // The server follows with its next search. Ask for one, so that a server that cannot is noticed now.
    try {
      await api('POST', '/api/search', { query: 'engram', topK: 1 });
      const { currentModel } = await api<{ currentModel: string }>('GET', '/api/embeddings/status');
      if (currentModel === model) ok('The running Engram server uses it too.');
      else warn(`The running Engram server still uses ${currentModel}. Restart it: engram stop, then engram start.`);
    } catch (err) {
      // Any other error: no server runs.
      const why = message(err);
      if (/^API 5/.test(why)) warn('The running Engram server cannot search with it. Run engram update, then engram stop and engram start.');
      else if (/^API /.test(why)) {
        warn(`The running Engram server was not checked (${why}).${why.startsWith('API 401') ? ' It needs the key that ENGRAM_API_KEY does not hold here.' : ''} It follows with its next request.`);
      }
    }
    // A program that was storing during the change still used the previous model.
    await sleep(2000);
    await core.switchStoredModel(model);

    console.log('  Running AI apps follow with their next request.');
    console.log(`  If anything else sets ${PIN} (a project's .mcp.json, a service), remove it there, or it finds no memories.`);
    reportUnknown(unchecked);
    if (previous && previous !== model) console.log(`  To go back: ${C}engram model switch ${previous}${X} ${D}(takes seconds)${X}`);
    if (config.syncUrl) await reportCloud(config.syncUrl, model);
    else if (core.getDb().select().from(core.schema.syncState).all().length > 0) {
      warn('This store syncs with a cloud database that the CLI does not know, and sync pauses until that uses the same model.');
      detail(['Run engram cloud connect <postgres-url>, then engram cloud sync --re-embed.']);
    }
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGINT', finishing);
    core.closeDb();
  }
}

async function showModel({ loadConfig }: ModelCommandDeps): Promise<void> {
  const config = loadConfig();
  const core = await openStore(config);
  console.log(`\n${B}  Search model${X}\n`);
  if (!core) {
    console.log(`  No memories at ${config.dbPath} yet.\n`);
    return;
  }
  try {
    const { current, counts, saved, newerDefault } = core.storedModels();
    console.log(`  Default of this version:  ${core.DEFAULT_MODEL_ID}`);
    if (!current) console.log('  In use:                   none yet, a new store starts with the default');
    for (const { model, count } of counts) {
      if (model === current) console.log(`  In use:                   ${current} (${count} memories)`);
      else warn(`${count} memories use ${model ?? 'an unrecorded model'}, so search cannot find them. Fix: ${C}engram model switch ${current}${X}`);
    }
    if (config.embeddingModel) console.log(`  Fixed in the config:      ${config.embeddingModel}`);
    if (newerDefault) console.log(`  Move to the default:      ${C}engram model switch${X}`);
    for (const model of saved) console.log(`  Saved vectors:            ${model} → ${C}engram model switch ${model}${X}`);
    console.log();
  } finally {
    core.closeDb();
  }
}

/** One line after an update when this version has a better model than the store. It never fails an update. */
export async function modelHint(config: EngramConfig): Promise<void> {
  try {
    const core = await openStore(config);
    if (!core) return;
    const { current, newerDefault } = core.storedModels();
    core.closeDb();
    if (newerDefault) console.log(`  Your memories use the search model ${current}. This version has a better one: ${C}engram model switch${X}\n`);
  } catch { /* The next command that opens the store reports it. */ }
}

export function registerModelCommands(program: Command, deps: ModelCommandDeps): void {
  const model = program.command('model').description('Show which search model your memories use, or move them to another one')
    .action(() => showModel(deps));
  model
    .command('switch [model]')
    .description('Move all memories to another search model (default: the one of this version), or back')
    .action(async (target: string | undefined) => {
      try {
        await switchModel(target, deps);
      } catch (err) {
        fail(message(err));
        process.exitCode = 1;
      }
    });
}
