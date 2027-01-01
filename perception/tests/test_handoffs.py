from types import SimpleNamespace
from unittest.mock import patch

from perception import __main__ as worker, ledger, sources
from perception.analysis import HOUR
from perception.sources import WIDGET
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS, point, record, summary


def receipt(at=NOW, **extra):
    return dict(dict(ts=at, timingVersion=2, readyAt=at+8000, handoffMs=8000, status="success",
                     actor="private", steps=["private"]), **extra)


def error(at, code="ECONNRESET"):
    return dict(ts=at, path="/_cds/api/branches/stream?branch=private",
                layer="forwarder", status=503, error={"code": code, "message": "private"})


class TestHandoffs(LedgerFixture):
    def test_watch_follows_a_new_handoff_once_and_keeps_periodic_fallback(self):
        # Drive the real scheduler on a virtual clock. Forwarder reads can overlap
        # the small handoff-history read or finish after their own deadline.
        def watch(delay, once=False):
            starts, inbox = [], []
            now = 0

            class ClockQueue:
                def put(self, msg):
                    result, at = msg
                    lag = delay if result["source"] == "streams" and at == 0 else 0
                    inbox.append((at+lag, result))

                def get(self, timeout):
                    nonlocal now
                    if inbox and min(row[0] for row in inbox) <= now + timeout:
                        index = min(range(len(inbox)), key=lambda i: inbox[i][0])
                        now, result = inbox.pop(index)
                        return result, now
                    now += timeout
                    raise worker.Empty

            def read(name, *_args, **_kwargs):
                at = NOW + round(now*1000)
                if name == "streams":
                    starts.append(now)
                    return record(name, sources.streams(dict(logs=[])), at)
                rows = [receipt(NOW-45_000), receipt(NOW+47_000), receipt(NOW+47_000),
                        receipt(NOW+111_000), receipt(NOW+125_000, pendingReady=True)]
                return record(name, sources.handoffs(dict(records=rows), at), at)

            def immediate(*, target, args, **_kwargs):
                return SimpleNamespace(start=lambda: target(*args))

            with patch.object(worker, "Queue", ClockQueue), patch.object(worker, "Thread", immediate), \
                    patch.object(worker, "collect", read), patch.object(worker, "signal") as signal, \
                    patch.object(worker, "time", SimpleNamespace(monotonic=lambda: now)), \
                    patch.object(worker, "clock", lambda: NOW + round(now*1000)), \
                    patch.object(worker, "channels", return_value=["streams", "handoffs"]):
                for _ in worker.readings(PROJECTS, SimpleNamespace(diagnose=True, timeout=15), once=once):
                    if now >= 750:
                        break
                if once:
                    signal.signal.assert_not_called()
            return starts

        # The second receipt closes at 119s. Wait for 2s of log settlement.
        self.assertEqual([0, 60, 121, 721], watch(0))
        self.assertEqual([0, 75, 121, 721], watch(75))
        self.assertEqual([0, 130, 730], watch(130))
        self.assertEqual([0], watch(0, once=True))

    def test_disconnect_between_passes_invalidates_recovery_in_any_arrival_order(self):
        for i, order in enumerate(("before", "together", "after")):
            base = 100*i
            def observation(t, failed=False):
                at = NOW+base+t
                return summary(point(WIDGET, int(failed), at=at, up=not failed,
                                     status="down" if failed else "up"), at=at)
            initial = self.only(self.run_at(base, observation(0, True)))
            ledger.take(self.db, initial["id"], "ops", "verify", NOW+base+1)
            ledger.review(self.db, initial["id"], "ops", "tested", "a"*64, NOW+base+2)
            self.only(self.run_at(base+3, observation(3)))
            stream = sources.streams(dict(logs=[error(NOW+base+4)]))
            if order == "before":
                self.run_at(base+5, record("streams", stream, NOW+base+5))
                d = self.run_at(base+6, observation(6))
            elif order == "together":
                d = self.run_at(base+6, observation(6), record("streams", stream, NOW+base+6))
            else:
                self.run_at(base+6, observation(6))
                d = self.run_at(base+7, record("streams", stream, NOW+base+7))
            c = self.only(d)
            self.assertEqual((c["state"], c["id"], c["taken"], c["review"]),
                             ("verifying", initial["id"], True, None), order)
            self.assertEqual(self.only(self.run_at(base+8))["state"], "verifying")
            self.assertNotIn(initial["id"], [c["id"] for c in self.run_at(base+9, observation(9))["cases"]])
            self.assertNotIn(initial["id"], [c["id"] for c in self.run_at(base+10)["cases"]])

    def test_late_green_summary_cannot_hide_a_newer_failure_lost_by_upstream(self):
        stream = sources.streams(dict(logs=[error(NOW+1)]))
        self.run_at(2, record("overview", None, NOW+2, "timeout"), record("streams", stream, NOW+2))
        self.run_at(3, record("streams", sources.streams(dict(logs=[])), NOW+3))
        c = self.only(self.run_at(4, summary(point(WIDGET, 0), at=NOW+4)))
        self.assertEqual((c["state"], c["lastFailureAt"]), ("check", NOW+1))
        self.assertIn("本次查询返回 0 次", c["evidence"])
        again = self.only(self.run_at(5, record("handoffs", [[NOW, NOW+2]], NOW+5)))
        self.assertEqual(again["bursts"], [dict(at=NOW, count=1)])
        self.assertEqual((again["id"], again["observedAt"]), (c["id"], NOW+1))

    def test_delayed_failure_after_recheck_timeout_invalidates_earlier_receipt(self):
        first = sources.streams(dict(logs=[error(NOW+1)]))
        red = summary(point(WIDGET, 1, at=NOW+10, status="down", up=False), at=NOW+10)
        c = self.only(self.run_at(10, red, record("streams", first, NOW+10)))
        ledger.take(self.db, c["id"], "ops", "verify", NOW+11)
        ledger.review(self.db, c["id"], "ops", "tested", "a"*64, NOW+12)
        self.run_at(13, record("streams", None, NOW+13, "timeout"))
        self.assertEqual(self.only(self.run_at(14, record("streams", first, NOW+14)))["review"], "tested")
        self.run_at(15, record("streams", None, NOW+15, "timeout"))
        later = sources.streams(dict(logs=[error(NOW+2)]))
        self.assertIsNone(self.only(self.run_at(16, record("streams", later, NOW+16)))["review"])

    def test_rolling_counts_survive_pruning_restart_and_overlapping_queries(self):
        rows = [error(NOW+1), error(NOW+1), error(NOW+1, "other"), error(NOW+20)]
        sample = point(WIDGET, 4, up=False, status="down", interval=21600)
        stream = sources.streams(dict(logs=rows))
        c = self.only(self.run_at(25, summary(sample), record("streams", stream, NOW+25),
                                  record("handoffs", [[NOW, NOW+10]], NOW+25)))
        ledger.take(self.db, c["id"], "ops", "verify", NOW+26)
        ledger.review(self.db, c["id"], "ops", "incomplete", "a"*64, NOW+27)
        # Simulate a database from before the rolling index.
        with self.db:
            self.db.execute("DROP TABLE stream_evidence")
            self.db.execute("PRAGMA user_version=0")
        self.db.close()
        self.db = ledger.open_db(self.path, PROJECTS)
        self.addCleanup(self.db.close)
        fragment = sources.streams(dict(logs=rows[:1]))
        for t in range(30, 81):
            d = self.only(self.run_at(t, record("streams", fragment, NOW+t)))
            self.assertEqual((d["id"], d["review"], d["lastFailureAt"]), (c["id"], "incomplete", NOW+20))
        self.assertIn("本次查询返回 1 次", d["evidence"])
        self.assertIn("账本去重后至少 4 次", d["evidence"])
        self.assertEqual((d["bursts"], d["unmatched"]), ([dict(at=NOW, count=3)], 1))
        self.assertEqual(ledger.latest(self.db)["streams"]["data"]["count"], 1)
        self.assertNotIn("private", repr(ledger.stream_window(self.db, NOW+81)))
        # Repeating the full query must not escalate or inflate totals.
        self.assertEqual(self.only(self.run_at(82, record("streams", stream, NOW+82)))["review"], "incomplete")
        self.assertEqual(ledger.stream_window(self.db, NOW+6*HOUR+1)["count"], 4)
        self.assertEqual(ledger.stream_window(self.db, NOW+6*HOUR+2)["count"], 1)
        self.run_at(6*HOUR+21)
        self.assertEqual(self.db.execute("SELECT count(*) FROM stream_evidence").fetchone()[0], 0)

    def test_historical_evidence_cannot_promote_missing_data_or_block_a_new_pass(self):
        raw = sources.streams(dict(logs=[error(NOW+1)]))
        first = self.only(self.run_at(2, summary(point(WIDGET, 1, status="down", up=False)),
                                     record("streams", raw, NOW+2), record("handoffs", [[NOW, NOW+1]], NOW+2)))
        missing = self.only(self.run_at(3, record("streams", None, NOW+3, "transport")))
        self.assertNotIn("bursts", missing)
        self.assertIn("原采样 1 次", missing["evidence"])
        self.assertNotIn("账本", missing["evidence"])
        empty = record("streams", sources.streams(dict(logs=[])), NOW+4)
        self.assertEqual(self.only(self.run_at(4, empty))["bursts"], first["bursts"])
        def good(t):
            return summary(point(WIDGET, 0, at=NOW+t), at=NOW+t)
        self.assertEqual(self.only(self.run_at(5, good(5)))["state"], "verifying")
        self.assertNotIn(first["id"], [c["id"] for c in self.run_at(6, good(6))["cases"]])

    def test_untrusted_dates_and_superseded_queries_cannot_enter_the_window(self):
        self.run_at(5, record("streams", sources.streams(dict(logs=[error(NOW-6*HOUR), error(NOW+5006)])), NOW+5))
        self.run_at(7, record("streams", sources.streams(dict(logs=[error(NOW+1)])), NOW+2))
        self.assertEqual(ledger.stream_window(self.db, NOW+7)["count"], 0)

    def test_small_clock_skew_waits_for_event_time_and_new_multiplicity_invalidates_review(self):
        single = sources.streams(dict(logs=[error(NOW+501)]))
        before = self.run_at(2, summary(point(WIDGET, 0)), record("streams", single, NOW+2))
        self.assertFalse(any(c["key"].endswith(WIDGET) for c in before["cases"]))
        c = self.only(self.run_at(502))
        self.assertEqual(c["lastFailureAt"], NOW+501)
        ledger.take(self.db, c["id"], "ops", "verify", NOW+503)
        ledger.review(self.db, c["id"], "ops", "tested", "a"*64, NOW+504)
        repeated = sources.streams(dict(logs=[error(NOW+501)]*2))
        changed = self.only(self.run_at(505, record("streams", repeated, NOW+505)))
        self.assertIsNone(changed["review"])
        self.assertEqual(changed["lastFailureCount"], 2)

    def test_too_many_failures_still_produce_readable_evidence(self):
        stream = sources.streams(dict(logs=[error(NOW+1)]*5000))
        sample = point(WIDGET, 5000, status="down", up=False)
        self.run_at(4, summary(sample), record("streams", stream, NOW+4))
        more = sources.streams(dict(logs=[error(NOW+2)]))
        c = self.only(self.run_at(5, record("streams", more, NOW+5), record("handoffs", [[NOW, NOW+4]], NOW+5)))
        self.assertIn("至少 5001 次", c["evidence"])
        self.assertNotIn("bursts", c)

    def test_link_does_not_hide_failures_or_leak_log_fields(self):
        r = [error(NOW-1), error(NOW+1), error(NOW+1), error(NOW+9876, "UPSTREAM"),
             error(NOW+10000), error(NOW+18000, "OTHER")]
        # Duplicate handoffs or repeated failures in the same millisecond must not inflate totals.
        window = sources.handoffs({"records": [receipt(), receipt(), receipt(NOW+10000)]}, NOW+20000)
        stream = sources.streams(dict(logs=r))
        self.assertNotIn("private", repr((stream, window)))
        old = point(WIDGET, value=19, status="down", up=False)
        d = self.run_at(20000, summary(old), record("streams", stream, NOW+20000),
                        record("handoffs", window, NOW+20000))
        incident = self.only(d)
        self.assertEqual((d["red"], incident["state"]), (1, "check"))
        self.assertIn("自更新", incident["evidence"])
        self.assertEqual(incident["bursts"], [{"at": NOW, "count": 2}, {"at": NOW+10000, "count": 2}])
        self.assertEqual(incident["unmatched"], 2)
        self.assertIn("3 次连接重置", incident["evidence"])
        self.assertEqual(len(self.only(d)["targetIds"]), 1)

    def test_unknown_or_unsealed_intervals_are_ignored(self):
        records = [receipt(status="failed"), receipt(timingVersion=1), receipt(readyAt=None),
                   receipt(handoffMs=50), receipt(readyAt=NOW+400000, handoffMs=400000),
                   receipt(NOW+4000), receipt(pendingReady=True)]
        self.assertFalse(sources.handoffs(dict(records=records), NOW+9000))

    def test_aborted_stream_requires_response_and_never_excuses_an_unknown_close_order(self):
        def aborted(at):
            return dict(error(at), method="GET", status=502, outcome="upstream-error",
                        request=dict(headers={"accept": "text/event-stream", "private": "private"}),
                        response=dict(headers={"content-type": "text/event-stream; charset=utf-8"}),
                        error=dict(message="aborted"))
        rows = [aborted(NOW+1), aborted(NOW+8500), aborted(NOW+8500),
                dict(aborted(NOW+8600), response={}), dict(aborted(NOW+8800), method="POST"),
                dict(aborted(NOW+8900), status=499)]
        stream = sources.streams(dict(logs=rows))
        self.assertNotIn("private", repr(stream))
        self.assertEqual(stream["count"], 5)
        window = sources.handoffs(dict(records=[receipt()]), NOW+9000)
        case = self.only(self.run_at(9000, summary(point(WIDGET, 5, up=False, status="down")),
                         record("streams", stream, NOW+9000), record("handoffs", window, NOW+9000)))
        self.assertEqual((case["state"], case["unmatched"]), ("check", 4))
        self.assertIn("2 次在状态流建立后中断", case["evidence"])
        self.assertIn("无法确认", case["evidence"])

    def test_failed_history_lookup_never_suppresses_the_original_reading(self):
        m = record("streams", sources.streams({"logs": [error(NOW+1)]}), NOW+2)
        d = self.run_at(2, summary(point(WIDGET, 1, status="down", up=False)), m,
                        record("handoffs", None, NOW+2, "transport"))
        incident = self.only(d)
        self.assertEqual(incident["state"], "check")
        self.assertNotIn("bursts", incident)
        self.assertIn("1 次连接重置", incident["evidence"])
