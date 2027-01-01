#!/bin/bash
# Mirror Claude Code memory files after Write, Edit or MultiEdit. Installed by engram setup.
# Fail open on missing files, tools or API errors so the edit can finish.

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
# An older `engram update` leaves these two unrendered: behave as project mode.
[ "$NAMESPACE_MODE" = "__NAMESPACE""_MODE__" ] && NAMESPACE_MODE=project
[ "$PROJECT" = "__NAME""SPACE__" ] && PROJECT=""

command -v jq >/dev/null 2>&1 || { printf '%s\n' 'Engram memory-mirror hook requires jq' >&2; exit 0; }

set -o pipefail
INPUT=$(cat) || exit 0
FILE=$(printf '%s' "$INPUT" | jq -er '.tool_input.file_path | strings') || exit 0
CONFIG_DIR=$CLAUDE_CONFIG_DIR
# Windows paths arrive with backslashes.
[[ "$FILE" = [A-Za-z]:* ]] && { FILE=${FILE//\\//}; CONFIG_DIR=${CONFIG_DIR//\\//}; }
CONFIG_DIR=${CONFIG_DIR%/}
home=$HOME
command -v cygpath >/dev/null 2>&1 && home=$(cygpath -m "$HOME")
if [ -n "$CONFIG_DIR" ] && [ "$CONFIG_DIR" != "$home/.claude" ] && [[ "$FILE" = "$CONFIG_DIR"/projects/* ]]; then
  # Another account than ~/.claude can have a file of the same name for the same project: keep the whole path.
  MEMORY_FILE=$FILE
  [[ "${FILE#"$CONFIG_DIR"/projects/}" =~ ^[^/]+/memory/[^/]*\.md$ ]] || exit 0
else
  [[ "$FILE" = */.claude/projects/* ]] || exit 0
  MEMORY_FILE=${FILE##*/.claude/projects/}
  [[ "$MEMORY_FILE" =~ ^[^/]+/memory/[^/]*\.md$ ]] || exit 0
fi
BASENAME=${FILE##*/}
[ "$BASENAME" != MEMORY.md ] && [ -f "$FILE" ] && [ ! -L "$FILE" ] || exit 0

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

# The project directory distinguishes same-named files even in a shared namespace.
BODY=$(jq -cne --rawfile content "$FILE" --arg name "$BASENAME" \
  --arg file "$MEMORY_FILE" --arg ns "$PROJECT" '
  select($content | length > 0)
  | {content:$content, type:"semantic", source:"claude-code",
     tags:["memory-file", ("memory-file:" + $name)], metadata:{claudeMemoryFile:$file}}
  + if $ns == "" then {} else {namespace:$ns} end') || exit 0
post /api/memory 5 "$BODY" >/dev/null || true
exit 0
