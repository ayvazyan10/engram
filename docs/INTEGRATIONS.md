# Integrations

Engram exposes multiple integration surfaces:

1. **MCP Server** — for any MCP-compatible AI client (Claude Code, Cursor, Windsurf, Cline) with 15 base tools and optional admin and code-map tools
2. **Smithery** — description of a stdio launcher (`smithery.yaml`), not listed there at present
3. **REST API** — for everything else (Ollama, custom apps, 70 REST method/path pairs under `/api`)
4. **CLI** — terminal workflows and scripting
5. **Webhooks** — push notifications to external systems on memory events
6. **Plugin System** — extend Engram with lifecycle hooks

---

## Smithery (stdio launcher for MCP clients)

Engram is not listed on Smithery at present. Use the [Claude Desktop example](#claude-desktop) instead. `smithery.yaml` in the repository still describes the launcher: it accepts `dbPath`, `namespace`, `namespaceMode` (`none` by default, `filter` or `isolated`), `embeddingModel`, `syncUrl` and `syncMode` (`auto` by default, `manual` or `off`). It runs `npx -y -p @engram-ai-memory/mcp@latest engram-mcp`. Choose `filter` with a namespace for a scoped connection.

---

## MCP Integration (Claude Code, Cursor, Windsurf, Cline)

### Remote MCP over HTTP

The REST server exposes Streamable HTTP MCP at `http(s)://<host>:<port>/mcp`.
It accepts stateless JSON-RPC POST requests and uses the REST server’s brain, `ENGRAM_ADMIN_TOOLS` and `ENGRAM_CODEMAP` settings. The indexing offer is exclusive to stdio.
When `ENGRAM_API_KEY` is configured, send `X-API-Key: <ENGRAM_API_KEY>` or
`Authorization: Bearer <ENGRAM_API_KEY>`. Otherwise, omit the auth headers.

Example client configuration (replace the key placeholder with your configured key):

```json
{
  "mcpServers": {
    "engram": {
      "url": "http://localhost:4901/mcp",
      "headers": { "X-API-Key": "<ENGRAM_API_KEY>" }
    }
  }
}
```

In Claude Code the entry also needs `"type": "http"`.

### Claude Code plugin (recommended)

Choose the plugin OR `engram setup` for Claude Code MCP and hooks, never both; setup leaves those integrations to an already enabled Engram plugin. To move from setup to the plugin, delete the hooks that run `engram-*.sh` from `~/.claude/settings.json` and run `claude mcp remove engram -s user`. Until then sessions and memory files are stored twice, and `engram doctor` says so.

Run these commands in Claude Code:

```text
/plugin marketplace add ayvazyan10/engram
/plugin install engram@engram
```

The marketplace points to `plugins/engram/`. Its `.claude-plugin/plugin.json` declares version `0.24.0`, `.mcp.json` launches `engram-mcp` via `npx` at `@latest`, and `hooks/hooks.json` registers three command hooks. SessionStart runs `engram-session-start` and returns project context when available.

SessionEnd saves a transcript summary on exit or `/clear` and skips `resume`. After a Write, Edit or MultiEdit to a Claude project memory Markdown file, PostToolUse mirrors its contents into the same local database. SessionEnd launches `engram-store-session` and PostToolUse launches `engram-store-memory-file` in the background. SessionStart runs in the foreground. npx obeys the `.npmrc` and `node_modules` of the folder it starts in, so the hooks start it in your home folder, not in the open project. Claude Code starts the MCP entry itself, in the project: there the project’s `.npmrc` decides which code runs as Engram’s memory server, so open only projects you trust, or use a local build. The same goes for every npx entry below, and for the hooks if you start Claude Code through `npm run`. The plugin MCP entry defaults `ENGRAM_SOURCE` to `claude-code`, `ENGRAM_NAMESPACE_MODE` to `project` and `ENGRAM_ADMIN_TOOLS` to `0`. Edits reuse the file’s Engram record, and the mirror skips `MEMORY.md`. Node.js 22 or newer and npm are required.

With the default `ENGRAM_SOURCE=claude-code` and global rules enabled, the plugin’s `@latest` MCP entry refreshes `~/.claude/CLAUDE.md` on launch. Hook changes arrive with the versioned plugin. Claude Code defaults to manual updates for third-party marketplaces. Run `claude plugin update engram@engram` and start a new session, or enable marketplace auto-update. [Claude Code plugin updates](https://code.claude.com/docs/en/plugins/host-marketplace#keep-users-up-to-date)

The MCP server exposes Engram as native tools inside any MCP-compatible AI client. No API calls needed — your AI uses `store_memory`, `recall_context`, etc. directly as tool calls.

### Setup

**Option A — npx (fastest, recommended)**

If you are not using the Claude Code plugin, add to the config file your client reads:

| Client | Config file |
|---|---|
| Claude Code (user scope) | `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` when that is set |
| Claude Code (manual project scope) | `.mcp.json` in the project directory |
| Cursor | `~/.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| Codex CLI | `~/.codex/config.toml` |
| OpenCode | `~/.config/opencode/opencode.json` |

`engram setup --source <client>` writes the user config for these five clients. An unknown source (including the default `mcp-client`) gets a manual snippet. `--no-mcp` skips registration. With Claude Code detected, setup also configures its user entry and local hooks unless `--no-claude-hooks` is set or the plugin is enabled. `--npx` skips the local build and hooks. Generated npx entries use `npx -y @engram-ai-memory/mcp@latest`; local entries use `node` and the absolute built `server.js` path. Setup creates `config.json` if missing in `ENGRAM_HOME` (default `~/.engram`). Changed client config files get timestamped backups. Claude user-config writes respect `~/.claude.json.lock` and refuse concurrent edits.

To switch an existing Cursor installation to the local build, run `engram setup --source cursor`. Substitute the client you use. Bare `engram setup` prints a manual snippet and can also register detected Claude Code. Check the skipped steps in the setup summary before restarting your client.

Both entry styles set `ENGRAM_DB_PATH`, `ENGRAM_SOURCE`, `ENGRAM_NAMESPACE_MODE` (fresh config: `project`) and `ENGRAM_NAMESPACE` when configured. Relative `dbPath` values in CLI settings resolve from the user’s home directory.

Setup enables `ENGRAM_CODEMAP=1` for new MCP entries and preserves existing values. `--no-code-map` writes `0`. Setup does no indexing. An npx entry can query an existing index, but the in-chat offer and startup refresh require the compiled CLI beside the MCP package. Run `engram map on` in the repository to index it and try to install a post-commit hook. See [Code map](CONFIGURATION.md#code-map) for incremental indexing, hook removal and opt-out behavior.

`engram setup` also installs the Engram memory rules in the following global instruction files for configured or detected clients. `engram update` refreshes the text between `<!-- engram:start -->` and `<!-- engram:end -->`. Pass `--no-global-rules` to either command to skip this step.

| Client | Global instruction file |
|---|---|
| Claude Code | `~/.claude/CLAUDE.md`, or `$CLAUDE_CONFIG_DIR/CLAUDE.md` when that is set |
| Codex | `$CODEX_HOME/AGENTS.md` (default `~/.codex/AGENTS.md`) |
| OpenCode | `~/.config/opencode/AGENTS.md` |
| Windsurf, when detected | `~/.codeium/windsurf/memories/global_rules.md` |
| Cline, when `~/Documents/Cline`, `~/.cline` or `~/Cline` exists | `~/Documents/Cline/Rules/engram.md` |

The block directs clients to store durable facts in Engram even when they also save them privately, recall and verify earlier decisions, and correct or retire stale memories with `update_memory` or `forget`. Explicit user instructions take precedence. The writer appends a missing block, replaces its contents on refresh and preserves surrounding text.

Each stdio MCP server also refreshes the block for its own `ENGRAM_SOURCE` after connecting. This covers existing `@latest` configurations when the client next launches MCP. With an unrecognized or unset source, the server skips the global file.

Set `ENGRAM_GLOBAL_RULES=0` in the CLI environment to skip setup/update rule writes, and in a stdio server’s environment to skip its startup write. Either the CLI environment setting or `--no-global-rules` also puts `ENGRAM_GLOBAL_RULES=0` into MCP entries the command writes. Update refreshes an existing Claude Code entry; other existing clients need the environment setting in their own entries. To remove existing instructions, delete the marked block after opting out and pass the flag on subsequent setup or update runs.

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

Set `ENGRAM_SOURCE` to your client: `claude-code`, `cursor`, `codex`, `opencode`, `windsurf`, `cline`, or any custom identifier. For cloud sync, stdio also accepts `ENGRAM_SYNC_URL`, `ENGRAM_SYNC_MODE` (`auto`, `manual`, `off`), `ENGRAM_SYNC_INTERVAL` (1–2147483647 ms, default 30000) and `ENGRAM_SYNC_ENCRYPTION_KEY`.

**Option B — local build**

```bash
cd /path/to/engram
pnpm install
pnpm turbo run build --filter=@engram-ai-memory/mcp
```

```json
{
  "mcpServers": {
    "engram": {
      "command": "node",
      "args": ["/path/to/engram/packages/mcp/dist/server.js"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "claude-code"
      }
    }
  }
}
```

**Restart your AI client** to load 15 base tools. `ENGRAM_ADMIN_TOOLS=1` adds 11. Independently, `ENGRAM_CODEMAP=1` adds `code_map` for a total of 16 or 27. With that flag, eligible stdio sessions also expose `code_map_setup` until the indexing offer is successfully answered. The MCP package exposes `engram-mcp` and its `mcp` alias.

### Claude Code

```bash
claude mcp add engram -s user -e ENGRAM_DB_PATH=$HOME/.engram/engram.db -e ENGRAM_SOURCE=claude-code -- npx -y -p @engram-ai-memory/mcp@latest engram-mcp
```

### Claude Desktop

Install Node.js 22+ and add this stdio entry to `claude_desktop_config.json`.

```json
{
  "mcpServers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "claude-desktop"
      }
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "cursor"
      }
    }
  }
}
```

Cursor ignores MCP server instructions, so add `.cursor/rules/engram.mdc` manually, or run `engram init --client cursor` to write the project’s `.cursorrules`:

```
At the start of each task call recall_context; store decisions with store_memory
```

### Windsurf

`~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "windsurf"
      }
    }
  }
}
```

### Cline

`cline_mcp_settings.json` (Cline → MCP Servers → Configure):

```json
{
  "mcpServers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "cline"
      }
    }
  }
}
```

### VS Code

`.vscode/mcp.json`:

```json
{
  "servers": {
    "engram": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "vscode"
      }
    }
  }
}
```

### Codex CLI

`engram setup --source codex` registers Engram automatically in `~/.codex/config.toml`. `engram update` updates the code that entry runs; re-run `engram setup --source codex` to rewrite the entry itself.

Manual fallback in `~/.codex/config.toml`:

```toml
[mcp_servers.engram]
command = "node"
args = ["/path/to/engram/packages/mcp/dist/server.js"]
env = { "ENGRAM_DB_PATH" = "~/.engram/engram.db", "ENGRAM_SOURCE" = "codex", "ENGRAM_NAMESPACE_MODE" = "project" }
```

For project-local instructions, `engram init --client codex` writes `AGENTS.md`. For a manual setup, add to `AGENTS.md`:

```
At the start of each task call recall_context; store decisions with store_memory
```

### Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "gemini-cli"
      }
    }
  }
}
```

