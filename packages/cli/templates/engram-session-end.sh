#!/bin/bash
# Engram auto-store hook (Claude Code SessionEnd) — installed by `engram setup`.
#
# On session end, save a short summary of the assistant's messages as an episodic
# memory. This is the store half of automatic memory; engram-recall.sh recalls.
#
# Fail-open: report errors on stderr without blocking session teardown.
#
# Tunables: ENGRAM_API, ENGRAM_API_KEY.

DEFAULT_API='__API_BASE__'
ENGRAM_API="${ENGRAM_API:-$DEFAULT_API}"
# A proxy named in the environment must not see requests to this server, whatever address it has.
host=${DEFAULT_API#*://}; host=${host%:*}; host=${host#\[}; host=${host%\]}
no_proxy="${no_proxy:-$NO_PROXY}"
[ "$no_proxy" = "*" ] || export no_proxy="${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1,$host"
NAMESPACE_MODE=__NAMESPACE_MODE__
PROJECT=__NAMESPACE__
# An older `engram update` leaves these two unrendered: behave as project mode.
[ "$NAMESPACE_MODE" = "__NAMESPACE""_MODE__" ] && NAMESPACE_MODE=project
[ "$PROJECT" = "__NAME""SPACE__" ] && PROJECT=""

command -v jq >/dev/null 2>&1 || { printf '%s\n' 'Engram session-end hook requires jq' >&2; exit 0; }

set -o pipefail
INPUT=$(cat) || exit 0
REASON=$(printf '%s' "$INPUT" | jq -r '.reason | if . == null then "" elif type == "string" then . else error("invalid reason") end') || exit 0
case "$REASON" in resume) exit 0 ;; esac
CWD=$(printf '%s' "$INPUT" | jq -r '.cwd | if . == null then "" elif type == "string" then . else error("invalid cwd") end') || exit 0
case "$NAMESPACE_MODE" in
  project)
    # A folder that is gone counts as no project, as in the MCP server.
    if [ -z "$PROJECT" ] && CWD=$(cd -- "${CLAUDE_PROJECT_DIR:-${CWD:-.}}" 2>/dev/null && pwd -L); then
      git_cmd=(git)
      if command -v timeout >/dev/null 2>&1; then git_cmd=(timeout 3 git); fi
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
          [[ "$PROJECT" = ?:\\ ]] && PROJECT=""
        fi
      fi
    fi
    ;;
  filter|isolated) ;;
  none) PROJECT="" ;;
  *) exit 0 ;;
esac
SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.session_id | if . == null then "" elif type == "string" then . else error("invalid session_id") end') || exit 0
TRANSCRIPT=$(printf '%s' "$INPUT" | jq -er '.transcript_path | if type == "string" then . else error("invalid transcript_path") end') || exit 0

{ [ -z "$TRANSCRIPT" ] || [ ! -f "$TRANSCRIPT" ]; } && exit 0

# The assistant's text messages, of which the tail (most recent) is kept, as the request body.
# Line by line: a line cut off by a crash must not cost the whole session. One jq does it all and
# reads the file itself: raw text on stdin (-R) loses characters at every 4096th byte.
BODY=$(jq -nc --rawfile transcript "$TRANSCRIPT" --arg ns "$PROJECT" --arg session "${SESSION_ID:-unknown}" '
  [$transcript | split("\n")[] | fromjson? | objects | select(.type == "assistant")] as $answers
  # The last answer dates the session: its window can stay open for days, or be opened again just to
  # look, and then gets lines Claude Code wrote itself. The API would refuse an invalid date.
  | ([$answers[] | select(.message.model? != "<synthetic>") | .timestamp
      | select(try (sub("\\.\\d+Z$"; "Z") | fromdateiso8601 | true) catch false)] | last) as $ended
  | [$answers[] | select(.message.role == "assistant") | .message.content
  | if type == "array" then map(select(.type == "text") | .text
      | if type == "string" then . else error("invalid assistant text") end) | join(" ")
    elif type == "string" then . else error("invalid assistant content") end | . + "\n"]
  | add // "" | split("\u0000") | join("") | .[-6000:] | gsub("\n"; " ") | select(length >= 20)
  | {content:"Claude Code session \($session): \(.)", type:"episodic", source:"claude-code", importance:0.3,
     tags:["session","session-summary","auto-stored","pending-distill"]}
  + if $ns == "" then {} else {namespace:$ns} end
  + if $ended then {eventAt:$ended} else {} end') || exit 0
[ -n "$BODY" ] || exit 0

# Text and key go through stdin: any local user can read command lines with ps. They go as
# curl options, because the curl of Git Bash on Windows cannot open /dev/fd/3.
STATUS=$(jq -r '"data-binary = \(tojson | @json)",
    (env.ENGRAM_API_KEY // "" | select(. != "") | "header = \("Authorization: Bearer " + . | @json)")' <<<"$BODY" |
  curl -fsS --max-time 5 -o /dev/null -w '%{http_code}' -X POST "${ENGRAM_API}/api/memory" \
    -H "Content-Type: application/json" -K -)
# Only a failed connection or a used-up rate limit guarantees that the API did not already save it.
{ [ "$?" = 7 ] || [ "$STATUS" = 429 ]; } && [ "$ENGRAM_API" = "$DEFAULT_API" ] || exit 0

MCP_ENV=(__MCP_ENV__)
[ "${MCP_ENV[0]}" = "__MCP_""ENV__" ] && MCP_ENV=(ENGRAM_DB_PATH=__DB_PATH__ ENGRAM_SOURCE=claude-code)
# Project resolution is complete, even when the hook selected global scope.
[ "$NAMESPACE_MODE" = project ] && NAMESPACE_MODE=filter
# Reuse the exact POST body. The standalone session writer has different defaults.
env "${MCP_ENV[@]}" ENGRAM_NAMESPACE_MODE="$NAMESPACE_MODE" ENGRAM_NAMESPACE="$PROJECT" \
  ENGRAM_SOURCE=claude-code node -e '
    const { storeLocalMemory } = require(process.argv[1]);
    const record = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (record.eventAt) record.eventAt = new Date(record.eventAt);
    storeLocalMemory(record, process.env).catch(err => console.error("[engram-session-end]", err.message));
  ' __REPO_PATH__/packages/mcp/dist/store-session.js <<<"$BODY" >/dev/null || true
exit 0
