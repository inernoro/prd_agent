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
            status, payload, *headers = replies.pop(0)
            if status == 0:  # accepted then disconnected before issuing a receipt
                self.close_connection = True
                return
            if any(k.lower() == 'server' for k, _ in headers):
                self.send_response_only(status)
            else:
                self.send_response(status)
            for key, value in headers:
                self.send_header(key, value)
            if status == 302:
                self.send_header("Location", "/must-not-follow")
            self.end_headers()
            self.wfile.write(payload if isinstance(payload, bytes) else json.dumps(payload).encode())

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


def test_approval_reason_is_separate_from_executable_arguments(site):
    args = ("operator", "request", "shell.run", "--args-file", str(site.file))
    site.file.write_text(json.dumps({"command": "df -h /"}))
    assert site.run(2, *args)["code"] == "invalid_request"
    assert site.run(2, *args, "--purpose", "token=" + PRIVATE)["code"] == "invalid_request"
    assert not site.calls
    site.replies.extend([(200, {"ops": [{**OP, "id": "shell.run", "requiredArgs": ["command"]}], "ok": True}),
                         (202, {"ok": True, "receipt": receipt("pending", opId="shell.run")})])
    site.run(3, *args, "--purpose", "确认构建失败是否由磁盘余量不足引起")
    assert site.calls[-1][2] == {"opId": "shell.run", "args": {"command": "df -h /"},
                                 "purpose": "确认构建失败是否由磁盘余量不足引起"}


def test_memory_and_paginated_mongo_reads_do_not_submit_operations(site):
    target = ("b", "infra:mongodb", "--project", "p")
    branch = (200, {"branch": {"projectId": "p"}})
    resource = {"branchId": "b", "resourceId": "infra:mongodb"}
    site.replies.extend([branch, (200, {**resource, "scope": "instance", "rssMiB": 183, "wiredTiger": {"dirtyBytes": 0}})])
    assert site.run(0, "db", "mongo-memory", *target)["rssMiB"] == 183
    assert site.calls[-1] == ("GET", "/api/branches/b/resources/infra%3Amongodb/data/mongo/memory", {})
    args = ("db", "mongo-query", *target, "--database", "demo", "--input-file", str(site.file), "--pages", "3")
    site.file.write_text("db.tasks.find({}).limit(100)")
    page = {**resource, "database": "demo", "limit": 100}
    site.replies.extend([branch, (200, {**page, "offset": 0, "documents": list(range(100)), "nextOffset": 100}),
                         (200, {**page, "offset": 100, "documents": [100], "nextOffset": None})])
    result = site.run(0, *args)
    assert result["documents"] == list(range(101)) and result["pagesRead"] == 2
    assert [data["offset"] for method, _, data in site.calls if method == "POST"] == [0, 100]
    site.replies.extend([branch, (200, {**page, "documents": [0]})])
    assert "未返回分页信息" in site.run(2, "--human", *args, "--offset", "100")
    assert not any("/operator/" in url for _, url, _ in site.calls)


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


def preview_site(site, *, peer=None, available=True, second_redis=False):
    def config(branch, env):
        return {"branchId": branch, "projectId": "p", "profiles": [{
            "profileId": "api", "prebuilt": True, "isExtra": False,
            "dockerImage": "test/api:sha-" + "a" * 40,
            "envProvenance": [{"key": k, "value": v} for k, v in env.items()],
        }]}

    def service(name, port):
        return {"id": name, "projectId": "p", "scope": "project", "status": "running",
                "containerName": "container-" + name, "containerPort": port, "dockerImage": name + ":7",
                "env": {"DB_PASSWORD": PRIVATE}}

    env = {"CDS_SQL_RESOURCE": "infra:sql", "DatabaseMigration__TargetDatabase": "trial",
           "DatabaseMigration__Enabled": "false", "DatabaseMigration__SeedEnabled": "false",
           "apollo__MetaServer": f"http://container-config:8080/?hidden={PRIVATE}",
           "CDS_PROJECT_ID": "p", "CDS_BRANCH": "b", "DatabaseMigration__Server": "sql,1433",
           "ASPNETCORE_ENVIRONMENT": "CdsPreview", "DOTNET_ENVIRONMENT": "CdsPreview", "current_env": "cds"}
    redis = service("redis", 6379)
    services = [service("sql", 1433), service("config", 8080), redis]
    if second_redis:
        services.append({**redis, "id": "redis2", "containerName": "another"})
    branches = [{"projectId": "p", "id": "b", "branch": "feature/test"},
                {"projectId": "p", "id": "old", "status": "idle"}]
    fields = ["projectId", "branchId", "profileId", "resourceId", "configResourceId", "redisResourceId",
              "database", "mode", "login", "ownerProperty", "readTables"]
    site.replies.extend([(200, {"branches": branches}), (200, config("b", env)),
                         (200, {"services": services}), (200, config("old", peer or {})),
                         (200, {"ok": True, "ops": [{**DB, "id": "database.sqlserver-preview",
                                                     "requiredArgs": fields, "requestable": available}]})])


