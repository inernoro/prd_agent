"""Only repeated evidence from the same in-flight MAP verification can give a head start."""

import os
from unittest.mock import patch

from perception import ledger, sources
from perception.__main__ import channels
from perception.sources import CDS, MAP, VERIFIER
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS, point, record, summary


def attempt(seconds, profile="design-opendesign-prd-agent", **extra):
    detail = dict(reason="verification-unavailable", signals=["pull-reservation-pending"],
                  profileIds=[profile], checkpointedProfiles=5, requiredProfiles=6)
    return dict(at=NOW+1000*seconds, phase="artifact-check", detail=dict(detail, **extra))


def wait(seconds, reason="verification-unavailable", **extra):
    detail = dict(reason=reason, verifiedProfileIds=["p"+str(i) for i in range(5)],
                  profileIds=["design-opendesign-prd-agent"])
    return dict(at=NOW+1000*seconds, phase="artifact-wait", detail=dict(detail, **extra))


def run(*events, **changes):
    base = dict(startedAt=NOW, id="dr_private", projectId=MAP, branchId="private",
                status="queued", phase="artifact-wait", firstEventSeq=1, seq=len(events),
                events=[dict(e, seq=i+1) for i, e in enumerate(events)])
    return dict(base, **changes)


def sample(t, count=0):
    at = NOW+t*1000
    return summary(point(VERIFIER, count, at=at, status="down" if count else "up",
                         up=not count, interval=60), at=at)


def risk_at(r, t):
    return sources.pull_progress(r, t)[1]


def queue(t, waiting=True, **extra):
    risk = risk_at(run(attempt(1), wait(2), attempt(t-1)), NOW+t*1000) if waiting else None
    data = dict(pending=risk, progress=[[sources.verifier_ref("dr_private"), NOW+2000]] if waiting else [], partial=False)
    return record("verifier", dict(data, **extra), NOW+t*1000)


