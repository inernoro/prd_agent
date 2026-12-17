#!/usr/bin/env python3
"""统一视觉验收录屏剪辑与转码器（内置亚秒级去静止压缩与环境能力自适应降级）。

核心职责：
1. 自动探测当前机器是否具备 ffmpeg / ffprobe / libx264 能力；缺失时返回结构化降级原因而非崩溃。
2. 默认启用 freezedetect 静止帧压缩：任何超过 max_static（默认 0.85s，确保成品绝不超过 1.0s）的
   无意义静止等待段自动裁切保留前 keep_static（默认 0.42s），除非落入显式豁免的 preserve 区间。
3. 同步重映射步骤章节时间戳（video-timeline.json -> <output>.meta.json），供报告首屏常驻播放器一键跳步。
4. 保持对既有 `--clip FILE START END` 多段拼接参数的 100% 向后兼容，同时支持 `--input FILE` 单文件直转。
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
    """根据静止区间与豁免窗口计算保留的时间片 [(s, e), ...] 与裁掉的静止段数量。

    纯函数：单测可直接验证任意长静止帧均被压缩至 <= max_static（默认保留 0.42s），
    而显式声明的 preserve_ranges（如需要观察倒计时/停留态的场景）完整保留。
    """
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
    """将原始录屏秒数映射为裁去静止等待后的新视频秒数。"""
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


def compact_and_transcode(
    clips: list[tuple[Path, float, float]],
    output: Path,
    *,
    auto_compact: bool = True,
    max_static: float = 0.85,
    keep_static: float = 0.42,
    preserve_ranges: list[tuple[float, float]] | None = None,
    chapters: list[dict] | None = None,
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
    filters = (
        "fps=24,scale=1280:800:force_original_aspect_ratio=decrease:force_divisible_by=2,"
        "pad=1280:800:(ow-iw)/2:(oh-ih)/2:color=0x121826,setsar=1,format=yuv420p"
    )

    total_raw_duration = 0.0
    total_trimmed_cuts = 0
    global_kept_for_first_clip: list[tuple[float, float]] = []

    segment_plan: list[tuple[Path, float, float]] = []
    for clip_idx, (source, clip_start, clip_len) in enumerate(clips):
        total_raw_duration += clip_len
        if auto_compact and clip_len > max_static:
            freezes = detect_freezes(
                source,
                clip_start,
                clip_len,
                min_freeze=min(0.68, max_static * 0.85),
                ffmpeg_bin=ffmpeg_bin,
            )
            local_preserve = preserve_ranges if clip_idx == 0 else None
            kept, cuts_count = compute_kept_intervals(
                clip_len,
                freezes,
                max_static=max_static,
                keep_static=keep_static,
                preserve_ranges=local_preserve,
            )
            total_trimmed_cuts += cuts_count
        else:
            kept = [(0.0, clip_len)]
        if clip_idx == 0:
            global_kept_for_first_clip = [(clip_start + s, clip_start + e) for s, e in kept]
        for seg_start, seg_end in kept:
            segment_plan.append((source, clip_start + seg_start, seg_end - seg_start))

    output.parent.mkdir(parents=True, exist_ok=True)
    for crf in ("27", "31", "35"):
        with tempfile.TemporaryDirectory(prefix="visual-video-") as temp:
            scratch = Path(temp)
            paths: list[str] = []
            for index, (source, seg_start, seg_len) in enumerate(segment_plan):
                target = scratch / f"{index:03d}.mp4"
                subprocess.run(
                    [
                        *ffmpeg_base,
                        "-ss",
                        f"{seg_start:.3f}",
                        "-i",
                        str(source),
                        "-t",
                        f"{seg_len:.3f}",
                        "-map",
                        "0:v:0",
                        "-an",
                        "-vf",
                        filters,
                        "-c:v",
                        "libx264",
                        "-preset",
                        "fast",
                        "-crf",
                        crf,
                        "-g",
                        "24",
                        "-threads",
                        "4",
                        str(target),
                    ],
                    check=True,
                )
                paths.append(f"file '{target.name}'")
            playlist = scratch / "playlist.txt"
            playlist.write_text("\n".join(paths) + "\n", encoding="ascii")
            candidate = scratch / "merged.mp4"
            subprocess.run(
                [
                    *ffmpeg_base,
                    "-y",
                    "-f",
                    "concat",
                    "-i",
                    str(playlist),
                    "-c",
                    "copy",
                    "-movflags",
                    "+faststart",
                    str(candidate),
                ],
                check=True,
            )
            size_bytes = candidate.stat().st_size
            if size_bytes <= CDS_VIDEO_MAX_BYTES or crf == "35":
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

    meta = {
        "output": str(output),
        "sizeBytes": output.stat().st_size,
        "rawDurationSec": round(total_raw_duration, 2),
        "compactDurationSec": round(compact_duration, 2),
        "trimmedStaticCount": total_trimmed_cuts,
        "maxStaticRunSec": round(max_static_observed, 3),
        "maxStaticBudgetSec": max_static,
        "chapters": remapped_chapters,
    }
    meta_path = output.with_suffix(".meta.json")
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    return meta


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--input",
        type=Path,
        help="单文件原始录屏（如 Playwright 生成的 walkthrough.webm），自动裁切静止帧并转码为 MP4",
    )
    parser.add_argument(
        "--clip",
        action="append",
        nargs=3,
        metavar=("FILE", "START", "END"),
        help="按顺序保留该区间，单位为秒，END 可写 end。可重复传入。",
    )
    parser.add_argument("--output", required=True, type=Path, help="Git 仓库外的新 MP4 文件")
    parser.add_argument("--timeline", type=Path, help="可选：harness 输出的 video-timeline.json（含步骤时间戳与静止豁免区间）")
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
        if args.timeline and args.timeline.is_file():
            tl = json.loads(args.timeline.read_text(encoding="utf-8"))
            for item in tl.get("preserveRanges") or []:
                preserve_ranges.append((float(item["startSec"]), float(item["endSec"])))
            chapters = list(tl.get("chapters") or [])

        meta = compact_and_transcode(
            clips,
            args.output,
            auto_compact=not args.no_auto_compact,
            max_static=args.max_static,
            keep_static=args.keep_static,
            preserve_ranges=preserve_ranges,
            chapters=chapters,
            overwrite=args.overwrite,
        )
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"无法生成录屏：{error}\n")

    print(meta["output"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
