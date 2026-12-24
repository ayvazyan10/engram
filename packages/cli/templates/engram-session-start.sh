#!/bin/bash
# Engram SessionStart context from the local MCP installation. Fail open.
# Older renderers leave the MCP environment placeholder untouched.
MCP_ENV=(__MCP_ENV__)
[ "${MCP_ENV[0]}" = "__MCP_""ENV__" ] && MCP_ENV=(ENGRAM_DB_PATH=__DB_PATH__ ENGRAM_SOURCE=claude-code)
# An older updater renders this script but may not know about newer hooks.
hooks_dir=$(dirname -- "$0")
if [ ! -f "$hooks_dir/engram-memory-mirror.sh" ] || [ ! -f "$hooks_dir/engram-code-hint.sh" ]; then
  env "${MCP_ENV[@]}" ENGRAM_HOME="$(dirname -- "$hooks_dir")" \
    node __REPO_PATH__/packages/cli/dist/cli.js refresh-local-integrations </dev/null >&2 || true
fi
DEFAULT_API='__API_BASE__'
ENGRAM_API="${ENGRAM_API:-$DEFAULT_API}"
# A proxy named in the environment must not see requests to this server, whatever address it has.
host=${DEFAULT_API#*://}; host=${host%:*}; host=${host#\[}; host=${host%\]}
no_proxy="${no_proxy:-$NO_PROXY}"
[ "$no_proxy" = "*" ] || export no_proxy="${no_proxy:+$no_proxy,}localhost,127.0.0.1,::1,$host"
# Any HTTP status proves the server is there. A slow reply after connecting does too.
# The route needs the API key, so it also tells whether this session has it.
notice=''
reply=$(curl -s --connect-timeout 1 --max-time 1 -o /dev/null -w '%{http_code} %{remote_ip}' \
  -H @/dev/fd/3 "${ENGRAM_API}/api/decay/policy" 3<<<"${ENGRAM_API_KEY:+Authorization: Bearer $ENGRAM_API_KEY}" </dev/null)
case $? in
  0)
    if [ "${reply%% *}" = 401 ]; then
      notice="The Engram server at $ENGRAM_API refuses this session: ENGRAM_API_KEY is missing or wrong in its environment. Automatic recall hints and session saving are off. Memory tools still work. Tell the user once to set ENGRAM_API_KEY where Claude Code is started."
    fi
    ;;
  6|7|28)
    if [ -z "${reply#* }" ]; then
      notice="The Engram server at $ENGRAM_API is not running. Automatic recall hints are off. Memory tools still work. Tell the user once to start it with \`engram start\` or the usual service."
    fi
    ;;
esac
env "${MCP_ENV[@]}" node __REPO_PATH__/packages/mcp/dist/session-start.js | {
  if [ -n "$notice" ] && command -v jq >/dev/null 2>&1; then
    # Keep the digest and the notice together in one SessionStart response.
    jq -cs --arg notice "$notice" '{hookSpecificOutput:{hookEventName:"SessionStart",
      additionalContext:([.[0].hookSpecificOutput.additionalContext, $notice] | map(select(.)) | join("\n"))}}'
  else
    cat
  fi
}
exit 0
