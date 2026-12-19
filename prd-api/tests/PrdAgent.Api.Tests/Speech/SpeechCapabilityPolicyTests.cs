using System.Text.Json;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services.Speech;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Speech;

public sealed class SpeechCapabilityPolicyTests
{
    internal static SpeechProfile Profile(string protocol = "openai") => new()
    {
        Id = "future-speech-profile", Name = "未来语音能力", Enabled = true, IsDefault = true,
        Revision = 1, Protocol = protocol, ModelPoolId = "future-unconfigured-tts-model",
        Voices = new() { new() { Id = "voice-a", Name = "测试音色", Languages = new() { "zh" } } },
        DefaultVoiceId = "voice-a", Formats = new() { "mp3" }, DefaultFormat = "mp3",
        MinSpeed = 0.5, MaxSpeed = 2,
    };

    [Fact]
    public async Task ProjectOffersOnlyUsableVoicesWithoutChangingTheOrdinaryCatalog()
    {
        var allowed = Profile("doubao-tts");
        var stale = Profile("doubao-tts");
        stale.OfferingId = "old";
        var rejected = Profile("doubao-tts");
        rejected.ModelPoolId = "blocked";
        var all = SpeechGenerationService.SelectQuickCreationProfiles([stale, allowed, rejected]);
        var calls = new List<string>();
        var available = await SpeechGenerationService.FilterProjectVoicesAsync(all, id =>
        {
            calls.Add(id);
            return Task.FromResult(new GatewayModelResolution
            {
                Success = id != "blocked", LogicalModelPublicId = id, OfferingId = "current", Protocol = "doubao-tts",
            });
        }, CancellationToken.None);
        Assert.Same(allowed, Assert.Single(available));
        Assert.Equal(new[] { allowed.ModelPoolId, rejected.ModelPoolId }, calls);
        Assert.Equal(3, all.Count);
    }

    [Fact]
    public async Task ProjectWithoutAReplacementKeepsTheOriginalAudio()
    {
        var service = new PrdAgent.Api.Services.QuickCreationNarrationService(null!, null!, null!);
        Assert.Null(await service.ResolveAsync(null, required: false, projectVideo: true));
    }

    [Fact]
    public void LongCaptionsSplitAtCompleteUnicodeCharactersAndPreviewUsesOneRequest()
    {
        const string caption = "甲𠮷乙丙";
        Assert.Equal(new[] { "甲𠮷", "乙丙" }, SpeechGenerationService.SplitNarrationLine(caption, 2, previewOnly: false));
        Assert.Equal(new[] { "甲𠮷" }, SpeechGenerationService.SplitNarrationLine(caption, 2, previewOnly: true));
    }

    [Theory]
    [InlineData(GatewayBillingFailure.InsufficientBalance, 402, null, "LLM_INSUFFICIENT_BALANCE", "上游配音服务账户余额不足")]
    [InlineData(GatewayBillingFailure.AccountOverdue, 403, null, "LLM_ACCOUNT_OVERDUE", "上游配音服务账户欠费")]
    [InlineData("PROVIDER_RATE_LIMIT_EXHAUSTED", 429, null, "NARRATION_GATEWAY_BUSY", "平台到配音服务的线路")]
    [InlineData("PROVIDER_CONCURRENCY_EXHAUSTED", 429, null, "NARRATION_GATEWAY_BUSY", "平台到配音服务的线路")]
    [InlineData("LLM_ERROR", 429, "private-upstream-message", "NARRATION_UPSTREAM_LIMIT", "上游配音服务限制了请求频率")]
    [InlineData("UPSTREAM_OUTCOME_UNKNOWN", 503, "private-upstream-message", "NARRATION_UPSTREAM_UNAVAILABLE", "上游配音服务返回故障")]
    [InlineData("UPSTREAM_OUTCOME_UNKNOWN", 503, null, "NARRATION_UPSTREAM_UNCONFIRMED", "暂未确认上游配音结果")]
    [InlineData(GatewayRouteFailure.ProviderUnavailable, 503, null, "NARRATION_UPSTREAM_UNAVAILABLE", "上游配音服务暂时不可用")]
    [InlineData("TASK_PERMIT_INVALID", 403, null, "NARRATION_TASK_NOT_ADMITTED", "平台未能确认本次配音的执行许可")]
    [InlineData("UNKNOWN", 403, null, "NARRATION_SYNTHESIS_FAILED", "暂未确认原因")]
    public void NarrationFailureShowsTheProvenSourceAndKeepsDiagnosticsPrivate(
        string code, int status, string? body, string expectedCode, string expectedMessage)
    {
        var error = SpeechGenerationService.NarrationFailure(new GatewayRawResponse
        {
            ErrorCode = code, StatusCode = status, Content = body, ErrorMessage = "private-upstream-message",
        });

        Assert.Equal(expectedCode, error.Code);
        Assert.Contains(expectedMessage, error.Message);
        Assert.DoesNotContain("private-upstream-message", error.Message);
    }

    [Fact]
    public void QuickCreationShowsTheReasonForExecutionContractRejection()
    {
        Assert.Contains("未通过执行服务校验", DesignArtifactsController.DescribeQuickCreationFailure("task_request_invalid"));
        Assert.Contains("上游 AI 服务账户余额不足",
            DesignArtifactsController.DescribeQuickCreationFailure(GatewayBillingFailure.InsufficientBalance));
        Assert.Null(DesignArtifactsController.DescribeQuickCreationFailure("unknown"));
    }

