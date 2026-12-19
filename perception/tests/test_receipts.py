"""Inspection freshness, accepted notification and human receipt are distinct observations."""

from perception import ledger, receipts, sources
from perception.__main__ import signature_of
from perception.analysis import HOUR
from perception.sources import INSPECTION, MAP
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS, point, record, summary

CORE = "core-business-48h"
MODELS = "active-models-48h"


def job(at, outcome="failed", name=CORE, *, notice_at=None, evidence=True, denial=True, checked=None):
    return dict(id=name, enabled=True, intervalSeconds=48 * 3600, registeredAt=NOW - 65 * HOUR,
                receivedAt=at, lastCompletedAt=at, executor="未暴露 durable 运行面 private",
                checks=[dict(id="F31", outcome="fail" if denial else "unknown",
                             checkedAt=checked or at, result="通知目标未获授权 private"),
                        dict(id="F14", name="文学创作、保存与回读", outcome="skipped")],
                notification=dict(channel="private", recipient="private", policy="private", outcome=outcome,
                                  at=at if notice_at is None else notice_at,
                                  evidenceUrl="https://example.invalid/private" if evidence else ""))


def records(t, *jobs):
    clean = sources.inspections(dict(projectId=MAP, inspections=list(jobs)))
    return record("inspections", clean, NOW+t)


def fresh(t, *names):
    return summary(point(value=60, at=NOW+t), *(point(INSPECTION+n, 0, NOW+t, project=MAP)
                   for n in names or (CORE,)), at=NOW+t)