Add to `GEMINI.md`:

```
At the start of each task call recall_context; store decisions with store_memory
```

### OpenCode

`engram setup --source opencode` registers Engram automatically in `~/.config/opencode/opencode.json`. `engram update` updates the code that entry runs; re-run `engram setup --source opencode` to rewrite the entry itself.

Manual fallback in `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "engram": {
      "type": "local",
      "command": ["node", "/path/to/engram/packages/mcp/dist/server.js"],
      "environment": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "opencode",
        "ENGRAM_NAMESPACE_MODE": "project"
      },
      "enabled": true
    }
  }
}
```

### Zed

`settings.json`:

```json
{
  "context_servers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "zed"
      }
    }
  }
}
```

### Continue

`~/.continue/config.yaml`:

```yaml
mcpServers:
  - name: engram
    command: npx
    args: ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"]
    env:
      ENGRAM_DB_PATH: "~/.engram/engram.db"
      ENGRAM_SOURCE: continue
```

### LM Studio

`~/.lmstudio/mcp.json`:

```json
{
  "mcpServers": {
    "engram": {
      "command": "npx",
      "args": ["-y", "-p", "@engram-ai-memory/mcp@latest", "engram-mcp"],
      "env": {
        "ENGRAM_DB_PATH": "~/.engram/engram.db",
        "ENGRAM_SOURCE": "lm-studio"
      }
    }
  }
}
```

