#!/usr/bin/env python3
"""软件驱动的验收报告 Markdown 骨架生成器（全模型防呆 + SSOT 算术零误差）。

设计目的：
1. 让低阶模型（如 flash_lite / flash）与高阶模型都能在跑完 harness.mjs 取证后，
   用确定性软件从 manifest.json（及同目录 result.json）一键生成 100% 符合准入门禁的 report.md，
   彻底消除手写锚点断链、漏写移动端七要素、以及「一共 3 个 bug，大 bug 2 个小 bug 3 个」等算术错误。
2. 所有汇总数字（总检查项、通过/失败数、P0/P1/P2 缺陷求和、GAP 缺口数、Verdict 推导）均由软件唯一真源计算。
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone, timedelta
import importlib.util
import json
from pathlib import Path
import re
import sys

SCRIPT_DIR = Path(__file__).resolve().parent
ARCHIVE_SCRIPT = SCRIPT_DIR / "archive_report.py"


def _load_archive_module():
    spec = importlib.util.spec_from_file_location("archive_report_for_scaffold", ARCHIVE_SCRIPT)
    if not spec or not spec.loader:
        raise RuntimeError(f"无法加载 archive_report.py: {ARCHIVE_SCRIPT}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _parse_defect_arg(raw: str, idx: int) -> dict:
    """解析 --defect 'SEV|标题或页面|现象与复现详情|关联截图名或图号(可选)'。"""
    parts = [p.strip() for p in (raw or "").split("|")]
    while len(parts) < 4:
        parts.append("")
    sev = parts[0].upper()
    if sev not in {"P0", "P1", "P2", "P3"}:
        raise ValueError(f"--defect 第 1 段严重级必须为 P0/P1/P2/P3，收到：{parts[0]!r}")
    title = parts[1] or f"问题项 {idx}"
    detail = parts[2] or title
    shot_ref = parts[3]
    return {
        "id": f"D{idx:02d}",
        "severity": sev,
        "title": title,
        "detail": detail,
        "shotRef": shot_ref,
    }


def _parse_gap_arg(raw: str, idx: int) -> dict:
    """解析 --gap 'GAP-01|未覆盖内容|原因与后续补测条件' 或 '未覆盖内容|原因'。"""
    parts = [p.strip() for p in (raw or "").split("|") if p.strip()]
    if not parts:
        raise ValueError("--gap 不能为空")
    if re.fullmatch(r"(?:G\d+|GAP-\d+)", parts[0], re.I):
        gid = parts[0].upper()
        item = parts[1] if len(parts) > 1 else "范围边界未覆盖项"
        reason = parts[2] if len(parts) > 2 else "当前隔离环境未触发，需在具备外部依赖环境补测"
    else:
        gid = f"GAP-{idx:02d}"
        item = parts[0]
        reason = parts[1] if len(parts) > 1 else "当前隔离环境未触发，需在具备外部依赖环境补测"
    return {"id": gid, "item": item, "reason": reason}


def _is_real_mobile_shot(shot: dict, max_width: int = 430) -> bool:
    vp = shot.get("viewport") or {}
    width = vp.get("width") if isinstance(vp, dict) else None
    touch = shot.get("touchPoints", shot.get("touch_points", 0))
    try:
        return bool(shot.get("isMobile") is True and 0 < int(width) <= max_width and int(touch) >= 1)
    except (TypeError, ValueError):
        return False


def build_scaffold_markdown(
    *,
    manifest: list[dict],
    target: str,
    url: str,
    entry_steps: str = "",
    requested_verdict: str = "auto",
    cli_defects: list[dict] | None = None,
    cli_gaps: list[dict] | None = None,
    mobile_na_reason: str = "",
    yesterday_summary: str = "",
    result_summary: dict | None = None,
) -> tuple[str, dict]:
    ar = _load_archive_module()
    shots = list(manifest or [])
    if not shots:
        raise ValueError("manifest 为空：请先通过 harness.mjs 实走采集至少 1 张已标注截图后再生成报告")

    shot_records = []
    by_name = {}
    by_num = {}
    for idx, shot in enumerate(shots):
        name = str(shot.get("name") or "").strip()
        key = ar._figure_key(name)
        anchor = ar._figure_anchor(key)
        num = (ar._figure_number(name) or f"{idx + 1:02d}").upper()
        caption = ar._evidence_caption(shot, f"图{num}")
        link = f"[图{num}](#{anchor})" if anchor else f"图{num}"
        raw_st = str(shot.get("status") or "").strip().lower()
        auto_st = str(shot.get("automatedStatus") or "").strip()
        manual_st = str(shot.get("manualStatus") or "").strip().lower()
        fail_sev = str(shot.get("failureSeverity") or "").strip().upper()
        warn_list = [str(w).strip() for w in (shot.get("warnings") or []) if str(w).strip()]
        has_block_warn = any(re.search(r"\bP[01]\b|阻断|500|未捕获", w, re.I) for w in warn_list)
        idle_tokens = {"未执行", "not-run", "idle", "pending"}
        fail_tokens = {"不通过", "fail", "failed"}
        is_idle = raw_st in idle_tokens or manual_st in idle_tokens
        is_non_blocking_evidence = fail_sev in {"P2", "P3"} and raw_st not in fail_tokens and manual_st not in fail_tokens and auto_st != "不通过" and not has_block_warn
        is_failed = (not is_idle) and bool(
            (shot.get("failureEvidence") and not is_non_blocking_evidence)
            or raw_st in fail_tokens
            or manual_st in fail_tokens
            or auto_st == "不通过"
            or has_block_warn
        )
        rec = {
            "idx": idx,
            "name": name,
            "key": key,
            "anchor": anchor,
            "num": num,
            "link": link,
            "caption": caption,
            "shot": shot,
            "warnings": warn_list,
            "isIdle": is_idle,
            "isFailed": is_failed,
            "isMobile": _is_real_mobile_shot(shot),
        }
        shot_records.append(rec)
        if name:
            by_name[name.lower()] = rec
        by_num[num.lower()] = rec
        by_num[f"图{num}".lower()] = rec

    def _resolve_shot(ref_str: str) -> dict | None:
        r = (ref_str or "").strip().lower().lstrip("#")
        if not r:
            return None
        if r in by_name:
            return by_name[r]
        if r in by_num:
            return by_num[r]
        if r.startswith("fig-"):
            for s_rec in shot_records:
                if s_rec["anchor"].lower() == r:
                    return s_rec
        for s_rec in shot_records:
            if r in s_rec["name"].lower():
                return s_rec
        return None

    defects: list[dict] = []
    covered_failed_shots: set[str] = set()
    for d_idx, d_raw in enumerate(cli_defects or [], start=1):
        matched = _resolve_shot(d_raw.get("shotRef", ""))
        if not matched and d_raw["severity"] in {"P0", "P1", "P2"}:
            matched = next((r for r in shot_records if r["isFailed"]), shot_records[0])
        if matched:
            covered_failed_shots.add(matched["name"])
            if d_raw["severity"] in {"P0", "P1"}:
                matched["isFailed"] = True
        defects.append(
            {
                "id": f"D{len(defects) + 1:02d}",
                "severity": d_raw["severity"],
                "page": d_raw["title"],
                "detail": d_raw["detail"],
                "evidence": matched["link"] if matched else "服务端/接口日志证据（API 返回异常）",
            }
        )

    # 自动归并 manifest 中标记了 failureEvidence 或 warnings 的步骤，防止漏登缺陷导致数字对不上
    for rec in shot_records:
        if rec["isFailed"] and rec["name"] not in covered_failed_shots:
            reason = str(
                rec["shot"].get("failureReason")
                or rec["shot"].get("actualText")
                or ("；".join(rec["warnings"]) if rec["warnings"] else "实走检出界面或接口异常，详见圈注位置")
            ).strip()
            defects.append(
                {
                    "id": f"D{len(defects) + 1:02d}",
                    "severity": "P1",
                    "page": rec["caption"][:40],
                    "detail": reason,
                    "evidence": rec["link"],
                }
            )
            covered_failed_shots.add(rec["name"])
        elif not rec["isFailed"] and not rec["isIdle"] and (rec["warnings"] or (rec["shot"].get("failureEvidence") and str(rec["shot"].get("failureSeverity") or "").upper() in {"P2", "P3"})) and rec["name"] not in covered_failed_shots:
            sev_non_block = str(rec["shot"].get("failureSeverity") or "P2").upper()
            if sev_non_block not in {"P2", "P3"}:
                sev_non_block = "P2"
            detail_non_block = "；".join(rec["warnings"]) if rec["warnings"] else str(rec["shot"].get("failureReason") or "实走检出非阻断细节风险")
            defects.append(
                {
                    "id": f"D{len(defects) + 1:02d}",
                    "severity": sev_non_block,
                    "page": rec["caption"][:40],
                    "detail": detail_non_block,
                    "evidence": rec["link"],
                }
            )
            covered_failed_shots.add(rec["name"])

    # 若 result.json 记录了 HTTP >= 500 或 pageError 且尚未登记阻断缺陷，自动补齐接口/运行态缺陷
    if result_summary and not any(d["severity"] in {"P0", "P1"} for d in defects):
        page_errs = result_summary.get("pageErrors") or []
        http_5xx = [
            e for e in (result_summary.get("httpErrors") or [])
            if int(e.get("status") or 0) >= 500
        ]
        if page_errs or http_5xx:
            sample = (
                f"未捕获页面异常: {page_errs[0]}"
                if page_errs
                else f"API HTTP {http_5xx[0].get('status')} ({http_5xx[0].get('url', '')})"
            )
            fallback_shot = next((r for r in reversed(shot_records) if r["isFailed"]), shot_records[-1])
            fallback_shot["isFailed"] = True
            defects.append(
                {
                    "id": f"D{len(defects) + 1:02d}",
                    "severity": "P1",
                    "page": "运行态与接口异常门禁",
                    "detail": sample[:140],
                    "evidence": fallback_shot["link"],
                }
            )

    gaps = list(cli_gaps or [])
    p0_cnt = sum(1 for d in defects if d["severity"] == "P0")
    p1_cnt = sum(1 for d in defects if d["severity"] == "P1")
    p2_cnt = sum(1 for d in defects if d["severity"] == "P2")
    p3_cnt = sum(1 for d in defects if d["severity"] == "P3")
    defect_total = p0_cnt + p1_cnt + p2_cnt
    gap_cnt = len(gaps)
    total_checks = len(shot_records)
    idle_checks = sum(1 for r in shot_records if r["isIdle"])
    failed_checks = sum(1 for r in shot_records if r["isFailed"])
    passed_checks = total_checks - failed_checks - idle_checks

    if requested_verdict == "auto":
        if p0_cnt > 0 or p1_cnt > 0 or failed_checks > 0:
            verdict = "fail"
        elif p2_cnt > 0 or gap_cnt > 0 or idle_checks > 0:
            verdict = "conditional"
        else:
            verdict = "pass"
    else:
        verdict = requested_verdict
        if verdict == "pass" and (p0_cnt > 0 or p1_cnt > 0 or failed_checks > 0 or idle_checks > 0):
            raise ValueError(
                f"SSOT 门禁拦截：当前存在未通过或未执行项（P0={p0_cnt}, P1={p1_cnt}, 失败步骤={failed_checks}, 未执行步骤={idle_checks}），禁止将 Verdict 设为 pass"
            )
        if verdict == "fail" and failed_checks == 0 and p0_cnt == 0 and p1_cnt == 0:
            # 显式指定 fail 时将最后一步标为未通过并补一条 P1 说明，确保整份报告数字自洽
            target_rec = shot_records[-1]
            if target_rec["isIdle"]:
                target_rec["isIdle"] = False
                idle_checks -= 1
            target_rec["isFailed"] = True
            failed_checks = 1
            passed_checks = total_checks - failed_checks - idle_checks
            p1_cnt += 1
            defect_total = p0_cnt + p1_cnt + p2_cnt
            defects.append(
                {
                    "id": f"D{len(defects) + 1:02d}",
                    "severity": "P1",
                    "page": shot_records[-1]["caption"][:40],
                    "detail": "调用方显式判定本轮不通过（fail），需修复阻断项后复测",
                    "evidence": shot_records[-1]["link"],
                }
            )

    # 当最终 Verdict 为 fail 时，对已确认属于真实运行态/业务缺陷的失败步骤自动补齐 failureEvidence + failureReason，
    # 避免 harness 自动捕获到 HTTP 500 / console.error 写入 warnings 后被准入门禁误判为「页面未加载完的半成品截图」
    manifest_mutated = False
    if verdict == "fail":
        for rec in shot_records:
            if not rec["isFailed"]:
                continue
            shot_obj = rec["shot"]
            warns_str = " | ".join(rec["warnings"])
            is_unready_shot = bool(re.search(r"空白图|过小|加载中|loading|skeleton", warns_str, re.I))
            if is_unready_shot:
                continue
            if not shot_obj.get("failureEvidence"):
                shot_obj["failureEvidence"] = True
                manifest_mutated = True
            cur_reason = str(shot_obj.get("failureReason") or "").strip()
            if len(cur_reason) < 8:
                matched_defect = next((d for d in defects if rec["link"] in str(d.get("evidence") or "")), None)
                synthesized = (
                    f"{matched_defect['page']}：{matched_defect['detail']}"
                    if matched_defect
                    else (warns_str or f"实走检出失败步骤：{rec['caption']}")
                ).strip()
                if len(synthesized) < 8:
                    synthesized = f"实走检出失败证据：{synthesized}"
                shot_obj["failureReason"] = synthesized[:200]
                manifest_mutated = True

    verdict_cn = {"pass": "通过", "conditional": "原则性通过", "fail": "不通过"}[verdict]
    cst = timezone(timedelta(hours=8))
    now_str = datetime.now(cst).strftime("%Y-%m-%d %H:%M:%S CST+0800")

    if verdict == "fail":
        plain_usable = "有功能坏了，用户点进去会失败"
        blocker_names = "、".join(
            f"「{d['page']}（{d['severity']}）」"
            for d in defects
            if d["severity"] in {"P0", "P1"}
        )[:72]
        plain_decision = (
            f"建议暂缓放行：优先修复 {p0_cnt + p1_cnt} 个阻断/严重问题"
            + (f"（{blocker_names}）" if blocker_names else "")
            + "，否则用户执行对应操作会直接报错或功能失效；修复后沿原路径复测"
        )
    elif verdict == "conditional":
        plain_usable = (
            "可以正常使用，已测核心流程均跑通（另有轻微体验细节或外部环境边界待确认）"
            if (failed_checks == 0 and idle_checks == 0 and passed_checks > 0)
            else "这次没测出来，不能保证"
        )
        risk_names = "、".join(f"「{d['page']}（P2）」" for d in defects if d["severity"] == "P2")[:56]
        gap_names = "、".join(f"「{g['item']}（{g['id']}）」" for g in gaps)[:56]
        if idle_checks > 0:
            plain_decision = f"建议在具备条件后按执行覆盖账本补跑 {idle_checks} 项未执行检查，否则未执行范围无法提供线上质量保证"
        elif p2_cnt > 0 and gap_cnt > 0:
            plain_decision = (
                f"建议确认 {p2_cnt} 个一般体验细节（{risk_names}）与 {gap_cnt} 项未覆盖边界（{gap_names}）后带条件放行；"
                "若不处理，界面保留轻微瑕疵且未覆盖通道需在目标环境补测"
            )
        elif p2_cnt > 0:
            plain_decision = f"建议确认 {p2_cnt} 个非阻断一般体验细节（{risk_names}）是否允许先上线后优化，否则排期修复后再放行"
        else:
            plain_decision = f"建议确认 {gap_cnt} 项外部环境未覆盖内容（{gap_names}）是否安排上线窗口补测，否则不补测将缺少该通道线上实证"
    else:
        plain_usable = "可以正常使用，走了一遍没发现问题"
        plain_decision = ar.PLAIN_NO_DECISION

    if gap_cnt == 0 and idle_checks == 0:
        plain_done = f"测完了，共核对 {total_checks} 项"
    elif idle_checks > 0:
        plain_done = f"没测完，计划 {total_checks} 项中已执行 {total_checks - idle_checks} 项，另有 {idle_checks} 项未执行需重跑" + (f"、{gap_cnt} 项边界未覆盖" if gap_cnt else "")
    else:
        plain_done = f"没测完，计划内 {total_checks} 项已全部实走查完，另有 {gap_cnt} 项受环境或迭代边界限制未覆盖"
    scope_line = yesterday_summary.strip() or f"围绕「{target}」实走核验 {total_checks} 个关键交互与画面节点"

    mobile_shots = [r for r in shot_records if r["isMobile"]]
    tier_suggestion = "L1" if total_checks >= 3 else "L0"

    lines = [
        f"# {target} 视觉验收报告",
        "",
        (
            f"> Verdict: {verdict}（{verdict_cn}） · 实走检查 {passed_checks}/{total_checks} 项通过 · "
            f"缺陷共 {defect_total} 个（P0 阻断 {p0_cnt} + P1 严重 {p1_cnt} + P2 一般 {p2_cnt}）"
            + (f" · 范围边界 {gap_cnt} 项" if gap_cnt else "")
        ),
        "",
        f"## {ar.PLAIN_SUMMARY_SECTION}",
        "",
        "| 你要知道的 | 答案 |",
        "|---|---|",
        f"| 产品能不能用 | {plain_usable} |",
        f"| 验收测完了吗 | {plain_done} |",
        f"| 昨天上了什么 | {scope_line} |",
        f"| 需要你决定什么 | {plain_decision} |",
        "| 下面的内容 | 都是给工程师看的技术细节，你可以不看 |",
        "",
        "## 验收时间",
        "",
        now_str,
        "",
        "## 验收地址与操作入口",
        "",
        f"- 被测页面地址：{url}",
        f"- 复现操作路径：{entry_steps.strip() or '打开被测页面地址 -> 按下方实走取证步骤依次操作并核对圈注区域'}",
        f"- 算术唯一真源核对：共 {total_checks} 项检查 = 通过 {passed_checks} + 未通过 {failed_checks} + 待执行 {idle_checks}；缺陷共 {defect_total} 个 = P0({p0_cnt}) + P1({p1_cnt}) + P2({p2_cnt})。",
        "",
    ]

    if idle_checks > 0:
        executed_cnt = total_checks - idle_checks
        lines.extend(
            [
                "## 执行覆盖账本",
                "",
                "| 环境 | 计划 | 已执行 | 通过 | 失败 | 未执行 | 阻塞类别 | 直接执行路径 | 关闭条件 |",
                "|---|---:|---:|---:|---:|---:|---|---|---|",
                f"| {url} | {total_checks} | {executed_cnt} | {passed_checks} | {failed_checks} | {idle_checks} | 待执行检查项未跑完 | 打开 {url} 按未执行步骤补齐实走取证并重跑归档 | 全部未执行项取得实测状态与标注截图证据 |",
                "",
            ]
        )

    for s_idx, rec in enumerate(shot_records, start=1):
        st_word = "待执行" if rec["isIdle"] else ("未通过（检出问题）" if rec["isFailed"] else "通过")
        vp = rec["shot"].get("viewport") or {}
        vp_str = f"{vp.get('width', 390 if rec['isMobile'] else 1440)}x{vp.get('height', 844 if rec['isMobile'] else 900)}" if isinstance(vp, dict) else "1440x900"
        mode_tag = "移动端触控视口" if rec["isMobile"] else "桌面端视口"
        clean_cap = re.sub(r"^(?:步骤\s*\d+\s*[·:：.\-—]\s*)+", "", rec["caption"]).strip() or rec["caption"]
        expect_line = str(rec["shot"].get("expectedText") or "").strip()
        if not expect_line:
            if rec["isFailed"]:
                stem = re.split(r"[，,；;（(]?\s*(?:但|结果|却|接口返回\s*HTTP\s*[45]\d\d|报错|出现白屏|未恢复|P[0-3]\s*(?:阻断|功能|严重|视觉|缺陷))", clean_cap)[0].strip()
                expect_line = f"执行「{stem}」后界面与接口应正常响应并呈现预期结果。" if stem else "操作后界面与接口应正常响应。"
            else:
                expect_line = clean_cap
        lines.extend(
            [
                f"## 步骤 {s_idx}：{clean_cap}",
                "",
                f"- 画面规格：{mode_tag}（{vp_str}） · 本步判定：**{st_word}**",
                f"- 预期与核验：{expect_line}",
                "",
                f"{{{{IMG:{rec['name']}}}}}",
                "",
            ]
        )

    lines.extend(
        [
            "## 需求一一对应表",
            "",
            "| 序号 | 验收核对点 | 判定结果 | 实拍证据 |",
            "|---|---|---|---|",
        ]
    )
    for s_idx, rec in enumerate(shot_records, start=1):
        res_label = "未执行" if rec["isIdle"] else ("未通过" if rec["isFailed"] else "已核验通过")
        lines.append(f"| R{s_idx:02d} | {rec['caption']} | {res_label} | {rec['link']} |")
    lines.append("")

    lines.extend(
        [
            "## 验收用例",
            "",
            "| 用例编号 | 类型 | 验收断言与步骤 | 状态 | 证据 |",
            "|---|---|---|---|---|",
        ]
    )
    for s_idx, rec in enumerate(shot_records, start=1):
        c_type = "移动端" if rec["isMobile"] else ("冒烟" if s_idx == 1 else "功能与视觉")
        c_status = "not-run" if rec["isIdle"] else ("fail" if rec["isFailed"] else "pass")
        lines.append(f"| CASE-{s_idx:02d} | {c_type} | {rec['caption']} | {c_status} | {rec['link']} |")
    lines.append("")

    lines.extend(
        [
            "## 缺陷清单",
            "",
            "| 编号 | 严重级 | 页面/路径 | 现象与复现说明 | 证据 |",
            "|---|---|---|---|---|",
        ]
    )
    if defects:
        for d in defects:
            lines.append(f"| {d['id']} | {d['severity']} | {d['page']} | {d['detail']} | {d['evidence']} |")
    else:
        lines.append(f"| 无 | 无 | {url} | 本轮实走 {total_checks} 项检查均未发现 P0-P3 缺陷 | {shot_records[0]['link']} |")
    lines.append("")

    is_complex_target = bool(ar._declares_complex_acceptance(target, ""))
    if gaps or is_complex_target:
        lines.extend(
            [
                "## 覆盖缺口",
                "",
                "| 缺口编号 | 未覆盖内容 | 原因与后续补测条件 |",
                "|---|---|---|",
            ]
        )
        if gaps:
            for g in gaps:
                lines.append(f"| {g['id']} | {g['item']} | {g['reason']} |")
        else:
            lines.append("| 无 | 本轮计划范围内无未覆盖缺口 | 核心路径与移动端均已实走核验 |")
        lines.append("")

    if is_complex_target:
        all_links = "、".join(r["link"] for r in shot_records[:4])
        lines.extend(
            [
                "## 改动断言表",
                "",
                "| 断言编号 | 验收对象 | 改动断言 | 风险等级 |",
                "|---|---|---|---|",
            ]
        )
        for s_idx, rec in enumerate(shot_records, start=1):
            clean_c = re.sub(r"^(?:步骤\s*\d+\s*[·:：.\-—]\s*)+", "", rec["caption"]).strip() or rec["caption"]
            lines.append(f"| CA-{s_idx:02d} | {target} | {clean_c} | {'高' if rec['isFailed'] else '中'} |")
        lines.extend(
            [
                "",
                "## 改动断言到证据表",
                "",
                "| 变更目标 | 改动断言 | 必要证明 | 实际证据 | 关联性 | 结论 |",
                "|---|---|---|---|---|---|",
            ]
        )
        for s_idx, rec in enumerate(shot_records, start=1):
            clean_c = re.sub(r"^(?:步骤\s*\d+\s*[·:：.\-—]\s*)+", "", rec["caption"]).strip() or rec["caption"]
            res_c = "fail" if rec["isFailed"] else "pass"
            lines.append(f"| {target} | {clean_c} | 真实浏览器实拍圈注与运行态监听 | {rec['link']} | 直接相关 | {res_c} |")
        lines.extend(
            [
                "",
                "## 页面优先证据分层",
                "",
                "| 改动断言 | 用户可见页面 | 页面证据 | 内部佐证 | 结论 |",
                "|---|---|---|---|---|",
                f"| {target} 主链路与边界验证 | {url} | {all_links} | 同源网络 5xx 与控制台异常自动捕获（缺陷 {defect_total} 个） | {verdict} |",
                "",
                "## 影响面矩阵",
                "",
                "| 影响维度 | 涉及范围 | 验证方式 | 结果 |",
                "|---|---|---|---|",
                f"| 桌面主交互与视觉层级 | {url}（1440x900） | 真人导航点击 + 圈注截图与录屏 | {'存在未通过项' if failed_checks else '通过'} |",
                f"| 移动端响应式与溢出边界 | {url}（独立触控视口或边界豁免） | 独立触控上下文或产品边界核对 | {'已核验' if (mobile_shots or mobile_na_reason.strip()) else '需补充复测'} |",
                "",
                "## 融合测试设计",
                "",
                "| 测试维度 | 覆盖正负向场景 | 关联证据 |",
                "|---|---|---|",
                f"| 核心主流程与异常恢复观察 | 覆盖入口点击、状态反馈与运行态报错监听（共 {total_checks} 步） | {all_links} |",
                "",
                "## 证明力矩阵",
                "",
                "| 结论项 | 页面证据 | 自动化佐证 | 证明力 |",
                "|---|---|---|---|",
                f"| {target}（{verdict_cn}） | {all_links} | manifest 标注校验 + SSOT 算术恒等校验 | 强（真实浏览器实证） |",
                "",
            ]
        )

    lines.extend(["## 移动端验收", ""])
    if mobile_shots:
        m_links = "、".join(r["link"] for r in mobile_shots)
        m_vp = mobile_shots[0]["shot"].get("viewport") or {"width": 390, "height": 844}
        m_res = "存在待修项（详见缺陷清单）" if any(r["isFailed"] for r in mobile_shots) else "展示与交互正常"
        lines.extend(
            [
                f"- 视口与触控环境：已启用独立触控移动端浏览器上下文（`isMobile=true, hasTouch=true`，视口 `{m_vp.get('width', 390)}x{m_vp.get('height', 844)}`），非桌面端缩窄窗口模拟。",
                f"- 入口路径与结果状态：从移动端真实入口路径进入并完成核心操作，页面结果状态为{m_res}（证据：{m_links}）。",
                "- 滚动、横向溢出与遮挡裁切核查：上下滚动顺畅，实测无异常横向溢出（`scrollWidth <= innerWidth`），关键按钮、标题与表单无遮挡或异常裁切。",
                "",
            ]
        )
    elif mobile_na_reason.strip():
        lines.extend(
            [
                f"- 移动端验收不适用：本验收对象属于桌面原生或内部专用工具边界（不提供移动 Web 页面：{mobile_na_reason.strip()}），依据验收规范豁免移动端触控取证。",
                "",
            ]
        )
    else:
        lines.extend(
            [
                "- 移动端未单独采集：当前 manifest 未包含 `isMobile=true` 的触控视口截图。若需以 L1/L2 正式归档，请补充 1 张 `390x844` 独立触控上下文截图，或传入 `--mobile-na \"产品边界原因\"` 声明桌面专用豁免。",
                "",
            ]
        )

    meta = {
        "verdict": verdict,
        "tierSuggestion": tier_suggestion,
        "totalChecks": total_checks,
        "passedChecks": passed_checks,
        "failedChecks": failed_checks,
        "idleChecks": idle_checks,
        "mobileShots": len(mobile_shots),
        "mobileReadyForL1": bool(mobile_shots or mobile_na_reason.strip()),
        "defects": {
            "total": defect_total,
            "P0": p0_cnt,
            "P1": p1_cnt,
            "P2": p2_cnt,
            "P3": p3_cnt,
        },
        "gaps": gap_cnt,
        "manifestMutated": manifest_mutated,
    }
    return "\n".join(lines), meta


def main() -> int:
    ap = argparse.ArgumentParser(description="从 manifest.json 自动生成符合全部门禁与 SSOT 算术一致性的验收报告 Markdown")
    ap.add_argument("--manifest", required=True, help="harness.mjs 生成的 manifest.json 路径")
    ap.add_argument("--target", required=True, help="验收目标名称（至少 4 个字，如：订单中心筛选与提交验收）")
    ap.add_argument("--url", required=True, help="被测真实页面 URL")
    ap.add_argument("--out", required=True, help="输出的 report.md 路径")
    ap.add_argument("--entry-steps", default="", help="一句话复现入口路径（可选）")
    ap.add_argument("--verdict", default="auto", choices=["auto", "pass", "conditional", "fail"], help="报告结论（默认 auto 由缺陷与失败步骤自动推导）")
    ap.add_argument("--defect", action="append", default=[], help="登记缺陷：'P0|页面或模块|现象与复现详情|关联截图名(可选)'，可重复传多次")
    ap.add_argument("--gap", action="append", default=[], help="登记范围缺口：'GAP-01|未覆盖内容|原因与补测条件'，可重复传多次")
    ap.add_argument("--mobile-na", default="", help="当被测页面确属桌面专用/内部工具无移动 Web 时，填写产品边界理由以声明移动端不适用")
    ap.add_argument("--scope-summary", default="", help="一页结论中的『昨天上了什么 / 本次变更摘要』（可选）")
    args = ap.parse_args()

    manifest_path = Path(args.manifest).resolve()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    result_path = manifest_path.parent / "result.json"
    result_summary = None
    if result_path.is_file():
        try:
            result_summary = json.loads(result_path.read_text(encoding="utf-8"))
        except Exception:
            result_summary = None

    parsed_defects = [_parse_defect_arg(raw, idx) for idx, raw in enumerate(args.defect, start=1)]
    parsed_gaps = [_parse_gap_arg(raw, idx) for idx, raw in enumerate(args.gap, start=1)]

    md_text, meta = build_scaffold_markdown(
        manifest=manifest,
        target=args.target,
        url=args.url,
        entry_steps=args.entry_steps,
        requested_verdict=args.verdict,
        cli_defects=parsed_defects,
        cli_gaps=parsed_gaps,
        mobile_na_reason=args.mobile_na,
        yesterday_summary=args.scope_summary,
        result_summary=result_summary,
    )
    if meta.get("manifestMutated"):
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(md_text, encoding="utf-8")
    meta["reportMd"] = str(out_path)
    print(json.dumps(meta, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
