/**
 * Server lifecycle helpers for the Engram CLI.
 *
 * Kept free of process.exit / console side effects so the start / restart /
 * status commands can share the logic and it stays unit-testable.
 */

import net from 'net';
import path from 'path';
import fs, { statSync } from 'fs';
import childProcess, { execFileSync } from 'child_process';
import type { ChildProcess } from 'child_process';
import { createRequire } from 'node:module';

/** What `ps -eo pid=,etime=,args=` prints, read from /proc: small containers have no ps. */
function linuxProcesses(): string {
  const uptime = Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
  return fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    try {
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trimEnd();
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      // The 22nd field: when it started, in hundredths of a second since the computer did.
      const seconds = Math.max(0, uptime - Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) / 100);
      return [`${pid} ${Math.floor(seconds / 60)}:${Math.floor(seconds % 60)} ${args}`];
    } catch {
      return []; // It ended meanwhile.
    }
  }).join('\n');
}

export interface RunningProcess {
  pid: number;
  /** When it started, in ms since 1970. */
  startedAt: number;
  args: string;
}

/** What node runs in this command line: its script and the arguments after it. */
const nodeScript = (args: string): string | undefined =>
  /^(?:\S*\/)?node(?:js)?\s+(?:--[\w-]+(?:=\S+)?\s+)*(?:--\s+)?(.+)$/.exec(args)?.[1];

function runningProcesses(): RunningProcess[] {
  const output = process.platform === 'linux' ? linuxProcesses() : execFileSync('ps', ['-eo', 'pid=,etime=,args=', '-ww'], {
    encoding: 'utf8', timeout: 1500, maxBuffer: 16 * 1024 * 1024,
  });
  const now = Date.now();
  return output.split('\n').flatMap((line) => {
    // ps etime is [[DD-]HH:]MM:SS on both Linux and macOS.
    const row = /^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.+)$/.exec(line);
    if (!row) return [];
    const [, pid, days, hours, minutes, seconds, args] = row;
    const totalHours = Number(days ?? 0) * 24 + Number(hours ?? 0);
    const elapsed = (totalHours * 60 + Number(minutes)) * 60 + Number(seconds);
    return [{ pid: Number(pid), startedAt: now - elapsed * 1000, args: args! }];
  });
}

/** Direct node invocations of the checkout's entrypoints that predate their build. */
export function staleServerPids(repoPath: string, restartedPid?: number): number[] {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return [];
  const scripts = ['packages/mcp/dist/server.js', 'apps/server/dist/index.js'].map(
    script => path.resolve(repoPath, script),
  );
  return runningProcesses().filter(({ pid, startedAt, args }) => {
    if (pid === restartedPid) return false;
    const invoked = nodeScript(args);
    const script = scripts.find(file => invoked === file || invoked?.startsWith(file + ' '));
    return script !== undefined && startedAt < statSync(script).mtimeMs;
  }).map(({ pid }) => pid);
}

/** lsof exits with 1 when it finds nothing for one of the things it was asked. Null: it cannot run here. */
function lsof(...args: string[]): string | null {
  try {
    return execFileSync('lsof', args, processLookupOptions);
  } catch (err) {
    const { status, stdout } = err as { status?: number; stdout?: string };
    return status === 1 ? stdout ?? '' : null;
  }
}

export interface DatabaseUser extends RunningProcess {
  /** The folder it works in, which for an AI app is the project. */
  cwd?: string;
}

/** The other processes that have this file open. Null where nothing tells, as on Windows. */
export function processesUsing(file: string): DatabaseUser[] | null {
  const folders = new Map<number, string | undefined>();
  if (process.platform === 'linux') {
    const real = fs.realpathSync(file);
    for (const pid of fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
      try {
        const open = fs.readdirSync(`/proc/${pid}/fd`).some((fd) => {
          try { return fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === real; } catch { return false; }
        });
        if (open) folders.set(Number(pid), fs.readlinkSync(`/proc/${pid}/cwd`));
      } catch { /* Another user's process, or it ended meanwhile. */ }
    }
  } else {
    const pids = process.platform === 'darwin' ? lsof('-t', '--', file) : null;
    if (pids === null) return null;
    for (const pid of pids.split(/\s+/).filter(Boolean)) folders.set(Number(pid), undefined);
    // Prints a line p<pid> and a line n<folder> for each.
    const found = folders.size > 0 ? lsof('-a', '-d', 'cwd', '-Fn', '-p', [...folders.keys()].join(',')) ?? '' : '';
    for (const [, pid, cwd] of found.matchAll(/^p(\d+)\n(?:f.*\n)?n(.*)$/gm)) folders.set(Number(pid), cwd);
  }
  folders.delete(process.pid);
  return folders.size === 0 ? [] : runningProcesses().filter(({ pid }) => folders.has(pid))
    .map((found) => ({ ...found, cwd: folders.get(found.pid) }));
}

