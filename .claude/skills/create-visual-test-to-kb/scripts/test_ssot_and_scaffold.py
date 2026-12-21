#!/usr/bin/env python3
"""SSOT 算术硬守卫、旧版功能零丢失与低模型骨架生成器（scaffold_report_md.py）单元测试。"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import re
import tempfile
from types import SimpleNamespace
import unittest

SCRIPT_DIR = Path(__file__).resolve().parent


def _load_mod(name: str, filename: str):
    path = SCRIPT_DIR / filename
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


archive_report = _load_mod("archive_report_ssot_test", "archive_report.py")
design_ledger_view = _load_mod("design_ledger_view_ssot_test", "design_ledger_view.py")
scaffold_report_md = _load_mod("scaffold_report_md_ssot_test", "scaffold_report_md.py")


def _compile_md(body: str, manifest: list[dict]) -> str:
    img_md = {
        shot["name"]: f'![{shot.get("caption", shot["name"])}](https://assets.example.test/{shot["name"]}.png)'
        for shot in manifest
    }
    return archive_report.assemble(
        "验收报告",
        body,
        "",
        "",
        img_md=img_md,
        manifest_names=[shot["name"] for shot in manifest],
    )


class ReportSsotAndParityTests(unittest.TestCase):
    def test_screen_group_headings_use_only_measured_viewports(self):
        shots = [
            dict(name="01-web", caption="网页", viewport=dict(width=1220, height=736)),
            dict(name="02-web", caption="知识库", viewport=dict(width=1220, height=900)),
            dict(name="03-phone", caption="手机", viewport=dict(width=375, height=812), isMobile=True, theme="dark"),
            dict(name="04-phone", caption="手机第二问", viewport=dict(width=375, height=812), isMobile=True),
            dict(name="05-other", caption="旧图"),
        ]
        md = _compile_md("\n\n".join("{{IMG:" + s["name"] + "}}" for s in shots), shots)
        output = archive_report.build_interactive_html("问答", "pass", md, shots)
        self.assertIn("桌面端主画面<small>1220x736、1220x900</small>", output)
        self.assertIn("移动端触控画面<small>375x812</small>", output)
        self.assertIn('class="dc-slot">手机深色 · 375x812</span>', output)
        self.assertNotIn("390x844", output)
        self.assertNotIn("1440x900", output)

    def test_video_header_separates_p3_observations_from_untested_scope(self):
        defects = """
## 缺陷清单

| 编号 | 严重级 | 现象 |
| --- | --- | --- |
| D1 | P3 | 提示语被挡住 |
"""
        gaps = """
## 覆盖缺口

