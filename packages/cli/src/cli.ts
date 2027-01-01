#!/usr/bin/env node

/**
 * @engram-ai-memory/cli — Engram command-line interface.
 *
 * Zero native dependencies — uses REST API for data commands.
 *
 * Management: engram setup | start | stop | doctor | status | configure
 * Data:       engram store | search | recall | stats | forget | export | import
 */

import { Command, InvalidArgumentError } from 'commander';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'node:url';
import { execSync, spawn, spawnSync } from 'child_process';
import {
  pidAlive, isPortOpen, awaitServerHealthy, verifyServer, portListenerPid, serverUrl, staleServerPids,
  systemdServiceForPid, restartSystemdServer, startedWith, restartObstacle,
} from './serverControl.js';
import { CLAUDE_DIR, CLAUDE_SETTINGS, CLAUDE_HOOKS, atomicWriteConfig, configObject, readJson, claudeHookCommands, hasClaudeHooks } from './claudeSetup.js';
import { syncRepo, nonInteractiveEnv } from './gitUpdate.js';
import { currentGlobalPrefix, globalInstallCommand } from './globalInstall.js';
import {
  defaultConfig, normalizeConfig, isConfigKey, parseConfigValue, applyDbPathEnv, CONFIG_KEYS,
  serverNamespaceMode, disablesSyncTls,
} from './engramConfig.js';
import { stopProcess, describeStopOutcome } from './stopServer.js';
import {
  resolveMcpClient, supportedClientList, KNOWN_CLIENT_IDS, LEGACY_GLOBAL_MCP_FILE,
  mcpServerConfig,
} from './mcpClients.js';
import {
  shortHead, checkPrerequisites, requireEngramWorkspace, recordBuild, currentBuildStatus, configureMcpClient, setupClaudeCode, refreshClaudeHooks,
  CLAUDE_PATHS, mcpClientCommand, missingProgram, claudePluginEnabled, restHookDependencyIssue, warnPluginLeftovers, writeGlobalRules,
} from './setupSteps.js';
import {
  choosePassphraseSource, passphraseWarning, readHiddenLine, encryptionInstructions, PASSPHRASE_ENV,
} from './passphrase.js';
import { B, D, G, C, R, Y, X, ok, fail, step, warn, detail } from './ui.js';
import {
  reportSyncFailure, reportGlobalInstallFailure, reportInstallFailure,
} from './reporters.js';
import type { PgSyncClient } from '@engram-ai-memory/core';
import type { EngramConfig } from './engramConfig.js';
import { registerMapCommands } from './codemapCommands.js';
import { modelHint, registerModelCommands } from './modelCommands.js';
import { registerNightlyCommands, setupNightly } from './nightly.js';

// ─── Config & State ──────────────────────────────────────────────────────────

// `||`, not `??`: blank means unset here too. `'' ?? default` keeps the empty
// string, and every path below would then resolve relative to the process's
// cwd — `config.json`, `server.pid` — instead of to ~/.engram. This is the
// rule core's readEnvString states (packages/core/src/lifecycle/envConfig.ts),
// applied inline because this line runs on every `engram` invocation and a
// static core import costs ~110ms of startup for commands that only ever speak
// HTTP to the server.
const ENGRAM_HOME = process.env['ENGRAM_HOME'] || path.join(os.homedir(), '.engram');
const CONFIG_PATH = path.join(ENGRAM_HOME, 'config.json');
const PID_PATH = path.join(ENGRAM_HOME, 'server.pid');
const LOG_PATH = path.join(ENGRAM_HOME, 'logs', 'server.log');
/** Records the revision a build last COMPLETED for — see buildState.ts. */
const BUILD_STAMP_PATH = path.join(ENGRAM_HOME, 'build.json');
const REPO = 'https://github.com/ayvazyan10/engram.git';
/** Schema version of the `engram export` payload (independent of the package version). */
const EXPORT_FORMAT_VERSION = '0.1.0';

const DEFAULT_CONFIG: EngramConfig = defaultConfig(ENGRAM_HOME);

/** Config problems are worth saying once per run, not once per loadConfig(). */
let configProblemsReported = false;

/**
 * Read ~/.engram/config.json, validating every field.
 *
 * Anything the file cannot justify falls back to the default AND is reported —
 * on stderr, so `engram export` and `--json` output stay machine-readable.
 */
function loadConfig(forWrite = false): EngramConfig {
  let stored: unknown;
  try {
    stored = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (forWrite) configObject(stored, CONFIG_PATH);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_CONFIG };
    if (forWrite) throw new Error(`Cannot update ${CONFIG_PATH}. Check that it contains a readable JSON object.`);
    if (!configProblemsReported) {
      configProblemsReported = true;
      console.error(`  ! ${CONFIG_PATH} is not valid JSON (${err instanceof Error ? err.message : String(err)}) — using defaults`);
    }
    return DEFAULT_CONFIG;
  }

  const { config, problems } = normalizeConfig(stored, DEFAULT_CONFIG);
  if (problems.length > 0 && !configProblemsReported) {
    configProblemsReported = true;
    for (const problem of problems) console.error(`  ! ${problem}`);
  }
  return config;
}

function saveConfig(config: EngramConfig): void {
  fs.mkdirSync(ENGRAM_HOME, { recursive: true, mode: 0o700 });
  // A dotfiles manager may have linked the file: write where the link points.
  const file = fs.existsSync(CONFIG_PATH) ? fs.realpathSync(CONFIG_PATH) : CONFIG_PATH;
  atomicWriteConfig(file, JSON.stringify(config, null, 2) + '\n', 0o600);
}

function getApiBase(config = loadConfig()): string {
  return serverUrl(config.host, config.port);
}

/** Delete the pidfile only when it still contains the given pid. */
function releasePidFileIfOwnedBy(pid: number | string | undefined): void {
  if (pid === undefined) return;
  try {
    const current = fs.readFileSync(PID_PATH, 'utf8').trim();
    if (current === String(pid)) fs.unlinkSync(PID_PATH);
  } catch { /* no pidfile, or already replaced */ }
}

