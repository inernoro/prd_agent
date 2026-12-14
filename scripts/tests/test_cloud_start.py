"""Exercise the actual cloud entrypoint against a local remote, without network."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


START = Path(__file__).resolve().parents[1] / "cloud-start.py"


class CloudStart(unittest.TestCase):
    def run_cmd(self, *args, cwd=None, status=0):
        result = subprocess.run(args, cwd=cwd or self.task, text=True,
                                env=self.env, capture_output=True)
        self.assertEqual(result.returncode, status, result.stdout + result.stderr)
        return result.stdout.strip()

    def git(self, *args, **kwargs):
        return self.run_cmd("git", *args, **kwargs)

    def start(self, *args, status=0):
        return self.run_cmd(sys.executable, str(START), *args, status=status)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.task, self.remote = root / "task", root / "remote"
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                        GIT_AUTHOR_NAME="test", GIT_COMMITTER_NAME="test",
                        GIT_AUTHOR_EMAIL="test@example.invalid", GIT_COMMITTER_EMAIL="test@example.invalid")
        self.git("init", "-q", "-b", "main", str(self.remote), cwd=root)
        (self.remote / "code").write_text("old")
        (self.remote / ".gitignore").write_text("private\n")
        self.git("add", ".", cwd=self.remote)
        self.git("commit", "-qm", "initial", cwd=self.remote)
        self.git("clone", "-q", str(self.remote), str(self.task), cwd=root)
        self.old = self.git("rev-parse", "HEAD")
        (self.remote / "code").write_text("new")
        skill = self.remote / ".claude/skills/cds-design"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("new skill")
        self.git("add", ".", cwd=self.remote)
        self.git("commit", "-qm", "add skill", cwd=self.remote)
        self.new = self.git("rev-parse", "HEAD", cwd=self.remote)

    def assert_preserved(self, *args, status=2):
        before = self.git("rev-parse", "HEAD")
        branch = self.git("branch", "--show-current")
        changes = self.git("status", "--porcelain")
        self.start(*args, status=status)
        self.assertEqual(self.git("rev-parse", "origin/main"), self.new)
        self.assertEqual(self.git("rev-parse", "HEAD"), before)
        self.assertEqual(self.git("branch", "--show-current"), branch)
        self.assertEqual(self.git("status", "--porcelain"), changes)
        self.assertEqual(self.git("show", "origin/main:.claude/skills/cds-design/SKILL.md"), "new skill")

    def test_work_and_repeat(self):
        self.git("switch", "-c", "work")
        self.start()
        self.start()
        self.assertEqual(self.git("branch", "--show-current"), "work")
        self.assertEqual(self.git("rev-parse", "HEAD"), self.new)
        self.assertEqual((self.task / ".claude/skills/cds-design/SKILL.md").read_text(), "new skill")

    def test_fetch_only_then_main(self):
        self.assert_preserved("--fetch-only", status=0)
        self.start()
        self.assertEqual(self.git("rev-parse", "HEAD"), self.new)

    def test_named_branch_and_pinned_revision(self):
        self.git("switch", "-c", "feature")
        self.assert_preserved()
        self.git("switch", "--detach")
        self.assert_preserved()

    def test_dirty_staged_untracked_and_divergent(self):
        (self.task / "draft").write_text("draft")
        self.assert_preserved()
        self.git("add", "draft")
        self.assert_preserved()
        (self.task / "code").write_text("unfinished")
        self.assert_preserved()
        self.assertEqual((self.task / "code").read_text(), "unfinished")
        self.git("commit", "-am", "local changes")
        self.assert_preserved()

    def test_ignored_collision(self):
        (self.task / "private").write_text("keep")
        (self.remote / "private").write_text("upstream")
        self.git("add", "-f", "private", cwd=self.remote)
        self.git("commit", "-qm", "collision", cwd=self.remote)
        self.new = self.git("rev-parse", "HEAD", cwd=self.remote)
        self.assert_preserved(status=1)
        self.assertEqual((self.task / "private").read_text(), "keep")

    def test_failed_fetch_does_not_use_cached_update(self):
        self.start("--fetch-only")
        self.remote.rename(self.remote.with_name("offline"))
        self.start(status=1)
        self.assertEqual(self.git("rev-parse", "HEAD"), self.old)


if __name__ == "__main__":
    unittest.main()
