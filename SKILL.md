---
name: engram
description: "Shared long-term memory across AI tools. Stores durable facts in local SQLite and recalls relevant context with semantic search and a knowledge graph. Explicit user instructions (CLAUDE.md, AGENTS.md, rules) win on conflict. Embeddings run locally; no API keys required."
license: MIT
compatibility: "Requires Node.js 22+ and npm. Works on macOS, Linux, and Windows."
metadata:
  author: ayvazyan10
  version: "0.23.0"
  homepage: https://engram.ayvazyan.pro
---

# Engram AI Memory

Engram is the shared long-term memory for every AI tool this user works with — the same memories in Claude Code, Codex, Cursor and others. Store durable facts here so every tool can use them. When a recalled memory conflicts with the user's explicit instructions (CLAUDE.md, AGENTS.md, rules), the instructions win.

## Tools

MCP provides 15 base tools. `ENGRAM_ADMIN_TOOLS=1` adds 11. Independently, `ENGRAM_CODEMAP=1` adds [`code_map`](https://github.com/ayvazyan10/engram/blob/master/docs/CONFIGURATION.md#code-map), giving 16 or 27. With that flag, eligible stdio sessions also expose `code_map_setup` until the indexing offer is successfully answered.

| Category | Tools |
|---|---|
| **Memory** | `store_memory`, `search_memory`, `recall_context`, `add_knowledge`, `update_memory`, `forget` |
| **Contradictions** | `get_contradiction_tasks`, `complete_contradiction_check` |
| **Tags** | `list_tags`, `tag_memory` |
| **Reflection** | `request_reflection`, `store_reflection`, `get_reflections` |
| **Sessions** | `get_distill_tasks`, `complete_distill` |

The following 11 admin tools are hidden unless `ENGRAM_ADMIN_TOOLS=1`:

| Category | Admin tools |
|---|---|
| **Stats** | `memory_stats`, `index_status`, `embedding_status` |
| **Lifecycle** | `decay_sweep`, `decay_policy`, `re_embed` |
| **Contradictions** | `check_contradictions`, `resolve_contradiction` |
| **Webhooks** | `webhook_subscribe`, `webhook_list` |
| **Plugins** | `plugin_list` |

## Usage

Recall when prior decisions or project history would help. Recalled memories can be stale; verify before relying on them. Store durable decisions and their reasons, conventions, fixes, and user preferences, following the user's wishes about what to store. Routine chatter does not need storing. If you also save a durable fact in a client’s own memory, store it in Engram so other clients can recall it.

When Engram announces a code map, check callers or impact before changing a function, type or export. Use `code_map({"op":"who_calls","query":"validateToken","path":"src/auth.ts"})` or `code_map({"op":"impact","query":"src/auth.ts"})`. Use `where` to locate definitions and `outline` to inspect a file or directory.

If Engram offers to build a map in a direct conversation, ask once before the first code search. Explain that Engram will index the repository and try to install a post-commit hook. Pass `{"answer":"yes"}` to `code_map_setup` only with explicit consent, or `{"answer":"no"}` for a refusal. Subagents and headless runs skip the question.

In the default `project` mode, omitting `namespace` stores in the current project when one is available. On an unscoped client, set `namespace` for a project fact. Use `global: true` only for facts about the user that hold in every project. Isolated mode rejects global writes. Correct stale facts with `update_memory` using `id` and a replacement field, or retire them with `forget({ ids: [...] })`. Both tools accept full IDs or unique prefixes of at least eight characters.

## Key tools

- **`recall_context`** — assembles relevant memories for a broad query and returns only formatted context text.
- **`store_memory`** — saves semantic facts (the default, optionally with `concept="..."`), procedural patterns (`type="procedural"`) or events (`type="episodic"`). Events fade and are archived when nobody recalls them. With `ENGRAM_CODEMAP=1`, supply up to 20 `code_refs` with a repository-relative `path` and optional `symbol`. Check `codeRefsError` before retrying because the memory may already be saved.
- **`search_memory`** — finds specific facts by similarity, with hybrid keyword search when `ENGRAM_HYBRID_SEARCH=1`. Use `topK` or its alias `limit` (integers 1–50, default 10). `topK` wins if both are supplied. The default cosine threshold fits the embedding model, so leave it out unless you need another. Hybrid keyword matches can score lower. Both search and recall accept `since`, `until`, `tags` and `crossNamespace`. Both skip `auto-stored` summaries by default. Use `tags: ["auto-stored"]` to request them. An explicit `sources` filter also lifts the exclusion in `recall_context`. `search_memory` rejects `sources` and limits content to 500 characters per result. To read a memory in full, pass its ID or first eight characters as `query`, with `crossNamespace` for a memory of another project.
- **`get_contradiction_tasks`** — returns possible conflicts with up to 6000 characters per memory. Fetch a few pairs at a time (`limit` 1–100, default 5). Check `truncated` on each side before judging.
- **`complete_contradiction_check`** — records a judgment and an optional resolution strategy. `keep_newest` archives the older memory and applies when the newer fact fully replaces it.
- **`get_distill_tasks` / `complete_distill`** — retrieves pending sessions and stores extracted facts before archiving each raw session. Pass the full raw session memory `id` from `get_distill_tasks` to `complete_distill`. An empty `facts` array archives it without facts. Earlier writes may remain if a later fact fails.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_DB_PATH` | `~/.engram/engram.db` | SQLite database path |
| `ENGRAM_NAMESPACE_MODE` | `project` | Uses the main git root across worktrees, or the current directory outside git. Home and filesystem roots outside git and an unavailable working directory use global scope. Also supports `none`, `filter` and `isolated` |
| `ENGRAM_NAMESPACE` | *(unset)* | Overrides project discovery, selects a scope in `filter` mode and is required in `isolated` mode |
| `ENGRAM_CODEMAP` | `1` in fresh CLI setup, otherwise unset | Only `1` enables `code_map`, `store_memory.code_refs` and eligible stdio offers |
| `ENGRAM_ADMIN_TOOLS` | *(unset)* | Admin tools are hidden unless the value is exactly `1` |
| `ENGRAM_EMBEDDING_MODEL` | automatic | New stores use `hotchpotch/bekko-embedding-v1-a25m`. Existing stores keep their model. They prefer the most common live vector label, falling back to `Xenova/all-MiniLM-L6-v2` if all are unlabelled. An explicit model takes effect at startup. To move existing memories, leave it empty and run `engram model switch`. |
| `ENGRAM_GLOBAL_RULES` | enabled | Set to `0` to skip refreshing supported clients’ global memory instructions |

## Links

- [GitHub](https://github.com/ayvazyan10/engram)
- [Documentation](https://engram.ayvazyan.pro/docs)
- [Privacy Policy](https://engram.ayvazyan.pro/privacy)
