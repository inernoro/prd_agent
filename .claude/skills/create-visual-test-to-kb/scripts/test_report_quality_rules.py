#!/usr/bin/env python3
"""标准驱动的视觉验收报告质量规则（VR-01 至 VR-10）与一周实战修复回归测试。

对应正本：doc/rule.acceptance.report-quality.md
覆盖：
1. 规则发现引擎（report_quality_rules.py）对 VR-01..VR-10 的精确检出能力；
2. 源头修复（archive_report.py / design_ledger_view.py）消除真实线上翻车场景：
   - ad8b0064 场景：标题含「双分支 V13」、手机 10 步流程、双端重名视频跳点、重复 H1；
   - c72e7284 / 5576d45e 场景：无 P0-P3 列的缺陷表、纯自然段覆盖缺口、看整体布局无单点机械尾巴、科普条噪音；
   - 33690588 场景：P3 表格下方自然段夹带 P1、fail 不通过却输出占位套话导语；
   - 69cb6579 场景：有视频与字幕轨但未传章节跳点；
   - DSN-* 设计稿闭环绑定与 acceptance-meta 追溯校验。
"""

from __future__ import annotations

import datetime
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import archive_report  # noqa: E402
import design_ledger_view  # noqa: E402
import report_quality_rules as qr  # noqa: E402


def _make_args(**overrides):
    base = {
        "verdict": "pass",
        "tier": "L2",
        "report_kind": "功能验收",
        "report_date": "2026-12-27",
        "report_version": "v0.9",
        "target": "测试目标",
        "module": "",
        "folder_path": "",
        "branch": "main",
        "commit": "dabc4f1b22",
        "task_id": "",
        "design": "",
    }
    base.update(overrides)
    return SimpleNamespace(**base)


class ReportQualityRulesDetectionTests(unittest.TestCase):
    """验证 VR-01..VR-10 能稳定检出每一类真实偏差。"""

    def test_vr01_detects_empty_focus_fallback_on_conditional_report(self):
        html = """<!doctype html><html><head><title>缺陷复测 · 样例</title></head><body>
        <header class="hero"><span class="badge conditional">原则性通过</span><p class="lead">可以体验。</p></header>
        <section class="failure-focus is-conditional"><div class="problem-card is-risk">
        <strong><span>条件</span>请查看正文风险与缺口清单</strong>
        <p>报告 Verdict 为原则性通过，但未抽取到结构化重点项。</p></div></section>
        <article id="reportBody"><h1>标题</h1><h2>覆盖缺口</h2><p>缺少真机验证。</p></article>
        </body></html>"""
        res = qr.audit_report_html(html, verdict="conditional")
        self.assertFalse(res["ok"])
        rule_ids = {f["ruleId"] for f in res["errors"]}
        self.assertIn("VR-01", rule_ids)

    def test_vr02_and_vr08_detect_tautology_lead_and_fail_zero_defects(self):
        html = """<!doctype html><html><head><title>功能验收 · 知识库</title></head><body>
        <header class="hero"><span class="badge fail">不通过</span>
        <p class="lead">「报告总判定为不通过（存在阻断放行条件）」没通过，修好复测后再放行。</p></header>
        <section id="design-acceptance-ledger">
        <script type="application/json" id="report-ssot-summary">{"verdict":"fail","totalChecks":10,"passedChecks":9,"failedChecks":1,"idleChecks":0,"screenshots":9,"defects":{"total":0,"P0":0,"P1":0,"P2":0},"scopeGaps":1}</script>
        <span data-row-id="verdict-blocker-guard"></span></section>
        <article id="reportBody"><h1>标题</h1></article></body></html>"""
        res = qr.audit_report_html(html, verdict="fail")
        self.assertFalse(res["ok"])
        err_ids = {f["ruleId"] for f in res["errors"]}
        self.assertIn("VR-02", err_ids)
        self.assertIn("VR-08", err_ids)

    def test_vr03_detects_misparsed_branch_v13_against_meta(self):
        html = """<!doctype html><html><head><title>缺陷复测 · 模型网关双分支 V13 浮窗</title></head><body>
        <header class="hero"><span class="badge pass">通过</span><p class="lead">可以正常使用。</p></header>
        <section id="design-acceptance-ledger"><small class="dc-round">实走新测 · 分支 V13 · 2026-12-27</small></section>
        <article id="reportBody"><h1>标题</h1><!-- acceptance-meta
branch: main
verdict: pass
--></article></body></html>"""
        res = qr.audit_report_html(html, verdict="pass")
        self.assertFalse(res["ok"])
        self.assertIn("VR-03", {f["ruleId"] for f in res["errors"]})

    def test_vr04_detects_mobile_flow_dumped_into_compare(self):
        rows = "".join(
            f'<li class="dc-row" data-dc-row data-state="passed" data-way="compare" data-screen="移动端触控画面">'
            f'<button class="dc-row-head"><span class="dc-what"><strong>窄屏 · 点击展开第 {i} 步并保存</strong>'
            f'<small><span class="dc-slot">手机浅色 · 390x844</span></small></span></button></li>'
            for i in range(1, 6)
        )
        html = f"""<!doctype html><html><head><title>手机流程测试</title></head><body>
        <section id="design-acceptance-ledger">
        <section class="dc-group" id="dc-way-card-compare" data-dc-group-mode="way"><ul class="dc-list">{rows}</ul></section>
        </section><article id="reportBody"><h1>标题</h1></article></body></html>"""
        res = qr.audit_report_html(html, verdict="pass")
        self.assertIn("VR-04", {f["ruleId"] for f in res["warnings"]})

    def test_vr05_blocks_zero_chapter_video_and_warns_duplicate_chapters(self):
        html_zero = """<!doctype html><html><head><title>视频零跳点</title></head><body>
        <section class="viewer has-video" id="acceptance-main-stage">
        <video data-acceptance-video src="data:video/mp4;base64,AAAA"></video>
        </section><article id="reportBody"><h1>标题</h1></article></body></html>"""
        res_zero = qr.audit_report_html(html_zero, verdict="pass")
        self.assertFalse(res_zero["ok"])
        self.assertIn("VR-05", {f["ruleId"] for f in res_zero["errors"]})

        html_dup = """<!doctype html><html><head><title>双端重名跳点</title></head><body>
        <section class="viewer has-video" id="acceptance-main-stage">
        <video data-acceptance-video src="data:video/mp4;base64,AAAA"></video>
        <div class="vw-chapters">
        <button class="vw-chapter" data-vw-seek="1.0"><b>0:01</b><span>点击黑洞</span></button>
        <button class="vw-chapter" data-vw-seek="5.0"><b>0:05</b><span>收起面板</span></button>
        <button class="vw-chapter" data-vw-seek="11.0"><b>0:11</b><span>点击黑洞</span></button>
        <button class="vw-chapter" data-vw-seek="15.0"><b>0:15</b><span>收起面板</span></button>
        </div></section><article id="reportBody"><h1>标题</h1></article></body></html>"""
        res_dup = qr.audit_report_html(html_dup, verdict="pass")
        self.assertTrue(res_dup["ok"])
        self.assertIn("VR-05", {f["ruleId"] for f in res_dup["warnings"]})

    def test_vr06_warns_on_bloat_and_long_video_unless_fault_exempt(self):
        nav_items = "".join(
            f'<a data-shot-name="{i:02d}-step"><div class="nav-copy"><span>图{i:02d}</span><small>步骤 {i}</small></div></a>'
            for i in range(1, 45)
        )
        html = f"""<!doctype html><html><head><title>超大报告</title></head><body>
        <aside><div class="evidence-nav">{nav_items}</div></div><div id="side-panel-contents"></div></aside>
        <section class="viewer has-video" id="acceptance-main-stage">
        <span class="vw-vnote">视频按原速播放，共 05:08。</span>
        <video data-acceptance-video src="data:video/mp4;base64,AAAA"></video>
        <button class="vw-chapter" data-vw-seek="10.0"><b>0:10</b><span>步骤一</span></button>
        </section><article id="reportBody"><h1>标题</h1></article></body></html>"""
        res = qr.audit_report_html(html, verdict="pass")
        vr06 = [f for f in res["warnings"] if f["ruleId"] == "VR-06"]
        self.assertEqual(len(vr06), 2)  # both shot count > 40 and video > 180s

    def test_vr07_detects_dup_h1_boilerplate_note_and_emoji(self):
        html = """<!doctype html><html><head><title>测试报告 \u2705</title></head><body>
        <article id="reportBody"><h1>A</h1><h1>B</h1>
        <div class="method-note"><strong>这是什么测试：</strong>测试 <span>基础知识：MAP 企业级自动化验收规范。</span></div>
        </article></body></html>"""
        res = qr.audit_report_html(html, verdict="pass")
        self.assertFalse(res["ok"])
        vr07 = [f for f in res["errors"] if f["ruleId"] == "VR-07"]
        self.assertEqual(len(vr07), 3)

    def test_vr09_and_vr10_detect_robotic_tail_single_viewport_dual_claim_and_unbound_dsn(self):
        html = """<!doctype html><html><head><title>缺陷复测 · DSN-7D11579A 双端验收</title></head><body>
        <aside><div class="evidence-nav">
        <a data-shot-name="01m-a"><div class="nav-copy"><span>图01M</span><small>触控端 · 进入页 看整体布局，无单点。</small></div></a>
        <a data-shot-name="02m-b"><div class="nav-copy"><span>图02M</span><small>触控端 · 恢复页 看整体布局，无单点。</small></div></a>
        </div></div><div id="side-panel-contents"></div></aside>
        <article id="reportBody"><h1>标题</h1><p>关联 DSN-7D11579A。</p></article></body></html>"""
        res = qr.audit_report_html(html, verdict="pass")
        warn_ids = [f["ruleId"] for f in res["warnings"]]
        self.assertGreaterEqual(warn_ids.count("VR-09"), 2)
        self.assertIn("VR-10", warn_ids)


