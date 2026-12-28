#!/usr/bin/env python3
"""Validate the acceptance-rule SSOT wiring.

This check keeps repository docs, skill fallback snapshots, official skill
bundles, and CDS publishing from drifting into separate rule copies.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
VISUAL_SKILL_REL = ".claude/skills/create-visual-test-to-kb"
VISUAL_SKILL_MD_REL = f"{VISUAL_SKILL_REL}/SKILL.md"

SOURCE_DOCS = [
    "doc/rule.acceptance.map-enterprise.md",
    "doc/rule.acceptance.report-quality.md",
    "doc/rule.acceptance.ssot.md",
    "doc/guide.acceptance.daily-sop.md",
    "doc/guide.acceptance.report-evidence.md",
    "doc/design.acceptance.knowledge-governance.md",
]

SNAPSHOT_SKILLS = [
    "acceptance-scenario-orchestrator",
    "create-visual-test-to-kb",
]

GENERIC_SKILLS = ["acceptance-test-design"]

SNAPSHOTS = [
    "rule.acceptance.map-enterprise.md",
    "rule.acceptance.report-quality.md",
    "rule.acceptance.ssot.md",
    "guide.acceptance.daily-sop.md",
    "guide.acceptance.report-evidence.md",
    "design.acceptance.knowledge-governance.md",
]

DOC_HEADER_RE = re.compile(
    r"^# .+\n\n> \*\*版本\*\*：v[0-9.]+ \| \*\*日期\*\*：\d{4}-\d{2}-\d{2} \| \*\*状态\*\*："
    r"(草案|规划中|开发中|已落地|已废弃)",
    re.M,
)


def fail(message: str) -> None:
    raise SystemExit(message)


def rel(path: str) -> Path:
    return ROOT / path


def require_file(path: str) -> None:
    if not rel(path).is_file():
        fail(f"missing file: {path}")


def require_contains(path: str, needle: str) -> None:
    text = rel(path).read_text(encoding="utf-8")
    if needle not in text:
        fail(f"{path} missing required text: {needle}")


def require_doc_header(path: str) -> None:
    text = rel(path).read_text(encoding="utf-8")
    if not DOC_HEADER_RE.search(text):
        fail(f"{path} missing required doc metadata header: 版本 | 日期 | 状态")


def run_snapshot_check() -> None:
    proc = subprocess.run(
        [sys.executable, "scripts/sync-acceptance-rule-snapshots.py", "--check"],
        cwd=ROOT,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    if proc.returncode != 0:
        fail(proc.stdout.strip() or "snapshot check failed")


def check_official_catalog() -> None:
    path = rel("prd-api/src/PrdAgent.Api/OfficialSkills/official-skills.generated.json")
    if not path.is_file():
        return
    catalog = json.loads(path.read_text(encoding="utf-8"))
    by_key = {item.get("key"): item for item in catalog.get("skills", [])}
    for skill in [*SNAPSHOT_SKILLS, *GENERIC_SKILLS]:
        item = by_key.get(skill)
        if not item:
            fail(f"official catalog missing skill: {skill}")
        files_by_path = {f.get("path"): f for f in item.get("files", [])}
        if "references/rules/manifest.json" not in files_by_path:
            fail(f"official catalog missing rules manifest: {skill}")
        if skill in GENERIC_SKILLS:
            for embedded_path in [
                "references/rules/manifest.json",
                "references/rules/baseline.md",
            ]:
                file_entry = files_by_path.get(embedded_path)
                if not file_entry:
                    fail(f"official catalog missing generic rule file: {skill}/{embedded_path}")
                if file_entry.get("truncated"):
                    fail(f"official catalog embedded rule file is truncated: {skill}/{embedded_path}")
                disk_text = rel(f".claude/skills/{skill}/{embedded_path}").read_text(encoding="utf-8")
                if file_entry.get("content") != disk_text:
                    fail(f"official catalog stale embedded rule file: {skill}/{embedded_path}")
            continue
        for embedded_path in ["references/rules/manifest.json", *[f"references/rules/{s}" for s in SNAPSHOTS]]:
            file_entry = files_by_path.get(embedded_path)
            if not file_entry:
                fail(f"official catalog missing rules snapshot: {skill}/{embedded_path}")
            if file_entry.get("truncated"):
                fail(f"official catalog embedded rule file is truncated: {skill}/{embedded_path}")
            disk_text = rel(f".claude/skills/{skill}/{embedded_path}").read_text(encoding="utf-8")
            if file_entry.get("content") != disk_text:
                fail(f"official catalog stale embedded rule snapshot: {skill}/{embedded_path}")


def parse_skill_versions(text: str) -> tuple[str, str]:
    """从 SKILL.md 解析 frontmatter metadata.version 与正文顶部 `> **版本**：vX.Y.Z`。"""
    fm = re.match(r"^---\r?\n(.*?)\r?\n---", text or "", re.S)
    if not fm:
        fail(f"{VISUAL_SKILL_MD_REL} missing YAML frontmatter")
    fm_ver_m = re.search(r'(?m)^\s*version:\s*["\']?(\d+\.\d+\.\d+)["\']?\s*$', fm.group(1))
    if not fm_ver_m:
        fail(f"{VISUAL_SKILL_MD_REL} frontmatter missing valid semver metadata.version (X.Y.Z)")
    body_ver_m = re.search(r"(?m)^>\s*\*\*版本\*\*：v(\d+\.\d+\.\d+)\b", text or "")
    if not body_ver_m:
        fail(f"{VISUAL_SKILL_MD_REL} header missing `> **版本**：vX.Y.Z`")
    return fm_ver_m.group(1), body_ver_m.group(1)


def parse_semver_tuple(ver: str) -> tuple[int, int, int]:
    m = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", (ver or "").strip())
    if not m:
        fail(f"invalid semver string: {ver!r}")
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def functional_skill_changes(changed_files: list[str]) -> list[str]:
    """筛出影响视觉验收技能协议、模板或生成页面的功能性变更路径（排除纯测试与同步快照）。"""
    hits: list[str] = []
    scripts_prefix = f"{VISUAL_SKILL_REL}/scripts/"
    templates_prefix = f"{VISUAL_SKILL_REL}/templates/"
    for raw in changed_files:
        path = (raw or "").strip().replace("\\", "/")
        if not path:
            continue
        if path in {VISUAL_SKILL_MD_REL, f"{VISUAL_SKILL_REL}/reference/standard-v2.md"}:
            hits.append(path)
            continue
        if path.startswith(templates_prefix):
            hits.append(path)
            continue
        if path.startswith(scripts_prefix):
            rel_name = path[len(scripts_prefix):]
            base_name = rel_name.rsplit("/", 1)[-1]
            if "__pycache__/" in rel_name or base_name.startswith("test_") or ".test." in base_name:
                continue
            hits.append(path)
    return hits


def check_skill_version_ssot(require_bump_against: str | None = None) -> None:
    """校验技能版本单源一致（SKILL.md <-> archive_report <-> report_quality_rules）及变更升版门禁。"""
    skill_text = rel(VISUAL_SKILL_MD_REL).read_text(encoding="utf-8")
    fm_ver, body_ver = parse_skill_versions(skill_text)
    if fm_ver != body_ver:
        fail(
            f"{VISUAL_SKILL_MD_REL} version drift: frontmatter metadata.version={fm_ver} "
            f"!= body header v{body_ver}"
        )

    scripts_dir = str(rel(f"{VISUAL_SKILL_REL}/scripts"))
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    import archive_report  # noqa: E402
    import report_quality_rules  # noqa: E402

    archive_ver = archive_report.get_skill_version()
    if archive_ver != fm_ver:
        fail(f"archive_report.get_skill_version()={archive_ver!r} != SKILL.md version {fm_ver!r}")
    rules_ver = report_quality_rules.get_current_skill_version()
    if rules_ver != fm_ver:
        fail(f"report_quality_rules.get_current_skill_version()={rules_ver!r} != SKILL.md version {fm_ver!r}")

    if not require_bump_against:
        return

    verify_ref = subprocess.run(
        ["git", "rev-parse", "--verify", f"{require_bump_against}^{{commit}}"],
        cwd=ROOT,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    if verify_ref.returncode != 0:
        fail(f"cannot resolve base ref {require_bump_against!r} for skill version bump check: {verify_ref.stdout.strip()}")

    diff_proc = subprocess.run(
        ["git", "diff", "--name-only", f"{require_bump_against}...HEAD"],
        cwd=ROOT,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    if diff_proc.returncode != 0:
        fail(f"git diff failed against {require_bump_against!r}: {diff_proc.stdout.strip()}")

    func_changes = functional_skill_changes(diff_proc.stdout.splitlines())
    if not func_changes:
        return

    base_proc = subprocess.run(
        ["git", "show", f"{require_bump_against}:{VISUAL_SKILL_MD_REL}"],
        cwd=ROOT,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    if base_proc.returncode != 0:
        return
    base_fm_ver, _ = parse_skill_versions(base_proc.stdout)
    if parse_semver_tuple(fm_ver) <= parse_semver_tuple(base_fm_ver):
        changed_preview = ", ".join(func_changes[:6])
        fail(
            "修改视觉验收技能实现或模板时必须递增版本号（禁止沿用旧版产出新页面）："
            f"基线 {require_bump_against} 版本为 v{base_fm_ver}，当前仍为 v{fm_ver}；"
            f"检测到功能性改动：[{changed_preview}]。"
            f"请同步升级 {VISUAL_SKILL_MD_REL} 中的 metadata.version 与 `> **版本**：vX.Y.Z` 并重跑官方技能打包。"
        )


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description="Validate acceptance-rule SSOT wiring and skill version bump contract.")
    ap.add_argument(
        "--require-bump-against",
        default="",
        help="Git base ref (e.g. origin/base) requiring create-visual-test-to-kb version bump on functional changes.",
    )
    args = ap.parse_args(argv)

    for path in SOURCE_DOCS:
        require_file(path)
        require_doc_header(path)
        key = Path(path).with_suffix("").name
        require_contains("doc/index.yml", key)
        require_contains("doc/guide.list.directory.md", key)

    for skill in SNAPSHOT_SKILLS:
        skill_md = f".claude/skills/{skill}/SKILL.md"
        require_file(skill_md)
        require_contains(skill_md, "references/rules")
        require_contains(skill_md, "doc/rule.acceptance.map-enterprise.md")
        rules_dir = rel(f".claude/skills/{skill}/references/rules")
        require_file(str(rules_dir.relative_to(ROOT) / "manifest.json"))
        for snapshot in SNAPSHOTS:
            require_file(str(rules_dir.relative_to(ROOT) / snapshot))

    for skill in GENERIC_SKILLS:
        skill_md = f".claude/skills/{skill}/SKILL.md"
        require_file(skill_md)
        require_contains(skill_md, "references/rules/baseline.md")
        rules_dir = rel(f".claude/skills/{skill}/references/rules")
        require_file(str(rules_dir.relative_to(ROOT) / "manifest.json"))
        require_file(str(rules_dir.relative_to(ROOT) / "baseline.md"))

    require_file(".claude/skills/create-visual-test-to-kb/scripts/publish_acceptance_rules_to_cds.py")
    if rel(".claude/skills/create-visual-test-to-kb/scripts/restyle_method_docs.py").exists():
        fail("restyle_method_docs.py must not exist; publish Markdown from repo docs instead")

    check_skill_version_ssot(require_bump_against=(args.require_bump_against or "").strip() or None)
    run_snapshot_check()
    check_official_catalog()
    print("acceptance rule SSOT wiring is valid")


if __name__ == "__main__":
    main()
