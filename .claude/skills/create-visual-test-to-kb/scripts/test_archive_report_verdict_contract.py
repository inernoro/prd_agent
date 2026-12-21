import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace


SCRIPT = pathlib.Path(__file__).with_name("archive_report.py")
CONFIG = SCRIPT.parent.parent / "acceptance.config.json"
TEMPLATES = SCRIPT.parent.parent / "templates"
STANDARD = SCRIPT.parent.parent / "reference" / "standard-v2.md"
REPO_ROOT = SCRIPT.parents[4]
ENTERPRISE_RULE = REPO_ROOT / "doc" / "rule.acceptance.map-enterprise.md"
SPEC = importlib.util.spec_from_file_location("archive_report", SCRIPT)
archive_report = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(archive_report)


def report_body(nature: str, counts=(0, 0, 0, 0)) -> str:
    overall = {
        "完整通过": "pass（通过）",
        "覆盖不足": "conditional（有条件通过）",
        "非阻断风险": "conditional（有条件通过）",
        "产品失败": "fail（不通过）",
        "核心用例失败": "fail（不通过）",
        "验收链路失败": "fail（不通过）",
        "硬门禁失败": "fail（不通过）",
    }[nature]
    completeness = "完整，全部计划范围均已确认" if nature == "完整通过" else "不完整，1 项无法确认"
    root_conclusion = {
        "完整通过": "通过",
        "覆盖不足": "覆盖缺口",
        "非阻断风险": "非阻断风险",
        "产品失败": "产品失败",
        "核心用例失败": "核心用例失败",
        "验收链路失败": "验收链路失败",
        "硬门禁失败": "硬门禁失败",
    }[nature]
    core_case_result = "失败" if nature == "核心用例失败" else "通过"
    total = sum(counts)
    highest = next((f"P{index}" for index, count in enumerate(counts) if count), "无")
    product_quality = (
        f"未发现可复现产品缺陷，缺陷 0 个；P0/P1/P2/P3={counts[0]}/{counts[1]}/{counts[2]}/{counts[3]}；"
        if total == 0
        else f"发现 {total} 个产品缺陷，最高 {highest}；P0/P1/P2/P3={counts[0]}/{counts[1]}/{counts[2]}/{counts[3]}；"
    )
    summaries = ["无" if count == 0 else f"{severity} 代表性问题" for severity, count in zip(archive_report.DAILY_SEVERITY_LEVELS, counts)]
    broken = counts[0] + counts[1] > 0 or nature == "核心用例失败"
    unconfirmed = nature in {"验收链路失败", "硬门禁失败"}
    if broken:
        plain_product = "有功能坏了，用户点进去会失败"
    elif nature == "完整通过" and not unconfirmed:
        plain_product = "可以正常使用，走了一遍没发现问题"
    else:
        plain_product = "这次没测出来，不能保证"
    plain_complete = "测完了" if nature == "完整通过" else "没测完，缺 1 项"
    return f"""
## {archive_report.PLAIN_SUMMARY_SECTION}

| 你要知道的 | 答案 |
|---|---|
| 产品能不能用 | {plain_product} |
| 验收测完了吗 | {plain_complete} |
| 昨天上了什么 | 录音页面新增自动续录；周报页面加了导出按钮 |
| 需要你决定什么 | {archive_report.PLAIN_NO_DECISION} |
| 下面的内容 | 都是给工程师看的技术细节，你可以不看 |

## 结论分层

| 结论维度 | 结果 |
|---|---|
| 产品质量 | {product_quality}核心用例={core_case_result} |
| 验收完整性 | {completeness} |
| 综合结论 | {overall} |
| 发布建议 | main 可继续，未发布分支暂不作质量承诺 |
| 判定性质 | {nature} |

## 缺陷分级速览

| 严重级 | 数量 | 问题概述 |
|---|---:|---|
| P0 | {counts[0]} | {summaries[0]} |
| P1 | {counts[1]} | {summaries[1]} |
| P2 | {counts[2]} | {summaries[2]} |
| P3 | {counts[3]} | {summaries[3]} |

## 根因链条

| 目标要求 | 观察事实 | 系统原因 | 证据影响 | 结论 | 关闭动作 |
|---|---|---|---|---|---|
| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | {root_conclusion} | 创建冻结预览后复测 |
"""


