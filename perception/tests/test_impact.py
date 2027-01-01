import json

from perception import ledger, sources
from perception.analysis import HOUR
from perception.tests.test_incidents import LedgerFixture, NOW, point, record, summary


def log(offset, reason="disk_low", **extra):
    body = dict(error=reason, message="private")
    return dict(dict(ts=NOW+offset, method="POST", status=507, layer="master",
                     path="/api/branches/private/deploy", response=dict(bodyPreview=json.dumps(body))), **extra)


def blocks(at, *rows, since=NOW-HOUR):
    return record("blocks", sources.rejections(dict(logs=list(rows)), since, at), at)


class ConfirmedImpact(LedgerFixture):
    def test_moving_window_cannot_clear_evidence_it_no_longer_covers(self):
        self.disk(0, 88)
        hit = self.only(self.run_at(2500, blocks(NOW+2500, log(2000))))
        self.assertEqual(hit["trail"]["firstBlockedAt"], NOW+2000)
        self.disk(4500, 88)
        self.run_at(5500, blocks(NOW+5500, log(-60000, response={}), log(2000)))
        n = 6*HOUR-10000
        recent = self.only(self.run_at(n, summary(point(at=NOW+n), at=NOW+n),
                                      blocks(NOW+n, log(2000), since=NOW-10000)))
        self.assertNotIn("firstBlockedAt", recent["trail"])
        self.assertNotIn("firstBlockedAt", self.view()["cases"][0]["trail"])
        # A full reread which identifies the earlier 507 as unrelated may restore the lead.
        complete = self.only(self.run_at(n+1, blocks(NOW+n+1, log(-60000, "quota"), log(2000), since=NOW-60000)))
        self.assertEqual(complete["trail"]["firstBlockedAt"], NOW+2000)

    def test_initial_uncertainty_is_retained_even_before_a_confirmed_rejection(self):
        self.run_at(0, summary(point()), blocks(NOW, log(-60000, response={})))
        hit = self.only(self.run_at(3000, blocks(NOW+3000, log(2000), since=NOW-1000)))
        self.assertEqual(hit["state"], "failed")
        self.assertNotIn("firstBlockedAt", hit["trail"])

    def test_earlier_evidence_corrects_the_receipt_without_moving_ownership(self):
        first = self.only(self.disk(0, 88))
        ledger.take(self.db, first["id"], "ops", "verify", NOW+1)
        hit = self.only(self.run_at(21, blocks(NOW+21, log(20))))
        self.assertEqual(hit["trail"]["firstBlockedAt"], NOW+20)
        ledger.review(self.db, first["id"], "ops", "investigated", "b"*64, NOW+22)
        later = self.only(self.run_at(31, blocks(NOW+31, log(20), log(30, response={}), log(1, "quota", ts=None))))
        self.assertEqual(later["review"], "investigated")
        self.assertEqual(later["trail"]["firstBlockedAt"], NOW+20)
        revised = self.only(self.run_at(32, blocks(NOW+32, log(10), log(20))))
        self.assertEqual(revised["trail"]["firstBlockedAt"], NOW+10)
        self.assertEqual((revised["id"], revised["taken"], revised["review"]), (first["id"], True, None))
        ledger.review(self.db, first["id"], "ops", "investigated", "c"*64, NOW+33)
        uncertain = self.only(self.run_at(34, blocks(NOW+34, log(-5, response={}), log(10), log(20))))
        self.assertNotIn("firstBlockedAt", uncertain["trail"])
        self.assertNotIn("firstBlockedAt", self.view()["cases"][0]["trail"])
        self.assertEqual((uncertain["id"], uncertain["taken"], uncertain["review"]), (first["id"], True, None))
        window = self.only(self.run_at(35, blocks(NOW+35, log(20), since=NOW+12)))
        self.assertNotIn("firstBlockedAt", window["trail"])
        kinds = [e["kind"] for e in ledger.history(self.db, first["id"])]
        self.assertEqual((kinds.count("blocked"), kinds.count("block-revised")), (1, 2))

    def test_backfilled_preexisting_block_cancels_credit_even_after_pressure_falls(self):
        self.disk(0, 88)
        self.run_at(21, blocks(NOW+21, log(20)))
        warn = self.only(self.disk(80, 88))
        self.assertEqual(warn["state"], "warn")
        self.assertEqual(warn["trail"]["firstBlockedAt"], NOW+20)
        for i, rows in enumerate([[log(1, ts=None)], [log(-1), log(20)], [log(20)], []], start=81):
            c = self.only(self.run_at(i, blocks(NOW+i, *rows)))
            self.assertNotIn("firstBlockedAt", c["trail"])
            self.assertNotIn("_rejections", repr(self.view()))
        self.assertEqual(self.only(self.run_at(86, blocks(NOW+86, log(85))))["state"], "failed")
        self.assertNotIn("firstBlockedAt", self.view()["cases"][0]["trail"])

    def test_sweep_with_no_errors_can_still_be_incomplete(self):
        def sweep(at, delta, sampled=NOW):
            doc = dict(disk=dict(totalBytes=100, freeBytes=10), lastFullSweep=dict(at=sampled, errors=0,
                imageRetention=dict(scanStatus="partial", unknown=82, filesystem=dict(netAvailableBytesDelta=delta))))
            return record("janitor", sources.janitor(doc), at)
        self.disk(0, 88)
        for i, delta in enumerate((0, -10, None, 20)):
            c = self.only(self.run_at(i+1, sweep(NOW+i+1, delta)))
            self.assertIn("82 个镜像对象未确认", c["evidence"])
            self.assertEqual("未增加" in c["evidence"], i < 2)
        self.disk(8, 90)
        c = self.only(self.run_at(10, sweep(NOW+10, 0), blocks(NOW+10, log(9))))
        self.assertIn("507", c["evidence"])
        self.assertIn("可用空间未增加", c["evidence"])
        c = self.only(self.run_at(11, sweep(NOW+11, 0, NOW-3*HOUR)))
        self.assertNotIn("82 个", c["evidence"])

    def test_read_only_deploy_blocks_use_unambiguous_responses_only(self):
        rows = [log(1), log(2, path="/api/branches/a/force-rebuild/web?private"), log(3, path="/api/branches/b/deploy/api"),
                log(4, "quota"), log(5, status=502), log(6, layer="forwarder"), log(7, method="GET"),
                log(8, path="/api/branches/a/restart"), log(9, response=dict(bodyPreview="disk_low")),
                log(10, path="/api/branches/a/deploy/x/y"), log(-20), log(80)]
        data = blocks(NOW+12, *rows, since=NOW-10)["data"]
        self.assertEqual((data["first"], data["last"], data["count"]), (NOW+1, NOW+3, 3))
        self.assertNotIn("private", repr(data))

    def test_pre_warning_then_rejection_keeps_first_receipt_and_one_owner(self):
        first = self.only(self.disk(0, 88))
        fail = self.only(self.disk(3120, 90, NOW+3000))
        self.assertEqual(fail["trail"]["firstFailureAt"], NOW+3000)
        for i in (0, 1):
            d = self.run_at(6000+i, blocks(NOW+6000+i, log(4000), log(5000)))
            c = self.only(d)
            self.assertEqual((c["state"], c["id"]), ("failed", first["id"]))
            self.assertEqual(c["trail"]["firstBlockedAt"], NOW+4000)
            self.assertIn("2 次", c["evidence"])
            self.assertIn("507", c["evidence"])
        later = self.only(self.run_at(9000, blocks(NOW+9000, log(8000), since=NOW+6000)))
        self.assertEqual(later["trail"]["firstBlockedAt"], NOW+4000)
        self.assertNotIn("private", repr(self.view()))

    def test_rejection_can_arrive_before_a_fresh_threshold_sample(self):
        first = self.only(self.disk(0, 88))
        blocked = self.only(self.run_at(2000, blocks(NOW+2000, log(1000))))
        self.assertEqual((blocked["id"], blocked["state"]), (first["id"], "failed"))
        self.assertIn("拦截", blocked["title"])
        self.assertNotIn("firstFailureAt", blocked["trail"])
        # A previously observed rejection never overrides two newer successful readings.
        self.assertEqual(self.only(self.disk(3000, 71))["state"], "verifying")
        self.assertNotIn(first["id"], [c["id"] for c in self.disk(4000, 72)["cases"]])

    def test_preexisting_or_incomplete_window_does_not_create_positive_lead(self):
        self.disk(0, 88)
        for i, one in enumerate([blocks(NOW+5, log(-1)), blocks(NOW+6, log(3), since=NOW+2)]):
            c = self.only(self.run_at(5+i, summary(point(value=90, at=NOW+4+i, up=False), at=NOW+5+i), one))
            self.assertNotIn("firstBlockedAt", c["trail"])

    def test_unknown_earlier_507_prevents_credit_without_hiding_a_confirmed_rejection(self):
        self.disk(0, 88)
        for i, row in enumerate((log(-3, response={}), log(1, response=dict(bodyPreview="{")), log(2, ts=None))):
            c = self.only(self.run_at(10+i, blocks(NOW+10+i, log(7), row)))
            self.assertEqual(c["state"], "failed")
            self.assertIn("1 次部署请求", c["evidence"])
            self.assertIn("首次拦截时间待核实", c["evidence"])
            self.assertNotIn("firstBlockedAt", c["trail"])
        c = self.only(self.run_at(20, blocks(NOW+20, log(-1, "other"), log(7), log(8, response={}))))
        self.assertEqual(c["trail"]["firstBlockedAt"], NOW+7)
