using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.DataProtection;
using PrdAgent.Api.Services.Speech;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using static PrdAgent.Api.Services.QuickCreationNarrationTimeline;

namespace PrdAgent.Api.Services;

public sealed class QuickCreationNarrationService(
    SpeechGenerationService speech, IAssetStorage storage, IDataProtectionProvider protection, QuickCreationPlaybackBuffer? buffer = null)
{
    private const int MaxPreviewChars = 100;
    private const int SampleRate = SpeechCapabilityPolicy.PcmSampleRate;
    private static readonly JsonSerializerOptions Json = QuickCreationBrowserPlayback.CompactJsonOptions;
    private static readonly string SampleText = "大家好，接下来用一个简短的故事，和你一起了解今天的重点。";

    public async Task<object?> GetOptionsAsync(string owner, bool projectVideo = false, CancellationToken ct = default)
    {
        var settings = await speech.GetSettingsAsync();
        var quotas = await speech.GetQuotasAsync(settings, owner);
        var profiles = (await speech.GetQuickCreationProfilesAsync(settings, projectVideo: projectVideo, ct: ct)).Select(entry => new
        {
            profileId = entry.Profile.Id, profileRevision = entry.Profile.Revision, profileName = entry.Profile.Name,
            quota = quotas[entry.Profile.Id],
            autoTone = entry.Profile.SupportsInstructions && DoubaoSpeech.SupportsDirections(entry.PreferredVoiceId),
            previewTextLimit = DoubaoSpeech.SupportsDirections(entry.PreferredVoiceId) ? Math.Min(entry.Profile.MaxTextChars, MaxPreviewChars) : 0,
            DefaultVoiceId = entry.PreferredVoiceId,
            entry.Profile.MinSpeed, entry.Profile.MaxSpeed,
            voices = entry.Voices.Select(voice => new { voice.Id, voice.Name, voice.Recommended, voice.Description, voice.Tags, voice.Styles }).ToArray(),
        }).ToArray();
        if (profiles.FirstOrDefault() is not { } selected) return null;
        return new
        {
            selected.profileId, selected.profileRevision, selected.profileName, selected.DefaultVoiceId, selected.quota, selected.autoTone, selected.previewTextLimit,
            selected.MinSpeed, selected.MaxSpeed, selected.voices, profiles,
        };
    }

    internal async Task<QuickCreationNarrationChoice?> ResolveAsync(QuickCreationVoiceRequest? request, bool required,
        bool projectVideo = false, CancellationToken ct = default)
    {
        // 只有服务端已核对来源的项目稿件，才以「未选择替换」表示沿用原音轨。
        if (projectVideo && !required && request == null) return null;
        var entry = (await speech.GetQuickCreationProfilesAsync(profileId: request?.ProfileId, ct: ct)).FirstOrDefault();
        if (entry == null)
        {
            if (required || request != null) throw new SpeechException("VOICE_UNAVAILABLE", "没有找到可用的配音，请重新选择音色或联系管理员检查语音配置。", 503);
            return null;
        }
        var profile = entry.Profile;
        var options = SpeechVoiceCatalog.NarrationOptions(profile, request?.ProfileRevision,
            request?.VoiceId ?? entry.PreferredVoiceId, request?.Speed, request?.StyleId);
        var voice = profile.Voices.Single(item => item.Id == options.VoiceId);
        return new(profile.Id, profile.Revision, voice.Id, voice.Name, options.Speed!.Value) { StyleId = request?.StyleId };
    }

    internal static string PreviewScript(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return SampleText;
        var script = text.Trim();
        if (SpeechCapabilityPolicy.CountCharacters(script) > MaxPreviewChars)
            throw new SpeechException("PREVIEW_TOO_LONG", $"单次试听最多 {MaxPreviewChars} 字，请缩短试听文案。");
        return script;
    }

    internal async Task<(byte[] Audio, string Mime)> PreviewAsync(string owner, QuickCreationNarrationChoice choice, CancellationToken ct,
        string? previewText = null)
    {
        var text = DoubaoSpeech.SupportsDirections(choice.VoiceId) ? PreviewScript(previewText) : SampleText;
        var sample = await speech.SynthesizeNarrationAsync(owner, Guid.NewGuid().ToString("N"), choice, [text], ct, previewOnly: true);
        return sample.Format == "pcm"
            ? (SpeechAudioMedia.WrapPcm16(sample.Clips[0][0], SampleRate, channels: 1), "audio/wav")
            : (sample.Clips[0][0], "audio/mpeg");
    }

    internal async Task<QuickCreationNarrationMix> CreateMixAsync(DesignArtifactRun run, byte[] original,
        QuickCreationNarrationChoice choice, CancellationToken ct, bool initialCreation = false)
    {
        var film = JsonNode.Parse(original)!.AsObject();
        var scenes = film["scenes"]!.AsArray();
        var captions = film["captions"]!.Deserialize<List<QuickCreationCaption>>(Json)!
            .Where(cue => !string.IsNullOrWhiteSpace(cue.Text)).OrderBy(cue => cue.FromSec).ToArray();
        var spokenCaptions = ReadSpokenCaptionTrack(run.QuickCreation, film["captionSource"] != null, captions);
        var narration = await speech.SynthesizeNarrationAsync(run.UserId, run.Id, choice, spokenCaptions, ct);
        var mix = new QuickCreationNarrationMix
        {
            Choice = choice, SceneSourcesSha256 = SceneHash(scenes), SpeechLogIds = narration.LogIds,
            UsesSpokenCaptions = true,
        };
        var workspace = Directory.CreateTempSubdirectory("map-quick-voice-");
        try
        {
            // 长片按段解码落盘，内存只需保留偏移量，不额外常驻整片的 PCM。
            var parts = new List<List<Clip>>(captions.Length);
            await using (var source = File.Create(Path.Combine(workspace.FullName, "parts.pcm")))
            {
                foreach (var line in narration.Clips)
                {
                    var clips = new List<Clip>(line.Count);
                    foreach (var segment in line)
                    {
                        var audio = await NormalizeAsync(segment, narration.Format, workspace.FullName, ct);
                        clips.Add(Measure(audio, source.Position / 2));
                        await source.WriteAsync(audio, ct);
                    }
                    parts.Add(clips);
                    line.Clear();
                }
            }
            var target = FitTarget(run, initialCreation, choice);
            var timeline = new QuickCreationNarrationTimeline(
                scenes.Select(s => s!["durationSec"]!.GetValue<double>()).ToArray(), captions, parts, target);
            var pcmPath = await RenderTimelineAsync(timeline, workspace.FullName, ct);
            var timings = timeline.Align(new FileInfo(pcmPath).Length / 2, spokenCaptions, mix);
            CheckDuration(mix.DurationSec, target);
            if (!run.QuickCreation!.Trial && mix.DurationSec > QuickCreationExportWorker.MaximumBrowserFilmSeconds)
                throw new SpeechException("NARRATION_TOO_LONG_TO_EXPORT", "所选语速使成片超出云端导出的时长。原配音仍可播放和导出。", 409);
            var aac = Path.Combine(workspace.FullName, "audio.mp4");
            var opus = Path.Combine(workspace.FullName, "audio.webm");
            await EncodeAsync(pcmPath, aac, "aac", "96k", ct);
            await EncodeAsync(pcmPath, opus, "libopus", "64k", ct);
            var overlay = new NarrationOverlay(timings, await File.ReadAllBytesAsync(aac, ct), await File.ReadAllBytesAsync(opus, ct));
            var bytes = Protector(run, mix).Protect(JsonSerializer.SerializeToUtf8Bytes(overlay, Json));
            var asset = await storage.SaveAsync(bytes, "application/octet-stream", ct, "web-hosting", "bin", extensionHint: ".bin");
            mix.AssetKey = asset.Key ?? throw new InvalidOperationException("没有保存配音资产");
            return mix;
        }
        finally { workspace.Delete(recursive: true); }
    }

    internal static string[] ReadSpokenCaptionTrack(QuickCreationInput? input, bool hasDeclaredCaptionSource,
        IReadOnlyList<QuickCreationCaption> captions)
    {
        var text = captions.Select(cue => cue.Text).ToArray();
        if (hasDeclaredCaptionSource || input?.TemplateId != "caption-news" || text.Length < 2) return text;
        var legacyGloss = text.Select(SpokenCaptionText).ToArray();
        // The old caption-news recipe put an English gloss in every Chinese cue.
        // An isolated switch of language could be part of the author's narration.
        return text.Zip(legacyGloss).All(pair => pair.First != pair.Second) ? legacyGloss : text;
    }

    internal static string SpokenCaptionText(string cue)
    {
        var lines = cue.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        return lines.Length > 1 && ContainsHan(lines[0]) && lines.Skip(1).Any(IsEnglishGlossLine)
            ? string.Join('\n', lines.Where(line => !IsEnglishGlossLine(line)))
            : cue;
    }

    private static bool IsEnglishGlossLine(string line) => !ContainsHan(line) && line.Any(char.IsAsciiLetter);

    private static bool ContainsHan(string value) =>
        value.Any(character => character is >= '\u3400' and <= '\u4dbf' or >= '\u4e00' and <= '\u9fff');

    internal Task<byte[]> ReadPlaybackAsync(DesignArtifactRun run, IDesignArtifactWorkspaceBroker broker, CancellationToken ct)
        => buffer == null ? LoadPlaybackAsync(run, broker, ct) : buffer.GetAsync(run, () => LoadPlaybackAsync(run, broker, ct), ct);

    private async Task<byte[]> LoadPlaybackAsync(DesignArtifactRun run, IDesignArtifactWorkspaceBroker broker, CancellationToken ct)
    {
        var package = await broker.ReadCommittedCodeFilmAsync(run, ct);
        var bytes = Convert.FromBase64String(package.Files.Single(file => file.Path == "film-bundle.json").ContentBase64);
        var suppressCaptionOverlay = !QuickCreationCatalog.ShowCaptionsByDefault(run.QuickCreation?.TemplateId);
        if (!suppressCaptionOverlay && run.QuickCreationNarrationMix == null) return bytes;
        var film = JsonNode.Parse(bytes)!.AsObject();
        if (suppressCaptionOverlay && film["captionSource"] == null) film["defaultCaptions"] = false;
        if (run.QuickCreationNarrationMix is not { } mix) return JsonSerializer.SerializeToUtf8Bytes(film, Json);
        var overlayBytes = await storage.TryDownloadBytesAsync(mix.AssetKey, ct)
            ?? throw new InvalidOperationException("没能读取已保存的配音");
        var overlay = JsonSerializer.Deserialize<NarrationOverlay>(Protector(run, mix).Unprotect(overlayBytes), Json)!;
        var scenes = film["scenes"]!.AsArray();
        if (SceneHash(scenes) != mix.SceneSourcesSha256 || overlay.Timings.Count != scenes.Count)
            throw new InvalidOperationException("新配音与原画面不匹配");
        for (var i = 0; i < scenes.Count; i++)
        {
            scenes[i]!["durationSec"] = overlay.Timings[i].DurationSec;
            scenes[i]!["sourceDurationSec"] = overlay.Timings[i].SourceDurationSec;
            scenes[i]!["timeMap"] = JsonSerializer.SerializeToNode(overlay.Timings[i].Anchors, Json);
        }
        film["durationSec"] = mix.DurationSec;
        film["aac"] = Convert.ToBase64String(overlay.Aac);
        film["opus"] = Convert.ToBase64String(overlay.Opus);
        film["captions"] = JsonSerializer.SerializeToNode(mix.Captions, Json);
        return JsonSerializer.SerializeToUtf8Bytes(film, Json);
    }

    private IDataProtector Protector(DesignArtifactRun run, QuickCreationNarrationMix mix)
        => protection.CreateProtector("map.quick-creation.narration.v1", run.UserId, run.Id, mix.Revision);

    private static string SceneHash(JsonArray scenes)
        => SpeechCapabilityPolicy.Hash(string.Join("\n", scenes.Select(scene => scene!["code"]!.GetValue<string>())));

    internal static int? FitTarget(DesignArtifactRun run, bool initialCreation, QuickCreationNarrationChoice choice)
    {
        if (run.QuickCreation is not { Trial: false, TargetDurationSec: 300 or 600 } input || choice.Speed != 1)
            return null;
        if (initialCreation) return input.TargetDurationSec;

        // 旧作品和主动换音保留原节奏。首次配音失败后，按原选项重试仍需遵守所选片长。
        if (run.QuickCreationNarrationMix != null || string.IsNullOrWhiteSpace(run.QuickCreationNarrationError)
            || input.Narration is not { } original) return null;
        // 重试会刷新目录版本和音色显示名，用户选择的档案、音色、读法和语速才决定是否换音。
        return original.ProfileId == choice.ProfileId && original.VoiceId == choice.VoiceId
            && original.StyleId == choice.StyleId && original.Speed == choice.Speed ? input.TargetDurationSec : null;
    }

    internal static async Task<string> RenderTimelineAsync(QuickCreationNarrationTimeline timeline, string workspace, CancellationToken ct)
    {
        var input = Path.Combine(workspace, "narration.pcm");
        await using (var parts = File.OpenRead(Path.Combine(workspace, "parts.pcm")))
        await using (var pcm = File.Create(input))
        {
            var buffer = new byte[64 * 1024];
            foreach (var line in timeline.Lines)
            {
                // 新文件内未写入的区间读作零采样，保留原稿的无声部分。
                pcm.Position = line.Start * 2;
                foreach (var part in line.Parts)
                {
                    parts.Position = part.Offset * 2;
                    for (var remaining = part.Samples * 2; remaining > 0;)
                    {
                        var chunk = buffer.AsMemory(0, Math.Min(buffer.Length, remaining));
                        await parts.ReadExactlyAsync(chunk, ct);
                        await pcm.WriteAsync(chunk, ct);
                        remaining -= chunk.Length;
                    }
                }
            }
            pcm.SetLength(timeline.Samples * 2);
        }
        if (timeline.Tempo == 1) return input;
        var output = Path.Combine(workspace, "paced.pcm");
        var filter = FormattableString.Invariant($"atrim=start_sample={timeline.Intro},asetpts=PTS-STARTPTS,atempo={timeline.Tempo:F7},adelay={timeline.Intro}S:all=1");
        await FfmpegAsync(["-f", "s16le", "-ar", SampleRate.ToString(CultureInfo.InvariantCulture), "-ac", "1",
            "-i", input, "-af", filter, "-f", "s16le", output], ct);
        return output;
    }

    private static async Task<byte[]> NormalizeAsync(byte[] clip, string format, string workspace, CancellationToken ct)
    {
        if (format == "pcm" && clip.Length % 2 == 0) return clip;
        var input = Path.Combine(workspace, "clip.mp3");
        var output = Path.Combine(workspace, "clip.pcm");
        await File.WriteAllBytesAsync(input, clip, ct);
        await FfmpegAsync(["-f", "mp3", "-i", input, "-map", "0:a:0", "-ar", SampleRate.ToString(), "-ac", "1",
            "-f", "s16le", output], ct);
        var bytes = await File.ReadAllBytesAsync(output, ct);
        if (bytes.Length is 0 || bytes.Length % 2 != 0) throw new InvalidOperationException("配音解码后的音频无效");
        return bytes;
    }

    private static Task EncodeAsync(string input, string output, string codec, string bitrate, CancellationToken ct)
        => FfmpegAsync(["-f", "s16le", "-ar", SampleRate.ToString(), "-ac", "1", "-i", input,
            "-c:a", codec, "-b:a", bitrate, output], ct);

    private static async Task FfmpegAsync(string[] args, CancellationToken ct)
    {
        var info = new ProcessStartInfo("ffmpeg") { UseShellExecute = false, RedirectStandardError = true, CreateNoWindow = true };
        foreach (var arg in new[] { "-v", "error", "-nostdin", "-y", "-protocol_whitelist", "file,pipe" }.Concat(args))
            info.ArgumentList.Add(arg);
        using var process = Process.Start(info) ?? throw new InvalidOperationException("暂时无法处理配音");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(60));
        var errors = process.StandardError.ReadToEndAsync(timeout.Token);
        try
        {
            await process.WaitForExitAsync(timeout.Token);
            await errors;
        }
        catch (OperationCanceledException)
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            await process.WaitForExitAsync(CancellationToken.None);
            throw;
        }
        if (process.ExitCode != 0) throw new InvalidOperationException("配音编码没有完成");
    }

    private sealed record NarrationOverlay(List<SceneTiming> Timings, byte[] Aac, byte[] Opus);
}

public sealed record QuickCreationVoicePreviewRequest : QuickCreationVoiceRequest
{
    public string? PreviewText { get; init; }
}

public record QuickCreationVoiceRequest(string? ProfileId = null, long? ProfileRevision = null, string? VoiceId = null, double? Speed = null, string? StyleId = null);
