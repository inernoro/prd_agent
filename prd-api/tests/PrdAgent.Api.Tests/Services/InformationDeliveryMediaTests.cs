using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using PrdAgent.Api.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class InformationDeliveryMediaTests
{
    [Theory]
    [InlineData("16:00 前关闭", 4, "16:00")]
    [InlineData("首次提交当天16:00前", 7, "首次提交当天")]
    [InlineData("每包必须少于 200 条", 8, "每包必须少于 ")]
    [InlineData("5.25 个工作日", 2, "5.25")]
    [InlineData("1234567890", 5, "1234567890")]
    [InlineData("须按时提交", 3, "须按时")]
    public void DiagramAndCaptionKeepTheWholeNumberOnOneLine(string text, int preferred, string prefix)
    {
        Assert.Equal(prefix, text[..DeliveryMotion.Boundary(text, preferred)]);
    }

    [Fact]
    public void SpokenExceptionsAreNotDroppedOrSplicedAtVoiceBoundaries()
    {
        const string rule = "只有值班员确认安全，讲解员才能带学员返回。";
        const string tail = "迟到者仍留在室内。";
        const string first = "雨停不代表可以返回。";
        var ch = new InformationDeliveryChapter("何时返回", first + rule + tail, ["核对"])
            { Scene = new("decision", ["只有值班员确认安全", "讲解员才能带学员返回"], null), Focus = rule + tail };
        var shots = DeliveryMotion.Storyboard(ch, [(first, 6), (rule[..6], 1), (rule[6..], 3), (tail, 2)]);
        Assert.Equal(new[] { first, rule, tail }, shots.Select(s => s.Text));
        Assert.Equal(new[] { 0d, 6d, 10d }, shots.Select(s => s.At));
        Assert.Equal(new[] { false, true, false }, shots.Select(s => s.Diagram));
        Assert.Equal(new[] { false, true, true }, shots.Select(s => s.Focus));
    }

    [Fact]
    public async Task LaterConditionsChangeThePictureEvenAfterTheFirstRuleAndWithinASingleVoiceFile()
    {
        var dir = Directory.CreateTempSubdirectory("map-teaching-");
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(1));
        var ct = timeout.Token;
        try
        {
            const string speech = "开始下雨，讲解员停止观测。雨停不代表可以返回。只有值班员确认安全，讲解员才可以带原班学员返回。迟到者仍留在室内。";
            var ch = new InformationDeliveryChapter("何时能返回", speech, ["核对安全"])
                { Scene = new("decision", ["开始下雨", "讲解员停止观测"], null) };
            var font = new SixLabors.Fonts.FontCollection().Add(Path.Combine(AppContext.BaseDirectory, "Assets", "Fonts", "default.ttf"));
            var list = new List<string>();
            new DeliveryMotion(font).Draw(dir.FullName, list, ch, 0, 1, [(speech, 16d)], ct);
            double time = 0;
            var later = new List<string>();
            for (int i = 0; i < list.Count; i += 2)
            {
                if (time > 6.5)
                {
                    later.Add(list[i]);
                    later.Add(list[i + 1]);
                }
                time += double.Parse(list[i + 1].Split(' ')[1], CultureInfo.InvariantCulture);
            }
            Assert.InRange(time, 15.999, 16.001);
            // Compare only the illustrated area. Subtitles, counters and titles are not teaching motion.
            Assert.True(later.Count >= 12, "The explanation froze after the opening decision.");
            await File.WriteAllLinesAsync(Path.Combine(dir.FullName, "frames.txt"), later, ct);
            var raw = await Run(dir, ct, "ffmpeg", "-v", "error", "-nostdin", "-f", "concat", "-i", "frames.txt",
                "-vf", "crop=840:380:60:264,scale=160:64", "-vsync", "0", "-f", "framemd5", "-");
            Assert.True(raw.Split('\n').Where(s => s.StartsWith("0,")).Select(s => s.Split(',')[^1]).Distinct().Count() >= 6);
        }
        finally { dir.Delete(recursive: true); }
    }

    [Fact]
    public async Task InteractiveCourseDrawsChangingDiagramsWithinOneContinuousVoiceCue()
    {
        var dir = Directory.CreateTempSubdirectory("map-motion-test-");
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(1));
        var ct = timeout.Token;
        try
        {
            await Run(dir, ct, "ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
                "sine=frequency=220:sample_rate=24000:duration=1.4", "-b:a", "64k", "tone.mp3");
            var audio = await File.ReadAllBytesAsync(Path.Combine(dir.FullName, "tone.mp3"), ct);
            DeliveryScene[] scenes = [
                new("split", ["数量达到", "分批交接"], "126"),
                new("clock", ["当班", "登记"], "13:45"),
                new("handoff", ["值班员", "管理员"], null),
                new("sequence", ["登记", "取单", "交接"], null),
                new("decision", ["书面确认", "等待确认"], null),
                new("extract", ["保留原文", "提炼要点"], null),
                new("complete", ["发现缺口", "请作者补充可以留空"], null) { Excerpt = "可以留空" },
                new("options", ["读原文", "听音频", "看视频"], null),
                new("risk", ["漏了选项时", "用户可能误以为必须填写"], null),
                new("correction", ["有人误以为必须填写", "其实可以留空"], null),
                new("options", ["填写备注", "不输入直接开始"], null)
            ];
            var chapters = scenes.Select(scene => new InformationDeliveryChapter("现场交接",
                (scene.Kind == "options" ? "可选择" : "") +
                string.Join(scene.Kind == "handoff" ? "交给" : "，", scene.Labels) + scene.Value, ["交接"]) { Scene = scene }).ToArray();
            var segments = InformationDeliveryMediaRenderer.MatchNarration(chapters, chapters.Select(c => c.Narration).ToList())!;
            var video = Assert.Single(await InformationDeliveryMediaRenderer.RenderAsync(chapters, segments,
                Enumerable.Repeat(audio, chapters.Length).ToArray(), ["video"], ct));
            await File.WriteAllBytesAsync(Path.Combine(dir.FullName, "clip.mp4"), video.Bytes, ct);
            var raw = await Run(dir, ct, "ffmpeg", "-v", "error", "-xerror", "-nostdin", "-i", "clip.mp4",
                "-vf", "crop=896:362:32:222,scale=160:64", "-an", "-f", "framemd5", "-");
            var hashes = raw.Split('\n').Where(s => s.StartsWith("0,")).Select(s => s.Split(',')[^1]).ToArray();
            foreach (var chapter in video.Chapters)
            {
                Assert.Single(chapter.Cues);
                var subset = hashes.Skip((int)Math.Ceiling(chapter.Start * 12)).Take(11);
                Assert.True(subset.Distinct().Count() >= 5);
            }
        }
        finally { dir.Delete(recursive: true); }
    }

    [Fact]
    public async Task GaplessMp3UsesDecodedNarrationTimesInsteadOfEncoderPadding()
    {
        var dir = Directory.CreateTempSubdirectory("delivery-gapless-test-");
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(1));
        var ct = timeout.Token;
        try
        {
            await Run(dir, ct, "ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
                "sine=frequency=220:sample_rate=24000:duration=1.1", "-b:a", "64k", "with-header.mp3");
            var tone = await File.ReadAllBytesAsync(Path.Combine(dir.FullName, "with-header.mp3"), ct);
            var chapters = Enumerable.Repeat(new InformationDeliveryChapter("操作", "确认。", ["执行"]), 5).ToArray();
            var parts = chapters.Select(c => c.Narration).ToArray();
            var segments = InformationDeliveryMediaRenderer.MatchNarration(chapters, parts)!;
            var media = await InformationDeliveryMediaRenderer.RenderAsync(chapters, segments,
                Enumerable.Repeat(tone, 5).ToArray(), ["audio", "video"], ct);
            foreach (var item in media)
            {
                Assert.InRange(item.Chapters[4].Start, 4.399, 4.401);
                Assert.InRange(item.Chapters[^1].Duration, 1.099, 1.101);
                var filename = item.Format == "audio" ? "lesson.mp3" : "lesson.mp4";
                await File.WriteAllBytesAsync(Path.Combine(dir.FullName, filename), item.Bytes, ct);
                var raw = filename + ".pcm";
                await Run(dir, ct, "ffmpeg", "-v", "error", "-xerror", "-nostdin", "-i", filename, "-map", "0:a:0",
                    "-ac", "1", "-ar", "48000", "-f", "s16le", raw);
                Assert.InRange(new FileInfo(Path.Combine(dir.FullName, raw)).Length / 96000d, 5.49, 5.53);
            }
        }
        finally { dir.Delete(recursive: true); }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task VideoUsesOneContinuousAudioTrackAcrossPartsAndChapters(bool includeAudio)
    {
        var dir = Directory.CreateTempSubdirectory("delivery-track-test-");
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(1));
        var ct = timeout.Token;
        try
        {
            // 24 kHz MP3 frames are 24 ms. The first segment ends at 14.496 s, between AAC
            // packet boundaries. Concatenating independently primed AAC streams regressed DTS.
            async Task<byte[]> Tone(int frames)
            {
                var file = $"part-{frames}.mp3";
                await Run(dir, ct, "ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=24000",
                    "-frames:a", frames.ToString(CultureInfo.InvariantCulture), "-write_xing", "0", "-id3v2_version", "0", "-b:a", "64k", file);
                // Encoders may flush extra frames. Keep exactly N complete 192-byte CBR frames.
                var bytes = await File.ReadAllBytesAsync(Path.Combine(dir.FullName, file), ct);
                return bytes[..(frames * 192)];
            }
            var first = await Tone(604);
            var rest = await Tone(37);
            var chapters = Enumerable.Range(1, 5).Select(i =>
                new InformationDeliveryChapter($"第{i}章", i == 1 ? "准备。提交。" : "逐包核对。", ["核对"])).ToArray();
            var parts = new[] { "准备。", "提交。", "逐包核对。", "逐包核对。", "逐包核对。", "逐包核对。" };
            var segments = InformationDeliveryMediaRenderer.MatchNarration(chapters, parts)!;
            var media = await InformationDeliveryMediaRenderer.RenderAsync(chapters, segments,
                [first, rest, rest, rest, rest, rest], includeAudio ? ["audio", "video"] : ["video"], ct);
            var video = Assert.Single(media, item => item.Format == "video");
            Assert.Equal(includeAudio ? 2 : 1, media.Count);
            Assert.Equal(5, video.Chapters.Count);
            Assert.Equal(2, video.Chapters[0].Cues.Count);
            Assert.InRange(video.Chapters[0].Cues[1].Start, 14.49, 14.51);
            Assert.InRange(video.Chapters[4].Start, 18.03, 18.07);
            if (includeAudio)
                Assert.Equal(media.Single(m => m.Format == "audio").Chapters.Select(c => c.Start), video.Chapters.Select(c => c.Start));

            await File.WriteAllBytesAsync(Path.Combine(dir.FullName, "result.mp4"), video.Bytes, ct);
            await Run(dir, ct, "ffmpeg", "-v", "error", "-xerror", "-nostdin", "-i", "result.mp4",
                "-map", "0:a:0", "-map", "0:v:0", "-f", "null", "-");
            using var probe = JsonDocument.Parse(await Run(dir, ct, "ffprobe", "-v", "error", "-show_entries",
                "stream=codec_type,duration", "-of", "json", "result.mp4"));
            var tracks = probe.RootElement.GetProperty("streams").EnumerateArray().ToDictionary(
                s => s.GetProperty("codec_type").GetString()!,
                s => double.Parse(s.GetProperty("duration").GetString()!, CultureInfo.InvariantCulture));
            Assert.InRange(tracks["audio"], 18.91, 18.99);
            Assert.InRange(Math.Abs(tracks["video"] - tracks["audio"]), 0, 0.12);
        }
        finally { dir.Delete(recursive: true); }
    }

    static async Task<string> Run(DirectoryInfo dir, CancellationToken ct, string name, params string[] args)
    {
        var info = new ProcessStartInfo(name) { WorkingDirectory = dir.FullName, UseShellExecute = false,
            RedirectStandardError = true, RedirectStandardOutput = true };
        foreach (var arg in args) info.ArgumentList.Add(arg);
        using var process = Process.Start(info)!;
        var stdout = process.StandardOutput.ReadToEndAsync(ct);
        var stderr = process.StandardError.ReadToEndAsync(ct);
        try { await process.WaitForExitAsync(ct); }
        catch { if (!process.HasExited) process.Kill(entireProcessTree: true); throw; }
        Assert.True(process.ExitCode == 0, await stderr);
        return await stdout;
    }
}