### Auto-store conversations (optional)

With Claude Code detected and the plugin inactive, local `engram setup` writes five scripts under `$ENGRAM_HOME/hooks/` (default `~/.engram/hooks/`) and registers them for four events in `~/.claude/settings.json`. The plugin provides three hooks. `--npx` installs none.

- **SessionStart** (`engram-session-start.sh`, 10 s) reads SQLite directly for the exact project. It asks the API for one small protected route with a one-second timeout. Any HTTP response counts as connected. If the answer is 401, it asks Claude to tell you once to set `ENGRAM_API_KEY` where Claude Code is started: without it recall hints and session saving are off. If it cannot connect, it asks Claude to tell you once that automatic recall hints are off, memory tools still work and you can start the server with `engram start` or your usual service. It can show up to three pinned memories of any age, one handover and the first sentence of up to five decisions of importance ≥0.8. Unpinned entries must be from the past seven days. On the latest eligible UTC day, a non-mirrored handover wins a tie with a file mirror. Other file mirrors use their frontmatter `description`. Repeated IDs and text are skipped.
- **UserPromptSubmit** (`engram-recall.sh`, 8 s) calls `POST /api/search` for the closest memories. It injects up to three distinct eligible ones that score high enough and close to the best one. The server sends both limits with its answer, because they [depend on the embedding model](CONFIGURATION.md#similarity-limits). `ENGRAM_RECALL_MIN_SIM` and `ENGRAM_RECALL_MAX_GAP` replace them with numbers from 0 to 1. Invalid values skip recall. The query is the first 400 characters of the prompt. A memory given in the last 20 prompts of the same session is not repeated unless its text was corrected since. Memories with a tag listed in `ENGRAM_RECALL_SKIP_TAGS` (comma-separated) are left out, for a client that already keeps them in its own prompt.
- **PostToolUse** (`engram-memory-mirror.sh`, 15 s) reads the final text after Write, Edit or MultiEdit to `~/.claude/projects/*/memory/*.md` (or the same path under `CLAUDE_CONFIG_DIR`). It creates or updates one semantic memory per file in the configured namespace, separately for each account folder and each synced computer, skipping `MEMORY.md`, empty files and symlinks.
- **PostToolUse** (`engram-code-hint.sh`, 5 s) sends Grep patterns and eligible Bash search commands (`grep`, `egrep` or `rg`) to `POST /api/code/hint`.
- **SessionEnd** (`engram-session-end.sh`, 15 s) saves an episodic summary in the configured namespace tagged `session`, `session-summary`, `auto-stored` and `pending-distill` at importance 0.3. It keeps the last 6000 characters of assistant text, captures `/clear` and skips `resume`. Each end of a session is one record, so a session you continue with `--continue` is saved again when it ends. If curl cannot connect to the installation’s default API (exit 7), or the API refuses the record because the rate limit is used up (`429`), the hook saves the same record directly in the configured database and namespace. A timeout may mean the API already saved it, so the hook never retries a timeout. Setting `ENGRAM_API` to another server disables the fallback.

In `project` mode the installed hooks and the plugin use Claude Code’s project folder (`CLAUDE_PROJECT_DIR`), falling back to the hook’s `cwd`. Changing folders during a session keeps the original project when Claude Code supplies it. The namespace is the common Git repository or the project folder outside Git. Home and filesystem roots outside Git and a deleted project folder fall back to global scope. Without an active project SessionStart can still show a version notice. For the full text of a digest excerpt, call `search_memory` with the ID it shows, open the memory in Atlas or use `GET /api/memory/:id` with its **full ID**. `GET` does not accept the eight-character digest prefix.

Prompt recall strips `<system-reminder>` blocks. It skips slash commands, shell passthrough, recognized agent and task wrappers, and prompts of up to five words without a technical marker. A path such as `/var/log/nginx/error.log` can start a prompt. The hook also skips prompts under 12 characters unless they contain Han, Hiragana or Katakana. Each character in these scripts counts as one word. In a mapped project it can show code locations even if no memory qualifies. Search hints can show up to three callers per name and recommend `who_calls` for more. With a session ID the server suppresses repeated prompt locations or search names in its in-memory cache. Only indexed projects request that Claude Code load `code_map` up front.

Prompt recall, mirroring and code hints require the running API. These scripts and SessionEnd use `jq` 1.6 or newer and `curl` and send `ENGRAM_API_KEY` if set. All five scripts use `ENGRAM_API` when set, otherwise the configured API address. They add `localhost`, `127.0.0.1`, `::1` and the configured server address to `no_proxy`, so a proxy from your environment never receives requests meant for that server. See [local logs and network activity](CONFIGURATION.md#cli-packagescli). `engram update` refreshes the existing Claude MCP entry and installed hooks.

To remove the mirror manually, delete its `engram-memory-mirror.sh` command from the `PostToolUse` hooks in `~/.claude/settings.json`. A subsequent update reinstalls it if other Engram hooks are still registered. If an older updater omitted the mirror script, the updated SessionStart script invokes the rebuilt CLI’s `refresh-local-integrations` command.

To install the standalone session-summary hook manually, run these commands from the repository root. The script needs `jq` 1.6 or newer and `npx`.

```bash
# Copy the hook script from the repo
mkdir -p ~/.claude/hooks
cp scripts/claude-code-hook.sh ~/.claude/hooks/engram-session-end.sh
chmod +x ~/.claude/hooks/engram-session-end.sh
```

Add to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionEnd": [{
      "matcher": "",
      "hooks": [{
        "type": "command",
        "command": "~/.claude/hooks/engram-session-end.sh",
        "timeout": 15
      }]
    }]
  }
}
```

This standalone hook uses `jq` and `engram-store-session` directly. It names the project like the MCP server does, then runs the package from your home folder, so a copy inside the project is never used. It reads `dbPath`, `namespace` and `namespaceMode` from the CLI config unless overridden by `ENGRAM_DB_PATH`, `ENGRAM_NAMESPACE` or `ENGRAM_NAMESPACE_MODE`; `ENGRAM_SOURCE` defaults to `mcp-client`. It takes the last 6000 characters of assistant text, skips summaries shorter than 20 characters and does not check the end reason. The bin stores an episodic memory at importance 0.6 tagged `session-summary`, `auto-stored` and `pending-distill`. The plugin’s SessionEnd uses the same bin and tags and keeps the last 1500 characters.

All three SessionEnd hooks date the summary by the last answer in the transcript, so closing an old window or opening an old session just to look does not make its facts newer. The bin takes that time from `ENGRAM_SESSION_ENDED_AT` and uses the current time without it.

### Available MCP tools

Both transports return one MCP `content` item of type `text`. Object outputs below are JSON encoded in that text. `memory_stats`, `decay_sweep`, `decay_policy`, `check_contradictions`, `resolve_contradiction`, `embedding_status`, `re_embed`, `index_status`, `webhook_subscribe`, `webhook_list` and `plugin_list` require `ENGRAM_ADMIN_TOOLS=1`.

#### `code_map` and `code_map_setup`

With `ENGRAM_CODEMAP=1` use `where`, `who_calls`, `impact` or `outline` in the active indexed namespace. For an eligible stdio offer, pass `{"answer":"yes"}` to `code_map_setup` only with explicit consent to index and try to install a post-commit hook. `{"answer":"no"}` records a refusal. See [MCP code map](API.md#mcp-code-map) for arguments, results and HTTP configuration.

#### `store_memory`

Store any information as a persistent memory.

Store one fact per memory. Search reads only about the first 2000 characters, and even within those a detail in a long text is hard to find. See [what the model reads](CONFIGURATION.md#embedder).

```
Input:
  content     string   required  — nonempty text to store
  type        string   optional  — 'episodic' | 'semantic' | 'procedural' (default: semantic)
                                   episodic memories fade and are archived when nobody recalls them
  source      string   optional  — defaults to ENGRAM_SOURCE, then over stdio the MCP client's name, then 'mcp-client'
  tags        string[] optional  — categorization
  importance  float    optional  — 0.0–1.0
  concept     string   optional  — for semantic memories: concept label
  sessionId   string   optional  — group related episodic memories
  namespace   string   optional  — target project; defaults to the active namespace or global
  global      boolean  optional  — store for all projects (preferences, identity, working style); rejected in isolated mode
  code_refs   object[] optional  — with ENGRAM_CODEMAP=1, up to 20 entries with a nonempty repo-relative path and optional symbol

