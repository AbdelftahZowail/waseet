#!/usr/bin/env bash
# Idempotent install for a laptop-first Waseet deployment.
#
#   ./scripts/install.sh
#
# Installs dependencies and builds the repo. Config, channel, bot, MCP wiring and
# the systemd unit belong to `waseet setup`, which this points to.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

if [ ! -d node_modules ]; then
  echo "install: node_modules missing — npm install"
  npm install
else
  echo "install: node_modules present — skipping npm install"
fi

echo "install: building"
npm run build

cat <<'EOF'

next step (guided, safe to rerun):
  node dist/core/cli.js setup
EOF