class ReceiptTests(LedgerFixture):
    def scoped(self, t, payload):
        info = sources.inspections(dict(projectId=MAP, inspections=[payload]), receipts.key_for(self.db))
        result = record("inspections", info, NOW+t)
        data = self.run_at(t, fresh(t), result)
        route = info[INSPECTION+payload["id"]]["notice"].get("route")
        if route:
            self.assertNotIn(route, repr(data))
            self.assertNotIn(route, repr(self.view()))
        return data

    def test_another_target_or_channel_cannot_confirm_recovery_even_after_restart(self):
        first = self.only(self.scoped(0, job(NOW)))
        self.db.close()
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.db.close)
        for i, change in enumerate([dict(recipient="private2"), dict(channel="private2"),
                                    dict(recipient=""), dict(channel="")], 1):
            other = job(NOW+i, "accepted", denial=False)
            other["notification"].update(change)
            case = self.only(self.scoped(i, other))
            self.assertEqual((case["id"], case["state"]), (first["id"], "check"))
        matched = self.only(self.scoped(6, job(NOW+5, "accepted", denial=False)))
        self.assertEqual(matched["state"], "verifying")
        self.assertIn("受理回执", matched["evidence"])
        self.assertIn("未验证设备送达", matched["evidence"])
        self.assertNotIn("失败", matched["title"])
        self.assertFalse(self.run_at(7, fresh(7))["cases"])
        history = ledger.history(self.db, first["id"])
        self.assertIn("未验证设备送达", history[0]["detail"]["evidence"])
        self.assertNotIn("private", repr(history))

    def test_each_failed_route_needs_its_own_acceptance(self):
        self.scoped(0, job(NOW))
        second = job(NOW+1)
        second["notification"]["channel"] = "private-2"
        self.assertEqual(self.only(self.scoped(1, second))["noticeCount"], 2)
        self.assertEqual(self.only(self.scoped(2, job(NOW+2, "accepted")))["noticeCount"], 1)
        self.assertEqual(self.only(self.run_at(3, fresh(3)))["state"], "check")
        accepted = job(NOW+4, "accepted")
        accepted["notification"]["channel"] = "private-2"
        self.assertEqual(self.only(self.scoped(5, accepted))["state"], "verifying")
        self.assertFalse(self.run_at(6, fresh(6))["cases"])

    def test_later_routine_acceptance_without_a_new_failure_never_opens_a_recovery(self):
        first = self.only(self.scoped(0, job(NOW)))
        self.scoped(80, job(NOW+70, "accepted"))
        self.assertFalse(self.run_at(160, fresh(160))["cases"])
        t = 48 * HOUR + 70
        for n in (t, t+1):
            d = self.run_at(n, fresh(n-15), records(n, job(NOW+n, "accepted")))
            self.assertFalse(d["cases"])
        self.assertEqual(ledger.history(self.db, first["id"])[0]["kind"], "closed")
        # New runner results, but only an older failed notification is replayed.
        previous = job(NOW+t+2, notice_at=NOW)
        self.assertFalse(self.run_at(t+2, fresh(t+2), records(t+2, previous))["cases"])
        actual = self.only(self.scoped(t+3, job(NOW+t+3)))
        self.assertNotEqual(first["id"], actual["id"])

    def test_later_receipts_do_not_restart_confirmation_or_mix_route_causes(self):
        self.scoped(0, job(NOW))
        second = job(NOW+1, denial=False)
        second["notification"]["recipient"] = "private-2"
        mixed = self.only(self.scoped(1, second))
        self.assertIn("其中", mixed["evidence"])
        second = job(NOW+2, "accepted")
        second["notification"]["recipient"] = "private-2"
        self.scoped(2, second)
        self.assertEqual(self.only(self.scoped(4, job(NOW+3, "accepted")))["state"], "verifying")
        self.assertFalse(self.scoped(5, job(NOW+5, "accepted"))["cases"])

    def test_retrying_the_same_report_without_a_delivery_timestamp_does_not_page_again(self):
        payload = job(NOW)
        del payload["notification"]["at"]
        first = self.only(self.scoped(0, payload))
        ledger.take(self.db, first["id"], "ops", "verify", NOW+1)
        ledger.review(self.db, first["id"], "ops", "tested", "f"*64, NOW+2)
        before = self.only(self.view())
        after = self.only(self.scoped(5, dict(payload, receivedAt=NOW+5)))
        self.assertEqual((after["review"], signature_of(after)), ("tested", signature_of(before)))

    def test_valid_clock_skew_becomes_visible_at_event_time_without_resubmission(self):
        self.assertFalse(self.scoped(0, job(NOW, notice_at=NOW+60_000))["cases"])
        case = self.only(self.run_at(60_000, fresh(60_000)))
        self.assertEqual((case["state"], case["noticeFailedAt"]), ("check", NOW+60_000))

    def test_future_failure_cannot_hide_an_open_failure_or_lose_its_owner(self):
        first = self.only(self.scoped(0, job(NOW)))
        ledger.take(self.db, first["id"], "ops", "verify", NOW+1)
        ledger.review(self.db, first["id"], "ops", "incomplete", "f"*64, NOW+2)
        later = job(NOW+300_000, notice_at=NOW+480_000, denial=False)
        self.scoped(300_000, later)
        self.db.close()
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.db.close)
        for t in [360_000, 420_000, 480_000, 540_000]:
            c = self.only(self.run_at(t, fresh(t)))
            self.assertEqual((c["id"], c["taken"], c["state"]), (first["id"], True, "check"))
            self.assertEqual(c["noticeFailedAt"], NOW if t < 480_000 else NOW+480_000)
            self.assertEqual(c["noticeDenied"], t < 480_000)
            self.assertEqual(c["review"], "incomplete" if t < 480_000 else None)
        self.assertNotIn("closed", [h["kind"] for h in ledger.history(self.db, first["id"])])

    def test_future_acceptance_cannot_replace_a_current_receipt(self):
        first = self.only(self.scoped(0, job(NOW)))
        self.assertEqual(self.only(self.scoped(10, job(NOW+10, "accepted")))["state"], "verifying")
        newer = job(NOW+20, "accepted", notice_at=NOW+180_000)
        current = self.only(self.scoped(20, newer))
        self.assertEqual((current["noticeAcceptedAt"], current["state"]), (NOW+10, "verifying"))
        self.assertFalse(self.run_at(30, fresh(30))["cases"])
        self.assertFalse(self.run_at(180_000, fresh(180_000))["cases"])
        self.assertEqual(ledger.history(self.db, first["id"])[0]["kind"], "closed")

    def test_out_of_order_skewed_attempts_mature_separately_without_new_inspection_samples(self):
        first = self.only(self.scoped(0, job(NOW)))
        self.scoped(1, job(NOW+1, "accepted", notice_at=NOW+100))
        self.scoped(2, job(NOW+2, notice_at=NOW+60))
        self.scoped(3, job(NOW+3, "accepted", notice_at=NOW+40))
        self.assertEqual(self.only(self.run_at(40, fresh(40)))["noticeAcceptedAt"], NOW+40)
        retry = self.only(self.run_at(60, fresh(60)))
        self.assertEqual((retry["id"], retry["noticeFailedAt"]), (first["id"], NOW+60))
        self.assertEqual(self.only(self.run_at(100, fresh(100)))["noticeAcceptedAt"], NOW+100)
        self.assertEqual(self.only(self.run_at(101, fresh(101)))["state"], "verifying")
        self.assertFalse(self.run_at(102, fresh(102))["cases"])

    def test_quiet_tick_releases_duplicate_attempts_once_and_failure_wins_a_tie(self):
        attempt = NOW+90_000
        self.scoped(0, job(NOW, notice_at=attempt, denial=False))
        self.scoped(1, job(NOW+1, notice_at=attempt, checked=attempt))
        self.scoped(2, job(NOW+2, "accepted", notice_at=attempt))
        def queued():
            return self.db.execute("SELECT COUNT(*) FROM inspection_attempts").fetchone()[0]
        self.assertEqual(queued(), 2)
        self.assertFalse(ledger.report(self.db, PROJECTS, attempt)["cases"])
        self.assertEqual(queued(), 2)
        case = self.only(self.run_at(90_000))
        self.assertEqual((case["state"], case["noticeDenied"], case["noticeCount"]), ("check", True, 1))
        self.assertEqual(queued(), 0)
        again = self.only(self.run_at(91_000))
        self.assertEqual(again["id"], case["id"])
        self.assertEqual(len(ledger.history(self.db, case["id"])), 1)

    def test_the_same_monitor_id_bound_to_a_different_task_cannot_close_the_old_one(self):
        first = self.only(self.scoped(0, job(NOW)))
        for i in (1, 2, 3):
            other = fresh(i, MODELS)
            other["data"]["rows"][1]["target"] = first["targetIds"][0]
            case = self.only(self.run_at(i, other, records(i, job(NOW+i, "accepted", MODELS))))
            self.assertEqual((case["id"], case["state"]), (first["id"], "gap"))

    def test_later_overdue_inspection_invalidates_a_delivery_only_review_once(self):
        payload = dict(job(NOW), intervalSeconds=60)
        first = self.only(self.scoped(0, payload))
        ledger.take(self.db, first["id"], "ops", "monitor", NOW+1)
        ledger.review(self.db, first["id"], "ops", "tested", "a"*64, NOW+2)
        stages = [self.only(self.scoped(t, payload)) for t in (10, 65_000, 365_000, 430_000)]
        self.assertEqual([c["inspectionStage"] for c in stages], ["current", "soon", "overdue", "overdue"])
        self.assertEqual([c["review"] for c in stages], ["tested", "tested", None, None])
        self.assertEqual(len({signature_of(c) for c in stages}), 3)
        self.assertTrue(all(c["id"] == first["id"] and c["taken"] for c in stages))

    def test_upgrade_preserves_the_existing_owner_and_approval(self):
        first = self.only(self.scoped(0, job(NOW)))
        ledger.take(self.db, first["id"], "ops", "monitor", NOW+1)
        ledger.review(self.db, first["id"], "ops", "incomplete", "d"*64, NOW+2)
        with self.db:
            self.db.execute("UPDATE cases SET signal=?,card=json_set(card,'$.key',?) WHERE id=?",
                            (*first["targetIds"], *first["targetIds"], first["id"]))
            self.db.execute("PRAGMA user_version=1")
        self.db.close()
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.db.close)
        current = self.only(self.scoped(3, job(NOW)))
        self.assertEqual((current["id"], current["taken"], current["review"]), (first["id"], True, "incomplete"))

    def test_delivery_failure_visible_before_the_inspection_is_overdue_without_leaking_recipient(self):
        source = records(1, job(NOW))
        result = self.run_at(1, fresh(1), source)
        case = self.only(result)
        self.assertEqual((result["red"], case["state"]), (0, "check"))
        self.assertIn("通知目标未获授权", case["evidence"])
        self.assertNotIn("送达成功", case["evidence"])
        self.assertEqual(case["facts"][-1]["value"], "目标未授权")
        self.assertNotIn("private", repr([source, self.view(), ledger.history(self.db, case["id"])]))

    def test_same_overdue_signal_holds_both_findings_without_crossing_inspections(self):
        old = NOW - 60 * HOUR
        rows = [point(INSPECTION+n, 1, project=MAP, up=False, status="down") for n in (CORE, MODELS)]
        report = self.run_at(1, summary(*rows, point(value=60)), records(1, job(old), job(old, name=MODELS)))
        self.assertEqual((report["red"], len(report["cases"])), (2, 2))
        for case in report["cases"]:
            self.assertIn("回填逾期", case["title"])
            self.assertIn("执行环境不可用", case["evidence"])
            self.assertIn("通知", case["evidence"])
            self.assertEqual("未获授权" in case["evidence"], case["key"].endswith(CORE))
            self.assertLessEqual(len(case["facts"]), 3)

    def test_timeout_and_new_green_reports_without_receipt_cannot_hide_the_original_failure(self):
        first = self.only(self.run_at(0, fresh(0), records(0, job(NOW))))
        for t in range(1, 53):
            current = self.only(self.run_at(t, fresh(t), records(t, job(NOW+t, "not-triggered", denial=False))))
            self.assertEqual((current["id"], current["state"]), (first["id"], "check"))
        self.db.close()
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.db.close)
        for i, invalid in enumerate([record("inspections", None, NOW+53, "timeout"),
                                     records(54, job(NOW+54, "accepted", evidence=False)),
                                     records(55, job(NOW+55, "accepted", notice_at=NOW-1)),
                                     records(56, job(NOW+56, "accepted", notice_at=0)),
                                     records(57, job(NOW+57, "unknown"))], start=53):
            c = self.only(self.run_at(i, fresh(i), invalid))
            self.assertEqual((c["id"], c["state"]), (first["id"], "check"))
        self.assertEqual(len(ledger.history(self.db, first["id"])), 1)

    def test_an_accepted_event_only_allows_two_later_independent_checks(self):
        original = self.only(self.run_at(0, fresh(0), records(0, job(NOW))))
        one = self.only(self.run_at(1, fresh(1), records(1, job(NOW+1, "accepted", denial=False))))
        self.assertEqual(one["id"], original["id"])
        self.assertIn("未验证设备送达", one["evidence"])
        for t in (2, 3):
            report = self.run_at(t, fresh(2), records(t, job(NOW+t, "not-triggered", denial=False)))
            self.assertEqual(self.only(report)["state"], "verifying")
        self.assertFalse(self.run_at(4, fresh(4), records(4, job(NOW)))["cases"])

    def test_receipt_in_another_inspection_does_not_clear_and_the_next_failure_needs_review(self):
        first = self.only(self.run_at(0, fresh(0), records(0, job(NOW, denial=False))))
        ledger.take(self.db, first["id"], "ops", "monitor", NOW+1)
        ledger.review(self.db, first["id"], "ops", "incomplete", "c"*64, NOW+2)
        before = self.only(self.run_at(3, fresh(3), records(3, job(NOW+3, "accepted", MODELS))))
        self.assertEqual(before["review"], "incomplete")
        later = self.only(self.run_at(4, fresh(4), records(4, job(NOW+4))))
        self.assertEqual((later["id"], later["taken"], later["review"]), (first["id"], True, None))
        self.assertNotEqual(signature_of(before), signature_of(later))
        self.assertEqual(signature_of(later), signature_of(self.only(self.run_at(5, fresh(5)))))

    def test_unrelated_rejection_or_no_attempt_does_not_invent_a_denied_target(self):
        for i, outcome in enumerate(("not-triggered", "unknown", "accepted")):
            self.assertFalse(self.run_at(i, fresh(i), records(i, job(NOW+i, outcome)))["cases"])
        current = self.only(self.run_at(3, fresh(3), records(3, job(NOW+3, checked=NOW-1000))))
        self.assertNotIn("授权", current["evidence"])
