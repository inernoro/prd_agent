#!/usr/bin/env python3
"""按人类操作顺序制作视觉验收片（v1.8.0 方案 A 默认：1440x900 深色满幅 + 0 秒直开播 + 软字幕轨/页面悬浮字幕，支持 --caption-mode burned 兼容旧硬字幕）。输入格式见 reference/standard-v2.md §5.5。"""
from __future__ import annotations

import argparse
from datetime import datetime
import json
from pathlib import Path
import subprocess
import tempfile
from unicodedata import east_asian_width

from prepare_video import (
    CDS_VIDEO_MAX_BYTES,
    MIN_CUE_LEAD_SEC,
    clip_spec,
    coalesce_badge_windows,
    compute_accelerated_intervals,
    detect_freezes,
    format_speed_rate,
    probe_duration,
    remap_timestamp_segments,
)

FPS = 25  # Playwright WebM 原始帧率，保留仅出现一帧的闪屏
CARD_SEC = 0  # v1.8.0 方案 A 默认 0 秒首尾死静止字卡，打开即直接进第 1 步真实画面
DEFAULT_CAPTION_MODE = "overlay"  # overlay（方案 A 默认：满幅无硬顶栏+页面同步字幕+MP4软字幕轨）| burned（兼容旧硬顶栏）
STAGE_MAT_COLOR = "0x0d1016"  # 深色舞台底，彻底取代刺眼浅灰白边 0xe7e8e5
DEVICE = {"desktop": "电脑", "mobile": "手机"}
STATE = {"pass": "通过", "observe": "观察", "unverified": "未验证", "fail": "失败", "blocked": "受阻"}
SEVERITY = {"P0": "阻断", "P1": "严重", "P2": "一般", "P3": "轻微"}


def resolve_caption_mode(plan, override: str | None = None) -> str:
    """解析字幕呈现模式：默认 overlay（方案 A），显式传 burned 兼容历史画内硬顶栏。"""
    raw = override if override is not None else (plan.get("captionMode") if isinstance(plan, dict) else None)
    if raw is None or str(raw).strip() == "":
        return DEFAULT_CAPTION_MODE
    mode = str(raw).strip().lower()
    if mode not in ("overlay", "burned"):
        raise ValueError(f"captionMode 仅支持 overlay 或 burned，当前为 {raw!r}")
    return mode


def resolve_card_frames(plan):
    """将首尾卡片时长量化到输出帧率（25fps）的整数帧，确保 tpad 补帧与字幕时间轴完全一致。

    v1.8.0 方案 A 默认 CARD_SEC=0（0 秒直开播，无死静止文字卡）；若显式需要首尾字卡，允许 2~10 秒。
    """
    raw = plan.get("cardSec") if isinstance(plan, dict) else None
    if raw is None:
        return round(CARD_SEC * FPS)
    val = float(raw)
    if val == 0.0:
        return 0
    if not (2.0 <= val <= 10.0):
        raise ValueError(f"首尾卡片时长须为 0（直开播）或 2 至 10 秒之间，当前为 {raw!r}")
    return round(val * FPS)


def resolve_card_sec(plan):
    """支持 plan['cardSec'] 配置首尾卡片时长（0 或 2~10 秒，按输出帧率对齐），缺省 0 秒直开播。"""
    return resolve_card_frames(plan) / FPS


def line(value, limit):
    """禁止 ASS 指令和强制换行。阅读区固定宽度，长句需按动作拆开。"""
    if not isinstance(value, str) or not value.strip() or len(value) > limit or any(
        c in value for c in "\\{}\r\n"
    ):
        raise ValueError(f"请填写 1 至 {limit} 字的单行纯文本，当前为 {value!r}")
    return value.strip()


def text_width(text):
    """按全角字宽估算字幕占用，避免警告与结果相撞。"""
    return sum(1 if east_asian_width(c) in "WF" else 0.63 for c in text)


