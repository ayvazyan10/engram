#!/bin/bash
# Engram auto-recall hook (Claude Code UserPromptSubmit) — installed by `engram setup`.
#
# On every real user prompt, semantically recall relevant long-term memories from
# the running Engram server and inject them as background context. This is the
# retrieval half of automatic memory; engram-session-end.sh is the store half.
#
# Fail-open: any error (server down, slow, bad JSON) injects nothing and never
# blocks the prompt. Relevance-gated so unrelated prompts stay clean.
#
# Tunables: ENGRAM_API, ENGRAM_API_KEY, ENGRAM_RECALL_MIN_SIM, ENGRAM_RECALL_MAX_GAP, ENGRAM_RECALL_SKIP_TAGS, ENGRAM_SOURCE.
# Recall metadata (no prompt text): ${ENGRAM_HOME:-$HOME/.engram}/logs/recall.log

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
# Unset, both come with the search answer: they depend on the embedding model.
MIN_SIM="${ENGRAM_RECALL_MIN_SIM:-null}"
GAP="${ENGRAM_RECALL_MAX_GAP:-null}"
SOURCE="${ENGRAM_SOURCE:-claude-code}"
LOG="${ENGRAM_HOME:-$HOME/.engram}/logs/recall.log"
NAMESPACE_MODE=__NAMESPACE_MODE__
PROJECT=__NAMESPACE__
# An older `engram update` leaves these two unrendered: behave as project mode.
[ "$NAMESPACE_MODE" = "__NAMESPACE""_MODE__" ] && NAMESPACE_MODE=project
[ "$PROJECT" = "__NAME""SPACE__" ] && PROJECT=""

exec 2>/dev/null
command -v jq >/dev/null || exit 0

set -o pipefail
INPUT=$(cat) || exit 0
INPUT=$(jq -c 'if (.prompt|type)=="string" then .prompt |= gsub("<system-reminder>[\\s\\S]*?</system-reminder>"; "") else . end' <<<"$INPUT") || exit 0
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
PROMPT=$(printf '%s' "$INPUT" | jq -er '.prompt | if type == "string" then . else error("invalid prompt") end') || exit 0

SESSION=$(jq -r '.session_id | strings' <<<"$INPUT") || SESSION=""
SESSION=${SESSION%$'\r'}

# Skip slash commands and bash passthrough, but keep paths such as /var/log/messages.
[[ "$PROMPT" = !* || "$PROMPT" =~ ^/[[:alnum:]_.:-]+([[:space:]]|$) ]] && exit 0
# Messages from other sessions, subagents and background tasks are not the
# user's prompt; their wrapper (sender names, paths) skews similarity too.
# The host may put a preamble line before the opening tag on its own line.
WRAPPER='<(cross-session-message|agent-message|task-notification)([[:blank:]][^>]*)?>'
# Only the start matters, and bash needs seconds to look for a newline in a long prompt without one.
START="${PROMPT:0:2000}"
[[ "$START" =~ ^[[:space:]]*$WRAPPER ]] && exit 0
AFTER_PREAMBLE="${START#*$'\n'}"
[[ "${AFTER_PREAMBLE%%$'\n'*}" =~ ^[[:space:]]*$WRAPPER[[:space:]]*$ ]] && exit 0

