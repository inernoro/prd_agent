# MAP 设计执行服务（OpenDesign 引擎）镜像。
#
# 一个容器里跑两个进程：
#   - 本服务（Node，/opt/map-design-runtime），以 root 运行，实现 map-design-executor-v1 协议，
#     负责拉起 / 停止 / 重启引擎、铺工作区、质量闸门、结果打包、模型出口转发口；
#   - OpenDesign daemon（镜像自带的 apps/daemon/dist/cli.js），由本服务以 open-design 用户拉起，
#     Codex 由 daemon 以 agentId 'codex' 拉起，同样以 open-design 用户运行。
# 两个 uid 分开是隔离边界的一部分：引擎（及它执行的模型命令）读不到本服务进程的环境变量与内存里的票据。
# 进程管理：tini 作为 PID 1 收养孤儿进程；daemon 由本服务监管，意外退出会在 /v1/capabilities 如实报告
# 并自动清空工作目录后重新拉起（见 src/engine/lifecycle.ts、src/tasks.ts）。
#
# 构建上下文：design-runtime/opendesign（见 .github/workflows/branch-image.yml 的 design-opendesign-image）。

FROM ghcr.io/nexu-io/od:0.21.1 AS build
USER root
WORKDIR /build
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build

FROM ghcr.io/nexu-io/od:0.21.1

LABEL org.opencontainers.image.source="https://github.com/inernoro/prd_agent" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.description="MAP design runtime service (map-design-executor-v1) on OpenDesign 0.21.1 with Codex CLI 0.143.0"

USER root

ARG DESIGN_RUNTIME_CHROMIUM_VERSION=156.0.8078.79
ARG DESIGN_RUNTIME_CHROMIUM_RELEASE=0

ENV DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium-browser \
    DESIGN_RUNTIME_BROWSER_VERSION=${DESIGN_RUNTIME_CHROMIUM_VERSION}

WORKDIR /opt/map-design-runtime
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile \
    && apk add --no-cache chromium="${DESIGN_RUNTIME_CHROMIUM_VERSION}-r${DESIGN_RUNTIME_CHROMIUM_RELEASE}" \
    && test -x "$DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH"

# 与 cds/open-design-runtime/Dockerfile 同一个钉住版本，并在构建时核对。
RUN npm install --global --ignore-scripts=false @openai/codex@0.143.0 \
    && test "$(codex --version)" = "codex-cli 0.143.0" \
    && npm cache clean --force

# 原生成片技能只有文件格式及交付流程；用户风格由各任务自己的输入包提供。
RUN apk add --no-cache curl git ffmpeg python3 font-noto-cjk \
    && ffmpeg -version >/dev/null
COPY skills/map-code-film/ /opt/map-design-runtime/skills/map-code-film/
COPY scripts/configure-code-film-prompt.mjs /tmp/configure-code-film-prompt.mjs
RUN node /tmp/configure-code-film-prompt.mjs \
    && rm /tmp/configure-code-film-prompt.mjs

COPY THIRD_PARTY_NOTICES.md /usr/share/doc/map-design-runtime/THIRD_PARTY_NOTICES.md
COPY --from=build /build/dist /opt/map-design-runtime/dist
COPY scripts/image-browser-smoke.mjs /opt/map-design-runtime/scripts/image-browser-smoke.mjs

# 工作目录与引擎数据目录归引擎用户；浏览器质量证据由同一个降权用户写入专用目录。
# 产物导出目录仍只归本服务（root），引擎与浏览器子进程读不到也写不进。
RUN mkdir -p /home/open-design /workspace /app/design-templates /app/.od \
        /var/lib/map-design-runtime/output /var/lib/map-design-runtime/browser-quality \
        /var/lib/map-design-runtime/film-recovery \
    && chown open-design:open-design /home/open-design /workspace /app/design-templates /app/.od \
        /var/lib/map-design-runtime/browser-quality \
    && chmod 0711 /var/lib/map-design-runtime \
    && chmod 0700 /home/open-design /var/lib/map-design-runtime/output /var/lib/map-design-runtime/browser-quality /var/lib/map-design-runtime/film-recovery

# 构建产物只有在降权用户能真实拉起固定版本 Chromium，并分别创建桌面与移动视口时才可发布。
# 这条零模型自检会在 Alpine 包、Playwright 协议或沙箱权限漂移时直接让镜像构建失败。
RUN su open-design -s /bin/sh -c \
    "HOME=/home/open-design \
     DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH='$DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH' \
     DESIGN_RUNTIME_BROWSER_VERSION='$DESIGN_RUNTIME_BROWSER_VERSION' \
     node /opt/map-design-runtime/scripts/image-browser-smoke.mjs"

# 基础镜像的 NODE_OPTIONS（192 MB 堆上限）是给 daemon 的，daemon 的环境由本服务显式传入；
# 本服务自己要处理最大 64 MB 的任务包与 128 MB 的产物，堆上限在启动命令里单独给。
ENV NODE_OPTIONS= \
    DESIGN_RUNTIME_PORT=8093

EXPOSE 8093
WORKDIR /app
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--max-old-space-size=1024", "/opt/map-design-runtime/dist/index.js"]
