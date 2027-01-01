import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'child_process';
import { getDb, closeDb, schema } from '@engram-ai-memory/core';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, type EngramConfig } from '../engramConfig.js';
import { registerNightlyCommands, setupNightly } from '../nightly.js';

vi.mock('child_process', () => ({ spawn: vi.fn(), spawnSync: vi.fn() }));
const question = vi.hoisted(() => vi.fn());
const sync = vi.hoisted(() => vi.fn());
vi.mock('@engram-ai-memory/core', async (original) => ({
  ...await original<typeof import('@engram-ai-memory/core')>(),
  SyncEngine: class { sync = sync; dispose = async () => {}; },
}));
vi.mock('node:readline/promises', () => ({ createInterface: () => ({ question, close: vi.fn() }) }));

const tools = [
  'get_contradiction_tasks', 'complete_contradiction_check', 'get_distill_tasks', 'complete_distill', 'search_memory',
];
const original = { cli: process.argv[1], input: process.stdin.isTTY, output: process.stdout.isTTY, exit: process.exitCode };
let home: string;
let bin: string;
let server: string;
let log: string;
let config: EngramConfig;
const save = vi.fn((next: EngramConfig) => { config = next; });

function nightly(...args: string[]) {
  const program = new Command().exitOverride();
  registerNightlyCommands(program, () => config, save, home);
  return program.parseAsync(['node', 'engram', 'nightly', ...args]);
}

beforeEach(() => {
  vi.clearAllMocks();
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engram-nightly-test-')));
  config = defaultConfig(home);
  log = path.join(home, 'logs', 'nightly.log');
  bin = path.join(home, `bin %n $HOME &<>"'\\`);
  fs.mkdirSync(bin);
  process.argv[1] = path.join(bin, 'cli.js');
  fs.writeFileSync(process.argv[1], '');
  server = path.join(config.repoPath, 'packages', 'mcp', 'dist', 'server.js');
  fs.mkdirSync(path.dirname(server), { recursive: true });
  fs.writeFileSync(server, '');
  vi.stubEnv('PATH', bin);
  vi.stubEnv('ENGRAM_HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  vi.stubEnv('CODEX_HOME', undefined);
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.spyOn(os, 'platform').mockReturnValue('linux');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process, 'kill').mockReturnValue(true);
  vi.mocked(spawnSync).mockReturnValue({ status: 0 } as ReturnType<typeof spawnSync>);
  process.stdin.isTTY = process.stdout.isTTY = true;
  process.exitCode = 0;
  question.mockResolvedValue('');
});