def upgrade_site(site, *, history=None, tables=None, phase="initialized", capabilities=True):
    preview_site(site)
    del site.replies[2:]
    target = {"projectId": "p", "branchId": "b", "profileId": "api", "database": "trial", "resourceId": "infra:sql"}
    site.replies.append((200, {**target, "tables": tables or {"dbo.Activity": ["Id"]},
                               "history": history or ["20261224065337_Initial"], "readTables": ["dbo.Activity"],
                               "authorizedTables": ["dbo.Activity"], "commitSha": "a" * 40,
                               "status": phase, "private": PRIVATE}))
    if capabilities:
        fields = list(target) + ["commitSha", "history", "tables", "readTables"]
        site.replies.append((200, {"ok": True, "ops": [{**DB, "id": "database.sqlserver-upgrade", "requiredArgs": fields}]}))


def test_upgrade_plan_only_inspects_approved_metadata(site):
    upgrade_site(site, capabilities=False)
    result = site.run(0, "db", "upgrade-plan", "--branch", "b")
    assert result["tableCount"] == result["columnCount"] == 1
    assert result["history"] == ["20261224065337_Initial"]
    assert site.calls[-1][1] == "/api/branches/b/resources/infra%3Asql/data/sqlserver-schema?profile=api&database=trial"
    assert all(method == "GET" for method, *_ in site.calls)


def test_preview_data_workspace_does_not_use_inherited_global_access(site, monkeypatch):
    credential = Path(cdscli._credentials_path())
    credential.parent.mkdir(exist_ok=True)
    credential.write_text(json.dumps({"host": cdscli.os.environ["CDS_HOST"], "projectId": "p", "projectKey": "cdsp_" + PRIVATE}))
    credential.chmod(0o600)
    before = credential.read_bytes()
    monkeypatch.delenv("CDS_PROJECT_KEY")
    monkeypatch.setenv("AI_ACCESS_KEY", "global-fixture")
    monkeypatch.setenv("CDS_PROJECT_ID", "unrelated")
    cmd = ("--workspace-credential", "db", "preview-data", "inspect", "--branch", "b")
    assert "项目" in site.run(2, "--human", *cmd, "--project", "other")
    assert not site.calls
    upgrade_site(site, capabilities=False)
    assert site.run(0, *cmd, "--project", "p")["projectId"] == "p"
    site.replies.append((200, CATALOG))
    site.run(0, "--workspace-credential", "operator", "capabilities")
    site.replies.append((200, {"receipt": receipt("completed", opId="database.sqlserver-reads",
                             verification={"kind": "sqlserver_reads", "added": 1})}))
    site.run(0, "--workspace-credential", "db", "wait", "req-1", "--timeout", "10")
    assert cdscli.os.environ["AI_ACCESS_KEY"] == "global-fixture" and cdscli.os.environ["CDS_PROJECT_ID"] == "unrelated"
    assert credential.read_bytes() == before
    n = len(site.calls)
    credential.unlink()
    assert "连接" in site.run(2, "--human", *cmd)
    assert len(site.calls) == n


def test_preview_data_inspection_never_returns_expressions_or_rows(site):
    upgrade_site(site, tables={"dbo.Activity": ["Msg"]}, capabilities=False)
    site.replies[-1][1]["inspection"] = {"databaseCollation": "Chinese_PRC_CI_AS",
        "columns": [{"name": "dbo.Activity.Msg", "type": "varchar", "maxBytes": 80, "encoding": "western",
                     "collation": "SQL_Latin1_General_CP1_CI_AS", "codePage": 1252, "defaultKind": "question-mark",
                     "defaultText": "????", "expression": PRIVATE}]}
    info = site.run(0, "db", "preview-data", "inspect", "--branch", "b", "--column", "dbo.Activity.Msg")
    assert info["approval"] == {"state": "read_only"}
    assert info["inspection"]["columns"][0]["defaultText"] == "????"
    assert site.calls[-1][1].endswith("columns=dbo.Activity.Msg")
    assert all(method == "GET" for method, *_ in site.calls)


