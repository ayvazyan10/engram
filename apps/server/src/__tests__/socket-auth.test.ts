/**
 * Auth coverage for the Socket.io '/neural' namespace (Phase 4, task 4.4).
 *
 * Before this, the namespace had no auth at all: any client that could reach
 * the port received every real-time memory event, even with ENGRAM_API_KEY
 * set on the REST side. `setupRealtime()` (exported from ../index.ts) now
 * gates the namespace with the same `secretsMatch()` timing-safe comparison
 * the REST hook uses, via a Socket.io `use()` middleware checked against
 * `socket.handshake.auth.token`.
 *
 * `start()` itself is not exported and must not be called from tests — its
 * shutdown() path calls `process.exit(0)`, which would kill the whole vitest
 * worker. Instead each suite below builds the app, listens on an
 * OS-assigned port, and calls the exported `setupRealtime()` directly —
 * exercising the exact function start() calls, without process.exit or
 * signal handlers.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import path from 'path';
import { createServer } from 'node:http';
import { Namespace, type Socket } from 'socket.io';
import os from 'os';
import type { AddressInfo } from 'net';
import type { FastifyInstance } from 'fastify';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { cleanupTestDb } from '../test-helpers/cleanupTestDb.js';

const TEST_API_KEY = 'socket-auth-test-key-9f3c2a';

/** Track every client socket opened by a test so afterEach can force-close it. */
const openSockets: ClientSocket[] = [];

/**
 * Open a client socket on '/neural'.
 *
 * `origin` sets a real Origin request header — engine.io-client forwards
 * `extraHeaders` on both the polling handshake and, under Node, the WebSocket
 * upgrade, which is how a browser page's socket looks on the wire.
 */
function connectClient(
  baseUrl: string,
  token?: string,
  origin?: string,
  transports: ('websocket' | 'polling')[] = ['websocket']
): ClientSocket {
  const socket = ioClient(`${baseUrl}/neural`, {
    auth: token === undefined ? {} : { token },
    reconnection: false,
    forceNew: true,
    transports,
    timeout: 5000,
    ...(origin ? { extraHeaders: { Origin: origin } } : {}),
  });
  openSockets.push(socket);
  return socket;
}

/** Resolves with the connect_error, or rejects if the socket connects instead. */
function waitForRejection(socket: ClientSocket): Promise<Error> {
  return new Promise((resolve, reject) => {
    socket.on('connect', () => reject(new Error('expected the connection to be rejected')));
    socket.on('connect_error', (err: Error) => resolve(err));
  });
}

/** Resolves once connected, or rejects with the connect_error otherwise. */
function waitForConnect(socket: ClientSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.on('connect', () => resolve());
    socket.on('connect_error', (err: Error) => reject(err));
  });
}

afterEach(() => {
  while (openSockets.length > 0) {
    openSockets.pop()?.close();
  }
});

describe('Socket.io /neural namespace auth — ENGRAM_API_KEY set', () => {
  const dbPath = path.join(os.tmpdir(), `engram-socket-auth-on-${process.pid}.db`);
  let app: FastifyInstance;
  let brain: typeof import('../index.js')['brain'];
  let baseUrl: string;

  beforeAll(async () => {
    vi.resetModules();
    process.env['ENGRAM_DB_PATH'] = dbPath;
    process.env['ENGRAM_DECAY_INTERVAL'] = '0';
    process.env['ENGRAM_API_KEY'] = TEST_API_KEY;

    const mod = await import('../index.js');
    brain = mod.brain;
    await brain.initialize();
    app = await mod.buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    mod.setupRealtime(app.server);

    const address = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await app?.close();
    try { brain?.shutdown(); } catch { /* best effort */ }
    cleanupTestDb(dbPath);
    delete process.env['ENGRAM_API_KEY'];
  });

  it('rejects a connection with no token', async () => {
    const socket = connectClient(baseUrl);
    const err = await waitForRejection(socket);
    expect(err.message).toMatch(/Unauthorized/);
    expect(socket.connected).toBe(false);
  });

  it('rejects a connection with the wrong token', async () => {
    const socket = connectClient(baseUrl, 'not-the-right-key');
    const err = await waitForRejection(socket);
    expect(err.message).toMatch(/Unauthorized/);
    expect(socket.connected).toBe(false);
  });

  it('accepts a connection with the correct token', async () => {
    const socket = connectClient(baseUrl, TEST_API_KEY);
    await expect(waitForConnect(socket)).resolves.toBeUndefined();
    expect(socket.connected).toBe(true);
  });
});

