using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.Speech;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.LlmGateway.Transformers;
using Xunit;

namespace PrdAgent.Api.Tests.Speech;

public sealed class XiaoheSpeechTests
{
    private static readonly DoubaoTtsTransformer Transformer = new();
    private static Dictionary<string, object> Config(string resource) => new() { ["resourceId"] = resource };
    private static JsonObject Request(string resource, string? style = null, bool continuation = false)
    {
        var profile = SpeechVoiceCatalog.StarterForResource("authorized-pool", resource);
        SpeechCapabilityPolicy.ValidateProfile(profile);
        var options = SpeechVoiceCatalog.NarrationOptions(profile, profile.Revision, profile.DefaultVoiceId, 1.07, style);
        return SpeechCapabilityPolicy.BuildRequestBody(new SpeechRun
        {
            ProfileSnapshot = profile, VoiceId = options.VoiceId!, Text = "原文。", Speed = options.Speed!.Value,
            Format = options.Format!, Instructions = options.Instructions, Emotion = options.Emotion,
        }, continuation: continuation);
    }

    [Theory]
    [InlineData(DoubaoSpeech.Resource2, "小何2.0", DoubaoSpeech.Xiaohe2, 4)]
    [InlineData(DoubaoSpeech.Resource3, "小何3.0", DoubaoSpeech.Xiaohe3, 86)]
    public void CatalogAndAllPresetsRoundTrip(string resource, string name, string id, int styleCount)
    {
        var profile = SpeechVoiceCatalog.StarterForResource("authorized-pool", resource);
        var voice = Assert.Single(Assert.Single(SpeechVoiceCatalog.Read([profile], true, name)).Voices);
        Assert.Equal(id, voice.Id);
        Assert.NotEmpty(voice.Tags);
        Assert.False(string.IsNullOrEmpty(voice.Description));
        Assert.Equal(styleCount, voice.Styles.Select(s => s.Id).Distinct().Count());
        foreach (var style in voice.Styles)
        {
            var request = Request(resource, style.Id);
            var body = Transformer.TransformRequest(request, Config(resource));
            Assert.Equal("原文。", request["input"]!.GetValue<string>());
            if (resource == DoubaoSpeech.Resource2)
            {
                Assert.Equal("seed-tts-2.0", Transformer.GetExtraHeaders(Config(resource))!["X-Api-Resource-Id"]);
                var parameters = body["req_params"]!;
                Assert.Equal(7, parameters["audio_params"]!["speech_rate"]!.GetValue<int>());
                Assert.Equal(id, parameters["speaker"]!.GetValue<string>());
                var extra = JsonNode.Parse(parameters["additions"]!.GetValue<string>());
                Assert.Equal(request["instructions"]!.GetValue<string>(), extra!["context_texts"]![0]!.GetValue<string>());
                Assert.Null(parameters["audio_params"]!["emotion"]);
                continue;
            }
            Assert.False(Transformer.GetExtraHeaders(Config(resource))!.ContainsKey("X-Api-Resource-Id"));
            Assert.Equal(DoubaoSpeech.Xiaohe3Url, Transformer.ResolveTargetUrl(DoubaoSpeech.Endpoint3, request, Config(resource)));
            Assert.Equal("doubao-seed-tts-3.0", body["model_id"]!.GetValue<string>());
            Assert.Equal(!style.LowLatency, body["voice_settings"]!["fidelity_boost"]!.GetValue<bool>());
            Assert.Equal(1.07, body["voice_settings"]!["speed"]!.GetValue<double>());
            var tag = DoubaoSpeech.FindCue(style.Id) != null;
            Assert.Equal(tag, body["enable_inline_tag"]!.GetValue<bool>());
            Assert.Equal(tag ? $"[{style.Id}]原文。" : "原文。", body["text"]!.GetValue<string>());
            if (!tag) Assert.NotNull(body["voice_settings"]!["instructions"]![0]);
            var next = Transformer.TransformRequest(Request(resource, style.Id, true), Config(resource));
            Assert.Equal(tag && !style.Once, next["enable_inline_tag"]!.GetValue<bool>());
        }
    }

