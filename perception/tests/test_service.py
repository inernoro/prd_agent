import http.client
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from perception import ledger, literary_audit, sources
from perception.sources import CATALOG, CDS, MAP, clock, collect

PROJECTS = (CDS, MAP)


class Collectors(unittest.TestCase):
    def test_receipt_distinguishes_missing_capacity_from_malformed_fields(self):
        for scheduler, state in (({}, "missing"), ({"memoryCapacity": None}, "null"),
                                 ({"memoryCapacity": {"scope": "private", "usedMB": "private"}}, "present")):
            facts = {"operation": "admission"}
            literary_audit.source_snapshot(facts, {"scheduler": scheduler})
            shape = facts["fields"]
            self.assertEqual(shape["scheduler.memoryCapacity"]["state"], state)
            if state == "present":
                self.assertEqual(shape["scheduler.memoryCapacity.scope"]["state"], "invalid")
                self.assertEqual(shape["scheduler.memoryCapacity.usedMB"]["state"], "type")
                self.assertEqual(shape["scheduler.memoryCapacity.limitMB"]["state"], "missing")
            self.assertNotIn("private", repr(facts))
        meta = {}
        literary_audit.response_headers(meta, {"Content-Type": "application/health+json; charset=UTF-8"})
        self.assertEqual(meta["contentType"], "application/health+json")

    def test_unusable_inputs_remain_typed(self):
        with patch.dict(os.environ, {"CDS_HOST": "https://example.invalid", "PERCEPTION_CDS_KEY": "dummy"}, clear=True):
            for error, expected in [(http.client.IncompleteRead(b"private"), "transport"),
                                    (TimeoutError(), "timeout"), (OverflowError(), "too-large"),
                                    (ValueError("private"), "invalid")]:
                with patch.object(sources, "get_json", side_effect=error):
                    r = collect("overview", PROJECTS)
                    self.assertEqual(r["outcome"], expected)
                    self.assertNotIn("private", repr(r))
            with patch.object(sources, "get_json", return_value={"targets": None}):
                self.assertEqual(collect("overview", PROJECTS)["outcome"], "contract")
            self.assertEqual(collect("map", PROJECTS)["outcome"], "not-configured")

    def test_no_plaintext_external_or_arbitrary_routes(self):
        for url in ["http://example.invalid", "https://user:pass@example.invalid", "file:///etc/",
                    "https://example.invalid/path", "https://example.invalid/?key=secret"]:
            with self.assertRaises(ValueError):
                sources.origin(url)
        self.assertEqual(sources.origin("http://127.0.0.1:8181/"), "http://127.0.0.1:8181")

    def test_scope_and_data_minimization(self):
        base = dict(id="t1", projectId=CDS, environment="production", status="up",
                    overviewIncluded=True, intervalSeconds=60,
                    lastSample=dict(t=clock(), up=True, err="private", measurement={"actual": "NaN"}))
        ignore = [{"projectId": MAP}, {"overviewIncluded": False}, {"environment": "staging"},
                  {"excluded": True}, {"enabled": False}, {"status": "paused"}]
        r = sources.overview(dict(generatedAt=clock(), targets=[base]+[dict(base, **i) for i in ignore]), (CDS,))
        self.assertEqual(len(r["rows"]), 1)
        self.assertIsNone(r["rows"][0]["value"])
        self.assertNotIn("private", repr(r))
        with self.assertRaises(ValueError):
            sources.overview(dict(generatedAt=clock(), targets=[base, base]), (CDS,))

    def test_no_unearned_archive_attribution(self):
        b = dict(projectId=MAP, lastDeployDispatchStatus="failed", lastDeployDispatchSource="webhook",
                 githubCommitSha="1", lastDeployDispatchCommitSha="1", lastDeployDispatchAt=1000,
                 lastDeployDispatchError="HTTP 507 private", archive=dict(archivedAt=2000))
        rows = [b, dict(b, archive=None), dict(b, githubCommitSha="2"), dict(b, lastDeployAt=2000)]
        self.assertEqual(sources.dispatch(dict(branches=rows), PROJECTS, 4000),
                         dict(active=1, archived=1, archived507=1, lastActiveAt=1000))
        for archive in [{}, dict(archivedAt=900), dict(archivedAt=5000)]:
            self.assertEqual(sources.dispatch(dict(branches=[dict(b, archive=archive)]), PROJECTS, 4000),
                             dict(active=0, archived=0, archived507=0, ambiguous=True))


