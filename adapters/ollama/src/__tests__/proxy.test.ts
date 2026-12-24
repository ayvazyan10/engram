/**
 * Process-level tests for the proxy entrypoint.
 *
 * proxy.ts binds a socket on import, so it is exercised the way a user runs it:
 * spawned as its own process. That is also the only way to assert the two
 * properties that matter most here — that a hostile request does not *kill* the
 * process, and that a failure to bind exits non-zero.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';

const PROXY_ENTRY = path.resolve(process.cwd(), 'src/proxy.ts');
const TSX = path.resolve(process.cwd(), 'node_modules/.bin/tsx');

/** A port nothing listens on — used to make Engram recall fail fast. */
const DEAD_PORT = 1;

interface RunningProxy {
  readonly child: ChildProcess;
  readonly port: number;
  readonly output: () => string;
}

const children: ChildProcess[] = [];
const servers: net.Server[] = [];

afterEach(async () => {
  await Promise.all(
    children.splice(0).map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
          const timer = setTimeout(resolve, 2000);
          timer.unref();
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          // tsx runs the proxy as its own child, so killing only the wrapper
          // orphans the proxy. detached:true made the wrapper a process-group
          // leader; kill the whole group.
          try {
            if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        })
    )
  );
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/** Start a stub server on an ephemeral port and return its base URL. */
function startHttp(handler: http.RequestListener): Promise<string> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

/** Wait for an async condition without depending on real-time sleeps. */
async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('condition was not met before the deadline');
}

/** A stub that answers like Ollama, so the proxy has somewhere to forward to. */
function startUpstream(): Promise<string> {
  return startHttp((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"message":{"role":"assistant","content":"pong"},"done":true}');
    });
  });
}

interface SeenUpstreamRequest {
  readonly method: string | undefined;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

/**
 * An OpenAI-compatible stub mounted under /api, the shape OpenRouter uses.
 * It records each request so tests can inspect what the proxy forwarded.
 */
function startOpenAIUpstream(): Promise<{ url: string; seen: SeenUpstreamRequest[] }> {
  const seen: SeenUpstreamRequest[] = [];
  return startHttp((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      seen.push({
        method: req.method,
        path: req.url ?? '',
        authorization: req.headers.authorization,
        body,
      });

      if (req.method === 'GET' && req.url === '/api/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"object":"list","data":[{"id":"fake-model","object":"model"}]}');
        return;
      }

      if ((JSON.parse(body) as { stream?: boolean }).stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"po"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"ng"},"finish_reason":"stop"}]}\n\n');
        res.end('data: [DONE]\n\n');
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"choices":[{"message":{"role":"assistant","content":"pong"},"finish_reason":"stop"}]}');
    });
  }).then((url) => ({ url: `${url}/api`, seen }));
}

type SpawnedProxy = Omit<RunningProxy, 'port'>;

