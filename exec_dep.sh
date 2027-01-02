#!/usr/bin/env sh
set -eu

# Installed on production hosts; local development keeps the existing behavior.
if [ "${PRD_AGENT_PRODUCTION_LOCK_HELD:-0}" != 1 ] && [ -x /usr/local/sbin/prd-agent-with-release-lock ]; then
  exec /usr/local/sbin/prd-agent-with-release-lock "$0" "$@"
fi

# 生产部署脚本：
# - 从 GitHub Release 下载 prd-admin dist 压缩包
# - 在稳定的 deploy/web/dist bind 根内离线校验并原子切换 current/previous
# - 固定版本必须从持久 Release 取得 ZIP、清单及 SHA256，验证后消费
# - 执行 docker-compose up -d（若系统仅有 docker compose，则自动回退）
#
# 依赖：curl + unzip（或 busybox unzip），以及 docker-compose
#
# 用法：
#   ./exec_dep.sh                # 一键部署 latest（兼容旧路径）
#   ./exec_dep.sh --commit <sha> # 部署不可变 commit 产物（后端 sha-<sha> + 前端 prd-admin-dist-sha-<sha>.zip）
#   ./exec_dep.sh --tag <tag>    # 部署不可变发布 tag 产物（后端 <tag> + 前端 prd-admin-dist-<tag>.zip）
#   ./exec_dep.sh --ref <ref>    # 部署 latest / sha-<sha> / <tag>
#   ./exec_dep.sh --skip-verify  # 跳过 sha256 校验（CDN 缓存不一致时使用）
#   SKIP_VERIFY=1 ./exec_dep.sh  # 同上，环境变量方式
#
# 可选环境变量：
#   - PRD_AGENT_RELEASE_MIN_FREE_MB：新增发布写入前的最低余量，默认 4096 MiB（已有产物只读核验不受此门禁影响）
#   - PRD_AGENT_RELEASE_REF：指定发布 ref（latest / sha-<commit> / <tag>）
#   - PRD_AGENT_DEPLOY_COMMIT：指定 commit，等价于 PRD_AGENT_RELEASE_REF=sha-<commit>
#   - PRD_AGENT_RELEASE_TAG：指定发布 tag，等价于 PRD_AGENT_RELEASE_REF=<tag>
#   - PRD_AGENT_RELEASE_INTENT_FILE：fast.sh 写入、exec_dep.sh 校验的同 commit 发布意图文件，默认 .prd-agent-release-intent.env
#   - PRD_AGENT_REQUIRE_FAST_INTENT=1：强制要求先跑 fast.sh 生成发布意图文件
#   - PRD_AGENT_IGNORE_FAST_INTENT=1：紧急场景忽略 fast.sh 发布意图文件漂移校验
#   - PRD_AGENT_REUSE_EXISTING_STATIC_DIST=1：复用现有 deploy/web/dist，不下载 prd-admin zip；仅用于后端/GW-only shadow 部署
#   - PRD_AGENT_API_IMAGE：覆盖后端镜像（默认按 REPO + 发布 ref 组装，并优先走 get.miduo.org 镜像代理）
#   - PRD_AGENT_LLMGW_IMAGE：覆盖独立 LLM 网关镜像（默认按 REPO + 发布 ref 组装；compose 已含 llmgw service，随 up 一起拉起）
#   - PRD_AGENT_DESIGN_OPENDESIGN_IMAGE：覆盖设计执行服务镜像（默认按 REPO + 发布 ref 组装，与 api 同批拉取）
#   - DESIGN_RUNTIME_API_KEY：api 与 design-opendesign 之间的内部密钥；.env 里没有时自动生成并写入，不打印
#   - DESIGN_ARTIFACT_PUBLIC_BASE_URL：设计服务回调 api 的公网基址，默认取 PRD_AGENT_PUBLIC_BASE_URL
#   - DESIGN_RUNTIME_READY_TIMEOUT_SECONDS：发布等待 design-opendesign 容器健康的上限，默认 420 秒
#   - API_PULL_TIMEOUT_SECONDS：发布镜像整批拉取总超时时间，默认 420 秒
#   - SKIP_API_PULL=1：跳过后端镜像拉取，仅更新静态站点并重建 compose
#   - REPO：覆盖 GitHub 仓库 owner/repo（默认尝试从 git remote 推断；推断失败则回退 inernoro/prd_agent）
#   - DIST_URL：直接指定静态 zip 下载地址（完全跳过 Release/Pages 逻辑）
#   - DIST_SHA256 / DIST_SHA256_URL：DIST_URL 对应的审计哈希或哈希文件；不可变发布必须提供其一
#   - PRD_AGENT_STATIC_ONLY_COMMIT：仅切换 MAP 静态站的完整 40 位 SHA；必须与 --commit 的运行时 SHA 成对校验
#   - PRD_AGENT_RELEASE_ASSET_BASE_URL：显式兼容固定 ref 的公开下载目录；默认使用持久 Release asset-ID API
#   - PAGES_BASE_URL：仅覆盖兼容 latest 的 GitHub Pages 根地址
#   - PRD_AGENT_PUBLIC_BASE_URL：发布后公网表面验收与网关返回 MAP 的权威根地址，必须显式配置
#   - MAP_CDS_SSO_ENABLED=false：显式停用正式站的 CDSIdentity 登录。已有站点配置始终优先。
#   - PRD_AGENT_API_SERVICE：正式 Compose 中的 API service 名，默认 api
#   - PRD_AGENT_ASSET_STORAGE_READINESS_INTERNAL_URL：API 容器内强制存储探针地址
#   - PRD_AGENT_ASSET_STORAGE_READINESS_ATTEMPTS / INTERVAL_SECONDS / TIMEOUT_SECONDS：存储发布门禁重试参数
#   - MAP_INDEX_MONGO_USER / MAP_INDEX_MONGO_PASSWORD / MAP_INDEX_MONGO_AUTH_DB：可选的建索引专用受限账号（createIndex + 读）；
#     不配时沿用运行中 api 容器的 MongoDB__ConnectionString。PRD_AGENT_MONGO_CONTAINER 覆盖 Mongo 容器名（默认 prdagent-mongodb）
#   - PRD_AGENT_RELEASE_EVIDENCE_DIR：不可覆盖的发布证据目录，默认 $HOME/prd-agent-release-evidence
#   - GITHUB_TOKEN：仅当 Release 资产为私有时需要（公开 Pages 下载不需要）
#   - LLMGW_GATE_BASE / GW_BASE：发布后网关探测使用的 serving base URL（形如 https://host/gw/v1）；
#     未设时由 PRD_AGENT_PUBLIC_BASE_URL + PRD_AGENT_PUBLIC_LLMGW_SERVING_BASE_PATH（默认 /llmgw/gw/v1）推出，发布后必跑带 key 的 serving probe
#   - LLMGW_GATE_KEY / GW_KEY：发布后网关探测使用的 X-Gateway-Key；未设时回退 .env 的 LLMGW_SERVE_KEY，三者皆空则拒绝发布
#   - LLMGW_POST_DEPLOY_SERVICE_KEY：发布后 D 层业务 smoke 使用的 scoped service key；
#     未设时兼容回退 LLMGW_GATE_KEY。
#   - LLMGW_POST_DEPLOY_PROTOCOL_CANARY_KEY：四协议 canary 使用的 scoped service key；
#     sourceSystem 应与 canary 请求的 X-Gateway-Source 一致。未设时兼容回退业务 smoke key。
#   - LLMGW_SERVE_BASE_URL：生产必须为 http://gateway，客户端会追加 /gw/v1/*，禁止 API 固定到单个 serving
#   - LLMGW_READINESS_ASSET_PROBE_KEY：生产深度 readiness 使用的稳定对象 key，必须存在
#   - LLMGW_GATE_HEALTH_SAMPLES：发布后 healthz 连续采样次数，默认 3
#   - LLMGW_GATE_HEALTH_INTERVAL_SECONDS：healthz 连续采样间隔秒数，默认 5
#   - LLMGW_GATE_SERVING_PROBE_SAMPLES：serving probe healthz 连续采样次数，默认跟随 LLMGW_GATE_HEALTH_SAMPLES
#   - LLMGW_GATE_SERVING_PROBE_INTERVAL_SECONDS：serving probe 连续采样间隔秒数，默认跟随 LLMGW_GATE_HEALTH_INTERVAL_SECONDS
#   - LLMGW_SERVING_PROBE_JSON_OUT / LLMGW_SERVING_PROBE_REPORT_MD：保存 post-deploy serving probe 证据
#   - LLMGW_RELEASE_FEATURES：本次发布启用的模型功能（逗号分隔）；兼容默认 defect-agent，显式 none 表示不交付模型功能；不检查未选 Agent
#   - LLMGW_GATE_RUN_SMOKE：发布后是否运行 gw-smoke.py（会真调模型）；显式给了探测 key 或业务 smoke key 时默认 1，否则默认 0
#   - LLMGW_GATE_SMOKE_TIMEOUT_SECONDS：gw-smoke.py 单请求超时，默认 120
#   - GW_SMOKE_JSON_OUT / GW_SMOKE_REPORT_MD：保存 post-deploy D 层 smoke 证据

SKIP_VERIFY="${SKIP_VERIFY:-}"
LLMGW_VERIFY_ONLY="${LLMGW_VERIFY_ONLY:-0}"
static_only_commit_raw="${PRD_AGENT_STATIC_ONLY_COMMIT:-}"
release_ref="${PRD_AGENT_RELEASE_REF:-}"
release_ref_type="ref"

print_usage() {
  cat <<'USAGE'
Usage:
  ./exec_dep.sh
  ./exec_dep.sh release
  ./exec_dep.sh --commit <40-char-sha>
  ./exec_dep.sh --tag <tag>
  ./exec_dep.sh --ref <latest|sha-commit|tag>
  PRD_AGENT_STATIC_ONLY_COMMIT=<static-sha> LLMGW_VERIFY_ONLY=1 SKIP_API_PULL=1 \
    DIST_URL=<zip-url> DIST_SHA256=<sha256> ./exec_dep.sh --commit <runtime-sha>

Compatibility:
  ./exec_dep.sh release continues to deploy latest. Prefer an immutable --commit for audited production releases.
USAGE
}

if [ -z "$release_ref" ] && [ -n "${PRD_AGENT_DEPLOY_COMMIT:-}" ]; then
  release_ref="$PRD_AGENT_DEPLOY_COMMIT"
  release_ref_type="commit"
fi
if [ -z "$release_ref" ] && [ -n "${PRD_AGENT_RELEASE_TAG:-}" ]; then
  release_ref="$PRD_AGENT_RELEASE_TAG"
  release_ref_type="tag"
fi

pos_index=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      print_usage
      exit 0
      ;;
    --skip-verify)
      SKIP_VERIFY=1
      ;;
    --commit)
      shift
      if [ "$#" -eq 0 ]; then
        echo "ERROR: --commit 需要一个 commit sha" >&2
        exit 1
      fi
      release_ref="$1"
      release_ref_type="commit"
      ;;
    --commit=*)
      release_ref="${1#--commit=}"
      release_ref_type="commit"
      ;;
    --tag)
      shift
      if [ "$#" -eq 0 ]; then
        echo "ERROR: --tag 需要一个发布 tag" >&2
        exit 1
      fi
      release_ref="$1"
      release_ref_type="tag"
      ;;
    --tag=*)
      release_ref="${1#--tag=}"
      release_ref_type="tag"
      ;;
    --ref)
      shift
      if [ "$#" -eq 0 ]; then
        echo "ERROR: --ref 需要一个发布 ref" >&2
        exit 1
      fi
      release_ref="$1"
      release_ref_type="ref"
      ;;
    --ref=*)
      release_ref="${1#--ref=}"
      release_ref_type="ref"
      ;;
    --repo)
      shift
      if [ "$#" -eq 0 ]; then
        echo "ERROR: --repo 需要 owner/repo" >&2
        exit 1
      fi
      REPO="$1"
      ;;
    --repo=*)
      REPO="${1#--repo=}"
      ;;
    --*)
      echo "ERROR: 未识别参数：$1" >&2
      exit 1
      ;;
    *)
      pos_index=$((pos_index + 1))
      if [ "$pos_index" -eq 1 ] && [ "$1" = "release" ] && [ -z "$release_ref" ]; then
        release_ref="latest"
        release_ref_type="ref"
        echo "Compatibility: './exec_dep.sh release' deploys latest; prefer '--commit <40-char-sha>' for audited releases." >&2
      elif [ "$pos_index" -eq 1 ] && [ -z "$release_ref" ]; then
        release_ref="$1"
        release_ref_type="ref"
      elif [ "$pos_index" -le 2 ] && [ -z "${REPO:-}" ]; then
        REPO="$1"
      else
        echo "ERROR: 多余参数：$1" >&2
        exit 1
      fi
      ;;
  esac
  shift
done

if [ -z "$release_ref" ]; then
  release_ref="latest"
  release_ref_type="ref"
fi

normalize_commit_ref() {
  commit="$1"
  case "$commit" in
    sha-*)
      commit="${commit#sha-}"
      ;;
  esac
  lower_commit="$(printf '%s' "$commit" | tr 'A-F' 'a-f')"
  if printf '%s' "$lower_commit" | grep -Eq '^[0-9a-f]{40}$'; then
    printf 'sha-%s' "$lower_commit"
    return 0
  fi

  echo "ERROR: commit ref 必须是完整 40 位 SHA 或 sha-<40位SHA>，不能使用短 SHA：$1" >&2
  return 1
}

normalize_ref() {
  raw="$1"
  ref_type="$2"
  case "$ref_type" in
    commit)
      normalize_commit_ref "$raw"
      return $?
      ;;
    tag)
      if printf '%s' "$raw" | grep -Eq '^[A-Za-z0-9._-]+$'; then
        printf '%s' "$raw"
        return 0
      fi
      echo "ERROR: 发布 tag 只能包含 A-Z/a-z/0-9/._-：$raw" >&2
      return 1
      ;;
  esac

  case "$raw" in
    latest)
      printf '%s' "latest"
      return 0
      ;;
    sha-*)
      normalize_commit_ref "$raw"
      return $?
      ;;
  esac

  lower_raw="$(printf '%s' "$raw" | tr 'A-F' 'a-f')"
  if printf '%s' "$lower_raw" | grep -Eq '^[0-9a-f]{7,40}$'; then
    echo "ERROR: 十六进制 ref 存在歧义。部署 commit 请用 --commit <40位SHA>，部署 tag 请用 --tag <tag>：$raw" >&2
    return 1
  fi

  if printf '%s' "$raw" | grep -Eq '^[A-Za-z0-9._-]+$'; then
    printf '%s' "$raw"
    return 0
  fi

  echo "ERROR: 发布 ref 只能是 latest、commit sha、sha-<commit> 或仅含 A-Z/a-z/0-9/._- 的 tag：$raw" >&2
  return 1
}

