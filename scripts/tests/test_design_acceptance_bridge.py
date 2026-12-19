#!/usr/bin/env python3
"""Unit & end-to-end contract tests for design_acceptance_bridge.py & archive_report.py."""
from __future__ import annotations

import http.server
import importlib.util
import json
import os
import pathlib
import shutil
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
import zlib

REPO = pathlib.Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO / ".claude" / "skills" / "create-visual-test-to-kb" / "scripts"
CDSCLI_PATH = REPO / ".claude" / "skills" / "cds" / "cli" / "cdscli.py"

sys.path.insert(0, str(SCRIPTS_DIR))
import design_acceptance_bridge as bridge  # noqa: E402


def make_png_bytes(seed_byte: int, width: int = 120, height: int = 80) -> bytes:
    """Create a real valid PNG >= 2KB with distinct SHA256 per seed_byte."""
    raw_rows = bytearray()
    for y in range(height):
        raw_rows.append(0)  # filter type 0
        for x in range(width):
            raw_rows.extend(((x * 7 + y * 3 + seed_byte) & 0xFF, (y * 11 + seed_byte) & 0xFF, (x * 13 + seed_byte) & 0xFF, 255))
    compressed = zlib.compress(bytes(raw_rows), level=1)

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", compressed) + chunk(b"IEND", b"")


VALID_BODY_MD = """# 测试 · 验收正文

**Verdict**：PASS（L1 关键流与人工确认点已实拍并回填）

## 1. 一句话结论与元信息

- 目标：DSN-TEST 设计稿结构化验收闭环
- 结论：PASS
- 档位：L1

## 验收地址

- 预览地址：https://preview.example.test/design
- 提交 SHA：1234567890abcdef1234567890abcdef12345678

## 需求一一对应表

| 需求编号 | 说明 | 证据 | 结论 |
|---|---|---|---|
| R-01 | 导出弹窗流程 | [图01](#fig-01-flow) | 通过 |
| R-02 | 混排视觉层级 | [图02](#fig-02-human) | 待评审 |
| R-03 | 移动端触控进入 | [图03](#fig-03-mobile) | 通过 |

## 验收用例表

| 用例编号 | 场景 | 结果 | 证据 |
|---|---|---|---|
| flow/open-export | 导出弹窗点击 | pass | [图01](#fig-01-flow) |
| human/A-02/desktop-light | 标题栏人工核对 | pass | [图02](#fig-02-human) |
| mobile-primary | 移动端触控入口 | pass | [图03](#fig-03-mobile) |

## 移动端验收

- 视口：390x844（isMobile=true，touchPoints=5）
- 入口路径：首页导航触控点击进入设计工作区
- 滚动与遮挡：纵向滚动流畅，无横向溢出，底部操作栏无遮挡或裁切
- 结果状态：通过，见 [图03](#fig-03-mobile)。

## 操作步骤与证据

## 步骤 1：点击导出按钮并验证弹窗出现

点击页面导出按钮后显示四层导出格式卡片。

{{IMG:01-flow}}

## 步骤 2：圈出混排标题栏供设计人工确认

按规范圈出标题栏视觉层次并上传证据截图。

{{IMG:02-human}}

## 步骤 3：真实触控移动端点击导航进入并核对结果

独立移动端上下文点击导航进入设计页面，无横向溢出。

{{IMG:03-mobile}}

## 缺陷清单

本轮实测范围未发现 P0/P1 阻断缺陷；`human/A-02/desktop-light` 已进入独立评审待判。
"""


def assert_unit_mark(test_case: unittest.TestCase, mark: dict[str, float]) -> None:
    for key in ("x", "y", "w", "h"):
        test_case.assertIn(key, mark)
        test_case.assertIsInstance(mark[key], float)
    test_case.assertGreaterEqual(mark["x"], 0.0)
    test_case.assertGreaterEqual(mark["y"], 0.0)
    test_case.assertGreater(mark["w"], 0.0)
    test_case.assertGreater(mark["h"], 0.0)
    test_case.assertLessEqual(mark["x"] + mark["w"], 1.0)
    test_case.assertLessEqual(mark["y"] + mark["h"], 1.0)