function spawnProxy(env: Record<string, string>): SpawnedProxy {
  const child = spawn(TSX, [PROXY_ENTRY], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  children.push(child);

  let output = '';
  child.stdout?.on('data', (c: Buffer) => { output += c.toString(); });
  child.stderr?.on('data', (c: Buffer) => { output += c.toString(); });

  return { child, output: () => output };
}

/**
 * Start the proxy on an ephemeral port and read back the port it bound.
 *
 * Choosing a port in the test — bind a probe, close it, hand the number to a
 * child that binds it milliseconds later — leaves a window in which anything
 * else on the machine can claim it. Under `turbo run test` several suites
 * compete for ports and that window is wide enough to lose. Asking for :0 lets
 * the kernel assign the port to the process that actually holds it, so there is
 * no window at all; the banner is printed from inside the `listen` callback, so
 * seeing it means the socket is already accepting.
 */
async function startProxy(env: Record<string, string>): Promise<RunningProxy> {
  const spawned = spawnProxy({ OLLAMA_PROXY_PORT: '0', ...env });
  const deadline = Date.now() + 15000;

  while (Date.now() < deadline) {
    const port = /Listening:\s+http:\/\/[^\s:]+:(\d+)/.exec(spawned.output())?.[1];
    if (port !== undefined) return { ...spawned, port: parseInt(port, 10) };
    if (spawned.child.exitCode !== null) {
      throw new Error(`proxy exited with code ${spawned.child.exitCode}: ${spawned.output()}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`proxy never reported a listen address: ${spawned.output()}`);
}

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(2000);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false));
    socket.on('error', () => done(false));
  });
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

/** POST to the proxy; a killed proxy surfaces as a socket error, not a status. */
function post(
  port: number,
  urlPath: string,
  body: string | Buffer,
  host = '127.0.0.1',
  headers: Record<string, string> = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const req = http.request(
      {
        host,
        port,
        path: urlPath,
        method: 'POST',
        agent: false,
        headers: { 'content-length': payload.length, ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

/** GET from the proxy, using the same reply shape as `post`. */
function get(port: number, urlPath: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method: 'GET', agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/** The first non-internal IPv4 address, i.e. how a LAN peer would reach us. */
function externalIPv4(): string | null {
  for (const nics of Object.values(os.networkInterfaces())) {
    for (const nic of nics ?? []) {
      if (nic.family === 'IPv4' && !nic.internal) return nic.address;
    }
  }
  return null;
}

async function startProxyForChat(extra: Record<string, string> = {}): Promise<RunningProxy> {
  const upstream = await startUpstream();
  return startProxy({
    OLLAMA_TARGET: upstream,
    ENGRAM_API: `http://127.0.0.1:${DEAD_PORT}`,
    ...extra,
  });
}

describe('malformed chat bodies', () => {
  it('answers 400 for a null body and keeps serving', async () => {
    const proxy = await startProxyForChat();

    // `curl -X POST /api/chat -d 'null'` used to kill the process: JSON.parse
    // returns null, the cast to Record<string, unknown> lies, and the deref
    // throws inside an async 'end' listener that nothing catches.
    const rejected = await post(proxy.port, '/api/chat', 'null');
    expect(rejected.status).toBe(400);

    expect(proxy.child.exitCode, 'proxy died on a one-line request').toBeNull();

    const ok = await post(
      proxy.port,
      '/api/chat',
      JSON.stringify({ model: 'llama', messages: [{ role: 'user', content: 'ping' }] })
    );
    expect(ok.status).toBe(200);
    expect(ok.body).toContain('pong');
  });

  it('answers 400 for malformed message entries and keeps serving', async () => {
    const proxy = await startProxyForChat();

    for (const payload of [
      '{"messages":[null]}',
      '{"messages":[{"role":"user","content":[null]}]}',
      '{"messages":"not-an-array"}',
      '"just a string"',
    ]) {
      const reply = await post(proxy.port, '/api/chat', payload);
      expect(reply.status, payload).toBe(400);
      expect(proxy.child.exitCode, payload).toBeNull();
    }

    const ok = await post(proxy.port, '/api/chat', JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }));
    expect(ok.status).toBe(200);
  });
});

describe('request body limit', () => {
  it('answers 413 instead of buffering an unbounded body', async () => {
    const proxy = await startProxyForChat({ ENGRAM_MAX_BODY_BYTES: '1024' });

    // The old handler pushed every chunk into an array with no cap, so
    // `--data-binary @/dev/zero` grew RSS until the process was killed.
    const reply = await post(proxy.port, '/api/chat', Buffer.alloc(256 * 1024, 0x41)).catch(
      (err: Error) => err
    );

    // A 413 followed by a dropped socket is also an acceptable outcome for a
    // client that is still uploading; what must not happen is a 200.
    if (reply instanceof Error) {
      expect(reply.message).toMatch(/ECONNRESET|socket hang up|EPIPE/);
    } else {
      expect(reply.status).toBe(413);
    }
    expect(proxy.child.exitCode).toBeNull();

    const ok = await post(proxy.port, '/api/chat', JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }));
    expect(ok.status).toBe(200);
  });
});