class VerifierTests(LedgerFixture):
    def collect(self, t, *responses, projects=PROJECTS):
        env = dict(CDS_HOST="https://control.example.invalid", PERCEPTION_CDS_KEY="private")
        with patch.dict(os.environ, env, clear=True), patch.object(sources, "clock", return_value=NOW+t*1000), \
                patch.object(sources, "get_json", side_effect=responses) as get:
            observed = sources.collect("verifier", projects, 15)
        self.assertNotIn("private", repr(observed))
        self.assertNotIn("design-opendesign", repr(observed))
        return observed, [c.args[0] for c in get.call_args_list]

    def test_scope_and_read_budget(self):
        self.assertNotIn("verifier", channels(PROJECTS))
        for scope in [(MAP,), (CDS,)]:
            self.assertNotIn("verifier", channels(scope, True))
            self.assertEqual(self.collect(245, projects=scope)[1], [])
        self.assertIn("verifier", channels(PROJECTS, True))
        rows = [run(attempt(1), wait(2), attempt(240), id="dr_private"+str(i)) for i in range(5)]
        self.assertEqual(len(self.collect(239, dict(runs=rows))[1]), 1)
        # A malformed row and several ordinary waits must not hide the last eligible deployment.
        details = [dict(rows[0], firstEventSeq=2)] + [dict(r, phase="artifact-ready") for r in rows[1:-1]] + rows[-1:]
        result, urls = self.collect(245, dict(runs=rows), *(dict(run=r) for r in details))
        self.assertEqual(len(urls), 6)
        self.assertIn("project=prd-agent&status=queued", urls[0])
        self.assertTrue(result["data"]["partial"])
        self.assertTrue(result["data"]["pending"]["design"])
        for invalid in [dict(id="../../other"), dict(projectId="other"), dict(startedAt="invalid")]:
            result, urls = self.collect(245, dict(runs=[dict(rows[0], **invalid)]))
            self.assertEqual((result["outcome"], len(urls)), ("contract", 1))
        for change in [dict(firstEventSeq=2), dict(projectId="other"), dict(id="dr_other"), dict(seq=5)]:
            result, _ = self.collect(245, dict(runs=rows[:1]), dict(run=dict(rows[0], **change)))
            self.assertEqual(result["outcome"], "contract")

    def test_no_prealert_for_changed_roles_missing_evidence_or_upstream_wait(self):
        for last in [attempt(243, "another"), attempt(243, signals=[]), attempt(243, checkpointedProfiles=6),
                     attempt(243, reason="missing"), attempt(243, profileIds=[]), attempt(1)]:
            events = [attempt(1), wait(1), last]
            self.assertIsNone(risk_at(run(*events), NOW+245000))
        events = [attempt(1), wait(2), attempt(200)]
        self.assertIsNone(risk_at(run(*events), NOW+241999))
        self.assertIsNone(risk_at(run(*events), NOW+321000))
        self.assertIsNone(risk_at(run(*events, phase="artifact-ready"), NOW+245000))
        self.assertIsNone(risk_at(run(*events, wait(201, "missing")), NOW+245000))
        changed = run(*events, wait(201, "missing"), attempt(202), wait(203), attempt(244))
        self.assertIsNone(risk_at(changed, NOW+245000))

    def test_one_warning_then_escalation_and_two_independent_passes(self):
        early = self.only(self.run_at(245000, sample(245), queue(245)))
        self.assertEqual(early["state"], "warn")
        self.assertIn("设计服务", early["evidence"])
        self.assertIn("5/6", early["evidence"])
        self.assertNotIn("dr_", repr(early))
        ledger.take(self.db, early["id"], "ops", "verify", NOW+246000)
        ledger.review(self.db, early["id"], "ops", "investigated", "a"*64, NOW+247000)
        for t in (306, 366, 426, 486):
            c = self.only(self.run_at(t*1000, sample(t, 1), queue(t)))
            self.assertEqual((c["id"], c["state"], c["review"], c["taken"]), (early["id"], "failed", None, True))
            self.assertEqual(c["trail"]["firstFailureAt"], NOW+306000)
        first = self.only(self.run_at(546000, sample(546), queue(546, False)))
        self.assertEqual(first["state"], "verifying")
        self.assertNotIn(c["id"], [i["id"] for i in self.run_at(606000, sample(606), queue(606, False))["cases"]])
        self.assertEqual(sum(e["kind"] == "opened" for e in ledger.history(self.db, c["id"])), 1)

    def test_parent_outage_is_visible_alongside_independent_warning(self):
        at = NOW + 245000
        parent = point("parent", 1, at=at, collection=True, target="collector", up=False, status="down")
        observed = summary(parent, point(VERIFIER, 0, at=at, parent="collector"), at=at)
        result = self.run_at(245000, observed, queue(245))
        c = self.only(result, "部署镜像核验持续等待")
        self.assertTrue(c["inputGap"])
        self.assertIn("缺少有效样本", c["evidence"])
        self.assertTrue(any(i["key"] == "collector" for i in result["cases"]))

    def test_global_alarm_cannot_borrow_lead_from_another_wait(self):
        self.only(self.run_at(245000, sample(245), queue(245)))
        for t, q in [(265, queue(265)), (307, queue(307, False)), (367, queue(367))]:
            c = self.only(self.run_at(t*1000, sample(t, 1), q))
            self.assertEqual(c["state"], "failed")
            self.assertNotIn("firstFailureAt", c["trail"])

    def test_simultaneous_deployments_never_share_a_lead_or_expose_their_keys(self):
        first = self.only(self.run_at(245000, sample(245), queue(245)))
        self.assertNotIn(sources.verifier_ref("dr_private"), repr(self.view()))
        peer = run(attempt(1), wait(2), attempt(304), id="dr_peer")
        q, _ = self.collect(305, dict(runs=[peer]), dict(run=peer))
        later = self.only(self.run_at(305000, sample(305, 1), q))
        self.assertEqual(first["id"], later["id"])
        self.assertNotIn("firstFailureAt", later["trail"])
        self.assertNotIn(sources.verifier_ref("dr_peer"), repr(self.view()))

    def test_restart_after_one_pass_does_not_extend_the_new_wait_back_to_the_old_one(self):
        initial = self.only(self.run_at(245000, sample(245), queue(245)))
        switched = queue(280, False, progress=[[sources.verifier_ref("dr_private"), 0]])
        self.assertEqual(self.only(self.run_at(280000, sample(280), switched))["state"], "verifying")
        for t, v in [(540, 0), (600, 1)]:
            q = queue(t)
            q["data"]["pending"]["since"] = NOW+290000
            q["data"]["progress"] = [[sources.verifier_ref("dr_private"), NOW+290000]]
            c = self.only(self.run_at(t*1000, sample(t, v), q))
            self.assertEqual(c["id"], initial["id"])
            self.assertNotIn("firstFailureAt", c["trail"])

    def test_red_before_queue_confirmation_has_no_lead_until_corroborated(self):
        self.only(self.run_at(245000, sample(245), queue(245)))
        unconfirmed = self.only(self.run_at(305000, sample(305, 1)))
        self.assertNotIn("firstFailureAt", unconfirmed["trail"])
        confirmed = self.only(self.run_at(306000, queue(306)))
        self.assertEqual(confirmed["trail"]["firstFailureAt"], NOW+305000)

    def test_new_checkpoint_or_upstream_wait_allows_normal_confirmation(self):
        progress = run(attempt(1), wait(2), attempt(240), wait(259, verifiedProfileIds=["p"+str(i) for i in range(6)]))
        upstream = run(attempt(1), wait(2), attempt(240), wait(259, "missing"))
        self.assertEqual(sources.pull_progress(upstream, NOW+280000), (0, None))
        self.assertEqual(sources.pull_progress(progress, NOW+280000), (NOW+259000, None))
        c = self.only(self.run_at(245000, sample(245), queue(245)))
        for t in (280, 340):
            q, _ = self.collect(t, dict(runs=[progress]), dict(run=progress))
            result = self.run_at(t*1000, sample(t), q)
        self.assertFalse(any(i["id"] == c["id"] for i in result["cases"]))

    def test_primary_red_does_not_depend_on_map_and_missing_secondary_cannot_close_a_wait(self):
        incident = self.only(self.run_at(245000, sample(245), queue(245)))
        for t, q in [(300, queue(300, False, partial=True)), (360, queue(360, False, progress=[[sources.verifier_ref("dr_private"), NOW+2000]])),
                     (420, record("verifier", None, NOW+420000, "timeout"))]:
            c = self.only(self.run_at(t*1000, sample(t), q))
            self.assertEqual((c["state"], c["id"]), ("gap", incident["id"]))
        global_red = self.only(self.run_at(480000, sample(480, 1), queue(480, False)))
        self.assertEqual(global_red["state"], "failed")
        self.assertIn("近 15 分钟", global_red["evidence"])
        self.assertNotIn("设计服务", global_red["evidence"])
        self.assertNotIn("_verifier", repr(self.view()))
