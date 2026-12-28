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
            var frames = new List<string>();
            var audioChapters = new List<InformationDeliveryChapterTime>();
            var audioStart = 0d;
            var voiceIndex = 0;
            var needsGaplessEncode = false;
            var family = formats.Contains("video") ? new FontCollection().Add(
                Path.Combine(AppContext.BaseDirectory, "Assets", "Fonts", "default.ttf")) : default;
            var motion = chapters.Any(c => c.Scene != null) && formats.Contains("video")
                ? new DeliveryMotion(family) : null;
            for (var i = 0; i < chapters.Count; i++)
            {
                var audioCues = new List<InformationDeliveryCue>();
                var spans = new List<(string Text, double Duration)>();
                var audioBegin = audioStart;
                while (voiceIndex < segments.Count && segments[voiceIndex].Chapter == i)
                {
                    var n = voiceIndex++;
                    var segment = segments[n];
                    var audio = $"voice-{n}.mp3";
                    audioNames.Add(audio);
                    await WriteVoiceAsync(working.FullName, audio, voices[n], ct);
                    var (duration, trimmed) = await MeasureVoiceAsync(working.FullName, audio, ct);
                    needsGaplessEncode |= trimmed;
                    audioCues.Add(new(audioStart, segment.Offset, segment.Text.Length));
                    audioStart += duration;
                    if (!formats.Contains("video")) continue;
                    if (motion != null)
                    {
                        spans.Add((segment.Text, duration));
                        continue;
                    }
                    var frame = $"frame-{n}.png";
                    DrawNarration(family, chapters[i].Title, segment, chapters.Count, Path.Combine(working.FullName, frame));
                    frames.Add($"file '{frame}'");
                    frames.Add("duration " + duration.ToString("F6", CultureInfo.InvariantCulture));
                }
                motion?.Draw(working.FullName, frames, chapters[i], i, chapters.Count, spans, ct);
                audioChapters.Add(new(chapters[i].Title, audioBegin, audioStart - audioBegin) { Cues = audioCues });
            }
            if (formats.Contains("audio"))
            {
                // Copy ordinary CBR frames losslessly. A stream copy cannot preserve every
                // segment's gapless trim metadata; encode those decoded samples as one track.
                var audio = await JoinAsync(working.FullName, audioNames, "lesson.mp3", needsGaplessEncode
                    ? ["-map", "0:a:0", "-af", "asetpts=N/SR/TB", "-c:a", "libmp3lame", "-b:a", "96k"]
                    : ["-map", "0:a:0", "-c:a", "copy"], ct);
                // Stream copy can succeed even when a decoder will drop a packet at a join.
                await LaunchAsync(working.FullName, "ffmpeg", [
                    "-loglevel", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file,pipe",
                    "-f", "mp3", "-i", "lesson.mp3", "-map", "0:a:0", "-f", "null", "-",
                ], ct);
                media.Add(new("audio", audio, audioChapters));
            }
            if (formats.Contains("video"))
            {
                // A separately encoded AAC clip has its own priming packets. Stream-copying clips
                // can move timestamps backwards at a join. Encode the whole narration once, with
                // slides and player cues on the same clock. The final file marks the last duration.
                frames.Add(frames[^2]);
                await File.WriteAllLinesAsync(Path.Combine(working.FullName, "frames.list"), frames, ct);
                var video = await JoinAsync(working.FullName, audioNames, "lesson.mp4", [
                    "-protocol_whitelist", "file,pipe", "-f", "concat", "-safe", "1", "-i", "frames.list",
                    // A concat demuxer can inherit the preceding duration on the repeated image.
                    // Trim the picture stream only. Never cut off the last spoken word.
                    "-map", "1:v:0", "-map", "0:a:0", "-vf", "fps=12:round=down,trim=duration=" + audioStart.ToString("F6", CultureInfo.InvariantCulture),
                    "-af", "asetpts=N/SR/TB",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
                    "-threads", "2", "-c:a", "aac", "-ar", "48000", "-ac", "1", "-movflags", "+faststart",
                ], ct);
                await CheckVideoTimelineAsync(working.FullName, audioStart, ct);
                media.Add(new("video", video, audioChapters));
            }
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

    // Some speech providers concatenate MP3 chunks with an ID3 header between them.
    // ffprobe groups such a header with the next audio packet. Only trust packet
    // boundaries and keep every encoded frame, including any "ID3" inside its payload.
    internal static byte[] RemovePacketTags(byte[] voice, string packetMap)
    {
        using var probe = System.Text.Json.JsonDocument.Parse(packetMap);
        using var output = new MemoryStream();
        var copied = 0;
        foreach (var packet in probe.RootElement.GetProperty("packets").EnumerateArray())
        {
            if (!packet.TryGetProperty("pos", out var position) || !int.TryParse(position.ToString(), out var start)
                || start < copied || start >= voice.Length || !voice.AsSpan(start).StartsWith("ID3"u8)) continue;
            if (!packet.TryGetProperty("size", out var size) || !int.TryParse(size.ToString(), out var bytes)
                || bytes < 14 || bytes > voice.Length - start)
                throw new InvalidOperationException("讲解音轨分段边界无效");

            var data = voice.AsSpan(start, bytes);
            while (data.StartsWith("ID3"u8))
            {
                if (data.Length < 14 || data[3] is < 2 or > 4 || (data[6] | data[7] | data[8] | data[9]) >= 128)
                    throw new InvalidOperationException("讲解音轨的分段标签无效");
                // ID3v2 size is four 7-bit integers, excluding the header and optional v2.4 footer.
                var length = (data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9];
                var skip = 10 + length + (data[3] == 4 && (data[5] & 0x10) != 0 ? 10 : 0);
                if (skip > data.Length - 4) throw new InvalidOperationException("讲解音轨的分段标签越过音频帧");
                data = data[skip..];
            }
            if (data[0] != 0xff || (data[1] & 0xe6) != 0xe2)
                throw new InvalidOperationException("讲解音轨缺少有效的 MP3 帧");
            output.Write(voice, copied, start - copied);
            copied = start + bytes - data.Length;
        }
        if (copied == 0) return voice;
        output.Write(voice, copied, voice.Length - copied);
        return output.ToArray();
    }

    private static async Task WriteVoiceAsync(string folder, string name, byte[] voice, CancellationToken ct)
    {
        var path = Path.Combine(folder, name);
        await File.WriteAllBytesAsync(path, voice, ct);
        if (voice.Length <= 1 || voice.AsSpan(1).IndexOf("ID3"u8) < 0) return;
        var packets = await LaunchAsync(folder, "ffprobe", [
            "-v", "error", "-protocol_whitelist", "file,pipe", "-f", "mp3", "-select_streams", "a:0",
            "-show_entries", "packet=pos,size", "-of", "json", name,
        ], ct);
        var clean = RemovePacketTags(voice, packets);
        if (!ReferenceEquals(clean, voice)) await File.WriteAllBytesAsync(path, clean, ct);
    }

    private static async Task<byte[]> JoinAsync(
        string folder, IReadOnlyList<string> names, string destination, string[] options, CancellationToken ct)
    {
        var listPath = destination + ".list";
        await File.WriteAllLinesAsync(Path.Combine(folder, listPath), names.Select(name => $"file '{name}'"), ct);
        await LaunchAsync(folder, "ffmpeg", [
            "-loglevel", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file,pipe",
            "-f", "concat", "-safe", "1", "-i", listPath, .. options, destination,
        ], ct, wholeVideo: destination == "lesson.mp4");
        var output = new FileInfo(Path.Combine(folder, destination));
        if (output.Length is <= 0 or > 64 * 1024 * 1024)
            throw new InvalidOperationException("讲解产物过大或没有内容，请拆分课程后重试");
        return await File.ReadAllBytesAsync(output.FullName, ct);
    }

    // Container durations include encoder delay and padding. Decode the actual sample counts
    // so that one short gap per segment does not move the fifth chapter into the fourth.
    private static async Task<(double Duration, bool Trimmed)> MeasureVoiceAsync(
        string folder, string name, CancellationToken ct)
    {
        var result = await LaunchAsync(folder, "ffprobe", [
            "-v", "error", "-protocol_whitelist", "file,pipe", "-f", "mp3", "-select_streams", "a:0",
            "-read_intervals", "%+301", "-show_entries", "frame=nb_samples:stream=sample_rate", "-of", "json", name,
        ], ct);
        using var probe = System.Text.Json.JsonDocument.Parse(result);
        var root = probe.RootElement;
        if (!root.TryGetProperty("streams", out var streams) || streams.GetArrayLength() != 1
            || !int.TryParse(streams[0].GetProperty("sample_rate").GetString(), CultureInfo.InvariantCulture, out var rate)
            || rate <= 0 || !root.TryGetProperty("frames", out var frames))
            throw new InvalidOperationException("讲解音轨没有可用的采样信息");
        long samples = 0;
        var trimmed = false;
        foreach (var frame in frames.EnumerateArray())
        {
            var count = frame.GetProperty("nb_samples").GetInt32();
            samples += count;
            trimmed |= count != (rate >= 32000 ? 1152 : 576);
        }
        var seconds = (double)samples / rate;
        if (seconds is <= 0 or > 300)
            throw new InvalidOperationException("讲解音轨没有可用的时长");
        return (seconds, trimmed);
    }

    private static async Task CheckVideoTimelineAsync(string folder, double duration, CancellationToken ct)
    {
        var result = await LaunchAsync(folder, "ffprobe", [
            "-v", "error", "-protocol_whitelist", "file,pipe", "-f", "mov",
            "-show_entries", "stream=codec_type,duration", "-of", "json", "lesson.mp4",
        ], ct);
        using var probe = System.Text.Json.JsonDocument.Parse(result);
        var missing = new HashSet<string> { "audio", "video" };
        foreach (var track in probe.RootElement.GetProperty("streams").EnumerateArray())
            if (track.TryGetProperty("duration", out var value)
                && double.TryParse(value.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds)
                && Math.Abs(seconds - duration) <= 0.12)
                missing.Remove(track.GetProperty("codec_type").GetString()!);
        if (missing.Count != 0)
            throw new InvalidOperationException("讲解音画长度与课程分段不一致");
    }

    private static async Task<string> LaunchAsync(
        string folder, string executable, IReadOnlyList<string> args, CancellationToken ct, bool wholeVideo = false)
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
        timeout.CancelAfter(TimeSpan.FromMinutes(wholeVideo ? 4 : 2));
        try
        {
            await process.WaitForExitAsync(timeout.Token);
            var diagnostic = await errors;
            if (process.ExitCode != 0)
            {
                // Keep raw process output private. Leave enough information in the server log
                // to distinguish an invalid timeline from a damaged input or a storage failure.
                var cause = diagnostic.Contains("Non-monotonic DTS", StringComparison.OrdinalIgnoreCase) ? "时间戳回退"
                    : diagnostic.Contains("No space left", StringComparison.OrdinalIgnoreCase) ? "临时空间不足"
                    : diagnostic.Contains("Invalid data", StringComparison.OrdinalIgnoreCase) ? "输入无效" : "媒体工具退出";
                throw new InvalidOperationException($"讲解媒体合成失败（{executable}，{cause}，退出码 {process.ExitCode}）");
            }
            return await output;
        }
        catch
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            throw;
        }
    }
}
