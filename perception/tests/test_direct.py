"""An independent MAP probe and a CDS subscription can disagree across a restart."""

from perception import ledger
from perception.analysis import MINUTE
from perception.sources import BOARD, CATALOG, IMAGE, MAP, map_health
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS, direct, point, record, summary


def monitor(t, red=False, component=CATALOG):
    opts = dict(op="lte", limit=48) if component == BOARD else {}
    row = point(component, 3 if red else 0, NOW+t, target="catalog", project=MAP, up=not red,
                status="down" if red else "up", **opts)
    return summary(point(value=60, at=NOW+t), row, at=NOW+t)


def probe(t, red=False):
    return direct(CATALOG, "fail" if red else "pass", 3 if red else 0, NOW+t)


def image_window(t, requests, failures, duration):
    def check(name, value, status):
        return dict(componentId=IMAGE + name, observedValue=value, observedUnit="count", time=NOW+t, status=status)
    items = [
        check("requests", requests, "pass" if requests else "warn"),
        check("recent-outcomes", failures, "fail" if failures else "pass" if requests else "warn"),
        {**check("latency", duration, "pass" if duration and duration <= 180000 else "warn"),
         "cds:monitor": dict(op="lte", value=180000, field="observedValue")},
    ]
    return record("map", map_health(dict(checks={"image": items})), NOW+t)


class ImageEvidence(LedgerFixture):
    def test_legacy_red_count_and_absent_measurements_are_quiet_not_a_business_outage(self):
        count = point(IMAGE + "requests", 0, project=MAP, status="down", up=False, op="gt")
        report = self.run_at(0, summary(point(value=60), count), image_window(0, 0, 0, None))
        self.assertEqual(report["red"], 1)
        self.assertFalse(report["cases"])
        self.assertEqual({c["title"] for c in report["quiet"]}, {"生图调用量", "生图调用结果", "生图响应耗时"})

    def test_query_error_is_one_gap_on_old_and_new_map_never_three_failures(self):
        first = self.only(self.run_at(0, image_window(0, 0, -1, 0)))
        self.assertEqual((first["state"], first["title"]), ("gap", "生图日志采集缺口"))
        rows = [
            point(IMAGE + "requests", None, NOW+1, project=MAP, status="down", up=False, op="gt"),
            point(IMAGE + "recent-outcomes", None, NOW+1, project=MAP, empty=True, status="unknown", up=False),
            point(IMAGE + "latency", None, NOW+1, project=MAP, empty=True, status="unknown", up=False),
        ]
        current = self.run_at(1, summary(point(value=60), *rows, at=NOW+1), image_window(1, None, None, None))
        self.assertEqual((self.only(current)["id"], len(current["gaps"])), (first["id"], 1))
        self.assertEqual(len(current["quiet"]), 2)

    def test_no_successful_duration_cannot_clear_latency_or_hide_request_failures(self):
        latency = point(IMAGE + "latency", 0, project=MAP, op="lte", limit=180000)
        current = self.run_at(0, summary(point(value=60), latency), image_window(0, 2, 2, None))
        self.assertEqual(self.only(current)["title"], "生图调用结果")
        self.assertEqual([q["title"] for q in current["quiet"]], ["生图响应耗时"])
        for t in [1, 2]:
            self.assertEqual(self.only(self.run_at(t, image_window(t, 0, 0, None)))["state"], "gap")

    def test_duration_alarm_uses_contract_limit_and_requires_measured_recovery(self):
        first = self.only(self.run_at(0, image_window(0, 3, 0, 180001)))
        self.assertEqual((first["title"], first["state"]), ("生图响应耗时", "failed"))
        self.assertIn("180000", first["evidence"])
        for t in [1, 2]:
            case = self.only(self.run_at(t, image_window(t, 1, 0, None)))
            self.assertEqual((case["state"], case["id"]), ("gap", first["id"]))
        self.assertEqual(self.only(self.run_at(3, image_window(3, 1, 0, 180000)))["state"], "verifying")
        self.assertFalse(self.run_at(4, image_window(4, 1, 0, 150))["cases"])


