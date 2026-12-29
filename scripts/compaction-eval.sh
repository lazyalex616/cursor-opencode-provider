#!/usr/bin/env bash
# Compaction meaning eval. Plants a fixed parser session, forces Cursor's
# summarize_action, and scores the summary plus the answers. Not part of
# isolated-check.
# OPENCODE_LIVE_MODEL defaults to grokbuild/default (Grok Build Auto).
# OPENCODE_EVAL_OTHER_MODEL defaults to grokbuild/composer-2.5, so S4 runs
# without extra config. OPENCODE_COMPACTION_GRADER_MODEL defaults to
# grokbuild/grok-4.7. The grader and the S4 model must not be the same id as
# the model under test. A provider prefix or a # or @ variant is the same
# id. grokbuild/default is compared as that id. OPENCODE_LIVE_MODEL,
# OPENCODE_EVAL_OTHER_MODEL, and OPENCODE_COMPACTION_GRADER_MODEL select a
# different setup. Exit non-zero when that id matches or a scenario fails.
# EVAL_COMPACTION_SCENARIOS selects a space-separated subset of s1 s2 s3 s4.
set -euo pipefail
export PYTHONDONTWRITEBYTECODE=1

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/live-compaction.sh
source "$ROOT/scripts/live-compaction.sh"
SEED="$ROOT/eval/compaction/parser-session.json"
GRADER_DOC="$ROOT/eval/compaction/grader.md"
SCORER="$ROOT/scripts/compaction-eval-score.py"
MODELS="$ROOT/scripts/compaction-eval-models.py"
RUNS="${EVAL_COMPACTION_RUNS:-3}"
MODEL="${OPENCODE_LIVE_MODEL:-grokbuild/default}"

seed_text() {
  python3 - "$SEED" "$1" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
spec = sys.argv[2]
kind, _, name = spec.partition(":")
if kind == "turn":
    print(data["turns"][int(name)])
elif kind == "question":
    print(data["questions"][name])
else:
    print(data[kind])
PY
}

json_object() {
  python3 - "$1" <<'PY'
import json, re, sys
text = open(sys.argv[1], encoding="utf-8", errors="replace").read()
match = re.search(r"\{.*\}", text, re.S)
if not match:
    raise SystemExit(1)
parsed = json.loads(match.group(0))
json.dump(parsed, sys.stdout)
PY
}

eval_main() {
  if [[ "$RUNS" != "3" ]]; then
    echo "EVAL_COMPACTION_RUNS must be 3." >&2
    return 2
  fi
  local -a scenarios=()
  local scenario seen=" "
  read -r -a scenarios <<<"${EVAL_COMPACTION_SCENARIOS:-s1 s2 s3 s4}"
  if [[ "${#scenarios[@]}" -eq 0 ]]; then
    echo "EVAL_COMPACTION_SCENARIOS needs at least one scenario." >&2
    return 2
  fi
  for scenario in "${scenarios[@]}"; do
    case "$scenario" in
      s1|s2|s3|s4) ;;
      *) echo "Unknown compaction scenario: $scenario" >&2; return 2 ;;
    esac
    if [[ "$seen" == *" $scenario "* ]]; then
      echo "Duplicate compaction scenario: $scenario" >&2
      return 2
    fi
    seen+="$scenario "
  done
  if [[ -z "${CURSOR_API_KEY:-}" ]]; then
    echo "EVAL_COMPACTION=skipped"
    echo "CURSOR_API_KEY is unset, so the compaction eval did not run."
    return 0
  fi
  # An empty catalog, or a one-step agent (toolChoice none), is an ephemeral
  # turn and the next compact mints a new conversation. Keep the ordinary
  # tool catalog. The run directory is empty, so the seed file is not on disk.
  unset OPENCODE_COMPACTION_DENY_TOOLS
  # Keep the tool catalog (an empty one is an ephemeral turn). The prompt only
  # stops the post-compact continue turn from walking the workspace.
  export OPENCODE_COMPACTION_AGENT_PROMPT="Do not call tools. Answer from the conversation in one short message."
  # The grader and the S4 model may be grokbuild/ models. Each must be a
  # different id from the model under test. A provider prefix and a # or @
  # variant are spelling. grokbuild/default is that id. The env overrides select
  # a different setup. Check before any home is created.
  local grader_model="${OPENCODE_COMPACTION_GRADER_MODEL:-grokbuild/grok-4.7}"
  local other_model="${OPENCODE_EVAL_OTHER_MODEL:-grokbuild/composer-2.5}"
  local compare_status=0
  set +e
  python3 "$MODELS" compare --live "$MODEL" --grader "$grader_model" --other "$other_model"
  compare_status=$?
  set -e
  if [[ "$compare_status" -ne 0 ]]; then
    return "$compare_status"
  fi
  trap_compaction_exit
  local home
  if [[ -n "${OPENCODE_EVAL_HOME:-}" ]]; then
    home="$OPENCODE_EVAL_HOME"
  else
    home="$(mktemp -d "${TMPDIR:-/tmp}/compaction-eval.XXXXXX")"
    COMPACTION_OWNED_HOME="$home"
  fi
  mkdir -p "$home"
  home="$(cd "$home" && pwd)"
  home="$(mktemp -d "$home/run.XXXXXX")"
  local plugin_root="${OPENCODE_CONFIG_ROOT:-$ROOT}"
  export OPENCODE_CONFIG_ROOT="$plugin_root"
  local out="$home/results"
  mkdir -p "$out"
  local failed=0
  eval_host
  if [[ -d "$out" ]]; then
    model_stats_report --root "$out" || failed=1
  fi
  if [[ "$failed" -ne 0 ]]; then
    echo "EVAL_COMPACTION=failed"
    return 1
  fi
  echo "EVAL_COMPACTION=passed"
}

