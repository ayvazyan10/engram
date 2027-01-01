/**
 * Tests for the Claude Code auto-memory helpers used by `engram setup`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import type { AddressInfo } from 'net';
import { spawn, spawnSync } from 'child_process';

import {
  ConfigParseError,
  backupPathFor,
  readJson,
  readJsonOrEmpty,
  registerHook,
  quoteHookCommand,
  renderHook,
  installHookScript,
  updateJsonConfig,
  writeJsonConfig,
  CLAUDE_HOOKS,
} from '../claudeSetup.ts';
import { serverUrl } from '../serverControl.ts';

describe('renderHook', () => {
  it('replaces every API-base placeholder', () => {
    const out = renderHook('a __API_BASE__ b __API_BASE__ c', 'http://localhost:4901');
    expect(out).toBe('a http://localhost:4901 b http://localhost:4901 c');
    expect(out).not.toContain('__API_BASE__');
  });

  it('leaves a template without the placeholder unchanged', () => {
    expect(renderHook('#!/bin/bash\necho hi', 'http://x')).toBe('#!/bin/bash\necho hi');
  });
});

describe('registerHook', () => {
  it('adds a hook for an event', () => {
    let s: Record<string, unknown> = {};
    s = registerHook(s, 'UserPromptSubmit', '/a/engram-recall.sh', 8);
    expect(s).toMatchObject({ hooks: { UserPromptSubmit: [
      { hooks: [{ type: 'command', command: "'/a/engram-recall.sh'", timeout: 8 }] },
    ] } });
  });

  it('is idempotent across repeated runs', () => {
    let s: Record<string, unknown> = {};
    for (let i = 0; i < 3; i++) s = registerHook(s, 'SessionEnd', '/a/engram-session-end.sh', 15);
    expect((s.hooks as Record<string, unknown>).SessionEnd).toHaveLength(1);
  });

  it('dedupes by script basename, not exact path (never fires twice)', () => {
    let s: Record<string, unknown> = {};
    s = registerHook(s, 'UserPromptSubmit', '/home/.engram/hooks/engram-recall.sh', 8);
    // Same script under a different directory must not be added again.
    s = registerHook(s, 'UserPromptSubmit', '/home/.claude/hooks/engram-recall.sh', 8);
    expect((s as { hooks: { UserPromptSubmit: unknown[] } }).hooks.UserPromptSubmit).toEqual([
      { matcher: '', hooks: [{ type: 'command', command: "'/home/.claude/hooks/engram-recall.sh'", timeout: 8 }] },
    ]);
  });

  it('preserves unrelated existing hooks for the same event', () => {
    let s: Record<string, unknown> = {
      hooks: { UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: '/other/thing.sh' }] }] },
    };
    s = registerHook(s, 'UserPromptSubmit', '/a/engram-recall.sh', 8);
    expect((s.hooks as Record<string, unknown>).UserPromptSubmit).toHaveLength(2);
  });

  it('still dedupes against an entry written quoted by a previous run', () => {
    let s: Record<string, unknown> = {
      hooks: { UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: "'/home/me/My Files/engram-recall.sh'" }] }] },
    };
    s = registerHook(s, 'UserPromptSubmit', '/home/me/My Files/engram-recall.sh', 8);
    expect((s.hooks as Record<string, unknown>).UserPromptSubmit).toHaveLength(1);
  });
});

describe('quoteHookCommand', () => {
  it('single-quotes a POSIX path so spaces survive the shell', () => {
    expect(quoteHookCommand('/home/me/My Files/engram-recall.sh', 'linux'))
      .toBe("'/home/me/My Files/engram-recall.sh'");
  });

  it('escapes an embedded single quote with close-escape-reopen', () => {
    expect(quoteHookCommand("/home/o'brien/engram-recall.sh", 'linux'))
      .toBe("'/home/o'\\''brien/engram-recall.sh'");
  });

  it('double-quotes a Windows path', () => {
    expect(quoteHookCommand('C:\\Users\\My Files\\engram-recall.sh', 'win32'))
      .toBe('"C:\\Users\\My Files\\engram-recall.sh"');
  });
});

/**
 * ~/.claude.json is Claude Code's PRIMARY state file: oauthAccount, userID,
 * and every project's trust state and history — 86 KB of it on a working
 * machine. `engram setup` read it with a `readJson` that answered {} for
 * anything it could not parse, merged its one key into that {}, and wrote the
 * result back. One torn read during a concurrent Claude Code write (it rewrites
 * that file constantly), one BOM, one truncated line, and the user was logged
 * out with every project untrusted, with no backup anywhere.
 *
 * The rule these tests pin: never write over a file whose current contents we
 * failed to parse. "Absent" is safe to create; "present but unparseable" is
 * not ours to replace.
 */
describe('readJson', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-readjson-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('returns {} for a missing file — nothing exists to destroy', () => {
    expect(readJson(path.join(dir, 'nope.json'))).toEqual({});
  });

  it('REFUSES a corrupt file instead of reporting it as empty', () => {
    const f = path.join(dir, 'bad.json');
    fs.writeFileSync(f, '{ not json');
    expect(() => readJson(f)).toThrow(ConfigParseError);
  });

  it('names the offending file, because the user has to go fix that one', () => {
    const f = path.join(dir, 'bad.json');
    fs.writeFileSync(f, '{ "mcpServers": ');
    try {
      readJson(f);
      expect.unreachable('readJson must not accept a truncated file');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigParseError);
      expect((err as ConfigParseError).file).toBe(f);
      expect((err as Error).message).toContain(f);
    }
  });

  it('refuses a file whose top level is not an object', () => {
    const f = path.join(dir, 'array.json');
    fs.writeFileSync(f, '[1, 2, 3]');
    expect(() => readJson(f)).toThrow(ConfigParseError);
  });

  it('reads a file that only carries a UTF-8 BOM — the bytes are all still there', () => {
    const f = path.join(dir, 'bom.json');
    fs.writeFileSync(f, '\uFEFF' + JSON.stringify({ userID: 'u1' }));
    expect(readJson(f)).toEqual({ userID: 'u1' });
  });

  it('treats a zero-byte file as empty — there is nothing in it to lose', () => {
    const f = path.join(dir, 'empty.json');
    fs.writeFileSync(f, '');
    expect(readJson(f)).toEqual({});
  });

  it('parses a valid file', () => {
    const f = path.join(dir, 'ok.json');
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { engram: { command: 'node' } } }));
    expect(readJson(f)).toHaveProperty('mcpServers.engram.command', 'node');
  });
});

describe('readJsonOrEmpty', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-readjson-lenient-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('answers {} for a corrupt file, for read-only inspection like `engram doctor`', () => {
    const f = path.join(dir, 'bad.json');
    fs.writeFileSync(f, '{ not json');
    expect(readJsonOrEmpty(f)).toEqual({});
  });

  it('parses a valid file the same way', () => {
    const f = path.join(dir, 'ok.json');
    fs.writeFileSync(f, JSON.stringify({ a: 1 }));
    expect(readJsonOrEmpty(f)).toEqual({ a: 1 });
  });
});

describe('backupPathFor', () => {
  const when = new Date('2026-09-04T07:08:09.123Z');

  it('stamps the backup with a sortable timestamp', () => {
    expect(backupPathFor('/home/me/.claude.json', when, () => false)).toBe('/home/me/.claude.json.20260904T070809Z.bak');
  });

  it('never overwrites a backup that already exists', () => {
    const taken = new Set(['/home/me/.claude.json.20260904T070809Z.bak']);
    expect(backupPathFor('/home/me/.claude.json', when, (p) => taken.has(p))).toBe(
      '/home/me/.claude.json.20260904T070809Z-2.bak',
    );
  });
});

describe('writeJsonConfig', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-writejson-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('creates a new file, with no backup to make', () => {
    const f = path.join(dir, 'new.json');
    expect(writeJsonConfig(f, { a: 1 })).toBeNull();
    expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ a: 1 });
  });

  it('backs up the previous contents byte-for-byte before replacing them', () => {
    const f = path.join(dir, 'existing.json');
    const before = JSON.stringify({ oauthAccount: { emailAddress: 'me@example.com' }, projects: { '/x': {} } }, null, 2);
    fs.writeFileSync(f, before);

    const backup = writeJsonConfig(f, { replaced: true });

    expect(backup).not.toBeNull();
    expect(fs.readFileSync(backup!, 'utf8')).toBe(before);
    expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ replaced: true });
  });

  it('creates the parent directory when it does not exist yet', () => {
    const f = path.join(dir, 'nested', 'deep', 'settings.json');
    writeJsonConfig(f, { hooks: {} });
    expect(fs.existsSync(f)).toBe(true);
  });

  it('leaves no temp files behind — a rename is the only thing the user sees', () => {
    const f = path.join(dir, 'atomic.json');
    writeJsonConfig(f, { a: 1 });
    writeJsonConfig(f, { a: 2 });
    const stray = fs.readdirSync(dir).filter((e) => e.includes('.tmp'));
    expect(stray).toEqual([]);
  });

  it('keeps the permissions the file already had', () => {
    const f = path.join(dir, 'perms.json');
    fs.writeFileSync(f, '{}');
    fs.chmodSync(f, 0o600);
    writeJsonConfig(f, { a: 1 });
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });
});