@pytest.mark.parametrize("action,flags,extra,proof", [
    ("retire", [], {"startedAt": 1}, {"kind": "sqlserver_example_retired", "revoked": True}),
    ("close", ["--failed-run", "dr_" + "d"*24], {"failedRunId": "dr_" + "d"*24, "backupId": "e"*32},
     {"kind": "sqlserver_failed_closed", "closedFailed": True}),
    ("reads", ["--table", "dbo.Activity", "--table", "dbo.Prize"], {"readTables": ["dbo.Prize"]},
     {"kind": "sqlserver_reads", "added": 1}),
    ("examples", ["--table", "dbo.Prize", "--expected-rows", "33"], {"insertTables": ["dbo.Prize"], "expectedRows": 33, "toolBuild": None},
     {"kind": "sqlserver_examples", "rows": 33, "revoked": True}),
    ("examples", ["--table", "dbo.Prize", "--expected-rows", "33", "--tool-digest", "sha256:" + "b"*64,
                  "--tool-dll", "Demo.PreviewData.dll"],
     {"insertTables": ["dbo.Prize"], "expectedRows": 33, "toolBuild": {"digest": "sha256:" + "b"*64, "dll": "Demo.PreviewData.dll"}},
     {"kind": "sqlserver_examples", "rows": 33, "revoked": True}),
])
def test_preview_data_separate_requests_and_receipts(site, action, flags, extra, proof):
    name = "database.sqlserver-" + action
    def prepare():
        upgrade_site(site, phase="verify" if action == "close" else "initialized",
                     tables={"dbo.Activity": ["Id"], "dbo.Prize": ["Id"]}, capabilities=False)
        if action == "retire":
            site.replies[-1][1]["example"] = {"status": "verify", "commitSha": "c"*40, "startedAt": 1}
        if action == "close":
            site.replies[-1][1]["upgrade"] = {"expires": 1, "backupId": "e"*32, "commitSha": "c"*40}
        fields = ["projectId", "branchId", "resourceId", "database", "profileId", "commitSha", *extra]
        site.replies.append((200, {"ok": True, "ops": [{**DB, "id": name, "requiredArgs": fields}]}))
    cmd = ("db", "preview-data", action, "--branch", "b", *flags)
    prepare()
    plan = site.run(0, *cmd)
    assert plan["operation"] == name
    assert plan["approval"]["state"] == "preview_only"
    assert plan["approval"]["whenDelegated"] == "submit_once"
    assert all(method == "GET" for method, *_ in site.calls)
    prepare()
    site.replies.append((202, {"receipt": receipt("pending", opId=name)}))
    site.replies.append((200, {"receipt": receipt("completed", opId=name, verification={**proof, "private": PRIVATE})}))
    done = site.run(0, *cmd, "--submit", "--purpose", "保留原样本，已核对预览库",
                    "--expect-plan", plan["approval"]["planId"], "--wait", "60")
    assert done["verification"] == proof
    assert site.calls[-1] == ("GET", BASE + "/requests/req-1", {})
    expected_followup = {"close": "原失败记录", "reads": "实际读表", "examples": "业务接口", "retire": "禁止重放"}
    assert expected_followup[action] in done["message"]
    posts = [payload for method, _, payload in site.calls if method == "POST"]
    assert len(posts) == 1 and posts[0]["opId"] == name
    assert posts[0]["args"] == plan["proposed"]
    assert all(posts[0]["args"][k] == v for k, v in extra.items())


def test_preview_submission_rechecks_site_plan_and_project_access(site, monkeypatch):
    cmd = ("db", "preview-data", "reads", "--branch", "b", "--table", "dbo.Prize")
    def prepare(requestable=True):
        upgrade_site(site, tables={"dbo.Activity": ["Id"], "dbo.Prize": ["Id"]}, capabilities=False)
        actual = site.replies[-1][1]
        fields = ["projectId", "branchId", "resourceId", "database", "profileId", "commitSha", "readTables"]
        site.replies.append((200, {"ok": True, "ops": [{**DB, "id": "database.sqlserver-reads",
                             "requestable": requestable, "requiredArgs": fields}]}))
        return actual
    prepare(False)
    assert site.run(0, *cmd)["approval"] == {"state": "preview_only", "whenDelegated": "check_project_access"}
    prepare()
    plan_id = site.run(0, *cmd)["approval"]["planId"]
    submit = (*cmd, "--submit", "--purpose", "仅补指定表的查询权", "--expect-plan", plan_id)
    prepare(False)
    assert site.run(2, *submit)["code"] == "database_project_key_required"
    for field, value in [("commitSha", "b" * 40), ("history", ["20261224065338_Changed"]),
                         ("tables", {"dbo.Activity": ["Id"], "dbo.Prize": ["Id", "Name"]})]:
        prepare()[field] = value
        site.replies.pop()  # A changed plan stops before capability lookup.
        assert site.run(2, *submit)["code"] == "sqlserver_plan_changed"
    prepare()
    site.replies.pop()
    # Route the same fixture through a different origin without leaving the loopback server.
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("CDS_HOST", cdscli._cds_base().replace("127.0.0.1", "localhost"))
    assert site.run(2, *submit)["code"] == "sqlserver_plan_changed"
    assert all(method == "GET" for method, *_ in site.calls)


