#!/usr/bin/env bash
# Run before committing runs/ or traces/: fails if anything that looks like an API key is in them.
# Harbor writes the agent's environment into job config files, and run-harbor.sh passes keys with --ae,
# so job folders can hold keys. This checks for the key formats we use and for key variables with values.
set -euo pipefail
dirs=("${@:-runs traces}")
# shellcheck disable=SC2068
hits=$(grep -rInE 'AIza[0-9A-Za-z_-]{20,}|nvapi-[0-9A-Za-z_-]{20,}|sk-or-[0-9A-Za-z-]{20,}|(GEMINI|NVIDIA|OPENROUTER)_API_KEYS?["'"'"']?[=:] *["'"'"']?[A-Za-z0-9_-]{12,}' ${dirs[@]} 2>/dev/null || true)
if [ -n "$hits" ]; then
  echo "Possible API keys found. Remove or redact them before committing:"
  echo "$hits" | cut -d: -f1,2   # file and line only, so the key itself is not printed
  exit 1
fi
echo "No API keys found in: ${dirs[*]}"
