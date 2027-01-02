"""Fixtures only. Model two clones, two projects, one account and a separate device."""
import io
import json
import os
import subprocess
import sys
from contextlib import contextmanager, redirect_stdout
from pathlib import Path
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import cdscli as cli


HOST = "https://cds.example"
REPO = "git@github.com:org/repo-a.git"
ACCOUNT = "human:first"
PROJECT = "proj-a"


@pytest.fixture()
def device(tmp_path, monkeypatch):
    for field in ("AI_ACCESS_KEY", "CDS_HOST", "CDS_PROJECT_KEY", "CDS_PROJECT_ID"):
        monkeypatch.delenv(field, raising=False)
    monkeypatch.setenv("CDSCLI_NO_AUTO_UPDATE", "1")
    monkeypatch.setattr(cli, "_USER_CREDENTIALS_PATH", str(tmp_path / "personal" / "device.json"))
    monkeypatch.setattr(cli, "_EXPLICIT_CREDENTIAL_ENV", {})
    def clone(folder, repo=REPO):
        path = tmp_path / folder
        subprocess.run(["git", "init", "-q", str(path)], check=True)
        subprocess.run(["git", "remote", "add", "origin", repo], check=True, cwd=path)
        monkeypatch.chdir(path)
        return path
    clone("working")
    return clone


def save(project=PROJECT, account=ACCOUNT, repo=REPO, host=HOST):
    cli.save_user_credential(host, "cdsu_fixture_" + project, device=dict(
        principalId=account, projectId=project, projectSlug=project,
        repository=cli._repository_identity(repo), projectKey="cdsp_fixture_" + project,
        deviceLabel="笔记本 · abc123"))


def run(*args):
    buf = io.StringIO()
    with redirect_stdout(buf):
        try:
            cli.main(list(args))
            code = 0
        except SystemExit as result:
            code = result.code
    output = buf.getvalue()
    assert all(marker not in output for marker in ("cdsu_fixture_", "cdsp_fixture_", "fixture-ticket"))
    return code, json.loads(output)


def mock_site(monkeypatch, failure=""):
    calls = []
    def request(method, path, **kw):
        calls.append((method, path))
        assert not kw.get("follow_redirects", True)
        if path == "/api/identity/whoami":
            assert kw["extra_headers"]["X-AI-Access-Key"] == "cdsu_fixture_proj-a"
            if failure == "offline":
                return 0, {}, {}
            return 200, dict(principal=dict(id="human:second" if failure == "account" else ACCOUNT,
                status="disabled" if failure == "disabled" else "active"), credentialId="uc_first",
                grants=[] if failure == "removed" else [{"projectId": PROJECT}]), {}
        assert kw["extra_headers"]["X-AI-Access-Key"] == "cdsp_fixture_proj-a"
        if path.endswith("/access-status?include=device"):
            return 200, dict(projectId=PROJECT, principalId=ACCOUNT,
                sourceCredentialId="uc_other" if failure == "replaced" else "uc_first",
                state="credential-unusable" if failure == "revoked" else "ready"), {}
        assert path == "/api/projects/proj-a"
        if failure == "concurrent":
            cli._save_local_credentials(host=HOST, project_id="different", project_key="cdsp_fixture_different")
        return 200, dict(id=PROJECT, gitRepoUrl="https://github.com/org/other" if failure == "moved" else REPO), {}
    monkeypatch.setattr(cli, "_request", request)
    return calls


@pytest.mark.parametrize("mode", ["--recover", "--project"])
def test_second_clone_uses_original_device_after_visiting_another_project(device, monkeypatch, mode):
    save()
    save("proj-b", repo="https://github.com/org/b")
    clone = device("second", "https://github.com/ORG/REPO-A.git")
    calls = mock_site(monkeypatch)
    monkeypatch.setenv("AI_ACCESS_KEY", "fixture-irrelevant")
    args = [mode] if mode == "--recover" else [mode, PROJECT]
    code, result = run("connect", "--host", HOST, *args, "--agent", "Another agent")
    assert code == 0 and result["data"]["reused"]
    assert len(calls) == 3 and all(method == "GET" for method, _ in calls)
    path = clone / ".cds" / "credentials.json"
    assert json.loads(path.read_text())["projectKey"] == "cdsp_fixture_proj-a"
    assert path.stat().st_mode & 0o777 == 0o600
    assert Path(cli._USER_CREDENTIALS_PATH).stat().st_mode & 0o777 == 0o600
    code, result = run("auth", "devices", "--host", HOST)
    assert code == 0 and len(result["data"]["devices"]) == 2
    assert [r["currentRepository"] for r in result["data"]["devices"]] == [True, False]
    assert len(calls) == 3