def test_preview_maintenance_rejects_missing_time_evidence(site):
    cmd = ("db", "preview-data")
    upgrade_site(site, phase="verify", capabilities=False)
    site.replies[-1][1]["upgrade"] = {"expires": 0, "backupId": "e"*32, "commitSha": "c"*40}
    site.run(2, *cmd, "close", "--branch", "b", "--failed-run", "dr_" + "d"*24, "--submit")
    upgrade_site(site, capabilities=False)
    site.replies[-1][1]["example"] = {"status": "verify", "startedAt": -1, "commitSha": "c"*40}
    site.run(2, *cmd, "retire", "--branch", "b", "--submit")
    assert all(method == "GET" for method, *_ in site.calls)


def test_preview_examples_cannot_succeed_without_revocation_proof(site):
    site.replies.append((200, {"receipt": receipt("completed", opId="database.sqlserver-examples",
                            verification={"kind": "sqlserver_examples", "rows": 33, "revoked": False})}))
    assert site.run(3, "db", "status", "req-1")["status"] == "unknown"


def test_no_empty_migration_or_repeat_after_uncertain_result(site):
    upgrade_site(site, capabilities=False)
    done = site.run(0, "db", "preview-data", "reads", "--branch", "b", "--table", "dbo.Activity", "--submit")
    assert done["approval"] == {"state": "not_required"}
    upgrade_site(site, phase="verify", capabilities=False)
    result = site.run(2, "db", "preview-data", "examples", "--branch", "b", "--table", "dbo.Activity", "--expected-rows", "33", "--submit")
    assert result["code"] == "sqlserver_upgrade_active"
    assert all(method == "GET" for method, *_ in site.calls)


def test_upgrade_schema_error_and_backup_are_sanitized(site):
    upgrade_site(site, phase="verify", capabilities=False)
    site.replies[-1][1]["upgrade"] = {"expires": 12345, "commitSha": "a"*40, "backupId": "b"*32, "extra": PRIVATE}
    result = site.run(0, "db", "upgrade-plan", "--branch", "b")
    assert result["upgrade"] == {"expires": 12345, "commitSha": "a"*40, "backupId": "b"*32}


def test_upgrade_binding_problem_is_actionable(site):
    upgrade_site(site, capabilities=False)
    site.replies[-1] = (409, {"code": "sqlserver_upgrade_binding", "error": PRIVATE})
    result = site.run(2, "db", "upgrade-plan", "--branch", "b")
    assert result["code"] == "sqlserver_upgrade_binding"


@pytest.mark.parametrize("submit", [False, True])
def test_upgrade_uses_committed_baselines_and_submits_only_when_requested(site, monkeypatch, submit):
    upgrade_site(site)
    names = ["20261224065337_Initial", "20261228085654_Expand"]
    def git(cmd, **kw):
        if "rev-parse" in cmd:
            return str(site.file.parent)
        assert cmd[-1].startswith("a" * 40 + ":")
        if "ls-tree" in cmd:
            return "\n".join(n + ext for n in names for ext in (".cs", ".Designer.cs"))
        assert cmd[-1].endswith(":Baseline.json")
        return json.dumps({"Schema": "dbo", "Tables": [
            {"Name": t, "Columns": [{"Name": "Id"}]} for t in ("Activity", "Prize")]})
    monkeypatch.setattr(cdscli.subprocess, "check_output", git)
    if submit:
        site.replies.append((200, {"receipt": receipt("completed", opId="database.sqlserver-upgrade",
                                                       verification={"kind": "sqlserver_upgrade", "prepared": True})}))
    result = site.run(0, "db", "upgrade-plan", "--branch", "b", "--migrations", "Migrations", "--baseline", "Baseline.json",
                      "--read-table", "dbo.Prize", *(["--submit"] if submit else []))
    posts = [body for method, _, body in site.calls if method == "POST"]
    if not submit:
        assert result["pending"] == names[1:] and not posts
        assert result["targetColumns"] == 2
        return
    assert result["status"] == "completed" and "尚未迁移" in result["message"]
    assert len(posts) == 1 and posts[0]["opId"] == "database.sqlserver-upgrade"
    assert posts[0]["args"]["readTables"] == ["dbo.Activity", "dbo.Prize"]
    assert posts[0]["args"]["history"] == names


@pytest.mark.parametrize("phase,history,code", [("upgraded", ["Initial", "Next"], None),
                                                ("initialized", ["Other"], "sqlserver_upgrade_drift"),
                                                ("verify", ["Initial"], "sqlserver_upgrade_active")])
def test_upgrade_repeat_or_conflict_never_submits(site, monkeypatch, phase, history, code):
    upgrade_site(site, phase=phase, history=history, capabilities=False)
    monkeypatch.setattr(cdscli, "_upgrade_baseline", lambda *_: (["Initial", "Next"], {"dbo.Activity": ["Id"]}))
    result = site.run(2 if code else 0, "db", "upgrade-plan", "--branch", "b", "--migrations", "M",
                      "--baseline", "B", "--submit")
    assert result["code"] == code if code else result["pending"] == []
    assert all(method == "GET" for method, *_ in site.calls)


