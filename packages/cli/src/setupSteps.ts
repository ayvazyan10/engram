/**
 * The steps `engram setup` and `engram update` run, minus the commander
 * plumbing: prerequisite checks, MCP registration for the client the user
 * named, the Claude Code auto-memory wiring, and the build stamp that lets
 * `update` tell a finished build from an interrupted one.
 *
 * Extracted from cli.ts so each step can be exercised on its own — cli.ts is a
 * commander entrypoint that parses argv on import, so nothing inside it was
 * ever reachable from a test.
 *
 * Paths are parameters, not module constants: the tests point them at a
 * temporary HOME instead of the real one.
 */

import fs from 'fs';
import { withGlobalRules } from '@engram-ai-memory/core/global-rules';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'child_process';
import { buildStatus, serializeBuildStamp } from './buildState.js';
import { serverUrl } from './serverControl.js';
import {
  CLAUDE_DIR, CLAUDE_SETTINGS, CLAUDE_JSON, CLAUDE_HOOKS, claudeConfigDir, claudeUserJson,
  readJson, readConfigText, configObject, updateJsonConfig, writeConfigFile, installHookScript, registerHook, hasClaudeHooks,
} from './claudeSetup.js';
import { resolveMcpClient, manualSnippet, supportedClientList, mcpServerConfig, upsertCodexMcp, codexMcpCommand, globalRulesFiles } from './mcpClients.js';
import { setupRequirements, unmet } from './preflight.js';
import { reportConfigRefusal, reportBackup } from './reporters.js';
import { C, D, R, X, ok, fail, warn, detail } from './ui.js';
import type { EngramConfig } from './engramConfig.js';
import type { McpClientTarget } from './mcpClients.ts';

/**
 * Short HEAD of the updated checkout, or null when git cannot say. Only the
 * closing banner needs it, and the update has already happened by then — a git
 * hiccup at that point must not turn a successful update into a stack trace.
 */
