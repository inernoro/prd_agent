#!/usr/bin/env python3
"""标准驱动的视觉验收报告质量诊断与门禁引擎（VR-01 至 VR-12）。

规范正本：doc/rule.acceptance.report-quality.md
设计依据：doc/design.acceptance.unified-visual-ledger.md

双重用途：
1. 归档前硬门禁：被 archive_report.py 调用，编译完成交互 HTML 后立即按 VR-01..VR-12 自检，
   阻断级（error）问题阻止入库，告警级（warn）问题打印清晰治理提示。
2. 存量/线上体检：可独立对单份 HTML 或 CDS 验收中心近 N 天线上报告做只读批量巡检，
   用同一套实现无关的规则客观衡量报告是否偏离六大原则（P1..P6）。
"""

from __future__ import annotations

import argparse
from collections import Counter
import concurrent.futures
import html as html_lib
import json
import os
from pathlib import Path
import re
import sys
from typing import Any


STANDARD_DOC_REF = "doc/rule.acceptance.report-quality.md"

QUALITY_RULES: list[dict[str, str]] = [
    {
        "ruleId": "VR-01",
        "principle": "P1",
        "severity": "error",
        "name": "重点归因不得落空",
        "summary": "conditional/fail 报告不得渲染空重点卡，必须给出具体缺陷、失败检查项或覆盖缺口。",
    },
    {
        "ruleId": "VR-02",
        "principle": "P1",
        "severity": "error",
        "name": "首屏导语不得复读占位套话",
        "summary": "首屏导语不得出现程序兜底占位句或纯数字官腔复读。",
    },
    {
        "ruleId": "VR-03",
        "principle": "P2",
        "severity": "error",
        "name": "分支与元信息不得误抓标题词",
        "summary": "账本展示的分支名必须与 acceptance-meta 真实分支一致，禁止误抓标题修饰词。",
    },
    {
        "ruleId": "VR-04",
        "principle": "P2",
        "severity": "warn",
        "name": "移动端业务流程不得一刀切归为对照图",
        "summary": "移动端连续交互步骤应归入流程，不得仅因触控视口全数塞进对照图。",
    },
    {
        "ruleId": "VR-05",
        "principle": "P2/P5",
        "severity": "error",
        "name": "视频必配跳点且双端跳点不得重名",
        "summary": "内嵌视频零跳点阻断入库；跨桌面与移动端录制时章节按钮须区分端别避免重名。",
    },
    {
        "ruleId": "VR-06",
        "principle": "P3",
        "severity": "warn",
        "name": "单份报告证据体量与时长受控",
        "summary": "单份报告截图超 40 张或视频超 3 分钟时提示按主题拆轮，守住两分钟快看预算。",
    },
    {
        "ruleId": "VR-07",
        "principle": "P4",
        "severity": "error",
        "name": "正文禁止重复一级标题、八股科普条与表情符号",
        "summary": "正文区仅允许单个一级标题，不得自动注入重复基础知识科普条，全程禁止 Emoji。",
    },
    {
        "ruleId": "VR-08",
        "principle": "P4",
        "severity": "error",
        "name": "唯一算术真源与结论状态守恒",
        "summary": "检查总数、缺陷分项与总结论严格守恒，fail 结论必须对应真实失败项或阻断缺陷。",
    },
    {
        "ruleId": "VR-09",
        "principle": "P5",
        "severity": "warn",
        "name": "双端名实相符、去机械图题与场景提示",
        "summary": "缩略图不得拼接免圈注机械尾巴；声称双端须含双端截图；跨端跨页应带场景切换提示。",
    },
    {
        "ruleId": "VR-10",
        "principle": "P6",
        "severity": "warn",
        "name": "设计稿件闭环绑定核对",
        "summary": "报告明确关联 DSN-* 设计稿编号时，核对是否携带结构化验收任务绑定标识。",
    },
    {
        "ruleId": "VR-11",
        "principle": "P3/P5",
        "severity": "error",
        "name": "单轨满幅播放与放大态零遮挡",
        "summary": "内嵌视频配合自定义进度条时禁止叠挂原生 controls 或桌面负向裁切黑带，放大态不得隐藏分段进度条。",
    },
    {
        "ruleId": "VR-12",
        "principle": "P3/P5",
        "severity": "warn",
        "name": "禁止超长静态开场卡",
        "summary": "实走视频开头存在超过 3 秒的纯静态文字卡时发出治理告警，引导直开播或收敛开场卡。",
    },
]

RULE_BY_ID = {r["ruleId"]: r for r in QUALITY_RULES}

_EMOJI_RE = re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF]")
_ROBOTIC_CAPTION_TAIL_RE = re.compile(r"看整体布局[，,]\s*无单点[。.]?")
_FLOW_ACTION_RE = re.compile(
    r"点击|点开|展开|收起|收回|输入|提问|提交|保存|暂停|继续|恢复|断网|重连|"
    r"切换|撤回|改字|修改|播放|回放|下载|返回|登录|搜索|检索|追问|重试|草稿|"
    r"(?:^|[^a-z])(?:open|close|back|draft|offline|online|submit|click|retry|flow|step)(?:[^a-z]|$)",
    re.I,
)
_PURE_LAYOUT_RE = re.compile(
    r"对照|版式|布局|双主题|浅色主题|深色主题|视觉回归|像素|对齐|溢|截断|遮挡|间距|配色|样式",
    re.I,
)
_TAUTOLOGY_LEAD_PATTERNS = (
    "报告总判定为不通过（存在阻断放行条件）",
    "报告 Verdict 为原则性通过，但未抽取到结构化重点项",
    "请查看正文风险与缺口清单",
)
_OFFICIALESE_LEAD_RE = re.compile(
    r"^实走结论[：:].*(?:本轮共\s*\d+\s*项|阻断与严重缺陷\s*\d+|全部通过\s*[（(]\d+/\d+[）)])"
)
_FAULT_SPEED_EXEMPT_RE = re.compile(
    r"(?:故障|失败|卡顿|超时|重试|中断|断网|异常)[^。；;\n]{0,20}原速|原速[^。；;\n]{0,20}(?:保留|故障|失败|卡顿|超时|中断|断网|重试)"
)
_SKILL_VERSION_CACHE: str | None = None


