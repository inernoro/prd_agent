#!/usr/bin/env bash
# CDS 后台进程 supervisor
#
# 2026-05-28 用户反馈:"Linux service 越来越鸡肋",改用纯后台进程。
# 目标:
#   - 替代 systemd 的 Restart=always
#   - 默认等待 2s 后重启，只有约定好的 master 自更新可立即接管
#   - 接到 SIGTERM 优雅关闭(传给 child,等 child 退出)
#   - 写 PID 文件供 stop/status 用
#   - 日志追加到 /var/log/cds-*.log,不抢 stdout
#   - 不限制任何资源(没有 cgroup 包裹)
#
# 用法:
#   ./cds-supervisor.sh master    # 启动 master daemon
#   ./cds-supervisor.sh forwarder  # 启动 forwarder
#   ./cds-supervisor.sh status master
#   ./cds-supervisor.sh stop master

set -u

SUBCMD="${1:-master}"
shift || true

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CDS_ROOT="${CDS_REPO_ROOT:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
NODE_BIN="${CDS_NODE_BIN:-$(command -v node 2>/dev/null || true)}"
RUN_DIR="${CDS_RUN_DIR:-$CDS_ROOT/cds/.cds}"
LOG_DIR="${CDS_LOG_DIR:-$CDS_ROOT/cds/.cds/logs}"
RESTART_DELAY_SEC="${CDS_RESTART_DELAY_SEC:-2}"
RAPID_FAILURE_WINDOW_SEC="${CDS_RAPID_FAILURE_WINDOW_SEC:-30}"
RAPID_FAILURE_LIMIT="${CDS_RAPID_FAILURE_LIMIT:-5}"
CIRCUIT_BREAK_SEC="${CDS_CIRCUIT_BREAK_SEC:-300}"

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "CDS supervisor: 找不到可执行的 Node.js，请设置 CDS_NODE_BIN" >&2
  exit 78
fi

mkdir -p "$RUN_DIR" "$LOG_DIR" 2>/dev/null || true

# launchd/systemd 不继承交互 shell。supervisor 自己加载项目唯一环境文件，保证
# Mongo URI、存储模式和认证配置在 child 重启后仍一致。
if [ -f "$CDS_ROOT/cds/.cds.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$CDS_ROOT/cds/.cds.env"
  set +a
fi

case "$SUBCMD" in
  master)
    ROLE=master
    SCRIPT="$CDS_ROOT/cds/dist/index.js"
    ;;
  forwarder)
    ROLE=forwarder
    SCRIPT="$CDS_ROOT/cds/dist/forwarder-main.js"
    ;;
  *)
    # 不是启动子命令,转给管理操作
    ;;
esac

PID_FILE="${CDS_CHILD_PID_FILE:-$RUN_DIR/cds-${ROLE:-unknown}.pid}"
SUPERVISOR_PID_FILE="${CDS_SUPERVISOR_PID_FILE:-$RUN_DIR/cds-${ROLE:-unknown}.supervisor.pid}"
LOG_FILE="${CDS_LOG_FILE:-$LOG_DIR/cds-${ROLE:-unknown}.log}"

run_loop() {
  local role="$1" script="$2"
  # Codex review(PR #684, P1):@reboot crontab 启动时 cwd 是 /root 或 /,而 master
  # 用 process.cwd() 推 cds.config.json + 默认 repoRoot。不 chdir 就会在错误目录读写
  # state。spawn node 前先切到 repo 的 cds/ 目录,保证配置/状态落在正确的树。
  if ! cd "$CDS_ROOT/cds" 2>/dev/null; then
    echo "[supervisor $role $(date -u '+%Y-%m-%dT%H:%M:%SZ')] FATAL: 无法 cd 到 $CDS_ROOT/cds,检查 CDS_REPO_ROOT" >&2
    exit 1
  fi
  # 自己注册到 supervisor pid 文件
  echo $$ > "$SUPERVISOR_PID_FILE"
  local child=""
  trap '
    [ -n "$child" ] && kill -TERM "$child" 2>/dev/null
    [ -n "$child" ] && wait "$child" 2>/dev/null
    rm -f "$PID_FILE" "$SUPERVISOR_PID_FILE"
    echo "[supervisor $role $(date -u '+%Y-%m-%dT%H:%M:%SZ')] shutdown clean"
    exit 0
  ' TERM INT

  echo "[supervisor $role $(date -u '+%Y-%m-%dT%H:%M:%SZ')] starting,script=$script"
  local rapid_failures=0
  while true; do
    local started_epoch; started_epoch="$(date +%s)"
    if [ "$role" = "master" ]; then
      # 只向直属 master 声明支持自更新交接码 85。显式设置的重启间隔仍优先。
      local handoff_parent=""
      if [ -z "${CDS_RESTART_DELAY_SEC:-}" ]; then handoff_parent=$$; fi
      CDS_MASTER_HANDOFF_PARENT_PID="$handoff_parent" "$NODE_BIN" "$script" "${CDS_CONFIG:-cds.config.json}" &
    else
      "$NODE_BIN" "$script" &
    fi
    child=$!
    echo $child > "$PID_FILE"
    echo "[supervisor $role $(date -u '+%Y-%m-%dT%H:%M:%SZ')] child pid=$child"
    wait $child
    local rc=$?
    local runtime_sec=$(( $(date +%s) - started_epoch ))
    if [ "$runtime_sec" -lt "$RAPID_FAILURE_WINDOW_SEC" ]; then
      rapid_failures=$((rapid_failures + 1))
    else
      rapid_failures=0
    fi
    if [ "$rapid_failures" -ge "$RAPID_FAILURE_LIMIT" ]; then
      echo "[supervisor $role $(date -u '+%Y-%m-%dT%H:%M:%SZ')] child 连续 ${rapid_failures} 次快速退出，熔断 ${CIRCUIT_BREAK_SEC}s，避免配置错误重启风暴"
      sleep "$CIRCUIT_BREAK_SEC"
      rapid_failures=0
    elif [ "$role" = "master" ] && [ "$rc" -eq 85 ] && [ -n "${handoff_parent:-}" ]; then
      echo "[supervisor $role $(date -u '+%Y-%m-%dT%H:%M:%SZ')] child exited code=$rc,runtime=${runtime_sec}s,自更新交接，立即重启"
    else
      echo "[supervisor $role $(date -u '+%Y-%m-%dT%H:%M:%SZ')] child exited code=$rc,runtime=${runtime_sec}s,${RESTART_DELAY_SEC}s 后重启"
      sleep "$RESTART_DELAY_SEC"
    fi
  done
}