def step_timing(step, timeline, start, end):
    """原片的操作发生时刻和结果可见时刻。新录优先用浏览器实测值，旧片由逐帧核对补足。"""
    def inside(t):
        return isinstance(t, (int, float)) and start <= round(t * FPS) < end

    events = [t for t in timeline.get("actionTimes", []) if inside(t)]
    cues = timeline.get("subtitles", [])
    intents = [c["rawActionSec"] for c in cues if c.get("phase") == "intent" and inside(c.get("rawActionSec"))]
    # 同一步内的首个操作决定最迟预告时间，手填时间不能覆盖更早的实测动作。
    actions = events + intents
    action = min(actions) if actions else step.get("actionSec")
    result = step.get("resultSec")
    if result is None and step.get("shotName"):
        matches = [c["rawStartSec"] for c in cues if c.get("phase") == "verify"
                   and c.get("shotName") == step["shotName"] and inside(c.get("rawStartSec"))]
        if len(matches) == 1:
            result = matches[0]
    if not inside(action) or not inside(result):
        raise ValueError("请按原片提供本步骤内的 actionSec 和 resultSec，分别标明操作和结果出现时间")
    at, visible = round(action * FPS), round(result * FPS)
    if at - start < MIN_CUE_LEAD_SEC * FPS:
        raise ValueError("操作提示不足 0.8 秒，请提前开始这一步或重录")
    if visible < at or any(round(t * FPS) > visible for t in actions):
        raise ValueError("结果早于操作，请核实结果出现的时刻，多个操作须拆成独立步骤")
    if end - visible < FPS * max(1.2, len(step["actual"]) / 8):
        raise ValueError("结果展示时间太短，请延长观察时间或缩短讲解")
    return at, visible


def build_timeline(plan):
    """不自动重排、猜测结论或补齐空档。每场取原片一个连续区间，字幕按源秒数切分。"""
    runs = plan["runs"]
    if not runs:
        raise ValueError("缺少实录")
    card_sec = resolve_card_sec(plan)
    clips, cues, chapters = [], [], []
    seen = set()
    last_device, last_start = None, None
    cursor = round(card_sec * FPS)
    offset = None
    for number, run in enumerate(runs, 1):
        device = run["device"]
        if device not in DEVICE or (last_device == "mobile" and device == "desktop"):
            raise ValueError("按电脑、手机分段，只切换一次设备")
        stamp = datetime.fromisoformat(run["recordedAt"].replace("Z", "+00:00"))
        if stamp.utcoffset() is None or (last_device == device and stamp < last_start):
            raise ValueError("同端场次按原始启动时间递增，时间须带时区")
        if offset is not None and stamp.utcoffset() != offset:
            raise ValueError("所有场次须使用片上注明的同一时区")
        offset = stamp.utcoffset()
        last_device, last_start = device, stamp
        src = Path(run["file"]).resolve()
        if src in seen or not run["steps"]:
            raise ValueError("每份原片只取一段连续流程，不能切回旧场次或省略步骤")
        seen.add(src)
        sidecar = src.with_name("video-timeline.json")
        timeline = json.loads(sidecar.read_text(encoding="utf-8")) if sidecar.is_file() else {}
        recorded = timeline.get("recordedAt")
        if timeline.get("device", device) != device or (recorded and datetime.fromisoformat(recorded.replace("Z", "+00:00")) != stamp):
            raise ValueError("时间轴与录屏设备或启动时间不符，请按场次使用独立目录")
        label = line(run["label"], 14)
        start = round(run["startSec"] * FPS)
        if start < 0:
            raise ValueError("起点早于录屏")
        previous = start
        for step in run["steps"]:
            end = round(step["endSec"] * FPS)
            action = line(step["action"], 30)
            actual = line(step["actual"], 30)
            status = step["status"]
            if status not in STATE:
                raise ValueError(f"未知结论 {status}")
            badge = STATE[status]
            warn = status in ("fail", "blocked")
            if warn:
                level = step.get("severity")
                if level not in SEVERITY:
                    raise ValueError("问题必须标明 P0 至 P3 严重级")
                badge = f"{level} {SEVERITY[level]} · {badge} · {line(step.get('impact'), 12)}"
            elif step.get("severity") or step.get("impact"):
                raise ValueError("请将有问题的步骤明确标为 fail 或 blocked")
            if text_width(badge + actual) > 40:
                raise ValueError("问题描述过长，请将影响和实际结果写成短句")
            frames = end - previous
            if frames < FPS * max(5 if warn else 3, (len(action) + len(actual)) / 8):
                raise ValueError(f"原片时间倒退或字幕过快，请缩短文字或延长观察范围：{action}")
            t, until = round(cursor / FPS, 3), round((cursor + frames) / FPS, 3)
            at, visible = step_timing(step, timeline, previous, end)
            shot = step.get("shotName", "")
            if shot:
                chapters.append(dict(name=shot, label=action, timeSec=t, anchor=f"#fig-{shot}"))
            cues.append(dict(phase="verify", stepNo=len(cues) + 1, badge=badge, text=f"{action} · {actual}",
                             action=action, actual=actual, status=status, severity=step.get("severity"),
                             impact=step.get("impact"), shotName=shot, startSec=t, endSec=until,
                             device=device, session=number, label=label, recordedAt=run["recordedAt"],
                             actionSec=(cursor + at - previous) / FPS, sourceActionSec=at / FPS,
                             resultSec=(cursor + visible - previous) / FPS, sourceResultSec=visible / FPS,
                             crop=run.get("crop"),
                             sourceStartSec=round(previous / FPS, 3), sourceEndSec=round(end / FPS, 3)))
            cursor += frames
            previous = end
        clips.append((src, start / FPS, previous / FPS))
    return clips, cues, chapters