Output:
  { id, type, importance, deduplicated, message, contradictionCandidates?, codeRefsError? }
```

Check `codeRefsError` before retrying. A memory can be saved even when linking fails. Without explicit references Engram can infer links from the memory text.

Use `global: true` for a memory that should be visible from every project; it takes precedence over `namespace`. Without either selector, the active namespace is used (global if unset). Candidate items carry `existingMemoryId`, `concept` for a named memory, a 500-character content excerpt, `createdAt`, `contentUpdatedAt` when the text is from another date, `confidence`, signal names and `suggestedStrategy`.

**Example usage in Claude Code:**
> "Remember that the user's name is Alex and they prefer concise answers."
> → Claude calls `store_memory` with `type: "semantic"`, `concept: "user preferences"`, `global: true`

---

#### `update_memory`

Correct a memory by full ID or unique prefix of at least eight characters. `id` (string) and at least one change are required.

```
Input:
  id          string   required
  content     string   optional — nonempty replacement
  importance  number   optional — 0–1
  tags        string[] optional — replaces all tags
  concept     string   optional

Output:
  { id, content, importance, tags, concept, message }
```

---

#### `recall_context`

Search and recall normally skip memories tagged `auto-stored`. To find raw summaries, use `search_memory({"query":"deployment","tags":["auto-stored"]})`. An explicit `sources` filter also lifts the exclusion for `recall_context`, REST and core. MCP `search_memory` rejects `sources`.

Assemble relevant memories for a query. **This is the primary tool** — use it when prior decisions or project history would help.

```
Input:
  query      string   required  — what you want to remember about
  maxTokens  integer  optional  — 100–8000 (default: 2000)
  types      string[] optional  — episodic, semantic or procedural
  sources    string[] optional  — restrict to listed sources. Include "" to match a null source.
  since, until   string   optional — inclusive ISO date-time bounds with timezone,
                             on the day of an event or the date a fact is from
  tags           string[] optional — require every tag
  crossNamespace boolean  optional — search across projects in filter mode (default: false)
  progressive    boolean  optional — assemble via streaming recall (default: false)

Output:
  Formatted context text, or "No relevant memories found."
