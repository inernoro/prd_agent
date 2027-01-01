"""Out-of-order literary evidence, with the real local ledger and loopback delivery contract."""

import unittest
from perception import duty, ledger, literary
from perception.tests import test_duty, test_literary
from perception.tests.test_incidents import NOW, PROJECTS
from perception.tests.test_literary import task


def failure(n, at, stage="verify"):
    reason = {"stream": "model_error", "save": "write_error"}.get(stage, "content_mismatch")
    return list(task(n, at, fail=stage, end=stage, reason=reason))


class LiteraryOrder(unittest.TestCase):
    def setUp(self):
        self.reader = test_literary.Literary()
        self.reader.setUp()
        self.addCleanup(self.reader.doCleanups)
        self.feed = self.reader.feed

    def restart(self):
        self.reader.db.close()
        self.reader.db = ledger.open_db(self.reader.path, PROJECTS)
        self.reader.addCleanup(self.reader.db.close)

    def test_reordered_stream_errors_qualify_once_in_event_time_even_after_restart(self):
        self.assertFalse(self.feed(2000, *failure(2, 1200, "stream"))["cases"])
        self.restart()
        case = self.reader.only(self.feed(2200, *failure(1, 0, "stream")))
        self.assertEqual((case["state"], case["observedAt"], case["openedAt"]), ("failed", NOW+1203, NOW+2200))
        self.assertEqual(case["facts"][1]["value"], "2")
        self.assertEqual(self.reader.only(self.feed(2500))["id"], case["id"])
        self.assertFalse(self.feed(3000, *task(3, 2600), *task(4, 2800))["cases"])
        self.restart()
        self.assertFalse(self.feed(4000, *failure(1, 0, "stream"), *failure(2, 1200, "stream"))["cases"])
        self.assertEqual(self.reader.db.execute("SELECT COUNT(*) FROM cases").fetchone()[0], 1)

    def test_old_weak_decision_is_not_a_veto_on_late_matching_write_failure(self):
        self.feed(2000, *failure(2, 1200, "save"))
        with self.reader.db as db:
            # A pre-upgrade collector marked even an isolated write failure as consumed.
            db.execute("INSERT OR IGNORE INTO literary_decisions VALUES (?,?,?,?)",
                       ("literary.creation", "%032x" % 2, "save", NOW+1204))
        self.restart()
        case = self.reader.only(self.feed(2200, *failure(1, 0, "save")))
        self.assertIn("写入失败", case["title"])
        self.assertEqual(self.reader.only(self.feed(2300))["id"], case["id"])

    def test_outside_window_or_different_stages_do_not_combine(self):
        self.feed(literary.BURST+1000, *failure(2, literary.BURST+1, "stream"))
        self.assertFalse(self.feed(literary.BURST+1200, *failure(1, 0, "stream"),
                                   *failure(3, 10, "save"))["cases"])
        self.assertEqual(len(self.feed(literary.BURST+1300, *failure(4, 1, "stream"))["cases"]), 1)

    def test_quiet_verification_gap_breaks_only_the_affected_lane(self):
        self.feed(1000, *failure(1, 0), *task(11, 0, origin="probe", fail="verify"))
        self.feed(2000, *task(2, 1300), *task(12, 1300, origin="probe"))
        self.feed(3000, *task(3, 2500, end="save"))
        pending = self.reader.run_at(34000)
        self.assertEqual(pending["literary"]["lanes"][0]["pending"], 1)
        self.assertIsNone(pending["literary"]["lanes"][0]["last"]["firstConfirmedAt"])
        self.restart()
        once = self.reader.only(self.feed(35000, *task(4, 34200), *task(14, 34200, origin="probe")))
        self.assertEqual((once["key"], once["state"]), ("literary.creation", "verifying"))
        self.assertFalse(self.feed(36000, *task(5, 35200))["cases"])

    def test_pending_verification_holds_closure_until_the_delayed_result_is_known(self):
        self.feed(1000, *failure(1, 0))
        self.feed(2000, *task(2, 1300))
        self.feed(3000, *task(3, 2500, end="save"))
        self.assertIsNone(self.feed(5000, *task(4, 3420))["literary"]["lanes"][0]["last"]["closed"])
        self.restart()
        retry = self.reader.only(self.feed(7000, *failure(3, 2500)))
        self.assertEqual(retry["state"], "verifying")
        self.assertFalse(self.feed(9000, *task(5, 8500))["cases"])

    def test_delayed_good_verification_releases_the_two_eligible_tasks(self):
        self.feed(1000, *failure(1, 0))
        self.feed(2000, *task(2, 1300))
        self.feed(3000, *task(3, 2500, end="save"))
        self.assertTrue(self.feed(5000, *task(4, 3420))["cases"])
        self.assertFalse(self.feed(6000, *task(3, 2500, end="verify"))["cases"])

    def test_replayed_successes_from_before_feed_expiry_cannot_close_even_after_restart(self):
        self.feed(1000, *failure(1, 0))
        self.feed(2000, *task(2, 1300))
        self.restart()
        self.feed(50000)
        self.restart()
        case = self.reader.only(self.feed(51000, *task(4, 3420), *task(5, 6800)))
        self.assertEqual(case["state"], "gap")
        self.assertEqual(self.reader.only(self.feed(52000, *task(6, 51100)))["state"], "verifying")
        self.assertFalse(self.feed(54000, *task(7, 53000))["cases"])

    def test_late_failure_during_the_final_task_invalidates_both_checks(self):
        self.feed(1000, *failure(1, 0))
        self.feed(2000, *task(2, 1300))
        self.assertFalse(self.feed(4000, *task(4, 3420))["cases"])
        self.reader.only(self.feed(5000, *failure(3, 3419, "readback")))
        self.assertIsNone(self.reader.view()["literary"]["lanes"][0]["last"]["firstConfirmedAt"])
        self.assertEqual(self.reader.only(self.feed(6000, *task(5, 5100)))["state"], "verifying")
        self.assertFalse(self.feed(7000, *task(6, 6100))["cases"])

    def test_late_failure_preserves_ack_and_proof_and_prevents_false_recovery(self):
        receiver = test_duty.DutyTests()
        receiver.setUp()
        self.addCleanup(receiver.doCleanups)
        case = self.reader.only(self.feed(1000, *failure(1, 0)))["id"]
        db = self.reader.db
        self.assertEqual(duty.tick(db, receiver.config, NOW+1100), 1)
        alert, = duty.status(db, case)
        receipt = alert["acceptedAt"] + 1
        delay = receipt - NOW
        duty.receive(db, alert["delivery"], "b"*64, receipt)
        ledger.take(db, case, "operator", "business", receipt+30)
        ledger.review(db, case, "operator", "investigated", "e"*64, receipt+40)
        self.feed(delay+2000, *task(2, delay+1300))
        self.assertFalse(self.feed(delay+4000, *task(4, delay+3420))["cases"])
        self.restart()
        db = self.reader.db
        updated = self.reader.only(self.feed(delay+5000, *failure(3, delay+2500, "readback")))
        self.assertEqual((updated["id"], updated["taken"], updated["review"]), (case, True, None))
        last = self.reader.view()["literary"]["lanes"][0]["last"]
        self.assertEqual((last["firstConfirmedAt"], last["takenAt"]), (receipt+3426, receipt+30))
        self.assertEqual(duty.status(db, case)[0]["receivedAt"], receipt)
        self.assertEqual(duty.tick(db, receiver.config, receipt+5100), 0)
        self.assertFalse(self.feed(delay+6000, *task(5, delay+5100))["cases"])
        self.assertEqual(duty.tick(db, receiver.config, receipt+6200), 1)
        self.assertFalse(self.feed(delay+7000, *failure(3, delay+2500, "readback"))["cases"])
        self.assertEqual(duty.tick(db, receiver.config, receipt+8000), 0)
        self.assertEqual([call[-1]["incidentState"] for call in receiver.calls], ["active", "recovered"])

    def test_one_new_weak_failure_cannot_borrow_the_resolved_burst(self):
        active = self.reader.only(self.feed(2000, *failure(1, 0, "stream"), *failure(2, 1300, "stream")))
        self.assertFalse(self.feed(5000, *task(3, 2100), *task(4, 3400))["cases"])
        self.restart()
        self.assertFalse(self.feed(6000, *failure(5, 5100, "stream"))["cases"])
        another = self.reader.only(self.feed(7000, *failure(6, 6300, "stream")))
        self.assertNotEqual(another["id"], active["id"])
        self.assertEqual(another["facts"][1]["value"], "2")

    def test_first_batch_cannot_pair_backfilled_tasks_across_missing_verification(self):
        result = self.feed(35000, *failure(1, 0), *task(2, 1200), *task(3, 2500, end="save"), *task(4, 34100))
        self.assertEqual(self.reader.only(result)["state"], "verifying")
        self.assertEqual(result["literary"]["lanes"][0]["last"]["firstConfirmedAt"], NOW+34106)
        self.assertFalse(self.feed(36000, *task(5, 35500))["cases"])

    def test_a_historical_failure_cannot_cancel_two_later_independent_passes(self):
        self.feed(1000, *failure(1, 0))
        self.assertFalse(self.feed(5000, *task(3, 2100), *task(4, 3400))["cases"])
        self.assertFalse(self.feed(6000, *failure(2, 1300, "readback"))["cases"])
        self.assertEqual(self.reader.view()["literary"]["lanes"][0]["last"]["closed"], NOW+5000)

    def test_completed_tasks_arriving_in_reverse_order_still_prove_recovery(self):
        self.feed(1000, *failure(1, 0))
        self.feed(4000, *task(3, 3400))
        self.restart()
        result = self.feed(5000, *task(2, 2100))
        self.assertFalse(result["cases"])
        last = result["literary"]["lanes"][0]["last"]
        self.assertEqual((last["firstConfirmedAt"], last["confirmedAt"], last["closed"]),
                         (NOW+2106, NOW+3406, NOW+5000))

    def test_a_late_success_must_follow_the_last_failure_and_not_overlap_the_other_pass(self):
        self.feed(1000, *failure(1, 0))
        self.feed(3000, *failure(3, 2100))
        self.feed(4000, *task(4, 3400))
        self.assertTrue(self.feed(5000, *task(2, 1300))["cases"])
        self.assertTrue(self.feed(6000, *task(5, 3398))["cases"])
        self.assertFalse(self.feed(7000, *task(6, 6300))["cases"])
