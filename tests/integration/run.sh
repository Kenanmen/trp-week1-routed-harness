#!/usr/bin/env bash
# Offline integration test: real Pi + this plugin + a mock provider. Spends no API quota.
# Checks: (1) the router runs before every LLM call, (2) a switch decided before call N is the
# model that serves call N, (3) decision/usage records and the receipt are written.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
WORK="$(mktemp -d)"
PORT=${PORT:-18731}
# macOS has no `timeout`; use gtimeout (coreutils) if present, else a perl alarm.
run_with_timeout() {
  local secs="$1"; shift
  if command -v timeout >/dev/null 2>&1; then timeout "$secs" "$@"
  elif command -v gtimeout >/dev/null 2>&1; then gtimeout "$secs" "$@"
  else perl -e 'alarm shift; exec @ARGV' "$secs" "$@"; fi
}
export PI_CODING_AGENT_DIR="$WORK/agent"
mkdir -p "$PI_CODING_AGENT_DIR" "$WORK/project"
# GEMINI_A=1 makes model A speak the Gemini API (google-generative-ai), to test a B -> A switch into
# Gemini: the mock rejects earlier tool calls that have no thought signature, as real Gemini 3 does.
if [ "${GEMINI_A:-0}" = 1 ]; then
  A_JSON="\"baseUrl\": \"http://127.0.0.1:$PORT/v1beta\", \"api\": \"google-generative-ai\""
else
  A_JSON="\"baseUrl\": \"http://127.0.0.1:$PORT/v1\", \"api\": \"openai-completions\""
fi
cat > "$PI_CODING_AGENT_DIR/models.json" <<JSON
{"providers": {
  "mock-a": {$A_JSON, "apiKey": "mock", "models": [{"id": "model-a", "reasoning": true}]},
  "mock-b": {"baseUrl": "http://127.0.0.1:$PORT/v1", "api": "openai-completions", "apiKey": "mock", "models": [{"id": "model-b", "reasoning": true}]}
}}
JSON
sed -e 's#{ provider: google, id: gemini-3.5-flash-lite#{ provider: mock-a, id: model-a#' \
    -e 's#{ provider: nvidia, id: nvidia/nemotron-3.5-lightning-30b-a3b#{ provider: mock-b, id: model-b#' \
    "$ROOT/policy/policy.yaml" > "$WORK/policy.yaml"
python3 "$HERE/mock_provider.py" "$PORT" "$WORK/mock-requests.jsonl" & MOCK=$!
trap 'kill $MOCK 2>/dev/null || true' EXIT
sleep 1
cd "$WORK/project"
COPPERLINE_POLICY="$WORK/policy.yaml" COPPERLINE_TRACE_DIR="$WORK/traces" COPPERLINE_ENGINE="${ENGINE:-rules}" COPPERLINE_AUTOSELECT="${AUTOSELECT:-0}" \
  run_with_timeout 150 "$ROOT/node_modules/.bin/pi" --mode json -p --no-session -e "${EXTENSION:-$ROOT/extension/index.ts}" \
  --model "${START_MODEL:-copperline/auto}" "Run the build and fix it." < /dev/null > "$WORK/pi-output.jsonl" 2> "$WORK/pi-stderr.txt" || { cat "$WORK/pi-stderr.txt"; exit 1; }
echo "== requests the provider saw (model per call)"
cat "$WORK/mock-requests.jsonl"
echo "== decisions the router logged"
python3 - "$WORK/traces" <<'PY'
import json, sys, glob
for f in glob.glob(sys.argv[1] + "/*.jsonl"):
    print("--", f.split("/")[-1])
    for line in open(f):
        r = json.loads(line)
        if r["type"] == "decision":
            print(r["call_index"], r["chosen"]["model"], r["policy"]["rule"], "switched" if r["switched"] else "")
        elif r["type"] == "usage":
            print("   usage", r["model"], r["tokens"], round(r["latency_ms"]))
        elif r["type"] == "subtask_usage":
            print("   subtask usage: calls", r["calls"], "on A", r["strong_calls"], "ref $%.5f" % r["reference_cost_usd"], "stopped:", r["stopped_reason"])
        elif r["type"] == "event" and r["event"].startswith(("http-429", "gemini-", "subtask-stop", "subtask-end", "seeded", "terminated")):
            print("   event", r["event"], "-", r["detail"] if "detail" in r else r.get("note", ""))
        elif r["type"] == "receipt":
            print("receipt: calls", r["calls"], "switches", r["switches"], "mix", r["model_mix"], "hit rate", round(r["cache_hit_rate"], 3))
PY
echo "WORK=$WORK"