| 编号 | 未覆盖项 |
| --- | --- |
| G1 | 真机键盘 |
| GAP-02 | Safari |
"""
        for md, p3, untested, label in (
            (defects + gaps, 1, 2, "P3 1 · 缺口 2"),
            (gaps, 0, 2, "缺口 2"),
            (defects, 1, 0, "P3 1"),
        ):
            with self.subTest(label=label):
                shots = [dict(name="01-entry", caption="入口状态", annotated=True,
                              viewport=dict(width=375, height=812))]
                content = _compile_md("## 步骤 1\n\n{{IMG:01-entry}}\n\n" + md, shots)
                html_out = archive_report.build_interactive_html(
                    "问答复核", "conditional", content, shots, video_src="data:video/mp4;base64,AAAA")
                label_match = re.search(r'class="reader-verdict [^"]+"[^>]*>([^<]*)</a>', html_out)
                self.assertEqual("原则性通过 · " + label, label_match.group(1))
                summary = json.loads(re.search(r'id="report-ssot-summary">([^<]+)</script>', html_out).group(1))
                self.assertEqual(p3, summary["defects"]["total"])
                self.assertEqual(p3, summary["defects"].get("P3", 0))
                self.assertEqual(untested, summary["scopeGaps"])
                if p3:
                    self.assertIn(">P3 <b>1</b></span>", html_out)
                    self.assertIn('href="#缺陷清单">查看正文缺陷清单</a>', html_out)
                if untested:
                    self.assertIn('href="#覆盖缺口">查看完整缺口账本</a>', html_out)

    def test_p3_screenshot_is_not_shown_as_p2_or_untested(self):
        shots = [dict(name="01-entry", caption="手机页脚", annotated=True, failureEvidence=True,
                      failureSeverity="P3", warnings=["P3 提示压住了第一行"], viewport=dict(width=375, height=812))]
        md = _compile_md("## 步骤 1\n\n{{IMG:01-entry}}", shots)
        output = archive_report.build_interactive_html("提示语", "conditional", md, shots)
        self.assertIn('<em class="dc-risk-pill">P3 记录</em>', output)
        self.assertNotIn('<em class="dc-risk-pill">P2 风险</em>', output)
        self.assertIn('class="evidence-card is-note"', output)
        self.assertIn('data-filter="note"', output)
        self.assertIn('<span>缺口</span><strong>0</strong>', output)
        self.assertIn('<span>P3 记录</span><strong>1</strong>', output)

    def test_every_uncovered_item_remains_reachable_past_eight_cards(self):
        md = "## 覆盖缺口\n\n| 编号 | 未覆盖项 | 风险等级 |\n| --- | --- | --- |\n"
        md += "\n".join(f"| G{n} | 设备 {n} | P3 |" for n in range(1, 10))
        output = archive_report.build_interactive_html("验收范围", "conditional", md, [])
        self.assertEqual(9, output.count('class="problem-card is-gap"'))
        self.assertIn('<tr class="row-gap"><td>G9</td>', output)
        self.assertNotIn('<tr class="row-note">', output)

    def _make_dummy_pngs(self, tmp_dir: Path, names: list[str]) -> dict[str, Path]:
        out = {}
        # 大于 1KB 的合法 PNG 头 + 填充字节，满足 validate_inputs >= 1024B 要求
        png_head = b"\x89PNG\r\n\x1a\n" + (b"\x00\x11\x22\x33" * 320)
        for idx, nm in enumerate(names):
            p = tmp_dir / f"{nm}.png"
            p.write_bytes(png_head + f"-unique-{idx}-{nm}".encode("utf-8"))
            out[nm] = p
        return out

    def test_ssot_invariants_reject_contradictory_bug_counts(self):
        bad_bug_sum = {
            "verdict": "fail",
            "total": 3,
            "passed_cnt": 2,
            "failed_cnt": 1,
            "idle_cnt": 0,
            "active_ways": [{"total": 3, "passed": 2}],
            "p0_count": 2,
            "p1_count": 0,
            "p2_count": 3,
            "defect_total": 3,  # 故意制造「一共 3 个 bug，大 bug 2 个、小 bug 3 个」的算术错误
        }
        with self.assertRaisesRegex(RuntimeError, "SSOT 缺陷分级求和不一致"):
            design_ledger_view._assert_ssot_invariants(bad_bug_sum)

        bad_fail_verdict = {
            "verdict": "fail",
            "total": 3,
            "passed_cnt": 3,
            "failed_cnt": 0,
            "idle_cnt": 0,
            "active_ways": [{"total": 3, "passed": 3}],
            "p0_count": 0,
            "p1_count": 0,
            "p2_count": 0,
            "defect_total": 0,
        }
        with self.assertRaisesRegex(RuntimeError, "SSOT 结论矛盾"):
            design_ledger_view._assert_ssot_invariants(bad_fail_verdict)

    def test_unanchored_api_defect_and_p1_p2_align_across_hero_nav_and_ledger(self):
        manifest = [
            {
                "name": "01-entry",
                "caption": "步骤 1 · 打开订单中心首页核对主列表渲染",
                "annotated": True,
                "viewport": {"width": 1440, "height": 900},
            },
            {
                "name": "02-filter-fail",
                "caption": "步骤 2 · 点击状态筛选框核对过滤结果",
                "annotated": True,
                "viewport": {"width": 1440, "height": 900},
            },
            {
                "name": "03-mobile-risk",
                "caption": "步骤 3 · 移动端触控核对次要提示语换行",
                "annotated": True,
                "isMobile": True,
                "touchPoints": 5,
                "viewport": {"width": 390, "height": 844},
            },
        ]
        md = """# 订单中心验收报告