    [Fact]
    public void OpenAiInstructionsAndDoubaoEmotionRemainDistinct()
    {
        var openai = Profile();
        openai.SupportsInstructions = true;
        var options = SpeechCapabilityPolicy.ResolveOptions(openai, new() { Instructions = "平缓朗读" });
        Assert.Equal("平缓朗读", options.Instructions);
        Assert.Equal("EMOTION_UNSUPPORTED", Assert.Throws<SpeechException>(() =>
            SpeechCapabilityPolicy.ResolveOptions(openai, new() { Emotion = "happy" })).Code);

        var doubao = Profile("doubao-tts");
        doubao.SupportsEmotion = true;
        doubao.Emotions = new() { "happy" };
        Assert.Equal("happy", SpeechCapabilityPolicy.ResolveOptions(doubao, new() { Emotion = "happy" }).Emotion);
        Assert.Equal("INSTRUCTIONS_UNSUPPORTED", Assert.Throws<SpeechException>(() =>
            SpeechCapabilityPolicy.ResolveOptions(doubao, new() { Instructions = "平缓朗读" })).Code);
    }

    [Fact]
    public void StaleProfileAndMissingVoiceAreRejectedWithoutFallback()
    {
        var profile = Profile();
        Assert.Equal("PROFILE_CHANGED", Assert.Throws<SpeechException>(() =>
            SpeechCapabilityPolicy.ResolveOptions(profile, new() { ProfileRevision = 2 })).Code);
        Assert.Equal("VOICE_UNAVAILABLE", Assert.Throws<SpeechException>(() =>
            SpeechCapabilityPolicy.ResolveOptions(profile, new() { VoiceId = "voice-from-another-provider" })).Code);
    }

    [Fact]
    public void ActualProtocolBoundsAndFormatsAreEnforced()
    {
        var profile = Profile("doubao-tts");
        profile.Formats.Add("wav");
        Assert.Equal("FORMAT_UNSUPPORTED", Assert.Throws<SpeechException>(() => SpeechCapabilityPolicy.ValidateProfile(profile)).Code);
        profile.Formats.Remove("wav");
        profile.MaxSpeed = 3;
        Assert.Equal("SPEED_INVALID", Assert.Throws<SpeechException>(() => SpeechCapabilityPolicy.ValidateProfile(profile)).Code);
        profile.MaxSpeed = 2;
        SpeechCapabilityPolicy.ValidateProfile(profile);
    }

    [Theory]
    [InlineData(double.NaN)]
    [InlineData(double.PositiveInfinity)]
    [InlineData(0.49)]
    [InlineData(2.01)]
    public void InvalidSpeedDoesNotGetSilentlyClamped(double speed)
        => Assert.Equal("SPEED_UNSUPPORTED", Assert.Throws<SpeechException>(() =>
            SpeechCapabilityPolicy.ResolveOptions(Profile(), new() { Speed = speed })).Code);

    [Fact]
    public void CharacterBudgetCountsUnicodeScalarsAndFingerprintCoversAudioOptions()
    {
        Assert.Equal(3, SpeechCapabilityPolicy.CountCharacters("甲\U00020000乙"));
        var first = new SpeechCreateRequest { Text = "朗读原文", ProfileId = "profile", VoiceId = "voice-a" };
        var second = new SpeechCreateRequest { Text = "朗读原文", ProfileId = "profile", VoiceId = "voice-b" };
        Assert.NotEqual(SpeechCapabilityPolicy.RequestFingerprint(first), SpeechCapabilityPolicy.RequestFingerprint(second));
    }

    [Fact]
    public void RequestBodyPreservesOriginalTextAndProviderSpecificFields()
    {
        const string original = "  原文，保留标点。\n第二行。";
        var request = SpeechCapabilityPolicy.BuildRequestBody(new()
        {
            Text = original, VoiceId = "voice-a", Format = "mp3", Speed = 1.25, Emotion = "happy",
        });
        Assert.Equal(original, request["input"]!.GetValue<string>());
        Assert.Equal("happy", request["emotion"]!.GetValue<string>());
        Assert.False(request.ContainsKey("instructions"));
    }

    [Fact]
    public void UnknownPublicOptionsCannotBeIgnored()
        => Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<SpeechCreateRequest>(
            "{\"Text\":\"原文\",\"UnrecognizedEmotionParameter\":\"happy\"}"));

    [Theory]
    [InlineData("openai")]
    [InlineData("doubao-tts")]
    public void PcmRequest_FixesDoubaoSampleRateWithoutAddingUnsupportedOpenAiParameter(string protocol)
    {
        var request = SpeechCapabilityPolicy.BuildRequestBody(new SpeechRun {
            Text = "原始PCM", Format = "pcm", ProfileSnapshot = Profile(protocol),
        });
        Assert.Equal("pcm", request["response_format"]!.GetValue<string>());
        if (protocol == "doubao-tts") Assert.Equal(24000, request["sample_rate"]!.GetValue<int>());
        else Assert.False(request.ContainsKey("sample_rate"));
    }
}
