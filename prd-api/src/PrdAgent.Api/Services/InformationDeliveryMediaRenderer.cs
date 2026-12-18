using System.Diagnostics;
using System.Globalization;
using PrdAgent.Core.Models;
using SixLabors.Fonts;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.Drawing.Processing;
using SixLabors.ImageSharp.PixelFormats;
using SixLabors.ImageSharp.Processing;

namespace PrdAgent.Api.Services;

internal sealed record InformationDeliveryRenderedMedia(
    string Format, byte[] Bytes, List<InformationDeliveryChapterTime> Chapters);

internal static class InformationDeliveryMediaRenderer
{
    internal sealed record Segment(int Chapter, int Offset, string Text);

    // Every voice must belong to this actor and match the next span of the confirmed narration.
    // In particular a voice cannot borrow a sentence from the next chapter.
    internal static IReadOnlyList<Segment>? MatchNarration(
        IReadOnlyList<InformationDeliveryChapter> chapters, IReadOnlyList<string> voices)
    {
        var segments = new List<Segment>();
        var chapter = 0;
        var offset = 0;
        foreach (var text in voices)
        {
            if (chapter >= chapters.Count || string.IsNullOrWhiteSpace(text)) return null;
            var expected = chapters[chapter].Narration;
            if (!expected.AsSpan(offset).StartsWith(text.AsSpan(), StringComparison.Ordinal)) return null;
            segments.Add(new(chapter, offset, text));
            offset += text.Length;
            if (offset == expected.Length) { chapter++; offset = 0; }
        }
        return chapter == chapters.Count ? segments : null;
    }

    public static async Task<IReadOnlyList<InformationDeliveryRenderedMedia>> RenderAsync(
        IReadOnlyList<InformationDeliveryChapter> chapters, IReadOnlyList<Segment> segments, IReadOnlyList<byte[]> voices,
        IReadOnlyCollection<string> formats, CancellationToken ct)
    {
        var working = Directory.CreateTempSubdirectory("map-information-delivery-");
        try
        {
            var media = new List<InformationDeliveryRenderedMedia>();
            var audioNames = new List<string>();
            var videoNames = new List<string>();
            var audioChapters = new List<InformationDeliveryChapterTime>();
            var videoChapters = new List<InformationDeliveryChapterTime>();
            var audioStart = 0d;
            var videoStart = 0d;
            var voiceIndex = 0;
            var family = formats.Contains("video") ? new FontCollection().Add(
                Path.Combine(AppContext.BaseDirectory, "Assets", "Fonts", "default.ttf")) : default;
            for (var i = 0; i < chapters.Count; i++)
            {
                var audioCues = new List<InformationDeliveryCue>();
                var videoCues = new List<InformationDeliveryCue>();
                var audioBegin = audioStart;
                var videoBegin = videoStart;
                while (voiceIndex < segments.Count && segments[voiceIndex].Chapter == i)
                {
                    var n = voiceIndex++;
                    var segment = segments[n];
                    var audio = $"voice-{n}.mp3";
                    audioNames.Add(audio);
                    await File.WriteAllBytesAsync(Path.Combine(working.FullName, audio), voices[n], ct);
                    var duration = await DurationAsync(working.FullName, audio, ct);
                    audioCues.Add(new(audioStart, segment.Offset, segment.Text.Length));
                    audioStart += duration;
                    if (!formats.Contains("video")) continue;
                    var frame = $"frame-{n}.png";
                    DrawNarration(family, chapters[i].Title, segment, chapters.Count, Path.Combine(working.FullName, frame));
                    var video = $"chapter-{n}.mp4";
                    videoNames.Add(video);
                    await LaunchAsync(working.FullName, "ffmpeg", [
                        "-loglevel", "error", "-nostdin", "-protocol_whitelist", "file,pipe",
                        "-loop", "1", "-framerate", "12", "-i", frame,
                        "-protocol_whitelist", "file,pipe", "-f", "mp3", "-i", audio, "-map", "0:v:0", "-map", "1:a:0",
                        "-c:v", "libx264", "-preset", "ultrafast", "-tune", "stillimage", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-ar", "48000", "-ac", "1", "-t", duration.ToString("F6", CultureInfo.InvariantCulture),
                        "-shortest", "-threads", "2", video,
                    ], ct);
                    videoCues.Add(new(videoStart, segment.Offset, segment.Text.Length));
                    videoStart += await DurationAsync(working.FullName, video, ct);
                }
                audioChapters.Add(new(chapters[i].Title, audioBegin, audioStart - audioBegin) { Cues = audioCues });
                videoChapters.Add(new(chapters[i].Title, videoBegin, videoStart - videoBegin) { Cues = videoCues });
            }
            if (formats.Contains("audio"))
                media.Add(new("audio", await JoinAsync(working.FullName, audioNames, "lesson.mp3", ["-map", "0:a:0", "-c:a", "copy"], ct), audioChapters));
            if (formats.Contains("video"))
                media.Add(new("video", await JoinAsync(working.FullName, videoNames, "lesson.mp4", ["-c", "copy", "-movflags", "+faststart"], ct), videoChapters));
            return media;
        }
        finally
        {
            try { working.Delete(recursive: true); } catch (IOException) { /* Temporary storage is reclaimed by the host. */ }
        }
    }

