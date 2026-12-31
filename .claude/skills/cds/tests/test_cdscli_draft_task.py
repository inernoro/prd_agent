"""Behavioral checks for scope selection, interruption and idempotent draft delivery."""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import cdscli  # noqa: E402


@pytest.fixture
def run(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(cdscli, "_USER_CREDENTIALS_PATH", str(tmp_path / "private" / "user.json"))
    monkeypatch.setattr(cdscli, "_origin_repository", lambda: "git@github.com:company/demo.git")
    monkeypatch.setenv("CDS_HOST", "https://cds.test")
    monkeypatch.setenv("AI_ACCESS_KEY", "fixture-source")
    monkeypatch.delenv("CDS_PROJECT_KEY", raising=False)
    monkeypatch.delenv("CDS_PROJECT_ID", raising=False)

    def cli(*args):
        with pytest.raises(SystemExit):
            cdscli.main(["design", "draft", *args])
        logs = capsys.readouterr()
        assert "fixture-source" not in logs.out + logs.err
        return json.loads(logs.out)

    return cli


CREATE = ("create", "--title", "手机审批", "--topic", "Mobile-Approval", "--empty", "--approval-wait", "0")
BOARDS = "/api/projects/demo/design/boards"
REQUESTS = "/api/projects/demo/draft-access-requests"
DENIED = (403, {"error": "design_project_credential_required"}, {})


def test_ambiguous_repository_asks_only_for_target_project(run, monkeypatch):
    def api(method, path, **kwargs):
        assert (method, path) == ("GET", "/api/projects")
        projects = [{"id": i, "name": i.upper(), "githubRepoFullName": "company/demo"} for i in ("app", "cds")]
        return 200, {"projects": projects}, {}

    monkeypatch.setattr(cdscli, "_request", api)
    result = run(*CREATE)
    assert result["reason"] == "draft_project_required"
    assert [item["name"] for item in result["projects"]] == ["APP", "CDS"]


def test_retry_lost_submit_and_write_reuses_same_receipts(run, monkeypatch):
    tokens, writes = [], []
    board = {"id": "BRD-1234", "revision": 8}
    request_id = "abcde1234567"

    def api(method, path, body=None, extra_headers=None, **kwargs):
        assert kwargs["follow_redirects"] is False
        if path == "/api/projects":
            return 200, {"projects": [{"id": "demo", "githubRepoFullName": "company/demo"}]}, {}
        if path == REQUESTS:
            tokens.append(extra_headers["X-Poll-Token"])
            if len(tokens) == 1:
                return 0, {}, {}
            return 200, {"requestId": request_id, "projectId": "demo"}, {}
        if path == REQUESTS + "/" + request_id:
            return 200, {"requestId": request_id, "projectId": "demo", "status": "approved", "boardId": board["id"]}, {}
        if path == BOARDS:
            if not extra_headers:
                return DENIED
            writes.append(body["requestId"])
            if len(writes) == 1:
                return 0, {}, {}
        else:
            assert (method, path) == ("GET", BOARDS + "/BRD-1234")
        assert extra_headers["X-Poll-Token"] == tokens[0]
        return 200, {"projectId": "demo", "board": board}, {}

    monkeypatch.setattr(cdscli, "_request", api)
    assert run(*CREATE)["reason"] == "draft_request_unconfirmed"
    assert run(*CREATE)["reason"] == "draft_write_unconfirmed"
    result = run(*CREATE)
    assert result["data"]["verified"] and result["data"]["draftUrl"].endswith("project=demo&board=BRD-1234")
    assert len(tokens) == len(writes) == 2
    assert len(set(tokens)) == len(set(writes)) == 1
    assert tokens[0] not in json.dumps(result)


@pytest.mark.parametrize("scenario", ["list", "revoked", "old_server", "project_key", "existing"])
def test_no_extra_permissions_for_reads_unrelated_errors_and_valid_grants(scenario, run, monkeypatch):
    calls = []
    if scenario == "project_key":
        monkeypatch.setenv("CDS_PROJECT_KEY", "cdsp_fixture")

    def api(method, path, *args, **kwargs):
        calls.append((method, path))
        if path == REQUESTS:
            assert scenario == "old_server"
            return 404, {}, {}
        assert path == BOARDS
        if scenario == "revoked":
            return 403, {"error": "project-access-revoked"}, {}
        if scenario == "existing":
            return 201, {"projectId": "demo", "board": {"id": "BRD-4321"}}, {}
        return DENIED

    monkeypatch.setattr(cdscli, "_request", api)
    result = run(*(("list",) if scenario == "list" else CREATE), "--project", "demo")
    assert result["ok"] == (scenario == "existing")
    assert len(calls) == (2 if scenario == "old_server" else 1)


def test_empty_parent_git_placeholder_does_not_bind_sibling_workspaces(tmp_path, monkeypatch):
    (tmp_path / ".git").mkdir()
    work = tmp_path / "workspace"
    work.mkdir()
    monkeypatch.chdir(work)
    assert cdscli._workspace_root() == str(work)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(cdscli, "_USER_CREDENTIALS_PATH", str(tmp_path / "private" / "user.json"))
    assert cdscli._approval_directory() == tmp_path / "private"


def test_terminal_task_needs_an_explicit_new_task(run, monkeypatch):
    submitted = []
    # Path.rename refuses to overwrite an existing destination on Windows.
    rename = Path.rename

    def windows_rename(source, destination):
        if Path(destination).exists():
            raise FileExistsError()
        return rename(source, destination)

    monkeypatch.setattr(Path, "rename", windows_rename)

    def api(method, path, body=None, extra_headers=None, **kwargs):
        if path == BOARDS:
            return DENIED
        if path == REQUESTS:
            submitted.append(extra_headers["X-Poll-Token"])
            return 201, {"requestId": str(len(submitted)).zfill(12), "projectId": "demo"}, {}
        assert path.startswith(REQUESTS + "/")
        return 200, {"requestId": path.rsplit("/", 1)[-1], "projectId": "demo",
                     "status": ("rejected", "expired", "pending")[len(submitted) - 1]}, {}

    monkeypatch.setattr(cdscli, "_request", api)
    assert run(*CREATE, "--project", "demo")["reason"] == "rejected"
    assert run(*CREATE, "--project", "demo")["reason"] == "rejected"
    assert len(submitted) == 1
    assert run(*CREATE, "--project", "demo", "--new-task")["reason"] == "expired"
    assert run(*CREATE, "--project", "demo")["reason"] == "expired"
    with monkeypatch.context() as blocked:
        def deny_replace(source, destination):
            raise PermissionError()

        blocked.setattr(Path, "replace", deny_replace)
        assert run(*CREATE, "--project", "demo", "--new-task")["reason"] == "task_archive_failed"
    assert run(*CREATE, "--project", "demo")["reason"] == "expired"
    assert len(submitted) == 2
    for _ in range(2):
        assert run(*CREATE, "--project", "demo", "--new-task")["reason"] == "draft_approval_pending"
    assert len(set(submitted)) == len(submitted) == 3


def test_edit_receipt_only_survives_until_verified(run, monkeypatch, tmp_path):
    task_id = "0123456789ab"
    board = {"id": "BRD-1234", "revision": 1}
    target = tmp_path / "demo.html"
    target.write_text("<main>A</main>")
    edits = []
    seen = set()

    def api(method, path, body=None, extra_headers=None, **kwargs):
        if path == REQUESTS:
            return 201, {"requestId": task_id, "projectId": "demo"}, {}
        if path == REQUESTS + "/" + task_id:
            return 200, {"requestId": task_id, "projectId": "demo", "status": "approved", "boardId": board["id"]}, {}
        if path == BOARDS and not extra_headers:
            return DENIED
        if path.endswith("/frames"):
            request_id = body["requestId"]
            edits.append(request_id)
            if request_id not in seen:
                board["revision"] += 1
                seen.add(request_id)
            if len(edits) == 1:
                return 0, {}, {}
        return 200, {"projectId": "demo", "board": board}, {}

    monkeypatch.setattr(cdscli, "_request", api)
    assert run(*CREATE, "--project", "demo")["data"]["verified"]
    command = ("put-frame", board["id"], "--project", "demo", "--code", "preview", "--file", str(target))
    assert run(*command)["reason"] == "draft_write_unconfirmed"
    assert run(*command)["data"]["verified"]
    assert run(*command)["data"]["verified"]
    assert edits[0] == edits[1] != edits[2]
    assert board["revision"] == 3
    assert not list((tmp_path / "private").rglob("*.pending"))