def test_preview_plan_discovers_from_current_branch_without_files_or_approval(site, monkeypatch):
    monkeypatch.setattr(cdscli.subprocess, "check_output", lambda *a, **kw: "feature/test\n")
    preview_site(site)
    result = site.run(0, "db", "preview-plan")
    assert result["status"] == "draft" and result["requestable"] is True
    assert result["args"] == {"projectId": "p", "branchId": "b", "profileId": "api", "database": "trial",
                              "resourceId": "infra:sql", "configResourceId": "infra:config", "redisResourceId": "infra:redis"}
    assert set(result["unresolved"]) == {"mode", "login", "ownerProperty", "readTables"}
    assert [path for _, path, _ in site.calls] == [
        "/api/branches?project=p", "/api/branches/b/effective-config", "/api/infra?project=p",
        "/api/branches/old/effective-config", BASE + "/capabilities"]
    assert all(method == "GET" for method, *_ in site.calls)


@pytest.mark.parametrize("peer", [{"APOLLO:MetaServer": "http://config:8080"},
                                  {"CDS_SQL_RESOURCE": "infra:sql", "DatabaseMigration__TargetDatabase": "TRIAL"}])
def test_preview_plan_reports_idle_peer_without_requesting_more_access(site, peer):
    preview_site(site, peer=peer, available=False)
    result = site.run(2, "db", "preview-plan", "--branch", "b")
    assert result["code"] == "sqlserver_preview_shared" and "old" in result["message"]
    assert all(method == "GET" and not path.startswith(BASE) for method, path, _ in site.calls)


def test_preview_plan_human_shows_impact_without_a_permission_prompt_or_form(site):
    preview_site(site, available=False)
    summary = site.run(0, "--human", "db", "preview-plan", "--branch", "b")
    assert "trial" in summary and "未提交申请" in summary
    assert not any(key in summary for key in ("requestable", "readTables", "configResourceId", "授权", "同意"))
    assert all(method == "GET" for method, *_ in site.calls)


def test_preview_plan_does_not_guess_redis_or_request_access(site):
    preview_site(site, available=False, second_redis=True)
    result = site.run(0, "db", "preview-plan", "--branch", "b")
    assert result["requestable"] is False and "redisResourceId" in result["unresolved"]
    assert "redisResourceId" not in result["args"]
    assert all(method == "GET" for method, *_ in site.calls)


def test_preview_plan_rejects_mismatched_scope_and_incomplete_inspection(site):
    preview_site(site)
    assert site.run(2, "db", "preview-plan", "--project", "other", "--branch", "b")["code"] == "project_mismatch"
    assert not site.calls
    site.replies[3][1]["projectId"] = "other"
    assert site.run(2, "db", "preview-plan", "--branch", "b")["code"] == "project_mismatch"
    assert all(method == "GET" for method, *_ in site.calls)


@pytest.mark.parametrize("status,code", [(403, "check_access"), (503, "check_unavailable")])
def test_preview_plan_read_failure_is_not_a_pending_request(site, status, code):
    preview_site(site)
    site.replies[3] = status, {"message": PRIVATE}
    result = site.run(2, "db", "preview-plan", "--branch", "b")
    assert result["code"] == code and "未提交申请" in result["message"]
    assert all(method == "GET" for method, *_ in site.calls)


def test_preview_plan_never_picks_the_first_profile_or_a_conflicting_apollo_alias(site):
    preview_site(site)
    profiles = site.replies[1][1]["profiles"]
    profiles.append({**profiles[0], "profileId": "worker"})
    assert "多个服务" in site.run(2, "db", "preview-plan", "--branch", "b")["message"]
    assert len(site.calls) == 2
    site.replies.clear()
    preview_site(site)
    site.replies[1][1]["profiles"][0]["envProvenance"].append({"key": "apollo:MetaServer", "value": "http://other"})
    assert "Apollo" in site.run(2, "db", "preview-plan", "--branch", "b", "--profile", "api")["message"]
    assert all(method == "GET" for method, *_ in site.calls)


def test_sqlserver_preview_requires_preparation_proof(site):
    op = "database.sqlserver-preview"
    proof = {"kind": "sqlserver_preview", "prepared": True}
    site.replies.extend([
        (200, {"receipt": receipt("completed", opId=op, verification={**proof, "secret": PRIVATE})}),
        (200, {"receipt": receipt("completed", opId=op)}),
        (200, {"receipt": receipt("not_accepted", "sqlserver_preview_shared", opId=op)}),
        (200, {"receipt": receipt("not_accepted", "sqlserver_preview_local_only", opId=op)}),
    ])
    status = site.run(0, "db", "wait", "req-1", "--timeout", "3")
    assert status["verification"] == proof and "按批准的提交部署" in status["message"]
    assert site.run(3, "operator", "status", "req-1")["status"] == "unknown"
    assert site.run(1, "db", "status", "req-1")["code"] == "sqlserver_preview_shared"
    assert "主控本机" in site.run(1, "db", "status", "req-1")["message"]


