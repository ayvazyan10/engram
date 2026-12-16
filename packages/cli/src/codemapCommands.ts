/**
 * `engram map …` — the code map (codemap.db next to engram.db).
 *
 * The namespace must match what the MCP server resolves in 'project' mode
 * (packages/mcp/src/namespaceEnv.ts), or `code_map` finds nothing.
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import type { Command } from 'commander';

const HOOK_BEGIN = '# >>> engram code map >>>';
const HOOK_END = '# <<< engram code map <<<';
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Call the exact node and CLI that installed the hook. A bare `engram` resolves
 * through git's PATH, where an older global install without `map` can shadow
 * this one, and the hook discards errors, so the index would silently go stale.
 */
function hookBlock(): string {
  const cli = shellQuote(fs.realpathSync(process.argv[1] ?? ''));
  return [
    HOOK_BEGIN,
    `(${shellQuote(process.execPath)} ${cli} map index --files $(git diff-tree --no-commit-id --name-only -r HEAD) >/dev/null 2>&1 || true) &`,
    HOOK_END,
  ].join('\n');
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** Worktree root to index, and the namespace the MCP server uses for it. */
function resolveRepo(dir: string): { root: string; namespace: string } {
  let root: string;
  try {
    root = git(dir, 'rev-parse', '--show-toplevel');
  } catch {
    throw new Error(`${dir} is not inside a git repository.`);
  }
  const fromEnv = process.env['ENGRAM_NAMESPACE'];
  if (fromEnv) return { root, namespace: fromEnv };
  try {
    const commonDir = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    if (path.isAbsolute(commonDir)) {
      if (git(commonDir, 'rev-parse', '--is-bare-repository') === 'true') return { root, namespace: commonDir };
      if (path.basename(commonDir) === '.git') return { root, namespace: path.dirname(commonDir) };
    }
  } catch {
    // Older git without --path-format: fall back to the top level, as namespaceEnv does.
  }
  return { root, namespace: root };
}

async function openCodeMap(dbPath: string) {
  const { CodeMap, defaultCodeMapPath } = await import('@engram-ai-memory/core');
  const file = defaultCodeMapPath(dbPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return CodeMap.open(file);
}

function hookPath(dir: string): string {
  const hooks = git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks');
  return path.join(hooks, 'post-commit');
}

function withoutBlock(text: string): string {
  const start = text.indexOf(HOOK_BEGIN);
  const end = text.indexOf(HOOK_END);
  if (start < 0 || end < start) return text;
  return (text.slice(0, start) + text.slice(end + HOOK_END.length)).replace(/\n{3,}/g, '\n\n');
}

function installHook(dir: string): string {
  const file = hookPath(dir);
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '#!/bin/sh\n';
  const base = withoutBlock(current).replace(/\n*$/, '\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${base}\n${hookBlock()}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function uninstallHook(dir: string): string {
  const file = hookPath(dir);
  if (fs.existsSync(file)) {
    const current = fs.readFileSync(file, 'utf8');
    const next = withoutBlock(current);
    if (current !== next) fs.writeFileSync(file, next);
  }
  return file;
}

/** `dbPath` returns the engram.db path the MCP server would use. */
export function registerMapCommands(program: Command, dbPath: () => string): void {
  const map = program.command('map').description('Code map: index a repository for structure queries (code_map tool)');

  async function index(dir: string | undefined, opts: { files?: string[] }, command: Command) {
    const { root, namespace } = resolveRepo(path.resolve(dir ?? '.'));
    const engramDb = dbPath();
    const codeMap = await openCodeMap(engramDb);
    try {
      const files = opts.files?.map((file) => path.resolve(file));
      const report = await codeMap.index({ root, namespace, files });
      console.log(`Indexed ${namespace}: ${report.filesSeen} files seen, ${report.filesParsed} parsed, `
        + `${report.filesRemoved} removed, ${report.nodes} nodes, ${report.edges} edges in ${Math.round(report.ms)} ms`);
      // Re-link memories to code by the paths and names they mention; no memory database, nothing to link.
      if (fs.existsSync(engramDb)) {
        const linked = codeMap.relinkMemories(engramDb, namespace);
        console.log(`Linked ${linked.memories} memories (${linked.refs} refs)`);
      }
      if (command.name() === 'on') {
        console.log(`Installed: ${installHook(root)}`);
        codeMap.setDeclined(namespace, false);
      }
    } finally {
      codeMap.close();
    }
  }

  map
    .command('index [path]')
    .description('Index the git repository at path (default: cwd), incrementally')
    .option('--files <paths...>', 'Re-index only these files (deleted files are removed)')
    .action(index);

  map
    .command('on [path]')
    .description('Index the repository and install the post-commit hook')
    .action(index);

  map
    .command('off [path]')
    .description('Remember the opt-out and remove the post-commit hook block, keeping the index')
    .action(async (dir: string | undefined) => {
      const { root, namespace } = resolveRepo(path.resolve(dir ?? '.'));
      const codeMap = await openCodeMap(dbPath());
      try {
        codeMap.setDeclined(namespace, true);
        uninstallHook(root);
        console.log(`Code map off for ${namespace}. Run \`engram map on\` to enable it later.`);
      } finally {
        codeMap.close();
      }
    });

  const hook = map.command('hook').description('Keep the code map fresh with a git post-commit hook');
  hook
    .command('install [path]')
    .description('Add the background re-index block to .git/hooks/post-commit')
    .action((dir: string | undefined) => console.log(`Installed: ${installHook(path.resolve(dir ?? '.'))}`));
  hook
    .command('uninstall [path]')
    .description('Remove the re-index block from .git/hooks/post-commit')
    .action((dir: string | undefined) => console.log(`Removed from: ${uninstallHook(path.resolve(dir ?? '.'))}`));

  map
    .command('stats [path]')
    .description('Show code_map usage for the repository at path (default: cwd)')
    .action(async (dir: string | undefined) => {
      const { namespace } = resolveRepo(path.resolve(dir ?? '.'));
      const codeMap = await openCodeMap(dbPath());
      try {
        const project = codeMap.outline({ namespace });
        console.log(`Namespace: ${namespace}`);
        console.log(project.node ? `Modules:   ${project.children.length}` : 'Not indexed yet: run `engram map index`.');
        const stats = codeMap.usageStats(namespace);
        if (!stats.some((s) => s.op !== 'hint')) console.log('No code_map calls yet.');
        for (const s of stats) {
          if (s.op === 'hint') {
            console.log(`  Hints shown: ${s.calls}  avg ${Math.round(s.avgLatencyMs)} ms`);
            continue;
          }
          console.log(`  ${s.op.padEnd(10)} calls ${s.calls}  hits ${s.hits}  avg ${Math.round(s.avgLatencyMs)} ms`);
        }
      } finally {
        codeMap.close();
      }
    });
}
