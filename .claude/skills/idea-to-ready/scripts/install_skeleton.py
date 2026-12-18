#!/usr/bin/env python3
"""把「从想法开始」骨架装进一个项目：AGENTS.md、idea/ 五份文件、prototype/ 起步模板和本技能。

已存在的文件一律跳过，不覆盖。迁移旧项目时先按 reference/migration-prompt.md 归档，再运行本脚本。

用法：
  python3 install_skeleton.py --root <项目目录>
  python3 install_skeleton.py --root . --skill-dir .claude/skills   # Claude Code 使用者
  python3 install_skeleton.py --root . --dry-run
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

SKILL_ROOT = Path(__file__).resolve().parent.parent
TEMPLATES = SKILL_ROOT / "templates"
SKILL_NAME = SKILL_ROOT.name
# 模板文件名到目标路径的特殊映射；其余按相对路径原样放。
RENAMES = {"gitignore": ".gitignore"}
SKIP_PARTS = {"__pycache__", "node_modules", "dist", "tests"}


def plan(root: Path, skill_dir: str) -> list[tuple[Path, Path]]:
    pairs: list[tuple[Path, Path]] = []
    for src in sorted(TEMPLATES.rglob("*")):
        if src.is_file() and not SKIP_PARTS.intersection(src.relative_to(TEMPLATES).parts):
            rel = src.relative_to(TEMPLATES).as_posix()
            pairs.append((src, root / RENAMES.get(rel, rel)))
    # 技能连同模板一起装进去：以后在目标项目里重新执行清洗，也能从本地模板补回骨架。
    dest_skill = root / skill_dir / SKILL_NAME
    for src in sorted(SKILL_ROOT.rglob("*")):
        rel = src.relative_to(SKILL_ROOT)
        if src.is_file() and not SKIP_PARTS.intersection(rel.parts):
            pairs.append((src, dest_skill / rel))
    return pairs


def install(root: Path, skill_dir: str = ".agents/skills", dry_run: bool = False) -> tuple[list[str], list[str]]:
    created: list[str] = []
    skipped: list[str] = []
    for src, dest in plan(root, skill_dir):
        rel = dest.relative_to(root).as_posix()
        if dest.exists():
            skipped.append(rel)
            continue
        created.append(rel)
        if not dry_run:
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)
    return created, skipped


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="安装「从想法开始」骨架")
    ap.add_argument("--root", default=".", help="目标项目目录")
    ap.add_argument("--skill-dir", default=".agents/skills", help="技能目录，Codex 用 .agents/skills，Claude Code 用 .claude/skills")
    ap.add_argument("--dry-run", action="store_true", help="只列出将要创建的文件")
    args = ap.parse_args(argv)

    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"目录不存在：{root}", file=sys.stderr)
        return 2
    created, skipped = install(root, args.skill_dir, args.dry_run)
    verb = "将创建" if args.dry_run else "已创建"
    print(f"{verb} {len(created)} 个文件，跳过已存在的 {len(skipped)} 个。")
    for rel in skipped:
        print(f"  已存在，未覆盖：{rel}")
    print("下一步：python3 " + f"{args.skill_dir}/{SKILL_NAME}/scripts/idea_check.py --root {args.root}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