def ass_time(seconds):
    cs = round(seconds * 100)
    return f"{cs // 360000}:{cs // 6000 % 60:02}:{cs // 100 % 60:02}.{cs % 100:02}"


def captions(plan, cues, speed_segments=None, *, caption_mode: str | None = None):
    """生成字幕时间轴与（按需）ASS 烧录脚本。

    - overlay（方案 A 默认）：满幅 1440x900，不画 180px 顶部硬字幕栏；步骤动作与结果输出至
      页面同步悬浮字幕轨与 MP4 mov_text 软字幕轨；仅在显式配置 cardSec>0 或闲置快进徽标时产出 ASS。
    - burned（兼容模式）：保留 1440x1080 顶部硬顶栏与 ASS 烧录。
    """
    mode = resolve_caption_mode(plan, caption_mode)
    card_sec = resolve_card_sec(plan)
    badge_windows = coalesce_badge_windows(speed_segments) if speed_segments else []
    play_res_y = 1080 if mode == "burned" else 900
    accel_y = 196 if mode == "burned" else 20
    accel_style = (
        "\nStyle: Accel,Noto Sans CJK SC,22,&H00F1F5F9,&H00F1F5F9,&H38271811,&H40000000,0,0,0,0,100,100,0,0,3,7,0,9,24,24,20,1"
        if badge_windows else ""
    )
    events = [f"""[Script Info]
PlayResX: 1440
PlayResY: {play_res_y}
WrapStyle: 2
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,Noto Sans CJK SC,48,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,4,0,0,0,1{accel_style}
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"""]

    def draw(cue, x, y, size, text, rgb="FFFFFF", align=4, bold=0):
        color = rgb[4:] + rgb[2:4] + rgb[:2]
        style = f"\\an{align}\\pos({x},{y})\\fs{size}\\b{bold}\\c&H{color}&"
        events.append(f"Dialogue: 0,{ass_time(cue['startSec'])},{ass_time(cue['endSec'])},Main,,0,0,0,,{{{style}}}{text}")

    def fitted(size, text, width):
        # ASS 禁止自动换行，回退中文字体的字宽可达 1 em。按纯文本留足整行，短句保留大字号。
        return min(size, width // len(text))

    danger, accent, muted = "FF998B", "8BE5CE", "C6D6D7"
    issues = [c["severity"] for c in cues if c["severity"]]
    verdict = f"{min(issues)} {SEVERITY[min(issues)]}警告" if issues else "验收范围"
    cards = []
    if card_sec > 0:
        card_char_budget = max(card_sec * 8, 36) if card_sec < 10 else 80
        y_scale = play_res_y / 1080.0
        for offset, key in [(0, "opening"), (cues[-1]["endSec"], "closing")]:
            lines = [line(s, limit) for s, limit in zip(plan[key], (24, 32, 32))]
            if len(lines) != 3 or len(plan[key]) != 3 or sum(map(len, lines)) > card_char_budget:
                raise ValueError("首尾各用三行，须在卡片时长内读完")
            card = dict(startSec=offset, endSec=round(offset + card_sec, 3), phase="verify", badge=verdict,
                        text=" · ".join(lines), status="fail" if issues else "observe", isCard=True)
            cards.append(card)
            draw(card, 94, round(284 * y_scale), 41, verdict, danger if issues else accent, bold=1)
            width = 1440 - 2 * 94
            source = line(plan["source"], 46)
            draw(card, 94, round(395 * y_scale), fitted(68, lines[0], width), lines[0], bold=1)
            draw(card, 94, round(537 * y_scale), fitted(49, lines[1], width), lines[1])
            draw(card, 94, round(622 * y_scale), fitted(49, lines[2], width), lines[2])
            draw(card, 94, round(808 * y_scale), fitted(35, source, width), source, muted)

    track = [cards[0]] if cards else []
    for c in cues:
        time = datetime.fromisoformat(c["recordedAt"].replace("Z", "+00:00"))
        context = f"{DEVICE[c['device']]}  /  {c['label']}     第 {c['session']:02} 场"
        if c.get("crop"):
            context += " · 局部"
        clock = f"场次启动 {time:%H:%M:%S}     原片 +{c['sourceStartSec']:g} 秒"
        color = danger if c["severity"] else accent if c["status"] == "pass" else "FAD28A"
        # 操作行从本步首帧起可读。结果行、问题级别与证据标记要等结果真正出现。
        intent = {k: c[k] for k in ("stepNo", "device", "session", "label", "recordedAt", "crop",
                                    "action", "actionSec", "sourceActionSec", "startSec", "sourceStartSec")}
        intent.update(phase="intent", status="observe", badge="即将操作", text=c["action"],
                      endSec=c["resultSec"], sourceEndSec=c["sourceResultSec"])
        verification = dict(c, startSec=c["resultSec"], sourceStartSec=c["sourceResultSec"], text=c["actual"])
        if mode == "burned":
            draw(c, 38, 31, 33, context, muted)
            draw(c, 1400, 31, 32, clock, muted, 6)
            draw(c, 38, 84, fitted(48, c["action"], 1440 - 2 * 38), c["action"], bold=1)
            # 同一条 ASS 事件内切换字重和颜色，让渲染器按实际字体排版警告与结果。
            result = c["badge"] + r"{\b0\c&HFFFFFF&}\h\h" + c["actual"]
            size = fitted(44, c["badge"] + "  " + c["actual"], 1440 - 2 * 38)
            draw(verification, 38, 141, size, result, color, bold=1)
        track.extend([intent, verification])
    for win in badge_windows:
        events.append(
            f"Dialogue: 2,{ass_time(win['startSec'])},{ass_time(win['endSec'])},Accel,,0,0,0,,"
            f"{{\\an9\\pos(1416,{accel_y})\\fad(220,220)}}>> 快进 {format_speed_rate(win['rate'])}"
        )
    if cards:
        track.append(cards[1])
    return "\n".join(events) + "\n", track


def transcript(track):
    """视频内另带可提取的中文轨，让没有视觉能力的阅读器也能复述步骤。"""
    def timestamp(seconds):
        ms = round(seconds * 1000)
        return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}"

    blocks = []
    for idx, c in enumerate(track, 1):
        if "device" in c:
            title = f"{DEVICE[c['device']]} · {c['label']} · 第 {c['session']} 场"
            text = f"{title}\n{c['action']}"
            if c["phase"] == "verify":
                text += f"\n{c['badge']} · {c['actual']}"
        else:
            text = f"{c['badge']}\n{c['text']}"
        blocks.append(f"{idx}\n{timestamp(c['startSec'])} --> {timestamp(c['endSec'])}\n{text}\n")
    return "\n".join(blocks)


