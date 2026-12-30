"""Exercise initial-key task selection, safe retry and receipt validation."""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import cdscli  # noqa: E402


@pytest.fixture
def cli(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(cdscli, "_USER_CREDENTIALS_PATH", str(tmp_path / "private" / "user.json"))
    monkeypatch.setenv("CDS_HOST", "https://cds.test")
    monkeypatch.setenv("AI_ACCESS_KEY", "fixture-initial-key")
    monkeypatch.delenv("CDS_PROJECT_KEY", raising=False)
    monkeypatch.delenv("CDS_PROJECT_ID", raising=False)

    def run(*argv):
        with pytest.raises(SystemExit):
            cdscli.main(list(argv))
        logs = capsys.readouterr()
        for sensitive in ("fixture-initial-key", "internal-only", "x-poll-token"):
            assert sensitive not in (logs.out + logs.err).lower()
        return json.loads(logs.out)

    return run


READ = ("db", "table-read", "preview", "infra:demo", "--database", "app", "--table", "dbo.Activity",
        "--purpose", "核对列表数据", "--approval-wait", "0")
SUBMIT = "/api/projects/p/task-access-requests"
SAMPLE = "/api/branches/preview/resources/infra%3Ademo/data/sqlserver-sample"
IDENTITY = "/api/credentials/self-check"
ACTIVE = (200, {"kind": "static", "status": "active"}, {})
TARGET = dict(kind="table-read", branchId="preview", resourceId="infra:demo", database="app", table="dbo.Activity", minutes=15)
REQUEST = "abc012345678"


def test_sampling_resumes_lost_request_and_reuses_the_exact_target_until_finished(cli, monkeypatch, tmp_path):
    state = "pending"
    tokens, reads = [], []
    pending = dict(projectId="p", requestId=REQUEST, expiresAt="2099-01-02T00:00:00Z")

    def api(method, path, body=None, extra_headers=None, **options):
        nonlocal state
        assert options["follow_redirects"] is False
        if path == IDENTITY:
            return ACTIVE
        if path == "/api/branches/preview":
            return 200, {"branch": {"id": "preview", "projectId": "p"}}, {}
        token = extra_headers["X-Poll-Token"]
        assert len(token) == 43
        if path == SUBMIT:
            assert body == {"purpose": "核对列表数据", "target": TARGET}
            tokens.append(token)
            if len(tokens) == 1:
                return 0, None, {}
            return 200, pending, {}
        assert token == tokens[0]
        if path == SUBMIT + "/" + REQUEST + "/finish":
            assert method == "POST"
            state = "cancelled"
        if path.startswith(SUBMIT + "/"):
            return 200, {**pending, "target": TARGET, "status": state}, {}
        assert path == SAMPLE and extra_headers["X-CDS-Task-Request"] == REQUEST
        assert set(body) == {"database", "table", "limit"}
        reads.append(body["limit"])
        return 200, {**TARGET, "projectId": "p", "masked": True,
                     "rows": [["42"]], "columns": ["Id"], "discard": "internal-only"}, {}

    monkeypatch.setattr(cdscli, "_request", api)
    assert cli(*READ)["reason"] == "task_request_unconfirmed"
    assert cli(*READ)["reason"] == "task_approval_pending"
    assert cli(*READ, "--new-task")["taskId"] == REQUEST
    assert cli("task", "status", REQUEST)["data"]["status"] == "pending"
    assert not reads
    state = "approved"
    assert cli(*READ)["data"]["rows"] == [["42"]]
    assert cli(*READ, "--limit", "25")["data"]["taskId"] == REQUEST
    assert not cli("task", "finish", REQUEST, "--project", "unrelated")["ok"]
    assert cli("task", "finish", REQUEST)["data"]["status"] == "cancelled"
    assert cli(*READ)["reason"] == "cancelled"
    assert reads == [10, 25]
    assert len(tokens) == 2 and tokens[0] == tokens[1]
    assert not (tmp_path / ".cds/credentials.json").exists()
    saved = list((tmp_path / "private/tasks").rglob("*.json"))
    assert saved and all((p.stat().st_mode & 0o077) == 0 for p in saved)


@pytest.mark.parametrize("failure", ["unsupported", "denied", "other-table", "unmasked", "too-many", "other-branch"])
def test_fail_closed_without_wider_requests_or_returning_unconfirmed_rows(cli, monkeypatch, failure):
    calls = []

    def api(method, path, body=None, **kwargs):
        calls.append(path)
        if path == IDENTITY:
            return ACTIVE
        if path == SUBMIT:
            if failure == "unsupported":
                return 404, {"message": "internal-only"}, {}
            if failure == "denied":
                return 403, {"error": "preview_table_unavailable"}, {}
            return 201, {"projectId": "p", "requestId": REQUEST}, {}
        if path == SUBMIT + "/" + REQUEST:
            target = {**TARGET, "table": "dbo.Other"} if failure == "other-table" else TARGET
            return 200, dict(projectId="p", target=target, status="approved", requestId=REQUEST, expiresAt="2099-01-02"), {}
        assert path == SAMPLE
        return 200, {**TARGET, "masked": failure != "unmasked", "columns": ["Id"], "projectId": "p",
                     "branchId": "other" if failure == "other-branch" else "preview",
                     "rows": [["internal-only"]] * (11 if failure == "too-many" else 1)}, {}

    monkeypatch.setattr(cdscli, "_request", api)
    assert cli(*READ, "--project", "p")["ok"] is False
    assert calls.count(SUBMIT) == 1
    assert calls.count(SAMPLE) == int(failure in ("other-branch", "unmasked", "too-many"))


@pytest.mark.parametrize("kind,status", [("project", "active"), ("static", "revoked"), ("unrecognized", "expired")])
def test_only_a_valid_initial_identity_may_request_scoped_access(cli, monkeypatch, kind, status):
    def api(method, path, **kwargs):
        assert (method, path) == ("GET", IDENTITY)
        return 200, {"kind": kind, "status": status}, {}

    monkeypatch.setattr(cdscli, "_request", api)
    assert not cli(*READ)["ok"]


def test_unauthorized_design_read_only_explains_the_missing_project_scope(cli, monkeypatch):
    def api(method, path, **kwargs):
        assert (method, path) == ("GET", "/api/projects/p/design/intake")
        return 403, {"error": "design_project_credential_required", "message": "internal-only"}, {}

    monkeypatch.setattr(cdscli, "_request", api)
    result = cli("design", "intake", "--project", "p")
    assert result["readFailure"] == "access_denied"
    assert result["reason"] == "design_project_credential_required"
    assert "--design-access implementation" in result["error"]


@pytest.mark.parametrize("case", ["ordinary-denial", "assign", "no-version", "project-key"])
def test_feedback_never_reinterprets_unrelated_failures_or_requests_more_than_a_plain_reply(cli, monkeypatch, case):
    def api(method, path, body, **kwargs):
        assert (method, path) == ("POST", "/api/projects/p/design/feedback")
        error = "unrelated" if case == "ordinary-denial" else "design_project_credential_required"
        return 403, {"error": error}, {}

    monkeypatch.setattr(cdscli, "_request", api)
    if case == "project-key":
        monkeypatch.setenv("CDS_PROJECT_KEY", "fixture-project")
    common = ("--project", "p", "--body", "核实版本")
    if case == "assign":
        result = cli("design", "feedback-create", "DSN-1", "--handler-id", "member", "--title", "核实",
                     "--category", "gap", "--version", "1", *common)
    else:
        version = () if case == "no-version" else ("--version", "1")
        result = cli("design", "feedback-reply", "DSN-1", "--feedback-id", "FDB-1", *version, *common)
    assert not result["ok"]