TAG="$(normalize_ref "$release_ref" "$release_ref_type")"
static_only_mode=0
static_commit=""
runtime_commit=""
static_artifact_tag="$TAG"
release_command_semantics="${release_ref_type}:${TAG}"
if [ -n "$(printf '%s' "$static_only_commit_raw" | xargs || true)" ]; then
  static_only_tag="$(normalize_commit_ref "$static_only_commit_raw")"
  static_commit="${static_only_tag#sha-}"
  case "$TAG" in
    sha-*) runtime_commit="${TAG#sha-}" ;;
    *)
      echo "ERROR: PRD_AGENT_STATIC_ONLY_COMMIT requires --commit <runtime-sha>" >&2
      exit 1
      ;;
  esac
  if [ "$static_commit" = "$runtime_commit" ]; then
    echo "ERROR: static-only release requires different static and runtime commits; use the existing --commit flow for one SHA" >&2
    exit 1
  fi
  static_only_mode=1
  static_artifact_tag="$static_only_tag"
  release_command_semantics="static-only:${static_only_tag}@runtime:${TAG}"
  echo "Deploy target: static-only static=$static_only_tag runtime=$TAG"
fi
if [ "$TAG" = "latest" ]; then
  echo "Deploy target: latest"
else
  echo "Deploy target: immutable ref $TAG"
fi

# Reuse the existing disk admission helper before downloads, image pulls, or
# configuration rewrites. Help and existing-artifact verification stay usable.
if [ "$LLMGW_VERIFY_ONLY" != "1" ] || [ "$static_only_mode" = "1" ] || \
   [ "${PRD_AGENT_REUSE_EXISTING_STATIC_DIST:-0}" != "1" ] || [ "${SKIP_API_PULL:-0}" != "1" ]; then
  if [ ! -f scripts/llmgw-disk-space-guard.sh ]; then
    echo "ERROR: missing scripts/llmgw-disk-space-guard.sh" >&2
    exit 1
  fi
  sh scripts/llmgw-disk-space-guard.sh "$PWD" "${PRD_AGENT_RELEASE_MIN_FREE_MB:-4096}" "production release"
fi

# 兼容两种方式传 repo：
# - 环境变量：export REPO="owner/repo"
# - 参数：./exec_dep.sh --ref <ref> --repo owner/repo
REPO="${REPO:-}"

# 若未显式提供 REPO，尝试从当前目录的 git remote 推断（通常无需手填）
if [ -z "$REPO" ] && command -v git >/dev/null 2>&1; then
  origin="$(git config --get remote.origin.url 2>/dev/null || true)"
  case "$origin" in
    git@github.com:*)
      REPO="${origin#git@github.com:}"
      REPO="${REPO%.git}"
      ;;
    https://github.com/*)
      REPO="${origin#https://github.com/}"
      REPO="${REPO%.git}"
      ;;
  esac
fi

if [ -z "$REPO" ]; then
  # 支持“从任何地方下载源码 zip 后直接跑”：没有 git remote 就回退默认仓库
  REPO="inernoro/prd_agent"
fi

OWNER="${REPO%%/*}"
REPO_NAME="${REPO##*/}"

default_api_image="get.miduo.org/ghcr.io/${OWNER}/${REPO_NAME}/prdagent-server:${TAG}"
default_llmgw_image="get.miduo.org/ghcr.io/${OWNER}/${REPO_NAME}/prdagent-llmgw:${TAG}"
default_llmgw_serve_image="get.miduo.org/ghcr.io/${OWNER}/${REPO_NAME}/prdagent-llmgw-serve:${TAG}"
default_llmgw_web_image="get.miduo.org/ghcr.io/${OWNER}/${REPO_NAME}/prdagent-llmgw-web:${TAG}"
default_design_opendesign_image="get.miduo.org/ghcr.io/${OWNER}/${REPO_NAME}/prdagent-design-opendesign:${TAG}"

if [ "$release_ref_type" = "commit" ] && [ "${PRD_AGENT_ALLOW_IMAGE_OVERRIDE:-0}" != "1" ]; then
  if [ -n "${PRD_AGENT_API_IMAGE:-}${PRD_AGENT_LLMGW_IMAGE:-}${PRD_AGENT_LLMGW_SERVE_IMAGE:-}${PRD_AGENT_LLMGW_WEB_IMAGE:-}${PRD_AGENT_DESIGN_OPENDESIGN_IMAGE:-}" ]; then
    echo "WARN: --commit 发布默认忽略 PRD_AGENT_*_IMAGE 覆盖，确保五个镜像钉到 ${TAG}；如确需覆盖请设置 PRD_AGENT_ALLOW_IMAGE_OVERRIDE=1" >&2
  fi
  export PRD_AGENT_API_IMAGE="$default_api_image"
  export PRD_AGENT_LLMGW_IMAGE="$default_llmgw_image"
  export PRD_AGENT_LLMGW_SERVE_IMAGE="$default_llmgw_serve_image"
  export PRD_AGENT_LLMGW_WEB_IMAGE="$default_llmgw_web_image"
  export PRD_AGENT_DESIGN_OPENDESIGN_IMAGE="$default_design_opendesign_image"
fi

# 默认后端镜像。latest 兼容旧部署；指定 ref 时钉到不可变 tag，避免 latest 竞态。
if [ -z "${PRD_AGENT_API_IMAGE:-}" ]; then
  export PRD_AGENT_API_IMAGE="$default_api_image"
fi

# 默认独立 LLM 网关镜像（控制台 llmgw/console-api，自包含 ASP.NET 服务，监听 8090，提供 /gw/healthz、
# /gw/auth/login、/gw/logs）。llmgw/console-api 已是独立项目（CI branch-image 构建 prdagent-llmgw 镜像），
# 故默认必须指向 prdagent-llmgw:<发布ref>，不能复用 api 镜像——否则 llmgw 服务会错跑
# PrdAgent.Api.dll、/gw/* 端点全缺。指定 --commit 时也必须钉到同一个 sha ref，避免
# api 是不可变版本而 GW 三容器仍漂在 latest。
if [ -z "${PRD_AGENT_LLMGW_IMAGE:-}" ]; then
  export PRD_AGENT_LLMGW_IMAGE="$default_llmgw_image"
fi

# 默认 LLM serving 网关镜像（llmgw-serve，DI 承载 LlmGateway/ModelResolver，监听 8091，暴露 /gw/v1/*）。
# compose 现在随 up 一起拉起 llmgw-serve；docker-compose.yml 默认直连 ghcr.io，需代理的主机会绕过
# get.miduo.org 预拉/超时路径而卡住或失败，故这里照 PRD_AGENT_LLMGW_IMAGE 范式钉到镜像源。
if [ -z "${PRD_AGENT_LLMGW_SERVE_IMAGE:-}" ]; then
  export PRD_AGENT_LLMGW_SERVE_IMAGE="$default_llmgw_serve_image"
fi

# 默认 LLM 网关前端静态站镜像（llmgw-web，nginx 托管控制台构建产物）。同样随 compose up 拉起，
# 默认直连 ghcr.io，需代理主机会卡住，故一并钉到 get.miduo.org 镜像源。
if [ -z "${PRD_AGENT_LLMGW_WEB_IMAGE:-}" ]; then
  export PRD_AGENT_LLMGW_WEB_IMAGE="$default_llmgw_web_image"
fi

# 设计执行服务镜像（design-opendesign）。main 的每个提交都会构建 sha-<commit>，与 api 钉同一个 ref。
if [ -z "${PRD_AGENT_DESIGN_OPENDESIGN_IMAGE:-}" ]; then
  export PRD_AGENT_DESIGN_OPENDESIGN_IMAGE="$default_design_opendesign_image"
fi

intent_value() {
  intent_key="$1"
  intent_file="$2"
  awk -F= -v key="$intent_key" '$1 == key { print substr($0, index($0, "=") + 1); exit }' "$intent_file"
}

check_fast_release_intent() {
  release_intent_file="${PRD_AGENT_RELEASE_INTENT_FILE:-.prd-agent-release-intent.env}"
  if [ -z "$release_intent_file" ]; then
    echo "Release intent: disabled (PRD_AGENT_RELEASE_INTENT_FILE empty)"
    return 0
  fi
  if [ "${PRD_AGENT_IGNORE_FAST_INTENT:-}" = "1" ]; then
    echo "WARN: Release intent check skipped because PRD_AGENT_IGNORE_FAST_INTENT=1" >&2
    return 0
  fi
  if [ ! -f "$release_intent_file" ]; then
    if [ "${PRD_AGENT_REQUIRE_FAST_INTENT:-}" = "1" ]; then
      echo "ERROR: PRD_AGENT_REQUIRE_FAST_INTENT=1 but release intent file is missing: $release_intent_file" >&2
      echo "       先运行 ./fast.sh --commit <40位SHA>，再用同一个 commit 运行 ./exec_dep.sh --commit <40位SHA>。" >&2
      exit 1
    fi
    echo "Release intent: none ($release_intent_file not found); exec_dep.sh will deploy requested ref directly"
    return 0
  fi

  intent_tag="$(intent_value RELEASE_TAG "$release_intent_file")"
  intent_repo="$(intent_value REPO "$release_intent_file")"
  if [ -z "$intent_tag" ] || [ -z "$intent_repo" ]; then
    echo "ERROR: release intent file is invalid: $release_intent_file" >&2
    echo "       缺少 RELEASE_TAG 或 REPO；请重新运行 ./fast.sh --commit <40位SHA>。" >&2
    exit 1
  fi
  if [ "$intent_tag" != "$TAG" ]; then
    echo "ERROR: fast.sh / exec_dep.sh release ref mismatch." >&2
    echo "       fast.sh warmed:  $intent_tag" >&2
    echo "       exec_dep wants: $TAG" >&2
    echo "       必须用同一个 commit/tag 重新运行两步；紧急绕过需显式 PRD_AGENT_IGNORE_FAST_INTENT=1。" >&2
    exit 1
  fi
  if [ "$intent_repo" != "$REPO" ]; then
    echo "ERROR: fast.sh / exec_dep.sh repo mismatch." >&2
    echo "       fast.sh repo:   $intent_repo" >&2
    echo "       exec_dep repo:  $REPO" >&2
    echo "       必须用同一个 REPO 重新运行两步；紧急绕过需显式 PRD_AGENT_IGNORE_FAST_INTENT=1。" >&2
    exit 1
  fi

  check_intent_image_match() {
    image_key="$1"
    actual_image="$2"
    intent_image="$(intent_value "$image_key" "$release_intent_file")"
    if [ -z "$intent_image" ]; then
      echo "ERROR: release intent file is invalid: $release_intent_file" >&2
      echo "       缺少 $image_key；请重新运行 ./fast.sh --commit <40位SHA>。" >&2
      exit 1
    fi
    if [ "$intent_image" != "$actual_image" ]; then
      echo "ERROR: fast.sh / exec_dep.sh image mismatch: $image_key" >&2
      echo "       fast.sh warmed:  $intent_image" >&2
      echo "       exec_dep wants: $actual_image" >&2
      echo "       必须用同一个 commit/tag 重新运行两步；紧急绕过需显式 PRD_AGENT_IGNORE_FAST_INTENT=1。" >&2
      exit 1
    fi
  }

  check_intent_image_match PRD_AGENT_API_IMAGE "$PRD_AGENT_API_IMAGE"
  check_intent_image_match PRD_AGENT_LLMGW_IMAGE "$PRD_AGENT_LLMGW_IMAGE"
  check_intent_image_match PRD_AGENT_LLMGW_SERVE_IMAGE "$PRD_AGENT_LLMGW_SERVE_IMAGE"
  check_intent_image_match PRD_AGENT_LLMGW_WEB_IMAGE "$PRD_AGENT_LLMGW_WEB_IMAGE"
  check_intent_image_match PRD_AGENT_DESIGN_OPENDESIGN_IMAGE "$PRD_AGENT_DESIGN_OPENDESIGN_IMAGE"

  echo "Release intent: matched fast.sh warmup (tag=$TAG repo=$REPO)"
}

persist_release_image_pins() {
  persist_images="${PRD_AGENT_PERSIST_IMAGE_PINS:-1}"
  if [ "$persist_images" = "0" ] || [ "$persist_images" = "false" ]; then
    echo "Release image pins: env persistence disabled"
    return
  fi

  dotenv_file="${PRD_AGENT_DOTENV_FILE:-.env}"
  dotenv_dir="$(dirname -- "$dotenv_file")"
  if [ ! -d "$dotenv_dir" ]; then
    echo "WARN: release image pins not persisted because env directory is missing: $dotenv_dir" >&2
    return
  fi

  DOTENV_FILE="$dotenv_file" \
  PRD_AGENT_API_IMAGE_VALUE="$PRD_AGENT_API_IMAGE" \
  PRD_AGENT_LLMGW_IMAGE_VALUE="$PRD_AGENT_LLMGW_IMAGE" \
  PRD_AGENT_LLMGW_SERVE_IMAGE_VALUE="$PRD_AGENT_LLMGW_SERVE_IMAGE" \
  PRD_AGENT_LLMGW_WEB_IMAGE_VALUE="$PRD_AGENT_LLMGW_WEB_IMAGE" \
  PRD_AGENT_DESIGN_OPENDESIGN_IMAGE_VALUE="$PRD_AGENT_DESIGN_OPENDESIGN_IMAGE" \
  python3 - <<'PY'
import os
import re
import tempfile
from pathlib import Path

env_path = Path(os.environ["DOTENV_FILE"])
updates = {
    "PRD_AGENT_API_IMAGE": os.environ["PRD_AGENT_API_IMAGE_VALUE"],
    "PRD_AGENT_LLMGW_IMAGE": os.environ["PRD_AGENT_LLMGW_IMAGE_VALUE"],
    "PRD_AGENT_LLMGW_SERVE_IMAGE": os.environ["PRD_AGENT_LLMGW_SERVE_IMAGE_VALUE"],
    "PRD_AGENT_LLMGW_WEB_IMAGE": os.environ["PRD_AGENT_LLMGW_WEB_IMAGE_VALUE"],
    "PRD_AGENT_DESIGN_OPENDESIGN_IMAGE": os.environ["PRD_AGENT_DESIGN_OPENDESIGN_IMAGE_VALUE"],
}

lines = env_path.read_text(encoding="utf-8").splitlines() if env_path.exists() else []
seen = {key: False for key in updates}
out = []
pattern = re.compile(r"^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$")

for line in lines:
    match = pattern.match(line)
    if match and match.group(3) in updates:
        key = match.group(3)
        out.append(f"{match.group(1)}{match.group(2) or ''}{key}={updates[key]}")
        seen[key] = True
    else:
        out.append(line)

if out and out[-1] != "":
    out.append("")
for key, value in updates.items():
    if not seen[key]:
        out.append(f"{key}={value}")

tmp_path = None
try:
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=env_path.parent, prefix=f".{env_path.name}.pins-", delete=False
    ) as output:
        tmp_path = Path(output.name)
        output.write("\n".join(out) + "\n")
    os.replace(tmp_path, env_path)