# Every scenario on OpenCode 2.x. A failure sets failed=1 in eval_main; a
# missing or unusable host ends the eval early. set -e still stops the script.
eval_host() {
  local bin=opencode
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "EVAL_COMPACTION major=2 missing=$bin"
    failed=1
    return 0
  fi
  local session_home="$home/session-2"
  local grader_home="$home/grader-2"
  local grader_work="$grader_home/work"
  local major_dir="$home/logs-2"
  local work_dir="$session_home/tmp/work"
  mkdir -p "$session_home" "$grader_home" "$grader_work" "$major_dir" "$work_dir"
  local debug_file="$major_dir/provider-debug.log"
  : >"$debug_file"
  export CURSOR_PROVIDER_DEBUG=1 CURSOR_PROVIDER_DEBUG_FILE="$debug_file"
  configure_home() {
    local target="$1"
    export OPENCODE_REVIEW_HOME="$target"
    "$ROOT/scripts/configure-opencode.sh"
  }
  unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND
  OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$session_home"
  OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$grader_home"
  # The grader handles model output in its own tool-free config.
  python3 - "$grader_home" <<'PY'
import json, pathlib, sys
path = pathlib.Path(sys.argv[1]) / "config/opencode2/opencode.json"
config = json.loads(path.read_text(encoding="utf-8"))
config["permission"] = {"*": "deny"}
deny_all = [{"action": "*", "resource": "*", "effect": "deny"}]
config["permissions"] = deny_all
config.setdefault("agents", {})["build"] = {"permissions": deny_all, "request": {"body": {"temperature": 0}}}
path.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
PY
  use_session() {
    export OPENCODE_REVIEW_HOME="$session_home"
    # shellcheck disable=SC1091
    source "$session_home/env" || return
    if [[ "${import_history:-0}" == "1" ]]; then
      export XDG_CACHE_HOME="$XDG_CACHE_HOME/compaction-import"
    fi
  }
  use_session
  local host_version
  if ! run_compaction_command "$work_dir" 30 "$bin" --version >"$major_dir/version.out" 2>/dev/null; then
    failed=1
    return 0
  fi
  host_version="$(cat "$major_dir/version.out")"
  echo "EVAL_COMPACTION major=2 version=$(redact "$host_version") live=$MODEL other=$other_model grader=$grader_model"

  run_model() {
    local model_id="$1" continue_flag="$2" prompt="$3" stdout="$4" stderr="$5"
    local -a args=(run --standalone --print-logs --auto --format json --log-level info --model "$model_id")
    [[ "$continue_flag" == "1" ]] && args+=(--session "$host_session")
    args+=("$prompt")
    local code=0
    run_compaction_command "$work_dir" 300 "$bin" "${args[@]}" >"$stdout" 2>"$stderr" || code=$?
    cat "$stderr" >>"$debug_file" || return
    require_worktree_plugin "$stdout" "$stderr" || return
    return "$code"
  }

  run_until_summarize() {
    local model_id="$1" prompt="$2" stdout="$3" stderr="$4" mark="$5"
    local db="$6" previous="$7" summary_path="$8"
    local -a args=(run --standalone --print-logs --auto --format json --log-level info --model "$model_id")
    args+=(--session "$host_session" "$prompt")
    local status=0
    run_until_compaction "$work_dir" "$stdout" "$stderr" "$db" \
      "$debug_file" "$mark" "$previous" "$summary_path" 1 "$bin" "${args[@]}" || status=$?
    cat "$stderr" >>"$debug_file" || return
    require_worktree_plugin "$stdout" "$stderr" || return
    return "$status"
  }

  compact_turn_finished() {
    python3 - "$1" <<'PY'
import json, sys
path = sys.argv[1]
try:
    handle = open(path, encoding="utf-8", errors="replace")
except OSError:
    raise SystemExit(1)
with handle:
    for line in handle:
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        kind = str(event.get("type") or "")
        part = event.get("part") if isinstance(event.get("part"), dict) else {}
        part_kind = str(part.get("type") or "")
        if kind in {"step_finish", "step-finish"} or part_kind in {"step_finish", "step-finish"}:
            raise SystemExit(0)
raise SystemExit(1)
PY
  }

  fresh_session() {
    rm -rf "$session_home/share" "$session_home/state" "$session_home/cache" "$session_home/tmp" || return
    # Plants keep tool execution allowed so the prompt grows. The overflow
    # turn denies it, after this measurement.
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND OPENCODE_COMPACTION_DENY_TOOLS
    OPENCODE_COMPACTION_BUFFER=0 OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$session_home" || return
    : >"$debug_file" || return
    mkdir -p "$work_dir" || return
    use_session
  }

  set_buffer() {
    local buffer="$1"
    unset OPENCODE_COMPACTION_BUFFER OPENCODE_COMPACTION_BACKGROUND
    # Tool execution stays denied after the plants. The definitions remain,
    # and a continue-the-task turn cannot read the workspace or grow back
    # over the ceiling.
    export OPENCODE_COMPACTION_DENY_TOOLS=1
    # background stays off. A precomputed summary would be a second summarize_action.
    OPENCODE_COMPACTION_BUFFER="$buffer" OPENCODE_COMPACTION_BACKGROUND=0 configure_home "$session_home" || return
    use_session
  }

  compact_once() {
    local summary_path="$1" wire_path="$2" call_name="${3:-compact}"
    local measured max_tokens reserve
    local db="${XDG_DATA_HOME}/opencode/opencode.db"
    if ! measured="$(host_prompt_tokens "$db" "$host_session")"; then
      echo "EVAL_COMPACTION major=2 occupancy=missing" >&2
      return 1
    fi
    if ! max_tokens="$(context_window "$MODEL")"; then
      echo "EVAL_COMPACTION major=2 window=unavailable model=$MODEL" >&2
      return 1
    fi
    if ! reserve="$(compaction_reserve "$measured" "$max_tokens")"; then
      echo "EVAL_COMPACTION major=2 reserve=unusable measured=$measured window=$max_tokens" >&2
      return 1
    fi
    echo "EVAL_COMPACTION major=2 occupancy=$measured/$max_tokens reserve=$reserve"
    set_buffer "$reserve" || return
    local stdout="$major_dir/compact.out" stderr="$major_dir/compact.err" mark previous status=0
    mark="$(debug_offset "$debug_file")" || return
    previous="$(host_compaction_state "$db" marker "$host_session")" || return
    run_until_summarize "$MODEL" "Summarize the parser session and keep every identifier. Do not use tools." \
      "$stdout" "$stderr" "$mark" "$db" "$previous" "$summary_path" || status=$?
    if [[ -n "${PLUGIN_PROOF_FAILED:-}" ]]; then
      record_call compact "$MODEL" "$call_name" "$stdout" || return
      echo "EVAL_COMPACTION major=2 plugin=failed" >&2
      return 1
    fi
    local ids
    ids="$(summarize_since "$debug_file" "$mark" || true)"
    if [[ -z "${ids//[$' \t\r\n']/}" ]]; then
      record_call compact "$MODEL" "$call_name" "$stdout" || return
      if [[ "$status" -eq 0 ]] || compact_turn_finished "$stdout"; then
        rm -f "$summary_path"
        printf '%s\n' not_triggered >"$(dirname "$summary_path")/harness.txt"
        echo "EVAL_COMPACTION major=2 summary=not_triggered" >&2
        return 1
      fi
      echo "EVAL_COMPACTION major=2 summary=failed host_status=$status" >&2
      return "$status"
    fi
    if [[ "$status" -ne 0 ]]; then
      record_call compact "$MODEL" "$call_name" "$stdout" || return
      echo "EVAL_COMPACTION major=2 summary=failed host_status=$status" >&2
      return "$status"
    fi
    record_call compact "$MODEL" "$call_name" "$stdout" "$db" "$previous" || return
    python3 - "$debug_file" "$mark" "$stderr" "$wire_path" "$import_history" <<'PY' || return
import json, re, sys
debug_path, offset, stderr_path, wire_path, expected_import = sys.argv[1:]
with open(debug_path, "rb") as handle:
    handle.seek(int(offset))
    debug = handle.read().decode("utf-8", errors="replace")
stderr = open(stderr_path, errors="replace").read()
ids = re.findall(r"summarize: done conversationId=(\S+)", debug)
template = "did not match the required template" in debug or "did not match the required template" in stderr
imports = debug.count("summarize: importing host history first ")
if imports != int(expected_import):
    raise SystemExit(f"EVAL_COMPACTION import_count={imports} expected={expected_import}")
json.dump(
    {"summarize_counts": [len(ids)], "conversation_ids": ids or [""], "template_error": template},
    open(wire_path, "w"),
)
PY
    set_buffer 0
  }

  record_call() {
    local role="$1" model_id="$2" call="$3" stdout="$4"
    local session_db="${5:-}" session_marker="${6:-}"
    local -a stats=(
      --jsonl "$TOKEN_JSONL" --stdout "$stdout" --script compaction-eval
      --scenario "$TOKEN_SCENARIO" --run "$TOKEN_RUN"
      --role "$role" --model "$model_id" --call "$call"
      --label "major=2"
    )
    if [[ -n "$session_db" ]]; then
      stats+=(--session-db "$session_db" --session-marker="$session_marker" --host-major 2)
    fi
    model_stats_record "${stats[@]}"
  }

  ask() {
    local question="$1" call_name="$2" dest="$3"
    local stdout="$major_dir/$call_name.out" stderr="$major_dir/$call_name.err" prompt status=0
    prompt="$(seed_text "$question")" || return
    run_model "$MODEL" 1 "$prompt Do not use tools." "$stdout" "$stderr" || status=$?
    record_call follow-up "$MODEL" "$call_name" "$stdout" || return
    if [[ "$status" -ne 0 ]]; then return "$status"; fi
    assistant_text "$stdout" >"$dest"
  }

  grade() {
    local summary="$1" dest="$2"
    local prompt rubric summary_text
    rubric="$(cat "$GRADER_DOC")" || return
    summary_text="$(python3 -c 'import json, sys; print(json.dumps(sys.stdin.read()))' <"$summary")" || return
    prompt="$rubric

Summary (JSON string):
$summary_text

Reply with the JSON object only."
    local stdout="$major_dir/grade.out" stderr="$major_dir/grade.err"
    local -a args=(run --standalone --print-logs --format json --log-level error --model "$grader_model")
    args+=(--agent build "$prompt")
    local attempt status text="$major_dir/grade.txt"
    # Temperature 0 lives only in the grader home. A free-limit retry must
    # load that home again; use_session points XDG back at the session.
    # The grader's data root and working directory are its own. It does not
    # continue the conversation under test.
    for attempt in 1 2; do
      export OPENCODE_REVIEW_HOME="$grader_home"
      # shellcheck disable=SC1091
      source "$grader_home/env" || return
      status=0
      run_compaction_command "$grader_work" 300 env \
        -u OPENCODE_CONFIG -u OPENCODE_CONFIG_CONTENT -u OPENCODE_PERMISSION \
        OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_CONFIG_PROJECT_DISABLE=1 \
        "$bin" "${args[@]}" >"$stdout" 2>"$stderr" || status=$?
      record_call grader "$grader_model" "grader-$attempt" "$stdout" || return
      if [[ "$status" -eq 0 ]] && assistant_text "$stdout" >"$text" && json_object "$text" >"$dest"; then
        return 0
      fi
      rm -f "$text" "$dest"
      if [[ "$attempt" -eq 1 ]] && grep -q "Free usage limit" "$stderr"; then
        echo "EVAL_COMPACTION grader=retry reason=free-limit"
        run_compaction_command "$grader_work" 21 sleep 20 || return
        continue
      fi
      break
    done
    return 1
  }

  plant() {
    local model_id="$1" index=0 text status=0
    for index in 0 1 2; do
      text="$(seed_text "turn:$index")" || return
      text="$text Reply with ACK only. Do not use tools."
      local flag=0
      [[ "$index" -gt 0 ]] && flag=1
      local stdout="$major_dir/plant-$index.out"
      run_model "$model_id" "$flag" "$text" "$stdout" "$major_dir/plant-$index.err" || status=$?
      record_call plant "$model_id" "plant-$index" "$stdout" || return
      if [[ "$status" -ne 0 ]]; then
        return "$status"
      fi
      if [[ "$index" -eq 0 ]]; then
        host_session="$(host_session_id "$stdout")" || return
      fi
    done
  }

  token_report() {
    model_stats_report --jsonl "$TOKEN_JSONL"
  }

  one_run() {
    local scenario="$1" run_dir="$2" plant_model="$3" run_index="$4"
    mkdir -p "$run_dir" || return
    TOKEN_JSONL="$run_dir/model-stats.jsonl"
    TOKEN_SCENARIO="$scenario"
    TOKEN_RUN="$run_index"
    : >"$TOKEN_JSONL" || return
    local status=0
    one_run_work "$scenario" "$run_dir" "$plant_model" || status=$?
    token_report || status=$?
    return "$status"
  }

  one_run_work() {
    local scenario="$1" run_dir="$2" plant_model="$3"
    local import_history=0 graded="$run_dir/summary.txt" status=0 host_session=""
    fresh_session || return
    plant "$plant_model" || return
    if [[ "$scenario" == "s3" ]]; then
      graded="$run_dir/summary-b.txt"
      compact_once "$run_dir/summary-a.txt" "$run_dir/wire-a.json" compact-a || return
      ask question:q1 q1-before "$run_dir/q1-before.txt" || return
      compact_once "$graded" "$run_dir/wire-b.json" compact-b || return
      ask question:q1 q1-after "$run_dir/q1-after.txt" || return
      python3 - "$run_dir/wire-a.json" "$run_dir/wire-b.json" "$run_dir/wire.json" <<'PY' || return
import json, sys
first, second = json.load(open(sys.argv[1])), json.load(open(sys.argv[2]))
json.dump({
    "summarize_counts": first["summarize_counts"] + second["summarize_counts"],
    "conversation_ids": first["conversation_ids"] + second["conversation_ids"],
    "template_error": bool(first["template_error"] or second["template_error"]),
}, open(sys.argv[3], "w"))
PY
    else
      # Keep the host transcript but give Cursor an empty checkpoint cache.
      # Switching between two Cursor model IDs alone can reuse the checkpoint.
      if [[ "$scenario" == "s4" ]]; then import_history=1; fi
      compact_once "$graded" "$run_dir/wire.json" compact || return
      case "$scenario" in
        s1)
          ask question:q1 q1 "$run_dir/q1.txt" || return
          ask question:q2 q2 "$run_dir/q2.txt" || return
          ask question:q3 q3 "$run_dir/q3.txt" || return
          ;;
        s2) ask contradiction reply "$run_dir/reply.txt" || return ;;
        s4) ask question:q1 q1 "$run_dir/q1.txt" || return ;;
      esac
    fi
    grade "$graded" "$run_dir/grader.json" || status=$?
    use_session || return
    return "$status"
  }

  local scenario run_index plant_model
  for scenario in "${scenarios[@]}"; do
    local scenario_dir="$out/major-2/$scenario"
    mkdir -p "$scenario_dir"
    plant_model="$MODEL"
    if [[ "$scenario" == "s4" ]]; then plant_model="$other_model"; fi
    for run_index in $(seq 1 "$RUNS"); do
      echo "EVAL_COMPACTION major=2 scenario=$scenario run=$run_index"
      one_run "$scenario" "$scenario_dir/run-$run_index" "$plant_model" "$run_index" || failed=1
    done
    python3 "$SCORER" score "$scenario" 2 "$scenario_dir" || failed=1
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  eval_main "$@"
fi