export function shortHead(repoPath: string, opts: { quiet?: boolean } = {}): string | null {
  try {
    // argv form: repoPath is user-controlled through `configure set repoPath`
    // and ENGRAM_HOME, and must never be parsed by a shell.
    const rev = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoPath, encoding: 'utf8' });
    if (rev.error) throw rev.error;
    if (rev.status !== 0) throw new Error(rev.stderr?.trim() || `git exited with ${rev.status}`);
    return rev.stdout.trim() || null;
  } catch (err) {
    // Quiet when the answer is only used to decide whether to rebuild: the
    // caller has a fallback, and a warning there would read as a failure.
    if (!opts.quiet) warn(`Updated, but could not read the new revision: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

// ─── Preflight ───────────────────────────────────────────────────────────────

/** Verify the configured checkout before updating it or running its install scripts. */
export function requireEngramWorkspace(repoPath: string): void {
  const packages = ['packages/core', 'packages/cli', 'packages/mcp', 'apps/server', 'apps/web'];
  if (!fs.existsSync(path.join(repoPath, 'pnpm-workspace.yaml'))
    || readJson(path.join(repoPath, 'package.json')).name !== 'engram'
    || !packages.every(dir => readJson(path.join(repoPath, dir, 'package.json')).name === `@engram-ai-memory/${path.basename(dir)}`)) {
    throw new Error(`Expected an Engram workspace at ${repoPath}. Check the configured repoPath.`);
  }
}

/**
 * Check git, pnpm and Node before setup touches anything. Missing tools used to
 * surface halfway through as somebody else's error message.
 *
 * Returns false instead of exiting: the caller owns the exit code, and a
 * function that ends the process cannot be tested.
 */
export function checkPrerequisites(needsRepoTools: boolean): boolean {
  const results = setupRequirements({
    nodeVersion: process.versions.node,
    run: (cmd, args) => {
      // On Windows pnpm/npm are .cmd shims: without a shell spawnSync cannot
      // find them (ENOENT) even when installed. The arguments are constants.
      const probe = spawnSync(cmd, [...args], { encoding: 'utf8', shell: process.platform === 'win32' });
      if (probe.error) throw probe.error;
      if (probe.status !== 0) throw new Error(probe.stderr?.trim() || `${cmd} exited with ${probe.status}`);
      return probe.stdout ?? '';
    },
    needsRepoTools,
  });

  for (const result of results) {
    if (result.ok) ok(`${result.name} ${result.detail}`);
  }

  const missing = unmet(results);
  if (missing.length === 0) return true;

  for (const requirement of missing) {
    fail(`${requirement.name}: ${requirement.detail}`);
    console.log(`  Fix: ${C}${requirement.fix}${X}`);
  }
  console.log(`\n${R}  Setup stopped — nothing has been changed.${X}\n`);
  return false;
}

/**
 * Record that a build COMPLETED for the revision now checked out. `engram
 * update` reads it to tell "nothing to do" apart from "the last attempt died
 * before it built anything".
 */
export function recordBuild(repoPath: string, stampPath: string): void {
  const rev = shortHead(repoPath, { quiet: true });
  if (!rev) {
    warn('Could not read the built revision from git — the next update will rebuild.');
    return;
  }
  try {
    fs.mkdirSync(path.dirname(stampPath), { recursive: true });
    fs.writeFileSync(stampPath, serializeBuildStamp(rev));
  } catch (err) {
    // Not fatal: the build itself succeeded. But the next update will rebuild
    // because it cannot prove that, so say why.
    warn(`Could not record the build revision: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Is the checkout built, and built from what is checked out right now? */
export function currentBuildStatus(repoPath: string, stampPath: string): ReturnType<typeof buildStatus> {
  return buildStatus({
    repoPath,
    stampPath,
    headRev: shortHead(repoPath, { quiet: true }),
    exists: fs.existsSync,
    readFile: (p: string) => fs.readFileSync(p, 'utf8'),
  });
}

// ─── MCP client registration ─────────────────────────────────────────────────

function mergeMcpEnv(existing: Record<string, unknown>, configured: Record<string, unknown>) {
  const env = { ...existing };
  delete env.ENGRAM_NAMESPACE;
  Object.assign(env, configured);
  // Only an explicit --no-code-map (0) overrides what the user already has.
  if ('ENGRAM_CODEMAP' in existing && configured.ENGRAM_CODEMAP !== '0') env.ENGRAM_CODEMAP = existing.ENGRAM_CODEMAP;
  return env;
}

function writeJsonMcpConfig(file: string, key: string, server: Record<string, unknown>): string | null {
  const changes: string[] = [];
  const backup = updateJsonConfig(file, (config) => {
    const servers = configObject(config[key], key);
    const current = configObject(servers.engram, `${key}.engram`);
    // An entry for a remote server: its address would win over our command, or break the client.
    const { type: _type, url: _url, serverUrl: _serverUrl, headers: _headers, ...local } = current;
    const existing = current.url === undefined && current.serverUrl === undefined ? current : local;
    const oldEnv = configObject(existing.env, `${key}.engram.env`);
    const env = mergeMcpEnv(oldEnv, configObject(server.env, 'MCP env'));
    for (const name of ['ENGRAM_DB_PATH', 'ENGRAM_NAMESPACE_MODE', 'ENGRAM_NAMESPACE']) {
      if (oldEnv[name] !== undefined && oldEnv[name] !== env[name]) {
        changes.push(`${name}: ${String(oldEnv[name])} -> ${String(env[name] ?? '(not set)')}`);
      }
    }
    return {
      ...config, [key]: { ...servers, engram: {
        ...existing, ...server, env,
      } },
    };
  });
  if (changes.length > 0) {
    warn(`The Engram entry in ${file} had other values. It now uses those from config.json:`);
    detail(changes);
    console.log('  To use other values: engram configure set <dbPath|namespaceMode|namespace> <value>, then engram update');
  }
  return backup;
}

/** Write each client's native entry, sharing the backup and no-op writer. */
function writeMcpClientConfig(target: Extract<McpClientTarget, { kind: 'file' }>, server: Record<string, unknown>): string | null {
  if (target.format === 'json') {
    return writeJsonMcpConfig(target.path, target.key, server);
  }
  const { command, args } = server;
  const env = configObject(server.env, 'MCP env');
  if (typeof command !== 'string' || !Array.isArray(args) || !args.every((arg: unknown) => typeof arg === 'string')
    || !Object.values(env).every((value) => typeof value === 'string')) {
    throw new Error('MCP command, args and environment must contain strings');
  }
  const entry = { command, args, env: { ...(env as Record<string, string>), ENGRAM_SOURCE: target.id } };
  if (target.format === 'opencode') {
    return updateJsonConfig(target.path, (current) => {
      const mcp = configObject(current.mcp, 'mcp');
      const existing = configObject(mcp.engram, 'mcp.engram');
      const environment = mergeMcpEnv(configObject(existing.environment, 'mcp.engram.environment'), entry.env);
      return { ...current, mcp: { ...mcp, engram: {
        enabled: true, ...existing, type: 'local', command: [entry.command, ...entry.args], environment,
      } } };
    });
  }
  const original = readConfigText(target.path);
  return writeConfigFile(target.path, upsertCodexMcp(original ?? '', entry), undefined, original);
}

/** The command line a client starts Engram with, for doctor: null without an entry, empty for a remote server. */
export function mcpClientCommand(target: Extract<McpClientTarget, { kind: 'file' }>): string[] | null {
  if (target.format === 'toml') return codexMcpCommand(fs.readFileSync(target.path, 'utf8'));
  const entry = configObject(readJson(target.path)[target.key], target.key).engram;
  if (!entry) return null;
  const { command, args } = configObject(entry, `${target.key}.engram`);
  // OpenCode keeps the command and its arguments in one list.
  return [command, args].flat().filter((part): part is string => typeof part === 'string');
}

/** The program or script of a command line that is not there, also behind node options or in a shell text. */
export function missingProgram([program = '', ...args]: string[]): string | undefined {
  const scripts = args.flatMap((arg) => path.isAbsolute(arg) ? [arg] : arg.match(/(?<=^|[\s"';&|(]|--[\w-]+=)(?:[A-Za-z]:\\|\/)[^\s"';&|)]+/g) ?? [])
    .filter((file) => /\.(?:[cm]?[jt]s|sh)$/.test(file));
  return [program, ...scripts].find((file) => path.isAbsolute(file) && !fs.existsSync(file));
}

export function writeGlobalRules(home: string, skipped: string[], source?: string): void {
  for (const file of globalRulesFiles(home, source)) {
    try {
      const original = readConfigText(file);
      reportBackup(writeConfigFile(file, withGlobalRules(original ?? ''), undefined, original));
      ok(`Global memory rules: ${file}`);
    } catch (err) {
      reportConfigRefusal(err, `Global memory rules in ${file}`, skipped);
    }
  }
}

export function claudePluginEnabled(settings: Record<string, unknown>): boolean {
  return configObject(settings.enabledPlugins, 'enabledPlugins')['engram@engram'] === true;
}

/** What an earlier setup left behind: next to the plugin it stores every session twice. */
export function warnPluginLeftovers(paths: Pick<ClaudePaths, 'settings' | 'userJson'>): boolean {
  const hooks = hasClaudeHooks(paths.settings);
  const entry = Boolean(configObject(readJson(paths.userJson).mcpServers, 'mcpServers').engram);
  if (!hooks && !entry) return false;
  warn(`An earlier \`engram setup\` is still active next to the plugin${hooks ? ', so sessions and memory files are stored twice' : ''}. Remove:`);
  detail([
    ...(hooks ? [`the hooks that run engram-*.sh in ${paths.settings}`] : []),
    ...(entry ? [`mcpServers.engram in ${paths.userJson}, or run: claude mcp remove engram -s user`] : []),
  ]);
  return true;
}

/** Both Claude setup paths must leave MCP and hooks to an enabled plugin. */
function shouldConfigureClaudeCode(paths: Pick<ClaudePaths, 'settings' | 'userJson'>, skipped: string[]): boolean {
  try {
    if (claudePluginEnabled(readJson(paths.settings))) {
      ok('Engram plugin is active — setup leaves Claude Code MCP and hooks to it.');
      warnPluginLeftovers(paths);
      return false;
    }
  } catch (err) {
    reportConfigRefusal(err, 'Claude Code plugin check', skipped);
    return false;
  }
  console.log('  Prefer the Claude Code plugin instead (do not use both):');
  console.log('  /plugin marketplace add ayvazyan10/engram');
  console.log('  /plugin install engram@engram');
  return true;
}

/**
 * Register the server where the named client actually reads it.
 *
 * This used to write ~/.mcp.json unconditionally and report "MCP configured".
 * Claude Code reads `.mcp.json` from the PROJECT directory and user-scope
 * servers from ~/.claude.json; Cursor and Windsurf have their own files. So the
 * one file setup wrote was the one file nothing loads — see mcpClients.ts.
 */
export function configureMcpClient(
  source: string,
  engramServer: Record<string, unknown>,
  home: string,
  skipped: string[],
): void {
  const target = resolveMcpClient(source, home);

  if (target.id === 'claude-code'
    && !shouldConfigureClaudeCode({
      settings: path.join(claudeConfigDir(home), 'settings.json'), userJson: claudeUserJson(home),
    }, skipped)) return;

  if (target.kind === 'manual') {
    warn(`No MCP config file is known for --source ${source} — nothing was registered.`);
    console.log(`  ${D}Engram can configure: ${supportedClientList()}${X}`);
    console.log(`  Add this to your client's MCP config yourself:`);
    detail(manualSnippet(engramServer).split('\n'));
    skipped.push(`MCP registration for "${source}" — add the snippet above to your client's config`);
    return;
  }

  try {
    reportBackup(writeMcpClientConfig(target, engramServer));
    ok(`${target.label} MCP registered: ${target.path}`);
    warn(target.activation);
  } catch (err) {
    reportConfigRefusal(err, `${target.label} MCP registration`, skipped);
  }
}

/**
 * Wire Engram into Claude Code as automatic memory: register the MCP server at
 * user scope (loads in every session with no manual approval — a project-scope
 * ~/.mcp.json entry does not) and, for a full local install, install the
 * automatic memory hooks. Best-effort: a malformed Claude config is reported and
 * left untouched rather than aborting setup — or being overwritten.
 */
export interface ClaudePaths {
  /** ~/.claude — its absence is how we detect Claude Code is not installed. */
  readonly dir: string;
  /** ~/.claude/settings.json — where hooks are registered. */
  readonly settings: string;
  /** ~/.claude.json — where USER-SCOPE MCP servers live. */
  readonly userJson: string;
}

/** The real locations, for cli.ts. Tests pass a temporary home instead. */
export const CLAUDE_PATHS: ClaudePaths = {
  dir: CLAUDE_DIR,
  settings: CLAUDE_SETTINGS,
  userJson: CLAUDE_JSON,
};

export function setupClaudeCode(
  config: EngramConfig,
  engramServer: Record<string, unknown> & { env?: Record<string, string> },
  withHooks: boolean,
  hooksDir: string,
  paths: ClaudePaths,
  skipped: string[],
  withMcp = true,
): void {
  if (!fs.existsSync(paths.dir)) {
    warn(`Claude Code not detected (${paths.dir} absent) — skipping auto-memory`);
    return;
  }
  if (!shouldConfigureClaudeCode(paths, skipped)) return;
  const mcpEnv = { ...(engramServer.env ?? mcpServerConfig(config, 'claude-code').env), ENGRAM_SOURCE: 'claude-code' };
  if (withMcp) {
    try {
      reportBackup(writeJsonMcpConfig(paths.userJson, 'mcpServers', { ...engramServer, env: mcpEnv }));
      ok(`MCP registered at user scope (${paths.userJson}) — loads in every session`);
    } catch (err) {
      reportConfigRefusal(err, 'Claude Code user-scope MCP', skipped);
      return;
    }
  }

  if (!withHooks) {
    warn('npx mode has no local server — skipping Claude Code hooks');
    warn('Restart Claude Code (or run /mcp) to activate.');
    return;
  }

  installClaudeHooks(config, hooksDir, paths, skipped, mcpEnv);
  warn('Restart Claude Code (or run /mcp) to activate.');
}

export function restHookDependencyIssue(): string | undefined {
  // The hooks read files with --rawfile, which jq has since 1.6.
  const file = fileURLToPath(new URL('../package.json', import.meta.url));
  const missing = [['jq 1.6 or newer', 'jq', '-n', '--rawfile', 'file', file, '1'], ['curl', 'curl', '--version']]
    .filter(([, cmd, ...args]) => spawnSync(cmd!, args, { stdio: 'ignore', timeout: 2000 }).status !== 0).map(([name]) => name);
  return missing.length ? `Install ${missing.join(' and ')} to enable prompt recall, memory mirroring and session-end capture.` : undefined;
}

/** Shared by local setup and updates of an existing hook installation. */
export function installClaudeHooks(
  config: EngramConfig, hooksDir: string, paths: ClaudePaths, skipped: string[],
  mcpEnv: Readonly<Record<string, string>> = mcpServerConfig(config, 'claude-code').env,
): void {
  try {
    const apiBase = serverUrl(config.host, config.port);
    const templateDir = path.join(config.repoPath, 'packages', 'cli', 'templates');
    const installed = CLAUDE_HOOKS.map((h) => ({
      ...h,
      command: installHookScript(templateDir, hooksDir, h.file, apiBase,
        config.repoPath, config.dbPath, mcpEnv),
    }));
    reportBackup(updateJsonConfig(paths.settings, (current) => installed.reduce(
      (next, h) => registerHook(next, h.event, h.command, h.timeout, h.matcher), current)));
    ok('Recall, session-start, session-end, memory-mirror and code-hint hooks installed (~/.engram/hooks/)');
    const issue = restHookDependencyIssue();
    if (issue) { warn(issue); skipped.push(issue); }
  } catch (err) {
    reportConfigRefusal(err, 'Claude Code hooks', skipped);
  }
}

/** Refresh existing Claude MCP registrations and previously installed hooks. */
export function refreshClaudeHooks(
  config: EngramConfig, hooksDir: string, paths: ClaudePaths, skipped: string[], globalRules = true,
): void {
  try {
    const withHooks = hasClaudeHooks(paths.settings);
    const servers = configObject(readJson(paths.userJson).mcpServers, 'mcpServers');
    if (!withHooks && !servers.engram) return;
    if (!shouldConfigureClaudeCode(paths, skipped)) return;
    const server = mcpServerConfig(config, 'claude-code', false, globalRules);
    if (servers.engram) {
      reportBackup(writeJsonMcpConfig(paths.userJson, 'mcpServers', server));
      ok(`Claude Code MCP refreshed (${paths.userJson})`);
    }
    if (withHooks) installClaudeHooks(config, hooksDir, paths, skipped, server.env);
  } catch (err) {
    reportConfigRefusal(err, 'Claude Code MCP refresh', skipped);
  }
}
