using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.DataProtection;
using PrdAgent.Api.Services.Speech;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Services;

public sealed class QuickCreationNarrationService(
    SpeechGenerationService speech, IAssetStorage storage, IDataProtectionProvider protection, QuickCreationPlaybackBuffer? buffer = null)
{
    private const int MaxPreviewChars = 100;
    private const int SampleRate = SpeechCapabilityPolicy.PcmSampleRate;
    private const int BytesPerSecond = SampleRate * 2;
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
        QuickCreationNarrationChoice choice, CancellationToken ct)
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
            var pcmPath = Path.Combine(workspace.FullName, "narration.pcm");
            var timings = new List<SceneTiming>(scenes.Count);
            var sourceStart = 0d;
            long samples = 0;
            var cueIndex = 0;
            await using (var pcm = File.Create(pcmPath))
            {
                foreach (var scene in scenes)
                {
                    var sourceDuration = scene!["durationSec"]!.GetValue<double>();
                    var sourceEnd = sourceStart + sourceDuration;
                    var sceneStart = samples;
                    var previousEnd = 0d;
                    var anchors = new List<TimeAnchor> { new(0, 0) };
                    while (cueIndex < captions.Length && (captions[cueIndex].FromSec < sourceEnd || timings.Count == scenes.Count - 1))
                    {
                        var cue = captions[cueIndex];
                        var nextStart = cueIndex + 1 < captions.Length ? captions[cueIndex + 1].FromSec - sourceStart : sourceDuration;
                        var localFrom = Math.Clamp(cue.FromSec - sourceStart, previousEnd, sourceDuration);
                        var localTo = Math.Clamp(Math.Min(cue.ToSec - sourceStart, nextStart), localFrom, sourceDuration);
                        samples += WriteSilence(pcm, localFrom - previousEnd);
                        anchors.Add(new((samples - sceneStart) / (double)SampleRate, localFrom));
                        var subtitleFrom = samples / (double)SampleRate;
                        foreach (var clip in narration.Clips[cueIndex])
                        {
                            var audio = await NormalizeAsync(clip, narration.Format, workspace.FullName, ct);
                            await pcm.WriteAsync(audio, ct);
                            samples += audio.Length / 2;
                        }
                        mix.Captions.Add(new(subtitleFrom, samples / (double)SampleRate, spokenCaptions[cueIndex]));
                        cueIndex++;
                        anchors.Add(new((samples - sceneStart) / (double)SampleRate, localTo));
                        previousEnd = localTo;
                    }
                    samples += WriteSilence(pcm, sourceDuration - previousEnd);
                    var duration = (samples - sceneStart) / (double)SampleRate;
                    anchors.Add(new(duration, sourceDuration));
                    timings.Add(new(duration, sourceDuration, anchors));
                    sourceStart = sourceEnd;
                }
            }
            mix.DurationSec = samples / (double)SampleRate;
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

    private static long WriteSilence(Stream pcm, double seconds)
    {
        var samples = (long)Math.Round(seconds * SampleRate);
        Span<byte> zeros = stackalloc byte[4096];
        zeros.Clear();
        for (var bytes = samples * 2; bytes > 0; bytes -= zeros.Length)
            pcm.Write(zeros[..(int)Math.Min(bytes, zeros.Length)]);
        return samples;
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

    private sealed record TimeAnchor(double At, double Source);
    private sealed record SceneTiming(double DurationSec, double SourceDurationSec, List<TimeAnchor> Anchors);
    private sealed record NarrationOverlay(List<SceneTiming> Timings, byte[] Aac, byte[] Opus);
}

public sealed record QuickCreationVoicePreviewRequest : QuickCreationVoiceRequest
{
    public string? PreviewText { get; init; }
}

public record QuickCreationVoiceRequest(string? ProfileId = null, long? ProfileRevision = null, string? VoiceId = null, double? Speed = null, string? StyleId = null);
