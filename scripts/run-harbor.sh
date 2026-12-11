#!/usr/bin/env bash
# Run one configuration through Harbor on the held-out task ids, one task at a time.
#   scripts/run-harbor.sh <A|B|Best> [ids-file (default HELDOUT.md)] [only-this-task-id]
# Task ids are read from the hub links in the file (hub.harborframework.com/tasks/<org>/<id>),
# so HELDOUT.md stays exactly as the program team shared it.
# Keys are read from .env (git-ignored): GEMINI_API_KEYS, NVIDIA_API_KEYS, OPENROUTER_API_KEYS (comma-separated).
# No turn cap is set (Harbor's max_turns is not passed), by Kenan's decision of 2026-12-11.
# Each task gets its own job folder, runs/<config>/<task-id>/, so a run can stop and resume per task.
set -euo pipefail
CONFIG="${1:?config A, B or Best}"; IDS="${2:-HELDOUT.md}"; ONLY="${3:-}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
[ -f .env ] && set -a && . ./.env && set +a
ENGINE="${ENGINE:-rules}"
GEMINI_API_KEYS="${GEMINI_API_KEYS:-}"; NVIDIA_API_KEYS="${NVIDIA_API_KEYS:-}"; OPENROUTER_API_KEYS="${OPENROUTER_API_KEYS:-}"
# Harbor needs a physical model to check credentials; COPPERLINE_AUTOSELECT=1 then hands the
# session to the router before the first request. A and B are pinned by the router (no switches).
MODEL="gemini/gemini-3.5-flash-lite"
case "$CONFIG" in
  A)    ENVS=(--ae COPPERLINE_PIN=A) ;;
  B)    ENVS=(--ae COPPERLINE_PIN=B) ;;
  Best) ENVS=(--ae COPPERLINE_ENGINE="$ENGINE") ;;
  *) echo "config must be A, B or Best"; exit 2 ;;
esac
TASKS=$(grep -oE 'hub\.harborframework\.com/tasks/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+' "$IDS" | sed 's#hub\.harborframework\.com/tasks/##' | awk '!seen[$0]++')
[ -n "$TASKS" ] || { echo "no task links found in $IDS"; exit 2; }
for TASK in $TASKS; do
  ID="${TASK#*/}"
  if [ -n "$ONLY" ] && [ "$ONLY" != "$ID" ]; then continue; fi
  echo "== $CONFIG on $TASK"
  PYTHONPATH="$ROOT${PYTHONPATH:+:$PYTHONPATH}" harbor run -t "$TASK" \
    --agent harbor_adapter.copperline_pi:CopperlinePi -m "$MODEL" \
    --ae COPPERLINE_TRACE_DIR=/logs/agent/copperline --ae COPPERLINE_AUTOSELECT=1 \
    --ae GEMINI_API_KEYS="$GEMINI_API_KEYS" --ae NVIDIA_API_KEYS="$NVIDIA_API_KEYS" --ae OPENROUTER_API_KEYS="$OPENROUTER_API_KEYS" \
    --ae GEMINI_API_KEY="${GEMINI_API_KEYS%%,*}" --ae NVIDIA_API_KEY="${NVIDIA_API_KEYS%%,*}" --ae OPENROUTER_API_KEY="${OPENROUTER_API_KEYS%%,*}" \
    "${ENVS[@]}" \
    -n 1 --jobs-dir "runs/$CONFIG/$ID"
done
