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
        plan = dict(source="自动录屏", cardSec=10, captionMode="burned",
                    opening=["发布失败", "手机先录", "电脑先播"],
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
        plan = dict(source="源" * 46, cardSec=10, captionMode="burned",
                    opening=["题" * 24, "文" * 32, "收" * 24],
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
        plan = dict(source="自动录屏", captionMode="burned", opening=["一"] * 3, closing=["二"] * 3, runs=[run])
        _, cues, _ = prepare_walkthrough.build_timeline(plan)
        ass, _ = prepare_walkthrough.captions(plan, cues)
        for text, length in [("问" * 30, 30), ("答" * 30, 34)]:  # 结果含「通过」和两个空格
            row = next(row for row in ass.splitlines() if row.endswith(text))
            size = int(re.search(r"\\fs(\d+)", row)[1])
            self.assertEqual((1440 - 2 * 38) // length, size)

    def test_v180_option_a_default_overlay_zero_card_full_bleed_dark_stage(self):
        """v1.8.0 方案 A 默认：0 秒直开播、1440x900 深色满幅无 180px 绿顶栏、页面同步字幕 + mov_text 软字幕轨。"""
        caps = prepare_video.detect_video_capabilities()
        if not caps["available"]:
            self.skipTest(f"ffmpeg unavailable: {caps['reason']}")
        ffmpeg_bin = caps["ffmpeg"]
        ffprobe_bin = caps["ffprobe"]
        with tempfile.TemporaryDirectory(prefix="test-wt-opt-a-") as tmp:
            tdir = pathlib.Path(tmp)
            # 生成 4.5s 竖屏/偏窄源片（640x480）用于检验两侧补边为深色 0x0d1016 而非刺眼浅灰 0xe7e8e5
            src = tdir / "src.mp4"
            subprocess.run(
                [
                    ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", "testsrc=size=640x480:rate=25",
                    "-t", "4.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src),
                ],
                check=True,
            )
            # 故意不传 opening/closing/cardSec/captionMode，验证方案 A 零配置直开播
            plan = {
                "source": "v1.8.0 方案 A 默认单测",
                "runs": [
                    {
                        "file": str(src),
                        "device": "desktop",
                        "label": "满幅核验",
                        "recordedAt": "2027-01-02T10:00:00+08:00",
                        "startSec": 0.0,
                        "steps": [
                            {
                                "actionSec": 1.0,
                                "resultSec": 1.8,
                                "endSec": 4.2,
                                "action": "点击保存按钮提交修改",
                                "actual": "顶部提示已保存且页面无报错",
                                "status": "pass",
                                "shotName": "01-save",
                            }
                        ],
                    }
                ],
            }
            out_mp4 = tdir / "opt_a.mp4"
            prepare_walkthrough.render(plan, out_mp4)
            self.assertTrue(out_mp4.is_file())
            meta = json.loads(out_mp4.with_suffix(".meta.json").read_text(encoding="utf-8"))
            self.assertEqual(meta["captionMode"], "overlay")
            self.assertFalse(meta["burnedIn"])
            self.assertEqual(meta["cardSec"], 0.0)
            self.assertEqual(meta["stageMatColor"], "0x0d1016")
            self.assertEqual(meta["chapters"][0]["timeSec"], 0.0)
            self.assertEqual(meta["subtitles"][0]["startSec"], 0.0)
            self.assertEqual(meta["subtitles"][0]["phase"], "intent")
            self.assertEqual(meta["subtitles"][1]["phase"], "verify")
            # 1) 成片分辨率精确为 1440x900（无 180px 绿顶栏）
            dims = subprocess.check_output(
                [
                    ffprobe_bin, "-v", "error", "-select_streams", "v:0",
                    "-show_entries", "stream=width,height", "-of", "csv=p=0", str(out_mp4),
                ],
                text=True,
            ).strip()
            self.assertEqual(dims, "1440,900")
            # 2) 左右留边像素亮度 < 40（深色舞台底 #0d1016，彻底告别 0xe7e8e5 浅灰刺眼白边）
            left_edge = subprocess.check_output(
                [
                    ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "error",
                    "-i", str(out_mp4), "-frames:v", "1",
                    "-vf", "crop=40:40:4:4", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
                ]
            )
            mean_luma = sum(left_edge) / len(left_edge)
            self.assertLess(mean_luma, 40.0, f"expected dark stage mat (<40), got luma={mean_luma}")
            # 3) 内嵌 mov_text 中文软字幕轨完整可提取
            srt_out = subprocess.check_output(
                [ffmpeg_bin, "-nostdin", "-v", "error", "-i", str(out_mp4), "-map", "0:s:0", "-f", "srt", "-"],
                text=True,
                encoding="utf-8",
            )
            self.assertIn("点击保存按钮提交修改", srt_out)
            self.assertIn("顶部提示已保存且页面无报错", srt_out)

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

    def test_compute_accelerated_intervals_speeds_up_idle_and_splits_preserved(self):
        # 18s 视频：2.0..15.0 为 13s 静止，其中 2.0..3.5 为结果观察豁免窗
        # 扣除豁免窗后 3.5..15.0（11.5s）应保留 0.35s 起势 + 11.15s 快进至 <= 0.50s
        segs, acc_count = prepare_video.compute_accelerated_intervals(
            18.0,
            [(2.0, 15.0)],
            max_static=0.85,
            keep_static=0.35,
            accel_rate=6.0,
            max_accel_span=0.50,
            preserve_ranges=[(2.0, 3.5)],
        )
        self.assertEqual(acc_count, 1)
        accel_segs = [s for s in segs if s["rate"] > 1.05]
        self.assertEqual(len(accel_segs), 1)
        self.assertGreaterEqual(accel_segs[0]["start"], 3.80)
        self.assertAlmostEqual(accel_segs[0].get("rawEnd", accel_segs[0]["end"]), 14.86, places=2)
        self.assertGreaterEqual(accel_segs[0]["rate"], 10.0)
        self.assertLessEqual(accel_segs[0]["outEnd"] - accel_segs[0]["outStart"], 0.50 + 1e-3)
        # 豁免窗 2.0..3.5 保持 1:1 映射
        self.assertEqual(prepare_video.remap_timestamp_segments(2.0, segs), 2.0)
        self.assertEqual(prepare_video.remap_timestamp_segments(3.5, segs), 3.5)
        # 15.0s 之后大幅前移（<= 0.50s 闲置输出上限下，原 15.0s -> ~4.49s < 4.6s）
        self.assertLess(prepare_video.remap_timestamp_segments(15.0, segs), 4.6)

        # 超长单段静止（60s / 30s）即使受 12x 限幅，也严格遵守 max_accel_span=0.50s 输出上限
        for long_dur in (30.0, 60.0):
            long_segs, long_acc = prepare_video.compute_accelerated_intervals(
                long_dur, [(0.0, long_dur)], max_static=0.85, keep_static=0.35, max_accel_span=0.50
            )
            self.assertEqual(long_acc, 1)
            long_accel = [s for s in long_segs if s["rate"] > 1.05][0]
            self.assertLessEqual(long_accel["rate"], 12.0)
            self.assertLessEqual(long_accel["outEnd"] - long_accel["outStart"], 0.50 + 1e-3)
            self.assertLessEqual(long_segs[-1]["outEnd"], 0.90)
            self.assertGreater(long_accel["savedSec"], long_dur - 1.0)
            self.assertEqual(prepare_video.remap_timestamp_segments(long_dur, long_segs), round(long_segs[-1]["outEnd"], 2))

        # 合并相邻静止段后同样严格遵守 max_accel_span=0.50s 输出上限
        merged_segs, merged_acc = prepare_video.compute_accelerated_intervals(
            24.0,
            [(1.0, 11.0), (11.02, 22.0)],
            max_static=0.85,
            keep_static=0.35,
            max_accel_span=0.50,
            freeze_bridge_gap=0.05,
        )
        self.assertEqual(merged_acc, 1)
        merged_accel = [s for s in merged_segs if s["rate"] > 1.05][0]
        self.assertLessEqual(merged_accel["outEnd"] - merged_accel["outStart"], 0.50 + 1e-3)

    def test_pixel_freeze_detector_preserves_small_moving_mouse_cursor(self):
        """回归保护：小面积鼠标指针移动（仅占全屏 <0.2%）绝不能被误判为静止而快进吞掉。"""
        caps = prepare_video.detect_video_capabilities()
        if not caps["available"]:
            self.skipTest(f"ffmpeg unavailable: {caps['reason']}")
        ffmpeg_bin = caps["ffmpeg"]
        with tempfile.TemporaryDirectory(prefix="test-cursor-motion-") as tmp:
            tdir = pathlib.Path(tmp)
            # 6.0s 640x400 画面：0..2.0s 静止 -> 2.0..4.0s 仅一个 16x16 小光标匀速移动 -> 4.0..6.0s 静止
            raw_src = tdir / "cursor_move.mp4"
            subprocess.run(
                [
                    ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error",
                    "-filter_complex",
                    "color=c=0x1e293b:size=640x400:rate=24:d=6[bg];"
                    "color=c=white:size=16x16:rate=24:d=6[cur];"
                    "[bg][cur]overlay=x='if(between(t,2,4),100+(t-2)*180,if(lt(t,2),100,460))':y=200[out]",
                    "-map", "[out]", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(raw_src),
                ],
                check=True,
            )
            freezes = prepare_video.detect_freezes(raw_src, 0.0, 6.0, min_freeze=0.72, ffmpeg_bin=ffmpeg_bin)
            # 必须检测到前后两段真静止（约 0..2s 与 4..6s），绝不能把中间 2..4s 小光标移动段吞进静止
            self.assertEqual(len(freezes), 2, f"expected 2 freezes split by small cursor motion, got {freezes}")
            self.assertLessEqual(freezes[0][1], 2.25)
            self.assertGreaterEqual(freezes[1][0], 3.75)

            # 默认 trim 路径使用的内置 freezedetect（高灵敏度阈值）同样不能吞掉小光标移动段
            out_trim_cursor = tdir / "cursor_trim.mp4"
            meta_trim_cursor = prepare_video.compact_and_transcode(
                [(raw_src, 0.0, 6.0)],
                out_trim_cursor,
                auto_compact=True,
                strip_leading_blank=False,
            )
            self.assertEqual(meta_trim_cursor["idleMode"], "trim")
            self.assertEqual(meta_trim_cursor["freezeDetector"], "freezedetect")
            self.assertGreaterEqual(meta_trim_cursor["compactDurationSec"], 2.3)

    def test_pixel_freeze_detector_catches_single_frame_flash_at_25fps(self):
        """回归保护（PR Review P2）：25fps 原片中仅持续 1 帧（40ms）的闪白/报错不得被降帧漏检。"""
        caps = prepare_video.detect_video_capabilities()
        if not caps["available"]:
            self.skipTest(f"ffmpeg unavailable: {caps['reason']}")
        ffmpeg_bin = caps["ffmpeg"]
        with tempfile.TemporaryDirectory(prefix="test-single-frame-flash-") as tmp:
            tdir = pathlib.Path(tmp)
            # 4.0s @ 25fps：前 50 帧深色静止 -> 第 50 帧仅 1 帧纯白闪屏 -> 后 49 帧深色静止
            raw_src = tdir / "flash_1frame.mp4"
            subprocess.run(
                [
                    ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error",
                    "-filter_complex",
                    "color=c=0x1e293b:size=640x400:rate=25:d=4[bg];"
                    "color=c=white:size=640x400:rate=25:d=4[flash];"
                    "[bg][flash]overlay=enable='eq(n,50)'[out]",
                    "-map", "[out]", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(raw_src),
                ],
                check=True,
            )
            freezes = prepare_video.detect_freezes(raw_src, 0.0, 4.0, min_freeze=0.72, ffmpeg_bin=ffmpeg_bin)
            # 单帧闪白（2.00s 处）必须把 4s 静止切开成前后两段，绝不能漏检合并成 (0.0, 4.0)
            self.assertEqual(len(freezes), 2, f"expected 2 freezes split by 1-frame flash, got {freezes}")
            self.assertLessEqual(freezes[0][1], 2.10)
            self.assertGreaterEqual(freezes[1][0], 1.95)

    def test_freeze_bridging_and_badge_coalescing_prevent_strobe(self):
        # 仅桥接极短光标微抖（<= 0.12s），绝不吞掉 0.3s+ 真实点击/页面切换；大于 0.12s 的真实操作保持原速
        segs_bridged, acc_bridged = prepare_video.compute_accelerated_intervals(
            12.0,
            [(1.0, 4.0), (4.10, 8.0)],
            max_static=0.85,
            keep_static=0.35,
            freeze_bridge_gap=0.12,
        )
        self.assertEqual(acc_bridged, 1)
        segs_split, acc_split = prepare_video.compute_accelerated_intervals(
            12.0,
            [(1.0, 4.0), (4.45, 8.0)],
            max_static=0.85,
            keep_static=0.35,
            freeze_bridge_gap=0.12,
        )
        self.assertEqual(acc_split, 2)
        # 多段间隔 <= 1.4s 的碎快进窗应合并为单一平稳淡入淡出徽标窗；节省 < 1.5s 的极短加速不弹窗
        windows = prepare_video.coalesce_badge_windows(
            [
                {"startSec": 1.0, "endSec": 1.35, "rate": 6.0, "savedSec": 1.8},
                {"startSec": 1.75, "endSec": 2.10, "rate": 9.0, "savedSec": 2.6},
                {"startSec": 6.0, "endSec": 6.20, "rate": 3.0, "savedSec": 0.6},
            ]
        )
        self.assertEqual(len(windows), 1)
        self.assertAlmostEqual(windows[0]["startSec"], 1.0, places=2)
        self.assertAlmostEqual(windows[0]["endSec"], 2.1, places=2)
        self.assertEqual(windows[0]["rate"], 9.0)
        ass_text = prepare_video.build_accel_badge_ass(windows)
        self.assertIn(r"\fad(220,220)", ass_text)

    def test_ffmpeg_e2e_accelerate_mode_burns_badge_and_writes_speed_segments(self):
        caps = prepare_video.detect_video_capabilities()
        if not caps["available"]:
            self.skipTest(f"ffmpeg unavailable: {caps['reason']}")
        ffmpeg_bin = caps["ffmpeg"]
        with tempfile.TemporaryDirectory(prefix="test-visual-accel-") as tmp:
            tdir = pathlib.Path(tmp)
            seg_a = tdir / "a.mp4"
            seg_b = tdir / "b.mp4"
            seg_c = tdir / "c.mp4"
            raw_src = tdir / "raw.mp4"
            out_mp4 = tdir / "accel.mp4"
            for cmd in (
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x400:rate=24", "-t", "0.8", "-pix_fmt", "yuv420p", str(seg_a)],
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x1e293b:size=640x400:rate=24", "-t", "5.0", "-pix_fmt", "yuv420p", str(seg_b)],
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x400:rate=24", "-t", "0.9", "-pix_fmt", "yuv420p", str(seg_c)],
            ):
                subprocess.run(cmd, check=True)
            (tdir / "list.txt").write_text("file 'a.mp4'\nfile 'b.mp4'\nfile 'c.mp4'\n", encoding="ascii")
            subprocess.run(
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-i", str(tdir / "list.txt"), "-c:v", "libx264", "-pix_fmt", "yuv420p", str(raw_src)],
                check=True,
            )
            meta = prepare_video.compact_and_transcode(
                [(raw_src, 0.0, prepare_video.probe_duration(raw_src, ffprobe_bin=caps["ffprobe"]))],
                out_mp4,
                auto_compact=True,
                idle_mode="accelerate",
                accel_rate=6.0,
                max_accel_span=0.50,
            )
            self.assertEqual(meta["idleMode"], "accelerate")
            self.assertGreaterEqual(meta["acceleratedIdleCount"], 1)
            self.assertGreaterEqual(len(meta["speedSegments"]), 1)
            self.assertGreater(meta["speedSegments"][0]["rate"], 5.0)
            self.assertLess(meta["compactDurationSec"], 3.2)
            self.assertLessEqual(meta["maxStaticRunSec"], 1.0)
            if prepare_video.has_ass_filter(ffmpeg_bin):
                self.assertTrue(meta["burnedAccelBadge"])
            # 默认模式维持稳定 trim + 内置 freezedetect（无 tblend 降级阻断风险）
            out_default_trim = tdir / "default_trim.mp4"
            default_meta = prepare_video.compact_and_transcode(
                [(raw_src, 0.0, prepare_video.probe_duration(raw_src, ffprobe_bin=caps["ffprobe"]))],
                out_default_trim,
                auto_compact=True,
            )
            self.assertEqual(default_meta["idleMode"], "trim")
            self.assertEqual(default_meta["freezeDetector"], "freezedetect")
            self.assertFalse(default_meta["freezeDetectorDegraded"])
            self.assertEqual(default_meta["speedSegments"], [])
            # 兼容 trim 模式仍可显式调用且不输出 speedSegments
            out_trim = tdir / "trim.mp4"
            trim_meta = prepare_video.compact_and_transcode(
                [(raw_src, 0.0, prepare_video.probe_duration(raw_src, ffprobe_bin=caps["ffprobe"]))],
                out_trim,
                auto_compact=True,
                idle_mode="trim",
            )
            self.assertEqual(trim_meta["idleMode"], "trim")
            self.assertEqual(trim_meta["speedSegments"], [])

    def test_walkthrough_render_accelerates_long_idle_and_supports_custom_card_sec(self):
        caps = prepare_video.detect_video_capabilities()
        if not caps["available"] or not prepare_video.has_ass_filter(caps["ffmpeg"]):
            self.skipTest("ffmpeg with libass unavailable")
        ffmpeg_bin = caps["ffmpeg"]
        with tempfile.TemporaryDirectory(prefix="test-wt-accel-") as tmp:
            tdir = pathlib.Path(tmp)
            # 12s 源片：0..2.2s 动态 -> 2.2..11.2s 长达 9s 静止 -> 11.2..12.0s 动态
            a, b, c, src = tdir / "a.mp4", tdir / "b.mp4", tdir / "c.mp4", tdir / "src.mp4"
            for cmd in (
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x400:rate=25", "-t", "2.2", "-pix_fmt", "yuv420p", str(a)],
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x1e293b:size=640x400:rate=25", "-t", "9.0", "-pix_fmt", "yuv420p", str(b)],
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=640x400:rate=25", "-t", "0.8", "-pix_fmt", "yuv420p", str(c)],
            ):
                subprocess.run(cmd, check=True)
            (tdir / "list.txt").write_text("file 'a.mp4'\nfile 'b.mp4'\nfile 'c.mp4'\n", encoding="ascii")
            subprocess.run(
                [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-i", str(tdir / "list.txt"), "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)],
                check=True,
            )
            plan = {
                "cardSec": 3.0,
                "source": "实测闲置快进单测",
                "opening": ["闲置快进验证", "确认动作与结果原速", "其余静止段自动加速"],
                "closing": ["单测结束", "确认进度条可跳转", "全程无空等"],
                "runs": [
                    {
                        "file": str(src),
                        "device": "desktop",
                        "label": "功能验证",
                        "recordedAt": "2026-12-28T10:00:00+08:00",
                        "startSec": 0.0,
                        "steps": [
                            {
                                "actionSec": 1.2,
                                "resultSec": 2.0,
                                "endSec": 11.8,
                                "action": "点击目标按钮触发变更",
                                "actual": "结果正常展示且无异常",
                                "status": "pass",
                                "shotName": "01-step",
                            }
                        ],
                    }
                ],
            }
            # 默认 render() 维持原速稳定输出（不默认开启闲置快进与 tblend 探测）
            out_native_default = tdir / "demo_default_native.mp4"
            prepare_walkthrough.render(plan, out_native_default)
            meta_native = json.loads(out_native_default.with_suffix(".meta.json").read_text(encoding="utf-8"))
            self.assertEqual(meta_native["idleMode"], "native")
            self.assertEqual(meta_native["acceleratedIdleCount"], 0)
            self.assertEqual(meta_native["freezeDetector"], "disabled")
            self.assertFalse(meta_native["freezeDetectorDegraded"])
            self.assertEqual(meta_native["speedSegments"], [])

            out_mp4 = tdir / "demo.mp4"
            prepare_walkthrough.render(plan, out_mp4, auto_accelerate_idle=True)
            self.assertTrue(out_mp4.is_file())
            meta = json.loads(out_mp4.with_suffix(".meta.json").read_text(encoding="utf-8"))
            self.assertEqual(meta["idleMode"], "accelerate")
            self.assertGreaterEqual(meta["acceleratedIdleCount"], 1)
            self.assertTrue(meta["burnedAccelBadge"])
            self.assertGreaterEqual(len(meta["speedSegments"]), 1)
            # 原始总时长 = 3 + 11.8 + 3 = 17.8s；加速 7s+ 闲置后成片应显著缩短 (< 12.5s)
            self.assertLess(meta["compactDurationSec"], 12.5)
            # 操作前 1.2s 与结果观察窗受保护：intent 的 actionSec - startSec 保持 >= 0.8s
            intent = next(x for x in meta["subtitles"] if x.get("phase") == "intent")
            self.assertGreaterEqual(intent["actionSec"] - intent["startSec"], 0.8)
            # 长结果文案（28 字需 >= 3.5s 阅读时长）经快进后仍完整保留结果阅读驻留，仅加速超出阅读时长后的纯闲置
            long_actual = "模型列表悬浮卡和详情页三处字段核验一致且链路正常显示"
            plan_long = json.loads(json.dumps(plan))
            plan_long["runs"][0]["steps"][0]["actual"] = long_actual
            out_long = tdir / "demo_long.mp4"
            prepare_walkthrough.render(plan_long, out_long, auto_accelerate_idle=True)
            meta_long = json.loads(out_long.with_suffix(".meta.json").read_text(encoding="utf-8"))
            verify_cue = next(x for x in meta_long["subtitles"] if x.get("phase") == "verify" and x.get("stepNo") == 1)
            self.assertGreaterEqual(verify_cue["endSec"] - verify_cue["startSec"], len(long_actual) / 8.0 - 0.05)
            self.assertGreaterEqual(meta_long["acceleratedIdleCount"], 1)

            # 失败步骤（整步下限 >= 5s）在动作与结果之间存在较长加载静止时，自动补足阅读时长而不抛异常
            plan_fail = json.loads(json.dumps(plan))
            plan_fail["runs"][0]["steps"][0].update(
                {
                    "actionSec": 1.0,
                    "resultSec": 4.2,
                    "endSec": 10.5,
                    "actual": "提交后出现报错弹窗",
                    "status": "fail",
                    "severity": "P1",
                    "impact": "阻塞发布",
                }
            )
            out_fail = tdir / "demo_fail.mp4"
            prepare_walkthrough.render(plan_fail, out_fail, auto_accelerate_idle=True)
            meta_fail = json.loads(out_fail.with_suffix(".meta.json").read_text(encoding="utf-8"))
            intent_fail = next(x for x in meta_fail["subtitles"] if x.get("phase") == "intent" and x.get("stepNo") == 1)
            verify_fail = next(x for x in meta_fail["subtitles"] if x.get("phase") == "verify" and x.get("stepNo") == 1)
            self.assertGreaterEqual(verify_fail["endSec"] - intent_fail["startSec"], 5.0 - 0.05)
            self.assertGreaterEqual(verify_fail["endSec"] - verify_fail["startSec"], 1.2 - 0.05)
            self.assertGreaterEqual(meta_fail["acceleratedIdleCount"], 1)

            # 非整帧卡片时长（如文档推荐的 cardSec=3.5 @ 25fps -> 88 帧 = 3.52s）关闭闲置快进时，
            # tpad 补帧与字幕末尾精确对齐，绝不触发“源片帧率或时长与字幕不符”
            plan_half_card = json.loads(json.dumps(plan))
            plan_half_card["cardSec"] = 3.5
            out_half_card = tdir / "demo_card35_noaccel.mp4"
            prepare_walkthrough.render(plan_half_card, out_half_card, auto_accelerate_idle=False)
            self.assertTrue(out_half_card.is_file())
            meta_half = json.loads(out_half_card.with_suffix(".meta.json").read_text(encoding="utf-8"))
            self.assertAlmostEqual(meta_half["subtitles"][0]["endSec"], 3.52, places=2)

            # 回归保护（Codex P2）：录屏同级 video-timeline.json 中的 preserveRanges（holdStatic 原速观察证据）
            # 必须合入快进豁免，不得被闲置加速吞掉
            (tdir / "video-timeline.json").write_text(
                json.dumps(
                    {
                        "device": "desktop",
                        "recordedAt": "2026-12-28T10:00:00+08:00",
                        "preserveRanges": [{"startSec": 3.0, "endSec": 10.0, "reason": "延迟消失观察"}],
                    }
                ),
                encoding="utf-8",
            )
            try:
                out_preserved = tdir / "demo_preserved.mp4"
                prepare_walkthrough.render(plan, out_preserved, auto_accelerate_idle=True)
                meta_pres = json.loads(out_preserved.with_suffix(".meta.json").read_text(encoding="utf-8"))
                # 3.0..10.0s 共 7s 被显式原速保留后，成片应保留完整观察窗口（显著长于未保留时的 12.5s 上限）
                self.assertGreater(meta_pres["compactDurationSec"], 14.0)
                for seg in meta_pres["speedSegments"]:
                    self.assertFalse(seg["rawStartSec"] < 9.9 and seg["rawEndSec"] > 3.1, f"accelerated preserved range: {seg}")
            finally:
                (tdir / "video-timeline.json").unlink(missing_ok=True)

    def test_freeze_detector_degradation_records_status_warns_and_blocks_archive(self):
        """回归保护（P1 降级留痕与自动告警）：主像素探测失败降级时必须保留原因、告警并被归档门禁拦住。"""
        import io
        from unittest import mock

        class _FakeProc:
            def __init__(self, err_fp):
                self.stdout = io.BytesIO(b"")
                if err_fp is not None:
                    err_fp.write(b"No such filter: 'tblend'\n")
                    err_fp.flush()

            def wait(self):
                return 1

            def kill(self):
                pass

        with tempfile.TemporaryDirectory(prefix="test-freeze-degrade-") as tmp:
            tdir = pathlib.Path(tmp)
            fake_src = tdir / "clip.mp4"
            fake_src.write_bytes(b"fake")

            stderr_buf = io.StringIO()
            with (
                mock.patch.object(prepare_video.subprocess, "Popen", side_effect=lambda *a, **kw: _FakeProc(kw.get("stderr"))),
                mock.patch.object(
                    prepare_video,
                    "_detect_freezes_ffmpeg_fallback",
                    return_value=[(1.0, 4.0)],
                ),
                mock.patch.object(prepare_video.sys, "stderr", stderr_buf),
            ):
                freezes, status = prepare_video.detect_freezes_with_status(
                    fake_src, 0.0, 5.0, sample_fps=25
                )

            self.assertEqual(freezes, [(1.0, 4.0)])
            self.assertTrue(status["degraded"])
            self.assertEqual(status["detector"], "freezedetect-fallback")
            self.assertEqual(status["exitCode"], 1)
            self.assertIn("No such filter: 'tblend'", status["stderr"])
            self.assertIn("No such filter: 'tblend'", status["reason"])
            self.assertIn("[WARN][freeze-detector-degraded]", stderr_buf.getvalue())

            # 归档门禁必须读出 .meta.json 中的降级状态并自动生成阻断告警
            video_file = tdir / "walkthrough.mp4"
            video_file.write_bytes(b"mp4")
            manifest_file = tdir / "manifest.json"
            manifest_file.write_text("[]", encoding="utf-8")
            video_file.with_suffix(".meta.json").write_text(
                json.dumps(
                    {
                        "freezeDetector": "freezedetect-fallback",
                        "freezeDetectorDegraded": True,
                        "degradations": [{"stage": "source-clip", **status}],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            degradations = archive_report.resolve_visual_degradations(
                SimpleNamespace(video=video_file, no_video=False),
                manifest_file,
            )
            self.assertEqual(len(degradations), 1)
            gate_errs = archive_report.video_degradation_errors(degradations)
            self.assertEqual(len(gate_errs), 1)
            self.assertIn("[视频探测降级]", gate_errs[0])
            self.assertIn("No such filter: 'tblend'", gate_errs[0])

            # 若主探测与 freezedetect 回退双双失败，绝不静默返回空列表
            with (
                mock.patch.object(prepare_video.subprocess, "Popen", side_effect=lambda *a, **kw: _FakeProc(kw.get("stderr"))),
                mock.patch.object(
                    prepare_video.subprocess,
                    "run",
                    return_value=SimpleNamespace(returncode=1, stdout="", stderr="No such filter: 'freezedetect'"),
                ),
                mock.patch.object(prepare_video.sys, "stderr", io.StringIO()),
            ):
                with self.assertRaisesRegex(RuntimeError, "freezedetect 回退探测失败"):
                    prepare_video.detect_freezes(fake_src, 0.0, 5.0, sample_fps=25)

            # 回归保护（Bugbot）：当 .webm 转码失败回退嵌入原始 .webm 时，目录里旧的降级 .meta.json 绝不误拦归档
            raw_webm = tdir / "walkthrough.webm"
            raw_webm.write_bytes(b"\x1a\x45\xdf\xa3" + b"0" * 64)
            args_webm_fallback = SimpleNamespace(
                video=str(raw_webm),
                video_note="",
                video_fallback_note="",
                no_video=False,
                local_diagnostic=True,
            )
            with mock.patch.object(
                prepare_video,
                "detect_video_capabilities",
                return_value={"available": False, "reason": "ffmpeg unavailable"},
            ):
                src_webm, _, _, _ = archive_report.resolve_visual_video_bundle(
                    args_webm_fallback, manifest_file, "local", "html"
                )
            self.assertTrue(src_webm.startswith("data:video/webm;base64,"))
            self.assertEqual(
                archive_report.resolve_visual_degradations(args_webm_fallback, manifest_file),
                [],
            )

            # 回归保护（Bugbot）：自动发现 walkthrough.mp4 时优先读取同级最新 .meta.json，避免旧 video-status.json 遮蔽真实降级
            auto_dir = tdir / "auto_mp4_case"
            auto_dir.mkdir()
            auto_manifest = auto_dir / "manifest.json"
            auto_manifest.write_text("[]", encoding="utf-8")
            auto_mp4 = auto_dir / "walkthrough.mp4"
            mp4_bytes = b"\x00\x00\x00\x18ftypmp42" + b"0" * 64
            auto_mp4.write_bytes(mp4_bytes)
            (auto_dir / "video-status.json").write_text(
                json.dumps(
                    {
                        "status": "ok",
                        "videoPath": str(auto_mp4),
                        "meta": {"sizeBytes": 12345, "freezeDetectorDegraded": False, "degradations": []},
                    }
                ),
                encoding="utf-8",
            )
            auto_mp4.with_suffix(".meta.json").write_text(
                json.dumps(
                    {
                        "sizeBytes": len(mp4_bytes),
                        "freezeDetector": "freezedetect-fallback",
                        "freezeDetectorDegraded": True,
                        "degradations": [{"stage": "source-clip", **status}],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            args_auto = SimpleNamespace(
                video=None,
                video_note="",
                video_fallback_note="",
                no_video=False,
                local_diagnostic=True,
            )
            src_auto, _, _, _ = archive_report.resolve_visual_video_bundle(
                args_auto, auto_manifest, "local", "html"
            )
            self.assertTrue(src_auto.startswith("data:video/mp4;base64,"))
            auto_degs = archive_report.resolve_visual_degradations(args_auto, auto_manifest)
            self.assertEqual(len(auto_degs), 1)
            self.assertTrue(auto_degs[0]["degraded"])

            # 回归保护（Bugbot + Codex）：当自定义文件名 custom.mp4 的同名 .meta.json 体积失配时，
            # 应回退匹配 video-status.json 中体积吻合的 meta，并让 speedSegments 与 degradations 统一读取该绑定元数据
            custom_dir = tdir / "custom_mp4_case"
            custom_dir.mkdir()
            custom_manifest = custom_dir / "manifest.json"
            custom_manifest.write_text("[]", encoding="utf-8")
            custom_mp4 = custom_dir / "custom.mp4"
            custom_bytes = b"\x00\x00\x00\x18ftypmp42" + b"1" * 80
            custom_mp4.write_bytes(custom_bytes)
            # 同名 .meta.json 体积失配（过期）
            custom_mp4.with_suffix(".meta.json").write_text(
                json.dumps({"sizeBytes": 999999, "freezeDetectorDegraded": False, "speedSegments": []}),
                encoding="utf-8",
            )
            # video-status.json 中的 meta 体积吻合且含 speedSegments 与降级状态
            (custom_dir / "video-status.json").write_text(
                json.dumps(
                    {
                        "status": "ok",
                        "videoPath": str(custom_mp4),
                        "meta": {
                            "sizeBytes": len(custom_bytes),
                            "freezeDetector": "freezedetect-fallback",
                            "freezeDetectorDegraded": True,
                            "degradations": [{"stage": "source-clip", **status}],
                            "speedSegments": [{"startSec": 1.0, "endSec": 1.5, "rate": 6.0}],
                        },
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            args_custom = SimpleNamespace(
                video=None,
                video_note="",
                video_fallback_note="",
                no_video=False,
                local_diagnostic=True,
            )
            src_custom, _, _, _ = archive_report.resolve_visual_video_bundle(
                args_custom, custom_manifest, "local", "html"
            )
            self.assertTrue(src_custom.startswith("data:video/mp4;base64,"))
            self.assertEqual(len(archive_report.resolve_visual_degradations(args_custom, custom_manifest)), 1)
            self.assertEqual(len(archive_report.resolve_visual_speed_segments(args_custom, custom_manifest)), 1)

            # 回归保护（Bugbot）：--no-auto-compact 未启用静止探测时，后置复核也不调用 detect_freezes
            caps = prepare_video.detect_video_capabilities()
            if caps["available"]:
                short_src = tdir / "short_no_compact.mp4"
                out_no_compact = tdir / "out_no_compact.mp4"
                subprocess.run(
                    [
                        caps["ffmpeg"], "-y", "-hide_banner", "-loglevel", "error",
                        "-f", "lavfi", "-i", "testsrc=size=320x200:rate=24",
                        "-t", "1.2", "-pix_fmt", "yuv420p", str(short_src),
                    ],
                    check=True,
                )
                with mock.patch.object(
                    prepare_video,
                    "detect_freezes",
                    side_effect=AssertionError("detect_freezes must not run when auto_compact=False"),
                ):
                    meta_nc = prepare_video.compact_and_transcode(
                        [(short_src, 0.0, 1.2)],
                        out_no_compact,
                        auto_compact=False,
                        strip_leading_blank=False,
                    )
                self.assertEqual(meta_nc["freezeDetector"], "disabled")
                self.assertFalse(meta_nc["freezeDetectorDegraded"])
                self.assertEqual(meta_nc["degradations"], [])


if __name__ == "__main__":
    unittest.main()
