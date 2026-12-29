import os
import asyncio
import hashlib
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

    async def test_snapshot_batches_originals_preserving_exact_bytes_and_paths(self):
        from app import project_drafts as d
        import difflib
        root = self.source
        originals = {f"part {n}.md": f"第一行\r\n{n} 尾行" for n in range(10)}
        originals["empty.md"] = ""
        for name, value in originals.items():
            (root / name).write_bytes(value.encode())
        subprocess.run(["git", "add", "--", *originals], cwd=root, check=True)
        commit = self.update_source("another.md", "unchanged")
        updates = {name: text + "结尾\n" for name, text in originals.items()}
        updates["new.md"] = "新增"
        for name, text in updates.items():
            (root / name).write_bytes(text.encode())
        expected = []
        fingerprint = hashlib.sha256(commit.encode())
        for name, text in sorted(updates.items()):
            source = "a/" + name if name in originals else "/dev/null"
            diff = "".join(difflib.unified_diff(originals.get(name, "").splitlines(True),
                                                 text.splitlines(True), source, "b/" + name))
            expected.append({"path": name, "text": text, "diff": diff})
            fingerprint.update(b"\0" + name.encode() + b"\0" + text.encode())
        with patch.object(asyncio, "create_subprocess_exec", wraps=asyncio.create_subprocess_exec) as git:
            actual = await d.snapshot(root)
        self.assertLessEqual(git.await_count, 5)
        self.assertEqual(actual, {"base": commit, "files": expected, "digest": fingerprint.hexdigest()})
        self.assertEqual(subprocess.check_output(["git", "diff", "--cached"], cwd=root), b"")

    async def test_snapshot_refuses_oversized_original_before_reading_blobs(self):
        from app import project_drafts as d
        self.update_source("large.md", "x" * (d.MAX_BYTES + 1))
        (self.source / "large.md").write_text("short")
        with patch.object(asyncio, "create_subprocess_exec", wraps=asyncio.create_subprocess_exec) as git:
            with self.assertRaises(ValueError):
                await d.snapshot(self.source)
        self.assertFalse(any("cat-file" in call.args for call in git.await_args_list))

    async def test_snapshot_rejects_short_or_unexpected_git_batch(self):
        from app import project_drafts as d
        from unittest.mock import AsyncMock
        oid = "a" * 40
        tree = f"100644 blob {oid}       2\tapp.ts\0"
        for bad in (b"", f"{oid} blob 2\na\n".encode(), f"{oid} blob 2\nab\nextra".encode()):
            proc = AsyncMock(returncode=0)
            proc.communicate.return_value = (bad, b"")
            with patch.object(d, "run_git", return_value=tree), patch.object(
                    asyncio, "create_subprocess_exec", return_value=proc):
                with self.assertRaises(ValueError):
                    await d._originals(self.source, "b" * 40, ["app.ts"])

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

    async def sync_fixture(self):
        from app import project_drafts as d
        from app import project_runs as runs
        b = self.draft_pool()
        auth = "Bearer " + os.environ["SIDECAR_PROJECT_TOKEN"]
        await d.control("bind", b, auth)
        req = SidecarRunRequest(runId="test", mapSessionId=b.session, gitRepository=b.repository, gitRef=b.branch)
        self.assertTrue(d.attach(req))
        root = Path((await prepare_git_workspace(req))[0])
        (root / "app.ts").write_text("第一轮")
        (root / "riverside.html").write_text("沿河慢骑，过桥推行\n天黑前打开车灯")
        runs._receipt_path(b.scope).write_text('{"executionStatus":"failed"}')
        before = await d.snapshot(root)
        b.commit, b.digest = before["base"], before["digest"]
        subprocess.run(["git", "checkout", "-q", b.branch], cwd=self.source, check=True)
        return b, auth, root, before

    def update_source(self, name="login.ts", value="新登录流程"):
        (self.source / name).write_text(value)
        subprocess.run(["git", "add", "--", name], cwd=self.source, check=True)
        subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.org",
                        "commit", "-qm", "同步登录流程"], cwd=self.source, check=True)
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.source, text=True).strip()

    async def test_sync_base_follows_remote_merge_without_staging_or_publishing(self):
        from app import project_drafts as d
        b, auth, root, before = await self.sync_fixture()
        subprocess.run(["git", "checkout", "-q", "feature"], cwd=self.source, check=True)
        self.update_source()
        subprocess.run(["git", "checkout", "-q", b.branch], cwd=self.source, check=True)
        subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.org",
                        "merge", "-q", "--no-ff", "feature", "-m", "同步主干"], cwd=self.source, check=True)
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.source, text=True).strip()
        self.assertEqual(await d.control("sync-base", b, auth), {"base": head})
        result = await d.control("draft", b, auth)
        self.assertEqual(result["base"], head)
        self.assertNotEqual(result["digest"], before["digest"])
        self.assertEqual(result["files"], before["files"])
        self.assertEqual(result["executionStatus"], "failed")
        self.assertTrue((root / "login.ts").is_file())
        self.assertEqual(subprocess.check_output(["git", "diff", "--cached"], cwd=root), b"")
        b.commit, b.digest = head, result["digest"]
        self.assertEqual(await d.control("sync-base", b, auth), {"base": head})
        self.assertEqual(subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.source, text=True).strip(), head)

    async def test_sync_base_preserves_untracked_draft_on_overlap(self):
        from app import project_drafts as d
        from fastapi import HTTPException
        b, auth, root, before = await self.sync_fixture()
        self.update_source("riverside.html", "其他作者")
        with self.assertRaises(HTTPException) as error:
            await d.control("sync-base", b, auth)
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(await d.snapshot(root), before)

    async def test_sync_base_rejects_remote_edit_to_tracked_draft(self):
        from app import project_drafts as d
        from fastapi import HTTPException
        b, auth, root, before = await self.sync_fixture()
        self.update_source("app.ts", "其他作者")
        with self.assertRaises(HTTPException) as error:
            await d.control("sync-base", b, auth)
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(await d.snapshot(root), before)

    async def test_sync_base_requires_bound_idle_workspace_and_preserves_index(self):
        from app import project_drafts as d
        from app import project_runs as runs
        from fastapi import HTTPException
        b, auth, root, before = await self.sync_fixture()
        self.update_source()
        with self.assertRaises(HTTPException) as foreign:
            await d.control("sync-base", b.model_copy(update={"session": "cds-agent-" + "2" * 32}), auth)
        self.assertEqual(foreign.exception.status_code, 409)
        with patch.object(runs, "busy", return_value=True), self.assertRaises(HTTPException):
            await d.control("sync-base", b, auth)
        subprocess.run(["git", "add", "app.ts"], cwd=root, check=True)
        with self.assertRaises(HTTPException) as staged:
            await d.control("sync-base", b, auth)
        self.assertEqual(staged.exception.status_code, 409)
        self.assertEqual(await d.snapshot(root), before)
        self.assertEqual(subprocess.check_output(["git", "show", ":app.ts"], cwd=root).decode(), "第一轮")

    async def test_sync_base_rejects_a_stale_snapshot_and_preserves_draft_offline(self):
        from app import project_drafts as d
        from fastapi import HTTPException
        b, auth, root, before = await self.sync_fixture()
        self.update_source()
        (root / "app.ts").write_text("新的未提交修改")
        with self.assertRaises(HTTPException) as changed:
            await d.control("sync-base", b, auth)
        self.assertEqual(changed.exception.status_code, 409)
        self.assertEqual((root / "app.ts").read_text(), "新的未提交修改")
        (root / "app.ts").write_text("第一轮")
        self.source.rename(self.root / "offline")
        with self.assertRaises(HTTPException) as offline:
            await d.control("sync-base", b, auth)
        self.assertEqual(offline.exception.status_code, 503)
        self.assertEqual(await d.snapshot(root), before)

    async def test_new_subdirectories_are_reviewable_and_discoverable_before_commit(self):
        from app import project_drafts as d
        root = self.source
        head = (await d.snapshot(root))["base"]
        await d.replace(root, "public/lesson.html", "", "<h1>课程</h1>")
        await d.replace(root, "public/js/app.js", "", "export const done = false;")
        await d.replace(root, "tests/app.test.js", "", "import '../public/js/app.js';")
        await d.replace(root, "public/js/app.js", "false", "true")
        draft = await d.snapshot(root)
        self.assertEqual(draft["base"], head)
        self.assertEqual([f["path"] for f in draft["files"]],
                         ["public/js/app.js", "public/lesson.html", "tests/app.test.js"])
        self.assertIn("+export const done = true;", draft["files"][0]["diff"])
        self.assertEqual(subprocess.check_output(["git", "diff", "--cached"], cwd=root), b"")
        def tool(name, description, schema):
            return lambda handler: handler
        find = d.editor_tools(root, tool)[1]
        results = await find({"query": "app"})
        self.assertEqual(set(results["content"][0]["text"].splitlines()),
                         {"app.ts", "public/js/app.js", "tests/app.test.js"})

    async def test_invalid_ignored_or_oversize_changes_do_not_create_directories(self):
        from app import project_drafts as d
        root = self.source
        (root / ".git/info/exclude").write_text("private/\n")
        (root / "link").symlink_to(self.volume, target_is_directory=True)
        for path in ("link/escape/a.js", "link/../escape/a.js", "scripts/install/a.js",
                     ".github/cache/a.js", "private/deep/a.js", "missing/nested/invalid.bin",
                     "public/./assets/a.js", "public/node_modules/code/a.js"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                await d.replace(root, path, "", "invalid")
        with self.assertRaises(ValueError):
            await d.replace(root, "public/text.js", "", "a" * (d.MAX_BYTES + 1))
        with self.assertRaises(ValueError):
            await d.replace(root, "public/text.js", "old", "new")
        for folder in ("public", "missing", "private", "scripts", ".github", "escape"):
            self.assertFalse((root / folder).exists())
        self.assertFalse((self.volume / "escape").exists())
        (root / "link").unlink()
        self.assertEqual((await d.snapshot(root))["files"], [])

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

    async def test_official_runtimes_report_refusals_once_without_leaking_provider_text(self):
        from app import project_runs as runs
        from local_model_gateway import local_gateway
        b = self.draft_pool()
        for executor, model in (("codex", "gpt-6.3-astra"), ("claude", "claude-sonnet-4-6")):
            for status, reason in ((402, "payment_required"), (402, "output_budget_exceeded"),
                                   (401, "unauthorized"), (403, "unauthorized"), (403, "key_limit_exceeded"),
                                   (429, "rate_limited"), (503, "unavailable"),
                                   (409 if executor == "codex" else 429, "GATEWAY_RUNTIME_GRANT_EXHAUSTED")):
                code = reason if reason.startswith("GATEWAY_") else "project_upstream_" + reason
                with self.subTest(executor=executor, reason=reason), local_gateway(status, code) as (url, calls):
                    runs.prepare(runs.Prepared(**b.model_dump(), executor=executor, model=model,
                                               messageHash=hashlib.sha256(b"edit").hexdigest(),
                                               apiKey="test-only-key", baseUrl=url,
                                               appCaller="infra-agent.native-project::chat"))
                    req = SidecarRunRequest(runId=executor, mapSessionId=b.session, timeoutSeconds=20,
                                            gitRepository=b.repository, gitRef=b.branch, model="ignored",
                                            messages=[dict(role="user", content="edit")])
                    events = [ev async for ev in runs.run(req, asyncio.Event())]
                    self.assertEqual(len(calls), 1)
                    self.assertTrue(calls[0][-1])
                    self.assertEqual(events[-1].error_code, code.lower())
                    self.assertNotIn("private-sentinel", str(events))
                    self.assertNotIn("test-only-key", str(events))
                    self.assertNotIn("done", [ev.type for ev in events])
                    self.assertEqual(runs.receipt(b.scope)["executionStatus"], "failed")

    async def test_official_codex_then_claude_edit_same_uncommitted_draft_via_loopback_gateway(self):
        from app import project_drafts as d, project_runs as runs
        from local_model_gateway import local_gateway
        b = self.draft_pool()
        token = "Bearer " + os.environ["SIDECAR_PROJECT_TOKEN"]
        with local_gateway() as (url, calls):
            for executor, model, expected in [("codex", "gpt-6.3-astra", "codex draft"),
                                              ("claude", "claude-sonnet-4-6", "extended draft")]:
                message = f"edit app.ts using {executor}"
                prepared = runs.prepare(runs.Prepared(**b.model_dump(), executor=executor, model=model,
                                                       messageHash=hashlib.sha256(message.encode()).hexdigest(),
                                                       apiKey="test-only-key", baseUrl=url,
                                                       appCaller="infra-agent.native-project::chat"))
                req = SidecarRunRequest(runId=executor, mapSessionId=b.session, timeoutSeconds=20,
                                        gitRepository=b.repository, gitRef=b.branch,
                                        model="ignored", profile="ignored", appCallerCode="ignored", builtinTools=["Bash"],
                                        messages=[dict(role="user", content=message)])
                events = [ev async for ev in runs.run(req, asyncio.Event())]
                self.assertEqual(events[-1].type, "done", ([e.type for e in events], events[-1], calls))
                self.assertNotIn("test-only-key", str(events))
                self.assertIn("tool_use", [e.type for e in events])
                result = await d.control("draft", b, token)
                self.assertEqual(result["executionId"], prepared["executionId"])
                self.assertEqual(result["executionStatus"], "completed")
                self.assertEqual(result["files"][0]["text"], expected)
                self.assertFalse(result["poolBusy"])
                self.assertTrue(result["volumeMounted"])
                self.assertEqual(result["executor"], executor)
                self.assertEqual(result["model"], model)
                self.assertTrue(result["sdkVersion"])
                replay = [ev async for ev in runs.run(req, asyncio.Event())]
                self.assertEqual(replay[-1].error_code, "project_turn_not_authorized")
                b.session = "cds-agent-" + "2" * 32
            self.assertGreaterEqual(len(calls), 4)
            for path, model, tools, key_ok in calls:
                self.assertTrue(key_ok)
                if path.endswith("responses"):
                    self.assertEqual(model, "gpt-6.3-astra")
                    self.assertIn("project_replace", tools, calls)
                else:
                    self.assertEqual(model, "claude-sonnet-4-6")
                    self.assertIn("mcp__project__project_replace", tools, calls)
                for tool in ("shell", "exec_command", "apply_patch", "Bash", "Write", "Edit"):
                    self.assertNotIn(tool, tools)

    async def test_prepare_is_authenticated_and_one_shot_without_secret_echo_or_persistence(self):
        import httpx
        from app import main, project_runs as runs
        from app.schemas import SidecarEvent
        b = self.draft_pool()
        key = "local-fixture-provider-secret"
        auth = {"Authorization": "Bearer " + os.environ["SIDECAR_PROJECT_TOKEN"]}
        msg = "追加一行\n"
        data = dict(**b.model_dump(), executor="codex", model="gpt-6.3-astra",
                    baseUrl="https://example.invalid/gw", apiKey=key,
                    messageHash=hashlib.sha256(msg.encode()).hexdigest())
        req = SidecarRunRequest(runId="one", mapSessionId=b.session, gitRepository=b.repository,
                                gitRef=b.branch, messages=[dict(role="user", content=msg.strip())])
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://worker") as client:
            path = "/v1/project/prepare"
            self.assertEqual((await client.post(path, json=data)).status_code, 403)
            for invalid in ({"executor": "unknown"}, {"apiKey": ""}, {"baseUrl": "https://u:p@example.org"},
                            {"baseUrl": "http://example.org"}, {"messageHash": "not-a-hash"},
                            {"appCaller": "wrong\nHeader: key"}, {"appCaller": "x" * 161}):
                bad = await client.post(path, headers=auth, json={**data, **invalid})
                self.assertEqual(bad.status_code, 422)
                self.assertNotIn(key, bad.text)
            with patch.dict(os.environ, {"SIDECAR_PROJECT_TOKEN": ""}):
                self.assertEqual((await client.post(path, headers=auth, json=data)).status_code, 403)
            result = await client.post(path, headers=auth, json=data)
            self.assertEqual(result.status_code, 200)
            self.assertNotIn(key, result.text)
            self.assertEqual(result.json()["messageHash"], data["messageHash"])
            self.assertEqual((await client.post(path, headers=auth, json=data)).status_code, 409)
            self.assertTrue(runs.receipt(b.scope)["poolBusy"])
            wrong = [ev async for ev in runs.run(req, asyncio.Event())]
            self.assertEqual(wrong[-1].error_code, "project_turn_not_authorized")
            req.messages[-1].content = msg

            async def failed_run(approved, cancel_event):
                self.assertEqual(approved.model, data["model"])
                self.assertEqual(approved.api_key, key)
                self.assertEqual(approved.app_caller_code, "open-api.proxy::chat")
                yield SidecarEvent(type="runtime_init")
                raise RuntimeError(key)

            with patch("app.codex_app_server.run_codex", failed_run), patch.object(main, "SIDECAR_TOKEN", "test"):
                run = await client.post("/v1/agent/run", json=req.model_dump(by_alias=True),
                                        headers={"Authorization": "Bearer test"})
            self.assertIn("project_execution_failed", run.text)
            self.assertNotIn(key, run.text)
            self.assertEqual(runs.receipt(b.scope)["executionStatus"], "failed")
            self.assertFalse(runs.receipt(b.scope)["poolBusy"])
            for file in (self.volume / ".cds-projects").iterdir():
                self.assertNotIn(key.encode(), file.read_bytes())
            # A missing in-memory ticket after a restart must never switch to the legacy executor.
            prepared = runs.prepare(runs.Prepared(**data))
            runs._expire(b.scope, prepared["executionId"])
            stale = [ev async for ev in runs.run(req, asyncio.Event())]
            self.assertEqual(stale[-1].error_code, "project_turn_not_authorized")
            self.assertEqual(runs.receipt(b.scope)["executionStatus"], "failed")

    async def test_missing_claude_result_and_cancellation_cannot_complete_the_turn(self):
        from app import project_runs as runs
        from app.schemas import SidecarEvent
        b = self.draft_pool()
        msg = "改文件"
        data = runs.Prepared(**b.model_dump(), executor="claude", model="claude-sonnet-4-6",
                             baseUrl="https://example.invalid", apiKey="test-only-key",
                             messageHash=hashlib.sha256(msg.encode()).hexdigest())
        req = SidecarRunRequest(runId="one", mapSessionId=b.session, gitRepository=b.repository,
                                gitRef=b.branch, messages=[dict(role="user", content=msg)])

        class ClosedClient:
            def __init__(self, options):
                self.options = options
            async def __aenter__(self):
                return self
            async def __aexit__(self, *_):
                pass
            async def query(self, prompt):
                pass
            async def receive_response(self):
                for item in ():
                    yield item

        runs.prepare(data)
        with patch("claude_agent_sdk.ClaudeSDKClient", ClosedClient):
            stream = [e async for e in runs.run(req, asyncio.Event())]
            self.assertEqual(stream[-1].error_code, "claude_agent_sdk_result_error")
            self.assertEqual(runs.receipt(b.scope)["executionStatus"], "failed")

        async def late_result(request, cancel_event):
            cancel_event.set()
            yield SidecarEvent(type="done")

        runs.prepare(data)
        with patch("app.official_agent_sdk.run_official_agent", late_result):
            stream = [e async for e in runs.run(req, asyncio.Event())]
            self.assertEqual(stream[-1].error_code, "cancelled")
            self.assertEqual(runs.receipt(b.scope)["executionStatus"], "failed")