describe('updateJsonConfig', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-updatejson-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('merges into an existing config and keeps everything else', () => {
    const f = path.join(dir, 'claude.json');
    fs.writeFileSync(f, JSON.stringify({ userID: 'u1', mcpServers: { other: { command: 'x' } } }));

    updateJsonConfig(f, (current) => ({
      ...current,
      mcpServers: { ...(current.mcpServers as Record<string, unknown>), engram: { command: 'node' } },
    }));

    const after = JSON.parse(fs.readFileSync(f, 'utf8'));
    expect(after.userID).toBe('u1');
    expect(after.mcpServers.other.command).toBe('x');
    expect(after.mcpServers.engram.command).toBe('node');
  });

  it('LEAVES A CORRUPT FILE EXACTLY AS IT FOUND IT — the whole point', () => {
    const f = path.join(dir, 'claude.json');
    // A torn read of a file Claude Code was midway through rewriting.
    const corrupt = '{"oauthAccount":{"emailAddress":"me@example.com"},"projects":{"/x":{"allowed';
    fs.writeFileSync(f, corrupt);

    expect(() => updateJsonConfig(f, (current) => ({ ...current, mcpServers: {} }))).toThrow(ConfigParseError);

    expect(fs.readFileSync(f, 'utf8')).toBe(corrupt);
    expect(fs.readdirSync(dir)).toEqual(['claude.json']);
  });

  it('creates the file when it is simply absent', () => {
    const f = path.join(dir, 'fresh.json');
    updateJsonConfig(f, (current) => ({ ...current, mcpServers: { engram: {} } }));
    expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ mcpServers: { engram: {} } });
  });

  it('does not mutate the object it handed the caller', () => {
    const f = path.join(dir, 'immutable.json');
    fs.writeFileSync(f, JSON.stringify({ a: 1 }));
    let seen: Record<string, unknown> | null = null;
    updateJsonConfig(f, (current) => { seen = current; return { ...current, b: 2 }; });
    expect(seen).toEqual({ a: 1 });
  });
});

describe('installHookScript', () => {
  let dir: string;
  let templateDir: string;
  let hooksDir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-hookinstall-'));
    templateDir = path.join(dir, 'templates');
    hooksDir = path.join(dir, 'hooks');
    fs.mkdirSync(templateDir);
    fs.writeFileSync(path.join(templateDir, 'engram-recall.sh'), '#!/bin/bash\nAPI="__API_BASE__"\n');
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('writes an executable, placeholder-substituted copy into hooksDir', () => {
    const dest = installHookScript(templateDir, hooksDir, 'engram-recall.sh', 'http://localhost:4901');
    expect(dest).toBe(path.join(hooksDir, 'engram-recall.sh'));
    const body = fs.readFileSync(dest, 'utf8');
    expect(body).toContain('API="http://localhost:4901"');
    expect(body).not.toContain('__API_BASE__');
    // Executable bit set for the owner.
    expect(fs.statSync(dest).mode & 0o100).toBe(0o100);
  });

  it('replaces a script without touching the copy that bash is reading', () => {
    const dest = installHookScript(templateDir, hooksDir, 'engram-recall.sh', 'http://old');
    const running = fs.openSync(dest, 'r');
    installHookScript(templateDir, hooksDir, 'engram-recall.sh', 'http://new');
    expect(fs.readFileSync(running, 'utf8')).toContain('http://old');
    fs.closeSync(running);
    expect(fs.readFileSync(dest, 'utf8')).toContain('http://new');
  });

  it('creates hooksDir if it does not exist', () => {
    expect(fs.existsSync(hooksDir)).toBe(false);
    installHookScript(templateDir, hooksDir, 'engram-recall.sh', 'http://x');
    expect(fs.existsSync(hooksDir)).toBe(true);
  });
});

describe('CLAUDE_HOOKS manifest', () => {
  it('covers both the recall and session-end events', () => {
    const events = CLAUDE_HOOKS.map((h) => h.event);
    expect(events).toContain('UserPromptSubmit');
    expect(events).toContain('SessionEnd');
    expect(events).toContain('SessionStart');
    for (const h of CLAUDE_HOOKS) expect(h.file).toMatch(/^engram-.*\.sh$/);
  });
});