@pytest.mark.parametrize("failure", ["account", "offline", "revoked", "replaced", "disabled", "removed", "moved", "concurrent"])
def test_changed_binding_never_creates_a_new_grant_or_overwrites(device, monkeypatch, failure):
    save()
    calls = mock_site(monkeypatch, failure)
    code, _ = run("connect", "--host", HOST, "--recover")
    assert code == 2 and calls and all(method == "GET" for method, _ in calls)
    current = cli._read_local_credentials_file()
    assert (current.get("projectId") == "different" if failure == "concurrent" else not current)


def test_switching_site_or_person_does_not_select_another_account(device, monkeypatch):
    save()
    assert cli._saved_device("http://cds.example", REPO) == {}
    assert cli._saved_device("https://cds.example:444", REPO) == {}
    assert not cli._load_user_credential("http://cds.example")
    save("proj-b", account="human:second", repo="https://github.com/org/b")
    calls = mock_site(monkeypatch)
    code, _ = run("connect", "--host", HOST, "--recover")
    assert code == 2 and not calls
    save("proj-alt")
    code, _ = run("connect", "--host", HOST, "--recover")
    assert code == 2 and not calls


def test_credentials_do_not_move_with_the_repository_to_a_new_device(device, monkeypatch, tmp_path):
    save()
    device("other")
    monkeypatch.setattr(cli, "_USER_CREDENTIALS_PATH", str(tmp_path / "second-device" / "store.json"))
    assert cli._saved_device(HOST, REPO) == {}
    calls = []
    def request(method, path, **kw):
        calls.append((method, path))
        if path == "/api/identity-connections":
            payload = kw["body"]
            assert payload["deviceLabel"].startswith("云端开发 · ")
            assert "loopback" not in payload and payload["selfService"]
            return 201, {"requestId": "ic_new", "pollToken": "fixture-ticket"}, {}
        if path == "/api/identity-connections/ic_new":
            return 200, dict(status="approved", projectId=PROJECT, principalId=ACCOUNT,
                authorizationKey="cdsp_fixture_new", userCredential="cdsu_fixture_new", deviceLabel="云端开发"), {}
        if path.endswith("/ack"):
            return 200, {"delivered": True}, {}
        assert path == "/api/projects/proj-a"
        return 200, {"id": PROJECT, "gitRepoUrl": REPO}, {}
    monkeypatch.setattr(cli, "_request", request)
    code, result = run("connect", "--host", HOST, "--recover", "--device-code", "--device-name", "云端开发")
    assert code == 0 and result["data"]["identityRecovered"]
    assert cli._saved_device(HOST, REPO)["projectKey"] == "cdsp_fixture_new"
    assert all("access-requests" not in path for _, path in calls)


@pytest.mark.parametrize("args", [("--recover",), ("--project", PROJECT)])
def test_existing_initial_key_does_not_require_a_new_approval(device, monkeypatch, args):
    save()
    cli._save_local_credentials(host=HOST, bootstrap_key="fixture-initial")
    calls = mock_site(monkeypatch)
    code, result = run("connect", "--host", HOST, *args)
    assert code == 0 and result["data"]["reused"]
    assert cli._read_local_credentials_file()["projectId"] == PROJECT
    assert len(calls) == 3 and all(method == "GET" for method, _ in calls)


def test_verifies_connection_even_when_existing_checkout_still_has_a_key(device, monkeypatch):
    save()
    cli._save_local_credentials(host=HOST, project_id=PROJECT, project_key="cdsp_fixture_proj-a")
    calls = mock_site(monkeypatch, "moved")
    assert run("connect", "--host", HOST, "--recover")[0] == 2
    assert len(calls) == 3 and all(method == "GET" for method, _ in calls)