/** The @engram-ai-memory/core that a program loaded, by its command line. Undefined when that does not lead to one. */
export function coreOf(args: string, cwd = '/'): string | undefined {
  // Its arguments follow the script, and both may hold spaces: try the whole, then without the last word, and so on.
  for (let script = nodeScript(args) ?? ''; script; script = script.slice(0, Math.max(0, script.lastIndexOf(' ')))) {
    try {
      return createRequire(fs.realpathSync(path.resolve(cwd, script))).resolve('@engram-ai-memory/core');
    } catch { /* No such file, or not a part of Engram. */ }
  }
  return undefined;
}

/** 0.0.0.0 / :: are bind addresses, not connectable — map them to loopback. */
export function connectHost(host: string): string {
  return host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
}

export function serverUrl(host: string, port: number): string {
  const address = connectHost(host);
  return `http://${address.includes(':') ? `[${address}]` : address}:${port}`;
}

/** True if the given PID is alive (signal-0 probe). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // An ended process keeps its PID until its parent clears it. A container without an init process never does.
    return !fs.readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ');
  } catch {
    return true; // No /proc, as on macOS and Windows.
  }
}

/** Resolve whether something is accepting TCP connections on host:port. */
export function isPortOpen(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, connectHost(host));
  });
}

/** A value we are willing to ask the operating system about. */
export function isValidPort(port: unknown): port is number {
  return Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535;
}

const processLookupOptions = { encoding: 'utf8', timeout: 3000, stdio: 'pipe' } as const;

interface SystemdService {
  unit: string;
  scope: string[];
}

function mainPid({ unit, scope }: SystemdService): number {
  const value = childProcess.execFileSync('systemctl', [...scope, 'show', unit, '-p', 'MainPID', '--value'], processLookupOptions);
  return /^\d+$/.test(value.trim()) ? Number(value) : 0;
}

/** A service running `engram start --foreground` has the CLI as its main process and the server as its child. */
function foregroundCliPid(pid: number): number | null {
  const parent = Number(/^PPid:\s*(\d+)$/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]);
  if (!parent) return null;
  const args = fs.readFileSync(`/proc/${parent}/cmdline`, 'utf8').split('\0');
  return args.includes('start') && (args.includes('--foreground') || args.includes('-f')) ? parent : null;
}

/** A detached server may have inherited a terminal's or another service's cgroup. */
export function systemdServiceForPid(pid: number): SystemdService | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const groups = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8');
    const group = groups.split('\n').find(line => /^(?:0::|\d+:name=systemd:)\//.test(line));
    const parts = group?.split('/').slice(1) ?? [];
    while (parts.length && !parts.at(-1)?.endsWith('.service')) parts.pop();
    const unit = parts.pop();
    if (!unit || !/^(?!-)[\w.@:\\-]+\.service$/.test(unit)) return null;
    const user = parts.some(part => /^user@\d+\.service$/.test(part));
    const service = { unit, scope: user ? ['--user'] : [] };
    const main = mainPid(service);
    return main > 0 && (main === pid || main === foregroundCliPid(pid)) ? service : null;
  } catch {
    return null;
  }
}

/** Type=simple can return before listen(). Leave the pidfile to the service. */
export async function restartSystemdServer(service: SystemdService, host: string, port: number): Promise<number> {
  const args = [...service.scope, 'restart', service.unit];
  try {
    childProcess.execFileSync('systemctl', args, { stdio: 'pipe', timeout: 30000 });
    const result = await awaitServerHealthy(null, host, port, { attempts: 20 });
    const pid = result.healthy && mainPid(service);
    if (pid) return pid;
  } catch {
    // A failed or timed-out restart may still leave a server running.
  }
  throw new Error('could not confirm server restart — run systemctl ' + args.join(' '));
}

/**
 * PID of the process listening on a TCP port, or null when it can't be
 * determined (nothing listening, or the OS lookup is unavailable).
 *
 * `execFileSync` with an argv array, never `execSync` with a command string.
 * The port arrives from ~/.engram/config.json, and a config holding
 * `"port": "1; touch /tmp/pwned #"` used to run that command through a shell on
 * every `engram status`. The range check is the second half of the same fix:
 * nothing that is not a port is worth asking about.
 */
