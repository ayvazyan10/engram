#!/bin/bash
# Claude Code PostToolUse: after a search for a known name, say where it is, who calls
# it and what memory explains it. Runs on every Bash call, so most exit at the case below.
exec 2>/dev/null
INPUT=$(cat) # bash's own read is ten times slower on a long tool response
case "$INPUT" in *grep*|*rg*|*Grep*) ;; *) exit 0 ;; esac

DEFAULT_API='__API_BASE__'
ENGRAM_API="${ENGRAM_API:-$DEFAULT_API}"
# A proxy named in the environment must not see requests to this server, whatever address it has.
host=${DEFAULT_API#*://}; host=${host%:*}; host=${host#\[}; host=${host%\]}
no_proxy="${no_proxy:-$NO_PROXY}"
[ "$no_proxy" = "*" ] || export no_proxy="${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1,$host"
# post <route> <seconds> <json>: ps shows neither the text nor the key.
post() {
  case "$OSTYPE" in
    # Git Bash on Windows: its curl cannot open /dev/fd/3, but takes both as options on stdin.
    msys*|cygwin*) jq -r '"data-binary = \(tojson | @json)",
        (env.ENGRAM_API_KEY // "" | select(. != "") | "header = \("Authorization: Bearer " + . | @json)")' <<<"$3" |
      curl -fsS --max-time "$2" -X POST "${ENGRAM_API}$1" -H "Content-Type: application/json" -K - ;;
    *) curl -fsS --max-time "$2" -X POST "${ENGRAM_API}$1" -H "Content-Type: application/json" \
      -H @- -d @/dev/fd/3 3<<<"$3" <<<"${ENGRAM_API_KEY:+Authorization: Bearer $ENGRAM_API_KEY}" ;;
  esac
}
NAMESPACE_MODE=__NAMESPACE_MODE__
PROJECT=__NAMESPACE__
BODY=$(jq -ce '
  (if .tool_name == "Grep" then .tool_input.pattern
   elif .tool_name == "Bash" then .tool_input.command | strings | select(test("\\b(grep|egrep|rg)\\b"))
   else empty end | strings | select(length > 0)) as $text
  | {source:"search", text:$text[:20000]}
    + (if .session_id then {session:(.session_id + (if .agent_id then ":" + .agent_id else "" end))} else {} end)
' <<<"$INPUT") || exit 0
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
[ -n "$PROJECT" ] || exit 0
BODY=$(jq -c --arg ns "$PROJECT" '. + {$ns}' <<<"$BODY") || exit 0
RESPONSE=$(post /api/code/hint 1 "$BODY") || exit 0
jq -cjs '
  if length == 1 then .[0].text | strings | select(length > 0)
    | {hookSpecificOutput: {hookEventName:"PostToolUse", additionalContext:.}}
  else empty end
' <<<"$RESPONSE"
exit 0
