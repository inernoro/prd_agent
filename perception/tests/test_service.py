import http.client
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from perception import sources
from perception.sources import CATALOG, CDS, MAP, clock, collect

PROJECTS = (CDS, MAP)


class Collectors(unittest.TestCase):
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
        sources.get_json(url, None, 2, budget=budget)
        size = 1024 - budget["remaining"]
        self.assertGreater(size, 1)
        budget["remaining"] = size * 2 - 1
        sources.get_json(url, None, 2, budget=budget)
        with self.assertRaises(OverflowError):
            sources.get_json(url, None, 2, budget=budget)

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
