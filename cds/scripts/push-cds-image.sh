#!/usr/bin/env bash
# GHCR can accept the layers but reject the manifest. Only that exact final
# diagnostic merits retrying the same local tag on this isolated runner.
set -euo pipefail
image=${1:?expected a fully qualified image tag}
log=$(mktemp "${RUNNER_TEMP:-/tmp}/cds-image-push.XXXXXX")
trap 'rm -f "$log"' EXIT
if docker push "$image" 2>&1 | tee "$log"; then
  exit 0
else
  status=("${PIPESTATUS[@]}")
fi
if (( status[1] != 0 )); then exit "${status[1]}"; fi
if [[ $(tail -n 1 "$log") != 'unknown blob' ]]; then exit "${status[0]}"; fi
echo "GHCR reported unknown blob. Retrying $image once in 2 seconds."
sleep 2
docker push "$image"
