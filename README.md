<div align="center">

<img src="https://github.com/ayvazyan10/engram/blob/master/apps/web/public/logo.svg" alt="Engram Logo" width="80" height="80">

# Engram

**One shared, local memory for all your AI tools**

[![CI](https://github.com/ayvazyan10/engram/actions/workflows/ci.yml/badge.svg)](https://github.com/ayvazyan10/engram/actions/workflows/ci.yml)
[![npm @engram-ai-memory/core](https://img.shields.io/npm/v/@engram-ai-memory/core?label=%40engram-ai-memory%2Fcore&color=6366f1)](https://www.npmjs.com/package/@engram-ai-memory/core)
[![npm @engram-ai-memory/mcp](https://img.shields.io/npm/v/@engram-ai-memory/mcp?label=%40engram-ai-memory%2Fmcp&color=6366f1)](https://www.npmjs.com/package/@engram-ai-memory/mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)
[![pnpm 9+](https://img.shields.io/badge/pnpm-9%2B-orange)](https://pnpm.io)
[![Engram MCP server on Glama](https://glama.ai/mcp/servers/ayvazyan10/engram/badges/score.svg)](https://glama.ai/mcp/servers/ayvazyan10/engram)

[**Quick Start**](#quick-start) · [**Features**](#features) · [**CLI**](#cli) · [**Docs**](docs/) · [**Live Demo**](#live-demo) · [**Integrations**](#integrations) · [**Contributing**](CONTRIBUTING.md)

</div>

---

## What is Engram?

Engram gives any AI model **human-like memory** that persists across sessions, systems, and restarts. Connect your AI clients to the same Engram store to share memories across tools.

Most AI tools forget what happened in earlier sessions. Engram stores what your AIs learn and returns relevant memories when a client requests context. The Ollama proxy and Claude Code’s local prompt hook can request it automatically.

```
┌─ You tell Claude Code about your stack  ──→  stored as semantic memory
└─ Next day, different tool, new session  ──→  that tool can recall it from Engram
```

---

## Features

| Feature | Description |
|---|---|
| **3 Memory Types** | Episodic (events), Semantic (facts + knowledge graph), Procedural (trigger→action patterns) |
| **7-Step Recall Pipeline** | Embed → Vector search → Graph expand → Score → Rank → Truncate → Log |
| **Hybrid Search** | Opt in to combine vector similarity with SQLite FTS5 keyword matches in search and recall |
| **Memory Decay & GC** | Ebbinghaus forgetting curve, auto-archive stale events and automatic summaries, episodic→semantic consolidation |
| **Memory Reflection** | AI-driven insight engine — the AI connected over MCP reasons over your memories to surface patterns, knowledge gaps, trends, and contradictions. Engram needs no separate LLM or API key for reflection. |
| **Dashboard** | Your memories as a Galaxy, a Relief or a net of Links, with what your AI would be told, Code, Review, Timeline, Insights and Settings, in light and dark, with a ⌘K command palette |
| **Optional Namespaces** | Stdio MCP scopes to the current project by default. Choose unscoped access, filtering or a fixed local namespace |
| **Contradiction Detection** | Heuristics nominate candidates; the connected AI verifies them before using 5 resolution strategies (`keep_newest`, `keep_oldest`, `keep_important`, `keep_both`, `manual`) |
| **Embedding Upgradability** | `engram model switch` moves all memories to another embedding model while search keeps working, and back in seconds |
| **Streaming Recall** | SSE delivers selected search matches first, graph neighbors next, then the assembled context |
| **Index Persistence** | Reuse compatible cached vectors at startup (see [Performance](#performance)) |
| **[Code map](docs/CONFIGURATION.md#code-map)** | Find definitions, inspect callers and trace the impact of a change alongside linked memories |
| **CLI Tool** | `engram store/search/recall/stats/forget/export/import/reflections/cloud/map/model/nightly` from the terminal |
| **Import/Export** | Export live memories as JSON or NDJSON via the CLI. Import those records or memory files from Markdown, ChatGPT and Claude. Matching records can merge |
| **Webhooks** | Subscribe external systems to memory events (stored, forgotten, decayed, consolidated, contradiction, reflected) |
| **Tagging & Collections** | Tag cloud, filter by tag, prefix-based collections (e.g. `project:alpha`) |
| **Plugin System** | 7 lifecycle hooks (onStore, onRecall, onForget, onDecay, onReflect, onStartup, onShutdown) |
| **Importance Decay** | Source-aware default importance, daily decay for unused memories, facts and workflows do not fade |
| **Nightly Upkeep** | Opt in to let your Claude Code or Codex extract facts from past sessions and review possible contradictions ([details](docs/CONFIGURATION.md#nightly-upkeep)) |
| **Inline Edit & Bulk Ops** | PATCH individual memories, bulk tag/archive via API and dashboard |
| **Observability** | Health and index status, read-only recall explanations with ranks and token budgets, Swagger UI at `/docs` |

---

## How it works

When a connected AI requests context, Engram:

1. **Embeds** the query locally (384 dimensions with the default model)
2. **Searches** its vector index for similar past memories
3. **Expands** via the knowledge graph to retrieve related concepts
4. **Scores** candidates by retrieval relevance (45%), recency of the text (25%), stored importance (20%) and access frequency (10%)
5. **Selects** memories for the token budget and formats them by type
6. **Returns** the assembled context to the client and, by default, records the recall

When the client stores a memory, Engram checks for possible contradictions. `store_memory` returns candidate excerpts for the connected AI to judge.

---

## Memory model

| Type | What it stores | Example |
|---|---|---|
| **Episodic** | Events, conversations, timestamped interactions | *"User asked about deployment on 2026-03-15"* |
| **Semantic** | Facts, knowledge, concepts + knowledge graph | `concept: TypeScript` → *"typed superset of JavaScript"* |
| **Procedural** | Patterns, skills, trigger→action rules | *"When user asks about DB migrations → use drizzle-kit generate"* |
| **Working** | Dynamically assembled context for a query | Assembled on demand. By default recall logs the query, its embedding and selected IDs, scores and types. |

---

## Integrations

```
Claude Code    ──MCP──────────→ ┐
Claude Desktop ──MCP──────────→ │  Engram  →  SQLite
Ollama         ──proxy────────→ │  REST :4901
Any app        ──REST─────────→ │
CLI            ──REST─────────→ ┘
```

| Integration | Method | How |
|---|---|---|
| **Claude Code** | MCP (15 base tools plus optional admin and code-map tools) | `store_memory`, `recall_context`, `request_reflection`, … |
| **MCP over HTTP** | Streamable HTTP on the running API server | Connect to `http://localhost:4901/mcp` |
| **Claude Desktop** | MCP | [`claude_desktop_config.json`](docs/INTEGRATIONS.md#claude-desktop) |
| **Ollama / OpenAI-compatible APIs** | Memory proxy | Point the client at `:11435` and set `ENGRAM_UPSTREAM` for a different upstream |
| **Any app** | Direct REST API | `POST /api/recall` + `POST /api/memory` |
| **Terminal** | CLI | `engram recall "what was the last decision?"` |

---

## Quick start

### One-command install

For Claude Code, choose the [recommended plugin](docs/INTEGRATIONS.md#claude-code-plugin-recommended) OR `engram setup` for MCP and hooks, never both.

```bash
# Memory for your AI client — npx-based MCP config, no clone/build
npx -y @engram-ai-memory/cli setup --npx --source cursor

# Optional: REST API + dashboard on :4901 (requires Git and pnpm; local setup clones and builds the server)
npm i -g @engram-ai-memory/cli
engram setup
engram start
```

The first command configures Cursor. Substitute the `--source` value for your client. To switch Cursor to the local build, rerun `engram setup --source cursor`. Bare `engram setup` prints a manual snippet and can auto-register detected Claude Code. Check the setup summary for skipped steps before restarting the client. With the server running, open http://localhost:4901 for the dashboard, `/docs` for Swagger UI.

### CLI commands

```bash
engram setup                 # Clone, build, install the CLI globally, configure a known client or print its MCP snippet
engram setup --npx           # Fast setup — npx-based MCP config, no clone/build
engram setup --source cursor # Also picks WHICH client config file to write (see below)
engram setup --no-code-map   # Turn the code map off in the MCP entries it writes
engram init                  # Generate AI memory instructions (CLAUDE.md, .cursorrules, etc.)
engram init --client cursor  # Generate instructions for a specific client
engram update                # Pull, rebuild, re-link the CLI, restart a running server after rebuilding
engram update --force        # Update even with local repo changes (stashed, or kept on a backup branch)
engram update --no-restart   # Update without restarting the server
engram start                 # Start the server (detached)
engram start --foreground    # Run it in this terminal instead
engram stop                  # Stop the server — waits for it to actually exit
engram doctor                # Health checks; exits 1 if the report counts any issues
engram status                # Server status + memory count
engram configure show        # Print the current config
engram configure set <k> <v> # Change one setting
engram configure path        # Print the config file path
engram model                 # Show which search model your memories use
engram model switch [model]  # Move them to the default or a named model, and back
engram cloud connect <url>   # Configure multi-device sync against Postgres
engram cloud status          # Sync state, last sync, pending pushes
engram cloud sync            # Run one push + pull now
engram cloud sync --re-embed # Move the sync database, and with it all other computers, to this one’s model
engram cloud migrate-model <source> <target> # Switch the shared model after stopping sync on all devices
engram cloud encrypt         # Initialize sync encryption metadata, then set ENGRAM_SYNC_ENCRYPTION_KEY on every device
engram cloud devices         # This device's sync identity
engram cloud disconnect      # Remove sync settings for future launches
engram nightly enable        # Schedule memory upkeep with your Claude Code or Codex at 04:30 (Linux with systemd, macOS)
engram nightly status        # Agent, schedule and last run
engram nightly disable       # Remove the schedule
```

`engram cloud encrypt` never prints the passphrase. Set `ENGRAM_SYNC_ENCRYPTION_KEY` for every syncing process, including on the first device. Existing plaintext rows stay plaintext. See [Cloud Sync](docs/CLOUD-SYNC.md#8-end-to-end-encryption).

Nightly upkeep is off until you agree. Interactive local `engram setup` asks once when it finds Claude Code or Codex. It sends text from past sessions and memories to that AI and spends tokens of your subscription. See [Nightly upkeep](docs/CONFIGURATION.md#nightly-upkeep).

Setup enables [code map](docs/CONFIGURATION.md#code-map) tools in fresh MCP entries and preserves an existing `ENGRAM_CODEMAP` setting unless you pass `--no-code-map`. Setup does no indexing. An npx entry can query an index, but the in-chat indexing offer and startup refresh require the compiled CLI beside the MCP package. In eligible local projects the agent asks before indexing and attempting to install a post-commit hook.

```bash
engram map on                      # Index this repository and try to install the hook
engram map index                   # Refresh without installing a hook
engram map index --files src/a.ts  # Refresh a changed or deleted path
engram map stats                   # Show operation and hint counts
engram map hook install            # Install the post-commit refresh
engram map hook uninstall          # Remove Engram’s post-commit block
engram map off                     # Remember a refusal and try to remove the hook
```

`engram map off` suppresses offers, startup refresh and hints. The existing index remains queryable. `--no-code-map` only disables tools in the MCP entries setup writes. REST routes and Claude scripts remain available.

`engram setup --source <client>` picks both the identifier stamped on stored
memories **and** the config file that gets written: `claude-code` →
`~/.claude.json`, `cursor` → `~/.cursor/mcp.json`, `windsurf` →
`~/.codeium/windsurf/mcp_config.json`, `codex` → `~/.codex/config.toml`, and
`opencode` → `~/.config/opencode/opencode.json`. Aliases include `claude`, `claudecode`, `codeium`, `codex-cli` and `open-code`. An unrecognized source (including the default `mcp-client`) prints a JSON block to paste. Detected Claude Code has a separate auto-registration step.

`engram setup` adds a marked memory-rules block to the global instructions of configured or detected Claude Code, Codex, OpenCode, Windsurf and Cline clients. `engram update` refreshes the block and preserves the surrounding text. The MCP server also refreshes its own client’s block on startup, including for existing plugin and npx installs. Pass `--no-global-rules` to skip the CLI step. Setup records `ENGRAM_GLOBAL_RULES=0` in the MCP entries it writes.

`engram stop`, `engram doctor` and `engram update` report failure through the
exit code, so they can be used in scripts: `stop` waits up to 10 s for the
process to exit and returns 1 if it may still be running (and only signals
a process that runs Engram's server script); `doctor` returns 1 when its report counts an issue;
`update` returns 1 when the repository moved but the build, the global CLI
refresh or the restart did not complete. `update` also rebuilds when a required artifact is missing or the build stamp is missing or stale.

An update keeps the search model of your memories. To move them to a newer default, run `engram model switch`. Search works meanwhile, and the same command [goes back](docs/CONFIGURATION.md#move-existing-memories-to-another-model).

On Linux, `engram update` restarts the systemd user or system service that runs the server. If the restart fails, the CLI prints the command to retry. Use `--no-restart` to skip restarting.

### Manual install (alternative)

```bash
git clone https://github.com/ayvazyan10/engram
cd engram
pnpm install
pnpm turbo run build
node apps/server/dist/index.js
```

Or keep it running in the background with PM2:

```bash
pnpm turbo run build
pm2 start ecosystem.config.cjs
pm2 logs engram
```

### Store your first memory

```bash
curl -X POST http://localhost:4901/api/memory \
  -H "Content-Type: application/json" \
  -d '{"content": "User prefers TypeScript over JavaScript", "type": "semantic", "concept": "preferences"}'
```

### Ask the brain

```bash
curl -X POST http://localhost:4901/api/recall \
  -H "Content-Type: application/json" \
  -d '{"query": "What language does the user prefer?"}'
```

---

## CLI

Install the CLI globally for terminal access:

```bash
npm i -g @engram-ai-memory/cli
```

```bash
# Store a memory
engram store "User prefers TypeScript" --type semantic --importance 0.8

# Search
engram search "TypeScript" --top 5 --threshold 0.4 --json

# Recall context (pipeable)
engram recall "what languages does the user prefer?" --raw

# Stats
engram stats

# Export/import
engram export > backup.json
engram import --dry-run < backup.json  # Preview locally
engram import < backup.json

# Forget
engram forget a1b2c3d4-1111-4000-8000-000000000001  # Use the full ID from search --json

# Reflection (AI-driven — runs on the AI connected via MCP)
engram reflect-status                   # show whether a reflection cycle is due
engram reflections --type pattern       # list stored pattern insights
```

Search defaults to 10 hits and a cosine threshold that [fits the embedding model](docs/CONFIGURATION.md#similarity-limits). Hybrid keyword matches can score lower. Search and recall normally omit records tagged `auto-stored`. To find raw summaries via MCP, use `search_memory({"query":"deployment","tags":["auto-stored"]})`.

Export copies active records visible to the running server. Import can merge matching records and assigns new IDs and creation times to new records. A restored memory keeps the date it is from, so it does not count as newer than before. It does not restore the original graph or code index.

### Reflection needs no LLM configuration

When a reflection cycle is due, the AI connected over MCP does the reasoning via `request_reflection` → `store_reflection`. There are no providers, models, or API keys to configure.

CLI memory commands use the running REST server. `engram configure set dbPath <path>` leaves the existing database in place. Restart the server and [refresh the clients](docs/CONFIGURATION.md#cli-packagescli) with `engram update` for local Claude Code or `engram setup --source <client>` for other clients. For the Claude Code plugin or a directly launched server, set `ENGRAM_DB_PATH`.

---

## MCP Setup (Claude Code, Cursor, Windsurf, Cline)

Connect an MCP-compatible client over stdio using the configuration below, or use the running API server’s `/mcp` endpoint.

Add the config below to the file your client reads:

| Client | Config file |
|---|---|
| Claude Code (user scope) | `~/.claude.json` |
| Claude Code (project scope) | `.mcp.json` in the project root |
| Cursor | `~/.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |

`engram setup --source <client>` writes the supported user-level config. Codex CLI and OpenCode use their [native config formats](docs/INTEGRATIONS.md#codex-cli). For a manual integration, use the format and location expected by your client.

Both examples below are for **Claude Code**. Set `ENGRAM_SOURCE` to `cursor` for Cursor, `windsurf` for Windsurf, or your own client’s identifier. An explicit value overrides detection and can affect decay protection.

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

> **Note:** Do not put `mcpServers` in `~/.claude/settings.json` — that file is for Claude Code settings only. MCP servers belong in `~/.claude.json` (user scope) or `.mcp.json` (project scope).

If you installed with a local clone and build, you can point to the local build instead:

```json
{
  "mcpServers": {
    "engram": {
      "command": "node",
      "args": ["/home/you/.engram/repo/packages/mcp/dist/server.js"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "claude-code"
      }
    }
  }
}
```

Restart your AI client. MCP provides **15 base tools**. `ENGRAM_ADMIN_TOOLS=1` adds 11. Independently, `ENGRAM_CODEMAP=1` adds `code_map` for a total of 16 or 27. With that flag, eligible stdio projects also expose `code_map_setup` until the indexing offer is successfully answered.

| Category | Tools |
|---|---|
| **Memory** | `store_memory`, `search_memory`, `recall_context`, `add_knowledge`, `update_memory`, `forget` |
| **Stats & Health** | `memory_stats`, `index_status`, `embedding_status` |
| **Lifecycle** | `decay_sweep`, `decay_policy`, `re_embed` |
| **Contradictions** | `get_contradiction_tasks`, `complete_contradiction_check`, `check_contradictions`, `resolve_contradiction` |
| **Reflection** | `request_reflection`, `store_reflection`, `get_reflections` |
| **Distillation** | `get_distill_tasks`, `complete_distill` |
| **Tags** | `list_tags`, `tag_memory` |
| **Webhooks** | `webhook_subscribe`, `webhook_list` |
| **Plugins** | `plugin_list` |
| **[Code map](docs/API.md#mcp-code-map)** | `code_map`, conditional `code_map_setup` |

With `ENGRAM_CODEMAP=1`, `store_memory` accepts up to 20 `code_refs` with a repository-relative `path` and optional `symbol`. Check `codeRefsError` before retrying. A saved memory can still have missing links.

### Auto-store conversations (optional)

With Claude Code detected and its Engram plugin inactive, local `engram setup` installs [five scripts across four events](docs/INTEGRATIONS.md#auto-store-conversations-optional). The plugin provides SessionStart, PostToolUse and SessionEnd. Setup with `--npx` installs no hooks.

- SessionStart reads SQLite directly. If it cannot connect to the API, or the API refuses its key, it asks Claude to tell you once that automatic recall hints are off and memory tools still work. It can show up to three pinned memories, one handover and five decisions of importance ≥0.8. Unpinned entries must be from the past seven days. On the latest eligible UTC day, a non-mirrored handover wins a tie with a file mirror. The digest skips repeated IDs and text. Without a project, version notices can still appear.
- UserPromptSubmit injects up to three distinct eligible memories that score high enough and close to the best one. Both limits [fit the embedding model](docs/CONFIGURATION.md#similarity-limits) unless you set `ENGRAM_RECALL_MIN_SIM` and `ENGRAM_RECALL_MAX_GAP` to numbers from 0 to 1. Invalid values skip recall. The query is the first 400 characters of the prompt. A memory given in the last 20 prompts of the same session is not repeated unless its text was corrected since. Memories with a tag listed in `ENGRAM_RECALL_SKIP_TAGS` (comma-separated) are left out, for a client that already keeps them in its own prompt.
- PostToolUse mirrors project memory Markdown files after Write, Edit or MultiEdit, excluding `MEMORY.md`. Edits update the existing memory. A second script, `engram-code-hint.sh` (5 s), submits Grep patterns and eligible Bash searches to `POST /api/code/hint`.
- SessionEnd saves the last 6000 characters of assistant text at importance 0.3. Each end of a session is one record, so a session you continue with `--continue` is saved again when it ends. It includes `/clear` and skips `resume`. If curl cannot connect to the installation’s default API (exit 7) or the rate limit is used up (`429`), the hook saves the same record directly. It skips this fallback on timeout or when `ENGRAM_API` points elsewhere.

Prompt recall, mirroring, code hints and session capture use `jq` 1.6 or newer and `curl` and respect `ENGRAM_API` and `ENGRAM_API_KEY`. Prompt recall, mirroring and code hints require the running API.

The hooks honour the configured namespace mode. In `project` mode, worktrees share the main repository's absolute root. Outside Git, the namespace is the current working directory, with global storage at filesystem roots and the user's home. In project mode, prompt recall also searches shared semantic and procedural memories. `engram update` refreshes the existing Claude MCP entry and installed hooks.

For a manual installation of the standalone session-summary hook:

```bash
# Copy the hook script
mkdir -p ~/.claude/hooks
cp scripts/claude-code-hook.sh ~/.claude/hooks/engram-session-end.sh
chmod +x ~/.claude/hooks/engram-session-end.sh
```

Add to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionEnd": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "~/.claude/hooks/engram-session-end.sh",
            "timeout": 15
          }
        ]
      }
    ]
  }
}
```

The standalone hook uses `jq` 1.6 or newer to read the last 6000 characters of assistant text and calls `engram-store-session` when the summary has at least 20 characters.

Stored sessions are tagged `pending-distill`. The AI connected to Engram calls `get_distill_tasks`, extracts durable facts itself (Engram runs no LLM and needs no API key), and calls `complete_distill`, which stores the facts and then archives the raw session.

---

## Claude Desktop

Install Node.js 22+ and use the [Claude Desktop JSON example](docs/INTEGRATIONS.md#claude-desktop).

---

## Packages

| Package | Description | npm |
|---|---|---|
| `@engram-ai-memory/core` | The Brain — memory engine, embeddings, graph, retrieval, decay, reflection and code maps | [![npm](https://img.shields.io/npm/v/@engram-ai-memory/core?color=6366f1)](https://npmjs.com/package/@engram-ai-memory/core) |
| `@engram-ai-memory/mcp` | MCP server with 15 base tools, 11 optional admin tools and optional code-map tools | [![npm](https://img.shields.io/npm/v/@engram-ai-memory/mcp?color=6366f1)](https://npmjs.com/package/@engram-ai-memory/mcp) |
| `@engram-ai-memory/cli` | CLI — store, search, recall, reflections, stats, export, import and code maps | [![npm](https://img.shields.io/npm/v/@engram-ai-memory/cli?color=6366f1)](https://npmjs.com/package/@engram-ai-memory/cli) |
| `@engram-ai-memory/server` | Fastify REST API + Socket.io WebSocket (70 REST method/path pairs under `/api`) | — |
| `@engram-ai-memory/web` | Dashboard — the map of your memories, Recall, Code, Review, Timeline, Insights and Settings | — |
| `@engram-ai-memory/vis` | Force-directed layout + animation helpers | [![npm](https://img.shields.io/npm/v/@engram-ai-memory/vis?color=6366f1)](https://npmjs.com/package/@engram-ai-memory/vis) |
| `@engram-ai-memory/adapter-ollama` | Transparent Ollama memory proxy (:11435) | — |

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4901` | API server port |
| `HOST` | `127.0.0.1` | Bind address — **loopback only by default** |
| `ENGRAM_SOURCE` | MCP client name (stdio), otherwise `mcp-client` | Source for MCP tool writes when omitted by the caller |
| `ENGRAM_DB_PATH` | `~/.engram/engram.db` | SQLite database path. Blank means the default; `~` and `~/x` are expanded |
| `ENGRAM_NAMESPACE_MODE` | `project` (stdio MCP and CLI setup) | Direct REST startup accepts `none` (default), `filter` (default with `ENGRAM_NAMESPACE`), or `isolated` |
| `ENGRAM_NAMESPACE` | *(none)* | Namespace value used when mode is `filter` or `isolated`; overrides `project` detection |
| `ENGRAM_INDEX_PATH` | `{dbPath}.index` when a DB path is configured | Vector index path. Isolated mode appends a namespace hash |
| `ENGRAM_EMBEDDING_MODEL` | *(automatic)* | New databases use `hotchpotch/bekko-embedding-v1-a25m` (384-dim, ~235 MB download, multilingual). Existing stores keep their model. They prefer the most common model label among live vectors or `Xenova/all-MiniLM-L6-v2` if all are unlabelled. To move existing memories, leave it empty and run `engram model switch`. |
| `ENGRAM_HYBRID_SEARCH` | off | Set to `1` or `true` to combine vector and BM25 keyword rankings |
| `ENGRAM_DEDUP_THRESHOLD` | [by model](docs/CONFIGURATION.md#similarity-limits) | Minimum cosine similarity for merging a repeated memory of the same type and namespace. Only texts equal apart from white space and a final full stop are merged |
| `ENGRAM_CODEMAP` | `1` in fresh CLI setup, otherwise off | Enable [code-map tools](docs/CONFIGURATION.md#code-map) and `store_memory.code_refs` with `1` |
| `ENGRAM_ADMIN_TOOLS` | off | Set to `1` to show the 11 admin MCP tools |
| `ENGRAM_GLOBAL_RULES` | enabled | Set to `0` to skip writes to supported clients’ global instruction files |
| `ENGRAM_DECAY_INTERVAL` | `3600000` | Auto-decay sweep interval (ms) |
| `ENGRAM_DECAY_THRESHOLD` | `0.05` | Retention score below which memories are archived |
| `ENGRAM_ALLOWED_ORIGINS` | localhost dashboard origins | Comma-separated browser origins allowed to call the API (CORS + WebSocket). The dashboard's own address is always allowed. Non-browser clients (CLI, MCP, curl) are unaffected. |
| `ENGRAM_API_KEY` | *(none)* | When set, `/mcp`, `/docs/json`, `/docs/yaml` and `/api/*` except `/api/health` require this key via `X-API-Key` or `Authorization: Bearer`. Unset = open (local-first default). **Set-but-empty aborts startup** rather than silently disabling auth. |
| `ENGRAM_ALLOWED_HOSTS` | *(empty)* | Hostnames allowed in the `Host` header on `/api/*`, `/mcp` and Socket.IO handshakes (DNS-rebinding defense). IP literals and `localhost` (including `*.localhost`) always pass; anything reached by name — a reverse proxy, a Docker service name — must be listed. `*` disables the check. |
| `ENGRAM_RATE_LIMIT_MAX` | `1000` | Requests per window in the `global` tier. Also `ENGRAM_RATE_LIMIT_HEAVY_MAX` (300), `ENGRAM_RATE_LIMIT_WHOLE_STORE_MAX` (30), `ENGRAM_RATE_LIMIT_WINDOW_MS` (60000), `ENGRAM_RATE_LIMIT_DISABLED`. |
| `ENGRAM_CSP` | *(built-in policy)* | Override the Content-Security-Policy sent on every response, or `off` to send none. |
| `ENGRAM_WEBHOOK_ALLOW_PRIVATE` | `false` | Allow webhook delivery to loopback/private addresses. Denied by default to prevent SSRF; set `true` if your webhook consumers are on localhost or a private network. |
| `ENGRAM_SYNC_URL` | *(none)* | PostgreSQL connection string for multi-device sync. Unset = sync disabled. See [Cloud Sync](docs/CLOUD-SYNC.md). |
| `ENGRAM_SYNC_MODE` | `auto` | Sync behavior: `auto` (background sync on interval + debounce), `manual` (explicit only), `off`. |
| `ENGRAM_SYNC_INTERVAL` | `30000` | Background sync interval in milliseconds (auto mode only). |
| `ENGRAM_SYNC_ALLOW_UNENCRYPTED` | `false` | Allow non-TLS PostgreSQL connections. For local development only — production should always use `sslmode=require`. |
| `ENGRAM_SYNC_ENCRYPTION_KEY` | *(none)* | Passphrase for E2E encryption of synced data. Required for an encrypted target. An unencrypted target stores plaintext fields. See [Cloud Sync](docs/CLOUD-SYNC.md#8-end-to-end-encryption). |
| `OLLAMA_PROXY_PORT` | `11435` | Ollama proxy listen port |
| `ENGRAM_UPSTREAM` | `http://localhost:11434` | Proxy upstream URL. Overrides the legacy `OLLAMA_TARGET` |
| `ENGRAM_API` | `http://localhost:4901` (proxy) | Engram API used by the proxy and local REST hooks. Hooks default to the configured server URL |
| `ENGRAM_PROXY_HOST` | `127.0.0.1` | Ollama proxy bind address — **loopback only by default**. The proxy has no authentication, so a wider bind hands any peer on the network an endpoint that drives your GPU. |
| `ENGRAM_MAX_BODY_BYTES` | `10485760` | Ceiling on a buffered chat or generate request body (proxy). Over it the proxy answers `413`. Other paths pass through at any size. |
| `ENGRAM_TOOL_RETRY` | `true` | Retry once when a model answers a tool-enabled user message in prose without calling a tool (proxy) |

In `project` mode, inside a git repository stdio MCP scopes to the main repository's absolute top-level path, shared by its worktrees, and reads that project's memories plus global ones; outside a repository it uses `filter` scoped to the resolved current working directory, except at a filesystem root (`/` or a Windows drive root) or exactly the user's home directory, where the default is global memories only. Stdio MCP also falls back to global scope if its working directory has been deleted. `filter` scopes to `ENGRAM_NAMESPACE`, and `isolated` together with `ENGRAM_NAMESPACE` sets a fixed local namespace that rejects overrides and cross-namespace queries. `engram start` maps its `project` setting to `none` for the REST server and dashboard, so they see every project. Memories with a NULL namespace are global.

[Sync](docs/CLOUD-SYNC.md#9-namespace--tenant-isolation) replicates rows across namespaces to PostgreSQL and participating devices. Give separate tenants separate databases and credentials.

This is a summary. [docs/CONFIGURATION.md](docs/CONFIGURATION.md) has the full list, including everything under [Security](docs/CONFIGURATION.md#security). Note that `engram start` derives the server's environment from `~/.engram/config.json`, so shell variables it manages are overridden — see the [CLI section](docs/CONFIGURATION.md#cli-packagescli).

---

## Ports

| Service | Port | Purpose |
|---|---|---|
| Engram API | **4901** | REST + WebSocket + Swagger UI |
| Dashboard | **4901** | Served from the API server |
| Dashboard (Docker) | **4902** | Standalone dashboard container, optional |
| Ollama Proxy | **11435** | Memory injection proxy → Ollama |

`docker compose` publishes the API (4901), dashboard (4902) and sync-testing Postgres (5432) on **loopback only**. Run the Ollama proxy separately. Exposing the API deliberately means setting `ENGRAM_API_KEY`, adding the public hostname to `ENGRAM_ALLOWED_HOSTS`, and only then changing the published address.

---

## Live demo

```bash
# Load demo memories with knowledge graph connections
(cd packages/core && npx tsx scripts/demo.ts)

# From the repo root, serve the seeded database with the built API and dashboard
ENGRAM_DB_PATH="$PWD/packages/core/engram.db" node apps/server/dist/index.js

# Open the dashboard
# → http://localhost:4901
```

**Dashboard** · Map · Recall · Code · Review · Timeline · Insights · Settings

Open **Code** at `#/code` to choose an indexed project, explore areas and their imports, inspect file outlines, search for definitions and see callers, impact and linked memories. You can rename, merge, keep apart or reset areas.

The map shows every memory in one of three views, and a switch you can drag turns one into the next. **Galaxy**, which opens first: each memory is a star, each link a thread; the most linked and most used stand at the core, regions are the arms, and along an arm it gets newer. **Relief**: the ground is higher where more is known, and a taller peg is more important. **Links**: roads between regions, the net of one memory, and the shortest way between two. Lenses (New, Used, Fading, Faults, Time), search pins, regions, projects and a strip of days work on all three. Without 3D a flat map stands in. **More views** holds that flat map and four more at URLs such as `#/?view=sky`: **Sky**, **Landscape** (retention terrain with a Now / +7 / +30 / +90-day decay preview), **River** (braided history by region) and **Pulse** (a read-only recall explanation).

One field searches as you type, and **Ask** shows what your AI would be told: the memories it would receive, numbered on the map and in the list, why each was taken, the exact text, and a limit you can drag to see what drops out. Review contradictions, near-duplicates, fading-but-important memories and possible secrets, with Redact for detected secrets. Open any memory to inspect or edit it; archive and memory-sheet contradiction actions offer a six-second Undo. Timeline groups memories by day, Insights holds Numbers and Reflections, and Settings shows connection steps and health. Welcome guides the first connection.

Use light or dark mode (or follow the system), open commands with **⌘K / Ctrl+K**, and keep the same project scope as you move between memory views. The layout adapts to phones, with keyboard navigation and an accessible list alongside the map.

---

## Performance

Measured on 2 January 2027 with the 0.24.0 code, its default settings and default search model (`hotchpotch/bekko-embedding-v1-a25m`), on GitHub's free Linux machines: 4 virtual CPUs, 16 GB, no graphics card. Each figure is a median: six machines for each recall size, three for each start time, eighteen for store and embedding. The fastest and the slowest machine are in brackets. The texts are invented, about 400 characters each. Repeat it with the [Speed workflow](.github/workflows/speed.yml), which runs [`packages/core/bench/speed.ts`](packages/core/bench/speed.ts); the runs are [here](https://github.com/ayvazyan10/engram/actions/runs/53287305156) and [here](https://github.com/ayvazyan10/engram/actions/runs/53288504393). Percentiles and all sizes are on the [Benchmarks page](https://engram.ayvazyan.pro/docs/benchmarks).

| Metric | Value | What is measured |
|---|---|---|
| Recall, 100 memories | 11 ms (9–17) | Median of 500 questions through the full pipeline, embedding of the question included |
| Recall, 1,000 memories | 19 ms (15–28) | The same |
| Recall, 10,000 memories | 50 ms (32–60) | The same |
| Recall, 50,000 memories | 198 ms (130–228) | The same. 40,000 of them were written directly, without the check for duplicates and contradictions |
| Store | 23 per second (19–46) | One at a time: embedding, duplicate check, links, contradiction check, SQLite |
| Embedding | 35 ms per text (14–43) | Local ONNX Runtime, one text at a time |
| Database per memory | about 7–8 KB | SQLite file with text, vector, links and search tables, at 1,000 and 10,000 memories |
| Vector index file per memory | 1.6 KB | The file beside the database |
| Start, 10,000 memories | 0.3 s, or 0.4 s with a saved index | Current code. 0.24.0 needs 1.2 s and 5.2 s. Without loading the search model, about 1.4 s at the first store or search |
| Start, 50,000 memories | 1.7 s, or 2.2 s with a saved index | Current code. 0.24.0 needs 11.4 s and 19.4 s |
| Dashboard JS budgets | ≤ 200 KB initial / ≤ 125 KB lazy Insights / ≤ 220 KB lazy 3D views (gzip) | Charts load with Insights; three.js loads with Sky / Landscape; `check:bundle` enforces limits |

Embeddings run **locally** using ONNX Runtime. The model weights (about 235 MB) download on first use, so the first save or search can take minutes on a slow line. An AI app may report a timeout for it, but the memory is stored. Embedding inference stays on your machine.

---

## Documentation

| Document | Description |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | System design, data flow, component overview |
| [docs/API.md](docs/API.md) | REST and MCP reference |
| [docs/BENCHMARKS.md](docs/BENCHMARKS.md) | LongMemEval retrieval methodology and results status |
| [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) | Claude Code, Ollama, REST, webhooks, plugins |
| [docs/CLOUD-SYNC.md](docs/CLOUD-SYNC.md) | Multi-device sync through PostgreSQL |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Monorepo, build system, contributing |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Environment variables, database, tuning |

Interactive Swagger UI: `http://localhost:4901/docs`

Marketing site & interactive docs: [engram.ayvazyan.pro](https://engram.ayvazyan.pro)

---

## Contributing

We welcome contributions of all kinds — bug fixes, new integrations, adapters for other AI tools, visualization improvements, and documentation.

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

Key areas where help is especially welcome:

- **New adapters** — additional protocols beyond Ollama and OpenAI-compatible chat completions
- **Mobile / browser** — lightweight browser-side memory client
- **Multi-modal embeddings** — images, audio alongside text
- **Multi-device cloud sync** — SQLite stays the local engine; devices replicate through a shared PostgreSQL instance via `ENGRAM_SYNC_URL` (see [Cloud Sync](docs/CLOUD-SYNC.md))
- **ANN vector index** — replace the brute-force cosine scan with HNSW so recall stops scaling linearly with memory count

---

## Usage examples

### Example 1 — Session start: recall relevant context

```
User: "Continue working on the auth refactor"
Claude: [calls recall_context({ "query": "auth refactor current status", "maxTokens": 1500 })]
→ Returns past decisions, code patterns, and session notes about auth
```

Tool: `recall_context` · Input: `{ "query": "auth refactor current status", "maxTokens": 1500 }` · Output: formatted context text with memory ID prefixes and dates.

### Example 2 — Store a decision

```
User: "Always use drizzle-kit migrate, never drizzle-kit push — it broke prod once"
Claude: [calls store_memory with the instruction as content, type "procedural", importance 0.95]
→ Next session: search_memory({ "query": "database migrations" }) can surface this rule
```

Tool: `store_memory` → `search_memory` · Demonstrates cross-session persistence.

### Example 3 — Contradiction detection

```
User (day 1): "Production runs on PostgreSQL 15"
User (day 30): "Production runs on PostgreSQL 16"
Claude: [if store_memory returns a possible conflict, read the existing memory excerpt]
→ judge whether the new fact supersedes the old one
→ call complete_contradiction_check with sourceId (new), targetId (existing), verdict "contradiction" and strategy "keep_newest"
```

Tools: `store_memory`, `get_contradiction_tasks`, `complete_contradiction_check`. Heuristics only nominate candidates. Review a few pairs at a time. The default is five pairs, each with up to 6000 characters per memory. The connected model verifies the conflict and uses `keep_newest` only when the new memory fully replaces the older one.

---

## Privacy policy

Engram is local-first and privacy-preserving by design:

- **Local by default.** Engram stores memories in SQLite (`~/.engram/engram.db`). Recalled content is returned to the connected AI client or, with the proxy, sent to the configured upstream.
- **Cloud sync is opt-in.** Setting `ENGRAM_SYNC_URL` enables replication to your PostgreSQL database. The stdio MCP server and SessionStart hook also check the package version on GitHub’s master branch using a local cache. See [Cloud Sync](docs/CLOUD-SYNC.md).
- **All embeddings run on-device.** The configured embedding model runs locally on ONNX Runtime — no external embedding API calls.
- **Local logs.** Recall history and dashboard analytics stay local. The [prompt hook log](docs/CONFIGURATION.md#cli-packagescli) can include project paths, session IDs, timestamps, word counts, shortened prompt hashes, ID prefixes, scores and injected matches. It omits prompt text. The code map logs usage, including queries or paths. The index, links and usage logs stay local even when memories sync.
- **Hook requests.** The local Claude Code prompt hook sends eligible prompts to the configured REST API. For code hints the scripts can send prompt text, search patterns or matching shell commands. Disabling sync only stops replication. Client integrations, hooks, the proxy, model downloads, update checks and configured webhooks can still make network requests.
- **Nightly upkeep is opt-in.** When enabled, it sends text from past sessions and memories to your own Claude Code or Codex.
- **Webhooks are opt-in.** If you configure webhooks, memory events are sent to your chosen URL — fully under your control.

Full privacy policy: **https://engram.ayvazyan.pro/privacy**

---

## License

MIT — see [LICENSE](LICENSE)

---

<div align="center">
<sub>Built with ♥ for the open AI ecosystem by <a href="https://github.com/ayvazyan10">Razmik Ayvazyan</a></sub>
</div>