def test_heal_reuses_valid_device_without_issuing_another_key(device, monkeypatch):
    save()
    monkeypatch.setenv("CDS_HOST", HOST)
    calls = mock_site(monkeypatch)
    code, result = run("identity", "heal", "--project", PROJECT)
    assert code == 0 and result["data"]["reused"]
    assert len(calls) == 3 and all(method == "GET" for method, _ in calls)


def test_location_only_calls_device_confirmation_instead_of_anonymous_access(device, monkeypatch):
    path = Path(".cds/connection.json")
    cli._write_private_json(str(path), {"host": HOST, "projectId": PROJECT})
    calls = []
    def confirm(args, host, repo, project):
        calls.append((host, project))
        cli.ok({"continued": True})
    monkeypatch.setattr(cli, "_connect_original_identity", confirm)
    monkeypatch.setattr(cli, "_request", lambda *a, **kw: pytest.fail("unexpected request"))
    assert run("connect", "--host", HOST, "--recover")[0] == 0
    assert calls == [(HOST, PROJECT)] and not cli._read_local_credentials_file()


def test_corrupt_private_index_is_preserved_without_creating_another_request(device, monkeypatch):
    path = Path(cli._USER_CREDENTIALS_PATH)
    cli._write_private_json(str(path), {"hosts": {}, "devices": [{"origin": HOST}]})
    original = path.read_bytes()
    calls = mock_site(monkeypatch)
    assert run("connect", "--host", HOST, "--recover")[0] == 2
    assert not calls and path.read_bytes() == original


def test_same_project_continues_a_collaboration_request_before_reusing_existing_key(device, monkeypatch):
    save()
    cli._save_local_credentials(host=HOST, project_id=PROJECT, project_key="cdsp_fixture_proj-a")
    original = Path(".cds/credentials.json").read_bytes()
    verification = mock_site(monkeypatch)
    ordinary = cli._request
    calls = []
    ready = False
    def request(method, path, **kw):
        nonlocal ready
        calls.append((method, path))
        if path == "/api/identity-connections":
            assert kw["body"]["extendCollaboration"] is True
            assert kw["extra_headers"]["X-AI-Access-Key"] == "cdsp_fixture_proj-a"
            return 201, {"requestId": "ic_extend", "pollToken": "fixture-ticket", "extendCollaboration": True}, {}
        if path == "/api/identity-connections/ic_extend":
            assert "X-AI-Access-Key" not in kw["extra_headers"]
            if calls.count((method, path)) == 1:
                return 503, {}, {}
            ready = True
            return 200, {"status": "scope-confirmed", "projectId": PROJECT}, {}
        status, result, headers = ordinary(method, path, **kw)
        if path.endswith("/access-status?include=device"):
            result.update(deviceScope="collaboration" if ready else "preview", canConfirmCollaboration=not ready)
        return status, result, headers
    monkeypatch.setattr(cli, "_request", request)
    code, _ = run("connect", "--host", HOST, "--recover", "--collaboration", "--device-code")
    assert code == 2
    assert Path(".cds/identity-recovery.json").exists()
    code, reply = run("connect", "--recover")
    assert code == 0 and reply["data"]["deviceScope"] == "collaboration" and reply["data"]["reused"]
    assert [p for m, p in calls if m == "POST"] == ["/api/identity-connections"]
    assert calls.count(("GET", "/api/identity-connections/ic_extend")) == 2
    assert len(verification) == 6
    assert Path(".cds/credentials.json").read_bytes() == original
    assert not Path(".cds/identity-recovery.json").exists()
    assert len(cli._device_store()["devices"]) == 1