function isServerRunning(config: EngramConfig): { running: boolean; pid?: number } {
  let recorded: string;
  try {
    recorded = fs.readFileSync(PID_PATH, 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { running: false };
    throw err;
  }
  const pid = Number(recorded);
  const script = path.join(config.repoPath, 'apps', 'server', 'dist', 'index.js');
  const server = verifyServer(pid, config.port, script);
  if (server.state === 'running') return { running: true, pid };
  if (server.state === 'unknown') throw new Error(`Cannot verify PID ${pid} or determine who owns port :${config.port}.`);
  if (server.state === 'port_mismatch') throw new Error(`PID ${server.ownerPid} owns port :${config.port}. Check the configured port for PID ${pid}.`);
  releasePidFileIfOwnedBy(recorded);
  return { running: false };
}

// ─── REST API client ─────────────────────────────────────────────────────────

async function api<T>(method: string, path: string, body?: unknown, onAnswer?: (headers: Headers) => void): Promise<T> {
  const base = getApiBase();
  const key = process.env['ENGRAM_API_KEY'];
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: JSON.stringify(body),
  });
  onAnswer?.(res.headers);
  if (!res.ok) {
    throw Object.assign(new Error(`API ${res.status}: ${path}`), {
      // Seconds until the rate limit resets. The import waits for it.
      retryAfter: res.status === 429 ? Number(res.headers.get('retry-after')) || 60 : undefined,
    });
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

interface SyncState {
  enabled?: boolean;
  mode?: string;
  state?: string;
  lastSyncAt?: string | null;
  lastError?: string | null;
}

/** What keeps the running server from syncing. An error from before somebody turned sync off does not count. */
function syncError({ mode, state, lastError }: SyncState): string | null | undefined {
  return state === 'error' && mode !== 'off' ? lastError : undefined;
}

/** Why the first sync of a server that has just started failed, if it did. Waits up to five seconds for it. */
async function firstSyncError(startedAt: number): Promise<string | null | undefined> {
  for (let i = 0; ; i++) {
    const sync = await api<SyncState>('GET', '/api/sync/status');
    if (sync.enabled === false) return undefined;
    // Until a sync succeeds, an error can also be one the previous server left behind.
    if (sync.lastSyncAt && Date.parse(sync.lastSyncAt) >= startedAt) return undefined;
    if (i === 10 || (sync.mode ?? 'auto') !== 'auto') return syncError(sync);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * NODE_ENV=production makes pnpm leave out the build tools. An undefined value
 * is not passed on, and the dashboard build picks production by itself.
 */
function buildEnv(): NodeJS.ProcessEnv {
  return { ...process.env, NODE_NO_WARNINGS: '1', NODE_ENV: undefined };
}

// ─── Claude Code auto-memory ───────────────────────────────────────────────────

const HOOKS_DIR = path.join(ENGRAM_HOME, 'hooks');

// ─── Program ─────────────────────────────────────────────────────────────────

/** Read from package.json so `engram --version` can't drift from the release. */
function packageVersion(): string {
  try {
    const pkg = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    return (JSON.parse(pkg).version as string) || 'unknown';
  } catch {
    return 'unknown';
  }
}

const program = new Command();

program
  .name('engram')
  .description('Engram CLI — Universal AI Brain')
  .version(packageVersion());

// ─── setup ───────────────────────────────────────────────────────────────────

program
  .command('setup')
  .description('Initialize Engram — clone, build, configure, and set up MCP for any AI client')
  .option('--no-mcp', 'Skip MCP configuration')
  .option('--no-code-map', 'Turn the code map off in the MCP entries setup writes')
  .option('--no-global-rules', 'Skip global memory instructions for AI clients')
  .option('--no-claude-hooks', 'Skip Claude Code auto-memory (user-scope MCP and hooks)')
  .option('--npx', 'Use npx instead of cloning repo (fastest setup)')
  .option('--source <name>', `AI client identifier (${supportedClientList()})`, 'mcp-client')
  // Git already runs with prompts disabled. Only nightly upkeep asks for consent.
  .option('--non-interactive', 'Skip the nightly upkeep question')
  .action(async (opts) => {
    console.log(`\n${B}  ⬡  Engram Setup${X}\n`);

    // Before anything is written: a missing git or pnpm used to surface much
    // later wearing somebody else's error message.
    step('Checking prerequisites...');
    if (!checkPrerequisites(!opts.npx)) process.exit(1);

    step('Creating ~/.engram/ directory...');
    fs.mkdirSync(path.join(ENGRAM_HOME, 'logs'), { recursive: true, mode: 0o700 });
    ok(`State directory: ${ENGRAM_HOME}`);

    const config = loadConfig(true);
    if (!fs.existsSync(CONFIG_PATH)) {
      saveConfig(config);
      ok('Config created: ~/.engram/config.json');
    } else {
      ok('Config exists: ~/.engram/config.json');
    }

    if (!opts.npx) {
      step(`Cloning Engram into ${config.repoPath}...`);
      if (fs.existsSync(path.join(config.repoPath, '.git'))) {
        requireEngramWorkspace(config.repoPath);
        step('Repository exists — pulling latest...');
        const sync = syncRepo(config.repoPath, { log: { step, warn } });
        if (sync.status === 'updated') ok('Repository updated');
        else if (sync.status === 'up-to-date') ok('Repository already up to date');
        else {
          reportSyncFailure(sync, config.repoPath);
          warn('Continuing setup with the existing version');
        }
      } else {
        try {
          // spawnSync with an argv array — never build a shell string from
          // config.repoPath. Double quotes do not neutralise $(), backticks or
          // embedded quotes, and repoPath is user-controlled via
          // `configure set repoPath` / ENGRAM_HOME.
          //
          // Prompts off and stdin closed for the same reason `gitIn` does it:
          // the repository is public, so a credential helper offering a stale
          // entry is the only way credentials enter the picture — and git asks
          // for the password on the tty, which would hang setup unseen.
          const clone = spawnSync('git', ['clone', '--depth=1', REPO, config.repoPath], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: nonInteractiveEnv(process.env),
          });
          // spawnSync reports "git is not installed" in `error`, not in
          // `status` — reading only status turned an ENOENT into the
          // uninterpretable "git exited with null".
          if (clone.error) throw clone.error;
          if (clone.status !== 0) {
            throw new Error(clone.stderr?.toString().trim() || `git exited with ${clone.status}`);
          }
          ok('Repository cloned');
        } catch (err) {
          fail(`Clone failed: ${err instanceof Error ? err.message : err}`);
          process.exit(1);
        }
      }

      requireEngramWorkspace(config.repoPath);
      const execEnv = buildEnv();

      step('Installing dependencies...');
      try {
        execSync('pnpm install --no-frozen-lockfile', { cwd: config.repoPath, stdio: 'inherit', env: execEnv });
        ok('Dependencies installed');
      } catch {
        reportInstallFailure();
        process.exit(1);
      }

      step('Building all packages...');
      try {
        execSync('pnpm turbo run build', { cwd: config.repoPath, stdio: 'inherit', env: execEnv });
        // Only now: the stamp certifies a build that ran to completion.
        recordBuild(config.repoPath, BUILD_STAMP_PATH);
        ok('Build complete');
      } catch {
        fail('Build failed. Check the output above for details.');
        process.exit(1);
      }

      step('Installing CLI globally...');
      const prefix = currentGlobalPrefix();
      try {
        execSync(globalInstallCommand(prefix), { cwd: path.join(config.repoPath, 'packages', 'cli'), stdio: 'pipe', env: execEnv });
        ok('CLI linked from repo build');
      } catch (err) {
        // Setup carries on and still exits 0: the MCP wiring and Claude hooks
        // below are what make the install usable, and they work with whatever
        // `engram` binary the user already has on PATH.
        reportGlobalInstallFailure(err, prefix, 'install');
      }
    } else {
      ok('Using npx mode — skipping clone/build');
    }

    const globalRules = opts.globalRules !== false && process.env['ENGRAM_GLOBAL_RULES'] !== '0';
    const engramServer = mcpServerConfig(config, opts.source, opts.npx === true, globalRules);
    engramServer.env.ENGRAM_CODEMAP = opts.codeMap === false ? '0' : '1';

    // Every user config file setup declined to touch lands here. Setup still
    // exits 0 — the rest of the install is usable — but the banner has to say
    // so rather than reporting a success that did not happen.
    const skipped: string[] = [];

    // Auto-memory below owns Claude's MCP registration when it runs, avoiding
    // a second write and a second plugin notice for --source claude-code.
    const claudeMcpHandledByHooks = opts.claudeHooks !== false
      && fs.existsSync(CLAUDE_PATHS.dir)
      && resolveMcpClient(opts.source, os.homedir()).id === 'claude-code';
    if (opts.mcp !== false && !claudeMcpHandledByHooks) {
      step('Configuring MCP integration...');
      configureMcpClient(opts.source, engramServer, os.homedir(), skipped);
    }

    // Claude Code gets the full auto-memory wiring: user-scope MCP so it loads
    // without manual approval, plus automatic memory hooks for a local install.
    if (opts.claudeHooks !== false) {
      step('Setting up Claude Code auto-memory...');
      setupClaudeCode(config, engramServer, !opts.npx, HOOKS_DIR, CLAUDE_PATHS, skipped, opts.mcp !== false);
    }
    if (globalRules) writeGlobalRules(os.homedir(), skipped, opts.source);
    await setupNightly(config, opts, saveConfig, skipped);

    if (skipped.length > 0) {
      console.log(`\n${B}${Y}  Engram installed, with ${skipped.length} step(s) skipped:${X}\n`);
      for (const item of skipped) console.log(`  ${Y}!${X} ${item}`);
      console.log();
    } else {
      console.log(`\n${B}${G}  Engram installed successfully!${X}\n`);
    }
    if (opts.npx) {
      console.log(`  Restart your AI client to activate Engram.`);
      console.log(`  MCP clients Engram configures: ${D}${supportedClientList()}${X}`);
    } else {
      console.log(`  Start the server:     ${D}engram start${X}`);
      console.log(`  Check health:         ${D}engram doctor${X}`);
      console.log(`  Store a memory:       ${D}engram store "hello world"${X}`);
      console.log(`  Open dashboard:       ${C}${getApiBase(config)}${X}`);
      console.log(`  Swagger docs:         ${C}${getApiBase(config)}/docs${X}`);
    }
    console.log();
  });

const STILL_STARTING = 'It was left running: a first start can take minutes while it downloads the embedding model. Check: engram status';

// ─── start ───────────────────────────────────────────────────────────────────

program
  .command('start')
  .description('Start the Engram API server (+ 3D dashboard)')
  .option('-f, --foreground', 'Run in foreground (not detached)')
  .action(async (opts) => {
    const config = loadConfig();
    const serverScript = path.join(config.repoPath, 'apps', 'server', 'dist', 'index.js');

    if (!fs.existsSync(serverScript)) {
      fail(`Server not found at ${serverScript}`);
      console.log(`  Run ${C}engram setup${X} first.`);
      process.exit(1);
    }

    const { running, pid } = isServerRunning(config);
    if (running) {
      warn(`Server already running (PID ${pid})`);
      console.log(`  Dashboard: ${getApiBase(config)}`);
      return;
    }

    // Guard against a foreign process already holding the port. Otherwise the
    // health check below could pass against someone else's server while our
    // child dies on a bind conflict — printing a false success.
    if (await isPortOpen(config.host, config.port)) {
      fail(`Port :${config.port} is already in use by a process not managed by Engram.`);
      console.log(`  Stop that process, or pick another port: ${C}engram configure set port <n>${X}`);
      process.exit(1);
    }

    const env = {
      ...process.env,
      PORT: String(config.port),
      HOST: config.host,
      ENGRAM_DB_PATH: config.dbPath,
      ENGRAM_INDEX_PATH: config.indexPath,
      ENGRAM_EMBEDDING_MODEL: config.embeddingModel,
      ENGRAM_NAMESPACE_MODE: serverNamespaceMode(config.namespaceMode),
      ...(config.namespace ? { ENGRAM_NAMESPACE: config.namespace } : {}),
      ...(config.syncUrl ? { ENGRAM_SYNC_URL: config.syncUrl } : {}),
      ...(config.syncInterval ? { ENGRAM_SYNC_INTERVAL: String(config.syncInterval) } : {}),
      ...(config.syncMode ? { ENGRAM_SYNC_MODE: config.syncMode } : {}),
      ...(disablesSyncTls(config.syncUrl) ? { ENGRAM_SYNC_ALLOW_UNENCRYPTED: 'true' } : {}),
      ...(process.env['ENGRAM_SYNC_ENCRYPTION_KEY'] ? { ENGRAM_SYNC_ENCRYPTION_KEY: process.env['ENGRAM_SYNC_ENCRYPTION_KEY'] } : {}),
    };

    if (opts.foreground) {
      step(`Starting Engram (foreground) on :${config.port}...`);
      const child = spawn('node', [serverScript], { env, stdio: 'inherit', cwd: config.repoPath });
      // A foreground server used to write no pidfile at all, so `engram status`
      // reported "stopped" and `engram stop` had nothing to stop while the
      // server was running in the next terminal. Same exclusive-create guard as
      // the detached path, and the file goes away with the process.
      if (child.pid !== undefined) {
        try {
          fs.writeFileSync(PID_PATH, String(child.pid), { flag: 'wx' });
        } catch {
          fail('Another Engram server is already starting or running (pidfile exists).');
          try { process.kill(child.pid, 'SIGTERM'); } catch { /* already gone */ }
          process.exit(1);
        }
      }
      const release = (): void => releasePidFileIfOwnedBy(child.pid);
      // Killed by a signal: no code. A supervisor must see that as a failure.
      child.on('exit', (code) => { release(); process.exit(code ?? 1); });
      // A supervisor can signal just the wrapper. Keep the pidfile until the child exits.
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.on(signal, () => child.kill(signal));
      }
      return;
    }

    step(`Starting Engram on :${config.port}...`);
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true, mode: 0o700 });
    const logFd = fs.openSync(LOG_PATH, 'a');
    const child = spawn('node', [serverScript], {
      env,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      cwd: config.repoPath,
    });
    child.unref();
    // Exclusive create: two concurrent `engram start` invocations both passed
    // the non-atomic pre-checks, and the loser's cleanup then unlinked the
    // winner's pidfile, orphaning a healthy server.
    try {
      fs.writeFileSync(PID_PATH, String(child.pid), { flag: 'wx' });
    } catch {
      fail('Another `engram start` is already in progress (pidfile exists).');
      if (child.pid) { try { process.kill(child.pid, 'SIGTERM'); } catch {} }
      process.exit(1);
    }

    const result = await awaitServerHealthy(child, config.host, config.port);

    if (result.healthy) {
      ok(`Engram running (PID ${child.pid})`);
      console.log(`  Dashboard: ${C}${getApiBase(config)}${X}`);
      console.log(`  API:       ${C}${getApiBase(config)}/api${X}`);
      console.log(`  Swagger:   ${C}${getApiBase(config)}/docs${X}`);
      console.log(`  Logs:      ${D}${LOG_PATH}${X}`);
    } else {
      if (result.exited) {
        // Remove the pidfile only if it still points at OUR child, so we cannot
        // delete a pidfile another start already replaced.
        releasePidFileIfOwnedBy(child.pid);
        fail(`Server exited during startup${result.exitCode !== null ? ` (exit code ${result.exitCode})` : ''} — the port may already be in use. Check logs:`);
      } else {
        warn(`Engram (PID ${child.pid}) is still starting and does not answer on :${config.port} yet.`);
        console.log(`  ${STILL_STARTING}`);
        console.log('  Its log:');
      }
      console.log(`  ${D}cat ${LOG_PATH}${X}`);
      process.exit(1);
    }
  });

