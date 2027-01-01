"""Real loopback MAP contract and isolated SQLite case lifecycle. Never uses service credentials."""
from contextlib import closing
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
from unittest.mock import patch

from perception import duty, ledger
from perception.analysis import item
from perception.sources import CDS, MAP
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS


def reply_for(body):
    """MAP NotificationsController response for AdminNotificationEventService.UpsertIncidentAsync."""
    identity = [body["source"], body["targetUserId"], body["incidentId"]]
    digest = sha256(json.dumps(identity, separators=(",", ":")).encode()).hexdigest()
    return dict(success=True, data=dict(created=True, notification=dict(
        id="incident-" + digest, key="admin-incident:" + digest, source="uptime-alert",
        level=body["level"], targetUserId=body["targetUserId"], message="private message")))


class DutyTests(LedgerFixture):
    def setUp(self):
        super().setUp()
        self.db.executescript(duty.SCHEMA)
        self.calls = []
        self.responses = []
        self.redirects = []
        self.env = dict(PERCEPTION_DUTY_URL=self.server(), PERCEPTION_DUTY_TOKEN="private-token",
                        PERCEPTION_DUTY_PRIMARY="private-a", PERCEPTION_DUTY_BACKUP="private-b")
        self.config = duty.configure(self.env)

    def server(self):
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                fixture.redirects.append(self.path)
                self.send_error(404)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fixture.calls.append((self.path, self.headers["Authorization"], self.headers["Idempotency-Key"], body))
                response = fixture.responses.pop(0) if fixture.responses else (200, reply_for(body))
                if callable(response):
                    response = response(body)
                if response is None:
                    self.close_connection = True
                    return
                code, doc = response
                self.send_response(code)
                if code == 302:
                    self.send_header("Location", "/must-not-visit")
                data = doc if isinstance(doc, bytes) else json.dumps(doc).encode()
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01}, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return "http://127.0.0.1:" + str(server.server_port)

    def sample(self, t=0, state="failed", signal="literary.creation", project=MAP, env="production"):
        case = item(project, signal, state, "private title", "private evidence", "private action", NOW+t, [signal])
        with self.db:
            ledger.transition(self.db, dict(case, environment=env), NOW+t)
        row = self.db.execute("SELECT id FROM cases WHERE signal=? AND project=? AND closed IS NULL",
                              (signal, project)).fetchone()
        return row[0] if row else None

    def restart(self):
        self.db.close()
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.db.close)

    def tick(self, t=0, config=None):
        return duty.tick(self.db, config or self.config, NOW+t)

    def test_isolated_scope_persists_and_only_allows_loopback(self):
        root = self.path / "isolated"
        projects = (MAP, "literary-only", "isolated")
        self.db = ledger.open_db(root, projects)
        self.addCleanup(self.db.close)
        case = self.sample()
        self.assertTrue(case)
        self.assertEqual(self.db.execute("SELECT json_extract(card,'$.environment') FROM cases").fetchone()[0], "isolated")
        external = duty.configure(dict(self.env, PERCEPTION_DUTY_BACKUP_URL="https://example.invalid",
                                      PERCEPTION_DUTY_BACKUP_TOKEN="another-token"))
        with self.assertRaisesRegex(ValueError, "回环"):
            self.tick(config=external)
        self.assertFalse(self.calls)
        self.assertEqual(self.tick(), 1)
        self.assertTrue(self.calls[0][3]["title"].startswith("隔离演练 "))
        self.db.close()
        with self.assertRaisesRegex(ValueError, "范围"):
            ledger.open_db(root, (MAP, "literary-only"))
        self.db = ledger.open_db(root, projects)
        self.addCleanup(self.db.close)
        self.assertEqual(self.tick(100), 0)

    def test_opt_in_configuration_scope_and_environment_are_mandatory(self):
        self.sample(project=CDS)
        self.sample(signal="other")
        self.sample(signal="literary.probe")
        self.sample(signal="literary.draft", env="preview")
        self.sample(signal="literary.creation", state="gap")
        self.assertEqual(duty.tick(self.db, None, NOW), 0)
        self.assertEqual(self.tick(), 0)
        self.assertEqual(duty.status(self.db), [])
        cfg = duty.configure(dict(self.env, PERCEPTION_DUTY_SIGNALS="prd-agent/other,prd-agent/literary.draft"))
        self.assertEqual(self.tick(50, cfg), 1)
        self.assertEqual(len(self.calls), 1)
        for change in [dict(URL="http://example.invalid"), dict(URL="https://example.invalid/path"),
                       dict(URL="https://user:pass@example.invalid"), dict(TOKEN=""), dict(PRIMARY=""),
                       dict(BACKUP="private-a"), dict(SIGNALS="prd-agent/*"), dict(SIGNALS=""),
                       dict(SIGNALS="unknown/literary.creation"), dict(ACK_SECONDS="30"),
                       dict(RECEIPT_SECONDS="0"), dict(BACKUP_URL="https://example.invalid"),
                       dict(BACKUP_TOKEN="test"), dict(BACKUP_URL="https://example.invalid", BACKUP_TOKEN="private-token")]:
            with self.assertRaises(ValueError):
                duty.configure(dict(self.env, **{"PERCEPTION_DUTY_"+k:v for k, v in change.items()}))
        self.assertNotIn("private", repr(cfg))

    def test_acceptance_is_neither_receipt_nor_take_no_orphan_recovery(self):
        ref = self.sample()
        self.assertEqual(self.tick(), 1)
        self.restart()
        self.assertEqual(self.tick(20_000), 0)
        detail, = duty.status(self.db, ref)
        self.assertEqual(detail["status"], "accepted")
        self.assertIsNone(detail["receivedAt"])
        self.assertEqual(detail["receiptDue"], NOW+30_000)
        self.assertEqual(detail["ackDue"], NOW+90_000)
        ledger.take(self.db, ref, "operator", "verify", NOW+24_000)
        self.assertEqual(self.tick(100_000), 0)
        self.sample(101_000, "ok")
        self.assertIsNone(self.sample(102_000, "ok"))
        self.assertEqual(self.tick(105_000), 0)
        self.assertEqual(len(self.calls), 1)
        self.assertFalse(duty.status(self.db, "unknown"))

    def test_confirmed_alert_only_pairs_recovery_to_its_recipient_even_after_restart(self):
        ref = self.sample()
        self.assertEqual(self.tick(), 1)
        self.assertEqual(self.tick(29_000), 0)
        self.assertEqual(self.tick(30_000), 1)
        backup, primary = duty.status(self.db, ref)
        self.assertEqual((backup["role"], primary["role"]), ("backup", "primary"))
        self.assertIn("实收超时", primary["reason"])
        duty.receive(self.db, backup["delivery"], "a"*64, NOW+32_000)
        duty.receive(self.db, backup["delivery"], "a"*64, NOW+33_000)
        for entry, digest in [(backup, "b"*64), (primary, "a"*64), (primary, "bad")]:
            with self.assertRaises(ValueError):
                duty.receive(self.db, entry["delivery"], digest, NOW+34_000)
        self.restart()
        self.assertEqual(self.sample(35_000, "ok"), ref)
        self.assertEqual(self.tick(35_000), 0)
        self.assertIsNone(self.sample(36_000, "ok"))
        self.assertEqual(self.tick(36_000), 1)
        self.restart()
        self.assertEqual(self.tick(99_000), 0)
        payloads = [c[-1] for c in self.calls]
        self.assertEqual([(r["targetUserId"], r["incidentState"]) for r in payloads],
                         [("private-a", "active"), ("private-b", "active"), ("private-b", "recovered")])
        self.assertEqual(len({r["incidentId"] for r in payloads}), 1)
        self.assertGreater(payloads[-1]["recoveredAt"], payloads[-1]["lastOccurredAt"])
        self.assertEqual(len({c[2] for c in self.calls}), 3)
        for path, auth, dedup, body in self.calls:
            self.assertEqual(path, "/api/dashboard/notifications/events")
            self.assertEqual(auth, "Bearer private-token")
            self.assertEqual(body["evidenceRequestId"], dedup)
            self.assertNotIn("private", body["message"]+body["title"])
        self.assertNotIn("private", repr(duty.status(self.db)))
        self.assertNotIn("private", repr(duty.audit(self.db, primary["delivery"])))

    def test_primary_received_escalates_on_missing_owner_only_at_ack_deadline(self):
        ref = self.sample()
        self.tick()
        primary, = duty.status(self.db, ref)
        duty.receive(self.db, primary["delivery"], "c"*64, NOW+4000)
        self.assertEqual(self.tick(30_000), 0)
        self.assertEqual(self.tick(89_000), 0)
        self.assertEqual(self.tick(90_000), 1)
        backup, active = duty.status(self.db, ref)
        self.assertIn("接手超时", active["reason"])
        self.assertEqual(backup["status"], "accepted")
        self.assertEqual(self.tick(98_000), 0)
        self.assertIn("已超接手时限", duty.status(self.db, ref)[0]["reason"])

    def test_case_gap_does_not_consume_duty_clock(self):
        ref = self.sample(state="gap")
        self.assertEqual(self.tick(), 0)
        self.assertEqual(ref, self.sample(200_000, "warn"))
        self.assertEqual(self.tick(200_000), 1)
        self.assertEqual(duty.status(self.db, ref)[0]["receiptDue"], NOW+230_000)

    def test_primary_denial_uses_separately_authorized_route_and_audits_response(self):
        cfg = duty.configure(dict(self.env, PERCEPTION_DUTY_BACKUP_URL=self.server(),
                                  PERCEPTION_DUTY_BACKUP_TOKEN="separate-token"))
        self.responses.append((403, dict(success=False, error=dict(code="PERMISSION_DENIED",
                              message="通知目标未获授权 private-error", traceId="private-id"))))
        ref = self.sample()
        self.assertEqual(self.tick(config=cfg), 2)
        self.restart()
        backup, primary = duty.status(self.db, ref)
        self.assertEqual((primary["status"], backup["status"]), ("failed", "accepted"))
        self.assertEqual([c[1] for c in self.calls], ["Bearer private-token", "Bearer separate-token"])
        evidence = duty.audit(self.db, primary["delivery"])[0]["evidence"]
        self.assertEqual((evidence["http"], evidence["errorCode"], evidence["result"]),
                         (403, "PERMISSION_DENIED", "denied"))
        self.assertEqual(evidence["upstreamReason"], "通知目标未获授权")
        self.assertNotIn("private", repr(evidence))
        with self.assertRaises(ValueError):
            duty.receive(self.db, primary["delivery"], "b"*64, NOW+5000)
        self.assertEqual(self.tick(100_000, cfg), 0)

    def test_mismatched_recipient_is_not_accepted_even_when_map_returns_200(self):
        self.responses.append(lambda body: (200, reply_for(dict(body, targetUserId="private-unknown"))))
        ref = self.sample()
        self.assertEqual(self.tick(), 2)
        _, primary = duty.status(self.db, ref)
        self.assertIsNone(primary["acceptedAt"])
        fact = duty.audit(self.db, primary["delivery"])[0]["evidence"]
        self.assertEqual(fact["result"], "mismatch")
        self.assertTrue(fact["fields"]["targetUserId"].startswith("mismatch"))
        self.assertNotIn("private-unknown", repr(fact))

    def test_no_recovery_if_route_changed_and_no_retroactive_fanout(self):
        ref = self.sample()
        self.tick()
        primary, = duty.status(self.db, ref)
        duty.receive(self.db, primary["delivery"], "d"*64, NOW+3000)
        self.sample(4000, "ok")
        self.sample(5000, "ok")
        cfg = duty.configure(dict(self.env, PERCEPTION_DUTY_PRIMARY="private-c"))
        self.assertEqual(self.tick(5500, cfg), 0)
        self.assertEqual(duty.status(self.db, ref)[0]["status"], "cancelled")
        self.assertEqual(self.tick(6000), 0)

    def test_delayed_receipt_after_new_fault_cannot_generate_old_recovery(self):
        ref = self.sample()
        self.tick()
        primary, = duty.status(self.db, ref)
        self.sample(4000, "ok")
        self.sample(5000, "ok")
        repeat = self.sample(7000)
        self.assertNotEqual(repeat, ref)
        duty.receive(self.db, primary["delivery"], "e"*64, NOW+8000)
        self.assertEqual(self.tick(9000), 1)
        self.assertEqual([c[-1]["incidentState"] for c in self.calls], ["active", "active"])

    def test_bounded_backup_retry_preserves_attempt_evidence_and_reuses_identity(self):
        self.responses.extend([(200, {"success":False}), None, (503, {}), (503, {})])
        ref = self.sample()
        self.assertEqual(self.tick(), 2)
        self.assertEqual(self.tick(100), 0)
        self.restart()
        self.assertEqual(self.tick(3000), 1)
        self.assertEqual(self.tick(9000), 1)
        self.assertEqual(self.tick(110_000), 0)
        backup, primary = duty.status(self.db, ref)
        self.assertEqual((backup["status"], backup["attempts"]), ("failed", 3))
        self.assertEqual(len({call[2] for call in self.calls[1:]}), 1)
        records = duty.audit(self.db, backup["delivery"])
        self.assertEqual([r["attempt"] for r in records], [1, 2, 3])
        self.assertFalse(records[0]["evidence"]["receivedResponse"])
        self.assertEqual(duty.audit(self.db, primary["delivery"])[0]["evidence"]["result"], "rejected")

    def test_inflight_delivery_does_not_hold_sqlite_lock_and_take_cancels_escalation(self):
        ref = self.sample()
        done = threading.Event()
        def responder(_):
            with closing(ledger.open_db(self.path, PROJECTS)) as other:
                ledger.take(other, ref, "operator", "verify", NOW+10)
            done.set()
            return 503, {}
        self.responses.append(responder)
        self.assertEqual(self.tick(), 1)
        self.assertTrue(done.is_set())
        self.assertEqual(self.tick(90_000), 0)

    def test_accepted_response_retains_no_secrets_or_body_in_sqlite(self):
        self.sample()
        self.tick()
        # Fixture cards contain private evidence but no credentials, target IDs or server output.
        raw = (self.path/"state.sqlite3").read_bytes()
        for value in (b"private-token", b"private-a", b"private-b", b"private message", b"Authorization"):
            self.assertNotIn(value, raw)

    def test_absent_malformed_oversize_and_redirect_are_rejected(self):
        for i, (response, result) in enumerate([((200, b"invalid"), "format"),
                                                ((200, b"X"*(duty.LIMIT+5)), "format"),
                                                ((302, b""), "rejected"),
                                                ((200, {"success": True}), "mismatch")]):
            t = i*10_000
            self.responses.append(response)
            ref = self.sample(t)
            self.assertEqual(self.tick(t), 2)
            primary = duty.status(self.db, ref)[-1]
            self.assertEqual(duty.audit(self.db, primary["delivery"])[0]["evidence"]["result"], result)
            self.sample(t+3000, "ok")
            self.sample(t+4000, "ok")
        self.assertFalse(self.redirects)

    def test_deep_link_uses_only_explicit_status_page_and_non_sensitive_case_reference(self):
        for path in ("https://example.invalid/", "https://example.invalid/status?x=1",
                     "https://example.invalid/status#x", "http://example.invalid/status",
                     "https://name:private@example.invalid/status"):
            with self.assertRaises(ValueError):
                duty.configure(dict(self.env, PERCEPTION_DUTY_BOARD_URL=path))
        board = "https://example.invalid/status"
        cfg = duty.configure(dict(self.env, PERCEPTION_DUTY_BOARD_URL=board,
                                  PERCEPTION_DUTY_SIGNALS=MAP + "/literary.creation," + CDS + "/disk"))
        ref = self.sample(state="warn")
        self.assertEqual(self.tick(config=cfg), 1)
        payload = self.calls[-1][-1]
        self.assertEqual(payload["actionUrl"], board + "?perception=" + ref)
        self.assertEqual(payload["level"], "warning")
        self.assertEqual(payload["actionKind"], "open-url")
        self.sample(5000, project=CDS, signal="disk")
        self.assertEqual(self.tick(5000, cfg), 1)
        self.assertEqual(self.calls[-1][-1]["actionUrl"], board)

    def test_confirmed_while_secondary_pending_cancels_retry(self):
        self.responses.extend([(403, {}), (503, {})])
        ref = self.sample()
        self.assertEqual(self.tick(), 2)
        self.assertEqual(duty.status(self.db, ref)[0]["status"], "pending")
        ledger.take(self.db, ref, "operator", "verify", NOW+1000)
        self.assertEqual(self.tick(5000), 0)
        self.assertEqual(duty.status(self.db, ref)[0]["status"], "cancelled")

    def test_receipt_timeout_during_observation_gap_does_not_lose_the_backup(self):
        ref = self.sample()
        self.assertEqual(self.tick(), 1)
        self.sample(20_000, "gap")
        self.assertEqual(self.tick(30_000), 1)
        self.assertEqual(duty.status(self.db, ref)[0]["role"], "backup")

    def interrupted_send(self):
        ref = self.sample(state="warn")
        with patch.object(duty, "_finish", side_effect=SystemExit), self.assertRaises(SystemExit):
            self.tick()
        # A separate reader must already see the response, but no delivery decision or receipt.
        self.assertFalse(self.db.in_transaction)
        self.restart()
        row, = duty.status(self.db, ref)
        self.assertEqual((row["status"], row["acceptedAt"], row["receivedAt"]), ("sending", None, None))
        attempt, = duty.audit(self.db, row["delivery"])
        self.assertIsNone(attempt["finished"])
        self.assertEqual(attempt["evidence"]["result"], "sending")
        self.assertNotIn("private", repr(attempt))
        return ref

    def test_restart_after_process_interruption_claims_once_and_keeps_the_same_map_identity(self):
        ref = self.interrupted_send()
        self.assertEqual(self.sample(10_000, state="failed"), ref)
        self.assertEqual(self.tick(10_000), 0)
        self.assertEqual(self.tick(21_000), 1)
        self.assertEqual(self.calls[0], self.calls[1])
        delivery, = duty.status(self.db, ref)
        self.assertEqual(delivery["attempts"], 2)
        first, retry = [a["evidence"] for a in duty.audit(self.db, delivery["delivery"])]
        self.assertEqual((first["result"], retry["result"]), ("interrupted", "accepted"))
        self.assertEqual(first["http"], 200)
        self.assertEqual(first["fields"]["targetUserId"], "match")
        self.assertEqual(first["responseSha256"], sha256(json.dumps(reply_for(self.calls[0][-1])).encode()).hexdigest())

    def test_interrupted_failure_retains_first_response_after_a_successful_retry(self):
        body = dict(success=False, error=dict(traceId="private-id", message="private error"))
        self.responses.append((503, body))
        ref = self.interrupted_send()
        self.assertEqual(self.tick(21_000), 1)
        row, = duty.status(self.db, ref)
        first, retry = [a["evidence"] for a in duty.audit(self.db, row["delivery"])]
        self.assertEqual((first["http"], first["result"]), (503, "interrupted"))
        self.assertEqual(first["responseSha256"], sha256(json.dumps(body).encode()).hexdigest())
        self.assertEqual(first["traceIdSha256"], sha256(b"private-id").hexdigest())
        self.assertEqual((retry["http"], retry["result"]), (200, "accepted"))

    def test_interrupted_timeout_has_transport_evidence_without_fake_response(self):
        with patch("perception.duty.request.build_opener") as opener:
            opener.return_value.open.side_effect = TimeoutError("private")
            ref = self.interrupted_send()
        row, = duty.status(self.db, ref)
        attempt, = duty.audit(self.db, row["delivery"])
        fact = attempt["evidence"]
        self.assertEqual((fact["transport"], fact["receivedResponse"], fact["bytesRead"]), ("TimeoutError", False, 0))
        self.assertNotIn("http", fact)
        self.assertNotIn("responseSha256", fact)

    def test_interrupted_send_with_a_new_gap_does_not_leave_an_expired_lease_forever(self):
        ref = self.interrupted_send()
        self.assertEqual(self.sample(10_000, state="gap"), ref)
        self.assertEqual(self.tick(21_000), 1)
        self.assertEqual(self.calls[0], self.calls[1])
        self.assertEqual(self.tick(30_000), 1)
        self.assertEqual(duty.status(self.db, ref)[0]["role"], "backup")

    def test_pruning_preserves_pending_recovery_and_releases_the_case_once_settled(self):
        ref = self.sample()
        self.tick()
        active, = duty.status(self.db, ref)
        duty.receive(self.db, active["delivery"], "f"*64, NOW+2000)
        self.sample(3000, "ok")
        self.sample(4000, "ok")
        def prunable():
            return self.db.execute("SELECT COUNT(*) FROM cases WHERE closed IS NOT NULL AND (" +
                                   duty.PRUNE_GUARD + ")").fetchone()[0]
        self.assertEqual(prunable(), 0)
        self.responses.append((503, {}))
        self.assertEqual(self.tick(5000), 1)
        self.assertEqual(prunable(), 0)
        self.assertEqual(self.tick(9000), 1)
        self.assertEqual(prunable(), 1)
