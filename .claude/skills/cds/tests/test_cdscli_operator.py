"""Loopback exercises of the shipped CLI. No real credentials, commands or databases."""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import cdscli


BASE = "/api/cds-system/operator"
PRIVATE = "operator_fixture_never_echo"
OP = {"id": "host.stats", "name": "查看主机", "danger": "safe", "requestable": True, "requiresProjectKey": False,
      "requiredArgs": [], "optionalArgs": [], "confirmText": PRIVATE}
DB = {**OP, "id": "database.sql", "requiresProjectKey": True, "requiredArgs": ["projectId", "branchId", "resourceId", "sql"]}
CATALOG = {"ok": True, "ops": [OP, DB, {**OP, "id": "sample.future", "requiredArgs": ["item"]}]}


def receipt(status, code=None, **fields):
    return {"id": "req-1", "opId": "host.stats", "status": status, "code": code or status,
            "message": PRIVATE, "args": {"command": PRIVATE}, "callerKey": PRIVATE, "result": {"details": PRIVATE}, **fields}


@pytest.fixture()
def site(tmp_path, monkeypatch, capsys):
    calls, replies = [], []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def serve(self):
            body = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))) or "{}")
            calls.append((self.command, self.path, body))
            if not replies or self.headers.get("X-AI-Access-Key") != "cdsp_" + PRIVATE:
                self.send_error(500)
                return
            status, payload = replies.pop(0)
            if status == 0:  # accepted then disconnected before issuing a receipt
                self.close_connection = True
                return
            self.send_response(status)
            if status == 302:
                self.send_header("Location", "/must-not-follow")
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())

        do_GET = serve
        do_POST = serve

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("CDS_HOST", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("CDS_PROJECT_ID", "p")
    monkeypatch.setenv("CDS_PROJECT_KEY", "cdsp_" + PRIVATE)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setattr(cdscli, "_HUMAN", False)
    filename = tmp_path / "private.json"
    filename.write_text("{}")

    def run(exit_code, *args):
        with pytest.raises(SystemExit) as end:
            cdscli.main(list(args))
        output = capsys.readouterr()
        assert PRIVATE not in output.out + output.err
        assert end.value.code == exit_code, output
        if "--human" in args:
            return output.out + output.err
        parsed = json.loads(output.out)
        assert parsed["ok"] is (exit_code == 0)
        return parsed["data"]

    try:
        yield SimpleNamespace(run=run, calls=calls, replies=replies, file=filename)
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_dynamic_discovery_and_exactly_one_submission(site):
    site.file.write_text(json.dumps({"item": PRIVATE}))
    site.replies.extend([(200, CATALOG), (200, CATALOG), (202, {"ok": True, "receipt": receipt("pending", opId="sample.future")})])
    caps = site.run(0, "operator", "capabilities")
    assert [op["id"] for op in caps["ops"]] == ["host.stats", "database.sql", "sample.future"]
    assert "confirmText" not in caps["ops"][0]
    pending = site.run(3, "operator", "request", "sample.future", "--args-file", str(site.file))
    assert pending["status"] == "pending" and pending["nextAction"] == "poll" and not pending["retryable"]
    assert site.calls == [("GET", BASE + "/capabilities", {})] * 2 + [
        ("POST", BASE + "/request", {"opId": "sample.future", "args": {"item": PRIVATE}})]


@pytest.mark.parametrize("payload", ['[]', '{', '{"x":1,"x":2}', '{"x":NaN}', '{"projectId":"other"}'])
def test_bad_inputs_never_reach_controller(site, payload):
    site.file.write_text(payload)
    assert site.run(2, "operator", "request", "database.sql", "--args-file", str(site.file))["status"] == "not_accepted"
    assert not site.calls


def test_missing_scope_stale_site_and_unregistered_args_never_submit(site):
    site.replies.extend([(200, {"ok": True, "ops": [{**DB, "requestable": False}]}),
                         (404, {"error": PRIVATE}), (200, CATALOG), (200, CATALOG)])
    for op, reason in (("database.sql", "database_project_key_required"), ("host.stats", "unsupported"),
                       ("not.registered", "unavailable_operation"), ("sample.future", "invalid_request")):
        result = site.run(2, "operator", "request", op, "--args-file", str(site.file))
        assert result["code"] == reason
    assert site.calls == [("GET", BASE + "/capabilities", {})] * 4


@pytest.mark.parametrize(("status", "code", "exit_code"), [
    ("pending", "pending", 3), ("approved", "approved", 3), ("failed", "execution_failed", 1),
    ("rejected", "rejected", 1), ("expired", "expired", 1), ("not_accepted", "sqlserver_create_only", 1),
    ("unknown", "execution_unknown", 3), ("unknown", "sqlserver_execution_failed", 3), ("completed", "completed", 0),
])
def test_only_confirmed_execution_is_success(site, status, code, exit_code):
    site.replies.append((200, {"ok": True, "receipt": receipt(status, code, opId="database.sql")}))
    data = site.run(exit_code, "db", "status", "req-1")
    assert (data["status"], data["code"]) == (status, code)
    assert "result" not in data and "args" not in data


def test_sqlserver_database_approval_and_owner_recovery(site):
    sql = "CREATE DATABASE " + PRIVATE
    site.file.write_text(sql)
    event = receipt("pending", opId="database.sql")
    site.replies.extend([(200, {"branch": {"projectId": "p"}}), (202, {"request": event, "receipt": event}),
                         (200, {"ok": True, "receipts": [event, receipt("completed", id="old", opId=None)]}),
                         (200, {"receipt": receipt("completed", opId="database.sql")})])
    pending = site.run(3, "db", "execute", "b", "infra:sql", "--project", "p", "--sql-file", str(site.file))
    mine = site.run(0, "operator", "mine", "--limit", "2")
    assert mine["receipts"][0] == pending
    assert site.run(0, "db", "wait", pending["id"], "--timeout", "2")["status"] == "completed"
    assert site.calls == [
        ("GET", "/api/branches/b", {}),
        ("POST", BASE + "/request", {"opId": "database.sql", "args": {
            "branchId": "b", "resourceId": "infra:sql", "projectId": "p", "sql": sql}}),
        ("GET", BASE + "/mine?limit=2", {}), ("GET", BASE + "/requests/req-1", {})]


def test_legacy_exit_code_ambiguous_receipt_and_old_site(site):
    for exit_code, status, expected in [(0, "completed", 0), (1, "failed", 1), (None, "unknown", 3)]:
        event = receipt("completed", opId="shell.run", result={"details": {"stdout": PRIVATE, "exitCode": exit_code}})
        site.replies.append((200, {"request": event}))
        assert site.run(expected, "operator", "status", "req-1")["status"] == status
    site.replies.append((200, {"request": receipt("rejected", opId="database.sql", error=PRIVATE,
                                                  preflightReason="database_engine_unsupported")}))
    assert "SQL Server" in site.run(1, "db", "status", "req-1")["message"]
    for payload in ({}, {"receipt": receipt("completed", id="req-2")},
                    {"receipt": receipt("completed"), "request": receipt("failed")},
                    {"receipt": receipt("completed", "execution_failed")}, {"ok": False, "request": receipt("completed")}):
        site.replies.append((200, payload))
        assert site.run(3, "operator", "status", "req-1")["code"] == "invalid_receipt"
    site.replies.append((200, {"receipt": receipt("completed")}))
    assert site.run(3, "db", "status", "req-1")["code"] == "invalid_receipt"


def test_lost_response_and_redirect_never_replay_or_leak(site):
    for status in (0, 302, 502):
        site.replies.extend([(200, CATALOG), (status, {"error": PRIVATE, "logs": [PRIVATE]})])
        result = site.run(3, "operator", "request", "host.stats", "--args-file", str(site.file))
        assert result["nextAction"] == "verify_result" and not result["retryable"]
    assert site.calls == [("GET", BASE + "/capabilities", {}), ("POST", BASE + "/request", {"opId": "host.stats", "args": {}})] * 3


def test_http_rejections_with_and_without_receipts(site):
    blocked = receipt("not_accepted", "operator_queue_full", id=None, nextAction="retry_later", retryable=True)
    site.replies.extend([(200, CATALOG), (429, {"error": PRIVATE, "receipt": blocked}),
                         (403, {"error": PRIVATE}), (404, {"receipt": receipt("unknown", "request_not_found", id=None, opId=None)})])
    data = site.run(1, "operator", "request", "host.stats", "--args-file", str(site.file))
    assert data["id"] is None and data["nextAction"] == "retry_later" and data["retryable"]
    assert site.run(2, "operator", "status", "req-1")["code"] == "forbidden"
    assert site.run(3, "operator", "status", "req-1")["code"] == "request_not_found"


def test_wait_is_read_only_and_bounded(site, monkeypatch):
    elapsed = []
    clock = SimpleNamespace(monotonic=lambda: sum(elapsed), sleep=elapsed.append)
    monkeypatch.setattr(cdscli, "time", clock)
    site.replies.extend((200, {"receipt": receipt(state)}) for state in ("pending", "approved", "completed", "pending"))
    waiting = site.run(3, "operator", "wait", "req-1", "--timeout", "3")
    assert waiting["status"] == "approved" and waiting["timedOut"] and sum(elapsed) == 3
    assert site.run(0, "operator", "wait", "req-1")["status"] == "completed"
    text = site.run(3, "--human", "operator", "status", "req-1")
    assert "[WAIT]" in text and "[OK]" not in text and "req-1" in text
    site.run(2, "operator", "wait", "req-1", "--timeout", "0")
    site.run(2, "operator", "status", "../ops")
    assert site.calls == [("GET", BASE + "/requests/req-1", {})] * 4


def test_request_wait_validates_before_post_and_only_polls_original_id(site):
    command = ("operator", "request", "host.stats", "--args-file", str(site.file), "--wait")
    site.run(2, *command, "0")
    assert not site.calls
    site.replies.extend([(200, CATALOG), (200, {"receipt": receipt("approved")}),
                         (200, {"receipt": receipt("completed")})])
    assert site.run(0, *command, "60")["status"] == "completed"
    assert [c[0] for c in site.calls] == ["GET", "POST", "GET"]
    assert site.calls[-1][1] == BASE + "/requests/req-1"
    site.replies.extend([(200, CATALOG), (202, {"receipt": receipt("pending")}),
                         (200, {"receipt": receipt("completed", opId="database.sql")})])
    assert site.run(3, *command, "60")["code"] == "invalid_receipt"
    assert site.calls[3:] == site.calls[:3]


def test_interrupted_wait_keeps_exact_id_without_replay(site):
    site.replies.extend([(200, CATALOG), (202, {"receipt": receipt("pending")}), (0, {})])
    data = site.run(3, "operator", "request", "host.stats", "--args-file", str(site.file), "--wait", "5")
    assert data["id"] == "req-1" and data["status"] == "unknown" and data["nextAction"] == "verify_result"
    assert [c[0] for c in site.calls] == ["GET", "POST", "GET"]
