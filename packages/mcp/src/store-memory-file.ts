#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readContent, storeLocalMemory } from './store-session.js';

async function main(): Promise<void> {
  const file = await readContent(process.argv, process.stdin);
  if (!file || !path.isAbsolute(file)) return;
  const slashes = (name: string): string => path.normalize(name).split(path.sep).join('/');
  const match = slashes(file).match(/^(.*)\/projects\/([^/]+\/memory\/([^/]*\.md))$/);
  if (!match || match[3] === 'MEMORY.md') return;
  // Another account than ~/.claude can have a file of the same name for the same project: its key is the whole path.
  // Keep this in step with packages/cli/templates/engram-memory-mirror.sh.
  const account = process.env['CLAUDE_CONFIG_DIR'];
  const second = Boolean(account) && match[1] === slashes(path.resolve(account!))
    && match[1] !== slashes(path.join(os.homedir(), '.claude'));
  if (!second && !match[1]!.endsWith('/.claude')) return;
  if (!(await fs.lstat(file)).isFile()) return;
  const content = await fs.readFile(file, 'utf8');
  if (!content) return;

  await storeLocalMemory({
    content, type: 'semantic', source: 'claude-code',
    tags: ['memory-file', 'memory-file:' + match[3]],
    metadata: { claudeMemoryFile: second ? match[0] : match[2] },
  }, process.env);
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error('[engram-store-memory-file] Could not mirror memory file:', err);
  });
}
