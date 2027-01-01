#!/usr/bin/env node
/**
 * Engram × Ollama Transparent Proxy
 *
 * Intercepts both Ollama native (/api/chat, /api/generate) and
 * OpenAI-compatible (/v1/chat/completions) requests.
 *
 * Features:
 *   - Injects Engram memory context into every chat request
 *   - Stores AI responses as episodic memories
 *   - Retries failed tool calls once with an explicit instruction
 *
 * Request shaping, response parsing and upstream I/O live in sibling modules
 * (messages / parse / headers / upstream) so they can be unit-tested; this file
 * is the wiring and the server lifecycle. Configuration is read and validated
 * in ./env.ts, which also documents which variables refuse to start on a bad
 * value and which fall back with a warning.
 *
 * Environment:
 *   OLLAMA_PROXY_PORT=11435       (default: 11435)
 *   ENGRAM_PROXY_HOST=127.0.0.1   (default: loopback only — see ./env.ts)
 *   OLLAMA_TARGET=http://localhost:11434
 *   ENGRAM_API=http://localhost:4901
 *   ENGRAM_MAX_TOKENS=1500
 *   ENGRAM_MAX_BODY_BYTES=10485760   (10 MiB; raise for large multimodal bodies)
 *   ENGRAM_TOOL_RETRY=true        (set to "false" to disable retry)
 *   ENGRAM_UPSTREAM_TIMEOUT_MS=300000
 */

import http from 'http';
import { finished } from 'node:stream/promises';
import { URL } from 'url';

import { extractUserQuery, injectContext, buildRetryBody, validateChatBody } from './messages.js';
import { parseOllamaResponse, parseOpenAIResponse } from './parse.js';
import { buildForwardHeaders, isChatPath, isOpenAIPath } from './headers.js';
import { makeBufferedRequest, streamRequest, passthrough, type UpstreamTarget } from './upstream.js';
import { readProxyConfig, DEFAULT_LISTEN_HOST, type ProxyConfig } from './env.js';

/**
 * Read the configuration, or refuse to run.
 *
 * A misconfigured security control is a startup failure here rather than a
 * default silently substituted at request time: `ENGRAM_MAX_BODY_BYTES=10mb`
 * used to yield NaN and delete the body cap while the banner below still
 * printed one. Exiting non-zero is also what a supervisor can see — the same
 * reason a failed bind exits 1 further down.
 */
function loadConfig(): ProxyConfig {
  try {
    return readProxyConfig(process.env);
  } catch (err: unknown) {
    console.error(`[Engram] ${err instanceof Error ? err.message : String(err)}`);
    console.error('[Engram] Refusing to start with an invalid configuration.');
    process.exit(1);
  }
}

const config = loadConfig();

const PROXY_PORT = config.port;
const LISTEN_HOST = config.listenHost;
const OLLAMA_TARGET = config.ollamaTarget;
const ENGRAM_API = config.engramApi;
const ENGRAM_API_KEY = config.engramApiKey;
const MAX_TOKENS = config.maxTokens;
const MAX_BODY_BYTES = config.maxBodyBytes;
const TOOL_RETRY = config.toolRetry;
const UPSTREAM_TIMEOUT_MS = config.upstreamTimeoutMs;

if (!URL.canParse(OLLAMA_TARGET)) throw new Error('Invalid upstream URL');
const target: UpstreamTarget = {
  url: new URL(OLLAMA_TARGET),
  timeoutMs: UPSTREAM_TIMEOUT_MS,
};

/** Everything the chat handlers need once the request has been classified. */
interface ChatDispatch {
  readonly res: http.ServerResponse;
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
  readonly openai: boolean;
  readonly userQuery: string;
}

// ─── Engram API ───────────────────────────────────────────────────────────────

let engramFailureLogged = false;

/** The first failed call is the one worth reporting; later ones are noise. */
function logEngramFailure(status?: number): void {
  if (engramFailureLogged) return;
  engramFailureLogged = true;
  const reason = status === undefined ? 'request failed' : `returned HTTP ${status}`;
  console.warn(`[Engram] Engram API ${reason} — memory is not working`);
}

function engramHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (ENGRAM_API_KEY) headers['X-API-Key'] = ENGRAM_API_KEY;
  return headers;
}

async function recallContext(query: string): Promise<string> {
  try {
    const response = await fetch(`${ENGRAM_API}/api/recall`, {
      method: 'POST',
      headers: engramHeaders(),
      body: JSON.stringify({ query, maxTokens: MAX_TOKENS, source: 'ollama' }),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      logEngramFailure(response.status);
      return '';
    }
    const data = await response.json() as { context?: string };
    return data.context ?? '';
  } catch {
    logEngramFailure();
    return '';
  }
}

async function storeMemory(content: string, source: string = 'ollama'): Promise<void> {
  try {
    const response = await fetch(`${ENGRAM_API}/api/memory`, {
      method: 'POST',
      headers: engramHeaders(),
      body: JSON.stringify({ content, type: 'episodic', source }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) logEngramFailure(response.status);
  } catch {
    logEngramFailure();
  }
}

/** Record one exchange, if there was anything worth recording. */
function rememberExchange(userQuery: string, text: string, source: string): void {
  if (!userQuery || !text) return;
  // Not through an emoji: Engram's core has the same rule (cutText), but this adapter does not load it.
  const answer = text.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
  void storeMemory(`User: ${userQuery}\nAssistant: ${answer}`, source);
}

// ─── Request intake ───────────────────────────────────────────────────────────

type BodyRead =
  | { readonly ok: true; readonly body: Buffer }
  | { readonly ok: false; readonly reason: 'too-large' | 'interrupted' };

/**
 * Buffer the request body, refusing to grow past `limit`.
 *
 * On overflow the accumulated chunks are dropped immediately and the stream is
 * paused, so a client that keeps sending cannot keep costing us memory while
 * the 413 is written.
 */
function readLimitedBody(req: http.IncomingMessage, limit: number): Promise<BodyRead> {
  return new Promise((resolve) => {
    let chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const deadline = setTimeout(() => req.destroy(), 300_000);
    const settle = (result: BodyRead) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(result);
    };

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        chunks = [];
        req.pause();
        settle({ ok: false, reason: 'too-large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('aborted', () => settle({ ok: false, reason: 'interrupted' }));
    req.on('error', () => settle({ ok: false, reason: 'interrupted' }));
    req.on('end', () => settle({ ok: true, body: Buffer.concat(chunks) }));
  });
}

function rejectTooLarge(req: http.IncomingMessage, res: http.ServerResponse): void {
  console.warn(`[Engram] Request body exceeded ${MAX_BODY_BYTES} bytes — rejected`);
  if (res.headersSent) return;
  res.writeHead(413, { 'Content-Type': 'text/plain', Connection: 'close' });
  // The client is likely still uploading; drop the socket once the refusal is
  // out rather than draining a body we have already decided not to read.
  res.end('Payload Too Large', () => req.socket?.destroy());
}

function rejectMalformed(res: http.ServerResponse, reason: string): void {
  console.warn(`[Engram] Rejected malformed chat request: ${reason}`);
  if (res.headersSent) return;
  const payload = JSON.stringify({ error: `Invalid chat request: ${reason}` });
  res.writeHead(400, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

// ─── Chat handling ────────────────────────────────────────────────────────────

/** Enrich the body with recalled memory, or hand it back untouched. */
async function withRecalledContext(
  body: Record<string, unknown>,
  userQuery: string,
  openai: boolean
): Promise<Record<string, unknown>> {
  const context = await recallContext(userQuery);
  if (!context) return body;
  console.info(
    `[Engram] Injected ${context.length} chars of context (${openai ? 'openai' : 'ollama'})`
  );
  return injectContext(body, context);
}

/**
 * A retry is only warranted when the user just spoke and tools are allowed:
 * a prose answer after a `tool` result is legitimate, and `tool_choice: "none"`
 * forbids a tool call outright.
 */
function shouldRetryToolCall(body: Record<string, unknown>): boolean {
  if (body['tool_choice'] === 'none') return false;
  const messages = body['messages'];
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const last: unknown = messages[messages.length - 1];
  return (
    typeof last === 'object' &&
    last !== null &&
    (last as { role?: unknown }).role === 'user'
  );
}

/** Buffer the response so a model that answered in prose can be re-asked once. */
async function handleToolCall(d: ChatDispatch, signal: AbortSignal): Promise<void> {
  const parse = d.openai ? parseOpenAIResponse : parseOllamaResponse;
  const bodyBuf = Buffer.from(JSON.stringify(d.body));

  const first = await makeBufferedRequest(target, d.url, d.method, d.headers, bodyBuf, signal)
    .catch(() => null);
  if (signal.aborted) return;
  if (!first) { d.res.writeHead(502); d.res.end('Bad Gateway'); return; }

  const parsed = parse(first.body.toString());
  const missedToolCall =
    shouldRetryToolCall(d.body) &&
    !parsed.hasToolCalls &&
    parsed.finishReason !== 'tool_calls' &&
    parsed.text;

  let retry: Awaited<ReturnType<typeof makeBufferedRequest>> | null = null;
  if (missedToolCall) {
    console.info(`[Engram] Tool call missed — retrying with instruction`);
    const retryBuf = Buffer.from(JSON.stringify(buildRetryBody(d.body, parsed.text)));
    retry = await makeBufferedRequest(target, d.url, d.method, d.headers, retryBuf, signal)
      .catch(() => null);
    if (signal.aborted) return;
  }

  // Store and forward only the response the client actually receives. The
  // synthetic retry instruction is never part of a remembered exchange.
  const delivered = retry && retry.status >= 200 && retry.status < 300 ? retry : first;
  d.res.writeHead(delivered.status, delivered.headers);
  d.res.end(delivered.body);
  try {
    await finished(d.res, { cleanup: true });
  } catch {
    return;
  }
  rememberExchange(
    d.userQuery,
    parse(delivered.body.toString()).text,
    delivered === retry ? 'ollama-retry' : 'ollama'
  );
}

/** Auto-store only when the whole streamed reply fit in the capture buffer. */
async function handleStream(d: ChatDispatch): Promise<void> {
  const bodyBuf = Buffer.from(JSON.stringify(d.body));
  const responseBody = await streamRequest(target, d.url, d.method, d.headers, bodyBuf, d.res)
    .catch(() => null);

  if (!responseBody?.length) return;

  const parse = d.openai ? parseOpenAIResponse : parseOllamaResponse;
  rememberExchange(d.userQuery, parse(responseBody.toString()).text, 'ollama');
}

async function handleChatRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string,
  rawBody: Buffer
): Promise<void> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawBody.toString());
  } catch {
    // Bytes we cannot decode are bytes we cannot enrich: forward them untouched
    // and let the upstream produce its own error, as a transparent proxy should.
    passthrough(target, req, res, rawBody);
    return;
  }

  // Decoded but not a chat request. A proxy fails closed: reject rather than
  // dereference it — `-d 'null'` used to take the whole process down.
  const validated = validateChatBody(decoded);
  if (!validated.ok) { rejectMalformed(res, validated.reason); return; }

  const openai = isOpenAIPath(url);
  const userQuery = extractUserQuery(validated.body);

  // Registered before the recall await: a client that hangs up while recall is
  // pending must not still have a request dispatched to Ollama.
  const disconnect = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) disconnect.abort();
  });

  const body = userQuery
    ? await withRecalledContext(validated.body, userQuery, openai)
    : validated.body;
  if (disconnect.signal.aborted) return;

  const dispatch: ChatDispatch = {
    res,
    url,
    method: req.method ?? 'POST',
    headers: buildForwardHeaders(req.headers),
    body,
    openai,
    userQuery,
  };

  const hasTools = Array.isArray(body['tools']) && (body['tools'] as unknown[]).length > 0;
  await (hasTools && TOOL_RETRY ? handleToolCall(dispatch, disconnect.signal) : handleStream(dispatch));
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!isTrustedRequest(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('Forbidden');
    return;
  }
  const url = req.url ?? '/';

  if (!isChatPath(url)) {
    passthrough(target, req, res);
    return;
  }

  const read = await readLimitedBody(req, MAX_BODY_BYTES);
  if (!read.ok) {
    if (read.reason === 'too-large') rejectTooLarge(req, res);
    return; // interrupted — there is no client left to answer
  }

  if (read.body.length === 0) {
    passthrough(target, req, res, read.body);
    return;
  }
  await handleChatRequest(req, res, url, read.body);
}

