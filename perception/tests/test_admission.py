import json
import os
from pathlib import Path
import sqlite3
import unittest
from unittest.mock import patch

from perception import admission, preview, sources
from perception.__main__ import channels, main, PERIOD
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS, record
from scripts import recover_map_preview as actor


def wait(role="api", **more):
    return dict(dict(projectId=sources.MAP, branchId="private-scope", operationId="private-operation",
                     operationGeneration=1, profileId=role+"-prd-agent", enqueuedAt=NOW-470_000,
                     reason="memory-headroom", memory=dict(availableMB=0, reservedMB=0, requestedMB=512,
                     headroomMB=1024, requiredMB=1536, deficitMB=1536)), **more)


def perf(elapsed, *rows, free=2800):
    return dict(generatedAt=NOW+elapsed, scheduler=dict(enabled=True, memoryCapacity=dict(
                totalMB=10_000, usedMB=8500-free, limitMB=8500, scope="host")),
                deploymentPhases=dict(start=dict(limit=3, queued=list(rows), active=[])),
                deploymentMemoryReservations=[])


def reading(ms, *rows, **kwargs):
    return record("admission", preview.normalize(perf(ms, *rows, **kwargs), NOW+ms), NOW+ms)


class CollectorPackage(unittest.TestCase):
    def test_private_image_context_includes_the_worker_but_not_the_operator(self):
        root = Path(preview.__file__).parent
        dockerfile = (root / "Dockerfile").read_text()
        patterns = (root / ".dockerignore").read_text().splitlines()
        self.assertEqual(patterns[0], "*")
        includes = {rule[1:] for rule in patterns if rule.startswith("!")}
        copied = {name for line in dockerfile.splitlines() if line.startswith("COPY ") for name in line.split()[1:-1]}
        self.assertEqual(copied, includes)
        self.assertTrue({"preview.py", "admission.py"} <= copied)
        self.assertNotIn("recover_map_preview.py", includes)
        self.assertTrue(all((root / name).is_file() for name in copied))


