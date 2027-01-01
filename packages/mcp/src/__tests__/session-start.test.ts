import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { buildRecallQuery, runSessionStart, sessionLines } from '../session-start.ts';

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  findMany: vi.fn(),
  versionNotice: vi.fn(),
  closeDb: vi.fn(),
  mkdir: vi.fn(),
  git: vi.fn(),
  getByTag: vi.fn(),
  getContradictionTasks: vi.fn(),
}));

const hit = {
  id: '12345678-abcd', type: 'semantic', source: 'mcp-client', tags: '[]',
  score: 0.62, importance: 0.8, summary: null, content: 'Past project decisions.',
  createdAt: '2026-11-21T12:00:00Z', eventAt: null, metadata: '{}',
} as const;
const decisionLine = 'Recent decisions (7 days):\n[12345678 · 2026-11-21 · mcp-client] Past project decisions.';

vi.mock('../versionNotice.ts', () => ({ versionNotice: mocks.versionNotice }));
vi.mock('node:fs', () => ({ mkdirSync: mocks.mkdir }));
vi.mock('node:child_process', () => ({ execFileSync: mocks.git }));
vi.mock('@engram-ai-memory/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@engram-ai-memory/core')>(),
  getDb: mocks.getDb,
  closeDb: mocks.closeDb,
  NeuralBrain: class {
    getByTag = mocks.getByTag;
    getContradictionTasks = mocks.getContradictionTasks;
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(hit.createdAt));
  mocks.git.mockReturnValue('/work/neuralCore/.git\n');
  mocks.getDb.mockReturnValue({ query: { memories: { findMany: mocks.findMany } } });
  mocks.findMany.mockResolvedValue([hit]);
  mocks.versionNotice.mockResolvedValue('');
});

afterEach(() => vi.restoreAllMocks());

function queriedScope() {
  const { where } = mocks.findMany.mock.calls[0]![0];
  return where({ namespace: 'namespace', archivedAt: 'archivedAt' }, { sql: String.raw });
}

describe('buildRecallQuery', () => {
  it('combines the project basename with the current branch', () => {
    expect(buildRecallQuery('/work/neuralCore/', ' feature/memory\n'))
      .toBe('neuralCore feature/memory');
  });

  it('uses just the directory name when git has no branch', () => {
    expect(buildRecallQuery('/work/neuralCore')).toBe('neuralCore');
  });
});

