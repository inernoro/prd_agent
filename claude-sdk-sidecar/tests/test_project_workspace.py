import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.schemas import SidecarRunRequest
from app.workspace import prepare_git_workspace


class ProjectWorkspaceTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.source = self.root / "source"
        self.volume = self.root / "mounted"
        self.volume.mkdir()
        env = patch.dict(os.environ, {
            "PATH": os.environ["PATH"], "HOME": str(self.root), "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": f"url.{self.source.as_uri()}.insteadOf",
            "GIT_CONFIG_VALUE_0": "https://github.com/example/map.git",
            "GIT_ALLOW_PROTOCOL": "file", "SIDECAR_WORKSPACES_ROOT": str(self.volume),
        }, clear=True)
        env.start()
        self.addCleanup(env.stop)
        subprocess.run(["git", "init", "-q", "-b", "feature", str(self.source)], check=True)
        (self.source / "app.ts").write_text("baseline")
        subprocess.run(["git", "add", "app.ts"], cwd=self.source, check=True)
        subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.org",
                        "commit", "-qm", "基线"], cwd=self.source, check=True)

    def request(self, key, resume=False):
        return SidecarRunRequest(runId="new" if resume else "first",
                                 gitRepository="example/map", gitRef="feature",
                                 projectWorkspaceKey=key * 64, requireExistingWorkspace=resume)

    async def test_reopen_uses_original_files_across_processes_and_isolates_conversations(self):
        path, _ = await prepare_git_workspace(self.request("a"))
        folder = Path(path)
        (folder / "app.ts").write_text("first change")
        (folder / "new.ts").write_text("untracked")
        other, _ = await prepare_git_workspace(self.request("b"))
        self.assertEqual((Path(other) / "app.ts").read_text(), "baseline")
        self.assertFalse((Path(other) / "new.ts").exists())
        # Fresh process, old volume, no network or original clone source.
        self.source.rename(self.root / "offline")
        result = subprocess.run([sys.executable, "-c", """
import asyncio, sys
from app.schemas import SidecarRunRequest
from app.workspace import prepare_git_workspace
req = SidecarRunRequest.model_validate_json(sys.stdin.read())
folder, meta = asyncio.run(prepare_git_workspace(req))
print(meta["workspaceAction"], folder)
"""], cwd=Path(__file__).resolve().parents[1], input=self.request("a", True).model_dump_json(),
                                text=True, capture_output=True, check=True)
        self.assertEqual(result.stdout.strip(), f"resume {path}")
        self.assertEqual((folder / "app.ts").read_text(), "first change")
        self.assertEqual((folder / "new.ts").read_text(), "untracked")

    async def test_empty_volume_does_not_recreate_an_existing_conversation(self):
        with self.assertRaisesRegex(RuntimeError, "未找到原对话"):
            await prepare_git_workspace(self.request("a", True))
        self.assertEqual(list(self.volume.iterdir()), [])

    async def test_missing_mount_and_symlink_are_rejected(self):
        (self.volume / ("a" * 64)).symlink_to(self.source, target_is_directory=True)
        with self.assertRaisesRegex(RuntimeError, "路径异常"):
            await prepare_git_workspace(self.request("a"))
        del os.environ["SIDECAR_WORKSPACES_ROOT"]
        with self.assertRaisesRegex(RuntimeError, "挂载"):
            await prepare_git_workspace(self.request("a"))

    def draft_pool(self):
        from app import project_drafts as d
        fake_volume = patch.object(d, "volume", return_value=self.volume.resolve())
        fake_volume.start()
        self.addCleanup(fake_volume.stop)
        os.environ["SIDECAR_PROJECT_TOKEN"] = "b" * 48
        subprocess.run(["git", "branch", "codex/draft"], cwd=self.source, check=True)
        return d.Binding(session="cds-agent-" + "1" * 32, scope="a" * 64,
                         repository="example/map", branch="codex/draft")

    async def test_edit_and_review_survive_new_worker_and_rebound_cds_session(self):
        from app import project_drafts as d
        from app.workspace import _WORKSPACE_LOCKS
        from fastapi import HTTPException
        from types import SimpleNamespace
        def tool(name, description, schema):
            return lambda handler: SimpleNamespace(name=name, handler=handler)
        b = self.draft_pool()
        token = "Bearer " + os.environ["SIDECAR_PROJECT_TOKEN"]
        with self.assertRaises(HTTPException):
            await d.control("bind", b, "Bearer wrong")
        await d.control("bind", b, token)
        req = SidecarRunRequest(runId="one", mapSessionId=b.session, gitRepository=b.repository, gitRef=b.branch)
        self.assertTrue(d.attach(req))
        self.assertEqual(req.builtin_tools, [])
        path, _ = await prepare_git_workspace(req)
        d.mark_ready(req)
        root = Path(path)
        editor = d.editor_tools(root, tool)
        result = await editor[2].handler(dict(path="app.ts", before="baseline", after="first"))
        self.assertFalse(result["is_error"])
        initial = await d.control("draft", b, token)
        self.assertIn("+first", initial["files"][0]["diff"])
        _WORKSPACE_LOCKS.clear()
        b.session = req.map_session_id = "cds-agent-" + "2" * 32
        await d.control("bind", b, token)
        self.assertTrue(d.attach(req))
        self.assertTrue(req.require_existing_workspace)
        path2, meta = await prepare_git_workspace(req)
        self.assertEqual(meta["workspaceAction"], "resume")
        self.assertEqual(path2, path)
        await d.replace(root, "app.ts", "first", "first + second")
        revised = await d.snapshot(root)
        self.assertEqual(initial["base"], revised["base"])
        self.assertNotEqual(initial["digest"], revised["digest"])
        self.assertEqual(revised["files"][0]["text"], "first + second")
        subprocess.run(["git", "checkout", "-q", b.branch], cwd=self.source, check=True)
        (self.source / "app.ts").write_text("first + second")
        subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.org",
                        "commit", "-qam", "审批"], cwd=self.source, check=True)
        b.commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.source, text=True).strip()
        b.digest = initial["digest"]
        with self.assertRaises(HTTPException):
            await d.control("published", b, token)
        b.digest = revised["digest"]
        await d.control("published", b, token)
        final = await d.snapshot(root)
        self.assertEqual(final["base"], b.commit)
        self.assertEqual(final["files"], [])

    async def test_only_authenticated_bound_conversation_can_edit_plain_source(self):
        from app import project_drafts as d
        b = self.draft_pool()
        req = SidecarRunRequest(runId="one", mapSessionId=b.session, gitRepository=b.repository, gitRef="main")
        with self.assertRaises(ValueError):
            d.attach(req)
        root = d.register(b)
        with self.assertRaises(ValueError):
            d.attach(req)
        req.git_ref = b.branch
        d.attach(req)
        await prepare_git_workspace(req)
        with self.assertRaises(ValueError):
            d.register(b.model_copy(update={"scope": "b" * 64}))
        (root / "link.ts").symlink_to(self.source / "app.ts")
        for name in ("../app.ts", ".git/config", ".github/a.ts", "link.ts", "a.sh", "/tmp/a.ts"):
            with self.assertRaises(ValueError):
                await d.replace(root, name, "", "x")
        (root / "link.ts").unlink()
        await d.replace(root, "extra.ts", "", "hello")
        self.assertEqual((await d.snapshot(root))["files"][0]["path"], "extra.ts")
        with self.assertRaises(ValueError):
            await d.replace(root, "extra.ts", "missing", "x")
        self.assertEqual(d.read(root, "extra.ts"), "hello")
