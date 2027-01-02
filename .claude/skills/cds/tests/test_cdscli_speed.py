"""cdscli speed commands stay read-only and report impact, timing, display, and cycle."""
import json
from test_cdscli_instances import cli, workspace, run  # noqa: F401


def test_speed_overview_uses_project_route_and_summarizes(workspace, monkeypatch):
    calls = []
    payload = {
        "recording": True,
        "standards": {"page": 2500, "login": 1500, "read": 500, "write": 1000, "doc": 800, "heavy": 10000},
        "systems": [{"id": "demo", "projectId": "demo", "name": "Demo", "curve": [], "visits": 1200, "few": 1}],
        "items": [
            {"projectId": "demo", "key": "GET /api/orders", "kind": "read", "std": 500, "state": "slow",
             "now": {"n": 20, "p50": 900, "p75": 1400, "p95": 2100}, "visits30d": 1000, "causeTag": "持续偏慢",
             "pending": {"branch": "feat/fast", "seen": 3, "at": 1700000000000}},
            {"projectId": "demo", "key": "GET /api/health-ok", "kind": "read", "std": 500, "state": "ok",
             "now": {"n": 20, "p50": 40, "p75": 80, "p95": 120}, "visits30d": 200},
        ],
        "few": 1,
        "visits": 1200,
    }
    monkeypatch.setattr(cli, "_request", lambda m, p, **kw: (calls.append((m, p)) or (200, payload, {})))
    code, out = run("speed", "overview", "--project", "demo")
    assert code == 0
    data = json.loads(out)["data"]
    assert calls == [("GET", "/api/projects/demo/speed/overview")]
    assert data["passRate"] == 50
    assert data["gap"] == 45
    assert data["slow"] == 1
    assert data["pendingVerifications"][0]["seen"] == 3
    assert data["topSlow"][0]["key"] == "GET /api/orders"


def test_speed_report_passes_site_kind_and_format(workspace, monkeypatch):
    calls = []
    monkeypatch.setattr(cli, "_request", lambda m, p, **kw: (calls.append((m, p)) or (200, {"summary": {"slow": 1}, "cases": []}, {})))
    code, out = run("speed", "report", "--project", "demo", "--site", "llmgw", "--kind", "read", "--format", "json")
    assert code == 0
    assert calls == [("GET", "/api/projects/demo/speed/report?site=llmgw&kind=read&format=json")]


def test_speed_verify_reports_pending_improved_and_four_part_guidance(workspace, monkeypatch):
    pending_detail = {
        "item": {"projectId": "demo", "key": "GET /api/orders", "kind": "read", "std": 500, "state": "slow",
                 "now": {"n": 20, "p50": 900, "p75": 1400, "p95": 2000}},
        "branches": [{"branch": "feat/fast", "n": 3, "p75": 180, "fresh": 3}],
        "findings": [],
    }
    monkeypatch.setattr(cli, "_request", lambda m, p, **kw: (200, pending_detail, {}))
    code, out = run("speed", "verify", "GET /api/orders", "--project", "demo", "--branch", "feat/fast")
    assert code == 0
    data = json.loads(out)["data"]
    assert data["verdict"] == "pending"
    assert set(data["reportToUser"].keys()) == {"affectedMetrics", "whenVisible", "howDisplayed", "statsCycle"}

    improved_detail = {
        **pending_detail,
        "branches": [{"branch": "feat/fast", "n": 8, "p75": 180}],
    }
    monkeypatch.setattr(cli, "_request", lambda m, p, **kw: (200, improved_detail, {}))
    code2, out2 = run("speed", "verify", "GET /api/orders", "--project", "demo", "--branch", "feat/fast")
    assert code2 == 0
    assert json.loads(out2)["data"]["verdict"] == "improved"