// ─── Server lifecycle ─────────────────────────────────────────────────────────

function isTrustedRequest(req: http.IncomingMessage): boolean {
  const host = req.headers.host?.toLowerCase();
  if (!host) return false;
  // A wildcard bind accepts LAN requests addressed to the receiving interface.
  const localAddress = req.socket.localAddress?.replace(/^::ffff:(?=\d+\.)/, '');
  const hosts = ['localhost', '127.0.0.1', '::1', LISTEN_HOST.toLowerCase(), localAddress];
  const allowed = hosts.some((name) => {
    if (!name) return false;
    const hostname = name.includes(':') ? `[${name}]` : name;
    return host === hostname || host === `${hostname}:${req.socket.localPort}`;
  });
  const origin = req.headers.origin;
  return allowed && (origin === undefined || origin === `http://${host.replace(/:80$/, '')}`);
}

/** Answer a request whose handler threw, instead of letting the process die. */
function failRequest(res: http.ServerResponse, err: unknown): void {
  console.error(`[Engram] Request handler failed: ${err instanceof Error ? err.message : String(err)}`);
  if (!res.headersSent) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Internal Proxy Error');
  } else if (!res.writableEnded) {
    res.destroy();
  }
}

const proxy = http.createServer((req, res) => {
  // The handler is async, so its rejection would otherwise escape the 'request'
  // listener as an unhandled rejection — which Node treats as fatal.
  void handleRequest(req, res).catch((err: unknown) => failRequest(res, err));
});
// Node's five-minute request deadline would cut off active model uploads. Keep it for buffered chat bodies only.
proxy.requestTimeout = 0;