describe('sessionLines', () => {
  const now = Date.parse(hit.createdAt);

  it('shows a memory with the name it was stored under', async () => {
    mocks.findMany.mockResolvedValue([
      { ...hit, id: 'aaaaaaaa', concept: 'web-1', content: 'Port 4901. Behind the proxy.' }, { ...hit, id: 'bbbbbbbb', concept: 'web-2', content: 'Port 4901. Behind the proxy.' },
      { ...hit, id: 'cccccccc', concept: 'web-3 is off', content: 'web-3 is off.' },
      { ...hit, id: 'dddddddd', concept: 'Shop', content: 'Prices are next.', summary: 'Handover: prices.' },
    ]);
    const write = vi.fn();
    await runSessionStart('{"cwd":"/work/shop"}', { ENGRAM_NAMESPACE_MODE: 'filter', ENGRAM_NAMESPACE: 'shop' }, write);
    const { additionalContext } = JSON.parse(write.mock.calls[0]![0]).hookSpecificOutput;
    expect(additionalContext.split('\n').sort()).toEqual([
      'Latest handover:', 'Recent decisions (7 days):',
      '[aaaaaaaa · 2026-11-21 · mcp-client] web-1: Port 4901.', '[bbbbbbbb · 2026-11-21 · mcp-client] web-2: Port 4901.',
      '[cccccccc · 2026-11-21 · mcp-client] web-3 is off.', '[dddddddd · 2026-11-21 · mcp-client] Shop: Handover: prices.',
    ].sort());
  });

  const mirror = { ...hit, tags: '["memory-file:handover-project.md"]',
    content: '---\ntitle: Internal title\n---\nMirror body.', summary: 'Mirror summary.' };

  it('prefers plain handovers on the same UTC day, then recency over importance', () => {
    const handoff = { ...hit, id: 'aaaaaaaa', content: 'Handoff for today.', importance: 0.1,
      createdAt: '2026-11-21T06:00:00Z' };
    const older = { ...hit, id: 'bbbbbbbb', content: 'Handover yesterday.', importance: 1,
      createdAt: '2026-11-20T22:00:00Z' };
    expect(sessionLines([older, handoff, mirror], hit.source, now))
      .toBe('Latest handover:\n[aaaaaaaa · 2026-11-21 · mcp-client] Handoff for today.');
    expect(sessionLines([older, mirror], hit.source, now))
      .toBe('Latest handover:\n[12345678 · 2026-11-21 · mcp-client] Mirror body.');
  });

  it('shows other memory-file mirrors by their frontmatter description', () => {
    const file = { ...hit, tags: '["memory-file","memory-file:notes.md"]',
      content: '---\nname: notes\ndescription: "One-line hook."\n---\nLong body.' };
    expect(sessionLines([file], hit.source, now))
      .toBe('Recent decisions (7 days):\n[12345678 · 2026-11-21 · mcp-client] One-line hook.');
    expect(sessionLines([{ ...file, content: '---\nname: notes\n---\nBody.' }], hit.source, now)).toBe('');
  });

  it.each(['A sentence. ', '一。', 'A heading\n', 'A phrase '])('cuts long handovers at %j', (start) => {
    expect(sessionLines([{ ...hit, tags: '["handover"]', content: start + 'x'.repeat(1500) }], hit.source, now))
      .toBe(`Latest handover:\n[12345678 · 2026-11-21 · mcp-client] ${start.trimEnd()} … (full: search_memory id 12345678)`);
  });

  it('cuts before an emoji that straddles the limit without a word break', () => {
    for (const [tags, limit] of [['[]', 220], ['["pinned"]', 800], ['["handover"]', 1500]] as const) {
      const prefix = '文'.repeat(limit - 1);
      const lines = sessionLines([{ ...hit, tags, content: prefix + '😀続' }], hit.source, now);
      expect(lines).toContain(prefix + (limit === 220 ? '…' : ' …'));
    }
  });

  it('shows a decision past its list number or abbreviation and stops at the first sentence', () => {
    for (const [content, expected] of [
      ['1. Build the app\n2. Publish it', '1. Build the app'],
      ['Decision: keep SQLite, e.g. for offline use. More details.', 'Decision: keep SQLite, e.g. for offline use.'],
      ['We keep Node v. 22. Details.', 'We keep Node v. 22.'],
      ['Храним в SQLite, т. е. в одном файле. Детали.', 'Храним в SQLite, т. е. в одном файле.'],
      ['Порт занят, см. журнал. Детали.', 'Порт занят, см. журнал.'],
      ['Port: 3000. More details.', 'Port: 3000.'],
    ] as const) {
      expect(sessionLines([{ ...hit, content }], hit.source, now)).toBe(decisionLine.replace(hit.content, expected));
      expect(sessionLines([{ ...hit, name: 'Server', content }], hit.source, now))
        .toBe(decisionLine.replace(hit.content, 'Server: ' + expected));
    }
  });

  it('shows a pinned memory with a "User:" line, but no raw transcript', () => {
    const pin = { ...hit, tags: '["pinned"]' };
    expect(sessionLines([{ ...pin, content: 'Staging login\nUser: deploy' }], hit.source, now)).toContain('User: deploy');
    expect(sessionLines([{ ...pin, content: 'User: hello\nAssistant: hi' }], hit.source, now)).toBe('');
  });

  it('applies the rolling cutoff inclusively and keeps up to three older pins', () => {
    const cutoff = now - 7 * 86400000;
    const old = { ...hit, createdAt: new Date(cutoff - 1).toISOString() };
    expect(sessionLines([old, { ...old, tags: '["handover"]' }], hit.source, now)).toBe('');
    const pins = [1, 2, 3, 4].map((n) => ({ ...old, id: 'pin-' + n, tags: '["pinned"]', content: 'Pin ' + n }));
    const lines = sessionLines([...pins, { ...hit, createdAt: new Date(cutoff).toISOString() }], hit.source, now);
    expect(lines.split('\n')).toHaveLength(6);
    expect(lines).not.toContain('Pin 4');
    expect(lines).toContain('Recent decisions (7 days):\n[12345678 · 2026-11-14');
  });

  it('shows the first sentence of the five newest distinct decisions and cuts long words at the preceding space', () => {
    const notes = [1, 2, 3, 4, 5, 6].map((n) => ({ ...hit, id: 'note-' + n,
      importance: n === 1 ? 1 : 0.8, content: 'Decision ' + n + '. Details.',
      createdAt: new Date(now - (6 - n) * 1000).toISOString() }));
    const duplicate = { ...notes[5]!, id: 'other-id' };
    const sameId = { ...notes[4]!, id: notes[5]!.id, content: 'Duplicate ID.' };
    const lines = sessionLines([...notes, duplicate, sameId], hit.source, now).split('\n');
    expect(lines.slice(1).map((line) => line.split('] ')[1])).toEqual([6, 5, 4, 3, 2].map((n) => 'Decision ' + n + '.'));
    expect(sessionLines([{ ...hit, content: 'Keep ' + 'abc '.repeat(53) + 'longword' }], hit.source, now))
      .toContain('Keep ' + 'abc '.repeat(53).trimEnd() + '…');
  });
});

