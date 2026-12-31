import json
import os
import socket
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from perception import control, ledger, literary
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS


def task(n, t, *, origin="business", draft=False, fail=None, end="readback", reason="content_mismatch"):
    for index, stage in enumerate(literary.STAGES):
        if draft and stage in ("route", "firstToken", "stream"):
            continue
        yield dict(v=1, taskKey="%032x" % n, source=origin, flow="draft" if draft else "creation",
                   at=NOW+t+index, stage=stage, outcome="fail" if stage == fail else "ok",
                   reason=reason if stage == fail else "ok")
        if stage == end:
            break


class Literary(LedgerFixture):
    def setUp(self):
        super().setUp()
        self.folder = self.path/"input"
        self.folder.mkdir()
        self.log = self.folder/"literary.jsonl"
        self.marker = self.folder/"literary.publisher.json"

    def pulse(self, now, ok=True, **extra):
        self.marker.write_text(json.dumps(dict(v=1, at=now, ok=ok, **extra)))

    def feed(self, t, *events):
        self.pulse(NOW+t)
        with self.log.open("a") as out:
            for e in events:
                print(json.dumps(e), file=out)
        with patch("perception.literary.clock", return_value=NOW+t):
            result = literary.read(self.folder)
        return self.run_at(t, result)

    def test_old_journal_never_proves_the_publisher_is_alive(self):
        self.log.write_text(json.dumps(next(task(1, 0))) + "\n")
        with patch("perception.literary.clock", return_value=NOW):
            self.assertEqual(literary.read(self.folder)["outcome"], "missing")
            journal = literary.fingerprint(self.folder)
            watch = literary.fingerprint(self.folder, include_publisher=True)
            self.pulse(NOW-45_001)
            self.assertEqual(literary.fingerprint(self.folder), journal)
            self.assertNotEqual(literary.fingerprint(self.folder, include_publisher=True), watch)
            self.assertEqual(literary.read(self.folder)["outcome"], "timeout")
            self.pulse(NOW, False)
            sample = literary.read(self.folder)
            self.assertEqual((sample["outcome"], sample["issue"], len(sample["events"])), ("partial", "loss", 1))
            self.pulse(NOW)
            self.log.write_bytes(b"")
            self.assertEqual(literary.read(self.folder)["outcome"], "ok")
            for arguments in (dict(now=NOW+5001), dict(now=True), dict(now=NOW, ok=1), dict(now=NOW, content="private")):
                self.pulse(**arguments)
                self.assertEqual(literary.read(self.folder)["outcome"], "invalid")
            self.marker.unlink()
            self.marker.symlink_to(self.log)
            self.assertEqual(literary.read(self.folder)["outcome"], "invalid")
            self.marker.unlink()
            os.mkfifo(self.marker)
            self.assertEqual(literary.read(self.folder)["outcome"], "invalid")

    def test_publisher_loss_breaks_retest_even_if_all_journal_lines_are_valid(self):
        self.feed(10, *task(1, 0, fail="verify"))
        self.assertEqual(self.only(self.feed(20, *task(2, 11)))["state"], "verifying")
        self.pulse(NOW+25, False)
        with patch("perception.literary.clock", return_value=NOW+25):
            view = self.run_at(25, literary.read(self.folder))
        self.assertEqual(view["literary"]["issue"], "loss")
        self.assertEqual(self.only(view)["state"], "gap")
        self.assertEqual(self.only(self.feed(40, *task(3, 30)))["state"], "verifying")
        self.assertFalse(self.feed(50, *task(4, 41))["cases"])

    def test_writer_loss_accepts_positive_failure_evidence_but_never_counts_retests(self):
        def partial(t, *rows):
            self.pulse(NOW+t, False)
            with self.log.open("a") as out:
                for event in rows:
                    print(json.dumps(event), file=out)
            with patch("perception.literary.clock", return_value=NOW+t):
                result = self.run_at(t, literary.read(self.folder))
            self.assertEqual("loss", result["literary"]["issue"])
            return self.only(result)

        found = partial(10, *task(1, 0, fail="verify"))
        self.assertEqual("warn", found["state"])
        later = partial(40, *task(2, 11), *task(3, 25))
        self.assertEqual((found["id"], "warn"), (later["id"], later["state"]))
        self.assertEqual("warn", self.only(self.feed(50))["state"])
        self.assertEqual("verifying", self.only(self.feed(70, *task(4, 55)))["state"])
        self.assertFalse(self.feed(90, *task(5, 75))["cases"])

    def test_publisher_restart_does_not_demote_an_existing_failure_or_raise_an_untrusted_one(self):
        found = self.only(self.feed(10, *task(1, 0, fail="readback")))
        self.marker.unlink()
        with self.log.open("a") as out:
            for event in task(2, 20, draft=True, fail="readback"):
                print(json.dumps(event), file=out)
        with patch("perception.literary.clock", return_value=NOW+35):
            view = self.run_at(35, literary.read(self.folder))
        self.assertEqual("missing", view["literary"]["feed"])
        self.assertEqual((found["id"], "failed"), (self.only(view)["id"], self.only(view)["state"]))
        self.pulse(NOW+40, False)
        with patch("perception.literary.clock", return_value=NOW+40):
            restored = self.run_at(40, literary.read(self.folder))
        self.assertEqual(["failed", "failed"], [c["state"] for c in restored["cases"]])
        self.assertIn(found["id"], [c["id"] for c in restored["cases"]])

    def test_stable_rejected_row_cannot_mask_new_failures_or_make_a_bad_pulse_trusted(self):
        self.log.write_bytes(b'{"v":1,"taskKey":"private-\n')
        result = self.feed(20, *task(1, 0, fail="readback"))
        self.assertEqual("partial", result["literary"]["feed"])
        self.assertEqual("loss", result["literary"]["issue"])
        self.assertEqual("failed", self.only(result)["state"])
        self.assertNotIn("private-", str(result))
        self.marker.unlink()
        with patch("perception.literary.clock", return_value=NOW+21):
            self.assertNotEqual("loss", literary.read(self.folder).get("issue"))

    def test_weak_signal_becomes_one_incident_after_another_task(self):
        first = list(task(1, 0, fail="stream", end="stream", reason="model_error"))
        self.assertEqual(self.feed(10, *first)["cases"], [])
        self.log.rename(self.folder/"literary.jsonl.1")
        self.assertEqual(self.feed(20, *first)["cases"], [])
        probe = list(task(2, 21, origin="probe", fail="stream", end="stream", reason="empty"))
        self.assertEqual(self.feed(30, *probe)["cases"], [])
        case = self.only(self.feed(40, *task(3, 31, fail="stream", end="stream", reason="interrupted")))
        self.assertEqual((case["state"], case["lane"]), ("failed", "business"))
        self.assertEqual(case["facts"][1]["value"], "2")
        self.assertEqual(self.only(self.feed(41))["id"], case["id"])
        self.assertNotIn(first[0]["taskKey"], json.dumps(self.view()))

    def test_warning_before_readback_escalates_and_same_task_cannot_confirm_twice(self):
        inputs = list(task(1, 0, fail="verify"))
        c = self.only(self.feed(10, *inputs[:-1]))
        self.assertEqual(c["state"], "warn")
        ledger.take(self.db, c["id"], "test", "verify", NOW+11)
        ledger.review(self.db, c["id"], "test", "incomplete", "0"*64, NOW+12)
        bad = dict(inputs[-1], at=NOW+18, outcome="fail", reason="version_mismatch")
        worse = self.only(self.feed(20, bad))
        self.assertEqual((worse["id"], worse["state"], worse["taken"], worse["review"]),
                         (c["id"], "failed", True, None))
        self.assertEqual(worse["trail"]["firstFailureAt"], NOW+18)
        self.assertEqual(self.only(self.feed(30, *task(2, 21, draft=True)))["state"], "failed")
        self.assertEqual(self.only(self.feed(40, *task(3, 31, origin="probe")))["state"], "failed")
        self.assertEqual(self.only(self.feed(50, *task(4, 41)))["state"], "verifying")
        self.db.close()
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.db.close)
        self.assertEqual(self.only(self.feed(60, *task(4, 41)))["state"], "verifying")
        self.assertFalse(self.feed(70, *task(5, 61))["cases"])
        last = self.view()["literary"]["lanes"][0]["last"]
        self.assertEqual((last["id"],last["closed"],last["taken"]), (c["id"],NOW+70,True))

    def test_unconfirmed_no_refresh_and_newer_version_are_not_successes(self):
        self.feed(10, *task(1, 0, fail="readback"))
        self.feed(20, *task(2, 11, end="verify"))
        version = list(task(3, 21))
        version[-1].update(outcome="unknown", reason="superseded")
        c = self.only(self.feed(30, *version))
        self.assertEqual(c["state"], "failed")
        self.assertEqual(self.view()["literary"]["lanes"][0]["complete"], 0)
        self.assertEqual(self.only(self.run_at(46_000))["state"], "gap")
        self.assertEqual(self.view()["literary"]["feed"], "stale")

    def test_check_for_a_missing_verify_runs_on_a_quiet_tick(self):
        self.feed(10, *task(1, 0, end="save"))
        self.assertEqual(self.view()["literary"]["lanes"][0]["pending"], 0)
        self.assertFalse(self.run_at(31_000)["cases"])
        self.assertEqual(self.view()["literary"]["lanes"][0]["pending"], 1)
        self.feed(32_000, *task(1, 0, end="verify"))
        self.assertEqual(self.view()["literary"]["lanes"][0]["pending"], 0)

    def test_a_busy_lane_preserves_whole_tasks_for_the_oldest_gap_failure_and_latest(self):
        rows = list(task(1, 0, end="save"))
        rows += list(task(2, 16, fail="stream", end="stream", reason="interrupted"))
        for n in range(3, 16):
            rows.extend(task(n, n*12))
        self.feed(31_000, *rows)
        lane = self.view()["literary"]["lanes"][0]
        self.assertEqual((lane["tasks"],lane["pending"],lane["complete"]), (15,1,13))
        events = lane["events"]
        self.assertLessEqual(len(events), 36)
        self.assertEqual(events[0]["at"], NOW)
        self.assertEqual(events[-1]["at"], rows[-1]["at"])
        self.assertTrue(any(e["outcome"] == "fail" for e in events))
        for key in {e["task"] for e in events}:
            stages = [e["stage"] for e in events if e["task"] == key]
            self.assertEqual(stages, list(literary.STAGES[:len(stages)]))

    def test_no_secrets_partial_input_and_no_symlink(self):
        sample = next(task(1,0))
        for data in (dict(sample, content="private"), dict(sample, reason="private"),
                     dict(sample, v=True), dict(sample, at=NOW+60_000), dict(sample, stage="private")):
            self.assertRaises(ValueError, literary.parse, json.dumps(data), NOW)
        result = self.feed(9, sample, dict(sample, content="private"))
        self.assertEqual(result["literary"]["feed"], "partial")
        self.assertNotIn("private", str(result))
        self.assertNotIn("private", str(ledger.latest(self.db)))
        self.log.unlink()
        self.log.symlink_to(self.path/"state.sqlite3")
        self.assertEqual(literary.read(self.folder)["outcome"], "invalid")
        self.log.unlink()
        os.mkfifo(self.log)
        self.assertEqual(literary.read(self.folder)["outcome"], "invalid")

    def test_no_recovery_across_ingestion_gaps(self):
        self.feed(10, *task(1,0,fail="verify"))
        self.assertEqual(self.only(self.feed(20, *task(2,11)))["state"],"verifying")
        self.assertEqual(self.only(self.run_at(50_000))["state"], "gap")
        self.assertEqual(self.only(self.feed(50_020, *task(3,50_010)))["state"], "verifying")
        self.assertFalse(self.feed(50_040, *task(4,50_030))["cases"])

    def test_append_during_poll_preserves_first_pass_but_replacement_requires_stability(self):
        self.feed(10, *task(1,0,fail="verify"))
        self.assertEqual(self.only(self.feed(20, *task(2,11)))["state"], "verifying")
        before = (None,(3,1,100))
        after = (None,(3,2,210))
        with patch("perception.literary.fingerprint", side_effect=[before,after]):
            self.assertFalse(self.feed(30,*task(3,21))["cases"])
        swapped = (None,(4,3,210))
        self.pulse(literary.clock())
        with patch("perception.literary.fingerprint", side_effect=[after,swapped,swapped,swapped]):
            self.assertEqual(literary.read(self.folder)["outcome"], "ok")
        with patch("perception.literary.fingerprint", side_effect=[after,swapped]*3):
            self.assertEqual(literary.read(self.folder)["outcome"], "partial")

    def test_resume_does_not_reuse_a_pass_from_before_a_gap(self):
        self.feed(10, *task(1,0,fail="verify"))
        self.feed(20, *task(2,11))
        self.assertEqual(self.only(self.feed(50_020, *task(3,50_010)))["state"], "verifying")
        self.assertFalse(self.feed(50_040, *task(4,50_030))["cases"])

    def test_operator_receives_the_exact_evidence_and_has_no_close_command(self):
        case = self.only(self.feed(10, *task(1,0,fail="readback")))
        req = dict(case=case["id"],actor="cds."+"a"*32,operation="verify",observedAt=case["observedAt"])
        with patch("perception.control.clock", return_value=NOW+11):
            self.assertEqual(control.operate(self.db, dict(req,operation="close")), "invalid")
            self.assertEqual(control.operate(self.db, dict(req,observedAt=NOW)), "conflict")
            self.assertEqual(control.operate(self.db, req), "recorded")
            self.assertEqual(control.operate(self.db, dict(req,actor="cds."+"b"*32)), "conflict")
            self.assertEqual(control.operate(self.db, dict(req,operation="investigated")), "recorded")
        view = self.view()
        self.assertEqual(self.only(view)["review"], "investigated")
        self.assertTrue(view["literary"]["lanes"][0]["last"]["taken"])
        self.assertNotIn(req["actor"], json.dumps(view))
        with patch("perception.control.clock", return_value=NOW+500_000):
            self.assertEqual(control.operate(self.db,req),"conflict")

    def test_same_host_socket_is_private_and_cleaned_up(self):
        with tempfile.TemporaryDirectory() as tmp:
            addr = Path(tmp)/"op.sock"
            opts = SimpleNamespace(control_socket=addr)
            with control.workers(self.path, PROJECTS, opts):
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(3)
                    client.connect(str(addr))
                    client.sendall(b'{"operation":"close"}\n')
                    self.assertEqual(client.recv(64),b'invalid\n')
                self.assertEqual(addr.stat().st_mode & 0o777, 0o600)
            self.assertFalse(addr.exists())
