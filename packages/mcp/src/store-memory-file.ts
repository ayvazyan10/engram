#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { readContent, storeLocalMemory } from './store-session.js';

async function main(): Promise<void> {
  const file = await readContent(process.argv, process.stdin);
  if (!file || !path.isAbsolute(file)) return;
  const slashes = (name: string): string => path.normalize(name).split(path.sep).join('/');
  const match = slashes(file).match(/^(.*)\/projects\/([^/]+\/memory\/([^/]*\.md))$/);
  if (!match || match[3] === 'MEMORY.md') return;
  // A second Claude account keeps its files in CLAUDE_CONFIG_DIR.
  const account = process.env['CLAUDE_CONFIG_DIR'];
  if (!match[1]!.endsWith('/.claude') && !(account && match[1] === slashes(path.resolve(account)))) return;
  if (!(await fs.lstat(file)).isFile()) return;
  const content = await fs.readFile(file, 'utf8');
  if (!content) return;

  await storeLocalMemory({
    content, type: 'semantic', source: 'claude-code',
    tags: ['memory-file', 'memory-file:' + match[3]],
    metadata: { claudeMemoryFile: match[2] },
  }, process.env);
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error('[engram-store-memory-file] Could not mirror memory file:', err);
  });
}