// ─── stop ────────────────────────────────────────────────────────────────────

/**
 * Signal the server and wait for it to actually go, verifying first that the
 * pidfile still points at OUR process. Shared by `stop` and `update --restart`.
 */
async function stopRunningServer(pid: number, port: number): Promise<boolean> {
  const outcome = await stopProcess(pid, port, {
    alive: pidAlive,
    // isServerRunning() has recognised the process by its command line. So it can
    // be stopped without lsof, and while it still starts and does not listen yet.
    portOwner: (p) => portListenerPid(p) ?? pid,
    portOpen: () => Promise.resolve(true),
    kill: (target, signal) => process.kill(target, signal),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });

  if (outcome.status === 'stopped') releasePidFileIfOwnedBy(pid);

  const described = describeStopOutcome(outcome);
  (described.ok ? ok : fail)(described.message);
  for (const line of described.detail) console.log(`  ${D}${line}${X}`);
  return described.ok;
}

program
  .command('stop')
  .description('Stop the running Engram server')
  .action(async () => {
    const config = loadConfig();
    const { running, pid } = isServerRunning(config);
    if (!running) { warn('Server is not running.'); return; }

    // Exit code follows reality: the old command printed "Server stopped" and
    // exited 0 the instant it had sent a signal, whether or not anything died.
    if (!await stopRunningServer(pid!, config.port)) process.exit(1);
  });

// ─── doctor ──────────────────────────────────────────────────────────────────

program
  .command('doctor')
  .description('Health checks for Engram installation')
  .action(async () => {
    console.log(`\n${B}  Engram Doctor${X}\n`);
    let issues = 0;

    const nodeVer = process.versions.node;
    if (parseInt(nodeVer.split('.')[0]!, 10) >= 22) { ok(`Node.js ${nodeVer}`); }
    else { fail(`Node.js ${nodeVer} — requires 22+`); issues++; }

    const config = loadConfig();
    const hasConfig = fs.existsSync(CONFIG_PATH);
    // The plugin and `setup --npx` work without a checkout, a server and local hooks.
    let npxOnly = hasConfig && !fs.existsSync(config.repoPath);
    let pluginEnabled = false;
    if (fs.existsSync(CLAUDE_DIR)) {
      try {
        const settings = readJson(CLAUDE_SETTINGS);
        pluginEnabled = claudePluginEnabled(settings);
        if (pluginEnabled) {
          ok('Claude Code MCP and hooks provided by the enabled Engram plugin.');
          npxOnly ||= !hasConfig && !fs.existsSync(config.repoPath);
          if (warnPluginLeftovers(CLAUDE_PATHS)) { npxOnly = false; issues++; }
        } else if (!npxOnly || hasClaudeHooks(CLAUDE_SETTINGS)) {
          npxOnly = false; // Hooks of a local setup: its checkout must be there.
          for (const h of CLAUDE_HOOKS) {
            const registeredPath = claudeHookCommands(settings, h.event, h.matcher).find((command) => path.basename(command) === h.file);
            if (registeredPath && fs.existsSync(registeredPath)) ok(`Claude Code hook: ${h.event} (${h.file})`);
            else { warn(`Claude Code hook missing: ${h.event} (${h.file}) — run: engram setup`); issues++; }
          }
          const issue = restHookDependencyIssue();
          if (issue) { warn(issue); issues++; }
        }
      } catch (err) {
        warn(`Claude Code hooks: ${err instanceof Error ? err.message : String(err)}`);
        issues++;
      }
    }

    const tool = npxOnly ? 'npx' : 'pnpm';
    try { ok(`${tool} ${execSync(`${tool} --version`, { encoding: 'utf8' }).trim()}`); }
    catch { fail(`${tool} not found`); issues++; }

    if (hasConfig) { ok(`Config: ${CONFIG_PATH}`); }
    else if (!npxOnly) { fail('Config not found — run: engram setup'); issues++; }

    if (!npxOnly) {
      const build = currentBuildStatus(config.repoPath, BUILD_STAMP_PATH);
      if (build.current) { ok(`Build current: ${config.repoPath}`); }
      else {
        fail('The checkout is not built, or was built from a different revision:');
        detail(build.reasons);
        console.log(`  Fix: ${C}engram update${X} ${D}(or ${C}engram setup${X}${D} if the repository is missing)${X}`);
        issues++;
      }
    }

    if (fs.existsSync(config.dbPath)) {
      ok(`Database: ${config.dbPath} (${(fs.statSync(config.dbPath).size / 1024).toFixed(0)} KB)`);
    } else { warn('Database not created yet (auto-creates on first start)'); }

    const { running, pid } = isServerRunning(config);
    if (running) {
      ok(`Server running (PID ${pid})`);
      try {
        const res = await fetch(`${getApiBase(config)}/api/health`);
        const data = await res.json() as { status: string; uptime: number };
        ok(`API healthy: ${data.status} (uptime: ${Math.round(data.uptime)}s)`);
      } catch { fail(`Server running but API not responding on :${config.port}`); issues++; }
      try {
        const error = syncError(await api<SyncState>('GET', '/api/sync/status'));
        if (error) { fail(`Cloud sync does not work: ${error}`); issues++; }
      } catch (err) { warn(`Cloud sync not checked (${err instanceof Error ? err.message : String(err)}). A protected server needs ENGRAM_API_KEY here.`); }
    } else if (!npxOnly) { warn('Server not running — start with: engram start'); }

    // Report the client config files that are actually loaded. ~/.mcp.json was
    // reported as "MCP: configured" for a year and is read by nothing — Claude
    // Code loads `.mcp.json` per PROJECT and user-scope servers from
    // ~/.claude.json, and other clients have their own files.
    let anyClientConfigured = pluginEnabled;
    for (const id of KNOWN_CLIENT_IDS) {
      const target = resolveMcpClient(id, os.homedir());
      if (target.kind !== 'file' || !fs.existsSync(target.path)) continue;
      try {
        const command = mcpClientCommand(target);
        if (!command) continue;
        anyClientConfigured = true;
        // An entry of a local build needs its checkout, whatever else is installed here.
        const missing = missingProgram(command);
        if (missing) {
          fail(`MCP: ${target.label} cannot start Engram: ${missing} does not exist — run: engram setup --source ${id}`);
          issues++;
        } else ok(`MCP: registered for ${target.label} (${target.path})`);
      } catch (err) {
        warn(`MCP: could not inspect ${target.path}: ${err instanceof Error ? err.message : String(err)}`);
        issues++;
      }
    }

    const legacyGlobalMcp = path.join(os.homedir(), LEGACY_GLOBAL_MCP_FILE);
    const legacyClaudeSettings = CLAUDE_SETTINGS;
    for (const { file, message } of [
      { file: legacyGlobalMcp, message: `Legacy: ${legacyGlobalMcp} holds an engram entry, but no MCP client reads that file — it can be removed` },
      { file: legacyClaudeSettings, message: `Legacy: engram found in ${CLAUDE_SETTINGS} — Claude Code reads MCP servers from ${CLAUDE_PATHS.userJson}` },
    ]) {
      try {
        if (configObject(readJson(file).mcpServers, 'mcpServers').engram) warn(message);
      } catch (err) {
        warn(`Legacy MCP: could not inspect ${file}: ${err instanceof Error ? err.message : String(err)}`);
        issues++;
      }
    }

    if (!anyClientConfigured) {
      warn(`MCP: not registered for any client Engram knows (${supportedClientList()}) — run: engram setup --source <client>`);
      issues++;
    }
    console.log();
    console.log(issues === 0 ? `${G}  All checks passed.${X}\n` : `${Y}  ${issues} issue(s) found.${X}\n`);
    // The exit code has to agree with the report: doctor exited 0 no matter
    // what it found, so no script could ever act on it.
    if (issues > 0) process.exitCode = 1;
  });

// ─── status ──────────────────────────────────────────────────────────────────

program
  .command('status')
  .description('Show Engram server status and memory summary')
  .action(async () => {
    const config = loadConfig();
    console.log(`\n${B}  Engram Status${X}\n`);

    const { running, pid } = isServerRunning(config);
    if (!running) {
      console.log(`  Server:  ${R}stopped${X}`);
      console.log(`  Start:   ${D}engram start${X}\n`);
      return;
    }

    console.log(`  Server:  ${G}running${X} (PID ${pid})`);
    console.log(`  URL:     ${getApiBase(config)}`);

    try {
      const health = await api<{ uptime: number }>('GET', '/api/health');
      console.log(`  Uptime:  ${Math.round(health.uptime)}s`);
      const stats = await api<BrainStats>('GET', '/api/stats');
      console.log(`  Memories: ${stats.total} (E:${stats.byType.episodic ?? 0} S:${stats.byType.semantic ?? 0} P:${stats.byType.procedural ?? 0})`);
      printMixedEmbeddingModels(stats);
      const error = syncError(await api<SyncState>('GET', '/api/sync/status'));
      if (error) console.log(`  Sync:    ${R}not working${X}: ${error}`);
    } catch { warn('Could not reach API'); }

    if (fs.existsSync(config.dbPath)) {
      console.log(`  DB:      ${config.dbPath} (${(fs.statSync(config.dbPath).size / 1024).toFixed(0)} KB)`);
    }
    console.log();
  });

