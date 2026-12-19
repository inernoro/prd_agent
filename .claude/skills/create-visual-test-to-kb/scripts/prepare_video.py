#!/usr/bin/env python3
"""统一视觉验收录屏剪辑与转码器（内置去首段白闪、亚秒级去静止压缩、UI 文字锐化编码与环境降级）。

核心职责：
1. 自动探测当前机器是否具备 ffmpeg / ffprobe / libx264 能力；缺失时返回结构化降级原因而非崩溃。
2. 自动剥离浏览器新开 Context 时 `about:blank` 产生的首段纯白/纯黑无内容空白帧，彻底消灭开场与重播闪白。
3. 默认启用 freezedetect 静止帧压缩：任何超过 max_static（默认 0.85s，确保成品绝不超过 1.0s）的
   无意义静止等待段自动裁切保留前 keep_static（默认 0.42s），除非落入显式豁免的 preserve 区间。
4. 采用 1:1 原生分辨率（最高 1440x900，拒绝非整数缩放糊字）+ 单通 filter_complex trim/concat +
   CRF 20 起跳 `-tune stillimage` 编码，彻底消除分段拼接边界处的中文字体粗细呼吸闪烁。
5. 同步重映射步骤章节（chapters）与跨系统场景切换提示（sceneSwitches）时间戳至 `<output>.meta.json`。
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

CDS_VIDEO_MAX_BYTES = 5 * 1024 * 1024
FREEZE_START_RE = re.compile(r"freeze_start:\s*([0-9.]+)")
FREEZE_END_RE = re.compile(r"freeze_end:\s*([0-9.]+)")


def detect_video_capabilities() -> dict:
    """探测当前机器的 ffmpeg / ffprobe / libx264 转码能力，供优雅降级使用。"""
    ffmpeg_bin = shutil.which("ffmpeg")
    ffprobe_bin = shutil.which("ffprobe")
    if not ffmpeg_bin or not ffprobe_bin:
        missing = [name for name, path in (("ffmpeg", ffmpeg_bin), ("ffprobe", ffprobe_bin)) if not path]
        return {
            "available": False,
            "ffmpeg": ffmpeg_bin,
            "ffprobe": ffprobe_bin,
            "reason": f"当前运行环境未安装 {'/'.join(missing)}，已自动降级为关键帧截图视图",
        }
    try:
        enc = subprocess.run(
            [ffmpeg_bin, "-hide_banner", "-encoders"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
        if "libx264" not in (enc.stdout or ""):
            return {
                "available": False,
                "ffmpeg": ffmpeg_bin,
                "ffprobe": ffprobe_bin,
                "reason": "当前环境 ffmpeg 缺少 H.264 (libx264) 编码器，已自动降级为关键帧截图视图",
            }
    except OSError as exc:
        return {
            "available": False,
            "ffmpeg": ffmpeg_bin,
            "ffprobe": ffprobe_bin,
            "reason": f"当前环境无法启动 ffmpeg（{exc}），已自动降级为关键帧截图视图",
        }
    return {"available": True, "ffmpeg": ffmpeg_bin, "ffprobe": ffprobe_bin, "reason": ""}


def probe_duration(source: Path, ffprobe_bin: str = "ffprobe") -> float:
    out = subprocess.check_output(
        [
            ffprobe_bin,
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "csv=p=0",
            str(source),
        ],
        text=True,
    ).strip()
    duration = float(out)
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError(f"无法读取有效视频时长：{source}")
    return duration


def detect_leading_blank_end(
    source: Path,
    start: float,
    duration: float,
    *,
    ffmpeg_bin: str = "ffmpeg",
) -> float:
    """探测片段开头是否存在 Playwright about:blank 纯白/纯黑无内容帧，返回首个真实业务帧相对偏移秒数。"""
    probe_len = min(duration * 0.75, 8.0)
    if probe_len <= 0.15:
        return 0.0
    sample_fps = 12
    w, h = 160, 100
    frame_bytes = w * h
    proc = subprocess.run(
        [
            ffmpeg_bin,
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            f"{start:.3f}",
            "-t",
            f"{probe_len:.3f}",
            "-i",
            str(source),
            "-vf",
            f"fps={sample_fps},scale={w}:{h}",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "pipe:1",
        ],
        capture_output=True,
        check=False,
    )
    raw = proc.stdout or b""
    total_frames = len(raw) // frame_bytes
    if total_frames <= 1:
        return 0.0

    blank_frames = 0
    for idx in range(total_frames):
        chunk = raw[idx * frame_bytes : (idx + 1) * frame_bytes]
        mean = sum(chunk) / frame_bytes
        var = sum((px - mean) ** 2 for px in chunk) / frame_bytes
        std = math.sqrt(var)
        # 纯白 about:blank (mean > 236, std < 4.5) 或纯黑未渲染缓冲 (mean < 18, std < 4.5)
        if std < 4.5 and (mean > 236.0 or mean < 18.0):
            blank_frames = idx + 1
        else:
            break

    if blank_frames == 0:
        return 0.0
    # 多向前留半帧余量，确保切点后第 1 帧已经是完整上屏的业务底色而非纯白帧
    offset = min(duration - 0.12, (blank_frames + 0.35) / sample_fps)
    return round(max(0.0, offset), 3)


def detect_freezes(
    source: Path,
    start: float,
    duration: float,
    *,
    noise: float = 0.0025,
    min_freeze: float = 0.72,
    ffmpeg_bin: str = "ffmpeg",
) -> list[tuple[float, float]]:
    """返回相对于该片段起点 [0, duration] 的全部静止区间 [(fs, fe), ...]。"""
    proc = subprocess.run(
        [
            ffmpeg_bin,
            "-nostdin",
            "-hide_banner",
            "-ss",
            f"{start:.3f}",
            "-t",
            f"{duration:.3f}",
            "-i",
            str(source),
            "-vf",
            f"freezedetect=n={noise}:d={min_freeze:.3f}",
            "-an",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    log = (proc.stderr or "") + "\n" + (proc.stdout or "")
    freezes: list[tuple[float, float]] = []
    cur_start: float | None = None
    for line in log.splitlines():
        m_start = FREEZE_START_RE.search(line)
        if m_start:
            cur_start = max(0.0, min(duration, float(m_start.group(1))))
            continue
        m_end = FREEZE_END_RE.search(line)
        if m_end and cur_start is not None:
            fe = max(cur_start, min(duration, float(m_end.group(1))))
            if fe - cur_start >= min_freeze:
                freezes.append((cur_start, fe))
            cur_start = None
    if cur_start is not None and duration - cur_start >= min_freeze:
        freezes.append((cur_start, duration))
    return freezes


def compute_kept_intervals(
    duration: float,
    freezes: list[tuple[float, float]],
    *,
    max_static: float = 0.85,
    keep_static: float = 0.42,
    preserve_ranges: list[tuple[float, float]] | None = None,
    min_segment: float = 0.08,
) -> tuple[list[tuple[float, float]], int]:
    """根据静止区间与豁免窗口计算保留的时间片 [(s, e), ...] 与裁掉的静止段数量。"""
    if duration <= 0:
        return [], 0
    keep_static = max(0.12, min(keep_static, max_static))
    preserved = [
        (max(0.0, float(ps)), min(duration, float(pe)))
        for ps, pe in (preserve_ranges or [])
        if float(pe) > float(ps)
    ]

    def _overlaps_preserved(fs: float, fe: float) -> bool:
        return any(max(fs, ps) < min(fe, pe) for ps, pe in preserved)

    cuts: list[tuple[float, float]] = []
    for fs, fe in sorted(freezes):
        fs = max(0.0, min(duration, fs))
        fe = max(fs, min(duration, fe))
        if fe - fs <= max_static:
            continue
        if _overlaps_preserved(fs, fe):
            continue
        cut_start = fs + keep_static
        if fe - cut_start >= min_segment:
            cuts.append((cut_start, fe))

    if not cuts:
        return [(0.0, duration)], 0

    merged_cuts: list[tuple[float, float]] = []
    for cs, ce in cuts:
        if merged_cuts and cs <= merged_cuts[-1][1] + 0.02:
            merged_cuts[-1] = (merged_cuts[-1][0], max(merged_cuts[-1][1], ce))
        else:
            merged_cuts.append((cs, ce))

    kept: list[tuple[float, float]] = []
    cursor = 0.0
    for cs, ce in merged_cuts:
        if cs - cursor >= min_segment:
            kept.append((cursor, cs))
        cursor = max(cursor, ce)
    if duration - cursor >= min_segment:
        kept.append((cursor, duration))
    if not kept:
        kept = [(0.0, min(duration, keep_static))]
    return kept, len(merged_cuts)


def remap_timestamp(raw_sec: float, kept_intervals: list[tuple[float, float]]) -> float:
    """将原始录屏秒数映射为裁去空白与静止等待后的新视频秒数。"""
    if not kept_intervals:
        return 0.0
    acc = 0.0
    for start, end in kept_intervals:
        if raw_sec <= start:
            return round(acc, 2)
        if raw_sec <= end:
            return round(acc + (raw_sec - start), 2)
        acc += end - start
    return round(acc, 2)


def clip_spec(raw: list[str], ffprobe_bin: str = "ffprobe") -> tuple[Path, float, float]:
    file_name, start_value, end_value = raw
    source = Path(file_name).resolve(strict=True)
    if not source.is_file():
        raise ValueError(f"录屏输入不是文件：{file_name}")
    duration = probe_duration(source, ffprobe_bin=ffprobe_bin)
    start = float(start_value)
    end = duration if end_value == "end" else float(end_value)
    if not all(map(math.isfinite, (start, end, duration))) or not 0 <= start < end <= duration:
        raise ValueError(f"区间须满足 0 <= START < END <= {duration:.3f} 秒：{file_name}")
    return source, start, end - start


def _is_inside_git_repo(target: Path) -> bool:
    repo = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
    ).stdout.strip()
    if not repo:
        return False
    try:
        return target.resolve().is_relative_to(Path(repo).resolve())
    except ValueError:
        return False


def _build_single_pass_filter_complex(
    clips_segments: list[tuple[int, float, float]],
) -> str:
    """构造帧级精确的单通 trim + concat + 1:1 像素对齐滤镜图，彻底杜绝分段重编码导致的字重呼吸闪烁。"""
    parts: list[str] = []
    labels: list[str] = []
    for idx, (input_idx, seg_start, seg_end) in enumerate(clips_segments):
        lbl = f"v{idx}"
        parts.append(
            f"[{input_idx}:v]trim=start={seg_start:.3f}:end={seg_end:.3f},setpts=PTS-STARTPTS,"
            "scale='min(1440,iw)':'min(900,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"setsar=1,format=yuv420p[{lbl}]"
        )
        labels.append(f"[{lbl}]")
    if len(labels) == 1:
        parts.append(f"{labels[0]}fps=24[vout]")
    else:
        parts.append(f"{''.join(labels)}concat=n={len(labels)}:v=1:a=0,fps=24[vout]")
    return ";".join(parts)


MIN_CUE_LEAD_SEC = 0.8


class CueTimingError(ValueError):
    """时间轴需要修正，不能作为缺少编码器降级。"""


def check_action_timing(cues, action_times):
    """每次真实操作都要落在提前显示的操作提示内。结果截图不能代替预告。"""
    intents = [c for c in cues if c.get("phase") == "intent"]
    for cue in intents:
        if "actionSec" in cue and not (cue["startSec"] + MIN_CUE_LEAD_SEC - 1e-6
                                       <= cue["actionSec"] <= cue["endSec"]):
            raise CueTimingError(f'{cue["startSec"]:g} 秒的操作提示被裁短，请保留操作前的阅读时间。')
    for at in action_times:
        if not any(c["startSec"] + MIN_CUE_LEAD_SEC - 1e-6 <= at <= c["endSec"] for c in intents):
            raise CueTimingError(f"{at:g} 秒的操作缺少提前提示，请用 stepClick 或 withActionCue 录制。")


def compact_and_transcode(
    clips: list[tuple[Path, float, float]],
    output: Path,
    *,
    auto_compact: bool = True,
    strip_leading_blank: bool = True,
    max_static: float = 0.85,
    keep_static: float = 0.42,
    preserve_ranges: list[tuple[float, float]] | None = None,
    chapters: list[dict] | None = None,
    scene_switches: list[dict] | None = None,
    subtitles: list[dict] | None = None,
    action_times: list[float] | None = None,
    overwrite: bool = False,
) -> dict:
    """核心剪辑与转码管线：可供 CLI 与 archive_report.py / harness 共同调用。"""
    output = output.resolve()
    if output.suffix.lower() != ".mp4" or _is_inside_git_repo(output):
        raise ValueError("输出须为 Git 仓库外的 MP4 文件")
    if output.exists() and not overwrite:
        raise ValueError("输出已存在，请使用新路径或显式开启覆盖")

    caps = detect_video_capabilities()
    if not caps["available"]:
        raise RuntimeError(caps["reason"])
    ffmpeg_bin = caps["ffmpeg"]
    ffprobe_bin = caps["ffprobe"]
    ffmpeg_base = [ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "error"]

    total_raw_duration = 0.0
    total_trimmed_cuts = 0
    leading_blank_trimmed_sec = 0.0
    global_kept_for_first_clip: list[tuple[float, float]] = []

    unique_inputs: list[Path] = []
    input_index_map: dict[Path, int] = {}
    clips_segments: list[tuple[int, float, float]] = []

    for clip_idx, (source, clip_start, clip_len) in enumerate(clips):
        total_raw_duration += clip_len
        if source not in input_index_map:
            input_index_map[source] = len(unique_inputs)
            unique_inputs.append(source)
        in_idx = input_index_map[source]

        eff_start = clip_start
        eff_len = clip_len
        if strip_leading_blank and clip_idx == 0:
            blank_off = detect_leading_blank_end(source, clip_start, clip_len, ffmpeg_bin=ffmpeg_bin)
            if 0.0 < blank_off < clip_len - 0.15:
                leading_blank_trimmed_sec = blank_off
                eff_start = clip_start + blank_off
                eff_len = clip_len - blank_off

        if auto_compact and eff_len > max_static:
            freezes = detect_freezes(
                source,
                eff_start,
                eff_len,
                min_freeze=min(0.68, max_static * 0.85),
                ffmpeg_bin=ffmpeg_bin,
            )
            local_preserve = (
                [(max(0.0, ps - (eff_start - clip_start)), max(0.0, pe - (eff_start - clip_start))) for ps, pe in (preserve_ranges or [])]
                if clip_idx == 0 and preserve_ranges
                else None
            )
            kept, cuts_count = compute_kept_intervals(
                eff_len,
                freezes,
                max_static=max_static,
                keep_static=keep_static,
                preserve_ranges=local_preserve,
            )
            total_trimmed_cuts += cuts_count
        else:
            kept = [(0.0, eff_len)]

        if clip_idx == 0:
            global_kept_for_first_clip = [(eff_start + s, eff_start + e) for s, e in kept]
        for seg_start, seg_end in kept:
            clips_segments.append((in_idx, eff_start + seg_start, eff_start + seg_end))

    # 在写出 MP4 之前用成片时间检查。首屏裁白、去静帧或下一步字幕都可能吞掉预告。
    def mapped(t):
        return remap_timestamp(float(t), global_kept_for_first_clip)

    intents = []
    for cue in subtitles or []:
        if cue.get("phase") != "intent" or not str(cue.get("text") or "").strip():
            continue
        if cue.get("rawActionSec") is not None:
            intents.append(dict(phase="intent", startSec=mapped(cue["rawStartSec"]),
                                actionSec=mapped(cue["rawActionSec"]), endSec=mapped(cue["rawEndSec"])))
    mapped_actions = [mapped(t) for t in action_times or []]
    check_action_timing(intents, mapped_actions)
    filter_complex = _build_single_pass_filter_complex(clips_segments)
    input_args: list[str] = []
    for src in unique_inputs:
        input_args.extend(["-i", str(src)])

    output.parent.mkdir(parents=True, exist_ok=True)
    # 首选 CRF 20 + tune stillimage 保证 12-14px 中文字体笔画如静态图般锐利且无 I/P 帧呼吸感；仅在超 5 MiB 时逐级放宽。
    chosen_crf = "20"
    for crf in ("20", "24", "28", "32"):
        chosen_crf = crf
        with tempfile.TemporaryDirectory(prefix="visual-video-") as temp:
            candidate = Path(temp) / "merged.mp4"
            subprocess.run(
                [
                    *ffmpeg_base,
                    "-y",
                    *input_args,
                    "-filter_complex",
                    filter_complex,
                    "-map",
                    "[vout]",
                    "-an",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "medium",
                    "-tune",
                    "stillimage",
                    "-crf",
                    crf,
                    "-g",
                    "96",
                    "-movflags",
                    "+faststart",
                    "-threads",
                    "4",
                    str(candidate),
                ],
                check=True,
            )
            size_bytes = candidate.stat().st_size
            if size_bytes <= CDS_VIDEO_MAX_BYTES or crf == "32":
                shutil.copy2(candidate, output)
                break

    compact_duration = probe_duration(output, ffprobe_bin=ffprobe_bin)
    post_freezes = detect_freezes(
        output,
        0.0,
        compact_duration,
        min_freeze=0.5,
        ffmpeg_bin=ffmpeg_bin,
    )
    remapped_preserve = [
        (
            remap_timestamp(ps, global_kept_for_first_clip),
            remap_timestamp(pe, global_kept_for_first_clip),
        )
        for ps, pe in (preserve_ranges or [])
    ]
    non_exempt_static = [
        round(fe - fs, 3)
        for fs, fe in post_freezes
        if not any(max(fs, ps) < min(fe, pe) for ps, pe in remapped_preserve)
    ]
    max_static_observed = max(non_exempt_static, default=0.0)

    remapped_chapters = []
    for ch in chapters or []:
        raw_t = float(ch.get("rawTimeSec") or ch.get("timeSec") or 0.0)
        remapped_chapters.append(
            {
                "name": ch.get("name") or "",
                "label": ch.get("label") or ch.get("caption") or ch.get("name") or "",
                "stepNo": ch.get("stepNo"),
                "timeSec": remap_timestamp(raw_t, global_kept_for_first_clip),
                "rawTimeSec": round(raw_t, 2),
                "anchor": ch.get("anchor") or "",
            }
        )

    remapped_switches = []
    for sw in scene_switches or []:
        raw_t = float(sw.get("rawTimeSec") or sw.get("timeSec") or 0.0)
        remapped_switches.append(
            {
                "timeSec": remap_timestamp(raw_t, global_kept_for_first_clip),
                "rawTimeSec": round(raw_t, 2),
                "system": str(sw.get("system") or "").strip(),
                "pageTitle": str(sw.get("pageTitle") or sw.get("title") or "").strip(),
                "url": str(sw.get("url") or "").strip(),
                "crossSystem": bool(sw.get("crossSystem", False)),
            }
        )

    remapped_subtitles: list[dict] = []
    for cue in subtitles or []:
        text = str(cue.get("text") or "").strip()
        if not text:
            continue
        raw_s = float(cue.get("rawStartSec") if cue.get("rawStartSec") is not None else (cue.get("startSec") or 0.0))
        raw_e_val = cue.get("rawEndSec") if cue.get("rawEndSec") is not None else cue.get("endSec")
        s_sec = remap_timestamp(raw_s, global_kept_for_first_clip)
        e_sec = (
            remap_timestamp(float(raw_e_val), global_kept_for_first_clip)
            if raw_e_val is not None
            else min(round(compact_duration, 2), round(s_sec + 1.25, 2))
        )
        entry: dict = {
            "phase": "verify" if str(cue.get("phase") or "") == "verify" else "intent",
            "badge": str(cue.get("badge") or ("重点核验" if cue.get("phase") == "verify" else "即将操作")).strip(),
            "text": text,
            "startSec": round(max(0.0, min(compact_duration, s_sec)), 2),
            "endSec": round(max(0.0, min(compact_duration, e_sec)), 2),
            "rawStartSec": round(raw_s, 2),
            "status": str(cue.get("status") or "pass"),
        }
        if entry["phase"] == "intent" and cue.get("rawActionSec") is not None:
            entry["actionSec"] = mapped(cue["rawActionSec"])
        if cue.get("stepNo") is not None:
            entry["stepNo"] = cue.get("stepNo")
        if cue.get("shotName"):
            entry["shotName"] = str(cue.get("shotName")).strip()
        if isinstance(cue.get("marks"), list) and cue.get("marks"):
            entry["marks"] = cue["marks"]
        remapped_subtitles.append(entry)

    # 若旧版录屏未采集显式 subtitles，自动从章节信息合成可读讲解轨，确保 100% 向后兼容
    if not remapped_subtitles and remapped_chapters:
        for idx, ch in enumerate(remapped_chapters):
            s_sec = float(ch.get("timeSec") or 0.0)
            next_s = (
                float(remapped_chapters[idx + 1].get("timeSec") or compact_duration)
                if idx + 1 < len(remapped_chapters)
                else compact_duration
            )
            remapped_subtitles.append(
                {
                    "phase": "verify",
                    "badge": f"步骤 {idx + 1} · 重点核验",
                    "text": str(ch.get("label") or ch.get("name") or f"步骤 {idx + 1}"),
                    "startSec": round(max(0.0, s_sec), 2),
                    "endSec": round(min(compact_duration, max(s_sec + 0.9, next_s)), 2),
                    "shotName": str(ch.get("name") or ""),
                    "status": "pass",
                }
            )

    # 归一化相邻字幕时间窗：既不重叠闪烁，也保证每条讲解具备至少 ~0.75s 的人类可读驻留窗口
    remapped_subtitles.sort(key=lambda item: (item["startSec"], 0 if item["phase"] == "intent" else 1))
    for idx, item in enumerate(remapped_subtitles):
        next_start = (
            remapped_subtitles[idx + 1]["startSec"]
            if idx + 1 < len(remapped_subtitles)
            else round(compact_duration, 2)
        )
        min_end = min(round(compact_duration, 2), round(item["startSec"] + 0.75, 2))
        target_end = max(item["endSec"], min_end)
        if idx + 1 < len(remapped_subtitles) and next_start > item["startSec"] + 0.25:
            target_end = min(target_end, next_start)
        item["endSec"] = round(max(item["startSec"] + 0.2, min(compact_duration, target_end)), 2)
    check_action_timing(remapped_subtitles, mapped_actions)

    meta = {
        "output": str(output),
        "sizeBytes": output.stat().st_size,
        "crf": int(chosen_crf),
        "rawDurationSec": round(total_raw_duration, 2),
        "compactDurationSec": round(compact_duration, 2),
        "leadingBlankTrimmedSec": leading_blank_trimmed_sec,
        "trimmedStaticCount": total_trimmed_cuts,
        "maxStaticRunSec": round(max_static_observed, 3),
        "maxStaticBudgetSec": max_static,
        "chapters": remapped_chapters,
        "sceneSwitches": remapped_switches,
        "subtitles": remapped_subtitles,
    }
    meta_path = output.with_suffix(".meta.json")
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    return meta


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--input",
        type=Path,
        help="单文件原始录屏（如 Playwright 生成的 walkthrough.webm），自动裁切空白与静止帧并转码为 MP4",
    )
    parser.add_argument(
        "--clip",
        action="append",
        nargs=3,
        metavar=("FILE", "START", "END"),
        help="按顺序保留该区间，单位为秒，END 可写 end。可重复传入。",
    )
    parser.add_argument("--output", required=True, type=Path, help="Git 仓库外的新 MP4 文件")
    parser.add_argument("--timeline", type=Path, help="可选：harness 输出的 video-timeline.json（含步骤时间戳、跨系统场景切换与静止豁免）")
    parser.add_argument(
        "--preserve",
        action="append",
        nargs=2,
        type=float,
        metavar=("START", "END"),
        help="显式保留需要静止观察的时间区间（秒），不被自动去静止裁掉",
    )
    parser.add_argument("--max-static", type=float, default=0.85, help="允许保留的最大连续静止秒数（默认 0.85s，确保 < 1.0s）")
    parser.add_argument("--keep-static", type=float, default=0.42, help="超长静止段裁切后保留的停顿秒数（默认 0.42s）")
    parser.add_argument("--no-auto-compact", action="store_true", help="关闭自动去静止帧裁切（仅按原区间转码）")
    parser.add_argument("--keep-leading-blank", action="store_true", help="不自动剥离首段纯白/纯黑无内容帧")
    parser.add_argument("--overwrite", action="store_true", help="允许覆盖已有输出文件")
    parser.add_argument("--probe-capabilities", action="store_true", help="仅探测环境录屏转码能力并输出 JSON")
    args = parser.parse_args(argv)

    if args.probe_capabilities:
        print(json.dumps(detect_video_capabilities(), ensure_ascii=False))
        return 0

    if not args.input and not args.clip:
        parser.error("必须提供 --input <录屏文件> 或至少一组 --clip FILE START END")

    caps = detect_video_capabilities()
    if not caps["available"]:
        parser.exit(2, f"环境不支持视频转码（可降级）：{caps['reason']}\n")

    ffprobe_bin = caps["ffprobe"]
    try:
        clips: list[tuple[Path, float, float]] = []
        if args.input:
            src = args.input.resolve(strict=True)
            dur = probe_duration(src, ffprobe_bin=ffprobe_bin)
            clips.append((src, 0.0, dur))
        for raw in args.clip or []:
            clips.append(clip_spec(raw, ffprobe_bin=ffprobe_bin))

        preserve_ranges: list[tuple[float, float]] = [
            (float(s), float(e)) for s, e in (args.preserve or [])
        ]
        chapters: list[dict] = []
        scene_switches: list[dict] = []
        subtitles: list[dict] = []
        action_times = []
        if args.timeline and args.timeline.is_file():
            tl = json.loads(args.timeline.read_text(encoding="utf-8"))
            for item in tl.get("preserveRanges") or []:
                preserve_ranges.append((float(item["startSec"]), float(item["endSec"])))
            chapters = list(tl.get("chapters") or [])
            scene_switches = list(tl.get("sceneSwitches") or [])
            subtitles = list(tl.get("subtitles") or [])
            action_times = list(tl.get("actionTimes") or [])

        meta = compact_and_transcode(
            clips,
            args.output,
            auto_compact=not args.no_auto_compact,
            strip_leading_blank=not args.keep_leading_blank,
            max_static=args.max_static,
            keep_static=args.keep_static,
            preserve_ranges=preserve_ranges,
            chapters=chapters,
            scene_switches=scene_switches,
            subtitles=subtitles,
            action_times=action_times,
            overwrite=args.overwrite,
        )
    except CueTimingError as error:
        parser.exit(3, f"录屏字幕时序不合格：{error}\n")
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"无法生成录屏：{error}\n")

    print(meta["output"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
