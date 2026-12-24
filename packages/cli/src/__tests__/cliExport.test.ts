/** `engram export`, `store`, `search` and `init` against a local stand-in for the API. See cliImport.test.ts. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'child_process';
import http from 'http';
import type { AddressInfo } from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';

const CLI = path.join(__dirname, '..', 'cli.ts');
const TSX = path.join(__dirname, '..', '..', 'node_modules', '.bin', 'tsx');

interface Row { id: string; namespace: string | null }

let home: string;
let server: http.Server;
let rows: Row[];
let namespace: string | null;
let requests: string[];
let onRequest: (url: URL) => void;

const engram = (...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(TSX, [CLI, ...args], { env: { ...process.env, ENGRAM_HOME: home }, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

beforeEach(async () => {
  rows = Array.from({ length: 450 }, (_, i) => ({ id: `m${i}`, namespace: null }));
  namespace = null;
  requests = [];
  onRequest = () => {};
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-export-'));
  server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    requests.push(url.pathname);
    onRequest(url);
    // The rules of GET /api/memory and /api/stats in filter mode, or none without a namespace.
    const wanted = url.searchParams.get('global') === 'true' ? null : namespace;
    const listed = namespace ? rows.filter((row) => row.namespace === wanted) : rows;
    const offset = Number(url.searchParams.get('offset'));
    res.end(JSON.stringify(url.pathname === '/api/stats'
      ? { total: rows.length, namespace, namespaceMode: namespace ? 'filter' : 'none' }
      : { memories: listed.slice(offset, offset + Number(url.searchParams.get('limit'))) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    host: '127.0.0.1', port: (server.address() as AddressInfo).port,
  }));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(home, { recursive: true, force: true });
});

const exportedIds = (stdout: string): string[] =>
  (JSON.parse(stdout) as { memories: Row[] }).memories.map((row) => row.id).sort();

describe('export', () => {
  it('includes the global memories a server in filter mode can read', async () => {
    namespace = 'work';
    rows = [{ id: 'project', namespace: 'work' }, { id: 'global', namespace: null }];
    const result = await engram('export');
    expect(result.status).toBe(0);
    expect(exportedIds(result.stdout)).toEqual(['global', 'project']);
  });

  it('starts over when a memory is archived between two pages', async () => {
    onRequest = (url) => {
      if (url.searchParams.get('offset') !== '200') return;
      rows = rows.filter((row) => row.id !== 'm5');
      onRequest = () => {};
    };
    const result = await engram('export');
    expect(result.status).toBe(0);
    expect(exportedIds(result.stdout)).toEqual(rows.map((row) => row.id).sort());
  });

  it('says so when the store never stands still', async () => {
    onRequest = (url) => { if (url.pathname === '/api/stats') rows = rows.slice(1); };
    const result = await engram('export');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('kept changing');
    expect(JSON.parse(result.stdout)).toHaveProperty('memories');
  });
});

describe('numbers', () => {
  it.each([
    ['store', 'x', '--importance', 'high'], ['store', 'x', '--importance', '0,8'], ['store', 'x', '--importance', '1.5'],
    ['store', 'x', '--importance', ''], ['search', 'x', '--threshold', 'abc'],
  ])('refuses %s %s %s "%s" before asking the server', async (...args) => {
    const result = await engram(...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('between 0 and 1');
    expect(requests).toEqual([]);
  });
});

describe('init', () => {
  it('writes into a .clinerules folder and goes on with the other clients', async () => {
    fs.mkdirSync(path.join(home, '.clinerules'));
    expect((await engram('init')).status).toBe(0);
    expect(fs.readFileSync(path.join(home, '.clinerules', 'engram.md'), 'utf8')).toContain('# Memory (Engram)');
    expect(fs.existsSync(path.join(home, 'AGENTS.md'))).toBe(true);
    expect((await engram('init', '--client', 'cline')).stdout).toContain('already has Engram instructions');
  });
});