// ─── configure ───────────────────────────────────────────────────────────────

const configCmd = program.command('configure').description('View or update Engram configuration');
async function showConfig(): Promise<void> {
  const config = loadConfig();
  if (config.syncUrl) {
    const { redactSyncUrl } = await import('@engram-ai-memory/core');
    config.syncUrl = redactSyncUrl(config.syncUrl);
  }
  console.log(JSON.stringify(config, null, 2));
}
configCmd.command('show').description('Show current config').action(showConfig);
configCmd.command('set <key> <value>').description('Set a config value').action(async (key: string, value: string) => {
  const config = loadConfig(true);
  // An explicit key list, not `key in config`: `in` walks the prototype chain,
  // so `engram configure set constructor x` used to pass and get written to the
  // file — and it answered false for optional keys the config did not yet have,
  // so `configure set syncInterval 60000` was rejected as unknown.
  if (!isConfigKey(key)) {
    fail(`Unknown key: ${key}\n  Valid: ${CONFIG_KEYS.join(', ')}`);
    process.exit(1);
  }

  const parsed = parseConfigValue(key, value);
  if (!parsed.ok) { fail(parsed.error); process.exit(1); }

  saveConfig({ ...config, [key]: parsed.value });
  const display = key === 'syncUrl' && typeof parsed.value === 'string'
    ? (await import('@engram-ai-memory/core')).redactSyncUrl(parsed.value)
    : parsed.value;
  ok(`${key} = ${display}`);
  if (key === 'host' || key === 'port') {
    console.log('  Run engram update to refresh installed Claude Code hooks.');
  } else if (['dbPath', 'namespace', 'namespaceMode', 'repoPath'].includes(key)) {
    console.log('  Run engram update for local Claude Code, or engram setup --source <client> for each other client. Keep --npx if used. Restart the clients.');
    if (key !== 'repoPath') {
      const variable = key === 'dbPath' ? 'ENGRAM_DB_PATH' : key === 'namespace' ? 'ENGRAM_NAMESPACE' : 'ENGRAM_NAMESPACE_MODE';
      console.log(`  For the Claude Code plugin, set ${variable} where you start Claude Code.`);
    }
  }
});
configCmd.command('path').description('Print config file path').action(() => console.log(CONFIG_PATH));
configCmd.action(showConfig);

// ─── cloud ───────────────────────────────────────────────────────────────────

const cloudCmd = program.command('cloud').description('Multi-device cloud sync via PostgreSQL');

cloudCmd
  .command('connect <url>')
  .description('Connect to a PostgreSQL database for multi-device sync')
  .action(async (url: string) => {
    const { validateSyncUrl, redactSyncUrl } = await import('@engram-ai-memory/core');
    try {
      // Allow unencrypted for local dev if user explicitly passes sslmode=disable
      if (disablesSyncTls(url)) {
        process.env['ENGRAM_SYNC_ALLOW_UNENCRYPTED'] = 'true';
      }
      validateSyncUrl(url);
    } catch (err) {
      console.error(`❌ ${(err as Error).message}`);
      process.exit(1);
    }
    const config = loadConfig(true);
    config.syncUrl = url;
    saveConfig(config);
    console.log(`✅ Cloud sync configured: ${redactSyncUrl(url)}`);
    console.log('   Sync will start automatically on next engram launch.');
  });

cloudCmd
  .command('disconnect')
  .description('Disconnect from cloud sync (local data is preserved)')
  .action(async () => {
    const config = loadConfig(true);
    delete config.syncUrl;
    delete config.syncInterval;
    delete config.syncMode;
    saveConfig(config);
    // Automatic cleanup waits for the next sync while the store knows a sync target.
    applyDbPathEnv(process.env, config.dbPath);
    const { clearSyncState, closeDb, getDb, resolveDbPath } = await import('@engram-ai-memory/core');
    if (fs.existsSync(resolveDbPath(process.env['ENGRAM_DB_PATH']))) {
      clearSyncState(getDb());
      closeDb();
    }
    console.log('✅ Cloud sync disconnected. Local memories are unchanged.');
    console.log('   A server or AI app that is still running keeps syncing: restart it, then run this command once more.');
  });

cloudCmd
  .command('status')
  .description('Show cloud sync status')
  .action(async () => {
    const config = loadConfig();
    if (!config.syncUrl) {
      console.log('Cloud sync is not configured. Run: engram cloud connect <postgres-url>');
      return;
    }
    const { redactSyncUrl, SyncEngine } = await import('@engram-ai-memory/core');
    // Loaded here rather than at the top of the file: syncOptions reads the
    // encryption passphrase through core's env helpers, and a static import
    // would pull the whole core barrel — ~110ms — into `engram store` and
    // every other command that never touches sync.
    const { syncEngineOptions } = await import('./syncOptions.js');

    // Never `= config.dbPath || undefined`: assigning undefined to process.env
    // stores the STRING "undefined", and better-sqlite3 then opens ./undefined.
    applyDbPathEnv(process.env, config.dbPath);
    if (disablesSyncTls(config.syncUrl)) {
      process.env['ENGRAM_SYNC_ALLOW_UNENCRYPTED'] = 'true';
    }

    const engine = new SyncEngine(syncEngineOptions({ syncUrl: config.syncUrl }));
    const status = engine.status();
    await engine.dispose();

    // `deviceName` is a CLI-side display label and nothing more: it is read
    // from this config file here and in `cloud devices`, and no other process
    // consumes it. `engram start`/`engram update` used to export it as
    // ENGRAM_DEVICE_NAME into the server's environment, where nothing ever
    // read it — the server's identity is the per-install device id minted in
    // core (sync/deviceId.ts), which is what `status.deviceId` below shows.
    // The export was removed rather than wired up, because a name the server
    // does not use is a setting that only looks like it does something.
    const deviceName = config.deviceName || os.hostname();
    console.log(`Device:       ${deviceName} (${status.deviceId.slice(0, 8)}…)`);
    console.log(`Sync URL:     ${redactSyncUrl(config.syncUrl)}`);
    console.log(`State:        ${status.state}`);
    console.log(`Last sync:    ${status.lastSyncAt ?? 'never'}`);
    console.log(`Pending push: ${status.pendingPushCount}`);
    console.log(`Pull cursor:  ${status.pullCursor ?? 'none'}`);
    console.log(`Model:        ${status.embeddingModel ?? 'unknown'}`);
    if (status.lastError) {
      console.log(`Last error:   ${status.lastError}`);
    }
  });

/** Work on the sync database itself, outside of a sync. */
async function withSyncDatabase<T>(syncUrl: string, work: (client: PgSyncClient, encryptionKey?: string) => Promise<T>): Promise<T> {
  const { createPgSyncConnection, PgSyncClient } = await import('@engram-ai-memory/core');
  const { syncEncryptionKey } = await import('./syncOptions.js');
  const key = syncEncryptionKey();
  const conn = await createPgSyncConnection(syncUrl);
  try {
    return await work(new PgSyncClient(conn), key);
  } finally {
    await conn.close();
  }
}

cloudCmd
  .command('sync')
  .description('Run a one-shot sync cycle (push + pull)')
  .option('--re-embed', 'Move the shared database, and with it every other computer, to the search model of this one')
  .action(async (opts: { reEmbed?: boolean }) => {
    const config = loadConfig();
    if (!config.syncUrl) {
      console.error('Cloud sync is not configured. Run: engram cloud connect <postgres-url>');
      process.exit(1);
    }

    // Never `= config.dbPath || undefined`: assigning undefined to process.env
    // stores the STRING "undefined", and better-sqlite3 then opens ./undefined.
    applyDbPathEnv(process.env, config.dbPath);
    if (disablesSyncTls(config.syncUrl)) {
      process.env['ENGRAM_SYNC_ALLOW_UNENCRYPTED'] = 'true';
    }

    if (opts.reEmbed && !process.env['ENGRAM_EMBEDDING_MODEL']?.trim() && config.embeddingModel) {
      process.env['ENGRAM_EMBEDDING_MODEL'] = config.embeddingModel;
    }
    const { NeuralBrain, SyncEngine } = await import('@engram-ai-memory/core');
    // See `cloud status` above for why this is not a top-level import.
    const { syncEngineOptions } = await import('./syncOptions.js');
    let reEmbedded: number | undefined;
    const brain = new NeuralBrain({ indexPath: config.indexPath });
    try {
      // Picks the model an older store was built with, as the servers do.
      await brain.initialize();
      if (opts.reEmbed) {
        const { processed, failed } = await brain.reEmbed(true);
        if (failed > 0) throw new Error(`Failed to re-embed ${failed} local memories.`);
        reEmbedded = processed;
      }
    } finally {
      brain.shutdown();
    }

    const engine = new SyncEngine(syncEngineOptions({ syncUrl: config.syncUrl }));
    let moving = false;
    try {
      console.log('Syncing…');
      if (reEmbedded !== undefined) {
        // First of all, so that the other computers pause instead of fetching vectors they cannot search yet.
        await withSyncDatabase(config.syncUrl, (client, key) => client.claimEmbeddingModel(key));
        moving = true;
        const first = await engine.sync({ skipEmbeddingModelCheck: true });
        const converted = await withSyncDatabase(config.syncUrl, (client, key) => client.migrateEmbeddingModel(undefined, key));
        const last = await engine.sync();
        console.log(`Re-embedded ${reEmbedded} locally, pushed ${first.pushed.memories + last.pushed.memories} memories, converted ${converted} remotely.`);
        console.log('Every other computer pauses its sync until you run engram model switch there.');
        return;
      }
      const result = await engine.sync();
      console.log(`✅ Sync complete in ${result.durationMs}ms`);
      console.log(`   Pushed: ${result.pushed.memories} memories, ${result.pushed.connections} connections, ${result.pushed.sessions} sessions`);
      console.log(`   Pulled: ${result.pulled.memories} memories, ${result.pulled.connections} connections, ${result.pulled.sessions} sessions`);
      if (result.conflicts > 0) {
        console.log(`   Conflicts resolved: ${result.conflicts}`);
      }
    } catch (err) {
      console.error(`❌ Sync failed: ${(err as Error).message}`);
      if (moving) console.error('   The sync database is only partly moved. No memory is lost, and the other computers wait. Run engram cloud sync --re-embed again to finish.');
      process.exitCode = 1;
    } finally {
      await engine.dispose();
    }
  });