class DailyVerdictContractTests(unittest.TestCase):
    def test_local_diagnostic_requires_explicit_flag_and_local_mode(self):
        with self.assertRaisesRegex(ValueError, "正式验收报告只允许"):
            archive_report.resolve_report_execution_mode("local")
        with self.assertRaisesRegex(ValueError, "只接受 report.mode=local"):
            archive_report.resolve_report_execution_mode("cds", local_diagnostic=True)
        self.assertEqual(
            "local",
            archive_report.resolve_report_execution_mode("local", local_diagnostic=True),
        )
        self.assertEqual("cds", archive_report.resolve_report_execution_mode("cds"))

    def test_local_diagnostic_cli_generates_non_delivery_draft(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            temp = pathlib.Path(temp_dir)
            cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
            cfg["report"]["mode"] = "local"
            cfg["report"]["localOutDir"] = str(temp / "drafts")
            config_path = temp / "acceptance.config.json"
            report_path = temp / "report.md"
            manifest_path = temp / "manifest.json"
            config_path.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
            report_path.write_text("# 本地诊断草稿\n\n仅用于验证离线诊断链路。", encoding="utf-8")
            manifest_path.write_text("[]", encoding="utf-8")

            result = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT),
                    "--local-diagnostic",
                    "--force",
                    "--config",
                    str(config_path),
                    "--target",
                    "离线诊断链路",
                    "--report-date",
                    "2026-08-14",
                    "--verdict",
                    "conditional",
                    "--tier",
                    "L0",
                    "--report-md",
                    str(report_path),
                    "--manifest",
                    str(manifest_path),
                ],
                capture_output=True,
                text=True,
                check=False,
            )

            self.assertEqual(0, result.returncode, result.stderr or result.stdout)
            output = json.loads(result.stdout.splitlines()[-1])
            self.assertEqual("local", output["mode"])
            self.assertTrue(pathlib.Path(output["reportPath"]).is_file())
            self.assertTrue(pathlib.Path(output["reportPath"]).is_relative_to(temp))

    def test_shipped_templates_have_one_exact_conclusion_section(self):
        for template_name in ("zz-report.md", "report-template.md"):
            with self.subTest(template=template_name):
                body = (TEMPLATES / template_name).read_text(encoding="utf-8")
                self.assertEqual(1, body.splitlines().count("## 结论分层"))
                rows = archive_report._section_table_rows(body, "结论分层")
                fields = {row[0].strip() for row in rows if row}
                self.assertEqual(set(archive_report.DAILY_CONCLUSION_FIELDS), fields)

    def test_shipped_templates_require_structured_core_case_result(self):
        for template_name in ("zz-report.md", "report-template.md"):
            with self.subTest(template=template_name):
                body = (TEMPLATES / template_name).read_text(encoding="utf-8")
                values = {
                    row[0].strip(): row[1].strip()
                    for row in archive_report._section_table_rows(body, "结论分层")
                    if len(row) >= 2
                }
                self.assertIn("核心用例=通过/失败/未执行", values["产品质量"])
                self.assertIn("P0/P1/P2/P3=0/0/0/0", values["产品质量"])

    def test_shipped_templates_have_glanceable_severity_summary(self):
        for template_name in ("zz-report.md", "report-template.md"):
            with self.subTest(template=template_name):
                body = (TEMPLATES / template_name).read_text(encoding="utf-8")
                self.assertEqual(1, body.splitlines().count("## 缺陷分级速览"))
                headers, rows = archive_report._section_table(body, "缺陷分级速览")
                self.assertEqual(list(archive_report.DAILY_SEVERITY_SUMMARY_FIELDS), headers)
                self.assertEqual(list(archive_report.DAILY_SEVERITY_LEVELS), [row[0] for row in rows])

    def test_missing_severity_summary_is_rejected(self):
        body = report_body("覆盖不足")
        start = body.index("## 缺陷分级速览")
        end = body.index("## 根因链条")
        errors = archive_report._daily_conclusion_contract_errors(
            "conditional", body[:start] + body[end:]
        )
        self.assertTrue(any("缺陷分级速览" in error for error in errors))

    def test_nonzero_severity_requires_problem_overview(self):
        body = report_body("非阻断风险", counts=(0, 0, 1, 0)).replace(
            "| P2 | 1 | P2 代表性问题 |", "| P2 | 1 | 详见报告 |"
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("不能只给数量" in error for error in errors))

    def test_severity_summary_must_match_product_quality_vector(self):
        body = report_body("非阻断风险", counts=(0, 0, 1, 0)).replace(
            "P0/P1/P2/P3=0/0/1/0", "P0/P1/P2/P3=0/0/0/1"
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("数量与「缺陷分级速览」不一致" in error for error in errors))

    def test_shipped_templates_have_one_exact_root_cause_section(self):
        for template_name in ("zz-report.md", "report-template.md"):
            with self.subTest(template=template_name):
                body = (TEMPLATES / template_name).read_text(encoding="utf-8")
                self.assertEqual(1, body.splitlines().count("## 根因链条"))
                rows = archive_report._section_table_rows(body, "根因链条")
                self.assertEqual(1, len(rows))
                self.assertEqual(len(archive_report.DAILY_ROOT_CAUSE_FIELDS), len(rows[0]))
                conclusions = set(rows[0][4].strip("{}").split("/"))
                self.assertEqual(archive_report.ROOT_CAUSE_CONCLUSIONS, conclusions)

    def test_standard_root_cause_template_uses_exact_conclusions(self):
        body = STANDARD.read_text(encoding="utf-8")
        rows = archive_report._section_table_rows(body, "根因链条")
        self.assertEqual(1, len(rows))
        conclusions = set(rows[0][4].strip("{}").split("/"))
        self.assertEqual(archive_report.ROOT_CAUSE_CONCLUSIONS, conclusions)
        self.assertIn("核心用例=通过/失败/未执行", body)
        self.assertIn("未执行或根因链含覆盖缺口时验收完整性必须为不完整", body)

    def test_enterprise_rule_example_uses_structured_coverage_conclusion(self):
        body = ENTERPRISE_RULE.read_text(encoding="utf-8")
        self.assertIn("核心用例=通过/失败/未执行", body)
        self.assertIn("未执行或根因链含覆盖缺口时验收完整性必须为不完整", body)
        example = next(
            line for line in body.splitlines() if line.startswith("| 应验收目标日冻结 SHA |")
        )
        cells = [cell.strip() for cell in example.strip("|").split("|")]
        self.assertEqual("覆盖缺口", cells[4])
        self.assertIn("不是已知产品缺陷", cells[3])

    def test_shipped_templates_ship_plain_summary_first(self):
        heading = f"## {archive_report.PLAIN_SUMMARY_SECTION}"
        for template_name in ("zz-report.md", "report-template.md"):
            with self.subTest(template=template_name):
                body = (TEMPLATES / template_name).read_text(encoding="utf-8")
                lines = body.splitlines()
                self.assertEqual(1, lines.count(heading))
                headings = [line for line in lines if line.startswith("## ")]
                self.assertEqual(heading, headings[0])
                rows = archive_report._section_table_rows(
                    body, archive_report.PLAIN_SUMMARY_SECTION
                )
                fields = [row[0].strip() for row in rows if row]
                self.assertEqual(list(archive_report.PLAIN_SUMMARY_FIELDS), fields)

    def test_standard_and_rule_document_plain_summary(self):
        for source in (STANDARD, ENTERPRISE_RULE):
            with self.subTest(source=source.name):
                body = source.read_text(encoding="utf-8")
                self.assertIn(archive_report.PLAIN_SUMMARY_SECTION, body)
                for answer in archive_report.PLAIN_PRODUCT_ANSWERS:
                    self.assertIn(answer, body)
                self.assertIn(archive_report.PLAIN_NO_DECISION, body)

    def test_missing_plain_summary_is_rejected(self):
        body = report_body("覆盖不足")
        start = body.index(f"## {archive_report.PLAIN_SUMMARY_SECTION}")
        end = body.index("## 结论分层")
        errors = archive_report._daily_conclusion_contract_errors(
            "conditional", body[:start] + body[end:]
        )
        self.assertTrue(any("[说人话]" in error for error in errors))

    def test_script_failure_cannot_be_reported_as_broken_product(self):
        body = report_body("硬门禁失败").replace(
            "| 产品能不能用 | 这次没测出来，不能保证 |",
            "| 产品能不能用 | 有功能坏了，用户点进去会失败 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("fail", body)
        self.assertTrue(any("不得说成产品坏了" in error for error in errors))

    def test_unconfirmed_run_cannot_claim_product_is_fine(self):
        body = report_body("验收链路失败").replace(
            "| 产品能不能用 | 这次没测出来，不能保证 |",
            "| 产品能不能用 | 可以正常使用，走了一遍没发现问题 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("fail", body)
        self.assertTrue(any("必须写「这次没测出来」" in error for error in errors))

    def test_real_product_failure_cannot_be_softened(self):
        body = report_body("产品失败", counts=(0, 1, 0, 0)).replace(
            "| 产品能不能用 | 有功能坏了，用户点进去会失败 |",
            "| 产品能不能用 | 这次没测出来，不能保证 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("fail", body)
        self.assertTrue(any("不能写成这次没测出来" in error for error in errors))

    def test_claiming_finished_while_coverage_is_open_is_rejected(self):
        body = report_body("覆盖不足").replace(
            "| 验收测完了吗 | 没测完，缺 1 项 |",
            "| 验收测完了吗 | 测完了 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("测完了" in error and "矛盾" in error for error in errors))

    def test_unexplained_jargon_is_rejected_but_explained_jargon_passes(self):
        base = report_body("覆盖不足")
        jargon = base.replace(
            "| 验收测完了吗 | 没测完，缺 1 项 |",
            "| 验收测完了吗 | 没测完，缺 1 项，发布门禁没跑完 |",
        )
        self.assertTrue(
            any(
                "未解释的验收行话" in error
                for error in archive_report._daily_conclusion_contract_errors(
                    "conditional", jargon
                )
            )
        )
        explained = base.replace(
            "| 验收测完了吗 | 没测完，缺 1 项 |",
            "| 验收测完了吗 | 没测完，缺 1 项，发布门禁（上线前的自动检查）没跑完 |",
        )
        self.assertEqual(
            [],
            archive_report._daily_conclusion_contract_errors("conditional", explained),
        )

    def test_plain_summary_presence_needs_a_real_heading(self):
        self.assertTrue(
            archive_report._has_plain_summary_section(
                f"# 标题\n\n## {archive_report.PLAIN_SUMMARY_SECTION}\n\n| a | b |\n"
            )
        )
        self.assertFalse(
            archive_report._has_plain_summary_section(
                f"# 标题\n\n## 目标与价值\n\n验证「{archive_report.PLAIN_SUMMARY_SECTION}」首屏不误伤。\n"
            )
        )

    def test_jargon_explanation_tolerates_extra_spacing(self):
        self.assertEqual(
            [], archive_report._plain_summary_jargon_errors("发布门禁  （上线前的自动检查）没跑完")
        )
        self.assertTrue(
            archive_report._plain_summary_jargon_errors("发布门禁没跑完")
        )

    def test_decision_row_must_offer_a_recommendation(self):
        body = report_body("覆盖不足").replace(
            f"| 需要你决定什么 | {archive_report.PLAIN_NO_DECISION} |",
            "| 需要你决定什么 | 录音那条链路还没测 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("必须给出建议" in error for error in errors))

    def test_coverage_only_fail_is_rejected(self):
        errors = archive_report._daily_conclusion_contract_errors(
            "fail", report_body("覆盖不足")
        )
        self.assertTrue(any("必须用 conditional" in error for error in errors))

    def test_coverage_only_conditional_is_accepted(self):
        errors = archive_report._daily_conclusion_contract_errors(
            "conditional", report_body("覆盖不足")
        )
        self.assertEqual([], errors)

    def test_coverage_nature_requires_matching_root_conclusion(self):
        body = report_body("覆盖不足").replace(
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 覆盖缺口 | 创建冻结预览后复测 |",
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 通过 | 创建冻结预览后复测 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("根因链结论没有「覆盖缺口」" in error for error in errors))

    def test_root_conclusion_cannot_manufacture_incomplete_fact(self):
        body = report_body("覆盖不足").replace(
            "不完整，1 项无法确认", "完整，全部计划范围均已确认"
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(
            any("验收完整性和覆盖缺口没有缺口事实" in error for error in errors)
        )

    def test_product_failure_can_use_fail(self):
        body = report_body("产品失败", counts=(0, 1, 0, 0))
        errors = archive_report._daily_conclusion_contract_errors("fail", body)
        self.assertEqual([], errors)

    def test_coverage_only_cannot_be_relabelled_product_failure(self):
        errors = archive_report._daily_conclusion_contract_errors(
            "fail", report_body("产品失败")
        )
        self.assertTrue(any("缺少 P0/P1 产品失败事实" in error for error in errors))
        self.assertTrue(any("必须使用 conditional" in error for error in errors))

    def test_blocking_product_defect_cannot_be_conditional(self):
        body = report_body("覆盖不足", counts=(0, 1, 0, 0))
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("必须使用 fail" in error for error in errors))

    def test_p2_only_defect_can_remain_conditional(self):
        body = report_body("非阻断风险", counts=(0, 0, 1, 0)) + """
## 缺陷清单

| ID | 严重级 | 现象 |
|---|---|---|
| D-1 | P2 | 非阻断体验问题 |
"""
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertEqual([], errors)

    def test_nonblocking_nature_requires_matching_root_conclusion(self):
        body = report_body("非阻断风险", counts=(0, 0, 1, 0)).replace(
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 非阻断风险 | 创建冻结预览后复测 |",
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 通过 | 创建冻结预览后复测 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("根因链结论没有「非阻断风险」" in error for error in errors))

    def test_p1_in_severity_vector_cannot_be_conditional(self):
        body = report_body("覆盖不足", counts=(0, 1, 0, 0))
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("必须使用 fail" in error for error in errors))
        self.assertFalse(any("同时声称缺陷为 0" in error for error in errors))

    def test_p2_in_severity_vector_can_remain_conditional(self):
        body = report_body("非阻断风险", counts=(0, 0, 1, 0))
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertEqual([], errors)

    def test_zero_defect_claim_conflicts_with_blocking_defect_table(self):
        body = report_body("产品失败") + """
## 缺陷清单

| ID | 严重级 | 现象 |
|---|---|---|
| D-1 | P1 | 保存动作稳定失败 |
"""
        errors = archive_report._daily_conclusion_contract_errors("fail", body)
        self.assertTrue(any("同时声称缺陷为 0" in error for error in errors))

    def test_hard_gate_failure_requires_hard_gate_fact(self):
        body = report_body("硬门禁失败").replace(
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 硬门禁失败 | 创建冻结预览后复测 |",
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 覆盖缺口 | 创建冻结预览后复测 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("fail", body)
        self.assertTrue(any("根因链结论没有「硬门禁失败」" in error for error in errors))

    def test_hard_gate_failure_with_structured_conclusion_can_use_fail(self):
        body = report_body("硬门禁失败")
        errors = archive_report._daily_conclusion_contract_errors("fail", body)
        self.assertEqual([], errors)

    def test_acceptance_chain_failure_requires_chain_fact(self):
        body = report_body("验收链路失败").replace(
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 验收链路失败 | 创建冻结预览后复测 |",
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 覆盖缺口 | 创建冻结预览后复测 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("fail", body)
        self.assertTrue(any("根因链结论没有「验收链路失败」" in error for error in errors))

    def test_acceptance_chain_failure_with_structured_conclusion_can_use_fail(self):
        body = report_body("验收链路失败")
        errors = archive_report._daily_conclusion_contract_errors("fail", body)
        self.assertEqual([], errors)

    def test_failure_words_in_narrative_do_not_override_coverage_conclusion(self):
        body = report_body("覆盖不足").replace(
            "当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本",
            "CDS smoke 失败 | 归档失败导致无法取证 | 失败日志仅描述目标版本",
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertEqual([], errors)

    def test_core_failure_is_distinct_from_zero_product_defects(self):
        errors = archive_report._daily_conclusion_contract_errors(
            "fail", report_body("核心用例失败")
        )
        self.assertEqual([], errors)

    def test_structured_core_failure_cannot_be_conditional(self):
        body = report_body("覆盖不足").replace("核心用例=通过", "核心用例=失败")
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("必须使用 fail" in error for error in errors))

    def test_unstructured_core_failure_wording_is_rejected(self):
        body = report_body("覆盖不足").replace("核心用例=通过", "核心用例失败")
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("核心用例=通过/失败/未执行" in error for error in errors))

    def test_root_core_failure_requires_independent_product_quality_fact(self):
        body = report_body("核心用例失败").replace("核心用例=失败", "核心用例=通过")
        errors = archive_report._daily_conclusion_contract_errors("fail", body)
        self.assertTrue(any("核心用例结果不是失败" in error for error in errors))

    def test_invalid_core_case_result_is_rejected(self):
        body = report_body("完整通过").replace("核心用例=通过", "核心用例=部分通过")
        errors = archive_report._daily_conclusion_contract_errors("pass", body)
        self.assertTrue(any("核心用例结果只允许" in error for error in errors))

    def test_unexecuted_core_case_cannot_claim_complete(self):
        body = (
            report_body("非阻断风险", counts=(0, 0, 1, 0))
            .replace("核心用例=通过", "核心用例=未执行")
            .replace("不完整，1 项无法确认", "完整，全部计划范围均已确认")
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("核心用例=未执行时" in error for error in errors))

    def test_unexecuted_core_case_with_incomplete_coverage_can_be_conditional(self):
        body = report_body("覆盖不足").replace("核心用例=通过", "核心用例=未执行")
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertEqual([], errors)

    def test_secondary_root_coverage_gap_cannot_claim_complete_for_any_verdict(self):
        cases = (
            (
                "conditional",
                report_body("非阻断风险", counts=(0, 0, 1, 0))
                .replace("不完整，1 项无法确认", "完整，全部计划范围均已确认"),
            ),
            (
                "fail",
                report_body("产品失败", counts=(0, 1, 0, 0))
                .replace("不完整，1 项无法确认", "完整，全部计划范围均已确认"),
            ),
        )
        secondary_gap = "| 次要浏览器范围 | Safari 未执行 | 环境不可用 | 无法证明兼容性 | 覆盖缺口 | 补环境后复测 |"
        for verdict, body in cases:
            with self.subTest(verdict=verdict):
                errors = archive_report._daily_conclusion_contract_errors(
                    verdict, body.rstrip() + "\n" + secondary_gap + "\n"
                )
                self.assertTrue(any("根因链仍有覆盖缺口" in error for error in errors))

    def test_unknown_root_conclusion_is_rejected(self):
        body = report_body("覆盖不足").replace(
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 覆盖缺口 | 创建冻结预览后复测 |",
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 无法确认 | 创建冻结预览后复测 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("当前无效值：无法确认" in error for error in errors))

    def test_missing_root_cause_chain_is_rejected(self):
        body = report_body("覆盖不足").split("## 根因链条", 1)[0]
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("根因链条" in error for error in errors))

    def test_pass_does_not_require_root_cause_chain(self):
        body = report_body("完整通过").split("## 根因链条", 1)[0]
        errors = archive_report._daily_conclusion_contract_errors("pass", body)
        self.assertEqual([], errors)

    def test_pass_is_rejected_when_completeness_is_incomplete(self):
        body = report_body("完整通过").replace(
            "完整，全部计划范围均已确认", "不完整，1 项无法确认"
        )
        errors = archive_report._daily_conclusion_contract_errors("pass", body)
        self.assertTrue(any("pass 与未覆盖" in error for error in errors))

    def test_pass_is_rejected_when_coverage_table_has_gap(self):
        body = report_body("完整通过") + """
## 覆盖缺口

| ID | 未覆盖范围 |
|---|---|
| G1 | 冻结 SHA 无法复现 |
"""
        errors = archive_report._daily_conclusion_contract_errors("pass", body)
        self.assertTrue(any("声称完整" in error for error in errors))
        self.assertTrue(any("pass 与未覆盖" in error for error in errors))

    def test_pass_is_rejected_when_root_chain_records_coverage_gap(self):
        body = report_body("完整通过").replace(
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 通过 | 创建冻结预览后复测 |",
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 覆盖缺口 | 创建冻结预览后复测 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("pass", body)
        self.assertTrue(any("pass 与未覆盖" in error for error in errors))

    def test_zero_gap_wording_is_not_treated_as_incomplete(self):
        body = report_body("完整通过").replace(
            "完整，全部计划范围均已确认", "完整，无法确认 0 项，未覆盖 0 项"
        )
        errors = archive_report._daily_conclusion_contract_errors("pass", body)
        self.assertEqual([], errors)

    def test_overall_conclusion_accepts_slash_separator(self):
        body = report_body("覆盖不足").replace(
            "conditional（有条件通过）", "conditional / 有条件通过"
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertEqual([], errors)

    def test_malformed_root_cause_data_row_is_rejected(self):
        body = report_body("覆盖不足").replace(
            "| 验收冻结 SHA | 当前部署 SHA 已前进 | 预览跟随最新 HEAD | 当前截图不能证明冻结版本 | 覆盖缺口 | 创建冻结预览后复测 |",
            "| 无 |",
        )
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("完整填写六列" in error for error in errors))

    def test_root_cause_header_must_match_contract(self):
        body = report_body("覆盖不足").replace("| 结论 | 关闭动作 |", "| 结论 | 后续 |")
        errors = archive_report._daily_conclusion_contract_errors("conditional", body)
        self.assertTrue(any("表头必须严格为" in error for error in errors))

    def test_not_run_report_requires_execution_coverage_ledger(self):
        errors = archive_report._coverage_ledger_errors("未执行：12\nVerdict: conditional")
        self.assertTrue(any("执行覆盖账本" in error for error in errors))

    def test_execution_coverage_ledger_requires_actionable_fields(self):
        body = """
未执行：1

## 执行覆盖账本

| 环境 | 计划 | 已执行 | 通过 | 失败 | 未执行 | 阻塞类别 | 直接执行路径 |
|---|---:|---:|---:|---:|---:|---|---|
| CDS 环境 | 2 | 1 | 1 | 0 | 1 | 自动化缺口 | run command |

| caseId | 为什么未执行 | 关闭条件 |
|---|---|---|
| REC-001 | 缺真实步骤 | 出现执行证据 |
"""
        self.assertEqual([], archive_report._coverage_ledger_errors(body))

    def test_execution_coverage_ledger_rejects_missing_close_condition(self):
        body = """
not-run

## 执行覆盖账本

| 计划 | 已执行 | 通过 | 失败 | 未执行 | 阻塞类别 | 直接执行路径 |
|---|---|---|---|---|---|---|
| 2 | 1 | 1 | 0 | 1 | 自动化缺口 | run command |
"""
        errors = archive_report._coverage_ledger_errors(body)
        self.assertTrue(any("关闭条件" in error for error in errors))

    def test_reviewer_summary_separates_pass_fail_not_run_and_intervention(self):
        body = """
## 主管验收总览

| 模块 | 真实面包屑 | 冒烟 | 功能 | 视觉 | 最高问题 | 是否需干预 | 查看步骤 | 查看截图 | 查看缺陷 | 关联测试方法 |
|---|---|---|---|---|---|---|---|---|---|---|
| 登录 | 登录 → 首页 → 头像 | 通过 | 通过 | 通过 | 无 | 否 | [步骤](#a) | [截图](#b) | [缺陷](#c) | [方法](#d) |
| 多图 | 首页 → 视觉创作 → 结果 | 通过 | 不通过 | 不通过 | P1 | 是 | [步骤](#e) | [截图](#f) | [缺陷](#g) | [方法](#h) |
| 视频 | 首页 → 视频创作 → 成片 | 通过 | 未执行 | 未执行 | 无 | 需干预 | [步骤](#i) | [截图](#j) | [缺陷](#k) | [方法](#l) |
"""
        summary = archive_report._reviewer_summary(body)
        self.assertIsNotNone(summary)
        self.assertEqual(
            {"pass": 1, "partial": 0, "fail": 1, "not_run": 1, "intervention": 2},
            summary["counts"],
        )

    def test_supervisor_gate_rejects_pass_when_module_budget_is_short(self):
        body = """
验收场景：全面视觉回归

## 主管验收总览

| 模块 | 真实面包屑 | 冒烟 | 功能 | 视觉 | 最高问题 | 是否需干预 | 查看步骤 | 查看截图 | 查看缺陷 | 关联测试方法 |
|---|---|---|---|---|---|---|---|---|---|---|
| 多图视觉创作 | 首页 → 视觉创作 → 生成结果 | 通过 | 通过 | 通过 | 无 | 否 | [步骤](#a) | [截图](#b) | [缺陷](#c) | [方法](#d) |

## 视觉证据预算

| 模块 | 计划截图 | 实际截图 | 入口 | 输入或动作 | 加载 | 结果 | 失败或恢复 | 移动端 | 结论 | 证据 |
|---|---:|---:|---|---|---|---|---|---|---|---|
| 多图视觉创作 | 3 | 2 | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 | 通过 | [证据](#b) |
"""
        manifest = [
            {"name": "01-a", "module": "多图视觉创作"},
            {"name": "02-b", "module": "多图视觉创作"},
        ]
        errors = archive_report._supervisor_report_errors("全面视觉回归", body, manifest)
        self.assertTrue(any("实际 2 < 计划 3" in error for error in errors))

    def test_supervisor_gate_requires_clickable_reviewer_links(self):
        body = """
## 主管验收总览

| 模块 | 真实面包屑 | 冒烟 | 功能 | 视觉 | 最高问题 | 是否需干预 | 查看步骤 | 查看截图 | 查看缺陷 | 关联测试方法 |
|---|---|---|---|---|---|---|---|---|---|---|
| 登录 | 登录 → 首页 → 头像 | 通过 | 通过 | 通过 | 无 | 否 | 见正文 | [截图](#b) | [缺陷](#c) | [方法](#d) |

## 视觉证据预算

| 模块 | 计划截图 | 实际截图 | 入口 | 输入或动作 | 加载 | 结果 | 失败或恢复 | 移动端 | 结论 | 证据 |
|---|---:|---:|---|---|---|---|---|---|---|---|
| 登录 | 1 | 1 | 通过 | 通过 | 不适用 | 通过 | 通过 | 通过 | 通过 | [证据](#b) |
"""
        errors = archive_report._supervisor_report_errors(
            "主管验收", body, [{"name": "01-login", "module": "登录"}]
        )
        self.assertTrue(any("查看步骤" in error and "可点击" in error for error in errors))

    def test_supervisor_gate_accepts_complete_budget_and_manifest(self):
        body = """
## 主管验收总览

| 模块 | 真实面包屑 | 冒烟 | 功能 | 视觉 | 最高问题 | 是否需干预 | 查看步骤 | 查看截图 | 查看缺陷 | 关联测试方法 |
|---|---|---|---|---|---|---|---|---|---|---|
| 登录 | 登录 → 首页 → 头像 | 通过 | 通过 | 通过 | 无 | 否 | [步骤](#a) | [截图](#b) | [缺陷](#c) | [方法](#d) |

## 视觉证据预算

| 模块 | 计划截图 | 实际截图 | 入口 | 输入或动作 | 加载 | 结果 | 失败或恢复 | 移动端 | 结论 | 证据 |
|---|---:|---:|---|---|---|---|---|---|---|---|
| 登录 | 1 | 1 | 通过 | 通过 | 不适用 | 通过 | 通过 | 通过 | 通过 | [证据](#b) |
"""
        errors = archive_report._supervisor_report_errors(
            "主管验收", body, [{"name": "01-login", "module": "登录"}]
        )
        self.assertEqual([], errors)

    def test_supervisor_gate_accepts_new_collected_and_qualified_coverage(self):
        body = """
## 主管验收总览

| 模块 | 真实面包屑 | 冒烟 | 功能 | 视觉 | 最高问题 | 是否需干预 | 查看步骤 | 查看截图 | 查看缺陷 | 关联测试方法 |
|---|---|---|---|---|---|---|---|---|---|---|
| 登录 | 登录 → 首页 → 头像 | 通过 | 通过 | 未执行 | P2 | 是 | [步骤](#a) | [截图](#b) | [缺陷](#c) | [方法](#d) |

## 模块覆盖

| 模块 | 视觉结论 | 真实面包屑 | 采集文件 | 合格证据 | 关键状态 | 缺口 | 查看全部截图 | 测试方法 |
|---|---|---|---:|---:|---:|---|---|---|
| 登录 | 未执行 | 登录 → 首页 → 头像 | 1 | 0/2 | 0/2 | 缺逐项元数据 | [查看](#visual-ledger-login) | [查看](#visual-method-login) |
"""
        errors = archive_report._supervisor_report_errors(
            "主管验收", body, [{"name": "01-login", "module": "登录"}]
        )
        self.assertEqual([], errors)

    def test_supervisor_gate_accepts_auditable_evidence_header(self):
        body = """
## 主管验收总览

| 模块 | 真实面包屑 | 冒烟 | 功能 | 视觉 | 最高问题 | 是否需干预 | 查看步骤 | 查看截图 | 查看缺陷 | 关联测试方法 |
|---|---|---|---|---|---|---|---|---|---|---|
| 登录 | 登录 → 首页 → 头像 | 通过 | 通过 | 通过 | 无 | 否 | [步骤](#a) | [截图](#b) | [缺陷](#c) | [方法](#d) |

## 模块覆盖

| 模块 | 视觉结论 | 真实面包屑 | 采集文件 | 可审核证据 | 关键状态 | 缺口 | 查看全部截图 | 测试方法 |
|---|---|---|---:|---:|---:|---|---|---|
| 登录 | 通过 | 登录 → 首页 → 头像 | 1 | 1/1 | 1/1 | 无 | [查看](#visual-ledger-login) | [查看](#visual-method-login) |
"""
        manifest = [{
            "name": "01-login",
            "module": "登录",
            "primaryState": "登录",
            "coverageStates": ["登录"],
            "testType": "视觉",
            "status": "通过",
            "theme": "dark",
            "viewportClass": "desktop",
            "methodAnchor": "#visual-method-login",
            "breadcrumb": "登录 → 首页 → 头像",
        }]
        errors = archive_report._supervisor_report_errors("主管验收", body, manifest)
        self.assertEqual([], errors)

    def test_supervisor_gate_rejects_false_qualified_count(self):
        body = """
## 主管验收总览

| 模块 | 真实面包屑 | 冒烟 | 功能 | 视觉 | 最高问题 | 是否需干预 | 查看步骤 | 查看截图 | 查看缺陷 | 关联测试方法 |
|---|---|---|---|---|---|---|---|---|---|---|
| 登录 | 登录 → 首页 → 头像 | 通过 | 通过 | 通过 | 无 | 否 | [步骤](#a) | [截图](#b) | [缺陷](#c) | [方法](#d) |

## 模块覆盖

| 模块 | 视觉结论 | 真实面包屑 | 采集文件 | 合格证据 | 关键状态 | 缺口 | 查看全部截图 | 测试方法 |
|---|---|---|---:|---:|---:|---|---|---|
| 登录 | 通过 | 登录 → 首页 → 头像 | 1 | 1/1 | 1/1 | 无 | [查看](#visual-ledger-login) | [查看](#visual-method-login) |
"""
        errors = archive_report._supervisor_report_errors(
            "主管验收", body, [{"name": "01-login", "module": "登录"}]
        )
        self.assertTrue(any("报告可审核 1，manifest 可审核 0" in error for error in errors))

    def test_failure_report_can_archive_explicit_runtime_failure_evidence(self):
        errors = archive_report._warning_evidence_errors("fail", {
            "name": "01-real-failure",
            "warnings": ["自动捕获(P0,network): HTTP 500"],
            "failureEvidence": True,
            "failureReason": "保存动作真实返回 500，页面显示失败恢复提示",
        })
        self.assertEqual([], errors)

    def test_pass_report_cannot_hide_runtime_failure_as_evidence(self):
        errors = archive_report._warning_evidence_errors("pass", {
            "name": "01-real-failure",
            "warnings": ["自动捕获(P0,network): HTTP 500"],
            "failureEvidence": True,
            "failureReason": "保存动作真实返回 500，页面显示失败恢复提示",
        })
        self.assertTrue(any("pass 报告不能包含失败证据" in error for error in errors))

    def test_failure_evidence_requires_a_specific_reason(self):
        errors = archive_report._warning_evidence_errors("fail", {
            "name": "01-real-failure",
            "warnings": ["HTTP 500"],
            "failureEvidence": True,
            "failureReason": "失败",
        })
        self.assertTrue(any("failureReason" in error for error in errors))


class VisualVerdictContractTests(unittest.TestCase):
    def test_visual_report_cannot_pass_with_unwarned_404_failure_evidence(self):
        shot = {"name": "05-design-result", "failureEvidence": True,
                "failureReason": "预览项目设计请求返回 HTTP 404"}
        body = """# 视觉回归 · CDS 工作区
> Verdict **原则性通过**

## 验收速览卡
| 项目 | 结果 |
|---|---|
| 产品质量 | 前端骨架正常 |
| 验收完整性 | 正文读取未完成 |

## 验收用例
| 用例 | 断言 | 状态 | 证据 |
|---|---|---|---|
| 设计 | 骨架退出后显示重试 | pass | [图05](#fig-05-design-result) |

## 缺陷清单
已发起业务请求，页面显示 HTTP 404。

## 需求一一对应表
{{IMG:05-design-result}}
"""
        args = SimpleNamespace(verdict="conditional", target="视觉回归工作区", tier="L1")
        errors = archive_report.validate_inputs(args, body, [shot])
        self.assertTrue(any("失败证据必须判 fail" in error for error in errors))
        self.assertEqual([], archive_report._warning_evidence_errors("fail", shot))

    def test_undocumented_fail_evidence_is_rejected_without_runtime_warning(self):
        shot = {"name": "05-design-result", "failureEvidence": True}
        self.assertTrue(any("failureReason" in error for error in archive_report._warning_evidence_errors("fail", shot)))
        self.assertTrue(any("pass 报告不能包含失败证据" in error for error in archive_report._warning_evidence_errors("pass", shot)))

    def test_failed_case_cannot_be_downgraded_to_conditional(self):
        template = """## 验收用例
| 用例 | 类型 | 状态 | 严重级 |
|---|---|---|---|
| 打开设计稿件库 | {kind} | fail | {severity} |
"""
        for kind, severity in (("核心", "P2"), ("", "P1"), ("", "")):
            self.assertTrue(archive_report._blocking_verdict_errors("conditional", template.format(kind=kind, severity=severity)))
        nonblocking = template.format(kind="辅助", severity="P2")
        self.assertEqual([], archive_report._blocking_verdict_errors("conditional", nonblocking))
        self.assertTrue(archive_report._blocking_verdict_errors("pass", nonblocking))
        self.assertEqual([], archive_report._warning_evidence_errors("conditional", {
            "name": "07-label-spacing", "failureEvidence": True,
            "failureSeverity": "P2", "failureReason": "设计卡片标签间距与稿件约定不一致",
        }))

    def test_expected_permission_denial_can_pass(self):
        body = """## 验收用例
| 用例 | 类型 | 状态 |
|---|---|---|
| 匿名角色读取其他项目预期被拒 | 负向 | pass |
"""
        self.assertEqual([], archive_report._blocking_verdict_errors("pass", body))
        self.assertEqual([], archive_report._warning_evidence_errors("pass", {"name": "boundary", "failureEvidence": False}))

    def test_blocking_facts_from_visual_defect_table_and_summary(self):
        defects = """## 缺陷清单
| 分级 | 问题 |
|---|---|
| P1（预览） | 正文不可读 |
"""
        summary = """## 验收速览卡
| 项目 | 结果 |
|---|---|
| 产品质量 | 核心用例=失败 |
"""
        self.assertTrue(archive_report._blocking_verdict_errors("conditional", defects))
        self.assertTrue(archive_report._blocking_verdict_errors("pass", summary))


class InteractiveReportLinkContractTests(unittest.TestCase):
    manifest = [{
        "name": "01-proof",
        "caption": "请求记录：业务请求与轮询调用已经分层展示",
        "warnings": [],
    }]
    figure_srcs = {"fig-01-proof": "https://assets.example.test/01-proof.png"}

    @staticmethod
    def business_decision_body(not_run: int, inconclusive: int) -> str:
        passed = 1
        return f"""
## 结论与处理顺序

| 指标 | 数量 |
|---|---:|
| 计划测试 | {passed + not_run} |
| 已完成 | {passed} |
| 通过 | {passed} |
| 失败 | 0 |
| 未执行 | {not_run} |

## 截图证据怎么读

| 视觉指标 | 数量 |
|---|---:|
| 计划截图槽位 | {inconclusive + 1} |
| 已采集且可审核 | {inconclusive + 1} |
| 能直接证明通过 | 1 |
| 明确不通过 | 0 |
| 不能证明业务结果 | {inconclusive} |
"""

    def test_visual_and_functional_counts_only_claim_equality_when_equal(self):
        unequal = archive_report.build_interactive_html(
            "稳定冒烟 · 不同缺口数",
            "conditional",
            self.business_decision_body(0, 5),
            [],
            figure_srcs={},
        )
        equal = archive_report.build_interactive_html(
            "稳定冒烟 · 相同缺口数",
            "conditional",
            self.business_decision_body(5, 5),
            [],
            figure_srcs={},
        )

        self.assertIn("功能未执行 0 项与不能证明业务结果 5 张是两个独立维度；两者不能一一对应", unequal)
        self.assertNotIn("数字相同纯属巧合", unequal)
        self.assertIn("数字相同纯属巧合", equal)

    def test_zero_failure_sentinel_renders_empty_state_instead_of_failure_card(self):
        content = archive_report.build_interactive_html(
            "稳定冒烟 · 零失败报告",
            "pass",
            """
## 结论与处理顺序

| 指标 | 数量 |
|---|---:|
| 计划测试 | 1 |
| 已完成 | 1 |
| 通过 | 1 |
| 失败 | 0 |
| 未执行 | 0 |

## 不通过问题与复现

| 根因 | 影响项数 | 影响模块 | 验收项编号 |
|---|---:|---|---|
| 无 | 0 | 无 | 无 |
""",
            [],
            figure_srcs={},
        )
        self.assertIn("本轮没有业务失败项。", content)
        self.assertNotIn('<article class="business-failure-card">', content)

    @staticmethod
    def body(gap_heading: str) -> str:
        return f"""
## 缺陷清单

无。

## {gap_heading}

| 编号 | 未覆盖项 | 风险级别 |
|---|---|---|
| GAP-1 | 真实租户数据链路 | 非阻断风险 |

## 步骤 1

<span id="fig-01-proof" class="figure-anchor"></span>

![请求记录](https://assets.example.test/01-proof.png)
"""

    def build(self, gap_heading: str) -> str:
        return archive_report.build_interactive_html(
            "Commit验收 · 报告内部链接",
            "conditional",
            self.body(gap_heading),
            self.manifest,
            figure_srcs=self.figure_srcs,
        )

    def test_gap_card_uses_coverage_gap_heading_when_total_ledger_is_absent(self):
        content = self.build("覆盖缺口")
        self.assertIn('href="#覆盖缺口">查看完整缺口账本</a>', content)
        self.assertNotIn('href="#总缺口账本">查看完整缺口账本</a>', content)
        self.assertEqual([], archive_report._interactive_evidence_errors(content, self.manifest))

    def test_gap_card_uses_total_ledger_heading_when_present(self):
        content = self.build("总缺口账本")
        self.assertIn('href="#总缺口账本">查看完整缺口账本</a>', content)
        self.assertEqual([], archive_report._interactive_evidence_errors(content, self.manifest))

    def test_failed_report_uses_numbered_canonical_defect_heading(self):
        content = archive_report.build_interactive_html(
            "Commit验收 · 编号缺陷章节",
            "fail",
            """
## 8. 缺陷清单（P0-P3）

| ID | 严重级 | 现象 |
|---|---|---|
| D-1 | P2 | 请求计数错误 |
""",
            [],
            figure_srcs={},
        )
        self.assertIn('href="#8-缺陷清单-p0-p3">查看正文缺陷清单</a>', content)
        self.assertEqual([], archive_report._interactive_evidence_errors(content, []))

    def test_any_unresolved_internal_link_is_rejected(self):
        content = self.build("覆盖缺口").replace(
            'href="#覆盖缺口">查看完整缺口账本</a>',
            'href="#不存在的章节">查看完整缺口账本</a>',
            1,
        )
        errors = archive_report._interactive_evidence_errors(content, self.manifest)
        self.assertTrue(any("无法唯一解析的内部链接" in error for error in errors))

    def test_explicit_method_anchor_survives_markdown_rendering(self):
        body = (
            self.body("覆盖缺口")
            + "\n\n| 测试方法 |\n"
              "|---|\n"
              "| [查看](#method-core-001) |\n\n"
              '<a id="method-core-001"></a>\n'
              "### 首页与静态资源\n"
        )
        rendered = archive_report.build_interactive_html(
            "Commit验收 · 测试方法锚点",
            "conditional",
            body,
            self.manifest,
            figure_srcs=self.figure_srcs,
        )
        self.assertIn('href="#method-core-001"', rendered)
        self.assertIn('<span id="method-core-001"></span>', rendered)
        self.assertEqual([], archive_report._interactive_evidence_errors(rendered, self.manifest))


class VideoAttachmentTests(unittest.TestCase):
    def test_phone_reads_only_verified_recording_gutters_never_ordinary_video_or_titles(self):
        cue = dict(phase="verify", text="确认改动", startSec=10, endSec=15, burnedIn=True,
                   device="desktop", label="网页", crop=[820, 320, 540, 540], sourceStartSec=12)
        def normalized(**extra):
            return archive_report._normalize_video_subtitles([{**cue, **extra}], [], [])[0]

        self.assertEqual(18.75, normalized()["gutterPct"])
        self.assertEqual(0, normalized(crop=[0, 0, 1400, 700])["gutterPct"])
        self.assertEqual("电脑 · 网页 · 原片 +12 秒", normalized()["frameLabel"])
        self.assertEqual(37.5, normalized(device="mobile", crop=[0, 0, 320, 800])["gutterPct"])
        for change in [dict(burnedIn=False), dict(crop=None), dict(device=""), dict(crop=[0, 0, 1, 0]),
                       dict(crop=[0, 0, "50", 20]), dict(overlayMarks=True)]:
            self.assertNotIn("gutterPct", normalized(**change))
        card = dict(burnedIn=True, text="开场", startSec=0, endSec=10)
        self.assertNotIn("gutterPct", archive_report._normalize_video_subtitles([card], [], [])[0])

    def test_verified_recording_receipts_are_visible_without_expanding_the_dossier(self):
        target = "https://example.test/reports?project=maps&folder=aa&report=bb"
        deep = f"[打开验收报告](<{target}>)"
        md = ("## 按时间看实录\n\n| 片段 | 重点 | 验收记录 |\n| --- | --- | --- |\n"
              f"| 18:12 | 问答 <试问> | {deep} |\n| 附录 | 参考 | [说明](#reader-summary) |")
        self.assertIn('href="https://example.test/reports?project=maps&amp;folder=aa&amp;report=bb"', archive_report._render_inline(deep))
        report = archive_report.build_interactive_html("合订本", "conditional", md, [],
                                                       video_src="data:video/mp4;base64,AAAA")
        self.assertIn('href="#reader-recordings">实录目录', report)
        current = "| 18:14 | 当前录像 | [当前实录](#reader-video) |"
        marker, directory = archive_report._recording_index(md + "\n" + current + "\n" + current)
        self.assertIn("实录目录", marker)
        self.assertEqual(directory.count('aria-current="true"'), 1)
        self.assertIn('href="#reader-video"', directory)
        self.assertEqual(report.count('id="reader-video"'), 1)
        self.assertIn("<strong>问答 &lt;试问&gt;</strong>", report)
        self.assertLess(report.index('id="reader-recordings"'), report.index('<details class="dc-rest" data-raw-dossier'))
        self.assertEqual(("", ""), archive_report._recording_index(md.replace("按时间看实录", "其他材料")))

    def test_portrait_player_uses_same_step_focus_without_leaking_another_session(self):
        cue = dict(text="等待改稿", startSec=1, endSec=2, burnedIn=True, device="mobile",
                   sourceSize=[374, 812], coverage="full", sourceStartSec=5, session=1, stepNo=2)
        plan = [dict(cue, phase="intent"),
                dict(cue, phase="verify", shotName="preview", startSec=2, endSec=3),
                dict(cue, phase="verify", shotName="edge", session=2, startSec=3, endSec=4),
                dict(cue, phase="intent", session=3, startSec=4, endSec=5)]
        shots = [dict(name="preview", marks=[dict(y=.72, h=.12)]),
                 dict(name="edge", readerFocusY=.9, marks=[dict(y=.01, h=.05)])]
        cues = archive_report._normalize_video_subtitles(plan, [], shots)
        self.assertEqual(cues[0]["phone"], cues[1]["phone"])
        self.assertAlmostEqual(.78, cues[0]["phone"]["y"])
        self.assertEqual(.9, cues[2]["phone"]["y"])
        self.assertEqual(.5, cues[3]["phone"]["y"])
        for change in [dict(device="desktop"), dict(coverage="excerpt"),
                       dict(crop=[0, 0, 374, 812]), dict(sourceSize=[812, 374]), dict(burnedIn=False)]:
            other = archive_report._normalize_video_subtitles([{**cue, **change}], [], shots)
            self.assertFalse(other[0].get("phone"))
        self.assertEqual(.5, archive_report._phone_detail(dict(readerFocusY=-1), 375, 812)["y"])

    def test_narrow_viewer_can_read_desktop_marks_on_the_same_frame(self):
        cue = dict(text="手写追问", startSec=0, endSec=3, burnedIn=True, device="desktop",
                   sourceSize=[1220, 768], coverage="full", sourceStartSec=0, session=1, stepNo=3)
        plan = [dict(cue, phase="intent"),
                dict(cue, phase="verify", shotName="input", startSec=3, endSec=5),
                dict(cue, phase="intent", session=2, startSec=5, endSec=7)]
        mark = dict(x=.65, y=.84, w=.29, h=.06)
        shots = [dict(name="input", marks=[mark])]
        cues = archive_report._normalize_video_subtitles(plan, [], shots)
        self.assertEqual(cues[0]["desktop"], dict(mark, width=1220, height=768))
        self.assertEqual(cues[0]["desktop"], cues[1]["desktop"])
        self.assertNotIn("desktop", cues[2])
        for change in [dict(device="mobile"), dict(coverage="excerpt"),
                       dict(crop=[0, 0, 640, 480]), dict(sourceSize=[375, 812]), dict(burnedIn=False)]:
            transformed = archive_report._normalize_video_subtitles([dict(plan[1], **change)], [], shots)
            self.assertNotIn("desktop", transformed[0])
        for invalid in ({}, dict(mark, w=.7), dict(mark, x=True), dict(mark, y=-.2)):
            self.assertIsNone(archive_report._desktop_detail(dict(marks=[invalid]), 1280, 800))

    def test_narrow_detail_tracks_original_click_before_the_result(self):
        import prepare_walkthrough as walk
        with tempfile.TemporaryDirectory() as path:
            folder = pathlib.Path(path)
            action = dict(phase="intent", stepNo=7, rawStartSec=3.18, rawActionSec=4.24)
            (folder / "video-timeline.json").write_text(json.dumps(dict(subtitles=[action])))
            button = dict(x=.7, y=.08, w=.06, h=.04)
            (folder / "manifest.json").write_text(json.dumps([dict(name="before-action-7", marks=[button])]))
            shot = dict(name="reply", marks=[dict(x=.69, y=.85, w=.26, h=.04)])
            cue = dict(text="点文档提问", startSec=10, endSec=14, burnedIn=True, device="desktop",
                       sourceSize=[1220, 768], coverage="full", sourceStartSec=3, sourceEndSec=7, session=1, stepNo=1)
            track = [dict(cue, phase="intent"), dict(cue, phase="verify", startSec=14, endSec=18, shotName="reply")]
            walk.attach_action_regions([dict(file=str(folder / "walkthrough.webm"), device="desktop")], track)
            track[0]["actionRegions"].extend([["broken"], [1, 5, .1, .2, .3, .4], [2, 3, .95, .8, .25, .2]])
            before, after = archive_report._normalize_video_subtitles(track, [], [shot])
            self.assertEqual(len(before["regions"]), 1)
            self.assertAlmostEqual(before["regions"][0]["start"], 10.18)
            self.assertEqual(before["regions"][0]["area"]["y"], .08)
            self.assertEqual(after["desktop"]["y"], .85)
            self.assertNotIn("regions", after)

    def test_video_only_step_keeps_click_area_without_borrowing_another_shot(self):
        click = [.21, 2.54, .005, .738, .044, .065]
        next_click = [3, 3.7, .65, .1, .2, .1]
        cue = dict(text="点知识库", phase="intent", startSec=10, endSec=14, burnedIn=True,
                   device="desktop", sourceSize=[1280, 800], coverage="full", sourceStartSec=3,
                   session=1, stepNo=1, actionRegions=[["bad"], click, next_click])
        result = dict(cue, phase="verify", startSec=14, endSec=18, shotName="")
        other = dict(result, session=2, shotName="reply")
        shots = [dict(name="reply", marks=[dict(x=.5, y=.1, w=.1, h=.1)])]
        action, after, separate = archive_report._normalize_video_subtitles([cue, result, other], [], shots)
        self.assertEqual(action["desktop"], dict(width=1280, height=800, x=.005, y=.738, w=.044, h=.065))
        self.assertEqual([a["start"] for a in action["regions"]], [10.21, 13])
        self.assertEqual(action["regions"][1]["area"]["x"], .65)
        self.assertNotIn("desktop", after)
        self.assertEqual(separate["desktop"]["x"], .5)
        for change in (dict(actionRegions=[[0, 5, *click[2:]], [0, 2, .98, .1, .1, .1]]),
                       dict(device="mobile"), dict(coverage="excerpt"), dict(crop=[0, 0, 640, 480])):
            item, = archive_report._normalize_video_subtitles([dict(cue, **change)], [], shots)
            self.assertNotIn("regions", item)
            self.assertNotIn("desktop", item)

    def test_phone_report_keeps_zoom_next_to_video_switch_within_short_frame(self):
        report = archive_report.build_interactive_html(
            "手机录屏", "pass", "## 步骤", [], video_src="data:video/mp4;base64,AAAA")
        # 320×568 竖屏内嵌时压缩留白，放大按钮与切换项同排，避免把字幕挤到首屏外。
        portrait = report.split("@media(max-width:640px) and (orientation:portrait){", 1)[1].split("@supports", 1)[0]
        self.assertIn(".hero:has(+ .viewer [data-walkthrough])", portrait)
        selector = '.viewer[data-stage-mode="video"] [data-walkthrough]:not(.is-expanded)'
        self.assertIn(selector + " .vw-vhead{", portrait)
        self.assertIn(selector + " [data-vw-expand]{grid-area:1/5", portrait)
        self.assertIn(selector + " .vw-vtools{display:contents}", portrait)

    def test_phone_play_reveals_subtitles_without_following_each_seek(self):
        report = archive_report.build_interactive_html(
            "手机录屏", "pass", "## 步骤", [], video_src="data:video/mp4;base64,AAAA")
        self.assertIn("accVideo.addEventListener('play', revealPhoneCaption)", report)
        # 放大、横屏和普通附件不应改动滚动位置。已经可见时也无需重新对齐。
        handler = report.split("function revealPhoneCaption()", 1)[1].split("accVideo.addEventListener", 1)[0]
        for guard in ("!framed", "is-expanded", "orientation:portrait", "above >= 0 && below <= 0", "userActivation.isActive"):
            self.assertIn(guard, handler)
        # 首屏字幕不依赖视频裁切支持，自动播放时结论与字幕都能读到。
        self.assertIn("order:-1;border-bottom:1px solid var(--dw-line)", report.split("@supports(object-view-box:", 1)[0])
        self.assertNotIn("addEventListener('seeked', revealPhoneCaption)", report)
        self.assertNotIn("addEventListener('timeupdate', revealPhoneCaption)", report)

    def test_optional_video_uses_the_standard_report_template(self):
        args = ("工具验证", "pass", "## 步骤\n\n保留证据。", [])
        self.assertNotIn("data-acceptance-video", archive_report.build_interactive_html(*args))
        report = archive_report.build_interactive_html(
            *args,
            video_src="data:video/mp4;base64,AAAA",
            video_note="<等待>已剪去",
            video_chapters=[
                {"label": "步骤 1 · 打开设计工作区", "timeSec": 0.0},
                {"label": "步骤 2 · 切换验收页签", "timeSec": 1.45},
            ],
        )
        self.assertIn("data-acceptance-video", report)
        self.assertIn("data-vw-video-shell", report)
        self.assertIn('data-vw-seek="1.45"', report)
        self.assertIn('data-vw-expand aria-label="放大视频"', report)
        self.assertIn('videoShell.requestFullscreen()', report)
        self.assertIn('.vw-video-shell.is-expanded .vw-stage-deck', report)
        self.assertIn("map-acceptance-template", report)
        self.assertIn("&lt;等待&gt;已剪去", report)
        # 视频必须在第一屏 viewer 内、位于正文 reportBody 之前，而不是沉在底部需要下滑
        self.assertLess(report.index("data-acceptance-video"), report.index('id="reportBody"'))
        self.assertEqual([], archive_report._interactive_evidence_errors(report, []))

    def test_video_graceful_degradation_shows_subtle_fallback_tip(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            shot_file = pathlib.Path(temp_dir) / "01-home.png"
            shot_file.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 1200)
            manifest = [{"name": "01-home", "caption": "步骤 1 · 打开首页验证入口可见", "path": str(shot_file), "annotated": True}]
            shot_md = archive_report._with_figure_anchor(
                "01-home",
                "**步骤 1 · 打开首页验证入口可见**\n\n![步骤 1 · 打开首页验证入口可见](https://assets.example.test/01-home.png)",
            )
            md = f"## 步骤 1\n\n{shot_md}\n"
            report = archive_report.build_interactive_html(
                "降级验证",
                "pass",
                md,
                manifest,
                figure_srcs={"fig-01-home": "https://assets.example.test/01-home.png"},
                video_fallback_note="当前环境未安装 ffmpeg，已自动降级为关键帧截图视图",
            )
            self.assertNotIn("data-acceptance-video", report)
            self.assertIn("data-video-fallback", report)
            self.assertIn("当前环境未安装 ffmpeg，已自动降级为关键帧截图视图", report)

    def test_resolve_visual_video_bundle_autodiscovers_and_degrades(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            mdir = pathlib.Path(temp_dir)
            manifest_path = mdir / "manifest.json"
            manifest_path.write_text("[]", encoding="utf-8")
            dummy_args = type("Args", (), {"video": None, "video_note": "", "no_video": False, "video_fallback_note": "", "local_diagnostic": True})()
            # 1) 无录屏但有降级状态记录时，自动返回该降级提示且不报错
            (mdir / "video-status.json").write_text(
                '{"status": "degraded", "reason": "沙箱未安装 ffmpeg，已降级为关键帧截图"}',
                encoding="utf-8",
            )
            v_src, v_note, v_ch, v_fb = archive_report.resolve_visual_video_bundle(dummy_args, str(manifest_path), "local", "html")
            self.assertEqual("", v_src)
            self.assertIn("沙箱未安装 ffmpeg", v_fb)

            # 2) 同目录存在 walkthrough.mp4 与 .meta.json 时，自动装配首屏视频与步骤跳点
            mp4_file = mdir / "walkthrough.mp4"
            mp4_file.write_bytes(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00")
            (mdir / "walkthrough.meta.json").write_text(
                '{"rawDurationSec": 14.2, "compactDurationSec": 6.1, "trimmedStaticCount": 4, "maxStaticRunSec": 0.44, "chapters": [{"label": "步骤1", "timeSec": 0.3}]}',
                encoding="utf-8",
            )
            (mdir / "video-status.json").unlink()
            v_src2, v_note2, v_ch2, v_fb2 = archive_report.resolve_visual_video_bundle(dummy_args, str(manifest_path), "cds", "html")
            self.assertTrue(v_src2.startswith("data:video/mp4;base64,"))
            self.assertIn("14.2s 自动精简至 6.1s", v_note2)
            self.assertEqual(1, len(v_ch2))
            self.assertEqual("", v_fb2)

    def test_video_input_rejects_invalid_or_oversized_files(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            path = pathlib.Path(temp_dir) / "walkthrough.mp4"
            path.write_bytes(b"not a recording")
            with self.assertRaisesRegex(ValueError, "不是可识别"):
                archive_report.read_video_attachment(path)
            header = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00"
            path.write_bytes(header)
            self.assertTrue(archive_report.read_video_attachment(path).startswith("data:video/mp4;base64,"))
            with path.open("r+b") as file:
                file.truncate(archive_report.CDS_VIDEO_CAP + 1)
            with self.assertRaisesRegex(ValueError, "超过 5 MiB"):
                archive_report.read_video_attachment(path)

    def test_design_ledger_alignment_and_500ms_cross_system_toast(self):
        manifest = [
            {
                "name": "01-open-cds",
                "caption": "步骤 1 · 打开 CDS 设计工作区检索目标稿件",
                "annotated": True,
                "pageOrigin": "https://cds.miduo.org",
                "pagePath": "/design",
                "testType": "冒烟",
            },
            {
                "name": "02-cross-map",
                "caption": "步骤 2 · 跨系统进入 MAP 平台核对验收知识库同步结果",
                "annotated": True,
                "pageOrigin": "https://map.miduo.org",
                "pagePath": "/library",
                "testType": "功能",
            },
            {
                "name": "03-mobile-view",
                "caption": "步骤 3 · 独立触控移动端核对响应式版式",
                "annotated": True,
                "isMobile": True,
                "viewportClass": "mobile",
                "testType": "视觉",
            },
        ]
        parts = [
            archive_report._with_figure_anchor("01-open-cds", "![01](https://assets.example.test/01.png)"),
            archive_report._with_figure_anchor("02-cross-map", "![02](https://assets.example.test/02.png)"),
            archive_report._with_figure_anchor("03-mobile-view", "![03](https://assets.example.test/03.png)"),
        ]
        md = "## 步骤 1\n\n" + "\n\n## 步骤 2\n\n".join(parts[:2]) + "\n\n## 步骤 3\n\n" + parts[2]
        html_out = archive_report.build_interactive_html(
            "跨系统对齐验证",
            "pass",
            md,
            manifest,
            figure_srcs={
                "fig-01-open-cds": "https://assets.example.test/01.png",
                "fig-02-cross-map": "https://assets.example.test/02.png",
                "fig-03-mobile-view": "https://assets.example.test/03.png",
            },
            video_src="data:video/mp4;base64,AAAAGGZ0eXBtcDQyAAAAAG1wNDI=",
            video_chapters=[
                {"name": "01-open-cds", "label": "步骤 1", "timeSec": 1.2},
                {"name": "02-cross-map", "label": "步骤 2", "timeSec": 4.8},
            ],
        )
        # 1) 视频无 loop 循环闪白，且带 ~500ms (540ms) 跨系统场景切换悬浮提示
        video_tag = html_out.split("<video ", 1)[1].split(">", 1)[0]
        self.assertNotIn(" loop ", f" {video_tag} ")
        self.assertIn("data-vw-scene-toast", html_out)
        self.assertIn("MAP 平台", html_out)
        self.assertIn("540", html_out)
        # 2) 视频下方紧接 1:1 对齐《设计》验收页签的 .dc-workspace 账本，原始台账折叠在底部 .dc-rest
        self.assertLess(html_out.index("data-design-ledger"), html_out.index("data-raw-dossier"))
        for token in ("一共 3 项检查", "列检查项", "易错清单", 'data-dc-way="overview"', 'data-dc-by="way"', "怎么查的"):
            self.assertIn(token, html_out)

    def test_dual_state_subtitles_and_right_rail_inplace_image_switch(self):
        manifest = [
            {
                "name": "01-open-dsn",
                "caption": "步骤 1 · 检索打开 DSN-0E5D8912 V41",
                "annotated": True,
                "marks": [{"x": 0.12, "y": 0.2, "w": 0.36, "h": 0.22}],
            },
            {
                "name": "02-accept-tab",
                "caption": "步骤 2 · 切换至验收页签核对 221 项账本",
                "annotated": True,
                "marks": [{"x": 0.08, "y": 0.15, "w": 0.84, "h": 0.3}],
            },
        ]
        parts = [
            archive_report._with_figure_anchor("01-open-dsn", "![01](https://assets.example.test/01.png)"),
            archive_report._with_figure_anchor("02-accept-tab", "![02](https://assets.example.test/02.png)"),
        ]
        md = "> 实走结论：双态字幕与首屏右侧图片列表同位切换正常。\n\n## 步骤 1\n\n" + parts[0] + "\n\n## 步骤 2\n\n" + parts[1]
        html_out = archive_report.build_interactive_html(
            "双态讲解字幕与图片切换测试",
            "pass",
            md,
            manifest,
            figure_srcs={
                "fig-01-open-dsn": "https://assets.example.test/01.png",
                "fig-02-accept-tab": "https://assets.example.test/02.png",
            },
            video_src="data:video/mp4;base64,AAAAGGZ0eXBtcDQyAAAAAG1wNDI=",
            video_chapters=[
                {"name": "01-open-dsn", "label": "步骤 1", "timeSec": 1.0},
                {"name": "02-accept-tab", "label": "步骤 2", "timeSec": 3.8},
            ],
            video_subtitles=[
                {
                    "phase": "intent",
                    "badge": "步骤 1 · 即将操作",
                    "text": "即将点击目标设计稿卡片",
                    "startSec": 0.0,
                    "endSec": 0.98,
                },
                {
                    "phase": "verify",
                    "badge": "重点核验 #2",
                    "text": "核验标记 ②：221 项检查与四步状态栏已绿灯锁定 </script>",
                    "startSec": 3.8,
                    "endSec": 4.9,
                    "shotName": "02-accept-tab",
                    "status": "pass",
                },
            ],
        )
        # 1) 双态同步讲解字幕坞 + WebVTT 标准轨道 + 字幕开关 + </script> 内联脚本转义保护
        self.assertIn("data-vw-subtitle-dock", html_out)
        self.assertIn("即将点击目标设计稿卡片", html_out)
        self.assertIn("核验标记 ②：221 项检查与四步状态栏已绿灯锁定", html_out)
        self.assertIn(r"<\/script>", html_out)
        self.assertIn('kind="captions"', html_out)
        self.assertIn("data:text/vtt;charset=utf-8,", html_out)
        self.assertIn("data-vw-cc", html_out)
        # 2) 首屏右侧验收图片列表桌面端可见（不再 display:none）且支持视频/大图原位切换
        self.assertNotIn("aside#report-navigation{display:none}", html_out)
        self.assertIn("aside#report-navigation{display:block", html_out)
        self.assertIn('data-vw-mode="video"', html_out)
        self.assertIn('data-vw-mode="image"', html_out)
        self.assertIn("data-vw-image-layer", html_out)
        self.assertIn("data-vw-jump-video", html_out)
        self.assertIn("实走结论：双态字幕与首屏右侧图片列表同位切换正常", html_out)

    def test_flip_never_scrolls_to_top_and_directory_strips_backticks_with_ext_fallback(self):
        manifest = [
            {
                "name": "01-open-dsn",
                "caption": "步骤 1 · 检索打开 DSN-0E5D8912",
                "annotated": True,
                "testType": "冒烟",
            },
            {
                "name": "02-flow-check",
                "caption": "步骤 2 · 展开流程检查项双栏证据",
                "annotated": True,
                "testType": "功能",
            },
        ]
        p1 = archive_report._with_figure_anchor("01-open-dsn", "![01](https://assets.example.test/01.png)")
        p2 = archive_report._with_figure_anchor("02-flow-check", "![02](https://assets.example.test/02.png)")
        md = (
            "## 验收地址\n\n- 被测页面：https://cds.miduo.org/design?project=prd-agent&design=DSN-0E5D8912\n\n"
            "## 步骤 1：在设计工作区检索并打开 `DSN-0E5D8912`\n\n" + p1 + "\n\n"
            "## 步骤 2：展开 `流程` 检查项明细\n\n" + p2
        )
        html_out = archive_report.build_interactive_html(
            "翻页锁定与目录清洗验证",
            "pass",
            md,
            manifest,
            figure_srcs={
                "fig-01-open-dsn": "https://assets.example.test/01.png",
                "fig-02-flow-check": "https://assets.example.test/02.png",
            },
            video_src="data:video/mp4;base64,AAAAGGZ0eXBtcDQyAAAAAG1wNDI=",
        )
        # 1) showStage 与 setStageMode 内严禁整页 viewer.scrollIntoView({block:'start'})，根除翻页跳回顶部
        show_stage_fn = html_out.split("function showStage(", 1)[1].split("if(viewer){", 1)[0]
        self.assertNotIn("viewer.scrollIntoView", show_stage_fn)
        set_mode_fn = html_out.split("function setStageMode(", 1)[1].split("function showStage(", 1)[0]
        self.assertNotIn("viewer.scrollIntoView", set_mode_fn)
        # 2) 目录面板已剥离原始 Markdown 反引号，并展示本页核心视图与实走步骤分组
        nav_block = html_out.split('<nav class="section-nav"', 1)[1].split("</nav>", 1)[0]
        self.assertNotIn("`DSN-0E5D8912`", nav_block)
        self.assertIn("在设计工作区检索并打开 DSN-0E5D8912", nav_block)
        self.assertIn("总览", nav_block)
        self.assertIn("视频与大图", nav_block)
        self.assertIn("检查清单", nav_block)
        self.assertIn('href="#acceptance-main-stage"', nav_block)
        self.assertIn('href="#design-acceptance-ledger"', nav_block)
        # 3) 被测页面外链支持 window.open + 严格沙箱自动复制浮层双保险
        self.assertIn("data-external-link", html_out)
        self.assertIn("showExternalUrlFallback", html_out)
        self.assertIn("data-ext-popover", html_out)


if __name__ == "__main__":
    unittest.main()