# A short Chinese or Japanese question can have no spaces. Count each such character as a word.
read -r WORDS TECH < <(jq -r '.prompt as $q |
  "[\\p{Han}\\p{Hiragana}\\p{Katakana}]" as $cjk |
  select(($q | length) >= 12 or ($q | test($cjk))) |
  [([$q[:4000] | scan("\($cjk)|(?:(?!\($cjk))[\\p{L}\\p{N}])+")] | length),
    ($q | test("[/._`\\p{N}]"))] | @tsv' <<<"$INPUT") || exit 0

# Log once even on a failed search. Keep all logging independent of hook output.
log_recall() {
  local hash="" file="$LOG" line
  (umask 077; mkdir -p "${LOG%/*}") || return
  if command -v sha256sum >/dev/null; then
    hash=$(printf '%s' "$PROMPT" | sha256sum) || hash=""
  elif command -v shasum >/dev/null; then
    hash=$(printf '%s' "$PROMPT" | shasum -a 256) || hash=""
  fi
  # The result holds memory text. On stdin: any local user can read command lines with ps.
  line=$(jq -c --arg project "$PROJECT" --argjson words "$WORDS" --arg hash "${hash:0:12}" --arg session "$SESSION" '
    {ts: (now | todateiso8601), $project, $words}
    + (if $session != "" then {$session} else {} end)
    + (if $hash != "" then {promptSha:$hash} else {} end)
    + (. // {candidates:[], injected:[]} | del(.output, .memoryIds))' <<<"${RESULT:-null}") || return
  printf '%s\n' "$line" >> "$file" || return
  if [ "$(wc -c < "$file")" -gt 5242880 ]; then
    tail -n 5000 "$file" > "$file.$$.tmp" && mv "$file.$$.tmp" "$file"
  fi
}

# The jq of Windows ends its lines with CR LF.
if [ "$WORDS" -le 5 ] && [ "${TECH%$'\r'}" = false ]; then
  RESULT='{"skipped":"short","injected":[]}'
  log_recall
  exit 0
fi

# When each memory was last given to this session, over its last 20 prompts: compaction drops older ones.
SEEN='{}'
[ -n "$SESSION" ] && { SEEN=$(grep -F "\"session\":\"$SESSION\"" "$LOG" | tail -n 20 |
  jq -cs '[.[] | .ts as $ts | .injected[] | {(.id8): $ts}] | add // {}') || SEEN='{}'; }

# Search returns the stored tags and raw cosine score. Recall drops the tags.
# Long texts all look alike to the embedding model, so only the start of the prompt is the query.
BODY=$(jq -c --arg ns "$PROJECT" --arg mode "$NAMESPACE_MODE" --argjson min "$MIN_SIM" --argjson gap "$GAP" '
  .prompt[:400] as $q | if $gap != null and (($gap | type) != "number" or $gap < 0 or $gap > 1) then error("invalid GAP") else . end
  | if $min != null and (($min | type) != "number" or $min < 0 or $min > 1) then error("invalid MIN_SIM") else . end
  # Ask for the closest ones whatever their score: the gate comes with the answer and applies below.
  | {query:$q, threshold:0, topK:20}
  + if $ns != "" then {namespace:$ns} elif $mode == "none" then {}
    elif $mode == "isolated" then error("missing namespace") else {global:true} end' <<<"$INPUT") || exit 0
RESULT=""
trap 'log_recall' EXIT
RES=$(post /api/search 3 "$BODY") || exit 0
[ -z "$RES" ] && exit 0
if [ -n "$PROJECT" ] && [ "$NAMESPACE_MODE" != isolated ]; then
  # Shared knowledge can apply across projects. Episodes belong to their project.
  BODY=$(jq -c 'del(.namespace) + {global:true, types:["semantic","procedural"]}' <<<"$BODY") || exit 0
  GLOBAL=$(post /api/search 3 "$BODY") || exit 0
  RES=$(printf '%s\n%s\n' "$RES" "$GLOBAL" | jq -esc '
    if length != 2 then error("missing search response") else . end
    | {hint:.[0].hint, results:(map(.results | if type == "array" then . else error("invalid results") end) | add)}
  ') || exit 0
fi

# Apply the same per-memory gate and formatting inside and outside git.
RESULT=$(printf '%s' "$RES" | jq -c --argjson min "$MIN_SIM" --argjson gap "$GAP" --arg source "$SOURCE" --arg mode "$NAMESPACE_MODE" \
  --arg skip "$ENGRAM_RECALL_SKIP_TAGS" --argjson seen "$SEEN" '
  ($skip | split(",") | map(gsub("^\\s+|\\s+$"; ""))) as $skipTags |
  def ids: map({id8:.id[:8], sim:.score});
  def transcript: test("^\\s*(user\\s*:|assistant\\s*:|claude code session [^:\\n]+:|session summary\\s*:)"; "i");
  def sim2: (. * 100 | round) as $n | "\(($n / 100) | floor).\(("0" + ($n % 100 | tostring))[-2:])";
  # An older server sends no limits: these are the ones of its models.
  ($min // .hint.minSimilarity // 0.55) as $min | ($gap // .hint.maxGap // 0.05) as $gap
  # Near misses are for the log.
  | ([$min, .hint.nearMiss // 0.35] | min) as $near
  | .results | if type == "array" then . else error("invalid results") end
  | map(select((.score | type) == "number" and .score >= $near)
      # Raw transcripts are noise whatever their type (consolidation stores them as semantic).
      | select((.content | transcript | not) and ((.summary // "") | transcript | not))
      | select(.type == "semantic" or .type == "procedural" or
          (.type == "episodic" and .source == $source
           and (((.tags // "[]") | fromjson | any(. == "pending-distill" or . == "session-summary")) | not)))
      | select((.tags // "[]") | (fromjson? // []) | any(IN($skipTags[])) | not)
      # A text alone does not say whose it is. Mode none reads all projects, so it names them too.
      | .text = ((if .name then "\(.name): " else "" end) + (.summary // .content) | gsub("[\r\n]+"; " "))
      | .project = (if $mode == "none" and .namespace then " · \(.namespace | gsub("[\r\n]+"; " "))" else "" end)
      # The day the text is from: a corrected memory counts from its correction.
      | .createdAt = (.contentUpdatedAt // .createdAt)
      | select((.text | test("\\S")) and (.id | length) >= 8
          and (.createdAt | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}"))))
  | sort_by(.score) | reverse
  | reduce .[] as $m ([]; if any(.[]; (.text == $m.text and .project == $m.project) or (.id != null and .id == $m.id))
      then . else . + [$m] end)
  # Ranked candidates before the gate: shows whether a missing memory was near or absent.
  | (.[:20] | to_entries | map({rank: (.key + 1), id8: .value.id[:8], sim: .value.score})) as $candidates
  | map(select(.score >= $min))
  | .[0].score as $top
  | .[:3] | map(select(.score >= ($top - $gap)))
  # Not again in this session, unless the text was corrected since.
  | map(select(($seen[.id[:8]] // "") < .createdAt))
  | { $candidates, injected: ids, memoryIds: map(.id), output: (
    if length == 0 then null else length as $count
      | map("[\(.id[:8]) · \(.createdAt[:10]) · sim \(.score | sim2) · \((.source // "unknown") | gsub("[\r\n]+"; " "))\(.project)] \(.text)"
            | .[:(2498 / $count | floor)])
      | {hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: ("Engram already recalled \($count) memories for this prompt; call recall_context/search_memory only for a targeted lookup with a specific query.\n\n" + join("\n"))
        }}
    end
  )}
') || exit 0

HINT='""'
if [ -n "$PROJECT" ]; then
  if BODY=$(printf '%s\n%s\n' "$INPUT" "$RESULT" | jq -cs --arg ns "$PROJECT" '
      { $ns, source:"prompt", text:.[0].prompt[:20000], memoryIds:.[1].memoryIds }
      + (if (.[0].session_id | type) == "string" then {session:.[0].session_id} else {} end)') &&
      RESPONSE=$(post /api/code/hint 1 "$BODY"); then
    HINT=$(jq -ecs 'if length == 1 then .[0].text | strings | select(length > 0) else empty end' <<<"$RESPONSE") || HINT='""'
  fi
fi
printf '%s\n%s\n' "$RESULT" "$HINT" | jq -cjs '
  .[1] as $hint | .[0]
  | if $hint == "" then .output // empty
    elif .output then .output | .hookSpecificOutput.additionalContext += ("\n\n" + $hint)
    else {hookSpecificOutput: {hookEventName:"UserPromptSubmit", additionalContext:$hint}} end
'
exit 0