describe('requests that are not chats', () => {
  it.each([
    ['POST', { 'content-length': String(256 * 1024) }],
    ['POST', { 'transfer-encoding': 'chunked' }],
    ['DELETE', { 'transfer-encoding': 'chunked' }],
  ])('passes a %s body above the chat limit through with %j', async (method, headers) => {
    const upstream = await startHttp((req, res) => {
      let size = 0;
      req.on('data', (c: Buffer) => { size += c.length; });
      req.on('end', () => res.writeHead(201).end(JSON.stringify({ size, method: req.method, length: req.headers['content-length'] })));
    });
    const proxy = await startProxy({ ENGRAM_UPSTREAM: upstream, ENGRAM_API: `http://127.0.0.1:${DEAD_PORT}`, ENGRAM_MAX_BODY_BYTES: '1024' });

    const reply = await new Promise<Reply>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/api/blobs/sha256:abc', method, agent: false, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject);
      req.end(Buffer.alloc(256 * 1024, 0x41));
    });

    expect(reply.status).toBe(201);
    expect(JSON.parse(reply.body)).toEqual({ size: 256 * 1024, method, length: (headers as Record<string, string>)['content-length'] });
  });
});

describe('listen host', () => {
  const external = externalIPv4();

  it.skipIf(external === null)('binds loopback only by default', async () => {
    const proxy = await startProxyForChat();

    expect(await canConnect('127.0.0.1', proxy.port)).toBe(true);
    // Previously `proxy.listen(PORT)` bound *:11435, so any LAN peer could
    // drive the user's GPU through an unauthenticated proxy.
    expect(await canConnect(external as string, proxy.port), 'proxy is reachable off-host').toBe(false);
    expect(proxy.output()).toContain('ENGRAM_PROXY_HOST');
  });

  it.skipIf(external === null)('binds wider when ENGRAM_PROXY_HOST opts in', async () => {
    const proxy = await startProxyForChat({ ENGRAM_PROXY_HOST: '0.0.0.0' });

    expect(await canConnect(external as string, proxy.port)).toBe(true);
    const ok = await post(
      proxy.port,
      '/api/chat',
      JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }),
      external as string
    );
    expect(ok.status).toBe(200);
  });
});

describe('empty ENGRAM_PROXY_HOST', () => {
  const external = externalIPv4();

  it.skipIf(external === null)('still binds loopback only', async () => {
    // The read was `process.env['ENGRAM_PROXY_HOST'] ?? DEFAULT_LISTEN_HOST`,
    // and `??` only falls back for an ABSENT variable. An empty string — what a
    // templating host produces for an untouched optional field, and what has
    // already cost this project the extension's database path, the namespace
    // mode and the API key — reached `listen(port, '')`, which binds every
    // interface. The default that exists precisely to keep an unauthenticated
    // proxy off the LAN was defeated by leaving a field blank.
    const proxy = await startProxyForChat({ ENGRAM_PROXY_HOST: '' });

    expect(await canConnect('127.0.0.1', proxy.port)).toBe(true);
    expect(await canConnect(external as string, proxy.port), 'proxy is reachable off-host').toBe(false);
    // The banner must also report the default, not a blank host.
    expect(proxy.output()).toContain('http://127.0.0.1:');
  });
});

