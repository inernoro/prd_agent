#!/usr/bin/env python3
"""统一视觉验收录屏去静止算法（<=1.0s 连续静止保证 + 显式豁免 + 时间戳重映射）单测。"""

from __future__ import annotations

import json
import pathlib
import re
from types import SimpleNamespace
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / ".claude" / "skills" / "create-visual-test-to-kb" / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import prepare_video  # noqa: E402
import prepare_walkthrough  # noqa: E402
import archive_report  # noqa: E402


class WalkthroughTests(unittest.TestCase):
    def test_focus_uses_an_exact_source_rectangle(self):
        self.assertEqual("crop=720:760:720:140,",
                         prepare_walkthrough.crop_filter([720, 140, 720, 760], 1440, 900))
        for invalid in ([], [722, 140, 720, 760], [0, 0, 0, 720], [-2, 0, 20, 20],
                        [1, 0, 20, 20], ["0", 0, 20, 20], [False, 0, 20, 20]):
            with self.assertRaises(ValueError):
                prepare_walkthrough.crop_filter(invalid, 1440, 900)


    @staticmethod
    def run_data(name="a", device="desktop", hour=9):
        return {
            "file": f"{name}.webm", "device": device, "label": "作者编辑",
            "recordedAt": f"2026-12-19T{hour:02}:00:00+08:00", "startSec": 12,
            "steps": [{"actionSec": 13, "resultSec": 14, "endSec": 18, "action": "点发布", "actual": "没有答案",
                       "status": "fail", "severity": "P1", "impact": "无法发布", "shotName": name}],
        }

    def test_source_time_and_burned_warning_survive_device_grouping(self):
        plan = dict(source="自动录屏", opening=["发布失败", "手机先录", "电脑先播"],
                    closing=["没有发布", "请查配置", "同步未验证"],
                    runs=[self.run_data(), self.run_data("b", "mobile", 8)])
        _, cues, chapters = prepare_walkthrough.build_timeline(plan)
        ass, track = prepare_walkthrough.captions(plan, cues)
        self.assertEqual([10, 16], [c["timeSec"] for c in chapters])
        self.assertEqual([12, 12], [c["sourceStartSec"] for c in cues])
        self.assertEqual(32, track[-1]["endSec"])
        self.assertIn("无法发布", ass)
        transcript = prepare_walkthrough.transcript(track)
        self.assertIn("00:00:16,000 --> 00:00:18,000", transcript)
        self.assertIn("00:00:18,000 --> 00:00:22,000", transcript)
        self.assertEqual(["intent", "verify"] * 2, [c["phase"] for c in track[1:-1]])
        self.assertNotIn("没有答案", transcript.split("00:00:12,000 -->")[0])
        self.assertNotIn("severity", track[1])
        self.assertEqual(track[1]["endSec"], track[2]["startSec"])
        self.assertEqual(1, track[1]["actionSec"] - track[1]["startSec"])
        self.assertEqual(14, track[2]["sourceStartSec"])
        self.assertIn("手机 · 作者编辑 · 第 2 场", transcript)
        self.assertEqual(2, transcript.count("P1 严重 · 失败 · 无法发布"))
        self.assertEqual(2, ass.count("P1 严重警告"))
        # 实际结果与警告必须由字体引擎在同一行排版，不能按估算宽度分别定位。
        warnings = [line for line in ass.splitlines() if "P1 严重 · 失败 · 无法发布" in line]
        self.assertEqual(2, len(warnings))
        self.assertIn("0:00:12.00,", warnings[0])
        self.assertIn("0:00:18.00,", warnings[1])
        for line in warnings:
            self.assertIn("没有答案", line)
            self.assertEqual(1, line.count(r"\pos("))
            self.assertIn(r"\h\h", line)
        for verdict in ("pass", "conditional"):
            with self.assertRaisesRegex(ValueError, "P1"):
                archive_report.check_walkthrough_verdict(verdict, track)
        archive_report.check_walkthrough_verdict("fail", track)
        archive_report.check_walkthrough_verdict("pass", [{"status": "fail"}])

    def test_full_walkthrough_includes_all_actions_and_final_result(self):
        run = self.run_data()
        with tempfile.TemporaryDirectory() as tmp:
            run["file"] = str(pathlib.Path(tmp) / "record.webm")
            sidecar = pathlib.Path(tmp) / "video-timeline.json"
            for timeline in ({"actionTimes": [3, 13]}, {"actionTimes": [13, 25]},
                             {"subtitles": [{"phase": "verify", "rawStartSec": 16, "rawEndSec": 19}]}):
                sidecar.write_text(json.dumps(timeline))
                with self.subTest(timeline=timeline), self.assertRaisesRegex(ValueError, "遗漏"):
                    prepare_walkthrough.build_timeline(dict(runs=[run]))
            sidecar.write_text(json.dumps({"actionTimes": [13], "subtitles": [
                {"phase": "verify", "rawStartSec": 14, "rawEndSec": 18}]}))
            prepare_walkthrough.build_timeline(dict(runs=[run]))

    def test_detail_is_explicit_and_cannot_be_mistaken_for_full_page(self):
        run = dict(self.run_data(), crop=[100, 24, 360, 210])
        plan = dict(runs=[run], source="自动录屏", opening=["操作", "取景", "观察"], closing=["原因", "结果", "范围"])
        with self.assertRaisesRegex(ValueError, "全景"):
            prepare_walkthrough.build_timeline(plan)
        plan["coverage"] = "excerpt"
        _, cues, _ = prepare_walkthrough.build_timeline(plan)
        ass, track = prepare_walkthrough.captions(plan, cues)
        self.assertIn("局部", ass)
        self.assertIn("节选", track[0]["badge"])
        self.assertIn("节选", track[-1]["badge"])

    def test_portrait_source_preserves_full_page_and_excludes_only_padding(self):
        row = dict(text="打开页面", device="mobile", coverage="full", sourceSize=[374, 812],
                   sourceStartSec=0, burnedIn=True, startSec=10, endSec=18)
        cues = archive_report._normalize_video_subtitles([
            row, dict(row, sourceSize=None), dict(row, sourceSize=["374", 812]),
            dict(row, coverage="excerpt", crop=[0, 0, 374, 310]),
        ], [], [])
        self.assertTrue(cues[0]["fullPage"])
        self.assertAlmostEqual(37.01, cues[0]["gutterPct"], places=1)
        self.assertNotIn("gutterPct", cues[1])
        self.assertNotIn("gutterPct", cues[2])
        self.assertFalse(cues[3]["fullPage"])

    def test_timing_prefers_recorded_actions_and_matches_result_shot(self):
        run = self.run_data()
        run["steps"][0].pop("resultSec")
        timeline = {"actionTimes": [13.4], "subtitles": [
            dict(phase="verify", shotName="wrong", rawStartSec=13.6),
            dict(phase="verify", shotName="a", rawStartSec=14.4),
        ]}
        with tempfile.TemporaryDirectory() as tmp:
            run["file"] = str(pathlib.Path(tmp) / "record.webm")
            sidecar = pathlib.Path(tmp) / "video-timeline.json"
            sidecar.write_text(json.dumps(timeline))
            _, cues, _ = prepare_walkthrough.build_timeline(dict(runs=[run]))
            self.assertEqual(13.4, cues[0]["sourceActionSec"])
            self.assertEqual(14.4, cues[0]["sourceResultSec"])
            # 手填 13 秒不能掩盖 12.2 秒已发生的操作。
            sidecar.write_text(json.dumps(dict(timeline, actionTimes=[12.2])))
            with self.assertRaisesRegex(ValueError, "不足"):
                prepare_walkthrough.build_timeline(dict(runs=[run]))
            sidecar.write_text(json.dumps(dict(timeline, device="mobile")))
            with self.assertRaisesRegex(ValueError, "设备"):
                prepare_walkthrough.build_timeline(dict(runs=[run]))

    def test_missing_or_late_cue_and_premature_result_rejected(self):
        for change in (dict(actionSec=None), dict(actionSec=12.2), dict(resultSec=None),
                       dict(resultSec=12.8), dict(resultSec=17.8)):
            run = self.run_data()
            run["steps"][0].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                prepare_walkthrough.build_timeline(dict(runs=[run]))

    def test_maximum_card_lines_fit_full_width_fallback_fonts(self):
        # 同一字号的中文字体可能占满整个 em。长行须给两边留出空间，短标题保留原字号。
        plan = dict(source="源" * 46, opening=["题" * 24, "文" * 32, "收" * 24],
                    closing=["短结论", "据" * 32, "法" * 32], runs=[self.run_data()])
        _, cues, _ = prepare_walkthrough.build_timeline(plan)
        ass, track = prepare_walkthrough.captions(plan, cues)
        for text in [plan["source"], *plan["opening"], *plan["closing"]]:
            event = next(row for row in ass.splitlines() if row.endswith("}" + text))
            size = int(re.search(r"\\fs(\d+)", event)[1])
            self.assertLessEqual(len(text) * size, 1440 - 2 * 94)
            if text == "短结论":
                self.assertEqual(size, 68)
        self.assertEqual(track[-1]["text"], " · ".join(plan["closing"]))

    def test_long_action_and_result_fit_without_counting_ass_codes(self):
        run = self.run_data()
        run["steps"][0].update(action="问" * 30, actual="答" * 30, endSec=21, status="pass")
        run["steps"][0].pop("severity")
        run["steps"][0].pop("impact")
        plan = dict(source="自动录屏", opening=["一"] * 3, closing=["二"] * 3, runs=[run])
        _, cues, _ = prepare_walkthrough.build_timeline(plan)
        ass, _ = prepare_walkthrough.captions(plan, cues)
        for text, length in [("问" * 30, 30), ("答" * 30, 34)]:  # 结果含「通过」和两个空格
            row = next(row for row in ass.splitlines() if row.endswith(text))
            size = int(re.search(r"\\fs(\d+)", row)[1])
            self.assertEqual((1440 - 2 * 38) // length, size)

    def test_burned_in_captions_keep_accessible_text_without_duplicate_overlay(self):
        with tempfile.TemporaryDirectory() as folder:
            video = pathlib.Path(folder) / "walkthrough.mp4"
            for burned in (True, False):
                meta = {"subtitles": [{"startSec": 0, "endSec": 6, "text": "核对输入区"}]}
                if burned:
                    meta["burnedIn"] = True
                video.with_suffix(".meta.json").write_text(json.dumps(meta))
                track = archive_report.resolve_visual_subtitles(SimpleNamespace(video=video), video)
                report = archive_report.build_interactive_html(
                    "播放器", "pass", "## 步骤\n\n核对画面", [],
                    video_src="data:video/mp4;base64,AAAA", video_subtitles=track)
                self.assertEqual(burned, "data-vw-subtitle-dock data-burned-in" in report)
                self.assertEqual(burned, "data-vw-pinned-sub data-burned-in" in report)
                self.assertIn(".vw-pinned-sub[data-burned-in]:not([hidden])", report)
                self.assertEqual(not burned, "data-vw-video-only data-vw-cc" in report)
                self.assertIn('aria-live="polite"', report)
                self.assertIn('data-vw-pin-text>核对输入区', report)
                self.assertIn('kind="captions"', report)

    def test_no_device_ping_pong_session_replay_or_rewind(self):
        a, b = self.run_data(), self.run_data("b", "mobile")
        for runs in ([a, b, self.run_data("c")], [a, a], [a, self.run_data("c", hour=8)]):
            with self.subTest(runs=runs), self.assertRaises(ValueError):
                prepare_walkthrough.build_timeline({"runs": runs})
        a["steps"].append(dict(a["steps"][0], endSec=17))
        with self.assertRaises(ValueError):
            prepare_walkthrough.build_timeline({"runs": [a]})

    def test_missing_impact_unreadable_or_injected_captions_rejected(self):
        for change in (dict(status="blocked", severity=""), dict(impact=""), dict(endSec=13),
                       dict(action=""), dict(actual="误导\\N换行"), dict(status="pass")):
            run = self.run_data()
            run["steps"][0].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                prepare_walkthrough.build_timeline({"runs": [run]})


class VisualVideoCompactionTests(unittest.TestCase):
    def test_press_after_result_requires_its_own_advance_cue(self):
        cues = [dict(phase="intent", startSec=2.02, actionSec=3.02, endSec=3.48),
                dict(phase="verify", startSec=11.07, endSec=12.32)]
        prepare_video.check_action_timing(cues, [3.10])
        with self.assertRaisesRegex(prepare_video.CueTimingError, "10.67"):
            prepare_video.check_action_timing(cues, [3.10, 10.67])
        with self.assertRaises(prepare_video.CueTimingError):
            prepare_video.check_action_timing([dict(cues[0], actionSec=2.4)], [])
        legacy = archive_report._normalize_video_subtitles([], [
            {"timeSec": 0, "label": "窗口已打开"}, {"timeSec": 11.07, "label": "窗口已关闭"}], [])
        self.assertEqual(["verify", "verify"], [c["phase"] for c in legacy])

    def test_compute_kept_intervals_trims_freezes_over_budget(self):
        # 10s 视频中含两段超 1s 静止：(1.0..4.0) 3.0s 与 (6.0..8.5) 2.5s
        kept, cuts = prepare_video.compute_kept_intervals(
            10.0,
            [(1.0, 4.0), (6.0, 8.5)],
            max_static=0.85,
            keep_static=0.40,
        )
        self.assertEqual(2, cuts)
        self.assertEqual([(0.0, 1.4), (4.0, 6.4), (8.5, 10.0)], [(round(s, 2), round(e, 2)) for s, e in kept])
        # 时间戳重映射：原 4.5s 处经过首段裁掉 2.6s 后应落在 1.9s
        self.assertEqual(1.9, prepare_video.remap_timestamp(4.5, kept))
        # 原 9.0s 处经过两段共裁掉 (2.6 + 2.1 = 4.7s) 后应落在 4.3s
        self.assertEqual(4.3, prepare_video.remap_timestamp(9.0, kept))

    def test_preserve_ranges_exempt_intentional_static_scenes(self):
        # 第一段静止 (1.0..3.5) 属于显式豁免窗口 (1.2..3.0)，必须完整保留；第二段 (5.0..7.5) 正常裁切
        kept, cuts = prepare_video.compute_kept_intervals(
            9.0,
            [(1.0, 3.5), (5.0, 7.5)],
            max_static=0.85,
            keep_static=0.40,
            preserve_ranges=[(1.2, 3.0)],
        )
        self.assertEqual(1, cuts)
        self.assertEqual([(0.0, 5.4), (7.5, 9.0)], [(round(s, 2), round(e, 2)) for s, e in kept])

    def test_short_pauses_under_budget_are_untouched(self):
        kept, cuts = prepare_video.compute_kept_intervals(
            5.0,
            [(0.5, 1.2), (2.5, 3.3)],
            max_static=0.85,
            keep_static=0.42,
        )
        self.assertEqual(0, cuts)
        self.assertEqual([(0.0, 5.0)], kept)

    def test_ffmpeg_e2e_compaction_keeps_static_under_one_second(self):
        caps = prepare_video.detect_video_capabilities()
        if not caps["available"]:
            self.skipTest(f"ffmpeg unavailable: {caps['reason']}")
        ffmpeg_bin = caps["ffmpeg"]
        with tempfile.TemporaryDirectory(prefix="test-visual-compact-") as tmp:
            tdir = pathlib.Path(tmp)
            # 合成一段 5.0s 测试源：前 0.8s 动态条纹 -> 中间 3.2s 纯色静止 -> 后 1.0s 动态条纹
            seg_a = tdir / "a.mp4"
            seg_b = tdir / "b.mp4"
            seg_c = tdir / "c.mp4"
            raw_src = tdir / "raw.mp4"
            out_mp4 = tdir / "compact.mp4"
            for cmd in (
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x400:rate=24", "-t", "0.8", "-pix_fmt", "yuv420p", str(seg_a)],
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x1e293b:size=640x400:rate=24", "-t", "3.2", "-pix_fmt", "yuv420p", str(seg_b)],
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x400:rate=24", "-t", "1.0", "-pix_fmt", "yuv420p", str(seg_c)],
            ):
                subprocess.run(cmd, check=True)
            concat_txt = tdir / "list.txt"
            concat_txt.write_text("file 'a.mp4'\nfile 'b.mp4'\nfile 'c.mp4'\n", encoding="ascii")
            subprocess.run(
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-i", str(concat_txt), "-c:v", "libx264", "-pix_fmt", "yuv420p", str(raw_src)],
                check=True,
            )

            meta = prepare_video.compact_and_transcode(
                [(raw_src, 0.0, prepare_video.probe_duration(raw_src, ffprobe_bin=caps["ffprobe"]))],
                out_mp4,
                auto_compact=True,
                max_static=0.85,
                keep_static=0.40,
                chapters=[{"label": "起点", "rawTimeSec": 0.1}, {"label": "末尾动态", "rawTimeSec": 4.2}],
            )
            self.assertTrue(out_mp4.is_file())
            self.assertGreaterEqual(meta["trimmedStaticCount"], 1)
            self.assertLess(meta["compactDurationSec"], 3.2)
            self.assertLessEqual(meta["maxStaticRunSec"], 1.0, f"expected <= 1.0s static run, got {meta}")
            self.assertLess(meta["chapters"][1]["timeSec"], 2.5)
            cue = dict(phase="intent", text="按 Escape 取消", rawStartSec=1.1, rawActionSec=2.1, rawEndSec=2.4)
            raw_clip = [(raw_src, 0.0, 5.0)]
            with self.assertRaises(prepare_video.CueTimingError):
                prepare_video.compact_and_transcode(raw_clip, tdir / "too-short.mp4",
                                                    subtitles=[cue], action_times=[2.12])
            self.assertFalse((tdir / "too-short.mp4").exists())
            timed = prepare_video.compact_and_transcode(raw_clip, tdir / "timed.mp4", subtitles=[cue],
                                                       action_times=[2.12], preserve_ranges=[(1.1, 2.1)])
            prompt = timed["subtitles"][0]
            self.assertAlmostEqual(1.0, prompt["actionSec"] - prompt["startSec"])

    def test_strips_leading_white_blank_and_remaps_scene_switches(self):
        caps = prepare_video.detect_video_capabilities()
        if not caps["available"]:
            self.skipTest(f"ffmpeg unavailable: {caps['reason']}")
        ffmpeg_bin = caps["ffmpeg"]
        with tempfile.TemporaryDirectory(prefix="test-leading-blank-") as tmp:
            tdir = pathlib.Path(tmp)
            seg_white = tdir / "white.mp4"
            seg_ui = tdir / "ui.mp4"
            raw_src = tdir / "raw_white.mp4"
            out_mp4 = tdir / "clean.mp4"
            for cmd in (
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=white:size=640x400:rate=24", "-t", "1.0", "-pix_fmt", "yuv420p", str(seg_white)],
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x400:rate=24", "-t", "1.6", "-pix_fmt", "yuv420p", str(seg_ui)],
            ):
                subprocess.run(cmd, check=True)
            concat_txt = tdir / "list.txt"
            concat_txt.write_text("file 'white.mp4'\nfile 'ui.mp4'\n", encoding="ascii")
            subprocess.run(
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-i", str(concat_txt), "-c:v", "libx264", "-pix_fmt", "yuv420p", str(raw_src)],
                check=True,
            )

            meta = prepare_video.compact_and_transcode(
                [(raw_src, 0.0, prepare_video.probe_duration(raw_src, ffprobe_bin=caps["ffprobe"]))],
                out_mp4,
                auto_compact=True,
                scene_switches=[
                    {"rawTimeSec": 1.6, "system": "MAP 平台", "pageTitle": "知识库验收页", "crossSystem": True},
                ],
            )
            self.assertGreater(meta["leadingBlankTrimmedSec"], 0.75)
            self.assertEqual(1, len(meta["sceneSwitches"]))
            self.assertLess(meta["sceneSwitches"][0]["timeSec"], 0.95)
            # 验证成片首帧已不再是纯白 about:blank 闪白帧
            first_gray = subprocess.check_output(
                [
                    ffmpeg_bin,
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-i",
                    str(out_mp4),
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale=32:20",
                    "-f",
                    "rawvideo",
                    "-pix_fmt",
                    "gray",
                    "pipe:1",
                ]
            )
            mean_luma = sum(first_gray) / len(first_gray)
            self.assertLess(mean_luma, 230.0, f"first frame should not flash pure white, got mean={mean_luma}")


if __name__ == "__main__":
    unittest.main()