class MarksAndPayloadTests(unittest.TestCase):
    def test_preflight_reads_one_source_before_claim(self):
        task = dict(id="task", projectId="p1", designId="DSN-1", commit="1" * 40, version=4)
        run = dict(id="run", taskId="task", version=4, commit=task["commit"])

        def runner(args):
            if args[0:2] == ["acceptance", "get"]:
                return {"task": task}
            self.assertEqual(args[0:2], ["design", "result"])
            return {"run": run}

        for key, value in [("task_id", "other"), ("expected_project", "p2"), ("design_id", "DSN-2"),
                           ("run_id", "another"), ("expected_commit", "2" * 40)]:
            options = dict(task_id="task", expected_project="p1", design_id="DSN-1", run_id="run")
            options[key] = value
            with self.subTest(key=key), self.assertRaises(bridge.DesignAcceptanceError):
                bridge.resolve_task_context(runner, **options)
        self.assertEqual(bridge.resolve_task_context(runner, task_id="task", run_id="run", claim=False)["taskId"], "task")
        run["version"] = 3
        with self.assertRaises(bridge.DesignAcceptanceError):
            bridge.resolve_task_context(runner, design_id="DSN-1", run_id="run")

    def test_normalize_mark_box_boundaries_and_overflow_clipping(self):
        vp = {"width": 1440, "height": 900}
        m = bridge.normalize_mark_box({"x": 144, "y": 90, "w": 288, "h": 180}, vp)
        self.assertIsNotNone(m)
        assert m is not None
        assert_unit_mark(self, m)
        self.assertEqual(m, {"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2})

        neg_clip = bridge.normalize_mark_box({"left": -50, "top": -10, "width": 150, "height": 60}, vp)
        self.assertIsNotNone(neg_clip)
        assert neg_clip is not None
        assert_unit_mark(self, neg_clip)
        self.assertEqual(neg_clip["x"], 0.0)
        self.assertEqual(neg_clip["y"], 0.0)

        edge_clip = bridge.normalize_mark_box([1300, 720, 400, 200], {"vw": 1367, "vh": 769})
        self.assertIsNotNone(edge_clip)
        assert edge_clip is not None
        assert_unit_mark(self, edge_clip)

        self.assertIsNone(bridge.normalize_mark_box([1300, 820, 400, 200], {"vw": 1367, "vh": 769}))
        self.assertIsNone(bridge.normalize_mark_box({"x": 1450, "y": 100, "w": 40, "h": 40}, vp))
        self.assertIsNone(bridge.normalize_mark_box({"x": 100, "y": 100, "w": 0, "h": 40}, vp))
        self.assertIsNone(bridge.normalize_mark_box({"x": float("nan"), "y": 10, "w": 20, "h": 20}, vp))

    def test_validate_unit_marks_repairs_minor_float_overshoot_and_caps_at_32(self):
        raw = [{"x": 0.7, "y": 0.8, "w": 0.300001, "h": 0.200001}] + [
            {"x": i * 0.01, "y": 0.1, "w": 0.05, "h": 0.05} for i in range(40)
        ]
        cleaned = bridge.validate_unit_marks(raw)
        self.assertEqual(len(cleaned), 32)
        for row in cleaned:
            assert_unit_mark(self, row)

    def test_build_case_submission_for_flow_review_number_and_guards(self):
        commit = "a" * 40
        asset_urls = {
            "01-flow": "https://cds.example.test/api/reports/assets/flow.png",
            "02-human": "https://cds.example.test/api/reports/assets/human.png",
        }
        flow_case = {
            "caseId": "flow/open-export",
            "wayId": "flow",
            "title": "直达导出弹窗",
            "assertions": [{"id": "observed", "type": "equal", "expected": "flow-matched"}],
        }
        flow_entry = {
            "name": "01-flow",
            "caseId": "flow/open-export",
            "caption": "点击导出后弹出四层格式卡片",
            "automatedStatus": "通过",
            "pixelBoxes": [{"x": 144, "y": 90, "w": 288, "h": 180}],
            "viewport": {"width": 1440, "height": 900},
        }
        sub = bridge.build_case_submission(
            flow_case,
            [flow_entry],
            locked_commit=commit,
            asset_urls=asset_urls,
        )
        self.assertNotIn("leaseToken", sub)
        self.assertTrue(sub["submissionId"].startswith("kvb-"))
        self.assertEqual(len(sub["evidence"]), 1)
        ev = sub["evidence"][0]
        self.assertEqual(ev["kind"], "image")
        self.assertEqual(ev["assertionId"], "observed")
        self.assertEqual(ev["commit"], commit)
        self.assertEqual(ev["text"], "flow-matched")
        self.assertEqual(ev["marks"], [{"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2}])

        # Auto failure or English manual failure ('fail' / 'failed') must NEVER forge 'flow-matched'
        failed_entry = {**flow_entry, "automatedStatus": "不通过", "warnings": ["500 Internal Error"]}
        failed_sub = bridge.build_case_submission(
            flow_case,
            [failed_entry],
            locked_commit=commit,
            asset_urls=asset_urls,
        )
        self.assertNotEqual(failed_sub["evidence"][0]["text"], "flow-matched")

        en_manual_fail_entry = {**flow_entry, "automatedStatus": "通过", "manualStatus": "failed"}
        en_manual_sub = bridge.build_case_submission(
            flow_case,
            [en_manual_fail_entry],
            locked_commit=commit,
            asset_urls=asset_urls,
        )
        self.assertNotEqual(en_manual_sub["evidence"][0]["text"], "flow-matched")

        # Unexecuted entry (status='not-run' / 'idle' / '未执行') MUST be rejected before synthesizing flow success
        not_run_entry = {**flow_entry, "status": "not-run", "automatedStatus": "通过"}
        with self.assertRaises(bridge.DesignAcceptanceError) as unexec_ctx:
            bridge.build_case_submission(
                flow_case,
                [not_run_entry],
                locked_commit=commit,
                asset_urls=asset_urls,
            )
        self.assertEqual(unexec_ctx.exception.code, "unexecuted_entry")

        # Non-blocking P2 failureEvidence with warnings must NOT rewrite passing flow/equal observation into failure
        p2_nonblocking_entry = {
            **flow_entry,
            "automatedStatus": "不通过",
            "warnings": ["次要提示换两行"],
            "failureEvidence": True,
            "failureSeverity": "P2",
        }
        p2_sub = bridge.build_case_submission(
            flow_case,
            [p2_nonblocking_entry],
            locked_commit=commit,
            asset_urls=asset_urls,
        )
        self.assertEqual(p2_sub["evidence"][0]["text"], "flow-matched")

        # Multi-assertion case with a single shared entry (no assertionId) must NOT leak actualText across assertions
        multi_case = {
            "caseId": "regress/R-MULTI",
            "wayId": "regress",
            "title": "多断言核对",
            "assertions": [
                {"id": "a1", "type": "equal", "expected": "标题A"},
                {"id": "a2", "type": "equal", "expected": "标题B"},
            ],
        }
        shared_entry = {
            "name": "01-flow",
            "caseId": "regress/R-MULTI",
            "caption": "共享截图",
            "automatedStatus": "通过",
            "actualText": "标题A",
            "marks": [{"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2}],
        }
        with self.assertRaises(bridge.DesignAcceptanceError) as multi_leak_ctx:
            bridge.build_case_submission(
                multi_case,
                [shared_entry],
                locked_commit=commit,
                asset_urls=asset_urls,
            )
        self.assertEqual(multi_leak_ctx.exception.code, "missing_observation")

        # resolve_task_context reuses active preparation lease via heartbeat when task is already running
        calls_seen = []
        def fake_runner(cmd):
            calls_seen.append(cmd)
            if cmd[:2] == ["acceptance", "get"]:
                return {"task": {"id": "atask_prep", "projectId": "p1", "commit": commit, "status": "running", "cases": [flow_case]}}
            if cmd[:2] == ["acceptance", "heartbeat"]:
                return {"task": {"id": "atask_prep", "projectId": "p1", "commit": commit, "status": "running"}}
            raise bridge.DesignAcceptanceError("task_claimed", "already claimed")

        reused_ctx = bridge.resolve_task_context(fake_runner, task_id="atask_prep", claim=True)
        self.assertTrue(reused_ctx["leaseClaimed"])
        self.assertEqual(len(reused_ctx["task"]["cases"]), 1)
        self.assertFalse(any(c[:2] == ["acceptance", "claim"] for c in calls_seen))

        # Real non-sentinel equal string assertion MUST require measured actualText instead of copying expected
        regress_case = {
            "caseId": "regress/R-01",
            "wayId": "regress",
            "title": "订单状态文本校验",
            "assertions": [{"id": "observed", "type": "equal", "expected": "订单状态：已支付"}],
        }
        regress_entry_no_obs = {
            "name": "01-flow",
            "caseId": "regress/R-01",
            "caption": "检查订单详情页状态文本",
            "automatedStatus": "通过",
            "marks": [{"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2}],
        }
        with self.assertRaises(bridge.DesignAcceptanceError) as missing_obs_ctx:
            bridge.build_case_submission(
                regress_case,
                [regress_entry_no_obs],
                locked_commit=commit,
                asset_urls=asset_urls,
            )
        self.assertEqual(missing_obs_ctx.exception.code, "missing_observation")

        # Review case (human/*) requires image + marks and must NOT include passed/verdict
        human_case = {
            "caseId": "human/A-02/desktop-light",
            "wayId": "human",
            "title": "人工视觉层次确认",
            "assertions": [{"id": "review", "type": "review"}],
        }
        human_entry = {
            "name": "02-human",
            "caseId": "human/A-02/desktop-light",
            "caption": "圈选混排标题栏供设计评审",
            "marks": [{"x": 0.2, "y": 0.2, "w": 0.3, "h": 0.15}],
        }
        h_sub = bridge.build_case_submission(
            human_case,
            [human_entry],
            locked_commit=commit,
            asset_urls=asset_urls,
        )
        self.assertNotIn("leaseToken", h_sub)
        self.assertNotIn("passed", h_sub["evidence"][0])
        self.assertEqual(h_sub["evidence"][0]["url"], asset_urls["02-human"])

        # Missing marks on human/* raises missing_marks
        with self.assertRaises(bridge.DesignAcceptanceError) as ctx:
            bridge.build_case_submission(
                human_case,
                [{"name": "02-human", "caseId": "human/A-02/desktop-light", "caption": "无标注"}],
                locked_commit=commit,
                asset_urls=asset_urls,
            )
        self.assertEqual(ctx.exception.code, "missing_marks")

        # Program case blocked
        with self.assertRaises(bridge.DesignAcceptanceError) as ctx2:
            bridge.build_case_submission(
                {"caseId": "visual/home", "wayId": "visual", "assertions": [{"id": "layout", "type": "equal"}]},
                [flow_entry],
                locked_commit=commit,
                asset_urls=asset_urls,
            )
        self.assertEqual(ctx2.exception.code, "program_capture_required")

        # Commit mismatch blocked
        with self.assertRaises(bridge.DesignAcceptanceError) as ctx3:
            bridge.build_case_submission(
                flow_case,
                [{**flow_entry, "commit": "b" * 40}],
                locked_commit=commit,
                asset_urls=asset_urls,
            )
        self.assertEqual(ctx3.exception.code, "evidence_commit_mismatch")

    def test_evidence_stays_with_its_case_and_supports_explicit_sharing(self):
        a = {"caseId": "human/a", "screenId": "edit", "slot": "desktop-light", "wayId": "human",
             "assertions": [{"id": "review", "type": "review"}]}
        b = {**a, "caseId": "human/b"}
        entry = {"slotId": "edit/desktop-light", "name": "detail", "caption": "操作说明",
                 "marks": [{"x": 0, "y": 0, "w": 0.5, "h": 0.25}]}
        task = {"id": "atask_map", "cases": [a, b], "commit": "a" * 40}
        urls = {"detail": "https://assets.example.test/detail.png"}
        calls = []

        def run(args):
            calls.append(args[args.index("--case") + 1])

        for refs in ({"caseId": "human/a"}, {"caseIds": ["human/a"]}):
            calls.clear()
            result = bridge.backfill_task_results(run, task, [{**entry, **refs}], urls)
            self.assertEqual(calls, ["human/a"])
            self.assertEqual(result["unmatchedCases"], ["human/b"])
        calls.clear()
        bridge.backfill_task_results(run, task, [{**entry, "caseIds": ["human/a", "human/b"]}], urls)
        self.assertEqual(calls, ["human/a", "human/b"])
        calls.clear()
        result = bridge.backfill_task_results(run, task, [entry], urls)
        self.assertEqual(calls, [])
        self.assertEqual({item["code"] for item in result["errors"]}, {"ambiguous_slot"})
        # A result locked by another contributor must not turn the same unscoped photo into proof of B.
        retry = {**task, "results": {"human/a": {"status": "judging"}}}
        result = bridge.backfill_task_results(run, retry, [entry], urls)
        self.assertEqual(result["skippedLocked"], ["human/a"])
        self.assertEqual(result["errors"][0]["caseId"], "human/b")
        self.assertEqual(calls, [])
        bridge.backfill_task_results(run, {**task, "cases": [a]}, [entry], urls)
        self.assertEqual(calls, ["human/a"])

    def test_no_borrowing_a_photo_or_flow_result_from_another_assertion(self):
        case = {"caseId": "human/page", "wayId": "human",
                "assertions": [{"id": key, "type": "review"} for key in ("title", "action")]}
        photo = {"assertionId": "title", "name": "header", "caption": "页头",
                 "marks": [{"x": 0, "y": 0, "w": 0.2, "h": 0.15}]}
        urls = {key: f"https://assets.example.test/{key}.png" for key in ("header", "buttons")}
        opts = {"locked_commit": "a" * 40, "asset_urls": urls}
        with self.assertRaises(bridge.DesignAcceptanceError) as err:
            bridge.build_case_submission(case, [photo], **opts)
        self.assertEqual(err.exception.code, "missing_assertion_evidence")
        self.assertIn("action", err.exception.message)
        shared = {**photo, "name": "buttons", "caption": "整页"}
        del shared["assertionId"]
        for entries in ([shared, photo], [photo, shared]):
            sub = bridge.build_case_submission(case, entries, **opts)
            self.assertEqual([e["url"] for e in sub["evidence"]], [urls["header"], urls["buttons"]])
        flow = {"caseId": "flow/open", "wayId": "flow",
                "assertions": [{"id": "open", "type": "equal", "expected": "flow-matched"}]}
        with self.assertRaises(bridge.DesignAcceptanceError) as err:
            bridge.build_case_submission(flow, [{**photo, "automatedStatus": "通过"}], **opts)
        self.assertEqual(err.exception.code, "missing_assertion_evidence")
        pending = {**photo, "assertionId": "action", "status": "not-run"}
        with self.assertRaises(bridge.DesignAcceptanceError) as err:
            bridge.build_case_submission(case, [photo, shared, pending], **opts)
        self.assertEqual(err.exception.code, "unexecuted_entry")

    def test_conflicting_report_cannot_complete_or_release_task(self):
        task = dict(id="task", designId="DSN-1", status="running")
        for scenario in ("wrong-task", "existing", "cancelled", "rejected", "bad-receipt", "lost-receipt"):
            calls = []

            def runner(args):
                calls.append(args[1])
                if args[1] == "get":
                    overrides = {"wrong-task": {"id": "other"}, "existing": {"report": {"id": "other"}},
                                 "cancelled": {"status": "cancelled"}}
                    return {"task": {**task, **overrides.get(scenario, {})}}
                if args[1] == "bind-report":
                    if scenario == "rejected":
                        raise bridge.DesignAcceptanceError("report_mismatch", "其他任务的报告")
                    if scenario == "lost-receipt":
                        return {}
                    return {"task": {**task, "report": {"id": "other"}}, "report": {"id": "rep"}}
                self.fail(f"错误报告不应触发 {args[1]}")

            with self.subTest(scenario=scenario):
                with self.assertRaises(bridge.DesignAcceptanceError):
                    bridge.finalize_and_bind_task(runner, "task", "rep")
                self.assertEqual(calls, ["get"] if scenario in ("wrong-task", "existing", "cancelled")
                                 else ["get", "bind-report"])

    def test_do_not_release_for_unrelated_errors_or_changed_holder(self):
        for code in ("lease_invalid", "task_not_running", "cdscli_failed"):
            calls = []

            def runner(args):
                calls.append(args[1])
                if args[1] == "complete":
                    raise bridge.DesignAcceptanceError(code, "缺少其他信息")
                return {"task": dict(id="task", designId="DSN-1", status="running", report={"id": "rep"})}

            with self.subTest(code=code), self.assertRaises(bridge.DesignAcceptanceError):
                bridge.finalize_and_bind_task(runner, "task", "rep")
            self.assertEqual(calls, ["get", "bind-report", "complete"])

    def test_existing_report_detected_before_claim_or_heartbeat(self):
        for status in ("running", "pending"):
            calls = []

            def runner(args):
                calls.append(args[1])
                return {"task": dict(id="task", designId="DSN-1", status=status, report={"id": "first"})}

            with self.assertRaisesRegex(bridge.DesignAcceptanceError, "first"):
                bridge.resolve_task_context(runner, task_id="task", require_unbound=True)
            self.assertEqual(calls, ["get"])
            self.assertEqual(bridge.resolve_task_context(runner, task_id="task", claim=False)["task"]["report"]["id"], "first")

    def test_binding_replay_and_review_preserve_actual_status(self):
        for before, after, lease in (("completed", "completed", True), ("pending", "pending", True),
                                     ("running", "running", False), ("running", "pending", True),
                                     ("running", "completed", True)):
            calls = []

            def runner(args):
                calls.append(args[1])
                task = dict(id="task", designId="DSN-1", status=after if args[1] == "complete" else before,
                            report={"id": "rep"})
                return {"task": task, "report": task["report"]}

            with self.subTest(before=before, after=after, lease=lease):
                result = bridge.finalize_and_bind_task(runner, "task", "rep", has_lease=lease)
                self.assertEqual(result["taskStatus"], after)
                self.assertEqual(calls, ["get", "bind-report"] + (["complete"] if before == "running" and lease else []))
                if after != "completed":
                    self.assertNotEqual(result["leaseAction"], "completed")

    def test_backfill_and_finalize_with_fallback_release(self):
        commit = "c" * 40
        task = {
            "id": "atask_1",
            "projectId": "p1",
            "designId": "DSN-1",
            "commit": commit,
            "cases": [
                {"caseId": "smoke/s1", "wayId": "smoke", "screenId": "s1", "assertions": [{"id": "render", "type": "equal"}]},
                {"caseId": "flow/f1", "wayId": "flow", "assertions": [{"id": "observed", "type": "equal", "expected": "flow-matched"}]},
                {"caseId": "human/h1", "wayId": "human", "assertions": [{"id": "review", "type": "review"}]},
            ],
            "results": {},
        }
        manifest = [
            {
                "name": "s1",
                "caseId": "flow/f1",
                "caption": "主流程验证",
                "automatedStatus": "通过",
                "pixelBoxes": [{"x": 100, "y": 100, "w": 200, "h": 100}],
                "viewport": {"width": 1000, "height": 1000},
            },
            {
                "name": "s2",
                "caseId": "human/h1",
                "caption": "人工复核按钮",
                "marks": [{"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.1}],
            },
        ]
        assets = {
            "s1": "https://cds.example.test/api/reports/assets/s1.png",
            "s2": "https://cds.example.test/api/reports/assets/s2.png",
        }
        recorded_calls = []

        def fake_runner(args):
            recorded_calls.append(list(args))
            if args[1] == "get":
                return {"task": {**task, "status": "running"}}
            if args[0] == "acceptance" and args[1] == "result":
                file_path = args[args.index("--file") + 1]
                payload = json.loads(pathlib.Path(file_path).read_text(encoding="utf-8"))
                self.assertNotIn("leaseToken", payload)
                return {"task": task}
            if args[0] == "acceptance" and args[1] == "complete":
                raise bridge.DesignAcceptanceError("questions_pending", "questions_pending: 还有检查项待判定")
            if args[0] == "acceptance" and args[1] == "release":
                return {"task": {**task, "status": "pending"}}
            if args[0] == "acceptance" and args[1] == "bind-report":
                return {"task": {**task, "report": {"id": "rep_1"}}, "report": {"id": "rep_1", "verification": "pending"}}
            return {}

        summary = bridge.backfill_task_results(fake_runner, task, manifest, assets)
        self.assertEqual(summary["errors"], [])
        self.assertEqual([r["caseId"] for r in summary["submitted"]], ["flow/f1", "human/h1"])
        self.assertEqual(summary["skippedProgram"], ["smoke/s1"])

        bound = bridge.finalize_and_bind_task(fake_runner, "atask_1", "rep_1")
        self.assertEqual([args[1] for args in recorded_calls[-4:]], ["get", "bind-report", "complete", "release"])
        self.assertEqual(bound["taskStatus"], "pending")
        self.assertEqual(bound["leaseAction"], "released")
        self.assertEqual(bound["report"]["id"], "rep_1")


class EndToEndArchiveBridgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="acc-bridge-e2e-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = pathlib.Path(self.tmp.name)

        self.commit = "1234567890abcdef1234567890abcdef12345678"
        self.state = {
            "requests": [],
            "results": {},
            "leaseToken": "secret-mock-lease",
            "taskStatus": "pending",
            "boundReport": None,
            "reports": {},
        }
        state_ref = self.state
        commit_ref = self.commit

        class MockCdsHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def _read_body(self) -> bytes:
                length = int(self.headers.get("Content-Length") or 0)
                return self.rfile.read(length) if length > 0 else b""

            def _send(self, status: int, obj: dict):
                raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _build_task(self):
                return {
                    "id": "atask_e2e",
                    "projectId": "p1",
                    "designId": "DSN-TEST",
                    "version": 41,
                    "commit": commit_ref,
                    "status": state_ref["taskStatus"],
                    "report": state_ref["boundReport"],
                    "cases": [
                        {
                            "caseId": "flow/open-export",
                            "wayId": "flow",
                            "title": "导出弹窗",
                            "assertions": [{"id": "observed", "type": "equal", "expected": "flow-matched"}],
                        },
                        {
                            "caseId": "human/A-02/desktop-light",
                            "wayId": "human",
                            "title": "人工视觉层次",
                            "assertions": [{"id": "review", "type": "review"}],
                        },
                    ],
                    "results": state_ref["results"],
                }

            def do_GET(self):  # noqa: N802
                state_ref["requests"].append(("GET", self.path))
                if self.path == "/api/projects/p1/design":
                    return self._send(
                        200,
                        {
                            "projectId": "p1",
                            "frameworks": [],
                            "designs": [
                                {
                                    "id": "DSN-TEST",
                                    "projectId": "p1",
                                    "versions": [],
                                    "comments": [],
                                    "runs": [
                                        {
                                            "id": "RUN-1",
                                            "taskId": "atask_e2e",
                                            "commit": commit_ref,
                                            "previewUrl": "https://preview.example.test",
                                        }
                                    ],
                                }
                            ],
                        },
                    )
                if self.path == "/api/acceptance/tasks/atask_e2e":
                    return self._send(200, {"task": self._build_task()})
                return self._send(404, {"error": "not_found"})

            def do_POST(self):  # noqa: N802
                raw = self._read_body()
                if self.path == "/api/reports/assets":
                    idx = len(state_ref["requests"])
                    state_ref["requests"].append(("POST", self.path))
                    return self._send(
                        201,
                        {
                            "asset": {
                                "name": f"shot-{idx}.png",
                                "url": f"https://cds.example.test/api/reports/assets/sha-{idx}.png",
                                "sizeBytes": len(raw),
                            }
                        },
                    )
                body = json.loads(raw.decode("utf-8")) if raw else {}
                state_ref["requests"].append(("POST", self.path, body))
                if self.path == "/api/acceptance/tasks/atask_e2e/claim":
                    state_ref["taskStatus"] = "running"
                    return self._send(
                        200,
                        {
                            "task": self._build_task(),
                            "leaseToken": state_ref["leaseToken"],
                        },
                    )
                if self.path.startswith("/api/acceptance/tasks/atask_e2e/results/"):
                    case_id = self.path.split("/results/")[-1]
                    state_ref["results"][case_id] = body
                    return self._send(200, {"task": {"id": "atask_e2e", "results": state_ref["results"]}})
                if self.path == "/api/acceptance/tasks/atask_e2e/complete":
                    return self._send(409, {"error": "questions_pending", "message": "待人工复核"})
                if self.path == "/api/acceptance/tasks/atask_e2e/release":
                    state_ref["taskStatus"] = "pending"
                    return self._send(200, {"task": {"id": "atask_e2e", "status": "pending"}})
                if self.path == "/api/reports":
                    rid = "rep_e2e_1"
                    state_ref["reports"][rid] = body
                    return self._send(201, {"report": {"id": rid, "projectId": "p1", "folderId": "f1", **body}})
                if self.path == "/api/acceptance/tasks/atask_e2e/bind-report":
                    rid = body.get("reportId")
                    state_ref["boundReport"] = {"id": rid, "url": f"/reports?report={rid}", "verification": "pending"}
                    return self._send(200, {"task": {"id": "atask_e2e", "report": state_ref["boundReport"]}, "report": state_ref["boundReport"]})
                return self._send(404, {"error": "not_found"})

        class ReusableTCPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
            allow_reuse_address = True
            daemon_threads = True

            def handle_error(self, request, client_address):  # noqa: ARG002
                pass

        self.server = ReusableTCPServer(("127.0.0.1", 0), MockCdsHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def _prepare_fixtures(self):
        cfg_path = self.tmp_path / "config.json"
        cfg_path.write_text(
            json.dumps(
                {
                    "project": "p1",
                    "report": {"mode": "cds", "cdsProjectId": "p1", "format": "html"},
                    "screenshot": {"outDir": str(self.tmp_path / "shots")},
                }
            ),
            encoding="utf-8",
        )
        img1 = self.tmp_path / "01-flow.png"
        img2 = self.tmp_path / "02-human.png"
        img3 = self.tmp_path / "03-mobile.png"
        img1.write_bytes(make_png_bytes(11))
        img2.write_bytes(make_png_bytes(47))
        img3.write_bytes(make_png_bytes(93))

        manifest_path = self.tmp_path / "manifest.json"
        manifest_path.write_text(
            json.dumps(
                [
                    {
                        "name": "01-flow",
                        "caption": "步骤 1 · 点击导出并核对格式",
                        "path": str(img1),
                        "annotated": True,
                        "automatedStatus": "通过",
                        "caseId": "flow/open-export",
                        "pixelBoxes": [{"x": 144, "y": 90, "w": 288, "h": 180}],
                        "viewport": {"width": 1440, "height": 900},
                    },
                    {
                        "name": "02-human",
                        "caption": "步骤 2 · 混排标题栏视觉评审",
                        "path": str(img2),
                        "annotated": True,
                        "automatedStatus": "通过",
                        "caseId": "human/A-02/desktop-light",
                        "pixelBoxes": [{"x": 360, "y": 180, "w": 720, "h": 270}],
                        "viewport": {"width": 1440, "height": 900},
                    },
                    {
                        "name": "03-mobile",
                        "caption": "步骤 3 · 移动端进入设计工作区，导航可见无遮挡",
                        "path": str(img3),
                        "annotated": True,
                        "automatedStatus": "通过",
                        "isMobile": True,
                        "touchPoints": 5,
                        "viewport": {"width": 390, "height": 844},
                    },
                ],
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        report_md = self.tmp_path / "report.md"
        report_md.write_text(VALID_BODY_MD, encoding="utf-8")
        return cfg_path, manifest_path, report_md

    @unittest.skipIf(shutil.which("curl") is None, "curl executable required for archive_report subprocess test")
    def test_e2e_archive_report_design_backfill_and_bind_and_standalone_compat(self):
        cfg_path, manifest_path, report_md = self._prepare_fixtures()
        env = {
            **os.environ,
            "CDS_HOST": self.base_url,
            "CDS_PROJECT_ID": "p1",
            "CDS_PROJECT_KEY": "test-project-key",
        }
        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "archive_report.py"),
                "--config",
                str(cfg_path),
                "--design",
                "DSN-TEST",
                "--run",
                "RUN-1",
                "--cds-cli",
                str(CDSCLI_PATH),
                "--target",
                "DSN-TEST 结构化设计验收",
                "--report-kind",
                "功能验收",
                "--title-focus",
                "设计工作区",
                "--report-date",
                "2026-12-16",
                "--module",
                "设计工作区",
                "--verdict",
                "pass",
                "--tier",
                "L1",
                "--report-md",
                str(report_md),
                "--manifest",
                str(manifest_path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
        )
        self.assertEqual(proc.returncode, 0, f"stdout={proc.stdout}\nstderr={proc.stderr}")
        self.assertIn("提交 2 项", proc.stdout)
        self.assertIn("设计验收关联：task=atask_e2e -> report=rep_e2e_1", proc.stdout)

        # Verify task lookup, claim, normalized marks submission, HTML report creation, release fallback, and bind-report
        self.assertEqual(self.state["boundReport"]["id"], "rep_e2e_1")
        self.assertEqual(self.state["reports"]["rep_e2e_1"]["sourceId"], "atask_e2e")
        self.assertEqual(self.state["reports"]["rep_e2e_1"]["commitSha"], self.commit)
        self.assertEqual(self.state["reports"]["rep_e2e_1"]["format"], "html")

        flow_res = self.state["results"].get("flow%2Fopen-export") or self.state["results"].get("flow/open-export")
        human_res = self.state["results"].get("human%2FA-02%2Fdesktop-light") or self.state["results"].get("human/A-02/desktop-light")
        self.assertIsNotNone(flow_res)
        self.assertIsNotNone(human_res)
        assert flow_res is not None and human_res is not None
        self.assertEqual(flow_res["evidence"][0]["text"], "flow-matched")
        self.assertEqual(flow_res["evidence"][0]["marks"], [{"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2}])
        self.assertEqual(human_res["evidence"][0]["marks"], [{"x": 0.25, "y": 0.2, "w": 0.5, "h": 0.3}])
        self.assertEqual(human_res["leaseToken"], self.state["leaseToken"])

        # An already archived task must not be claimed again or prompt another upload.
        replay = subprocess.run(proc.args, capture_output=True, text=True, encoding="utf-8", env=env)
        self.assertEqual(replay.returncode, 3)
        self.assertIn("已绑定报告 rep_e2e_1", replay.stdout)
        self.assertNotIn("生成新 report_id", replay.stdout)
        self.assertEqual(self.state["taskStatus"], "pending")

        # Commit mismatch must abort loudly without creating a report
        bad_proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "archive_report.py"),
                "--config",
                str(cfg_path),
                "--task-id",
                "atask_e2e",
                "--commit",
                "deadbeef0000",
                "--target",
                "提交不一致拦截测试",
                "--report-kind",
                "功能验收",
                "--title-focus",
                "提交校验",
                "--report-date",
                "2026-12-16",
                "--module",
                "设计工作区",
                "--verdict",
                "pass",
                "--tier",
                "L1",
                "--report-md",
                str(report_md),
                "--manifest",
                str(manifest_path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
        )
        self.assertNotEqual(bad_proc.returncode, 0)

        # Standalone mode (no --task-id and no --design) remains 100% backward compatible
        self.state["requests"].clear()
        self.state["reports"].clear()
        standalone = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "archive_report.py"),
                "--config",
                str(cfg_path),
                "--target",
                "独立报告模式兼容测试",
                "--report-kind",
                "功能验收",
                "--title-focus",
                "独立模式",
                "--report-date",
                "2026-12-16",
                "--module",
                "设计工作区",
                "--verdict",
                "pass",
                "--tier",
                "L1",
                "--report-md",
                str(report_md),
                "--manifest",
                str(manifest_path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
        )
        self.assertEqual(standalone.returncode, 0, f"stdout={standalone.stdout}\nstderr={standalone.stderr}")
        self.assertNotIn("sourceId", self.state["reports"]["rep_e2e_1"])
        self.assertFalse(any(req[1].startswith("/api/acceptance/") for req in self.state["requests"]))

    @unittest.skipIf(shutil.which("curl") is None, "curl executable required for archive_report subprocess test")
    def test_e2e_defer_bind_and_rejects_local_diagnostic_with_design(self):
        cfg_path, manifest_path, report_md = self._prepare_fixtures()
        env = {
            **os.environ,
            "CDS_HOST": self.base_url,
            "CDS_PROJECT_ID": "p1",
            "CDS_PROJECT_KEY": "test-project-key",
        }
        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "archive_report.py"),
                "--config",
                str(cfg_path),
                "--task-id",
                "atask_e2e",
                "--cds-cli",
                str(CDSCLI_PATH),
                "--defer-bind",
                "--target",
                "DSN-TEST 延迟绑定核验",
                "--report-kind",
                "功能验收",
                "--title-focus",
                "延迟绑定",
                "--report-date",
                "2026-12-16",
                "--module",
                "设计工作区",
                "--verdict",
                "pass",
                "--tier",
                "L1",
                "--report-md",
                str(report_md),
                "--manifest",
                str(manifest_path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
        )
        self.assertEqual(proc.returncode, 0, f"stdout={proc.stdout}\nstderr={proc.stderr}")
        self.assertIsNone(self.state["boundReport"])
        self.assertIn("deferred-until-verify-open", proc.stdout)

        # Use the same shared entry as verify-open after the online report is verified.
        bound = subprocess.run(
            [sys.executable, str(SCRIPTS_DIR / "design_acceptance_bridge.py"), "--cds-cli", str(CDSCLI_PATH),
             "--task-id", "atask_e2e", "--report-id", "rep_e2e_1"],
            capture_output=True, text=True, encoding="utf-8", env=env, check=True,
        )
        self.assertEqual(json.loads(bound.stdout)["leaseAction"], "released")
        self.assertEqual(self.state["boundReport"]["id"], "rep_e2e_1")
        self.assertEqual(self.state["taskStatus"], "pending")

        local_cfg = self.tmp_path / "local-cfg.json"
        local_cfg.write_text(json.dumps({"project": "p1", "report": {"mode": "local"}}), encoding="utf-8")
        bad_local = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "archive_report.py"),
                "--config",
                str(local_cfg),
                "--local-diagnostic",
                "--task-id",
                "atask_e2e",
                "--target",
                "离线拒绝测试",
                "--report-kind",
                "功能验收",
                "--title-focus",
                "离线模式",
                "--report-date",
                "2026-12-16",
                "--module",
                "设计工作区",
                "--verdict",
                "pass",
                "--tier",
                "L1",
                "--report-md",
                str(report_md),
                "--manifest",
                str(manifest_path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
        )
        self.assertNotEqual(bad_local.returncode, 0)


if __name__ == "__main__":
    unittest.main()
