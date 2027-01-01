"""Presence, recency, check results, monitor routing and delivery are separate facts."""

from perception import sources
from perception.sources import CDS, MAP
from perception.tests.test_incidents import LedgerFixture, NOW, point, summary
from perception.tests.test_receipts import CORE, MODELS, fresh, job, records


def plan(name, outcome, *, enabled=True, notice="not-triggered"):
    row = job(NOW, outcome=notice, name=name, denial=False)
    row.update(enabled=enabled, executor="test-runner", checks=[
        dict(id="F14" if name == CORE else "model.1", name="文学创作、保存与回读" if name == CORE else "private",
             checkedAt=NOW, outcome=outcome, result="private")
    ])
    return row


class Coverage(LedgerFixture):
    def test_collector_warning_identifies_the_risk_and_survives_escalation(self):
        def capture(offset, value, status):
            at = NOW + offset
            row = point("healing.collector", value, at=at, status=status, up=value == 0, interval=60)
            healthy = point("active-models.route-health", 0, at=at, project=MAP)
            return self.run_at(offset, summary(row, healthy, at=at))

        early = self.only(capture(0, 1, "up"))
        self.assertEqual((early["title"], early["state"]), ("CDS 自愈采集与诊断", "warn"))
        self.assertIn("可能不完整", early["evidence"])
        self.assertIn("写入", early["action"])
        self.assertIn("诊断", early["action"])
        self.assertNotIn("已丢失", early["evidence"])
        self.assertEqual(self.only(capture(60_000, 1, "up"))["id"], early["id"])
        alarm = self.only(capture(120_000, 1, "down"))
        self.assertEqual((alarm["id"], alarm["state"]), (early["id"], "failed"))
        self.assertEqual(self.only(capture(180_000, 0, "up"))["state"], "verifying")
        self.assertEqual(self.only(capture(180_000, 0, "up"))["state"], "verifying")
        self.assertEqual(capture(240_000, 0, "up")["cases"], [])

    def test_stale_collector_flag_does_not_confirm_a_fresh_degradation(self):
        stale = point("healing.collector", 1, at=NOW - 180_001, interval=60, up=False, status="down")
        case = self.only(self.run_at(0, summary(stale)))
        self.assertEqual((case["title"], case["state"]), ("CDS 自愈采集与诊断", "gap"))
        self.assertNotIn("可能不完整", case["evidence"])

    def test_retirement_keeps_audit_without_opening_or_delivering_an_incident(self):
        state = self.run_at(0, summary(point(value=60), point("active-models.route-health", 0, project=MAP)),
                            records(0, plan(CORE, "skipped", enabled=False, notice="failed"),
                                    plan(MODELS, "unknown", enabled=False, notice="failed")))
        self.assertFalse(state["cases"])
        checks = self.view()["inspectionCoverage"]
        self.assertEqual(["disabled", "disabled"], [p["state"] for p in checks])
        self.assertEqual([True, True], [p["noticeFailed"] for p in checks])
        self.assertTrue(checks[0]["readbackSkipped"])
        self.assertEqual(1, checks[1]["unknown"])
        self.assertNotIn("private", repr(checks))
        self.assertFalse(self.db.execute("SELECT COUNT(*) FROM inspection_routes").fetchone()[0])

    def test_freshness_is_not_success(self):
        state = self.run_at(0, fresh(0, CORE, MODELS),
                            records(0, plan(CORE, "fail"), plan(MODELS, "unknown")))
        self.assertEqual(0, state["red"])
        self.assertEqual(["check", "check"], [c["state"] for c in state["cases"]])
        self.assertEqual(1, sum("回读未通过" in c["evidence"] for c in state["cases"]))
        self.assertNotIn("private", repr(self.view()))

    def test_subscription_and_ledger_disagree_in_both_directions(self):
        state = self.run_at(0, fresh(0, CORE), records(0, plan(MODELS, "fail", notice="failed")))
        self.assertEqual({"在用模型巡检缺少订阅", "核心业务巡检缺少台账"}, {c["title"] for c in state["cases"]})
        self.assertEqual(["missing", "unsubscribed"], [c["state"] for c in state["inspectionCoverage"]])
        self.assertTrue(any("通知失败" in c["evidence"] for c in state["cases"]))
        self.assertFalse(any(c["state"] in ("failed", "warn") for c in state["cases"]))

    def test_absence_bad_response_and_healthy_are_distinguishable(self):
        self.assertNotIn("inspectionCoverage", self.run_at(0, fresh(0)))
        self.assertEqual(2, len(self.run_at(1, fresh(1, CORE, MODELS), records(1))["cases"]))
        row = plan(CORE, "pass")
        for invalid in ([row, row], [dict(row, enabled="false")], [plan(CORE, "maybe")]):
            with self.assertRaises(ValueError):
                sources.inspections(dict(projectId=MAP, inspections=invalid))
        self.run_at(2, fresh(2, CORE, MODELS), records(2, row, plan(MODELS, "pass")))
        result = self.run_at(3, fresh(3, CORE, MODELS), records(3, row, plan(MODELS, "pass")))
        self.assertFalse(result["cases"])

    def test_missing_mount_does_not_hide_a_separate_freeze_or_claim_a_customer_outage(self):
        report = self.run_at(0, summary(point("host.disk-sample", 1, project=CDS, up=False),
                                        point("host.disk-used-percent", 96, op="lt", limit=90, project=CDS,
                                              up=False, status="down")))
        cards = {c["title"]: c for c in report["cases"]}
        self.assertEqual("check", cards["CDS 磁盘采样完整性"]["state"])
        self.assertIn("Docker", cards["CDS 磁盘采样完整性"]["action"])
        self.assertEqual("failed", cards["新部署有被拦截的风险"]["state"])

    def test_resource_sampler_and_model_probe_failures_are_not_business_outages(self):
        report = self.run_at(0, summary(point("host.resource-sample", 1, project=CDS, up=False),
                                      point("active-models.route-health", 9999, project=MAP, up=False, status="down")))
        self.assertEqual(["check", "check"], [c["state"] for c in report["cases"]])
        self.assertEqual({"CDS 资源采样完整性", "在用模型路由可用性"}, {c["title"] for c in report["cases"]})