    [Theory]
    [InlineData("欸，我只剩一格电了。", "confident", "欸，[confident]我只剩一格电了。")]
    [InlineData("哎呀！你来了。", "very slow", "哎呀！[very slow]你来了。")]
    [InlineData("欸，我只剩一格电了。", "whispering", "[whispering]欸，我只剩一格电了。")]
    [InlineData("欸，我只剩一格电了。", "inhales", "[inhales]欸，我只剩一格电了。")]
    [InlineData("你好。", "confident", "[confident]你好。")]
    [InlineData("40,000", "fast", "[fast]40,000")]
    public void KeepsOpeningAndDialogueIntact(string input, string cue, string expected)
    {
        var request = Request(DoubaoSpeech.Resource3, cue);
        request["input"] = input;
        var body = Transformer.TransformRequest(request, Config(DoubaoSpeech.Resource3));
        Assert.Equal(expected, body["text"]!.GetValue<string>());
        Assert.Equal(input, request["input"]!.GetValue<string>());
        if (cue == "confident") Assert.Equal("zh", body["language_code"]!.GetValue<string>());
    }

    [Theory]
    [InlineData(DoubaoSpeech.Resource2, "先扫码，再点确认。第二步要点哪里？", "步骤", "问句")]
    [InlineData(DoubaoSpeech.Resource3, "嘘，悄悄闭上眼睛。猜猜谁来啦？生日快乐！", "低语", "惊喜")]
    [InlineData(DoubaoSpeech.Resource3, "我只剩一格电了，谁来接手呀？", "问句", "撒娇")]
    public void AutomaticDirectionsReachProviderWithoutChangingText(string resource, string text, string hint1, string hint2)
    {
        var profile = SpeechVoiceCatalog.StarterForResource("pool", resource);
        var run = new SpeechRun { ProfileSnapshot = profile, VoiceId = profile.DefaultVoiceId, Text = "另一段。", Speed = 1, Format = "mp3" };
        var request = SpeechCapabilityPolicy.BuildRequestBody(run, text, continuation: true);
        Assert.Null(request["emotion"]);
        var body = Transformer.TransformRequest(request, Config(resource));
        var v3 = resource == DoubaoSpeech.Resource3;
        var spoken = v3 ? body["text"] : body["req_params"]!["text"];
        var instructions = v3 ? body["voice_settings"]!["instructions"]
            : JsonNode.Parse(body["req_params"]!["additions"]!.GetValue<string>())!["context_texts"];
        Assert.Equal(text, spoken!.GetValue<string>());
        var direction = instructions![0]!.GetValue<string>();
        Assert.Contains(hint1, direction);
        Assert.Contains(hint2, direction);
        Assert.DoesNotContain(text, direction);
        Assert.DoesNotContain(hint1, SpeechCapabilityPolicy.BuildRequestBody(run)["instructions"]!.GetValue<string>());
        run.Instructions = "平静";
        Assert.Equal("平静", SpeechCapabilityPolicy.BuildRequestBody(run, text)["instructions"]!.GetValue<string>());
        run.Instructions = null;
        profile.SupportsInstructions = false;
        Assert.Null(SpeechCapabilityPolicy.BuildRequestBody(run, text)["instructions"]);
    }

    [Fact]
    public void ManualOneShotAndLegacyStayIndependentOfAutoDirection()
    {
        Assert.Null(Request(DoubaoSpeech.Resource3, "chuckles")["instructions"]);
        Assert.Null(Request(DoubaoSpeech.Resource3, "chuckles", true)["instructions"]);
        Assert.Null(SpeechCapabilityPolicy.BuildRequestBody(new SpeechRun
        {
            ProfileSnapshot = SpeechVoiceCatalog.DoubaoStarter("legacy"), VoiceId = "legacy", Text = "猜猜？",
        })["instructions"]);
    }

