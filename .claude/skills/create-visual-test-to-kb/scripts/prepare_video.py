#!/usr/bin/env python3
"""统一视觉验收录屏剪辑与转码器（内置去首段白闪、超 1 秒闲置快进与加速徽标、UI 文字锐化编码与环境降级）。

核心职责：
1. 自动探测当前机器是否具备 ffmpeg / ffprobe / libx264 能力；缺失时返回结构化降级原因而非崩溃。
2. 自动剥离浏览器新开 Context 时 `about:blank` 产生的首段纯白/纯黑无内容空白帧，彻底消灭开场与重播闪白。
3. 默认启用 freezedetect 闲置快进（idle_mode="accelerate"，兼容旧模式 "trim"）：任何超过 max_static
   （默认 0.85s，确保成品绝不超过 1.0s 静止等待）的无意义闲置等待段，保留短暂起势停顿后自动以 6x+ 快进，
   并在画面右上角烧录高对比度 `>> 快进 Nx` 提示徽标，同时输出 speedSegments 供播放器底部进度条联动高亮。
4. 采用 1:1 原生分辨率（最高 1440x900，拒绝非整数缩放糊字）+ 单通 filter_complex trim/setpts/concat +
   CRF 20 起跳 `-tune stillimage` 编码，彻底消除分段拼接边界处的中文字体粗细呼吸闪烁。
5. 同步重映射步骤章节（chapters）、字幕（subtitles）、跨系统场景切换提示（sceneSwitches）与闲置快进区间
   （speedSegments）至 `<output>.meta.json`。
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
_ASS_FILTER_CACHE: dict[str, bool] = {}


def format_speed_rate(rate: float) -> str:
    """将快进倍率格式化为简洁无冗余小数形式（如 6x / 4.5x / 12x）。"""
    val = round(float(rate), 1)
    if abs(val - round(val)) < 1e-6:
        return f"{int(round(val))}x"
    return f"{val:g}x"


def has_ass_filter(ffmpeg_bin: str = "ffmpeg") -> bool:
    """探测当前 ffmpeg 是否内置 libass 字幕烧录滤镜，缺失时自动降级为仅网页层徽标。"""
    if ffmpeg_bin in _ASS_FILTER_CACHE:
        return _ASS_FILTER_CACHE[ffmpeg_bin]
    try:
        proc = subprocess.run(
            [ffmpeg_bin, "-hide_banner", "-filters"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
        ok = bool(re.search(r"(?:^|\s)ass\s+V->V", proc.stdout or "", re.M))
    except OSError:
        ok = False
    _ASS_FILTER_CACHE[ffmpeg_bin] = ok
    return ok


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


def _probe_source_fps(source: Path, ffprobe_bin: str = "ffprobe") -> int:
    """探测源视频帧率并向上取整至 [24, 60] 整数区间，确保探测阶段绝不低于原片帧率而丢弃单帧闪屏。"""
    try:
        raw = subprocess.check_output(
            [
                ffprobe_bin,
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=r_frame_rate",
                "-of",
                "csv=p=0",
                str(source),
            ],
            text=True,
            timeout=8,
        ).strip().splitlines()[0]
        if "/" in raw:
            num_s, den_s = raw.split("/", 1)
            fps_val = float(num_s) / max(1.0, float(den_s))
        else:
            fps_val = float(raw)
        if math.isfinite(fps_val) and 1.0 <= fps_val <= 120.0:
            return max(24, min(60, int(math.ceil(fps_val))))
    except Exception:
        pass
    return 25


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


def _detect_freezes_ffmpeg_fallback(
    source: Path,
    start: float,
    duration: float,
    *,
    noise: float = 0.0002,
    min_freeze: float = 0.72,
    ffmpeg_bin: str = "ffmpeg",
) -> list[tuple[float, float]]:
    """备用回退：当精简版 ffmpeg 缺少 tblend/lut 时退回高灵敏度 freezedetect。"""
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
    if proc.returncode != 0:
        err_tail = (proc.stderr or "").strip()[-400:]
        raise RuntimeError(
            f"freezedetect 回退探测失败（exitCode={proc.returncode}）：{err_tail or '无 stderr 输出'}"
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


def detect_freezes(
    source: Path,
    start: float,
    duration: float,
    *,
    noise: float = 0.0025,
    min_freeze: float = 0.72,
    ffmpeg_bin: str = "ffmpeg",
    ffprobe_bin: str | None = None,
    sample_fps: int | None = None,
    pixel_diff_threshold: int = 12,
    min_changed_pixels: int = 4,
    detector: str = "pixel-tblend",
    status_out: dict | None = None,
) -> list[tuple[float, float]]:
    """静止区间探测：默认 trim 路径采用全 FFmpeg 内置的 freezedetect（稳态零依赖）；显式加速模式启用流式原帧率 tblend 像素帧差。

    改进要点：
    1. `detector="freezedetect"` 直接调用内置 freezedetect，不依赖 tblend/lut 扩展滤镜，适配精简版 Linux/Docker FFmpeg；
    2. `detector="pixel-tblend"` 按原片帧率（24~60fps）做逐帧流式（每帧 64KB）像素帧差，保护小鼠标与单帧闪屏；
    3. `pixel-tblend` 失败降级时保留 stderr 原因、打印可观测告警并写入结构化 status_out，杜绝静默降级。
    """
    if duration <= 0:
        if status_out is not None:
            status_out.update(
                {
                    "detector": detector,
                    "degraded": False,
                    "reason": "",
                    "exitCode": 0,
                    "stderr": "",
                    "sampleFps": 0,
                    "framesAnalyzed": 0,
                }
            )
        return []
    if detector == "freezedetect":
        freezes = _detect_freezes_ffmpeg_fallback(
            source,
            start,
            duration,
            noise=min(noise, 0.0002),
            min_freeze=min_freeze,
            ffmpeg_bin=ffmpeg_bin,
        )
        if status_out is not None:
            status_out.update(
                {
                    "detector": "freezedetect",
                    "degraded": False,
                    "reason": "",
                    "exitCode": 0,
                    "stderr": "",
                    "sampleFps": 0,
                    "framesAnalyzed": 0,
                }
            )
        return freezes
    if sample_fps is None:
        probe_bin = ffprobe_bin or shutil.which("ffprobe") or "ffprobe"
        eff_fps = _probe_source_fps(source, ffprobe_bin=probe_bin)
    else:
        eff_fps = max(1, int(sample_fps))

    w, h = 320, 200
    frame_bytes = w * h
    vf = (
        f"fps={eff_fps},scale={w}:{h},format=gray,"
        f"tblend=all_mode=difference,"
        f"lut=y='if(gte(val,{int(pixel_diff_threshold)}),255,0)'"
    )
    freezes: list[tuple[float, float]] = []
    cur_start_idx: int | None = None
    total_frames = 0
    stderr_tail = ""
    with tempfile.TemporaryFile(mode="w+b") as err_fp:
        proc = subprocess.Popen(
            [
                ffmpeg_bin,
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{start:.3f}",
                "-t",
                f"{duration:.3f}",
                "-i",
                str(source),
                "-vf",
                vf,
                "-an",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "gray",
                "pipe:1",
            ],
            stdout=subprocess.PIPE,
            stderr=err_fp,
        )
        try:
            assert proc.stdout is not None
            while True:
                chunk = proc.stdout.read(frame_bytes)
                if len(chunk) < frame_bytes:
                    break
                changed = chunk.count(255)
                is_static = changed < min_changed_pixels
                if is_static:
                    if cur_start_idx is None:
                        cur_start_idx = total_frames
                elif cur_start_idx is not None:
                    fs = cur_start_idx / eff_fps
                    fe = min(duration, total_frames / eff_fps)
                    if fe - fs >= min_freeze:
                        freezes.append((round(fs, 3), round(fe, 3)))
                    cur_start_idx = None
                total_frames += 1
            if cur_start_idx is not None:
                fs = cur_start_idx / eff_fps
                fe = min(duration, (total_frames + 1) / eff_fps)
                if fe - fs >= min_freeze:
                    freezes.append((round(fs, 3), round(fe, 3)))
        except Exception:
            proc.kill()
            raise
        finally:
            if proc.stdout is not None:
                proc.stdout.close()
            rc = proc.wait()
        err_fp.seek(0, 2)
        err_size = err_fp.tell()
        err_fp.seek(max(0, err_size - 2048))
        stderr_tail = err_fp.read().decode("utf-8", errors="replace").strip()

    if rc != 0 or total_frames < 2:
        reason = f"pixel-tblend 探测异常（exitCode={rc}, frames={total_frames}）"
        if stderr_tail:
            reason += f"：{stderr_tail[-400:]}"
        print(
            f"[WARN][freeze-detector-degraded] {reason}；已降级为 freezedetect 回退",
            file=sys.stderr,
        )
        fallback_freezes = _detect_freezes_ffmpeg_fallback(
            source,
            start,
            duration,
            noise=min(noise, 0.0002),
            min_freeze=min_freeze,
            ffmpeg_bin=ffmpeg_bin,
        )
        if status_out is not None:
            status_out.update(
                {
                    "detector": "freezedetect-fallback",
                    "degraded": True,
                    "reason": reason,
                    "exitCode": int(rc),
                    "stderr": stderr_tail[-400:],
                    "sampleFps": eff_fps,
                    "framesAnalyzed": total_frames,
                }
            )
        return fallback_freezes
    if status_out is not None:
        status_out.update(
            {
                "detector": "pixel-tblend",
                "degraded": False,
                "reason": "",
                "exitCode": 0,
                "stderr": "",
                "sampleFps": eff_fps,
                "framesAnalyzed": total_frames,
            }
        )
    return freezes


def detect_freezes_with_status(
    source: Path,
    start: float,
    duration: float,
    **kwargs,
) -> tuple[list[tuple[float, float]], dict]:
    """返回 (静止区间列表, 结构化探测状态)，便于调用方直接识别并告警降级路径。"""
    status: dict = {}
    freezes = detect_freezes(source, start, duration, status_out=status, **kwargs)
    return freezes, status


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


def _subtract_ranges(
    span: tuple[float, float],
    exclusions: list[tuple[float, float]],
) -> list[tuple[float, float]]:
    """从单个区间 [s, e] 中扣除已合并的豁免区间，返回剩余非豁免子区间。"""
    s, e = span
    if e <= s:
        return []
    pieces: list[tuple[float, float]] = [(s, e)]
    for xs, xe in exclusions:
        next_pieces: list[tuple[float, float]] = []
        for ps, pe in pieces:
            if xe <= ps or xs >= pe:
                next_pieces.append((ps, pe))
                continue
            if xs > ps:
                next_pieces.append((ps, xs))
            if xe < pe:
                next_pieces.append((xe, pe))
        pieces = next_pieces
        if not pieces:
            break
    return pieces


def compute_accelerated_intervals(
    duration: float,
    freezes: list[tuple[float, float]],
    *,
    max_static: float = 0.85,
    keep_static: float = 0.35,
    accel_rate: float = 6.0,
    max_accel_span: float = 0.50,
    min_accel_span: float = 0.18,
    freeze_bridge_gap: float = 0.0,
    preserve_ranges: list[tuple[float, float]] | None = None,
    min_segment: float = 0.08,
) -> tuple[list[dict], int]:
    """将超过 max_static 的非豁免闲置等待段转为带倍率快进区间，确保人类观看无 >1s 干等且不碎闪。

    返回 (segments, accel_count)：
    - segments 完整覆盖 [0, duration]，每项含 start/end/rate/outStart/outEnd/savedSec；
    - 相邻间距 <= freeze_bridge_gap 且中间无豁免动作窗的静止段自动桥接为一段平滑快进，避免频繁启停闪烁。
    """
    if duration <= 0:
        return [], 0
    lead_keep = max(0.12, min(float(keep_static), float(max_static) * 0.62))
    base_rate = max(2.0, float(accel_rate))
    max_out = max(0.24, float(max_accel_span))
    min_out = max(0.10, min(float(min_accel_span), max_out))
    bridge_gap = max(0.0, float(freeze_bridge_gap))

    raw_preserved = sorted(
        (max(0.0, float(ps)), min(duration, float(pe)))
        for ps, pe in (preserve_ranges or [])
        if float(pe) > float(ps)
    )
    merged_preserved: list[tuple[float, float]] = []
    for ps, pe in raw_preserved:
        if merged_preserved and ps <= merged_preserved[-1][1] + 0.02:
            merged_preserved[-1] = (merged_preserved[-1][0], max(merged_preserved[-1][1], pe))
        else:
            merged_preserved.append((ps, pe))

    def _has_preserved_in_gap(g_start: float, g_end: float) -> bool:
        return any(max(g_start, ps) < min(g_end, pe) for ps, pe in merged_preserved)

    # 先将中间无豁免动作、仅隔极短光标/微抖动（<= bridge_gap）的相邻静止段合为一段，根治频繁一闪一闪
    clamped_freezes = sorted(
        (max(0.0, min(duration, float(fs))), max(0.0, min(duration, float(fe))))
        for fs, fe in freezes
        if float(fe) > float(fs)
    )
    bridged_freezes: list[tuple[float, float]] = []
    for fs_c, fe_c in clamped_freezes:
        if (
            bridged_freezes
            and fs_c - bridged_freezes[-1][1] <= bridge_gap
            and not _has_preserved_in_gap(bridged_freezes[-1][1], fs_c)
        ):
            bridged_freezes[-1] = (bridged_freezes[-1][0], max(bridged_freezes[-1][1], fe_c))
        else:
            bridged_freezes.append((fs_c, fe_c))

    accel_spans: list[tuple[float, float, float]] = []
    for fs_c, fe_c in bridged_freezes:
        for us, ue in _subtract_ranges((fs_c, fe_c), merged_preserved):
            if ue - us <= max_static:
                continue
            acc_s = us + lead_keep
            # 下一次鼠标/画面动起来之前预留 0.14s 原速起势锚点，让观众先看清光标位置再看它移动
            tail_keep = 0.14 if ue < duration - 0.15 else 0.0
            acc_e = max(acc_s, ue - tail_keep)
            idle_len = acc_e - acc_s
            if idle_len < max(min_segment, 0.25):
                continue
            eff_rate = base_rate
            if idle_len / eff_rate > max_out:
                eff_rate = idle_len / max_out
            if idle_len / eff_rate < min_out:
                eff_rate = max(2.0, idle_len / min_out)
            eff_rate = max(2.0, min(12.0, eff_rate))
            eff_rate = float(round(eff_rate)) if eff_rate >= 10.0 else round(eff_rate * 2.0) / 2.0
            if idle_len / eff_rate < min_segment:
                continue
            accel_spans.append((acc_s, acc_e, eff_rate))

    if not accel_spans:
        return [
            {
                "start": 0.0,
                "end": round(duration, 3),
                "rate": 1.0,
                "outStart": 0.0,
                "outEnd": round(duration, 3),
                "savedSec": 0.0,
            }
        ], 0

    merged_accel: list[tuple[float, float, float]] = []
    for as_, ae_, rt in sorted(accel_spans):
        if merged_accel and as_ <= merged_accel[-1][1] + 0.04:
            prev_s, prev_e, _ = merged_accel[-1]
            comb_e = max(prev_e, ae_)
            comb_len = comb_e - prev_s
            comb_rate = max(base_rate, comb_len / max_out)
            comb_rate = max(2.0, min(12.0, comb_rate))
            comb_rate = float(round(comb_rate)) if comb_rate >= 10.0 else round(comb_rate * 2.0) / 2.0
            merged_accel[-1] = (prev_s, comb_e, comb_rate)
        else:
            merged_accel.append((as_, ae_, rt))

    segments: list[dict] = []
    cursor = 0.0
    out_cursor = 0.0
    accel_count = 0

    def _push(s_val: float, e_val: float, rt_val: float) -> None:
        nonlocal out_cursor, accel_count
        if e_val - s_val < 0.03:
            return
        # 限制倍率（<= 12x）后若单段纯静止仍超出 max_out，仅截取 max_out 对应的快进切片，
        # 跳过其余像素完全一致的冗余静止帧，确保无论闲置 30s 还是 60s 输出都不超预算
        trim_end = e_val
        if rt_val > 1.05 and (e_val - s_val) / rt_val > max_out + 1e-6:
            trim_end = min(e_val, s_val + rt_val * max_out)
        out_dur = (trim_end - s_val) / rt_val
        if out_dur < 0.04:
            return
        if rt_val > 1.05:
            accel_count += 1
        item = {
            "start": round(s_val, 3),
            "end": round(trim_end, 3),
            "rate": float(rt_val),
            "outStart": round(out_cursor, 3),
            "outEnd": round(out_cursor + out_dur, 3),
            "savedSec": round(max(0.0, (e_val - s_val) - out_dur), 3),
        }
        if trim_end < e_val - 1e-3:
            item["rawEnd"] = round(e_val, 3)
        segments.append(item)
        out_cursor += out_dur

    for as_, ae_, rt in merged_accel:
        if as_ > cursor:
            _push(cursor, as_, 1.0)
        _push(as_, ae_, rt)
        cursor = max(cursor, ae_)
    if duration > cursor:
        _push(cursor, duration, 1.0)

    if not segments:
        return [
            {
                "start": 0.0,
                "end": round(duration, 3),
                "rate": 1.0,
                "outStart": 0.0,
                "outEnd": round(duration, 3),
                "savedSec": 0.0,
            }
        ], 0
    return segments, accel_count


def remap_timestamp_segments(raw_sec: float, segments: list[dict]) -> float:
    """将原始录屏秒数按分段变速表重映射为成片时间秒数。"""
    if not segments:
        return 0.0
    for seg in segments:
        s_val = float(seg["start"])
        e_val = float(seg["end"])
        raw_end = float(seg.get("rawEnd") or e_val)
        os_val = float(seg["outStart"])
        rate = max(0.01, float(seg.get("rate") or 1.0))
        if raw_sec <= s_val:
            return round(os_val, 2)
        if raw_sec <= e_val:
            return round(os_val + (raw_sec - s_val) / rate, 2)
        if raw_sec <= raw_end:
            return round(float(seg["outEnd"]), 2)
    return round(float(segments[-1]["outEnd"]), 2)


def _ass_time_cs(seconds: float) -> str:
    cs = max(0, round(float(seconds) * 100))
    return f"{cs // 360000}:{cs // 6000 % 60:02}:{cs // 100 % 60:02}.{cs % 100:02}"


def coalesce_badge_windows(
    speed_segments: list[dict],
    *,
    merge_gap_sec: float = 1.4,
    min_saved_sec: float = 1.5,
    min_display_sec: float = 0.80,
) -> list[dict]:
    """合并间隔过近的快进提示窗并过滤极短抖动，杜绝画面上加速提示一闪一闪。

    规则：
    - 两段快进在成片里相隔 <= merge_gap_sec 时合并为同一段平稳提示窗（持续柔和显示，不反复闪烁）；
    - 仅当该窗累计节省 >= min_saved_sec（真实明显闲置）时才显示提示，且最短驻留 >= min_display_sec。
    """
    valid = sorted(
        (
            {
                "startSec": float(seg.get("startSec") or 0.0),
                "endSec": float(seg.get("endSec") or 0.0),
                "rate": float(seg.get("rate") or 1.0),
                "savedSec": float(seg.get("savedSec") or 0.0),
            }
            for seg in (speed_segments or [])
            if float(seg.get("endSec") or 0.0) > float(seg.get("startSec") or 0.0)
            and float(seg.get("rate") or 1.0) > 1.05
        ),
        key=lambda item: item["startSec"],
    )
    if not valid:
        return []
    merged: list[dict] = []
    for item in valid:
        if merged and item["startSec"] - merged[-1]["endSec"] <= merge_gap_sec:
            prev = merged[-1]
            prev["endSec"] = max(prev["endSec"], item["endSec"])
            prev["savedSec"] = round(prev["savedSec"] + item["savedSec"], 2)
            # 用累计原时长 / 输出时长计算代表倍率，视觉更稳
            prev["rate"] = max(prev["rate"], item["rate"])
            prev["count"] += 1
        else:
            merged.append({**item, "count": 1})
    result: list[dict] = []
    for win in merged:
        if win["savedSec"] < min_saved_sec:
            continue
        s_val = round(win["startSec"], 2)
        e_val = round(max(win["endSec"], s_val + min_display_sec), 2)
        result.append(
            {
                "startSec": s_val,
                "endSec": e_val,
                "rate": win["rate"],
                "savedSec": win["savedSec"],
                "count": win["count"],
            }
        )
    return result


def build_accel_badge_ass(
    speed_segments: list[dict],
    *,
    play_res: tuple[int, int] = (1440, 900),
    pos_xy: tuple[int, int] | None = None,
) -> str:
    """生成烧录于视频右上角的柔和半透明深色快进提示（平滑淡入淡出 + 防闪烁合并，无刺眼高亮闪动）。"""
    px, py = pos_xy if pos_xy is not None else (play_res[0] - 24, 20)
    windows = coalesce_badge_windows(speed_segments)
    lines = [
        "[Script Info]",
        f"PlayResX: {play_res[0]}",
        f"PlayResY: {play_res[1]}",
        "WrapStyle: 2",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        # 柔和深灰半透明毛玻璃底（#111827 @ 78%）+ 柔白文字，淡入淡出 180ms，不刺眼、不抢画面主体
        "Style: Accel,Noto Sans CJK SC,22,&H00F1F5F9,&H00F1F5F9,&H38271811,&H40000000,0,0,0,0,100,100,0,0,3,7,0,9,24,24,20,1",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    for win in windows:
        r_txt = format_speed_rate(win["rate"])
        lines.append(
            f"Dialogue: 2,{_ass_time_cs(win['startSec'])},{_ass_time_cs(win['endSec'])},Accel,,0,0,0,,"
            f"{{\\an9\\pos({px},{py})\\fad(220,220)}}>> 快进 {r_txt}"
        )
    return "\n".join(lines) + "\n"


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
    clips_segments: list[tuple],
    *,
    ass_filename: str = "",
) -> str:
    """构造帧级精确的单通 trim/setpts + concat + 1:1 像素对齐滤镜图，支持分段变速与快进徽标烧录。"""
    parts: list[str] = []
    labels: list[str] = []
    for idx, seg in enumerate(clips_segments):
        if len(seg) == 4:
            input_idx, seg_start, seg_end, rate = seg
        else:
            input_idx, seg_start, seg_end = seg
            rate = 1.0
        lbl = f"v{idx}"
        setpts_expr = f"(PTS-STARTPTS)/{float(rate):.4f}" if float(rate) > 1.01 else "PTS-STARTPTS"
        parts.append(
            f"[{input_idx}:v]trim=start={seg_start:.3f}:end={seg_end:.3f},setpts={setpts_expr},"
            "scale='min(1440,iw)':'min(900,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"setsar=1,format=yuv420p[{lbl}]"
        )
        labels.append(f"[{lbl}]")
    ass_tail = f",ass={ass_filename}" if ass_filename else ""
    if len(labels) == 1:
        parts.append(f"{labels[0]}fps=24{ass_tail}[vout]")
    else:
        parts.append(f"{''.join(labels)}concat=n={len(labels)}:v=1:a=0,fps=24{ass_tail}[vout]")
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
    idle_mode: str = "trim",
    accel_rate: float = 6.0,
    max_accel_span: float = 0.50,
    burn_accel_badge: bool = True,
    strip_leading_blank: bool = True,
    max_static: float = 0.85,
    keep_static: float = 0.35,
    preserve_ranges: list[tuple[float, float]] | None = None,
    chapters: list[dict] | None = None,
    scene_switches: list[dict] | None = None,
    subtitles: list[dict] | None = None,
    action_times: list[float] | None = None,
    overwrite: bool = False,
) -> dict:
    """核心剪辑与转码管线：默认沿用稳定的静止裁切模式（trim），可选开启闲置快进与徽标模式（accelerate）。"""
    output = output.resolve()
    if output.suffix.lower() != ".mp4" or _is_inside_git_repo(output):
        raise ValueError("输出须为 Git 仓库外的 MP4 文件")
    if output.exists() and not overwrite:
        raise ValueError("输出已存在，请使用新路径或显式开启覆盖")
    if idle_mode not in ("accelerate", "trim"):
        raise ValueError(f"不支持的闲置处理模式：{idle_mode!r}（仅支持 accelerate 或 trim）")

    caps = detect_video_capabilities()
    if not caps["available"]:
        raise RuntimeError(caps["reason"])
    ffmpeg_bin = caps["ffmpeg"]
    ffprobe_bin = caps["ffprobe"]
    ffmpeg_base = [ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "error"]
    can_burn_badge = bool(burn_accel_badge) and has_ass_filter(ffmpeg_bin)

    total_raw_duration = 0.0
    total_trimmed_cuts = 0
    total_accelerated_count = 0
    leading_blank_trimmed_sec = 0.0
    global_segments_for_first_clip: list[dict] = []
    speed_segments: list[dict] = []
    detector_degradations: list[dict] = []
    used_freeze_detector = False
    cumulative_out_sec = 0.0

    unique_inputs: list[Path] = []
    input_index_map: dict[Path, int] = {}
    clips_segments: list[tuple[int, float, float, float]] = []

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

        local_preserve = (
            [(max(0.0, ps - (eff_start - clip_start)), max(0.0, pe - (eff_start - clip_start))) for ps, pe in (preserve_ranges or [])]
            if clip_idx == 0 and preserve_ranges
            else None
        )

        clip_segs: list[dict] = []
        active_detector = "pixel-tblend" if idle_mode == "accelerate" else "freezedetect"
        if auto_compact and eff_len > max_static:
            used_freeze_detector = True
            det_status: dict = {}
            freezes = detect_freezes(
                source,
                eff_start,
                eff_len,
                min_freeze=min(0.68, max_static * 0.85),
                ffmpeg_bin=ffmpeg_bin,
                ffprobe_bin=ffprobe_bin,
                detector=active_detector,
                status_out=det_status,
            )
            if det_status.get("degraded"):
                detector_degradations.append(
                    {"stage": "source-clip", "clipIndex": clip_idx, **det_status}
                )
            if idle_mode == "accelerate":
                clip_segs, acc_count = compute_accelerated_intervals(
                    eff_len,
                    freezes,
                    max_static=max_static,
                    keep_static=keep_static,
                    accel_rate=accel_rate,
                    max_accel_span=max_accel_span,
                    preserve_ranges=local_preserve,
                )
                total_accelerated_count += acc_count
                total_trimmed_cuts += acc_count
            else:
                kept, cuts_count = compute_kept_intervals(
                    eff_len,
                    freezes,
                    max_static=max_static,
                    keep_static=keep_static,
                    preserve_ranges=local_preserve,
                )
                total_trimmed_cuts += cuts_count
                out_acc = 0.0
                for s_val, e_val in kept:
                    dur_val = e_val - s_val
                    clip_segs.append(
                        {
                            "start": round(s_val, 3),
                            "end": round(e_val, 3),
                            "rate": 1.0,
                            "outStart": round(out_acc, 3),
                            "outEnd": round(out_acc + dur_val, 3),
                            "savedSec": 0.0,
                        }
                    )
                    out_acc += dur_val
        else:
            clip_segs = [
                {
                    "start": 0.0,
                    "end": round(eff_len, 3),
                    "rate": 1.0,
                    "outStart": 0.0,
                    "outEnd": round(eff_len, 3),
                    "savedSec": 0.0,
                }
            ]

        if clip_idx == 0:
            global_segments_for_first_clip = [
                {
                    "start": round(eff_start + float(seg["start"]), 3),
                    "end": round(eff_start + float(seg["end"]), 3),
                    **(
                        {"rawEnd": round(eff_start + float(seg["rawEnd"]), 3)}
                        if "rawEnd" in seg
                        else {}
                    ),
                    "rate": float(seg["rate"]),
                    "outStart": round(cumulative_out_sec + float(seg["outStart"]), 3),
                    "outEnd": round(cumulative_out_sec + float(seg["outEnd"]), 3),
                    "savedSec": float(seg.get("savedSec") or 0.0),
                }
                for seg in clip_segs
            ]
        for seg in clip_segs:
            rt = float(seg["rate"])
            abs_s = eff_start + float(seg["start"])
            abs_e = eff_start + float(seg["end"])
            abs_raw_e = eff_start + float(seg.get("rawEnd") or seg["end"])
            clips_segments.append((in_idx, abs_s, abs_e, rt))
            if rt > 1.05:
                speed_segments.append(
                    {
                        "startSec": round(cumulative_out_sec + float(seg["outStart"]), 2),
                        "endSec": round(cumulative_out_sec + float(seg["outEnd"]), 2),
                        "rawStartSec": round(abs_s, 2),
                        "rawEndSec": round(abs_raw_e, 2),
                        "rate": rt,
                        "savedSec": round(float(seg.get("savedSec") or 0.0), 2),
                        "label": "跳过闲置",
                        "burnedIn": bool(can_burn_badge),
                    }
                )
        if clip_segs:
            cumulative_out_sec += float(clip_segs[-1]["outEnd"])

    # 在写出 MP4 之前用成片时间检查。首屏裁白、闲置快进或下一步字幕都可能吞掉预告。
    def mapped(t):
        return remap_timestamp_segments(float(t), global_segments_for_first_clip)

    intents = []
    for cue in subtitles or []:
        if cue.get("phase") != "intent" or not str(cue.get("text") or "").strip():
            continue
        if cue.get("rawActionSec") is not None:
            intents.append(dict(phase="intent", startSec=mapped(cue["rawStartSec"]),
                                actionSec=mapped(cue["rawActionSec"]), endSec=mapped(cue["rawEndSec"])))
    mapped_actions = [mapped(t) for t in action_times or []]
    check_action_timing(intents, mapped_actions)

    badge_windows = coalesce_badge_windows(speed_segments) if speed_segments else []
    will_burn_accel = bool(badge_windows) and can_burn_badge
    badge_pos = None
    if will_burn_accel and unique_inputs:
        try:
            dims = subprocess.check_output(
                [ffprobe_bin, "-v", "error", "-select_streams", "v:0",
                 "-show_entries", "stream=width,height", "-of", "csv=p=0", str(unique_inputs[0])],
                text=True,
                timeout=8,
            ).strip().splitlines()[0]
            sw, sh = map(int, dims.split(","))
            # 1440x1080 等 4:3 硬字幕成片顶部 1/6 为字幕标题带，快进徽标下移至画面区右上角避开时钟
            if sw > 0 and sh / sw >= 0.72:
                badge_pos = (1416, 166)
        except Exception:
            pass
    ass_text = build_accel_badge_ass(speed_segments, pos_xy=badge_pos) if will_burn_accel else ""
    filter_complex = _build_single_pass_filter_complex(
        clips_segments,
        ass_filename="accel-badge.ass" if will_burn_accel else "",
    )
    input_args: list[str] = []
    for src in unique_inputs:
        input_args.extend(["-i", str(src)])

    output.parent.mkdir(parents=True, exist_ok=True)
    # 首选 CRF 20 + tune stillimage 保证 12-14px 中文字体笔画如静态图般锐利且无 I/P 帧呼吸感；仅在超 5 MiB 时逐级放宽。
    chosen_crf = "20"
    for crf in ("20", "24", "28", "32"):
        chosen_crf = crf
        with tempfile.TemporaryDirectory(prefix="visual-video-") as temp:
            if will_burn_accel:
                (Path(temp) / "accel-badge.ass").write_text(ass_text, encoding="utf-8")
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
                cwd=temp,
                check=True,
            )
            size_bytes = candidate.stat().st_size
            if size_bytes <= CDS_VIDEO_MAX_BYTES or crf == "32":
                shutil.copy2(candidate, output)
                break

    compact_duration = probe_duration(output, ffprobe_bin=ffprobe_bin)
    post_detector = "pixel-tblend" if idle_mode == "accelerate" else "freezedetect"
    if used_freeze_detector:
        post_det_status: dict = {}
        post_freezes = detect_freezes(
            output,
            0.0,
            compact_duration,
            min_freeze=0.5,
            ffmpeg_bin=ffmpeg_bin,
            ffprobe_bin=ffprobe_bin,
            detector=post_detector,
            status_out=post_det_status,
        )
        if post_det_status.get("degraded"):
            detector_degradations.append({"stage": "post-transcode", **post_det_status})
        remapped_preserve = [
            (
                mapped(ps),
                mapped(pe),
            )
            for ps, pe in (preserve_ranges or [])
        ]
        non_exempt_static = [
            round(fe - fs, 3)
            for fs, fe in post_freezes
            if not any(max(fs, ps) < min(fe, pe) for ps, pe in remapped_preserve)
        ]
        max_static_observed = max(non_exempt_static, default=0.0)
    else:
        max_static_observed = 0.0

    remapped_chapters = []
    for ch in chapters or []:
        raw_t = float(ch.get("rawTimeSec") or ch.get("timeSec") or 0.0)
        remapped_chapters.append(
            {
                "name": ch.get("name") or "",
                "label": ch.get("label") or ch.get("caption") or ch.get("name") or "",
                "stepNo": ch.get("stepNo"),
                "timeSec": mapped(raw_t),
                "rawTimeSec": round(raw_t, 2),
                "anchor": ch.get("anchor") or "",
            }
        )

    remapped_switches = []
    for sw in scene_switches or []:
        raw_t = float(sw.get("rawTimeSec") or sw.get("timeSec") or 0.0)
        remapped_switches.append(
            {
                "timeSec": mapped(raw_t),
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
        s_sec = mapped(raw_s)
        e_sec = (
            mapped(float(raw_e_val))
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
        "idleMode": idle_mode,
        "trimmedStaticCount": total_trimmed_cuts,
        "acceleratedIdleCount": total_accelerated_count,
        "burnedAccelBadge": will_burn_accel,
        "maxStaticRunSec": round(max_static_observed, 3),
        "maxStaticBudgetSec": max_static,
        "freezeDetector": (
            "disabled"
            if not used_freeze_detector
            else ("freezedetect-fallback" if detector_degradations else post_detector)
        ),
        "freezeDetectorDegraded": bool(detector_degradations),
        "degradations": detector_degradations,
        "chapters": remapped_chapters,
        "sceneSwitches": remapped_switches,
        "subtitles": remapped_subtitles,
        "speedSegments": speed_segments,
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
    parser.add_argument("--keep-static", type=float, default=0.35, help="超长闲置段保留的起势停顿秒数（默认 0.35s）")
    parser.add_argument("--idle-mode", choices=("accelerate", "trim"), default="trim", help="超 1s 闲置等待处理方式：trim 稳定裁切（默认）或 accelerate 快进并加徽标（可选）")
    parser.add_argument("--accel-rate", type=float, default=6.0, help="闲置等待默认快进倍率（默认 6x，超长闲置自动提速以守住单段上限）")
    parser.add_argument("--max-accel-span", type=float, default=0.50, help="单段闲置快进在成片中的最长驻留秒数（默认 0.50s）")
    parser.add_argument("--no-accel-badge", action="store_true", help="不在画面右上角烧录闲置快进提示徽标（仅输出 speedSegments 元数据）")
    parser.add_argument("--no-auto-compact", action="store_true", help="关闭自动闲置快进与去静止裁切（仅按原区间转码）")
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
            idle_mode=args.idle_mode,
            accel_rate=args.accel_rate,
            max_accel_span=args.max_accel_span,
            burn_accel_badge=not args.no_accel_badge,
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

    if meta.get("freezeDetectorDegraded"):
        print(
            f"[WARN][freeze-detector-degraded] 本次转码发生 {len(meta.get('degradations') or [])} 次静止探测降级，已写入 .meta.json 供归档门禁告警",
            file=sys.stderr,
        )
    print(meta["output"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