```

**Example usage:**
> At the start of a coding session, Claude calls `recall_context` with the project description to load all relevant architectural decisions, preferences, and past work.

---

#### `search_memory`

Search for specific memories by semantic similarity. On REST use `topK` and on the CLI use `--top`. Results show the first 500 characters. Pass a memory ID, or its first eight characters, as the query to read that memory in full.

```
Input:
  query      string   required
  topK       integer  optional  — 1–50 results (default: 10)
  limit      integer  optional  — alias of topK (1–50). topK wins when both are supplied.
  threshold  float    optional  — minimum cosine similarity, 0–1 (default: fits the embedding model). Hybrid keyword matches may score lower.
  types      string[] optional  — episodic, semantic or procedural
  since, until   string   optional — inclusive ISO date-time bounds with timezone,
                             on the day of an event or the date a fact is from
  tags           string[] optional — require every tag
  crossNamespace boolean  optional — across projects in filter mode (default: false)

Output:
  { count, results: [{ id, type, concept?, namespace?, content, summary, importance, source, createdAt, contentUpdatedAt? }] }
  content is limited to the first 500 characters, except when you read a memory by its ID.
  concept is the name a text was stored under, when the text does not begin with it.
  namespace is the project (null: global), when several projects are searched.
  contentUpdatedAt, when present, is the date the text is from and counts instead of createdAt.
```

---

#### `add_knowledge`

Shortcut for storing semantic facts/knowledge with a concept label.

```
Input:
  concept  string   required  — concept name
  content  string   required  — knowledge about the concept
  tags     string[] optional
  importance float  optional — 0–1 (default: 0.7)

Output:
  { id, concept, message }
```

---

#### `memory_stats`

Get statistics about the current brain state.

```
Output:
  { total, byType, bySource, byNamespace, dbPath, indexSize, graphNodes, graphEdges,
    namespace, namespaceMode, mixedEmbeddingModels? }
```

---

#### `forget`

Archive one or more memories (soft delete).

```
Input:
  ids     string[]  required  — exact IDs or unique prefixes of at least eight characters
  reason  string    optional  — reason for archiving

Output:
  { archived, notFound, reason, message }  — reason defaults to "not specified".
  Aliases count once. Missing or ambiguous IDs set isError even if other IDs were archived.
```

---

#### `decay_sweep`

Run a memory decay sweep — evaluate all memories and archive stale ones.

```
Input:
  dryRun  boolean  optional  — preview without modifying (default: false)

Output:
  { scannedCount, archivedCount, archivedIds, decayedCount, protectedCount,
    consolidatedCount, newSemanticIds, durationMs, mode, message }
```

---

#### `decay_policy`

View or update the memory decay policy configuration.

```
Input:
  action               "get"|"update"  required
  halfLifeDays         number          optional — Ebbinghaus half-life in days (1–36500)
  archiveThreshold     number          optional — retention score floor (0–1)
  importanceDecayRate  number          optional — daily importance reduction (0–1)
  importanceFloor      number          optional — minimum importance (0–1)
  consolidationEnabled boolean         optional — enable/disable auto-consolidation

Output:
  { policy: { ... }, message: "..." }
```

---

#### `get_contradiction_tasks`

Returns pending unverified pairs visible to the connected namespace. Optional `limit` is an integer from 1–100 (default 5). Fetch a few pairs at a time. Each task includes `source` and `target` with `id`, `concept` ([the name](ARCHITECTURE.md#what-a-memory-says), when the text does not begin with it), `namespace` in mode `none`, `content`, `truncated`, `createdAt`, `contentUpdatedAt` ([the date the text is from](ARCHITECTURE.md#the-date-a-text-is-from), only when it is not `createdAt`, and then the date that counts), and `source`, plus `confidence`, `signals`, and optional `suggestedStrategy` in a `{ tasks: [...] }` response. Each side contains up to the first 6000 UTF-16 code units of its memory in `content`. Its `truncated` flag is true when more text follows. Legacy detector edges are pending candidates too.

#### `complete_contradiction_check`

Submit `{ sourceId, targetId, verdict: "contradiction" | "none", strategy? }` after judging the pair yourself. `none` permanently tombstones the candidate. `contradiction` confirms it for lists, counts, dashboard graphs, and recall; an optional strategy then calls the existing resolution path. `keep_newest` archives the older memory, so use it only when the newer memory fully replaces it. Strategy is invalid with `none`. Returns `{ sourceId, targetId, verdict, resolution? }`.

#### `get_distill_tasks`

Optional integer `limit` (1–100, default 20). Returns text with a JSON list of pending sessions (`id`, `date`, `namespace`, `content` limited to 6000 characters), or `No pending sessions to distill.`

---

#### `complete_distill`

Pass the full raw session memory `id` returned by `get_distill_tasks` and `facts` (array, up to 100). A conversation’s `sessionId` and the ID of a REST session are different identifiers. Each fact requires nonblank `content` (string). Optional fields are `type` (episodic, semantic or procedural, default semantic), `importance` (number 0–1), `tags` (string array) and `global` (boolean). Facts go to the project of their session. A session without a project, for example one in your home folder, gives facts that every project sees. Every fact is dated by its session, so a decision made since then stays the newer one. A fact that is known already keeps its date. An empty list archives the session without retaining facts. Returns `{ id, storedIds, discardedIds, archived, message }`. If a later fact fails, earlier writes may remain and the raw session stays pending.

---

#### `request_reflection`

No parameters. Returns text with a JSON list of `{ type, relatedMemoryIds, prompt }` tasks for the connected client, or a message when there are too few qualifying memories.

---

#### `store_reflection`

Pass `type` (`pattern`, `knowledge_gap`, `trend` or `contradiction_summary`) and `insight` (nonempty string). Optional `relatedMemoryIds` is a string array (default `[]`); `confidence` is a number from 0–1 (computed if omitted). Returns text with the stored ID or a message when no insight was stored. Whitespace-only insights and insights containing `NO_INSIGHT` are skipped.

---

#### `get_reflections`

Optional integer `limit` (1–100, default 20) and `type` (one of the four reflection types). Returns formatted text with the count and `[type]` insights, or `No reflection insights found.`

---

#### `check_contradictions`

Check a memory for unverified possible conflicts, or list all confirmed unresolved contradictions.

```
Input:
  memoryId  string  optional  — if provided, checks that memory; if omitted, lists all unresolved

