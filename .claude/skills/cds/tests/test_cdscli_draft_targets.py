"""Keep the draft named by the user stable across a second application's lifetime."""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cli"))
import cdscli  # noqa: E402


FIRST = "001122334455"
SECOND = "00112233abcd"
BASE = "/api/projects/demo/draft-access-requests"
BOARDS = "/api/projects/demo/design/boards"


@pytest.fixture
def drafts(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(cdscli, "_USER_CREDENTIALS_PATH", str(tmp_path / "private" / "user.json"))
    monkeypatch.setenv("CDS_HOST", "https://cds.test")
    monkeypatch.setenv("AI_ACCESS_KEY", "fixture-initial-key")
    monkeypatch.delenv("CDS_PROJECT_KEY", raising=False)
    monkeypatch.delenv("CDS_PROJECT_ID", raising=False)
    states = {FIRST: "approved", SECOND: "pending"}
    boards = {FIRST: "BRD-1234", SECOND: "BRD-5678"}
    tokens, actions = {}, []

    def api(method, path, body=None, extra_headers=None, **options):
        assert options["follow_redirects"] is False
        if path == BOARDS and not extra_headers:
            return 403, {"error": "design_project_credential_required"}, {}
        token = extra_headers["X-Poll-Token"]
        if path == BASE:
            req = {"手机审批": FIRST, "活动页面": SECOND}[body["title"]]
            assert extra_headers["X-CDS-Device-Label"]
            assert "deviceLabel" not in body
            assert method == "POST" and req not in tokens
            tokens[req] = token
        elif path.startswith(BASE + "/"):
            req = path[len(BASE) + 1:].split("/")[0]
            assert tokens[req] == token
            if method == "POST":
                assert path == f"{BASE}/{req}/finish"
                actions.append(req)
                states[req] = "cancelled"
        else:
            req = extra_headers["X-CDS-Draft-Request"]
            assert tokens[req] == token and states[req] == "approved"
            assert path in (BOARDS, BOARDS + "/" + boards[req])
            return 200, {"projectId": "demo", "board": {"id": boards[req], "revision": 1}}, {}
        result = {"requestId": req, "projectId": "demo", "status": states[req]}
        if states[req] == "approved":
            result["boardId"] = boards[req]
        return 200, result, {}

    monkeypatch.setattr(cdscli, "_request", api)

    def cli(*args):
        with pytest.raises(SystemExit):
            cdscli.main(["design", "draft", *args, "--project", "demo"])
        logs = capsys.readouterr()
        for value in ("fixture-initial-key", *tokens.values()):
            assert value not in logs.out + logs.err
        return json.loads(logs.out)

    return cli, states, actions


def create(cli, title, *extra):
    return cli("create", "--title", title, "--empty", "--approval-wait", "0", *extra)


@pytest.mark.parametrize("second", ["pending", "approved"])
def test_finishing_one_request_never_switches_to_the_other_draft(drafts, second):
    cli, states, actions = drafts
    states[SECOND] = second
    a = create(cli, "手机审批")
    b = create(cli, "活动页面")
    stop = cli("finish", "active")
    assert not actions
    assert stop["reason"] == "draft_target_ambiguous"
    assert cli("sheet-create", "active", "--title", "不应提交的纸张")["reason"] == "draft_target_ambiguous"
    assert {(r["taskId"], r["title"]) for r in stop["drafts"]} == {(FIRST, "手机审批"), (SECOND, "活动页面")}
    assert a["data"]["taskId"] == FIRST
    assert (b["data"] if b["ok"] else b)["taskId"] == SECOND
    closed = cli("finish", SECOND)["data"]
    assert (closed["taskId"], closed["title"], closed["status"]) == (SECOND, "活动页面", "cancelled")
    assert actions == [SECOND] and states[FIRST] == "approved"
    assert cli("show", "BRD-1234")["data"]["board"]["id"] == "BRD-1234"
    assert cli("finish", "BRD-1234")["data"]["taskId"] == FIRST


def test_pending_without_a_board_can_be_withdrawn_using_its_own_id(drafts, tmp_path, monkeypatch):
    cli, _, actions = drafts
    waiting = create(cli, "活动页面")
    assert waiting["reason"] == "draft_approval_pending"
    assert not cli("finish", "active")["ok"]
    assert not cli("finish", FIRST)["ok"]
    other = tmp_path / "other"
    other.mkdir()
    with monkeypatch.context() as elsewhere:
        elsewhere.chdir(other)
        assert not cli("finish", SECOND)["ok"]
    with monkeypatch.context() as other_source:
        other_source.setenv("AI_ACCESS_KEY", "different")
        assert not cli("finish", SECOND)["ok"]
    assert not actions
    assert cli("finish", SECOND)["data"]["status"] == "cancelled"
    assert actions == [SECOND]


def test_single_active_remains_compatible_and_does_not_reopen_an_ended_request(drafts):
    cli, _, actions = drafts
    assert create(cli, "手机审批")["ok"]
    assert cli("finish", "active")["data"]["boardId"] == "BRD-1234"
    assert create(cli, "手机审批")["reason"] == "cancelled"
    assert actions == [FIRST]


def test_changed_purpose_does_not_supersede_the_pending_application(drafts):
    cli, states, actions = drafts
    assert create(cli, "活动页面", "--purpose", "查看详情")["taskId"] == SECOND
    changed = create(cli, "活动页面", "--purpose", "增加活动入口")
    assert changed["reason"] == "draft_purpose_changed" and changed["taskId"] == SECOND
    assert not actions and states[SECOND] == "pending"
