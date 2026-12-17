#!/usr/bin/env bash
# MAP 视频专用发布目标。由 CDS 以同一 main 提交调用，与 MAP 主站和预览容器隔离。
set -Eeuo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/../../.."
case "${1:-check}" in
  check)
    bash -n "$here/cds-release.sh"
    test -s "$here/../src/film-renderer.ts"
    test -s "$here/../tests/film-renderer.test.ts"
    test -s "$here/film-smoke.mjs"
    if command -v node >/dev/null; then node --check "$here/film-smoke.mjs"; fi
    exit 0
    ;;
  deploy) ;;
  *) exit 2 ;;
esac
: "${CDS_COMMIT_SHA:?missing verified commit}"
test "$(git rev-parse HEAD)" = "$CDS_COMMIT_SHA"
test "${CDS_TARGET_ID:?}" = rt_3a828e6b658c
name=map-prd-agent-film-prod
label=org.miduo.map.film
network="$name-net"
key=/etc/map-film/key
test -s "$key"
test "$(stat -c '%u:%a' "$key")" = 0:400
image="ghcr.io/inernoro/prd_agent/prdagent-design-opendesign:sha-$CDS_COMMIT_SHA"
docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image"
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" = "$CDS_COMMIT_SHA"
image_id=$(docker image inspect --format '{{.Id}}' "$image")
limits=(--label "$label=$name" --cpus 2 --memory 3g --memory-swap 3g --pids-limit 256
  --read-only --cap-drop ALL --cap-add SETUID --cap-add SETGID
  --security-opt no-new-privileges --shm-size 128m --log-driver local --log-opt max-size=5m --log-opt max-file=2
  --tmpfs /tmp:rw,nosuid,nodev,size=768m,mode=1777
  --tmpfs /home/open-design:rw,nosuid,nodev,size=64m,uid=1001,gid=1001,mode=0700)
# 先以同一权限和限额离线做真实浏览器取帧和编码，无生产配置、密钥或影片。
docker run --rm "${limits[@]}" --network none --workdir /opt/map-design-runtime \
  "$image_id" node /opt/map-design-runtime/film-smoke.mjs
if ! docker network inspect "$network" >/dev/null 2>&1; then
  docker network create --label "$label=$name" "$network" >/dev/null
fi
test "$(docker network inspect --format '{{index .Labels "org.miduo.map.film"}}' "$network")" = "$name"
previous=""
if docker container inspect "$name" >/dev/null 2>&1; then
  test "$(docker inspect --format '{{index .Config.Labels "org.miduo.map.film"}}' "$name")" = "$name"
  previous="$name-previous-${CDS_RELEASE_ID:?}"
  docker rename "$name" "$previous"
fi
candidate=""
recover() {
  local rc=$?
  trap - EXIT
  if [ -n "$candidate" ]; then docker container rm -f "$candidate" >/dev/null || true; fi
  if [ -n "$previous" ]; then
    docker rename "$previous" "$name"
    docker start "$name" >/dev/null
  fi
  exit "$rc"
}
trap recover EXIT
if [ -n "$previous" ]; then docker stop --time 30 "$previous" >/dev/null; fi
candidate=$(docker run -d --name "$name" "${limits[@]}" --network "$network" --restart unless-stopped \
  --mount "type=bind,source=$key,target=/run/secrets/map-film-key,readonly" \
  -e MAP_FILM_ENDPOINT=wss://map.ebcone.net/api/quick-creation/film-renderer/connect \
  "$image_id" node --max-old-space-size=1024 /opt/map-design-runtime/dist/film-renderer.js)
for i in $(seq 1 30); do
  if docker logs --tail 8 "$candidate" 2>&1 | grep -Fq '[film-render] ready cos' &&
     curl --fail --silent --max-time 5 https://map.ebcone.net/api/quick-creation/film-renderer/health |
       grep -Eq '"transport"[[:space:]]*:[[:space:]]*"cos"'; then
    trap - EXIT
    if [ -n "$previous" ]; then docker container rm "$previous" >/dev/null; fi
    echo "MAP film renderer connected $CDS_COMMIT_SHA"
    exit 0
  fi
  sleep 2
done
echo 'MAP film renderer pairing failed' >&2
exit 1