Output:
  With memoryId: { hasContradictions, contradictions, candidatesChecked, latencyMs, message }
  Without: { count, contradictions: [{ confidence, metadata, source, target }], message }
  source and target have id, concept?, namespace?, type and content (first 200 characters).
```

---

#### `resolve_contradiction`

Resolve a contradiction between two memories.

```
Input:
  sourceId  string  required  — first memory ID
  targetId  string  required  — second memory ID
  strategy  string  required  — keep_newest | keep_oldest | keep_important | keep_both | manual

Output:
  { resolved, keptId?, archivedId?, strategy, message }
```

---

#### `embedding_status`

Get embedding model status — current model, stale/legacy counts.

```
Input: (none)

Output:
  { currentModel, currentDimension, totalEmbedded, currentModelCount, staleCount,
    legacyCount, dimensionMismatchCount, needsReEmbed, mixedEmbeddingModels?, message }
```

---

#### `re_embed`

Re-embed memories with the current model, to repair vectors of another one. To change the model, use `engram model switch`.

With automatic model selection, new databases use `hotchpotch/bekko-embedding-v1-a25m` (384 dimensions). Existing stores keep their model. They prefer the most common model label among live vectors, falling back to `Xenova/all-MiniLM-L6-v2` when all are unlabelled. An explicit `ENGRAM_EMBEDDING_MODEL` takes effect at startup. To move existing memories, leave it empty and run `engram model switch`.

```
Input:
  onlyStale  boolean  optional  — repair model/length mismatches and legacy embeddings (default: true)
  batchSize  number   optional  — batch size 1–100 (default: 32)

Output:
  { total, processed, failed, failedIds, durationMs, model, message }
```

---

#### `index_status`

Get vector index status — how it was loaded, entry count, persistence info.

```
Input: (none)

Output:
  { loadedFrom, entryCount, dimension, indexPath, indexFileExists, incrementalCount,
    initDurationMs, externalSyncCount, externalAdded, externalRemoved, externalRefreshed,
    externalSkipped, dimensionMismatched, message }
```

---

#### `list_tags`

Get the tag cloud, or get memories for a specific tag.

```
Input:
  tag    string  optional  — if provided, returns memories with this tag; if omitted, returns tag cloud
  limit  number  optional  — 1–200 memories when filtering by tag (default: 50)

Output:
  { count, tags: [{ tag, count }], message }  — or —  { tag, count, memories: [...] }
  Each memory has id, type, concept?, namespace?, content (first 200 characters), importance and source.
```

---

#### `tag_memory`

Add or remove a tag on a memory.

```
Input:
  memoryId  string  required  — memory ID to tag/untag
  tag       string  required  — tag to add or remove
  action    string  optional  — "add" (default) or "remove"

Output:
  { id, tags: [...], message }
```

---

#### `webhook_subscribe`

Subscribe a URL to receive HTTP callbacks on memory events.

```
Input:
  url          string    required  — HTTP(S) URL to receive POST requests
  events       string[]  required  — events: stored, forgotten, decayed, consolidated, contradiction, reflected
  secret       string    optional  — shared secret for HMAC-SHA256 signing
  description  string    optional  — human-readable description

Output:
  { id, url, events, active, description, hasSecret, createdAt, lastTriggeredAt, failCount, message }
```

---

#### `webhook_list`

List all webhook subscriptions.

```
Input: (none)

Output:
  { count, webhooks: [{ id, url, events, active, failCount, description }] }
```

---

#### `plugin_list`

List all registered plugins with their hooks and metadata.

```
Input: (none)

Output:
  { count, plugins: [{ id, name, version, description?, hooks, registeredAt }], message }
```

---

### Recommended workflow for AI sessions

1. When earlier decisions matter, call `recall_context({query: current_task_description})`. Verify recalled facts before relying on them.
2. When Engram announces a code map, check callers or impact before changing a function, type or export. Use `code_map({"op":"who_calls","query":"validateToken","path":"src/auth.ts"})` or `code_map({"op":"impact","query":"src/auth.ts"})`. Use `where` to locate definitions and `outline` to inspect a file or directory.
3. Save durable decisions and their reasons with `store_memory({content: decision, type: "semantic"})`. Use `add_knowledge` for named concepts.
4. At session end, save a handover only if it contains durable information needed later.

---

## Ollama (transparent proxy)

The Ollama adapter is a transparent HTTP proxy that sits between any Ollama client and the Ollama server. Point the client at port `11435` and run the Engram API for recall and storage. The proxy injects context on the three paths below. Other paths pass through.

### How it works

```
Client request  →  [Engram Proxy :11435]  →  [Ollama :11434]
                        ↓                              ↓
                   /api/recall               original response
                        ↓                              ↓
                   inject context       ←   store exchange as episodic memory
```

The proxy intercepts three endpoint paths:

| Path | Protocol |
|---|---|
| `/api/chat` | Ollama native |
| `/api/generate` | Ollama native |
| `/v1/chat/completions` | OpenAI-compatible |

1. Client sends chat request to `:11435`
2. Proxy extracts the user message
3. Calls Engram `/api/recall` (3s timeout — falls through gracefully if unavailable)
4. Appends context to an existing system message or creates one; native generate requests use the `system` field
5. Forwards modified request to `:11434`
6. Streams response back to client
7. Stores `User: …` and `Assistant: …` on separate lines as an episodic memory when both have text (up to 1000 assistant characters). Source is `ollama`, or `ollama-retry` for a delivered retry. Streamed replies exceeding the 1 MiB capture buffer are skipped.

**Tool-call retry:** With a nonempty `tools` array, the proxy buffers the reply. If the last message was from the user, `tool_choice` allows tools and the reply contains text without a tool call, it retries once with an added instruction. It uses the retry only on a 2xx response. Disable with `ENGRAM_TOOL_RETRY=false`.

### Setup

**1. Build the adapter**

```bash
pnpm turbo run build --filter=@engram-ai-memory/adapter-ollama
```

**2. Start the proxy** (`engram-ollama` is the package bin)

```bash
ENGRAM_API=http://localhost:4901 \
  node adapters/ollama/dist/proxy.js