def crop_filter(box, width, height):
    """固定取景只影响空间，不改变帧序。拒绝 FFmpeg 会静默移动或取整的越界选区。"""
    if not isinstance(box, list) or len(box) != 4 or any(type(x) is not int or x % 2 for x in box):
        raise ValueError("取景须为四个偶数 [左, 上, 宽, 高]")
    x, y, w, h = box
    if x < 0 or y < 0 or w < 2 or h < 2 or x + w > width or y + h > height:
        raise ValueError("取景超出原片")
    return f"crop={w}:{h}:{x}:{y},"


def render(
    plan,
    output,
    *,
    auto_accelerate_idle: bool = False,
    max_static: float = 0.85,
    accel_rate: float = 6.0,
    max_accel_span: float = 0.50,
    caption_mode: str | None = None,
):
    output = output.resolve()
    if output.suffix.lower() != ".mp4" or any((p / ".git").is_file() or (p / ".git" / "HEAD").is_file() for p in output.parents):
        raise ValueError("请输出到 Git 仓库外的 MP4 文件")
    mode = resolve_caption_mode(plan, caption_mode)
    card_frames = resolve_card_frames(plan)
    card_sec = card_frames / FPS
    clips, cues, chapters = build_timeline(plan)
    raw_total_sec = round(card_sec * 2 + sum(end - start for _, start, end in clips), 2)

    clip_plans = []
    speed_segments = []
    detector_degradations = []
    total_accelerated_count = 0
    cursor_out = card_sec
    chapters_by_shot = {ch["name"]: ch for ch in chapters if ch.get("name")}

    for i, (src, start, end) in enumerate(clips):
        clip_spec([str(src), str(start), str(end)])
        clip_dur = end - start
        session_cues = [c for c in cues if c["session"] == i + 1]
        if auto_accelerate_idle and clip_dur > max_static:
            preserve_ranges = []
            # 合并录屏时间轴 video-timeline.json 中通过 holdStatic() 显式声明的原速保留区间
            timeline_sidecar = src.with_name("video-timeline.json")
            if timeline_sidecar.is_file():
                try:
                    tl_obj = json.loads(timeline_sidecar.read_text(encoding="utf-8"))
                    for pr in tl_obj.get("preserveRanges") or []:
                        ps = float(pr["startSec"]) - start
                        pe = float(pr["endSec"]) - start
                        if pe > 0.0 and ps < clip_dur and pe > ps:
                            preserve_ranges.append((max(0.0, ps), min(clip_dur, pe)))
                except (OSError, ValueError, TypeError, KeyError, AttributeError):
                    pass
            cue_budgets = []
            for c in session_cues:
                # 保护操作前提示窗口 + 点击动作瞬间，确保操作提示不少于 0.8 秒
                s0 = c["sourceStartSec"]
                sa = c["sourceActionSec"]
                sr = c["sourceResultSec"]
                se = c["sourceEndSec"]
                preserve_ranges.append((
                    max(0.0, s0 - start),
                    min(clip_dur, min(se, sa + 0.35) - start),
                ))
                # 按结果字幕与整步实际字数阅读时长计算原速观察窗口（不低于 step_timing 既有约束）
                min_result_read = max(1.2, len(c["actual"]) / 8.0)
                min_step_read = max(
                    5.0 if c["status"] in ("fail", "blocked") else 3.0,
                    (len(c["action"]) + len(c["actual"])) / 8.0,
                )
                base_obs = 1.6 if c["status"] in ("fail", "blocked") else 1.25
                post_end = min(se, sr + max(base_obs, min_result_read))
                preserve_ranges.append((
                    max(0.0, sr - start),
                    min(clip_dur, post_end - start),
                ))
                cue_budgets.append((c, min_result_read, min_step_read, post_end))
            det_status: dict = {}
            freezes = detect_freezes(
                src,
                start,
                clip_dur,
                min_freeze=min(0.72, max_static * 0.85),
                status_out=det_status,
            )
            if det_status.get("degraded"):
                detector_degradations.append({"stage": "walkthrough-clip", "clipIndex": i, **det_status})
            segs, acc_count = compute_accelerated_intervals(
                clip_dur,
                freezes,
                max_static=max_static,
                keep_static=0.35,
                accel_rate=accel_rate,
                max_accel_span=max_accel_span,
                preserve_ranges=preserve_ranges,
            )
            # 若动作到结果之间的闲置快进导致整步输出时长低于阅读下限，优先顺延结果观察窗，仍不足则保护该步最小阅读区间
            for _attempt in range(2):
                expanded = False
                for c, _min_res, min_step_read, post_end in cue_budgets:
                    out_s0 = remap_timestamp_segments(c["sourceStartSec"] - start, segs)
                    out_se = remap_timestamp_segments(c["sourceEndSec"] - start, segs)
                    deficit = min_step_read - (out_se - out_s0)
                    if deficit > 0.01:
                        if _attempt == 0 and post_end < c["sourceEndSec"]:
                            extra_end = min(c["sourceEndSec"], post_end + deficit * 1.35 + 0.2)
                            preserve_ranges.append((
                                max(0.0, c["sourceResultSec"] - start),
                                min(clip_dur, extra_end - start),
                            ))
                        else:
                            preserve_ranges.append((
                                max(0.0, c["sourceStartSec"] - start),
                                min(clip_dur, min(c["sourceEndSec"], c["sourceStartSec"] + min_step_read) - start),
                            ))
                        expanded = True
                if not expanded:
                    break
                segs, acc_count = compute_accelerated_intervals(
                    clip_dur,
                    freezes,
                    max_static=max_static,
                    keep_static=0.35,
                    accel_rate=accel_rate,
                    max_accel_span=max_accel_span,
                    preserve_ranges=preserve_ranges,
                )
            total_accelerated_count += acc_count
        else:
            segs = [
                {
                    "start": 0.0,
                    "end": round(clip_dur, 3),
                    "rate": 1.0,
                    "outStart": 0.0,
                    "outEnd": round(clip_dur, 3),
                    "savedSec": 0.0,
                }
            ]
            acc_count = 0

        if acc_count > 0 or cursor_out != (session_cues[0]["startSec"] if session_cues else cursor_out):
            for c in session_cues:
                c["startSec"] = round(cursor_out + remap_timestamp_segments(c["sourceStartSec"] - start, segs), 3)
                c["endSec"] = round(cursor_out + remap_timestamp_segments(c["sourceEndSec"] - start, segs), 3)
                c["actionSec"] = round(cursor_out + remap_timestamp_segments(c["sourceActionSec"] - start, segs), 3)
                c["resultSec"] = round(cursor_out + remap_timestamp_segments(c["sourceResultSec"] - start, segs), 3)
                if c.get("shotName") and c["shotName"] in chapters_by_shot:
                    chapters_by_shot[c["shotName"]]["timeSec"] = c["startSec"]
                # 时间重映射后复核操作预告与结果字幕阅读时长，禁止快进压缩必要阅读时间
                min_result_read = max(1.2, len(c["actual"]) / 8.0)
                min_step_read = max(
                    5.0 if c["status"] in ("fail", "blocked") else 3.0,
                    (len(c["action"]) + len(c["actual"])) / 8.0,
                )
                if c["actionSec"] - c["startSec"] < MIN_CUE_LEAD_SEC - 0.02:
                    raise ValueError(f"闲置快进后操作提示不足 {MIN_CUE_LEAD_SEC} 秒：{c['action']}")
                if c["endSec"] - c["resultSec"] < min_result_read - 0.02:
                    raise ValueError(f"闲置快进后结果展示时间不足阅读时长：{c['actual']}")
                if c["endSec"] - c["startSec"] < min_step_read - 0.02:
                    raise ValueError(f"闲置快进后步骤驻留时间不足阅读时长：{c['action']}")
        for seg in segs:
            if float(seg["rate"]) > 1.05:
                speed_segments.append(
                    {
                        "startSec": round(cursor_out + float(seg["outStart"]), 2),
                        "endSec": round(cursor_out + float(seg["outEnd"]), 2),
                        "rawStartSec": round(start + float(seg["start"]), 2),
                        "rawEndSec": round(start + float(seg.get("rawEnd") or seg["end"]), 2),
                        "rate": float(seg["rate"]),
                        "savedSec": round(float(seg.get("savedSec") or 0.0), 2),
                        "label": "跳过闲置",
                        "burnedIn": True,
                    }
                )
        clip_plans.append((src, start, end, segs, acc_count > 0))
        if segs:
            cursor_out += float(segs[-1]["outEnd"])

    ass, track = captions(plan, cues, speed_segments=speed_segments, caption_mode=mode)
    needs_ass = mode == "burned" or card_frames > 0 or bool(coalesce_badge_windows(speed_segments))
    args, filters = [], []
    for i, (src, start, end, segs, has_accel) in enumerate(clip_plans):
        args.extend(["-ss", str(start), "-t", str(end - start), "-threads", "1", "-i", str(src)])
        box = plan["runs"][i].get("crop")
        framing = "scale='min(1440,iw)':'min(900,ih)'"
        if box is not None:
            dimensions = subprocess.check_output([
                "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                "-of", "csv=p=0", str(src)], text=True).strip()
            w, h = map(int, dimensions.split(","))
            framing = crop_filter(box, w, h) + "scale=1440:900"
        if mode == "burned":
            tail_vf = (
                f"fps={FPS},{framing}"
                ":force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,"
                f"pad=1440:1080:(ow-iw)/2:180+(900-ih)/2:color={STAGE_MAT_COLOR},setsar=1,format=yuv420p,"
                f"drawbox=0:0:iw:180:0x15282c:t=fill[v{i}]"
            )
        else:
            tail_vf = (
                f"fps={FPS},{framing}"
                ":force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,"
                f"pad=1440:900:(ow-iw)/2:(oh-ih)/2:color={STAGE_MAT_COLOR},setsar=1,format=yuv420p[v{i}]"
            )
        if not has_accel:
            filters.append(f"[{i}:v]setpts=PTS-STARTPTS,{tail_vf}")
        else:
            seg_labels = []
            for j, seg in enumerate(segs):
                lbl = f"c{i}_{j}"
                rt = float(seg["rate"])
                pts = f"(PTS-STARTPTS)/{rt:.4f}" if rt > 1.01 else "PTS-STARTPTS"
                filters.append(
                    f"[{i}:v]trim=start={float(seg['start']):.3f}:end={float(seg['end']):.3f},"
                    f"setpts={pts},fps={FPS}[{lbl}]"
                )
                seg_labels.append(f"[{lbl}]")
            if len(seg_labels) == 1:
                filters.append(f"{seg_labels[0]}{tail_vf}")
            else:
                filters.append(f"{''.join(seg_labels)}concat=n={len(seg_labels)}:v=1:a=0,{tail_vf}")

    labels = "".join(f"[v{i}]" for i in range(len(clips)))
    post_chain = [f"{labels}concat=n={len(clips)}:v=1:a=0"]
    if card_frames > 0:
        pad_color = "0x15282c" if mode == "burned" else STAGE_MAT_COLOR
        post_chain.append(f"tpad=start={card_frames}:stop={card_frames}:color={pad_color}")
    if needs_ass:
        post_chain.append("ass=captions.ass")
    filters.append(",".join(post_chain) + "[vout]")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="walkthrough-") as tmp:
        if needs_ass:
            Path(tmp, "captions.ass").write_text(ass, encoding="utf-8")
        Path(tmp, "captions.srt").write_text(transcript(track), encoding="utf-8")
        video = Path(tmp, "video.mp4")
        for crf in (21, 24, 26):
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args, "-i", "captions.srt",
                            "-filter_complex_threads", "1", "-filter_complex", ";".join(filters), "-map", "[vout]",
                            "-map", f"{len(clips)}:s:0", "-c:s", "mov_text", "-disposition:s:0", "0",
                            "-metadata:s:s:0", "language=zho", "-an", "-c:v", "libx264", "-preset", "medium", "-tune", "stillimage", "-crf", str(crf),
                            "-g", str(FPS * 10), "-threads", "4", "-movflags", "+faststart", str(video)],
                           cwd=tmp, check=True)
            if video.stat().st_size <= CDS_VIDEO_MAX_BYTES:
                break
        else:
            raise ValueError("成片超过 5 MiB，请按连续流程分卷或将重复场次移入图文报告，保留所有重要失败")
        duration = probe_duration(video)
        tol = max(0.5 / FPS, 0.06 * len(speed_segments) + 0.18) if speed_segments else 0.5 / FPS
        if abs(duration - track[-1]["endSec"]) > tol:
            raise ValueError("源片帧率或时长与字幕不符，请逐场核对")
        meta = dict(
            sizeBytes=video.stat().st_size,
            rawDurationSec=raw_total_sec,
            compactDurationSec=round(duration, 2),
            crf=crf,
            source=plan.get("source", ""),
            subtitles=track,
            chapters=chapters,
            burnedIn=(mode == "burned"),
            captionMode=mode,
            cardSec=card_sec,
            stageMatColor=STAGE_MAT_COLOR,
            idleMode="accelerate" if total_accelerated_count else "native",
            acceleratedIdleCount=total_accelerated_count,
            burnedAccelBadge=bool(coalesce_badge_windows(speed_segments)),
            speedSegments=speed_segments,
            freezeDetector=(
                "disabled"
                if not auto_accelerate_idle
                else ("freezedetect-fallback" if detector_degradations else "pixel-tblend")
            ),
            freezeDetectorDegraded=bool(detector_degradations),
            degradations=detector_degradations,
            crops=[run.get("crop") for run in plan["runs"]],
        )
        output.write_bytes(video.read_bytes())
        output.with_suffix(".meta.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--caption-mode", choices=["overlay", "burned"], default=None,
                        help="字幕模式：overlay（默认，1440x900 满幅+页面悬浮字幕+软字幕轨）或 burned（兼容旧 1440x1080 画内硬顶栏）")
    parser.add_argument("--card-sec", type=float, default=None,
                        help="可选：覆盖首尾卡片时长（0=直开播默认，或 2~10 秒）")
    parser.add_argument("--accelerate-idle", action="store_true", help="可选：开启超 1 秒闲置等待自动快进（默认关闭，维持全片原速稳定输出）")
    parser.add_argument("--no-accelerate-idle", action="store_true", help="保持全片原速（默认已关闭闲置快进，保留本参数以兼容旧命令）")
    args = parser.parse_args()
    try:
        plan_obj = json.loads(args.plan.read_text(encoding="utf-8"))
        if args.card_sec is not None:
            plan_obj["cardSec"] = args.card_sec
        render(
            plan_obj,
            args.output,
            auto_accelerate_idle=bool(args.accelerate_idle and not args.no_accelerate_idle),
            caption_mode=args.caption_mode,
        )
    except (KeyError, TypeError, ValueError, OSError, subprocess.CalledProcessError) as exc:
        parser.error(str(exc))
