#!/usr/bin/env python3
"""按指定区间拼接真实操作录屏，输出适合在 CDS HTML 中回放的 MP4。"""

import argparse
import math
from pathlib import Path
import subprocess
import tempfile


def clip_spec(raw):
    file_name, start_value, end_value = raw
    source = Path(file_name).resolve(strict=True)
    if not source.is_file():
        raise ValueError(f"录屏输入不是文件：{file_name}")
    duration = float(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "csv=p=0", str(source),
    ], text=True))
    start = float(start_value)
    end = duration if end_value == "end" else float(end_value)
    if not all(map(math.isfinite, (start, end, duration))) or not 0 <= start < end <= duration:
        raise ValueError(f"区间须满足 0 ≤ START < END ≤ {duration:.3f} 秒：{file_name}")
    return source, start, end - start


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clip", action="append", nargs=3, required=True, metavar=("FILE", "START", "END"),
                        help="按顺序保留该区间，单位为秒，END 可写 end。可重复传入。")
    parser.add_argument("--output", required=True, type=Path, help="Git 仓库外的新 MP4 文件")
    args = parser.parse_args()
    output = args.output.resolve()
    repo = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True,
    ).stdout.strip()
    if output.suffix.lower() != ".mp4" or (repo and output.is_relative_to(Path(repo).resolve())):
        parser.error("输出须为 Git 仓库外的 MP4 文件")
    if output.exists():
        parser.error("输出已存在，请使用新路径")

    ffmpeg = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error"]
    filters = (
        "fps=24,scale=1280:800:force_original_aspect_ratio=decrease:force_divisible_by=2,"
        "pad=1280:800:(ow-iw)/2:(oh-ih)/2:color=0x121826,setsar=1,format=yuv420p"
    )
    try:
        clips = [clip_spec(raw) for raw in args.clip]
        with tempfile.TemporaryDirectory(prefix="video-check-") as temp:
            scratch = Path(temp)
            paths = []
            for index, (source, start, length) in enumerate(clips):
                target = scratch / f"{index}.mp4"
                subprocess.run([
                    *ffmpeg, "-ss", str(start), "-i", str(source), "-t", str(length),
                    "-map", "0:v:0", "-an", "-vf", filters, "-c:v", "libx264",
                    "-preset", "fast", "-crf", "27", "-threads", "4", str(target),
                ], check=True)
                paths.append(f"file '{target.name}'")
            playlist = scratch / "playlist.txt"
            playlist.write_text("\n".join(paths) + "\n", encoding="ascii")
            subprocess.run([
                *ffmpeg, "-n", "-f", "concat", "-i", str(playlist),
                "-c", "copy", "-movflags", "+faststart", str(output),
            ], check=True)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"无法生成录屏：{error}\n")
    print(output)


if __name__ == "__main__":
    main()