```

**3. Point your Ollama client to port 11435**

```bash
# CLI
OLLAMA_HOST=http://localhost:11435 ollama run llama3 "Hello!"

# Open WebUI
OLLAMA_BASE_URL=http://localhost:11435

# Any OpenAI-compatible client
base_url = "http://localhost:11435/v1"
```

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `OLLAMA_PROXY_PORT` | `11435` | Port the proxy listens on. `0` asks the OS for a free port; the banner reports it |
| `ENGRAM_PROXY_HOST` | `127.0.0.1` | Bind address — see below |
| `ENGRAM_UPSTREAM` | falls back to `OLLAMA_TARGET` | Upstream URL, including an optional path prefix. HTTP/HTTPS use ports 80/443 when omitted |
| `OLLAMA_TARGET` | `http://localhost:11434` | Legacy upstream URL; HTTP with no explicit port uses 11434 |
| `ENGRAM_API` | `http://localhost:4901` | Engram REST API URL |
| `ENGRAM_API_KEY` | *(none)* | Sent as `X-API-Key` to the Engram REST API when set |
| `ENGRAM_MAX_TOKENS` | `1500` | Max context tokens to inject (1–32000) |
| `ENGRAM_MAX_BODY_BYTES` | `10485760` (10 MiB) | Ceiling on a buffered chat or generate request body. Other paths, such as model uploads, are passed through at any size. Over it, the proxy answers `413 Payload Too Large` and destroys the socket rather than draining a body it has already refused. Raise it for large multimodal requests |
| `ENGRAM_TOOL_RETRY` | `true` | Retry once when model misses a tool call (`false` to disable) |
| `ENGRAM_UPSTREAM_TIMEOUT_MS` | `300000` | Deadline for chat and generation requests in milliseconds (1–2147483647). For transfers such as model downloads and uploads, only idle time counts. |

### Binding

**The proxy binds `127.0.0.1` by default** — the same loopback default Ollama itself uses. It has no authentication of its own, so a wider bind hands any peer on the network an endpoint that drives your GPU. Reaching it from another machine requires opting in:

```bash
ENGRAM_PROXY_HOST=0.0.0.0 node adapters/ollama/dist/proxy.js
```

Requests require a local Host (loopback, configured listener name or receiving interface address, with the listener port if supplied). A browser Origin must match that HTTP authority. An untrusted Host or Origin returns `403 Forbidden`.

The startup banner states which mode is active, and warns when the bind is not loopback. A failure to bind (port in use, address not available) exits **non-zero** rather than leaving an idle process that a supervisor reads as healthy.

### Graceful degradation

If Engram is unavailable (not running, slow, or erroring), the proxy logs the failure and continues without recalled context. Recall times out after 3 seconds; the background store has a 5-second timeout.

---

## Asterisk

