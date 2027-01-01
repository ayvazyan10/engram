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
function hookBlock(root: string, dbPath: string): string {
  const cli = shellQuote(fs.realpathSync(process.argv[1] ?? ''));
  const namespace = process.env['ENGRAM_NAMESPACE'];
  const env = `ENGRAM_DB_PATH=${shellQuote(dbPath)}` +
    (namespace ? ` ENGRAM_NAMESPACE=${shellQuote(namespace)}` : '');
  return [
    HOOK_BEGIN,
    // Git replays commits in the active worktree, which can have a different git directory.
    'if (dir=$(git rev-parse --git-dir) &&',
    '    [ ! -d "$dir/rebase-merge" ] && [ ! -d "$dir/rebase-apply" ] &&',
    '    [ ! -d "$dir/sequencer" ] && [ ! -f "$dir/CHERRY_PICK_HEAD" ]); then',
    `  (${env} ${shellQuote(process.execPath)} ${cli} map index ${shellQuote(root)}) </dev/null >/dev/null 2>&1 &`,
    'fi',
    HOOK_END,
  ].join('\n');
}

function git(cwd: string, ...args: string[]): string {
  // A post-commit inherited from a linked worktree must not redirect git -C.
  return execFileSync('git', ['-C', cwd, ...args], {
    env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined },
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
  }).replace(/\r?\n$/, '');
}

/** Linked worktrees share the main checkout's namespace and index. */
function resolveRepo(dir: string) {
  let checkout: string;
  try {
    checkout = git(dir, 'rev-parse', '--show-toplevel');
  } catch {
    throw new Error(`${dir} is not inside a git repository.`);
  }
  let root = checkout;
  let namespace = checkout;
  try {
    const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    if (path.isAbsolute(common)) {
      if (git(dir, '--git-dir', common, 'rev-parse', '--is-bare-repository') === 'true') namespace = common;
      else if (path.basename(common) === '.git') root = namespace = path.dirname(common);
    }
  } catch {
    // Older git without --path-format: fall back to the top level, as namespaceEnv does.
  }
  return { root, checkout, namespace: process.env['ENGRAM_NAMESPACE'] || namespace };
}

async function openCodeMap(dbPath: string) {
  const { CodeMap, defaultCodeMapPath, resolveDbPath } = await import('@engram-ai-memory/core');
  const file = defaultCodeMapPath(dbPath);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: dbPath === resolveDbPath(undefined) ? 0o700 : undefined });
  return CodeMap.open(file);
}

function editHook(root: string, dbPath?: string): string {
  const common = fs.realpathSync(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const hooks = git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks');
  // Resolve symlinks even when the configured directory does not exist yet.
  if (!path.isAbsolute(hooks)) throw new Error('Cannot resolve the Git hooks directory.');
  let parent = hooks;
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) parent = path.dirname(parent);
  const resolved = path.resolve(fs.realpathSync(parent), path.relative(parent, hooks));
  if (!resolved.startsWith(common + path.sep)) {
    throw new Error('Git hooks directory is outside the repository’s git common directory.');
  }
  const file = path.join(resolved, 'post-commit');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('post-commit must be a regular file, not a symlink or directory.');
  const current = stat ? fs.readFileSync(file) : Buffer.from('#!/bin/sh\n');
  const newline = current.indexOf('\n');
  const firstLine = current.toString('utf8', 0, newline < 0 ? current.length : newline);
  if (!/^#![ \t]*(?:\/usr\/bin\/env[ \t]+)?(?:\/[^ \t]*\/)?(?:sh|bash|dash|zsh)(?:\s|$)/.test(firstLine)) {
    throw new Error('post-commit requires a sh, bash, dash or zsh shebang.');
  }
  // The block owns exactly one newline on either side, even after an unterminated line.
  const start = current.indexOf('\n' + HOOK_BEGIN + '\n');
  const end = current.indexOf('\n' + HOOK_END, start + 1);
  let base = current;
  if (start >= 0 && end > start) {
    const after = end + 1 + HOOK_END.length;
    base = Buffer.concat([current.subarray(0, start), current.subarray(after + Number(current[after] === 10))]);
  }
  if (dbPath !== undefined) {
    const block = hookBlock(root, dbPath);
    fs.mkdirSync(resolved, { recursive: true });
    fs.writeFileSync(file, Buffer.concat([base, Buffer.from(`\n${block}\n`)]));
    fs.chmodSync(file, ((stat?.mode ?? 0o644) & 0o7777) | 0o111);
  } else if (base !== current) {
    fs.writeFileSync(file, base);
  }
  return file;
}

/** `dbPath` returns the engram.db path the MCP server would use. */
export function registerMapCommands(program: Command, rawDbPath: () => string): void {
  const dbPath = async () => (await import('@engram-ai-memory/core')).resolveDbPath(rawDbPath());
  const map = program.command('map').description('Code map: index a repository for structure queries (code_map tool)');

  async function index(dir: string | undefined, opts: { files?: string[] }, command: Command) {
    const { root, checkout, namespace } = resolveRepo(path.resolve(dir ?? '.'));
    const engramDb = await dbPath();
    const codeMap = await openCodeMap(engramDb);
    try {
      const files = opts.files?.map((file) => {
        const absolute = path.resolve(file);
        return checkout !== root && absolute.startsWith(checkout + path.sep)
          ? path.join(root, path.relative(checkout, absolute)) : absolute;
      });
      const report = await codeMap.index({ root, namespace, files });
      console.log(`Indexed ${namespace}: ${report.filesSeen} files seen, ${report.filesParsed} parsed, `
        + `${report.filesRemoved} removed, ${report.nodes} nodes, ${report.edges} edges in ${Math.round(report.ms)} ms`);
      // Re-link memories to code by the paths and names they mention; no memory database, nothing to link.
      if (fs.existsSync(engramDb)) {
        const linked = codeMap.relinkMemories(engramDb, namespace);
        console.log(`Linked ${linked.memories} memories (${linked.refs} refs)`);
      }
      if (command.name() === 'on') {
        codeMap.setDeclined(namespace, false);
        try {
          console.log(`Installed: ${editHook(root, engramDb)}`);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.log(`Hook skipped: ${reason.replace(/[\r\n]+/g, ' ')} Instead, the map refreshes when a session starts.`);
        }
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
      const codeMap = await openCodeMap(await dbPath());
      try {
        codeMap.setDeclined(namespace, true);
        try {
          editHook(root);
        } catch (err) {
          console.log(`Hook unchanged: ${err instanceof Error ? err.message : String(err)}`);
        }
        console.log(`Code map off for ${namespace}. Run \`engram map on\` to enable it later.`);
      } finally {
        codeMap.close();
      }
    });

  const hook = map.command('hook').description('Keep the code map fresh with a git post-commit hook');
  hook
    .command('install [path]')
    .description('Add the background re-index block to .git/hooks/post-commit')
    .action(async (dir: string | undefined) => {
      const { root } = resolveRepo(path.resolve(dir ?? '.'));
      console.log(`Installed: ${editHook(root, await dbPath())}`);
    });
  hook
    .command('uninstall [path]')
    .description('Remove the re-index block from .git/hooks/post-commit')
    .action((dir: string | undefined) => console.log(`Removed from: ${editHook(resolveRepo(path.resolve(dir ?? '.')).root)}`));

  map
    .command('stats [path]')
    .description('Show code_map usage for the repository at path (default: cwd)')
    .action(async (dir: string | undefined) => {
      const { namespace } = resolveRepo(path.resolve(dir ?? '.'));
      const codeMap = await openCodeMap(await dbPath());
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