describe('invalid configuration', () => {
  it('exits non-zero for a body cap parseInt would have turned into NaN', async () => {
    // `parseInt('10mb')` is 10 and `parseInt('lots')` is NaN; `size > NaN` is
    // false for every size, so a malformed value did not raise the cap, it
    // deleted it — while the startup banner still printed a limit.
    const proxy = spawnProxy({
      OLLAMA_PROXY_PORT: '0',
      ENGRAM_MAX_BODY_BYTES: 'lots',
      ENGRAM_API: `http://127.0.0.1:${DEAD_PORT}`,
    });

    const code = await new Promise<number | null>((resolve) => proxy.child.on('exit', resolve));
    expect(code).toBe(1);
    expect(proxy.output()).toContain('ENGRAM_MAX_BODY_BYTES');
    expect(proxy.output()).toContain('Refusing to start');
  });

  it('exits non-zero for a port that is not a port', async () => {
    const proxy = spawnProxy({
      OLLAMA_PROXY_PORT: 'eleven-thousand',
      ENGRAM_API: `http://127.0.0.1:${DEAD_PORT}`,
    });

    const code = await new Promise<number | null>((resolve) => proxy.child.on('exit', resolve));
    expect(code).toBe(1);
    expect(proxy.output()).toContain('OLLAMA_PROXY_PORT');
  });

  it('starts anyway for a malformed tuning knob, warning on stderr', async () => {
    // ENGRAM_MAX_TOKENS bounds how much recalled context is injected: a wrong
    // value costs context, not safety, so the documented default applies and
    // the operator is told. A dead proxy would be the worse answer.
    const proxy = await startProxyForChat({ ENGRAM_MAX_TOKENS: 'plenty' });

    expect(proxy.child.exitCode).toBeNull();
    expect(proxy.output()).toContain('ENGRAM_MAX_TOKENS');
    expect(proxy.output()).toContain('using the default (1500)');
  });
});

describe('listen failure', () => {
  it('exits non-zero when the port is already taken', async () => {
    const blocker = net.createServer();
    servers.push(blocker);
    // Bind first, then read the port back: the blocker never lets go of it, so
    // the port really is taken when the proxy tries for it.
    const port = await new Promise<number>((resolve) => {
      blocker.listen(0, '127.0.0.1', () => resolve((blocker.address() as AddressInfo).port));
    });

    const proxy = spawnProxy({
      OLLAMA_PROXY_PORT: String(port),
      ENGRAM_API: `http://127.0.0.1:${DEAD_PORT}`,
    });

    // An idle process that then exits 0 tells a supervisor everything is fine.
    const code = await new Promise<number | null>((resolve) => proxy.child.on('exit', resolve));
    expect(code).toBe(1);
    expect(proxy.output()).toContain('EADDRINUSE');
  });
});

describe('Engram API credentials', () => {
  it('sends ENGRAM_API_KEY as X-API-Key on recall and store', async () => {
    const seen: Array<{ path: string; key: string | undefined }> = [];
    const engram = await startHttp((req, res) => {
      seen.push({ path: req.url ?? '', key: req.headers['x-api-key'] as string | undefined });
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(req.url === '/api/recall' ? '{"context":"remembered"}' : '{}');
      });
    });
    const upstream = await startUpstream();
    const proxy = await startProxy({
      OLLAMA_TARGET: upstream,
      ENGRAM_API: engram,
      ENGRAM_API_KEY: 'secret-key',
    });

    const reply = await post(
      proxy.port,
      '/api/chat',
      JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] })
    );
    expect(reply.status).toBe(200);
    await waitUntil(() => seen.some((s) => s.path === '/api/memory'));

    // Without the header the server rejects every call and memory silently
    // stops working while the proxy still answers normally.
    expect(seen.find((s) => s.path === '/api/recall')?.key).toBe('secret-key');
    expect(seen.find((s) => s.path === '/api/memory')?.key).toBe('secret-key');
  });

  it('logs only the first non-OK Engram response status', async () => {
    const engram = await startHttp((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(401);
        res.end('unauthorized');
      });
    });
    const upstream = await startUpstream();
    const proxy = await startProxy({
      OLLAMA_TARGET: upstream,
      ENGRAM_API: engram,
      ENGRAM_API_KEY: 'wrong-key',
    });

    await post(proxy.port, '/api/chat', JSON.stringify({ messages: [{ role: 'user', content: 'one' }] }));
    await post(proxy.port, '/api/chat', JSON.stringify({ messages: [{ role: 'user', content: 'two' }] }));

    await waitUntil(() => proxy.output().includes('HTTP 401'));
    await new Promise((r) => setTimeout(r, 100));
    expect(proxy.output().match(/HTTP 401/g)).toHaveLength(1);
  });
});