export function portListenerPid(port: number): number | null {
  if (!isValidPort(port)) return null;
  try {
    const out = process.platform === 'win32'
      ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-NetTCPConnection -LocalPort ${port} -State Listen).OwningProcess`], processLookupOptions)
      : execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], processLookupOptions);
    const first = out.split(/\s+/).filter(Boolean)[0];
    if (!first) return null;
    const pid = parseInt(first, 10);
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** The environment a running process was started with. Only Linux shows it: null elsewhere. */
export function startedWith(pid: number): NodeJS.ProcessEnv | null {
  try {
    return Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean)
      .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
  } catch {
    return null;
  }
}

/**
 * Why the running server must not be replaced by one with the environment `next`, or null.
 * Without the key everybody who can reach the port could read it. Without the address or
 * the passphrase cloud sync would stop.
 */
export async function restartObstacle(
  started: NodeJS.ProcessEnv | null, next: NodeJS.ProcessEnv, { host, port }: { host: string; port: number },
): Promise<string | null> {
  const restart = 'run: engram stop, then engram start';
  const needsKey = `it needs an API key that ENGRAM_API_KEY does not hold here.\n      Where it is set, ${restart}`;
  // The old address may have come from either. Nobody can tell one that was removed from one that is missing here.
  const needsAddress = 'it syncs, but neither config.json nor ENGRAM_SYNC_URL names the address here.\n'
    + `      Where it is set, or here if you turned sync off, ${restart}`;
  if (started) {
    const missing = (name: string): boolean => Boolean(started[name]) && started[name] !== next[name];
    if (missing('ENGRAM_API_KEY')) return needsKey;
    if (!next['ENGRAM_SYNC_URL']) return started['ENGRAM_SYNC_URL'] && started['ENGRAM_SYNC_MODE'] !== 'off' ? needsAddress : null;
    return missing('ENGRAM_SYNC_ENCRYPTION_KEY')
      ? `its cloud sync needs a passphrase that ENGRAM_SYNC_ENCRYPTION_KEY does not hold here.\n      Where it is set, ${restart}` : null;
  }
  const key = next['ENGRAM_API_KEY'];
  const ask = (route: string): Promise<Response> => fetch(serverUrl(host, port) + route, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(10_000),
  });
  try {
    if ((await ask('/api/decay/policy')).status === 401) return needsKey;
    const { enabled, mode } = await (await ask('/api/sync/status')).json() as { enabled?: boolean; mode?: string };
    return enabled && mode !== 'off' && !next['ENGRAM_SYNC_URL'] ? needsAddress : null;
  } catch {
    // Not "no key needed": the port may have changed since the server started, or it is busy.
    return `it does not answer on :${port}, so it may need an API key.\n      Where it is set, ${restart}`;
  }
}

export interface StartupResult {
  healthy: boolean;
  exited: boolean;
  exitCode: number | null;
}

/**
 * Wait until a restarted server answers GET /api/health with 2xx. Aborts
 * early if the child process dies first (bind failure / crash), so a foreign
 * process already holding the port can't be mistaken for a successful start.
 * A service manager owns its own child, so only poll the API in that case.
 */
export async function awaitServerHealthy(
  child: ChildProcess | null,
  host: string,
  port: number,
  opts: { attempts?: number; intervalMs?: number } = {},
): Promise<StartupResult> {
  const attempts = opts.attempts ?? 30;
  const intervalMs = opts.intervalMs ?? 500;
  const url = `${serverUrl(host, port)}/api/health`;

  const hasExited = (): boolean => child !== null && (child.exitCode !== null || child.signalCode !== null);

  for (let i = 0; i < attempts; i++) {
    if (child && hasExited()) return { healthy: false, exited: true, exitCode: child.exitCode };
    await new Promise((r) => setTimeout(r, intervalMs));
    if (child && hasExited()) return { healthy: false, exited: true, exitCode: child.exitCode };
    try {
      const res = await fetch(url, child ? undefined : { signal: AbortSignal.timeout(1000) });
      if (res.ok) return { healthy: true, exited: false, exitCode: null };
    } catch {
      // not accepting connections yet — keep polling
    }
  }

  return { healthy: false, exited: hasExited(), exitCode: child?.exitCode ?? null };
}

export type ServerLiveness =
  | { state: 'stopped' }
  | { state: 'running'; pid: number }
  | { state: 'unknown'; pid: number }
  | { state: 'port_mismatch'; pid: number; ownerPid: number };

/** A managed child can still be starting, before it owns a listening socket. */
export function verifyServer(pid: number, port: number, serverScript?: string): ServerLiveness {
  if (!pidAlive(pid)) return { state: 'stopped' };
  const owner = portListenerPid(port);
  if (serverScript) {
    try {
      const args = process.platform === 'win32'
        ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`], processLookupOptions)
        // Small containers have no ps.
        : process.platform === 'linux' ? fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
          : execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'args='], processLookupOptions);
      // Kernel threads have no command line. After a restart of the computer one of them can hold the recorded PID.
      if (!args && process.platform === 'linux') return { state: 'stopped' };
      if (args.trim()) {
        const command = /^(?:"([^"]+)"|(\S+))\s+(.+)$/.exec(args.trim());
        const executable = path.basename(command?.[1] ?? command?.[2] ?? '');
        const script = command?.[3]?.replace(/^"(.*)"$/, '$1');
        if (!/^node(?:js)?(?:\.exe)?$/i.test(executable) || script !== serverScript) return { state: 'stopped' };
        if (owner === null) return { state: 'running', pid };
      }
    } catch { /* Process arguments unavailable. Use the listener's owner. */ }
  }
  if (owner !== null && owner !== pid) return { state: 'port_mismatch', pid, ownerPid: owner };
  return owner === pid ? { state: 'running', pid } : { state: 'unknown', pid };
}