cloudCmd
  .command('migrate-model <source> <target>')
  .description('Re-embed the shared Postgres database after stopping sync on every device')
  .action(async (source: string, target: string) => {
    const { syncUrl } = loadConfig();
    if (!syncUrl) throw new Error('Run engram cloud connect <postgres-url> first.');
    if (disablesSyncTls(syncUrl)) {
      process.env['ENGRAM_SYNC_ALLOW_UNENCRYPTED'] = 'true';
    }
    const { switchEmbeddingModel } = await import('@engram-ai-memory/core');
    switchEmbeddingModel(target);
    const migrated = await withSyncDatabase(syncUrl, (client, key) => client.migrateEmbeddingModel(source, key));
    console.log(`Migrated ${migrated} remote memories from "${source}" to "${target}".`);
  });

cloudCmd
  .command('devices')
  .description('Show known devices (from local sync state)')
  .action(async () => {
    const config = loadConfig();
    if (!config.syncUrl) {
      console.log('Cloud sync is not configured. Run: engram cloud connect <postgres-url>');
      return;
    }

    const { getDeviceId } = await import('@engram-ai-memory/core');
    // Never `= config.dbPath || undefined`: assigning undefined to process.env
    // stores the STRING "undefined", and better-sqlite3 then opens ./undefined.
    applyDbPathEnv(process.env, config.dbPath);

    const deviceId = getDeviceId();
    const deviceName = config.deviceName || os.hostname();
    console.log(`This device: ${deviceName} (${deviceId})`);
    console.log('\nNote: Full device listing requires querying the shared database.');
    console.log('Use "engram cloud status" to see sync state for this device.');
  });

cloudCmd
  // The passphrase is now optional: passing it on argv puts the key that
  // decrypts every synced memory into the shell history and into `ps`.
  .command('encrypt [passphrase]')
  .description('Initialize end-to-end encryption for cloud sync (prompts if no passphrase is given)')
  .action(async (passphraseArg: string | undefined) => {
    const config = loadConfig();
    if (!config.syncUrl) {
      console.error('Cloud sync is not configured. Run: engram cloud connect <postgres-url>');
      process.exit(1);
    }

    if (disablesSyncTls(config.syncUrl)) {
      process.env['ENGRAM_SYNC_ALLOW_UNENCRYPTED'] = 'true';
    }

    const source = choosePassphraseSource(passphraseArg, process.env, Boolean(process.stdin.isTTY));
    if (source.kind === 'unavailable') {
      console.error('No passphrase given, and there is no terminal to ask on.');
      console.error(`Pass it in the environment instead: ${PASSPHRASE_ENV}='…' engram cloud encrypt`);
      process.exit(1);
    }
    for (const line of passphraseWarning(source)) warn(line);

    const passphrase = source.kind === 'prompt'
      ? await readHiddenLine('Passphrase: ', process.stdin, process.stdout)
      : source.value;
    if (passphrase.trim().length === 0) {
      console.error('The passphrase must contain a non-whitespace character. Aborted.');
      process.exit(1);
    }

    const { createPgSyncConnection, PgSyncClient, EncryptionManager, EncryptionError } =
      await import('@engram-ai-memory/core');

    let conn: Awaited<ReturnType<typeof createPgSyncConnection>> | null = null;
    try {
      conn = await createPgSyncConnection(config.syncUrl);
      const pgClient = new PgSyncClient({ db: conn.db, pool: conn.pool });
      const manager = new EncryptionManager(pgClient);
      await manager.initialize(passphrase);

      console.log('🔐 Encryption initialized successfully.');
      console.log('');
      // The passphrase itself is never echoed — printing it put it in the
      // terminal scrollback of a command that already had it in shell history.
      for (const line of encryptionInstructions()) console.log(line);
    } catch (err) {
      if (err instanceof EncryptionError && err.code === 'WRONG_PASSPHRASE') {
        console.error('❌ This database already has encryption configured with a different passphrase.');
        console.error('   Use the same passphrase that was used to initialize encryption on the first device.');
      } else {
        console.error(`❌ Failed to initialize encryption: ${(err as Error).message}`);
      }
      process.exit(1);
    } finally {
      if (conn) await conn.close().catch(() => {});
    }
  });

// ─── init ───────────────────────────────────────────────────────────────────

const MEMORY_INSTRUCTIONS = `# Memory (Engram)

Engram is the shared long-term memory for every AI tool this user works with — the same memories in Claude Code, Codex, Cursor and others. Store durable facts here so every tool can use them. A tool's own memory, such as Claude Code's memory files, is visible only to that tool on that machine, so facts saved there also need to be stored in Engram for other tools to see them. When a recalled memory conflicts with the user's explicit instructions (CLAUDE.md, AGENTS.md, rules), the instructions win.
- Recall when prior decisions or project history would help: recall_context for broad context, search_memory for a specific fact. Recalled memories can be stale — verify before relying on them.
- Store durable facts worth keeping beyond this session: decisions and their reasons, conventions, fixes, user preferences. Not routine chatter. Follow the user's wishes about what to store.
- Memories are scoped to the current project by default. Use global: true only for facts about the user that hold in every project.
- Correct a stale fact with update_memory (by id); retire one with forget.
`;

const AI_CLIENT_FILES: Record<string, string> = {
  claude: 'CLAUDE.md',
  cursor: '.cursorrules',
  windsurf: '.windsurfrules',
  cline: '.clinerules',
  codex: 'AGENTS.md',
  opencode: 'AGENTS.md',
};

program
  .command('init')
  .description('Add Engram memory instructions to the current project for your AI client')
  .option('--client <name>', 'AI client: claude, cursor, windsurf, cline, codex, opencode, all (default: all)', 'all')
  .action((opts) => {
    const cwd = process.cwd();
    const clients = opts.client === 'all' ? Object.keys(AI_CLIENT_FILES) : [opts.client];

    for (const client of clients) {
      const filename = AI_CLIENT_FILES[client];
      if (!filename) { warn(`Unknown client: ${client}. Valid: ${Object.keys(AI_CLIENT_FILES).join(', ')}, all`); continue; }
      // Cline also reads a folder of rule files under the same name.
      const isFolder = fs.statSync(path.join(cwd, filename), { throwIfNoEntry: false })?.isDirectory();
      const filepath = isFolder ? path.join(cwd, filename, 'engram.md') : path.join(cwd, filename);

      if (fs.existsSync(filepath)) {
        const existing = fs.readFileSync(filepath, 'utf8');
        if (existing.includes('Engram')) {
          ok(`${filename}: already has Engram instructions`);
          continue;
        }
        fs.appendFileSync(filepath, '\n' + MEMORY_INSTRUCTIONS);
        ok(`${filename}: appended Engram memory instructions`);
      } else {
        fs.writeFileSync(filepath, MEMORY_INSTRUCTIONS);
        ok(`${filename}: created with Engram memory instructions`);
      }
    }
    console.log();
  });

// ─── update ─────────────────────────────────────────────────────────────────

function refreshLocalIntegrations(config: EngramConfig, skipped: string[], globalRules: boolean): void {
  refreshClaudeHooks(config, HOOKS_DIR, CLAUDE_PATHS, skipped, globalRules);
  if (globalRules) writeGlobalRules(os.homedir(), skipped);
}

// A pre-mirror CLI can update the SessionStart template while only registering
// its three known hooks. That template calls the rebuilt CLI once to catch up.
program.command('refresh-local-integrations', { hidden: true }).action(() => {
  const skipped: string[] = [];
  refreshLocalIntegrations(loadConfig(true), skipped, process.env['ENGRAM_GLOBAL_RULES'] !== '0');
  if (skipped.length) process.exitCode = 1;
});

