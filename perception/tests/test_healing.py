import json

from perception import ledger, healing, literary
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS, record
from perception.tests.test_literary import task


class ReaderHealing(LedgerFixture):
    def read(self, elapsed, outcome="ok", **extra):
        sample = record("literary", {"count": 0}, NOW + elapsed, outcome)
        self.run_at(elapsed, dict(sample, **extra))
        return self.view()["literary"]["activity"]["runs"]

    def test_two_distinct_reads_required_and_restart_preserves_progress(self):
        first = self.read(0, "timeout")[0]
        self.assertIsNone(first["retry"])
        self.assertEqual(self.read(0), [first])
        self.assertIsNone(self.read(100)[0]["closed"])
        self.run_at(150)
        self.assertEqual(self.view()["literary"]["activity"]["runs"][0]["attempts"], 1)
        self.db.close()
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.db.close)
        self.assertEqual(self.read(200), [dict(opened=NOW, last=NOW+200, attempts=2, issue="timeout",
                                               retry=NOW+99, first=NOW+100, closed=NOW+200)])
        self.assertEqual(self.read(300)[0]["closed"], NOW+200)
        self.assertEqual(self.read(literary.WINDOW+201), [])

    def test_interruptions_restart_verification_and_never_clear_lost_history(self):
        self.read(0, "invalid", issue="access")
        self.read(10)
        partial = self.read(20, "partial", issue="loss")[0]
        self.assertIsNone(partial["first"])
        self.assertIsNone(self.read(30)[0]["closed"])
        later = self.read(30+healing.FRESH_MS+1)[0]
        self.assertIsNone(later["closed"])
        self.assertEqual(later["issue"], "loss")
        self.assertIsNotNone(self.read(50+healing.FRESH_MS)[0]["closed"])
        self.assertEqual(len(self.read(60+healing.FRESH_MS, "missing")), 2)
        self.assertEqual(self.view()["cases"], [])

    def test_superseded_remote_cursor_cannot_count_as_a_retry(self):
        self.read(0, "timeout")
        before = self.read(10, before=("unknown", 0, 0), cursor=("other", 1, 0))
        self.assertEqual(before[0]["attempts"], 0)
        self.assertIsNone(before[0]["first"])

    def test_grid_preserves_tasks_not_just_latest_events_and_never_exposes_keys(self):
        records = [literary.parse(json.dumps(e), NOW+5000)
                   for n in range(1, 1004) for e in task(n, n)]
        self.read(5000, events=records)
        grid = self.view()["literary"]["activity"]["tasks"]
        self.assertEqual(len(grid), 1000)
        self.assertEqual([r["task"] for r in grid[:2]], [22, 29])
        self.assertTrue(all(t["complete"] and len(t["samples"]) == 7 for t in grid))
        self.assertNotIn("%032x" % 1000, json.dumps(grid))
        self.assertLess((self.path / "view/perception.json").stat().st_size, 1024*1024)
        self.read(6000, events=records)
        self.assertEqual(self.view()["literary"]["activity"]["tasks"], grid)

    def test_big_overview_retains_incidents_even_when_grid_wont_fit(self):
        data = self.run_at(0)
        data["literary"]["activity"] = {"tasks": ["x"*(1024*1024)]}
        ledger.publish(self.path, data)
        self.assertNotIn("activity", self.view()["literary"])
        self.assertIn("activity", data["literary"])

    def test_trigger_is_exact_even_for_simultaneous_events_and_is_preserved_after_closure(self):
        def collect(sets, elapsed):
            data = [literary.parse(json.dumps(e), NOW+elapsed) for batch in sets for e in batch]
            self.read(elapsed, events=data)
            return self.view()["literary"]

        traces = [list(task(k, 0, fail="stream", reason="interrupted", end="stream")) for k in [2, 1, 3]]
        result = collect(traces, 20)
        case_id = result["lanes"][0]["last"]["id"]
        self.assertIsNone(result["lanes"][0]["last"]["takenAt"])
        ledger.take(self.db, case_id, "duty", "verify", NOW+21)
        # Keys 1 and 2 form the quorum. Key 2 was ingested first, key 3 was concurrent.
        for current in (result, collect([task(4, 21), task(5, 32)], 42)):
            matches = [t["task"] for t in current["activity"]["tasks"] if t.get("incident") == case_id]
            self.assertEqual(matches, [1])
        confirmed = current["lanes"][0]["last"]
        self.assertEqual(confirmed["takenAt"], NOW+21)
        self.assertEqual(confirmed["firstConfirmedAt"], NOW+27)
        self.assertEqual(confirmed["confirmedAt"], NOW+38)
        self.assertIsNotNone(confirmed["closed"])
        self.read(literary.WINDOW + 100)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM literary_triggers").fetchone()[0], 0)

    def test_missing_server_verification_even_if_readback_is_present(self):
        data = [literary.parse(json.dumps(e), NOW+15) for e in task(1, 0) if e["stage"] != "verify"]
        self.read(15, events=data)
        self.assertNotIn("gapAt", self.view()["literary"]["activity"]["tasks"][0])
        self.run_at(30004)
        self.assertEqual(self.view()["literary"]["activity"]["tasks"][0]["gapAt"], NOW+30004)
        self.assertEqual(self.view()["cases"], [])  # a blind spot must not page the user
        self.read(30005, events=[literary.parse(json.dumps(e), NOW+30005) for e in task(1, 0)])
        self.assertNotIn("gapAt", self.view()["literary"]["activity"]["tasks"][0])

    def test_local_reader_rechecks_once_then_resumes_and_caps_failures(self):
        reader = healing.LocalRecheck()
        self.assertEqual(reader.delay("ok"), 15)
        self.assertEqual([reader.delay("missing") for _ in range(5)], [2, 4, 8, 15, 15])
        self.assertEqual(reader.delay("ok"), 4)
        self.assertEqual(reader.delay("ok"), 15)

    def test_clock_rewind_cannot_reopen_an_already_closed_episode(self):
        self.read(0, "timeout")
        self.read(10)
        self.read(20)
        with self.db:
            healing.observe(self.db, dict(at=NOW, started=NOW-1, outcome="missing"))
        self.assertEqual(len(healing.recent(self.db, NOW+30, literary.WINDOW)), 1)

    def test_offline_exercise_matches_the_isolated_run_and_has_no_real_identifiers(self):
        from pathlib import Path
        from perception.tests.healing_exercise import recording, encode, OUTPUT, MANUAL
        rows = recording()
        self.assertEqual(len(rows), 1000)
        self.assertEqual(encode(rows), (Path(__file__).resolve().parents[2] / OUTPUT).read_text("utf8"))
        for row in rows:
            self.assertIn(len(row[0]), (4, 7))
            self.assertEqual(row[0], sorted(row[0]))
            self.assertTrue(all(isinstance(at, int) for at in row[0]))
            if len(row) > 1 and row[1] != "unseen":
                kind, opened, retry, first, closed = row[1]
                if kind in MANUAL:
                    self.assertEqual((retry, first, closed), (None, None, None))
                else:
                    self.assertTrue(opened < retry < first < closed)
