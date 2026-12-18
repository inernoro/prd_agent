import json
import tempfile
import unittest
from pathlib import Path

from perception import ledger
from perception.analysis import HOUR, MINUTE, analyze
from perception.sources import BOARD, CATALOG, CDS, DISK, IMAGE, INSPECTION, MAP, WEBHOOK, WIDGET, overview

NOW = 1797623185000
PROJECTS = (CDS, MAP)


def point(key=DISK, value=88, at=NOW, *, project=CDS, status="up", up=True, **extra):
    return dict(dict(project=project, component=key, target="monitor@" + key, interval=300,
                     parent="", collection=False, at=at, status=status, up=up, unavailable=False,
                     empty=False, value=value, limit=90 if key == DISK else 0, op="lt" if key == DISK else "eq",
                     code=200), **extra)


def record(source, data, at=NOW, outcome="ok"):
    return dict(source=source, started=at-1, at=at, outcome=outcome, data=data)


def summary(*rows, at=NOW):
    return record("overview", dict(rows=list(rows), at=at, stale=False), at)


def direct(key, status, value, at):
    return record("map", {key: dict(status=status, value=value, at=at)}, at)


class LedgerFixture(unittest.TestCase):
    def setUp(self):
        self.temporaries = tempfile.TemporaryDirectory()
        self.path = Path(self.temporaries.name)
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.temporaries.cleanup)
        self.addCleanup(self.db.close)

    def run_at(self, elapsed, *records):
        return ledger.report(self.db, PROJECTS, NOW + elapsed, records=records, path=self.path)

    def only(self, report, title=None):
        cases = [c for c in report["cases"] if not c["key"].startswith("source.") and (not title or c["title"] == title)]
        self.assertEqual(len(cases), 1, cases)
        return cases[0]

    def disk(self, elapsed, value=88, sampled=None):
        at = NOW + elapsed
        return self.run_at(elapsed, summary(point(value=value, at=sampled or at, up=value<90,
            status="up" if value<90 else "down"), at=at))

    def view(self):
        return json.loads((self.path / "view/perception.json").read_text())