class Worker(unittest.TestCase):
    """Separate OS process and two real loopback HTTP servers, with no inherited credentials."""

    def test_queue_and_details_share_one_read_budget(self):
        url = self.env["CDS_HOST"] + "/inspection-checks"
        budget = {"remaining": 1024}
        ledger.open_db(self.path, PROJECTS).close()
        with literary_audit.source_batch(self.path, PROJECTS, "inspections", clock()) as batch:
            sources.get_json(url, None, 2, budget=budget)
            size = 1024 - budget["remaining"]
            self.assertGreater(size, 1)
            budget["remaining"] = size * 2 - 1
            sources.get_json(url, None, 2, budget=budget)
            with self.assertRaises(OverflowError):
                sources.get_json(url, None, 2, budget=budget)
            batch.finish("too-large")
        calls = json.loads(self.cli("source-audit").stdout)
        self.assertEqual([x["sequence"] for x in calls], [3, 2, 1])
        self.assertEqual(len({x["batch"] for x in calls}), 1)
        self.assertEqual(calls[0]["evidence"]["failure"], "too-large")
        self.assertTrue(calls[0]["evidence"]["truncated"])

    def setUp(self):
        self.requests = []
        self.mode = "cut"
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name)
        self.cmd = [sys.executable, "-m", "perception", "--state-dir", self.tmp.name, "--json", "--timeout", "1"]
        self.env = {"CDS_HOST": self.server("cds"), "MAP_PROD_HOST": self.server("map"),
                    "PERCEPTION_CDS_KEY": "private-key", "PYTHONIOENCODING": "utf-8"}

    def server(self, label):
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                owner.requests.append((label, self.path, self.headers.get("X-AI-Access-Key")))
                if label == "map":
                    ok = owner.mode in ("short", "slow")
                    payload = {"checks": {"selector": [{"componentId": CATALOG, "observedValue": 0 if ok else 3,
                        "time": clock(), "status": "pass" if ok else "fail", "output": "private text"}]}}
                elif "inspection-checks" in self.path:
                    payload = {"projectId": MAP, "inspections": []}
                elif owner.mode in ("denied", "business", "shape", "wrong", "valid", "bad-json"):
                    error = dict(code="PERMISSION_DENIED", message="private article", token="private token")
                    payload = {
                        "denied": dict(success=False, error=error, requestId="private id"),
                        "business": dict(success=False, targets=[], generatedAt=clock(), error=error),
                        "shape": dict(targets=None, generatedAt="   ", reason="private mail"),
                        "wrong": dict(generatedAt="private time"),
                        "valid": dict(targets=[], generatedAt=clock(), privateBody="private draft"),
                    }.get(owner.mode)
                    self.send_response(403 if owner.mode == "denied" else 200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("X-Request-Id", "private header")
                    self.send_header("Set-Cookie", "private session")
                    self.end_headers()
                    self.wfile.write(json.dumps(payload).encode() if payload else b"private non-json")
                    return
                elif owner.mode == "redirect":
                    self.send_response(302)
                    self.send_header("Location", owner.env["MAP_PROD_HOST"] + "/forbidden")
                    self.end_headers()
                    return
                else:
                    self.send_response(200)
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    self.wfile.write(b"F\r\npartial")
                    self.close_connection = True
                    return
                self.send_response(200)
                body = json.dumps(payload).encode()
                if label == "map" and owner.mode == "short":
                    self.send_header("Content-Length", str(len(body)+19))
                self.end_headers()
                if label == "map" and owner.mode == "slow":
                    try:
                        for offset in range(0, len(body), 14):
                            self.wfile.write(body[offset:offset+14])
                            threading.Event().wait(.34)
                    except OSError:
                        pass
                else:
                    self.wfile.write(body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": .03}, daemon=True)
        thread.start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return "http://127.0.0.1:" + str(srv.server_port)

    def cli(self, *commands, expected=0):
        r = subprocess.run(self.cmd + list(commands), env=self.env, text=True,
                           capture_output=True, timeout=10, check=False)
        self.assertEqual(r.returncode, expected, r.stderr)
        self.assertNotIn("private", r.stdout + r.stderr)
        return r

    def test_source_response_is_private_and_durable_before_the_converter_runs(self):
        ledger.open_db(self.path, PROJECTS).close()
        original = sources.overview
        seen = []

        def verify(doc, projects):
            with sqlite3.connect(self.path / "state.sqlite3") as db:
                stage, evidence = db.execute("SELECT stage,evidence FROM source_attempts ORDER BY id DESC").fetchone()
            self.assertEqual(stage, "response")
            self.assertNotIn("private", evidence)
            seen.append(json.loads(evidence)["fields"]["targets"]["state"])
            return original(doc, projects)

        with patch.dict(os.environ, self.env, clear=True), patch.object(sources, "overview", verify):
            for mode, expected in (("denied", "http-403"), ("shape", "contract"), ("wrong", "contract"),
                                   ("bad-json", "invalid"), ("business", "contract"), ("valid", "ok")):
                self.mode = mode
                result = collect("overview", PROJECTS, state_dir=self.path)
                self.assertEqual(result["outcome"], expected)
        self.assertEqual(seen, ["null", "missing", "present"])
        attempts = json.loads(self.cli("source-audit", "--source", "overview").stdout)[::-1]
        self.assertEqual(len(attempts), 6)
        denied, shape, wrong, broken, business, valid = [a["evidence"] for a in attempts]
        self.assertEqual((denied["http"], denied["errorCode"], denied["upstreamReason"]),
                         (403, "PERMISSION_DENIED", "权限不足"))
        self.assertEqual(len(denied["requestIdSha256"]), 64)
        self.assertEqual(len(denied["headerIdSha256"]), 64)
        self.assertEqual(denied["contentType"], "application/json")
        self.assertEqual(shape["fields"]["generatedAt"]["state"], "blank")
        self.assertEqual(wrong["fields"]["generatedAt"]["state"], "invalid")
        self.assertEqual((broken["http"], broken["failure"]), (200, "json"))
        self.assertEqual((business["http"], business["success"], business["failure"]), (200, False, "business"))
        self.assertEqual(valid["fields"]["targets"]["length"], 0)
        self.assertEqual([a["outcome"] for a in attempts], ["http-403", "contract", "contract", "invalid", "contract", "ok"])
        self.assertEqual(json.loads(self.cli("source-audit", "--attempt", str(attempts[1]["attemptId"])).stdout),
                         [attempts[1]])
        self.assertEqual(len(self.requests), 6)
        self.assertNotIn(b"private", (self.path / "state.sqlite3").read_bytes())

    def test_missing_audit_storage_is_visible_and_prevents_network_work(self):
        with patch.dict(os.environ, self.env, clear=True):
            report = collect("overview", PROJECTS, state_dir=self.path)
        self.assertEqual((report["outcome"], report["data"]), ("audit", None))
        self.assertEqual(self.requests, [])

    def test_failed_response_receipt_discards_the_sample_before_classification(self):
        db = ledger.open_db(self.path, PROJECTS)
        with db:
            db.execute("""CREATE TRIGGER break_response BEFORE UPDATE OF stage ON source_attempts
                          WHEN NEW.stage='response' BEGIN SELECT RAISE(FAIL,'blocked'); END""")
        db.close()
        self.mode = "valid"
        with patch.dict(os.environ, self.env, clear=True), patch.object(sources, "overview") as convert:
            report = collect("overview", PROJECTS, state_dir=self.path)
        self.assertEqual((report["outcome"], report["data"]), ("audit", None))
        convert.assert_not_called()
        (row,) = json.loads(self.cli("source-audit", "--source", "overview").stdout)
        self.assertEqual((row["stage"], row["evidence"]["http"], row["outcome"]), ("headers", 200, None))
        self.assertIsNone(row["finished"])
        self.assertEqual(len(self.requests), 1)

    def test_unreachable_and_interrupted_sources_are_distinct(self):
        ledger.open_db(self.path, PROJECTS).close()
        with patch.dict(os.environ, self.env, clear=True):
            self.assertEqual(collect("overview", PROJECTS, state_dir=self.path)["outcome"], "transport")
            with patch.object(sources.request.OpenerDirector, "open", side_effect=TimeoutError("private")):
                self.assertEqual(collect("overview", PROJECTS, state_dir=self.path)["outcome"], "timeout")
        first, second = json.loads(self.cli("source-audit").stdout)
        self.assertFalse(first["evidence"]["receivedResponse"])
        self.assertNotIn("http", first["evidence"])
        self.assertEqual(second["evidence"]["http"], 200)
        self.assertEqual(second["evidence"]["failure"], "incomplete")

    def test_restart_with_cds_disconnect_and_no_key_forwarding(self):
        first = json.loads(self.cli("check", expected=2).stdout)
        self.assertEqual(first["sources"]["overview"]["outcome"], "transport")
        case = next(c for c in first["cases"] if c["state"] == "failed")
        self.cli("take", case["id"], "--owner", "night", "--work", "business")
        self.mode = "redirect"
        again = json.loads(self.cli("check", expected=2).stdout)
        self.assertEqual(again["sources"]["overview"]["outcome"], "http-302")
        self.assertEqual([c["id"] for c in again["cases"] if c["taken"]], [case["id"]])
        self.assertFalse(any(path == "/forbidden" or host == "map" and key for host, path, key in self.requests))
        self.assertTrue(all(key == "private-key" for host, _, key in self.requests if host == "cds"))
        self.assertNotIn(b"private", (self.path / "state.sqlite3").read_bytes())

    def test_short_complete_json_is_not_a_recovery(self):
        first = json.loads(self.cli("check", expected=2).stdout)
        case = next(c for c in first["cases"] if c["state"] == "failed")
        self.mode = "short"
        for _ in range(2):
            r = json.loads(self.cli("check", expected=2).stdout)
            self.assertEqual(r["sources"]["map"]["outcome"], "transport")
            self.assertIn(case["id"], [c["id"] for c in r["cases"] if c["state"] == "gap"])

    def test_drip_feed_does_not_extend_the_deadline(self):
        self.mode = "slow"
        start = time.monotonic()
        data = json.loads(self.cli("check", expected=2).stdout)
        self.assertEqual(data["sources"]["map"]["outcome"], "timeout")
        self.assertLess(time.monotonic()-start, 2.75)

    def test_watch_survives_cut_and_refuses_duplicate(self):
        self.assertFalse(json.loads(self.cli("heartbeat", expected=2).stdout)["alive"])
        self.assertFalse(list(self.path.iterdir()))
        child = subprocess.Popen(self.cmd + ["watch"], env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            deadline = time.monotonic() + 8
            view = self.path / "view/perception.json"
            states = set()
            while child.poll() is None and time.monotonic() < deadline:
                if view.is_file():
                    states = {c["state"] for c in json.loads(view.read_bytes())["cases"]}
                    if {"failed", "gap"} <= states:
                        break
                threading.Event().wait(.04)
            self.assertTrue({"failed", "gap"} <= states)
            self.assertIn("已有感知进程", self.cli("watch", expected=2).stderr)
            before = list(self.requests)
            self.assertTrue(json.loads(self.cli("heartbeat").stdout)["alive"])
            self.assertEqual(self.requests, before)
            snapshot = view.read_bytes()
            stale = dict(json.loads(snapshot), expiresAt=clock()-1, generatedAt=clock()-60000)
            view.write_text(json.dumps(stale))
            self.assertFalse(json.loads(self.cli("heartbeat", expected=2).stdout)["alive"])
            view.write_bytes(snapshot)
        finally:
            child.send_signal(signal.SIGTERM)
            out, err = child.communicate(timeout=8)
        self.assertEqual(child.returncode, 0, err)
        self.assertNotIn(b"private", out + err)
        self.assertFalse(json.loads(self.cli("heartbeat", expected=2).stdout)["alive"])
