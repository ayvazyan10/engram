/**
 * `engram start`, `stop`, `update`, `doctor` and `configure` against a stand-in checkout: a small git
 * repository with a fake server script, and pnpm and npm as stubs on PATH.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import net from 'net';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';

const CLI = path.join(__dirname, '..', 'cli.ts');
const TSX = path.join(__dirname, '..', '..', 'node_modules', '.bin', 'tsx');

let home: string;
let repo: string;
let bin: string;
let port: number;
let started: number[];

const FAKE_SERVER = `
const key = process.env.ENGRAM_API_KEY;
require('node:fs').appendFileSync(process.env.PIDS, process.pid + '\\n');
setTimeout(() => require('node:http').createServer((req, res) => {
  const refused = req.url !== '/api/health' && key && req.headers.authorization !== 'Bearer ' + key;
  res.writeHead(refused ? 401 : 200).end(req.url === '/api/sync/status' && process.env.SYNC_STATUS || '{"byType":{}}');
}).listen(Number(process.env.PORT), process.env.HOST), Number(process.env.START_DELAY ?? 0));
`;

function engram(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, [CLI, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, ENGRAM_HOME: path.join(home, '.engram'), ENGRAM_API_KEY: '',
        ENGRAM_GLOBAL_RULES: '0', PATH: `${bin}:${process.env.PATH}`, PIDS: path.join(home, 'pids'), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (args.includes('--foreground')) started.push(child.pid!);
    let output = '';
    child.stdout.on('data', (chunk) => { output += String(chunk); });
    child.stderr.on('data', (chunk) => { output += String(chunk); });
    child.on('error', reject);
    child.on('exit', (status) => resolve({ status, output }));
  });
}

function configure(values: Record<string, unknown>): void {
  const file = path.join(home, '.engram', 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...values }));
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port: free } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return free;
}

const syncUrl = 'postgres://u@127.0.0.1:1/engram?sslmode=disable';

const serverPid = (): number => Number(fs.readFileSync(path.join(home, '.engram', 'server.pid'), 'utf8'));
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

beforeEach(async () => {
  started = [];
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engram-server-')));
  repo = path.join(home, 'repo');
  bin = path.join(home, 'bin');
  for (const dir of ['packages/core', 'packages/cli', 'packages/mcp', 'apps/server', 'apps/web']) {
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
    fs.writeFileSync(path.join(repo, dir, 'package.json'), JSON.stringify({ name: `@engram-ai-memory/${path.basename(dir)}` }));
  }
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"engram"}');
  fs.writeFileSync(path.join(repo, 'pnpm-workspace.yaml'), '');
  fs.mkdirSync(path.join(repo, 'apps/server/dist'));
  fs.writeFileSync(path.join(repo, 'apps/server/dist/index.js'), FAKE_SERVER);
  const git = (...args: string[]): void => {
    const result = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'one');
  git('init', '-q', '--bare', path.join(home, 'remote.git'));
  git('remote', 'add', 'origin', path.join(home, 'remote.git'));
  git('push', '-q', '-u', 'origin', 'HEAD');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'pnpm'), `#!/bin/bash\necho "$1 NODE_ENV=$NODE_ENV" >> "${home}/pnpm.log"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  port = await freePort();
  fs.mkdirSync(path.join(home, '.engram'));
  fs.writeFileSync(path.join(home, '.engram', 'config.json'), JSON.stringify({ host: '127.0.0.1', port, repoPath: repo }));
});

afterEach(() => {
  const servers = fs.existsSync(path.join(home, 'pids'))
    ? fs.readFileSync(path.join(home, 'pids'), 'utf8').trim().split('\n').map(Number) : [];
  for (const pid of [...servers, ...started]) if (alive(pid)) process.kill(pid, 'SIGKILL');
  fs.rmSync(home, { recursive: true, force: true });
});

describe('update', () => {
  it('leaves a protected server running when this shell lacks its API key', async () => {
    expect((await engram(['start'], { ENGRAM_API_KEY: 'secret' })).status).toBe(0);
    const before = serverPid();

    const result = await engram(['update']);

    expect(result.status).toBe(1);
    expect(result.output).toContain('needs an API key');
    expect(serverPid()).toBe(before);
    expect((await fetch(`http://127.0.0.1:${port}/api/decay/policy`)).status).toBe(401);
  });

  it('restarts a protected server with the key of this shell', async () => {
    expect((await engram(['start'], { ENGRAM_API_KEY: 'secret' })).status).toBe(0);
    const before = serverPid();

    const result = await engram(['update'], { ENGRAM_API_KEY: 'secret' });

    expect(result.status, result.output).toBe(0);
    expect(serverPid()).not.toBe(before);
    expect((await fetch(`http://127.0.0.1:${port}/api/decay/policy`)).status).toBe(401);
  });

  it.runIf(process.platform === 'linux')('looks at the running server, not at the configured port, before replacing a protected one', async () => {
    expect((await engram(['start'], { ENGRAM_API_KEY: 'secret' })).status).toBe(0);
    const before = serverPid();
    const next = await freePort();
    configure({ port: next });

    const result = await engram(['update']);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('needs an API key');
    expect(serverPid()).toBe(before);
    expect((await fetch(`http://127.0.0.1:${port}/api/decay/policy`)).status).toBe(401);

    // With the key it moves to the new port and stays protected.
    fs.rmSync(path.join(home, '.engram', 'build.json'));
    const moved = await engram(['update'], { ENGRAM_API_KEY: 'secret' });
    expect(moved.status, moved.output).toBe(0);
    expect((await fetch(`http://127.0.0.1:${next}/api/decay/policy`)).status).toBe(401);
  });

  it.runIf(process.platform === 'linux')('leaves a server running whose cloud sync would lose its passphrase', async () => {
    configure({ syncUrl });
    expect((await engram(['start'], { ENGRAM_SYNC_ENCRYPTION_KEY: 'correct horse = battery' })).status).toBe(0);
    const before = serverPid();

    const result = await engram(['update']);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('ENGRAM_SYNC_ENCRYPTION_KEY');
    expect(result.output).not.toContain('correct horse');
    expect(serverPid()).toBe(before);

  });

  it('does not worry about sync on a protected server that has none', async () => {
    expect((await engram(['start'], { ENGRAM_API_KEY: 'secret' })).status).toBe(0);
    const doctor = await engram(['doctor']);
    expect(doctor.output).toContain('Cloud sync not checked');
    expect(doctor.output).not.toContain('Cloud sync does not work');
  });

  it.runIf(process.platform === 'linux')('leaves a server running whose cloud sync would lose the address or passphrase of its shell', async () => {
    const shell = { ENGRAM_SYNC_URL: syncUrl, ENGRAM_SYNC_ENCRYPTION_KEY: 'correct horse' };
    expect((await engram(['start'], shell)).status).toBe(0);
    const before = serverPid();
    for (const [env, named] of [[{}, 'ENGRAM_SYNC_URL'], [{ ENGRAM_SYNC_URL: syncUrl }, 'ENGRAM_SYNC_ENCRYPTION_KEY']] as const) {
      const result = await engram(['update'], env);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain(named);
      expect(result.output).not.toContain('correct horse');
      expect(serverPid()).toBe(before);
      fs.rmSync(path.join(home, '.engram', 'build.json'));
    }
    const result = await engram(['update'], shell);
    expect(result.status, result.output).toBe(0);
    expect(serverPid()).not.toBe(before);
  });

  it.runIf(process.platform === 'linux')('names the settings that only the old server had', async () => {
    expect((await engram(['start'], { ENGRAM_ALLOWED_HOSTS: 'engram.home' })).status).toBe(0);
    const result = await engram(['update']);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('The old server was started with ENGRAM_ALLOWED_HOSTS, the new one without.');
    fs.rmSync(path.join(home, '.engram', 'build.json'));
    expect((await engram(['update'])).output).not.toContain('The old server was started with');
  });

  // `synced before`: the store has an old success, and the new server cannot sync.
  const failing = (lastSyncAt: string | null, mode?: string) => ({ SYNC_STATUS: JSON.stringify({
    enabled: true, mode, state: 'error', lastSyncAt, lastError: 'no passphrase configured',
  }) });

  it.each([
    ['config.json, never synced', { syncUrl }, {}, null], ['the shell, synced before', {}, { ENGRAM_SYNC_URL: syncUrl }, '2026-01-01T00:00:00.000Z'],
  ])('says when cloud sync does not work after the restart (address from %s)', async (_label, values, shell, lastSyncAt) => {
    configure(values);
    const env = { ...shell, ...failing(lastSyncAt) };
    expect((await engram(['start'], env)).status).toBe(0);

    const result = await engram(['update'], env);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('cloud sync does not work: no passphrase configured');
    for (const command of ['status', 'doctor']) expect((await engram([command])).output, command).toContain('no passphrase configured');
  });

  it('does not complain about a sync that works again or is turned off', async () => {
    configure({ syncUrl });
    const working = { SYNC_STATUS: JSON.stringify({ enabled: true, mode: 'auto', state: 'idle', lastSyncAt: '2999-01-01T00:00:00.000Z', lastError: null }) };
    expect((await engram(['start'], working)).status).toBe(0);
    // The error is from the time before somebody turned sync off.
    for (const env of [working, failing('2026-01-01T00:00:00.000Z', 'off')]) {
      const result = await engram(['update'], env);
      expect(result.status, result.output).toBe(0);
      for (const command of ['status', 'doctor']) expect((await engram([command])).output, command).not.toMatch(/sync/i);
      fs.rmSync(path.join(home, '.engram', 'build.json'));
    }
  });

  // The service is this test's own: systemctl is a stand-in that restarts the server as a unit would.
  const inService = process.platform === 'linux' && /\.service/.test(fs.readFileSync('/proc/self/cgroup', 'utf8'));
  it.runIf(inService)('says when cloud sync does not work after restarting a systemd service', async () => {
    configure({ syncUrl });
    const env = failing('2026-01-01T00:00:00.000Z');
    expect((await engram(['start'], env)).status).toBe(0);
    const pidFile = path.join(home, '.engram', 'server.pid');
    fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/bash
case "$*" in
  *MainPID*) cat "${pidFile}" ;;
  *restart*) kill "$(cat "${pidFile}")"; PORT=${port} HOST=127.0.0.1 node "${repo}/apps/server/dist/index.js" >/dev/null 2>&1 </dev/null & echo -n $! > "${pidFile}" ;;
esac
`, { mode: 0o755 });

    const result = await engram(['update'], env);
    expect(result.output).toContain('Restarted ');
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('cloud sync does not work: no passphrase configured');
  });

  it('refuses a config.json it cannot read and builds without NODE_ENV', async () => {
    const result = await engram(['update'], { NODE_ENV: 'production' });
    expect(result.status, result.output).toBe(0);
    expect(fs.readFileSync(path.join(home, 'pnpm.log'), 'utf8')).toBe('install NODE_ENV=\nturbo NODE_ENV=\n');

    const entry = '{"mcpServers":{"engram":{"env":{"ENGRAM_DB_PATH":"/data/own.db"}}}}';
    fs.writeFileSync(path.join(home, '.claude.json'), entry);
    fs.writeFileSync(path.join(home, '.engram', 'config.json'), '{"dbPath":"/data/own.db",}');
    const refused = await engram(['update']);
    expect(refused.status).toBe(1);
    expect(refused.output).toContain('Cannot update');
    expect(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).toBe(entry);
  });
});

describe('start and stop', () => {
  it('keeps the database path from the shell when PM2 starts the server', () => {
    const dbPath = path.join(home, 'custom.db');
    const result = spawnSync(process.execPath, ['-p', 'require("./ecosystem.config.cjs").apps[0].env.ENGRAM_DB_PATH'], {
      cwd: path.join(__dirname, '../../../..'), encoding: 'utf8', env: { ...process.env, HOME: home, ENGRAM_DB_PATH: dbPath },
    });
    expect(result.stdout.trim()).toBe(dbPath);
  });

  it('stops the server without lsof', async () => {
    fs.writeFileSync(path.join(bin, 'lsof'), '#!/bin/bash\nexit 127\n', { mode: 0o755 });
    expect((await engram(['start'])).status).toBe(0);
    const pid = serverPid();

    const result = await engram(['stop']);

    expect(result.status, result.output).toBe(0);
    expect(alive(pid)).toBe(false);
  });

  it.runIf(process.platform === 'linux')('recognises its server without ps and lsof, as in a small container', async () => {
    for (const tool of ['ps', 'lsof']) fs.writeFileSync(path.join(bin, tool), '#!/bin/bash\nexit 127\n', { mode: 0o755 });
    expect((await engram(['start'])).status).toBe(0);
    const pid = serverPid();

    const again = await engram(['start']);
    expect(again.status, again.output).toBe(0);
    expect(again.output).toContain(`already running (PID ${pid})`);
    const status = await engram(['status']);
    expect(status.status, status.output).toBe(0);
    expect(status.output).toContain(`(PID ${pid})`);
    const updated = await engram(['update']);
    expect(updated.status, updated.output).toBe(0);
    expect(updated.output).not.toContain('Could not check');
    expect(alive(pid)).toBe(false);
    const next = serverPid();
    const stopped = await engram(['stop']);
    expect(stopped.status, stopped.output).toBe(0);
    expect(alive(next)).toBe(false);
  });

  it('leaves a server running that is still starting, and can stop it', async () => {
    const result = await engram(['start'], { START_DELAY: '60000' });
    expect(result.status).toBe(1);
    expect(result.output).toContain('still starting');
    const pid = serverPid();
    expect(alive(pid)).toBe(true);

    expect((await engram(['stop'])).status).toBe(0);
    expect(alive(pid)).toBe(false);
  });

  it('reports a killed foreground server as a failure', async () => {
    const wrapper = engram(['start', '--foreground']);
    await expect.poll(() => fs.existsSync(path.join(home, 'pids')), { timeout: 10_000 }).toBe(true);
    process.kill(serverPid(), 'SIGKILL');

    expect((await wrapper).status).toBe(1);
  });
});

describe('doctor and configure', () => {
  it('has nothing to complain about after an npx setup', async () => {
    fs.writeFileSync(path.join(bin, 'npx'), '#!/bin/bash\necho 10\n', { mode: 0o755 });
    fs.mkdirSync(path.join(home, '.claude'));
    fs.rmSync(repo, { recursive: true });
    expect((await engram(['setup', '--npx', '--source', 'claude-code'])).status).toBe(0);
    const result = await engram(['doctor']);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('All checks passed');

    // Hooks come from a local setup only: then a missing checkout is a fault.
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ command: '/x/engram-session-end.sh' }] }] } }));
    expect((await engram(['doctor'])).output).toContain('The checkout is not built');
  });

  it('finds the clients whose entry points to a checkout that is gone', async () => {
    for (const tool of ['npx', 'pnpm']) fs.writeFileSync(path.join(bin, tool), '#!/bin/bash\necho 10\n', { mode: 0o755 });
    const server = path.join(repo, 'packages/mcp/dist/server.js');
    fs.mkdirSync(path.dirname(server));
    fs.writeFileSync(server, '');
    for (const dir of ['.claude', '.cursor', '.codex', '.config/opencode', '.codeium/windsurf']) fs.mkdirSync(path.join(home, dir), { recursive: true });
    const clients = { 'claude-code': 'Claude Code', cursor: 'Cursor', codex: 'Codex CLI', opencode: 'OpenCode', windsurf: 'Windsurf' };
    for (const id of Object.keys(clients)) {
      expect((await engram(['setup', '--source', id, '--no-claude-hooks', '--non-interactive'], { CODEX_HOME: '' })).output).toContain('MCP registered');
    }
    expect((await engram(['doctor'])).output).not.toContain('does not exist');

    fs.renameSync(repo, repo + '-moved');
    const result = await engram(['doctor']);
    expect(result.status, result.output).toBe(1);
    for (const [id, label] of Object.entries(clients)) {
      expect(result.output).toContain(`${label} cannot start Engram: ${server} does not exist — run: engram setup --source ${id}`);
    }
    expect(result.output).toContain('5 issue(s) found');
  });

  it('says when jq is too old for the hooks', async () => {
    fs.mkdirSync(path.join(home, '.claude'));
    expect((await engram(['doctor'])).output).not.toContain('Install jq');
    fs.writeFileSync(path.join(bin, 'jq'), '#!/bin/bash\n[ "$1" = --version ] && exec echo jq-1.5\necho "jq: Unknown arguments" >&2; exit 2\n', { mode: 0o755 });
    expect((await engram(['doctor'])).output).toContain('Install jq 1.6 or newer to enable');
  });

  it('checks the files a hand-written entry really uses', async () => {
    fs.writeFileSync(path.join(bin, 'npx'), '#!/bin/bash\necho 10\n', { mode: 0o755 });
    fs.rmSync(repo, { recursive: true });
    fs.mkdirSync(path.join(home, '.codex'));
    const [server, old] = [path.join(home, 'server.js'), path.join(home, 'old', 'server.js')];
    fs.writeFileSync(server, '');
    for (const [entry, missing] of [
      [`command = "node"\nargs = [\n  # "${old}",\n  "${server}", # was "${old}"\n]`, undefined],
      [`command = "node"\nargs = ["${server}", "\\U0001F600"]`, undefined],
      [`command = "node"\nargs = ["--require", "${server}", "${old}"]`, old],
      [`command = "sh"\nargs = ["-c", "exec node ${old} --stdio"]`, old],
      [`command = "${home}/node-20/bin/node"\nargs = ["${server}"]`, `${home}/node-20/bin/node`],
    ] as const) {
      fs.writeFileSync(path.join(home, '.codex', 'config.toml'), `[mcp_servers.engram]\n${entry}\n`);
      const { status, output } = await engram(['doctor'], { CODEX_HOME: '' });
      expect(status, output).toBe(missing ? 1 : 0);
      expect(output).toContain(missing ? `Codex CLI cannot start Engram: ${missing} does not exist` : 'MCP: registered for Codex CLI');
    }
  });

  it('names the refresh commands for copied settings without rewriting clients', async () => {
    const file = path.join(home, '.claude.json');
    const entry = '{"mcpServers":{"engram":{"env":{"ENGRAM_DB_PATH":"/old.db"}}}}';
    fs.writeFileSync(file, entry);
    for (const [key, value] of Object.entries({ dbPath: '/new.db', namespace: 'work', namespaceMode: 'filter',
      repoPath: repo, port: '5000', host: 'localhost', indexPath: '/new.index' })) {
      const { status, output } = await engram(['configure', 'set', key, value]);
      expect(status, output).toBe(0);
      expect(output.includes('engram update'), key).toBe(key !== 'indexPath');
      expect(output.includes('engram setup --source <client>'), key).toBe(!['host', 'port', 'indexPath'].includes(key));
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(entry);
  });

  it('writes through a linked config.json', async () => {
    const file = path.join(home, '.engram', 'config.json');
    const dotfile = path.join(home, 'dotfiles.json');
    fs.renameSync(file, dotfile);
    fs.symlinkSync(dotfile, file);
    expect((await engram(['configure', 'set', 'deviceName', 'laptop'])).status).toBe(0);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(dotfile, 'utf8')).deviceName).toBe('laptop');
  });
});