class EndToEndWeek1FixRegressionTests(unittest.TestCase):
    """验证源头修复在真实一周问题样本场景下一次性全通过 VR-01..VR-10。"""

    def test_ad8b0064_dual_branch_v13_recompiled_passes_all_rules(self):
        """重现 2026-12-27 ad8b0064：标题含「双分支 V13」、双端 10 步流程、重名跳点、双 H1。"""
        manifest = [
            {"name": "01-desktop-a3-entry", "caption": "步骤 1 · 桌面 · 打开登录页并展开帮助", "isMobile": False, "viewport": {"width": 1440, "height": 900}},
            {"name": "02-desktop-a3-open", "caption": "步骤 2 · 桌面 · 点击 A3 黑洞展开面板", "isMobile": False, "viewport": {"width": 1440, "height": 900}},
            {"name": "03-desktop-a3-close", "caption": "步骤 3 · 桌面 · 点击 CDS 收起面板", "isMobile": False, "viewport": {"width": 1440, "height": 900}},
            {"name": "04-mobile-a3-entry", "caption": "步骤 4 · 窄屏 · 展开登录帮助核对单黑洞", "isMobile": True, "viewportClass": "mobile", "viewport": {"width": 390, "height": 844}},
            {"name": "05-mobile-a3-open", "caption": "步骤 5 · 窄屏 · 点击 A3 黑洞展开面板", "isMobile": True, "viewportClass": "mobile", "viewport": {"width": 390, "height": 844}},
            {"name": "06-mobile-a3-close", "caption": "步骤 6 · 窄屏 · 点击 CDS 收起面板", "isMobile": True, "viewportClass": "mobile", "viewport": {"width": 390, "height": 844}},
        ]
        img_md = {m["name"]: f"![{m['caption']}](https://assets.example.test/{m['name']}.png)" for m in manifest}
        fig_srcs = {archive_report._figure_anchor(archive_report._figure_key(m["name"])): f"https://assets.example.test/{m['name']}.png" for m in manifest}
        body = (
            "# 缺陷复测 · CDS 浮窗 / 模型网关双分支 V13 浮窗 · 2026-12-27\n\n"
            "## 给你的一页结论\n\n"
            "| 问题 | 回答 |\n|---|---|\n"
            "| 现在能不能用 | 可以正常使用。两个登录页都只显示一个黑洞。 |\n\n"
            "## 验收地址与操作入口\n\n"
            "打开 https://main-prd-agent-llmgw.miduo.org/login\n\n"
            "## 改动断言表\n\n| 目标 | 预期 |\n|---|---|\n| 单黑洞 | 只显示一个 |\n\n"
            "## 缺陷清单\n\n| 编号 | 严重级 | 现象 |\n|---|---|---|\n| 无 | 无 | 均未发现 P0-P3 缺陷 |\n\n"
            + "\n\n".join(f"## 步骤 {i}\n\n{{{{IMG:{m['name']}}}}}" for i, m in enumerate(manifest, 1))
        )
        now = datetime.datetime(2026, 12, 27, 2, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
        args = _make_args(
            target="模型网关双分支 V13 浮窗",
            branch="main",
            commit="4c039a7b60",
            task_id="atask_demo001",
            design="DSN-7D11579A",
        )
        body_with_time = archive_report.ensure_report_time(body, "2026-12-27 02:00")
        meta = archive_report.build_meta("acc-demo", now, "cds", args, "")
        md = archive_report.assemble(
            "缺陷复测 · CDS 浮窗 / 模型网关双分支 V13 浮窗 · 2026-12-27",
            body_with_time,
            "",
            meta,
            img_md=img_md,
            manifest_names=[m["name"] for m in manifest],
        )
        chapters = [
            {"name": "01-desktop-a3-entry", "label": "展开登录帮助", "timeSec": 2.0},
            {"name": "02-desktop-a3-open", "label": "点击黑洞", "timeSec": 6.0},
            {"name": "03-desktop-a3-close", "label": "收起面板", "timeSec": 10.0},
            {"name": "04-mobile-a3-entry", "label": "展开登录帮助", "timeSec": 18.0},
            {"name": "05-mobile-a3-open", "label": "点击黑洞", "timeSec": 22.0},
            {"name": "06-mobile-a3-close", "label": "收起面板", "timeSec": 26.0},
        ]
        html = archive_report.build_interactive_html(
            "缺陷复测 · CDS 浮窗 / 模型网关双分支 V13 浮窗 · 2026-12-27",
            "pass",
            md,
            manifest,
            figure_srcs=fig_srcs,
            video_src="data:video/mp4;base64,AAAAGGZ0eXBtcDQyAAAAAG1wNDI=",
            video_chapters=chapters,
        )

        # 1) 分支必须为 main，不得误抓 V13（标题含「双分支 V13」，因此断言账本元信息行）
        self.assertIn("· 分支 main", html)
        self.assertNotIn("· 分支 V13", html)
        # 2) 双端重名跳点自动区分桌面/手机前缀
        self.assertIn("桌面 · 点击黑洞", html)
        self.assertIn("手机 · 点击黑洞", html)
        # 3) 移动端流程步归入「流程」，而非全部归入「对照图」
        self.assertNotIn('id="dc-way-card-compare"', html)
        self.assertIn('id="dc-way-card-flow"', html)
        # 4) 单 H1 + 零 method-note 科普条 + 自动生成跨视口 sceneSwitches
        res = qr.audit_report_html(html, verdict="pass", metadata={"branch": "main"})
        self.assertTrue(res["ok"], f"expected ok, got errors={res['errors']}")
        self.assertEqual(res["warnings"], [], f"expected zero warnings, got {res['warnings']}")
        self.assertEqual(res["metrics"]["bodyH1Count"], 1)
        self.assertEqual(res["metrics"]["methodNoteCount"], 0)
        self.assertGreaterEqual(res["metrics"]["sceneSwitchCount"], 1)

    def test_c72e7284_ungraded_defects_prose_gap_and_robotic_tail_fixed(self):
        """重现 c72e7284 / 5576d45e：无严重级缺陷表 + 自然段覆盖缺口 + 看整体布局机械尾巴。"""
        manifest = [
            {"name": "01-desktop-record", "caption": "电脑端 · 打开录音页 看整体布局，无单点。", "isMobile": False},
            {"name": "02m-mobile-recover", "caption": "触控端 · 断网恢复后继续录音 看整体布局，无单点。", "isMobile": True, "viewportClass": "mobile"},
        ]
        img_md = {m["name"]: f"![{m['caption']}](https://assets.example.test/{m['name']}.png)" for m in manifest}
        fig_srcs = {archive_report._figure_anchor(archive_report._figure_key(m["name"])): f"https://assets.example.test/{m['name']}.png" for m in manifest}
        body = (
            "# 缺陷复测 · 山野录音双端验收\n\n"
            "## 覆盖缺口\n\n"
            "手机画面来自触控浏览器，尚未在实体手机上验证系统锁屏持续收音。\n\n"
            "## 缺陷清单\n\n"
            "| 问题 | 观察结果 | 处理状态 |\n"
            "|---|---|---|\n"
            "| Android Chrome 曾在解锁后无响应 | 早前模拟器出现一次，之后三轮通过 | 保留风险，根因未确认 |\n\n"
            "## 步骤 1\n\n{{IMG:01-desktop-record}}\n\n"
            "## 步骤 2\n\n{{IMG:02m-mobile-recover}}\n"
        )
        now = datetime.datetime(2026, 12, 27, 2, 10, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
        meta = archive_report.build_meta("acc-cond", now, "cds", _make_args(verdict="conditional"), "")
        md = archive_report.assemble(
            "缺陷复测 · 山野录音双端验收 · 2026-12-27",
            body,
            "",
            meta,
            img_md=img_md,
            manifest_names=[m["name"] for m in manifest],
        )
        html = archive_report.build_interactive_html(
            "缺陷复测 · 山野录音双端验收 · 2026-12-27",
            "conditional",
            md,
            manifest,
            figure_srcs=fig_srcs,
            video_fallback_note="纯静态复核模式",
        )
        self.assertNotIn("未抽取到结构化重点项", html)
        self.assertIn("Android Chrome 曾在解锁后无响应", html)
        self.assertIn("GAP-01", html)
        self.assertNotIn("看整体布局，无单点", html)
        res = qr.audit_report_html(html, verdict="conditional", metadata={"branch": "main"})
        self.assertTrue(res["ok"], f"expected ok, got errors={res['errors']}")
        self.assertEqual(res["warnings"], [], f"expected zero warnings, got {res['warnings']}")

    def test_33690588_prose_p1_after_p3_table_never_produces_tautology_lead(self):
        """重现 33690588：P3 表格下方自然段含 P1 失败，不能漏抽也不能输出占位套话导语。"""
        manifest = [
            {"name": "01-desktop-search", "caption": "步骤 1 · 桌面 · 输入关键词搜索知识库", "isMobile": False},
        ]
        img_md = {m["name"]: f"![{m['caption']}](https://assets.example.test/{m['name']}.png)" for m in manifest}
        fig_srcs = {archive_report._figure_anchor(archive_report._figure_key(m["name"])): f"https://assets.example.test/{m['name']}.png" for m in manifest}
        body = (
            "## 缺陷清单\n\n"
            "| 编号 | 严重级 | 现象 | 证据 |\n"
            "|---|---|---|---|\n"
            "| D01 | P3 | 搜索框占位字轻微截断 | [图01](#fig-01-desktop-search) |\n\n"
            "P1 见 00:50，预览挂件会话检查 5 次被浏览器拦截。\n\n"
            "## 步骤 1\n\n{{IMG:01-desktop-search}}\n"
        )
        now = datetime.datetime(2026, 12, 27, 2, 15, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
        meta = archive_report.build_meta("acc-fail", now, "cds", _make_args(verdict="fail"), "")
        md = archive_report.assemble(
            "功能验收 · 知识库复验 · 2026-12-27",
            body,
            "",
            meta,
            img_md=img_md,
            manifest_names=[m["name"] for m in manifest],
        )
        html = archive_report.build_interactive_html(
            "功能验收 · 知识库复验 · 2026-12-27",
            "fail",
            md,
            manifest,
            figure_srcs=fig_srcs,
        )
        self.assertNotIn("「报告总判定为不通过（存在阻断放行条件）」没通过", html)
        self.assertIn("预览挂件会话检查", html)
        res = qr.audit_report_html(html, verdict="fail", metadata={"branch": "main"})
        self.assertTrue(res["ok"], f"expected ok, got errors={res['errors']}")

    def test_69cb6579_video_with_subtitles_auto_derives_chapters(self):
        """重现 69cb6579：有视频和字幕轨但未传 video_chapters，自动派生有效章节跳点。"""
        manifest = [
            {"name": "01-submit", "caption": "步骤 1 · 提交视频生成", "isMobile": False},
        ]
        img_md = {m["name"]: f"![{m['caption']}](https://assets.example.test/{m['name']}.png)" for m in manifest}
        fig_srcs = {archive_report._figure_anchor(archive_report._figure_key(m["name"])): f"https://assets.example.test/{m['name']}.png" for m in manifest}
        subtitles = [
            {"phase": "intent", "badge": "即将操作", "text": "点击生成样片", "startSec": 2.0, "endSec": 5.0, "shotName": "01-submit", "status": "pass"},
            {"phase": "verify", "badge": "通过", "text": "已有样片可播放下载", "startSec": 5.0, "endSec": 9.0, "shotName": "01-submit", "status": "pass"},
        ]
        now = datetime.datetime(2026, 12, 27, 2, 20, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
        meta = archive_report.build_meta("acc-ch", now, "cds", _make_args(verdict="pass"), "")
        md = archive_report.assemble(
            "分支验收 · 快速创作视频 · 2026-12-27",
            "## 步骤 1\n\n{{IMG:01-submit}}\n",
            "",
            meta,
            img_md=img_md,
            manifest_names=[m["name"] for m in manifest],
        )
        html = archive_report.build_interactive_html(
            "分支验收 · 快速创作视频 · 2026-12-27",
            "pass",
            md,
            manifest,
            figure_srcs=fig_srcs,
            video_src="data:video/mp4;base64,AAAAGGZ0eXBtcDQyAAAAAG1wNDI=",
            video_chapters=[],
            video_subtitles=subtitles,
        )
        res = qr.audit_report_html(html, verdict="pass", metadata={"branch": "main"})
        self.assertTrue(res["ok"], f"expected ok, got errors={res['errors']}")
        self.assertGreaterEqual(res["metrics"]["chapterCount"], 1)

    def test_defect_row_containing_10_items_not_dropped_by_sentinel(self):
        """PR #2639 A类评审修复：包含「10 项」或「0 项」子串的真实缺陷行绝不能被无缺陷哨兵误删。"""
        md = (
            "## 缺陷清单\n\n"
            "| 编号 | 严重级 | 现象 |\n"
            "|---|---|---|\n"
            "| D01 | P1 | 列表加载后丢失 10 项记录 |\n\n"
            "P1: 导出任务少写了 20 项历史记录。\n"
        )
        items = archive_report._collect_problem_items(md, [])
        titles = [it["title"] for it in items]
        self.assertEqual(len(items), 2, f"expected both P1 defects preserved, got {items}")
        self.assertTrue(any("10 项" in t for t in titles))
        self.assertTrue(any("20 项" in t for t in titles))

    def test_prose_gap_fallback_does_not_invent_gaps_from_intro_or_zero_gap_text(self):
        """PR #2639 A类评审修复：引导语或「无未覆盖边界」说明绝不能被虚构为 GAP-01。"""
        md_zero = (
            "## 覆盖缺口\n\n"
            "以下说明本轮验收边界：\n\n"
            "本轮无未覆盖边界，所有核心场景均已完整覆盖。\n"
        )
        self.assertEqual(archive_report._collect_problem_items(md_zero, []), [])

        md_with_table = (
            "## 覆盖缺口\n\n"
            "见下表说明本轮范围。\n\n"
            "| 模块 | 说明 |\n"
            "|---|---|\n"
            "| 首页 | 全部完成 |\n"
        )
        self.assertEqual(archive_report._collect_problem_items(md_with_table, []), [])

    def test_empty_branch_meta_never_swallows_next_commit_line(self):
        """PR #2639 A类评审修复：空 branch: 不得跨换行吞掉下一行 commit: abc123。"""
        now = datetime.datetime(2026, 12, 27, 4, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
        meta = archive_report.build_meta("acc-empty-br", now, "cds", _make_args(branch="", commit="abc123"), "")
        _, branch = design_ledger_view._extract_target_links(f"# 标题\n\n## 正文\n\n内容{meta}")
        self.assertEqual(branch, "")

        # VR-03 同样应拦截跨行泄露的元数据键
        leaked_html = """<!doctype html><html><head><title>测试</title></head><body>
        <section id="design-acceptance-ledger"><small class="dc-round">实走新测 · 分支 commit: abc123 · 2026-12-27</small></section>
        <article id="reportBody"><h1>测试</h1><!-- acceptance-meta
branch: 
commit: abc123
--></article></body></html>"""
        res = qr.audit_report_html(leaked_html, verdict="pass")
        self.assertFalse(res["ok"])
        self.assertIn("VR-03", {f["ruleId"] for f in res["errors"]})

    def test_overflow_and_background_visual_shots_stay_in_compare(self):
        """PR #2639 第二轮修复：英文词 overflow/background 不得误命中 flow/back 动作词。"""
        shot_overflow = {"name": "01-mobile-overflow-check", "isMobile": True, "viewportClass": "mobile"}
        self.assertEqual(
            design_ledger_view._classify_way(1, shot_overflow, "移动端溢出与版式核对"),
            "compare",
        )
        shot_bg = {"name": "02-background-contrast", "isMobile": True, "viewportClass": "mobile"}
        self.assertEqual(
            design_ledger_view._classify_way(2, shot_bg, "深色背景对比度视觉对照"),
            "compare",
        )

    def test_numbered_and_mixed_prose_gap_sentences_extracted(self):
        """PR #2639 第二轮修复：带序号标题与混合句中的真实未覆盖边界仍可抽取。"""
        md = (
            "## 3. 覆盖缺口\n\n"
            "尚未在实体手机验证系统锁屏持续收音。其余桌面核心场景已全部覆盖。\n"
        )
        items = archive_report._collect_problem_items(md, [])
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["badge"], "GAP-01")
        self.assertIn("实体手机", items[0]["detail"])

    def test_derived_chapters_propagate_to_ledger_figures_and_scene_switches(self):
        """PR #2639 第二轮修复：字幕派生跳点必须同步驱动缩略图秒数、账本 seekSec 与双端 sceneSwitches。"""
        manifest = [
            {"name": "01-desktop-open", "caption": "步骤 1 · 桌面 · 打开登录页", "isMobile": False},
            {"name": "02-mobile-open", "caption": "步骤 2 · 手机 · 点击展开面板", "isMobile": True, "viewportClass": "mobile"},
        ]
        img_md = {m["name"]: f"![{m['caption']}](https://assets.example.test/{m['name']}.png)" for m in manifest}
        fig_srcs = {archive_report._figure_anchor(archive_report._figure_key(m["name"])): f"https://assets.example.test/{m['name']}.png" for m in manifest}
        subtitles = [
            {"phase": "intent", "badge": "即将操作", "text": "打开登录页", "startSec": 2.0, "endSec": 5.0, "shotName": "01-desktop-open", "status": "pass"},
            {"phase": "intent", "badge": "即将操作", "text": "切换手机展开面板", "startSec": 12.0, "endSec": 16.0, "shotName": "02-mobile-open", "status": "pass"},
        ]
        now = datetime.datetime(2026, 12, 27, 4, 10, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
        meta = archive_report.build_meta("acc-prop", now, "cds", _make_args(verdict="pass"), "")
        md = archive_report.assemble(
            "功能验收 · 双端派生跳点 · 2026-12-27",
            "## 步骤 1\n\n{{IMG:01-desktop-open}}\n\n## 步骤 2\n\n{{IMG:02-mobile-open}}\n",
            "",
            meta,
            img_md=img_md,
            manifest_names=[m["name"] for m in manifest],
        )
        html = archive_report.build_interactive_html(
            "功能验收 · 双端派生跳点 · 2026-12-27",
            "pass",
            md,
            manifest,
            figure_srcs=fig_srcs,
            video_src="data:video/mp4;base64,AAAAGGZ0eXBtcDQyAAAAAG1wNDI=",
            video_chapters=[],
            video_subtitles=subtitles,
        )
        self.assertIn('data-shot-seek="12.00"', html)
        self.assertIn('data-dc-seek="12.00"', html)
        res = qr.audit_report_html(html, verdict="pass", metadata={"branch": "main"})
        self.assertTrue(res["ok"], f"expected ok, got {res['errors']}")
        self.assertGreaterEqual(res["metrics"]["sceneSwitchCount"], 1)

    def test_cds_recent_uses_encoded_project_id_query_param(self):
        """PR #2639 第二轮修复：线上巡检列表接口必须传 projectId 并编码。"""
        self.assertEqual(qr._build_reports_list_path("prd-agent"), "/api/reports?projectId=prd-agent")
        self.assertEqual(qr._build_reports_list_path("a/b c"), "/api/reports?projectId=a%2Fb%20c")
        self.assertEqual(qr._build_reports_list_path(""), "/api/reports")

    def test_cds_recent_matches_canonical_project_id_via_project_slug(self):
        """PR #2639 第三轮修复：--project 传 slug 时必须保留规范 projectId + projectSlug 匹配的报告。"""
        calls = []

        def fake_request(method, path, timeout=15):
            calls.append((method, path))
            return 200, {}, {}

        items = [
            {"id": "rep_keep", "projectId": "defd4695ab5f", "projectSlug": "prd-agent"},
            {"id": "rep_other", "projectId": "other000111", "projectSlug": "other-app"},
            {"id": "rep_legacy", "projectId": ""},
        ]
        tokens = qr._resolve_project_tokens(fake_request, "prd-agent", items)
        self.assertEqual(calls, [])
        kept = [r["id"] for r in items if qr._matches_project_filter(r, tokens)]
        self.assertEqual(kept, ["rep_keep", "rep_legacy"])

        # 直接传规范 projectId 同样命中
        tokens_by_id = qr._resolve_project_tokens(fake_request, "defd4695ab5f", items)
        kept_by_id = [r["id"] for r in items if qr._matches_project_filter(r, tokens_by_id)]
        self.assertEqual(kept_by_id, ["rep_keep", "rep_legacy"])

    def test_cds_recent_resolves_canonical_project_id_when_slug_omitted(self):
        """PR #2639 第三轮修复：老接口未返回 projectSlug 时，查 /api/projects/<slug> 统一 ID 与 slug。"""
        calls = []

        def fake_request(method, path, timeout=15):
            calls.append((method, path))
            return 200, {"project": {"id": "defd4695ab5f", "slug": "prd-agent"}}, {}

        items = [
            {"id": "rep_keep", "projectId": "defd4695ab5f"},
            {"id": "rep_other", "projectId": "other000111"},
        ]
        tokens = qr._resolve_project_tokens(fake_request, "prd-agent", items)
        self.assertEqual(calls, [("GET", "/api/projects/prd-agent")])
        self.assertIn("defd4695ab5f", tokens)
        self.assertIn("prd-agent", tokens)
        kept = [r["id"] for r in items if qr._matches_project_filter(r, tokens)]
        self.assertEqual(kept, ["rep_keep"])

    def test_audit_cds_recent_keeps_canonical_project_reports_end_to_end(self):
        """端到端验证 _audit_cds_recent 在 --project 传 slug、响应带规范 projectId+projectSlug 时不会空跑。"""
        import sys
        import types
        from unittest import mock

        html = (
            '<!doctype html><html><head><title>功能验收 · 巡检样例</title></head><body>'
            '<header class="hero"><span class="badge pass">通过</span>'
            '<p class="lead">本次全部核心检查通过，可以放行。</p></header>'
            '<section id="design-acceptance-ledger">'
            '<small class="dc-round">实走新测 · 分支 main · 2026-12-27</small>'
            '<script type="application/json" id="report-ssot-summary">'
            '{"verdict":"pass","totalChecks":2,"passedChecks":2,"failedChecks":0,"idleChecks":0,'
            '"screenshots":2,"defects":{"total":0,"P0":0,"P1":0,"P2":0},"scopeGaps":0}</script>'
            '</section><article id="reportBody"><h1>功能验收 · 巡检样例</h1></article></body></html>'
        )
        fake_cdscli = types.ModuleType("cdscli")
        fake_cdscli._load_local_credentials = lambda: None
        seen_paths = []

        def fake_request(method, path, timeout=30):
            seen_paths.append((method, path))
            if path.startswith("/api/reports?"):
                return 200, {
                    "reports": [
                        {
                            "id": "rep_canonical",
                            "projectId": "defd4695ab5f",
                            "projectSlug": "prd-agent",
                            "createdAt": "2099-01-01T00:00:00Z",
                            "format": "html",
                            "verdict": "pass",
                            "branch": "main",
                        },
                        {
                            "id": "rep_other_proj",
                            "projectId": "other_999",
                            "projectSlug": "other-app",
                            "createdAt": "2099-01-01T00:00:00Z",
                            "format": "html",
                            "verdict": "pass",
                            "branch": "main",
                        },
                    ]
                }, {}
            if path == "/api/reports/rep_canonical/raw":
                return 200, html, {}
            return 404, {}, {}

        fake_cdscli._request = fake_request
        with mock.patch.dict(sys.modules, {"cdscli": fake_cdscli}):
            summary = qr._audit_cds_recent(days=7, limit=5, project="prd-agent")
        self.assertEqual(summary["totalMatched"], 1)
        self.assertEqual(summary["audited"], 1)
        self.assertEqual(summary["reports"][0]["id"], "rep_canonical")
        self.assertIn(("GET", "/api/reports?projectId=prd-agent"), seen_paths)

    def test_resolve_project_tokens_catches_system_exit_and_skips_when_direct_match_exists(self):
        """PR #2639 第四轮修复：/api/projects 兜底触发 SystemExit 时降级不中止，且已有直接命中时不发多余请求。"""
        calls = []

        def dying_request(method, path, timeout=15):
            calls.append((method, path))
            raise SystemExit(1)

        # 1) 列表已有目标项目直接匹配时，无关无 slug 项不得触发多余 /api/projects 查询
        mixed_items = [
            {"id": "rep_ok", "projectId": "defd4695ab5f", "projectSlug": "prd-agent"},
            {"id": "rep_deleted_proj", "projectId": "old_deleted", "projectSlug": None},
        ]
        tokens_direct = qr._resolve_project_tokens(dying_request, "prd-agent", mixed_items)
        self.assertEqual(calls, [])
        self.assertEqual(tokens_direct, {"prd-agent"})

        # 2) 无直接命中且回退请求通过 die()/SystemExit 失败时，安全降级返回原 token 集合
        legacy_items = [{"id": "rep_legacy", "projectId": "defd4695ab5f"}]
        tokens_fallback = qr._resolve_project_tokens(dying_request, "prd-agent", legacy_items)
        self.assertEqual(calls, [("GET", "/api/projects/prd-agent")])
        self.assertEqual(tokens_fallback, {"prd-agent"})

    def test_cds_recent_strict_returns_nonzero_when_report_has_warnings(self):
        """PR #2639 第四轮修复：--cds-recent 配合 --strict 时，仅含 warn 级告警也必须返回非零退出码。"""
        from unittest import mock

        warn_summary = {
            "days": 7,
            "totalMatched": 1,
            "audited": 1,
            "passedErrorGate": 1,
            "ruleHits": {"VR-06": 1},
            "reports": [
                {
                    "id": "rep_warn_only",
                    "createdAt": "2026-12-27T01:00:00",
                    "verdict": "pass",
                    "title": "告警样例",
                    "ok": True,
                    "errors": [],
                    "warnings": [{"ruleId": "VR-06", "severity": "warn"}],
                    "findings": [{"ruleId": "VR-06", "severity": "warn"}],
                }
            ],
        }
        with mock.patch.object(qr, "_audit_cds_recent", return_value=warn_summary):
            self.assertEqual(qr.main(["--cds-recent", "7", "--json"]), 0)
            self.assertEqual(qr.main(["--cds-recent", "7", "--strict", "--json"]), 2)

    def test_run_cds_blocks_quality_gate_before_mutating_design_task_backfill(self):
        """PR #2639 第二轮修复：VR 质量门禁拒收时绝不能先向远端 AcceptanceTask 回填结果。"""
        import tempfile
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            shot_path = Path(tmp) / "01-step.png"
            shot_path.write_bytes(b"\x89PNG\r\n\x1a\n")
            manifest = [{"name": "01-step", "caption": "步骤 1 · 打开首页", "path": str(shot_path)}]
            cfg = {"project": "prd-agent", "report": {"mode": "cds", "format": "html"}}
            args = _make_args(verdict="conditional", force=False)
            now = datetime.datetime(2026, 12, 27, 4, 15, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
            design_ctx = {"taskId": "atask_guard", "task": {"id": "atask_guard", "cases": []}}
            with mock.patch.object(
                archive_report,
                "_cds_upload_asset",
                return_value=("https://assets.example.test/01-step.png", {"sizeBytes": 8, "name": "01-step.png"}),
            ), mock.patch.object(
                archive_report._design_bridge, "backfill_task_results"
            ) as mock_backfill, mock.patch.object(archive_report, "_cds_call") as mock_call:
                with self.assertRaises(RuntimeError) as ctx:
                    archive_report.run_cds(
                        cfg,
                        args,
                        "功能验收 · 门禁先于回填 · 2026-12-27",
                        "acc-order",
                        "## 步骤 1\n\n{{IMG:01-step}}\n",
                        manifest,
                        now,
                        design_ctx=design_ctx,
                    )
                self.assertIn("VR-01", str(ctx.exception))
                mock_backfill.assert_not_called()
                mock_call.assert_not_called()


class SkillVersionBindingAndCohortAuditTests(unittest.TestCase):
    """验证技能版本单源绑定、页面出厂指纹、--force 诚实标记、队列分组与 CI 升版门禁。"""

    def test_generated_html_binds_skill_md_version_visibly_and_in_metadata(self):
        expected_ver = archive_report.get_skill_version()
        self.assertRegex(expected_ver, r"^\d+\.\d+\.\d+$")
        self.assertEqual(qr.get_current_skill_version(), expected_ver)

        manifest = [{"name": "01-home", "caption": "步骤 1 · 打开首页", "path": "01-home.png"}]
        args = _make_args(verdict="pass")
        now = datetime.datetime(2026, 12, 27, 5, 0, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
        meta = archive_report.build_meta("acc-ver-01", now, "cds", args, "")
        self.assertIn(f"skill_version: {expected_ver}", meta)
        self.assertIn("quality_gate: vr-1.0:enforced", meta)

        md = archive_report.assemble(
            "功能验收 · 版本指纹校验 · 2026-12-27",
            "## 步骤 1\n\n{{IMG:01-home}}\n",
            archive_report._with_figure_anchor("01-home", "**步骤 1**\n\n![步骤 1](https://cdn.example/01.png)"),
            meta,
            {"01-home": "![步骤 1](https://cdn.example/01.png)"},
        )
        html = archive_report.build_interactive_html(
            "功能验收 · 版本指纹校验 · 2026-12-27",
            "pass",
            md,
            manifest,
            figure_srcs={"fig-01-home": "https://cdn.example/01.png"},
        )
        self.assertIn(f'data-skill-version="{expected_ver}"', html)
        self.assertIn(f'<meta name="acceptance-skill-version" content="{expected_ver}"/>', html)
        self.assertIn('<meta name="acceptance-quality-gate" content="vr-1.0:enforced"/>', html)
        self.assertEqual(html.count(f'class="skill-version" data-skill-version="{expected_ver}"'), 2)
        self.assertEqual(html.count('class="edition-version">v0.9</small>'), 2)

        res = qr.audit_report_html(html, verdict="pass", metadata={"branch": "main"})
        self.assertTrue(res["ok"], f"expected ok, got {res['errors']}")
        self.assertEqual(res["provenance"]["skillVersion"], expected_ver)
        self.assertEqual(res["provenance"]["qualityGate"], "vr-1.0")
        self.assertEqual(res["provenance"]["gateMode"], "enforced")
        self.assertEqual(res["provenance"]["cohort"], "current-enforced")

    def test_run_cds_force_bypass_stamps_force_bypassed_fingerprint(self):
        """使用 --force 强绕阻断门禁时，入库 HTML 必须如实标注 vr-1.0:force-bypassed，不得伪装 enforced。"""
        import tempfile
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            shot_path = Path(tmp) / "01-step.png"
            shot_path.write_bytes(b"\x89PNG\r\n\x1a\n")
            manifest = [{"name": "01-step", "caption": "步骤 1 · 打开首页", "path": str(shot_path)}]
            cfg = {"project": "prd-agent", "report": {"mode": "cds", "format": "html"}}
            args = _make_args(verdict="conditional", force=True)
            now = datetime.datetime(2026, 12, 27, 5, 5, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
            captured_payloads = []

            def fake_cds_call(method, path, payload=None):
                captured_payloads.append(payload)
                return {"report": {"id": "rep_forced", "projectId": "defd4695ab5f", "folderId": "f1"}}

            with mock.patch.object(
                archive_report,
                "_cds_upload_asset",
                return_value=("https://assets.example.test/01-step.png", {"sizeBytes": 8, "name": "01-step.png"}),
            ), mock.patch.object(archive_report, "_cds_call", side_effect=fake_cds_call), mock.patch.object(
                archive_report, "_cds_base", return_value="https://cds.example.test"
            ):
                archive_report.run_cds(
                    cfg,
                    args,
                    "功能验收 · 强绕门禁指纹 · 2026-12-27",
                    "acc-force-stamp",
                    "## 步骤 1\n\n{{IMG:01-step}}\n",
                    manifest,
                    now,
                )
            self.assertEqual(len(captured_payloads), 1)
            uploaded_html = captured_payloads[0]["content"]
            self.assertIn('<meta name="acceptance-quality-gate" content="vr-1.0:force-bypassed"/>', uploaded_html)
            self.assertIn("quality_gate: vr-1.0:force-bypassed", uploaded_html)
            res = qr.audit_report_html(uploaded_html, verdict="conditional", metadata={"branch": "main"})
            self.assertEqual(res["provenance"]["gateMode"], "force-bypassed")
            self.assertEqual(res["provenance"]["cohort"], "force-bypassed")

    def test_run_local_with_vr_error_stamps_diagnostic_failed(self):
        """本地诊断模式遇到阻断错误时，HTML 必须如实标注 diagnostic-failed。"""
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            shot_path = Path(tmp) / "01-step.png"
            shot_path.write_bytes(b"\x89PNG\r\n\x1a\n")
            out_dir = Path(tmp) / "out"
            manifest = [{"name": "01-step", "caption": "步骤 1 · 打开首页", "path": str(shot_path)}]
            cfg = {"project": "prd-agent", "report": {"mode": "local", "format": "html", "localOutDir": str(out_dir)}}
            args = _make_args(verdict="conditional", force=False)
            now = datetime.datetime(2026, 12, 27, 5, 6, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))
            archive_report.run_local(
                cfg,
                args,
                "功能验收 · 本地诊断指纹 · 2026-12-27",
                "acc-local-diag",
                "## 步骤 1\n\n{{IMG:01-step}}\n",
                manifest,
                now,
            )
            html_out = (out_dir / "acc-local-diag.html").read_text(encoding="utf-8")
            self.assertIn('<meta name="acceptance-quality-gate" content="vr-1.0:diagnostic-failed"/>', html_out)
            res = qr.audit_report_html(html_out, verdict="conditional", metadata={"branch": "main"})
            self.assertEqual(res["provenance"]["cohort"], "diagnostic-failed")

    def test_markdown_format_stamps_not_applicable_instead_of_enforced(self):
        """PR #2644 评审修复：Markdown 格式未跑 HTML VR 门禁，必须标注 not-applicable 而非 enforced。"""
        import tempfile
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            shot_path = Path(tmp) / "01-step.png"
            shot_path.write_bytes(b"\x89PNG\r\n\x1a\n")
            manifest = [{"name": "01-step", "caption": "步骤 1 · 打开首页", "path": str(shot_path)}]
            args = _make_args(verdict="pass", force=False)
            now = datetime.datetime(2026, 12, 27, 5, 10, tzinfo=datetime.timezone(datetime.timedelta(hours=8)))

            # 1) run_cds with format=md
            cds_cfg = {"project": "prd-agent", "report": {"mode": "cds", "format": "md"}}
            captured_payloads = []

            def fake_cds_call(method, path, payload=None):
                captured_payloads.append(payload)
                return {"report": {"id": "rep_md", "projectId": "defd4695ab5f", "folderId": "f1"}}

            with mock.patch.object(
                archive_report,
                "_cds_upload_asset",
                return_value=("https://assets.example.test/01-step.png", {"sizeBytes": 8, "name": "01-step.png"}),
            ), mock.patch.object(archive_report, "_cds_call", side_effect=fake_cds_call), mock.patch.object(
                archive_report, "_cds_base", return_value="https://cds.example.test"
            ):
                archive_report.run_cds(
                    cds_cfg,
                    args,
                    "功能验收 · Markdown 归档 · 2026-12-27",
                    "acc-md-cds",
                    "## 步骤 1\n\n{{IMG:01-step}}\n",
                    manifest,
                    now,
                )
            md_cds = captured_payloads[0]["content"]
            self.assertIn("quality_gate: vr-1.0:not-applicable", md_cds)
            self.assertNotIn("quality_gate: vr-1.0:enforced", md_cds)

            # 2) run_local with format=md
            out_dir = Path(tmp) / "out_md"
            local_cfg = {"project": "prd-agent", "report": {"mode": "local", "format": "md", "localOutDir": str(out_dir)}}
            archive_report.run_local(
                local_cfg,
                args,
                "功能验收 · Markdown 本地 · 2026-12-27",
                "acc-md-local",
                "## 步骤 1\n\n{{IMG:01-step}}\n",
                manifest,
                now,
            )
            md_local = (out_dir / "acc-md-local.md").read_text(encoding="utf-8")
            self.assertIn("quality_gate: vr-1.0:not-applicable", md_local)
            res = qr.audit_report_html(md_local, verdict="pass", metadata={"branch": "main"})
            self.assertEqual(res["provenance"]["gateMode"], "not-applicable")
            self.assertEqual(res["provenance"]["cohort"], "not-applicable")

    def test_cds_recent_groups_reports_by_skill_version_cohort(self):
        """批量巡检必须把旧分支无指纹、旧带指纹版、当前新版、强绕门禁与无门禁标记清晰分流统计。"""
        import sys
        import types
        from unittest import mock

        cur_ver = qr.get_current_skill_version()

        def _make_html(skill_ver="", gate_stamp="", extra_body=""):
            metas = ""
            if skill_ver:
                metas += f'<meta name="acceptance-skill-version" content="{skill_ver}"/>'
            if gate_stamp:
                metas += f'<meta name="acceptance-quality-gate" content="{gate_stamp}"/>'
            return (
                f'<!doctype html><html><head>{metas}<title>功能验收 · 队列样张</title></head><body>'
                '<header class="hero"><span class="badge pass">通过</span>'
                '<p class="lead">本次全部核心检查通过，可以放行。</p></header>'
                '<section id="design-acceptance-ledger">'
                '<small class="dc-round">实走新测 · 分支 main · 2026-12-27</small>'
                '<script type="application/json" id="report-ssot-summary">'
                '{"verdict":"pass","totalChecks":2,"passedChecks":2,"failedChecks":0,"idleChecks":0,'
                '"screenshots":2,"defects":{"total":0,"P0":0,"P1":0,"P2":0},"scopeGaps":0}</script>'
                f'</section><article id="reportBody"><h1>标题</h1>{extra_body}</article></body></html>'
            )

        raw_by_id = {
            "r_cur": _make_html(cur_ver, "vr-1.0:enforced"),
            "r_old": _make_html("1.5.0", "vr-1.0:enforced"),
            "r_forced": _make_html(cur_ver, "vr-1.0:force-bypassed", "<h1>重复一级标题</h1>"),
            "r_legacy": _make_html("", "", "<h1>重复一级标题</h1>"),
            "r_nogate": _make_html(cur_ver, ""),
        }
        fake_cdscli = types.ModuleType("cdscli")
        fake_cdscli._load_local_credentials = lambda: None

        def fake_request(method, path, timeout=30):
            if path.startswith("/api/reports?"):
                return 200, {
                    "reports": [
                        {
                            "id": rid,
                            "projectId": "defd4695ab5f",
                            "projectSlug": "prd-agent",
                            "createdAt": "2099-01-01T00:00:00Z",
                            "format": "html",
                            "verdict": "pass",
                            "branch": "main",
                        }
                        for rid in raw_by_id
                    ]
                }, {}
            for rid, body in raw_by_id.items():
                if path == f"/api/reports/{rid}/raw":
                    return 200, body, {}
            return 404, {}, {}

        fake_cdscli._request = fake_request
        with mock.patch.dict(sys.modules, {"cdscli": fake_cdscli}):
            summary = qr._audit_cds_recent(days=7, limit=10, project="prd-agent")

        cohorts = summary["byCohort"]
        self.assertEqual(cohorts["current-enforced"]["count"], 1)
        self.assertEqual(cohorts["current-enforced"]["passedErrorGate"], 1)
        self.assertEqual(cohorts["outdated-enforced"]["count"], 1)
        self.assertEqual(cohorts["outdated-enforced"]["skillVersions"], ["1.5.0"])
        self.assertEqual(cohorts["force-bypassed"]["count"], 1)
        self.assertEqual(cohorts["force-bypassed"]["passedErrorGate"], 0)
        self.assertEqual(cohorts["legacy"]["count"], 1)
        self.assertEqual(cohorts["unknown"]["count"], 1)

    def test_ssot_script_version_bump_guard_blocks_unbumped_functional_changes(self):
        """校验 check-acceptance-rule-ssot.py：改功能脚本未升版时必须阻断，纯改单测/快照不误伤。"""
        import importlib.util
        import subprocess
        from unittest import mock

        ssot_path = Path(__file__).resolve().parents[4] / "scripts" / "check-acceptance-rule-ssot.py"
        spec = importlib.util.spec_from_file_location("check_acceptance_rule_ssot", ssot_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        self.assertEqual(
            mod.functional_skill_changes([
                ".claude/skills/create-visual-test-to-kb/scripts/test_report_quality_rules.py",
                ".claude/skills/create-visual-test-to-kb/references/rules/rule.acceptance.report-quality.md",
                "doc/rule.acceptance.report-quality.md",
            ]),
            [],
        )
        self.assertEqual(
            mod.functional_skill_changes([
                ".claude/skills/create-visual-test-to-kb/scripts/archive_report.py",
                ".claude/skills/create-visual-test-to-kb/SKILL.md",
                ".claude/skills/create-visual-test-to-kb/scripts/test_ssot_and_scaffold.py",
            ]),
            [
                ".claude/skills/create-visual-test-to-kb/scripts/archive_report.py",
                ".claude/skills/create-visual-test-to-kb/SKILL.md",
            ],
        )

        cur_ver = archive_report.get_skill_version()
        same_base_skill = f"---\nname: create-visual-test-to-kb\nmetadata:\n  version: {cur_ver}\n---\n\n# 标题\n\n> **版本**：v{cur_ver} | **状态**：已落地\n"

        def fake_run(cmd, **kwargs):
            if cmd[:3] == ["git", "rev-parse", "--verify"]:
                return subprocess.CompletedProcess(cmd, 0, stdout="deadbeef\n")
            if cmd[:3] == ["git", "diff", "--name-only"]:
                return subprocess.CompletedProcess(
                    cmd, 0, stdout=".claude/skills/create-visual-test-to-kb/scripts/archive_report.py\n"
                )
            if cmd[:2] == ["git", "show"]:
                return subprocess.CompletedProcess(cmd, 0, stdout=same_base_skill)
            raise AssertionError(f"unexpected subprocess cmd: {cmd}")

        with mock.patch.object(mod.subprocess, "run", side_effect=fake_run):
            with self.assertRaises(SystemExit) as ctx:
                mod.check_skill_version_ssot(require_bump_against="origin/base")
            self.assertIn("必须递增版本号", str(ctx.exception))

    def test_v170_compact_hero_title_mask_and_segmented_scrubber_contract(self):
        """v1.7.0 契约：紧凑首屏、宿主壳标题遮掩开关、详情收起弹层、短视频分段进度条与闲置快进徽标。"""
        import json
        import tempfile
        from types import SimpleNamespace

        raw_md = (
            "> Verdict: PASS\n\n"
            "## 验收结论\n\n全部步骤与分段跳点核验通过。\n\n"
            "## 步骤 1：进入目标页面\n\n{{IMG:01-entry}}\n\n"
            "## 步骤 2：核验结果状态\n\n{{IMG:02-result}}\n\n"
            "## 验收用例\n\n| 用例 | 结果 | 证据 |\n| --- | --- | --- |\n"
            "| 进入页面 | pass | [图01](#fig-01-entry) |\n"
            "| 核验结果 | pass | [图02](#fig-02-result) |\n\n"
            "## 缺陷清单\n\n无阻断缺陷。\n"
        )
        manifest = [
            {"name": "01-entry", "caption": "进入目标页面并核验主舞台首屏展示"},
            {"name": "02-result", "caption": "核验结果状态与分段进度条联动"},
        ]
        img_md = {
            "01-entry": "![进入目标页面并核验主舞台首屏展示](https://cdn.example.test/01-entry.png)",
            "02-result": "![核验结果状态与分段进度条联动](https://cdn.example.test/02-result.png)",
        }
        md = archive_report.assemble(
            "功能验收 · 首屏与分段进度条契约 · 2026-12-28",
            raw_md,
            "",
            "",
            img_md=img_md,
            manifest_names=["01-entry", "02-result"],
        )
        figure_srcs = {
            "fig-01-entry": "https://cdn.example.test/01-entry.png",
            "fig-02-result": "https://cdn.example.test/02-result.png",
        }
        chapters = [
            {"name": "01-entry", "label": "进入目标页面", "timeSec": 0.0},
            {"name": "02-result", "label": "核验结果状态", "timeSec": 6.5},
        ]
        speed_segments = [
            {"startSec": 1.2, "endSec": 1.7, "rate": 6.0, "label": "闲置快进 6x"},
            {"startSec": 7.0, "endSec": 7.45, "rate": 10.0, "label": "闲置快进 10x"},
        ]
        html = archive_report.build_interactive_html(
            "功能验收 · 首屏与分段进度条契约 · 2026-12-28",
            "pass",
            md,
            manifest,
            figure_srcs=figure_srcs,
            video_src="data:video/mp4;base64,AAAA",
            video_chapters=chapters,
            video_speed_segments=speed_segments,
        )
        cur_ver = archive_report.get_skill_version()
        # 1) 紧凑首屏 + 详情弹层 + 标题遮掩机制（DOM 中保留 <h1> 标题且双份版本标识守恒）
        self.assertIn('data-title-toggle', html)
        self.assertIn('data-hero-more', html)
        self.assertIn('window.self!==window.top', html)
        self.assertIn('data-title-masked', html)
        self.assertIn('<h1 class="title">功能验收 · 首屏与分段进度条契约 · 2026-12-28</h1>', html)
        self.assertEqual(html.count('class="edition-version">v0.9</small>'), 2)
        self.assertEqual(html.count(f'class="skill-version" data-skill-version="{cur_ver}"'), 2)
        # 2) 短视频分段进度条 + 悬停缩略图提示 + 闲置快进区条纹 + 实时快进徽标
        self.assertIn('data-vw-scrubber', html)
        self.assertIn('class="vw-chapter vw-seg is-active"', html)
        self.assertIn('class="vw-seg-fast"', html)
        self.assertIn('data-vw-seg-tooltip', html)
        self.assertIn('data-vw-accel-badge', html)
        self.assertIn('data-vw-fast-pill', html)
        self.assertIn('data-vw-play-toggle', html)
        self.assertIn('class="vw-video-hit is-paused"', html)
        self.assertIn('闲置加速 2 段', html)
        # 3) 通过全部 VR-01..VR-10 阻断门禁，零 error
        audit = qr.audit_report_html(html, verdict="pass", metadata={"branch": "main"})
        self.assertTrue(audit["ok"], f"expected zero VR errors, got: {audit['errors']}")
        # 4) resolve_visual_speed_segments 自动读取 meta.json 并传递 burnedAccelBadge
        with tempfile.TemporaryDirectory() as tmp:
            vpath = Path(tmp) / "demo.mp4"
            vpath.with_suffix(".meta.json").write_text(
                json.dumps({"burnedAccelBadge": True, "speedSegments": speed_segments}, ensure_ascii=False),
                encoding="utf-8",
            )
            resolved = archive_report.resolve_visual_speed_segments(
                SimpleNamespace(video=vpath, no_video=False),
                Path(tmp) / "manifest.json",
            )
            self.assertEqual(len(resolved), 2)
            self.assertTrue(all(item.get("burnedIn") is True for item in resolved))

    def test_v170_dense_scrubber_switches_to_full_width_bar_with_steps_menu(self):
        """超过 6 步时进度条自动切入紧凑全宽模式（不横向溢出），提供上/下一步按钮与全部步骤弹层。"""
        manifest = [{"name": f"{i:02d}-step", "caption": f"步骤 {i} 核验页面状态正常"} for i in range(1, 13)]
        img_md = {m["name"]: f"![{m['caption']}](https://cdn.example.test/{m['name']}.png)" for m in manifest}
        figure_srcs = {f"fig-{m['name']}": f"https://cdn.example.test/{m['name']}.png" for m in manifest}
        chapters = [{"name": m["name"], "label": f"执行第 {i} 项交互核验", "timeSec": float((i - 1) * 3)} for i, m in enumerate(manifest, 1)]
        steps_md = "\n\n".join(f"## 步骤 {i}：核验 {i}\n\n{{{{IMG:{m['name']}}}}}" for i, m in enumerate(manifest, 1))
        cases_md = "\n".join(f"| 用例 {i} | pass | [图{i:02d}](#fig-{m['name']}) |" for i, m in enumerate(manifest, 1))
        raw_md = f"> Verdict: PASS\n\n## 验收结论\n\n12 个关键步骤全部通过。\n\n## 验收用例\n\n| 用例 | 结果 | 证据 |\n| --- | --- | --- |\n{cases_md}\n\n{steps_md}\n\n## 缺陷清单\n\n无。\n"
        md = archive_report.assemble(
            "功能验收 · 多步骤分段进度条契约 · 2026-12-28",
            raw_md,
            "",
            "",
            img_md=img_md,
            manifest_names=[m["name"] for m in manifest],
        )
        html = archive_report.build_interactive_html(
            "功能验收 · 多步骤分段进度条契约 · 2026-12-28",
            "pass",
            md,
            manifest,
            figure_srcs=figure_srcs,
            video_src="data:video/mp4;base64,AAAA",
            video_chapters=chapters,
        )
        self.assertIn('class="vw-scrubber is-dense"', html)
        self.assertIn('data-vw-seg-prev', html)
        self.assertIn('data-vw-seg-next', html)
        self.assertIn('data-vw-steps-menu', html)
        self.assertIn('全部 12 步', html)
        self.assertEqual(html.count('data-vw-step-pick='), 12)
        audit = qr.audit_report_html(html, verdict="pass", metadata={"branch": "main"})
        self.assertTrue(audit["ok"], f"expected zero VR errors on dense scrubber, got: {audit['errors']}")

    def test_vr11_and_vr12_detect_player_conflicts_and_long_static_opening_card(self):
        """v1.8.0 VR-11（播放器冲突阻断）与 VR-12（超长开场死静止卡告警）正向拦截与干净放行。"""
        broken_html = (
            '<!doctype html><html><head><style>'
            '.vw-video-shell.is-expanded :is(.vw-vhead,.vw-chapters,.vw-vnote){display:none}'
            '@supports(object-view-box:inset(0)){.vw-vmedia video{object-view-box:inset(0 0 -16%)}}'
            '</style></head><body>'
            '<header class="hero"><span class="badge pass">通过</span>'
            '<p class="lead">本次表单提交验证通过。</p></header>'
            '<div class="vw-video-shell">'
            '<video data-acceptance-video controls preload="metadata" src="data:video/mp4;base64,AAAA"></video>'
            '<div class="vw-scrubber" data-vw-scrubber>'
            '<button class="vw-chapter vw-seg" data-vw-seek="10">步骤 1</button>'
            '</div></div>'
            '<script>var subtitleCues='
            '[{"startSec":0,"endSec":10,"phase":"verify","badge":"验收范围","text":"十秒静止文字开场卡"},'
            '{"startSec":10,"endSec":14,"phase":"intent","badge":"即将操作","text":"点击提交"}];</script>'
            '<section id="design-acceptance-ledger">'
            '<small class="dc-round">实走新测 · 分支 main · 2027-01-02</small>'
            '<script type="application/json" id="report-ssot-summary">'
            '{"verdict":"pass","totalChecks":1,"passedChecks":1,"failedChecks":0,"idleChecks":0,'
            '"screenshots":1,"defects":{"total":0,"P0":0,"P1":0,"P2":0},"scopeGaps":0}</script>'
            '</section><article id="reportBody"><h1>标题</h1></article></body></html>'
        )
        res = qr.audit_report_html(broken_html, verdict="pass", metadata={"branch": "main"})
        self.assertFalse(res["ok"])
        vr11_errors = [e for e in res["errors"] if e["ruleId"] == "VR-11"]
        vr12_warns = [w for w in res["warnings"] if w["ruleId"] == "VR-12"]
        self.assertEqual(len(vr11_errors), 3, f"expected 3 VR-11 errors, got {vr11_errors}")
        self.assertTrue(any("controls" in e["detail"] for e in vr11_errors))
        self.assertTrue(any("is-expanded" in e["detail"] for e in vr11_errors))
        self.assertTrue(any("object-view-box" in e["detail"] for e in vr11_errors))
        self.assertEqual(len(vr12_warns), 1, f"expected 1 VR-12 warning, got {vr12_warns}")
        self.assertIn("10 秒", vr12_warns[0]["detail"])

        manifest = [{"name": "01-open", "caption": "进入页面并核验主表单正常"}]
        p1 = archive_report._with_figure_anchor("01-open", "![01](https://cdn.example.test/01.png)")
        clean_md = "> 实走结论：主表单交互与提交核验全部通过。\n\n## 步骤 1：进入页面\n\n" + p1
        clean_html = archive_report.build_interactive_html(
            "功能验收 · VR-11/VR-12 干净放行 · 2027-01-02",
            "pass",
            clean_md,
            manifest,
            figure_srcs={"fig-01-open": "https://cdn.example.test/01.png"},
            video_src="data:video/mp4;base64,AAAA",
            video_chapters=[{"name": "01-open", "label": "进入页面", "timeSec": 0.0}],
            video_subtitles=[
                # 回归保护（PR #2921 评审）：0 秒直开播的首步操作字幕持续 4 秒（>3 秒）绝不能误报为静态开场卡
                {"startSec": 0.0, "endSec": 4.0, "phase": "intent", "badge": "即将操作", "text": "等待接口加载后点击提交按钮", "stepNo": 1},
                {"startSec": 4.0, "endSec": 7.0, "phase": "verify", "badge": "通过", "text": "保存成功提示出现", "shotName": "01-open", "stepNo": 1},
            ],
        )
        clean_res = qr.audit_report_html(clean_html, verdict="pass", metadata={"branch": "main"})
        self.assertTrue(clean_res["ok"], f"expected clean pass, got errors={clean_res['errors']}")
        self.assertFalse(any(w["ruleId"] in ("VR-11", "VR-12") for w in clean_res["warnings"]), clean_res["warnings"])

        # 3) 显式标记 isCard=True 且超过 3 秒的开场卡经 _normalize_video_subtitles 后仍被 VR-12 准确拦截
        card_html = archive_report.build_interactive_html(
            "功能验收 · VR-12 显式开场卡告警 · 2027-01-02",
            "pass",
            clean_md,
            manifest,
            figure_srcs={"fig-01-open": "https://cdn.example.test/01.png"},
            video_src="data:video/mp4;base64,AAAA",
            video_chapters=[{"name": "01-open", "label": "进入页面", "timeSec": 5.0}],
            video_subtitles=[
                {"startSec": 0.0, "endSec": 5.0, "phase": "verify", "badge": "验收范围", "text": "五秒静态开场卡", "isCard": True},
                {"startSec": 5.0, "endSec": 8.0, "phase": "intent", "badge": "即将操作", "text": "点击提交", "stepNo": 1},
            ],
        )
        card_res = qr.audit_report_html(card_html, verdict="pass", metadata={"branch": "main"})
        self.assertTrue(card_res["ok"])
        card_vr12 = [w for w in card_res["warnings"] if w["ruleId"] == "VR-12"]
        self.assertEqual(len(card_vr12), 1, f"expected VR-12 on explicit isCard opening, got {card_res['warnings']}")


if __name__ == "__main__":
    unittest.main()