describe('client disconnect during recall', () => {
  it('does not dispatch to Ollama when the client is already gone', async () => {
    let recallStarted = false;
    const engram = await startHttp((req, res) => {
      req.resume();
      req.on('end', () => {
        recallStarted = true;
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"context":"slow"}');
        }, 400);
      });
    });

    let upstreamHits = 0;
    const upstream = await startHttp((req, res) => {
      upstreamHits += 1;
      req.resume();
      req.on('end', () => res.end('{}'));
    });

    const proxy = await startProxy({ OLLAMA_TARGET: upstream, ENGRAM_API: engram });
    const client = http.request({
      host: '127.0.0.1',
      port: proxy.port,
      path: '/api/chat',
      method: 'POST',
      agent: false,
    });
    client.on('error', () => {});
    client.end(JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }));

    await waitUntil(() => recallStarted);
    client.destroy();
    await new Promise((r) => setTimeout(r, 600));

    // The recall await used to finish after the hang-up and still send the
    // request upstream, spending GPU time for an answer nobody could read.
    expect(upstreamHits).toBe(0);
    expect(proxy.child.exitCode).toBeNull();
  });
});

describe('tool-call retry eligibility', () => {
  const TOOLS = [{ type: 'function', function: { name: 'get_weather', parameters: {} } }];

  it('does not retry a text answer that follows a tool result', async () => {
    let hits = 0;
    const upstream = await startHttp((req, res) => {
      hits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"message":{"role":"assistant","content":"the final answer"},"done":true}');
      });
    });
    const proxy = await startProxy({
      OLLAMA_TARGET: upstream,
      ENGRAM_API: `http://127.0.0.1:${DEAD_PORT}`,
    });

    const reply = await post(
      proxy.port,
      '/api/chat',
      JSON.stringify({
        messages: [
          { role: 'user', content: 'what is the weather?' },
          { role: 'assistant', content: null, tool_calls: [{ function: { name: 'get_weather' } }] },
          { role: 'tool', content: '{"temp":20}' },
        ],
        tools: TOOLS,
      })
    );

    expect(reply.status).toBe(200);
    expect(reply.body).toContain('the final answer');
    expect(hits).toBe(1);
  });

  it('does not retry when tool_choice is "none"', async () => {
    let hits = 0;
    const upstream = await startHttp((req, res) => {
      hits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"choices":[{"message":{"content":"plain answer"},"finish_reason":"stop"}]}');
      });
    });
    const proxy = await startProxy({
      OLLAMA_TARGET: upstream,
      ENGRAM_API: `http://127.0.0.1:${DEAD_PORT}`,
    });

    const reply = await post(
      proxy.port,
      '/v1/chat/completions',
      JSON.stringify({
        messages: [{ role: 'user', content: 'hello' }],
        tools: TOOLS,
        tool_choice: 'none',
      })
    );

    expect(reply.status).toBe(200);
    expect(reply.body).toContain('plain answer');
    expect(hits).toBe(1);
  });

  it('still retries when the user asks and tools are allowed', async () => {
    let hits = 0;
    const upstream = await startHttp((req, res) => {
      hits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          hits === 1
            ? '{"message":{"role":"assistant","content":"I will answer in prose"},"done":true}'
            : '{"message":{"role":"assistant","content":"tool result"},"done":true}'
        );
      });
    });
    const proxy = await startProxy({
      OLLAMA_TARGET: upstream,
      ENGRAM_API: `http://127.0.0.1:${DEAD_PORT}`,
    });

    const reply = await post(
      proxy.port,
      '/api/chat',
      JSON.stringify({
        messages: [{ role: 'user', content: 'use the tool' }],
        tools: TOOLS,
      })
    );

    expect(reply.status).toBe(200);
    expect(reply.body).toContain('tool result');
    expect(hits).toBe(2);
  });
});