class PreviewQueue(LedgerFixture):
    def test_single_source_under_joint_access_is_live_before_threshold(self):
        self.assertNotIn("admission", channels(PROJECTS))
        self.assertNotIn("admission", channels([sources.MAP], True))
        self.assertNotIn("admission", channels([sources.CDS], True))
        self.assertIn("admission", channels(PROJECTS, True))
        self.assertEqual(PERIOD["admission"], 10)
        with patch.dict(os.environ, {"CDS_HOST": "https://cds.invalid", "PERCEPTION_CDS_KEY": "private"}), \
                patch.object(sources, "clock", return_value=NOW), patch.object(
                    sources, "get_json", return_value=perf(0, wait())) as get:
            self.assertNotEqual(sources.collect("admission", [sources.MAP])["outcome"], "ok")
            get.assert_not_called()
            sample = sources.collect("admission", PROJECTS)
            get.assert_called_once_with("https://cds.invalid/api/cds-system/perf-health", "private", 10)
            self.assertEqual(sample["outcome"], "ok")
            self.assertNotIn("private", json.dumps(sample))
            self.assertEqual(self.run_at(0, sample)["admission"]["state"], "observed")

    def test_standalone_process_reads_only_one_queue_and_rejects_other_scopes(self):
        folder = self.path/"queue"
        args = ["perception", "--state-dir", str(folder), "--admission-only", "check"]
        with patch("sys.argv", args), patch("builtins.print"), patch.object(sources, "clock", return_value=NOW), \
                patch("perception.__main__.clock", return_value=NOW), patch.dict(os.environ, {
                    "CDS_HOST": "https://cds.invalid", "PERCEPTION_CDS_KEY": "private",
                    "PERCEPTION_LITERARY_DIR": str(self.path/"absent")}), \
                patch.object(sources, "get_json", return_value=perf(0, wait())) as get:
            self.assertEqual(main(), 0)
            get.assert_called_once_with("https://cds.invalid/api/cds-system/perf-health", "private", 12)
            data = json.loads((folder/"view/perception.json").read_text())
            self.assertEqual(data["admission"]["state"], "observed")
            self.assertEqual(data["literary"]["feed"], "off")
        for extra in (["--project", sources.CDS, "check"], ["check", "--diagnose"], ["watch","--duty"]):
            with patch("sys.argv", args[:-1]+extra), self.assertRaises(ValueError):
                main()

    def test_only_explicit_receipt_mode_reads_the_two_fixed_sources(self):
        args = ["perception", "--state-dir", str(self.path/"receipts"), "--deployment-results"]
        for extra in (["check"], ["--admission-only", "watch", "--duty"], ["--admission-only", "heartbeat"]):
            with patch("sys.argv", args+extra), self.assertRaises(ValueError):
                main()

        def reply(url, key, timeout):
            return perf(0, wait()) if "perf-health" in url else {"runs": []}
        with patch("sys.argv", args+["--admission-only", "check"]), patch("builtins.print"), \
                patch.object(sources, "clock", return_value=NOW), patch("perception.__main__.clock", return_value=NOW), \
                patch.dict(os.environ, {"CDS_HOST": "https://cds.invalid", "PERCEPTION_CDS_KEY": "private"}), \
                patch.object(sources, "get_json", side_effect=reply) as get:
            self.assertEqual(main(), 0)
            self.assertCountEqual([call.args[0] for call in get.call_args_list],
                                  ["https://cds.invalid/api/cds-system/perf-health",
                                   "https://cds.invalid/api/deployment-runs?project=prd-agent&limit=50"])

    def test_five_blocked_starts_one_incident_no_hindsight(self):
        rows = [wait(role) for role in preview.ROLES[:5]]
        rows += [wait("private-project", projectId="other"), wait("unrelated", reason="phase-capacity")]
        first = self.run_at(0, reading(0, *rows))
        self.assertEqual(self.only(first)["state"], "check")
        self.assertEqual(first["admission"]["starts"], 5)
        self.assertEqual(first["admission"]["required"], 1536)
        self.assertEqual(self.run_at(30000)["admission"]["state"], "observed")
        second = self.run_at(31202, reading(31202, *rows))
        self.assertEqual(self.only(second)["state"], "warn")
        self.assertEqual(self.only(first)["id"], self.only(second)["id"])
        self.assertEqual(second["admission"]["first"], NOW)
        self.assertEqual(second["admission"]["confirmedAt"], NOW+31202)
        self.assertEqual(second["admission"]["operations"], 1)
        text = (self.path/"view/perception.json").read_text()
        self.assertNotIn("private", text)
        self.assertNotIn("ref", json.dumps(second["admission"]))
        pending = self.run_at(40000, reading(40000))
        self.assertEqual(self.only(pending)["state"], "verifying")
        self.assertTrue(pending["admission"]["rechecking"])
        self.assertEqual(self.only(self.run_at(45000))["state"], "verifying")
        completed = self.run_at(50000, reading(50000))
        self.assertFalse(completed["cases"])
        self.assertFalse(completed["admission"]["rechecking"])

    def test_one_clear_sample_keeps_first_warning_but_starts_a_new_confirmation(self):
        first, later = wait("api"), wait("admin", enqueuedAt=NOW-210_000)
        for ms in (0, 10000):
            a = self.run_at(ms, reading(ms, first, later))
        original = self.only(a)["id"]
        quiet = self.run_at(20000, reading(20000))
        self.assertTrue(quiet["admission"]["rechecking"])
        returned = self.run_at(30000, reading(30000, later))
        q = returned["admission"]
        self.assertEqual(q["state"], "observed")
        self.assertNotIn("confirmedAt", q)
        self.assertEqual(q["first"], NOW+30000)
        self.assertEqual(q["initial"], dict(first=NOW, confirmedAt=NOW+10000, clearAt=NOW+20000))
        self.assertEqual(q["since"], first["enqueuedAt"])
        self.assertEqual(q["waitingSince"], later["enqueuedAt"])
        self.assertNotIn("absent", json.dumps(quiet))
        self.assertNotIn("private", json.dumps(returned))
        current = self.run_at(40000, reading(40000, later))
        self.assertEqual(self.only(current)["id"], original)
        self.assertEqual(current["admission"]["confirmedAt"], NOW+40000)
        self.assertEqual(current["admission"]["initial"], q["initial"])
        self.assertEqual([v["at"] for v in current["admission"]["waiting"]], [NOW+30000, NOW+40000])
        # A second brief fluctuation must retain the first evidence even after the chart rolls over.
        self.run_at(50000, reading(50000))
        for ms in range(60000, 570000, 10000):
            current = self.run_at(ms, reading(ms, later))
        self.assertEqual(self.only(current)["id"], original)
        self.assertEqual(current["admission"]["initial"], dict(q["initial"], clearAt=NOW+50000))
        self.assertEqual(current["admission"]["confirmedAt"], NOW+70000)
        row = dict(projectId=sources.MAP, branchId="private-scope", operationId="private-operation",
                   operationGeneration=1, id="dr_"+"b"*24, status="failed", phase="start-admission",
                   failure={"code": admission.TIMEOUT}, finishedAt=NOW+565000)
        data = sources.build_outcomes({"runs": [row]}, NOW+570000)
        result = self.run_at(570000, reading(570000), record("buildOutcomes", data, NOW+570000))
        recent = result["admission"]["recent"]
        self.assertEqual((recent["first"], recent["confirmedAt"]), (NOW, NOW+10000))
        self.assertEqual(recent["waitingSince"], later["enqueuedAt"])

    def test_no_history_transfer_after_gap_replacement_or_two_clear_samples(self):
        for i, changed in enumerate((wait(operationGeneration=2), wait(operationId="next"),
                                     wait(branchId="elsewhere"), wait(enqueuedAt=NOW+195000),
                                     wait(), wait(), wait(), wait())):
            t = i * 60000
            for ms in (t, t+10000):
                self.run_at(ms, reading(ms, wait()))
            self.run_at(t+20000, reading(t+20000, wait(memory={})) if i == 4 else reading(t+20000))
            if i == 5:
                self.run_at(t+25000, reading(t+25000))
            ms = t+(57000 if i == 6 else 30000)
            rows = [changed, wait("admin", operationGeneration=0)] if i == 7 else [changed]
            q = self.run_at(ms, reading(ms, *rows))["admission"]
            self.assertNotIn("initial", q, i)
            self.assertEqual(q["state"], "observed", i)

    def test_recent_cooling_evidence_explains_when_to_handoff_without_modifying_the_queue(self):
        counts = dict(eligible=0, busy=4, protected=5, unknown=10, recent=10, unobserved=0, raw="private")
        report = dict(scope="host", trigger="startup", observedAt=NOW, idleSeconds=86400,
                      outcome="no-candidate", candidates=counts, branchId="private")
        def observe(ms, decision):
            data = perf(ms, wait(), free=0)
            data["scheduler"]["lastCooling"] = decision
            event = record("admission", preview.normalize(data, NOW+ms), NOW+ms)
            self.assertNotIn("private", json.dumps(event))
            return self.run_at(ms, event)
        self.assertEqual(observe(0, report)["admission"]["cooling"]["busy"], 4)
        blocked = observe(10000, report)
        self.assertIn("没有符合回收条件", self.only(blocked)["action"])
        self.assertEqual(blocked["admission"]["cooling"]["eligible"], 0)
        for n, invalid in enumerate((None, dict(report, scope="docker"), dict(report, observedAt=NOW+90000),
                          dict(report, candidates=dict(counts, eligible=1)), dict(report, candidates={}),
                          dict(report, candidates=dict(counts, unknown=-1)), dict(report, trigger="other"))):
            state = observe(20000+6000*n, invalid)
            self.assertNotIn("cooling", state["admission"])
            self.assertEqual(self.only(state)["state"], "warn")
        cooled = dict(report, observedAt=NOW+60000, outcome="cooled", candidates=dict(counts, eligible=1))
        self.assertEqual(observe(60000, cooled)["admission"]["state"], "confirmed")
        self.assertIn("回收失败", self.only(observe(70000, dict(cooled, outcome="failed")))["action"])
        self.assertNotIn("cooling", observe(91000, report)["admission"])
        self.assertEqual(observe(100000, report)["admission"]["confirmedAt"], NOW+10000)

    def test_static_check_links_old_failed_reservations_without_spending_or_publishing_them(self):
        owner = dict(projectId=sources.MAP, branchId="private-old", profileId="admin-prd-agent",
                     operationId="private-operation", operationGeneration=2)
        held = dict(key="private-physical-key", owner=owner, memoryMB=512)
        old = dict(owner, status="failed", phase="build", id="dr_"+"d"*24, finishedAt=NOW-340000,
                   failure=dict(code="cds.run.interrupted"))
        request = wait(memory=dict(availableMB=1164, reservedMB=512, requestedMB=512,
                                   headroomMB=1024, requiredMB=2048, deficitMB=884))

        def sample(ms, rows, jobs, active=False):
            data = perf(ms, request, free=1164)
            if active:
                data["deploymentPhases"]["start"]["active"] = [owner]
            data["deploymentMemoryReservations"] = rows
            normalized = preview.normalize(data, NOW+ms)
            self.assertNotIn("private", json.dumps(normalized))
            outcomes = sources.build_outcomes({"runs": jobs}, NOW+ms)
            return self.run_at(ms, record("admission", normalized, NOW+ms), record("buildOutcomes", outcomes, NOW+ms))

        first = sample(0, [held], [old])
        self.assertNotIn("failedReservedMB", first["admission"])
        second = sample(10000, [held], [old])
        self.assertEqual(second["admission"]["failedReservedMB"], 512)
        self.assertEqual(second["admission"]["required"], 2048)
        self.assertEqual(second["admission"]["available"], 1164)
        self.assertIn("核查对应容器", self.only(second)["action"])
        self.assertNotIn("reservations", json.dumps(self.view()["admission"]))
        self.assertNotIn("private", json.dumps(self.view()))
        for i, jobs in enumerate(([dict(old, operationGeneration=1)], [dict(old, branchId="outside")],
                                  [dict(old, finishedAt=NOW-1000)], [dict(old, status="running", phase="complete")],
                                  [old, dict(old, id="dr_"+"f"*24)], [])):
            q = sample(20000+i*10000, [held], jobs)["admission"]
            self.assertEqual(q["state"], "confirmed")
            self.assertNotIn("failedReservedMB", q)
        for i, rows in enumerate(([dict(held, key="new")], [held], [held, held], [dict(held, memoryMB=511)],
                                  [None], [dict(held, owner=dict(owner, projectId="other"))], [])):
            self.assertNotIn("failedReservedMB", sample(80000+i*10000, rows, [old])["admission"])
        self.assertNotIn("failedReservedMB", sample(150000, [held], [old], True)["admission"])

    def test_null_memory_is_not_zero_empty_is_not_recovery_and_gaps_break_confirmation(self):
        self.run_at(0, reading(0, wait()))
        for ms, row in [(7000, wait(memory={"availableMB": None})), (14000, wait(memory={})),
                        (21000, wait(operationGeneration=0)), (28000, wait(enqueuedAt=NOW+36000))]:
            report = self.run_at(ms, reading(ms, row))
            self.assertEqual(report["admission"]["state"], "gap")
            self.assertEqual(self.only(report)["state"], "gap")
        self.assertEqual(self.run_at(40000, reading(40000, wait()))["admission"]["state"], "observed")
        self.assertEqual(self.run_at(91000)["admission"]["state"], "gap")
        self.assertEqual(self.run_at(93000, reading(93000, wait()))["admission"]["state"], "observed")

    def test_distinct_operations_and_generations_do_not_lend_evidence(self):
        for n, row in enumerate((wait(), wait(operationGeneration=2), wait(branchId="different"), wait(operationId="new"))):
            sample = self.run_at(n*8000, reading(n*8000, row))
            self.assertEqual(sample["admission"]["state"], "observed")
        sample = self.run_at(32000, reading(32000, wait(), wait("admin", operationId="new")))
        self.assertEqual(sample["admission"]["state"], "confirmed")
        self.assertEqual(sample["admission"]["roles"], ["admin"])
        self.assertEqual([r["roles"] for r in sample["admission"]["waiting"]], [["api"], ["admin"]])
        self.assertEqual(sample["admission"]["operations"], 2)
        self.assertEqual(sample["admission"]["starts"], 2)
        self.assertNotIn("others", sample["admission"])  # Identical enqueue times cannot identify a choice.

    def test_oldest_pending_request_can_change_without_resetting_the_initial_alarm(self):
        initial = wait("api", enqueuedAt=NOW-900_000)
        later = wait("admin", enqueuedAt=NOW-200_000)
        other = wait("llmgw", operationId="other", enqueuedAt=NOW-800_000)
        self.run_at(0, reading(0, initial, later, other))
        a = self.run_at(10000, reading(10000, initial, later, other))["admission"]
        self.assertEqual(a["waitingSince"], NOW-900_000)
        self.assertEqual(a["others"][0]["since"], NOW-800_000)
        self.assertEqual(a["others"][0]["roles"], ["llmgw"])
        self.assertNotIn("private", json.dumps(a))
        self.assertNotIn("ref", json.dumps(a))
        b = self.run_at(20000, reading(20000, later, other))["admission"]
        self.assertEqual(b["roles"], ["llmgw"])
        self.assertEqual(b["waitingSince"], NOW-800_000)
        self.assertEqual(b["others"][0]["since"], a["since"])
        self.assertEqual(b["others"][0]["waitingSince"], NOW-200_000)
        self.assertEqual([p["roles"] for p in b["others"][0]["waiting"]],
                         [["api", "admin"], ["api", "admin"], ["admin"]])
        c = self.run_at(30000, reading(30000, later))["admission"]
        self.assertNotIn("others", c)
        self.assertEqual(c["waitingSince"], NOW-200_000)
        self.assertEqual(c["since"], NOW-900_000)
        self.assertEqual(c["confirmedAt"], NOW+10000)
        self.assertEqual(c["state"], "confirmed")

    def test_terminal_result_joins_exact_generation_not_just_an_empty_queue(self):
        self.run_at(0, reading(0, wait()))
        self.run_at(10000, reading(10000, wait()))
        row = dict(projectId=sources.MAP, branchId="private-scope", operationId="private-operation",
                   operationGeneration=1, id="dr_"+"b"*24, status="failed", phase="start-admission",
                   failure={"code": admission.TIMEOUT}, finishedAt=NOW+18000)
        def result(t, *entries):
            values = sources.build_outcomes({"runs": list(entries)}, NOW+t)
            return self.run_at(t, reading(t), record("buildOutcomes", values, NOW+t))["admission"]
        self.assertNotIn("recent", result(20000, dict(row, operationGeneration=2)))
        self.assertNotIn("recent", result(30000, dict(row, branchId="other")))
        self.assertNotIn("recent", result(40000, dict(row, operationId="other")))
        self.assertNotIn("recent", result(50000, row, dict(row, id="dr_"+"c"*24)))
        self.assertNotIn("recent", result(60000, dict(row, finishedAt=NOW+9000)))
        self.assertNotIn("recent", result(70000, dict(row, status="running", phase="ready")))
        terminal = result(80000, row)["recent"]
        self.assertEqual(terminal["ended"], NOW+18000)
        self.assertEqual(terminal["confirmedAt"], NOW+10000)
        self.assertEqual(terminal["outcome"], "memory")
        self.assertNotIn("private", json.dumps(terminal))
        self.assertNotIn("recent", self.run_at(700000, reading(700000))["admission"])

    def test_failed_local_image_after_a_wait_never_becomes_a_memory_timeout(self):
        for ms in (0, 10000):
            self.run_at(ms, reading(ms, wait()))
        message = "llmgw-web-prd-agent: 本地产物的实际提交、平台或访问无法确认，请检查执行器或重新生成该版本"
        row = dict(projectId=sources.MAP, branchId="private-scope", operationId="private-operation",
                   operationGeneration=1, id="dr_"+"a"*24, status="failed", phase="ready", finishedAt=NOW+19000)
        for i, (code, summary, cause) in enumerate((("deploy.unknown", message, "artifact"),
                                                   ("cds.artifact.unconfirmed", "", "artifact"),
                                                   ("deploy.unknown", message+"\nother", None))):
            now = 20000+i*10000
            r = dict(row, failure=dict(code=code, phase="ready", summary=summary))
            data = sources.build_outcomes({"runs": [r]}, NOW+now)
            view = self.run_at(now, reading(now), record("buildOutcomes", data, NOW+now))["admission"]["recent"]
            self.assertEqual(view["outcome"], "failed")
            self.assertEqual(view.get("reason"), cause)
            self.assertNotIn("waitingSince", view)
            self.assertNotIn("llmgw", json.dumps(view))

    def test_optional_timeout_detail_is_bounded_redacted_and_same_generation(self):
        row = dict(projectId=sources.MAP, id="dr_"+"a"*24, status="failed", phase="start-admission",
                   operationId="op", operationGeneration=3, branchId="private-branch",
                   failure={"code": admission.TIMEOUT}, finishedAt=NOW-500)
        detail = dict(row, events=[
            {"at": NOW-3000, "status": "error", "message": "其他超时"},
            {"at": NOW-2000, "status": "error", "message": "超时，启动预算内可用 0 MB"},
            {"at": NOW-1000, "status": "failed", "message": "超时，启动预算内可用 0 MB"}])
        def collect(reply):
            with patch.dict(os.environ, {"CDS_HOST":"https://cds.invalid","PERCEPTION_CDS_KEY":"test"}), \
                    patch.object(sources, "clock", return_value=NOW), \
                    patch.object(sources, "get_json", side_effect=[{"runs":[row]}, reply]) as get:
                data = sources.collect("buildOutcomes", PROJECTS)
                self.assertEqual(get.call_count, 2)
                self.assertEqual(data["outcome"], "ok")
                self.assertNotIn("private", json.dumps(data))
                self.assertNotIn("可用", json.dumps(data))
                return next(iter(data["data"].values()))
        self.assertEqual(collect({"run":detail})["firstErrorAt"], NOW-2000)
        for bad in [TimeoutError(), {"run":dict(detail, operationGeneration=4)}, {"run":dict(detail, id="other")},
                    {"run":dict(detail, finishedAt=NOW)}, {"run":dict(detail, projectId="other")}]:
            item = collect(bad)
            self.assertEqual(item["cause"], "memory")
            self.assertNotIn("firstErrorAt", item)

    def test_first_timeout_is_compared_to_last_sample_before_it_not_a_remaining_sibling(self):
        a = wait("api", enqueuedAt=NOW-1180000)
        b = wait("admin", enqueuedAt=a["enqueuedAt"]+721)
        self.run_at(0, reading(0, a, b))
        self.run_at(10000, reading(10000, a, b))
        self.run_at(20289, reading(20289, b))
        ref = sources.operation_ref(a)
        result = dict(operation=ref, state="failed", cause="memory", end=NOW+24634, firstErrorAt=NOW+20219)
        doc = self.run_at(30000, reading(30000),
                          record("buildOutcomes", {"terminal": result}, NOW+30000))["admission"]["recent"]
        self.assertEqual(doc["last"], NOW+10000)
        self.assertEqual(doc["firstErrorAt"]-doc["waitingSince"]-1200000, 219)
        self.assertEqual(doc["ended"], NOW+24634)

    def test_foreign_queue_and_non_memory_contention_are_quiet(self):
        other = self.run_at(0, reading(0, wait(projectId="other"), wait("cpu", reason="cpu-startup-capacity")))
        self.assertFalse(other["cases"])
        self.assertEqual(other["admission"]["state"], "clear")
        with self.assertRaises(ValueError):
            preview.normalize(perf(0, wait(), wait()), NOW)
        with self.assertRaises(ValueError):
            preview.normalize(perf(0), NOW+12000)


    def test_long_queue_keeps_its_first_observation_until_evidence_breaks(self):
        for index in range(56):
            ms = index * 10000
            report = self.run_at(ms, reading(ms, wait()))
        self.assertEqual(report["admission"]["state"], "confirmed")
        self.assertEqual(report["admission"]["first"], NOW)
        self.assertEqual(len(report["admission"]["history"]), 48)
        self.assertEqual(len(report["admission"]["waiting"]), 48)
        self.assertEqual(report["admission"]["confirmedAt"], NOW+10000)
        lost = record("admission", None, NOW+560000, "timeout")
        self.assertEqual(self.run_at(560000, lost)["admission"]["state"], "gap")
        renewed = self.run_at(570000, reading(570000, wait()))
        self.assertEqual(renewed["admission"]["state"], "observed")
        self.assertEqual(renewed["admission"]["first"], NOW+570000)

    def test_missing_scope_and_inconsistent_capacity_are_unknown_not_green(self):
        missing = wait()
        del missing["projectId"]
        self.assertEqual(self.run_at(0, reading(0, missing))["admission"]["state"], "gap")
        bogus = perf(10000)
        bogus["scheduler"]["memoryCapacity"]["totalMB"] = 1200
        sample = record("admission", preview.normalize(bogus, NOW+10000), NOW+10000)
        self.assertEqual(self.run_at(10000, sample)["admission"]["state"], "gap")

    def test_export_only_publishes_current_safe_receipt_and_never_follows_a_link(self):
        scope = admission.Scope("prd-agent-feat-owned", "feat/owned", "a"*40, "dr_"+"f"*24)
        with patch.object(actor, "clock", return_value=NOW):
            actor.publish(self.path, scope, "verified", ["api","admin"], 2, 2)
        self.run_at(0, reading(0))
        action = self.view()["admission"]["action"]
        self.assertEqual(action, dict(stage="verified", sha="a"*9, total=2, running=2, passes=2, at=NOW))
        self.assertIsNone(preview.last_action(self.path, NOW + 86400001))
        file = self.path/"preview-action.json"
        for change in (dict(running=0), dict(passes=True), dict(passes=1), dict(stage="dispatch"), dict(at=NOW+10000)):
            file.write_text(json.dumps(dict(action, **change)))
            self.assertEqual(preview.last_action(self.path, NOW), {"stage":"unknown"})
        file.write_text(json.dumps(dict(action, stage="observe", passes=1)))
        self.assertEqual(preview.last_action(self.path, NOW+180001), {"stage":"unknown"})
        file.unlink()
        file.symlink_to(self.path/"state.sqlite3")
        self.assertEqual(preview.last_action(self.path, NOW), {"stage":"unknown"})