    [Fact]
    public void PreviewIsBoundedByCodePointsAndFallsBackOnlyOnBlankText()
    {
        Assert.Equal(QuickCreationNarrationService.PreviewScript(null), QuickCreationNarrationService.PreviewScript("  "));
        var full = new string('字', 99) + "𠮷";
        Assert.Equal(full, QuickCreationNarrationService.PreviewScript(" " + full + "  "));
        Assert.Equal("PREVIEW_TOO_LONG", Assert.Throws<SpeechException>(
            () => QuickCreationNarrationService.PreviewScript(full + "。")).Code);
    }

    [Theory]
    [InlineData(DoubaoSpeech.Resource2)]
    [InlineData(DoubaoSpeech.Resource3)]
    public void SynthesisAcceptsFullDailyAllowanceIndependentlyOfPreview(string resource)
    {
        var profile = SpeechVoiceCatalog.StarterForResource("pool", resource);
        var text = new string('字', SpeechQuotaPolicy.Minimum);
        Assert.True(SpeechCapabilityPolicy.MaxRequestChars(profile) >= text.Length);
        var parts = SpeechCapabilityPolicy.SplitText(text, profile.MaxTextChars);
        Assert.InRange(parts.Length, 1, SpeechCapabilityPolicy.MaxSegments);
        Assert.Equal(text, string.Concat(parts));
        Assert.Throws<SpeechException>(() => QuickCreationNarrationService.PreviewScript(text));
    }

    [Fact]
    public async Task TimeoutNeverPromotesAnotherVoiceButExplicitSelectionStillWorks()
    {
        var primary = SpeechVoiceCatalog.DoubaoStarter("primary");
        var other = SpeechVoiceCatalog.DoubaoStarter("other");
        other.IsDefault = false;
        var settings = new SpeechSettings { Profiles = [primary, other] };
        var gateway = new Mock<ILlmGateway>(MockBehavior.Strict);
        gateway.Setup(g => g.ResolveModelMetadataAsync(It.IsAny<string>(), It.IsAny<string>(), "primary", null, null, default))
            .ThrowsAsync(new TimeoutException());
        gateway.Setup(g => g.ResolveModelMetadataAsync(It.IsAny<string>(), It.IsAny<string>(), "other", null, null, default))
            .ReturnsAsync(new GatewayModelResolution { Success = true, LogicalModelPublicId = "other", OfferingId = "stable",
                IsExchange = true, ExchangeTransformerType = "doubao-tts" });
        var service = new SpeechGenerationService(null!, gateway.Object, null!, null!, null!, null!, null!,
            NullLogger<SpeechGenerationService>.Instance);
        var error = await Assert.ThrowsAsync<SpeechException>(() => service.GetQuickCreationProfilesAsync(settings));
        Assert.Equal(503, error.StatusCode);
        Assert.Equal(other.Id, Assert.Single(await service.GetQuickCreationProfilesAsync(settings, other.Id)).Profile.Id);
        Assert.Empty(await service.GetQuickCreationProfilesAsync(settings, "missing"));

        var projectError = await Assert.ThrowsAsync<SpeechException>(
            () => service.GetQuickCreationProfilesAsync(settings, projectVideo: true));
        Assert.Equal(503, projectError.StatusCode);
        Assert.Equal("VOICE_UNAVAILABLE", projectError.Code);
        Assert.Equal(other.Id, Assert.Single(await service.GetQuickCreationProfilesAsync(settings, other.Id, projectVideo: true)).Profile.Id);
        Assert.Empty(await service.GetQuickCreationProfilesAsync(settings, "missing", projectVideo: true));
    }