## 步骤 1：打开订单中心

{{IMG:01-entry}}

## 步骤 2：状态筛选

{{IMG:02-filter-fail}}

## 步骤 3：移动端视图

{{IMG:03-mobile-risk}}

## 缺陷清单

| 编号 | 严重级 | 页面 | 现象 | 证据 |
|---|---|---|---|---|
| D1 | P0 | 订单导出 API | 后端 POST /api/export 返回 HTTP 500（无单独截图） | 服务端日志 |
| D2 | P1 | 状态筛选 | 切换已支付后列表仍显示未支付记录 | [图02](#fig-02-filter-fail) |
| D3 | P2 | 移动端提示 | 窄屏次要提示换两行但不影响点击 | [图03](#fig-03-mobile-risk) |

## 覆盖缺口

| 缺口编号 | 未覆盖内容 | 原因 |
|---|---|---|
| GAP-01 | 跨行退款异步回调 | 隔离环境未接真实银行沙箱 |
"""
        compiled = _compile_md(md, manifest)
        html_out = archive_report.build_interactive_html("订单中心验收", "fail", compiled, manifest)

        m = re.search(r'<script type="application/json" id="report-ssot-summary">([^<]+)</script>', html_out)
        self.assertIsNotNone(m)
        ssot_summary = json.loads(m.group(1))

        # 3 张截图 + 1 条无关联截图的 P0 API 缺陷 = 4 项检查（2 通过 + 2 未通过）
        self.assertEqual(4, ssot_summary["totalChecks"])
        self.assertEqual(2, ssot_summary["passedChecks"])
        self.assertEqual(2, ssot_summary["failedChecks"])
        self.assertEqual(0, ssot_summary["idleChecks"])
        # 缺陷分级精确等于 P0(1) + P1(1) + P2(1) = 3，缺口 = 1
        self.assertEqual({"total": 3, "P0": 1, "P1": 1, "P2": 1}, ssot_summary["defects"])
        self.assertEqual(1, ssot_summary["scopeGaps"])

        # 顶栏结构化数字胶囊、账本分级胶囊与右侧目录全部完全一致（零长句复读数字）
        self.assertIn("<span>通过</span><strong>2/4</strong>", html_out)
        self.assertIn("<span>P0</span><strong>1</strong>", html_out)
        self.assertIn("<span>P1-P2 风险</span><strong>2</strong>", html_out)
        self.assertIn("<span>缺口</span><strong>1</strong>", html_out)
        self.assertIn('class="dc-dpill is-bad">P0 <b>1</b></span>', html_out)
        self.assertIn('class="dc-dpill is-bad">P1 <b>1</b></span>', html_out)
        self.assertIn('class="dc-dpill is-warn">P2 <b>1</b></span>', html_out)
        self.assertIn('class="dc-dpill is-gap">缺口 <b>1</b></span>', html_out)
        self.assertNotIn("缺陷分级汇总：", html_out)
        self.assertNotIn("阅读说明：", html_out)
        self.assertIn('<em class="section-nav-badge fail">2 未过</em>', html_out)
        self.assertIn('<em class="dc-risk-pill">P2 风险</em>', html_out)
        self.assertIn('class="dc-shot is-no-img">接口/日志</span>', html_out)
        self.assertNotIn('<img src=""', html_out)
        # 右侧目录中 S1..S3 连续无断号，且重点说明只列汇总节不重复把步骤拆走
        for step_tag in ("<small>S1</small>", "<small>S2</small>", "<small>S3</small>"):
            self.assertIn(step_tag, html_out)

    def test_unlisted_failure_evidence_shot_auto_registers_into_defect_ssot(self):
        manifest = [
            {
                "name": "01-home",
                "caption": "步骤 1 · 首页入口正常渲染",
                "annotated": True,
            },
            {
                "name": "02-broken-modal",
                "caption": "步骤 2 · 点击新建弹窗出现白屏报错",
                "annotated": True,
                "failureEvidence": True,
                "failureReason": "弹窗组件抛出 TypeError 导致内容区空白",
            },
        ]
        md = "## 步骤 1\n\n{{IMG:01-home}}\n\n## 步骤 2\n\n{{IMG:02-broken-modal}}\n"
        compiled = _compile_md(md, manifest)
        html_out = archive_report.build_interactive_html("弹窗验收", "fail", compiled, manifest)
        m = re.search(r'<script type="application/json" id="report-ssot-summary">([^<]+)</script>', html_out)
        ssot_summary = json.loads(m.group(1))
        self.assertEqual(1, ssot_summary["failedChecks"])
        self.assertEqual(1, ssot_summary["defects"]["total"])
        self.assertEqual(1, ssot_summary["defects"]["P1"])

    def test_legacy_features_view_switch_and_l0_open_dossier_preserved(self):
        # 1) L0 无截图报告：书面台账 details 默认展开，不会呈现空页
        empty_html = archive_report.build_interactive_html(
            "离线诊断草稿",
            "conditional",
            "# 离线诊断\n\n## 结论\n\n仅校验配置链路。\n",
            [],
        )
        self.assertIn("<details class=\"dc-rest\" data-raw-dossier open>", empty_html)

        # 2) 含「给你的一页结论」报告：切换 full 时同步展开 details[data-raw-dossier]
        manifest = [{"name": "01-entry", "caption": "步骤 1 · 验证主页面入口正常", "annotated": True}]
        plain_md = f"""# 巡检报告

## {archive_report.PLAIN_SUMMARY_SECTION}

| 你要知道的 | 答案 |
|---|---|
| 产品能不能用 | 可以正常使用，走了一遍没发现问题 |
| 验收测完了吗 | 测完了 |
| 昨天上了什么 | 优化报告目录与外链打开体验 |
| 需要你决定什么 | {archive_report.PLAIN_NO_DECISION} |
| 下面的内容 | 都是给工程师看的技术细节，你可以不看 |

## 步骤 1

{{{{IMG:01-entry}}}}
"""
        compiled = _compile_md(plain_md, manifest)
        full_toggle_html = archive_report.build_interactive_html("巡检", "pass", compiled, manifest)
        self.assertIn("rawDossierEl.open=(nextMode==='full');", full_toggle_html)
        self.assertIn("rawDossierEl.addEventListener('toggle'", full_toggle_html)
        self.assertIn("syncSubtitleAt(frame.mediaTime)", full_toggle_html)
        self.assertIn("t>=cue.startSec&&t<cue.endSec", full_toggle_html)
        self.assertNotIn("lastPassedCue", full_toggle_html)
        self.assertIn('id="reportFilter"', full_toggle_html)
        self.assertIn('id="evidence-gallery"', full_toggle_html)
        self.assertIn('class="figure-back-link"', full_toggle_html)

    def test_identifier_underscores_and_p2_gap_table_classes_preserved(self):
        self.assertEqual("报错码 ERR_ARCHIVE_500 与字段 report_id", design_ledger_view._strip_md("报错码 `ERR_ARCHIVE_500` 与字段 report_id"))
        tbl_html = archive_report._render_table([
            "| 编号 | 严重级 | 说明 |",
            "|---|---|---|",
            "| D01 | P2 | 辅助说明对比度偏弱（非 HTTP 500 阻断） |",
            "| D02 | P3 | 可读性风险，注释文字过短 |",
            "| GAP-01 | 范围边界 | 沙箱禁用运营商真实发信 |",
        ])
        self.assertIn('<tr class="row-risk"><td>D01</td>', tbl_html)
        self.assertIn('<tr class="row-note"><td>D02</td>', tbl_html)
        self.assertIn('<tr class="row-gap"><td>GAP-01</td>', tbl_html)


class ScaffoldReportMdTests(unittest.TestCase):
    def _make_shots_dir(self, root: Path) -> tuple[Path, list[dict]]:
        out_dir = root / "acc-shots"
        out_dir.mkdir(parents=True, exist_ok=True)
        payload = b"\x89PNG\r\n\x1a\n" + (b"\x44\x55\x66\x77" * 340)
        names = ["01-nav-entry", "02-action-result", "03-mobile-check"]
        for i, nm in enumerate(names):
            (out_dir / f"{nm}.png").write_bytes(payload + f"-{i}".encode("utf-8"))
        manifest = [
            {
                "name": "01-nav-entry",
                "caption": "步骤 1 · 从首页点击导航进入任务看板并核对首屏列表",
                "path": str(out_dir / "01-nav-entry.png"),
                "annotated": True,
                "viewport": {"width": 1440, "height": 900},
                "touchPoints": 0,
                "isMobile": False,
            },
            {
                "name": "02-action-result",
                "caption": "步骤 2 · 新建任务并核对状态徽标流转为进行中",
                "path": str(out_dir / "02-action-result.png"),
                "annotated": True,
                "viewport": {"width": 1440, "height": 900},
                "touchPoints": 0,
                "isMobile": False,
            },
            {
                "name": "03-mobile-check",
                "caption": "步骤 3 · 独立触控移动端核对任务看板无横向溢出与遮挡",
                "path": str(out_dir / "03-mobile-check.png"),
                "annotated": True,
                "viewport": {"width": 390, "height": 844},
                "touchPoints": 5,
                "isMobile": True,
                "mobilePathId": "mobile-primary",
                "mobileStage": "result",
            },
        ]
        (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
        return out_dir, manifest

    def test_scaffold_pass_report_passes_all_l1_archive_gates(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir, manifest = self._make_shots_dir(Path(tmp))
            md_text, meta = scaffold_report_md.build_scaffold_markdown(
                manifest=manifest,
                target="任务看板核心流转视觉验收",
                url="https://example.test/board",
                entry_steps="登录首页 -> 点击顶部『任务看板』 -> 点击『新建任务』",
            )
            self.assertEqual("pass", meta["verdict"])
            self.assertEqual(0, meta["defects"]["total"])
            self.assertTrue(meta["mobileReadyForL1"])

            args = SimpleNamespace(
                target="任务看板核心流转视觉验收",
                tier="L1",
                verdict=meta["verdict"],
                report_version="v0.9",
            )
            cfg = {"screenshot": {"outDir": str(out_dir)}, "report": {"localOutDir": str(out_dir)}}
            errs = archive_report.validate_inputs(args, md_text, manifest, cfg=cfg)
            self.assertEqual([], errs, f"scaffold pass report failed validate_inputs: {errs}")

            # 复杂验收触发词（如 PR # / 视觉回归 / 发布前验收）同样自动补齐六张设计矩阵表并通过 validate_inputs
            complex_target = "PR #2301 任务看板视觉回归验收"
            complex_md, complex_meta = scaffold_report_md.build_scaffold_markdown(
                manifest=manifest,
                target=complex_target,
                url="https://example.test/board",
            )
            complex_args = SimpleNamespace(
                target=complex_target,
                tier="L1",
                verdict=complex_meta["verdict"],
                report_version="v0.9",
            )
            complex_errs = archive_report.validate_inputs(complex_args, complex_md, manifest, cfg=cfg)
            self.assertEqual([], complex_errs, f"scaffold complex report failed validate_inputs: {complex_errs}")

    def test_scaffold_multi_defect_fail_report_passes_gates_and_rejects_pass_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir, manifest = self._make_shots_dir(Path(tmp))
            manifest[1]["failureEvidence"] = True
            manifest[1]["failureReason"] = "点击保存按钮后接口返回 HTTP 500，弹窗卡死"

            with self.assertRaisesRegex(ValueError, "禁止将 Verdict 设为 pass"):
                scaffold_report_md.build_scaffold_markdown(
                    manifest=manifest,
                    target="任务看板异常阻断验收",
                    url="https://example.test/board",
                    requested_verdict="pass",
                )

            cli_defects = [
                scaffold_report_md._parse_defect_arg("P0|任务保存接口|点击保存返回 HTTP 500 且页面未给恢复提示|02-action-result", 1),
                scaffold_report_md._parse_defect_arg("P2|移动端副标题|390px 宽度下副标题折为两行但不遮挡按钮|03-mobile-check", 2),
            ]
            cli_gaps = [
                scaffold_report_md._parse_gap_arg("GAP-01|邮件通知投递|测试沙箱关闭了外部 SMTP 发信", 1),
            ]
            md_text, meta = scaffold_report_md.build_scaffold_markdown(
                manifest=manifest,
                target="任务看板异常阻断验收",
                url="https://example.test/board",
                cli_defects=cli_defects,
                cli_gaps=cli_gaps,
            )
            self.assertEqual("fail", meta["verdict"])
            self.assertEqual({"total": 2, "P0": 1, "P1": 0, "P2": 1, "P3": 0}, meta["defects"])
            self.assertEqual(1, meta["gaps"])

            args = SimpleNamespace(
                target="任务看板异常阻断验收",
                tier="L1",
                verdict=meta["verdict"],
                report_version="v0.9",
            )
            cfg = {"screenshot": {"outDir": str(out_dir)}, "report": {"localOutDir": str(out_dir)}}
            errs = archive_report.validate_inputs(args, md_text, manifest, cfg=cfg)
            self.assertEqual([], errs, f"scaffold fail report failed validate_inputs: {errs}")

            compiled = _compile_md(md_text, manifest)
            html_out = archive_report.build_interactive_html("任务看板异常阻断验收", "fail", compiled, manifest)
            ssot_m = re.search(r'<script type="application/json" id="report-ssot-summary">([^<]+)</script>', html_out)
            ssot_data = json.loads(ssot_m.group(1))
            self.assertEqual(3, ssot_data["totalChecks"])
            self.assertEqual(2, ssot_data["passedChecks"])
            self.assertEqual(1, ssot_data["failedChecks"])
            self.assertEqual({"total": 2, "P0": 1, "P1": 0, "P2": 1}, ssot_data["defects"])
            self.assertEqual(1, ssot_data["scopeGaps"])

    def test_not_run_manual_failure_and_p2_failure_evidence_preserve_ssot(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir, manifest = self._make_shots_dir(Path(tmp))
            # 1) status='not-run' 必须识别为待执行并推导为 conditional，自动生成执行覆盖账本，不得误计为通过
            not_run_mani = [dict(m) for m in manifest]
            not_run_mani[1] = {**not_run_mani[1], "status": "not-run"}
            nr_md, nr_meta = scaffold_report_md.build_scaffold_markdown(
                manifest=not_run_mani,
                target="任务看板部分待执行验收",
                url="https://example.test/board",
            )
            self.assertEqual("conditional", nr_meta["verdict"])
            self.assertEqual(1, nr_meta["idleChecks"])
            self.assertEqual(2, nr_meta["passedChecks"])
            self.assertIn("## 执行覆盖账本", nr_md)
            nr_args = SimpleNamespace(target="任务看板部分待执行验收", tier="L1", verdict="conditional", report_version="v0.9")
            cfg = {"screenshot": {"outDir": str(out_dir)}, "report": {"localOutDir": str(out_dir)}}
            self.assertEqual([], archive_report.validate_inputs(nr_args, nr_md, not_run_mani, cfg=cfg))

            # 2) manualStatus='不通过' 且 automatedStatus='通过' 必须在骨架与 HTML 账本中一致判为未通过
            manual_fail_mani = [dict(m) for m in manifest]
            manual_fail_mani[0] = {**manual_fail_mani[0], "automatedStatus": "通过", "manualStatus": "不通过"}
            mf_md, mf_meta = scaffold_report_md.build_scaffold_markdown(
                manifest=manual_fail_mani,
                target="人工视觉复核未通过验收",
                url="https://example.test/board",
            )
            self.assertEqual("fail", mf_meta["verdict"])
            self.assertEqual(1, mf_meta["failedChecks"])
            mf_html = archive_report.build_interactive_html("人工视觉复核", "fail", _compile_md(mf_md, manual_fail_mani), manual_fail_mani)
            mf_ssot = json.loads(re.search(r'<script type="application/json" id="report-ssot-summary">([^<]+)</script>', mf_html).group(1))
            self.assertEqual(1, mf_ssot["failedChecks"])

            # 3) failureEvidence=True 且 failureSeverity='P2'（即便带 warnings 与 automatedStatus='不通过'）不得升级为失败项
            p2_ev_mani = [dict(m) for m in manifest]
            p2_ev_mani[2] = {
                **p2_ev_mani[2],
                "automatedStatus": "不通过",
                "warnings": ["窄屏辅助说明换两行"],
                "failureEvidence": True,
                "failureSeverity": "P2",
                "failureReason": "窄屏辅助说明换两行但主按钮可正常点击",
            }
            p2_md, p2_meta = scaffold_report_md.build_scaffold_markdown(
                manifest=p2_ev_mani,
                target="非阻断P2证据分级核验",
                url="https://example.test/board",
            )
            self.assertEqual("conditional", p2_meta["verdict"])
            self.assertEqual(0, p2_meta["failedChecks"])
            self.assertEqual({"total": 1, "P0": 0, "P1": 0, "P2": 1, "P3": 0}, p2_meta["defects"])
            p2_html = archive_report.build_interactive_html("非阻断P2证据", "conditional", _compile_md(p2_md, p2_ev_mani), p2_ev_mani)
            p2_ssot = json.loads(re.search(r'<script type="application/json" id="report-ssot-summary">([^<]+)</script>', p2_html).group(1))
            self.assertEqual(0, p2_ssot["failedChecks"])
            self.assertEqual(0, p2_ssot["defects"]["P1"])
            self.assertEqual(1, p2_ssot["defects"]["P2"])

            # 4) 待执行项被 CLI P0 缺陷或运行态 500 命中回退时必须清除 isIdle，保证通过+失败+待测==总数
            all_idle_mani = [{**dict(m), "status": "not-run"} for m in manifest]
            fb_defects = [scaffold_report_md._parse_defect_arg("P0|全局崩溃|首屏直接报错 HTTP 500", 1)]
            fb_md, fb_meta = scaffold_report_md.build_scaffold_markdown(
                manifest=all_idle_mani,
                target="待执行回退互斥校验",
                url="https://example.test/board",
                cli_defects=fb_defects,
            )
            self.assertEqual("fail", fb_meta["verdict"])
            self.assertEqual(
                fb_meta["totalChecks"],
                fb_meta["passedChecks"] + fb_meta["failedChecks"] + fb_meta["idleChecks"],
            )
            self.assertEqual(1, fb_meta["failedChecks"])
            self.assertEqual(2, fb_meta["idleChecks"])

            # 5) 首屏去负重：冗长数字复读引用块自动收敛为一句短人话，数字由下方胶囊统一承载
            bloated_md = (
                "> 实走结论：本轮共 3 项检查全部通过（3/3），阻断与严重缺陷 0 个，另附范围边界说明 1 项，配齐 3 张实拍截图。\n\n"
                "## 步骤 1\n\n{{IMG:01-nav-entry}}\n\n## 步骤 2\n\n{{IMG:02-action-result}}\n\n## 步骤 3\n\n{{IMG:03-mobile-check}}\n"
            )
            clean_hero_html = archive_report.build_interactive_html("去负重测试", "pass", _compile_md(bloated_md, manifest), manifest)
            hero_block = clean_hero_html.split('<header class="hero">', 1)[1].split("</header>", 1)[0]
            self.assertIn("走了一遍没发现问题，可以放行。", hero_block)
            self.assertNotIn("阻断与严重缺陷 0 个", hero_block)
            self.assertIn("<span>通过</span><strong>3/3</strong>", hero_block)

            idle_pass_ssot = design_ledger_view.compute_report_ssot(
                verdict="pass",
                markdown_content="",
                manifest=not_run_mani,
                figure_srcs={f"fig-{m['name']}": f"https://assets.example.test/{m['name']}.png" for m in not_run_mani},
                video_chapters=None,
                problem_items=[],
                row_gap_count=0,
                figure_key_fn=archive_report._figure_key,
                figure_anchor_fn=archive_report._figure_anchor,
                evidence_caption_fn=archive_report._evidence_caption,
            )
            self.assertNotIn("全部通过", idle_pass_ssot["plain_lead"])
            self.assertIn("待测项", idle_pass_ssot["plain_lead"])


if __name__ == "__main__":
    unittest.main()