finally:
    if tmp_path is not None:
        tmp_path.unlink(missing_ok=True)
PY
  echo "Release image pins: persisted to $dotenv_file"
}

read_dotenv_value() {
  dotenv_key="$1"
  dotenv_file="${PRD_AGENT_DOTENV_FILE:-.env}"
  if [ ! -f "$dotenv_file" ]; then
    return 0
  fi
  awk -v key="$dotenv_key" '
    {
      line=$0
      sub(/\r$/, "", line)
      sub(/^[[:space:]]*export[[:space:]]+/, "", line)
      if (line ~ "^[[:space:]]*" key "[[:space:]]*=") {
        sub("^[[:space:]]*" key "[[:space:]]*=", "", line)
        sub(/^[[:space:]]+/, "", line)
        sub(/[[:space:]]+$/, "", line)
        if ((line ~ /^".*"$/) || (line ~ /^'\''.*'\''$/)) {
          line=substr(line, 2, length(line)-2)
        }
        print line
        exit
      }
    }
  ' "$dotenv_file"
}

config_value() {
  for config_key in "$@"; do
    eval "config_current=\${$config_key:-}"
    if [ -n "$config_current" ]; then
      printf '%s' "$config_current"
      return 0
    fi
    config_current="$(read_dotenv_value "$config_key")"
    if [ -n "$config_current" ]; then
      printf '%s' "$config_current"
      return 0
    fi
  done
  return 0
}

check_fast_release_intent

