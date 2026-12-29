"""Exercise the actual planning and debt CLI entry points against a local HTTP fixture."""

import json
import os
import re
import select
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


CLI = Path(__file__).resolve().parents[1] / "cli" / "cdscli.py"
PROJECT = "planning-fixture"
KEY = "cdsp_planning_fixture_key"
MEMBER = "fixture-member"
PASSWORD = "planning-fixture-password"
SESSION = "cds_session=planning-fixture-session"
BASE = f"/api/projects/{PROJECT}/planning"
PROPOSAL = {
    "type": "proposal.submit",
    "requestId": "planning-fixture:proposal-1",
    "kind": "debt",
    "draft": {"title": "补齐导出测试", "whyDebt": "经确认安排下个版本"},
    "source": {"type": "manual", "ref": "fixture:confirmed-tradeoff-1"},
}
SWEEP = {"type": "debt.sweep", "requestId": "planning-fixture:sweep-1", "branch": "ADR-1"}
BRIEF = {
    "readiness": {
        "score": 1, "max": 7,
        "items": [{"label": label, "ok": label == "问题与影响"} for label in
                  ("问题与影响", "来源可追溯", "根因已确认", "欠债理由", "期望方向", "偿还标准", "近期确认")],
    },
    "sections": [
        {"id": "problem", "title": "现在是什么问题", "lines": [
            {"kind": "fact", "text": "合成导出重复请求", "cites": [
                {"kind": "record", "id": "D-0001", "label": "当前记录", "target": "context"},
            ]},
        ]},
        {"id": "attempts", "title": "之前如何处理", "lines": [{"kind": "gap", "text": "未记处理经过", "cites": []}]},
        {"id": "why", "title": "为什么延后", "lines": [{"kind": "gap", "text": "未记欠债理由", "cites": []}]},
        {"id": "direction", "title": "往哪个方向走", "lines": [{"kind": "gap", "text": "还没记录方向", "cites": []}]},
    ],
    "next": ["补记偿还标准"],
    "gaps": ["缺乏偿还标准"],
    "markdown": "# D-0001 导出结果\n\n- 合成导出重复请求（当前记录）\n\n## 建议的下一步\n\n- 补记偿还标准",
}