def get_current_skill_version(skill_md_path: Path | str | None = None) -> str:
    """单一事实源：从同级 SKILL.md frontmatter 读取当前视觉验收技能版本（X.Y.Z）。"""
    global _SKILL_VERSION_CACHE
    if skill_md_path is None and _SKILL_VERSION_CACHE is not None:
        return _SKILL_VERSION_CACHE
    path = Path(skill_md_path) if skill_md_path is not None else (Path(__file__).resolve().parent.parent / "SKILL.md")
    version = ""
    try:
        text = path.read_text(encoding="utf-8")
        fm = re.match(r"^---\r?\n(.*?)\r?\n---", text, re.S)
        if fm:
            vm = re.search(r'(?m)^\s*version:\s*["\']?(\d+\.\d+\.\d+)["\']?\s*$', fm.group(1))
            if vm:
                version = vm.group(1)
    except OSError:
        pass
    if skill_md_path is None:
        _SKILL_VERSION_CACHE = version
    return version


def _parse_semver(version: str) -> tuple[int, int, int] | None:
    m = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", (version or "").strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _extract_meta_content(slim: str, meta_name: str) -> str:
    for m in re.finditer(r"<meta\b([^>]+)/?>", slim or "", re.I):
        attrs = m.group(1)
        nm = re.search(r'\bname\s*=\s*["\']([^"\']+)["\']', attrs, re.I)
        if nm and nm.group(1).strip().lower() == meta_name.lower():
            cm = re.search(r'\bcontent\s*=\s*["\']([^"\']*)["\']', attrs, re.I)
            if cm:
                return html_lib.unescape(cm.group(1)).strip()
    return ""


def _extract_provenance(
    slim: str,
    meta: dict[str, str],
    ssot: dict[str, Any],
    current_skill_version: str | None = None,
) -> dict[str, str]:
    """解析报告出厂指纹（技能版本、质量门禁模式与对照队列 cohort）。"""
    gen = ssot.get("generator") if isinstance(ssot.get("generator"), dict) else {}
    skill_version = _extract_meta_content(slim, "acceptance-skill-version")
    if not skill_version:
        hm = re.search(r'<html\b[^>]*\bdata-skill-version\s*=\s*["\']([^"\']+)["\']', slim or "", re.I)
        if hm:
            skill_version = html_lib.unescape(hm.group(1)).strip()
    if not skill_version and gen.get("skillVersion"):
        skill_version = str(gen.get("skillVersion") or "").strip()
    if not skill_version and meta.get("skill_version"):
        skill_version = str(meta.get("skill_version") or "").strip()

    gate_raw = _extract_meta_content(slim, "acceptance-quality-gate")
    if not gate_raw:
        gm = re.search(r'<html\b[^>]*\bdata-quality-gate\s*=\s*["\']([^"\']+)["\']', slim or "", re.I)
        if gm:
            gate_raw = html_lib.unescape(gm.group(1)).strip()
    if not gate_raw and meta.get("quality_gate"):
        gate_raw = str(meta.get("quality_gate") or "").strip()

    quality_gate = ""
    gate_mode = ""
    if gate_raw:
        if ":" in gate_raw:
            quality_gate, gate_mode = [p.strip() for p in gate_raw.split(":", 1)]
        else:
            quality_gate = gate_raw
    if not quality_gate and gen.get("qualityGate"):
        quality_gate = str(gen.get("qualityGate") or "").strip()
    if not gate_mode and gen.get("gateMode"):
        gate_mode = str(gen.get("gateMode") or "").strip()

    expected_ver = (current_skill_version if current_skill_version is not None else get_current_skill_version()).strip()
    parsed_ver = _parse_semver(skill_version)
    parsed_expected = _parse_semver(expected_ver)

    if not skill_version:
        cohort = "legacy"
    elif parsed_ver is None:
        cohort = "unknown"
    elif gate_mode == "force-bypassed":
        cohort = "force-bypassed"
    elif gate_mode == "diagnostic-failed":
        cohort = "diagnostic-failed"
    elif gate_mode == "not-applicable":
        cohort = "not-applicable"
    elif gate_mode != "enforced":
        cohort = "unknown"
    elif parsed_expected is not None and parsed_ver >= parsed_expected:
        cohort = "current-enforced"
    elif parsed_expected is None:
        cohort = "current-enforced"
    else:
        cohort = "outdated-enforced"

    return {
        "skillVersion": skill_version,
        "qualityGate": quality_gate,
        "gateMode": gate_mode,
        "cohort": cohort,
        "currentSkillVersion": expected_ver,
    }


def _strip_tags(fragment: str) -> str:
    return re.sub(r"\s+", " ", html_lib.unescape(re.sub(r"<[^>]+>", " ", fragment or ""))).strip()


def _strip_data_uris(html_text: str) -> tuple[str, int]:
    """剥离内联 base64 媒体数据避免大文件正则卡顿，同时估算内嵌视频体积（KB）。"""
    video_kb = 0
    vm = re.search(r'<video[^>]*data-acceptance-video[^>]*src="([^"]+)"', html_text or "")
    if vm and vm.group(1).startswith("data:"):
        video_kb = int(len(vm.group(1)) * 3 / 4 / 1024)
    slim = re.sub(r'data:(?:video|image)/[^"\')\s]+', "DATA_URI_OMITTED", html_text or "")
    return slim, video_kb


def _parse_acceptance_meta(slim: str) -> dict[str, str]:
    meta: dict[str, str] = {}
    m = re.search(r"<!--\s*acceptance-meta(.*?)-->", slim, re.S)
    if not m:
        return meta
    for line in m.group(1).splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            meta[k.strip()] = v.strip()
    return meta


def _estimate_video_duration_sec(slim: str) -> float:
    """从字幕轨、章节跳点与视频说明中取最大估算视频时长（秒）。"""
    max_sec = 0.0
    sub_m = re.search(r"var\s+subtitleCues\s*=\s*(\[.*?\]);", slim, re.S)
    if sub_m:
        try:
            cues = json.loads(sub_m.group(1).replace("<\\/", "</"))
            for c in cues:
                max_sec = max(max_sec, float(c.get("endSec") or 0.0))
        except Exception:
            pass
    for m in re.finditer(r'data-vw-seek="([0-9]+(?:\.[0-9]+)?)"', slim):
        try:
            max_sec = max(max_sec, float(m.group(1)))
        except Exception:
            pass
    vnote_m = re.search(r'class="vw-vnote"[^>]*>([^<]+)<', slim)
    if vnote_m:
        note = html_lib.unescape(vnote_m.group(1))
        for dm in re.finditer(r"共\s*(\d{1,2}):(\d{2})(?:\.(\d+))?", note):
            mins = int(dm.group(1))
            secs = int(dm.group(2))
            frac = float("0." + dm.group(3)) if dm.group(3) else 0.0
            max_sec = max(max_sec, mins * 60 + secs + frac)
    return round(max_sec, 2)


