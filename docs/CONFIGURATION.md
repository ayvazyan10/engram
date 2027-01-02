# Configuration

Engram’s servers and hooks read environment variables. The CLI also has a configuration file. Defaults work for local development out of the box.

The CLI keeps `~/.engram/config.json` by default (see [CLI](#cli-packagescli)). `engram start` inherits the shell environment, then sets `PORT`, `HOST`, `ENGRAM_DB_PATH`, `ENGRAM_INDEX_PATH`, `ENGRAM_EMBEDDING_MODEL` and `ENGRAM_NAMESPACE_MODE` from that file. Configured namespace and sync settings also take precedence. Other variables, including `ENGRAM_API_KEY` and `ENGRAM_SYNC_ENCRYPTION_KEY`, pass through. Running `node apps/server/dist/index.js` directly uses the environment as written.

---

## API Server (`apps/server`)

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4901` | HTTP server port, 0–65535 (0 requests a free port) |
| `HOST` | `127.0.0.1` | Bind address. **Loopback only by default** — set `0.0.0.0` to accept connections from other machines, and read [Security](#security) before you do |
| `ENGRAM_DB_PATH` | `~/.engram/engram.db` | SQLite database file. Blank selects the default, `~` and `~/` expand, and relative environment paths resolve from the user’s home directory. |
| `ENGRAM_NAMESPACE_MODE` | `filter` with `ENGRAM_NAMESPACE`, otherwise `none` | `none` disables namespaces, `filter` enables optional scoping/overrides, `isolated` enforces one fixed namespace. `engram start` passes `none` for the CLI's `project` mode, so the server and dashboard see every project. A blank value counts as unset; any **other** unrecognised value aborts startup |
| `ENGRAM_NAMESPACE` | *(none)* | Namespace for `filter` or `isolated`. `isolated` requires a nonblank name. |
| `ENGRAM_DECAY_INTERVAL` | `3600000` | Decay sweep interval in whole milliseconds. Use 0 to disable or 1000–2147483647 to enable. Negative, fractional or nonnumeric input warns and uses the default. Other out-of-range integers abort startup. |
| `ENGRAM_DECAY_THRESHOLD` | `0.05` | Retention score below which memories are archived, from 0 to 1. Invalid values warn and use the default. |
| `ENGRAM_INDEX_PATH` | `{dbPath}.index` with an explicit DB path | Vector cache file. A directly launched REST server with both paths unset uses an in-memory index. |
| `ENGRAM_EMBEDDING_MODEL` | automatic | See [model selection](#embedder) for new and existing databases |
| `ENGRAM_HYBRID_SEARCH` | `false` | Opt in to vector + FTS5 BM25 retrieval fused by RRF with `1` or `true`; explicit `NeuralBrain` config `hybridSearch` overrides the environment |
| `ENGRAM_DEDUP_THRESHOLD` | [by model](#similarity-limits) | Minimum cosine similarity for merging a repeated memory of the same type and namespace on store. Only memories with the same [name and text](ARCHITECTURE.md#what-a-memory-says), apart from white space and a final full stop, are merged; a corrected or reworded text, or the same text under another name, is stored as its own memory. Accepts values greater than 0 and at most 1. |
| `ENGRAM_DATABASE` | *(unset)* | Legacy backend selector. Setting it to `postgresql` aborts startup by design — see [Database](#database) |

Security-related variables (`ENGRAM_API_KEY`, host and origin allowlists, rate limits, headers) have their own section: [Security](#security). Cloud-sync variables are in [Cloud Sync](#cloud-sync).

The Fastify log level is fixed at `warn`. `NODE_ENV` appears in the deployment configuration and does not select an Engram log level.

One database file is shared by default: `~/.engram/engram.db`. The CLI resolves relative `dbPath` values from the user’s home directory too. Programmatic `NeuralBrain` callers can pass a relative path from their working directory.

`ENGRAM_NAMESPACE_MODE` values:

- `project` (default for stdio MCP and CLI setup): inside a git repository, scopes to the main repository's absolute top-level path, so linked worktrees share one namespace. This comes from `git rev-parse --path-format=absolute --git-common-dir` with a trailing `/.git` removed; a bare common directory is used as-is. Older git versions fall back to `--show-toplevel`. It behaves like `filter`: reads return the project's own memories plus global (NULL namespace) memories. Outside a git repository it uses `filter` scoped to the resolved current working directory, except at a filesystem root (`/` or a Windows drive root) or exactly the user's home directory, where it uses `filter` without a namespace (global memories only). If no directory is supplied and the process cannot read its working directory, project detection falls back to global scope. SessionStart then skips project recall and can still show a version notice. An explicit `ENGRAM_NAMESPACE` wins. A fresh `engram setup` writes `project`; setup preserves an existing configured mode.
- `none`: reads are not scoped. A memory stored with an explicit namespace keeps it; one stored without a namespace goes to the shared pool (NULL).
- `filter`: the configured namespace scopes normal reads and writes, while per-memory overrides and `crossNamespace` remain available.
- `isolated`: `ENGRAM_NAMESPACE` is required; overrides and cross-namespace search are rejected.

`engram start` maps CLI `project` mode to `none`, so the REST server and dashboard see every project. A directly launched REST server accepts `none`, `filter` or `isolated`.

Memories created before namespace support have a NULL namespace. Clients in `project` or `filter` mode can read them. A `filter` or `project` client can read other projects only with `crossNamespace: true`. It can never forget, update, tag or resolve another project's memories; its own and global memories it can. `store_memory` with `global: true` stores a memory for all projects — use it for preferences, identity and working style — and is rejected in `isolated` mode.

**Namespaces are scoping, not security.** Anything that must stay secret belongs in a separate database file. To merge stray database files, export from one and import into the other. `engram export` reads through the running REST server, so start it on the stray file first, then restart it on the target:

```bash
engram export -f json > ~/.engram/engram-export.json
# Restart on the target database and verify dbPath before importing
engram stats --json
engram import --dry-run < ~/.engram/engram-export.json
engram import < ~/.engram/engram-export.json
```

`-f ndjson` is also available. The export holds every memory the server can read, in `filter` mode the global ones too. If memories are archived meanwhile, it starts over. `engram import` reads JSON/NDJSON backups from stdin. It assigns new IDs and creation times and stores the oldest memory first so the order survives. Each memory keeps [the date it is from](ARCHITECTURE.md#the-date-a-text-is-from), so a restored store still knows which text is newer. It reports new and merged records separately. A large import leaves a fifth of the server's rate limit to the hooks of running AI sessions and waits in between, so with the defaults it takes about a minute per 240 memories. The result line names the server that received them. For file imports use `engram import --from <format> <path>` with `markdown`, `chatgpt` or `claude`. `--dry-run` previews without writing.

Isolated mode also stores its vector cache in a namespace-specific file by appending a short namespace hash to `ENGRAM_INDEX_PATH`. This prevents one isolated process from loading another namespace's cached vectors.

### Example

```bash
PORT=4901 \
HOST=127.0.0.1 \
ENGRAM_DB_PATH=/data/engram.db \
ENGRAM_NAMESPACE_MODE=isolated \
ENGRAM_NAMESPACE=prod \
ENGRAM_DECAY_INTERVAL=1800000 \
ENGRAM_EMBEDDING_MODEL=Xenova/bge-small-en-v1.5 \
  node apps/server/dist/index.js
```

---

## MCP Server (`packages/mcp`)

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_DB_PATH` | `~/.engram/engram.db` | SQLite database file path. **Not** the current directory: under a desktop host the cwd belongs to the app, so a database there is one nobody chose and nobody can find. A blank value counts as unset, and the resolved path is written back into the environment |
| `ENGRAM_NAMESPACE` | *(none)* | Namespace for memory isolation; an explicit value wins over `project` detection |
| `ENGRAM_NAMESPACE_MODE` | `project` | `project`, `none`, `filter` or `isolated` (see [Namespace behavior](#api-server-appsserver)) |
| `ENGRAM_SOURCE` | MCP client name (stdio), otherwise `mcp-client` | Default source for tool writes. A tool can supply its own source. |
| `ENGRAM_EMBEDDING_MODEL` | automatic | Match the API server’s [model](#embedder) when sharing a database |
| `ENGRAM_ADMIN_TOOLS` | *(unset)* | Set to exactly `1` to expose 11 admin tools in addition to the 15 base tools, including `re_embed`, `index_status` and `decay_policy`. |
| `ENGRAM_CODEMAP` | `1` via setup, otherwise unset | Only `1` enables `code_map`, `store_memory.code_refs` and eligible project offers. `engram setup --no-code-map` sets `0`; otherwise a value already in the client's entry wins. See [Code map](#code-map). |
| `ENGRAM_GLOBAL_RULES` | *(unset)* | Set to `0` to skip the startup refresh of the configured client’s global memory rules. |
| `ENGRAM_SYNC_URL`, `ENGRAM_SYNC_MODE`, `ENGRAM_SYNC_INTERVAL`, `ENGRAM_SYNC_ENCRYPTION_KEY` | *(see [Cloud Sync](#cloud-sync))* | Both MCP and REST validate the sync mode and interval on startup. |
| `ENGRAM_DECAY_INTERVAL`, `ENGRAM_DECAY_THRESHOLD`, `ENGRAM_INDEX_PATH`, `ENGRAM_HYBRID_SEARCH`, `ENGRAM_DEDUP_THRESHOLD` | *(see [API Server](#api-server-appsserver))* | Same meaning as for the REST server. The index file defaults to `{dbPath}.index`. |
| `ENGRAM_CWD` | current directory | Set by the plugin’s hooks: the project folder for `engram-store-session` and `engram-store-memory-file`, which run from your home folder. |
| `ENGRAM_SESSION_ENDED_AT` | current time | Set by the plugin’s and the standalone hook: time of the session’s last answer, for `engram-store-session`. |

The standalone MCP server uses stdio. Point it at the REST server’s `ENGRAM_DB_PATH` to share memories. The REST server also serves Streamable HTTP at `POST /mcp` with its own brain and namespace settings. Both transports have 15 base tools, 26 with admin tools, or 16 and 27 respectively with `ENGRAM_CODEMAP=1`. With that flag, eligible stdio projects also see `code_map_setup` until the indexing offer is successfully answered.

Put this entry in `~/.claude.json` for user scope. `~/.claude/settings.json` holds hooks. Replace the path with your local build. To enable the code map, add `"ENGRAM_CODEMAP": "1"` to `env`.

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

---

## CLI (`packages/cli`)

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_HOME` | `~/.engram` | Root of the CLI's own state directory |
| `ENGRAM_API_KEY` | *(unset)* | Sent with CLI and hook requests to a keyed REST server. |
| `ENGRAM_RECALL_MIN_SIM` | [by model](#similarity-limits) | Minimum similarity for the Claude Code prompt hook, from 0 to 1. Invalid values skip recall. |
| `ENGRAM_RECALL_MAX_GAP` | [by model](#similarity-limits) | Maximum gap from the best qualifying match, from 0 to 1. Invalid values skip recall. |
| `ENGRAM_RECALL_SKIP_TAGS` | *(unset)* | Comma-separated tags. The Claude Code prompt hook leaves out memories with any of them, for a client that already keeps them in its own prompt. |
| `ENGRAM_API` | Configured server URL | Overrides the REST base URL for the SessionStart check, prompt recall, code hints, memory mirroring and session capture. |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's own setting for its config folder. When it is set, setup, update and doctor use its `settings.json`, `.claude.json` and `CLAUDE.md`, the hooks also mirror the memory files in it, and `engram nightly enable` keeps it in the schedule. |
| `CODEX_HOME` | `~/.codex` | Directory for the managed Codex `AGENTS.md` rules. CLI setup writes the MCP entry to `~/.codex/config.toml`. `engram nightly enable` keeps it in the schedule. |

The CLI reads `dbPath` and `indexPath` from `${ENGRAM_HOME}/config.json` and exports them to the server it starts. Its one-shot cloud commands also use the configured database directly. `engram map` prefers a nonempty `ENGRAM_DB_PATH` over `dbPath` and uses `ENGRAM_NAMESPACE` or the Git project independently of the CLI’s `namespace` setting.

`engram setup` and `engram update` manage a marked block in supported clients' global instruction files by default. Pass `--no-global-rules` to skip the CLI write. MCP startup also refreshes the rules for its configured `ENGRAM_SOURCE`. Set `ENGRAM_GLOBAL_RULES=0` to disable rule writes by both the CLI and MCP server. Setup records this setting when given the flag. See [client paths and setup options](INTEGRATIONS.md#setup).

After rebuilding, `engram update` restarts a running server unless you pass `--no-restart`. On Linux it checks the server’s cgroup and verifies that the systemd service’s `MainPID` is the server or the `engram start --foreground` that started it. A match uses `systemctl --user restart <unit>` for a user service or `systemctl restart <unit>` for a system service. Engram waits for `/api/health`. If the restart fails, it reports the command to retry and leaves the service in control. Without a verified match it uses the usual stop and start sequence. The new server gets the environment of the shell that runs the update. If the running server needs an `ENGRAM_API_KEY` that this shell does not have, the update leaves it running and says so. Linux shows what the server was started with, so there this also works after a change of the port, the same goes for `ENGRAM_SYNC_ENCRYPTION_KEY`, and the update names every other `ENGRAM_*` setting the new server no longer has. On macOS and Windows the update has to ask the server, and leaves one running that does not answer. On every system it leaves a server running that syncs while neither `config.json` nor `ENGRAM_SYNC_URL` names the address, even if you turned sync off on purpose. With automatic cloud sync the update waits up to five seconds for the first sync, also of a restarted systemd service, and reports an error as an incomplete step. `engram status` and `engram doctor` show a sync that does not work as well.

Local setup for Claude Code installs [five scripts across four events](INTEGRATIONS.md#auto-store-conversations-optional). SessionStart reads SQLite directly and checks the API with a one-second connection timeout. If it cannot connect, or the server refuses the API key, it asks Claude to tell you once that automatic recall hints are off. Memory tools still work. The other four scripts use `jq` 1.6 or newer and `curl`. Prompt recall, mirroring and code hints require the running REST API. UserPromptSubmit injects up to three distinct memories that meet both thresholds. PostToolUse mirrors project memory Markdown edits and runs a second script for Grep and eligible Bash searches. SessionEnd keeps up to 6000 characters of assistant text per session, including on `/clear`, and skips `resume`. Only a failed connection (curl exit 7) or a used-up rate limit (`429`) at the installation’s default API triggers a direct local write, because then the server saved nothing. A timeout or a different `ENGRAM_API` skips the fallback. Setup with `--npx` installs no hooks. The plugin provides three hooks.

The prompt hook sends eligible prompts to the configured API. For code hints the scripts can also send prompt text, search patterns or matching shell commands to `POST /api/code/hint`. The local code map logs usage, including the query or path for `code_map` calls. The code index, links and usage logs stay local even when the memories themselves sync.

**`${ENGRAM_HOME}` layout**

| Path | Contents |
|---|---|
| `config.json` | The CLI's configuration, mode `0600`. Keys: `dbPath`, `port`, `host`, `namespace`, `namespaceMode`, `embeddingModel`, `indexPath`, `repoPath`, `syncUrl`, `syncInterval`, `syncMode`, `deviceName` (shown by `engram cloud status` and `engram cloud devices`, default the hostname) and `nightlyAgent`, which setup and `engram nightly` write and `engram configure set` refuses |
| `engram.db` | Default database (`dbPath`), with `engram.db.index` beside it. After a [change of the search model](#move-existing-memories-to-another-model) also one `engram.db.vectors-<model>` file per model |
| `codemap.db` | [Code map](#code-map), beside the database |
| `version-notice.json` | Newest released version, beside the database. The MCP server and SessionStart read it from GitHub at most once a day, or again at the next start when that failed |
| `hooks/` | Claude Code hook scripts installed by local setup |
| `server.pid` | PID of the server started by `engram start`, also with `--foreground` |
| `logs/server.log` | Detached server output |
| `logs/nightly.log` | Results of [nightly upkeep](#nightly-upkeep) |
| `logs/recall.log` | Local prompt hook metadata may include the project path, session ID, time, word count, shortened prompt hash, candidate ID prefixes, scores and injected matches. The log omits prompt text. Above 5 MiB the hook keeps the last 5,000 lines. |
| `build.json` | `{ rev, builtAt }` — the git revision a build last **completed** for. `engram update` and `engram doctor` compare it against `HEAD` of the checkout, so `doctor` can report a stale build and `update` can rebuild it |
| `repo/` | The clone `engram setup` creates (`repoPath`). `engram setup --npx` skips the clone and build |

Read and change configuration with `engram configure show`, `engram configure set <key> <value>` and `engram configure path`. Data commands (`store`, `search`, `recall`, `stats`, …) talk to the running server over HTTP at `http://<host>:<port>` from that same file.

`embeddingModel` defaults to `''` (empty string), meaning automatic model selection.

### Example

Choose an existing writable directory. Changing `dbPath` leaves the old database where it is. If the new file does not exist, Engram starts with an empty database. To keep your memories, close all clients and stop the server, then copy the database to the new path before starting Engram again.

```bash
engram stop  # if the server is running
engram configure set dbPath /data/engram.db
engram configure set indexPath /data/engram.db.index
engram update  # refresh the local Claude Code entry and installed hooks
engram start
engram stats --json
```

Check `dbPath` in the stats output. For each other client configured by setup, run `engram setup --source <client>` (for example, `engram setup --source cursor`). If you used `--npx`, repeat setup with that flag, including for Claude Code. Restart the clients. The Claude Code plugin reads `ENGRAM_DB_PATH` where you start Claude Code. Set it to `/data/engram.db` for this example. Without it the plugin uses `~/.engram/engram.db`.

---

## Code map

Engram indexes modules, files, symbols, imports and calls in `codemap.db` beside the memory database. It uses tree-sitter for JavaScript and TypeScript (including JSX and TSX), Python and Bash. It also indexes Markdown headings.

Rendering `<Panel />` counts as a call of `Panel`. JS/TS imports resolve by relative path and by `compilerOptions.paths` and `compilerOptions.baseUrl` of the nearest `tsconfig.json` or `jsconfig.json` (`extends` is not followed). A name imported from a package outside the repository never matches a project symbol. For Python, that is an absolute import whose module exists under no folder of the repository. The structural index stays separate from memory search, recall, the knowledge graph and sync.

`engram setup` sets `ENGRAM_CODEMAP=1` in new MCP entries and preserves any existing value. `engram setup --no-code-map` explicitly sets `0`. Updates and refreshes leave the setting untouched, including when absent.

To re-enable an explicitly disabled entry, set `ENGRAM_CODEMAP` to `1` and restart the client. `--no-code-map` affects only the MCP entries setup writes. The index, REST routes and Claude scripts remain available.

Setup itself does no indexing and installs no Git hook. With `ENGRAM_CODEMAP=1` in a local stdio installation, the agent asks once before its first code search, naming the checkout it would index. The offer requires an automatically scoped Git checkout with at least 20 tracked files in supported languages, no map or prior refusal, and the compiled CLI next to the MCP server. Setting `ENGRAM_NAMESPACE` explicitly suppresses the offer. Subagents and headless runs skip the question. The agent passes your answer to `code_map_setup`. A yes indexes the project, attempts to install a post-commit hook and makes `code_map` usable in the same session. A no is remembered by namespace in `codemap.db`.

```bash
engram map on [path]               # index, clear a previous no and try to install the hook
engram map off [path]              # record a refusal and try to remove the hook block, keeping the index
engram map index [path]            # index the repo at path (default: cwd), incrementally
engram map index --files a.ts b.ts # re-index only these files; deleted ones are removed
engram map hook install [path]     # refresh the entire checkout incrementally after commits
engram map hook uninstall [path]   # remove that hook block, keeping the rest of the hook
engram map stats [path]            # code_map usage for the repo
```

`engram map off` remembers a refusal and tries to remove the hook. It suppresses offers, automatic session refresh and hints. The retained index can still be queried. Run `engram map on` to clear the refusal.

The index uses the MCP `project` namespace (git repository root or explicit `ENGRAM_NAMESPACE`) and the database directory from `ENGRAM_DB_PATH` or `dbPath`. Linked worktrees of a non-bare repository share the main checkout's map. Running `map index`, `map on` or `map off` from a linked worktree acts on that main checkout.

After a commit the hook starts a background incremental scan of the entire main checkout, including tracked and non-ignored untracked files. It records the absolute paths of Node, the CLI, the memory database and the checkout, plus `ENGRAM_NAMESPACE` if set at install time. It disconnects all three standard streams and never waits for the scan.

The hook skips commits while Git is rebasing or cherry-picking a series. The next ordinary commit or enabled MCP session refreshes the map. Run `engram map index` for an immediate refresh. Run `engram map hook install` again to update an older hook or if the recorded paths change.

Engram edits only hooks inside the repository's git common directory. An existing `post-commit` must be a regular file with a sh, bash, dash or zsh shebang, optionally through `/usr/bin/env`. Engram appends its marked block and adds execute bits. An earlier exit in the script can prevent the block from running. Shared directories, symlinks to hook files and incompatible scripts stay untouched. In those cases `map hook install` reports an error and `map on` still indexes and explains why it skipped installation.

With `ENGRAM_CODEMAP=1` and a local CLI beside the MCP server, the stdio server starts a detached refresh of the indexed checkout unless you declined the map. This also works without a hook. The session can use the last committed index while the refresh runs.

Each project stores a fingerprint of the index format, resolved aliases, workspace package names and canonical checkout path. A missing or changed fingerprint forces a complete scan and reparse, even with `--files`. Otherwise the indexer reuses unchanged files. The fingerprint and graph commit together.

With `ENGRAM_CODEMAP=1` the MCP server adds the `code_map` tool (`op`: `where`, `who_calls`, `impact`, `outline`). Only memories visible in the active namespace mode participate in ranking, limits and the remaining count. `store_memory` accepts `code_refs: [{ path, symbol? }]` (repo-relative, up to 20) to make that link. Check `codeRefsError` before retrying. Linking can fail after the memory is saved. `forget` removes the links of archived memories. See [MCP arguments and examples](API.md#mcp-code-map).

When Engram announces a code map, check callers or impact before changing a function, type or export. For example, use `code_map({"op":"who_calls","query":"validateToken","path":"src/auth.ts"})` or `code_map({"op":"impact","query":"src/auth.ts"})`.

In an indexed project, MCP instructions announce the map and its size when `ENGRAM_CODEMAP=1`. A remembered no suppresses both the announcement and code hints until `engram map on`. Claude Code hooks use the configured server’s `POST /api/code/hint` to add up to three places from the prompt and recalled memories, even when no memory passes the gate. After Grep or a shell search, they show up to two distinctive names with callers and a linked memory, with repeated names suppressed when a session ID is available. `engram map stats` counts hints separately from tool calls.

Engram also infers links from memory text without an LLM. `engram map index` refreshes inferred links for project memories, memories under the repository folder name and global memories. `store_memory` can infer links when `code_refs` is omitted.

- Project memories can name an indexed file by relative or absolute path, or prefix it with the repository folder name. Bare filenames work only for indexed root `.md`, `.sh` or `.bash` files. Global memories require a path with at least two segments.
- A project memory can cite a symbol defined in a file with `path:symbol` or `path#symbol`. A line reference such as `src/auth.ts:42` can link to the enclosing symbol.
- A standalone code name in backticks or followed by `(` must be unique outside tests, at least six characters long and non-generic. Engram ignores plain lowercase words in backticks.

For symbol queries, matching symbol references rank ahead of file-level matches. Within each group, explicit references precede inferred ones, then newer memories come first. An explicit reference replaces an inferred one for the same target. Each memory reports `inferred`. By default `code_map` returns three previews of up to 160 characters. `memory_limit` accepts 0–10, with 0 skipping memory lookup. `moreMemories` counts additional matches. Previews keep the description from the legacy two-line `[slug] description` / `(file memory, last edited …)` header. Current Markdown mirrors can show raw YAML.

Nodes omit `id` and `lang` and include `stale` only when true. Directory outlines give each file a `symbols` count. A `where` miss returns up to five `suggestions` of near names.

---

## Ollama Proxy (`adapters/ollama`)

| Variable | Default | Description |
|---|---|---|
| `OLLAMA_PROXY_PORT` | `11435` | Proxy listen port, 0–65535. `0` asks the OS for a free port and the startup banner reports it |
| `ENGRAM_PROXY_HOST` | `127.0.0.1` | Bind address. **Loopback only by default** — the proxy has no authentication, so a wider bind hands any peer on the network an open endpoint that drives your GPU. Set `0.0.0.0` to opt in; the banner says which mode is active |
| `ENGRAM_UPSTREAM` | `OLLAMA_TARGET`, then `http://localhost:11434` | Preferred upstream URL. Without an explicit port, HTTP uses 80 and HTTPS uses 443. |
| `OLLAMA_TARGET` | `http://localhost:11434` | Legacy upstream URL. With this setting an omitted HTTP port defaults to 11434. |
| `ENGRAM_API` | `http://localhost:4901` | Engram REST API base URL |
| `ENGRAM_API_KEY` | *(none)* | Sent as `X-API-Key` to the Engram REST API when set |
| `ENGRAM_MAX_TOKENS` | `1500` | Max tokens to inject per request, 1–32000. Invalid input warns and uses the default. |
| `ENGRAM_MAX_BODY_BYTES` | `10485760` (10 MiB) | Positive integer ceiling on a buffered chat or generate request body. Other paths, such as model uploads, are passed through at any size. Over the limit the proxy answers `413 Payload Too Large` and destroys the socket rather than draining a body it has already refused |
| `ENGRAM_TOOL_RETRY` | `true` | Retry a missed tool call on an eligible buffered chat request. Only the exact string `false` disables it. A failed retry preserves the first reply. |
| `ENGRAM_UPSTREAM_TIMEOUT_MS` | `300000` | Deadline for chat and generate requests in whole milliseconds, 1–2147483647. For other transfers, such as model downloads, only idle time counts. Invalid input warns and uses the default. |

A failure to bind exits **non-zero**. An idle process that later exits 0 reads as success to a supervisor and hides the failure. The proxy returns `403` for an untrusted Host or Origin.

### Example

```bash
OLLAMA_PROXY_PORT=11435 \
ENGRAM_PROXY_HOST=127.0.0.1 \
OLLAMA_TARGET=http://localhost:11434 \
ENGRAM_API=http://localhost:4901 \
ENGRAM_MAX_TOKENS=2000 \
ENGRAM_MAX_BODY_BYTES=10485760 \
  node adapters/ollama/dist/proxy.js
```

---

## Security

Engram's defaults are local-first: the API server binds `127.0.0.1`, authentication is off, and nothing is published beyond the machine. Everything below is what you change when that stops being true. `docker-compose.yml` publishes API, dashboard and Postgres on loopback only for the same reason.

### Authentication

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_API_KEY` | *(unset — open)* | Shared secret. When set, every `/api/*` route plus `/mcp`, `/docs/json` and `/docs/yaml` requires `X-API-Key: <key>` or `Authorization: Bearer <key>`, and the Socket.io handshake requires the same value as `auth.token`. `GET /api/health` stays open for container probes |

**Set-but-empty aborts startup.** `ENGRAM_API_KEY=""` — exactly what a host templating an untouched optional field produces — used to disable authentication while every config file still said a key was configured. Unset the variable to run open; give it a real value to run closed. Whitespace-only counts as empty.

The dashboard's static bundle and the SPA fallback are served without the key: a browser cannot attach a header to a top-level navigation, so gating them would make the page that lets a user enter the key unreachable. MCP clients can also read and write through `/mcp`. With a key set, the dashboard asks for it in the UI and holds it in the browser session — it is never built into the bundle.

### Host allowlist

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_ALLOWED_HOSTS` | *(empty)* | Comma-separated hostnames allowed in the `Host` header on `/api/*`, `/mcp` and the Socket.io handshake. `*` disables the check |

This is the DNS-rebinding defense. Without any configuration:

- **Any IP literal passes**, v4 or v6 — a rebind needs a *name* whose answer can change, so LAN access by address keeps working.
- **`localhost` and `*.localhost` pass** (RFC 6761), covering the local-first default and container healthchecks.
- **Every other hostname is refused with `403`.** A deployment reached by name — behind a reverse proxy, or as `api` on a Docker network — must list it here.

Ports are stripped before matching and comparison is case-insensitive, so list bare hostnames (`engram.example.com`, not `engram.example.com:4901`). The dashboard shell and Swagger UI remain reachable under other hostnames.

### Browser origins

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_ALLOWED_ORIGINS` | `http://localhost:{PORT}`, `http://127.0.0.1:{PORT}`, `http://localhost:4902`, `http://127.0.0.1:4902`, `http://localhost:5173`, `http://127.0.0.1:5173` | Comma-separated browser origins allowed for CORS **and** for the WebSocket handshake |

The dashboard's own address is always allowed: an Origin whose host and port equal the request's `Host` passes, once that `Host` has passed the check above. So a phone or another computer needs no entry here, and neither does a reverse proxy that forwards the original `Host`. A proxy that rewrites `Host` needs its public origin listed, and so does every address other than the defaults when `ENGRAM_ALLOWED_HOSTS=*`.

Matching against the list is exact and case-sensitive; there is no wildcard. Requests with **no** `Origin` header — CLI, MCP, curl — are allowed, because non-browser clients send none. A disallowed origin is refused during the Socket.io handshake, before any transport exists, not merely denied response headers. The HTTP server also returns `403` for a disallowed Origin on `/mcp` or a non-GET `/api/*` request.

### Rate limiting

Fixed windows keyed by client address, on `/api/*` and `/mcp`. Static assets and the SPA fallback are exempt. A request is charged against every tier it matches, so a heavy call also spends global budget.

| Variable | Default | Tier |
|---|---|---|
| `ENGRAM_RATE_LIMIT_WINDOW_MS` | `60000` | Window length, shared by all three tiers |
| `ENGRAM_RATE_LIMIT_MAX` | `1000` | `global` — every `/api/*` and `/mcp` request |
| `ENGRAM_RATE_LIMIT_HEAVY_MAX` | `300` | `heavy` — anything that embeds text or runs a search |
| `ENGRAM_RATE_LIMIT_WHOLE_STORE_MAX` | `30` | `whole-store` — the full-store passes |
| `ENGRAM_RATE_LIMIT_DISABLED` | `false` | Set to exactly `true` to turn the limiter off |

`heavy` covers `POST /api/memory`, `/api/memory/batch`, `/api/memory/bulk/tag`, `/api/memory/bulk/archive`, `/api/contradictions/bulk/resolve`, `/api/memory/:id/redact`, `/api/recall/explain`, `POST /api/search`, `POST /api/recall` and `GET /api/recall/stream`. `GET /api/memory` is a plain list and stays global-only.

`whole-store` covers `POST /api/consolidate`, `/api/decay`, `/api/embeddings/backfill`, `/api/embeddings/re-embed`, `/api/index/rebuild`, `/api/index/save`, `/api/map/rebuild` and `/api/sync/trigger`, plus `GET`/`HEAD` under `/api/review/`. Maintenance operations use process-wide guards. For example, a second index rebuild returns `409` while the first is running.

Setting a tier's limit to `0` disables that tier. A non-numeric value falls back to the default.

Answers carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` for the tier with the least left. Exceeding a tier returns `429` with these headers for that tier, plus `Retry-After`.

### Response headers

Every response — route handlers, the static bundle and the SPA fallback alike — carries `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and `Cross-Origin-Opener-Policy: same-origin`. A header already set by a route or a proxy is never overwritten.

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_CSP` | *(the built-in policy)* | Replaces the whole `Content-Security-Policy` value. `off` sends no CSP header at all; blank or unset uses the default |
| `ENGRAM_HSTS_MAX_AGE` | *(none)* | Seconds for `Strict-Transport-Security: max-age=<n>; includeSubDomains`. Off by default — the server speaks HTTP, and a wrong value is sticky in the browser for its whole max-age |

The server currently sends this default policy:

```
default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none';
script-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net;
img-src 'self' data: blob:; media-src 'self' data: blob:; worker-src 'self' blob:;
connect-src 'self' https://cdn.jsdelivr.net ws://localhost:* ws://127.0.0.1:* wss://localhost:* wss://127.0.0.1:*
```

The dashboard serves its fonts locally. The default policy still permits blob scripts and the listed font/CDN origins from the previous dashboard; those allowances are not required by the dashboard. Override the full policy with `ENGRAM_CSP` to customize it.

### Known limitation — realtime and namespaces

Every Socket.io broadcast reaches every connected socket. In `filter` mode a memory stored into another namespace is still broadcast to all of them, and `recall:chunk` streams one caller's results to every listener. Under the single-shared-key model this is not a privilege boundary being crossed — every socket is the same principal as every HTTP caller — but **multi-tenant deployments must not treat the `/neural` namespace as a tenant boundary.**

---

## Cloud Sync

Full setup, conflict resolution and encryption details are in [CLOUD-SYNC.md](CLOUD-SYNC.md). The variables:

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_SYNC_URL` | *(unset — sync off)* | PostgreSQL connection string using `postgres://` or `postgresql://`. Direct connections add `sslmode=require` when absent unless the development override is set |
| `ENGRAM_SYNC_MODE` | `auto` | `auto` (interval + debounce on write), `manual` (explicit only), `off` (scheduler stopped, explicit sync available) |
| `ENGRAM_SYNC_INTERVAL` | `30000` | Background sync interval in milliseconds, `auto` mode only |
| `ENGRAM_SYNC_ENCRYPTION_KEY` | *(unset — plaintext)* | Passphrase for end-to-end encryption of synced rows. Passed byte-for-byte and **never trimmed**: trimming would derive a different key and orphan every row already encrypted |
| `ENGRAM_SYNC_ALLOW_UNENCRYPTED` | `false` | Set to exactly `true` to permit a non-TLS Postgres connection. Local development only. The CLI sets this for you when the configured URL explicitly sets `sslmode=disable` |

Both servers reject unknown sync modes and intervals outside 1–2147483647 whole milliseconds. The REST server rejects an empty or whitespace-only `ENGRAM_SYNC_ENCRYPTION_KEY`. Stdio MCP treats an empty string as unset and rejects whitespace-only keys. Direct connections supply the TLS default. `engram cloud connect` requires an explicit `sslmode=require` by default, and duplicate `sslmode` parameters are rejected.

A wrong passphrase is caught at sync time, not startup, and surfaces as `WRONG_PASSPHRASE`.

---

## Database

### SQLite

SQLite is the primary database in every deployment. The default file is created automatically on first run.

```bash
ENGRAM_DB_PATH=~/.engram/engram.db
```

**Pragmas applied automatically:**

```sql
PRAGMA journal_mode = WAL;      -- concurrent reads during writes
PRAGMA synchronous = NORMAL;    -- safe + fast
PRAGMA cache_size = 10000;      -- 10k page cache (~40MB)
PRAGMA busy_timeout = 5000;    -- wait up to 5 seconds for a lock
PRAGMA foreign_keys = ON;       -- enforce FK constraints
```

WAL mode is critical for performance — it allows reads to proceed concurrently with a write, enabling high-throughput batch inserts.

### PostgreSQL

PostgreSQL is not supported as a primary storage backend. Engram uses SQLite
for all local operations. `ENGRAM_DATABASE=postgresql` fails fast rather than
degrading quietly.

For multi-device synchronization, Engram can replicate data through a shared
PostgreSQL instance. See [Cloud Sync](CLOUD-SYNC.md) for setup instructions.

---

## Embedder

Embedding inference runs locally via ONNX Runtime on the CPU. Uncached weights download on first use (about 235 MB for the new-database default).

| Setting | Value | Notes |
|---|---|---|
| New database model | `hotchpotch/bekko-embedding-v1-a25m` | 384-dim, multilingual |
| Runtime | ONNX Runtime, with a bundled `@huggingface/tokenizers` for the default model and a bundled `@xenova/transformers` for all others | Runs in Node.js, no GPU required |
| Cache dir | `~/.engram/models` | Reused after the first download, kept by updates. A checkout also reads models that 0.20.0 and earlier downloaded inside the `@xenova/transformers` package |
| Precision | The default model as published, other models quantized, vectors stored as FP16 | FP16 halves the vector bytes compared with FP32 |

The default model reads at most 1024 tokens of a memory, roughly the first 4000 characters of English text. The earlier default reads 512. Text after that is stored and shown, but search by meaning cannot find it. The vector also stands for the text as a whole, so a single detail in a long memory is hard to find even near its beginning. Several short memories are found more reliably than one long one.

### `ENGRAM_EMBEDDING_MODEL`

Set this variable for directly launched MCP, REST and one-shot CLI sync. For `engram start`, set the CLI’s `embeddingModel`. An explicit model takes effect at startup and finds only memories embedded with it. To change the model of existing memories, leave the setting empty and use [`engram model switch`](#move-existing-memories-to-another-model). With automatic selection, new databases use the model above. Existing stores keep theirs, also after an update. They prefer the most common labelled model among live embeddings, or `Xenova/all-MiniLM-L6-v2` for a store with only unlabelled vectors. In `isolated` mode only the project’s own memories count; a project without any follows the rest of the store. Unlabelled and other-model vectors stay out of vector search until repaired.

### Supported models

| Model | Dimensions | Approximate size | Notes |
|---|---|---|---|
| `hotchpotch/bekko-embedding-v1-a25m` | 384 | ~235 MB | **Default** — multilingual |
| `Xenova/paraphrase-multilingual-MiniLM-L12-v2` | 384 | ~135 MB | Default until 0.22 — multilingual |
| `Xenova/all-MiniLM-L6-v2` | 384 | — | Legacy database fallback |
| `Xenova/all-MiniLM-L12-v2` | 384 | — | Known 384-dimensional model |
| `Xenova/bge-small-en-v1.5` | 384 | 33 MB | BGE small |
| `Xenova/bge-base-en-v1.5` | 768 | 110 MB | BGE base, higher quality than BGE small |
| `Xenova/gte-small` | 384 | 33 MB | GTE small |
| `Xenova/gte-base` | 768 | 110 MB | GTE base, higher quality than GTE small |

For an unlisted model, the brain measures the width of a probe embedding before initializing the index.

### Move existing memories to another model

An update never changes the model of existing memories. One command does, and the same command goes back:

```bash
engram model                 # Which model is in use, and what can be restored
engram model switch          # Move to the default model of this version
engram model switch <model>  # Move to a named model, or back to the previous one
```

Without an installed CLI, put `npx -y @engram-ai-memory/cli@latest` in place of `engram`.

- **Search keeps working.** The new vectors are calculated into a file beside the database, while everything goes on searching with the old ones. All memories, archived ones included, change together at the end, in one step.
- **The computer stays usable.** The command uses one processor core at the lowest priority. A few thousand memories can take half an hour or more, and it shows how long is left.
- **You can stop at any time**, also by switching the computer off. Run the command again and it goes on where it was. Memories stored or edited meanwhile are included.
- **Going back takes seconds.** The old vectors are saved before the change. Only memories stored or edited since are calculated again. To give up this way back and free the space, delete the `engram.db.vectors-…` files.

Running servers and AI apps follow with their next request. The command does not change anything, and says what to do, while one of these would stop finding your memories:

- An AI client, a running program or the terminal fixes a model with `ENGRAM_EMBEDDING_MODEL`. The command looks into the user settings of Claude Code, Claude Desktop, Cursor, Windsurf, Codex and OpenCode. It does not know a project's `.mcp.json` or a service that is not running: remove the variable there yourself.
- The local installation, a global `engram-mcp` or a running program belongs to an older Engram that does not know the new model. Update it as the command says.
- A running program was started before Engram was updated. Restart it.

The last two do not matter for the `Xenova/…` models, which every version knows.

With many open AI sessions, the command tells for each app how many there are, since when and in which folders. You need not end them at once. The calculation runs meanwhile and is kept, search goes on with the old model, and the last step takes seconds once the old sessions have ended. Ending only the listed programs loses no saved memory. Programs whose files do not show an Engram are listed, but do not stop the change.

It empties `embeddingModel` in `config.json`, so that Engram follows the model of your memories. Windows does not tell which programs use the database: restart your AI apps there after an update, before you run the command.

With cloud sync, all computers change one after the other. See [the steps](CLOUD-SYNC.md#5-embedding-model-compatibility).

### Repair single vectors

Memories whose vectors have a missing or another model label or an incompatible dimension are left out of search. `engram model switch <the model in use>` repairs them, and so does the API:

```bash
# Check status
curl http://localhost:4901/api/embeddings/status

# Re-embed stale memories
curl -X POST http://localhost:4901/api/embeddings/re-embed \
  -H 'Content-Type: application/json' \
  -d '{ "onlyStale": true, "batchSize": 32 }'
```

### Similarity limits

How alike two texts score depends on the model: between a question and a memory the default one gives lower scores than the others. The defaults below follow the model that is active. A value you set yourself is used as it is, whatever the model.

| Used for | `bekko-embedding-v1-a25m` | All other models | Set it with |
|---|---|---|---|
| Search | 0.36 | 0.45 | `threshold`, `--threshold` |
| Recall | 0.25 | 0.3 | `threshold` in core |
| Link to a neighbour, links on the map | 0.45 | 0.5 | — |
| Merge a repeated memory | 0.9 | 0.97 | `ENGRAM_DEDUP_THRESHOLD` |
| Near-duplicates in Review | 0.88 | 0.95 | — |
| Consolidation | 0.54 | 0.6 | `consolidation.similarityThreshold` |
| Contradiction candidates | 0.55 | 0.65 | `similarityThreshold` |
| Match a procedure by its trigger | 0.3 | 0.3 | argument of `getByTrigger` in core |
| Prompt hook: lowest score shown | 0.5 | 0.55 | `ENGRAM_RECALL_MIN_SIM` |
| Prompt hook: distance from the best one | 0.05 | 0.05 | `ENGRAM_RECALL_MAX_GAP` |
| Prompt hook: lowest score in its log | 0.35 | 0.35 | — |

The prompt hook gets its limits from the server with each search. An installed hook from an earlier version keeps 0.55 until you run `engram update`, so with the default model it shows fewer memories.

### Pre-downloading the model

The first save or search on a new computer downloads the model, about 235 MB. On a slow line an AI app may report a timeout for this first call. The memory is stored all the same, and the next calls are fast. From a checkout you can download it beforehand:

```bash
cd packages/core
node --input-type=module -e "
const { embed } = await import('./dist/embedding/Embedder.js');
await embed('warm up');
console.log('Model cached.');
"
```

---

## Memory Decay

Memory decay follows an Ebbinghaus forgetting curve. Memories lose retention over time and are archived once they fall below the threshold. The MCP stdio server checks for a due sweep shortly after the brain initializes and periodically during long sessions. The REST server does the same. With [cloud sync](CLOUD-SYNC.md#3-how-sync-works), an automatic sweep runs only right after a successful sync.

Engram records each live sweep's start time in the local database. Processes sharing that database use it to decide when cleanup is due, even after a restart. A sweep in `none` mode covers all memories and counts for every namespace. Otherwise, a sweep covers only the active namespace, or only memories without a namespace if none is active. Dry runs leave the schedule unchanged.

### Decay policy defaults

| Parameter | Default | Description |
|---|---|---|
| `halfLifeDays` | `7` | Ebbinghaus half-life in days |
| `archiveThreshold` | `0.05` | Retention score below which a memory is archived |
| `decayIntervalMs` | `3600000` (1 hour) | How often the auto-sweep runs (0 = disabled) |
| `batchSize` | `200` | Memories evaluated per batch |
| `importanceDecayRate` | `0.01` | Daily importance reduction rate for unused memories |
| `importanceFloor` | `0.05` | Minimum importance value after decay |
| `decayConflictWindowMs` | `3600000` (1 hour) | Core policy window for backdating decay edits during sync conflict resolution. |

Both servers read `ENGRAM_DECAY_INTERVAL` in milliseconds and `ENGRAM_DECAY_THRESHOLD` as a score from 0 to 1. Set `ENGRAM_DECAY_INTERVAL=0` to disable automatic sweeps. An enabled interval must be a whole number from 1000 to 2147483647.

Policy updates through the MCP admin tool `decay_policy` (`ENGRAM_ADMIN_TOOLS=1`) or the REST API persist in the local database and take precedence over startup defaults. To disable automatic sweeps in a saved policy, send `{"decayIntervalMs":0}` to `PUT /api/decay/policy`. Protection-rule predicates stay process-local. `POST /api/decay` with `{"dryRun":true}` previews counts without writing, consolidating or sending notifications.

### Protection rules

Certain memories are shielded from decay and archival:

| Rule | Condition |
|---|---|
| `high-importance-semantic` | Semantic memories with importance >= 0.8 |
| `high-confidence-procedural` | Procedural memories with confidence >= 0.9 |
| `recently-accessed` | Any memory accessed within the last 24 hours |
| `pinned-or-protected` | Memories tagged `pinned` or `protected` |
| `durable-fact` | Semantic and procedural memories from any client. Summaries Engram creates itself (`consolidation`, `reflection`) are not covered |
| `ai-client-source` | Source is `claude-code`, `ollama` or `rest-api` |

Protection rules are evaluated during each sweep. Protected memories skip the decay calculation entirely. Memories tagged `pending-distill` are also protected, even with custom protection rules.

Up to 0.20, `store_memory` stored every text without a type as an event, and events fade. Opening such a database tags its live events `protected` once, except raw sessions and the sources that are shielded anyway. Real events of that time stay too: remove the tag to let one fade.

### Auto-consolidation

After each live decay sweep, the engine can automatically consolidate clusters of old episodic memories into semantic summaries. A summary holds the whole text of each different source in the order they happened, their tags and the date of the newest one. A cluster whose text would exceed 500 characters stays as separate memories.

| Parameter | Default | Description |
|---|---|---|
| `consolidation.enabled` | `true` | Whether auto-consolidation runs after each sweep |
| `consolidation.minClusterSize` | `3` | Minimum episodic memories required to form a cluster |
| `consolidation.similarityThreshold` | [by model](#similarity-limits) | Similarity threshold for clustering |
| `consolidation.minEpisodicAgeMs` | `86400000` (24 hours) | Only consolidate episodes older than this |

---

## Nightly upkeep

Some upkeep needs an AI: extracting facts from past sessions and judging possible contradictions. While any wait, the MCP instructions tell every connected client how many there are and ask it to clear up to five after finishing your request. Nightly upkeep does the same work unattended, currently with Claude Code or Codex.

At 04:30 local time, Engram goes through the projects with waiting work, busiest first. For each one it starts your Claude Code or Codex once, to review up to 15 possible contradictions and extract durable facts from up to 30 past sessions. It finishes each batch of five before requesting more and stops when the queue is empty. It starts no new project after 20 minutes and stops at 25, or earlier if a run fails. It leaves disputed memories in place and lists the conflicts for you. On Sundays it also looks for insights supported by your memories. Empty queues cost no tokens.

With [cloud sync](CLOUD-SYNC.md) a run syncs before it starts and after each project, and does no work when that fails. You can enable it on several computers. They take turns: each one waits 30 minutes for every other computer whose device ID comes before its own and that wrote a memory in the last 30 days (at most two and a half hours), then syncs again and works on what is left. A run you start in a terminal does not wait. The run syncs with the address `engram cloud connect` saved. It does not know the passphrase of an encrypted sync. In that case, and when the address is set elsewhere, it relies on your running server and starts only if that synced in the last 90 seconds, or three sync intervals if you set a longer one. With `syncMode` `manual` or `off` the run neither syncs nor waits. Enable it on one computer only then.

Interactive local `engram setup` asks once when it finds a client. The default is **No**. Saying yes sends session and memory text to the selected AI and spends tokens from your subscription. The client can use only Engram’s search, contradiction review and session distillation tools, plus reflection tools on Sundays. Setup with `--non-interactive` or `--npx` and `engram update` skip the question.

Use `engram nightly enable [agent]` to install or replace the schedule on Linux with a working systemd user session or on macOS with a LaunchAgent. If you omit the agent, Engram checks your PATH for `claude-code` (the `claude` command) first, then `codex`. The `nightlyAgent` setting records your choice. The schedule keeps `PATH`, `ENGRAM_HOME`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME` of the shell you run this in, so it uses the same account. Run it again after a change. Without such a scheduler the command prints what to schedule yourself. `engram nightly disable` removes the schedule and records `off`.

Start a run by hand with `engram nightly run` while enabled. `engram nightly status` shows the agent, schedule and latest run from `~/.engram/logs/nightly.log`.

---

## Contradiction Detection

When a new memory is stored, the heuristic detector nominates **unverified candidates**, not established contradictions. The MCP client's own model calls `get_contradiction_tasks` (five pairs by default, up to 6000 characters per memory), judges each pair, and submits `complete_contradiction_check` with `contradiction` or `none`. Only confirmed pairs appear in contradiction lists/counts, dashboard graphs/maps, or recall graph traversal.

Candidates use existing `memory_connections` rows with relationship `contradicts` and metadata status `candidate`; strength holds confidence, and metadata retains signals and suggestedStrategy. Only explicit status `confirmed` is visible as a contradiction. Legacy edges with absent/null status are candidates too, requiring no migration. Dismissal sets status `dismissed` plus a deletion tombstone; later detector nominations of the same pair in either direction cannot resurrect it. SQLite is the query backend; PostgreSQL sync stores the same metadata and tombstone fields unchanged.

Changed numbers are found in any script that separates words with spaces. Negations, change words and opposites are known in English and Russian. Two summaries consolidated by Engram are never compared with each other, nor are two past sessions that still wait for fact extraction.

### Configuration defaults

| Parameter | Default | Description |
|---|---|---|
| `enabled` | `true` | Enable contradiction checking on every store |
| `similarityThreshold` | [by model](#similarity-limits) | Minimum embedding similarity to consider two memories same-topic |
| `confidenceThreshold` | `0.4` | Minimum contradiction confidence to flag |
| `maxCandidates` | `10` | Maximum candidate memories to evaluate per store |
| `defaultStrategy` | `keep_both` | Fallback suggestion for candidates. Destructive strategies require confidence above 0.7. |
| `autoResolve` | `false` | Legacy core option; never acts on unverified candidates |

### Resolution strategies

| Strategy | Behavior |
|---|---|
| `keep_newest` | Archive the old memory, keep the new one |
| `keep_oldest` | Keep the old memory, archive the new one |
| `keep_important` | Keep whichever memory has higher importance |
| `keep_both` | Keep both memories and tombstone the resolved edge |
| `manual` | Leave the pair unresolved for human review |

`keep_newest` archives the older memory: use it only when the newer memory fully replaces it. What counts is [the date the text is from](ARCHITECTURE.md#the-date-a-text-is-from): the last correction, or the event, session or backup it was taken from, not the day it was stored.

### Runtime configuration

Update contradiction detection settings at runtime via the REST API:

```bash
curl -X PUT http://localhost:4901/api/contradictions/config \
  -H 'Content-Type: application/json' \
  -d '{
    "enabled": true,
    "similarityThreshold": 0.7,
    "confidenceThreshold": 0.5,
    "autoResolve": false
  }'
```

---

## Webhooks

Subscribe external systems to memory events via HTTP callbacks.

### Events

| Event | Fires when |
|---|---|
| `stored` | A new memory is stored |
| `forgotten` | A memory is archived |
| `decayed` | A live sweep archives or consolidates at least one memory |
| `consolidated` | Episodic memories are consolidated into semantic |
| `contradiction` | A candidate is confirmed by the connected model |
| `reflected` | A reflection insight is stored |

### HMAC signing

If a `secret` is provided when subscribing, every delivery includes an `X-Engram-Signature` header with an HMAC-SHA256 digest of the JSON body:

```
X-Engram-Signature: sha256=<hex-digest>
```

Verify the signature on your server to confirm the payload came from Engram.

The secret is **write-only**. Reads report a `hasSecret` boolean instead of the value, because handing the signing key back to anyone with API read access lets them forge deliveries your server would accept. A lost secret is rotated by re-subscribing.

### Target validation

Webhook URLs come from the API, so they are attacker-supplyable, and deliveries are issued by the server itself. Before a subscription is stored the target is resolved and refused if it lands on loopback, link-local (cloud metadata), RFC1918, CGNAT, multicast or reserved space — for IPv4 and IPv6 alike, including the mapped and translated IPv6 spellings of a private IPv4 address.

At delivery time the socket is pinned to the address that was validated, connection pooling is off so a socket cannot outlive the check that authorised it, and **redirects are not followed at all** — a `302` to an internal address is an ordinary failed delivery.

A URL with a login (`https://user:password@…`) is refused, because deliveries would never send it. Use a token in the path or a secret for the signature.

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_WEBHOOK_ALLOW_PRIVATE` | `false` | Set to exactly `true` to allow private and loopback targets. This disables both the address check and the pinning |
| `ENGRAM_WEBHOOK_MAX_CONCURRENCY` | `32` | Maximum concurrent background event dispatches. A positive integer is required. At capacity, additional events are dropped |

### Retry policy

- **Max attempts:** 3 per delivery
- **Backoff:** 500 ms before the second attempt and 1 s before the third for retryable failures
- **Timeout:** 10 seconds per attempt
- **Auto-disable:** After 10 consecutive failures, the webhook is automatically deactivated

### Example subscription

```bash
curl -X POST http://localhost:4901/api/webhooks \
  -H 'Content-Type: application/json' \
  -d '{
    "url": "https://example.com/engram-hook",
    "events": ["stored", "contradiction"],
    "secret": "my-hmac-secret",
    "description": "Production event sink"
  }'
```

---

## Plugins

Plugins extend the brain by hooking into key lifecycle events. Register plugins programmatically via `brain.registerPlugin()`.

### Manifest format

```typescript
const myPlugin: EngramPlugin = {
  id: 'my-org/my-plugin',     // unique identifier
  name: 'My Plugin',          // human-readable name
  version: '1.0.0',           // semver
  description: 'Optional description',
  hooks: {
    onStore:    async (ctx) => { /* ... */ },
    onRecall:   async (ctx) => { /* ... */ },
    onForget:   async (ctx) => { /* ... */ },
    onDecay:    async (ctx) => { /* ... */ },
    onStartup:  async (ctx) => { /* ... */ },
    onShutdown: async (ctx) => { /* ... */ },
    onReflect:  async (ctx) => { /* ... */ },
  },
};
```

### Hooks

| Hook | Context | Fires when |
|---|---|---|
| `onStore` | `{ memory, contradictions }` | After a memory is stored. `contradictions` is always 0, because possible conflicts wait for a check |
| `onRecall` | `{ query, memoriesUsed, latencyMs, context }` | After recall completes |
| `onForget` | `{ memoryId }` | When a memory is archived |
| `onDecay` | `{ scannedCount, archivedCount, decayedCount, consolidatedCount, durationMs }` | After a decay sweep |
| `onStartup` | `{ entryCount, loadedFrom, initDurationMs }` | When the brain initializes |
| `onShutdown` | `{ entryCount }` | When the brain shuts down |
| `onReflect` | `{ insights, types }` | After a reflection insight is stored |

### Registration

```typescript
import { NeuralBrain } from '@engram-ai-memory/core';

const brain = new NeuralBrain({ dbPath: '~/.engram/engram.db' });
brain.registerPlugin(myPlugin);
await brain.initialize();
```

Plugins run in registration order. Errors in one plugin are caught and logged — they never break other plugins or the brain itself.

---

## Index Persistence

The vector index can be persisted to disk. Startup checks cached entries against live SQLite rows and reuses compatible vectors.

### Configuration

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_INDEX_PATH` | `{dbPath}.index` when the brain receives a DB path, otherwise none | Path to the persisted index binary file |

### Behavior

- **Startup:** Load a valid cache, scan the live rows in scope, refresh missing or edited vectors and remove obsolete entries.
- **Shutdown:** A configured index file is saved when the initialized brain shuts down.
- **Incremental sync:** The index uses stored embeddings compatible with the active model and dimension. Rows without a stored vector are skipped.
- **Cross-process sync:** Search, recall, stats and index status reconcile the index before reading it. SQLite’s `PRAGMA data_version` detects other connections’ commits and `total_changes()` detects writes on this connection, including cloud pulls. If both counters are unchanged, Engram skips the row scan.
- **Invalidation:** A cached index is refused — and rebuilt from the database instead — when its format version, dimension, embedding model or checksum does not match, or when its entry count disagrees with the payload length. Nothing needs to be deleted by hand after switching embedding models, and a truncated or corrupted file cannot be loaded as if it were intact.

> Give every process its own `ENGRAM_INDEX_PATH` when more than one runs against the same database. Sharing the default `<db>.index` means they overwrite each other's index, and during a rolling deploy processes on different format versions will each reject and rewrite what the other wrote. Nothing is lost — the database stays authoritative — but a large index gets rebuilt repeatedly for as long as the mix lasts.

> **Graph changes.** Pulled connection changes carry a local revision. Reconciliation picks up added, confirmed or deleted edges even when the sync changed no memory rows.

### Binary format

Little-endian magic number `0x454e4752` (bytes `52 47 4e 45`), then a header of `version`, `dimension`, `entry count`, the `embedding model` id, and a CRC-32 over the entry payload, followed by packed entry data (ID + type + namespace + FP32 vectors).

The model id and checksum exist so an index can be validated rather than trusted: two models can produce vectors of the same dimension, so dimension alone cannot tell whether a cached index is comparable to what the running model emits.

Saves are atomic — the file is written to a temp sibling and renamed over the target — so an interrupted save leaves the previous index readable. The payload is not fsynced, so a power loss can revert to the previous snapshot; that is acceptable because the index is a cache rebuildable from the database.

### Checking index status

```bash
curl http://localhost:4901/api/index/status
```

Returns `loadedFrom` (`disk` or `database`), entry count, incremental count, and init duration.

---

## Performance Tuning

### Write throughput

For batch imports, use the batch endpoint:

```bash
# Up to 1,000 memories per request
curl -sS http://localhost:4901/api/memory/batch \
  -H 'Content-Type: application/json' \
  -d '{"memories":[{"content":"Example fact","type":"semantic"}]}'
```

The batch endpoint embeds all inputs first, then stores them in order so each record can deduplicate or link against earlier records. Each new memory and its auto-links commit together. A later failure can leave earlier records committed. The historical figure of 10,000+ records/sec for WAL-mode SQLite has no committed benchmark for this path and was not reproduced on 0.23.0.

### Recall latency

To investigate slow recall, compare your own measurements with your latency target. The earlier p99 < 100 ms figure was a target, with no recorded 0.23.0 result.

| Check | Command |
|---|---|
| Index size | `GET /api/stats` -> `indexSize` |
| DB size | `ls -lh ~/.engram/engram.db` |
| Recall latency | `POST /api/recall` → `latencyMs` |

`maxTokens` limits the output budget after candidate retrieval and ranking.

```bash
curl -sS http://localhost:4901/api/recall \
  -H 'Content-Type: application/json' \
  -d '{"query":"Example fact","maxTokens":1000}'
```

SQLite’s cache setting applies only to the connection that runs the statement. With 4 KiB pages, 20,000 pages use about 80 MiB.

```sql
PRAGMA cache_size = 20000;
```

### Vector index

The in-memory vector index rebuilds from the database on server start unless a persisted index file exists (see [Index Persistence](#index-persistence)). For very large databases (>100k memories), always use index persistence to avoid slow startup.

### Dashboard performance

The dashboard draws its memory map in 3D with three.js, loaded after the page, and with Canvas and D3 where the browser has no 3D. `GET /api/map` computes and caches the layout on the server per project scope; small additions are placed near their neighbours without moving existing points. `POST /api/map/rebuild` forces a full layout. See [Atlas Map](API.md#atlas-map) for cache and rebuild behavior.

**More views** on the map also offers **Sky** (a WebGL memory sky), **Landscape** (retention terrain with a Now / +7 / +30 / +90-day decay preview), **River** (braided history by region) and **Pulse** (a read-only recall explanation of ranks, graph pulls, token budget and exclusions) at `#/?view=sky|landscape|river|pulse`. All views load on demand.

Insights and its charts load on demand. After a web build, `pnpm --filter @engram-ai-memory/web check:bundle` enforces gzip JavaScript budgets of 200 KB initially, 125 KB for lazy Insights (including charts) and 220 KB for lazy 3D views (Galaxy, Relief and Links, Sky, Landscape).

---

## Ports

| Port | Service | Description |
|---|---|---|
| `4901` | API Server | Engram REST API + Swagger docs at `/docs` + dashboard |
| `4902` | Dashboard | Standalone dashboard container (`docker compose`). A source build can serve `apps/web/dist` on `4901`. The API image does not include the dashboard bundle |
| `11435` | Ollama Proxy | Transparent memory-injecting proxy for Ollama |

WebSocket is served on the same port as the API server (`4901`) under the `/neural` namespace.

---

## Process Management (PM2)

For production deployments, use PM2:

```bash
npm install -g pm2

# Start API server
ENGRAM_DB_PATH=/data/engram.db pm2 start apps/server/dist/index.js \
  --name engram-api

# The API server also serves the built dashboard from apps/web/dist.

# Start Ollama proxy (optional)
pm2 start adapters/ollama/dist/proxy.js \
  --name engram-ollama-proxy

# Save and enable auto-restart
pm2 save
pm2 startup
```

Alternatively, use the `ecosystem.config.cjs` in the repository root:

```bash
ENGRAM_DB_PATH=/data/engram.db pm2 start ecosystem.config.cjs
```

### Monitoring

```bash
pm2 status          # overview of all processes
pm2 logs engram-api # tail API server logs (`engram` with ecosystem.config.cjs)
pm2 monit           # real-time CPU/memory dashboard
```