def test_reconnect_requires_personal_confirmation_of_original_account(device, monkeypatch):
    save()
    cli._save_local_credentials(host=HOST, project_id=PROJECT, project_key="cdsp_fixture_proj-a")
    calls = []
    def request(method, path, **kw):
        calls.append((method, path))
        if path == "/api/identity/whoami":
            return 401, {}, {}
        if path == "/api/identity-connections":
            assert kw["body"]["expectedAccountId"] == "first"
            assert kw["body"]["projectId"] == PROJECT and kw["body"]["selfService"] is True
            return 201, {"requestId": "ic_reconnect", "pollToken": "fixture-ticket", "accountBound": True}, {}
        if path == "/api/identity-connections/ic_reconnect":
            return 200, dict(status="approved", projectId=PROJECT, principalId=ACCOUNT,
                authorizationKey="cdsp_fixture_new", userCredential="cdsu_fixture_new", deviceLabel="工作区"), {}
        if path.endswith("/ack"):
            return 200, {"delivered": True}, {}
        assert path == "/api/projects/proj-a"
        return 200, {"id": PROJECT, "gitRepoUrl": REPO}, {}
    monkeypatch.setattr(cli, "_request", request)
    assert run("connect", "--host", HOST, "--recover")[0] == 2
    assert calls == [("GET", "/api/identity/whoami")]
    assert run("connect", "--host", HOST, "--recover", "--reconnect", "--device-code")[0] == 0
    assert cli._saved_device(HOST, REPO)["projectKey"] == "cdsp_fixture_new"
    assert len(cli._device_store()["devices"]) == 1
    assert calls.count(("POST", "/api/identity-connections")) == 1


def test_network_failure_never_causes_a_reconnection_even_if_requested(device, monkeypatch):
    save()
    calls = mock_site(monkeypatch, "offline")
    assert run("connect", "--host", HOST, "--recover", "--reconnect", "--device-code")[0] == 2
    assert calls == [("GET", "/api/identity/whoami")]


def test_unwritable_device_home_stops_before_creating_a_ticket(device, monkeypatch, tmp_path):
    blocked = tmp_path / "readonly"
    blocked.write_text("preserve")
    monkeypatch.setattr(cli, "_USER_CREDENTIALS_PATH", str(blocked / "store.json"))
    calls = mock_site(monkeypatch)
    code, result = run("connect", "--host", HOST, "--recover", "--device-code")
    assert code == 2 and result["reason"] == "device_store_unwritable"
    assert not calls and blocked.read_text() == "preserve"

def test_repository_connection_reuses_user_store_without_copying_key(device, monkeypatch):
    save()
    root = device("other-clone", "https://github.com/ORG/repo-a")
    calls = mock_site(monkeypatch)
    code, result = run("connect", "--host", HOST, "--recover", "--from-repository")
    assert code == 0 and result["data"]["projectId"] == PROJECT
    assert not (root / ".cds/credentials.json").exists()
    assert not (root / ".cds/instance-credentials.json").exists()
    assert "cdsp_" not in cli._workspace_pointer().read_text()
    assert cli._read_local_credentials_file()["projectId"] == PROJECT
    assert all(m == "GET" for m, path in calls)
    count = len(calls)
    assert run("connect", "--host", HOST, "--project", "different", "--from-repository")[0] != 0
    assert len(calls) == count
    subprocess.run(["git", "remote", "set-url", "origin", "git@github.com:another/repo-a"], check=True)
    assert run("auth", "inspect")[0] != 0


def test_bound_personal_account_disambiguates_only_its_own_checkout(device, monkeypatch):
    def save_second():
        cli.save_user_credential(HOST, "cdsu_fixture_second", device=dict(
            principalId="human:second", projectId=PROJECT, projectSlug=PROJECT,
            repository=cli._repository_identity(REPO), projectKey="cdsp_fixture_second"))

    save_second()
    save()
    calls = mock_site(monkeypatch)
    args = ("connect", "--host", HOST, "--from-repository", "--recover")
    # Multiple devices on a new checkout still require an explicit identity.
    assert run(*args)[0] == 2 and not calls
    cli._remember_device(HOST, PROJECT, ACCOUNT, REPO)
    pointer = cli._workspace_pointer().read_bytes()
    assert run("auth", "inspect", "--strict")[0] == 0
    assert run(*args)[0] == 0
    assert len(calls) == 3 and all(method == "GET" for method, _ in calls)
    calls.clear()
    assert run(*args, "--user-id", "second")[0] == 2 and not calls
    save_second()
    assert run("auth", "inspect", "--strict")[0] == 2
    assert run(*args)[0] == 2 and not calls
    assert cli._workspace_pointer().read_bytes() == pointer