def _detect_viewport_kind(label: str, caption: str, shot_name: str = "") -> str:
    text = f"{shot_name} {label} {caption}"
    if re.search(r"\d+M\b", label) or re.search(r"手机|触控端|移动端|窄屏|竖屏|mobile|phone", text, re.I):
        return "mobile"
    if re.search(r"桌面|电脑|宽屏|desktop|pc\b", text, re.I):
        return "desktop"
    return "desktop"


def audit_report_html(
    html_content: str,
    *,
    verdict: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """按 VR-01 至 VR-10 对单份交互验收 HTML 进行客观质量审计。"""
    metadata = dict(metadata or {})
    slim, video_kb = _strip_data_uris(html_content or "")
    meta = _parse_acceptance_meta(slim)

    title_m = re.search(r"<title>(.*?)</title>", slim, re.S | re.I)
    title = _strip_tags(title_m.group(1)) if title_m else str(metadata.get("title") or "")
    resolved_verdict = (verdict or meta.get("verdict") or str(metadata.get("verdict") or "")).strip().lower()
    if not resolved_verdict:
        badge_m = re.search(r'class="badge\s+(pass|conditional|fail)"', slim)
        if badge_m:
            resolved_verdict = badge_m.group(1)

    leads = [_strip_tags(m) for m in re.findall(r'<p class="lead"(?:\s[^>]*)?>(.*?)</p>', slim, re.S)]
    lead_text = " ".join(x for x in leads if x).strip()

    body_m = re.search(r'<article id="reportBody">(.*?)</article>', slim, re.S)
    body_html = body_m.group(1) if body_m else ""
    body_h1_count = len(re.findall(r"<h1[\s>]", body_html))
    body_h2_titles = [_strip_tags(t) for t in re.findall(r"<h2[^>]*>(.*?)</h2>", body_html, re.S)]
    method_note_count = len(re.findall(r'class="method-note"', body_html))
    boilerplate_kb_notes = len(re.findall(r'class="method-note"[^>]*>.*?基础知识[：:]', body_html, re.S))

    has_video = "<video" in slim and "data-acceptance-video" in slim
    has_video_first = 'class="viewer has-video"' in slim
    has_ledger = 'id="design-acceptance-ledger"' in slim
    has_fallback_tip = "data-video-fallback" in slim

    chapter_labels = [
        _strip_tags(m)
        for m in re.findall(r'<button[^>]*class="vw-chapter[^"]*"[^>]*>.*?<span>(.*?)</span></button>', slim, re.S)
    ]
    chapter_count = len(re.findall(r'class="vw-chapter', slim))
    video_duration_sec = _estimate_video_duration_sec(slim) if has_video else 0.0
    vnote_m = re.search(r'class="vw-vnote"[^>]*>([^<]+)<', slim)
    vnote_text = html_lib.unescape(vnote_m.group(1)).strip() if vnote_m else ""

    scene_switches: list[dict[str, Any]] = []
    sc_m = re.search(r"var\s+sceneSwitches\s*=\s*(\[.*?\]);", slim, re.S)
    if sc_m:
        try:
            scene_switches = json.loads(sc_m.group(1).replace("<\\/", "</"))
        except Exception:
            scene_switches = []

    # Evidence rail shots
    nav_m = re.search(
        r'<div class="evidence-nav">(.*?)</div>\s*</div>\s*<div id="side-panel-contents"',
        slim,
        re.S,
    )
    nav_html = nav_m.group(1) if nav_m else ""
    shot_entries: list[dict[str, str]] = []
    for am in re.finditer(r"<a\b([^>]*)>(.*?)</a>", nav_html, re.S):
        attrs, inner = am.group(1), am.group(2)
        name_m = re.search(r'data-shot-name="([^"]*)"', attrs)
        lbl_m = re.search(r'<div class="nav-copy"><span>(.*?)</span>', inner, re.S)
        cap_m = re.search(r"<small>(.*?)</small>", inner, re.S)
        shot_name = html_lib.unescape(name_m.group(1)) if name_m else ""
        label = _strip_tags(lbl_m.group(1)) if lbl_m else ""
        cap = _strip_tags(cap_m.group(1)) if cap_m else ""
        shot_entries.append({
            "name": shot_name,
            "label": label,
            "caption": cap,
            "viewport": _detect_viewport_kind(label, cap, shot_name),
        })
    shot_count = len(shot_entries)
    mobile_shot_count = sum(1 for s in shot_entries if s["viewport"] == "mobile")
    desktop_shot_count = shot_count - mobile_shot_count
    robotic_tail_shots = [s for s in shot_entries if _ROBOTIC_CAPTION_TAIL_RE.search(s["caption"])]

    # SSOT JSON inside ledger
    ssot_summary: dict[str, Any] = {}
    ssot_m = re.search(r'<script[^>]*id="report-ssot-summary"[^>]*>(.*?)</script>', slim, re.S)
    if ssot_m:
        try:
            ssot_summary = json.loads(ssot_m.group(1))
        except Exception:
            ssot_summary = {}

    # Ledger rows and ways
    way_counts: dict[str, tuple[int, int]] = {}
    for wm in re.finditer(
        r'href="#dc-way-card-([a-z]+)"[^>]*>.*?<em[^>]*>(\d+)/(\d+)</em>',
        slim,
        re.S,
    ):
        way_counts[wm.group(1)] = (int(wm.group(2)), int(wm.group(3)))

    # 仅扫描「按方式」默认视图（data-dc-group-mode="way"），避免同一条检查项在按画面/按目标视图重复计次
    way_sections = re.findall(
        r'<section\s+class="dc-group"[^>]*data-dc-group-mode="way"[^>]*>.*?</section>',
        slim,
        re.S,
    )
    row_scope = "\n".join(way_sections) if way_sections else slim
    ledger_rows: list[dict[str, str]] = []
    for rm in re.finditer(
        r'<(?:li|div)\s+class="dc-row"([^>]*)>(.*?)(?=<(?:li|div)\s+class="dc-row"|</ul|</section>)',
        row_scope,
        re.S,
    ):
        attrs, chunk = rm.group(1), rm.group(2)
        way_m = re.search(r'data-way="([^"]+)"', attrs)
        state_m = re.search(r'data-state="([^"]+)"', attrs)
        screen_m = re.search(r'data-screen="([^"]*)"', attrs)
        way_id = way_m.group(1) if way_m else ""
        state = state_m.group(1) if state_m else ""
        screen = html_lib.unescape(screen_m.group(1)) if screen_m else ""
        t_m = re.search(r'<span class="dc-what">\s*<strong>(.*?)</strong>', chunk, re.S)
        slot_m = re.search(r'class="dc-slot"[^>]*>(.*?)</span>', chunk, re.S)
        row_title = _strip_tags(t_m.group(1)) if t_m else ""
        slot = _strip_tags(slot_m.group(1)) if slot_m else ""
        is_phone = (
            "手机" in slot
            or "移动" in screen
            or 'data-viewport="phone"' in chunk
            or any(k in row_title for k in ("窄屏", "手机", "触控"))
        )
        ledger_rows.append({
            "way": way_id,
            "state": state,
            "title": row_title,
            "slot": slot,
            "viewport": "mobile" if is_phone else "desktop",
        })

    findings: list[dict[str, str]] = []

    def add_finding(rule_id: str, detail: str, suggestion: str, severity_override: str | None = None) -> None:
        spec = RULE_BY_ID[rule_id]
        findings.append({
            "ruleId": rule_id,
            "principle": spec["principle"],
            "severity": severity_override or spec["severity"],
            "name": spec["name"],
            "detail": detail,
            "suggestion": suggestion,
            "sourceRef": STANDARD_DOC_REF,
        })

    # ── VR-01 (P1, error): 重点归因不得落空 ──────────────────────────────────
    has_empty_focus_card = "未抽取到结构化重点项" in slim
    has_problem_card = bool(re.search(r'<div class="problem-card\b', slim))
    has_business_failure = 'class="business-failure-card"' in slim or 'class="executive-item"' in slim
    defects_obj = ssot_summary.get("defects") if isinstance(ssot_summary.get("defects"), dict) else {}
    ssot_defects_total = int(defects_obj.get("total") or 0)
    ssot_gaps = int(ssot_summary.get("scopeGaps") or 0)
    ssot_failed = int(ssot_summary.get("failedChecks") or 0)
    if resolved_verdict in {"conditional", "fail"}:
        if has_empty_focus_card:
            add_finding(
                "VR-01",
                f"报告 verdict={resolved_verdict}，但重点区渲染了空兜底卡「未抽取到结构化重点项」，读者无法第一时间知道卡在何处。",
                "在《缺陷清单》标明 P0-P3 严重级列，或在《覆盖缺口》使用结构化条目/明确缺口句，确保至少产出 1 条可定位重点项。",
            )
        elif not has_problem_card and not has_business_failure and ssot_defects_total == 0 and ssot_gaps == 0 and ssot_failed == 0:
            add_finding(
                "VR-01",
                f"报告 verdict={resolved_verdict}，但重点卡、缺陷数、失败检查项与覆盖缺口全部为 0，缺少可追溯的降级或失败归因。",
                "补充具体缺陷级别、失败检查项或覆盖缺口条目后再归档。",
            )

    # ── VR-02 (P1, error): 首屏导语不得复读占位套话 ──────────────────────────
    for bad_phrase in _TAUTOLOGY_LEAD_PATTERNS:
        if bad_phrase in lead_text:
            add_finding(
                "VR-02",
                f"首屏导语包含程序占位套话「{bad_phrase}」，未向人说明真实卡点。",
                "在正文《给你的一页结论》或缺陷清单中写明真实失败现象与影响，禁止把兜底占位标题输出到首屏导语。",
            )
            break
    else:
        if _OFFICIALESE_LEAD_RE.search(lead_text):
            add_finding(
                "VR-02",
                f"首屏导语复读了下方指标胶囊已有的统计数字：{lead_text[:90]}",
                "导语只留一句大白话回答「能不能用、卡在哪、下一步怎么定」，数字交给指标胶囊承担。",
            )

    # ── VR-03 (P2, error): 分支与元信息不得误抓标题词 ────────────────────────
    meta_branch = (meta.get("branch") or str(metadata.get("branch") or "")).strip()
    round_m = re.search(r'<small class="dc-round">(.*?)</small>', slim, re.S)
    displayed_branch = ""
    if round_m:
        round_txt = _strip_tags(round_m.group(1))
        bm = re.search(r"分支\s+([^\s·]+)", round_txt)
        if bm:
            displayed_branch = bm.group(1).strip()
    if displayed_branch:
        if meta_branch and displayed_branch != meta_branch:
            add_finding(
                "VR-03",
                f"账本展示分支「{displayed_branch}」与 acceptance-meta 真实分支「{meta_branch}」不一致（常见原因：正则误抓标题中的修饰词）。",
                "从 acceptance-meta 的 branch 字段读取真实分支名，严禁从标题或散文正则猜分支。",
            )
        elif not meta_branch and (
            re.fullmatch(r"V\d+(?:\.\d+)?", displayed_branch, re.I)
            or re.match(r"^(?:commit|verdict|tier|date|target_ref|preview_url|report_id)\s*:", displayed_branch, re.I)
        ):
            add_finding(
                "VR-03",
                f"账本展示的分支名「{displayed_branch}」为版本号或跨行误抓的元数据键，而非真实 Git 分支名。",
                "通过 --branch 传入真实 Git 分支名并在解析 acceptance-meta 时限定行内空白防止跨行。",
            )

    # ── VR-04 (P2, warn): 移动端业务流程不得一刀切归为对照图 ──────────────────
    if ledger_rows:
        mobile_rows = [r for r in ledger_rows if r["viewport"] == "mobile"]
        desktop_rows = [r for r in ledger_rows if r["viewport"] == "desktop"]
        mobile_compare_flowlike = [
            r for r in mobile_rows
            if r["way"] == "compare" and _FLOW_ACTION_RE.search(r["title"]) and not _PURE_LAYOUT_RE.search(r["title"])
        ]
        mobile_flow_rows = [r for r in mobile_rows if r["way"] == "flow"]
        desktop_flow_rows = [r for r in desktop_rows if r["way"] == "flow"]
        if len(mobile_compare_flowlike) >= 4 and len(mobile_flow_rows) == 0:
            add_finding(
                "VR-04",
                f"移动端 {len(mobile_compare_flowlike)}/{len(mobile_rows)} 条连续交互步骤全部被归入「对照图」，「流程」内移动端为 0 项"
                + (f"（同报告桌面端有 {len(desktop_flow_rows)} 项在「流程」）" if desktop_flow_rows else "")
                + "。",
                "按步骤动作语义归类：连续交互操作归「流程」，仅纯版式/主题/响应式对照项归「对照图」。",
            )

    # ── VR-05 (P2/P5, error/warn): 视频必配跳点且双端跳点不得重名 ─────────────
    if has_video:
        if chapter_count == 0 and has_video_first:
            add_finding(
                "VR-05",
                f"报告附带首屏实走视频（约 {video_kb} KB），但章节跳点数量为 0，审阅人无法直达关键步骤或失败时刻。",
                "通过 walkthrough/chapters 元数据或步骤清单为视频生成至少 1 个有效章节跳点。",
                severity_override="error",
            )
        elif len(chapter_labels) >= 4:
            label_counts = Counter(chapter_labels)
            dups = [lbl for lbl, cnt in label_counts.items() if cnt >= 2]
            if dups:
                add_finding(
                    "VR-05",
                    f"视频章节跳点存在 {len(dups)} 组重名按钮（如「{dups[0]}」出现 {label_counts[dups[0]]} 次），双端或多轮切换时难以分辨。",
                    "为跨桌面与移动端的章节跳点自动补齐「桌面 · / 手机 ·」端别前缀或场景区分词。",
                    severity_override="warn",
                )

    # ── VR-06 (P3, warn): 单份报告证据体量与时长受控 ─────────────────────────
    if shot_count > 80:
        add_finding(
            "VR-06",
            f"单份报告塞入 {shot_count} 张截图（远超 40 张建议上限与 80 张膨胀线），审阅人难以在两分钟内定位重点。",
            "按功能场景或轮次拆分为多份聚焦报告，每份控制在 8~30 张关键证据图以内。",
        )
    elif shot_count > 40:
        add_finding(
            "VR-06",
            f"单份报告包含 {shot_count} 张截图，超出 40 张建议上限，建议收敛重复中间帧或按场景拆轮。",
            "仅保留有独立证明价值的起止与异常关键帧，常规单份报告建议 <= 30 张。",
        )
    if has_video and video_duration_sec > 180.0 and not _FAULT_SPEED_EXEMPT_RE.search(vnote_text):
        mins = int(video_duration_sec // 60)
        secs = int(round(video_duration_sec % 60))
        add_finding(
            "VR-06",
            f"实走视频时长约 {mins} 分 {secs:02d} 秒（>{180} 秒两分钟快看预算），且未在视频说明中声明因保留故障原速而豁免。",
            "压缩无意义空白等待并缩短静态片头片尾，或将多场景大合集拆分为 1~2 分钟聚焦短片。",
        )

    # ── VR-07 (P4, error): 正文禁止重复一级标题、八股科普条与 Emoji ──────────
    if body_h1_count >= 2:
        add_finding(
            "VR-07",
            f"正文 #reportBody 内出现 {body_h1_count} 个 <h1> 标题（归档前置标题与 report.md 开头标题重复）。",
            "在 assemble 组装正文时剥离正文顶部重复的 # 一级标题，保证全文仅保留单个 <h1>。",
        )
    if boilerplate_kb_notes > 0:
        add_finding(
            "VR-07",
            f"正文被自动注入 {boilerplate_kb_notes} 处「基础知识：MAP 企业级自动化验收规范……」重复科普条，违反 SSOT 规则第 7 节。",
            "移除模板中自动注入的重复 method-note 科普块；若需引用规范，在正文用自己的话写明本轮如何应用后再附链接。",
        )
    emoji_surface = " ".join([title, lead_text, *body_h2_titles])
    if _EMOJI_RE.search(emoji_surface):
        add_finding(
            "VR-07",
            "报告标题、导语或章节标题中包含 Emoji，违反全局禁止 Emoji 规范。",
            "改用纯中文文字或 SVG 图标表达状态，移除全部 Emoji。",
        )

    # ── VR-08 (P4, error): 唯一算术真源与结论状态守恒 ────────────────────────
    if ssot_summary:
        tot = int(ssot_summary.get("totalChecks") or 0)
        p_c = int(ssot_summary.get("passedChecks") or 0)
        f_c = int(ssot_summary.get("failedChecks") or 0)
        i_c = int(ssot_summary.get("idleChecks") or 0)
        if tot != p_c + f_c + i_c:
            add_finding(
                "VR-08",
                f"SSOT 检查项总数不守恒：totalChecks({tot}) != pass({p_c}) + fail({f_c}) + idle({i_c})。",
                "检查 compute_report_ssot 计数派生逻辑，确保单一真源守恒。",
            )
        d_tot = int(defects_obj.get("total") or 0)
        d_sum = int(defects_obj.get("P0") or 0) + int(defects_obj.get("P1") or 0) + int(defects_obj.get("P2") or 0)
        if d_tot != d_sum:
            add_finding(
                "VR-08",
                f"SSOT 缺陷总数不守恒：total({d_tot}) != P0+P1+P2({d_sum})。",
                "确保缺陷分级统计全部由同一 problem_items 真源汇总。",
            )
        only_guard_fail = (
            resolved_verdict == "fail"
            and d_tot == 0
            and "verdict-blocker-guard" in slim
        )
        if resolved_verdict == "fail" and ((tot > 0 and f_c == 0) or only_guard_fail):
            add_finding(
                "VR-08",
                f"报告总结论为 fail（不通过），但有效 P0-P2 缺陷为 {d_tot} 且仅靠兜底占位项撑起失败计数，导致顶栏与结论自相矛盾。",
                "在《缺陷清单》中将真实阻断/严重问题以标准 P0/P1 行列出（勿隐藏在表格后的纯自然段中），或在 manifest 标记失败截图。",
            )

    # ── VR-09 (P5, warn): 双端名实相符、去机械图题与场景提示 ──────────────────
    if robotic_tail_shots:
        add_finding(
            "VR-09",
            f"右侧证据栏有 {len(robotic_tail_shots)}/{shot_count} 张图标题末尾拼接了「看整体布局，无单点」等免圈注机械说明。",
            "将免圈注备案说明保留在 manifest 审计字段中，不再拼接到面向人类阅读的缩略图与大图标题。",
        )
    if "双端" in title and shot_count >= 2 and (desktop_shot_count == 0 or mobile_shot_count == 0):
        add_finding(
            "VR-09",
            f"报告标题声称「双端」，但截图清单中桌面 {desktop_shot_count} 张、移动端 {mobile_shot_count} 张，存在单端缺图。",
            "双端验收在 manifest 中同时收录桌面端与触控移动端关键帧，保持视频与截图名实一致。",
        )
    if has_video and desktop_shot_count > 0 and mobile_shot_count > 0 and len(scene_switches) == 0:
        add_finding(
            "VR-09",
            "报告包含桌面与移动端双端切换，但未记录任何 sceneSwitches 场景切换提示。",
            "在切换视口、系统或顶层页面时记录 sceneSwitches，以便视频顶部自动弹出 500ms 场景提示。",
        )

    # ── VR-10 (P6, warn): 设计稿件闭环绑定核对 ───────────────────────────────
    dsn_ids = sorted(set(re.findall(r"\bDSN-[A-Z0-9]{6,}\b", title + " " + body_html)))
    task_id_meta = (meta.get("acceptance_task_id") or "").strip()
    has_task_ref = bool(task_id_meta or re.search(r"\batask_[a-z0-9]+\b", slim, re.I))
    if dsn_ids and not has_task_ref:
        add_finding(
            "VR-10",
            f"报告明确涉及设计稿 {', '.join(dsn_ids[:3])}，但未检测到结构化验收任务绑定（acceptance_task_id / atask_*）。",
            "验收设计稿时传入 --design DSN-* --run RUN-* 或 --task-id atask_*，完成逐项回填与 bind-report 双向闭环。",
        )

    # ── VR-11 (P3/P5, error): 单轨满幅播放与放大态零遮挡 ─────────────────────
    if has_video:
        video_tag_m = re.search(r"<video\b[^>]*data-acceptance-video[^>]*>", slim, re.I)
        video_tag_str = video_tag_m.group(0) if video_tag_m else ""
        has_native_controls = bool(re.search(r"\bcontrols(?:\s*=|\s|>)", video_tag_str, re.I))
        has_custom_scrubber = 'data-vw-scrubber' in slim
        hides_scrubber_on_expand = bool(
            re.search(r"\.vw-video-shell\.is-expanded\s+:is\([^)]*\.vw-chapters[^)]*\)\s*\{\s*display\s*:\s*none", slim)
        )
        has_desktop_neg_viewbox = bool(
            re.search(r"object-view-box\s*:\s*inset\(\s*0\s+0\s+-\d+%", slim)
        )
        if has_native_controls and has_custom_scrubber:
            add_finding(
                "VR-11",
                "内嵌视频同时启用了浏览器原生 controls 控制栏与自定义分段进度条，导致双进度条上下叠压且遮挡底部操作区。",
                "移除 <video> 原生 controls 属性，统一由底部单轨控制条承载播放、进度、倍速与全屏。",
            )
        if hides_scrubber_on_expand:
            add_finding(
                "VR-11",
                "样式规则在 .vw-video-shell.is-expanded 放大态隐藏了 .vw-chapters，导致放大/全屏后彩色分段进度条彻底消失。",
                "从 .is-expanded 隐藏选择器中移除 .vw-chapters，保持放大与全屏模式下分段进度条完整可见。",
            )
        if has_desktop_neg_viewbox:
            add_finding(
                "VR-11",
                "桌面端视频样式存在 object-view-box: inset(0 0 -16%) 负向裁切，强行在底部留出原生黑带并压缩视频有效画幅。",
                "移除桌面端负向 object-view-box 缩画规则，让录像在深色舞台中满幅呈现。",
            )

    # ── VR-12 (P3/P5, warn): 禁止超长静态开场卡 ──────────────────────────────
    if has_video:
        sub_m2 = re.search(r"var\s+subtitleCues\s*=\s*(\[.*?\]);", slim, re.S)
        if sub_m2:
            try:
                sub_list = json.loads(sub_m2.group(1).replace("<\\/", "</"))
                if sub_list and isinstance(sub_list[0], dict):
                    first_cue = sub_list[0]
                    first_start = float(first_cue.get("startSec") or 0.0)
                    first_end = float(first_cue.get("endSec") or 0.0)
                    first_badge = str(first_cue.get("badge") or "").strip()
                    is_explicit_card = first_cue.get("isCard") is True
                    is_legacy_card = (
                        first_cue.get("phase") == "verify"
                        and not first_cue.get("shotName")
                        and not first_cue.get("device")
                        and not first_cue.get("stepNo")
                        and (first_badge == "验收范围" or first_badge.endswith("警告"))
                    )
                    is_static_card = (
                        first_start <= 0.05
                        and first_end > 3.0
                        and (is_explicit_card or is_legacy_card)
                    )
                    if is_static_card:
                        add_finding(
                            "VR-12",
                            f"实走视频片头存在 {first_end:g} 秒静态文字开场卡，审阅人点开后需干等画面启动。",
                            "使用 prepare_walkthrough.py v1.8.0 默认方案 A（0 秒直开播 + 页面同步悬浮字幕）或将 --card-sec 缩短至 2 秒以内。",
                        )
            except Exception:
                pass

    provenance = _extract_provenance(slim, meta, ssot_summary)
    errors = [f for f in findings if f["severity"] == "error"]
    warnings = [f for f in findings if f["severity"] == "warn"]
    return {
        "ok": len(errors) == 0,
        "standard": STANDARD_DOC_REF,
        "verdict": resolved_verdict,
        "title": title,
        "provenance": provenance,
        "errors": errors,
        "warnings": warnings,
        "findings": findings,
        "metrics": {
            "hasVideo": has_video,
            "hasVideoFirst": has_video_first,
            "hasLedger": has_ledger,
            "hasFallbackTip": has_fallback_tip,
            "videoKb": video_kb,
            "videoDurationSec": video_duration_sec,
            "chapterCount": chapter_count,
            "sceneSwitchCount": len(scene_switches),
            "shotCount": shot_count,
            "desktopShots": desktop_shot_count,
            "mobileShots": mobile_shot_count,
            "bodyH1Count": body_h1_count,
            "bodyH2Count": len(body_h2_titles),
            "methodNoteCount": method_note_count,
            "metaBranch": meta_branch,
            "displayedBranch": displayed_branch,
            "wayCounts": way_counts,
            "dsnIds": dsn_ids,
            "skillVersion": provenance["skillVersion"],
            "qualityGate": provenance["qualityGate"],
            "gateMode": provenance["gateMode"],
            "cohort": provenance["cohort"],
        },
    }


def format_audit_messages(result: dict[str, Any]) -> tuple[list[str], list[str]]:
    """转换为供 archive_report.py 打印或阻断的简明中文清单。"""
    err_lines = [
        f"[{f['ruleId']}/{f['principle']} {f['name']}] {f['detail']}（修正：{f['suggestion']}）"
        for f in result.get("errors") or []
    ]
    warn_lines = [
        f"[{f['ruleId']}/{f['principle']} {f['name']}] {f['detail']}（建议：{f['suggestion']}）"
        for f in result.get("warnings") or []
    ]
    return err_lines, warn_lines


def _build_reports_list_path(project: str) -> str:
    from urllib.parse import quote

    proj = (project or "").strip()
    if not proj:
        return "/api/reports"
    return f"/api/reports?projectId={quote(proj, safe='')}"


def _resolve_project_tokens(request_fn: Any, project: str, items: list[dict[str, Any]]) -> set[str]:
    """解析项目过滤 token 集合，同时覆盖 slug 与规范 projectId。

    CDS `/api/reports?projectId=<slug>` 会把 slug 规范化为真实 projectId 并在响应中
    附带 `projectSlug`。若响应含 `projectId` 但未附带 `projectSlug`，则补充查询一次
    `/api/projects/<project>`（失败静默降级）收集规范 `id` 与 `slug`，避免把同项目
    报告误过滤掉。
    """
    proj = (project or "").strip()
    if not proj:
        return set()
    tokens: set[str] = {proj}
    has_direct_match = any(
        isinstance(r, dict)
        and (str(r.get("projectId") or "").strip() in tokens or str(r.get("projectSlug") or "").strip() in tokens)
        for r in (items or [])
    )
    needs_lookup = not has_direct_match and any(
        isinstance(r, dict)
        and str(r.get("projectId") or "").strip()
        and str(r.get("projectId") or "").strip() not in tokens
        and not str(r.get("projectSlug") or "").strip()
        for r in (items or [])
    )
    if needs_lookup and callable(request_fn):
        from urllib.parse import quote

        try:
            pst, pbody, _ = request_fn("GET", f"/api/projects/{quote(proj, safe='')}", timeout=15)
            if 200 <= pst < 300 and isinstance(pbody, dict):
                proj_obj = pbody.get("project") if isinstance(pbody.get("project"), dict) else pbody
                for key in ("id", "slug"):
                    val = str(proj_obj.get(key) or "").strip()
                    if val:
                        tokens.add(val)
        except (Exception, SystemExit):
            pass
    return tokens


def _matches_project_filter(report: dict[str, Any], allowed_tokens: set[str]) -> bool:
    if not allowed_tokens:
        return True
    pid = str(report.get("projectId") or "").strip()
    pslug = str(report.get("projectSlug") or "").strip()
    if not pid and not pslug:
        return True
    return pid in allowed_tokens or pslug in allowed_tokens


def _audit_cds_recent(days: int, limit: int, project: str) -> dict[str, Any]:
    from datetime import datetime, timedelta, timezone

    repo_root = Path(__file__).resolve().parents[4]
    cdscli_dir = repo_root / ".claude" / "skills" / "cds" / "cli"
    if not cdscli_dir.is_dir():
        raise SystemExit(f"找不到 cdscli 目录：{cdscli_dir}")
    sys.path.insert(0, str(cdscli_dir))
    os.environ["CDSCLI_NO_DRIFT_CHECK"] = "1"
    import cdscli  # noqa: E402

    cdscli._load_local_credentials()
    st, body, _ = cdscli._request("GET", _build_reports_list_path(project), timeout=30)
    if st < 200 or st >= 300:
        raise SystemExit(f"拉取 CDS 报告列表失败：HTTP {st}")
    items = body.get("reports", body) if isinstance(body, dict) else body
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%S")
    allowed_project_tokens = _resolve_project_tokens(cdscli._request, project, items or [])
    acc = [
        r for r in (items or [])
        if isinstance(r, dict)
        and _matches_project_filter(r, allowed_project_tokens)
        and (r.get("createdAt") or "") >= cutoff
        and (r.get("reportType") == "acceptance" or r.get("format") == "html")
    ]
    acc.sort(key=lambda r: r.get("createdAt") or "", reverse=True)
    cohort = acc[:limit]

    def _one(meta: dict[str, Any]) -> dict[str, Any]:
        rid = meta["id"]
        rst, raw, _ = cdscli._request("GET", f"/api/reports/{rid}/raw", timeout=45)
        if rst < 200 or rst >= 300 or not isinstance(raw, str):
            return {"id": rid, "error": f"HTTP {rst}"}
        res = audit_report_html(raw, verdict=meta.get("verdict"), metadata=meta)
        res["id"] = rid
        res["createdAt"] = (meta.get("createdAt") or "")[:19]
        res["branch"] = meta.get("branch") or ""
        return res

    reports_out: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        for out in ex.map(_one, cohort):
            reports_out.append(out)

    rule_hits: Counter[str] = Counter()
    ok_cnt = 0
    cohort_buckets: dict[str, dict[str, Any]] = {}
    for r in reports_out:
        if r.get("error"):
            continue
        if r.get("ok"):
            ok_cnt += 1
        seen_rules = {f["ruleId"] for f in r.get("findings") or []}
        for rid_code in seen_rules:
            rule_hits[rid_code] += 1
        prov = r.get("provenance") if isinstance(r.get("provenance"), dict) else {}
        c_key = str(prov.get("cohort") or "legacy")
        bucket = cohort_buckets.setdefault(
            c_key,
            {
                "count": 0,
                "passedErrorGate": 0,
                "withWarnings": 0,
                "ruleHits": Counter(),
                "skillVersions": set(),
            },
        )
        bucket["count"] += 1
        if r.get("ok"):
            bucket["passedErrorGate"] += 1
        if r.get("warnings"):
            bucket["withWarnings"] += 1
        for rid_code in seen_rules:
            bucket["ruleHits"][rid_code] += 1
        s_ver = str(prov.get("skillVersion") or "").strip()
        if s_ver:
            bucket["skillVersions"].add(s_ver)

    by_cohort = {
        k: {
            "count": v["count"],
            "passedErrorGate": v["passedErrorGate"],
            "withWarnings": v["withWarnings"],
            "ruleHits": dict(sorted(v["ruleHits"].items())),
            "skillVersions": sorted(v["skillVersions"]),
        }
        for k, v in sorted(cohort_buckets.items())
    }

    return {
        "days": days,
        "currentSkillVersion": get_current_skill_version(),
        "totalMatched": len(acc),
        "audited": len(reports_out),
        "passedErrorGate": ok_cnt,
        "ruleHits": dict(sorted(rule_hits.items())),
        "byCohort": by_cohort,
        "reports": reports_out,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="按 VR-01..VR-10 标准原则体检视觉验收 HTML 报告")
    ap.add_argument("--list-rules", action="store_true", help="列出全部标准规则（VR-01 至 VR-10）")
    ap.add_argument("--html", nargs="*", help="待检本地 HTML 报告文件路径（可传多个）")
    ap.add_argument("--cds-recent", type=int, default=0, help="只读巡检 CDS 验收中心近 N 天报告")
    ap.add_argument("--project", default="prd-agent", help="CDS 项目 ID（配合 --cds-recent）")
    ap.add_argument("--limit", type=int, default=30, help="CDS 批量巡检抽样上限")
    ap.add_argument("--verdict", default="", help="可选：显式指定预期 verdict（pass/conditional/fail）")
    ap.add_argument("--json", action="store_true", help="输出结构化 JSON")
    ap.add_argument("--strict", action="store_true", help="将告警级（warn）同样视为失败退出码")
    args = ap.parse_args(argv)

    if args.list_rules:
        if args.json:
            print(json.dumps({"standard": STANDARD_DOC_REF, "rules": QUALITY_RULES}, ensure_ascii=False, indent=2))
        else:
            print(f"视觉验收报告质量标准（正本：{STANDARD_DOC_REF}）")
            for r in QUALITY_RULES:
                print(f"  {r['ruleId']} [{r['principle']}] ({r['severity']:5s}) {r['name']} - {r['summary']}")
        return 0

    if args.cds_recent > 0:
        summary = _audit_cds_recent(args.cds_recent, args.limit, args.project)
        if args.json:
            print(json.dumps(summary, ensure_ascii=False, indent=2))
        else:
            print(
                f"CDS 近 {summary['days']} 天验收报告巡检（当前技能标准 v{summary.get('currentSkillVersion') or '?'}）："
                f"共匹配 {summary['totalMatched']} 份，已检 {summary['audited']} 份，"
                f"通过阻断门禁 {summary['passedErrorGate']}/{summary['audited']}"
            )
            by_cohort = summary.get("byCohort") or {}
            if by_cohort:
                cohort_labels = {
                    "current-enforced": "当前新版 · 正常过门禁",
                    "outdated-enforced": "旧带指纹版 · 正常过门禁",
                    "force-bypassed": "新版技能 · --force 绕过门禁",
                    "diagnostic-failed": "新版技能 · 本地诊断未过门禁",
                    "not-applicable": "非 HTML 格式 · 未走 HTML 门禁",
                    "legacy": "旧分支 / 未升级技能（无版本指纹）",
                    "unknown": "异常版本标记",
                }
                print("按技能版本队列分组：")
                for ck, cb in by_cohort.items():
                    vers = ",".join(f"v{v}" for v in (cb.get("skillVersions") or [])) or "无指纹"
                    hits = ",".join(f"{rk}:{rv}" for rk, rv in (cb.get("ruleHits") or {}).items()) or "-"
                    print(
                        f"  [{ck}] {cohort_labels.get(ck, ck)} ({vers}): "
                        f"{cb['count']} 份 | 过阻断 {cb['passedErrorGate']}/{cb['count']} | "
                        f"含告警 {cb['withWarnings']} | 命中={hits}"
                    )
            print("规则命中分布：")
            for rid_code, cnt in summary["ruleHits"].items():
                spec = RULE_BY_ID.get(rid_code, {})
                print(f"  {rid_code} ({spec.get('severity', '?'):5s}) {spec.get('name', '')}: {cnt}/{summary['audited']}")
            for r in summary["reports"]:
                if r.get("error"):
                    print(f"  [ERR] {r['id'][:8]} {r['error']}")
                    continue
                tags = sorted({f["ruleId"] for f in r.get("findings") or []})
                prov = r.get("provenance") if isinstance(r.get("provenance"), dict) else {}
                ver_tag = (
                    f"v{prov['skillVersion']}/{prov.get('gateMode') or 'unknown'}"
                    if prov.get("skillVersion")
                    else "legacy"
                )
                status = "OK" if (r["ok"] and not (args.strict and r.get("warnings"))) else "FAIL"
                print(
                    f"  [{status:4s}] {r['createdAt']} {r['id'][:8]} | {ver_tag:18s} | {r['verdict']:11s} | "
                    f"rules={','.join(tags) or '-'} | {r['title']}"
                )
        has_strict_warn = args.strict and any(
            bool(r.get("warnings")) for r in summary["reports"] if not r.get("error")
        )
        return 0 if (summary["passedErrorGate"] == summary["audited"] and not has_strict_warn) else 2

    if not args.html:
        ap.error("请提供 --html <文件...>、--cds-recent <天数> 或 --list-rules")

    all_results = []
    exit_code = 0
    for path_str in args.html:
        p = Path(path_str)
        raw = p.read_text(encoding="utf-8")
        res = audit_report_html(raw, verdict=args.verdict or None)
        res["file"] = str(p)
        all_results.append(res)
        if not res["ok"] or (args.strict and res["warnings"]):
            exit_code = 2

    if args.json:
        print(json.dumps(all_results if len(all_results) > 1 else all_results[0], ensure_ascii=False, indent=2))
    else:
        for res in all_results:
            err_lines, warn_lines = format_audit_messages(res)
            status = "PASS" if res["ok"] else "FAIL"
            print(f"[{status}] {res['file']} | verdict={res['verdict']} | errors={len(err_lines)} warnings={len(warn_lines)}")
            for line in err_lines:
                print("  ERROR: " + line)
            for line in warn_lines:
                print("  WARN:  " + line)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