describe('Socket.io /neural namespace auth — ENGRAM_API_KEY unset', () => {
  const dbPath = path.join(os.tmpdir(), `engram-socket-auth-off-${process.pid}.db`);
  let app: FastifyInstance;
  let brain: typeof import('../index.js')['brain'];
  let baseUrl: string;

  beforeAll(async () => {
    vi.resetModules();
    delete process.env['ENGRAM_API_KEY'];
    process.env['ENGRAM_DB_PATH'] = dbPath;
    process.env['ENGRAM_DECAY_INTERVAL'] = '0';

    const mod = await import('../index.js');
    brain = mod.brain;
    await brain.initialize();
    app = await mod.buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    mod.setupRealtime(app.server);

    const address = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await app?.close();
    try { brain?.shutdown(); } catch { /* best effort */ }
    cleanupTestDb(dbPath);
  });

  it('accepts a connection with no token (backward compatible)', async () => {
    const socket = connectClient(baseUrl);
    await expect(waitForConnect(socket)).resolves.toBeUndefined();
    expect(socket.connected).toBe(true);
  });
});

/**
 * Origin allowlist coverage for the Socket.io handshake.
 *
 * The `cors` option alone never rejected anything: returning `false` from its
 * origin callback only makes the `cors` package omit the CORS headers, and
 * browsers do not apply CORS to WebSocket upgrades in the first place. So any
 * page the user visited could open a socket on '/neural' and read every
 * broadcast memory event. The handshake is now gated by `allowRequest`, which
 * is the one place engine.io actually refuses a connection.
 */
describe('Socket.io handshake Origin allowlist', () => {
  const dbPath = path.join(os.tmpdir(), `engram-socket-origin-${process.pid}.db`);
  const ALLOWED_ORIGIN = 'http://localhost:4902';
  let app: FastifyInstance;
  let brain: typeof import('../index.js')['brain'];
  let baseUrl: string;

  beforeAll(async () => {
    vi.resetModules();
    delete process.env['ENGRAM_API_KEY'];
    process.env['ENGRAM_DB_PATH'] = dbPath;
    process.env['ENGRAM_DECAY_INTERVAL'] = '0';
    process.env['ENGRAM_ALLOWED_ORIGINS'] = ALLOWED_ORIGIN;

    const mod = await import('../index.js');
    brain = mod.brain;
    await brain.initialize();
    app = await mod.buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    mod.setupRealtime(app.server);

    const address = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await app?.close();
    try { brain?.shutdown(); } catch { /* best effort */ }
    cleanupTestDb(dbPath);
    delete process.env['ENGRAM_ALLOWED_ORIGINS'];
  });

  it('refuses a websocket handshake from a disallowed Origin', async () => {
    const socket = connectClient(baseUrl, undefined, 'https://evil.example.com');
    await waitForRejection(socket);
    expect(socket.connected).toBe(false);
  });

  it('refuses a polling handshake from a disallowed Origin', async () => {
    const socket = connectClient(baseUrl, undefined, 'https://evil.example.com', ['polling']);
    await waitForRejection(socket);
    expect(socket.connected).toBe(false);
  });

  it('accepts a handshake from an allowed Origin', async () => {
    const socket = connectClient(baseUrl, undefined, ALLOWED_ORIGIN);
    await expect(waitForConnect(socket)).resolves.toBeUndefined();
    expect(socket.connected).toBe(true);
  });

  it('accepts the page this server served, at its own address (D-08)', async () => {
    const socket = connectClient(baseUrl, undefined, baseUrl);
    await expect(waitForConnect(socket)).resolves.toBeUndefined();
  });

  it('accepts a handshake with no Origin (CLI, MCP, curl)', async () => {
    const socket = connectClient(baseUrl);
    await expect(waitForConnect(socket)).resolves.toBeUndefined();
    expect(socket.connected).toBe(true);
  });
});


describe('Socket.io token type validation without a listener', () => {
  it.each([12345, true, {}, ['key'], { type: 'Buffer', data: [...Buffer.from(TEST_API_KEY)] }].map(token => [token]))(
    'rejects non-string token %j through the registered middleware', async (token) => {
      vi.resetModules();
      process.env['ENGRAM_API_KEY'] = TEST_API_KEY;
      process.env['ENGRAM_DECAY_INTERVAL'] = '0';
      const use = vi.spyOn(Namespace.prototype, 'use');
      const mod = await import('../index.ts');
      const server = createServer();
      try {
        mod.setupRealtime(server);
        const middleware = use.mock.calls[0]![0];
        const next = vi.fn();
        expect(() => middleware({ handshake: { auth: { token } } } as unknown as Socket, next))
          .not.toThrow();
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/Unauthorized/) }));
      } finally {
        mod.io?.close();
        use.mockRestore();
        delete process.env['ENGRAM_API_KEY'];
      }
    }
  );
});
