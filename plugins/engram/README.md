# Engram by Razmik Ayvazyan

Engram gives Claude Code persistent memory that other MCP clients can share. By default, memories live in a local SQLite database at `~/.engram/engram.db`. The plugin requires Node.js 22 or newer and npm.

## Install

Run both commands in Claude Code, or install **Engram by Razmik Ayvazyan** from the Claude plugin directory once listed.

```text
/plugin marketplace add ayvazyan10/engram
/plugin install engram-ayvazyan@engram
```

## What runs

Claude Code starts the MCP server with `npx -y -p @engram-ai-memory/mcp@0.15.2 engram-mcp` and communicates with it over standard input and output. By default, the server refreshes Engram’s memory instructions in `~/.claude/CLAUDE.md`. Three hooks use the same package version.

- **SessionStart** runs `engram-session-start` in the foreground. It reads local project memories and prints up to three relevant entries as context for Claude. It can also print a version notice.
- **SessionEnd** reads up to the last 1,500 characters of assistant text from the local transcript. It skips events with reason `resume`, missing transcripts and excerpts shorter than 20 characters. It passes the excerpt to `engram-store-session` on standard input to save as a local episodic memory tagged `session-summary`.
- **PostToolUse** runs after Write, Edit or MultiEdit on a file matching `~/.claude/projects/*/memory/*.md`. It passes the path to `engram-store-memory-file`, which mirrors the contents into a local memory and updates that record on later edits. It skips the `MEMORY.md` index, empty files and symbolic links.

## Network and data

The launcher downloads packages from `registry.npmjs.org`. The version check reads Engram’s public package metadata from `raw.githubusercontent.com`. On first use, the embedding library downloads model files from `huggingface.co`, which redirects the default model weights to `us.aws.cdn.hf.co`. Embedding runs locally. These requests contain no transcript or memory text.

If you enable cloud sync, Engram exchanges memory data with the PostgreSQL host you configure. If you subscribe a webhook, Engram sends the selected memory events to the URL you supply.

## Environment

| Variable | Plugin default | Purpose |
| --- | --- | --- |
| `ENGRAM_DB_PATH` | `~/.engram/engram.db` | Local SQLite file |
| `ENGRAM_SOURCE` | `claude-code` | Default source label for memories |
| `ENGRAM_NAMESPACE_MODE` | `project` | Selects how memories are scoped |
| `ENGRAM_NAMESPACE` | Empty | Overrides the automatically detected project namespace |
| `ENGRAM_ADMIN_TOOLS` | `0` | Set to `1` to expose the 11 additional admin tools |

## License

MIT.
