#!/bin/bash
set -euo pipefail
cd "$1"
pnpm install --frozen-lockfile --silent
[ -f desktop/scripts/postgres-binaries.mjs ] || exit 0
for attempt in 1 2 3 4 5 6 7 8; do
  node desktop/scripts/postgres-binaries.mjs && exit 0
  sleep $((attempt * 15 + RANDOM % 30))
done
exit 1