describe('runSessionStart', () => {
  const env = { ENGRAM_DB_PATH: '/tmp/engram-hook-test/memory.db' };

  it('uses the main repository of the Claude project worktree even after a change of cwd', async () => {
    await runSessionStart('{"cwd":"/work/other"}', { ...env, CLAUDE_PROJECT_DIR: '/work/feature-worktree/nested' }, vi.fn());
    expect(mocks.git).toHaveBeenCalledWith('git', [
      '-C', '/work/feature-worktree/nested', 'rev-parse', '--path-format=absolute', '--git-common-dir',
    ], expect.objectContaining({ timeout: 3000 }));
    expect(queriedScope()).toBe('namespace = /work/neuralCore AND archivedAt IS NULL');
  });

  it('falls back to the git top level when old git echoes an unsupported --path-format', async () => {
    mocks.git.mockImplementation((_command: string, args: readonly string[]) =>
      args.includes('--path-format=absolute') ? '--path-format=absolute\n.git\n' : '/work/neuralCore\n');
    await runSessionStart('{"cwd":"/work/neuralCore/nested"}', env, vi.fn());
    expect(mocks.git).toHaveBeenCalledWith('git', [
      '-C', '/work/neuralCore/nested', 'rev-parse', '--show-toplevel',
    ], expect.any(Object));
    expect(queriedScope()).toBe('namespace = /work/neuralCore AND archivedAt IS NULL');
  });

  it('emits grouped memory lines and appends the version notice', async () => {
    const write = vi.fn();
    mocks.findMany.mockResolvedValue([
      { ...hit, id: '44444444-abcd', content: 'Fourth decision.', score: 0.5 },
      hit,
      { ...hit, id: '22222222-abcd', importance: 0.3, tags: '["handover"]', summary: 'Next steps.' },
      { ...hit, id: '33333333-abcd', importance: 0.1, tags: '["pinned"]', score: 0.5, content: 'x'.repeat(801) },
    ]);
    mocks.versionNotice.mockResolvedValue('Update available.');
    expect(await runSessionStart('{"cwd":"/work/neuralCore"}', env, write)).toBe(0);
    expect(JSON.parse(write.mock.calls[0]![0] as string)).toEqual({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: [
        'Pinned:', '[33333333 · 2026-11-21 · mcp-client] ' + 'x'.repeat(800) + ' … (full: search_memory id 33333333)',
        'Latest handover:', '[22222222 · 2026-11-21 · mcp-client] Next steps.',
        'Recent decisions (7 days):', '[44444444 · 2026-11-21 · mcp-client] Fourth decision.', decisionLine.split('\n')[1], '', 'Update available.',
      ].join('\n') },
    });
    expect(queriedScope()).toBe('namespace = /work/neuralCore AND archivedAt IS NULL');
    expect(mocks.closeDb).toHaveBeenCalledOnce();
  });

  it('goes by the date from which a text holds: a rewritten handover stays, an old fact stored today is not recent (A2-05)', async () => {
    const write = vi.fn();
    const handover = { ...hit, id: 'aaaaaaaa', tags: '["handover"]', content: 'Handover: the DNS change is next.',
      createdAt: '2026-11-12T08:00:00.000Z', metadata: '{"contentUpdatedAt":"2026-11-21T09:00:00.000Z"}' };
    const dayBefore = { ...hit, id: 'bbbbbbbb', tags: '["handover"]', content: 'Handover of the day before.', createdAt: '2026-11-20T08:00:00.000Z' };
    const fromOldSession = { ...hit, id: 'cccccccc', content: 'Said long ago.', eventAt: '2026-10-01T12:00:00.000Z' };
    mocks.findMany.mockResolvedValue([dayBefore, handover, fromOldSession]);
    await runSessionStart('{}', env, write);
    expect(JSON.parse(write.mock.calls[0]![0] as string).hookSpecificOutput.additionalContext)
      .toBe('Latest handover:\n[aaaaaaaa · 2026-11-21 · mcp-client] Handover: the DNS change is next.');
    const { columns } = mocks.findMany.mock.calls[0]![0] as { columns: Record<string, boolean> };
    expect(columns).toMatchObject({ createdAt: true, eventAt: true, metadata: true });
  });

  it('shows the handover stored last when two are from the same session', async () => {
    const said = { tags: '["handover"]', eventAt: '2026-11-20T18:00:00.000Z' };
    const first = { ...hit, id: 'aaaaaaaa', content: 'Handover: the DNS change is next.', createdAt: '2026-11-21T04:30:00.000Z', ...said };
    const last = { ...hit, id: 'bbbbbbbb', content: 'Handover: the DNS change is done.', createdAt: '2026-11-21T04:30:01.000Z', ...said };
    for (const rows of [[first, last], [last, first]]) {
      const write = vi.fn();
      mocks.findMany.mockResolvedValue(rows);
      await runSessionStart('{}', env, write);
      expect(JSON.parse(write.mock.calls[0]![0] as string).hookSpecificOutput.additionalContext)
        .toBe('Latest handover:\n[bbbbbbbb · 2026-11-20 · mcp-client] Handover: the DNS change is done.');
    }
  });

  it('shows a handover from a computer whose clock is a little ahead, not one dated next year', async () => {
    const at = (createdAt: string) => ({ ...hit, id: 'aaaaaaaa', tags: '["handover"]', content: 'Handover: the DNS change is done.', createdAt });
    const write = vi.fn();
    mocks.findMany.mockResolvedValue([at('2026-11-21T12:05:00.000Z')]);
    await runSessionStart('{}', env, write);
    expect(JSON.parse(write.mock.calls[0]![0] as string).hookSpecificOutput.additionalContext).toContain('Handover: the DNS change is done.');
    mocks.findMany.mockResolvedValue([at('2027-11-21T12:00:00.000Z')]);
    await runSessionStart('{}', env, write);
    expect(write).toHaveBeenCalledOnce();
  });

  it('reuses tilde expansion and isolated namespace settings', async () => {
    await runSessionStart('{}', {
      ENGRAM_DB_PATH: '~/hook-test/memory.db', ENGRAM_SOURCE: 'claude-code',
      ENGRAM_NAMESPACE_MODE: 'isolated', ENGRAM_NAMESPACE: 'work',
    }, vi.fn());
    expect(mocks.getDb).toHaveBeenCalledWith(path.join(os.homedir(), 'hook-test/memory.db'));
    expect(queriedScope()).toBe('namespace = work AND archivedAt IS NULL');
    expect(mocks.git).not.toHaveBeenCalled();
  });

  it('still recalls project memory when git fails', async () => {
    mocks.git.mockImplementation(() => { throw new Error('not a repository'); });
    await runSessionStart('{"cwd":"/work/neuralCore"}', env, vi.fn());
    expect(queriedScope()).toBe('namespace = /work/neuralCore AND archivedAt IS NULL');
  });

  it('skips search outside git at a filesystem root or the home directory', async () => {
    mocks.git.mockImplementation(() => { throw new Error('not a repository'); });
    const write = vi.fn();
    for (const cwd of [path.parse(process.cwd()).root, os.homedir()]) {
      expect(await runSessionStart(JSON.stringify({ cwd }), env, write)).toBe(0);
    }
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('skips search when namespace mode is none even with an explicit namespace', async () => {
    const write = vi.fn();
    await runSessionStart('{}', { ...env, ENGRAM_NAMESPACE_MODE: 'none', ENGRAM_NAMESPACE: 'work' }, write);
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['getDb', 'findMany', 'closeDb'] as const)('is silent and exits zero when %s throws', async (method) => {
    mocks[method].mockImplementation(() => { throw new Error('brain failed'); });
    const stdout = vi.spyOn(process.stdout, 'write');
    expect(await runSessionStart('{"cwd":"/work/neuralCore"}', env)).toBe(0);
    expect(stdout).not.toHaveBeenCalled();
    expect(mocks.closeDb).toHaveBeenCalledOnce();
  });

  it('keeps the recalled context without counting pending sessions', async () => {
    mocks.getByTag.mockImplementation(() => { throw new Error('brain failed'); });
    const write = vi.fn();
    expect(await runSessionStart('{"cwd":"/work/neuralCore"}', env, write)).toBe(0);
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]![0]).toContain('Past project decisions.');
    expect(write.mock.calls[0]![0]).not.toContain('get_distill_tasks');
    expect(mocks.getByTag).not.toHaveBeenCalled();
  });

  it('keeps recalled context without counting contradiction candidates', async () => {
    mocks.getContradictionTasks.mockRejectedValue(new Error('read failed'));
    const write = vi.fn();
    await runSessionStart('{}', env, write);
    expect(JSON.parse(write.mock.calls[0]![0] as string).hookSpecificOutput.additionalContext)
      .toBe(decisionLine);
    expect(mocks.getContradictionTasks).not.toHaveBeenCalled();
  });

  it.each([0, 2, 100])('omits reminders for %s pending contradictions and pending distillation', async (count) => {
    mocks.getByTag.mockResolvedValue([{ namespace: 'work' }]);
    mocks.getContradictionTasks.mockResolvedValue(Array.from({ length: count }, () => ({})));
    const write = vi.fn();
    await runSessionStart('{}', env, write);
    const output = JSON.parse(write.mock.calls[0]![0] as string).hookSpecificOutput.additionalContext as string;
    expect(output).toBe(decisionLine);
    expect(output).not.toContain('get_distill_tasks');
    expect(mocks.getContradictionTasks).not.toHaveBeenCalled();
    expect(output).not.toContain('get_contradiction_tasks');
  });

  it('is silent and exits zero when the DB directory cannot be created', async () => {
    mocks.mkdir.mockImplementation(() => { throw new Error('invalid DB path'); });
    const write = vi.fn();
    expect(await runSessionStart('{}', env, write)).toBe(0);
    expect(write).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it('ignores malformed hook input without opening the brain', async () => {
    const write = vi.fn();
    expect(await runSessionStart('not JSON', env, write)).toBe(0);
    expect(write).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it('does not inject an empty search result', async () => {
    mocks.findMany.mockResolvedValue([]);
    const write = vi.fn();
    expect(await runSessionStart('{}', env, write)).toBe(0);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([false, true])('omits distillation reminders with or without a search hit: hit=%s', async (hasHit) => {
    mocks.findMany.mockResolvedValue(hasHit ? [hit] : []);
    mocks.getByTag.mockResolvedValue([{ namespace: 'work' }, { namespace: null }]);
    const write = vi.fn();
    await runSessionStart('{}', env, write);
    if (hasHit) {
      const output = JSON.parse(write.mock.calls[0]![0] as string).hookSpecificOutput.additionalContext as string;
      expect(output).toBe(decisionLine);
    } else {
      expect(write).not.toHaveBeenCalled();
    }
    expect(mocks.getByTag).not.toHaveBeenCalled();
  });

  it('adds no reminder when pending sessions are outside the caller scope', async () => {
    mocks.getByTag.mockResolvedValue([{ namespace: 'other' }]);
    const write = vi.fn();
    await runSessionStart('{}', env, write);
    expect(JSON.parse(write.mock.calls[0]![0] as string).hookSpecificOutput.additionalContext)
      .toBe(decisionLine);
    expect(queriedScope()).toBe('namespace = /work/neuralCore AND archivedAt IS NULL');
    expect(mocks.getByTag).not.toHaveBeenCalled();
  });

  it('keeps pins regardless of similarity and filters routine notes, transcripts and other clients’ episodes', async () => {
    mocks.findMany.mockResolvedValue([
      { ...hit, id: '11111111-abcd', content: 'User: old prompt', summary: 'Decision.' },
      { ...hit, id: '22222222-abcd', type: 'procedural', summary: 'Assistant: old reply' },
      { ...hit, id: '33333333-abcd', type: 'episodic', content: 'Other client episode.' },
      { ...hit, id: '44444444-abcd', importance: 0.79, content: 'Routine note.' },
      { ...hit, id: '55555555-abcd', tags: '["pinned"]', score: 0.61, content: 'Below the gate.' },
      { ...hit, type: 'episodic', source: 'claude-code' },
    ]);
    const write = vi.fn();
    await runSessionStart('{}', { ...env, ENGRAM_RECALL_MIN_SIM: '0.62', ENGRAM_SOURCE: 'claude-code' }, write);
    expect(JSON.parse(write.mock.calls[0]![0] as string).hookSpecificOutput.additionalContext)
      .toBe('Pinned:\n[55555555 · 2026-11-21 · mcp-client] Below the gate.\nRecent decisions (7 days):\n[12345678 · 2026-11-21 · claude-code] Past project decisions.');
  });
});