afterEach(() => {
  closeDb();
  process.argv[1] = original.cli;
  process.stdin.isTTY = original.input;
  process.stdout.isTTY = original.output;
  process.exitCode = original.exit;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function executable(name: string) {
  fs.writeFileSync(path.join(bin, name), '', { mode: 0o700 });
}

describe('nightly schedule', () => {
  it('checks the requested executable and local build before installing', async () => {
    await expect(nightly('enable')).rejects.toThrow(/claude or codex/);
    executable('codex');
    await expect(nightly('enable', 'claude-code')).rejects.toThrow(/claude on PATH/);
    await expect(nightly('enable', 'other')).rejects.toThrow(/Expected/);
    fs.unlinkSync(server);
    await expect(nightly('enable')).rejects.toThrow(/MCP server/);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('replaces the systemd schedule, quotes ExecStart and preserves literal dollars in PATH', async () => {
    executable('claude');
    executable('codex');
    await nightly('status');
    expect(console.log).toHaveBeenCalledWith('Schedule: not installed');
    await nightly('enable');
    expect(config.nightlyAgent).toBe('claude-code');
    const dir = path.join(home, 'systemd', 'user');
    const service = path.join(dir, 'engram-nightly.service');
    const timer = path.join(dir, 'engram-nightly.timer');
    const text = fs.readFileSync(service, 'utf8');
    expect(text).toContain(`Environment=${JSON.stringify('PATH=' + bin.replace('%n', '%%n'))}`);
    const cli = JSON.stringify(process.argv[1]!).replace('%n', '%%n').replace('$HOME', () => '$$HOME');
    expect(text).toContain(`ExecStart=${JSON.stringify(process.execPath)} ${cli} nightly run`);
    expect(fs.readFileSync(timer, 'utf8')).toContain('OnCalendar=*-*-* 04:30:00\nPersistent=true');
    expect(vi.mocked(spawnSync).mock.calls.slice(-2).map(([cmd, args]) => [cmd, args])).toEqual([
      ['systemctl', ['--user', 'daemon-reload']],
      ['systemctl', ['--user', 'enable', '--now', 'engram-nightly.timer']],
    ]);
    expect(vi.mocked(spawnSync).mock.invocationCallOrder.at(-1)).toBeLessThan(save.mock.invocationCallOrder[0]!);
    await nightly('enable', 'codex');
    expect(config.nightlyAgent).toBe('codex');
    await nightly('status');
    expect(console.log).toHaveBeenCalledWith('Schedule: installed');
    expect(console.log).toHaveBeenCalledWith('Agent: codex');
    await nightly('disable');
    expect(spawnSync).toHaveBeenCalledWith('systemctl', ['--user', 'disable', '--now', 'engram-nightly.timer'], expect.anything());
    expect(fs.existsSync(timer) || fs.existsSync(service)).toBe(false);
    expect(config.nightlyAgent).toBe('off');
    await nightly('disable');
  });

  it('escapes the LaunchAgent, reloads it and removes it', async () => {
    vi.mocked(os.platform).mockReturnValue('darwin');
    executable('codex');
    await nightly('enable');
    const file = path.join(home, 'Library', 'LaunchAgents', 'ai.engram.nightly.plist');
    const xml = fs.readFileSync(file, 'utf8');
    const escaped = path.join(home, 'bin %n $HOME &amp;&lt;&gt;&quot;&apos;\\');
    expect(xml).toContain(`<string>${process.execPath}</string><string>${escaped}/cli.js</string>`);
    expect(xml).toContain(`<key>PATH</key><string>${escaped}</string>`);
    expect(xml).toContain('<key>StartCalendarInterval</key>');
    expect(xml).toContain('<key>Hour</key><integer>4</integer><key>Minute</key><integer>30</integer>');
    await nightly('enable');
    expect(spawnSync).toHaveBeenLastCalledWith('launchctl', ['bootstrap', `gui/${process.getuid!()}`, file], expect.anything());
    await nightly('disable');
    expect(spawnSync).toHaveBeenLastCalledWith('launchctl', ['bootout', `gui/${process.getuid!()}/ai.engram.nightly`], expect.anything());
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each(['linux', 'darwin'] as const)('keeps the folders of a second account in the %s schedule', async (platform) => {
    vi.mocked(os.platform).mockReturnValue(platform);
    executable('claude');
    const file = platform === 'linux' ? path.join(home, 'systemd', 'user', 'engram-nightly.service')
      : path.join(home, 'Library', 'LaunchAgents', 'ai.engram.nightly.plist');
    await nightly('enable');
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/CLAUDE_CONFIG_DIR|CODEX_HOME/);

    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, 'work 100%'));
    vi.stubEnv('CODEX_HOME', path.relative(process.cwd(), path.join(home, 'codex-work')));
    await nightly('enable');
    const text = fs.readFileSync(file, 'utf8');
    for (const [key, value] of [['CLAUDE_CONFIG_DIR', path.join(home, 'work 100%')], ['CODEX_HOME', path.join(home, 'codex-work')]]) {
      expect(text).toContain(platform === 'linux' ? `"${key}=${value!.replace('%', '%%')}"` : `<key>${key}</key><string>${value}</string>`);
    }
  });

  it('does not record consent without a working scheduler', async () => {
    executable('codex');
    vi.mocked(spawnSync).mockReturnValue({ status: 1 } as ReturnType<typeof spawnSync>);
    await expect(nightly('enable')).rejects.toThrow(/not supported.*\n.*nightly run$/);
    vi.mocked(os.platform).mockReturnValue('freebsd');
    vi.stubEnv('CLAUDE_CONFIG_DIR', "/accounts/client's");
    await expect(nightly('enable')).rejects.toThrow(/not supported.*\n.*nightly run$/);
    // A scheduler starts the printed command without the settings of this shell.
    await expect(nightly('enable')).rejects.toThrow(`ENGRAM_HOME='${home}' CLAUDE_CONFIG_DIR='/accounts/client'\\''s' '${process.execPath}'`);
    vi.mocked(os.platform).mockReturnValue('darwin');
    await expect(nightly('enable')).rejects.toThrow(/launchctl/);
    await nightly('status');
    expect(console.log).toHaveBeenCalledWith('Schedule: not installed');
    expect(save).not.toHaveBeenCalled();
  });

  it('removes newly written units if systemd cannot activate the timer', async () => {
    executable('claude');
    vi.mocked(spawnSync).mockImplementation((_cmd, args) =>
      ({ status: args.includes('enable') ? 1 : 0 }) as ReturnType<typeof spawnSync>);
    await expect(nightly('enable')).rejects.toThrow(/enable engram-nightly.timer/);
    expect(fs.readdirSync(path.join(home, 'systemd', 'user'))).toEqual([]);
    await nightly('status');
    expect(console.log).toHaveBeenCalledWith('Schedule: not installed');
    expect(save).not.toHaveBeenCalled();
  });
});

describe('setup consent', () => {
  it('requires both terminals, interactive local setup, no previous answer and an agent', async () => {
    await setupNightly(config, {}, save, []);
    executable('claude');
    await setupNightly(config, { npx: true }, save, []);
    await setupNightly(config, { nonInteractive: true }, save, []);
    await setupNightly({ ...config, nightlyAgent: 'codex' }, {}, save, []);
    process.stdin.isTTY = false;
    await setupNightly(config, {}, save, []);
    process.stdin.isTTY = true;
    process.stdout.isTTY = false;
    await setupNightly(config, {}, save, []);
    expect(question).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('explains the cost, disclosure and limits and remembers the default No', async () => {
    executable('codex');
    await setupNightly(config, {}, save, []);
    expect(question).toHaveBeenCalledWith(expect.stringMatching(
      /Codex.*past sessions and memories.*subscription's tokens.*only Engram's memory tools.*left to you.*y\/N/,
    ));
    expect(config.nightlyAgent).toBe('off');
    await setupNightly(config, {}, save, []);
    expect(question).toHaveBeenCalledTimes(1);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('reports an install failure as skipped and enables on an explicit yes', async () => {
    executable('claude');
    question.mockResolvedValue('YES');
    const skipped: string[] = [];
    vi.mocked(spawnSync).mockReturnValueOnce({ status: 1 } as ReturnType<typeof spawnSync>);
    await setupNightly(config, {}, save, skipped);
    expect(skipped).toEqual([expect.stringContaining('not supported')]);
    expect(config.nightlyAgent).toBeUndefined();
    await setupNightly(config, {}, save, []);
    expect(config.nightlyAgent).toBe('claude-code');
  });
});

function seed() {
  const db = getDb(config.dbPath);
  db.run(`INSERT INTO memories(id, namespace, type, content, tags, archived_at) VALUES
    ('a', 'small', 'episodic', '', '["pending-distill"]', NULL),
    ('b', 'busy', 'episodic', '', '["pending-distill"]', NULL),
    ('c', 'busy', 'semantic', '', '[]', NULL),
    ('g', NULL, 'episodic', '', '["other","pending-distill"]', NULL),
    ('h', NULL, 'semantic', '', '[]', NULL),
    ('x', 'small', 'episodic', '', '["pending-distill"]', 'archived'),
    ('y', 'small', 'episodic', '', '["pending-distill-old"]', NULL)`);
  db.run(`INSERT INTO memory_connections(id, source_id, target_id, relationship, metadata, deleted_at) VALUES
    ('1', 'b', 'c', 'contradicts', '{"status":"candidate"}', NULL),
    ('2', 'g', 'c', 'contradicts', '{}', NULL),
    ('3', 'h', 'g', 'contradicts', '{}', NULL),
    ('4', 'a', 'b', 'contradicts', '{}', NULL),
    ('5', 'x', 'a', 'contradicts', '{}', NULL),
    ('6', 'a', 'x', 'contradicts', '{}', NULL),
    ('7', 'a', 'h', 'contradicts', '{"status":"confirmed"}', NULL),
    ('8', 'a', 'y', 'contradicts', '{}', 'deleted'),
    ('9', 'a', 'g', 'relates_to', '{}', NULL)`);
  return db;
}

function fakeChild() {
  return Object.assign(new EventEmitter(), { stdout: new PassThrough(), pid: 4321 });
}

function answer(text = 'Done', code = 0, onRun?: () => void) {
  const child = fakeChild();
  vi.mocked(spawn).mockImplementationOnce((_command, _args, options) => {
    expect(fs.readdirSync(String(options.cwd))).toEqual([]);
    onRun?.();
    queueMicrotask(() => {
      child.stdout.end(text);
      child.emit('close', code);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
}

describe('nightly run', () => {
  beforeEach(() => {
    config.nightlyAgent = 'claude-code';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 21, 4, 30));
  });

  it('refuses both an unanswered question and an explicit No before opening the database', async () => {
    delete config.nightlyAgent;
    await expect(nightly('run')).rejects.toThrow(/disabled/);
    config.nightlyAgent = 'off';
    await expect(nightly('run')).rejects.toThrow(/disabled/);
    expect(fs.existsSync(config.dbPath)).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('logs empty queues without starting an agent', async () => {
    await nightly('run');
    expect(fs.readFileSync(log, 'utf8')).toContain('sessions=0->0 pairs=0->0 exit=0\n  Nothing waiting.');
    expect(spawn).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it('locks Claude to five tools and serves each waiting project once, busiest first', async () => {
    config.namespace = 'small';
    const db = seed();
    answer('3 pairs, 2 sessions\n12345678 abcdef12 conflict', 0, () => {
      db.run("UPDATE memories SET archived_at = 'done' WHERE namespace = 'busy' OR namespace IS NULL");
    });
    // Its queue does not empty: the project must still not be served twice.
    answer('Second project');
    await nightly('run');
    const [command, args, options] = vi.mocked(spawn).mock.calls[0]!;
    expect(command).toBe('claude');
    expect(options).toEqual({ cwd: expect.any(String), detached: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
    expect(fs.existsSync(String(options.cwd))).toBe(false);
    expect(args).toEqual([
      '-p', expect.any(String), '--tools', '', '--strict-mcp-config', '--mcp-config', expect.any(String),
      '--allowedTools', tools.map((t) => 'mcp__engram__' + t).join(','),
      '--setting-sources', '', '--permission-mode', 'dontAsk', '--no-session-persistence',
    ]);
    expect(JSON.parse(args[6]!)).toEqual({ mcpServers: { engram: {
      command: 'node', args: [server], env: {
        ENGRAM_DB_PATH: config.dbPath, ENGRAM_SOURCE: 'claude-code', ENGRAM_NAMESPACE_MODE: 'filter',
        ENGRAM_NAMESPACE: 'busy', ENGRAM_GLOBAL_RULES: '0', ENGRAM_CODEMAP: '0', ENGRAM_ADMIN_TOOLS: '0',
        ENGRAM_DECAY_INTERVAL: '0',
      },
    } } });
    expect(args[1]).toContain('WITHOUT a strategy');
    expect(args[1]).toContain('Review at most 15 pairs. Fetch 5 at a time with get_contradiction_tasks (limit 5). Finish each batch before fetching more. Stop when empty.');
    expect(args[1]).toContain('Process at most 30 sessions. Fetch 5 at a time with get_distill_tasks (limit 5');
    expect(args[1]).not.toContain('request_reflection');
    const entry = fs.readFileSync(log, 'utf8').trimEnd();
    expect(entry).toContain('project="busy" sessions=2->0 pairs=3->0 exit=0');
    expect(entry).toContain('12345678 abcdef12 conflict');
    expect(getDb(config.dbPath).select().from(schema.localMeta).all().filter((row) => row.key.startsWith('nightly')))
      // Nothing left the queue of 'small', so connected AIs are still asked to clear it.
      .toEqual([{ key: 'nightly_last_run:namespace:busy', value: expect.any(String) }]);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(JSON.parse(vi.mocked(spawn).mock.calls[1]![1][6]!).mcpServers.engram.env.ENGRAM_NAMESPACE).toBe('small');
    expect(entry).toMatch(/\n {2}\S+ agent=claude-code project="small" sessions=1->1 pairs=0->0 exit=0\n {4}Second project$/);
    await nightly('status');
    expect(console.log).toHaveBeenLastCalledWith(entry);
  });

  it.each([false, true])('locks Codex to the exact tools for Sunday=%s and quotes TOML values', async (sunday) => {
    vi.setSystemTime(new Date(2026, 11, sunday ? 20 : 21, 4, 30));
    config.nightlyAgent = 'codex';
    config.namespaceMode = 'filter';
    seed().run(`UPDATE memories SET namespace = 'a"b' WHERE namespace = 'busy'`);
    answer();
    answer();
    await nightly('run');
    const [command, args] = vi.mocked(spawn).mock.calls[0]!;
    expect(command).toBe('codex');
    const allowed = sunday ? [...tools, 'request_reflection', 'store_reflection'] : tools;
    expect(args).toEqual([
      'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '-s', 'read-only',
      '--disable', 'shell_tool', '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks', '--disable', 'multi_agent',
      '-c', 'web_search="disabled"', '-c', 'approval_policy="never"',
      '-c', 'mcp_servers.engram.command="node"', '-c', `mcp_servers.engram.args=${JSON.stringify([server])}`,
      '-c', `mcp_servers.engram.env={ENGRAM_DB_PATH=${JSON.stringify(config.dbPath)},ENGRAM_SOURCE="codex",`
        + 'ENGRAM_NAMESPACE_MODE="filter",ENGRAM_NAMESPACE="a\\"b",ENGRAM_GLOBAL_RULES="0",ENGRAM_CODEMAP="0",ENGRAM_ADMIN_TOOLS="0",ENGRAM_DECAY_INTERVAL="0"}',
      '-c', `mcp_servers.engram.enabled_tools=${JSON.stringify(allowed)}`,
      '-c', 'mcp_servers.engram.default_tools_approval_mode="approve"', expect.any(String),
    ]);
    expect(args.at(-1)!.includes('request_reflection')).toBe(sunday);
  });

  it.each([
    ['none', 'all', 3, 4],
    ['isolated', 'busy', 1, 1],
  ] as const)('respects %s mode', async (mode, project, sessions, pairs) => {
    config.namespaceMode = mode;
    config.namespace = 'busy';
    seed();
    answer();
    await nightly('run');
    expect(fs.readFileSync(log, 'utf8')).toContain(`project="${project}" sessions=${sessions}->${sessions} pairs=${pairs}->${pairs}`);
    const env = JSON.parse(vi.mocked(spawn).mock.calls[0]![1][6]!).mcpServers.engram.env;
    expect(env.ENGRAM_NAMESPACE_MODE).toBe(mode);
    expect(env.ENGRAM_NAMESPACE).toBe(mode === 'none' ? '' : 'busy');
  });

  it('does not expose shared work in isolation, and uses none for shared-only work in project mode', async () => {
    seed().run("UPDATE memories SET archived_at = 'done' WHERE namespace IS NOT NULL");
    config.namespace = 'other';
    config.namespaceMode = 'isolated';
    await nightly('run');
    expect(spawn).not.toHaveBeenCalled();
    config.namespaceMode = 'project';
    answer();
    await nightly('run');
    const env = JSON.parse(vi.mocked(spawn).mock.calls[0]![1][6]!).mcpServers.engram.env;
    expect(env).toMatchObject({ ENGRAM_NAMESPACE: '', ENGRAM_NAMESPACE_MODE: 'none' });
    expect(fs.readFileSync(log, 'utf8')).toContain('sessions=1->1 pairs=1->1');
  });

  it('logs a bounded failure without retrying, and status prints only the last entry', async () => {
    await nightly('run');
    seed();
    answer('x'.repeat(5000) + '\nflag rejected', 2);
    await nightly('run');
    expect(process.exitCode).toBe(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    const entries = fs.readFileSync(log, 'utf8');
    expect(entries).toContain('Nothing waiting.');
    expect(entries).toContain('exit=2');
    expect(entries.length).toBeLessThan(4500);
    expect(getDb(config.dbPath).select().from(schema.localMeta).all().map((row) => row.key))
      .not.toContain('nightly_last_run:namespace:busy');
    await nightly('status');
    const last = vi.mocked(console.log).mock.calls.at(-1)![0];
    expect(last).toContain('flag rejected');
    expect(last).not.toContain('Nothing waiting.');
  });

  describe('with cloud sync', () => {
    const syncedAt = (at: Date) => getDb(config.dbPath).insert(schema.syncState).values({
      id: 'cloud', deviceId: 'this-device', createdAt: at.toISOString(), lastSyncAt: at.toISOString(),
    }).onConflictDoUpdate({ target: schema.syncState.id, set: { lastSyncAt: at.toISOString() } }).run();
    beforeEach(() => {
      vi.stubEnv('ENGRAM_SYNC_ENCRYPTION_KEY', undefined);
      vi.stubEnv('ENGRAM_SYNC_ALLOW_UNENCRYPTED', undefined);
      config.syncUrl = 'postgres://ann@localhost/memories?sslmode=disable';
      sync.mockReset().mockResolvedValue({});
    });

    it('syncs before and after each batch, and starts nothing when that fails', async () => {
      seed();
      sync.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      await nightly('run');
      expect(spawn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(fs.readFileSync(log, 'utf8')).toMatch(/agent=claude-code not run: cloud sync failed\n {2}connect ECONNREFUSED\n$/);

      process.exitCode = 0;
      answer('First', 0, () => expect(sync).toHaveBeenCalledTimes(2));
      answer('Second', 0, () => expect(sync).toHaveBeenCalledTimes(3));
      await nightly('run');
      expect(sync).toHaveBeenCalledTimes(4);
      expect(process.exitCode).toBe(0);

      // What this batch stored did not reach the others, and the next one could work on an old copy.
      answer('Third', 0, () => sync.mockRejectedValueOnce(new Error('timeout')));
      await nightly('run');
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(process.exitCode).toBe(1);
      expect(fs.readFileSync(log, 'utf8')).toMatch(/Third\n {2}Cloud sync failed afterwards: timeout\n$/);
    });

    it('takes its turn after the other computers and finds their work done', async () => {
      const db = seed();
      syncedAt(new Date());
      db.run("UPDATE memories SET device_id = '0', updated_at = '2999-01-01T00:00:00.000Z' WHERE id = 'h'");
      process.stdout.isTTY = false;
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const pending = nightly('run');
      await vi.waitFor(() => expect(console.log).toHaveBeenCalledWith(expect.stringContaining('starts in 30 minutes')));
      expect(sync).toHaveBeenCalledTimes(1);
      sync.mockImplementationOnce(async () => {
        getDb(config.dbPath).run("UPDATE memories SET archived_at = 'done'");
      });
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await pending;
      expect(sync).toHaveBeenCalledTimes(2);
      expect(spawn).not.toHaveBeenCalled();
      expect(fs.readFileSync(log, 'utf8')).toContain('Nothing waiting.');
    });

    it.each([
      ['the passphrase', /no passphrase for the encrypted sync/],
      ['the address', /no sync address/],
    ])('goes by the sync of the running server when the schedule lacks %s', async (missing, reason) => {
      if (missing === 'the address') delete config.syncUrl;
      else sync.mockRejectedValue(new Error('end-to-end encryption enabled, but this process has no passphrase configured.'));
      seed();
      syncedAt(new Date(Date.now() - 100_000));
      await nightly('run');
      expect(fs.readFileSync(log, 'utf8')).toMatch(reason);
      expect(spawn).not.toHaveBeenCalled();
      config.syncInterval = 60_000; // The server syncs once a minute, so 100 seconds are recent.
      answer();
      answer();
      await nightly('run');
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it('does not sync for the run when the user syncs by hand', async () => {
      config.syncMode = 'manual';
      seed();
      syncedAt(new Date(0));
      answer();
      answer();
      await nightly('run');
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(sync).not.toHaveBeenCalled();
    });
  });

  it('starts no further project after 20 minutes', async () => {
    seed();
    answer('Slow', 0, () => vi.setSystemTime(Date.now() + 20 * 60_000));
    await nightly('run');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
  });

  it('logs an executable disappearing after setup', async () => {
    seed();
    const child = fakeChild();
    vi.mocked(spawn).mockImplementationOnce(() => {
      queueMicrotask(() => child.emit('error', new Error('ENOENT')));
      return child as unknown as ReturnType<typeof spawn>;
    });
    await nightly('run');
    expect(process.exitCode).toBe(1);
    expect(fs.readFileSync(log, 'utf8')).toContain('failed\n  ENOENT');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('kills the process group after 25 minutes and logs a timeout', async () => {
    seed();
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const child = fakeChild();
    const started = new Promise<void>((resolve) => {
      vi.mocked(spawn).mockImplementationOnce(() => {
        resolve();
        return child as unknown as ReturnType<typeof spawn>;
      });
    });
    const pending = nightly('run');
    await started;
    vi.advanceTimersByTime(24 * 60_000);
    expect(process.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(process.kill).toHaveBeenCalledWith(-4321, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    await pending;
    expect(process.exitCode).toBe(1);
    expect(fs.readFileSync(log, 'utf8')).toContain('pairs=3->3 timeout');
  });
});