case "$SUBCMD" in
  master|forwarder)
    exec >> "$LOG_FILE" 2>&1
    run_loop "$ROLE" "$SCRIPT"
    ;;

  status)
    ROLE2="${1:-master}"
    PID_F="$RUN_DIR/cds-${ROLE2}.pid"
    SUP_F="$RUN_DIR/cds-${ROLE2}.supervisor.pid"
    if [ -f "$PID_F" ] && kill -0 "$(cat "$PID_F")" 2>/dev/null; then
      echo "cds-${ROLE2}: running pid=$(cat "$PID_F") supervisor=$(cat "$SUP_F" 2>/dev/null || echo '?')"
    else
      echo "cds-${ROLE2}: not running"
      exit 1
    fi
    ;;

  stop)
    ROLE2="${1:-master}"
    SUP_F="$RUN_DIR/cds-${ROLE2}.supervisor.pid"
    CHILD_F="$RUN_DIR/cds-${ROLE2}.pid"
    # Codex review(PR #684, P2):node 子进程是 supervisor 用 `&` 拉起的独立进程。
    # 若 supervisor 在 5s 内没退(忽略 SIGTERM),原来只 KILL supervisor 这个 shell,
    # child 会变孤儿继续跑,而 PID 文件已删、status 报 stopped → 下次启动重复起 /
    # 端口冲突。修复:超时路径除了 KILL supervisor,也 KILL 记录在 CHILD_F 里的子进程。
    child_pid=""
    [ -f "$CHILD_F" ] && child_pid=$(cat "$CHILD_F" 2>/dev/null)
    if [ -f "$SUP_F" ]; then
      sup_pid=$(cat "$SUP_F")
      if kill -0 "$sup_pid" 2>/dev/null; then
        echo "stopping cds-${ROLE2} supervisor pid=$sup_pid"
        kill -TERM "$sup_pid"
        # 等 5s
        for i in 1 2 3 4 5; do
          sleep 1
          kill -0 "$sup_pid" 2>/dev/null || break
        done
        if kill -0 "$sup_pid" 2>/dev/null; then
          echo "cds-${ROLE2}: supervisor 未在 5s 内退出,强杀 supervisor + child"
          kill -KILL "$sup_pid" 2>/dev/null
          # supervisor 被 KILL,其 TERM trap 不会执行 → child 成孤儿,这里显式收掉
          [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null && kill -KILL "$child_pid" 2>/dev/null
        fi
      fi
    fi
    # 兜底:即便走了优雅路径,确认 child 真的没了(防 trap 竞态)
    [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null && kill -KILL "$child_pid" 2>/dev/null
    rm -f "$CHILD_F" "$SUP_F"
    echo "cds-${ROLE2}: stopped"
    ;;

  *)
    cat >&2 <<HELP
Usage: $0 <master|forwarder|status|stop> [args]

  master                    Run cds-master daemon under supervision
  forwarder                 Run cds-forwarder daemon under supervision
  status <master|forwarder> Show running status
  stop <master|forwarder>   Send SIGTERM, wait, then SIGKILL

环境变量:
  CDS_REPO_ROOT (默认 /root/inernoro/prd_agent)
  CDS_NODE_BIN (默认 /opt/node22/bin/node)
  CDS_RUN_DIR (默认 /run/cds)
  CDS_LOG_DIR (默认 /var/log/cds)
  CDS_RESTART_DELAY_SEC (默认 2)

启动示例(用 setsid 完全脱离 shell,机器重启后失效;配合 crontab @reboot):
  setsid $0 master   < /dev/null > /dev/null 2>&1 &
  setsid $0 forwarder < /dev/null > /dev/null 2>&1 &
HELP
    exit 2
    ;;
esac