function updateGlobalCli(repoPath: string, prefix: string | null, degraded: string[]): void {
  step('Updating CLI...');
  try {
    execSync(globalInstallCommand(prefix), {
      cwd: path.join(repoPath, 'packages', 'cli'), stdio: 'pipe', env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
    ok('CLI updated globally');
  } catch (err) {
    reportGlobalInstallFailure(err, prefix, 'update');
    degraded.push('the global engram command was not updated — it still runs the previous version');
  }
}

program
  .command('update')
  .description('Update Engram to the latest version — pull, rebuild, and restart')
  .option('--no-restart', 'Skip server restart after update')
  .option('--no-global-rules', 'Skip global memory instructions for AI clients')
  .option('-f, --force', 'Set local changes aside (stash / backup branch) and update anyway')
  .action(async (opts) => {
    console.log(`\n${B}  ⬡  Engram Update${X}\n`);

    const config = loadConfig(true);
    const repoPath = config.repoPath;
    const globalRules = opts.globalRules !== false && process.env['ENGRAM_GLOBAL_RULES'] !== '0';

    if (!fs.existsSync(path.join(repoPath, '.git'))) {
      fail(`Repository not found at ${repoPath}`);
      console.log(`  Run ${C}engram setup${X} first.`);
      process.exit(1);
    }

    requireEngramWorkspace(repoPath);
    const sync = syncRepo(repoPath, { force: opts.force === true, log: { step, warn } });
    let repositoryMoved = true;

    if (sync.status === 'up-to-date') {
      // Git having nothing to fetch is not the same as the machine being up to
      // date. An update that fast-forwarded and then died in `pnpm install`
      // leaves exactly this state, and the old early return answered
      // "✓ Already up to date." with apps/server/dist missing or built from the
      // previous commit — `engram start` then ran the old server or failed with
      // "Server not found", and nothing said a rebuild was what was missing.
      const build = currentBuildStatus(repoPath, BUILD_STAMP_PATH);
      if (build.current) {
        // Hook templates can change without a new commit reaching this CLI:
        // the update that brought them in ran the previous CLI. Refresh anyway.
        const degraded: string[] = [];
        refreshLocalIntegrations(config, degraded, globalRules);
        // A completed build can still have an older, separately installed CLI on PATH.
        const prefix = currentGlobalPrefix();
        if (prefix && fs.realpathSync(path.join(repoPath, 'packages', 'cli', 'dist', 'cli.js')) !== fileURLToPath(import.meta.url)) {
          updateGlobalCli(repoPath, prefix, degraded);
        }
        if (degraded.length === 0) {
          ok('Already up to date.');
          await modelHint(config);
        } else {
          warn(`Already built, with ${degraded.length} update step(s) incomplete.`);
          process.exitCode = 1;
        }
        console.log();
        return;
      }
      repositoryMoved = false;
      warn('The repository is up to date, but the build is not:');
      detail(build.reasons);
      step('Rebuilding...');
    } else if (sync.status !== 'updated') {
      reportSyncFailure(sync, repoPath);
      console.log();
      process.exit(1);
    } else {
      requireEngramWorkspace(repoPath);
      ok('Repository updated');
    }

    const execEnv = buildEnv();

    step('Installing dependencies...');
    try {
      execSync('pnpm install --no-frozen-lockfile', { cwd: repoPath, stdio: 'inherit', env: execEnv });
      ok('Dependencies installed');
    } catch {
      reportInstallFailure();
      process.exit(1);
    }

    step('Rebuilding all packages...');
    try {
      execSync('pnpm turbo run build', { cwd: repoPath, stdio: 'inherit', env: execEnv });
      // Written only here, after a build that ran to completion: the stamp is
      // what lets the next run tell a finished update from an interrupted one.
      recordBuild(repoPath, BUILD_STAMP_PATH);
      ok('Build complete');
    } catch {
      fail('Build failed. Check the output above.');
      console.log(`  ${D}The checkout has moved but is not built — re-run ${C}engram update${X}${D} once the cause is fixed,${X}`);
      console.log(`  ${D}or start over with ${C}engram setup${X}${D}.${X}`);
      process.exit(1);
    }

    // Everything that leaves the machine half-updated lands here. The repo has
    // already moved by this point, so these are not fatal — but an unattended
    // run must be able to tell them from a clean update, which costs the green
    // banner and the zero exit code at the end.
    const degraded: string[] = [];
    refreshLocalIntegrations(config, degraded, globalRules);

    updateGlobalCli(repoPath, currentGlobalPrefix(), degraded);

    let restartedPid: number | undefined;
    if (opts.restart !== false) {
      const { running, pid } = isServerRunning(config);
      if (running) {
        step('Restarting server...');
        // Same verified, waited stop the `stop` command uses: the old code sent
        // SIGTERM, unlinked the pidfile and slept a fixed second, so a server
        // still holding the port met its own replacement on the way out — and a
        // stale pidfile got an unrelated process signalled.
        const serverScript = path.join(repoPath, 'apps', 'server', 'dist', 'index.js');
        const env = {
          ...process.env,
          PORT: String(config.port),
          HOST: config.host,
          ENGRAM_DB_PATH: config.dbPath,
          ENGRAM_INDEX_PATH: config.indexPath,
          ENGRAM_EMBEDDING_MODEL: config.embeddingModel,
          ENGRAM_NAMESPACE_MODE: serverNamespaceMode(config.namespaceMode),
          ...(config.namespace ? { ENGRAM_NAMESPACE: config.namespace } : {}),
          ...(config.syncUrl ? { ENGRAM_SYNC_URL: config.syncUrl } : {}),
          ...(config.syncInterval ? { ENGRAM_SYNC_INTERVAL: String(config.syncInterval) } : {}),
          ...(config.syncMode ? { ENGRAM_SYNC_MODE: config.syncMode } : {}),
          ...(disablesSyncTls(config.syncUrl) ? { ENGRAM_SYNC_ALLOW_UNENCRYPTED: 'true' } : {}),
          ...(process.env['ENGRAM_SYNC_ENCRYPTION_KEY'] ? { ENGRAM_SYNC_ENCRYPTION_KEY: process.env['ENGRAM_SYNC_ENCRYPTION_KEY'] } : {}),
        };
        const service = systemdServiceForPid(pid!);
        const started = startedWith(pid!);
        const obstacle = service ? null : await restartObstacle(started, env, config);
        const stopped = !service && !obstacle && await stopRunningServer(pid!, config.port);
        const restartedAt = Date.now();
        if (service) {
          try {
            restartedPid = await restartSystemdServer(service, config.host, config.port);
            ok(`Restarted ${service.unit} (PID ${restartedPid})`);
          } catch (err) {
            degraded.push(err instanceof Error ? err.message : String(err));
          }
        } else if (obstacle) {
          degraded.push(`the server still runs the previous build: ${obstacle}`);
        } else if (!stopped) {
          // Starting a second server against the same database and port while
          // the first is still alive is worse than not restarting at all.
          degraded.push('the old server did not stop — the new one was not started');
        }

        if (stopped) {
          const lost = Object.keys(started ?? {}).filter((name) => name.startsWith('ENGRAM_') && started?.[name] && !(name in env));
          if (lost.length > 0) warn(`The old server was started with ${lost.join(', ')}, the new one without.`);
          fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true, mode: 0o700 });
          const logFd = fs.openSync(LOG_PATH, 'a');
          const child = spawn('node', [serverScript], {
            env,
            detached: true,
            stdio: ['ignore', logFd, logFd],
            cwd: repoPath,
          });
          child.unref();
          // Exclusive create, like `engram start`: a concurrent start would
          // otherwise have its pidfile silently overwritten here.
          try {
            fs.writeFileSync(PID_PATH, String(child.pid), { flag: 'wx' });
          } catch {
            warn('Another `engram start` claimed the pidfile — leaving the restarted server unmanaged.');
            if (child.pid) { try { process.kill(child.pid, 'SIGTERM'); } catch { /* already gone */ } }
            degraded.push('the server was not restarted — another start was already in progress');
          }

          const result = await awaitServerHealthy(child, config.host, config.port, { attempts: 20 });

          if (result.healthy) {
            restartedPid = child.pid;
            ok(`Server restarted (PID ${child.pid})`);
          } else {
            if (result.exited) releasePidFileIfOwnedBy(child.pid);
            warn(result.exited
              ? `Server exited during restart${result.exitCode !== null ? ` (exit code ${result.exitCode})` : ''}. Check logs:`
              : `The server (PID ${child.pid}) is still starting. ${STILL_STARTING} Its log:`);
            console.log(`  ${D}cat ${LOG_PATH}${X}`);
            degraded.push(result.exited
              ? 'the server did not come back up — Engram is not answering'
              : 'the server is still starting — Engram is not answering yet');
          }
        }
        if (restartedPid) {
          try {
            const error = await firstSyncError(restartedAt);
            if (error) degraded.push(`cloud sync does not work: ${error}`);
          } catch (err) {
            const syncs = config.syncUrl || (startedWith(restartedPid) ?? env)['ENGRAM_SYNC_URL'];
            if (syncs) warn(`Cloud sync not checked (${err instanceof Error ? err.message : String(err)}). See: engram status`);
          }
        }
      } else {
        // Not degraded — a stopped server is a choice, not a failure. It used
        // to produce no output at all, which read as "restarted fine".
        ok('Server was not running — nothing to restart');
        console.log(`  Start it with: ${C}engram start${X}`);
      }
    }

    const newRev = shortHead(repoPath);

    if (degraded.length > 0) {
      console.log(`\n${B}${Y}  Engram only partially updated${X}`);
      console.log(`  The repository moved to ${newRev ?? 'the latest commit'}, but:`);
      for (const problem of degraded) console.log(`    ${Y}!${X} ${problem}`);
      console.log();
      process.exit(1);
    }

    console.log(repositoryMoved
      ? `\n${B}${G}  Engram updated${newRev ? ` to ${newRev}` : ''}${X}\n`
      // Nothing was pulled — this run existed to finish a build that had not
      // completed, and saying "updated" would misdescribe it.
      : `\n${B}${G}  Engram rebuilt${newRev ? ` at ${newRev}` : ''}${X}\n`);
    try {
      const pids = staleServerPids(repoPath, restartedPid);
      if (pids.length) {
        warn(`Still running the previous build: PID ${pids.join(', ')} — restart the client(s) that started them (for HTTP, run ${C}engram stop${X} then ${C}engram start${X}).`);
      }
    } catch (err) {
      warn(`Could not check for servers running the previous build: ${err instanceof Error ? err.message : String(err)}`);
    }
    await modelHint(config);
  });

// ─── store ───────────────────────────────────────────────────────────────────

/** parseFloat reads "high" as NaN and "0,8" as 0. Both ended up stored as 0. */
function zeroToOne(value: string): number {
  const parsed = Number(value);
  if (!value.trim() || !(parsed >= 0 && parsed <= 1)) {
    throw new InvalidArgumentError('Expected a number between 0 and 1, for example 0.8.');
  }
  return parsed;
}

program
  .command('store <content>')
  .description('Store a new memory')
  .option('-t, --type <type>', 'Memory type: episodic, semantic, procedural', 'episodic')
  .option('-i, --importance <n>', 'Importance score 0.0–1.0', zeroToOne)
  .option('-s, --source <source>', 'Source identifier', 'cli')
  .option('-c, --concept <concept>', 'Concept label')
  .option('--tags <tags>', 'Comma-separated tags')
  .option('-n, --namespace <ns>', 'Memory namespace')
  .action(async (content: string, opts) => {
    const result = await api<{ memory: { id: string; type: string; importance: number; embeddingModel: string }; contradictions: { hasContradictions: boolean; contradictions: Array<{ existingMemoryId: string; confidence: number; suggestedStrategy: string }> } }>('POST', '/api/memory', {
      content, type: opts.type, importance: opts.importance, source: opts.source,
      concept: opts.concept, tags: opts.tags?.split(',').map((t: string) => t.trim()), namespace: opts.namespace,
    });
    console.log(`Stored: ${result.memory.id}`);
    console.log(`  type: ${result.memory.type}  importance: ${result.memory.importance}  model: ${result.memory.embeddingModel}`);
    if (result.contradictions.hasContradictions) {
      console.log(`\n  Contradictions: ${result.contradictions.contradictions.length}`);
      for (const c of result.contradictions.contradictions) {
        console.log(`    vs ${c.existingMemoryId.slice(0, 8)}... (confidence: ${c.confidence}, strategy: ${c.suggestedStrategy})`);
      }
    }
  });

// ─── search ──────────────────────────────────────────────────────────────────

function positiveInteger(value: string, max: number): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < 1 || parsed > max) {
    throw new InvalidArgumentError(`Expected an integer between 1 and ${max}.`);
  }
  return parsed;
}

