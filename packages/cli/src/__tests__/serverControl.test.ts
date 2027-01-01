import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import net from 'net';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import childProcess, { spawn, type ChildProcess } from 'child_process';

import {
  connectHost,
  pidAlive,
  isPortOpen,
  portListenerPid,
  systemdServiceForPid,
  restartSystemdServer,
  awaitServerHealthy,
  verifyServer,
  restartObstacle,
  staleServerPids,
} from '../serverControl.js';

/** Listen on an ephemeral port and resolve with the port + a closer. */
function listenTcp(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({
        port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/** A tiny HTTP server answering 200 on /api/health. */
function listenHealth(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"status":"ok"}');
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({ port, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

const spawned: ChildProcess[] = [];
function track(child: ChildProcess): ChildProcess {
  spawned.push(child);
  return child;
}

afterEach(() => {
  for (const c of spawned.splice(0)) {
    try { if (c.pid) process.kill(c.pid, 'SIGKILL'); } catch {}
  }
});

describe('connectHost', () => {
  it('maps bind-only addresses to loopback', () => {
    expect(connectHost('0.0.0.0')).toBe('127.0.0.1');
    expect(connectHost('::')).toBe('127.0.0.1');
  });
  it('passes real hosts through unchanged', () => {
    expect(connectHost('127.0.0.1')).toBe('127.0.0.1');
    expect(connectHost('example.com')).toBe('example.com');
  });
});

describe('pidAlive', () => {
  it('is true for the current process', () => {
    expect(pidAlive(process.pid)).toBe(true);
  });
  it('is false for an unused / invalid pid', () => {
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-1)).toBe(false);
    expect(pidAlive(2 ** 30)).toBe(false);
  });
});

describe('isPortOpen', () => {
  it('is true while a server listens', async () => {
    const { port, close } = await listenTcp();
    try {
      expect(await isPortOpen('127.0.0.1', port, 500)).toBe(true);
    } finally {
      await close();
    }
  });

  /**
   * The negative case probes a port nothing has ever bound, not one we bound
   * and closed.
   *
   * Closing a listening socket does not reliably stop the kernel accepting on
   * that port straight away — under WSL2 mirrored networking it keeps
   * completing the handshake, so a connect succeeds for a while afterwards.
   * That is the platform's behaviour, not ours: a never-bound port refuses
   * immediately on the same machine. Asserting on the just-closed port tested
   * the kernel's teardown timing and failed six runs out of six here.
   */
  it('is false when nothing is listening', async () => {
    // Port 1 is reserved and unservable by an unprivileged process, so a
    // refusal here is the connect path working, not a race with a teardown.
    expect(await isPortOpen('127.0.0.1', 1, 500)).toBe(false);
  });
});

describe('portListenerPid', () => {
  it('returns null for a free port', async () => {
    const { port, close } = await listenTcp();
    await close(); // now free
    expect(portListenerPid(port)).toBeNull();
  });
  it('returns our pid (or null if lsof is unavailable) for a port we own', async () => {
    const { port, close } = await listenTcp();
    const owner = portListenerPid(port);
    expect(owner === process.pid || owner === null).toBe(true);
    await close();
  });

  /**
   * The port reaches this function from ~/.engram/config.json, which
   * `loadConfig` never validated, and it used to be interpolated into a
   * command string handed to a shell. A config holding
   * `"port": "1; touch /tmp/pwned #"` ran the injected command on every
   * `engram status`.
   */
  it('never lets a config value reach a shell', () => {
    const marker = path.join(os.tmpdir(), `engram-portinject-${process.pid}-${Date.now()}`);
    try {
      // Exactly the shape a hand-edited config can carry.
      expect(portListenerPid(`1; touch ${marker} #` as unknown as number)).toBeNull();
      expect(portListenerPid(`$(touch ${marker})` as unknown as number)).toBeNull();
      expect(fs.existsSync(marker), 'the injected command must never have run').toBe(false);
    } finally {
      try { fs.unlinkSync(marker); } catch { /* never created — the point of the test */ }
    }
  });

  it('refuses a port that is not a port instead of asking the system about it', () => {
    for (const bad of [0, -1, 65536, 1.5, NaN]) {
      expect(portListenerPid(bad), String(bad)).toBeNull();
    }
  });
});

describe('systemd server restart', () => {
  const platform = process.platform;
  const unit = 'memory@local.service';
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.spyOn(childProcess, 'execFileSync').mockReturnValue('123\n');
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    { group: '0::/user.slice/user-42.slice/user@42.service/app.slice/memory@local.service/worker', scope: ['--user'] },
    { group: '0::/system.slice/memory@local.service', scope: [] },
    { group: '4:cpu:/unrelated.service\n1:name=systemd:/system.slice/memory@local.service\n', scope: [] },
  ])('verifies the innermost service in $group', ({ group, scope }) => {
    const read = vi.spyOn(fs, 'readFileSync').mockReturnValueOnce(group);
    expect(systemdServiceForPid(123)).toEqual({ unit, scope });
    expect(read).toHaveBeenCalledWith('/proc/123/cgroup', 'utf8');
    expect(childProcess.execFileSync).toHaveBeenCalledWith('systemctl',
      [...scope, 'show', unit, '-p', 'MainPID', '--value'], expect.objectContaining({ timeout: 3000 }));
  });

  it.each([
    { args: 'node\0cli.js\0start\0--foreground\0', main: '99\n', owned: true },
    { args: 'node\0cli.js\0start\0-f\0', main: '99\n', owned: true },
    { args: 'node\0cli.js\0start\0--foreground\0', main: '98\n', owned: false },
    { args: 'node\0dev-chat.js\0', main: '99\n', owned: false },
  ])('accepts the parent as main process only for a foreground CLI ($args, $main)', ({ args, main, owned }) => {
    vi.mocked(childProcess.execFileSync).mockReturnValue(main);
    vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('0::/system.slice/memory@local.service')
      .mockReturnValueOnce('Name:\tnode\nPid:\t123\nPPid:\t99\n').mockReturnValueOnce(args);
    expect(systemdServiceForPid(123)).toEqual(owned ? { unit, scope: [] } : null);
  });

  it.each(['456', '123 extra', '0', ''])('leaves an inherited cgroup alone when MainPID is %s', (value) => {
    vi.mocked(childProcess.execFileSync).mockReturnValue(value);
    vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('0::/system.slice/terminal.service');
    expect(systemdServiceForPid(123)).toBeNull();
    expect(childProcess.execFileSync).toHaveBeenCalledOnce();
  });

  it('falls back on missing cgroups, scopes, unsafe unit names or a failed lookup', () => {
    const read = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw new Error('unavailable'); });
    expect(systemdServiceForPid(123)).toBeNull();
    for (const group of ['0::/session-3.scope', '0::/--bad.service', '0::/bad;name.service']) {
      read.mockReturnValueOnce(group);
      expect(systemdServiceForPid(123)).toBeNull();
    }
    expect(childProcess.execFileSync).not.toHaveBeenCalled();
    vi.mocked(childProcess.execFileSync).mockImplementation(() => { throw new Error('no systemctl'); });
    read.mockReturnValueOnce('0::/system.slice/engram.service');
    expect(systemdServiceForPid(123)).toBeNull();
  });

  it.each(['darwin', 'win32'])('skips lookup on %s', (value) => {
    Object.defineProperty(process, 'platform', { value });
    const read = vi.spyOn(fs, 'readFileSync');
    expect(systemdServiceForPid(123)).toBeNull();
    expect(read).not.toHaveBeenCalledWith('/proc/123/cgroup', 'utf8');
    expect(childProcess.execFileSync).not.toHaveBeenCalled();
  });

  it.each([{ scope: ['--user'] }, { scope: [] }])('waits for health before reading the new PID with $scope', async ({ scope }) => {
    vi.useFakeTimers();
    const health = vi.fn().mockRejectedValueOnce(new Error('starting')).mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal('fetch', health);
    vi.mocked(childProcess.execFileSync).mockReturnValueOnce('').mockReturnValueOnce('456\n');
    const pending = restartSystemdServer({ unit, scope }, '0.0.0.0', 4901);
    await vi.advanceTimersByTimeAsync(1000);
    expect(childProcess.execFileSync).toHaveBeenCalledOnce();
    expect(childProcess.execFileSync).toHaveBeenCalledWith('systemctl', [...scope, 'restart', unit],
      expect.objectContaining({ timeout: 30000 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toBe(456);
    expect(health).toHaveBeenCalledWith('http://127.0.0.1:4901/api/health', expect.anything());
    expect(childProcess.execFileSync).toHaveBeenLastCalledWith('systemctl',
      [...scope, 'show', unit, '-p', 'MainPID', '--value'], expect.anything());
  });

  it('reports the user command without retrying a failed restart', async () => {
    vi.mocked(childProcess.execFileSync).mockImplementation(() => { throw new Error('restart failed'); });
    await expect(restartSystemdServer({ unit, scope: ['--user'] }, 'localhost', 4901))
      .rejects.toThrow('systemctl --user restart memory@local.service');
    expect(childProcess.execFileSync).toHaveBeenCalledOnce();
  });

  it.each([false, true])('reports the system command on failed health or missing PID (healthy=%s)', async (ok) => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok }));
    vi.mocked(childProcess.execFileSync).mockReturnValue('0');
    const failed = expect(restartSystemdServer({ unit, scope: [] }, 'localhost', 4901))
      .rejects.toThrow('systemctl restart memory@local.service');
    await vi.advanceTimersByTimeAsync(10000);
    await failed;
  });
});

