"""Real operator review cases. Never let an unrelated green close an active signal."""

from perception import ledger, sources
from perception.__main__ import dispatch_sample, signature_of
from perception.analysis import HOUR, MINUTE
from perception.sources import BOARD, IMAGE, INSPECTION, MAP, WIDGET, WEBHOOK
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS, direct, point, record, summary

ROUTE = IMAGE + "default-route"


class Boundaries(LedgerFixture):
    def test_inspection_distinguishes_skipped_literary_work_from_a_failed_request(self):
        key = "core-business-48h"
        job = dict(id=key, enabled=True, intervalSeconds=48*3600, registeredAt=NOW-50*HOUR,
                   executor="未暴露 durable 运行面 private", checks=[
                       dict(id="F14", name="文学创作、保存与回读", outcome="skipped"),
                       dict(id="other", name="private", outcome="fail")])
        info = sources.inspections(dict(projectId=MAP, inspections=[job]))
        self.assertNotIn("private", repr(info))
        row = point(INSPECTION+key, 1, project=MAP, status="down", up=False)
        case = self.only(self.run_at(0, summary(row), record("inspections", info)))
        self.assertEqual(case["state"], "check")
        self.assertIn("执行环境不可用", case["evidence"])
        self.assertIn("跳过 1 项，包括文学创作、保存与回读", case["evidence"])

    def test_inactive_replica_does_not_imply_global_sync_failure(self):
        def sync(at, value):
            return record("map", {BOARD: dict(at=at, value=value, status="warn" if value > 48 else "pass",
                                             sync=dict(phase="inactive"))}, at)
        self.assertFalse(self.run_at(0, sync(NOW, 12))["cases"])
        case = self.only(self.run_at(1, sync(NOW+1, 51)))
        self.assertIn("本实例不负责同步", case["evidence"])
        self.assertIn("负责同步的实例", case["action"])

    def pair(self, tick, *members):
        rows = [point(ROUTE, int(red), NOW+t, target=target, project=MAP,
                      status="down" if red else "up", up=not red) for target, t, red in members]
        return self.run_at(tick, summary(*rows, at=NOW+tick))

    def test_each_failed_target_needs_two_distinct_successes(self):
        case = self.only(self.pair(1, ("A", 1, True), ("B", 1, True)))
        self.only(self.pair(3, ("A", 2, False), ("B", 3, False)))
        still = self.only(self.pair(4, ("A", 4, False), ("B", 3, False)))
        self.assertEqual((still["id"], still["state"]), (case["id"], "verifying"))
        self.assertFalse(any(c["id"] == case["id"] for c in
                         self.pair(5, ("A", 4, False), ("B", 5, False))["cases"]))

    def test_unaffected_sibling_is_not_a_recovery_dependency(self):
        case = self.only(self.pair(1, ("A", 1, True), ("B", 1, False)))
        self.assertEqual(self.only(self.pair(2, ("A", 2, False), ("B", 1, False)))["state"], "verifying")
        r = self.pair(3, ("A", 3, False), ("B", 1, False))
        self.assertNotIn(case["id"], [c["id"] for c in r["cases"]])

    def test_missing_a_cannot_hide_a_new_b_failure_in_the_projection(self):
        first = self.only(self.pair(3, ("A", 3, True), ("B", 1, False)))
        self.pair(4, ("B", 2, True))
        next_case = self.only(self.view())
        self.assertEqual((first["id"], "failed", ["B"]), (next_case["id"], next_case["state"], next_case["targetIds"]))
        for i in (5, 6):
            self.assertEqual(self.only(self.pair(i, ("B", i, False)))["state"], "gap")

    def test_monitor_red_remains_visible_when_direct_pass_arrived_first(self):
        self.run_at(1, direct(ROUTE, "pass", 0, NOW+1))
        result = self.pair(2, ("A", 0, True))
        self.assertEqual((result["red"], self.only(result)["state"]), (1, "verifying"))

    def test_new_disconnect_with_no_handoff_retires_previous_review(self):
        old = point(WIDGET, 1, up=False, status="down")
        def logs(t):
            return record("streams", dict(count=t, reset=t, truncated=False, last=NOW+t, peak=t), NOW+t)
        first = self.only(self.run_at(1, summary(old), logs(1)))
        ledger.take(self.db, first["id"], "ops", "monitor", NOW+2)
        ledger.review(self.db, first["id"], "ops", "tested", "b"*64, NOW+3)
        self.assertEqual(self.only(self.run_at(4, logs(1)))["review"], "tested")
        self.assertIsNone(self.only(self.run_at(5, logs(5)))["review"])
        self.assertEqual(ledger.history(self.db, first["id"])[0]["kind"], "escalated")

    def test_green_sibling_cannot_overwrite_or_resolve_red_target(self):
        bad = point(ROUTE, 1, project=MAP, target="red", status="down", up=False)
        good = point(ROUTE, 0, project=MAP, target="green")
        for i, rows in enumerate(((bad, good), (good, bad))):
            result = self.run_at(i, summary(*rows, at=NOW+i))
            case = self.only(result)
            self.assertEqual((result["red"], case["state"], case["targetIds"]), (1, "failed", ["red"]))
        for i in (2, 3):
            result = self.run_at(i, summary(dict(good, at=NOW+i), at=NOW+i))
            self.assertEqual((self.only(result)["state"], self.only(result)["id"]), ("gap", case["id"]))
        for i in (4, 5):
            result = self.run_at(i, summary(dict(good, at=NOW+i), dict(good, target="red", at=NOW+i), at=NOW+i))
            self.assertEqual(any(c["id"] == case["id"] for c in result["cases"]), i == 4)

    def test_prior_pass_that_has_expired_before_restart_never_counts(self):
        first = self.only(self.disk(0, 91))
        self.assertEqual(self.only(self.disk(1, 80))["state"], "verifying")
        self.db.close()
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.db.close)
        elapsed = 4 * MINUTE
        again = self.only(self.disk(elapsed, 80))
        self.assertEqual((first["id"], again["state"]), (again["id"], "verifying"))
        self.assertIn("gap", [e["detail"].get("state") for e in ledger.history(self.db, first["id"])])
        self.assertFalse(any(c["id"] == first["id"] for c in self.disk(elapsed+1, 80)["cases"]))

    def test_new_failure_during_monitor_recovery_is_explicit(self):
        self.run_at(0, summary(point(ROUTE, 1, project=MAP, status="down", up=False)))
        recovering = point(ROUTE, 0, project=MAP, at=NOW+1, status="down", up=True)
        data = self.run_at(2, summary(recovering, at=NOW+1), direct(ROUTE, "fail", 1, NOW+2))
        case = self.only(data)
        self.assertEqual((case["state"], case["observedAt"]), ("failed", NOW+2))
        self.assertNotIn("通过", case["evidence"])

    def test_map_503_reports_check_not_outage_and_requires_two_new_successes(self):
        d = self.run_at(0, record("map", None, NOW, "http-503"))
        gap = next(c for c in d["cases"] if c["key"] == "source.map")
        self.assertEqual(gap["state"], "gap")
        self.assertIn("HTTP 503", gap["evidence"])
        self.assertIn("就绪检查", gap["action"])
        next_cases = self.run_at(1, record("map", None, NOW+1, "http-503-private"))["cases"]
        self.assertNotIn("private", repr(next_cases))
        self.assertNotIn("HTTP 503", next(c for c in next_cases if c["id"] == gap["id"])["evidence"])
        first = self.run_at(2, direct(ROUTE, "pass", 1, NOW+2))
        self.assertEqual(next(c for c in first["cases"] if c["id"] == gap["id"])["state"], "verifying")
        second = self.run_at(3, direct(ROUTE, "pass", 1, NOW+3))
        self.assertFalse(any(c["id"] == gap["id"] for c in second["cases"]))

    def test_unusable_map_observation_reports_source_gap(self):
        d = self.run_at(0, direct(ROUTE, "unknown", 0, NOW))
        self.assertIn("source.map", {c["key"] for c in d["gaps"]})

    def test_sync_failure_warns_before_the_next_daily_sync_would_be_too_late(self):
        row = point(BOARD, 25, project=MAP, limit=48, op="lte")
        def observation(at, age, errors=11, ended=NOW):
            return record("map", {BOARD:dict(at=at, status="pass", value=age,
                sync=dict(phase="completed", ended=ended, source=errors, storage=0, other=0))}, at)
        d = self.run_at(0, summary(row), observation(NOW, 25))
        case = self.only(d)
        self.assertEqual((d["red"], case["state"]), (0, "warn"))
        self.assertIn("11 项来源异常", case["evidence"])
        self.assertIn("48", case["evidence"])
        self.assertEqual(self.only(self.run_at(1, observation(NOW+1, 2, 0, NOW+1)))["state"], "verifying")
        self.assertFalse(any(c["id"] == case["id"] for c in self.run_at(2, observation(NOW+2, 2, 0, NOW+1))["cases"]))
        self.assertFalse(any(c["key"] == case["key"] for c in
                         self.run_at(3, observation(NOW+3, 25, 11, NOW-30*HOUR))["cases"]))

    def test_review_is_historical_after_escalation(self):
        first = self.only(self.disk(0))
        ledger.take(self.db, first["id"], "ops", "monitor", NOW+1)
        ledger.review(self.db, first["id"], "ops", "tested", "a"*64, NOW+2)
        red = self.only(self.disk(3, 91))
        self.assertIsNone(red["review"])
        self.assertTrue(red["taken"])
        self.assertIn("reviewed", [e["kind"] for e in ledger.history(self.db, red["id"])])
        ledger.review(self.db, first["id"], "ops", "tested", "b"*64, NOW+4)
        self.assertEqual(self.only(self.view())["review"], "tested")

    def test_late_corroboration_updates_one_case_without_reopening(self):
        sample = point(WIDGET, 1, up=False, status="down")
        initial = self.only(self.run_at(0, summary(sample)))
        log = sources.streams(dict(logs=[dict(ts=NOW+2, status=503, layer="forwarder",
                    path="/_cds/api/branches/stream", error=dict(code="ECONNRESET"))]))
        self.run_at(3, record("streams", log, NOW+3))
        self.run_at(5, record("handoffs", [[NOW+1, NOW+4]], NOW+5))
        self.run_at(6, record("handoffs", [[NOW+1, NOW+4]], NOW+6))
        events = ledger.history(self.db, initial["id"])
        self.assertEqual(sum(e["kind"] == "opened" for e in events), 1)
        self.assertEqual(sum("自更新" in e["detail"].get("evidence", "") for e in events), 1)

    def test_active_dispatch_elsewhere_prevents_false_archive_claim(self):
        active = dict(projectId="another", lastDeployDispatchSource="webhook",
            lastDeployDispatchStatus="failed", lastDeployDispatchAt=NOW-400)
        archived = dict(active, projectId=MAP, archive=dict(archivedAt=NOW-200))
        stats = sources.dispatch({"branches": [archived, active]}, PROJECTS, NOW)
        self.assertNotIn("another", repr(stats))
        d = self.run_at(0, summary(point(WEBHOOK, 1, status="down", up=False)), record("dispatch", stats))
        self.assertNotIn("归档", self.only(d)["title"])

    def test_live_dispatch_reopens_review_without_losing_archive_history(self):
        old = dict(projectId=MAP, lastDeployDispatchSource="webhook", lastDeployDispatchStatus="failed",
                   lastDeployDispatchAt=NOW-50, archive=dict(archivedAt=NOW-10))
        def sample(t, *active):
            stats = sources.dispatch(dict(branches=[old, *active]), PROJECTS, NOW+t)
            return record("dispatch", stats, NOW+t)
        first = self.only(self.run_at(0, summary(point(WEBHOOK, 1, status="down", up=False)), sample(0)))
        self.assertIn("归档", first["title"])
        ledger.take(self.db, first["id"], "ops", "monitor", NOW+1)
        ledger.review(self.db, first["id"], "ops", "tested", "b"*64, NOW+2)
        row = dict(old, archive=None, lastDeployDispatchAt=NOW+3, lastDeployDispatchError="结果不明")
        live = self.only(self.run_at(4, sample(4, row)))
        self.assertEqual((live["id"], live["review"], live["taken"]), (first["id"], None, True))
        self.assertEqual((live["sampledAt"], live["recheckedAt"]), (NOW, NOW+4))
        ledger.review(self.db, first["id"], "ops", "incomplete", "c"*64, NOW+5)
        self.assertEqual(self.only(self.run_at(6, sample(6, row)))["review"], "incomplete")
        denied = dict(row, lastDeployDispatchError="HTTP 507 磁盘冻结 private")
        hit = self.only(self.run_at(7, sample(7, denied)))
        self.assertIsNone(hit["review"])
        self.assertIn("1 项活跃派发明确因磁盘冻结", hit["evidence"])
        self.assertNotIn("private", repr(hit))
        ledger.review(self.db, first["id"], "ops", "incomplete", "d"*64, NOW+8)
        another = dict(denied, lastDeployDispatchAt=NOW+9)
        self.assertIsNone(self.only(self.run_at(10, sample(10, another)))["review"])

    def test_new_count_waits_for_current_branch_evidence_and_does_not_change_owner(self):
        def sampled(delta, value, up=False):
            return summary(point(WEBHOOK, value, status="down", up=up, at=NOW+delta), at=NOW+delta)
        old = dict(active=1, archived=1, archived507=1, diskBlocked=1, lastActiveAt=NOW-2)
        initial = self.only(self.run_at(0, sampled(0, 2), record("dispatch", old)))
        ledger.take(self.db, initial["id"], "ops", "verify", NOW+1)
        ledger.review(self.db, initial["id"], "ops", "incomplete", "f"*64, NOW+2)
        update = sampled(3, 1)
        self.assertEqual(dispatch_sample(update), NOW+3)
        self.assertEqual(dispatch_sample(summary(*update["data"]["rows"], at=NOW+5)), NOW+3)
        self.assertIsNone(dispatch_sample(summary(point(WEBHOOK, 0, empty=True))))
        self.assertIsNone(dispatch_sample(summary(point(WEBHOOK, 0, project=MAP))))
        fresh = self.only(self.run_at(3, update))
        self.assertIn("早于", fresh["evidence"])
        self.assertEqual(fresh["facts"], [])
        self.assertNotIn("活跃", fresh["title"])
        for field in ("activeDispatch", "activeBlocked", "lastFailureAt"):
            self.assertNotIn(field, fresh)
            self.assertNotIn(field, self.view()["cases"][0])
            self.assertEqual(fresh["previousDispatch"][field], initial[field])
        self.assertEqual(fresh["previousDispatch"]["checkedAt"], NOW)
        self.assertEqual(signature_of(fresh), signature_of(dict(initial, taken=True, review="incomplete")))
        unchanged = self.only(self.run_at(3, record("dispatch", old, NOW+3)))
        self.assertEqual(unchanged["review"], "incomplete")
        check = self.only(self.run_at(4, record("dispatch", dict(old, active=0, diskBlocked=0), NOW+4)))
        self.assertIn("归档", check["title"])
        self.assertEqual((check["id"], check["taken"], check["review"]), (initial["id"], True, "incomplete"))
        latest = self.only(self.run_at(5, sampled(5, 0, True)))
        self.assertEqual(latest["state"], "verifying")
        self.assertNotIn("受阻", latest["title"])
        self.assertIn("确认恢复", latest["evidence"])

    def test_missing_monitor_and_pending_recovery_do_not_reuse_dispatch_counts(self):
        row = point(WEBHOOK, 1, status="down", up=False)
        old = dict(active=1, archived=0, diskBlocked=1, lastActiveAt=NOW-2)
        first = self.only(self.run_at(0, summary(row), record("dispatch", old)))
        empty = self.only(self.run_at(1, summary(at=NOW+1)))
        returned = self.only(self.run_at(2, summary(point(WEBHOOK, 0, at=NOW+2), at=NOW+2)))
        for card in (empty, returned):
            self.assertEqual(card["id"], first["id"])
            self.assertNotIn("受阻", card["title"])
            self.assertNotIn("activeDispatch", card)
            self.assertNotIn("activeBlocked", card)
            self.assertNotIn("lastFailureAt", card)
            self.assertEqual(card["previousDispatch"]["activeDispatch"], 1)

    def test_dispatch_history_survives_unknown_and_recovery_without_repeat_escalation(self):
        row = point(WEBHOOK, 1, status="down", up=False)
        info = dict(active=1, archived=0, diskBlocked=1, lastActiveAt=NOW-2)
        first = self.only(self.run_at(0, summary(row), record("dispatch", info)))
        ledger.take(self.db, first["id"], "ops", "monitor", NOW+1)
        ledger.review(self.db, first["id"], "ops", "tested", "a"*64, NOW+2)
        for i, (state, params) in enumerate([
            ("gap", dict(status="unknown", up=True)),
            ("verifying", dict(status="down", up=True)),
            ("gap", dict(status="down", up=False, empty=True)),
            ("verifying", dict(status="up", up=True))]):
            n = 3+i*2
            waiting = self.only(self.run_at(n, summary(dict(row, at=NOW+n, **params), at=NOW+n)))
            self.assertEqual((waiting["state"], waiting["review"]), (state, "tested"))
            self.assertNotIn("受阻", waiting["title"])
            self.assertEqual(waiting["previousDispatch"]["activeBlocked"], 1)
            at = NOW+n+1
            again = self.only(self.run_at(n+1, summary(dict(row, at=at), at=at), record("dispatch", info, at)))
            self.assertEqual((again["id"], again["review"]), (first["id"], "tested"))
        hit = self.only(self.run_at(13, record("dispatch", dict(info, lastActiveAt=NOW+12), NOW+13)))
        self.assertIsNone(hit["review"])

    def test_fresh_dispatch_can_precede_monitor_down_and_does_not_hide_input_gap(self):
        row = point(WEBHOOK, 0, at=NOW)
        self.assertFalse(any(c["key"] == row["target"] for c in self.run_at(0, summary(row))["cases"]))
        for i, delta in enumerate(({}, {"status": "down"}, {"empty": True, "value": None}, {"unavailable": True})):
            t = NOW + 2*i
            stats = dict(active=1, archived=1, diskBlocked=1, lastActiveAt=t+1)
            d = self.run_at(2*i+1, summary(dict(row, at=t, **delta), at=t), record("dispatch", stats, t+1))
            case = self.only(d)
            self.assertEqual((case["state"], case["observedAt"]), ("check", t+1))
            self.assertEqual(bool(case.get("inputGap")), i >= 2)
            self.assertNotIn("None", case["evidence"])
        self.assertEqual(self.only(self.run_at(9, summary(dict(row, at=NOW+9), at=NOW+9)))["state"], "verifying")

    def test_new_failure_stream_survives_recovery_silence_and_parent_failure(self):
        for i, changes in enumerate((dict(status="down"), dict(empty=True),
                                     dict(status="unknown"), dict(parent="collector"))):
            at = NOW+100*i
            parent = point("collector", at=at, target="collector", collection=True, status="down", up=False)
            item = point(WIDGET, 0, at, **changes)
            logs = dict(count=2, reset=1, truncated=False, last=at+1, peak=2)
            d = self.run_at(100*i+2, summary(parent, item, at=at), record("streams", logs, at+2))
            case = next(c for c in d["cases"] if c["key"] == item["target"])
            self.assertEqual((case["state"], case["observedAt"]), ("check", at+1))
            self.assertIn("2 次", case["evidence"])
