from perception import sources
from perception.sources import WIDGET
from perception.tests.test_incidents import LedgerFixture, NOW, point, record, summary


def receipt(at=NOW, **extra):
    return dict(dict(ts=at, timingVersion=2, readyAt=at+8000, handoffMs=8000, status="success",
                     actor="private", steps=["private"]), **extra)


def error(at, code="ECONNRESET"):
    return dict(ts=at, path="/_cds/api/branches/stream?branch=private",
                layer="forwarder", status=503, error={"code": code, "message": "private"})


class TestHandoffs(LedgerFixture):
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
