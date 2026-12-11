#!/usr/bin/env bash
# Install the pinned Pi version and this plugin (run inside your Pi container, not on a machine with your own credentials).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.8.0
cd "$ROOT" && npm install --omit=dev --ignore-scripts --no-audit --no-fund
pi install "$ROOT"
echo "Installed. Start with: pi --model copperline/auto"