    [Fact]
    public async Task OnlyAnOptionalProjectListMaySkipAnIncompatibleVoice()
    {
        var primary = SpeechVoiceCatalog.DoubaoStarter("primary");
        var other = SpeechVoiceCatalog.DoubaoStarter("other");
        other.IsDefault = false;
        var settings = new SpeechSettings { Profiles = [primary, other] };
        var gateway = new Mock<ILlmGateway>(MockBehavior.Strict);
        gateway.Setup(g => g.ResolveModelMetadataAsync(It.IsAny<string>(), It.IsAny<string>(), "primary", null, null, default))
            .ReturnsAsync(new GatewayModelResolution { Success = false });
        gateway.Setup(g => g.ResolveModelMetadataAsync(It.IsAny<string>(), It.IsAny<string>(), "other", null, null, default))
            .ReturnsAsync(new GatewayModelResolution { Success = true, LogicalModelPublicId = "other", OfferingId = "stable",
                IsExchange = true, ExchangeTransformerType = "doubao-tts" });
        var service = new SpeechGenerationService(null!, gateway.Object, null!, null!, null!, null!, null!,
            NullLogger<SpeechGenerationService>.Instance);

        await Assert.ThrowsAsync<SpeechException>(() => service.GetQuickCreationProfilesAsync(settings));
        await Assert.ThrowsAsync<SpeechException>(() => service.GetQuickCreationProfilesAsync(settings, primary.Id, projectVideo: true));
        Assert.Equal(other.Id, Assert.Single(await service.GetQuickCreationProfilesAsync(settings, projectVideo: true)).Profile.Id);
        Assert.Empty(await service.GetQuickCreationProfilesAsync(new SpeechSettings { Profiles = [primary] }, projectVideo: true));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            service.GetQuickCreationProfilesAsync(settings, projectVideo: true, ct: new CancellationToken(canceled: true)));
    }

    [Fact]
    public void ModesStayDistinct()
    {
        Assert.Equal(36, DoubaoSpeech.Cues.Count(c => !c.LowLatency));
        Assert.Equal(17, DoubaoSpeech.Cues.Count(c => !c.LowLatency && c.Once));
        Assert.Equal(46, DoubaoSpeech.Cues.Count(c => c.LowLatency));
        Assert.Equal(11, DoubaoSpeech.Cues.Count(c => c.LowLatency && c.Once));
        Assert.True(DoubaoSpeech.FindCue("grunts")!.LowLatency);
        Assert.False(DoubaoSpeech.FindCue("groans")!.LowLatency);
    }

    [Fact]
    public void StaleStylesAndResourceMismatchesFailBeforeNetwork()
    {
        Assert.Throws<SpeechException>(() => Request(DoubaoSpeech.Resource2, "chuckles"));
        Assert.Throws<SpeechException>(() => Request(DoubaoSpeech.Resource3, "unknown"));
        var v2 = Request(DoubaoSpeech.Resource2);
        var v3 = Request(DoubaoSpeech.Resource3);
        Assert.Throws<ArgumentException>(() => Transformer.TransformRequest(v2, Config("seed-tts-1.0")));
        Assert.Throws<ArgumentException>(() => Transformer.TransformRequest(v3, Config(DoubaoSpeech.Resource2)));
        Assert.Throws<ArgumentException>(() => Transformer.ResolveTargetUrl("https://other.example", v3, Config(DoubaoSpeech.Resource3)));
        v3["emotion"] = "anything";
        Assert.Throws<ArgumentException>(() => Transformer.TransformRequest(v3, Config(DoubaoSpeech.Resource3)));
        var profile = SpeechVoiceCatalog.StarterForResource("pool", DoubaoSpeech.Resource3);
        profile.Voices.Add(new SpeechVoice { Id = "legacy", Name = "旧音色" });
        Assert.Throws<SpeechException>(() => SpeechCapabilityPolicy.ValidateProfile(profile));
    }

    [Theory]
    [InlineData("XApiKey", DoubaoSpeech.Endpoint3, true)]
    [InlineData("x-api-key", DoubaoSpeech.Xiaohe3Url, true)]
    [InlineData("Bearer", DoubaoSpeech.Endpoint3, false)]
    [InlineData("XApiKey", "https://other.example", false)]
    public void RemoteMetadataDisclosesOnlyCapability(string scheme, string url, bool valid)
    {
        var cfg = Config(DoubaoSpeech.Resource3);
        cfg["privateSetting"] = "omitted-private-value";
        var source = new ModelResolutionResult
        {
            Success = true, LogicalModelPublicId = "future-pool", OfferingId = "stable", IsExchange = true,
            ExchangeTransformerType = "doubao-tts", ExchangeTransformerConfig = cfg, ExchangeAuthScheme = scheme, ApiUrl = url,
        }.ToGatewayResolution();
        var json = JsonSerializer.Serialize(source);
        Assert.DoesNotContain("omitted-private-value", json);
        Assert.DoesNotContain("ExchangeAuthScheme", json);
        var metadata = JsonSerializer.Deserialize<GatewayModelResolution>(json)!;
        var profile = SpeechVoiceCatalog.StarterForResource("future-pool", DoubaoSpeech.Resource3);
        if (valid) SpeechGenerationService.ValidateResolution(profile, metadata);
        else Assert.Throws<SpeechException>(() => SpeechGenerationService.ValidateResolution(profile, metadata));
    }

    private const string Ready = "{\"event\":\"ready\"}\n";
    private const string Clip = "{\"event\":\"audio\",\"audio\":\"AQI=\"}\n";
    private const string Final = "{\"event\":\"final\",\"reason\":\"TTS_STREAM_FINAL_REASON_CLOSED\"}\n";

    [Fact]
    public void FailedStreamsKeepBoundedDiagnosticsWithoutSpeechOrCredentials()
    {
        var cfg = Config(DoubaoSpeech.Resource3);
        var request = Request(DoubaoSpeech.Resource3);
        var frame = JsonSerializer.Serialize(new { @event = "error", error = new {
            type = "validation_error", code = "invalid_voice", message = "bad voice 原文。 token=private-value " + new string('字', 300),
            audio = "AQI=", request_id = "private-request-id" } });
        var failure = Transformer.TransformRawResponse(Encoding.UTF8.GetBytes(Ready + Clip + frame), null, request, cfg);
        Assert.False(failure.Success);
        Assert.Null(failure.BinaryContent);
        var data = JsonNode.Parse(failure.AuditSummary)!;
        Assert.Equal("validation_error", data["provider_error_type"]!.GetValue<string>());
        Assert.Equal("invalid_voice", data["provider_code"]!.GetValue<string>());
        var message = data["provider_message"]!.GetValue<string>();
        Assert.StartsWith("bad voice", message);
        Assert.True(message.Length < 260);
        Assert.DoesNotContain("原文", message);
        Assert.DoesNotContain("private", failure.AuditSummary);
        Assert.DoesNotContain("AQI=", failure.AuditSummary);
        Assert.DoesNotContain("bad voice", failure.ErrorMessage!);
        var interrupted = Transformer.TransformRawResponse(
            Encoding.UTF8.GetBytes(Ready + Clip + Final.Replace("CLOSED", "FAILED")), null, request, cfg);
        Assert.False(interrupted.Success);
        Assert.Contains("TTS_STREAM_FINAL_REASON_FAILED", interrupted.AuditSummary);
    }

    [Fact]
    public void OnlyClosedStreamsProduceAudioAndNoTextLeaksIntoAudit()
    {
        var cfg = Config(DoubaoSpeech.Resource3);
        var request = Request(DoubaoSpeech.Resource3, "whispering");
        var bytes = Encoding.UTF8.GetBytes(Ready + Clip + "{\"event\":\"alignment\",\"text\":\"private\"}\n" + Clip + Final);
        var output = Transformer.TransformRawResponse(bytes, "text/plain", request, cfg);
        Assert.True(output.Success);
        Assert.Equal(new byte[] { 1, 2, 1, 2 }, output.BinaryContent);
        Assert.Equal("audio/mpeg", output.ContentType);
        Assert.DoesNotContain("private", output.AuditSummary);
        Assert.DoesNotContain("AQI=", output.AuditSummary);
        foreach (var malformed in new[] { "", Clip + Final, Ready + Clip, Ready + Final, Ready + Clip + Final + Clip,
            Ready + Clip + "{\"event\":\"error\",\"error\":{\"type\":\"authorization_error\"}}", Ready + Clip.Replace("AQI=", "bad!") + Final,
            Ready + Clip + Final.Replace("CLOSED", "FAILED"), Ready + Clip + "{" })
        {
            var failure = Transformer.TransformRawResponse(Encoding.UTF8.GetBytes(malformed), "text/plain", request, cfg);
            Assert.False(failure.Success);
            Assert.Null(failure.BinaryContent);
        }
    }
}