class IndependentInputs(LedgerFixture):
    def test_publisher_reports_one_collection_incident_with_or_without_cds(self):
        key = "literary.publisher"

        def publisher(t, failed):
            check = dict(componentId=key, time=NOW+t, observedValue=int(failed),
                         status="fail" if failed else "pass", output="private directory")
            return record("map", map_health({"checks": {"literary:publisher": [check]}}), NOW+t)

        first = self.only(self.run_at(0, publisher(0, True)))
        self.assertEqual((first["key"], first["state"]), ("map.literary.publisher", "failed"))
        self.assertNotIn("private", str(first))
        joined = self.only(self.run_at(20, monitor(20, True, key), publisher(20, True)))
        self.assertEqual((joined["id"], joined["title"]), (first["id"], "文学创作信号发布中断"))
        self.assertIn("磁盘", joined["action"])
        self.assertIn("采集", joined["evidence"])
        self.assertEqual(self.only(self.run_at(40, monitor(40, False, key), publisher(40, False)))["state"],
                         "verifying")
        self.assertFalse(self.run_at(60, monitor(60, False, key), publisher(60, False))["cases"])

    def test_cds_rejoins_with_green_but_the_direct_fault_is_still_present(self):
        first = self.only(self.run_at(0, record("overview", None, NOW, "transport"), probe(0, True)))
        ledger.take(self.db, first["id"], "ops", "verify", NOW+1)
        ledger.review(self.db, first["id"], "ops", "investigated", "a"*64, NOW+2)
        for t in (3, 4, 5):
            result = self.run_at(t, monitor(t))
            self.assertEqual(result["red"], 0)
            case = self.only(result)
            self.assertEqual((case["id"], case["taken"], case["review"]), (first["id"], True, "investigated"))
            self.assertEqual((case["state"], case["observedAt"]), ("failed", NOW))
            self.assertIn("MAP", case["evidence"])
            self.assertEqual(case["targetIds"], ["catalog"])
        self.assertEqual(self.only(self.run_at(6, probe(6)))["state"], "verifying")
        self.assertEqual(self.only(self.run_at(7, monitor(7)))["state"], "verifying")
        self.assertFalse(self.run_at(8, probe(8))["cases"])

    def test_newer_or_same_instant_cds_green_cannot_mask_a_direct_failure_arriving_late(self):
        self.run_at(1, monitor(1))
        first = self.only(self.run_at(2, probe(0, True)))
        self.assertEqual(first["state"], "failed")
        same_time = self.only(self.run_at(3, monitor(3), probe(3, True)))
        self.assertEqual((same_time["state"], same_time["id"]), ("failed", first["id"]))
        self.assertEqual(self.only(self.run_at(4, monitor(4), probe(3, True)))["id"], first["id"])

    def test_consumers_cannot_reuse_the_other_sources_confirmation(self):
        first = self.only(self.run_at(0, monitor(0, True), probe(0, True)))
        for t in (1, 2, 3):
            self.assertEqual(self.only(self.run_at(t, monitor(t), probe(1)))["id"], first["id"])
        self.assertEqual(self.only(self.view())["targetIds"], ["catalog"])
        self.assertFalse(self.run_at(4, probe(4))["cases"])
        self.assertNotIn("/map", repr(ledger.history(self.db, first["id"])))
        self.assertNotIn("_samples", repr(self.view()))

    def test_cds_recovery_requires_two_new_cds_samples_even_as_map_keeps_passing(self):
        first = self.only(self.run_at(0, monitor(0, True), probe(0, True)))
        self.assertEqual(self.only(self.run_at(1, monitor(1), probe(1)))["state"], "verifying")
        for t in (2, 3):
            self.assertEqual(self.only(self.run_at(t, probe(t)))["id"], first["id"])
        self.assertFalse(self.run_at(4, monitor(4))["cases"])

    def test_missing_or_stale_direct_input_stops_confirmation(self):
        first = self.only(self.run_at(0, probe(0, True)))
        self.run_at(1, probe(1))
        lost = self.only(self.run_at(2, monitor(2), record("map", None, NOW+2, "transport")))
        self.assertEqual(lost["state"], "gap")
        self.assertIn("MAP", lost["evidence"])
        self.assertEqual(self.only(self.run_at(3, monitor(3), probe(3)))["state"], "verifying")
        self.db.close()
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.db.close)
        t = 16 * MINUTE
        self.assertEqual(self.only(self.run_at(t, monitor(t), probe(t)))["id"], first["id"])
        self.assertFalse(self.run_at(t+1, probe(t+1))["cases"])

    def test_board_warning_crossing_the_limit_cannot_be_erased_by_a_later_cds_green(self):
        data = self.run_at(1, monitor(1, component=BOARD), direct(BOARD, "warn", 74, NOW))
        case = self.only(data)
        self.assertEqual((data["red"], case["state"], case["observedAt"]), (0, "failed", NOW))
        self.assertIn("模型榜", case["title"])

    def test_a_healthy_direct_observation_does_not_turn_a_forecast_into_a_recovery(self):
        row = point(BOARD, 45, project=MAP, limit=48, op="lte", interval=6 * 3600)
        case = self.only(self.run_at(1, summary(row), direct(BOARD, "pass", 45, NOW+1)))
        self.assertEqual((case["state"], case["title"]), ("warn", "模型榜即将过期"))
        self.assertIn("下次采样", case["evidence"])
        self.assertNotIn("上次失败", case["evidence"])

    def test_corroboration_adds_a_confirmation_clock_without_invalidating_the_existing_review(self):
        first = self.only(self.run_at(0, monitor(0, True)))
        ledger.take(self.db, first["id"], "ops", "business", NOW+1)
        ledger.review(self.db, first["id"], "ops", "tested", "b"*64, NOW+2)
        corroborated = self.only(self.run_at(3, probe(3, True)))
        self.assertEqual((corroborated["id"], corroborated["review"]), (first["id"], "tested"))
        for t in (4, 5):
            self.assertEqual(self.only(self.run_at(t, monitor(t), probe(4)))["state"], "verifying")
        self.assertFalse(self.run_at(6, probe(6))["cases"])

    def test_direct_only_incident_from_before_separate_clocks_cannot_be_closed_by_cds(self):
        first = self.only(self.run_at(0, probe(0, True)))
        with self.db:
            self.db.execute("DELETE FROM confirmations WHERE id=?", (first["id"],))
        for t in (1, 2):
            case = self.only(self.run_at(t, monitor(t), record("map", None, NOW+t, "timeout")))
            self.assertEqual((case["id"], case["state"]), (first["id"], "gap"))

    def test_a_new_fault_on_the_slower_source_survives_the_other_sources_later_clock(self):
        for slow, fast in ((probe, monitor), (monitor, probe)):
            for affected in (True, False):
                for restart in (False, True):
                    with self.subTest(slow=slow.__name__, affected=affected, restart=restart):
                        with self.db:
                            self.db.execute("DELETE FROM cases")
                            self.db.execute("DELETE FROM samples")
                        first = self.only(self.run_at(10, slow(10, affected), fast(10, True)))
                        self.run_at(20, slow(20), fast(20))
                        self.assertFalse(self.run_at(50, slow(30), fast(50))["cases"])
                        if restart:
                            self.db.close()
                            self.db = ledger.open_db(self.path, PROJECTS)
                            self.addCleanup(self.db.close)
                        # Collected later, stamped before the other source's last successful reading.
                        late = dict(slow(40, True), started=NOW+59, at=NOW+60)
                        new = self.only(self.run_at(60, late))
                        self.assertNotEqual(new["id"], first["id"])
                        self.assertEqual(new["id"], self.only(self.run_at(70, fast(70)))["id"])

    def test_replaying_a_reading_before_its_own_last_confirmation_does_not_reopen(self):
        self.run_at(10, probe(10, True), monitor(10, True))
        self.run_at(20, probe(20), monitor(20))
        self.assertFalse(self.run_at(50, probe(30), monitor(50))["cases"])
        self.assertFalse(self.run_at(60, dict(probe(19, True), started=NOW+59, at=NOW+60))["cases"])

    def test_direct_probe_freshness_is_independent_of_the_subscriptions_interval(self):
        first = self.only(self.run_at(0, probe(0, True)))
        for t in (59_000, 180_011, 240_000):
            primary = monitor(t)
            primary["data"]["rows"][1]["interval"] = 60
            current = self.only(self.run_at(t, primary))
            self.assertEqual((current["id"], current["state"]), (first["id"], "failed"))
        lost = record("overview", None, NOW+255_000, "timeout")
        self.assertEqual(self.only(self.run_at(255_000, lost))["state"], "failed")
        self.assertEqual(self.only(self.run_at(16 * MINUTE, monitor(16 * MINUTE)))["state"], "gap")
