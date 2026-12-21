using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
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