class PlanningCliTest(unittest.TestCase):
    def setUp(self):
        self.requests = []
        self.committed = {}
        self.permissions = ["read", "propose", "write"]
        self.foreign = False
        self.expose_brief = True
        self.drop_write_response = False
        self.reject_write = False
        self.candidates = []
        self.sweep_result = {"projectId": PROJECT, "at": "2026-11-20T22:00:00.000Z",
                             "pending": ["DEBT-pending"], "closed": ["DEBT-closed"]}
        self.sweep_receipt_overrides = {}
        self.existing_decisions = []
        self.proposal_override = {}
        self.confirmation = {"proposalId": "PRO-1", "requestId": "abcde012-3456-4789-8012-3456789abcef",
                             "expectedVersion": 1, "expiresAt": "2030-02-01T00:15:00.000Z"}
        self.confirmed = {"status": "confirmed", "decisionId": "ADR-2"}
        self.sweep_statuses = []
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def respond(self, status, value, *, headers=None):
                body = json.dumps(value, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                for name, header in (headers or {}).items():
                    self.send_header(name, header)
                self.end_headers()
                self.wfile.write(body)

            def handle_request(self):
                url = urlsplit(self.path)
                key = self.headers.get("X-AI-Access-Key")
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or "{}")
                fixture.requests.append((self.command, url, body, key))
                if url.path == "/api/auth/login" and self.command == "POST":
                    if not key and body == {"username": MEMBER, "password": PASSWORD}:
                        self.respond(200, {"ok": True}, headers={"Set-Cookie": f"{SESSION}; Path=/; HttpOnly"})
                    else:
                        self.respond(401, {"error": "unauthorized"})
                    return
                is_sweep = url.path == BASE + "/commands" and self.command == "POST" and body.get("type") == "debt.sweep"
                human_sweep = is_sweep and not key and self.headers.get("Cookie") == SESSION
                human_confirmation = body.get("type") == "proposal.confirm-decision" and not key and self.headers.get("Cookie") == SESSION
                if not human_sweep and not human_confirmation and key != KEY:
                    self.respond(401, {"error": "unauthorized"})
                    return

                project = "other-project" if fixture.foreign else PROJECT
                debt = {"id": "D-0001", "projectId": project, "title": "导出结果"}
                if url.path == BASE + "/decision-confirmations" and self.command == "POST":
                    self.respond(201, {"projectId": project, **fixture.confirmation, "ticket": "x" * 43,
                                       "title": "导出后再通知", "status": "pending", "confirmationUrl": "https://example.invalid"})
                elif url.path == BASE + "/decision-confirmations/PRO-1" and self.command == "GET":
                    self.respond(200, {"projectId": project, **fixture.confirmation, **fixture.confirmed})
                elif url.path == BASE + "/capabilities":
                    self.respond(200, {
                        "projectId": PROJECT, "protocolVersion": 1, "permissions": fixture.permissions,
                    })
                elif url.path == BASE:
                    self.respond(200, {
                        "projectId": PROJECT, "capabilities": fixture.permissions,
                        "decisions": [{"id": "ADR-1", "projectId": project, "title": "采用导出任务"}],
                        "proposals": [{"id": "P-0001", "projectId": project, "status": "pending"},
                                      {"id": "P-0002", "projectId": project, "status": "accepted"}, *fixture.existing_decisions],
                        "pullRequests": [{"number": 42, "projectId": project, "decisionIds": ["ADR-1"]},
                                         {"number": 43, "projectId": project, "decisionIds": ["ADR-2"]}],
                        "plans": [], "events": [],
                    })
                elif url.path == BASE + "/debts":
                    self.respond(200, {"projectId": PROJECT, "items": [debt], "nextCursor": None})
                elif url.path == BASE + "/duplicates":
                    self.respond(200, {"projectId": project, "items": fixture.candidates})
                elif url.path == BASE + "/checkup":
                    self.respond(200, {"projectId": project, "unread": 0, "notices": [],
                                       "summary": {"at": "2026-11-20T22:00:00Z", "duplicates": 1, "pending": 2, "closed": 3}})
                elif url.path == BASE + "/debts/D-0001":
                    if "read" not in fixture.permissions:
                        self.respond(404, {"error": "not_found", "message": KEY, "details": "upstream fixture detail"})
                        return
                    detail = {"projectId": PROJECT, "debt": debt, "events": []}
                    if fixture.expose_brief:
                        detail["brief"] = BRIEF
                    self.respond(200, detail)
                elif url.path == BASE + "/commands" and self.command == "POST":
                    permission = {"proposal.submit": "propose", "proposal.withdraw": "propose", "proposal.confirm-decision": "approve",
                                  "debt.create": "write", "debt.sweep": "write"}.get(body.get("type"))
                    if permission == "approve" and not human_confirmation:
                        self.respond(403, {"error": "write_forbidden"})
                        return
                    if fixture.reject_write or permission not in fixture.permissions or (is_sweep and not human_sweep):
                        self.respond(403, {"error": "write_forbidden", "message": KEY, "details": "upstream fixture detail"})
                        return
                    request_id = body.get("requestId")
                    previous = fixture.committed.get(request_id)
                    if previous is not None and body != previous:
                        self.respond(409, {"error": "idempotency_conflict"})
                        return
                    if not previous and body.get("type") == "debt.create" and fixture.candidates and not body.get("distinction"):
                        self.respond(409, {"error": "possible_duplicate", "message": KEY, "details": "upstream fixture detail",
                                           "candidates": fixture.candidates})
                        return
                    fixture.committed[request_id] = body
                    if fixture.drop_write_response:
                        fixture.drop_write_response = False
                        self.close_connection = True
                        return
                    result = {"id": "P-0001", "projectId": project, "status": "pending"} if permission == "propose" else debt
                    if body.get("kind") == "decision":
                        result.update({"kind": "decision", "source": body["source"], "draft": body["draft"], "version": 1})
                    if body.get("type") in ("proposal.withdraw", "proposal.confirm-decision"):
                        result = {"id": body["proposalId"], "kind": "decision", "projectId": project,
                                  "version": body["expectedVersion"] + 1, "status": "withdrawn", **fixture.proposal_override}
                        if human_confirmation:
                            result.update({"status": "accepted", "result": {"kind": "decision", "id": "ADR-2"}})
                    status = 200 if previous else 201
                    receipt = {"projectId": PROJECT, "result": result, "reused": previous is not None}
                    if is_sweep:
                        receipt.update({"result": fixture.sweep_result, **fixture.sweep_receipt_overrides})
                        fixture.sweep_statuses.append(status)
                    self.respond(status, receipt)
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
        root = tempfile.TemporaryDirectory(prefix="cdscli-planning-")
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        (self.root / ".git").mkdir()
        (self.root / ".cds").mkdir()
        (self.root / ".cds" / "credentials.json").write_text(json.dumps({
            "version": 1,
            "host": f"http://127.0.0.1:{self.server.server_port}",
            "projectId": PROJECT,
            "projectKey": KEY,
        }), encoding="utf-8")

    def call(self, *args, password=None):
        command = [sys.executable, str(CLI), *args]
        options = {"cwd": self.root, "env": {"PATH": os.defpath, "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"},
                   "text": True}
        if password is None:
            completed = subprocess.run(command, capture_output=True, timeout=12, check=False, **options)
        else:
            completed = self.call_with_terminal(command, options, password)
        if "--human" in args or not completed.stdout.strip():
            return completed, {}
        return completed, json.loads(completed.stdout)

    def call_with_terminal(self, command, options, password):
        if os.name != "posix":
            self.skipTest("Interactive CLI requires a pseudoterminal")
        import pty

        master, slave = pty.openpty()
        try:
            with subprocess.Popen(command, stdin=slave, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  start_new_session=True, **options) as child:
                try:
                    self.assertTrue(select.select([child.stderr], [], [], 8)[0], "CLI password prompt timed out")
                    prompt = os.read(child.stderr.fileno(), 1024).decode("utf-8")
                    self.assertIn("CDS 密码", prompt)
                    os.write(master, (password + "\n").encode())
                    stdout, stderr = child.communicate(timeout=12)
                    return subprocess.CompletedProcess(command, child.returncode, stdout, prompt + stderr)
                finally:
                    if child.poll() is None:
                        child.kill()
        finally:
            os.close(slave)
            os.close(master)

    def submit(self, command, *, as_user=False):
        filename = self.root / "command.json"
        filename.write_text(json.dumps(command, ensure_ascii=False), encoding="utf-8")
        args = ("planning", "submit", "--project", PROJECT, "--file", str(filename))
        if as_user:
            return self.call(*args, "--as-user", MEMBER, password=PASSWORD)
        return self.call(*args)

    def assert_ok(self, outcome):
        process, payload = outcome
        self.assertEqual(process.returncode, 0, payload or process.stderr)
        self.assertIs(payload["ok"], True)
        self.assertTrue(payload["trace"])
        return payload["data"]

    def assert_error(self, outcome):
        process, payload = outcome
        self.assertNotEqual(process.returncode, 0)
        self.assertIs(payload.get("ok"), False, process.stderr or payload)
        self.assertNotIn(KEY, process.stdout + process.stderr)
        self.assertNotIn("upstream fixture detail", process.stdout + process.stderr)

    def test_reads_board_and_debts_with_project_credentials(self):
        board = self.assert_ok(self.call("planning", "show", "--project", PROJECT))
        self.assertEqual(board["projectId"], PROJECT)
        self.assertEqual(self.requests[-1][1].path, BASE)
        self.assertEqual(self.requests[-1][3], KEY)
        listing = self.assert_ok(self.call("debt", "list", "--project", PROJECT, "--q", "导出 & 回归"))
        self.assertEqual(listing["items"][0]["id"], "D-0001")
        self.assertEqual(self.requests[-1][1].path, BASE + "/debts")
        self.assertEqual(parse_qs(self.requests[-1][1].query)["q"], ["导出 & 回归"])
        detail = self.assert_ok(self.call("debt", "show", "D-0001", "--project", PROJECT))
        self.assertEqual(detail["debt"]["id"], "D-0001")
        self.assertEqual(self.requests[-1][1].path, BASE + "/debts/D-0001")

    def test_reads_checkup_for_the_bound_project(self):
        result = self.assert_ok(self.call("debt", "checkup"))
        self.assertEqual(result["summary"]["closed"], 3)
        self.assertEqual(self.requests[-1][1].path, BASE + "/checkup")

    def test_reads_same_handoff_in_machine_and_human_output(self):
        args = ("debt", "brief", "D-0001", "--project", PROJECT)
        self.assertEqual(self.assert_ok(self.call(*args)), BRIEF)
        self.assertEqual(self.requests[-1][0], "GET")
        self.assertEqual(self.requests[-1][1].path, BASE + "/debts/D-0001")
        self.assertEqual(self.requests[-1][3], KEY)
        process, _ = self.call("--human", *args)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(process.stdout.rstrip("\n"), BRIEF["markdown"])
        self.assertNotIn(KEY, process.stdout + process.stderr)

    def test_missing_handoff_reports_old_server_without_breaking_show(self):
        self.expose_brief = False
        outcome = self.call("debt", "brief", "D-0001", "--project", PROJECT)
        self.assert_error(outcome)
        self.assertRegex(outcome[1]["error"], "接手卡|brief")
        self.assertRegex(outcome[1]["error"], "升级|更新|旧版|不支持|未提供")
        detail = self.assert_ok(self.call("debt", "show", "D-0001", "--project", PROJECT))
        self.assertNotIn("brief", detail)

    def test_handoff_refuses_other_projects_and_missing_read_access(self):
        self.assert_error(self.call("debt", "brief", "D-0001", "--project", "other-project"))
        self.assertEqual(self.requests, [])
        self.permissions.remove("read")
        outcome = self.call("debt", "brief", "D-0001", "--project", PROJECT)
        self.assert_error(outcome)
        self.assertNotIn(BRIEF["markdown"], outcome[0].stdout + outcome[0].stderr)
        self.assertTrue(self.requests)
        self.assertTrue(all(method == "GET" for method, *_rest in self.requests))

    def test_rejects_other_project_and_file_overrides_before_writing(self):
        self.assert_error(self.call("planning", "show", "--project", "other-project"))
        self.assertEqual(self.requests, [])
        self.assert_error(self.submit({**PROPOSAL, "projectId": "other-project"}))
        self.assert_error(self.submit({**PROPOSAL, "host": "https://other.example.invalid"}))
        self.assertFalse(any(method == "POST" for method, *_rest in self.requests))

    def test_rejects_foreign_resource_in_success_response(self):
        self.foreign = True
        self.assert_error(self.call("debt", "list", "--project", PROJECT))
        self.assert_error(self.call("debt", "show", "D-0001", "--project", PROJECT))
        self.assert_error(self.call("debt", "brief", "D-0001", "--project", PROJECT))
        self.assert_error(self.submit(PROPOSAL))

    def test_planning_submit_accepts_a_human_identity_without_falling_back_to_the_key(self):
        outcome = self.call('planning', 'submit', '--file', '-', '--as-user', 'fixture-member')
        self.assert_error(outcome)
        self.assertIn('需要交互终端', outcome[0].stdout)
        self.assertEqual(self.requests, [])

    def test_human_sweep_returns_original_aggregate_receipt_on_replay(self):
        first = self.submit(SWEEP, as_user=True)
        repeated = self.submit(SWEEP, as_user=True)
        self.assertEqual(self.sweep_statuses, [201, 200])
        self.assertEqual(self.committed, {SWEEP["requestId"]: SWEEP})
        writes = [request for request in self.requests if request[1].path == BASE + "/commands"]
        self.assertEqual([(body, key) for _, _, body, key in writes], [(SWEEP, ""), (SWEEP, "")])
        for reused, outcome in ((False, first), (True, repeated)):
            with self.subTest(reused=reused):
                self.assertEqual(self.assert_ok(outcome), {
                    "projectId": PROJECT, "result": self.sweep_result, "reused": reused,
                })

    def test_human_sweep_accepts_empty_result_lists(self):
        self.sweep_result.update(pending=[], closed=[])
        outcome = self.submit(SWEEP, as_user=True)
        self.assertEqual(self.sweep_statuses, [201])
        self.assertEqual(self.assert_ok(outcome), {"projectId": PROJECT, "result": self.sweep_result, "reused": False})

    def test_human_sweep_rejects_malformed_or_foreign_receipts(self):
        result = self.sweep_result
        cases = {
            "missing at": {"result": {key: value for key, value in result.items() if key != "at"}},
            "pending not a list": {"result": {**result, "pending": "DEBT-pending"}},
            "closed id is not a string": {"result": {**result, "closed": [1]}},
            "ordinary resource instead of sweep": {"result": {"projectId": PROJECT, "id": "DEBT-closed"}},
            "foreign result": {"result": {**result, "projectId": "other-project"}},
            "foreign receipt": {"projectId": "other-project"},
            "nonboolean reused": {"reused": "true"},
        }
        for index, (case, overrides) in enumerate(cases.items()):
            with self.subTest(case=case):
                self.sweep_receipt_overrides = overrides
                outcome = self.submit({**SWEEP, "requestId": f"planning-fixture:bad-sweep-{index}"}, as_user=True)
                self.assertEqual(self.sweep_statuses, [201] * (index + 1))
                self.assert_error(outcome)
                self.assertRegex(outcome[1]["error"], "工程规划回执不完整|工程规划记录与当前项目不符")

    def test_submission_reports_original_receipt_when_repeated(self):
        first = self.assert_ok(self.submit(PROPOSAL))
        self.assertEqual(self.requests[-1][1].path, BASE + "/commands")
        self.assertEqual(self.requests[-1][2], PROPOSAL)
        self.assertFalse(first["reused"])
        again = self.assert_ok(self.submit(PROPOSAL))
        self.assertTrue(again["reused"])
        self.assertEqual(again["result"]["id"], first["result"]["id"])
        self.assertEqual(len(self.committed), 1)
        self.assert_error(self.submit({**PROPOSAL, "draft": {"title": "不同的提案"}}))

    def test_proposal_create_preserves_metadata_source_and_stable_retry(self):
        arguments = ("proposal", "create", "--kind", "debt", "--title", "补齐导出测试", "--summary", "已确认延后",
                     "--trigger", "ci", "--ref", "ci:pr-42:e2e:export", "--url", "https://example.com/42",
                     "--excerpt", "仅导出场景失败", "--skill", "cds-qa", "--confidence", "0.88",
                     "--decision", "ADR-1", "--priority", "low", "--criterion", "导出用例稳定通过")
        first = self.assert_ok(self.call(*arguments))
        request = self.requests[-1][2]
        self.assertEqual(request, {
            "type": "proposal.submit", "requestId": request["requestId"], "kind": "debt",
            "draft": {"title": "补齐导出测试", "summary": "已确认延后", "decisionId": "ADR-1", "priority": "low",
                      "criteria": ["导出用例稳定通过"]},
            "source": {"type": "test", "ref": "ci:pr-42:e2e:export", "url": "https://example.com/42", "excerpt": "仅导出场景失败"},
            "skill": "cds-qa", "confidence": 0.88,
        })
        retried = self.assert_ok(self.call(*arguments))
        self.assertTrue(retried["reused"])
        self.assertEqual(retried["result"]["id"], first["result"]["id"])

    def test_decision_record_is_scoped_deduplicated_and_never_self_approves(self):
        arguments = ("decision", "record", "--title", "完成后通知", "--why", "不用在页面等", "--ref", "export-notice")
        receipt = self.assert_ok(self.call(*arguments))
        self.assertEqual([request[0] for request in self.requests], ["GET", "POST"])
        first = self.requests[-1][2]
        self.assertEqual(first["type"], "proposal.submit")
        self.assertEqual(first["kind"], "decision")
        self.assertEqual(first["draft"], {"title": "完成后通知", "rationale": "不用在页面等"})
        self.assertEqual(first["source"], {"type": "manual", "ref": "export-notice"})
        self.assertEqual(receipt["result"]["status"], "pending")
        self.assertTrue(self.assert_ok(self.call(*arguments))["reused"])
        self.assertEqual(self.requests[-1][2], first)
        self.existing_decisions = [{**receipt["result"], "status": "withdrawn"}]
        self.assertEqual(self.assert_ok(self.call(*arguments))["result"]["status"], "withdrawn")
        self.assertEqual(self.requests[-1][0], "GET")
        self.assertEqual(self.assert_ok(self.call("proposal", "list", "--status", "withdrawn"))["items"], self.existing_decisions)
        for title in ("采用导出任务", "完成后通知", "改个标题"):
            args = list(arguments)
            args[3] = title
            if title != "改个标题":
                args[-1] = "different-ref"
            outcome = self.call(*args)
            self.assert_error(outcome)
            self.assertEqual(outcome[1]["errorCode"], "decision_exists")
            self.assertEqual(self.requests[-1][0], "GET")
        self.foreign = True
        self.assert_error(self.call(*arguments))
        self.assertEqual(self.requests[-1][0], "GET")

    def test_decision_withdraw_checks_receipt_and_uses_stable_request_id(self):
        args = ("proposal", "withdraw", "P-0003", "--if-version", "1", "--reason", "与已有记录重复")
        self.assertEqual(self.assert_ok(self.call(*args))["result"]["status"], "withdrawn")
        self.assertTrue(self.assert_ok(self.call(*args))["reused"])
        body = self.requests[-1][2]
        self.assertEqual(body, {"type": "proposal.withdraw", "proposalId": "P-0003", "expectedVersion": 1,
                                "reason": "与已有记录重复", "requestId": body["requestId"]})
        for override in ({"id": "P-0004"}, {"status": "pending"}, {"kind": "debt"}, {"version": 1}):
            self.proposal_override = override
            self.assert_error(self.call(*args))
        self.assert_error(self.call(*args[:-1], " "))
        self.assert_error(self.call(*args, "--project", "another"))

    def test_decision_link_prints_before_wait_and_reads_only_the_scoped_receipt(self):
        result = self.call("decision", "request-confirmation", "PRO-1", "--if-version", "1")
        self.assertEqual(self.assert_ok(result)["decisionId"], "ADR-2")
        self.assertEqual([row[0] for row in self.requests], ["POST", "GET"])
        self.assertEqual(self.requests[0][2], {"proposalId": "PRO-1", "expectedVersion": 1})
        self.assertEqual(parse_qs(self.requests[1][1].query), {"requestId": [self.confirmation["requestId"]]})
        self.assertNotIn("x" * 43, result[0].stdout)
        link = json.loads(result[0].stderr.splitlines()[-1])
        url = urlsplit(link["confirmationUrl"])
        self.assertEqual(url.netloc, f"127.0.0.1:{self.server.server_port}")
        self.assertEqual((url.path, url.query), ("/confirm-decision", ""))
        self.assertEqual(parse_qs(url.fragment), {"ticket": ["x" * 43], "project": [PROJECT], "proposal": ["PRO-1"]})
        self.assertNotIn(KEY, result[0].stderr)

    def test_skill_hands_off_the_link_before_reading_the_original_request(self):
        skill = (CLI.parents[1] / "SKILL.md").read_text(encoding="utf-8")
        section = skill.split("### 在对话中确认决策", 1)[1].split("\n### ", 1)[0]
        issue, read = re.finditer(r"`(decision (?:request|wait)-confirmation [^`]+)`", section)
        handoff = section[issue.end():read.start()]
        self.assertIn("最终回复", handoff)
        self.assertIn("回复「可以了」后", handoff)

        def command(example, request_id=None):
            values = {"<提案编号>": "PRO-1", "<版本>": "1", "<requestId>": request_id}
            return [values.get(arg, arg) for arg in example.group(1).split()]

        first = self.assert_ok(self.call(*command(issue)))
        self.assertEqual(first["status"], "pending")
        self.assertIn("confirmationUrl", first)
        self.assertEqual([row[0] for row in self.requests], ["POST"])

        resume = command(read, first["requestId"])
        self.assertIn("--timeout", resume)
        self.assertLessEqual(int(resume[resume.index("--timeout") + 1]), 2)
        self.assertEqual(self.assert_ok(self.call(*resume))["decisionId"], "ADR-2")
        self.assertEqual([row[0] for row in self.requests], ["POST", "GET"])
        self.assertEqual(parse_qs(self.requests[-1][1].query), {"requestId": [first["requestId"]]})

    def test_decision_wait_resumes_only_with_the_right_request_and_does_not_assume_success(self):
        first = self.assert_ok(self.call("decision", "request-confirmation", "PRO-1", "--if-version", "1", "--no-wait"))
        self.assertIn("confirmationUrl", first)
        wait = ("decision", "wait-confirmation", "PRO-1", "--request-id", first["requestId"], "--if-version", "1")
        self.assertEqual(self.assert_ok(self.call(*wait))["status"], "confirmed")
        for patch in ({"decisionId": ""}, {"status": "withdrawn"}, {"status": "expired"}, {"status": "accepted"},
                      {"requestId": "a" * 36}, {"expectedVersion": 2}, {"proposalId": "other"}, {"projectId": "other"}):
            self.confirmed = {"status": "confirmed", "decisionId": "ADR-2", **patch}
            self.assert_error(self.call(*wait))
        self.confirmed = {"status": "pending"}
        timeout = self.call(*wait, "--timeout", "1")
        self.assert_error(timeout)
        self.assertEqual(timeout[1]["confirmation"]["status"], "pending")
        self.assertEqual([row[0] for row in self.requests].count("POST"), 1)
        self.assertTrue(all(row[3] == KEY for row in self.requests))

    def test_decision_confirmation_is_a_separate_member_action(self):
        self.permissions.append("approve")
        command = ("decision", "confirm", "P-0003", "--if-version", "1", "--as-user", MEMBER)
        result = self.assert_ok(self.call(*command, password=PASSWORD))["result"]
        self.assertEqual(result["result"], {"kind": "decision", "id": "ADR-2"})
        _, url, body, key = self.requests[-1]
        self.assertEqual(url.path, BASE + "/commands")
        self.assertEqual(key, "")
        self.assertEqual(body["type"], "proposal.confirm-decision")
        self.assertEqual(body["expectedVersion"], 1)
        self.assertEqual(body["proposalId"], "P-0003")

    def test_adr_proposal_links_the_document_and_pull_request(self):
        self.assert_ok(self.call("proposal", "create", "--kind", "decision", "--title", "采用导出任务", "--trigger", "adr-file",
                                 "--ref", "docs/adr/001-export.md@fixture", "--url", "https://example.com/adr.md",
                                 "--pr-url", "https://github.com/org/repo/pull/42", "--target", "/reports?mode=export",
                                 "--target-label", "报表导出"))
        body = self.requests[-1][2]
        self.assertEqual(body["source"]["type"], "adr")
        self.assertEqual(body["draft"]["links"], [{
            "type": "adr", "title": "docs/adr/001-export.md@fixture", "url": "https://example.com/adr.md",
        }])
        self.assertEqual(body["draft"]["pullRequest"], {
            "url": "https://github.com/org/repo/pull/42", "target": {"path": "/reports?mode=export", "label": "报表导出"},
        })

    def test_proposes_revision_or_adoption_for_the_current_decision_version(self):
        for change in ("amended", "accepted"):
            self.assert_ok(self.call("proposal", "create", "--kind", "decision", "--title", "采用异步导出",
                                     "--trigger", "adr-file", "--ref", f"docs/adr/export.md@fixture:{change}",
                                     "--decision", "ADR-1", "--expected-version", "2", "--change", change))
            body = self.requests[-1][2]
            self.assertEqual(body["type"], "proposal.submit")
            self.assertEqual(body["decisionChange"], {"decisionId": "ADR-1", "expectedVersion": 2, "change": change})
            self.assertNotIn("decisionId", body["draft"])

    def test_debt_module_is_supported_in_lists_direct_writes_and_proposals(self):
        module = "导出与报表"
        self.assert_ok(self.call("debt", "list", "--module", module))
        self.assertEqual(parse_qs(self.requests[-1][1].query)["module"], [module])
        self.assert_ok(self.call("debt", "create", "--title", "补齐导出测试", "--source-ref", "fixture:module",
                                 "--request-id", "fixture-debt-module", "--module", module))
        self.assertEqual(self.requests[-1][2]["module"], module)
        self.assert_ok(self.call("proposal", "create", "--kind", "debt", "--title", "补齐导出测试", "--trigger", "review",
                                 "--ref", "fixture:module", "--module", module))
        self.assertEqual(self.requests[-1][2]["draft"]["module"], module)

    def test_debt_duplicate_override_requires_reason_and_can_replay_original_candidates(self):
        candidate = {"id": "D-0001", "title": "报表导出重复网络请求", "status": "open", "similarity": 0.96}
        self.candidates = [candidate]
        title = "报表导出重复网络请求！"
        args = ("debt", "create", "--title", title, "--request-id", "fixture-duplicate", "--source-ref", "review:duplicate")
        refusal = self.call(*args)
        self.assert_error(refusal)
        self.assertEqual(refusal[1]["errorCode"], "possible_duplicate")
        self.assertEqual(refusal[1]["candidates"], [candidate])
        self.assertEqual(self.assert_ok(self.call("debt", "duplicates", "--title", title))["items"], [candidate])

        count = len(self.requests)
        self.assert_error(self.call(*args, "--allow-duplicate"))
        self.assertEqual(len(self.requests), count)
        self.drop_write_response = True
        flags = ("--allow-duplicate", "--reason", "独立接口使用不同队列")
        lost = self.call(*args, *flags)
        self.assert_error(lost)
        self.assertEqual(lost[1]["retry"], {"requestId": "fixture-duplicate", "duplicateIds": ["D-0001"]})
        self.assertEqual([request[0] for request in self.requests[count:]], ["GET", "POST"])
        self.assertEqual(self.requests[-1][2]["distinction"], {"debtIds": ["D-0001"], "reason": "独立接口使用不同队列"})

        self.candidates.append({"id": "D-0002", "title": title, "status": "open", "similarity": 1})
        returned = self.assert_ok(self.call(*args, *flags, "--duplicate-id", "D-0001"))
        self.assertTrue(returned["reused"])
        self.assertEqual(self.requests[-2][2], self.requests[-1][2])
        self.assertEqual(len(self.committed), 1)

    def test_reads_scoped_proposals_decisions_and_pull_requests(self):
        proposed = self.assert_ok(self.call("proposal", "list"))
        self.assertEqual([item["id"] for item in proposed["items"]], ["P-0001"])
        accepted = self.assert_ok(self.call("proposal", "list", "--status", "accepted"))
        self.assertEqual([item["id"] for item in accepted["items"]], ["P-0002"])
        self.assertEqual(len(self.assert_ok(self.call("proposal", "list", "--status", "all"))["items"]), 2)
        decision = self.assert_ok(self.call("decision", "show", "ADR-1"))["decision"]
        self.assertEqual(decision["title"], "采用导出任务")
        pulls = self.assert_ok(self.call("pr", "list", "--decision", "ADR-1"))["items"]
        self.assertEqual([pull["number"] for pull in pulls], [42])
        self.assertEqual(self.assert_ok(self.call("pr", "show", "43"))["number"], 43)
        self.assertTrue(all(request[0] == "GET" for request in self.requests))
        self.foreign = True
        self.assert_error(self.call("proposal", "list"))
        self.assert_error(self.call("pr", "show", "43"))

    def test_response_loss_has_error_receipt_and_same_key_can_be_retried(self):
        self.drop_write_response = True
        self.assert_error(self.submit(PROPOSAL))
        self.assertEqual(len([call for call in self.requests if call[0] == "POST"]), 1)
        receipt = self.assert_ok(self.submit(PROPOSAL))
        self.assertTrue(receipt["reused"])
        self.assertEqual(receipt["result"]["id"], "P-0001")
        self.assertEqual(len(self.committed), 1)

    def test_denied_write_does_not_echo_upstream_details(self):
        self.reject_write = True
        self.assert_error(self.submit(PROPOSAL))
        self.assertFalse(self.committed)


if __name__ == "__main__":
    unittest.main()
