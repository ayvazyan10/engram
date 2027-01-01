#!/bin/bash
# Engram auto-store hook — saves conversation summary on session end.
# Works without the REST server — uses NeuralBrain directly via store-session.
#
# Install: add to your AI client's session-end hook configuration.
# Env: ENGRAM_DB_PATH (defaults to ~/.engram/engram.db)
#      ENGRAM_SOURCE (defaults to mcp-client)
#      ENGRAM_NAMESPACE_MODE, ENGRAM_NAMESPACE
#
# Anything already exported wins; otherwise the values come from
# ~/.engram/config.json, the file `engram configure` writes. Without that
# lookup the summary was stored with no namespace while the MCP server used
# the configured one — invisible to an isolated brain, and visible to every
# other namespace, which is the opposite of what isolation is for.

set -e
command -v jq >/dev/null 2>&1 || exit 0

INPUT=$(cat)
TRANSCRIPT_PATH=$(echo "$INPUT" | jq -r '.transcript_path // empty')

[ -z "$TRANSCRIPT_PATH" ] && exit 0
[ ! -f "$TRANSCRIPT_PATH" ] && exit 0

# Line by line: a line cut off by a crash must not cost the rest of the session.
# As a file: raw text on stdin (jq -R) loses characters at every 4096th byte.
SUMMARY=$(jq -nr --rawfile transcript "$TRANSCRIPT_PATH" '
  [$transcript | split("\n")[] | fromjson? | objects | select(.type == "assistant")
  | (.message.content
    | if type == "array" then map(select(.type == "text") | .text) | join(" ") else . end
    | if type == "string" then . + "\n" else empty end)?]
  | add // "" | .[-6000:] | gsub("\n"; " ")' 2>/dev/null) || exit 0

[ ${#SUMMARY} -lt 20 ] && exit 0

# The last answer dates the session, not the closing of its window. Opened again just to look, a session
# gets lines Claude Code wrote itself.
ENGRAM_SESSION_ENDED_AT=$(jq -Rr 'fromjson? | objects | select(.type == "assistant")
  | select(.message.model? != "<synthetic>") | .timestamp | strings' "$TRANSCRIPT_PATH" 2>/dev/null | tail -n 1 | tr -d '\r')
export ENGRAM_SESSION_ENDED_AT

CONFIG_PATH="${ENGRAM_HOME:-$HOME/.engram}/config.json"

# Read one key from the CLI's config file. Empty when the file is absent or
# unparseable, so a broken config degrades to the defaults below rather than
# aborting the hook.
config_value() {
  [ -f "$CONFIG_PATH" ] || return 0
  jq -r --arg k "$1" '.[$k] // empty' "$CONFIG_PATH" 2>/dev/null || true
}

export ENGRAM_DB_PATH="${ENGRAM_DB_PATH:-$(config_value dbPath)}"
export ENGRAM_DB_PATH="${ENGRAM_DB_PATH:-$HOME/.engram/engram.db}"
export ENGRAM_SOURCE="${ENGRAM_SOURCE:-mcp-client}"

ENGRAM_NAMESPACE="${ENGRAM_NAMESPACE:-$(config_value namespace)}"
ENGRAM_NAMESPACE_MODE="${ENGRAM_NAMESPACE_MODE:-$(config_value namespaceMode)}"
# Only export what has a value: the store-session binary reads a blank string
# as "not configured", but an exported blank still overrides nothing useful,
# and leaving the variables unset keeps its own defaulting in charge.
[ -n "$ENGRAM_NAMESPACE" ] && export ENGRAM_NAMESPACE
[ -n "$ENGRAM_NAMESPACE_MODE" ] && export ENGRAM_NAMESPACE_MODE

# npx prefers a package found in the current folder, and a project can bring its
# own copy. So run it from the home folder, after naming the project as the MCP
# server does. Keep this block in step with packages/cli/templates.
if [ "${ENGRAM_NAMESPACE_MODE:-project}" = project ] && [ -z "$ENGRAM_NAMESPACE" ]; then
  PROJECT=""
  git_cmd=(git)
  if command -v timeout >/dev/null 2>&1; then git_cmd=(timeout 3 git); fi
  # A folder that is gone counts as no project, as in the MCP server.
  CWD=$(jq -r '.cwd | strings' <<<"$INPUT")
  if CWD=$(cd -- "${CLAUDE_PROJECT_DIR:-${CWD:-$PWD}}" 2>/dev/null && pwd -L); then
    if common_dir=$("${git_cmd[@]}" -C "$CWD" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) &&
        [[ "$common_dir" = /* || "$common_dir" = [A-Za-z]:/* ]]; then
      if [[ $("${git_cmd[@]}" --git-dir "$common_dir" rev-parse --is-bare-repository 2>/dev/null) = true ]]; then
        PROJECT="$common_dir"
      elif [[ "$common_dir" = */.git ]]; then
        PROJECT="${common_dir%/.git}"
      fi
    fi
    if [ -z "$PROJECT" ]; then
      PROJECT=$("${git_cmd[@]}" -C "$CWD" rev-parse --show-toplevel 2>/dev/null) || PROJECT=""
    fi
    if [ -z "$PROJECT" ]; then
      case "$CWD" in /|"$HOME") PROJECT="" ;; *) PROJECT="$CWD" ;; esac
      # Git Bash on Windows: name the folder as the MCP server does.
      if [ -n "$PROJECT" ] && command -v cygpath >/dev/null 2>&1; then
        PROJECT=$(cygpath -w "$PROJECT")
        if [[ "$PROJECT" = ?:\\ ]]; then PROJECT=""; fi
      fi
    fi
  fi
  export ENGRAM_NAMESPACE_MODE=filter ENGRAM_NAMESPACE="$PROJECT"
fi

# On stdin: any local user can read command lines with ps.
printf 'Session summary: %s' "$SUMMARY" | (cd "$HOME" && npx -y -p @engram-ai-memory/mcp engram-store-session) ||
  echo "[engram-store-session] command failed (exit $?)" >&2

exit 0
