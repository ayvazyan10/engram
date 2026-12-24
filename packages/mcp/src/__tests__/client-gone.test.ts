/** The built stdio server, when its AI client is killed while tool calls are running. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-client-gone-'));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

it('ends instead of reporting the broken pipe to itself forever', async () => {
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../dist/server.js')], {
    cwd: home, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, HOME: home, ENGRAM_HOME: home, ENGRAM_DB_PATH: path.join(home, 'engram.db'), ENGRAM_GLOBAL_RULES: '0' },
  });
  child.stdin.on('error', () => {});
  const exited = once(child, 'exit');
  await once(child.stderr, 'data');

  // Nobody reads the answers any more, and stderr is just as broken. Stdin
  // stays open, so only the broken pipe can end the server.
  child.stdout.destroy();
  child.stderr.destroy();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gone', version: '1' } } }) + '\n');

  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  const [code] = await exited;
  clearTimeout(timer);
  expect(code).toBe(0);
});