def test_shell_stderr_requires_verification_without_replay(site):
    proof = dict(kind="process_exit", exitCode=0, stderrPresent=True)
    warning = receipt("completed", opId="shell.run", verification={**proof, "stderr": PRIVATE})
    legacy = receipt("completed", opId="shell.run", result={"details": {"exitCode": 0, "stderr": PRIVATE}})
    old = receipt("completed", opId="shell.run", verification=dict(kind="process_exit", exitCode=0))
    for payload in [{"request": legacy}, {"request": legacy, "receipt": old}, {"receipt": warning}]:
        site.replies.append((200, payload))
        data = site.run(0, "operator", "wait", "req-1")
        assert data["verification"] == proof
        assert data["nextAction"] == "verify_result" and "标准错误" in data["message"]
        assert data["status"] == data["code"] == "completed" and not data["retryable"]
    site.replies.append((200, {"ok": True, "receipts": [warning, {**old, "id": "req-2"}]}))
    a, b = site.run(0, "operator", "mine")["receipts"]
    assert a["nextAction"] == "verify_result" and a["verification"] == proof
    assert b["nextAction"] == "done" and "stderrPresent" not in b["verification"]
    assert [r[0] for r in site.calls] == ["GET"] * 4


def test_shell_missing_or_bad_evidence_does_not_confirm_execution(site):
    valid = dict(kind="process_exit", exitCode=0)
    for extra in [{}, {"verification": {**valid, "stderrPresent": PRIVATE}},
                  {"verification": {**valid, "stderrPresent": 1}}, {"verification": None}]:
        site.replies.append((200, {"receipt": receipt("completed", opId="shell.run", **extra)}))
        data = site.run(3, "operator", "status", "req-1")
        assert data["nextAction"] == "verify_result" and data["status"] == "unknown"
        assert not data["retryable"] and "verification" not in data
    assert [r[0] for r in site.calls] == ["GET"] * 4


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


@pytest.fixture()
def pauses(monkeypatch):
    delays = []
    monkeypatch.setattr(cdscli, "time", SimpleNamespace(monotonic=lambda: sum(delays), sleep=delays.append))
    monkeypatch.setattr(cdscli.secrets, "randbelow", lambda _: 0)
    return delays


def test_interrupted_wait_keeps_exact_id_without_replay(site, pauses):
    site.replies.extend([(200, CATALOG), (202, {"receipt": receipt("pending")}), (0, {}),
                         (502, PRIVATE), (503, {"error": PRIVATE})])
    data = site.run(3, "operator", "request", "host.stats", "--args-file", str(site.file), "--wait", "5")
    assert data["id"] == "req-1" and data["status"] == "unknown" and data["nextAction"] == "verify_result"
    assert data["lastKnownStatus"] == "pending" and data["opId"] == "host.stats"
    assert data["timedOut"] and not data["retryable"] and data["code"] == "response_unknown"
    assert data["interruptedReads"] == 3 and data["lastReadError"] == "http_503"
    assert "operator wait req-1" in data["message"]
    assert pauses == [1, 2, 2]
    assert [c[0] for c in site.calls[:2]] == ["GET", "POST"]
    assert site.calls[2:] == [("GET", BASE + "/requests/req-1", {})] * 3


def test_request_wait_recovers_across_control_restart_and_resets_backoff(site, pauses):
    site.replies.extend([(200, CATALOG), (202, {"receipt": receipt("pending")}),
                         (502, PRIVATE), (503, {}), (0, {}), (504, {}), (502, {}),
                         (200, {"receipt": receipt("approved")}), (0, {}),
                         (200, {"receipt": receipt("completed")})])
    data = site.run(0, "operator", "request", "host.stats", "--args-file", str(site.file), "--wait", "60")
    assert data["status"] == "completed" and data["interruptedReads"] == 6
    assert data["lastReadError"] == "connection" and not data["retryable"]
    assert pauses == [1, 2, 4, 5, 5, 2, 1]
    assert [c[0] for c in site.calls[:2]] == ["GET", "POST"]
    assert site.calls[2:] == [("GET", BASE + "/requests/req-1", {})] * 8


def test_db_wait_handles_gateway_restart_and_terminal_failure(site, pauses):
    site.replies.extend([(200, {"receipt": receipt("approved", opId="database.sql")}), (0, {}), (502, PRIVATE),
                         (200, {"receipt": receipt("failed", "execution_failed", opId="database.sql")})])
    data = site.run(1, "db", "wait", "req-1")
    assert data["status"] == "failed" and data["interruptedReads"] == 2 and not data["retryable"]
    assert pauses == [2, 1, 2]
    assert site.calls == [("GET", BASE + "/requests/req-1", {})] * 4