[Asterisk](https://github.com/ayvazyan10/asterisk) is a lightweight, open-source AI agent CLI built on Bun. It keeps each conversation for itself. Three integration paths give Asterisk long-term memory via Engram, shared with your other AI tools.

See the [engram.ayvazyan.pro Asterisk docs](https://engram.ayvazyan.pro/docs/asterisk) for full setup instructions with examples.

### Option A — MCP Server (recommended)

Asterisk has full MCP client support. Its settings live in a database, so add Engram in `asterisk web` under MCP servers, with these values. `/mcp add` works too, but has no field for `env`; Engram then uses `~/.engram/engram.db`:

```json
{
  "mcpServers": [
    {
      "name": "engram",
      "transport": "stdio",
      "command": "node",
      "args": ["/path/to/engram/packages/mcp/dist/server.js"],
      "env": {
        "ENGRAM_DB_PATH": "/path/to/engram.db",
        "ENGRAM_SOURCE": "asterisk"
      }
    }
  ]
}
```

Restart Asterisk. The 15 base Engram tools in this example appear as `engram__store_memory`, `engram__recall_context`, etc. The agent can store and recall memories as part of normal conversation. Asterisk 0.7.2 or newer also uses the server named `engram` to recall before a turn and to save after it by itself, so do not combine this option with the proxy of Option B: both would recall and save.

If Engram is already configured for Claude Code, use the same `server.js` path and database — both tools share the same brain.

### Option B — Ollama Proxy (zero config)

If Asterisk uses Ollama for its model, point it at the Engram Ollama proxy instead. Set the base URL with `asterisk configure` or `asterisk web`:

```json
{
  "provider": "openai-compatible",
  "openaiCompatible": {
    "baseUrl": "http://localhost:11435/v1",
    "model": "qwen3:14b"
  }
}
```

The proxy enriches supported chat and generate requests with recalled context and stores eligible exchanges as episodic memories. No MCP configuration or tool calls needed.

### Option C — REST API + Soul/Hooks

For maximum control, add memory recall/store instructions to Asterisk's soul system (`~/.asterisk/SOUL.md`) and use its lifecycle hooks (`/hooks`) to auto-store exchanges after each turn. This works regardless of provider (local model or Anthropic).

### Telegram bot

When Asterisk runs in daemon mode with the Telegram bot enabled, each bot session uses the same provider configuration. If you configured the Ollama proxy (Option B), bot conversations automatically gain memory. If you configured MCP (Option A), the agent has memory tools in bot sessions too.

---

## Custom integrations (REST)

Any application can integrate with Engram directly via HTTP.

### Minimal integration pattern

```python
import requests

ENGRAM = "http://localhost:4901"

def recall_context(query: str, max_tokens: int = 2000) -> str:
    try:
        r = requests.post(f"{ENGRAM}/api/recall",
            json={"query": query, "maxTokens": max_tokens},
            timeout=5)
        return r.json().get("context", "")
    except Exception:
        return ""

def store_memory(content: str, memory_type: str = "episodic"):
    try:
        requests.post(f"{ENGRAM}/api/memory",
            json={"content": content, "type": memory_type},
            timeout=5)
    except Exception:
        pass

# Usage
context = recall_context("user's preferred programming language")
system_prompt = f"{context}\n\n---\n" if context else ""

response = your_llm.chat(system_prompt + user_message)
store_memory(f"User: {user_message}\nAssistant: {response}")
```

### Node.js / TypeScript

```typescript
const BASE = 'http://localhost:4901/api';

async function recall(query: string): Promise<string> {
  const res = await fetch(`${BASE}/recall`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, maxTokens: 2000 }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return '';
  const data = await res.json();
  return data.context ?? '';
}
```

---

## CLI Integration

The `@engram-ai-memory/cli` package talks to the REST API over HTTP, so **the server has to be
running** for the store, recall, export and import commands below. These commands use the host and port
from `~/.engram/config.json`. Start one with
`engram start` first (after `engram setup` has installed it once).

```bash
npm i -g @engram-ai-memory/cli

# Store from a script
echo "Deploy completed at $(date)" | xargs -I{} engram store "{}" --type episodic --source deploy-script

# Recall in a shell script
CONTEXT=$(engram recall "deployment history" --raw)
echo "$CONTEXT" | your-llm-cli

# Export active memories visible to the server
engram export > /backups/engram-$(date +%Y%m%d).json

# Preview locally, then import
engram import --dry-run < /backups/engram-20260325.json
engram import < /backups/engram-20260325.json
```

Import can merge matching memories. New records get new IDs and creation times, and keep [the date their text is from](ARCHITECTURE.md#the-date-a-text-is-from). Import does not rebuild the graph or code index.

Point the CLI at a different server with `engram configure set host <host>` / `engram configure set port <port>`. Set `ENGRAM_API_KEY` for an authenticated server. `ENGRAM_HOME` overrides the default `~/.engram` state and config directory. For a server started by `engram start`, set the database path with `engram configure set dbPath <path>`; the CLI passes that configured path as `ENGRAM_DB_PATH`.

---

## Webhooks

Subscribe external systems (Slack, CI/CD, monitoring) to memory events.

### Subscribe

Replace the example URL with a receiver for Engram’s `{event, timestamp, data}` payload. For Slack notifications, format the message in your receiver.

```bash
curl -X POST http://localhost:4901/api/webhooks \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://example.com/engram-hook",
    "events": ["stored", "contradiction"],
    "description": "Receive Engram memory events"
  }'
```

### Events

| Event | When it fires |
|---|---|
| `stored` | New memory created |
| `forgotten` | Memory archived |
| `decayed` | A live sweep archived or consolidated memories |
| `consolidated` | Episodes merged into semantic |
| `contradiction` | Candidate confirmed by the connected model |
| `reflected` | A reflection insight was stored |

### Payload format

```json
{
  "event": "stored",
  "timestamp": "2026-03-25T...",
  "data": { "id": "...", "type": "semantic", "source": "rest-api", "importance": 0.8 }
}
```

When a `secret` is configured, the `X-Engram-Signature` header contains `sha256=<hmac>` for verification. Retryable failures get up to three attempts in total, with exponential backoff. HTTP 408, 429 and 5xx are retryable; other non-2xx responses stop immediately. After 10 consecutive failures, the webhook is auto-disabled.

The secret is write-only — reads report `hasSecret: true` rather than returning the value, so read access to the API cannot be turned into the ability to forge signed deliveries.

Target URLs are checked before the subscription is stored and refused when they resolve to loopback, link-local, RFC1918 or other non-global addresses (`ENGRAM_WEBHOOK_ALLOW_PRIVATE=true` opts out). At delivery the connection is pinned to the address that was validated, and **redirects are never followed** — a `302` counts as a failed delivery.

---

## Plugin Development

Plugins extend Engram with lifecycle hooks. They run in-process and have access to memory data at each lifecycle point.

### Plugin manifest

```typescript
import type { EngramPlugin } from '@engram-ai-memory/core';

const myPlugin: EngramPlugin = {
  id: 'my-org/analytics',
  name: 'Memory Analytics',
  version: '1.0.0',
  description: 'Tracks memory usage patterns',
  hooks: {
    onStore: async (ctx) => {
      console.log(`Stored: ${ctx.memory.id}`);
    },
    onRecall: async (ctx) => {
      console.log(`Recalled ${ctx.memoriesUsed} memories in ${ctx.latencyMs}ms`);
    },
    onForget: async (ctx) => {
      console.log(`Forgotten: ${ctx.memoryId}`);
    },
  },
};
```

### Available hooks

| Hook | Context | When |
|---|---|---|
| `onStore` | `{ memory, contradictions }` | After a memory is stored. `contradictions` is always 0, because possible conflicts wait for a check |
| `onRecall` | `{ query, memoriesUsed, latencyMs, context }` | After context assembly |
| `onForget` | `{ memoryId }` | After a memory is archived |
| `onDecay` | `{ scannedCount, archivedCount, decayedCount, consolidatedCount, durationMs }` | After a live decay sweep |
| `onStartup` | `{ entryCount, loadedFrom, initDurationMs }` | After brain initializes |
| `onShutdown` | `{ entryCount }` | Before brain shuts down |
| `onReflect` | `{ insights, types }` | After a reflection insight is stored |

### Registration

```typescript
import { NeuralBrain } from '@engram-ai-memory/core';

const brain = new NeuralBrain({ dbPath: '~/.engram/engram.db' });
brain.registerPlugin(myPlugin);
await brain.initialize();
```

Plugin errors are isolated — a failing plugin never breaks core operations.
