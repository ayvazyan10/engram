/**
 * `engram model …` — which search model the memories use, and moving them to
 * another one. Core does the work (embedding/modelSwitch.ts). This file knows
 * who else uses the store, and refuses a move that would leave them searching
 * with a model that no memory has, or one that they cannot load.
 */

import fs from 'fs';
import os from 'os';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Command } from 'commander';
import { configObject, readJson } from './claudeSetup.js';
import { applyDbPathEnv, disablesSyncTls } from './engramConfig.js';
import type { EngramConfig } from './engramConfig.js';
import { KNOWN_CLIENT_IDS, resolveMcpClient } from './mcpClients.js';
import type { McpClientTarget } from './mcpClients.js';
import { processesUsing, startedWith } from './serverControl.js';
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

/** The model that a client's own config file fixes for Engram. */
function clientPin(target: Extract<McpClientTarget, { kind: 'file' }>): string | undefined {
  if (!fs.existsSync(target.path)) return undefined;
  if (target.format === 'toml') {
    // Only Engram reads this variable, so its table need not be found first.
    return new RegExp(`^[^#\\n]*\\b${PIN}["']?\\s*=\\s*["']([^"'\\n]*)["']`, 'm').exec(fs.readFileSync(target.path, 'utf8'))?.[1];
  }
  const entry = configObject(configObject(readJson(target.path)[target.key], target.key).engram, 'engram');
  const value = configObject(entry.env ?? entry.environment, 'env')[PIN];
  return typeof value === 'string' ? value : undefined;
}

/** Everything that would find no memories, or fail, once they use `model`. One instruction each. */
export function switchObstacles(model: string, dbPath: string, home = os.homedir()): string[] {
  const other = (pin: string | undefined): boolean => Boolean(pin?.trim()) && pin !== model;
  const obstacles: string[] = [];
  if (other(process.env[PIN])) {
    obstacles.push(`This terminal sets ${PIN}=${process.env[PIN]}. Remove it where it is set and open a new terminal.`);
  }
  for (const id of KNOWN_CLIENT_IDS) {
    const target = resolveMcpClient(id, home);
    if (target.kind !== 'file') continue;
    try {
      const pin = clientPin(target);
      if (other(pin)) obstacles.push(`${target.label} fixes the model ${pin}. Remove ${PIN} from ${target.path} and restart ${target.label}.`);
    } catch { /* A file that cannot be read starts no Engram either. `engram doctor` reports it. */ }
  }
  // Every version of Engram runs these models. Others need a version at least as new as this one.
  const anyVersion = model.startsWith('Xenova/');
  const installedAt = fs.statSync(createRequire(import.meta.url).resolve('@engram-ai-memory/core')).mtimeMs;
  for (const { pid, startedAt, args } of processesUsing(dbPath)) {
    const program = `PID ${pid} (${args.length > 90 ? `${args.slice(0, 90)}…` : args})`;
    const pin = startedWith(pid)?.[PIN];
    if (other(pin)) {
      obstacles.push(`${program} was started with the fixed model ${pin}. Restart it: the Engram server with engram stop and engram start or through its service, an AI app by closing and opening it.`);
    } else if (!anyVersion && startedAt < installedAt) {
      obstacles.push(`${program} was started before this version of Engram was installed and may not know the new model. Restart the server or AI app it belongs to.`);
    }
  }
  return obstacles;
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
    console.log(`  When it is reachable, run ${C}engram cloud sync${X}. If it reports another model, run ${C}engram cloud sync --re-embed${X}.`);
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
    step(`Loading ${model}. The first time it is downloaded.`);
    const { changed } = await core.switchStoredModel(model, {
      known: config.syncUrl ? cloudVectors(config.syncUrl, model) : undefined,
      onProgress: ({ done, total, share }) => {
        if (done > 0) { progress?.update(done, total, share); return; }
        step(`Calculating ${total} memories with ${model}, on one processor core at the lowest priority.`);
        console.log(`  ${D}Search goes on with the present model. You can stop with Ctrl+C and run the command again: finished ones are kept.${X}`);
        const obstacles = switchObstacles(model, config.dbPath);
        if (obstacles.length > 0) {
          warn('Meanwhile, do this. The change at the end needs it:');
          for (const obstacle of obstacles) console.log(`    - ${obstacle}`);
        }
        progress = progressLine();
      },
      beforeSwap: () => {
        progress?.end();
        const obstacles = switchObstacles(model, config.dbPath);
        if (obstacles.length === 0) return;
        throw new Error(['Not changed yet. These would stop finding your memories:', ...obstacles.map((obstacle) => `    - ${obstacle}`),
          '  Everything is calculated. Do this, then run the command again. It then takes seconds.'].join('\n'));
      },
    });
    if (changed === 0) {
      ok(previous ? `Your memories already use ${model}.` : 'There are no memories to move yet. The first one is stored with the default model.');
      return;
    }
    ok(`${changed} memories now use ${model}.`);

    // The server follows with its next search. Ask for one, so that a server that cannot is noticed now.
    try {
      await api('POST', '/api/search', { query: 'engram', topK: 1 });
      const { currentModel } = await api<{ currentModel: string }>('GET', '/api/embeddings/status');
      if (currentModel === model) ok('The running Engram server uses it too.');
      else warn(`The running Engram server still uses ${currentModel}. Restart it: engram stop, then engram start.`);
    } catch (err) {
      // No server, or one that needs a key: it follows with its next search.
      if (/^API 5/.test(message(err))) warn('The running Engram server cannot search with it. Restart it: engram stop, then engram start.');
    }
    // A program that was storing during the change still used the previous model.
    await sleep(2000);
    await core.switchStoredModel(model);

    console.log('  Running AI apps follow with their next request.');
    // Nothing tells there who uses the store: see switchObstacles.
    if (process.platform === 'win32') console.log('  Restart those that were started before the last Engram update.');
    if (previous && previous !== model) console.log(`  To go back: ${C}engram model switch ${previous}${X} ${D}(takes seconds)${X}`);
    if (config.syncUrl) await reportCloud(config.syncUrl, model);
    else if (core.getDb().select().from(core.schema.syncState).all().length > 0) {
      warn('This store syncs with a cloud database that the CLI does not know, and sync pauses until that uses the same model.');
      detail(['Run engram cloud connect <postgres-url>, then engram cloud sync --re-embed.']);
    }
  } finally {
    process.removeListener('SIGINT', stop);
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