class PreviewAction(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.scope = admission.Scope("prd-agent-feat-owned", "feat/owned", "a"*40, "dr_"+"f"*24)
        s = self.scope
        self.branch = dict(projectId=sources.MAP, id=s.branch_id, branch=s.branch, githubRepoFullName="inernoro/prd_agent",
            githubCommitSha=s.sha, ciTargetSha=s.sha, targetCommitSha=s.sha, ciImageStatus="ready",
            ciWorkflowConclusion="success", status="error", lastDeploymentRunId=s.failed,
            previewDeployment=dict(id=s.failed, status="failed", commitSha=s.sha))
        self.run = dict(id=s.failed, branchId=s.branch_id, projectId=sources.MAP, status="failed", phase="start-admission",
            trigger="webhook", commitSha=s.sha, failure=dict(code=admission.TIMEOUT, owner="cds", retryable=True,
                phase="start-admission", summary="部署阶段等待超时，启动排队 1200 秒。末次检查显示启动预算内可用 0 MB，需要 1536 MB（申请 512、安全余量 1024、其他预留 0 MB）。"))

    def test_bound_preview_gate(self):
        s, b, r = self.scope, self.branch, self.run
        self.assertTrue(s.eligible(b, r, s.sha))
        self.assertEqual(admission.request_budget(r), (512, 1024))
        self.assertFalse(s.eligible(b, r, "b"*40))
        for k, v in (("projectId", "x"), ("branch", "main"), ("pinnedCommit", s.sha),
                     ("lastDeploymentRunId", "dr_new"), ("status", "running"), ("ciImageStatus", "unknown"),
                     ("runningCommitSha", s.sha), ("ciWorkflowConclusion", "failure")):
            self.assertFalse(s.eligible(dict(b, **{k:v}), r, s.sha), k)
        for bad in (dict(r, trigger="manual"), dict(r, failure=dict(r["failure"], retryable=False)),
                    dict(r, failure=dict(r["failure"], code="cds.start.memory_unknown"))):
            self.assertFalse(s.eligible(b, bad, s.sha))
        self.assertIsNone(admission.request_budget(dict(r, failure=dict(r["failure"], summary="memory_timeout"))))
        with self.assertRaises(ValueError):
            admission.Scope(s.branch_id, "main", s.sha, s.failed)

    def test_capacity_rounding_reservations_and_freshness(self):
        doc = perf(0)
        sample = admission.capacity(doc, NOW, 512, 1024)
        self.assertEqual(sample["required"], 2560)
        self.assertIsNone(admission.capacity(doc, NOW+7000, 512, 1024))
        self.assertIsNone(admission.capacity(dict(doc, deploymentMemoryReservations=None), NOW, 512, 1024))
        slots = dict(doc, deploymentMemoryReservations=[dict(memoryMB=512)])
        rejected = admission.capacity(slots, NOW, 512, 1024)
        self.assertEqual(rejected["required"], 3072)
        for bad in (rejected, None, dict(sample, busy=True), dict(sample, available=2559)):
            self.assertEqual(admission.stable([sample], bad), [])
        self.assertEqual(admission.stable([sample], sample), [sample])
        self.assertEqual(len(admission.stable([sample], dict(sample, at=NOW+21000))), 1)

    def test_uncertain_send_never_repeats_after_restart(self):
        plan = ((512,1024), ["api"], "fixture")
        with patch.object(actor, "preflight", return_value=plan), patch.object(actor.time, "sleep"), \
                patch.object(actor, "read", side_effect=[perf(0),perf(5000),perf(10000)]), \
                patch.object(actor, "clock", side_effect=[NOW,NOW+5000,NOW+10000,NOW+10001]), \
                patch.object(actor, "post", return_value=(None, 0)) as post, patch.object(actor, "audit"):
            self.assertEqual(actor.recover(self.db,self.scope,True,15),4)
            self.assertEqual(actor.recover(self.db,self.scope,True,15),3)
            post.assert_called_once_with(self.scope,"fixture")

    def test_no_headroom_leaves_handoff_without_claim_or_write_to_cds(self):
        plan = ((512, 1024), ["api"], "fixture")
        with patch.object(actor, "preflight", return_value=plan), patch.object(actor.time, "sleep"), \
                patch.object(actor.time, "monotonic", side_effect=[0, 1, 17]), \
                patch.object(actor, "read", return_value=perf(0, free=200)), \
                patch.object(actor, "clock", return_value=NOW), patch.object(actor, "audit"), \
                patch.object(actor, "publish") as publish, patch.object(actor, "post") as post:
            self.assertEqual(actor.recover(self.db, self.scope, True, 15), 4)
            publish.assert_called_once_with(None, self.scope, "handoff", ["api"])
            post.assert_not_called()
        self.assertEqual(self.db.execute("SELECT count(*) FROM claims").fetchone(), (0,))

    def test_guard_is_rechecked_before_claim(self):
        with patch.object(actor,"preflight",side_effect=[((512,1024),["api"],"fixture"),None]), \
                patch.object(actor.time,"sleep"), patch.object(actor,"read",side_effect=[perf(0),perf(5000)]), \
                patch.object(actor,"clock",side_effect=[NOW,NOW+5000]),patch.object(actor,"post") as post,patch.object(actor,"audit"):
            self.assertEqual(actor.recover(self.db,self.scope,True,15),3)
            post.assert_not_called()

    def test_mixed_digest_version_must_match_receipt_every_profile_and_manifest(self):
        s = self.scope
        rid = "dr_"+"b"*24
        ready = dict(self.run, id=rid, status="running", phase="complete", finishedAt=NOW, versionId="v", failure=None)
        def service(role, sha):
            return dict(profileId=role, status="running", deployedImage="test:sha-"+sha+"@sha256:"+"f"*64)
        services = {"api":service("api",s.sha),"admin":service("admin","c"*40)}
        b = dict(self.branch, status="running", currentVersionId="v", services=services, lastDeploymentRunId=rid,
                 deployRuntime=dict(drift=dict(hasDrift=False, healthyCount=2, expectedCount=2)),
                 previewDeployment=dict(status="running", id=rid, commitSha=s.sha, servingVersionVerified=True))
        self.assertTrue(s.serving(b,ready,rid,list(services)))
        for variant in (dict(b, currentVersionId="old"),dict(b, runningCommitSha="c"*40),dict(b, services={"api":services["api"]}),
                        dict(b,previewDeployment=dict(b["previewDeployment"],servingVersionVerified=False))):
            self.assertFalse(s.serving(variant,ready,rid,list(services)))
        self.assertFalse(s.serving(b, dict(ready, status="failed", phase="ready"), rid, list(services)))

    def test_three_samples_default_to_read_only_without_claim(self):
        plan = ((512,1024), ["api"], "fixture")
        with patch.object(actor, "preflight", return_value=plan), patch.object(actor.time, "sleep"), \
                patch.object(actor, "read", side_effect=[perf(0),perf(5000),perf(10000)]), \
                patch.object(actor, "clock", side_effect=[NOW,NOW+5000,NOW+10000]), \
                patch.object(actor, "post") as post, patch.object(actor, "audit"):
            self.assertEqual(actor.recover(self.db, self.scope, False, 15), 0)
            post.assert_not_called()
        self.assertEqual(self.db.execute("SELECT count(*) FROM claims").fetchone(), (0,))

    def test_confirmed_run_restarts_read_only_with_exact_receipt(self):
        receipt = "dr_"+"b"*24
        plan = ((512,1024), ["api"], "fixture")
        with patch.object(actor, "preflight", return_value=plan), patch.object(actor.time, "sleep"), \
                patch.object(actor, "read", side_effect=[perf(0),perf(5000),perf(10000)]), \
                patch.object(actor, "clock", side_effect=[NOW,NOW+5000,NOW+10000,NOW+10001]), \
                patch.object(actor, "post", return_value=(receipt, 200)) as post, patch.object(actor, "audit"), \
                patch.object(actor, "check", return_value=0) as check:
            self.assertEqual(actor.recover(self.db, self.scope, True, 15), 0)
            self.assertEqual(actor.recover(self.db, self.scope, True, 15), 0)
            post.assert_called_once_with(self.scope, "fixture")
            self.assertEqual(check.call_count, 2)
            self.assertEqual(check.call_args.args[:3], (self.scope, receipt, ["api"]))