class Cases(LedgerFixture):
    def test_warn_before_red_ack_and_restart(self):
        d = self.disk(0)
        self.assertEqual(d["red"], 0)
        case = self.only(d)
        self.assertEqual(case["state"], "warn")
        self.assertIn("2 个百分点", case["evidence"])
        for _ in range(2):
            ledger.take(self.db, case["id"], "duty-a", "monitor", NOW+1)
        with self.assertRaises(ValueError):
            ledger.take(self.db, case["id"], "duty-b", "monitor", NOW+1)
        other = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(other.close)
        updated = self.only(ledger.report(other, PROJECTS, NOW+2))
        self.assertTrue(updated["taken"])
        red = self.only(self.disk(3, 91))
        self.assertEqual((red["id"], red["state"]), (case["id"], "failed"))
        events = ledger.history(other, case["id"])
        self.assertEqual([e["kind"] for e in events], ["changed", "taken", "opened"])
        self.assertNotIn("duty-a", json.dumps(self.view()))

    def test_immediate_ack_does_not_refresh_view_expiration(self):
        case = self.only(self.disk(0))
        before = self.view()
        ledger.take(self.db, case["id"], "duty-a", "monitor", NOW+8)
        self.assertTrue(self.only(self.view())["taken"])
        self.assertEqual(self.view()["expiresAt"], before["expiresAt"])

    def test_repeated_good_cannot_close_and_previous_incident_cannot_reopen(self):
        first = self.only(self.disk(0, 91))
        self.assertEqual(self.only(self.disk(1, 71))["state"], "verifying")
        self.assertEqual(self.only(self.disk(2, 71, NOW+1))["state"], "verifying")
        self.disk(3, 71)
        self.assertEqual(ledger.history(self.db, first["id"])[0]["kind"], "closed")
        self.assertFalse(any(c["key"] == first["key"] for c in self.disk(4, 91, NOW)["cases"]))
        self.assertNotEqual(self.only(self.disk(5, 91))["id"], first["id"])

    def test_absence_clears_recovery_streak_and_is_recorded(self):
        key = IMAGE + "default-route"
        first = self.only(self.run_at(0, direct(key, "fail", 1, NOW)))
        self.run_at(1, direct(key, "pass", 0, NOW+1))
        lost = self.run_at(2, direct(BOARD, "pass", 26, NOW+2))
        self.assertEqual(self.only(lost)["state"], "gap")
        self.assertTrue(lost["gaps"])
        self.assertEqual(ledger.history(self.db, first["id"])[0]["detail"]["state"], "gap")
        self.assertEqual(self.only(self.run_at(3, direct(key, "pass", 0, NOW+3)))["state"], "verifying")
        self.assertFalse(self.run_at(4, direct(key, "pass", 0, NOW+4))["cases"])

    def test_new_map_reading_outweighs_old_green(self):
        key = IMAGE + "default-route"
        data = self.run_at(1, summary(point(key, 0, project=MAP)), direct(key, "fail", 1, NOW+1))
        case = self.only(data)
        self.assertIn("当前值 1", case["evidence"])
        self.assertEqual(case["observedAt"], NOW+1)
        self.assertEqual(self.only(self.run_at(2, direct(key, "pass", 0, NOW+2)))["state"], "verifying")
        self.assertFalse(any(c["id"] == case["id"] for c in self.run_at(3, direct(key, "pass", 0, NOW+3))["cases"]))

    def test_stream_resets_newer_than_rollup(self):
        log = record("streams", dict(count=19, reset=18, truncated=False, last=NOW+9000), NOW+10000)
        for i in range(2):
            result = self.run_at(10000+i, summary(point(WIDGET, 0, at=NOW+i), at=NOW+10000+i), log)
            case = self.only(result)
            self.assertEqual(case["state"], "check")
            self.assertIn("19", case["evidence"])
            self.assertEqual(case["observedAt"], NOW+9000)
            self.assertEqual((case["sampledAt"], case["recheckedAt"]), (NOW+i, NOW+10000))

    def test_partial_coverage_not_green(self):
        self.disk(0, 92)
        expired = ledger.report(self.db, PROJECTS, NOW + HOUR)
        self.assertIsNone(expired["sourceAt"])
        self.assertEqual(self.only(expired)["state"], "gap")
        self.assertNotEqual(self.only(self.view())["state"], "gap")

    def test_initial_failure_no_traffic_and_collection_failure(self):
        task = point(WEBHOOK, 1, up=False, status="unknown")
        signal = self.only(self.run_at(0, summary(task)))
        self.assertEqual(signal["state"], "check")
        down = point("collector", 1, at=NOW+2, status="down", up=False, collection=True)
        child = dict(task, parent=down["target"], status="down")
        result = self.run_at(2, summary(down, child, at=NOW+2))
        self.assertEqual(result["red"], 2)
        self.assertEqual([c["key"] for c in result["cases"] if c["state"] == "failed"], [down["target"]])
        self.assertEqual([c["id"] for c in result["cases"] if c["key"] == task["target"]], [signal["id"]])

    def test_map_outage_and_cds_outage_honor_one_signal(self):
        d = self.run_at(0, summary(point(CATALOG, 3, project=MAP, up=False, status="down")))
        first = self.only(d)
        outage = record("overview", None, NOW+1, "http-503")
        cases = self.run_at(2, outage, direct(CATALOG, "fail", 3, NOW+2))
        case = self.only(cases)
        self.assertEqual(case["id"], first["id"])
        self.assertEqual(case["targetIds"], first["targetIds"])
        self.assertEqual(case["state"], "failed")
        self.assertIsNone(cases["sourceAt"])
        self.assertTrue(cases["gaps"])

    def test_static_sweep_without_new_event(self):
        key = INSPECTION + "active-models-48h"
        row = point(key, 0, project=MAP, interval=300)
        log = record("inspections", {key:dict(due=NOW+6*MINUTE, checked=27, failed=0, unknown=27, received=NOW)})
        d = self.run_at(0, summary(row), log)
        self.assertFalse(any(c["key"] == row["target"] for c in d["cases"]))
        self.assertEqual(self.only(self.run_at(2*MINUTE))["state"], "warn")
        late = self.only(self.run_at(7*MINUTE, summary(dict(row, at=NOW+7*MINUTE), at=NOW+7*MINUTE)))
        self.assertEqual(late["state"], "check")
        self.assertIn("未知", late["evidence"])

    def test_sample_count_zero_not_first_failure(self):
        target = dict(id="one", projectId=CDS, environment="production", status="unknown",
                      overviewIncluded=True, intervalSeconds=60, sampleCount=0, lastSample=dict(up=False, t=NOW))
        view = overview(dict(generatedAt=NOW, targets=[target]), PROJECTS)
        data = analyze({"overview": record("overview", view)}, (CDS,), NOW, ledger.TTL)
        self.assertIn("quiet", [c["state"] for c in data["cards"]])
        self.assertNotIn("warn", [c["state"] for c in data["cards"]])
