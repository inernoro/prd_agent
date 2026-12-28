"""Version ranges for the update center. A prepared release is not a tag."""
from __future__ import annotations

import argparse
import datetime
import hashlib
import re
import subprocess
import sys
from pathlib import Path

from changelog_merge import write_atomic

LOG = Path("CHANGELOG.md")
VERSION = r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?"
BASE = re.compile(r"^<!-- changelog-base: ([0-9a-f]{40}) -->$", re.M)
ARCHIVE = re.compile(r"^<!-- changelog-archive: ([0-9a-f]{64}) -->\n", re.M)
RANGE = re.compile(
    rf"^## \[({VERSION})\] - \d{{4}}-\d{{2}}-\d{{2}}\n"
    r"<!-- changelog-range: ([0-9a-f]{40})\.\.([0-9a-f]{40}) -->$", re.M
)
PENDING = "## [未发布]\n"


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], encoding="utf-8").rstrip("\n")


def require(condition: bool, reason: str) -> None:
    if not condition:
        raise SystemExit(reason)


def markers(text: str) -> tuple[str, list[tuple[str, str, str]]]:
    archive = ARCHIVE.search(text)
    require(archive is not None and not ARCHIVE.search(text, archive.end())
            and hashlib.sha256(text[archive.end():].encode()).hexdigest() == archive[1],
            "历史归档不完整，请从原始提交核对版本记录。")
    prefix = text[:archive.start()]
    bases = BASE.findall(prefix)
    ranges = RANGE.findall(prefix)
    versions = [version for version, _, _ in ranges]
    headers = re.findall(r"^##\s*\[([^\]\n]+)\]", prefix, re.M)
    require(len(bases) == 1 and PENDING in prefix, "缺少唯一的迁移起点或未发布区。")
    require(headers == ["未发布", *versions] and len(set(versions)) == len(versions) and
            len(ranges) == len(re.findall(r"^<!-- changelog-range:", prefix, re.M)) and
            (not ranges or ranges[-1][1] == bases[0]), "版本范围缺失或损坏。")
    return bases[0], ranges


def verify_preparation(commit: str, version: str, through: str) -> None:
    # A lightweight or annotated v-tag must resolve to the *preparation* commit.
    require(git("show", "-s", "--format=%P", commit) == through,
            f"v{version} 的提交与备料范围不符，请重新核对版本。")
    require(git("diff", "--name-only", through, commit) == "CHANGELOG.md",
            "备料提交必须只更新版本说明。")
    _, ranges = markers(subprocess.check_output(["git", "show", f"{commit}:CHANGELOG.md"], encoding="utf-8"))
    require(bool(ranges) and ranges[0][0] == version and ranges[0][2] == through,
            f"v{version} 的标签与版本说明不符。")


def base_commit(text: str, head: str) -> str:
    start, ranges = markers(text)
    if ranges:
        version, _, through = ranges[0]
        tag = f"refs/tags/v{version}"
        require(subprocess.run(["git", "show-ref", "--verify", "--quiet", tag]).returncode == 0,
                f"上次备料 v{version} 尚无本地标签，请先核实远端标签与发布状态。")
        start = git("rev-parse", f"{tag}^{{commit}}")
        verify_preparation(start, version, through)
        require(git("log", "-1", "--format=%H", head, "--", str(LOG)) == start,
                "版本说明在上次标签后发生了未核实的改动。")
    require(subprocess.run(["git", "merge-base", "--is-ancestor", start, head]).returncode == 0,
            "版本起点不在目标历史中，请核对分支和完整历史。")
    return start


def prepare(text: str, version: str, date: str, notes: str, start: str, head: str) -> str:
    require(re.fullmatch(VERSION, version) is not None, "版本号无效。")
    require(not re.search(rf"^## \[{re.escape(version)}\]", text, re.M), "版本已存在。")
    require(all(line.startswith(">") for line in notes.splitlines()), "更新说明须为引用行。")
    header = f"## [{version}] - {datetime.date.fromisoformat(date)}\n<!-- changelog-range: {start}..{head} -->\n"
    if notes:
        header += "\n" + notes + "\n"
    return text.replace(PENDING, PENDING + "\n" + header, 1)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--prepare", metavar="VERSION")
    action.add_argument("--verify-release", metavar="VERSION")
    parser.add_argument("--date")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    require(git("rev-parse", "--is-shallow-repository") == "false",
            "无法从浅克隆核对完整版本范围，请先取得完整历史与标签。")
    require(not any(Path("changelogs").rglob("*.[mM][dD]")), "发现旧碎片，请先核对合入历史。")
    text = LOG.read_text(encoding="utf-8")
    head = git("rev-parse", "HEAD")
    if args.verify_release:
        _, ranges = markers(text)
        require(bool(ranges) and ranges[0][0] == args.verify_release, "请先为目标版本运行 release-prepare。")
        verify_preparation(head, args.verify_release, ranges[0][2])
        return

    start = base_commit(text, head)
    revision = f"{start}..{head}"
    print(f"Git 范围 {revision}（不含起点）")
    print(git("log", "--no-merges", "--format=%h %s", revision))
    if args.prepare:
        require(start != head, "上次发布后没有新提交。")
        result = prepare(text, args.prepare, args.date, sys.stdin.read().rstrip("\n"), start, head)
        markers(result)
        if args.dry_run:
            print(result.split(PENDING, 1)[1][:len(result) - len(text)].strip())
            return
        require(git("rev-parse", "HEAD") == head and
                not subprocess.run(["git", "diff", "--quiet", head, "--", str(LOG)]).returncode,
                "备料时提交或更新记录发生变化，请重新核对。")
        write_atomic(str(LOG), result)


if __name__ == "__main__":
    main()