def test_db_wait_unknown_is_resumable_only_on_original_id(site, pauses):
    site.replies.extend([(503, {}), (200, {"receipt": receipt("completed", opId="database.sql")})])
    data = site.run(3, "db", "wait", "req-1", "--timeout", "1")
    assert data["status"] == "unknown" and "lastKnownStatus" not in data and data["timedOut"]
    assert "db wait req-1" in data["message"] and not data["retryable"]
    assert site.run(0, "db", "wait", data["id"])["status"] == "completed"
    assert pauses == [1]
    assert site.calls == [("GET", BASE + "/requests/req-1", {})] * 2


@pytest.mark.parametrize("response,exit_code,code", [
    ((401, {}), 2, "unauthorized"), ((403, {}), 2, "forbidden"),
    ((401, {}, ("Content-Length", "200")), 2, "unauthorized"),
    ((200, {"__error__": True, "status": 503}), 3, "response_unknown"),
    ((404, {}), 2, "request_not_found"), ((429, {}), 2, "operator_queue_full"),
    ((302, {}), 3, "response_unknown"), ((500, {}), 3, "response_unknown"),
    ((200, {"receipt": receipt("rejected")}), 1, "rejected"),
    ((200, {"receipt": receipt("unknown", "execution_unknown")}), 3, "execution_unknown"),
    ((200, {"receipt": receipt("completed", id="req-2")}), 3, "invalid_receipt"),
    ((503, {"receipt": receipt("unknown", "execution_unknown")}), 3, "execution_unknown"),
])
def test_wait_stops_on_auth_business_response_or_invalid_identity(site, pauses, response, exit_code, code):
    site.replies.extend([(502, {}), response, (200, {"receipt": receipt("completed")})])
    data = site.run(exit_code, "operator", "wait", "req-1")
    assert data["code"] == code and data["id"] == "req-1"
    assert pauses == [1]
    assert site.calls == [("GET", BASE + "/requests/req-1", {})] * 2


def test_status_and_write_are_always_single_attempt(site, pauses):
    site.replies.extend([(502, {}), (200, CATALOG), (503, {})])
    assert site.run(3, "operator", "status", "req-1")["code"] == "response_unknown"
    data = site.run(3, "operator", "request", "host.stats", "--args-file", str(site.file), "--wait", "60")
    assert data["code"] == "response_unknown" and "operator mine" in data["message"] and not data["retryable"]
    assert [c[0] for c in site.calls] == ["GET", "GET", "POST"] and not pauses


EMPTY_GATEWAY = (400, b"", ("Server", "envoy"))


@pytest.mark.parametrize("command,op", [("db", "database.mongo"), ("operator", "host.stats")])
def test_empty_gateway_wait_keeps_reading_same_receipt(site, pauses, command, op):
    site.replies.extend([(200, {"receipt": receipt("approved", opId=op)}),
                         (*EMPTY_GATEWAY, ("Retry-After", "4")),
                         (200, {"receipt": receipt("completed", opId=op)})])
    data = site.run(0, command, "wait", "req-1")
    assert data["id"] == "req-1" and data["opId"] == op and data["status"] == "completed"
    assert data["interruptedReads"] == 1 and data["lastReadError"] == "gateway_empty_400"
    assert pauses == [2, 4]
    assert site.calls == [("GET", BASE + "/requests/req-1", {})] * 3


def test_empty_gateway_timeout_preserves_unknown_and_original_deadline(site, pauses):
    site.replies.extend([(200, CATALOG), (202, {"receipt": receipt("pending")}),
                         EMPTY_GATEWAY, EMPTY_GATEWAY, (*EMPTY_GATEWAY, ("Retry-After", "60"))])
    data = site.run(3, "operator", "request", "host.stats", "--args-file", str(site.file), "--wait", "5")
    assert data["id"] == "req-1" and data["timedOut"] and data["lastKnownStatus"] == "pending"
    assert data["status"] == "unknown" and not data["retryable"] and data["nextAction"] == "verify_result"
    assert data["interruptedReads"] == 3 and pauses == [1, 2, 2]
    assert [c[0] for c in site.calls] == ["GET", "POST", "GET", "GET", "GET"]


def test_empty_gateway_status_and_write_do_not_retry_or_claim_rejection(site, pauses):
    site.replies.extend([EMPTY_GATEWAY, (200, CATALOG), EMPTY_GATEWAY])
    query = site.run(3, "db", "status", "req-1")
    assert query["id"] == "req-1" and query["nextAction"] == "verify_result"
    submit = site.run(3, "operator", "request", "host.stats", "--args-file", str(site.file), "--wait", "60")
    assert submit["status"] == "unknown" and not submit["retryable"] and "operator mine" in submit["message"]
    assert [c[0] for c in site.calls] == ["GET", "GET", "POST"] and not pauses


