#!/usr/bin/env python3
"""生产镜像拉取超时合同守卫。"""

import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
EXEC_DEP = (ROOT / "exec_dep.sh").read_text(encoding="utf-8")
FAST = (ROOT / "fast.sh").read_text(encoding="utf-8")


def default_seconds(source: str, variable: str) -> int:
    match = re.search(rf'\$\{{{variable}:-([0-9]+)\}}', source)
    if match is None:
        raise AssertionError(f"没有找到 {variable} 的默认值")
    return int(match.group(1))


class ReleaseImagePullTimeoutContractTests(unittest.TestCase):
    def test_authoritative_pull_budget_matches_calibrated_total_budget(self) -> None:
        self.assertEqual(default_seconds(FAST, "FAST_PULL_TIMEOUT_SECONDS"), 180)
        self.assertEqual(default_seconds(FAST, "FAST_PULL_TOTAL_TIMEOUT_SECONDS"), 420)
        self.assertEqual(
            default_seconds(EXEC_DEP, "API_PULL_TIMEOUT_SECONDS"),
            default_seconds(FAST, "FAST_PULL_TOTAL_TIMEOUT_SECONDS"),
        )
        self.assertGreater(
            default_seconds(EXEC_DEP, "API_PULL_TIMEOUT_SECONDS"),
            default_seconds(FAST, "FAST_PULL_TIMEOUT_SECONDS"),
        )

    def test_operator_sees_budget_and_immutable_failure_still_blocks_cutover(self) -> None:
        self.assertIn(
            'echo "Release image pull timeout budget: ${pull_timeout_seconds}s"',
            EXEC_DEP,
        )
        self.assertRegex(
            EXEC_DEP,
            r'ERROR: immutable release image pull failed[^\n]+\n\s*exit 1',
        )

    def test_fast_only_reuses_exact_local_commit_images(self) -> None:
        commit = "a" * 40
        tag = "sha-" + commit
        names = ["server", "llmgw", "llmgw-serve", "llmgw-web", "design-opendesign"]
        prefix = "get.miduo.org/ghcr.io/inernoro/prd_agent/prdagent-"
        images = [prefix + name + ":" + tag for name in names]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            docker = root / "docker"
            docker.write_text(
                '#!/bin/sh\n'
                'if [ "$1 $2" = "image inspect" ]; then\n'
                '  cat "$FIXTURE_ROOT/cached"\n'
                '  exit 1\n'  # Docker returns successful matches even when some refs are missing.
                'fi\n'
                '[ "$1" = pull ] || exit 1\n'
                'echo "$2" >> "$FIXTURE_ROOT/pulls"\n'
            )
            docker.chmod(0o755)
            mutable = prefix + "llmgw:latest"
            (root / "cached").write_text("\n".join([*images[:2], mutable, images[2].replace(commit, "b" * 40)]) + "\n")
            env = {"PATH": str(root) + ":" + os.environ["PATH"], "FIXTURE_ROOT": str(root),
                   "PRD_AGENT_RELEASE_INTENT_FILE": str(root / "intent"),
                   "PRD_AGENT_ALLOW_IMAGE_OVERRIDE": "1", "PRD_AGENT_LLMGW_IMAGE": mutable}
            cases = [
                (["--commit", commit], {}, [mutable, *images[2:]]),
                ([], {"PRD_AGENT_RELEASE_REF": tag}, [mutable, *images[2:]]),
                (["--tag", tag], {}, [images[0], mutable, *images[2:]]),
                (["--commit", commit], {"SKIP_API_PULL": "1"}, [images[0], mutable, *images[2:]]),
            ]
            for options, extra, expected in cases:
                (root / "pulls").write_text("")
                subprocess.run(["sh", str(ROOT / "fast.sh"), *options], cwd=tmp,
                               env={**env, **extra}, check=True, capture_output=True)
                self.assertEqual((root / "pulls").read_text().splitlines(), expected)
                intent = (root / "intent").read_text().splitlines()
                self.assertIn("RELEASE_TAG=" + tag, intent)
                self.assertIn("PRD_AGENT_LLMGW_IMAGE=" + mutable, intent)


if __name__ == "__main__":
    unittest.main()
