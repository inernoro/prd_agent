"""Check the Git index, so a local post-checkout hook cannot hide missing links."""

from pathlib import Path
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[2]
CLAUDE = ".claude/skills"
CODEX = ".agents/skills"
DIRECTORY = object()


def check_entries(entries):
    # Only one host owns the real directory. The other may link back to it.
    for host, other in ((CLAUDE, CODEX), (CODEX, CLAUDE)):
        for name, entry in entries[host].items():
            peer = entries[other].get(name)
            if entry is DIRECTORY:
                if host == CLAUDE and peer is None:
                    raise ValueError(f"{CODEX}/{name} 未入库，请按 .gitignore 中的说明补齐链接")
                if peer is DIRECTORY:
                    raise ValueError(f"{name} 有两份技能源目录")
            elif entry != f"../../{other}/{name}" or peer is not DIRECTORY:
                raise ValueError(f"{host}/{name} 未指向仓库内另一宿主的同名技能源目录")


class CloudSkills(unittest.TestCase):
    def test_repository(self):
        entries = {CLAUDE: {}, CODEX: {}}
        files = subprocess.check_output(
            ["git", "ls-files", "--stage", "-z", "--", CLAUDE, CODEX], cwd=ROOT
        ).decode().split("\0")
        directories = set()
        for line in filter(None, files):
            metadata, path = line.split("\t", 1)
            mode, oid, stage = metadata.split()
            self.assertEqual(stage, "0", path)
            host, _, rest = path.partition("/skills/")
            host += "/skills"
            name, _, file = rest.partition("/")
            if not file:
                if name == ".gitattributes":
                    continue
                self.assertEqual(mode, "120000", path)
                entries[host][name] = subprocess.check_output(
                    ["git", "cat-file", "blob", oid], cwd=ROOT, text=True)
            else:
                directories.add((host, name))
                if file == "SKILL.md":
                    self.assertIn(mode, ("100644", "100755"), path)
                    entries[host][name] = DIRECTORY
        for host, name in directories:
            self.assertIs(entries[host].get(name), DIRECTORY, f"{host}/{name} 缺少 SKILL.md")
        self.assertIn("cds-design", entries[CLAUDE])
        check_entries(entries)
        print(f"Git 中可发现 {len(entries[CODEX])} 个 Codex 项目技能")

    def test_missing_wrong_and_cyclic_links(self):
        for links in ({}, {"x": "/tmp/x"}, {"x": "../../.claude/skills/y"}):
            with self.assertRaises(ValueError):
                check_entries({CLAUDE: {"x": DIRECTORY}, CODEX: links})
        with self.assertRaises(ValueError):
            check_entries({CLAUDE: {"x": "../../.agents/skills/x"},
                           CODEX: {"x": "../../.claude/skills/x"}})


if __name__ == "__main__":
    unittest.main()
