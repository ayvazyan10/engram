# @engram-ai-memory/mcp

MCP Server — connects [Engram](https://github.com/ayvazyan10/engram) brain to any AI client (Claude Code, Cursor, Windsurf, Cline, and any MCP-compatible client). The server provides 15 base tools plus optional admin and code-map tools. Tools cover memory management, search, recall, decay, contradictions, tags, webhooks, reflection, distillation, and more.

## Install

### npm (manual)

```bash
npm install -g @engram-ai-memory/mcp
```

The stdio server is `engram-mcp` (also available as `mcp`). The Claude Code plugin uses `engram-session-start` for recall, `engram-store-session` for summaries, and `engram-store-memory-file` to mirror a project memory file from its path. All three use the local database directly.

### Smithery

[![Install on Smithery](https://smithery.ai/badge/ayvazyan10/engram)](https://smithery.ai/skills/ayvazyan10/engram)

The Smithery launcher runs `npx -y -p @engram-ai-memory/mcp@latest engram-mcp` and defaults to `namespaceMode: none`. Choose `filter` with a namespace to scope the connection. For [manual Claude Desktop setup](https://github.com/ayvazyan10/engram/blob/master/docs/INTEGRATIONS.md#claude-desktop), install Node.js 22+ and configure `claude_desktop_config.json`.

## Setup

For stdio, add the block below to the config file your client reads. For Streamable HTTP, connect to the running Engram API server at `http://localhost:4901/mcp`.

| Client | Config file |
|---|---|
| Claude Code (user scope) | `~/.claude.json` |
| Claude Code (project scope) | `.mcp.json` in the project directory |
| Cursor | `~/.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |

`engram setup --source cursor` (or `--source claude-code` or `--source windsurf`) writes the user-level entry. `--source codex` writes `~/.codex/config.toml` and `--source opencode` writes `~/.config/opencode/opencode.json` in their native formats.

After connecting, the stdio server refreshes the global memory rules for the client named by `ENGRAM_SOURCE`. Set `ENGRAM_GLOBAL_RULES=0` in the server environment to opt out. CLI setup also installs a marked block in supported clients' global instruction files. `engram update` refreshes it. Both commands accept `--no-global-rules`.

Local CLI setup for Claude Code installs [five scripts across four events](https://github.com/ayvazyan10/engram/blob/master/docs/INTEGRATIONS.md#auto-store-conversations-optional). SessionStart reads SQLite directly. UserPromptSubmit recalls memories. PostToolUse mirrors project memory Markdown edits (excluding `MEMORY.md`) and runs `engram-code-hint.sh` (5 s) for Grep and eligible Bash searches. SessionEnd captures `/clear` and skips `resume`. The four REST scripts need `jq`, `curl` and the running API and respect `ENGRAM_API` and `ENGRAM_API_KEY`. The plugin has three hooks. Setup with `--npx` installs none.

This manual example uses Claude Code. Change `ENGRAM_SOURCE` for other clients.

```json
{
  "mcpServers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "claude-code"
      }
    }
  }
}
```

Set `ENGRAM_SOURCE` to identify your AI client, for example `claude-code`, `codex`, `opencode`, `cursor`, `windsurf` or `cline`.

Restart your AI client. Both transports have 15 base tools. `ENGRAM_ADMIN_TOOLS=1` adds 11. Independently, `ENGRAM_CODEMAP=1` adds `code_map` for 16 tools or 27 with admin tools. With that flag, eligible stdio projects also expose `code_map_setup` until the indexing offer is successfully answered.

## Tools

| Category | Tools |
|---|---|
| **Memory** | `store_memory`, `search_memory`, `recall_context`, `add_knowledge`, `update_memory`, `forget` |
| **Stats** | `memory_stats`, `index_status`, `embedding_status` |
| **Lifecycle** | `decay_sweep`, `decay_policy`, `re_embed` |
| **Contradictions** | `get_contradiction_tasks`, `complete_contradiction_check`, `check_contradictions`, `resolve_contradiction` |
| **Tags** | `list_tags`, `tag_memory` |
| **Webhooks** | `webhook_subscribe`, `webhook_list` |
| **Plugins** | `plugin_list` |
| **Reflection** | `request_reflection`, `store_reflection`, `get_reflections` |
| **Distillation** | `get_distill_tasks`, `complete_distill` |
| **[Code map](https://github.com/ayvazyan10/engram/blob/master/docs/CONFIGURATION.md#code-map)** | `code_map`, conditional `code_map_setup` |

With `ENGRAM_CODEMAP=1`, `store_memory` accepts up to 20 `code_refs` with a repository-relative `path` and optional `symbol`. Check `codeRefsError` before retrying. A memory can be saved even if linking fails. Pass `{"answer":"yes"}` to `code_map_setup` only with explicit permission to index and try to install a post-commit hook. `{"answer":"no"}` records a refusal. See the [MCP code-map reference](https://github.com/ayvazyan10/engram/blob/master/docs/API.md#mcp-code-map).

`search_memory` accepts `topK` or its alias `limit` (integers 1–50, default 10). `topK` wins if both are supplied. The default cosine threshold [fits the embedding model](https://github.com/ayvazyan10/engram/blob/master/docs/CONFIGURATION.md#similarity-limits). Hybrid keyword matches may score lower. Search and recall skip `auto-stored` summaries by default. Pass `tags: ["auto-stored"]` to request them. An explicit `sources` filter also lifts the exclusion in `recall_context`. `search_memory` rejects `sources`.

## Recommended Workflow

When Engram announces a code map, check callers or impact before changing a function, type or export. Try `code_map({"op":"who_calls","query":"validateToken","path":"src/auth.ts"})` or `code_map({"op":"impact","query":"src/auth.ts"})`. Use `where` to locate definitions and `outline` to inspect a file or directory. Save a session handover only when it contains durable information.

```
When earlier decisions matter → recall_context({ query: taskDescription })
When a durable fact emerges   → store_memory({ content: fact, type: "semantic" })
When a stored fact changes    → update_memory({ id: memoryId, content: correctedFact })
```

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_DB_PATH` | `~/.engram/engram.db` | SQLite database path. A blank value counts as unset — **not** as the current directory, where a desktop host would put a database nobody can find |
| `ENGRAM_NAMESPACE_MODE` | `project` | Scope to the main git root or current directory. Outside git, home and filesystem roots use global scope, as does a deleted working directory. Also accepts `none`, `filter`, `isolated` |
| `ENGRAM_NAMESPACE` | — | Overrides project detection, selects a namespace in `filter`, and is required in `isolated` |
| `ENGRAM_SOURCE` | reported MCP client name (stdio), otherwise `mcp-client` | Default source for tool calls |
| `ENGRAM_EMBEDDING_MODEL` | automatic | New stores use `hotchpotch/bekko-embedding-v1-a25m`. Existing stores keep their model. They prefer the most common live vector label, falling back to `Xenova/all-MiniLM-L6-v2` if all are unlabelled. An explicit model takes effect at startup. To move existing memories, leave it empty and run `engram model switch` |
| `ENGRAM_HYBRID_SEARCH` | off | Set to `1` or `true` to include BM25 keyword matches in search and recall |
| `ENGRAM_CODEMAP` | `1` in fresh CLI setup, otherwise off | Set to `1` to expose `code_map`, `store_memory.code_refs` and eligible stdio indexing offers |
| `ENGRAM_ADMIN_TOOLS` | off | Set to `1` to expose admin tools |
| `ENGRAM_GLOBAL_RULES` | enabled | Set to `0` to skip global instruction updates |
| `ENGRAM_SYNC_URL` | — | PostgreSQL connection string for multi-device sync. Unset = no sync engine is constructed |
| `ENGRAM_SYNC_MODE` | `auto` | `auto`, `manual`, or `off` |
| `ENGRAM_SYNC_INTERVAL` | `30000` | Background sync interval, in milliseconds |
| `ENGRAM_SYNC_ENCRYPTION_KEY` | — | Passphrase for end-to-end encryption of synced rows |

Sync mode, interval and passphrase are checked at startup. An invalid mode or interval, or a nonempty passphrase containing only whitespace, stops the server. See [Cloud Sync](https://github.com/ayvazyan10/engram/blob/master/docs/CLOUD-SYNC.md).

## Links

- [GitHub](https://github.com/ayvazyan10/engram)
- [MCP Tools Reference](https://github.com/ayvazyan10/engram/blob/master/docs/INTEGRATIONS.md)
- [Website](https://engram.ayvazyan.pro)

## License

MIT
