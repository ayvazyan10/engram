/**
 * The steps `engram setup` and `engram update` actually perform, against a
 * temporary HOME.
 *
 * Two of them were reported as done when they were not: the MCP registration
 * (written to ~/.mcp.json, which no client reads) and the build (reported "up
 * to date" from git state alone). Both are exercised here end to end — the file
 * a client would load has to come out with the server in it, and a checkout
 * that was never built has to be reported as not built.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  shortHead,
  checkPrerequisites,
  recordBuild,
  currentBuildStatus,
  configureMcpClient,
  setupClaudeCode,
  refreshClaudeHooks,
  CLAUDE_PATHS,
} from '../setupSteps.ts';
import { buildArtifactPaths, parseBuildStamp } from '../buildState.js';
import { defaultConfig } from '../engramConfig.js';
import { globalRulesFiles, mcpServerConfig, resolveMcpClient, upsertCodexMcp } from '../mcpClients.ts';

let printed: string[] = [];
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  printed = [];
  logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    printed.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  logSpy.mockRestore();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `engram-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

const output = (): string => printed.join('\n');

/** A git repository with one commit, so shortHead has something to answer. */
function gitRepo(): string {
  const dir = tempDir('repo');
  const run = (...args: string[]): void => {
    const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  };
  run('init', '-q');
  run('config', 'user.email', 'test@example.com');
  run('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'README.md'), 'engram');
  run('add', '.');
  run('commit', '-qm', 'initial');
  return dir;
}

describe('shortHead', () => {
  it('reads the revision of a real checkout', () => {
    const head = shortHead(gitRepo());
    expect(head).toMatch(/^[0-9a-f]{7,}$/);
  });

  it('answers null — quietly, when asked — for a directory that is not a repository', () => {
    expect(shortHead(tempDir('norepo'), { quiet: true })).toBeNull();
    expect(output()).toBe('');
  });
});

describe('checkPrerequisites', () => {
  it('passes on the Node running these tests and says which version it found', () => {
    expect(checkPrerequisites(false)).toBe(true);
    expect(output()).toContain(process.versions.node);
  });

  it('checks git and pnpm too when the repository will be cloned and built', () => {
    // This workspace is built with both, so they are present here; what matters
    // is that they are checked at all — setup used to find out much later.
    checkPrerequisites(true);
    expect(output()).toMatch(/git/);
    expect(output()).toMatch(/pnpm/);
  });
});

describe('recordBuild / currentBuildStatus', () => {
  it('reports a checkout with no build as not built, naming what is missing', () => {
    const repo = gitRepo();
    const stamp = path.join(tempDir('home'), 'build.json');

    const status = currentBuildStatus(repo, stamp);
    expect(status.current).toBe(false);
    expect(status.reasons.join('\n')).toContain('apps/server/dist/index.js');
  });

  it('reports a completed build as current, and an interrupted one as not', () => {
    const repo = gitRepo();
    const stamp = path.join(tempDir('home'), 'build.json');
    for (const artifact of buildArtifactPaths(repo)) {
      fs.mkdirSync(path.dirname(artifact.path), { recursive: true });
      fs.writeFileSync(artifact.path, '// built');
    }

    // Artifacts alone are not enough: this is the state left behind by an
    // update that moved the checkout and then died in `pnpm install`.
    expect(currentBuildStatus(repo, stamp).current).toBe(false);
    expect(currentBuildStatus(repo, stamp).reasons.join('\n')).toMatch(/no completed build/i);

    recordBuild(repo, stamp);
    expect(parseBuildStamp(fs.readFileSync(stamp, 'utf8'))?.rev).toBe(shortHead(repo));
    expect(currentBuildStatus(repo, stamp).current).toBe(true);
  });

  it('is not current again once the checkout moves past the recorded build', () => {
    const repo = gitRepo();
    const stamp = path.join(tempDir('home'), 'build.json');
    for (const artifact of buildArtifactPaths(repo)) {
      fs.mkdirSync(path.dirname(artifact.path), { recursive: true });
      fs.writeFileSync(artifact.path, '// built');
    }
    recordBuild(repo, stamp);

    fs.writeFileSync(path.join(repo, 'README.md'), 'moved on');
    spawnSync('git', ['commit', '-aqm', 'second'], { cwd: repo, encoding: 'utf8' });

    const status = currentBuildStatus(repo, stamp);
    expect(status.current).toBe(false);
    expect(status.reasons.join('\n')).toMatch(/last completed build was/);
  });
});

describe('configureMcpClient', () => {
  const server = { command: 'node', args: ['/repo/packages/mcp/dist/server.js'], env: {} };

  it.each(['cursor', 'opencode'])('keeps the existing %s code map preference on setup', (source) => {
    const home = tempDir('home');
    const target = resolveMcpClient(source, home);
    if (target.kind !== 'file') throw new Error(source);
    const key = source === 'opencode' ? 'environment' : 'env';
    fs.mkdirSync(path.dirname(target.path), { recursive: true });
    fs.writeFileSync(target.path, JSON.stringify({
      [target.key]: { engram: { enabled: false, timeout: 8123, [key]: { ENGRAM_CODEMAP: '0' } } },
    }));
    const skipped: string[] = [];
    configureMcpClient(source, { ...server, env: { ENGRAM_CODEMAP: '1' } }, home, skipped);
    expect(skipped).toEqual([]);
    expect(JSON.parse(fs.readFileSync(target.path, 'utf8'))[target.key].engram)
      .toMatchObject({ enabled: false, timeout: 8123, [key]: { ENGRAM_CODEMAP: '0' } });
    fs.writeFileSync(target.path, JSON.stringify({ [target.key]: { engram: { [key]: { ENGRAM_CODEMAP: '1' } } } }));
    configureMcpClient(source, { ...server, env: { ENGRAM_CODEMAP: '0' } }, home, skipped);
    expect(JSON.parse(fs.readFileSync(target.path, 'utf8'))[target.key].engram[key].ENGRAM_CODEMAP).toBe('0');
  });

  it.each(['env = { ENGRAM_CODEMAP = "0" }', 'env.ENGRAM_CODEMAP = "0"',
    '[mcp_servers.engram.env]\nENGRAM_CODEMAP = "0"'])('keeps the Codex preference in %s', (env) => {
    const original = '[mcp_servers.engram]\n' + env + '\n';
    const setup = upsertCodexMcp(original, { ...server, env: { ENGRAM_CODEMAP: '1' } });
    expect(setup.match(/ENGRAM_CODEMAP/g)).toHaveLength(1);
    expect(setup).toMatch(/ENGRAM_CODEMAP"? = "0"/);
    expect(upsertCodexMcp(setup, server)).toBe(setup);
    const off = upsertCodexMcp(original.replace('"0"', '"1"'), { ...server, env: { ENGRAM_CODEMAP: '0' } });
    expect(off.match(/ENGRAM_CODEMAP"? = "\d"/g)).toEqual([expect.stringContaining('"0"')]);
    expect(upsertCodexMcp('', server)).not.toContain('ENGRAM_CODEMAP');
  });

  it.each([
    ['cursor', { url: 'http://host:4901/mcp', headers: { 'X-API-Key': 'k' }, disabled: false }],
    ['claude-code', { type: 'http', url: 'http://host:4901/mcp', disabled: false }],
    ['windsurf', { serverUrl: 'http://host:4901/mcp', disabled: false }],
  ])('turns a remote %s entry into a local one', (source, remote) => {
    const home = tempDir('home');
    const target = resolveMcpClient(source, home);
    if (target.kind !== 'file') throw new Error(source);
    fs.mkdirSync(path.dirname(target.path), { recursive: true });
    fs.writeFileSync(target.path, JSON.stringify({ mcpServers: { engram: remote } }));
    configureMcpClient(source, server, home, []);
    expect(JSON.parse(fs.readFileSync(target.path, 'utf8')).mcpServers.engram).toEqual({ ...server, disabled: false });
  });

  it('keeps the type of a local entry, so a second setup changes nothing', () => {
    const home = tempDir('home');
    const file = path.join(home, '.claude.json');
    const before = JSON.stringify({ mcpServers: { engram: { type: 'stdio', ...server } } });
    fs.writeFileSync(file, before);
    configureMcpClient('claude-code', server, home, []);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('refuses a Codex table that points to a remote server', () => {
    const table = '[mcp_servers.engram]\nurl = "http://host:4901/mcp"\n';
    expect(() => upsertCodexMcp(table, server)).toThrow(/remote server/);
    expect(upsertCodexMcp('[mcp_servers.other]\nurl = "http://host/mcp"\n', server)).toContain('command = "node"');
  });

  it('writes to CLAUDE_CONFIG_DIR when Claude Code uses it', () => {
    const home = tempDir('home');
    const account = path.join(home, 'work-account');
    vi.stubEnv('CLAUDE_CONFIG_DIR', account);
    try {
      expect(globalRulesFiles(home, 'claude-code')).toEqual([path.join(account, 'CLAUDE.md')]);
      configureMcpClient('claude-code', server, home, []);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(JSON.parse(fs.readFileSync(path.join(account, '.claude.json'), 'utf8')).mcpServers.engram).toEqual(server);
    expect(fs.existsSync(path.join(home, '.claude.json'))).toBe(false);
  });

  it('writes the file the named client actually loads', () => {
    const home = tempDir('home');
    const skipped: string[] = [];

    configureMcpClient('cursor', server, home, skipped);

    const written = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
    expect(written.mcpServers.engram).toEqual(server);
    expect(skipped).toEqual([]);
    expect(output()).toContain(path.join(home, '.cursor', 'mcp.json'));
    expect(output()).not.toContain('/plugin');
  });

  it('registers Claude Code at user scope, not in a project-scope file', () => {
    const home = tempDir('home');
    configureMcpClient('claude-code', server, home, []);

    expect(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers.engram).toEqual(server);
    // ~/.mcp.json is the file setup used to write and nothing reads.
    expect(fs.existsSync(path.join(home, '.mcp.json'))).toBe(false);
    expect(output()).toContain('Prefer the Claude Code plugin instead (do not use both):');
    expect(output()).toContain('/plugin marketplace add ayvazyan10/engram');
    expect(output()).toContain('/plugin install engram@engram');
  });

  it.each(['claude-code', 'claude', 'claudecode'])('leaves %s MCP to an enabled plugin', (source) => {
    const home = tempDir('home');
    const settings = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings));
    const before = JSON.stringify({ enabledPlugins: { 'engram@engram': true } });
    fs.writeFileSync(settings, before);
    const skipped: string[] = [];

    configureMcpClient(source, server, home, skipped);

    expect(fs.existsSync(path.join(home, '.claude.json'))).toBe(false);
    expect(fs.readFileSync(settings, 'utf8')).toBe(before);
    expect(skipped).toEqual([]);
    expect(output()).toContain('Engram plugin is active — setup leaves Claude Code MCP and hooks to it.');
    expect(output()).not.toContain('/plugin install');
  });

  it('reports malformed Claude settings before registering MCP', () => {
    const home = tempDir('home');
    const settings = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, '{ broken');
    const skipped: string[] = [];

    configureMcpClient('claude-code', server, home, skipped);

    expect(fs.existsSync(path.join(home, '.claude.json'))).toBe(false);
    expect(fs.readFileSync(settings, 'utf8')).toBe('{ broken');
    expect(skipped).toHaveLength(1);
    expect(output()).toContain('Claude Code plugin check skipped');
  });

  it('keeps other servers already registered with that client', () => {
    const home = tempDir('home');
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { other: { command: 'other-server' } } }),
    );

    configureMcpClient('cursor', server, home, []);

    const written = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
    expect(written.mcpServers.other).toEqual({ command: 'other-server' });
    expect(written.mcpServers.engram).toEqual(server);
  });

  it('writes nothing at all for a client it does not know, and records it as skipped', () => {
    const home = tempDir('home');
    const skipped: string[] = [];

    configureMcpClient('mcp-client', server, home, skipped);

    expect(fs.readdirSync(home)).toEqual([]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toContain('mcp-client');
    // It has to hand back something the user can act on instead.
    expect(output()).toContain('"mcpServers"');
  });

  it('refuses to overwrite a config file it cannot parse', () => {
    const home = tempDir('home');
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(home, '.cursor', 'mcp.json'), '{ this is not json');
    const skipped: string[] = [];

    configureMcpClient('cursor', server, home, skipped);

    expect(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).toBe('{ this is not json');
    expect(skipped).toHaveLength(1);
  });
});

describe('setupClaudeCode', () => {
  /** A repo layout with the real hook templates, as setup would have cloned. */
  function repoWithTemplates(): string {
    const repo = tempDir('repo-templates');
    const templates = path.join(repo, 'packages', 'cli', 'templates');
    fs.mkdirSync(templates, { recursive: true });
    const source = path.join(__dirname, '..', '..', 'templates');
    for (const file of fs.readdirSync(source)) {
      fs.copyFileSync(path.join(source, file), path.join(templates, file));
    }
    return repo;
  }

  function claudePathsIn(home: string): { dir: string; settings: string; userJson: string } {
    return {
      dir: path.join(home, '.claude'),
      settings: path.join(home, '.claude', 'settings.json'),
      userJson: path.join(home, '.claude.json'),
    };
  }

  it('does nothing when Claude Code is not installed', () => {
    const home = tempDir('home');
    const skipped: string[] = [];

    setupClaudeCode(defaultConfig(home), {}, true, path.join(home, 'hooks'), claudePathsIn(home), skipped);

    expect(fs.existsSync(path.join(home, '.claude.json'))).toBe(false);
    expect(skipped).toEqual([]);
    expect(output()).toMatch(/not detected/i);
  });

  it.each([undefined, false, 'true'])('registers MCP and all hooks when plugin enabled is %s', (enabled) => {
    const home = tempDir('home');
    const paths = claudePathsIn(home);
    fs.mkdirSync(paths.dir, { recursive: true });
    if (enabled !== undefined) {
      fs.writeFileSync(paths.settings, JSON.stringify({ enabledPlugins: { 'engram@engram': enabled } }));
    }
    const hooksDir = path.join(home, '.engram', 'hooks');
    const config = { ...defaultConfig(path.join(home, '.engram')), repoPath: repoWithTemplates(), port: 4901 };
    const server = { command: 'node', args: ['/repo/packages/mcp/dist/server.js'] };

    setupClaudeCode(config, server, true, hooksDir, paths, []);

    expect(JSON.parse(fs.readFileSync(paths.userJson, 'utf8')).mcpServers.engram).toEqual({
      ...server,
      env: {
        ENGRAM_DB_PATH: config.dbPath,
        ENGRAM_SOURCE: 'claude-code',
        ENGRAM_NAMESPACE_MODE: config.namespaceMode,
      },
    });
    expect(output().match(/\/plugin install engram@engram/g)).toHaveLength(1);

    const settings = JSON.parse(fs.readFileSync(paths.settings, 'utf8'));
    const commands = Object.values(settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>)
      .flatMap((entries) => entries.flatMap((e) => e.hooks.map((h) => h.command)));
    expect(commands).toHaveLength(5);
    expect(settings.hooks.PostToolUse[1]).toMatchObject({ matcher: 'Bash|Grep', hooks: [{
      timeout: 5, command: expect.stringContaining('engram-code-hint.sh'),
    }] });
    expect(settings.hooks.PostToolUse[0].matcher).toBe('Write|Edit|MultiEdit');
    for (const command of commands) {
      // The registered command is shell-quoted so a home directory with spaces works.
      const script = command.replace(/^(['"])(.*)\1$/, '$2');
      expect(fs.existsSync(script)).toBe(true);
      // The API base placeholder has to be substituted, or the hook posts nowhere.
      expect(fs.readFileSync(script, 'utf8')).not.toContain('__API_BASE__');
      expect(fs.readFileSync(script, 'utf8')).toContain(script.endsWith('engram-session-start.sh')
        ? config.repoPath : 'http://127.0.0.1:4901');
    }
  });

  it.each([undefined, '0', '1'])('refresh leaves ENGRAM_CODEMAP=%s alone', (value) => {
    const home = tempDir('home');
    const paths = claudePathsIn(home);
    const env = { ENGRAM_CODEMAP: value };
    fs.writeFileSync(paths.userJson, JSON.stringify({ mcpServers: { engram: { env } } }));
    const skipped: string[] = [];
    refreshClaudeHooks(defaultConfig(home), path.join(home, 'hooks'), paths, skipped);
    expect(skipped).toEqual([]);
    const refreshed = JSON.parse(fs.readFileSync(paths.userJson, 'utf8')).mcpServers.engram.env;
    expect(refreshed.ENGRAM_SOURCE).toBe('claude-code');
    expect(refreshed.ENGRAM_CODEMAP).toBe(value);
  });

  it('names the values an update replaces in a hand-written entry', () => {
    const home = tempDir('home');
    const paths = claudePathsIn(home);
    fs.writeFileSync(paths.userJson, JSON.stringify({ mcpServers: { engram: { env: {
      ENGRAM_DB_PATH: '/data/own.db', ENGRAM_NAMESPACE_MODE: 'isolated', ENGRAM_NAMESPACE: 'client-a',
    } } } }));
    const config = defaultConfig(home);
    refreshClaudeHooks(config, path.join(home, 'hooks'), paths, []);
    expect(output()).toContain(`ENGRAM_DB_PATH: /data/own.db -> ${config.dbPath}`);
    expect(output()).toContain('ENGRAM_NAMESPACE_MODE: isolated -> project');
    expect(output()).toContain('ENGRAM_NAMESPACE: client-a -> (not set)');

    printed = [];
    refreshClaudeHooks(config, path.join(home, 'hooks'), paths, []);
    expect(output()).not.toContain('had other values');
  });

  it.each([true, false])('update refreshes hooks only when registered: %s', (registered) => {
    const home = tempDir('home');
    const paths = claudePathsIn(home);
    fs.mkdirSync(paths.dir);
    const settings = { hooks: {
      UserPromptSubmit: [{ hooks: [{ command: registered ? "'/legacy/engram-recall.sh'" : '/other/hook.sh' }] }],
      ...(registered ? {
        SessionStart: [{ hooks: [{ command: "'/legacy/engram-session-start.sh'" }] }],
        SessionEnd: [{ hooks: [{ command: "'/legacy/engram-session-end.sh'" }] }],
      } : {}),
    } };
    fs.writeFileSync(paths.settings, JSON.stringify(settings));
    const config = { ...defaultConfig(home), repoPath: repoWithTemplates() };
    const hooksDir = path.join(home, 'hooks');
    const skipped: string[] = [];
    refreshClaudeHooks(config, hooksDir, paths, skipped);
    expect(skipped).toEqual([]);
    if (registered) {
      expect(fs.readFileSync(path.join(hooksDir, 'engram-session-start.sh'), 'utf8')).toContain(config.repoPath);
      const updated = JSON.parse(fs.readFileSync(paths.settings, 'utf8'));
      expect(updated.hooks.SessionStart[0].hooks[0].timeout).toBe(10);
      expect(updated.hooks.PostToolUse).toEqual([{ matcher: 'Write|Edit|MultiEdit', hooks: [{
        type: 'command', timeout: 15, command: expect.stringContaining('engram-memory-mirror.sh'),
      }] }, { matcher: 'Bash|Grep', hooks: [{
        type: 'command', timeout: 5, command: expect.stringContaining('engram-code-hint.sh'),
      }] }]);
      expect(updated.hooks.UserPromptSubmit).toHaveLength(1);
      expect(updated.hooks.UserPromptSubmit[0].hooks[0].command).toContain(hooksDir);
      fs.writeFileSync(path.join(hooksDir, 'engram-recall.sh'), 'old template');
      refreshClaudeHooks(config, hooksDir, paths, skipped);
      expect(fs.readFileSync(path.join(hooksDir, 'engram-recall.sh'), 'utf8')).not.toBe('old template');
    } else {
      expect(fs.existsSync(hooksDir)).toBe(false);
      expect(JSON.parse(fs.readFileSync(paths.settings, 'utf8'))).toEqual(settings);
    }
    expect(fs.existsSync(paths.userJson)).toBe(false);
  });

  it.each([true, false])('leaves MCP and hooks untouched for an enabled plugin (withHooks=%s)', (withHooks) => {
    const home = tempDir('home');
    const paths = claudePathsIn(home);
    fs.mkdirSync(paths.dir);
    const settings = JSON.stringify({ enabledPlugins: { 'engram@engram': true }, permissions: { allow: [] } });
    const userJson = JSON.stringify({ mcpServers: { other: { command: 'other' } }, userID: 'keep' });
    fs.writeFileSync(paths.settings, settings);
    fs.writeFileSync(paths.userJson, userJson);
    const hooksDir = path.join(home, '.engram', 'hooks');
    const skipped: string[] = [];

    setupClaudeCode(defaultConfig(home), { command: 'node' }, withHooks, hooksDir, paths, skipped);

    expect(fs.readFileSync(paths.userJson, 'utf8')).toBe(userJson);
    expect(JSON.parse(fs.readFileSync(paths.userJson, 'utf8')).mcpServers.engram).toBeUndefined();
    expect(fs.readFileSync(paths.settings, 'utf8')).toBe(settings);
    expect(fs.existsSync(hooksDir)).toBe(false);
    expect(skipped).toEqual([]);
    expect(output()).toContain('Engram plugin is active — setup leaves Claude Code MCP and hooks to it.');
    expect(output()).not.toContain('/plugin install');
  });

  it('names what an earlier setup left next to the plugin', () => {
    const home = tempDir('home');
    const paths = claudePathsIn(home);
    fs.mkdirSync(paths.dir);
    fs.writeFileSync(paths.settings, JSON.stringify({ enabledPlugins: { 'engram@engram': true },
      hooks: { SessionEnd: [{ hooks: [{ command: "'/x/engram-session-end.sh'" }] }] } }));
    fs.writeFileSync(paths.userJson, JSON.stringify({ mcpServers: { engram: { command: 'node' } } }));

    refreshClaudeHooks(defaultConfig(home), path.join(home, 'hooks'), paths, []);

    expect(output()).toContain('stored twice');
    expect(output()).toContain(`engram-*.sh in ${paths.settings}`);
    expect(output()).toContain(`mcpServers.engram in ${paths.userJson}`);
  });

  it('reports malformed settings without writing MCP or hooks', () => {
    const home = tempDir('home');
    const paths = claudePathsIn(home);
    fs.mkdirSync(paths.dir);
    fs.writeFileSync(paths.settings, '{ broken');
    const hooksDir = path.join(home, 'hooks');
    const skipped: string[] = [];

    setupClaudeCode(defaultConfig(home), {}, true, hooksDir, paths, skipped);

    expect(fs.readFileSync(paths.settings, 'utf8')).toBe('{ broken');
    expect(fs.existsSync(paths.userJson)).toBe(false);
    expect(fs.existsSync(hooksDir)).toBe(false);
    expect(skipped).toHaveLength(1);
    expect(output()).toContain('Claude Code plugin check skipped');
  });

  it.each([true, false])('registers the npx server with global rules enabled=%s and skips hooks', (globalRules) => {
    const home = tempDir('home');
    const paths = claudePathsIn(home);
    fs.mkdirSync(paths.dir, { recursive: true });

    const config = defaultConfig(home);
    const server = mcpServerConfig(config, 'codex', true, globalRules);
    setupClaudeCode(config, server, false, path.join(home, 'hooks'), paths, []);

    expect(JSON.parse(fs.readFileSync(paths.userJson, 'utf8')).mcpServers.engram).toEqual({
      command: 'npx',
      args: ['-y', '@engram-ai-memory/mcp@latest'],
      env: {
        ENGRAM_DB_PATH: path.join(home, 'engram.db'),
        ENGRAM_SOURCE: 'claude-code',
        ENGRAM_NAMESPACE_MODE: 'project',
        ...(!globalRules ? { ENGRAM_GLOBAL_RULES: '0' } : {}),
      },
    });
    expect(fs.existsSync(paths.settings)).toBe(false);
    expect(output()).toMatch(/npx mode has no local server/);
  });

  it('reports — and does not overwrite — a ~/.claude.json it cannot parse', () => {
    const home = tempDir('home');
    const paths = claudePathsIn(home);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.userJson, '{ "oauthAccount": ');
    const skipped: string[] = [];

    setupClaudeCode(defaultConfig(home), {}, true, path.join(home, 'hooks'), paths, skipped);

    expect(fs.readFileSync(paths.userJson, 'utf8')).toBe('{ "oauthAccount": ');
    expect(skipped).toHaveLength(1);
  });

  it('reports missing hook templates instead of registering hooks that are not there', () => {
    const home = tempDir('home');
    const paths = claudePathsIn(home);
    fs.mkdirSync(paths.dir, { recursive: true });
    const skipped: string[] = [];

    // repoPath points at a directory with no templates/ — a broken checkout.
    setupClaudeCode(
      { ...defaultConfig(home), repoPath: tempDir('empty-repo') },
      {}, true, path.join(home, 'hooks'), paths, skipped,
    );

    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatch(/hooks/i);
    expect(fs.existsSync(paths.settings)).toBe(false);
  });
});

describe('CLAUDE_PATHS', () => {
  it('points at the files Claude Code really reads', () => {
    expect(CLAUDE_PATHS.userJson).toBe(path.join(os.homedir(), '.claude.json'));
    expect(CLAUDE_PATHS.settings).toBe(path.join(os.homedir(), '.claude', 'settings.json'));
  });
});

describe('setup command', () => {
  it.each([
    ['claude-code', [], true, false, 1],
    ['claude', [], true, false, 1],
    ['claude-code', ['--no-claude-hooks'], true, false, 1],
    ['claude-code', [], false, false, 1],
    ['mcp-client', [], true, false, 1],
    ['cursor', ['--no-claude-hooks', '--no-global-rules'], true, false, 0],
    ['cursor', ['--no-code-map'], true, false, 1],
    ['codex', ['--no-claude-hooks'], true, false, 0],
    ['codex', ['--no-claude-hooks', '--no-code-map'], true, false, 0],
    ['opencode', ['--no-claude-hooks'], true, false, 0],
    ['claude-code', [], true, true, 0],
  ] as const)('prints plugin advice once only for Claude: %s %j, detected=%s, plugin=%s',
    (source, flags, detected, enabled, adviceCount) => {
      const home = tempDir('home');
      const claudeDir = path.join(home, '.claude');
      if (detected) fs.mkdirSync(claudeDir);
      if (enabled) fs.writeFileSync(path.join(claudeDir, 'settings.json'),
        JSON.stringify({ enabledPlugins: { 'engram@engram': true } }));

      // File-backed output also works in sandboxes that restrict child pipes.
      const logPath = path.join(home, 'setup.log');
      const logFd = fs.openSync(logPath, 'w');
      let result;
      try {
        result = spawnSync(process.execPath, [
          '--import', 'tsx', path.join(__dirname, '..', 'cli.ts'),
          'setup', '--npx', '--source', source, ...flags,
        ], {
          env: { ...process.env, HOME: home, USERPROFILE: home, ENGRAM_HOME: path.join(home, '.engram'),
            CODEX_HOME: path.join(home, '.codex') },
          stdio: ['ignore', logFd, logFd],
          timeout: 20000,
        });
      } finally {
        fs.closeSync(logFd);
      }
      const stdout = fs.readFileSync(logPath, 'utf8');

      expect(result.error).toBeUndefined();
      expect(result.status, stdout).toBe(0);
      expect(stdout.match(/\/plugin install engram@engram/g) ?? []).toHaveLength(adviceCount);
      // A second write would create a backup of the freshly registered MCP config.
      expect(fs.readdirSync(home).filter((file) => file.endsWith('.bak'))).toEqual([]);
      expect(stdout).toContain('Engram installed');
      const codeMap = flags.some(flag => flag === '--no-code-map') ? '0' : '1';
      const target = resolveMcpClient(source, home);
      if (target.kind === 'file' && !enabled) {
        const config = fs.readFileSync(target.path, 'utf8');
        if (target.format === 'toml') expect(config).toContain(`"ENGRAM_CODEMAP" = "${codeMap}"`);
        else {
          const entry = JSON.parse(config)[target.key].engram;
          expect((entry.env ?? entry.environment).ENGRAM_CODEMAP).toBe(codeMap);
        }
      }
      if (detected && !enabled && !flags.some(flag => flag === '--no-claude-hooks')) {
        const config = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
        expect(config.mcpServers.engram.env.ENGRAM_CODEMAP).toBe(codeMap);
      }
      const rules = path.join(claudeDir, 'CLAUDE.md');
      if (flags.some(flag => flag === '--no-global-rules')) expect(fs.existsSync(rules)).toBe(false);
      else {
        const text = fs.readFileSync(rules, 'utf8');
        expect(text).toContain('<!-- engram:start -->');
        expect(text).toContain('- When Engram says this repository has a code map, ask code_map (who_calls, impact) before you change a function, type or export.');
      }
      if (enabled) {
        expect(fs.existsSync(path.join(home, '.claude.json'))).toBe(false);
        expect(stdout.match(/Engram plugin is active/g)).toHaveLength(1);
      }
    });
});
