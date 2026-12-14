"""Refresh the MAP cloud checkout. Never rebase, stash or switch branches."""

import argparse
import os
from pathlib import Path
import subprocess
import sys


def git(*args, timeout=None):
    # A transport error may include a private remote URL. Only print our diagnostics.
    return subprocess.run(
        ["git", *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0"}, timeout=timeout,
    )


def read(*args):
    result = git(*args)
    result.check_returncode()
    return os.fsdecode(result.stdout).strip()


def in_progress():
    return any(Path(read("rev-parse", "--git-path", name)).exists() for name in (
        "MERGE_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD",
        "REVERT_HEAD", "sequencer", "BISECT_START", "index.lock",
    ))


def main():
    parser = argparse.ArgumentParser(description="获取最新主干，仅在安全时快进云端工作区")
    parser.add_argument("--fetch-only", action="store_true", help="只获取主干，不改工作区")
    args = parser.parse_args()
    if read("rev-parse", "--show-prefix"):
        parser.error("请从仓库根目录运行")
    head = read("rev-parse", "--verify", "HEAD")
    branch = read("branch", "--show-current")
    print(f"当前分支 {branch or 'detached'}，HEAD={head}", flush=True)
    result = git("fetch", "--no-tags", "--no-recurse-submodules", "origin",
                 "refs/heads/main:refs/remotes/origin/main", timeout=90)
    if result.returncode:
        hint = ("当前 Git 缺少 HTTPS 传输组件，请切换到完整安装的 Git。"
                if b"remote-https" in result.stderr and b"not a git command" in result.stderr
                else "请检查 origin、网络与读取授权。")
        print(f"无法获取最新主干，{hint}未使用本地缓存更新。", file=sys.stderr)
        return 1
    target = read("rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
    print(f"origin/main={target}")
    if head == target:
        print("当前提交与主干一致。")
        return 0
    if args.fetch_only or branch not in ("main", "work"):
        reason = "只获取主干或当前为指定版本、任务分支"
    elif in_progress() or read("status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"):
        reason = "存在未提交文件或 Git 操作尚未结束"
    elif git("merge-base", "--is-ancestor", head, target).returncode:
        reason = "当前提交不在主干历史中，或历史不完整"
    elif read("branch", "--show-current") != branch or read("rev-parse", "HEAD") != head:
        reason = "获取期间工作区版本发生变化"
    else:
        # Pin the fetched SHA even if another worktree refreshes origin/main.
        result = git("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", target)
        if result.returncode or read("rev-parse", "HEAD") != target:
            print("未完成安全快进，请核对文件冲突和 Git 状态。", file=sys.stderr)
            return 1
        print(f"已快进，HEAD={target}。请重新读取仓库规则与所需技能。")
        return 0
    print(f"保留当前检出（{reason}）。可从上面的主干提交读取 .claude/skills 和 .agents/skills。")
    return 0 if args.fetch_only else 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, subprocess.SubprocessError):
        sys.exit("Git 检查失败或超时，无法确认同步。请核对工作区和远端连接。")
