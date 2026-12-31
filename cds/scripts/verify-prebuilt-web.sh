#!/usr/bin/env bash
# Run from the checkout root against the same dist that goes into the candidate images.
set -euo pipefail
cd cds
test "$(cat web/dist/.build-sha)" = "$GITHUB_SHA"
port=8870
base="http://127.0.0.1:$port"
(cd web && exec node_modules/.bin/vite preview --host 127.0.0.1 --port "$port" --strictPort) > "$RUNNER_TEMP/cds-loading-preview.log" 2>&1 &
preview=$!
trap 'kill "$preview" 2>/dev/null || true; wait "$preview" 2>/dev/null || true' EXIT
for attempt in $(seq 1 30); do
  kill -0 "$preview"
  if curl -fsS "$base/" >/dev/null; then break; fi
  sleep 1
done
node scripts/preview-cache-smoke.mjs
node scripts/notification-classification-smoke.mjs "$base"
node scripts/branch-picker-motion-smoke.mjs "$base"
node scripts/loading-continuity-smoke.mjs "$base" --out "$RUNNER_TEMP/cds-loading-continuity"
CDS_LOADING_EVIDENCE="$RUNNER_TEMP/cds-loading-neighbors" node scripts/loading-coverage-smoke.mjs "$base"
CDS_SKELETON_EVIDENCE="$RUNNER_TEMP/cds-loading-lists" node scripts/list-loading-smoke.mjs "$base"
