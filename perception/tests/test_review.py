from pathlib import Path
import re
from unittest.mock import patch

from perception import ledger, sources
from perception.analysis import HOUR
from perception.sources import BOARD, BOARDS, CATALOG, MAP
from perception.tests.test_incidents import LedgerFixture, NOW, direct, point, record, summary


class Review(LedgerFixture):
    def test_review_is_a_receipt_and_never_marks_recovery(self):
        case = self.only(self.disk(0))
        digest = "a" * 64
        with self.assertRaises(ValueError):
            ledger.review(self.db, case["id"], "alice", "tested", digest, NOW)
        ledger.take(self.db, case["id"], "alice", "monitor", NOW)
        with self.assertRaises(ValueError):
            ledger.review(self.db, case["id"], "bob", "tested", digest, NOW)
        for _ in range(2):
            ledger.review(self.db, case["id"], "alice", "tested", digest, NOW+2)
        self.assertEqual(self.only(self.view())["review"], "tested")
        self.assertNotIn(digest, repr(self.view()))
        r = self.only(self.disk(3))
        self.assertEqual((r["state"], r["review"]), ("warn", "tested"))
        self.assertEqual([e["kind"] for e in ledger.history(self.db, case["id"])], ["reviewed", "taken", "opened"])

    def test_timeline_records_first_warning_and_receipts_without_replaying_them(self):
        first = self.only(self.disk(0))
        ledger.take(self.db, first["id"], "private-a", "verify", NOW+1)
        ledger.take(self.db, first["id"], "private-a", "verify", NOW+2)
        ledger.review(self.db, first["id"], "private-a", "investigated", "a"*64, NOW+3)
        ledger.review(self.db, first["id"], "private-a", "investigated", "a"*64, NOW+4)
        shown = self.only(self.view())["trail"]
        self.assertEqual(shown, dict(firstState="warn", firstEvidence=first["evidence"],
                                     takenAt=NOW+1, reviewedAt=NOW+3))
        red = self.only(self.disk(5, 91))
        self.assertEqual(red["trail"], dict(shown, firstFailureAt=NOW+5))
        self.assertEqual(self.only(self.disk(7, 92))["trail"], red["trail"])
        self.assertNotIn("private-a", repr(self.view()))
        self.assertIn("88%", red["trail"]["firstEvidence"])
        self.assertIn("91%", red["evidence"])

    def test_lead_ends_at_first_failing_sample_not_the_time_we_processed_it(self):
        self.disk(0, 88)
        self.disk(2000, 89)
        urgent = self.only(self.disk(4000, 90, NOW+3123))
        self.assertEqual(urgent["trail"]["firstFailureAt"]-urgent["openedAt"], 3123)
        self.assertEqual(self.only(self.disk(8000, 91))["trail"]["firstFailureAt"], NOW+3123)

    def test_failure_without_a_prior_warning_has_no_lead(self):
        self.assertNotIn("firstFailureAt", self.only(self.disk(0, 91))["trail"])

    def test_increased_pressure_does_not_erase_ownership(self):
        first = self.only(self.disk(0))
        ledger.take(self.db, first["id"], "oncall", "verify", NOW)
        last = self.only(self.disk(1, 89))
        self.assertEqual(first["id"], last["id"])
        self.assertTrue(last["taken"])
        self.disk(2, 89)
        self.assertEqual([e["kind"] for e in ledger.history(self.db, first["id"])], ["escalated", "taken", "opened"])

    def test_zero_errors_does_not_override_a_partial_image_inventory(self):
        j = sources.janitor(dict(disk=dict(freeBytes=11000, totalBytes=100000, usedPercent=89),
            lastFullSweep=dict(at=NOW, errors=0, imageRetention=dict(
                scanStatus="partial", unknown=82, filesystem=dict(netAvailableBytesDelta=0)))))
        case = self.only(self.run_at(0, summary(point(value=89)), record("janitor", j)))
        self.assertIn("82 个镜像", case["evidence"])
        self.assertIn("未增加", case["evidence"])
        self.assertEqual(case["state"], "warn")

    def test_direct_pass_cannot_retire_red_monitor_while_cds_is_down(self):
        d = self.run_at(0, summary(point(CATALOG, 3, project=MAP, up=False, status="down")))
        first = self.only(d)
        for t in (1, 2, 3):
            r = self.run_at(t, record("overview", None, NOW+t, "transport"), direct(CATALOG, "pass", 0, NOW+t))
            self.assertEqual((self.only(r)["id"], self.only(r)["state"]), (first["id"], "gap"))
            self.assertIn(first["key"], [c["key"] for c in r["gaps"]])

    def test_partial_catalog_read_is_not_labeled_complete(self):
        r = {"fetchedAt": NOW, "publishedAt": NOW-49*HOUR}
        with patch.object(sources, "get_json", side_effect=[r] + [OSError()] * (len(BOARDS) - 1)):
            data = sources.catalog("https://example.invalid", NOW, 10)
        self.assertEqual((data["checked"], data["stale"], data["fetchOverdue"]), (1, 1, 0))
        self.assertEqual(data["total"], len(BOARDS))

    def test_public_catalog_agrees_with_the_active_map_catalog(self):
        source = Path(__file__).resolve().parents[2] / "prd-api/src/PrdAgent.Api/Services/ModelLeaderboard/ModelLeaderboardCatalog.cs"
        self.assertCountEqual(BOARDS, re.findall(r'new\("([a-z0-9-]+)"', source.read_text(encoding="utf-8")))

    def test_measured_coverage_beats_fallback_and_does_not_leak_diagnostics(self):
        direct_result = sources.map_health({"checks": {"leaderboard": [{
            "componentId": BOARD, "time": NOW+2, "status": "warn", "observedValue": 99,
            "coverage": dict(total=11, missing=0, stale=3, fetchOverdue=1, oldestAt=NOW-99*HOUR),
            "sync": dict(phase="completed", endedAt=NOW, sourceFailures=0, storageFailures=1, error="private"),
        }]}})
        row = point(BOARD, 90, project=MAP, limit=48, op="lte", up=False, status="down")
        case = self.only(self.run_at(3, summary(row), record("map", direct_result, NOW+2)))
        self.assertIn("3 个已过期", case["evidence"])
        self.assertIn("1 项存储异常", case["evidence"])
        self.assertNotIn("private", repr(direct_result))
        self.assertEqual(case["state"], "failed")
