import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ensureGlobalRules } from './globalRules.ts';

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-rules-'));
  vi.stubEnv('CODEX_HOME', directory);
  vi.stubEnv('ENGRAM_GLOBAL_RULES', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

it.each([
  ['UTF-16', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Мои правила\r\n', 'utf16le')])],
  ['Windows-1252', Buffer.from('Répondre en français.\r\n', 'latin1')],
])('leaves a %s rules file unchanged', async (_, bytes) => {
  const file = path.join(directory, 'AGENTS.md');
  fs.writeFileSync(file, bytes);
  await expect(ensureGlobalRules('codex')).rejects.toThrow('not UTF-8');
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(fs.readdirSync(directory)).toEqual(['AGENTS.md']);
});

it('keeps the text of a UTF-8 rules file with a byte-order mark', async () => {
  const file = path.join(directory, 'AGENTS.md');
  const bytes = Buffer.from('﻿Répondre en français.\r\n');
  fs.writeFileSync(file, bytes);
  await ensureGlobalRules('codex');
  const after = fs.readFileSync(file);
  expect(after.subarray(0, bytes.length)).toEqual(bytes);
  expect(after.toString()).toContain('<!-- engram:start -->');
});
