"""Prove the release and migration contract without publishing or using the network."""
from pathlib import Path
import hashlib
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
HISTORY = "scripts/lib/changelog_history.py"
CHECK = "scripts/validate-changelog-fragments.sh"
ASSEMBLE = "scripts/assemble-changelog.sh"


class ArchiveContract(unittest.TestCase):
    def test_project_instructions_do_not_reintroduce_retired_writers(self):
        instructions = [ROOT / "AGENTS.md", *ROOT.glob("*/AGENTS.md"),
                        *ROOT.glob(".claude/skills/*/SKILL.md"),
                        ROOT / ".claude/skills/cds/cli/cdscli.py"]
        for path in instructions:
            with self.subTest(file=path.relative_to(ROOT)):
                self.assertNotRegex(path.read_text(encoding="utf-8"),
                                    r"(?i)changelogs/yyyy-mm-dd|(?:必须写|加|创建) *changelog 碎片")

    def test_frozen_history_survives_the_next_release(self):
        text = (ROOT / "CHANGELOG.md").read_text()
        self.assertEqual(text.count("<!-- changelog-base:"), 1)
        marker = re.search(r"^<!-- changelog-archive: ([0-9a-f]{64}) -->\n", text, re.M)
        self.assertIsNotNone(marker)
        self.assertEqual(hashlib.sha256(text[marker.end():].encode()).hexdigest(), marker[1])


class ReleaseHistory(unittest.TestCase):
    def command(self, *args, ok=True, data=None):
        p = subprocess.run(args, cwd=self.root, capture_output=True, input=data, text=True)
        self.assertEqual(p.returncode == 0, ok, f"{args}: {p.stdout} {p.stderr}")
        return p.stdout

    def git(self, *args):
        return self.command("git", *args).strip()

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.git("init", "-q")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "user.name", "Fixture")
        self.git("config", "commit.gpgSign", "false")
        for name in [HISTORY, "scripts/lib/changelog_merge.py", CHECK, ASSEMBLE,
                     "scripts/release-prepare.sh", "quick.sh"]:
            (self.root / name).parent.mkdir(exist_ok=True, parents=True)
            shutil.copy(ROOT / name, self.root / name)
        self.git("add", ".")
        self.git("commit", "-qm", "fix: 旧范围")
        self.start = self.git("rev-parse", "HEAD")
        self.log = self.root / "CHANGELOG.md"
        self.old = "\n### 2026-10-10\n\n| fix | web | 旧记录 |\n\n## [1.0.0] - 2026-01-01\n"
        digest = hashlib.sha256(self.old.encode()).hexdigest()
        self.log.write_text(f"# 历史\n<!-- changelog-base: {self.start} -->\n\n## [未发布]\n\n"
                            f"<!-- changelog-archive: {digest} -->\n{self.old}")
        self.git("add", ".")
        self.git("commit", "-qm", "feat(web): 这是标题 (#10)", "-m", "不应输出的内部正文")
        self.end = self.git("rev-parse", "HEAD")

    def release(self, *flags, ok=True, version="2.0.0"):
        return self.command("bash", "quick.sh", "release-prepare", version, "--notes-stdin",
                            *flags, ok=ok, data="可用的新功能\n- 第二条\n")

    def test_preview_prepare_and_two_real_tag_ranges(self):
        raw = self.log.read_bytes()
        preview = self.release("--dry-run")
        self.assertEqual(raw, self.log.read_bytes())
        self.assertEqual(self.end, self.git("rev-parse", "HEAD"))
        self.assertIn(f"{self.start}..{self.end}", preview)
        self.assertIn("这是标题 (#10)", preview)
        self.assertNotIn("内部正文", preview)
        self.assertNotIn("旧范围", preview)
        self.release("--skip-assemble")
        text = self.log.read_text()
        self.assertIn(f"<!-- changelog-range: {self.start}..{self.end} -->", text)
        self.assertIn("> - 可用的新功能\n> - 第二条", text)
        self.assertNotIn("这是标题", text)
        self.assertTrue(text.endswith(self.old))
        self.assertEqual(self.git("tag"), "")
        self.release(version="2.1.0", ok=False)  # preparation alone cannot advance the boundary
        self.command("python3", "-B", HISTORY, "--verify-release", "2.0.0")
        self.command("python3", "-B", HISTORY, "--verify-release", "2.0.1", ok=False)
        self.git("tag", "-a", "v2.0.0", "-m", "fixture")
        previous = self.git("rev-parse", "HEAD")
        self.git("commit", "--allow-empty", "-qm", "fix: 第二版修复")
        self.command("python3", "-B", HISTORY, "--verify-release", "2.0.0", ok=False)
        second = self.git("rev-parse", "HEAD")
        preview = self.release("--dry-run", version="v2.1.0")
        self.assertIn("第二版修复", preview)
        self.assertNotIn("这是标题", preview)
        self.release(version="v2.1.0")
        self.assertIn(f"{previous}..{second}", self.log.read_text())
        self.assertEqual(self.log.read_text().count(self.old), 1)

    def test_wrong_tag_missing_base_and_dirty_worktree_are_rejected(self):
        self.release()
        self.git("tag", "v2.0.0", self.start)
        self.release("--dry-run", version="2.1.0", ok=False)
        self.log.write_text("## [未发布]\n")
        self.release("--dry-run", version="2.1.0", ok=False)
        self.release(version="2.1.0", ok=False)
        self.assertEqual(self.log.read_text(), "## [未发布]\n")

    def test_version_heading_without_range_cannot_bypass_a_missing_tag(self):
        self.release()
        marker = f"<!-- changelog-range: {self.start}..{self.end} -->\n"
        self.assertIn(marker, self.log.read_text())
        self.log.write_text(self.log.read_text().replace(marker, ""))
        self.git("commit", "-qam", "fix: 缺失版本范围")
        self.release("--dry-run", version="2.0.1", ok=False)

    def test_damaged_history_is_never_prepared(self):
        self.log.write_text(self.log.read_text().replace("旧记录", "更改的记录"))
        self.git("commit", "-qam", "fix: 意外改写")
        head = self.git("rev-parse", "HEAD")
        self.release(ok=False)
        self.assertEqual(head, self.git("rev-parse", "HEAD"))

    def test_new_fragment_blocked_in_ci_hook_and_compatibility_command(self):
        self.command("bash", CHECK)
        self.assertIn("这是标题", self.command("bash", ASSEMBLE))
        folder = self.root / "changelogs"
        folder.mkdir()
        path = folder / "2026-12-28_sample.md"
        path.write_text("| feat | web | 示例 |\n")
        self.git("add", ".")
        self.command("bash", CHECK, ok=False)
        self.command("bash", CHECK, "--staged", ok=False)
        self.command("bash", ASSEMBLE, ok=False)
        self.assertTrue(path.exists())


if __name__ == "__main__":
    unittest.main()