    // The bundled font lacks some full-width ASCII glyphs. Change only the painted line,
    // never the source, saved chapter title or narration offsets used by the player.
    internal static string FrameText(Font font, string content)
    {
        var line = string.Join(" ", content.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return string.Create(line.Length, (line, font), static (span, state) =>
        {
            for (var i = 0; i < state.line.Length; i++)
            {
                var ch = state.line[i];
                span[i] = ch is >= '\uFF01' and <= '\uFF5E' &&
                    (!state.font.TryGetGlyphs(new SixLabors.Fonts.Unicode.CodePoint(ch), out var glyphs)
                     || glyphs.Count == 0 || glyphs[0].GlyphMetrics.GlyphType == GlyphType.Fallback)
                    ? (char)(ch - 0xFEE0) : ch;
            }
        });
    }

    private static void DrawNarration(FontFamily family, string title, Segment segment, int count, string destination)
    {
        using var image = new Image<Rgba32>(1280, 720, Color.ParseHex("F7F8FC"));
        var ink = Color.ParseHex("182347");
        var secondary = Color.ParseHex("354D81");
        image.Mutate(canvas =>
        {
            canvas.Fill(Color.ParseHex("E2E7F5"), new RectangleF(0, 0, 1280, 12));
            canvas.Fill(Color.ParseHex("3157BB"), new RectangleF(0, 0, 1280f * (segment.Chapter + 1) / count, 12));
            canvas.DrawText($"第 {segment.Chapter + 1} 章  /  共 {count} 章", family.CreateFont(28), secondary, new PointF(68, 60));
            void Write(string content, int fontSize, int y)
            {
                var font = family.CreateFont(fontSize);
                var line = FrameText(font, content);
                var style = new RichTextOptions(font) {
                    Origin = new PointF(68, y), WrappingLength = 1144, WordBreaking = WordBreaking.BreakWord,
                };
                canvas.DrawText(style, line, ink);
            }
            Write(title, title.Length > 50 ? 32 : 41, 126);
            Write(segment.Text, 46, 342);
        });
        image.SaveAsPng(destination);
    }

    private static async Task<byte[]> JoinAsync(
        string folder, IReadOnlyList<string> names, string destination, string[] options, CancellationToken ct)
    {
        var listPath = destination + ".list";
        await File.WriteAllLinesAsync(Path.Combine(folder, listPath), names.Select(name => $"file '{name}'"), ct);
        await LaunchAsync(folder, "ffmpeg", [
            "-loglevel", "error", "-nostdin", "-protocol_whitelist", "file,pipe",
            "-f", "concat", "-safe", "1", "-i", listPath, .. options, destination,
        ], ct);
        var output = new FileInfo(Path.Combine(folder, destination));
        if (output.Length is <= 0 or > 64 * 1024 * 1024)
            throw new InvalidOperationException("讲解产物过大或没有内容，请拆分课程后重试");
        return await File.ReadAllBytesAsync(output.FullName, ct);
    }

    private static async Task<double> DurationAsync(string folder, string name, CancellationToken ct)
    {
        var result = await LaunchAsync(folder, "ffprobe", [
            "-v", "error", "-protocol_whitelist", "file,pipe", "-f", name.EndsWith(".mp3", StringComparison.Ordinal) ? "mp3" : "mov",
            "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", name,
        ], ct);
        if (!double.TryParse(result.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds)
            || !double.IsFinite(seconds) || seconds is <= 0 or > 300)
            throw new InvalidOperationException("讲解音轨没有可用的时长");
        return seconds;
    }

    private static async Task<string> LaunchAsync(
        string folder, string executable, IReadOnlyList<string> args, CancellationToken ct)
    {
        if (executable is not ("ffmpeg" or "ffprobe"))
            throw new InvalidOperationException("不支持的本地媒体工具");
        using var process = new Process {
            StartInfo = new ProcessStartInfo(executable) { WorkingDirectory = folder, UseShellExecute = false,
                RedirectStandardError = true, RedirectStandardOutput = true },
        };
        // The worker needs only local files and executables, never the application's credentials.
        process.StartInfo.Environment.Clear();
        process.StartInfo.Environment["PATH"] = Environment.GetEnvironmentVariable("PATH");
        foreach (var arg in args) process.StartInfo.ArgumentList.Add(arg);
        process.Start();
        var output = process.StandardOutput.ReadToEndAsync(ct);
        var errors = process.StandardError.ReadToEndAsync(ct);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromMinutes(2));
        try
        {
            await process.WaitForExitAsync(timeout.Token);
            await errors;
            if (process.ExitCode != 0) throw new InvalidOperationException("讲解媒体合成失败");
            return await output;
        }
        catch
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            throw;
        }
    }
}