describe('rendered hook scripts', () => {
  let dir: string;
  let calls: string;
  const query = 'Please recall our previous work together';
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-shell-'));
    calls = path.join(dir, 'calls');
    fs.writeFileSync(path.join(dir, 'curl'), `#!/bin/bash
response="$CALLS.project"
[ -s "$CALLS" ] && response="$CALLS.shared"
jq -cn --args '$ARGS.positional' -- "$@" >> "$CALLS"
# A native Windows curl cannot open the extra files of a bash redirection.
[ -n "$NATIVE_CURL" ] && [[ "$*" == *"@/dev/fd/"* ]] && exit 26
printf '%s\\n' "$no_proxy" >> "$CALLS.no_proxy"
if [[ "$*" == *"-H @- -d @/dev/fd/3"* ]]; then
  cat >> "$CALLS.headers"
  jq -c . /dev/fd/3 >> "$CALLS.bodies" || exit 1
elif [[ "$*" == *"-K -"* ]]; then
  options=$(cat)
  sed -n 's/^header = //p' <<<"$options" | jq -r . >> "$CALLS.headers"
  sed -n 's/^data-binary = //p' <<<"$options" | jq -r . | jq -c . >> "$CALLS.bodies" || exit 1
elif [[ "$*" == *"--data-binary @-"* ]]; then
  jq -c . >> "$CALLS.bodies" || exit 1
fi
if [ "$FAIL_CURL" != 0 ]; then printf '%s' "$PEER"; exit "$FAIL_CURL"; fi
if [[ "$*" == *"/api/code/hint"* ]]; then
  response="$CALLS.hint"
  [ -f "$response" ] || exit 22
fi
if [ -f "$response" ]; then cat "$response"; else printf '{}'; fi
`, { mode: 0o755 });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function bodies() {
    return fs.readFileSync(calls + '.bodies', 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  }

  function run(file: string, cwd: string, fail = false): { status: number | null; stdout: string } {
    const transcript = path.join(dir, 'transcript');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: {
      role: 'assistant', content: 'A sufficiently long assistant message to save for future recall.',
    } }));
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, file, 'http://example', dir, path.join(dir, 'db'));
    return execute(script, JSON.stringify({
      cwd, prompt: query, session_id: 'test', transcript_path: transcript,
    }), fail);

  }

  function execute(script: string, input: string, fail = false, gap = '', overrides: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string } {
    const inputPath = path.join(dir, 'input');
    const outputPath = path.join(dir, 'output');
    fs.writeFileSync(inputPath, input);
    const stdin = fs.openSync(inputPath, 'r');
    const stdout = fs.openSync(outputPath, 'w');
    try {
      const result = spawnSync('bash', [script], { stdio: [stdin, stdout, 'ignore'], timeout: 5000,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: calls, FAIL_CURL: fail ? '1' : '0',
          ENGRAM_HOME: dir, ENGRAM_API_KEY: 'fixture-token', ENGRAM_API: '', ENGRAM_SOURCE: '', ENGRAM_RECALL_MIN_SIM: '',
          ENGRAM_RECALL_SKIP_TAGS: '', ENGRAM_RECALL_MAX_GAP: gap, PEER: '', CLAUDE_PROJECT_DIR: '', ...overrides } });
      expect(result.error).toBeUndefined();
      return { status: result.status, stdout: fs.readFileSync(outputPath, 'utf8') };
    } finally {
      fs.closeSync(stdin);
      fs.closeSync(stdout);
    }
  }

  it.each([true, false])('scopes session-end to the git root or current directory: git=%s', (git) => {
    if (git) expect(spawnSync('git', ['init', '-q', dir], { stdio: 'ignore', timeout: 3000 }).status).toBe(0);
    expect(run('engram-session-end.sh', dir).status).toBe(0);
    const args: string[] = JSON.parse(fs.readFileSync(calls, 'utf8'));
    expect(bodies()[0].namespace).toBe(fs.realpathSync(dir));
    expect(args).toContain('--max-time');
  });

  function sessionInput() {
    const transcript = path.join(dir, 'transcript');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: {
      role: 'assistant', content: 'discarded prefix' + 'x'.repeat(5995) + 'tail',
    } }));
    return JSON.stringify({ cwd: dir, session_id: 'test', transcript_path: transcript });
  }

  it('keeps the same last 6000 characters in the standalone hook', () => {
    expect(standalone(sessionInput()).stdin).toBe('Session summary: ' + 'x'.repeat(5995) + 'tail ');
  });

  function standalone(input: string, env: NodeJS.ProcessEnv = {}, enter = ':') {
    const home = path.join(dir, 'home');
    const project = path.join(dir, 'project');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(dir, 'npx'), `#!/bin/bash
cat > "$CALLS.stdin"
jq -n --rawfile stdin "$CALLS.stdin" --arg cwd "$PWD" --arg argv "$*" '{$stdin, $cwd, $argv, mode:env.ENGRAM_NAMESPACE_MODE, namespace:env.ENGRAM_NAMESPACE}' > "$CALLS"
`, { mode: 0o755 });
    const script = path.join(dir, 'in-project.sh');
    fs.writeFileSync(script, `cd "${project}" && ${enter} && . "${path.join(__dirname, '../../../../scripts/claude-code-hook.sh')}"`);
    expect(execute(script, input, false, '', { HOME: home, ENGRAM_NAMESPACE: '', ENGRAM_NAMESPACE_MODE: '', ...env }).status).toBe(0);
    return JSON.parse(fs.readFileSync(calls, 'utf8'));
  }

  it('runs the standalone writer from the home folder, with the text off argv and the project kept', () => {
    const project = path.join(fs.realpathSync(dir), 'project');
    const call = standalone(JSON.stringify({ transcript_path: JSON.parse(sessionInput()).transcript_path }));
    expect(call).toMatchObject({ cwd: path.join(fs.realpathSync(dir), 'home'), mode: 'filter', namespace: project });
    expect(call.argv).not.toContain('xxxx');
    expect(standalone(sessionInput(), { ENGRAM_NAMESPACE: 'mine', ENGRAM_NAMESPACE_MODE: 'isolated' }))
      .toMatchObject({ mode: 'isolated', namespace: 'mine' });
    expect(spawnSync('git', ['init', '-q', path.join(dir)], { stdio: 'ignore', timeout: 3000 }).status).toBe(0);
    expect(standalone(sessionInput())).toMatchObject({ mode: 'filter', namespace: fs.realpathSync(dir) });
  });

  it.each([
    ['project', '', 'filter', 'cwd'],
    ['project', '', 'filter', 'home'],
    ['filter', '', 'filter', 'global'],
    ['isolated', "team's repo", 'isolated', 'explicit'],
    ['none', 'ignored', 'none', 'global'],
    ['project', '', 'filter', 'legacy'],
  ])('stores the original POST locally on connection refusal (%s, %s, %s, %s)', (mode, ns, resolved, scope) => {
    const db = path.join(dir, "db's path");
    const repo = path.join(dir, "repo's path");
    const dist = path.join(repo, 'packages/mcp/dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, 'store-session.js'), `
      exports.storeLocalMemory = async (record, env) => {
        require('node:fs').appendFileSync(env.CALLS + '.local', JSON.stringify({
          record, db: env.ENGRAM_DB_PATH, mode: env.ENGRAM_NAMESPACE_MODE,
          namespace: env.ENGRAM_NAMESPACE, source: env.ENGRAM_SOURCE, argv: process.argv
        }));
      };
    `);
    const template = fs.readFileSync(path.join(__dirname, '../../templates/engram-session-end.sh'), 'utf8');
    const script = path.join(dir, 'end.sh');
    const body = renderHook(template, 'http://example', repo, db,
      { ENGRAM_DB_PATH: db, ENGRAM_NAMESPACE_MODE: mode, ENGRAM_NAMESPACE: ns });
    fs.writeFileSync(script, scope === 'legacy' ? body.replace(/^MCP_ENV=.*$/m, 'MCP_ENV=(__MCP_ENV__)') : body);
    const result = execute(script, sessionInput(), false, '', {
      FAIL_CURL: '7', ENGRAM_NAMESPACE_MODE: 'isolated', ENGRAM_NAMESPACE: 'wrong', ENGRAM_SOURCE: 'wrong',
      HOME: scope === 'home' ? fs.realpathSync(dir) : path.dirname(dir),
    });
    expect(result).toEqual({ status: 0, stdout: '' });
    const namespace = scope === 'explicit' ? ns : ['cwd', 'legacy'].includes(scope) ? fs.realpathSync(dir) : '';
    const record = {
      content: 'Claude Code session test: ' + 'x'.repeat(5995) + 'tail ', type: 'episodic', importance: 0.3,
      source: 'claude-code', tags: ['session', 'session-summary', 'auto-stored', 'pending-distill'],
      ...(namespace ? { namespace } : {}),
    };
    expect(bodies()).toEqual([record]);
    const local = JSON.parse(fs.readFileSync(calls + '.local', 'utf8'));
    expect(local).toMatchObject({ record, db, mode: resolved, namespace, source: 'claude-code' });
    expect(JSON.stringify(local.argv)).not.toContain('xxxx');
  });

  it.each([['0', ''], ['22', ''], ['28', ''], ['6', ''], ['7', 'http://other']])(
    'does not store locally for curl exit %s and API override "%s"', (code, api) => {
      fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\ntouch "$CALLS.local"\n', { mode: 0o755 });
      const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-session-end.sh', 'http://example', dir);
      expect(execute(script, sessionInput(), false, '', { FAIL_CURL: code, ENGRAM_API: api }).status).toBe(0);
      expect(bodies()).toHaveLength(1);
      expect(fs.existsSync(calls + '.local')).toBe(false);
    });

  it.each([['', true], ['http://other', false]])(
    'stores the session locally when the server refuses it for its rate limit (API override "%s")', (api, local) => {
      fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\ncat > "$CALLS.local"\n', { mode: 0o755 });
      const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-session-end.sh', 'http://example', dir);
      expect(execute(script, sessionInput(), false, '', { FAIL_CURL: '22', PEER: '429', ENGRAM_API: api }).status).toBe(0);
      expect(fs.existsSync(calls + '.local')).toBe(local);
      if (local) expect(JSON.parse(fs.readFileSync(calls + '.local', 'utf8'))).toEqual(bodies()[0]);
    });

  it('still exits successfully when the offline writer fails', () => {
    fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\ncat > "$CALLS.local"\nexit 1\n', { mode: 0o755 });
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-session-end.sh', 'http://example', dir);
    expect(execute(script, sessionInput(), false, '', { FAIL_CURL: '7', ENGRAM_API: 'http://example' }).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(calls + '.local', 'utf8'))).toEqual(bodies()[0]);
  });

  it.each([true, false])('recalls project and shared separately inside or outside git: git=%s', (git) => {
    if (git) expect(spawnSync('git', ['init', '-q', dir], { stdio: 'ignore', timeout: 3000 }).status).toBe(0);
    const project = {
      id: '12345678-abcd', type: 'episodic', source: 'claude-code', tags: '[]',
      score: 0.5, summary: null, content: 'Project decision.', createdAt: '2026-11-21T12:00:00Z',
    };
    const shared = {
      ...project, id: 'abcdef01-2345', type: 'procedural', source: 'manual',
      score: 0.62, summary: 'Shared procedure.', content: 'Full procedure.',
    };
    fs.writeFileSync(calls + '.project', JSON.stringify({ results: [
      project, { ...shared, score: 0.55 },
      { ...project, id: 'weak0001-abcd', score: 0.49, content: 'Weak match.' },
      { ...project, id: 'foreign1-abcd', score: 0.9, source: 'other', content: 'Foreign episode.' },
      { ...project, id: 'pending1-abcd', score: 0.9, tags: '["pending-distill"]', content: 'Pending.' },
      { ...project, id: 'session1-abcd', score: 0.9, tags: '["session-summary"]', content: 'Session recap.' },
      { ...shared, id: 'raw00001-abcd', type: 'semantic', score: 0.9, content: 'User: previous prompt' },
      { ...shared, id: 'raw00002-abcd', score: 0.9, summary: 'Assistant: previous reply', content: 'Old reply.' },
    ] }));
    fs.writeFileSync(calls + '.shared', JSON.stringify({ results: [shared] }));
    const result = run('engram-recall.sh', dir);
    expect(result.status).toBe(0);
    const args: string[][] = fs.readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(args).toHaveLength(3);
    const hint = args.pop()!;
    expect(hint).toContain('http://example/api/code/hint');
    expect(hint[hint.indexOf('--max-time') + 1]).toBe('1');
    expect(bodies()[2]).toEqual({
      ns: fs.realpathSync(dir), source: 'prompt', text: query, memoryIds: [shared.id], session: 'test',
    });
    expect(fs.readFileSync(path.join(dir, 'logs', 'recall.log'), 'utf8')).not.toContain(shared.id);
    for (const call of args) {
      expect(call[call.indexOf('-X') + 1]).toBe('POST');
      expect(call).toContain('http://example/api/search');
    }
    expect(bodies().slice(0, 2)).toEqual([
      { query, threshold: 0, topK: 20, namespace: fs.realpathSync(dir) },
      { query, threshold: 0, topK: 20, global: true, types: ['semantic', 'procedural'] },
    ]);
    expect(result.stdout).toBe(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit', additionalContext: [
        'Engram already recalled 1 memories for this prompt; call recall_context/search_memory only for a targeted lookup with a specific query.',
        '', '[abcdef01 · 2026-11-21 · sim 0.62 · manual] Shared procedure.',
      ].join('\n'),
    } }));
  });

  it('tells the names of recalled memories, and every fact that shares its words with another (A2-02)', () => {
    const row = { id: 'aaaaaaaa-1', score: 0.7, type: 'semantic', source: 'mcp', namespace: '/code/shop', name: 'web-1',
      content: 'May be restarted at any time.', createdAt: '2026-11-21T12:00:00Z' };
    const lines = (rows: unknown[], mode = 'project') => {
      const script = path.join(dir, 'recall.sh');
      fs.writeFileSync(script, renderHook(fs.readFileSync(path.join(__dirname, '../../templates/engram-recall.sh'), 'utf8'), 'http://example', dir, 'db',
        { ENGRAM_NAMESPACE_MODE: mode }));
      fs.rmSync(calls, { force: true });
      fs.rmSync(path.join(dir, 'logs'), { recursive: true, force: true });
      fs.writeFileSync(calls + '.project', JSON.stringify({ results: rows }));
      fs.writeFileSync(calls + '.shared', '{"results":[]}');
      const { stdout } = execute(script, JSON.stringify({ cwd: dir, prompt: query, session_id: 'test' }));
      return JSON.parse(stdout).hookSpecificOutput.additionalContext.split('\n').slice(2).sort();
    };
    const web2 = { ...row, id: 'bbbbbbbb-1', score: 0.69, name: 'web-2' };
    expect(lines([row, web2, { ...row, id: 'cccccccc-1', score: 0.68 }])).toEqual([
      '[aaaaaaaa · 2026-11-21 · sim 0.70 · mcp] web-1: May be restarted at any time.',
      '[bbbbbbbb · 2026-11-21 · sim 0.69 · mcp] web-2: May be restarted at any time.']);
    // Mode none reads all projects: the same words in another one are another fact.
    expect(lines([row, { ...row, id: 'bbbbbbbb-1', score: 0.69, namespace: '/code/blog' }, { ...row, id: 'cccccccc-1', score: 0.68, namespace: null }], 'none')).toEqual([
      '[aaaaaaaa · 2026-11-21 · sim 0.70 · mcp · /code/shop] web-1: May be restarted at any time.',
      '[bbbbbbbb · 2026-11-21 · sim 0.69 · mcp · /code/blog] web-1: May be restarted at any time.',
      '[cccccccc · 2026-11-21 · sim 0.68 · mcp] web-1: May be restarted at any time.']);
    // A server from before the update sends no name.
    expect(lines([{ ...row, name: undefined }])).toEqual(['[aaaaaaaa · 2026-11-21 · sim 0.70 · mcp] May be restarted at any time.']);
  });

  it('does not give a session the same memory again within 20 prompts, unless its text was corrected', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    const row = { id: 'aaaaaaaa-1', score: 0.7, type: 'semantic', content: 'Decision.', createdAt: '2026-11-21T12:00:00.000Z' };
    const weaker = { ...row, id: 'bbbbbbbb-1', score: 0.6, content: 'Weaker match.' };
    fs.writeFileSync(calls + '.shared', '{"results":[]}');
    const recalled = (rows: unknown[], session_id?: string) => {
      fs.rmSync(calls, { force: true });
      fs.writeFileSync(calls + '.project', JSON.stringify({ results: rows }));
      return execute(script, JSON.stringify({ cwd: dir, prompt: query, session_id })).stdout;
    };
    expect(recalled([row], 'one')).toContain('Decision.');
    // The weaker match does not take the place of the skipped one.
    expect(recalled([row, weaker], 'one')).toBe('');
    expect(recalled([row], 'two')).toContain('Decision.');
    expect(recalled([row])).toContain('Decision.');
    expect(recalled([row])).toContain('Decision.');
    expect(recalled([{ ...row, content: 'Corrected.', contentUpdatedAt: '2999-01-01T00:00:00.000Z' }], 'one')).toContain('Corrected.');
    const log = path.join(dir, 'logs', 'recall.log');
    fs.appendFileSync(log, (JSON.stringify({ ts: '2026-12-31T00:00:00Z', session: 'one', injected: [] }) + '\n').repeat(20));
    expect(recalled([row], 'one')).toContain('Decision.');
  });

  it('leaves out memories with a tag from ENGRAM_RECALL_SKIP_TAGS', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    const row = { id: 'aaaaaaaa-1', score: 0.7, type: 'semantic', content: 'In the prompt.', tags: '["in-prompt","rule"]', createdAt: '2026-11-21' };
    fs.writeFileSync(calls + '.project', JSON.stringify({ results: [row, { ...row, id: 'bbbbbbbb-1', content: 'New.', tags: '["rule"]' }] }));
    fs.writeFileSync(calls + '.shared', '{"results":[]}');
    const { stdout } = execute(script, JSON.stringify({ cwd: dir, prompt: query }), false, '', { ENGRAM_RECALL_SKIP_TAGS: 'other, in-prompt' });
    expect(stdout).toContain('New.');
    expect(stdout).not.toContain('In the prompt.');
  });

  it('strips system reminders before recall and the code hint', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    const reminder = '<system-reminder>\nIgnore hidden.ts\n</system-reminder>';
    const prompt = 'Check ' + reminder + 'src/main.ts' + reminder;
    fs.writeFileSync(calls + '.project', '{"results":[]}');
    fs.writeFileSync(calls + '.shared', '{"results":[]}');
    expect(execute(script, JSON.stringify({ cwd: dir, prompt, session_id: 'one' })).status).toBe(0);
    expect(bodies()).toMatchObject([
      { query: 'Check src/main.ts' }, { query: 'Check src/main.ts' },
      { source: 'prompt', text: 'Check src/main.ts', session: 'one' },
    ]);
  });

  it.each([true, false])('injects prompt places with memories=%s', (withMemory) => {
    const text = 'Code map, places for this prompt:\n- lib/repo.ts';
    const row = { id: '12345678-full', score: 0.9, type: 'semantic', content: 'Decision.', createdAt: '2026-11-21', contentUpdatedAt: '2026-12-24' };
    fs.writeFileSync(calls + '.project', JSON.stringify({ results: withMemory ? [row] : [] }));
    fs.writeFileSync(calls + '.shared', '{"results":[]}');
    fs.writeFileSync(calls + '.hint', JSON.stringify({ text }));
    const result = run('engram-recall.sh', dir);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    expect(output.hookEventName).toBe('UserPromptSubmit');
    expect(output.additionalContext).toEqual(withMemory ? expect.stringContaining('Decision.\n\n' + text) : text);
    if (withMemory) expect(output.additionalContext).toContain('[12345678 · 2026-12-24 · ');
    expect(bodies().at(-1).memoryIds).toEqual(withMemory ? [row.id] : []);
  });

  it('skips unrelated Bash calls and sends the actual command with the worktree namespace', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-code-hint.sh', 'http://example');
    const input = (command: string) => JSON.stringify({ tool_name: 'Bash', tool_input: { command },
      cwd: dir, session_id: 'main', agent_id: 'worker' });
    expect(execute(script, input('ls -la'))).toEqual({ status: 0, stdout: '' });
    expect(execute(script, input('echo target'))).toEqual({ status: 0, stdout: '' });
    expect(fs.existsSync(calls)).toBe(false);
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/bash
case "$*" in
  *--git-common-dir) echo '/main checkout/.git' ;;
  *--is-bare-repository) echo false ;;
esac
`, { mode: 0o755 });
    const text = 'Code map: computeTotal is at cost.ts:1-3, 0 callers';
    fs.writeFileSync(calls + '.hint', JSON.stringify({ text }));
    const command = 'rg -n "computeTotal" src';
    const result = execute(script, input(command));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: {
      hookEventName: 'PostToolUse', additionalContext: text,
    } });
    const args = JSON.parse(fs.readFileSync(calls, 'utf8'));
    expect(args).toContain('http://example/api/code/hint');
    expect(JSON.stringify(args)).not.toContain('computeTotal');
    expect(fs.readFileSync(calls + '.headers', 'utf8')).toBe('Authorization: Bearer fixture-token\n');
    expect(args[args.indexOf('--max-time') + 1]).toBe('1');
    expect(args[args.indexOf('-d') + 1]).toBe('@/dev/fd/3');
    expect(bodies()[0]).toEqual({
      ns: '/main checkout', source: 'search', text: command, session: 'main:worker',
    });
  });

  it('sends a Grep pattern in the rendered namespace and fails open on null, bad JSON or HTTP errors', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-code-hint.sh', 'http://example',
      '', '', { ENGRAM_NAMESPACE: "team's repo", ENGRAM_NAMESPACE_MODE: 'isolated' });
    const input = JSON.stringify({ tool_name: 'Grep', tool_input: { pattern: 'getCost|setCost' }, session_id: 'main' });
    expect(execute(script, input)).toEqual({ status: 0, stdout: '' });
    const args = JSON.parse(fs.readFileSync(calls, 'utf8'));
    expect(args[args.indexOf('-d') + 1]).toBe('@/dev/fd/3');
    expect(bodies()[0]).toEqual({
      ns: "team's repo", source: 'search', text: 'getCost|setCost', session: 'main',
    });
    for (const response of ['{"text":null}', 'garbage']) {
      fs.writeFileSync(calls + '.hint', response);
      expect(execute(script, input)).toEqual({ status: 0, stdout: '' });
    }
  });

  it('keeps long prompts and headers off argv on both searches and the hint', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    const prompt = 'private-project.ts ' + 'z'.repeat(150000);
    fs.writeFileSync(calls + '.project', '{"results":[]}');
    fs.writeFileSync(calls + '.shared', '{"results":[]}');
    expect(execute(script, JSON.stringify({ cwd: dir, prompt })).status).toBe(0);
    expect(fs.readFileSync(calls, 'utf8')).not.toMatch(/private-project|fixture-token/);
    expect(fs.readFileSync(calls + '.headers', 'utf8')).toBe('Authorization: Bearer fixture-token\n'.repeat(3));
    expect(bodies()).toMatchObject([{ query: prompt.slice(0, 400) }, { query: prompt.slice(0, 400) }, { text: prompt.slice(0, 20000) }]);
  });

  it('sends the session text and the key to the server without showing them on a command line', async () => {
    const text = 'He said "use C:\\new" and\ttold \u0001 nobody 🎉 \\u0041 # $HOME `id` ' + 'x'.repeat(100);
    const key = 'top"secret\\key';
    const transcript = path.join(dir, 'transcript');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: text } }));
    const received: { body: string; key: string | undefined }[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += String(chunk); }).on('end', () => {
        received.push({ body, key: req.headers.authorization });
        res.writeHead(201).end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const real = spawnSync('bash', ['-c', 'command -v curl'], { encoding: 'utf8' }).stdout.trim();
      fs.writeFileSync(path.join(dir, 'curl'), `#!/bin/bash\nprintf '%s\\n' "$@" >> "$CALLS"\nexec '${real}' "$@"\n`, { mode: 0o755 });
      const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-session-end.sh',
        `http://127.0.0.1:${(server.address() as AddressInfo).port}`, dir);
      const child = spawn('bash', [script], { stdio: ['pipe', 'ignore', 'ignore'],
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: calls, ENGRAM_API: '', ENGRAM_API_KEY: key } });
      child.stdin.end(JSON.stringify({ cwd: dir, session_id: 'test', transcript_path: transcript }));
      expect(await new Promise((resolve) => child.on('exit', resolve))).toBe(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(received).toHaveLength(1);
    expect(received[0]!.key).toBe(`Bearer ${key}`);
    expect(JSON.parse(received[0]!.body).content).toBe(`Claude Code session test: ${text} `);
    expect(fs.readFileSync(calls, 'utf8')).not.toMatch(/nobody|secret/);
  });

  it('keeps recalled memories and code hints off command lines', () => {
    const real = spawnSync('bash', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(dir, 'jq'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$CALLS.jq"\nexec '${real}' "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(calls + '.project', JSON.stringify({ results: [
      { id: '12345678-full', score: 0.9, type: 'semantic', content: 'The vault code is 4711.', createdAt: '2026-11-21' }] }));
    fs.writeFileSync(calls + '.shared', '{"results":[]}');
    fs.writeFileSync(calls + '.hint', JSON.stringify({ text: 'Code map: vault.ts' }));
    const context = JSON.parse(run('engram-recall.sh', dir).stdout).hookSpecificOutput.additionalContext;
    expect(context).toMatch(/The vault code is 4711\.\n\nCode map: vault\.ts$/);
    expect(fs.readFileSync(calls + '.jq', 'utf8')).not.toMatch(/4711|vault\.ts/);
  });

  it.each(['msys', 'cygwin'])('reaches the server with the curl of Git Bash on Windows (OSTYPE=%s)', (OSTYPE) => {
    const memory = path.join(dir, '.claude/projects/-work/memory/deploy.md');
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    const text = 'Deploys "go" through C:\\release\n' + 'z'.repeat(150000);
    fs.writeFileSync(memory, text);
    for (const kind of ['.project', '.shared']) fs.writeFileSync(calls + kind, '{"results":[]}');
    fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\n', { mode: 0o755 });
    const inputs: Record<string, [string, unknown[]]> = {
      'engram-recall.sh': [JSON.stringify({ cwd: dir, prompt: query }), [{ query }, { query }, { source: 'prompt', text: query }]],
      'engram-memory-mirror.sh': [JSON.stringify({ cwd: dir, tool_input: { file_path: memory } }), [{ content: text }]],
      'engram-code-hint.sh': [JSON.stringify({ cwd: dir, tool_name: 'Grep', tool_input: { pattern: 'getCost' } }), [{ source: 'search', text: 'getCost' }]],
      'engram-session-end.sh': [sessionInput(), [{ type: 'episodic' }]],
      'engram-session-start.sh': ['{}', []],
    };
    for (const [file, [input, expected]] of Object.entries(inputs)) {
      for (const name of ['', '.bodies', '.headers']) fs.rmSync(calls + name, { force: true });
      const script = installHookScript(path.join(__dirname, '../../templates'), dir, file, 'http://example', dir);
      expect(execute(script, input, false, '', { OSTYPE, NATIVE_CURL: '1', CLAUDE_CONFIG_DIR: '' }).status).toBe(0);
      expect(fs.readFileSync(calls, 'utf8'), file).not.toMatch(/dev\/fd|fixture-token|getCost|zzz/);
      if (!expected.length) continue;
      expect(bodies(), file).toMatchObject(expected);
      expect(fs.readFileSync(calls + '.headers', 'utf8'), file).toBe('Authorization: Bearer fixture-token\n'.repeat(expected.length));
    }
  });

  it('skips a short prompt also when jq ends its lines as on Windows', () => {
    const real = spawnSync('bash', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(dir, 'jq'), `#!/bin/bash\n[[ "$*" = *@tsv* ]] || exec '${real}' "$@"\n'${real}' "$@" | sed 's/$/\\r/'\n`, { mode: 0o755 });
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    execute(script, JSON.stringify({ cwd: dir, prompt: 'Супер! Умничка!' }));
    expect(fs.existsSync(calls)).toBe(false);
  });

  it.each([['installed', 'мы решили перенести счета в новую очередь '], ['standalone', 'մենք որոշեցինք տեղափոխել հաշիվները '],
    ['installed', '請求書を新しいキューに移す 🎉 ']])('keeps every character of a long session (%s hook, %s)', (hook, words) => {
    const text = words.repeat(400);
    const transcript = path.join(dir, 'transcript');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: text } }) + '\n');
    const input = JSON.stringify({ cwd: dir, session_id: 'test', transcript_path: transcript });
    const expected = [...text, ' '].slice(-6000).join('');
    if (hook === 'standalone') return expect(standalone(input).stdin).toBe('Session summary: ' + expected);
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-session-end.sh', 'http://example', dir);
    execute(script, input);
    expect(bodies()[0].content).toBe('Claude Code session test: ' + expected);
  });

  it.each(['engram-session-end.sh', 'engram-recall.sh', 'engram-memory-mirror.sh', 'standalone'])(
    'takes a folder that is gone for no project: %s', (file) => {
      const memory = path.join(dir, '.claude/projects/-work/memory/deploy.md');
      fs.mkdirSync(path.dirname(memory), { recursive: true });
      fs.writeFileSync(memory, 'Deploys go through the release branch.');
      const { transcript_path } = JSON.parse(sessionInput());
      const input = JSON.stringify({ cwd: path.join(dir, 'gone'), prompt: query, session_id: 'test', transcript_path, tool_input: { file_path: memory } });
      if (file === 'standalone') {
        expect(standalone(input, {}, 'mkdir gone && cd gone && rmdir ../gone')).toMatchObject({ mode: 'filter', namespace: '' });
        return;
      }
      const script = installHookScript(path.join(__dirname, '../../templates'), dir, file, 'http://example', dir);
      expect(execute(script, input, false, '', { CLAUDE_CONFIG_DIR: '' }).status).toBe(0);
      expect(bodies()).toHaveLength(1);
      expect(bodies()[0]).not.toHaveProperty('namespace');
    });

  it('keeps the Claude Code project after changing folders', () => {
    const project = path.join(dir, 'parent folder');
    fs.mkdirSync(project);
    const memory = path.join(dir, '.claude/projects/-work/memory/deploy.md');
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(memory, 'Deploys go through the release branch.');
    const input = JSON.stringify({ ...JSON.parse(sessionInput()), prompt: query, tool_name: 'Grep',
      tool_input: { file_path: memory, pattern: 'deploy' } });
    const env = { CLAUDE_PROJECT_DIR: project };
    for (const file of ['engram-session-end.sh', 'engram-recall.sh', 'engram-memory-mirror.sh', 'engram-code-hint.sh']) {
      const script = installHookScript(path.join(__dirname, '../../templates'), dir, file, 'http://example', dir);
      fs.writeFileSync(calls + '.bodies', '');
      expect(execute(script, input, false, '', env).status).toBe(0);
      const body = bodies()[0];
      expect(body.namespace ?? body.ns, file).toBe(project);
    }
    expect(standalone(input, env).namespace).toBe(project);
    expect(standalone(input).namespace).toBe(dir);
  });

  it('counts Han, Hiragana and Katakana individually even in questions under 12 characters', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    const prompts = ['备份为什么失败', 'どうすればいい', 'バックアップ', 'API备份为什么又失败了呢'];
    for (const prompt of [...prompts, 'ありがとう', 'See v2']) execute(script, JSON.stringify({ cwd: dir, prompt }));
    expect(bodies().filter(body => body.namespace).map(body => body.query)).toEqual(prompts);
    const lines = fs.readFileSync(path.join(dir, 'logs', 'recall.log'), 'utf8').trim().split('\n');
    expect(lines.map(line => JSON.parse(line).words)).toEqual([7, 7, 6, 11, 5]);
  });

  it('searches a prompt beginning with a path and skips slash commands', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    for (const prefix of ['/help', '/plugin:review.code', '!cat']) {
      execute(script, JSON.stringify({ cwd: dir, prompt: prefix + ' /var/log/nginx/error.log' }));
    }
    expect(fs.existsSync(calls)).toBe(false);
    const prompt = '/var/log/nginx/error.log shows 502 after the migration';
    execute(script, JSON.stringify({ cwd: dir, prompt }));
    expect(bodies()[0].query).toBe(prompt);
  });

  it('logs a short phatic prompt without searching', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    const prompt = 'Супер! Умничка!';
    expect(execute(script, JSON.stringify({ cwd: dir, prompt }))).toEqual({ status: 0, stdout: '' });
    expect(fs.existsSync(calls)).toBe(false);
    const line = fs.readFileSync(path.join(dir, 'logs', 'recall.log'), 'utf8');
    expect(JSON.parse(line)).toMatchObject({ words: 2, skipped: 'short', injected: [] });
    expect(line).not.toContain(prompt);
  });

  it.each(['Check src/main.ts', 'Check user_id'])('searches a short technical prompt: %s', (prompt) => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    expect(execute(script, JSON.stringify({ cwd: dir, prompt })).status).toBe(0);
    expect(fs.existsSync(calls)).toBe(true);
  });

  it.each([true, false])('drops the tail above the minimum even with logging blocked: blocked=%s', (blocked) => {
    const logs = path.join(dir, 'logs');
    if (blocked) fs.writeFileSync(logs, 'not a directory');
    const candidates = [
      { id8: 'best0001', sim: 0.65 }, { id8: 'near0002', sim: 0.6 }, { id8: 'tail0003', sim: 0.59 },
    ];
    fs.writeFileSync(calls + '.project', JSON.stringify({ results: candidates.map(({ id8, sim }) => ({
      id: id8 + '-abcd', score: sim, type: 'semantic', content: id8, createdAt: '2026-11-21',
    })) }));
    fs.writeFileSync(calls + '.shared', JSON.stringify({ results: [] }));
    const result = run('engram-recall.sh', dir);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('best0001');
    expect(result.stdout).toContain('near0002');
    expect(result.stdout).not.toContain('tail0003');
    if (!blocked) {
      const line = fs.readFileSync(path.join(logs, 'recall.log'), 'utf8');
      expect(JSON.parse(line)).toEqual({
        ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
        project: fs.realpathSync(dir), words: 6, session: 'test',
        promptSha: createHash('sha256').update(query).digest('hex').slice(0, 12),
        candidates: candidates.map((c, i) => ({ rank: i + 1, ...c })), injected: candidates.slice(0, 2),
      });
      expect(line).not.toContain(query);
    }
  });

  it.each([
    // An older server names no limits.
    [undefined, {}, ['a'], ['a', 'b', 'c', 'd']],
    [{ minSimilarity: 0.4, maxGap: 0.15, nearMiss: 0.2 }, {}, ['a', 'b', 'c'], ['a', 'b', 'c', 'd', 'e']],
    [{ minSimilarity: 0.4, maxGap: 0.15, nearMiss: 0.2 }, { ENGRAM_RECALL_MIN_SIM: '0.5' }, ['a', 'b'], ['a', 'b', 'c', 'd', 'e']],
    [{ minSimilarity: 0.4, maxGap: 0.15, nearMiss: 0.2 }, { ENGRAM_RECALL_MAX_GAP: '0.05' }, ['a'], ['a', 'b', 'c', 'd', 'e']],
  ])('takes its limits from the server, and from the environment first: %j %j', (hint, env, injected, logged) => {
    const scores = { a: 0.56, b: 0.5, c: 0.42, d: 0.36, e: 0.25, f: 0.1 };
    fs.writeFileSync(calls + '.project', JSON.stringify({ hint, results: Object.entries(scores).map(([name, score]) => ({
      id: `${name}0000000-abcd`, score, type: 'semantic', content: `Memory ${name}`, createdAt: '2026-11-21',
    })) }));
    fs.writeFileSync(calls + '.shared', JSON.stringify({ hint, results: [] }));
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    const { stdout } = execute(script, JSON.stringify({ cwd: dir, prompt: query }), false, '', env);
    expect([...stdout.matchAll(/Memory (\w)/g)].map(([, name]) => name)).toEqual(injected);
    const { candidates } = JSON.parse(fs.readFileSync(path.join(dir, 'logs', 'recall.log'), 'utf8'));
    expect(candidates.map(({ id8 }: { id8: string }) => id8[0])).toEqual(logged);
  });

  it.each(['invalid', '-0.01', '1.01'])('fails open on invalid ENGRAM_RECALL_MAX_GAP=%s', (gap) => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    const result = execute(script, JSON.stringify({ cwd: dir, prompt: query }), false, gap);
    expect(result).toEqual({ status: 0, stdout: '' });
    expect(fs.existsSync(calls)).toBe(false);
  });

  it.each(['cross-session-message', 'agent-message', 'task-notification'])('skips prompts wrapped in <%s>', (tag) => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-recall.sh', 'http://example');
    const result = execute(script, JSON.stringify({ cwd: dir, prompt: `Host message\n<${tag}>\n${query}` }));
    expect(result).toEqual({ status: 0, stdout: '' });
    expect(fs.existsSync(calls)).toBe(false);
  });

  it('fails open on a recall transport failure', () => {
    const result = run('engram-recall.sh', dir, true);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'logs', 'recall.log'), 'utf8')))
      .toMatchObject({ candidates: [], injected: [] });
  });

  it.each([
    ['7', '000 ', 'Digest', true], ['7', '000 ', '', true], ['6', '000 ', '', true], ['28', '000 ', '', true],
    ['28', '000 127.0.0.1', 'Digest', false], ['22', '000 ', 'Digest', false], ['0', '', 'Digest', false],
  ] as const)('SessionStart checks the configured URL and preserves context (curl %s, peer "%s", "%s")',
    (code, peer, digest, offline) => {
      const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-session-start.sh', 'http://example', dir);
      for (const name of ['engram-memory-mirror.sh', 'engram-code-hint.sh']) fs.writeFileSync(path.join(dir, name), '');
      const context = digest ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: digest } }) : '';
      fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\nprintf "%s" "$DIGEST"\n', { mode: 0o755 });
      const result = execute(script, '{}', false, '', { ENGRAM_API: 'http://other', FAIL_CURL: code, PEER: peer, DIGEST: context });
      expect(result.status).toBe(0);
      const args = JSON.parse(fs.readFileSync(calls, 'utf8'));
      expect(args).toContain('http://other/api/decay/policy');
      expect(args.join(' ')).not.toContain('fixture-token');
      expect(args[args.indexOf('--connect-timeout') + 1]).toBe('1');
      expect(args.join(' ')).not.toMatch(/ -\w*f|--fail/);
      if (!offline) {
        expect(result.stdout).toBe(context);
        return;
      }
      const output = JSON.parse(result.stdout).hookSpecificOutput;
      expect(output.hookEventName).toBe('SessionStart');
      expect(output.additionalContext.split('\n')).toEqual([
        ...(digest ? [digest] : []),
        expect.stringMatching(/http:\/\/other is not running.*recall hints are off.*Memory tools still work.*once.*engram start.*service/),
      ]);
    });

  it('SessionStart says when the server refuses the key of this session', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-session-start.sh', 'http://example', dir);
    for (const name of ['engram-memory-mirror.sh', 'engram-code-hint.sh']) fs.writeFileSync(path.join(dir, name), '');
    fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\n', { mode: 0o755 });
    fs.writeFileSync(calls + '.project', '401 127.0.0.1');
    const { hookSpecificOutput } = JSON.parse(execute(script, '{}').stdout);
    expect(hookSpecificOutput.additionalContext).toMatch(/refuses this session: ENGRAM_API_KEY is missing or wrong.*session saving are off/);
  });

  it.each([
    ['127.0.0.1', { no_proxy: 'corp.example' }, 'corp.example,localhost,127.0.0.1,::1,127.0.0.1'],
    ['127.0.0.1', { no_proxy: undefined, NO_PROXY: 'corp.example' }, 'corp.example,localhost,127.0.0.1,::1,127.0.0.1'],
    ['127.0.0.1', { no_proxy: undefined, NO_PROXY: undefined }, 'localhost,127.0.0.1,::1,127.0.0.1'],
    ['127.0.0.1', { no_proxy: '*' }, '*'],
    ['192.168.1.20', { no_proxy: 'corp.example' }, 'corp.example,localhost,127.0.0.1,::1,192.168.1.20'],
    ['studio.lan', { no_proxy: undefined, NO_PROXY: undefined }, 'localhost,127.0.0.1,::1,studio.lan'],
    ['fd00::20', { no_proxy: undefined, NO_PROXY: undefined }, 'localhost,127.0.0.1,::1,fd00::20'],
  ])('keeps requests to the server at %s away from a proxy: %j', (host, env, expected) => {
    const memory = path.join(dir, '.claude/projects/-work/memory/deploy.md');
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(memory, 'Deploys go through the release branch.');
    fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\n', { mode: 0o755 });
    const inputs: Record<string, string> = {
      'engram-recall.sh': JSON.stringify({ cwd: dir, prompt: query }),
      'engram-session-end.sh': sessionInput(),
      'engram-memory-mirror.sh': JSON.stringify({ cwd: dir, tool_input: { file_path: memory } }),
      'engram-code-hint.sh': JSON.stringify({ cwd: dir, tool_name: 'Grep', tool_input: { pattern: 'getCost' } }),
      'engram-session-start.sh': '{}',
    };
    for (const [file, input] of Object.entries(inputs)) {
      fs.rmSync(calls + '.no_proxy', { force: true });
      const script = installHookScript(path.join(__dirname, '../../templates'), dir, file, serverUrl(host, 1), dir);
      expect(execute(script, input, false, '', { CLAUDE_CONFIG_DIR: '', ...env }).status).toBe(0);
      const seen = fs.readFileSync(calls + '.no_proxy', 'utf8').trim().split('\n');
      expect(new Set(seen), file).toEqual(new Set([expected]));
    }
  });

  it.each([
    ['C:\\Users\\Alex\\.claude\\projects\\C--work\\memory\\deploy.md', ''],
    ['C:\\Claude\\work\\projects\\C--work\\memory\\deploy.md', 'C:\\Claude\\work'],
    ['/accounts/work/projects/C--work/memory/deploy.md', '/accounts/work/'],
    ['/accounts/work/projects/C--work/memory/deploy.md', ''],
  ])('mirrors a memory file at %s with CLAUDE_CONFIG_DIR=%s', (file, configDir) => {
    // The Windows path is a relative one here: the hook only has to find the file.
    const real = file.startsWith('/') ? path.join(dir, file) : path.join(dir, file.replaceAll('\\', '/'));
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, 'Deploys go through the release branch.');
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-memory-mirror.sh', 'http://example', dir);
    fs.writeFileSync(path.join(dir, 'in-dir.sh'), `cd "${dir}" && . "${script}"`);
    const absolute = file.startsWith('/');
    execute(path.join(dir, 'in-dir.sh'), JSON.stringify({ cwd: dir, tool_input: { file_path: absolute ? real : file } }), false, '',
      { CLAUDE_CONFIG_DIR: absolute && configDir ? path.join(dir, configDir) : configDir });
    if (absolute && !configDir) expect(fs.existsSync(calls)).toBe(false);
    // Another account can have a file of the same name for the same project.
    else expect(bodies()[0].metadata).toEqual({ claudeMemoryFile: configDir ? (absolute ? real : file.replaceAll('\\', '/')) : 'C--work/memory/deploy.md' });
  });

  it('keeps the records of the ordinary account when its folder is named explicitly', () => {
    const memory = path.join(dir, '.claude/projects/-work/memory/deploy.md');
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(memory, 'Deploys go through the release branch.');
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-memory-mirror.sh', 'http://example', dir);
    execute(script, JSON.stringify({ cwd: dir, tool_input: { file_path: memory } }), false, '', { HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, '.claude/') });
    expect(bodies()[0].metadata).toEqual({ claudeMemoryFile: '-work/memory/deploy.md' });
  });

  it('names a folder outside git as the MCP server does on Windows', () => {
    fs.writeFileSync(path.join(dir, 'cygpath'), '#!/bin/bash\n[ "$1" = -w ] && printf "%s\\n" "C:\\\\work\\\\notes"\n', { mode: 0o755 });
    run('engram-session-end.sh', dir);
    expect(bodies()[0].namespace).toBe('C:\\work\\notes');
  });

  it('saves a session whose transcript has a line cut off by a crash', () => {
    const line = (text: string) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: text } });
    const transcript = path.join(dir, 'transcript');
    fs.writeFileSync(transcript, [line('We kept the queue in Postgres.'), line('Torn away here').slice(0, 60),
      line('Then we fixed the retry counter.')].join('\n'));
    const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-session-end.sh', 'http://example', dir);
    execute(script, JSON.stringify({ cwd: dir, session_id: 'test', transcript_path: transcript }));
    expect(bodies()[0].content).toContain('We kept the queue in Postgres. Then we fixed the retry counter.');
  });

  describe('the date of a saved session', () => {
    const said = '2026-01-12T18:00:00.000Z';
    const line = (type: 'user' | 'assistant', timestamp: unknown, content: string, message = {}) =>
      JSON.stringify({ type, timestamp, message: { role: type, content, ...message } });
    /** Opened again two days later: Claude Code notes commands as user lines and its own words as assistant lines. */
    const reopened = [
      line('user', '2026-01-12T17:59:00.000Z', 'Which port?'),
      line('assistant', said, 'The billing API runs on port 4901.'),
      line('assistant', '2026-01-14T09:00:00.000Z', 'No response requested.', { model: '<synthetic>' }),
      line('user', '2026-01-14T09:00:05.000Z', '<command-name>/exit</command-name>'),
      JSON.stringify({ type: 'system', timestamp: '2026-01-14T09:00:06.000Z' }),
    ];
    const undated = [undefined, 5, 'yesterday', '2026-13-45T10:00:00.000Z'].map((at) => [line('assistant', at, 'The billing API runs on port 4901.')]);
    const input = (lines: string[]) => {
      const transcript = path.join(dir, 'transcript');
      fs.writeFileSync(transcript, lines.join('\n'));
      return JSON.stringify({ cwd: dir, session_id: 'test', transcript_path: transcript, reason: 'prompt_input_exit' });
    };

    it('is that of its last message in the hook of the CLI, with and without the server', () => {
      const dist = path.join(dir, 'packages/mcp/dist');
      fs.mkdirSync(dist, { recursive: true });
      fs.writeFileSync(path.join(dist, 'store-session.js'), `exports.storeLocalMemory = async ({ eventAt }) => {
        require('node:fs').writeFileSync(process.env.CALLS + '.local', String(eventAt?.toISOString()));
      };`);
      const script = installHookScript(path.join(__dirname, '../../templates'), dir, 'engram-session-end.sh', 'http://example', dir);
      for (const [lines, expected] of [[reopened, said], ...undated.map((lines) => [lines, undefined])] as Array<[string[], string | undefined]>) {
        fs.rmSync(calls + '.bodies', { force: true });
        execute(script, input(lines), false, '', { FAIL_CURL: '7' });
        expect(bodies()[0].content).toContain('port 4901');
        expect(bodies()[0].eventAt, lines[0]).toBe(expected);
        expect(fs.readFileSync(calls + '.local', 'utf8')).toBe(String(expected));
      }
    });

    it.each(['the plugin', 'the standalone script'])('is that of its last message in %s', async (which) => {
      const log = path.join(dir, 'ended');
      fs.writeFileSync(path.join(dir, 'npx'), `#!/bin/bash\ncat > /dev/null\nprintf '%s' "$ENGRAM_SESSION_ENDED_AT" > "${log}.part"\nmv "${log}.part" "${log}"\n`, { mode: 0o755 });
      const root = path.join(__dirname, '../../../..');
      const command = JSON.parse(fs.readFileSync(path.join(root, 'plugins/engram/hooks/hooks.json'), 'utf8')).hooks.SessionEnd[0].hooks[0].command as string;
      for (const [lines, expected] of [[reopened, said], [undated[0]!, '']] as const) {
        fs.rmSync(log, { force: true });
        const result = spawnSync('bash', which === 'the plugin' ? ['-c', command] : [path.join(root, 'scripts/claude-code-hook.sh')], {
          input: input([...lines]), cwd: dir, timeout: 10_000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: dir, ENGRAM_HOME: dir },
        });
        expect(result.status).toBe(0);
        await expect.poll(() => fs.existsSync(log), { timeout: 5000 }).toBe(true);
        expect(fs.readFileSync(log, 'utf8')).toBe(expected);
      }
    });
  });

  it('heals an update missing only the code hint script', () => {
    const script = installHookScript(path.join(__dirname, '../../templates'), dir,
      'engram-session-start.sh', 'http://example', dir);
    fs.writeFileSync(path.join(dir, 'engram-memory-mirror.sh'), '');
    fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\necho "$*" >> "$CALLS"\n', { mode: 0o755 });
    expect(execute(script, '{}').status).toBe(0);
    expect(fs.readFileSync(calls, 'utf8')).toContain('refresh-local-integrations');
  });

  it('passes stdin and safely quoted paths to SessionStart', () => {
    const repo = path.join(dir, "repo's $literal");
    const db = path.join(dir, "db's $literal");
    const script = installHookScript(path.join(__dirname, '../../templates'), dir,
      'engram-session-start.sh', 'http://example', repo, db);
    fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\nprintf "%s\\n" "$1" "$ENGRAM_DB_PATH" "$ENGRAM_SOURCE"\ncat\n', { mode: 0o755 });
    const result = execute(script, '{"cwd":"/tmp"}');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${repo}/packages/mcp/dist/session-start.js\n${db}\nclaude-code\n{"cwd":"/tmp"}`);
  });
});

describe('plugin hooks', () => {
  let dir: string;
  let home: string;
  let project: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engram-plugin-')));
    home = path.join(dir, 'home');
    project = path.join(dir, "client's project");
    for (const folder of [home, project, path.join(dir, 'bin')]) fs.mkdirSync(folder);
    // npx as npm runs it: the package's programs first on PATH.
    fs.writeFileSync(path.join(dir, 'bin', 'npx'), `#!/bin/bash
printf '%s\\n' "$PWD" "$*" >> "$LOG.npx"
export PATH="$PROGRAMS:$PATH"
exec "\${@:4}"
`, { mode: 0o755 });
    fs.mkdirSync(path.join(dir, 'programs'));
    for (const name of ['engram-session-start', 'engram-store-session', 'engram-store-memory-file']) {
      fs.writeFileSync(path.join(dir, 'programs', name), `#!/bin/bash
jq -Rsc --arg name "$(basename "$0")" --arg cwd "$PWD" '{$name, $cwd, input:., project:env.ENGRAM_CWD}' > "$LOG.part"
mv "$LOG.part" "$LOG"
`, { mode: 0o755 });
    }
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function plugin(event: string, input: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../../plugins/engram/hooks/hooks.json'), 'utf8'));
    const log = path.join(dir, 'log');
    const result = spawnSync('sh', ['-c', manifest.hooks[event][0].hooks[0].command], {
      cwd: project, input: JSON.stringify({ cwd: project, ...input }), encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, HOME: home, LOG: log,
        PROGRAMS: path.join(dir, 'programs'), ENGRAM_DB_PATH: '', CLAUDE_CONFIG_DIR: '', CLAUDE_PROJECT_DIR: '', ...env },
    });
    expect(result.status).toBe(0);
    return log;
  }

  it('asks npm for the package from the home folder, never from the open project', async () => {
    const transcript = path.join(dir, 'transcript');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: 'We keep the old queue until March.' } }));
    const memory = path.join(home, '.claude/projects/-work/memory/deploy.md');
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(memory, 'Deploys go through the release branch.');
    for (const [event, input, name, text] of [
      ['SessionStart', {}, 'engram-session-start', JSON.stringify({ cwd: project })],
      ['SessionEnd', { reason: 'exit', transcript_path: transcript }, 'engram-store-session',
        'Session summary: We keep the old queue until March.'],
      ['PostToolUse', { tool_input: { file_path: memory } }, 'engram-store-memory-file', memory],
    ] as const) {
      const log = await plugin(event, input, { CLAUDE_PROJECT_DIR: dir });
      await expect.poll(() => fs.existsSync(log), { timeout: 10_000 }).toBe(true);
      // SessionStart receives the input unchanged and resolves the project itself.
      expect(JSON.parse(fs.readFileSync(log, 'utf8'))).toEqual({ name, cwd: home, input: text, project: event === 'SessionStart' ? null : dir });
      expect(fs.readFileSync(log + '.npx', 'utf8').split('\n')[0], event).toBe(home);
      fs.rmSync(log);
      fs.rmSync(log + '.npx');
    }
  });

  it('mirrors memory files of a second Claude account', async () => {
    const account = path.join(dir, 'accounts', 'work');
    const memory = path.join(account, 'projects/-work/memory/deploy.md');
    const log = await plugin('PostToolUse', { tool_input: { file_path: memory } }, { CLAUDE_CONFIG_DIR: account + '/' });
    await expect.poll(() => fs.existsSync(log), { timeout: 5000 }).toBe(true);
    expect(JSON.parse(fs.readFileSync(log, 'utf8'))).toMatchObject({ input: memory, project });
    fs.rmSync(log);
    // The same folder name inside a project is no memory of Claude Code.
    await plugin('PostToolUse', { tool_input: { file_path: memory } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(fs.existsSync(log)).toBe(false);
  });
});