@pytest.mark.parametrize("response", [
    (400, b""), (400, b"", ("Server", "other")),
    (*EMPTY_GATEWAY, ("X-CDS-Request-ID", "receipt")), (*EMPTY_GATEWAY, ("Content-Type", "application/json")),
    (400, {}, ("Server", "envoy")), (400, "", ("Server", "envoy")), (400, PRIVATE, ("Server", "envoy")),
])
def test_empty_gateway_does_not_swallow_application_400(site, pauses, response):
    site.replies.append(response)
    data = site.run(2, "operator", "wait", "req-1")
    assert data["code"] == "invalid_request" and data["nextAction"] == "fix_request"
    assert len(site.calls) == 1 and not pauses


def test_gateway_delay_honored_within_original_wait_budget(site, pauses):
    site.replies.extend([(503, {}, ("Retry-After", "4")), (502, {}, ("retry-after", "120"))])
    data = site.run(3, "operator", "wait", "req-1", "--timeout", "6")
    assert data["timedOut"] and data["interruptedReads"] == 2
    assert pauses == [4, 2]
    assert site.calls == [("GET", BASE + "/requests/req-1", {})] * 2


def test_wait_stops_on_credential_error_but_recovers_connection_refused(site, pauses, monkeypatch):
    errors = [ConnectionRefusedError(PRIVATE), PermissionError(PRIVATE)]

    def open_request(*_, **__):
        raise cdscli.urllib.error.URLError(errors.pop(0))

    monkeypatch.setattr(cdscli.urllib.request.OpenerDirector, "open", open_request)
    data = site.run(3, "operator", "wait", "req-1")
    assert not errors and pauses == [1]
    assert data["id"] == "req-1" and not data["retryable"] and "timedOut" not in data


def test_only_allowlisted_operator_evidence_round_trips(site):
    missing = dict(kind="host_samples", observed=4, missing=["memory", "docker"], checked=True)
    exited = dict(kind="process_exit", exitCode=7)
    for op, code, proof in (("host.stats", "host_stats_incomplete", missing),
                            ("shell.run", "shell_exit_nonzero", exited)):
        site.replies.append((200, {"receipt": receipt("failed", code, opId=op,
                                                      verification={**proof, "stderr": PRIVATE})}))
        data = site.run(1, "operator", "wait", "req-1", "--timeout", "3")
        assert data["verification"] == proof and data["code"] == code
        assert data["nextAction"] == "verify_result" and not data["retryable"]
    recorded = dict(kind="host_samples", observed=6, missing=[], checked=False)
    site.replies.append((200, {"receipt": receipt("completed", verification=recorded)}))
    assert site.run(0, "operator", "status", "req-1")["verification"] == recorded


@pytest.mark.parametrize("op,proof", [
    ("host.stats", dict(kind="host_samples", observed=5, missing=["memory"], checked=True)),
    ("host.stats", dict(kind="host_samples", observed=5, missing=[PRIVATE], checked=True)),
    ("host.stats", dict(kind="host_samples", observed=6, missing=[], checked="false")),
    ("shell.run", dict(kind="process_exit", exitCode=False)),
    ("shell.run", dict(kind="process_exit", exitCode=1)),
])
def test_success_with_conflicting_evidence_never_completes(site, op, proof):
    site.replies.append((200, {"receipt": receipt("completed", opId=op, verification=proof)}))
    data = site.run(3, "operator", "status", "req-1")
    assert data["status"] == "unknown" and data["nextAction"] == "verify_result" and "verification" not in data


def test_release_restore_requires_verified_counts_without_private_content(site):
    op = "release.restore-logs"
    proof = dict(kind="release_log_window", runs=2, restored=960, checked=True)
    site.replies.append((200, {"receipt": receipt("completed", opId=op, verification={**proof, "logs": PRIVATE})}))
    assert site.run(0, "operator", "wait", "req-1", "--timeout", "3")["verification"] == proof
    for extra in [{}, {"verification": {**proof, "restored": 1000}},
                  {"verification": {**proof, "checked": False}}, {"verification": {**proof, "runs": True}}]:
        site.replies.append((200, {"receipt": receipt("completed", opId=op, **extra)}))
        result = site.run(3, "operator", "status", "req-1")
        assert result["status"] == "unknown" and result["nextAction"] == "verify_result"


def test_operator_restore_expired_source(site):
    site.replies.append((200, {"receipt": receipt("expired", "release_log_source_expired",
                                                 opId="release.restore-logs", retryable=True)}))
    result = site.run(1, "operator", "status", "req-1")
    assert result["code"] == "release_log_source_expired" and "主控重启" in result["message"]
    assert result["nextAction"] == "request_again" and result["retryable"] is True