// Defence in depth: a rejection escaping any fire-and-forget path must degrade
// to a log line, never to a dead proxy that takes every in-flight chat with it.
process.on('unhandledRejection', (reason: unknown) => {
  console.error('[Engram] Unhandled rejection:', reason instanceof Error ? reason.message : reason);
});

let listening = false;
proxy.on('listening', () => { listening = true; });
proxy.on('error', (err: NodeJS.ErrnoException) => {
  console.error(`[Engram] Server error: ${err.code ?? ''} ${err.message}`.trim());
  // Never bound (EADDRINUSE, EACCES, …) means there is nothing to serve. Exit
  // non-zero: an idle process that later exits 0 reads as success to a
  // supervisor and hides the failure.
  if (!listening) process.exit(1);
});

proxy.listen(PROXY_PORT, LISTEN_HOST, () => {
  // Report the port the kernel actually assigned, not the one we asked for:
  // with OLLAMA_PROXY_PORT=0 the request is "any free port" and the banner
  // would otherwise advertise `:0`, which is not an address anyone can dial.
  const bound = proxy.address();
  const boundPort = typeof bound === 'object' && bound !== null ? bound.port : PROXY_PORT;

  console.info(`Engram × Ollama Proxy`);
  console.info(`  Listening:    http://${LISTEN_HOST}:${boundPort}`);
  if (LISTEN_HOST === DEFAULT_LISTEN_HOST) {
    console.info(`  Bind:         loopback only — set ENGRAM_PROXY_HOST=0.0.0.0 for LAN clients`);
  } else {
    console.warn(`  Bind:         ${LISTEN_HOST} — reachable off-host, and this proxy has no auth`);
  }
  console.info(`  Ollama target: ${target.url.origin}`);
  console.info(`  Engram:   ${URL.canParse(ENGRAM_API) ? new URL(ENGRAM_API).origin : '(invalid URL)'}`);
  console.info(`  Max body:     ${MAX_BODY_BYTES} bytes`);
  console.info(`  Tool retry:    ${TOOL_RETRY ? 'enabled' : 'disabled'}`);
  console.info('');
  console.info('Intercepts: /api/chat  /api/generate  /v1/chat/completions');
});