describe('restartObstacle where the system does not show the environment of a process', () => {
  const config = { host: '127.0.0.1', port: 4980 };
  const answer = (status: number, sync = {}) => vi.fn((url: string) => Promise.resolve(
    url.endsWith('/api/sync/status') ? Response.json(sync) : new Response(null, { status })));
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [200, {}, {}, null],
    [401, {}, {}, expect.stringMatching(/needs an API key.*\n.*Where it is set, run: engram stop, then engram start$/)],
    [200, { enabled: false }, {}, null],
    [200, { enabled: true }, { ENGRAM_SYNC_URL: 'postgres://u@host/db' }, null],
    [200, { enabled: true, mode: 'off' }, {}, null],
    [200, { enabled: true }, {}, expect.stringMatching(/ENGRAM_SYNC_URL.*\n.*Where it is set, or here if you turned sync off, run: engram stop/)],
  ])('asks the server itself (%s, sync %j, here %j)', async (status, sync, next, obstacle) => {
    const ask = answer(status, sync);
    vi.stubGlobal('fetch', ask);
    expect(await restartObstacle(null, next, config)).toEqual(obstacle);
    expect(ask).toHaveBeenCalledWith('http://127.0.0.1:4980/api/decay/policy', expect.anything());
  });

  it('takes silence for no answer, not for "no key needed"', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')));
    expect(await restartObstacle(null, {}, config)).toMatch(/does not answer on :4980.*may need an API key/);
  });
});