def test_project_page_and_global_connect_share_the_same_device_lock(device, monkeypatch):
    save()
    mock_site(monkeypatch)
    actual_lock, connect = cli._device_lock, cli._connect_locked
    active = []

    @contextmanager
    def tracked(name):
        with actual_lock(name):
            active.append(name)
            try:
                yield
            finally:
                active.pop()

    def check_lock(args):
        assert active == ["connect:" + HOST + ":" + cli._repository_identity(REPO)]
        return connect(args)

    monkeypatch.setattr(cli, "_device_lock", tracked)
    monkeypatch.setattr(cli, "_connect_locked", check_lock)
    for flags in (("--project", PROJECT), ("--recover",)):
        assert run("connect", "--host", HOST, "--from-repository", *flags)[0] == 0
        assert not active


@pytest.mark.parametrize("interrupted", [False, True])
def test_first_personal_connection_and_pending_ticket_stay_outside_checkout(device, monkeypatch, interrupted):
    checkout = device("new-checkout")
    ticket = Path(cli._identity_ticket_path(True))
    acknowledged = False
    starts = 0
    def request(method, path, body=None, **kwargs):
        nonlocal acknowledged, starts
        if path == "/api/identity-connections":
            starts += 1
            assert body["projectId"] == PROJECT and body["requireProjectId"] is True
            return 201, {"requestId": "ic_new", "pollToken": "fixture-ticket"}, {}
        if path.endswith("/ack"):
            assert cli._workspace_pointer().is_file()
            acknowledged = True
            return (0, {}, {}) if interrupted else (200, {"delivered": True}, {})
        if path == "/api/identity-connections/ic_new":
            if acknowledged:
                return 200, {"status": "delivered"}, {}
            assert ticket.stat().st_mode & 0o777 == 0o600
            assert not (checkout / ".cds/identity-recovery.json").exists()
            return 200, dict(status="approved", projectId=PROJECT, principalId=ACCOUNT,
                             authorizationKey="cdsp_fixture_new", userCredential="cdsu_fixture_new"), {}
        assert path == "/api/projects/" + PROJECT
        return 200, dict(id=PROJECT, gitRepoUrl=REPO), {}
    monkeypatch.setattr(cli, "_request", request)
    code, result = run("connect", "--host", HOST, "--from-repository", "--project", PROJECT, "--device-code")
    assert code == 0 and result["data"]["projectId"] == PROJECT
    if interrupted:
        assert ticket.exists()
        cli.save_user_credential(HOST, "cdsu_fixture_second", update_default=False, device=dict(
            principalId="human:second", projectId=PROJECT, projectSlug=PROJECT,
            repository=cli._repository_identity(REPO), projectKey="cdsp_fixture_second"))
        code, result = run("connect", "--host", HOST, "--from-repository", "--recover")
        assert code == 0 and result["data"]["reused"]
    assert starts == 1
    assert not ticket.exists()
    assert cli._workspace_pointer().stat().st_mode & 0o777 == 0o600
    assert not (checkout / ".cds/credentials.json").exists()
    assert cli._read_local_credentials_file()["projectId"] == PROJECT


def test_repository_setup_never_uses_bootstrap_and_rejects_conflicting_host(device, monkeypatch):
    def unexpected(*args, **kwargs):
        pytest.fail("unexpected request")
    monkeypatch.setattr(cli, "_request", unexpected)
    monkeypatch.setenv("AI_ACCESS_KEY", "unused")
    assert run("setup-check", "--host", HOST, "--project", PROJECT, "--verify-repository")[0] != 0
    monkeypatch.setattr(cli, "_EXPLICIT_CREDENTIAL_ENV", {"CDS_HOST": "https://other.example"})
    assert run("connect", "--host", HOST, "--recover", "--from-repository")[0] != 0
    assert not cli._project_repository(dict(gitRepoUrl=REPO, githubRepoFullName="other/repo-a"))


def test_scheme_less_stored_address_is_not_a_local_origin():
    assert cli._project_repository({"gitRepoUrl": "github.com/Org/Repo.git"}) == "github.com/org/repo"
    assert cli._project_repository({"gitRepoUrl": "git.internal:8844/Org/Repo.git"}) == "git.internal:8844/Org/Repo"
    assert not cli._repository_target("github.com/Org/Repo.git")
    assert not cli._repository_target("folder/repo")