validate_static_only_release_contract() {
  [ "$static_only_mode" = "1" ] || return 0
  if [ "$LLMGW_VERIFY_ONLY" != "1" ] || [ "${SKIP_API_PULL:-}" != "1" ]; then
    echo "ERROR: static-only release requires LLMGW_VERIFY_ONLY=1 and SKIP_API_PULL=1" >&2
    exit 1
  fi
  if [ "${PRD_AGENT_ALLOW_IMAGE_OVERRIDE:-0}" = "1" ]; then
    echo "ERROR: static-only release cannot override runtime image identities" >&2
    exit 1
  fi
  if [ -n "${SKIP_VERIFY:-}" ] || [ -n "${PRD_AGENT_IGNORE_FAST_INTENT:-}" ]; then
    echo "ERROR: static-only release cannot skip artifact verification or fast intent validation" >&2
    exit 1
  fi
  case "$(printf '%s' "${PRD_AGENT_REUSE_EXISTING_STATIC_DIST:-0}" | tr 'A-Z' 'a-z' | xargs || true)" in
    1|true|yes)
      echo "ERROR: static-only release cannot reuse the existing static distribution" >&2
      exit 1
      ;;
  esac
  if [ -z "${DIST_URL:-}" ] || [ -z "${DIST_SHA256:-}" ]; then
    echo "ERROR: static-only release requires an audited DIST_URL and DIST_SHA256 for the static commit" >&2
    exit 1
  fi
  static_dotenv_file="${PRD_AGENT_DOTENV_FILE:-}"
  static_project_directory="${PRD_AGENT_COMPOSE_PROJECT_DIRECTORY:-}"
  case "$static_dotenv_file" in
    /*) ;;
    *)
      echo "ERROR: static-only release requires an absolute PRD_AGENT_DOTENV_FILE" >&2
      exit 1
      ;;
  esac
  case "$static_project_directory" in
    /*) ;;
    *)
      echo "ERROR: static-only release requires an absolute PRD_AGENT_COMPOSE_PROJECT_DIRECTORY" >&2
      exit 1
      ;;
  esac
  if [ ! -f "$static_dotenv_file" ] || [ ! -d "$static_project_directory" ]; then
    echo "ERROR: static-only release requires the existing production env file and compose project directory" >&2
    exit 1
  fi
  normalized_dist_sha="$(printf '%s' "$DIST_SHA256" | tr 'A-F' 'a-f' | xargs || true)"
  if ! printf '%s' "$normalized_dist_sha" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "ERROR: static-only DIST_SHA256 must contain exactly 64 hexadecimal characters" >&2
    exit 1
  fi
  release_intent_file="${PRD_AGENT_RELEASE_INTENT_FILE:-.prd-agent-release-intent.env}"
  if [ -z "$release_intent_file" ] || [ ! -f "$release_intent_file" ]; then
    echo "ERROR: static-only release requires the fast.sh intent for runtime $TAG" >&2
    exit 1
  fi
  echo "Static-only contract: verified static=$static_artifact_tag runtime=$TAG"
}
validate_static_only_release_contract

if command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="docker-compose"
elif command -v docker >/dev/null 2>&1; then
  COMPOSE="docker compose"
else
  echo "ERROR: 未找到 docker-compose 或 docker 命令" >&2
  exit 1
fi

compose_dotenv_file="${PRD_AGENT_DOTENV_FILE:-.env}"
compose_project_directory="${PRD_AGENT_COMPOSE_PROJECT_DIRECTORY:-}"

# 仅为已在 CDSIdentity 登记的 MAP 正式目标提供整组公开参数。
# 发布元数据来自 CDS，不能从请求头、分支域名或其他项目推断信任关系。
configure_map_production_login() {
  [ "${CDS_PROJECT_ID:-}" = "prd-agent" ] || return 0
  [ "${CDS_TARGET_ID:-}" = "rt_map_prod_managed_20260720" ] || return 0
  [ "${PRD_AGENT_PUBLIC_BASE_URL%/}" = "https://map.ebcone.net" ] || return 0

  # 即便是空值、显式关闭或只配置了部分参数，也不能与另一套登记混用。
  if [ -n "${MAP_CDS_SSO_ENABLED+x}${MAP_CDS_SSO_ISSUER+x}${MAP_CDS_SSO_CLIENT_ID+x}${MAP_CDS_SSO_REDIRECT_URI+x}${MapLogin__Origin+x}" ]; then
    return 0
  fi
  # 未指定可检查的文件时，Compose 可能隐式读取其他文件，保持其现有行为。
  [ -f "$compose_dotenv_file" ] || return 0
  if grep -Eq '^[^#]*(MAP_CDS_SSO_|MapLogin__Origin)' "$compose_dotenv_file"; then
    return 0
  elif [ "$?" -ne 1 ]; then
    echo "ERROR: 无法核对 MAP 登录配置，请检查发布环境文件的读取权限。" >&2
    return 1
  fi
  export MAP_CDS_SSO_ENABLED=true
  export MAP_CDS_SSO_ISSUER=https://cds.miduo.org/api/oidc
  export MAP_CDS_SSO_CLIENT_ID=cds-site:project:prd-agent
  export MAP_CDS_SSO_REDIRECT_URI="${PRD_AGENT_PUBLIC_BASE_URL%/}/api/v1/auth/cds/callback"
  echo "MAP 登录使用已登记的正式站 CDSIdentity 配置。"
}

# Keep host logging policy even for a rollback to a release without Compose limits.
if [ -f /etc/prd-agent/compose.logging.yml ]; then
  case ":${COMPOSE_FILE:-}:" in
    *:/etc/prd-agent/compose.logging.yml:*) ;;
    *) export COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.yml}:/etc/prd-agent/compose.logging.yml" ;;
  esac
fi
compose_run() {
  if [ -n "$compose_project_directory" ]; then
    set -- --project-directory "$compose_project_directory" "$@"
  fi
  if [ -f "$compose_dotenv_file" ]; then
    if [ "$COMPOSE" = "docker-compose" ]; then
      docker-compose --env-file "$compose_dotenv_file" "$@"
    else
      docker compose --env-file "$compose_dotenv_file" "$@"
    fi
    return
  fi

  if [ "$COMPOSE" = "docker-compose" ]; then
    docker-compose "$@"
  else
    docker compose "$@"
  fi
}

# 生产 Compose identity 必须与 release worktree 目录名无关。否则从
# prd_agent_release_<sha> 执行时会创建另一套 project，审计脚本也会找错 Mongo。
compose_project_name="${PRD_AGENT_COMPOSE_PROJECT_NAME:-${COMPOSE_PROJECT_NAME:-prd_agent}}"
if ! printf '%s' "$compose_project_name" | grep -Eq '^[a-zA-Z0-9][a-zA-Z0-9_.-]*$'; then
  echo "ERROR: invalid Compose project name: $compose_project_name" >&2
  exit 1
fi
export COMPOSE_PROJECT_NAME="$compose_project_name"

if [ -z "$(printf '%s' "${PRD_AGENT_PUBLIC_BASE_URL:-}" | xargs || true)" ]; then
  echo "ERROR: PRD_AGENT_PUBLIC_BASE_URL is required for production deployment" >&2
  exit 1
fi
# 同一份部署输入同时驱动公网验收和 LLM Gateway 返回入口，避免两个地址各自漂移。
export LLMGW_MAP_HOME_URL="${LLMGW_MAP_HOME_URL:-$PRD_AGENT_PUBLIC_BASE_URL}"
# .env 里显式配置的回调基址优先（shell 导出的值会盖过 compose 的 --env-file，所以先读出来再兜底）。
DESIGN_ARTIFACT_PUBLIC_BASE_URL="$(config_value DESIGN_ARTIFACT_PUBLIC_BASE_URL)"
export DESIGN_ARTIFACT_PUBLIC_BASE_URL="${DESIGN_ARTIFACT_PUBLIC_BASE_URL:-$PRD_AGENT_PUBLIC_BASE_URL}"
echo "Compose project: $COMPOSE_PROJECT_NAME"

if [ ! -x scripts/llmgw-prod-topology-preflight.sh ]; then
  echo "ERROR: missing executable scripts/llmgw-prod-topology-preflight.sh" >&2
  exit 1
fi
scripts/llmgw-prod-topology-preflight.sh

# api 与 design-opendesign 之间的内部密钥：没人需要知道它的值。shell 或 .env 里已有就原样使用；
# 都没有时生成一把写进 .env（只追加这一行，不打印值），之后每次发布沿用同一把。
ensure_design_runtime_api_key() {
  key_dotenv_file="${PRD_AGENT_DOTENV_FILE:-.env}"
  if [ -n "${DESIGN_RUNTIME_API_KEY:-}" ] || [ -n "$(read_dotenv_value DESIGN_RUNTIME_API_KEY)" ]; then
    # 继续收紧历史环境文件权限。后续镜像锁定写入也始终使用私有临时文件。
    if [ -f "$key_dotenv_file" ] && [ -n "$(read_dotenv_value DESIGN_RUNTIME_API_KEY)" ]; then
      chmod 600 "$key_dotenv_file"
    fi
    echo "Design runtime key: configured"
    return 0
  fi
  key_dotenv_dir="$(dirname -- "$key_dotenv_file")"
  if [ ! -d "$key_dotenv_dir" ]; then
    echo "ERROR: DESIGN_RUNTIME_API_KEY 未配置，且 env 目录不存在，无法自动生成：$key_dotenv_dir" >&2
    exit 1
  fi
  generated_key="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
  if [ -z "$generated_key" ]; then
    echo "ERROR: DESIGN_RUNTIME_API_KEY 自动生成失败（python3 secrets 不可用）" >&2
    exit 1
  fi
  if [ ! -f "$key_dotenv_file" ]; then
    (umask 077 && : > "$key_dotenv_file")
  fi
  printf '\nDESIGN_RUNTIME_API_KEY=%s\n' "$generated_key" >> "$key_dotenv_file"
  generated_key=""
  # 带密钥的环境文件只允许属主读写。
  chmod 600 "$key_dotenv_file"
  echo "Design runtime key: generated and saved to $key_dotenv_file (value not printed)"
}
if [ ! -f scripts/lib/static-release.sh ]; then
  echo "ERROR: missing scripts/lib/static-release.sh" >&2
  exit 1
fi
# shellcheck source=scripts/lib/static-release.sh
. scripts/lib/static-release.sh
if [ ! -f scripts/lib/gateway-bind-mount.sh ]; then
  echo "ERROR: missing scripts/lib/gateway-bind-mount.sh" >&2
  exit 1
fi
# shellcheck source=scripts/lib/gateway-bind-mount.sh
. scripts/lib/gateway-bind-mount.sh

tmp_dir="$(mktemp -d)"
release_started_at="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
release_evidence_id="$(date -u '+%Y%m%dT%H%M%SZ')_${TAG}_$$"
release_evidence_dir="${PRD_AGENT_RELEASE_EVIDENCE_DIR:-${HOME:-.}/prd-agent-release-evidence}"
release_evidence_file="$release_evidence_dir/${release_evidence_id}.json"
# Keep full safe response metadata beside the existing release evidence, outside
# temporary staging; CDS console summaries may truncate individual log lines.
export PRD_AGENT_ARTIFACT_AUDIT_PATH="$release_evidence_dir/${release_evidence_id}.artifact-audit.jsonl"
export PRD_AGENT_ARTIFACT_AUDIT_REQUEST_ID="$release_evidence_id"
public_smoke_json="$tmp_dir/public-surface.json"
rollback_smoke_json="$tmp_dir/public-surface-rollback.json"
gateway_readiness_baseline="$tmp_dir/gateway-readiness-before.json"
runtime_rollback_dir="$tmp_dir/runtime-rollback"
asset_readiness_baseline="$tmp_dir/asset-storage-readiness-before.json"
force_external=0
if [ "${CDS_RELEASE_FORCE_EXTERNAL:-0}" = "1" ]; then
  force_external=1
  echo "WARN: 强制发布已启用，外部业务依赖故障会记为警告。"
fi
asset_storage_readiness_json="$tmp_dir/asset-storage-readiness.json"
static_staging_dir=""
static_release_id=""
static_release_target=""
static_rollback_target=""
compose_started=0
release_relay=""
relay_serving=0
relay_drained=1
apps_replaced=0
handoff_commit=""
case "$TAG" in sha-*) handoff_commit="${TAG#sha-}" ;; esac
gateway_config_synced=0
release_completed=0
release_failure_stage="initialization"
release_rollback_result="not-needed"
asset_url=""
manifest_url=""
zip_path=""
expected=""
artifact_checksum_verified=0
gateway_service="${PRD_AGENT_GATEWAY_SERVICE:-gateway}"
api_service="${PRD_AGENT_API_SERVICE:-api}"
gateway_container_id="$(compose_run ps -q "$gateway_service" 2>/dev/null | head -n 1)"
active_static_root="deploy/web/dist"
active_nginx_conf_root="deploy/nginx/conf.d"
if [ -n "$gateway_container_id" ]; then
  mounted_static_root="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/usr/share/nginx/html"}}{{.Source}}{{end}}{{end}}' "$gateway_container_id" 2>/dev/null || true)"
  mounted_nginx_conf_root="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/etc/nginx/conf.d"}}{{.Source}}{{end}}{{end}}' "$gateway_container_id" 2>/dev/null || true)"
  if [ -n "$mounted_static_root" ]; then
    active_static_root="$mounted_static_root"
  fi
  if [ -n "$mounted_nginx_conf_root" ]; then
    active_nginx_conf_root="$mounted_nginx_conf_root"
  fi
fi
echo "Active gateway mounts: static=$active_static_root nginxConf=$active_nginx_conf_root"
static_before_mode="$(stat -c '%a' "$active_static_root" 2>/dev/null || true)"
static_before_owner="$(stat -c '%u:%g' "$active_static_root" 2>/dev/null || true)"
static_before_current="$(readlink "$active_static_root/current" 2>/dev/null || true)"
static_before_previous="$(readlink "$active_static_root/previous" 2>/dev/null || true)"
static_rollback_commit=""
runtime_identity_before_file="$tmp_dir/runtime-identity-before.txt"
static_only_dotenv_sha_before=""

file_sha256() {
  file_path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file_path" | awk '{print $1}'
  else
    shasum -a 256 "$file_path" | awk '{print $1}'
  fi
}

read_static_entry_commit() {
  static_root="$1"
  python3 - "$static_root/index.html" <<'PY'
import re
import sys
from html.parser import HTMLParser
from pathlib import Path

class Parser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []
    def handle_starttag(self, tag, attrs):
        values = {key.lower(): value or "" for key, value in attrs}
        if tag.lower() == "script" and values.get("src"):
            self.urls.append(values["src"])
        if tag.lower() == "link" and "stylesheet" in values.get("rel", "").lower() and values.get("href"):
            self.urls.append(values["href"])

parser = Parser()
parser.feed(Path(sys.argv[1]).read_text(encoding="utf-8"))
commits = {match.group(1).lower() for url in parser.urls for match in [re.search(r"([0-9a-fA-F]{40})", url)] if match}
if len(commits) != 1:
    raise SystemExit(f"expected exactly one commit in entry assets, found {len(commits)}")
print(commits.pop())
PY
}

capture_runtime_identity() {
  identity_output="$1"
  : > "$identity_output"
  for identity_service in api llmgw llmgw-serve llmgw-serve-b llmgw-web design-opendesign; do
    identity_container="$(compose_run ps -q "$identity_service" 2>/dev/null | head -n 1)"
    if [ -z "$identity_container" ]; then
      echo "ERROR: static-only release requires running service: $identity_service" >&2
      return 1
    fi
    identity_started="$(docker inspect --format '{{.State.StartedAt}}' "$identity_container" 2>/dev/null || true)"
    identity_revision="$(docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$identity_container" 2>/dev/null || true)"
    if [ -z "$identity_started" ] || [ "$identity_revision" != "$runtime_commit" ]; then
      echo "ERROR: static-only runtime identity mismatch for $identity_service" >&2
      return 1
    fi
    printf '%s\t%s\t%s\t%s\n' "$identity_service" "$identity_container" "$identity_started" "$identity_revision" >> "$identity_output"
  done
}

verify_static_only_gateway_config() {
  [ "$static_only_mode" = "1" ] || return 0
  candidate_conf="deploy/nginx/conf.d/branches/_standalone.conf"
  active_conf="$active_nginx_conf_root/branches/_standalone.conf"
  if [ ! -f "$candidate_conf" ] || [ ! -f "$active_conf" ]; then
    echo "ERROR: static-only release requires both candidate and active standalone nginx configs" >&2
    return 1
  fi
  candidate_conf_sha="$(file_sha256 "$candidate_conf")"
  active_conf_sha="$(file_sha256 "$active_conf")"
  if [ "$candidate_conf_sha" != "$active_conf_sha" ]; then
    echo "ERROR: static-only release refuses to overwrite a different active nginx configuration" >&2
    return 1
  fi
  if [ "$(readlink "$active_nginx_conf_root/default.conf" 2>/dev/null || true)" != "branches/_standalone.conf" ]; then
    echo "ERROR: static-only release requires the active gateway to use branches/_standalone.conf" >&2
    return 1
  fi
  echo "Static-only gateway config: unchanged and verified"
}

if [ "$static_only_mode" = "1" ]; then
  static_only_dotenv_sha_before="$(file_sha256 "$compose_dotenv_file")"
  verify_static_only_gateway_config
  if [ -L "$active_static_root/current" ]; then
    static_rollback_commit="$(read_static_entry_commit "$active_static_root/current")"
  else
    static_rollback_commit="$(read_static_entry_commit "$active_static_root")"
  fi
  capture_runtime_identity "$runtime_identity_before_file"
fi

write_release_evidence() {
  evidence_status="$1"
  evidence_failure_stage="$2"
  evidence_rollback_result="$3"
  if [ -e "$release_evidence_file" ]; then
    echo "Release evidence already written: $release_evidence_file"
    return 0
  fi
  python3 scripts/prd-agent-release-evidence.py \
    --out "$release_evidence_file" \
    --status "$evidence_status" \
    --release-ref "$TAG" \
    --started-at "$release_started_at" \
    --command-semantics "$release_command_semantics" \
    --release-pid "$$" \
    --asset-url "$asset_url" \
    --asset-file "$zip_path" \
    --expected-sha256 "$expected" \
    --checksum-verified "$artifact_checksum_verified" \
    --manifest-url "$manifest_url" \
    --static-root "$active_static_root/current" \
    --current-link "$active_static_root/current" \
    --previous-link "$active_static_root/previous" \
    --static-before-mode "$static_before_mode" \
    --static-before-owner "$static_before_owner" \
    --static-before-current "$static_before_current" \
    --static-before-previous "$static_before_previous" \
    --smoke-json "$public_smoke_json" \
    --rollback-smoke-json "$rollback_smoke_json" \
    --gateway-readiness-baseline "$gateway_readiness_baseline" \
    --force-external "$force_external" \
    --asset-storage-readiness-json "$asset_storage_readiness_json" \
    --gateway-bind-state "$GATEWAY_BIND_STATE" \
    --gateway-bind-reason "$GATEWAY_BIND_REASON" \
    --gateway-bind-initial-state "$GATEWAY_BIND_INITIAL_STATE" \
    --gateway-bind-initial-reason "$GATEWAY_BIND_INITIAL_REASON" \
    --gateway-bind-recreated "$GATEWAY_BIND_RECREATED" \
    --gateway-container-before "$GATEWAY_BIND_CONTAINER_BEFORE" \
    --gateway-container-after "$GATEWAY_BIND_CONTAINER_AFTER" \
    --gateway-host-static-target "$GATEWAY_BIND_HOST_STATIC_TARGET" \
    --gateway-container-static-target "$GATEWAY_BIND_CONTAINER_STATIC_TARGET" \
    --gateway-host-static-sha256 "$GATEWAY_BIND_HOST_STATIC_SHA" \
    --gateway-container-static-sha256 "$GATEWAY_BIND_CONTAINER_STATIC_SHA" \
    --gateway-host-nginx-sha256 "$GATEWAY_BIND_HOST_NGINX_SHA" \
    --gateway-container-nginx-sha256 "$GATEWAY_BIND_CONTAINER_NGINX_SHA" \
    --gateway-bind-initial-host-static-target "$GATEWAY_BIND_INITIAL_HOST_STATIC_TARGET" \
    --gateway-bind-initial-container-static-target "$GATEWAY_BIND_INITIAL_CONTAINER_STATIC_TARGET" \
    --gateway-bind-initial-host-static-sha256 "$GATEWAY_BIND_INITIAL_HOST_STATIC_SHA" \
    --gateway-bind-initial-container-static-sha256 "$GATEWAY_BIND_INITIAL_CONTAINER_STATIC_SHA" \
    --gateway-bind-initial-host-nginx-sha256 "$GATEWAY_BIND_INITIAL_HOST_NGINX_SHA" \
    --gateway-bind-initial-container-nginx-sha256 "$GATEWAY_BIND_INITIAL_CONTAINER_NGINX_SHA" \
    --failure-stage "$evidence_failure_stage" \
    --rollback-result "$evidence_rollback_result"
}

run_public_surface_smoke() {
  smoke_output="$1"
  smoke_attempts="${2:-${PRD_AGENT_PUBLIC_SMOKE_ATTEMPTS:-12}}"
  smoke_static_commit="${3:-}"
  smoke_runtime_commit="${4:-}"
  public_base="$PRD_AGENT_PUBLIC_BASE_URL"
  set -- python3 scripts/prd-agent-public-surface-smoke.py \
    --base "$public_base" \
    --api-health-path "${PRD_AGENT_PUBLIC_API_HEALTH_PATH:-/api/version}" \
    --root-health-path "${PRD_AGENT_PUBLIC_ROOT_HEALTH_PATH:-/health}" \
    --llmgw-page-path "${PRD_AGENT_PUBLIC_LLMGW_PAGE_PATH:-/llmgw/}" \
    --llmgw-console-health-path "${PRD_AGENT_PUBLIC_LLMGW_CONSOLE_HEALTH_PATH:-/llmgw/gw/healthz}" \
    --llmgw-serving-health-path "${PRD_AGENT_PUBLIC_LLMGW_SERVING_HEALTH_PATH:-/llmgw/gw/v1/healthz}" \
    --attempts "$smoke_attempts" \
    --interval "${PRD_AGENT_PUBLIC_SMOKE_INTERVAL_SECONDS:-5}" \
    --timeout "${PRD_AGENT_PUBLIC_SMOKE_TIMEOUT_SECONDS:-15}" \
    --json-out "$smoke_output"
  if [ -n "$smoke_static_commit" ] || [ -n "$smoke_runtime_commit" ]; then
    set -- "$@" --expect-static-commit "$smoke_static_commit" --expect-runtime-commit "$smoke_runtime_commit"
  else
    case "$TAG" in
      sha-*) set -- "$@" --expect-commit "${TAG#sha-}" ;;
    esac
  fi
  "$@"
}

run_asset_storage_readiness() {
  readiness_url="${PRD_AGENT_ASSET_STORAGE_READINESS_INTERNAL_URL:-http://localhost:8080/health/ready?force=true}"
  readiness_attempts="${PRD_AGENT_ASSET_STORAGE_READINESS_ATTEMPTS:-3}"
  readiness_interval="${PRD_AGENT_ASSET_STORAGE_READINESS_INTERVAL_SECONDS:-10}"
  readiness_timeout="${PRD_AGENT_ASSET_STORAGE_READINESS_TIMEOUT_SECONDS:-25}"
  readiness_attempt=1
  readiness_attempt_json="$tmp_dir/asset-storage-readiness-attempt.json"
  readiness_last_response_json="$tmp_dir/asset-storage-readiness-last-response.json"

  while [ "$readiness_attempt" -le "$readiness_attempts" ]; do
    if readiness_exec \
      curl --fail-with-body -sS --max-time "$readiness_timeout" "$readiness_url" \
      > "$readiness_attempt_json"; then
      mv "$readiness_attempt_json" "$asset_storage_readiness_json"
      echo "Asset storage readiness: PASS ($readiness_url)"
      return 0
    fi
    if [ -s "$readiness_attempt_json" ]; then
      mv "$readiness_attempt_json" "$readiness_last_response_json"
    fi
    if [ "$readiness_attempt" -ge "$readiness_attempts" ]; then
      break
    fi
    echo "Asset storage readiness retry $readiness_attempt/$readiness_attempts" >&2
    sleep "$readiness_interval"
    readiness_attempt=$((readiness_attempt + 1))
  done

  if [ -s "$readiness_last_response_json" ]; then
    mv "$readiness_last_response_json" "$asset_storage_readiness_json"
  else
    printf '{"status":"unhealthy","errorCode":"probe_request_failed","attempts":%s}\n' \
      "$readiness_attempts" > "$asset_storage_readiness_json"
  fi
  if python3 - "${asset_readiness_baseline:-}" "$asset_storage_readiness_json" "${force_external:-0}" <<'PY'
import json
import sys

def asset_failure(path):
    try:
        with open(path, encoding="utf-8") as stream:
            report = json.load(stream)
        code = str(report.get("errorCode") or "").lower()
        if "components" in report:
            checks = {item["name"]: item["ready"] for item in report["components"]}
            core_ready = checks.get("mongodb") is True and checks.get("redis") is True
            failed = {name for name, ready in checks.items() if ready is not True}
            return code if core_ready and failed == {"asset-storage"} and code == "asset_storage_unavailable" else ""
        # The older storage-only endpoint reports the explicit failing operation.
        return code if report.get("provider") and code in {
            "provider_mismatch", "write_failed", "internal_read_failed", "public_read_failed",
            "cleanup_failed", "probe_failed",
        } else ""
    except (OSError, ValueError, AttributeError, TypeError, KeyError):
        return ""

before, after = (asset_failure(path) for path in sys.argv[1:3])
if not after:
    raise SystemExit(1)
if before == after:
    print(f"WARN: 对象存储已有故障 {after}，故障在本次发布前已存在。")
elif sys.argv[3] == "1":
    print(f"WARN: 强制发布放行对象存储就绪检查（{after}）。")
else:
    raise SystemExit(1)
PY
  then
    return 0
  fi
  echo "ERROR: asset storage readiness failed after ${readiness_attempts} attempts: $readiness_url" >&2
  echo "RECOVERY: keep the gateway online, restore Tencent COS/CDN access or the API container, then retry the release gate." >&2
  return 1
}

readiness_exec() {
  if [ -n "${readiness_relay:-}" ]; then
    docker exec "$readiness_relay-api" "$@"
  else
    compose_run exec -T "$api_service" "$@"
  fi
}

handoff() {
  design_gate=required
  if [ "${design_before_degraded:-0}" = 1 ] && [ "${design_in_scope:-1}" = 0 ]; then
    design_gate=existing-fault
  fi
  python3 scripts/lib/production-handoff.py "$1" "$release_relay" "$gateway_container_id" \
    "$active_nginx_conf_root" "$runtime_rollback_dir" "${2-$handoff_commit}" --compose "$COMPOSE" \
    --design "$design_gate" --destination "${3-permanent}"
}

route_to_relay() {
  if ! handoff check-relay; then
    [ "${1:-}" = restoring ] || return 1
    # A regression shared by both new pools cannot veto recovery of the last
    # good version. Do not send requests to a failed destination.
    echo "WARN: 临时组复核未通过，直接恢复上次运行快照，恢复期间可能短暂不可用" >&2
    return 0
  fi
  relay_drained=0
  static_release_atomic_link "$active_nginx_conf_root/default.conf" "branches/$release_relay.conf" || return 1
  handoff rotate "$handoff_commit" relay || return 1
  relay_serving=1
}

reload_active_gateway() {
  current_gateway_id="$(compose_run ps -q "$gateway_service" 2>/dev/null | head -n 1)"
  if [ -z "$current_gateway_id" ]; then
    echo "ERROR: active gateway container is missing" >&2
    return 1
  fi
  current_gateway_running="$(docker inspect --format '{{.State.Running}}' "$current_gateway_id" 2>/dev/null || true)"
  if [ "$current_gateway_running" != "true" ]; then
    echo "ERROR: active gateway container is not running" >&2
    return 1
  fi
  if [ -n "$release_relay" ] && [ "$relay_drained" = 0 ]; then
    [ "$gateway_container_id" = "$current_gateway_id" ] || return 1
    handoff rotate "${1-$handoff_commit}" || return 1
    return 0
  fi
  docker exec "$current_gateway_id" nginx -t || return 1
  docker exec "$current_gateway_id" nginx -s reload
}

capture_production_runtime() {
  mkdir "$runtime_rollback_dir"
  if [ -f "$compose_dotenv_file" ]; then
    cp -p "$compose_dotenv_file" "$runtime_rollback_dir/dotenv"
    chmod 600 "$runtime_rollback_dir/dotenv"
  fi
  for config in branches/_standalone.conf default.conf; do
    if [ -e "$active_nginx_conf_root/$config" ] || [ -L "$active_nginx_conf_root/$config" ]; then
      mkdir -p "$runtime_rollback_dir/nginx/$(dirname "$config")"
      cp -a "$active_nginx_conf_root/$config" "$runtime_rollback_dir/nginx/$config"
    fi
  done
  rollback_static_identity="$(read_static_entry_commit "$active_static_root/current" 2>/dev/null ||
    read_static_entry_commit "$active_static_root" 2>/dev/null || true)"
  rollback_api_id="$(compose_run ps -q "$api_service" | head -n 1)"
  rollback_runtime_identity=""
  if [ -n "$rollback_api_id" ]; then
    rollback_runtime_identity="$(docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$rollback_api_id")"
  fi
  python3 scripts/lib/production-runtime-rollback.py capture "$compose_project_name" "$gateway_service" "$runtime_rollback_dir" \
    --compose "$COMPOSE" --env-file "$compose_dotenv_file"
}

select_release_features() {
  if [ -z "$rollback_runtime_identity" ]; then
    return 0
  fi
  case "$TAG" in sha-*) ;; *) return 0 ;; esac
  if ! changed_files="$(git diff --name-only "$rollback_runtime_identity" "${TAG#sha-}" -- 2>/dev/null)"; then
    return 0
  fi
  if ! printf '%s\n' "$changed_files" | grep -Eq '^(design-runtime/|docker-compose[^/]*\.yml$)|/(DesignAgent|DesignRuntime)'; then
    design_in_scope=0
  fi
  if [ -z "${LLMGW_RELEASE_FEATURES:-}" ] &&
     printf '%s\n' "$changed_files" | grep -Eq '/(ImageGenController|GatewayCapabilityContract|GatewayServingReadinessProbe|ModelResolver)\.cs$|/Services/(ImageGen|ImageGeneration)/'; then
    export LLMGW_RELEASE_FEATURES="defect-agent,image-generation"
  fi
}

verify_runtime_images() {
  while read -r service expected_image; do
    container="$(compose_run ps -a -q "$service" | head -n 1)"
    expected_id="$(docker image inspect --format '{{.Id}}' "$expected_image")" || return 1
    actual_id=""
    if [ -n "$container" ]; then
      actual_id="$(docker inspect --format '{{.Image}}' "$container")" || return 1
    fi
    if [ "$actual_id" != "$expected_id" ]; then
      echo "ERROR: 服务 $service 未运行本次发布指定的镜像" >&2
      return 1
    fi
  done <<IMAGES
api $PRD_AGENT_API_IMAGE
llmgw $PRD_AGENT_LLMGW_IMAGE
llmgw-serve $PRD_AGENT_LLMGW_SERVE_IMAGE
llmgw-serve-b $PRD_AGENT_LLMGW_SERVE_IMAGE
llmgw-web $PRD_AGENT_LLMGW_WEB_IMAGE
design-opendesign $PRD_AGENT_DESIGN_OPENDESIGN_IMAGE
IMAGES
}

restore_production_runtime() {
  restore_ok=1
  # A late gate may fail after the permanent group took traffic. Keep the
  # preheated group serving while we restore the captured runtime.
  if [ -n "$release_relay" ] && [ "$apps_replaced" = 1 ] && [ "$relay_serving" = 0 ]; then
    route_to_relay restoring || return 1
  fi
  if [ -f "$runtime_rollback_dir/dotenv" ]; then
    if cp -p "$runtime_rollback_dir/dotenv" "${compose_dotenv_file}.rollback.$$"; then
      mv -f "${compose_dotenv_file}.rollback.$$" "$compose_dotenv_file" || restore_ok=0
    else
      restore_ok=0
    fi
  else
    rm -f "$compose_dotenv_file" || restore_ok=0
  fi
  if [ "$STATIC_RELEASE_SWITCH_PERFORMED" = "1" ]; then
    static_release_rollback "$active_static_root" "$static_rollback_target" || restore_ok=0
    if [ -n "$static_before_previous" ]; then
      static_release_atomic_link "$active_static_root/previous" "$static_before_previous" || restore_ok=0
    else
      rm -f "$active_static_root/previous" || restore_ok=0
    fi
  fi
  for config in branches/_standalone.conf default.conf; do
    backup="$runtime_rollback_dir/nginx/$config"
    active="$active_nginx_conf_root/$config"
    if [ -e "$backup" ] || [ -L "$backup" ]; then
      if cp -a "$backup" "${active}.rollback.$$"; then
        mv -f "${active}.rollback.$$" "$active" || restore_ok=0
      else
        restore_ok=0
      fi
    else
      rm -f "$active" || restore_ok=0
    fi
  done
  if [ "$apps_replaced" = 1 ]; then
    (
      if [ -n "$release_relay" ] && [ "$relay_drained" = 0 ]; then
        trap 'handoff resume-legacy || exit 1' EXIT
        handoff pause-legacy || exit 1
      fi
      python3 scripts/lib/production-runtime-rollback.py restore "$compose_project_name" "$gateway_service" "$runtime_rollback_dir" \
        --compose "$COMPOSE" || exit 1
      if [ -n "$release_relay" ]; then
        handoff ready "$rollback_runtime_identity" || exit 1
      fi
    ) || return 1
  fi
  if [ -n "$gateway_container_id" ] && [ -n "$(compose_run ps -q "$gateway_service")" ]; then
    if [ "$relay_drained" = 0 ]; then
      [ "$restore_ok" = 1 ] || return 1
      reload_active_gateway "$rollback_runtime_identity" || return 1
      relay_drained=1
    elif [ -z "$release_relay" ] || [ "$apps_replaced" = 1 ]; then
      reload_active_gateway || restore_ok=0
    fi
  fi
  [ "$restore_ok" = "1" ]
}

write_static_only_rollback_evidence() {
  combined_output="$1"
  failed_smoke="$2"
  rollback_smoke="$3"
  STATIC_COMMIT="$static_commit" RUNTIME_COMMIT="$runtime_commit" \
  FAILED_SMOKE="$failed_smoke" ROLLBACK_SMOKE="$rollback_smoke" COMBINED_OUTPUT="$combined_output" \
  python3 - <<'PY'
import json
import os
from pathlib import Path

def read_optional(path_value):
    path = Path(path_value)
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return {"verdict": "unreadable"}

payload = {
    "verdict": "fail",
    "commandSemantics": "static-only-rollback",
    "expectedStaticCommit": os.environ["STATIC_COMMIT"],
    "expectedRuntimeCommit": os.environ["RUNTIME_COMMIT"],
    "releaseFailure": read_optional(os.environ["FAILED_SMOKE"]),
    "rollbackVerification": read_optional(os.environ["ROLLBACK_SMOKE"]),
}
output = Path(os.environ["COMBINED_OUTPUT"])
output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
}

release_exit() {
  exit_status=$?
  trap - EXIT
  if [ "$exit_status" -ne 0 ] && [ "$release_completed" != "1" ]; then
    if [ "$compose_started" = "1" ]; then
      echo "Release failed at stage '$release_failure_stage'; restoring pre-release runtime, gateway and static web..." >&2
      echo "CDS_RELEASE_ROLLBACK=started" >&2
      if restore_production_runtime; then
        release_rollback_result="full-restored"
        if [ -n "$rollback_static_identity" ] && [ -n "$rollback_runtime_identity" ] &&
           run_public_surface_smoke "$rollback_smoke_json" 6 "$rollback_static_identity" "$rollback_runtime_identity"; then
          release_rollback_result="full-restored-and-public-verified"
          echo "生产回滚已验证：运行服务、网关配置和网页均已恢复到本次发布前的版本"
          echo "CDS_RELEASE_ROLLBACK=verified"
        else
          release_rollback_result="full-restored-public-verification-failed"
          echo "ERROR: 已恢复发布前运行版本，公网复验未通过" >&2
        fi
      else
        release_rollback_result="full-rollback-failed"
        echo "ERROR: 整套回滚未完成，请根据回滚日志恢复现场" >&2
      fi
    elif [ "$STATIC_RELEASE_SWITCH_PERFORMED" = "1" ]; then
      echo "Release failed at stage '$release_failure_stage'; restoring previous static release..." >&2
      if static_release_rollback "$active_static_root" "$static_rollback_target"; then
        release_rollback_result="static-restored"
        if [ "$gateway_config_synced" = "1" ]; then
          if reload_active_gateway; then
            release_rollback_result="static-restored-and-gateway-reloaded"
          else
            release_rollback_result="static-restored-gateway-reload-failed"
          fi
        fi
        if { [ "$compose_started" = "1" ] || [ "$static_only_mode" = "1" ]; } && [ "$release_rollback_result" != "static-restored-gateway-reload-failed" ]; then
          if [ "$static_only_mode" = "1" ]; then
            rollback_static_commit="$static_rollback_commit"
            rollback_runtime_commit="$runtime_commit"
          else
            rollback_static_commit=""
            rollback_runtime_commit=""
          fi
          failed_public_smoke_json="$public_smoke_json"
          rollback_smoke_passed=0
          if run_public_surface_smoke "$rollback_smoke_json" 6 "$rollback_static_commit" "$rollback_runtime_commit"; then
            release_rollback_result="static-restored-and-public-verified"
            rollback_smoke_passed=1
          else
            release_rollback_result="static-restored-public-verification-failed"
          fi
          if [ "$static_only_mode" = "1" ]; then
            combined_smoke_json="$tmp_dir/static-only-failure-and-rollback.json"
            write_static_only_rollback_evidence "$combined_smoke_json" "$failed_public_smoke_json" "$rollback_smoke_json"
            public_smoke_json="$combined_smoke_json"
          elif [ "$rollback_smoke_passed" = "1" ]; then
            public_smoke_json="$rollback_smoke_json"
          fi
        fi
      else
        release_rollback_result="failed"
      fi
    fi
    write_release_evidence failed "$release_failure_stage" "$release_rollback_result" || true
  fi
  if [ -n "${release_relay:-}" ]; then
    if [ "$relay_drained" = 1 ]; then
      handoff cleanup || { echo "ERROR: 临时应用组 $release_relay 回收失败，请核对发布记录" >&2; exit_status=1; }
    else
      echo "ERROR: 未确认临时组 $release_relay 排空，保留服务与回滚点" >&2
      release_rollback_result="full-rollback-failed"
      exit_status=1
    fi
  fi
  if [ -n "$static_staging_dir" ] && [ -d "$static_staging_dir" ]; then
    rm -rf "$static_staging_dir"
  fi
  if [ "$release_rollback_result" = "full-rollback-failed" ]; then
    recovery_root="${HOME:-.}/.prd-agent-release-recovery"
    if (umask 077; mkdir -p "$recovery_root" && chmod 700 "$recovery_root" &&
        mv "$runtime_rollback_dir" "$recovery_root/$release_evidence_id"); then
      echo "回滚点已保留在私有目录 $recovery_root/$release_evidence_id" >&2
    else
      echo "回滚点仍位于受保护的临时目录 $runtime_rollback_dir" >&2
      exit "$exit_status"
    fi
  fi
  rm -rf "$tmp_dir"
  exit "$exit_status"
}
trap release_exit EXIT

reuse_static_dist="$(printf '%s' "${PRD_AGENT_REUSE_EXISTING_STATIC_DIST:-0}" | tr 'A-Z' 'a-z' | xargs || true)"
release_failure_stage="static-preflight"
case "$reuse_static_dist" in
  1|true|yes)
    if [ -L "$active_static_root/current" ]; then
      active_static_validation_root="$active_static_root/current"
      static_release_target="$(readlink "$active_static_root/current")"
    else
      active_static_validation_root="$active_static_root"
    fi
    if [ ! -s "$active_static_validation_root/index.html" ]; then
      echo "ERROR: PRD_AGENT_REUSE_EXISTING_STATIC_DIST=1 but the active static index is missing or empty: $active_static_validation_root/index.html" >&2
      echo "RECOVERY: restore a complete verified static artifact before retrying the backend/GW-only deployment." >&2
      exit 1
    fi
    echo "Static dist reuse enabled: keeping $active_static_validation_root"
    ;;
  *)
    sha_url=""
    retained_zip=""

    if [ -n "${DIST_URL:-}" ]; then
      asset_url="$DIST_URL"
      sha_url="${DIST_SHA256_URL:-}"
      manifest_url="${DIST_MANIFEST_URL:-}"
    elif [ "$TAG" = "latest" ]; then
      pages_base="${PAGES_BASE_URL:-https://get.miduo.org/https://${OWNER}.github.io/${REPO_NAME}}"
      asset_url="${pages_base%/}/prd-admin-dist-${TAG}.zip"
      sha_url="${pages_base%/}/prd-admin-dist-${TAG}.zip.sha256"
      manifest_url="${pages_base%/}/release-manifest-${TAG}.json"
    else
      retained_base="${PRD_AGENT_RELEASE_ASSET_BASE_URL:-}"
      release_failure_stage="static-retained-artifact"
      mkdir -p "$release_evidence_dir"
      if [ -n "$retained_base" ]; then
        python3 scripts/lib/release-artifacts.py fetch --repo "$REPO" --ref "$TAG" \
          --base-url "$retained_base" --directory "$tmp_dir/retained" > "$tmp_dir/retained-evidence.json"
      else
        PRD_AGENT_RELEASE_DOWNLOAD_TRANSPORT=github-api python3 scripts/lib/release-artifacts.py fetch \
          --repo "$REPO" --ref "$TAG" --directory "$tmp_dir/retained" > "$tmp_dir/retained-evidence.json"
      fi
      cat "$tmp_dir/retained-evidence.json"
      asset_url="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["urls"][0])' "$tmp_dir/retained-evidence.json")"
      sha_url="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["urls"][1])' "$tmp_dir/retained-evidence.json")"
      manifest_url="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["urls"][2])' "$tmp_dir/retained-evidence.json")"
      retained_zip="$tmp_dir/retained/prd-admin-dist-${TAG}.zip"
    fi

    if [ -z "$asset_url" ]; then
      echo "ERROR: 未能确定静态站压缩包下载地址。" >&2
      echo "  - 固定版本必须存在完整的持久 Release；latest 保留 Pages 兼容路径" >&2
      echo "  - 或直接设置 DIST_URL=... 指定 zip 地址" >&2
      exit 1
    fi

    if [ -n "$manifest_url" ]; then
      manifest_path="$tmp_dir/release-manifest.json"
      if { [ -n "$retained_zip" ] && cp "$tmp_dir/retained/release-manifest-${TAG}.json" "$manifest_path"; } \
        || curl -fL -H 'Accept: application/octet-stream' "$manifest_url" -o "$manifest_path" 2>/dev/null; then
        echo "Release manifest: $manifest_url"
        grep -E '"commit"|"ref"|"apiImage"|"llmgwImage"|"llmgwServeImage"|"llmgwWebImage"|"webDist"|"webSha256"' "$manifest_path" || true
      fi
    fi

    zip_path="$tmp_dir/prd-admin-dist.zip"
    release_failure_stage="static-download"
    echo "Downloading: $asset_url"
    if [ -n "$retained_zip" ]; then
      cp "$retained_zip" "$zip_path"
    else
      curl -fL "$asset_url" -o "$zip_path"
    fi

    sha_path="$tmp_dir/prd-admin-dist.zip.sha256"
    artifact_checksum_verified=0
    if [ -n "$SKIP_VERIFY" ]; then
      if [ "$TAG" != "latest" ]; then
        echo "ERROR: immutable release $TAG cannot skip static artifact SHA256 verification" >&2
        exit 1
      fi
      echo "WARN: latest compatibility release skipped sha256 verification" >&2
    else
      expected="$(printf '%s' "${DIST_SHA256:-}" | tr 'A-F' 'a-f' | xargs || true)"
      if [ -z "$expected" ] && [ -n "$retained_zip" ]; then
        expected="$(awk '{print $1}' "$tmp_dir/retained/prd-admin-dist-${TAG}.zip.sha256")"
      fi
      if [ -z "$expected" ] && [ -n "$sha_url" ]; then
        if curl -fL "$sha_url" -o "$sha_path" 2>/dev/null; then
          expected="$(awk '{print $1}' "$sha_path" | head -n 1 | tr 'A-F' 'a-f')"
        fi
      fi
      if [ -n "$expected" ]; then
        echo "Verifying sha256..."
        if command -v sha256sum >/dev/null 2>&1; then
          actual="$(sha256sum "$zip_path" | awk '{print $1}')"
        elif command -v shasum >/dev/null 2>&1; then
          actual="$(shasum -a 256 "$zip_path" | awk '{print $1}')"
        else
          echo "ERROR: sha256sum or shasum is required for static artifact verification" >&2
          exit 1
        fi
        if [ -n "$expected" ] && [ "$expected" != "$actual" ]; then
          echo "WARN: sha256 不匹配，可能是 CDN 缓存不一致，等待 5 秒后重新下载..."
          sleep 5
          curl -fL -H "Cache-Control: no-cache" "$asset_url" -o "$zip_path"
          if [ -z "${DIST_SHA256:-}" ] && [ -n "$sha_url" ]; then
            curl -fL -H "Cache-Control: no-cache" "$sha_url" -o "$sha_path" 2>/dev/null || true
            expected="$(awk '{print $1}' "$sha_path" | head -n 1 | tr 'A-F' 'a-f')"
          fi
          if command -v sha256sum >/dev/null 2>&1; then
            actual="$(sha256sum "$zip_path" | awk '{print $1}')"
          else
            actual="$(shasum -a 256 "$zip_path" | awk '{print $1}')"
          fi
          if [ -n "$expected" ] && [ "$expected" != "$actual" ]; then
            echo "ERROR: sha256 校验失败（expected=$expected actual=$actual）" >&2
            echo "RECOVERY: wait for CDN propagation or provide the audited DIST_SHA256; immutable releases cannot bypass verification." >&2
            exit 1
          fi
          echo "重试成功，sha256 校验通过"
        fi
        if ! printf '%s' "$expected" | grep -Eq '^[0-9a-f]{64}$'; then
          echo "ERROR: static artifact SHA256 must contain exactly 64 hexadecimal characters" >&2
          exit 1
        fi
        artifact_checksum_verified=1
      fi
      if [ "$TAG" != "latest" ] && [ "$artifact_checksum_verified" != "1" ]; then
        echo "ERROR: immutable release $TAG is missing a verifiable static artifact SHA256" >&2
        echo "RECOVERY: publish the .sha256 asset or set DIST_SHA256/DIST_SHA256_URL." >&2
        exit 1
      fi
    fi

    if [ ! -x scripts/validate-static-dist.sh ]; then
      echo "ERROR: missing executable scripts/validate-static-dist.sh" >&2
      exit 1
    fi
    release_failure_stage="static-offline-validation"
    static_release_id="${static_artifact_tag}-$(date -u '+%Y%m%dT%H%M%SZ')-$$"
    mkdir -p "$active_static_root"
    static_staging_dir="$active_static_root/.staging-$static_release_id"
    if [ -e "$static_staging_dir" ] || [ -L "$static_staging_dir" ]; then
      echo "ERROR: static staging path already exists: $static_staging_dir" >&2
      exit 1
    fi
    mkdir -p "$static_staging_dir"
    unzip -q "$zip_path" -d "$static_staging_dir"
    scripts/validate-static-dist.sh --normalize "$static_staging_dir"
    case "$static_artifact_tag" in
      sha-*)
        staged_static_commit="$(read_static_entry_commit "$static_staging_dir")"
        if [ "$staged_static_commit" != "${static_artifact_tag#sha-}" ]; then
          echo "ERROR: static artifact entry assets do not match the immutable static commit" >&2
          exit 1
        fi
        ;;
    esac
    if [ "$static_only_mode" = "1" ]; then
      staged_static_commit="$(read_static_entry_commit "$static_staging_dir")"
      if [ "$staged_static_commit" != "$static_commit" ]; then
        echo "ERROR: static artifact entry assets do not match PRD_AGENT_STATIC_ONLY_COMMIT" >&2
        exit 1
      fi
      echo "Static artifact identity: verified $static_artifact_tag"
    fi

    echo "Static release staged and verified: $static_staging_dir"
    ;;
esac

if [ ! -x scripts/validate-static-dist.sh ]; then
  echo "ERROR: missing executable scripts/validate-static-dist.sh" >&2
  exit 1
fi
if [ -L "$active_static_root/current" ]; then
  active_static_validation_root="$active_static_root/current"
else
  active_static_validation_root="$active_static_root"
fi
if [ "$static_only_mode" = "1" ]; then
  scripts/validate-static-dist.sh "$active_static_validation_root"
else
  scripts/validate-static-dist.sh --normalize "$active_static_validation_root"
fi

# 激活独立部署模式的 nginx 配置：
# - 仓库里 default.conf 默认 symlink 到 branches/_disconnected.conf（CDS 未激活时的 502 兜底）
# - 独立部署模式下必须重指到 branches/_standalone.conf（真正的 /api/ → api:8080 反代）
# - 幂等：每次部署都重建 symlink，抗漂移、抗 git 副作用
NGINX_CONF_D="deploy/nginx/conf.d"
STANDALONE_CONF="$NGINX_CONF_D/branches/_standalone.conf"
DEFAULT_CONF="$NGINX_CONF_D/default.conf"
if [ ! -f "$STANDALONE_CONF" ]; then
  echo "ERROR: 缺少独立部署 nginx 配置：$STANDALONE_CONF" >&2
  echo "  这通常意味着仓库不完整，请确认已 git pull 到最新。" >&2
  exit 1
fi
sync_active_gateway_nginx_config() {
  source_conf="deploy/nginx/conf.d/branches/_standalone.conf"
  target_conf="$active_nginx_conf_root/branches/_standalone.conf"
  target_default="$active_nginx_conf_root/default.conf"
  config_backup_dir="$tmp_dir/nginx-config-backup"
  mkdir -p "$config_backup_dir" "$(dirname "$target_conf")"

  if [ -e "$target_conf" ] || [ -L "$target_conf" ]; then
    cp -a "$target_conf" "$config_backup_dir/standalone.conf"
  fi
  if [ -e "$target_default" ] || [ -L "$target_default" ]; then
    cp -a "$target_default" "$config_backup_dir/default.conf"
  fi

  if [ "$source_conf" != "$target_conf" ]; then
    target_conf_next="${target_conf}.next.$$"
    cp "$source_conf" "$target_conf_next"
    chmod 644 "$target_conf_next"
    python3 - "$target_conf_next" "$target_conf" <<'PY'
import os
import sys

os.replace(sys.argv[1], sys.argv[2])
PY
  fi
  static_release_atomic_link "$target_default" "branches/_standalone.conf"

  if [ -n "$(compose_run ps -q "$gateway_service" 2>/dev/null | head -n 1)" ]; then
    if ! reload_active_gateway; then
      echo "ERROR: new gateway config failed validation; restoring active config backup" >&2
      if [ -e "$config_backup_dir/standalone.conf" ] || [ -L "$config_backup_dir/standalone.conf" ]; then
        cp "$config_backup_dir/standalone.conf" "${target_conf}.restore.$$"
        python3 - "${target_conf}.restore.$$" "$target_conf" <<'PY'
import os
import sys

os.replace(sys.argv[1], sys.argv[2])
PY
      elif [ "$source_conf" != "$target_conf" ]; then
        rm -f "$target_conf"
      fi
      rm -f "$target_default"
      if [ -e "$config_backup_dir/default.conf" ] || [ -L "$config_backup_dir/default.conf" ]; then
        cp -a "$config_backup_dir/default.conf" "$target_default"
      fi
      reload_active_gateway || true
      return 1
    fi
  fi
  gateway_config_synced=1
}

activate_pending_static_release() {
  if [ -z "$static_staging_dir" ]; then
    return 0
  fi

  release_failure_stage="static-atomic-switch"
  static_activation_file="$tmp_dir/static-activation.txt"
  static_release_activate "$static_staging_dir" "$active_static_root" "$static_release_id" > "$static_activation_file"
  static_staging_dir=""
  static_release_target="$STATIC_RELEASE_TARGET"
  static_rollback_target="$STATIC_RELEASE_ROLLBACK_TARGET"
  if [ -z "$static_release_target" ]; then
    echo "ERROR: static release activation did not return a target" >&2
    return 1
  fi
  echo "Static release activated after service readiness: current=$static_release_target previous=${static_rollback_target:-none}"
}

# 自动探测 / 安装 ffmpeg，并把宿主机真实路径导出为 FFMPEG_PATH / FFPROBE_PATH
# docker-compose.yml 通过 bind mount 把 ${FFMPEG_PATH} → 容器内的 /usr/local/bin/ffmpeg
# 探测顺序：
#   1) 用户显式指定的 FFMPEG_PATH/FFPROBE_PATH（存在即用）
#   2) 宿主机 PATH 中已有的 ffmpeg/ffprobe（标准 apt/brew/手动安装都走这条）
#   3) /opt/ffmpeg-static/ffmpeg（历史默认位置）
#   4) 都没有 → 自动下载 johnvansickle 静态版到 /opt/ffmpeg-static/
ensure_ffmpeg() {
  # —— 1) 用户显式指定 —— 尊重，不改写
  if [ -n "${FFMPEG_PATH:-}" ] && [ -n "${FFPROBE_PATH:-}" ]; then
    if [ -x "$FFMPEG_PATH" ] && [ -x "$FFPROBE_PATH" ]; then
      echo "使用用户指定 ffmpeg：$FFMPEG_PATH"
      return 0
    fi
    echo "WARN: FFMPEG_PATH=$FFMPEG_PATH 或 FFPROBE_PATH=$FFPROBE_PATH 不可执行，继续自动探测..." >&2
    unset FFMPEG_PATH FFPROBE_PATH
  fi

  # —— 2) 宿主机 PATH 已有（典型：/usr/local/bin/ffmpeg 或 /usr/bin/ffmpeg）
  host_ffmpeg="$(command -v ffmpeg 2>/dev/null || true)"
  host_ffprobe="$(command -v ffprobe 2>/dev/null || true)"
  if [ -n "$host_ffmpeg" ] && [ -n "$host_ffprobe" ]; then
    # 解析符号链接到真实路径（docker bind mount 对符号链接行为不稳）
    if command -v readlink >/dev/null 2>&1; then
      real_ffmpeg="$(readlink -f "$host_ffmpeg" 2>/dev/null || echo "$host_ffmpeg")"
      real_ffprobe="$(readlink -f "$host_ffprobe" 2>/dev/null || echo "$host_ffprobe")"
    else
      real_ffmpeg="$host_ffmpeg"
      real_ffprobe="$host_ffprobe"
    fi
    export FFMPEG_PATH="$real_ffmpeg"
    export FFPROBE_PATH="$real_ffprobe"
    ver="$("$real_ffmpeg" -version 2>/dev/null | head -n 1 || true)"
    echo "检测到宿主机 ffmpeg：$real_ffmpeg"
    echo "检测到宿主机 ffprobe：$real_ffprobe"
    [ -n "$ver" ] && echo "  版本：$ver"
    return 0
  fi

  # —— 3) 历史默认位置 /opt/ffmpeg-static
  if [ -x "/opt/ffmpeg-static/ffmpeg" ] && [ -x "/opt/ffmpeg-static/ffprobe" ]; then
    export FFMPEG_PATH="/opt/ffmpeg-static/ffmpeg"
    export FFPROBE_PATH="/opt/ffmpeg-static/ffprobe"
    echo "使用 /opt/ffmpeg-static/ffmpeg"
    return 0
  fi

  # —— 4) 都没有，走下载流程（目标 /opt/ffmpeg-static）
  ffmpeg_target="/opt/ffmpeg-static/ffmpeg"
  ffprobe_target="/opt/ffmpeg-static/ffprobe"

  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) arch_slug="amd64" ;;
    aarch64|arm64) arch_slug="arm64" ;;
    armv7l|armhf) arch_slug="armhf" ;;
    i386|i686) arch_slug="i686" ;;
    *)
      echo "WARN: 未识别架构 $arch，跳过 ffmpeg 自动安装。请手动准备 $ffmpeg_target 和 $ffprobe_target" >&2
      return 0
      ;;
  esac

  SUDO=""
  if [ "$(id -u)" != "0" ] && [ ! -w "/opt" ]; then
    if command -v sudo >/dev/null 2>&1; then
      SUDO="sudo"
    else
      echo "ERROR: /opt 不可写且无 sudo，无法自动安装 ffmpeg。" >&2
      echo "      请手动执行（以 root 身份）：" >&2
      echo "        mkdir -p /opt/ffmpeg-static && \\" >&2
      echo "        curl -L https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-${arch_slug}-static.tar.xz | \\" >&2
      echo "          tar xJ -C /opt/ffmpeg-static --strip-components=1" >&2
      return 1
    fi
  fi

  ffmpeg_url="https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-${arch_slug}-static.tar.xz"
  ffmpeg_tmp="$tmp_dir/ffmpeg-static.tar.xz"

  echo "正在下载 ffmpeg 静态版 ($arch_slug) ..."
  echo "  来源：$ffmpeg_url"
  if ! curl -fL "$ffmpeg_url" -o "$ffmpeg_tmp"; then
    echo "ERROR: 下载 ffmpeg 失败。" >&2
    echo "      你可以手动执行：" >&2
    echo "        $SUDO mkdir -p /opt/ffmpeg-static && \\" >&2
    echo "        curl -L $ffmpeg_url | $SUDO tar xJ -C /opt/ffmpeg-static --strip-components=1" >&2
    return 1
  fi

  echo "解压到 /opt/ffmpeg-static ..."
  $SUDO mkdir -p /opt/ffmpeg-static
  if ! $SUDO tar xJf "$ffmpeg_tmp" -C /opt/ffmpeg-static --strip-components=1; then
    echo "ERROR: 解压 ffmpeg 失败（需要系统自带 xz 支持的 tar）。" >&2
    return 1
  fi

  if [ -x "$ffmpeg_target" ] && [ -x "$ffprobe_target" ]; then
    export FFMPEG_PATH="$ffmpeg_target"
    export FFPROBE_PATH="$ffprobe_target"
    ver="$("$ffmpeg_target" -version 2>/dev/null | head -n 1 || true)"
    echo "ffmpeg 安装完成：${ver:-$ffmpeg_target}"
  else
    echo "ERROR: ffmpeg 安装后仍找不到 $ffmpeg_target / $ffprobe_target" >&2
    return 1
  fi
}

if [ "$static_only_mode" = "1" ]; then
  echo "ffmpeg check: skipped for static-only release"
else
  ensure_ffmpeg || echo "WARN: ffmpeg 自动安装失败，视频创作 / 转录相关功能可能报错。" >&2
fi

# MAP 只有一条模型调用路径（独立网关 serving），发布前不再有影子样本门禁。
# 发布后必须带 key 探测一次公网网关：地址默认由 PRD_AGENT_PUBLIC_BASE_URL 推出，
# key 默认取 .env 里的 LLMGW_SERVE_KEY，所以不需要额外配置；拿不到 key 就拒绝发布。
prepare_llmgw_post_deploy_verification() {
  LLMGW_POST_DEPLOY_VERIFY_NEEDED=0
  public_serving_base="${PRD_AGENT_PUBLIC_BASE_URL%/}${PRD_AGENT_PUBLIC_LLMGW_SERVING_BASE_PATH:-/llmgw/gw/v1}"
  gate_base="${LLMGW_GATE_BASE:-${GW_BASE:-$public_serving_base}}"
  explicit_gate_key="${LLMGW_GATE_KEY:-${GW_KEY:-}}"
  gate_key="${explicit_gate_key:-$(config_value LLMGW_SERVE_KEY)}"
  if [ -z "$gate_key" ]; then
    echo "ERROR: LLM Gateway post-deploy probe 需要 key：LLMGW_GATE_KEY / GW_KEY / LLMGW_SERVE_KEY 均为空，拒绝发布。" >&2
    exit 1
  fi
  for required_script in scripts/llmgw-serving-probe.py scripts/gw-smoke.py; do
    if [ ! -f "$required_script" ]; then
      echo "ERROR: LLM Gateway post-deploy probe 缺少 $required_script，拒绝发布。" >&2
      exit 1
    fi
  done

  # D 层 smoke 会真的调模型：显式给了探测 key 或业务 smoke key 才默认跑，只有 serve key 时默认跳过。
  if [ -n "$explicit_gate_key" ] || [ -n "${LLMGW_POST_DEPLOY_SERVICE_KEY:-}" ]; then
    LLMGW_POST_DEPLOY_RUN_SMOKE="${LLMGW_GATE_RUN_SMOKE:-1}"
  else
    LLMGW_POST_DEPLOY_RUN_SMOKE="${LLMGW_GATE_RUN_SMOKE:-0}"
  fi
  if [ "$static_only_mode" = "1" ]; then
    LLMGW_POST_DEPLOY_RUN_SMOKE=0
    LLMGW_POST_DEPLOY_RUN_PROTOCOL_CANARY=0
  fi
  echo "LLM Gateway post-deploy probe target: $gate_base"

  expect_commit=""
  case "$TAG" in
    sha-*)
      expect_commit="${TAG#sha-}"
      ;;
  esac

  LLMGW_POST_DEPLOY_VERIFY_NEEDED=1
  LLMGW_POST_DEPLOY_GATE_BASE="$gate_base"
  LLMGW_POST_DEPLOY_GATE_KEY="$gate_key"
  LLMGW_POST_DEPLOY_SMOKE_KEY="${LLMGW_POST_DEPLOY_SERVICE_KEY:-$gate_key}"
  LLMGW_POST_DEPLOY_EXPECT_COMMIT="$expect_commit"
}

run_llmgw_post_deploy_verification_if_needed() {
  if [ "${LLMGW_POST_DEPLOY_VERIFY_NEEDED:-0}" != "1" ]; then
    echo "LLM Gateway post-deploy verification: skipped"
    return 0
  fi

  gate_base="${LLMGW_POST_DEPLOY_GATE_BASE:-}"
  gate_key="${LLMGW_POST_DEPLOY_GATE_KEY:-}"
  smoke_key="${LLMGW_POST_DEPLOY_SMOKE_KEY:-$gate_key}"
  protocol_canary_key="${LLMGW_POST_DEPLOY_PROTOCOL_CANARY_KEY:-$smoke_key}"
  expect_commit="${LLMGW_POST_DEPLOY_EXPECT_COMMIT:-}"
  release_features="${LLMGW_RELEASE_FEATURES:-defect-agent}"

  if [ -z "$gate_base" ]; then
    echo "ERROR: LLM Gateway post-deploy verification missing gate base." >&2
    exit 1
  fi
  if [ -z "$gate_key" ]; then
    echo "ERROR: LLM Gateway post-deploy verification missing gate key." >&2
    exit 1
  fi
  if [ -z "$smoke_key" ]; then
    echo "ERROR: LLM Gateway post-deploy verification missing scoped smoke key." >&2
    exit 1
  fi

  # 带 key 的 serving 探测是发布必过项，不提供跳过开关：MAP 的全部模型调用都经这一跳。
  probe_args="--base $gate_base"
  probe_args="$probe_args --samples ${LLMGW_GATE_SERVING_PROBE_SAMPLES:-${LLMGW_GATE_HEALTH_SAMPLES:-3}}"
  probe_args="$probe_args --interval ${LLMGW_GATE_SERVING_PROBE_INTERVAL_SECONDS:-${LLMGW_GATE_HEALTH_INTERVAL_SECONDS:-5}}"
  if [ -n "${LLMGW_SERVING_PROBE_JSON_OUT:-}" ]; then
    probe_args="$probe_args --json-out $LLMGW_SERVING_PROBE_JSON_OUT"
  fi
  if [ -n "${LLMGW_SERVING_PROBE_REPORT_MD:-}" ]; then
    probe_args="$probe_args --report-md $LLMGW_SERVING_PROBE_REPORT_MD"
  fi
  if [ -n "$expect_commit" ]; then
    probe_args="$probe_args --expect-commit $expect_commit"
  fi
  echo "LLM Gateway post-deploy serving probe: required (readyz with key + healthz commit stability + no-key auth)"
  echo "LLM Gateway release feature scope: $release_features (read-only metadata routing; no model calls)"
  set --
  if [ -n "${gateway_readiness_baseline:-}" ]; then
    set -- --readiness-baseline "$gateway_readiness_baseline"
  fi
  if [ "${force_external:-0}" = "1" ]; then
    set -- "$@" --force-external
  fi
  # shellcheck disable=SC2086
  LLMGW_GATE_KEY="$gate_key" LLMGW_RELEASE_FEATURES="$release_features" python3 scripts/llmgw-serving-probe.py $probe_args "$@"

  if [ "${LLMGW_POST_DEPLOY_RUN_SMOKE:-1}" != "0" ]; then
    echo "LLM Gateway post-deploy D-layer smoke: required (healthz/pools/send/stream/client-stream/canary)"
    GW_BASE="$gate_base" GW_KEY="$smoke_key" GW_TIMEOUT="${LLMGW_GATE_SMOKE_TIMEOUT_SECONDS:-120}" GW_EXPECT_COMMIT="$expect_commit" python3 scripts/gw-smoke.py || return 1
  else
    echo "LLM Gateway post-deploy D-layer smoke: skipped（只有 serve key 时默认不调模型；要跑请设 LLMGW_POST_DEPLOY_SERVICE_KEY 或 LLMGW_GATE_RUN_SMOKE=1）"
  fi

  protocol_canary_arg=""
  run_protocol_canary="$(printf '%s' "${LLMGW_POST_DEPLOY_RUN_PROTOCOL_CANARY:-0}" | xargs || true)"
  case "$run_protocol_canary" in
    1|true|TRUE|yes|YES|on|ON)
      if [ ! -f "scripts/llmgw-protocol-canary.py" ]; then
        echo "ERROR: LLM Gateway post-deploy protocol canary requested but scripts/llmgw-protocol-canary.py is missing." >&2
        exit 1
      fi
      if [ -z "$expect_commit" ]; then
        echo "ERROR: LLM Gateway post-deploy protocol canary requires immutable --commit/sha tag so --expect-commit can be enforced." >&2
        exit 1
      fi
      if [ -z "$protocol_canary_key" ]; then
        echo "ERROR: LLM Gateway post-deploy protocol canary requires LLMGW_POST_DEPLOY_PROTOCOL_CANARY_KEY or a compatible smoke key." >&2
        exit 1
      fi
      protocol_canary_json="${LLMGW_POST_DEPLOY_PROTOCOL_CANARY_JSON_OUT:-}"
      protocol_canary_md="${LLMGW_POST_DEPLOY_PROTOCOL_CANARY_REPORT_MD:-}"
      protocol_canary_max_runtime_calls="${LLMGW_POST_DEPLOY_PROTOCOL_CANARY_MAX_RUNTIME_CALLS:-${LLMGW_PROTOCOL_CANARY_MAX_RUNTIME_CALLS:-4}}"
      if [ -z "$(printf '%s' "$protocol_canary_json" | xargs || true)" ]; then
        echo "ERROR: LLMGW_POST_DEPLOY_RUN_PROTOCOL_CANARY=1 requires LLMGW_POST_DEPLOY_PROTOCOL_CANARY_JSON_OUT." >&2
        exit 1
      fi
      protocol_canary_json_dir="$(dirname -- "$protocol_canary_json")"
      if [ -n "$protocol_canary_json_dir" ] && [ "$protocol_canary_json_dir" != "." ]; then
        mkdir -p "$protocol_canary_json_dir"
      fi
      if [ -n "$(printf '%s' "$protocol_canary_md" | xargs || true)" ]; then
        protocol_canary_md_dir="$(dirname -- "$protocol_canary_md")"
        if [ -n "$protocol_canary_md_dir" ] && [ "$protocol_canary_md_dir" != "." ]; then
          mkdir -p "$protocol_canary_md_dir"
        fi
      fi
      protocol_canary_report_args=""
      if [ -n "$(printf '%s' "$protocol_canary_md" | xargs || true)" ]; then
        protocol_canary_report_args="--report-md $protocol_canary_md"
      fi
      echo "LLM Gateway post-deploy protocol canary: required before runtime gates"
      # shellcheck disable=SC2086
      GW_KEY="$protocol_canary_key" python3 scripts/llmgw-protocol-canary.py \
        --base "$gate_base" \
        --expect-commit "$expect_commit" \
        --execute \
        --max-runtime-calls "$protocol_canary_max_runtime_calls" \
        --json-out "$protocol_canary_json" \
        $protocol_canary_report_args
      protocol_canary_arg="--protocol-canary-json $protocol_canary_json"
      ;;
    *)
      if [ -n "$(printf '%s' "${LLMGW_POST_DEPLOY_PROTOCOL_CANARY_JSON_OUT:-}" | xargs || true)" ]; then
        echo "LLM Gateway post-deploy protocol canary: disabled; not passing unverified JSON to runtime gates"
      fi
      ;;
  esac
}

if [ -n "${SKIP_API_PULL:-}" ]; then
  echo "Skipping release image pull (SKIP_API_PULL=1)"
else
  echo "Pulling release images:"
  echo "  api: $PRD_AGENT_API_IMAGE"
  echo "  llmgw: $PRD_AGENT_LLMGW_IMAGE"
  echo "  llmgw-serve: $PRD_AGENT_LLMGW_SERVE_IMAGE"
  echo "  llmgw-web: $PRD_AGENT_LLMGW_WEB_IMAGE"
  echo "  design-opendesign: $PRD_AGENT_DESIGN_OPENDESIGN_IMAGE"
  # 这里的一次 compose pull 覆盖六个服务，使用 fast.sh 已校准的整批总预算
  # 420 秒，而不是它的单镜像 180 秒预算。调用方仍可按目标环境显式覆盖，
  # 但不可变发布的失败语义不变。
  pull_timeout_seconds="${API_PULL_TIMEOUT_SECONDS:-420}"
  echo "Release image pull timeout budget: ${pull_timeout_seconds}s"
  if command -v timeout >/dev/null 2>&1; then
    if [ -f "$compose_dotenv_file" ]; then
      pull_command="$COMPOSE --env-file $compose_dotenv_file"
    else
      pull_command="$COMPOSE"
    fi
    if ! timeout "$pull_timeout_seconds" $pull_command pull api llmgw llmgw-serve llmgw-serve-b llmgw-web design-opendesign; then
      if [ "$TAG" = "latest" ]; then
        echo "WARN: release image pull skipped or timed out after ${pull_timeout_seconds}s; continuing with existing local images" >&2
      else
        echo "ERROR: immutable release image pull failed for ${TAG}; refusing to continue with existing local images" >&2
        exit 1
      fi
    fi
  elif ! compose_run pull api llmgw llmgw-serve llmgw-serve-b llmgw-web design-opendesign; then
    if [ "$TAG" = "latest" ]; then
      echo "WARN: release image pull failed; continuing with existing local images" >&2
    else
      echo "ERROR: immutable release image pull failed for ${TAG}; refusing to continue with existing local images" >&2
      exit 1
    fi
  fi
fi

prepare_llmgw_post_deploy_verification
release_failure_stage="gateway-readiness-baseline"
LLMGW_GATE_KEY="$LLMGW_POST_DEPLOY_GATE_KEY" python3 scripts/llmgw-serving-probe.py \
  --base "$LLMGW_POST_DEPLOY_GATE_BASE" --readiness-baseline-out "$gateway_readiness_baseline"
if [ -n "$(compose_run ps -q "$api_service" | head -n 1)" ]; then
  if ! compose_run exec -T "$api_service" curl --fail-with-body -sS --max-time 10 \
    "${PRD_AGENT_ASSET_STORAGE_READINESS_INTERNAL_URL:-http://localhost:8080/health/ready?force=true}" \
    > "$asset_readiness_baseline"; then
    echo "WARN: 发布前对象存储检查未通过，部署后将按故障代码复核。"
  fi
fi

refresh_gateway_after_compose() {
  gateway_service="${PRD_AGENT_GATEWAY_SERVICE:-gateway}"
  if [ -z "$(printf '%s' "$gateway_service" | xargs || true)" ]; then
    echo "Gateway refresh skipped: PRD_AGENT_GATEWAY_SERVICE is empty"
    return 0
  fi

  if compose_run config --services 2>/dev/null | grep -Fxq "$gateway_service"; then
    gateway_container_id="$(compose_run ps -q "$gateway_service" 2>/dev/null | head -n 1)"
    gateway_running=""
    if [ -n "$gateway_container_id" ]; then
      gateway_running="$(docker inspect --format '{{.State.Running}}' "$gateway_container_id" 2>/dev/null || true)"
    fi
    if [ "$gateway_running" = "true" ]; then
      echo "Synchronizing active gateway config and reloading in place without changing its container IP..."
      sync_active_gateway_nginx_config
      if [ -n "$release_relay" ]; then
        # Recreating the live ingress to fix a stale bind mount would interrupt all requests.
        gateway_bind_mount_probe "$gateway_container_id" "$active_static_root" "$active_nginx_conf_root" || {
          echo "ERROR: 网关挂载不一致，停止切换并保留当前网关" >&2
          return 1
        }
      fi
      gateway_reconcile_bind_mounts \
        "$gateway_container_id" \
        "$active_static_root" \
        "$active_nginx_conf_root" \
        "$compose_project_directory" \
        "$gateway_service"
    else
      echo "Starting gateway service for the first time..."
      compose_run up -d --no-deps "$gateway_service"
      reload_active_gateway
      gateway_config_synced=1
    fi
  else
    echo "Gateway refresh skipped: service '$gateway_service' not found in compose"
  fi
}

wait_for_llmgw_serving_readiness() {
  timeout_seconds="${LLMGW_SERVING_READY_TIMEOUT_SECONDS:-180}"
  if ! printf '%s' "$timeout_seconds" | grep -Eq '^[0-9]+$' || [ "$timeout_seconds" -lt 1 ]; then
    echo "ERROR: LLMGW_SERVING_READY_TIMEOUT_SECONDS must be a positive integer" >&2
    exit 1
  fi

  services=""
  for service in llmgw-serve llmgw-serve-b; do
    if compose_run config --services 2>/dev/null | grep -Fxq "$service"; then
      services="$services $service"
    fi
  done
  services="$(printf '%s' "$services" | xargs || true)"
  if [ -z "$services" ]; then
    echo "LLM Gateway serving readiness wait skipped: no serving services in compose"
    return 0
  fi

  echo "Waiting for LLM Gateway serving readiness: services=$services timeout=${timeout_seconds}s"
  deadline=$(( $(date +%s) + timeout_seconds ))
  while :; do
    all_ready=1
    states=""
    for service in $services; do
      container_id="$(compose_run ps -q "$service" 2>/dev/null | head -n 1)"
      if [ -z "$container_id" ]; then
        state="missing"
        all_ready=0
      else
        running="$(docker inspect --format '{{.State.Running}}' "$container_id" 2>/dev/null || true)"
        health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$container_id" 2>/dev/null || true)"
        state="running=$running,health=$health"
        if [ "$running" != "true" ] || [ "$health" != "healthy" ]; then
          all_ready=0
        fi
        if [ "$health" = "unhealthy" ] || [ "$running" = "false" ]; then
          echo "ERROR: serving service $service cannot become ready ($state)" >&2
          compose_run ps >&2 || true
          exit 1
        fi
      fi
      states="$states $service[$state]"
    done

    if [ "$all_ready" = "1" ]; then
      echo "LLM Gateway serving readiness: PASS$states"
      return 0
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "ERROR: serving readiness timeout after ${timeout_seconds}s:$states" >&2
      compose_run ps >&2 || true
      exit 1
    fi
    sleep 2
  done
}

# 设计执行服务是本次发布涉及的专项服务：引擎没就绪就不许记成功（生产发布安全规则条目 3）。
# 判据只认 compose 里声明的容器健康检查（匿名 /healthz/ready，引擎健康才 200）。
wait_for_design_runtime_readiness() {
  design_service="design-opendesign"
  if ! compose_run config --services 2>/dev/null | grep -Fxq "$design_service"; then
    echo "Design runtime readiness wait skipped: no $design_service service in compose"
    return 0
  fi
  design_timeout_seconds="${DESIGN_RUNTIME_READY_TIMEOUT_SECONDS:-420}"
  if ! printf '%s' "$design_timeout_seconds" | grep -Eq '^[0-9]+$' || [ "$design_timeout_seconds" -lt 1 ]; then
    echo "ERROR: DESIGN_RUNTIME_READY_TIMEOUT_SECONDS must be a positive integer" >&2
    return 1
  fi
  echo "Waiting for design runtime readiness: service=$design_service timeout=${design_timeout_seconds}s"
  design_deadline=$(( $(date +%s) + design_timeout_seconds ))
  while :; do
    design_container_id="$(compose_run ps -q "$design_service" 2>/dev/null | head -n 1)"
    design_running=""
    design_health="missing"
    if [ -n "$design_container_id" ]; then
      design_running="$(docker inspect --format '{{.State.Running}}' "$design_container_id" 2>/dev/null || true)"
      design_health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$design_container_id" 2>/dev/null || true)"
    fi
    design_state="running=${design_running:-none},health=$design_health"
    if [ "$design_running" = "true" ] && [ "$design_health" = "healthy" ]; then
      echo "Design runtime readiness: PASS $design_service[$design_state]"
      return 0
    fi
    if [ "$design_health" = "unhealthy" ] || [ "$design_running" = "false" ]; then
      echo "ERROR: design runtime $design_service cannot become ready ($design_state); see: docker logs $design_service" >&2
      return 1
    fi
    if [ "$(date +%s)" -ge "$design_deadline" ]; then
      echo "ERROR: design runtime readiness timeout after ${design_timeout_seconds}s: $design_service[$design_state]" >&2
      return 1
    fi
    sleep 3
  done
}

design_runtime_degraded() {
  design_id="$(compose_run ps -q design-opendesign | head -n 1)"
  [ -n "$design_id" ] && [ "$(docker inspect --format '{{.State.Running}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$design_id")" = "true/unhealthy" ]
}

check_design_runtime_after_deploy() {
  if wait_for_design_runtime_readiness; then
    return 0
  fi
  # /healthz/ready 验证容器内的浏览器、镜像资源和引擎兼容性，属于运行时检查。
  if [ "$design_before_degraded" = "1" ] && [ "$design_in_scope" = "0" ] && design_runtime_degraded; then
    echo "WARN: 设计引擎的就绪故障在本次发布前已存在，继续发布。" >&2
    return 0
  fi
  return 1
}

design_in_scope=1
design_before_degraded=0
if design_runtime_degraded; then
  design_before_degraded=1
  echo "WARN: 发布前设计引擎就绪检查已异常。"
fi

if [ "$LLMGW_VERIFY_ONLY" = "1" ]; then
  echo "LLM Gateway verify-only: preserving current containers"
  if [ "$static_only_mode" = "1" ]; then
    release_failure_stage="serving-readiness"
    wait_for_llmgw_serving_readiness
    release_failure_stage="design-runtime-readiness"
    design_in_scope=0
    check_design_runtime_after_deploy
  fi
  release_failure_stage="asset-storage-readiness"
  run_asset_storage_readiness
  activate_pending_static_release
else
  release_failure_stage="compose-update"
  # 索引先建、代码后切：此时还没有替换任何容器，拦截项在这里终止发布不影响线上。
  # 回滚不删索引（多一条索引对旧代码无影响）。连接默认沿用 api 容器的 Mongo 配置，见脚本头注释。
  release_failure_stage="mongo-indexes"
  python3 scripts/release-mongo-indexes.py apply --evidence "${release_evidence_file%.json}.mongo-indexes.json"
  release_failure_stage="compose-update"
  capture_production_runtime
  select_release_features
  echo "Ensuring Docker network exists..."
  docker network inspect prdagent-network >/dev/null 2>&1 || docker network create prdagent-network
  compose_started=1
  ensure_design_runtime_api_key
  echo "Activating standalone nginx config (default.conf -> branches/_standalone.conf) ..."
  static_release_atomic_link "$DEFAULT_CONF" "branches/_standalone.conf"

  release_services="api llmgw llmgw-serve llmgw-serve-b llmgw-web design-opendesign"
  if [ -n "$gateway_container_id" ]; then
    release_failure_stage="parallel-warmup"
    gateway_bind_mount_probe "$gateway_container_id" "$active_static_root" "$active_nginx_conf_root"
    release_relay="maprelay-$(python3 -c 'import secrets; print(secrets.token_hex(8))')"
    (
      configure_map_production_login
      compose_run config --format json | handoff start
    )
    (readiness_relay="$release_relay"; run_asset_storage_readiness)
    release_failure_stage="drain-old-workers"
    route_to_relay
    # Compose recreates dependencies by default. The database, cache and
    # gateway must keep their container IDs throughout a live release.
    release_services="--no-deps $release_services"
  elif [ "$(cat "$runtime_rollback_dir/containers.json")" != "{}" ]; then
    echo "ERROR: 已有运行环境但网关不可用，禁止按首次安装覆盖服务" >&2
    exit 1
  fi
  release_failure_stage="compose-update"
  apps_replaced=1
  echo "Starting permanent application services..."
  (
    configure_map_production_login
    # shellcheck disable=SC2086
    compose_run up -d --force-recreate $release_services
  )

  release_failure_stage="runtime-image-verification"
  verify_runtime_images
  if [ -n "$release_relay" ]; then
    release_failure_stage="permanent-readiness"
    handoff ready
  fi

  release_failure_stage="serving-readiness"
  wait_for_llmgw_serving_readiness

  release_failure_stage="design-runtime-readiness"
  check_design_runtime_after_deploy

  release_failure_stage="asset-storage-readiness"
  run_asset_storage_readiness

  activate_pending_static_release

  release_failure_stage="drain-relay-workers"
  relay_serving=0
  refresh_gateway_after_compose
  if [ -n "$release_relay" ]; then
    [ "$gateway_config_synced" = 1 ] || exit 1
    relay_drained=1
    handoff verify
  fi

fi

release_failure_stage="llmgw-post-deploy-verification"
run_llmgw_post_deploy_verification_if_needed

if [ "$compose_started" = "1" ]; then
  release_failure_stage="release-image-pins"
  persist_release_image_pins
fi

release_failure_stage="public-product-surface"
if [ "$static_only_mode" = "1" ]; then
  run_public_surface_smoke "$public_smoke_json" "${PRD_AGENT_PUBLIC_SMOKE_ATTEMPTS:-12}" "$static_commit" "$runtime_commit"
  runtime_identity_after_file="$tmp_dir/runtime-identity-after.txt"
  capture_runtime_identity "$runtime_identity_after_file"
  if ! cmp -s "$runtime_identity_before_file" "$runtime_identity_after_file"; then
    echo "ERROR: static-only release changed one or more runtime container identities" >&2
    exit 1
  fi
  if [ "$(file_sha256 "$compose_dotenv_file")" != "$static_only_dotenv_sha_before" ]; then
    echo "ERROR: static-only release changed the production env file" >&2
    exit 1
  fi
  echo "Static-only runtime identity: all six containers preserved"
else
  run_public_surface_smoke "$public_smoke_json"
fi

release_completed=1

write_deploy_receipt() {
  deploy_receipt_file="$(printf '%s' "${LLMGW_DEPLOY_RECEIPT_FILE:-}" | xargs || true)"
  if [ -n "$deploy_receipt_file" ]; then
    deploy_receipt_dir="$(dirname -- "$deploy_receipt_file")"
    mkdir -p "$deploy_receipt_dir" || return 1
    deploy_receipt_tmp="${deploy_receipt_file}.tmp.$$"
    {
      printf 'RELEASE_REF=%s\n' "$TAG"
      printf 'DEPLOYED_AT=%s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
    } > "$deploy_receipt_tmp" || return 1
    mv "$deploy_receipt_tmp" "$deploy_receipt_file" || return 1
    echo "LLM Gateway deploy receipt written: $deploy_receipt_file"
  fi
}

if [ "$compose_started" = "1" ] && ! write_deploy_receipt; then
  echo "WARN: 发布已通过公网验证，写入网关发布回执失败。" >&2
fi

release_failure_stage="release-evidence"
if write_release_evidence success "" "not-needed"; then
  echo "Production release completed with public surface evidence: $release_evidence_file"
else
  echo "WARN: 无法写入本机证据文件，公网验证结果已保留在 CDS 发布日志中。" >&2
  echo "Production release completed with public surface evidence: CDS release log for $TAG"
fi