describe.runIf(process.platform === 'linux' || process.platform === 'darwin')('staleServerPids', () => {
  it('finds the servers that are older than their build, and only those', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "engram stale's ")));
    try {
      const script = path.join(repo, 'packages/mcp/dist/server.js');
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.mkdirSync(path.join(repo, 'apps/server/dist'), { recursive: true });
      for (const file of [script, path.join(repo, 'apps/server/dist/index.js')]) fs.writeFileSync(file, 'setInterval(() => {}, 1000)');
      // Older than a second: ps on macOS rounds the age of a process to one.
      fs.utimesSync(path.join(repo, 'apps/server/dist/index.js'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
      const server = track(spawn('node', ['--no-warnings', script, '--stdio']));
      const other = track(spawn('node', [path.join(repo, 'apps/server/dist/index.js')]));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const built = (ms: number) => fs.utimesSync(script, new Date(Date.now() + ms), new Date(Date.now() + ms));
      built(-60_000);
      expect(staleServerPids(repo)).toEqual([]);
      built(60_000);
      expect(staleServerPids(repo)).toEqual([server.pid]);
      expect(staleServerPids(repo, server.pid)).toEqual([]);
      expect(other.exitCode).toBeNull();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('awaitServerHealthy', () => {
  it('reports healthy when the child stays alive and the API answers', async () => {
    const { port, close } = await listenHealth();
    const child = track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']));
    const result = await awaitServerHealthy(child, '127.0.0.1', port, { attempts: 40, intervalMs: 50 });
    expect(result.healthy).toBe(true);
    expect(result.exited).toBe(false);
    await close();
  });

  it('reports failure (exited) when the child dies before binding', async () => {
    // No health server — child exits immediately with a non-zero code.
    const child = track(spawn(process.execPath, ['-e', 'process.exit(7)']));
    const freePort = 59999;
    const result = await awaitServerHealthy(child, '127.0.0.1', freePort, { attempts: 40, intervalMs: 50 });
    expect(result.healthy).toBe(false);
    expect(result.exited).toBe(true);
    expect(result.exitCode).toBe(7);
  });

  it('stays unhealthy when the child died even though something else answers the port', async () => {
    // `engram update` marks itself degraded off this flag alone, so a foreign
    // process still serving /api/health on the port must not be mistaken for a
    // server that came back up.
    const { port, close } = await listenHealth();
    const child = track(spawn(process.execPath, ['-e', 'process.exit(3)']));
    await new Promise((r) => child.once('exit', r));
    const result = await awaitServerHealthy(child, '127.0.0.1', port, { attempts: 10, intervalMs: 30 });
    expect(result).toEqual({ healthy: false, exited: true, exitCode: 3 });
    await close();
  });

  it('reports failure (not exited) when a live child never becomes healthy', async () => {
    const child = track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']));
    const freePort = 59998; // nothing answers here
    const result = await awaitServerHealthy(child, '127.0.0.1', freePort, { attempts: 3, intervalMs: 30 });
    expect(result.healthy).toBe(false);
    expect(result.exited).toBe(false);
  });
});

describe('verifyServer', () => {
  it('is stopped when the pid is dead', () => {
    expect(verifyServer(2 ** 30, 4901)).toEqual({ state: 'stopped' });
  });

  it.runIf(process.platform === 'linux')('is stopped when the process has ended but nobody has cleared it', async () => {
    // In a container without an init process an ended server keeps its PID for good.
    const parent = track(spawn('sh', ['-c', 'node -e 0 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] }));
    const pid = Number(await new Promise((resolve) => parent.stdout!.once('data', (data) => resolve(String(data)))));
    await expect.poll(() => fs.readFileSync(`/proc/${pid}/stat`, 'utf8'), { timeout: 5000 }).toContain(') Z ');
    expect(pidAlive(pid)).toBe(false);
    expect(verifyServer(pid, 4901, '/checkout/index.js')).toEqual({ state: 'stopped' });
  });

  it.runIf(process.platform === 'linux')('is stopped when the PID now belongs to a process without a command line, as kernel threads are', () => {
    const child = track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']));
    const read = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: string, ...rest: []) =>
      file === `/proc/${child.pid}/cmdline` ? '' : read(file, ...rest)) as typeof fs.readFileSync);
    try {
      expect(verifyServer(child.pid!, 1, '/checkout/index.js')).toEqual({ state: 'stopped' });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('is running when our pid owns the port and unknown when lsof cannot tell', async () => {
    const { port, close } = await listenTcp();
    const result = verifyServer(process.pid, port);
    expect(result.state).toBe(portListenerPid(port) === process.pid ? 'running' : 'unknown');
    await close();
  });

  it('flags port_mismatch: pid alive but another pid owns the port', async () => {
    const { port, close } = await listenTcp(); // owned by this test process
    const other = track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']));
    // Wait for the child to actually be alive.
    await new Promise((r) => setTimeout(r, 100));
    const result = verifyServer(other.pid!, port);
    if (portListenerPid(port) === process.pid) {
      // lsof works here — the alive child does not own the port
      expect(result).toEqual({ state: 'port_mismatch', pid: other.pid, ownerPid: process.pid });
    } else {
      expect(result.state).toBe('unknown');
    }
    await close();
  });
});