program
  .command('search <query>')
  .description('Semantic vector search')
  .option('-k, --top <n>', 'Number of results', (value) => positiveInteger(value, 50), 10)
  .option('--threshold <n>', 'Minimum similarity (default: fits the embedding model)', zeroToOne)
  .option('-t, --type <type>', 'Filter by type')
  .option('--json', 'Output as JSON')
  .action(async (query: string, opts) => {
    const result = await api<{ count: number; results: Array<{ id: string; type: string; content: string; concept: string | null; namespace: string | null; importance: number; source: string | null; createdAt: string }> }>('POST', '/api/search', {
      query, topK: opts.top, threshold: opts.threshold, types: opts.type ? [opts.type] : undefined,
    });
    if (opts.json) { console.log(JSON.stringify(result.results, null, 2)); return; }
    if (result.count === 0) { console.log('No results.'); return; }
    console.log(`Found ${result.count} result(s):\n`);
    const { memoryStatement } = await import('@engram-ai-memory/core');
    for (const m of result.results) {
      const text = memoryStatement(m);
      console.log(`  ${m.id.slice(0, 8)}  [${m.type}]  imp=${m.importance?.toFixed?.(2) ?? '?'}  ${[m.source, m.namespace].filter(Boolean).join('  ')}`);
      console.log(`    ${text.slice(0, 120).replace(/\n/g, ' ')}${text.length > 120 ? '...' : ''}\n`);
    }
  });

// ─── recall ──────────────────────────────────────────────────────────────────

program
  .command('recall <query>')
  .description('Assemble working memory context')
  .option('-m, --max-tokens <n>', 'Max tokens', (value) => positiveInteger(value, 32000), 2000)
  .option('--json', 'Output as JSON')
  .option('--raw', 'Output raw context only')
  .action(async (query: string, opts) => {
    const result = await api<{ context: string; memories: Array<{ id: string; type: string; score: number; similarity: number }>; latencyMs: number }>('POST', '/api/recall', {
      query, maxTokens: opts.maxTokens,
    });
    if (opts.json) { console.log(JSON.stringify(result, null, 2)); return; }
    if (opts.raw) { console.log(result.context); return; }
    console.log(`Recalled ${result.memories.length} memories (${result.latencyMs}ms)\n`);
    for (const m of result.memories) {
      console.log(`  ${m.id.slice(0, 8)}  [${m.type}]  score=${m.score.toFixed(3)}  sim=${m.similarity.toFixed(3)}`);
    }
    console.log(`\n--- Context (${result.context.length} chars) ---\n`);
    console.log(result.context);
  });

// ─── stats ───────────────────────────────────────────────────────────────────

interface BrainStats {
  total: number;
  byType: Record<string, number>;
  bySource: Record<string, number>;
  graphNodes: number;
  graphEdges: number;
  namespace: string | null;
  namespaceMode?: string;
  mixedEmbeddingModels?: {
    counts: { model: string | null; count: number }[];
    remediation: string;
  };
}

function printMixedEmbeddingModels(stats: BrainStats): void {
  if (!stats.mixedEmbeddingModels) return;
  console.log('  Mixed embedding models');
  for (const { model, count } of stats.mixedEmbeddingModels.counts) {
    console.log(`    ${model ?? 'Unstamped (NULL)'}: ${count}`);
  }
  console.log(`  ${stats.mixedEmbeddingModels.remediation}`);
}

program
  .command('stats')
  .description('Show memory store statistics')
  .option('--json', 'Output as JSON')
  .action(async (opts) => {
    const stats = await api<BrainStats>('GET', '/api/stats');
    if (opts.json) { console.log(JSON.stringify(stats, null, 2)); return; }
    console.log('Engram Brain Statistics');
    console.log('='.repeat(40));
    console.log(`  Total:     ${stats.total}`);
    console.log(`  Episodic:  ${stats.byType.episodic ?? 0}`);
    console.log(`  Semantic:  ${stats.byType.semantic ?? 0}`);
    console.log(`  Procedural:${stats.byType.procedural ?? 0}`);
    console.log(`  Nodes:     ${stats.graphNodes}  Edges: ${stats.graphEdges}`);
    if (stats.namespace) console.log(`  Namespace: ${stats.namespace}`);
    printMixedEmbeddingModels(stats);
    console.log('\nSources:');
    for (const [s, c] of Object.entries(stats.bySource)) console.log(`  ${s}: ${c}`);
  });

// ─── map ─────────────────────────────────────────────────────────────────────

registerMapCommands(program, () => process.env['ENGRAM_DB_PATH'] || loadConfig().dbPath);

// ─── model ───────────────────────────────────────────────────────────────────

registerModelCommands(program, { loadConfig, saveConfig, api });

// ─── nightly ─────────────────────────────────────────────────────────────────

registerNightlyCommands(program, loadConfig, saveConfig, ENGRAM_HOME);

// ─── forget ──────────────────────────────────────────────────────────────────

program
  .command('forget <id>')
  .description('Archive a memory')
  .action(async (id: string) => {
    await api('DELETE', `/api/memory/${id}`);
    console.log(`Archived: ${id}`);
  });

// ─── export ──────────────────────────────────────────────────────────────────

program
  .command('export')
  .description('Export all memories as JSON')
  .option('-f, --format <fmt>', 'json or ndjson', 'json')
  .action(async (opts) => {
    // The list route caps `limit` at 200 (ajv rejects anything larger with a
    // 400), so page through the whole store instead of asking for it in one go.
    const PAGE_SIZE = 200;
    let memories: unknown[] = [];
    for (let attempt = 1; ; attempt++) {
      const found = new Map<string, unknown>();
      const before = await api<BrainStats>('GET', '/api/stats');
      // A server in filter mode reads its project and the global memories, but
      // lists the global ones only on request.
      const scopes = before.namespaceMode === 'filter' && before.namespace ? ['', '&global=true'] : [''];
      for (const scope of scopes) {
        for (let offset = 0; ; offset += PAGE_SIZE) {
          const page = await api<{ memories: Array<{ id: string }> }>(
            'GET',
            `/api/memory?limit=${PAGE_SIZE}&offset=${offset}${scope}`,
          );
          for (const memory of page.memories) found.set(memory.id, memory);
          if (page.memories.length < PAGE_SIZE) break;
        }
      }
      memories = [...found.values()];
      // A memory archived between two pages moves the rest up, and one of them
      // slips past the page boundary. The counts before and after show it.
      const { total } = await api<BrainStats>('GET', '/api/stats');
      if (before.total === total && memories.length >= total) break;
      if (attempt === 5) {
        console.error(`  ! The store kept changing: exported ${memories.length} of ${total} memories. Run the export again when it is quiet.`);
        process.exitCode = 1;
        break;
      }
    }

    if (opts.format === 'ndjson') {
      for (const m of memories) console.log(JSON.stringify({ type: 'memory', data: m }));
    } else {
      console.log(JSON.stringify({ version: EXPORT_FORMAT_VERSION, exportedAt: new Date().toISOString(), count: memories.length, memories }, null, 2));
    }
  });

// ─── import ──────────────────────────────────────────────────────────────────

type ImportMemory = Record<string, unknown>;
type ImportData = { memories: ImportMemory[]; parseFailures: number };

function parseStdinImport(input: string): ImportData {
  // Detect the format by trying to parse the whole document first. The old
  // heuristic (starts with '{' AND contains '\n{') misread a single-line
  // NDJSON file as JSON and imported nothing, and a pretty-printed JSON export
  // as NDJSON.
  let memories: Array<Record<string, unknown>> = [];
  let parseFailures = 0;

  try {
    const doc = JSON.parse(input) as {
      type?: string;
      data?: Record<string, unknown>;
      memories?: Array<Record<string, unknown>>;
    };
    // A single-record NDJSON line parses as a whole JSON document too, but
    // has no `memories` key — treat its `data` as the one memory.
    memories = doc.type === 'memory' && doc.data ? [doc.data] : doc.memories ?? [];
  } catch {
    for (const line of input.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as { type?: string; data?: Record<string, unknown> };
        if (entry.type === 'memory' && entry.data) memories.push(entry.data);
      } catch {
        // One malformed line must not abort the whole import.
        parseFailures++;
      }
    }
  }
  // An export lists the newest first. Store the oldest first: the server gives
  // each record a new timestamp, and "latest" and keep_newest rely on their order.
  memories.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
  return { memories, parseFailures };
}

function parseFactLines(input: string, tag: string): ImportMemory[] {
  return input.split(/\r?\n/)
    .map((line) => line.trim().replace(/^(?:[-*+•]|\d+[.)])[ \t]+/, '').trim())
    .filter(Boolean)
    .map((content) => ({ content, type: 'semantic', tags: [tag] }));
}

function parseChatgpt(input: string): ImportData {
  if (!/^[[{]/.test(input)) {
    return { memories: parseFactLines(input, 'import:chatgpt'), parseFailures: 0 };
  }
  const entries: unknown = JSON.parse(input);
  if (!Array.isArray(entries)) throw new Error('ChatGPT JSON must be an array of strings or memory objects.');
  const memories = entries.flatMap((entry: unknown) => {
    const value = typeof entry === 'object' && entry !== null
      ? ['content', 'memory', 'text'].map((key) => (entry as ImportMemory)[key])
        .find((field) => typeof field === 'string' && field.trim())
      : entry;
    return typeof value === 'string' && value.trim()
      ? [{ content: value.trim(), type: 'semantic', tags: ['import:chatgpt'] }]
      : [];
  });
  return { memories, parseFailures: entries.length - memories.length };
}

function markdownBullets(input: string): string[] {
  return input.split(/(?=^(?:[-*+]|\d+[.)])[ \t]+)/m)
    .map((part) => part.trim().replace(/^(?:[-*+]|\d+[.)])[ \t]+/, '').trim())
    .filter(Boolean);
}

function unquoteYaml(value: string): string {
  try { return String(JSON.parse(value)); } catch { return value.replace(/^"(.*)"$/, '$1'); } // "C:\work"
}

/** Marks a line inside a code block: a private-use character no note contains. */
const IN_CODE = '\uE000';

/** So a shell comment in a code block is not read as a heading, nor a dash as a bullet. */
function markCodeLines(input: string): string {
  let fence = '';
  return input.split('\n').map((line) => {
    const marker = /^\s*(`{3,}(?!.*`)|~{3,})/.exec(line)?.[1] ?? '';
    if (!fence) {
      fence = marker;
      return line;
    }
    if (marker.startsWith(fence) && line.trim() === marker) fence = '';
    return IN_CODE + line;
  }).join('\n');
}

