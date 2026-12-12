#!/usr/bin/env bash
# Run before committing runs/ or traces/: fails if anything that looks like an API key is in them.
# Harbor writes the agent's environment into job config files, and run-harbor.sh passes keys with --ae,
# so job folders can hold keys.
#
# Two checks:
#  1. The exact key values you use. They are read from .env (if present) and from the environment:
#     GEMINI_API_KEY(S), GOOGLE_API_KEY, NVIDIA_API_KEY(S), OPENROUTER_API_KEY(S); lists are split on commas.
#     This catches any key format, including keys that match none of the patterns below.
#  2. Known key shapes and key-like assignments: Google "AIza..." and "AQ...." keys, NVIDIA "nvapi-",
#     OpenRouter "sk-or-", generic "sk-" keys, any *_API_KEY / *_TOKEN / *_SECRET name or
#     x-goog-api-key / api_key / apiKey field with a long value, and Authorization: Bearer headers.
# Only file:line is printed, never the matching text.
# Usage: scripts/check-no-keys.sh [dir ...]   (default: runs traces)
set -euo pipefail
if [ "$#" -gt 0 ]; then dirs=("$@"); else dirs=(runs traces); fi
existing=()
for d in "${dirs[@]}"; do [ -e "$d" ] && existing+=("$d"); done
if [ "${#existing[@]}" -eq 0 ]; then echo "Nothing to scan: ${dirs[*]} not found"; exit 0; fi

hits=""
add_hits() { if [ -n "$1" ]; then hits="${hits}${1}"$'\n'; fi; }

# 1. Literal key values from .env and the environment.
envfile="${COPPERLINE_ENV_FILE:-.env}"
values=""
for name in GEMINI_API_KEYS GEMINI_API_KEY GOOGLE_API_KEY NVIDIA_API_KEYS NVIDIA_API_KEY OPENROUTER_API_KEYS OPENROUTER_API_KEY; do
  v="${!name:-}"
  [ -n "$v" ] && values="${values},${v}"
  if [ -f "$envfile" ]; then
    line=$(grep -E "^[[:space:]]*(export[[:space:]]+)?${name}=" "$envfile" | tail -n 1 || true)
    if [ -n "$line" ]; then
      v="${line#*=}"; v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
      values="${values},${v}"
    fi
  fi
done
nvalues=0
patfile=$(mktemp); trap 'rm -f "$patfile"' EXIT
IFS=',' read -r -a parts <<< "$values"
for k in "${parts[@]}"; do
  k="$(printf '%s' "$k" | tr -d '[:space:]')"
  # Skip empty and very short values: they would match by accident.
  if [ "${#k}" -ge 12 ]; then printf '%s\n' "$k" >> "$patfile"; nvalues=$((nvalues + 1)); fi
done
if [ "$nvalues" -gt 0 ]; then
  add_hits "$(grep -rInF -f "$patfile" "${existing[@]}" 2>/dev/null | cut -d: -f1,2 || true)"
fi

# 2. Known key shapes and key-like assignments.
q="[\"']?"
shapes="AIza[0-9A-Za-z_-]{20,}"
shapes+="|AQ\.[0-9A-Za-z_-]{20,}"
shapes+="|nvapi-[0-9A-Za-z_-]{20,}"
shapes+="|sk-or-[0-9A-Za-z_-]{20,}"
shapes+="|sk-[0-9A-Za-z_-]{32,}"
shapes+="|[A-Za-z_]*(API_?KEYS?|TOKEN|SECRET)${q}[[:space:]]*[=:][[:space:]]*${q}[A-Za-z0-9._-]{16,}"
shapes+="|(x-goog-api-key|api[_-]?key|apiKey)${q}[[:space:]]*[=:][[:space:]]*${q}[A-Za-z0-9._-]{16,}"
shapes+="|[Bb]earer[[:space:]]+[A-Za-z0-9._-]{20,}"
add_hits "$(grep -rInE "$shapes" "${existing[@]}" 2>/dev/null | cut -d: -f1,2 || true)"

hits="$(printf '%s' "$hits" | sed '/^$/d' | sort -u)"
if [ -n "$hits" ]; then
  echo "Possible API keys found. Remove or redact them before committing (file:line, key not shown):"
  echo "$hits"
  exit 1
fi
echo "No API keys found in: ${existing[*]} (checked ${nvalues} key values from .env/environment, plus key patterns)"
