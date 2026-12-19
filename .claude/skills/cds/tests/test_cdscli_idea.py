"""Exercise the cdscli idea commands against a local HTTP fixture and a real git checkout."""

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit


CLI = Path(__file__).resolve().parents[1] / "cli" / "cdscli.py"
PROJECT = "idea-fixture"
KEY = "cdsp_idea_fixture_key"
BASE = f"/api/projects/{PROJECT}/ideas"
FAKE_CHECKER = """
import json, sys
print(json.dumps({"phase": "start", "gates": ["base", "start"], "score": {"passed": 3, "total": 4}, "ok": False,
                  "items": [{"id": "start.users", "gate": "start", "title": "用户写清楚", "status": "fail", "detail": "缺用户"}]}))
sys.exit(1)
"""


class IdeaCliTest(unittest.TestCase):
    def setUp(self):
        self.requests = []
        self.gate_failure = False
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def respond(self, status, value):
                body = json.dumps(value, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def handle_request(self):
                url = urlsplit(self.path)
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or "{}")
                fixture.requests.append((self.command, url.path, body))
                if self.headers.get("X-AI-Access-Key") != KEY:
                    self.respond(401, {"error": "unauthorized"})
                    return
                summary = {"id": "IDEA-001", "projectId": PROJECT, "name": "宠物日记", "phase": "start", "status": "normal",
                           "boardId": "BRD-IDEA1"}
                if url.path == BASE + "/IDEA-001/drafts" and self.command == "POST":
                    self.respond(201, {"projectId": PROJECT, "result": summary, "reused": False})
                elif url.path == BASE + "/commands" and self.command == "POST":
                    if body.get("type") == "gate.request" and fixture.gate_failure:
                        self.respond(409, {"error": "gate_check_failed", "message": "开始门还有 1 项没过",
                                           "commit": "a" * 40,
                                           "items": [{"id": "start.users", "title": "用户写清楚", "detail": "缺用户"}]})
                        return
                    self.respond(201, {"projectId": PROJECT, "result": summary, "reused": False})
                elif url.path == BASE + "/IDEA-001/sync":
                    self.respond(200, {"projectId": PROJECT, "idea": "IDEA-001", "name": "宠物日记", "phase": "start",
                                       "status": "normal", "score": None, "directives": [], "missing": [],
                                       "closingRequired": False, "syncedAt": "2026-12-18T10:00:00.000Z",
                                       "budget": {"used": 1, "limit": 2, "unit": "session"}})
                elif url.path == BASE and self.command == "GET":
                    self.respond(200, {"projectId": PROJECT, "ideas": [summary], "viewer": {"canGovern": False}})
                else:
                    self.respond(404, {"error": "not_found"})

            do_GET = handle_request
            do_POST = handle_request

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 1)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        root = tempfile.TemporaryDirectory(prefix="cdscli-idea-")
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.git("init", "-q")
        (self.root / ".gitignore").write_text(".cds/\n", encoding="utf-8")
        (self.root / ".cds").mkdir()
        (self.root / ".cds" / "credentials.json").write_text(json.dumps({
            "version": 1, "host": f"http://127.0.0.1:{self.server.server_port}", "projectId": PROJECT, "projectKey": KEY,
        }), encoding="utf-8")
        checker = self.root / ".agents" / "skills" / "idea-to-ready" / "scripts" / "idea_check.py"
        checker.parent.mkdir(parents=True)
        checker.write_text(FAKE_CHECKER, encoding="utf-8")
        (self.root / "idea").mkdir()
        (self.root / "idea" / "idea.json").write_text('{"idea": "", "phase": "start"}\n', encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "init")

    def git(self, *args):
        return subprocess.run(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", *args],
                              cwd=self.root, capture_output=True, text=True, check=True).stdout

    def call(self, *args):
        env = {"PATH": os.defpath + os.pathsep + os.environ.get("PATH", ""), "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1",
               "HOME": str(self.root)}
        completed = subprocess.run([sys.executable, str(CLI), *args], cwd=self.root, env=env, capture_output=True,
                                   text=True, timeout=30, check=False)
        lines = [line for line in completed.stdout.strip().splitlines() if line.strip()]
        return completed, json.loads(lines[-1]) if lines else {}

    def commands(self, kind=None):
        rows = [body for method, path, body in self.requests if method == "POST" and path == BASE + "/commands"]
        return [row for row in rows if kind is None or row.get("type") == kind]

    def state(self):
        return json.loads((self.root / "idea" / "idea.json").read_text(encoding="utf-8"))

    def test_register_writes_state_and_refuses_a_second_idea(self):
        completed, payload = self.call("idea", "register", "--name", "宠物日记", "--branch", "main")
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual(payload["data"]["idea"]["id"], "IDEA-001")
        sent = self.commands("idea.register")[0]
        self.assertEqual((sent["name"], sent["branch"]), ("宠物日记", "main"))
        self.assertTrue(sent["requestId"].startswith("cli-"))
        self.assertNotIn("projectId", sent)
        self.assertEqual(self.state()["idea"], "IDEA-001")
        self.assertNotIn("projectId", self.state())
        self.assertEqual(payload["data"]["boardUrl"],
                         f"http://127.0.0.1:{self.server.server_port}/ideas?view=board&project={PROJECT}&idea=IDEA-001")

        completed, payload = self.call("idea", "register", "--name", "另一个")
        self.assertEqual(completed.returncode, 1)
        self.assertIn("IDEA-001", payload["error"])
        self.assertEqual(len(self.commands("idea.register")), 1)

    def test_status_records_a_session_and_syncs(self):
        self.call("idea", "register", "--name", "宠物日记")
        completed, payload = self.call("idea", "status", "--request-id", "fixture-session-1")
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual(self.commands("idea.session")[0], {"type": "idea.session", "ideaId": "IDEA-001",
                                                            "requestId": "fixture-session-1"})
        self.assertEqual(payload["data"]["sync"]["budget"]["used"], 1)

        self.call("idea", "status", "--no-session")
        self.assertEqual(len(self.commands("idea.session")), 1)

    def test_check_reports_only_a_clean_committed_tree_and_mirrors_exit_code(self):
        self.call("idea", "register", "--name", "宠物日记")
        head = self.git("rev-parse", "HEAD").strip()
        completed, payload = self.call("idea", "check")
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        report = self.commands("idea.report")[0]["report"]
        self.assertEqual(report["commit"], head)
        self.assertEqual(report["score"], {"passed": 3, "total": 4})
        self.assertIn("已上报", payload["note"])

        (self.root / "draft.md").write_text("改了一半\n", encoding="utf-8")
        completed, payload = self.call("idea", "check")
        self.assertEqual(completed.returncode, 1)
        self.assertEqual(len(self.commands("idea.report")), 1)
        self.assertIn("未上报", payload["note"])

    def test_check_works_offline_before_registration(self):
        completed, payload = self.call("idea", "check", "--offline")
        self.assertEqual(completed.returncode, 1)
        self.assertEqual(payload["data"]["report"]["score"]["total"], 4)
        self.assertEqual(self.requests, [])

    def test_failed_gate_lists_items(self):
        self.call("idea", "register", "--name", "宠物日记")
        self.gate_failure = True
        completed, payload = self.call("idea", "request-gate", "start")
        self.assertEqual(completed.returncode, 2)
        self.assertEqual(payload["errorCode"], "gate_check_failed")
        self.assertEqual(payload["items"][0]["id"], "start.users")
        self.assertIn("开始门", payload["error"])

    def drafts(self):
        return [body for method, path, body in self.requests if method == "POST" and path == BASE + "/IDEA-001/drafts"]

    def test_draft_pushes_html_files_with_code_title_and_commit(self):
        self.call("idea", "register", "--name", "宠物日记")
        drafts = self.root / "idea" / "drafts"
        drafts.mkdir()
        (drafts / "A.html").write_text("<html><head><title>方向 A：时间线</title></head><body>A</body></html>", encoding="utf-8")
        (drafts / "B.html").write_text("<html><body>B</body></html>", encoding="utf-8")
        head = self.git("rev-parse", "HEAD").strip()
        completed, payload = self.call("idea", "draft", "idea/drafts/A.html", "idea/drafts/B.html", "--request-id", "d1")
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        sent = self.drafts()
        self.assertEqual([(row["code"], row["title"], row["requestId"]) for row in sent],
                         [("A", "方向 A：时间线", "d1-A"), ("B", "B", "d1-B")])
        self.assertEqual((sent[0]["commit"], sent[0]["width"], sent[0]["height"]), (head, 1280, 800))
        self.assertIn("</body>", sent[0]["html"])
        self.assertEqual(payload["data"]["draftsUrl"],
                         f"http://127.0.0.1:{self.server.server_port}/design?project={PROJECT}&board=BRD-IDEA1")

        completed, payload = self.call("idea", "draft", "idea/drafts/A.html", "idea/drafts/B.html", "--code", "X")
        self.assertEqual(completed.returncode, 1)
        self.assertIn("只能配一个文件", payload["error"])
        (drafts / "big.html").write_bytes(b"<p>" + b"x" * (512 * 1024) + b"</p>")
        completed, payload = self.call("idea", "draft", "idea/drafts/big.html")
        self.assertEqual(completed.returncode, 1)
        self.assertIn("512 KiB", payload["error"])
        self.assertEqual(len(self.drafts()), 2)

    def test_draft_pages_reads_the_prototype_export(self):
        self.call("idea", "register", "--name", "宠物日记")
        out = self.root / "prototype" / "dist-board"
        completed, payload = self.call("idea", "draft", "--pages")
        self.assertEqual(completed.returncode, 1)
        self.assertIn("npm run board", payload["error"])
        out.mkdir(parents=True)
        (out / "restock.html").write_text("<html><body>补货</body></html>", encoding="utf-8")
        (out / "frames.json").write_text(json.dumps([{"code": "restock", "title": "补货清单", "file": "restock.html", "route": "/restock"}],
                                                    ensure_ascii=False), encoding="utf-8")
        completed, payload = self.call("idea", "draft", "--pages")
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual([(row["code"], row["title"]) for row in self.drafts()], [("restock", "补货清单")])

    def test_pick_and_link_board_send_commands(self):
        self.call("idea", "register", "--name", "宠物日记")
        completed, payload = self.call("idea", "pick", "A", "--note", "老板喜欢时间线")
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual({k: v for k, v in self.commands("idea.pick")[0].items() if k != "requestId"},
                         {"type": "idea.pick", "ideaId": "IDEA-001", "code": "A", "note": "老板喜欢时间线"})
        self.assertIn("BRD-IDEA1", payload["note"])
        self.call("idea", "link-board", "brd-old1")
        self.call("idea", "link-board")
        self.assertEqual([row.get("boardId") for row in self.commands("idea.board")], ["BRD-OLD1", None])

    def test_commands_need_a_registered_idea_and_the_bound_project(self):
        completed, payload = self.call("idea", "status")
        self.assertEqual(completed.returncode, 1)
        self.assertIn("cdscli idea register", payload["error"])
        completed, payload = self.call("idea", "board", "--project", "other-project")
        self.assertEqual(completed.returncode, 1)
        self.assertIn("已绑定项目", payload["error"])
        self.assertEqual(self.requests, [])


if __name__ == "__main__":
    unittest.main()