function parseMarkdown(input: string, basename: string): ImportMemory[] {
  const record = (content: string, concept?: string): ImportMemory => ({
    content: content.replaceAll(IN_CODE, ''), type: 'semantic', tags: ['import:markdown', basename], ...(concept ? { concept } : {}),
  });
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(input);
  if (frontmatter) {
    const rawName = /^name:[ \t]*(.+)$/m.exec(frontmatter[1] ?? '')?.[1]?.trim();
    const name = rawName?.startsWith('"') ? unquoteYaml(rawName)
      : rawName?.replace(/^'(.*)'$/, '$1').replace(/''/g, "'");
    const body = (frontmatter[2] ?? '').trim();
    return body ? [record(body, name)] : [];
  }
  const indexLines = input.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !/^#{1,6}\s/.test(line));
  if (basename.toUpperCase() === 'MEMORY.MD' && indexLines.length > 0
    && indexLines.every((line) => /^- \[[^\]]+\]\([^)]*\.md\)(?:\s+[—–-].*)?$/.test(line))) return [];
  // Capturing the heading leaves alternating heading/body entries after the preamble.
  const sections = markCodeLines(input).split(/^(#{1,6}[ \t]+.+?)(?:[ \t]+#+)?[ \t]*\r?$/m);
  const preamble = markdownBullets(sections[0] ?? '').map((content) => record(content));
  const level = (heading = ''): number => /^#*/.exec(heading)![0].length;
  return [...preamble, ...sections.flatMap((section, index) => {
    if (index === 0 || index % 2 === 0) return [];
    const heading = section.slice(level(section)).trim();
    const content = sections[index + 1]?.trim();
    if (content) return [record(content, heading)];
    // Without a body it is a rule of its own, or the title of the deeper headings below it.
    return level(sections[index + 2]) > level(section) ? [] : [record(heading)];
  })];
}

function markdownFiles(file: string): string[] {
  if (!fs.statSync(file).isDirectory()) return [file];
  return fs.readdirSync(file, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const child = path.join(file, entry.name);
      if (entry.isDirectory()) return markdownFiles(child);
      return entry.isFile() && /\.md$/i.test(entry.name) ? [child] : [];
    });
}

async function readImport(format: string | undefined, file: string | undefined): Promise<ImportData> {
  if (format) {
    if (!['markdown', 'chatgpt', 'claude'].includes(format)) throw new Error(`Unknown import format: ${format}`);
    if (!file) throw new Error(`A path is required for --from ${format}.`);
    if (format === 'markdown') {
      return { memories: markdownFiles(file).flatMap((name) =>
        parseMarkdown(fs.readFileSync(name, 'utf8').trim(), path.basename(name))), parseFailures: 0 };
    }
    const input = fs.readFileSync(file, 'utf8').trim();
    return format === 'chatgpt' ? parseChatgpt(input)
      : { memories: parseFactLines(input, 'import:claude'), parseFailures: 0 };
  }
  if (file) throw new Error('Use --from <format> with a path, or pipe JSON/NDJSON to stdin.');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const input = Buffer.concat(chunks).toString('utf8').trim();
  if (!input) throw new Error('No input. Pipe a JSON file: engram import < backup.json');
  return parseStdinImport(input);
}

/** Repeat a request the server's rate limit refused. Nothing was stored then. */
async function waitOutRateLimit<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (err) {
      const { retryAfter } = err as { retryAfter?: number };
      if (!retryAfter || attempt === 5) throw err;
      console.log(`  Rate limit reached. Continuing in ${retryAfter}s...`);
      await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000));
    }
  }
}

/** What a coming event says is from the day it was stored. The new store cannot know that day, so it goes along. */
function importedMetadata({ metadata, eventAt, createdAt }: ImportMemory): unknown {
  const kept: unknown = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
  const [event, stored] = [new Date(String(eventAt)), new Date(String(createdAt))];
  return event > stored ? { contentUpdatedAt: stored, ...(kept as object | undefined) } : kept;
}

async function postImport(memories: ImportMemory[], batch: boolean) {
  let processed = 0;
  let merged = 0;
  let skipped = 0;
  let firstError: string | undefined;
  // The hooks of AI sessions share this computer's rate limit. Without room they recall and save nothing,
  // so a fifth of it stays theirs. The server's own clock says how long that takes.
  let pauseUntil = 0;
  const leaveRoom = (headers: Headers): void => {
    const [limit, remaining, reset] = ['limit', 'remaining', 'reset'].map((name) => Number(headers.get(`x-ratelimit-${name}`))) as [number, number, number];
    pauseUntil = remaining < limit / 5 ? Date.now() + reset * 1000 - Date.parse(headers.get('date') ?? '') : 0;
  };
  // The batch route accepts at most 1000 records, and the server at most 1 MiB per request.
  const size = batch ? 1000 : 1;
  for (let offset = 0, end = 0; offset < memories.length; offset = end) {
    for (let bytes = 0; end < memories.length && end - offset < size; end++) {
      bytes += Buffer.byteLength(JSON.stringify(memories[end]));
      if (bytes > 900_000 && end > offset) break;
    }
    const group = memories.slice(offset, end);
    const pause = Math.ceil((pauseUntil - Date.now()) / 1000);
    if (pause > 0) {
      console.log(`  Rate limit: leaving room for AI sessions. Continuing in ${pause}s...`);
      await new Promise((resolve) => setTimeout(resolve, pause * 1000));
    }
    try {
      const records = group.map((m) => ({
        content: m.content, type: m.type ?? 'episodic', source: m.source ?? 'import',
        importance: m.importance, concept: m.concept ?? undefined,
        triggerPattern: m.triggerPattern ?? undefined, actionPattern: m.actionPattern ?? undefined,
        tags: typeof m.tags === 'string' ? JSON.parse(m.tags) : m.tags,
        metadata: importedMetadata(m),
        sessionId: m.sessionId ?? undefined, namespace: m.namespace,
        // The date it is from: restoring a memory does not make it newer.
        eventAt: [m.eventAt, m.createdAt].map((at) => new Date(String(at))).find((at) => !Number.isNaN(at.getTime())),
      }));
      // Stdin exports retain the single-record route: batch drops metadata/sessionId.
      if (batch) {
        const { count } = await waitOutRateLimit(() => api<{ count: number }>('POST', '/api/memory/batch', { memories: records }, leaveRoom));
        processed += count;
      } else {
        const { deduplicated } = await waitOutRateLimit(() => api<{ deduplicated?: boolean }>('POST', '/api/memory', records[0], leaveRoom));
        processed++;
        if (deduplicated) merged++;
      }
    } catch (err) {
      skipped += group.length;
      const message = err instanceof Error ? err.message : String(err);
      if (!firstError) {
        firstError = message;
        if (processed === 0 && /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message)) {
          fail(`Cannot reach the Engram API at ${getApiBase()} — is the server running? (engram start)`);
          process.exit(1);
        }
      }
    }
  }
  return { processed, merged, skipped, firstError };
}

program
  .command('import [path]')
  .description('Import stdin JSON/NDJSON or memory files. Engram may merge matching memories. New ones get new IDs and keep the date their text is from.')
  .option('--from <format>', 'File format: markdown, chatgpt, or claude')
  .option('--dry-run', 'Preview only')
  .action(async (file: string | undefined, opts: { from?: string; dryRun?: boolean }) => {
    const { memories, parseFailures } = await readImport(opts.from, file);
    if (parseFailures > 0) warn(`${parseFailures} malformed ${opts.from ? 'record(s)' : 'line(s)'} skipped`);
    console.log(`Found ${memories.length} memories to import`);
    if (memories.length === 0 && parseFailures === 0) {
      console.error(opts.from ? 'Nothing to import — no memories found.'
        : 'Nothing to import — input is neither a JSON export nor NDJSON.');
      process.exit(1);
    }
    if (opts.dryRun) {
      if (parseFailures > 0) {
        console.log(`Imported: 0  Skipped: ${parseFailures}`);
        process.exitCode = 1;
      }
      console.log('Dry run — no changes.');
      return;
    }
    const { processed, merged, skipped, firstError } = await postImport(memories, Boolean(opts.from));
    const counts = opts.from ? `Processed: ${processed}` : `Imported: ${processed - merged}`;
    console.log(`${counts}${merged ? `  Merged: ${merged}` : ''}  Skipped: ${skipped + parseFailures}  Server: ${getApiBase()}`);
    if (firstError) fail(`First failure: ${firstError}`);
    if (firstError || parseFailures > 0) process.exitCode = 1;
  });

// ─── Reflection ─────────────────────────────────────────────────────────────

program
  .command('reflections')
  .description('List stored reflection insights')
  .option('-l, --limit <n>', 'Max results', '20')
  .option('-t, --type <type>', 'Filter: pattern, knowledge_gap, trend, contradiction_summary')
  .option('--json', 'Output raw JSON')
  .action(async (opts) => {
    const params = new URLSearchParams();
    if (opts.limit) params.set('limit', opts.limit);
    if (opts.type) params.set('type', opts.type);
    const res = await api<{ count?: number; reflections?: Array<{ type: string; content: string; importance: number; createdAt: string }> }>('GET', `/api/reflections?${params.toString()}`);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`${res.count ?? 0} reflections\n`);
    for (const r of (res.reflections ?? [])) {
      console.log(`  [${r.type}] ${r.content}`);
      console.log(`    importance: ${r.importance}  created: ${r.createdAt}\n`);
    }
  });

program
  .command('reflect-status')
  .description('Show reflection scheduling state (reflection itself runs on the connected AI)')
  .action(async () => {
    const res = await api<{ enabled: boolean; due: boolean; counter: number; threshold: number }>('GET', '/api/reflection/status');
    console.log(`Enabled:   ${res.enabled ? 'Yes' : 'No'}`);
    console.log(`Due:       ${res.due ? 'Yes — ask the connected AI to run request_reflection' : 'No'}`);
    console.log(`Progress:  ${res.counter}/${res.threshold} stores to next cycle`);
  });

// ─── Run ─────────────────────────────────────────────────────────────────────

program.parseAsync().catch((err: unknown) => {
  console.error('Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
