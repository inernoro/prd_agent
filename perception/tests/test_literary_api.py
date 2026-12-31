from email.message import Message
from hashlib import sha256
from io import BytesIO
import json
import os
import sqlite3
from urllib.error import HTTPError
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from perception import ledger, literary_api as api
from perception.__main__ import readings
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS
from perception.tests.test_literary import task

FEED = "a" * 32
GEN = "e" * 32
SITE = "https://example.invalid"
TEMPORARY = "test-placeholder-only-in-memory"


def response(events=(), **changes):
    return dict(success=True, data=dict(dict(at=NOW, generation=GEN, feedId=FEED, floor=0, head=len(events),
                                             dropped=0, events=list(events)), **changes))


def page_fixture(doc):
    def fetch(url, token, timeout, *, facts):
        facts.update(receivedResponse=True, http=200, contentType="application/json")
        return doc
    return fetch


class Feed(LedgerFixture):
    def setUp(self):
        super().setUp()
        self.file = self.path / "reader"
        self.authorize()
        env = patch.dict(os.environ, {"PERCEPTION_LITERARY_ORIGIN": SITE, "PERCEPTION_LITERARY_FEED_ID": FEED,
                                     "PERCEPTION_LITERARY_TOKEN_FILE": str(self.file)}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.reader = api.bind(self.db, PROJECTS)

    def authorize(self, origin=SITE, feed=FEED, token=TEMPORARY):
        self.file.write_text(json.dumps(dict(origin=origin, feedId=feed, accessToken=token)))
        self.file.chmod(0o600)

    def read(self, doc, elapsed=0, once=True):
        with patch("perception.literary_api.clock", return_value=NOW+elapsed), patch(
                "perception.literary_api._fetch", side_effect=page_fixture(doc)) as fetch:
            item = self.reader.read(self.reader.cursor(), 12, once)
            self.request = fetch.call_args
            return item

    def claim(self, doc, elapsed=0):
        return self.run_at(elapsed, self.read(doc, elapsed))

    def test_normal_read_and_incremental_collection(self):
        rows = list(task(1, -1000, fail="verify"))
        a = self.claim(response(rows[:-1]))
        self.assertEqual("warn", self.only(a)["state"])
        self.assertEqual(self.reader.cursor(), (GEN, 6, 0))
        self.assertEqual(SITE + "/api/logs/literary-signals?wait=0", self.request.args[0])
        rows[-1].update(outcome="fail", reason="content_mismatch")
        b = self.claim(response(rows[-1:], head=7), 800)
        self.assertIn("after=6", self.request.args[0])
        self.assertEqual("failed", self.only(b)["state"])
        self.assertEqual(self.only(a)["id"], self.only(b)["id"])
        c = self.claim(response([], head=7), 1000)
        self.assertEqual(self.only(a)["id"], self.only(c)["id"])
        self.assertEqual(7, self.db.execute("SELECT COUNT(*) FROM literary_events").fetchone()[0])
        self.assertEqual(1, self.db.execute("SELECT COUNT(*) FROM cases WHERE signal='literary.creation'").fetchone()[0])

    def test_restart_continues_and_replays_do_not_duplicate(self):
        rows = list(task(1, -600))
        self.claim(response(rows))
        other = ledger.open_db(self.path, PROJECTS)
        try:
            reader = api.bind(other, PROJECTS)
            self.assertEqual(reader.cursor(), (GEN, 7, 0))
        finally:
            other.close()
        self.claim(response(rows, head=14), 10)
        self.assertEqual(7, self.db.execute("SELECT COUNT(*) FROM literary_events").fetchone()[0])

    def test_stale_response_cannot_advance_the_cursor(self):
        rows = list(task(1, -600))
        late = self.read(response(rows[:1]), 90)
        self.claim(response(rows), 30)
        self.run_at(100, late)
        self.assertEqual((GEN, 7, 0), self.reader.cursor())

    def test_database_failure_does_not_acknowledge_rows(self):
        batch = self.read(response(list(task(1, -100))))
        with patch("perception.literary.ingest", side_effect=ValueError), self.assertRaises(ValueError):
            self.run_at(1, batch)
        self.assertEqual(("", 0, 0), self.reader.cursor())

    def test_bad_evidence_does_not_become_a_green_sample(self):
        rows = list(task(1, -100))
        a = response(rows)
        for k, v in (("at", NOW-31000), ("at", NOW+5500), ("floor", -1), ("head", 8), ("head", True),
                     ("feedId", "a"), ("feedId", "f"*32), ("generation", ""), ("dropped", -5),
                     ("events", [{**rows[0], "content":"private"}, *rows[1:]])):
            with self.subTest(field=k):
                x = self.read(dict(a, data={**a["data"], k:v}))
                self.assertEqual("invalid", x["outcome"])
                self.assertNotIn("cursor", x)
        for d in ({}, [], dict(a, success=False), dict(a,error={"code":"unavailable"})):
            self.assertEqual("invalid", self.read(d)["outcome"])

    def test_lost_queue_and_restart_are_explicit(self):
        self.claim(response(list(task(1, -500))))
        changed = self.claim(response(generation="d"*32), 10)
        self.assertEqual("partial", changed["literary"]["feed"])
        self.assertEqual(("d"*32, 0, 0), self.reader.cursor())
        self.assertEqual("ok", self.claim(response(generation="d"*32),20)["literary"]["feed"])
        self.assertEqual("partial", self.claim(response(generation="d"*32, dropped=2),30)["literary"]["feed"])
        self.assertEqual("invalid", self.read(response(generation="d"*32, dropped=1),40)["outcome"])

    def test_overrun_reports_gap_and_counter_rewind_is_rejected(self):
        self.claim(response())
        result = self.claim(response(list(task(2,-200)), floor=5000,head=5007),10)
        self.assertEqual("partial", result["literary"]["feed"])
        self.assertEqual("loss", result["literary"]["issue"])
        self.assertEqual((GEN,5007,0), self.reader.cursor())
        self.assertEqual("invalid", self.read(response(), 20)["outcome"])
        self.assertEqual("ok", self.claim(response(floor=5000,head=5007), 30)["literary"]["feed"])

    def test_access_failure_neither_moves_the_cursor_nor_discloses_auth(self):
        self.claim(response(list(task(1, -500))))
        for exc, expect in ((TimeoutError(), "timeout"), (OSError(TEMPORARY), "invalid"), (ValueError(), "invalid")):
            with patch("perception.literary_api._fetch", side_effect=exc):
                sample = self.reader.read(self.reader.cursor(), 5)
            self.assertEqual(expect, sample["outcome"])
            self.assertNotIn(TEMPORARY, json.dumps(sample))
            self.assertEqual((GEN,7,0), self.reader.cursor())

    def test_credential_is_checked_before_any_request(self):
        for kw in (dict(origin="https://other.invalid"),dict(feed="b"*32),dict(token="not a token")):
            self.authorize(**kw)
            self.assertEqual("invalid", self.read({})["outcome"])
            self.assertIsNone(self.request)
        self.authorize()
        self.file.chmod(0o644)
        self.assertEqual("invalid", self.read({})["outcome"])
        self.assertIsNone(self.request)
        self.file.chmod(0o600)
        self.file.rename(self.path/"another")
        self.file.symlink_to(self.path/"another")
        self.assertEqual("invalid", self.read({})["outcome"])
        self.assertIsNone(self.request)

    def test_worker_history_excludes_token_and_task_ids(self):
        rows = list(task(1,-500,fail="verify"))
        x = self.claim(response(rows))
        history = json.dumps(ledger.latest(self.db))
        self.assertNotIn(rows[0]["taskKey"], json.dumps(x))
        for private in (TEMPORARY, SITE, FEED, GEN, rows[0]["taskKey"]):
            self.assertNotIn(private, history)
            self.assertNotIn(private, (self.path/"view/perception.json").read_text())

    def test_reads_rotated_file_and_respects_timeouts(self):
        self.read(response(), once=False)
        self.assertIn("wait=8", self.request.args[0])
        self.authorize(token=TEMPORARY+"-new")
        self.read(response())
        self.assertEqual(TEMPORARY+"-new", self.request.args[1])

    def request_page(self, doc, status=200, content="application/json", headers=None):
        body = doc if isinstance(doc, bytes) else json.dumps(doc).encode()
        meta = Message()
        meta["Content-Type"] = content
        meta["Content-Length"] = str(len(body))
        meta["Set-Cookie"] = TEMPORARY
        for key, value in (headers or {}).items():
            meta[key] = value
        reply = BytesIO(body)
        reply.status, reply.headers = status, meta
        with patch.object(api.request, "build_opener") as client, patch.object(api, "clock", return_value=NOW):
            if status >= 300:
                client.return_value.open.side_effect = HTTPError(SITE, status, TEMPORARY, meta, reply)
            else:
                client.return_value.open.return_value = reply
            result = self.reader.read(self.reader.cursor(), 5)
        self.assertEqual(client.return_value.open.call_count, 1)
        return result

    def test_audit_distinguishes_denial_publisher_down_and_success_on_same_cursor(self):
        for code in (401, 403, 503):
            err = "LITERARY_SIGNALS_UNAVAILABLE" if code == 503 else "PERMISSION_DENIED"
            body = dict(success=False, error=dict(code=err, message="private error", traceId="private trace"))
            r = self.request_page(body, code)
            self.assertEqual(r["issue"], "endpoint" if code == 503 else "access")
            self.assertEqual(self.reader.cursor(), ("", 0, 0))
            self.assertEqual(api.audit(self.db, r["attemptId"])[0]["evidence"]["errorCode"], err)
        page = response(list(task(1, -600)))
        r = self.request_page(page, headers={"X-Request-Id": "private-request"})
        self.run_at(0, r)
        attempts = api.audit(self.db)
        self.assertEqual([a["evidence"]["http"] for a in attempts], [200, 503, 403, 401])
        self.assertEqual(len({a["attemptId"] for a in attempts}), 4)
        self.assertEqual(len({a["evidence"]["cursorTag"] for a in attempts}), 1)
        self.assertEqual(attempts[0]["evidence"]["requestIdHeaderSha256"], sha256(b"private-request").hexdigest())
        self.assertEqual(attempts[0]["evidence"]["credentialUpdatedAt"], self.file.stat().st_mtime_ns // 1_000_000)
        self.assertEqual(attempts[1]["evidence"]["traceIdSha256"], sha256(b"private trace").hexdigest())
        self.assertEqual(attempts[0]["evidence"]["responseSha256"], sha256(json.dumps(page).encode()).hexdigest())
        self.assertEqual(ledger.latest(self.db)["literary"]["attemptId"], r["attemptId"])
        view = (self.path/"view/perception.json").read_text()
        self.assertNotIn("attemptId", view)
        self.assertNotIn("responseSha256", view)
        for secret in (TEMPORARY, SITE, FEED, GEN, page["data"]["events"][0]["taskKey"], "private"):
            self.assertNotIn(secret, json.dumps(attempts))

    def test_audit_is_committed_before_decoding_and_survives_interrupted_processing(self):
        with patch.object(api, "_decode", side_effect=SystemExit), self.assertRaises(SystemExit):
            self.request_page(response())
        with sqlite3.connect(self.path / "state.sqlite3") as other:
            other.row_factory = sqlite3.Row
            row, = api.audit(other)
            self.assertEqual((row["stage"], row["evidence"]["http"]), ("response", 200))
            self.assertEqual(row["evidence"]["fields"]["feedId"]["state"], "match")
        other.close()
        self.assertEqual(self.reader.cursor(), ("", 0, 0))

    def test_bad_field_shape_and_parse_errors_are_bounded_and_do_not_advance(self):
        for value, state in ((None, "null"), ("", "empty"), (" ", "blank"), (1, "type"),
                             ("f"*32, "mismatch"), ("private", "invalid")):
            result = self.request_page(response(feedId=value))
            ev = api.audit(self.db, result["attemptId"])[0]["evidence"]
            self.assertEqual(ev["failure"], "feedId")
            self.assertEqual(ev["fields"]["feedId"]["state"], state)
            self.assertNotIn("private", json.dumps(ev))
        doc = response()
        del doc["data"]["head"]
        for page, failure in ((doc, "head"), (response(at=NOW-30_001), "timestamp"),
                              (response(head=7), "event_count"), (response([{"private": 1}]), "event"),
                              (b"not-json-private", "json"), (b"x"*(api.LIMIT+20), "size")):
            result = self.request_page(page)
            self.assertEqual(result["outcome"], "invalid")
            ev = api.audit(self.db, result["attemptId"])[0]["evidence"]
            self.assertEqual(ev["failure"], failure)
            self.assertNotIn("private", json.dumps(ev))
        self.assertEqual((ev["truncated"], ev["bytesRead"]), ("size", api.LIMIT+1))
        result = self.request_page(b"private", content="text/html")
        self.assertEqual(api.audit(self.db, result["attemptId"])[0]["evidence"]["failure"], "content_type")
        self.assertEqual(self.reader.cursor(), ("", 0, 0))

    def test_timeout_has_no_status_and_missing_local_credential_makes_no_request(self):
        with patch.object(api.request, "build_opener") as client:
            client.return_value.open.side_effect = TimeoutError("private")
            r = self.reader.read(self.reader.cursor(), 5)
            self.assertEqual(r["outcome"], "timeout")
            self.file.unlink()
            self.assertEqual(self.reader.read(self.reader.cursor(), 5)["issue"], "access")
            self.assertEqual(client.return_value.open.call_count, 1)
        ev = api.audit(self.db)[0]["evidence"]
        self.assertFalse(ev["receivedResponse"])
        self.assertEqual(ev["failure"], "timeout")
        self.assertNotIn("http", ev)
        self.assertNotIn("responseSha256", ev)
        self.assertNotIn("private", json.dumps(ev))

    def test_audit_write_failure_is_a_local_gap_and_does_not_consume_the_page(self):
        with self.db:
            self.db.execute("""CREATE TRIGGER reject_audit BEFORE UPDATE ON literary_attempts
                               BEGIN SELECT RAISE(FAIL, 'private'); END""")
        result = self.request_page(response(list(task(1,-100))))
        self.assertEqual((result["outcome"], result["issue"]), ("invalid", "audit"))
        self.assertNotIn("cursor", result)
        self.assertEqual(self.run_at(1, result)["literary"]["issue"], "audit")
        self.assertEqual(api.audit(self.db)[0]["stage"], "request")
        self.assertEqual(self.reader.cursor(), ("", 0, 0))

    def test_retention_and_stale_replies_preserve_only_private_attempt_evidence(self):
        with patch.object(api.trace, "KEEP", 3):
            old = self.read(response(), 20)
            self.claim(response(list(task(1, -500))), 10)
            self.run_at(25, old)
            self.assertEqual(self.reader.cursor(), (GEN, 7, 0))
            self.assertEqual(len(api.audit(self.db)), 2)
            for _ in range(2):
                self.request_page(b"private", 403)
        self.assertEqual([x["attemptId"] for x in api.audit(self.db)], [4, 3, 2])
        self.assertEqual(api.audit(self.db, old["attemptId"]), [])

    def test_audit_refuses_new_read_when_the_attempt_cannot_be_recorded(self):
        with self.db:
            self.db.execute("DROP TABLE literary_attempts")
        with patch.object(api, "_fetch") as send:
            r = self.reader.read(self.reader.cursor(), 5)
        send.assert_not_called()
        self.assertEqual((r["outcome"], r["issue"]), ("invalid", "audit"))
        self.assertNotIn("attemptId", r)

    def test_denials_expose_only_reason_codes_and_never_move_the_cursor(self):
        self.claim(response())
        for i, (code, issue) in enumerate(((401, "access"), (403, "access"), (404, "endpoint"), (503, "endpoint"))):
            exc = HTTPError(SITE, code, TEMPORARY, {}, None)
            with patch("perception.literary_api._fetch", side_effect=exc), patch(
                    "perception.literary_api.clock", return_value=NOW + i + 1):
                sample = self.reader.read(self.reader.cursor(), 5)
            result = self.run_at(i + 1, sample)
            self.assertEqual(issue, result["literary"]["issue"])
            self.assertEqual("invalid", result["literary"]["feed"])
            self.assertEqual((GEN, 0, 0), self.reader.cursor())
            for private in (SITE, TEMPORARY, FEED):
                self.assertNotIn(private, json.dumps(result))
        self.assertNotIn("issue", self.claim(response(), 100)["literary"])

    def test_invalid_response_after_another_reader_advanced_is_ignored(self):
        late = self.read({}, 100)
        self.claim(response(list(task(2, -400))), 1)
        result = self.run_at(101, late)
        self.assertEqual("ok", result["literary"]["feed"])
        self.assertNotIn("issue", result["literary"])

    def test_bounded_retry_and_recovery(self):
        self.assertEqual([2, 4, 8, 16, 30, 30], [self.reader.next_delay("invalid", 12) for _ in range(6)])
        self.assertLess(self.reader.next_delay("timeout", 30) + 30, 45)
        self.assertEqual(1, self.reader.next_delay("ok", 12))
        self.assertEqual(2, self.reader.next_delay("timeout", 12))
        self.assertEqual(1, self.reader.next_delay("partial", 12))

    def test_source_cannot_change_in_place(self):
        for env in ({"PERCEPTION_LITERARY_ORIGIN":"http://localhost"},
                    {"PERCEPTION_LITERARY_ORIGIN":"https://other.invalid"},
                    {"PERCEPTION_LITERARY_FEED_ID":"f"*32},
                    {"PERCEPTION_LITERARY_DIR":str(self.path)},
                    {"PERCEPTION_LITERARY_FEED_ID":"0"*32}):
            with patch.dict(os.environ, env), self.assertRaises(ValueError):
                api.bind(self.db, PROJECTS)
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(ValueError):
            api.bind(self.db, PROJECTS)

    def test_worker_calls_the_remote_reader_on_background_thread(self):
        opts = SimpleNamespace(diagnose=False, literary_only=True, literary_api=self.reader,timeout=5)
        with patch("perception.literary_api.clock",return_value=NOW), patch(
                "perception.literary_api._fetch", side_effect=page_fixture(response(list(task(1,-100)))))as fetch:
            captures = list(readings(PROJECTS, opts, once=True))
        self.assertEqual(1,fetch.call_count)
        self.assertEqual(1,len(captures))
        self.assertEqual(7,len(captures[0]["events"]))
        self.assertEqual("ok", self.run_at(1,*captures)["literary"]["feed"])