describe('OpenAI-compatible upstream', () => {
  it('injects memory, forwards Authorization, streams SSE and proxies /v1/models', async () => {
    const upstream = await startOpenAIUpstream();
    const engram = await startHttp((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(req.url === '/api/recall' ? '{"context":"remembered facts"}' : '{}');
      });
    });
    const proxy = await startProxy({ ENGRAM_UPSTREAM: upstream.url, ENGRAM_API: engram });

    const reply = await post(
      proxy.port,
      '/v1/chat/completions',
      JSON.stringify({ model: 'fake', messages: [{ role: 'user', content: 'hello' }] }),
      '127.0.0.1',
      { authorization: 'Bearer client-key' }
    );
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('pong');

    const plain = upstream.seen.find((r) => r.path === '/api/v1/chat/completions');
    expect(plain).toBeDefined();
    const forwarded = JSON.parse(plain!.body) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(forwarded.messages[0]).toEqual({ role: 'system', content: 'remembered facts' });
    expect(plain!.authorization).toBe('Bearer client-key');

    const streamed = await post(
      proxy.port,
      '/v1/chat/completions',
      JSON.stringify({ model: 'fake', stream: true, messages: [{ role: 'user', content: 'stream' }] }),
      '127.0.0.1',
      { authorization: 'Bearer client-key' }
    );
    expect(streamed.status).toBe(200);
    expect(streamed.body).toContain('data: {"choices":[{"delta":{"content":"po"}}]}\n\n');
    expect(streamed.body.trimEnd().endsWith('data: [DONE]')).toBe(true);

    const models = await get(proxy.port, '/v1/models');
    expect(models.status).toBe(200);
    expect(models.body).toContain('fake-model');
    expect(upstream.seen.some((r) => r.method === 'GET' && r.path === '/api/v1/models')).toBe(true);
  });
});

describe('remembering a long answer', () => {
  it('does not cut the stored text through an emoji (A2-03)', async () => {
    const memories: string[] = [];
    const engram = await startHttp((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { content?: string };
        if (body.content) memories.push(body.content);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"context":""}');
      });
    });
    const upstream = await startHttp((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: { role: 'assistant', content: `${'a'.repeat(999)}😀 and more` }, done: true }));
      });
    });
    const proxy = await startProxy({ OLLAMA_TARGET: upstream, ENGRAM_API: engram });
    await post(proxy.port, '/api/chat', JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }));
    await waitUntil(() => memories.length > 0);
    expect(memories[0]).toBe(`User: hello\nAssistant: ${'a'.repeat(999)}`);
  });
});

describe('remembering a retried exchange', () => {
  it('stores the delivered response, never the retry instruction', async () => {
    const memories: string[] = [];
    const engram = await startHttp((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/api/recall') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"context":""}');
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { content?: string };
        if (body.content) memories.push(body.content);
        res.writeHead(200);
        res.end('{}');
      });
    });

    let hits = 0;
    const upstream = await startHttp((req, res) => {
      hits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          hits === 1
            ? '{"message":{"role":"assistant","content":"I will answer in prose"},"done":true}'
            : '{"message":{"role":"assistant","content":"forced answer"},"done":true}'
        );
      });
    });
    const proxy = await startProxy({ OLLAMA_TARGET: upstream, ENGRAM_API: engram });

    const reply = await post(
      proxy.port,
      '/api/chat',
      JSON.stringify({
        messages: [{ role: 'user', content: 'use the tool' }],
        tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }],
      })
    );

    expect(reply.body).toContain('forced answer');
    await waitUntil(() => memories.length > 0);

    expect(memories).toHaveLength(1);
    expect(memories[0]).toContain('User: use the tool');
    expect(memories[0]).toContain('forced answer');
    expect(memories[0]).not.toContain('I will answer in prose');
    expect(memories[0]).not.toContain('You must call one of the provided tools');
  });
});
