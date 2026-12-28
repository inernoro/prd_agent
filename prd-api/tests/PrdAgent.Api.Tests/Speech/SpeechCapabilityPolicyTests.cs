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
    public void OpenAiNarrationRequiresExplicitConsentAndKeepsTheBoundOffering()
    {
        var voice = Profile();
        voice.ModelPoolId = "default-tts";
        voice.Model = "gpt-4o-mini-tts";
        voice.OfferingId = "line-a";
        voice.DefaultVoiceId = voice.Voices[0].Id = "marin";
        Assert.Empty(SpeechVoiceCatalog.Read([voice], quickCreationOnly: true));
        Assert.Single(SpeechVoiceCatalog.Read([voice], quickCreationOnly: false));
        voice.EnableOpenAiNarration = true;
        SpeechCapabilityPolicy.ValidateProfile(voice);
        var entry = Assert.Single(SpeechVoiceCatalog.Read([voice], quickCreationOnly: true));
        Assert.Equal("marin", entry.PreferredVoiceId);
        Assert.Empty(Assert.Single(entry.Voices).Styles);
        var selected = SpeechVoiceCatalog.NarrationOptions(voice, 1, "marin", 1, null);
        Assert.Equal("mp3", selected.Format);
        voice.Formats.Add("pcm");
        var pcm = SpeechVoiceCatalog.NarrationOptions(voice, 1, "marin", 1, null);
        Assert.Equal("pcm", pcm.Format);
        var body = SpeechCapabilityPolicy.BuildRequestBody(new SpeechRun
        {
            VoiceId = pcm.VoiceId!, Format = pcm.Format!, ProfileSnapshot = voice, Text = "周末骑行", Speed = 1,
        });
        Assert.Equal("marin", body["voice"]!.GetValue<string>());
        Assert.False(body.ContainsKey("sample_rate"));
        Assert.False(body.ContainsKey("emotion"));
        Assert.False(body.ContainsKey("instructions"));
        var other = new GatewayModelResolution { Success = true, Protocol = "openai",
            OfferingId = "line-b", LogicalModelPublicId = voice.ModelPoolId, ActualModel = voice.Model };
        Assert.Equal("VOICE_RESOURCE_CHANGED", Assert.Throws<SpeechException>(
            () => SpeechGenerationService.ValidateResolution(voice, other)).Code);
        voice.Formats = ["opus"];
        voice.DefaultFormat = "opus";
        Assert.Empty(SpeechVoiceCatalog.Read([voice], true));
        Assert.Equal("NARRATION_FORMAT_UNSUPPORTED", Assert.Throws<SpeechException>(
            () => SpeechCapabilityPolicy.ValidateProfile(voice)).Code);
    }

    [Fact]
    public void VoicePolicyRejectionHasItsOwnGuidanceWithoutLeakingDiagnostics()
    {
        var error = Assert.Throws<SpeechException>(() => SpeechGenerationService.ValidateResolution(
            Profile("doubao-tts"), new GatewayModelResolution {
                FailureCode = GatewayRouteFailure.RouteConfigIncompatible, FailureStage = "openai-only", ErrorMessage = "internal trace"
            }));
        Assert.Equal("VOICE_PROVIDER_RESTRICTED", error.Code);
        Assert.Contains("只允许使用 OpenAI", error.Message);
        Assert.DoesNotContain("internal trace", error.Message);
        var outage = Assert.Throws<SpeechException>(() => SpeechGenerationService.ValidateResolution(
            Profile(), new GatewayModelResolution { FailureCode = GatewayRouteFailure.ProviderUnavailable }));
        Assert.Equal("NARRATION_UPSTREAM_UNAVAILABLE", outage.Code);
    }

    [Fact]
    public async Task ProjectOffersOnlyUsableVoicesWithoutChangingTheOrdinaryCatalog()
    {
        var allowed = Profile("doubao-tts");
        var stale = Profile("doubao-tts");
        stale.OfferingId = "old";
        var rejected = Profile("doubao-tts");
        rejected.ModelPoolId = "blocked";
        var all = SpeechVoiceCatalog.Read([stale, allowed, rejected], quickCreationOnly: true)
            .Select(entry => entry.Profile).ToList();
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
    public void TemporaryExpansionExpiresAndDoesNotRenewDuringUnrelatedSaves()
    {
        var profile = Profile();
        var now = new DateTime(2026, 2, 3, 21, 0, 0, DateTimeKind.Utc);
        Assert.Equal(20000, SpeechQuotaPolicy.Resolve(profile, null, "owner", now).Daily);
        profile.DailyCharacterQuota = 40;
        Assert.Equal(2000, SpeechQuotaPolicy.Resolve(profile, null, "owner", now).Daily);
        profile.DailyCharacterQuota = 2000;
        var rule = new SpeechQuotaRule { ProfileId = profile.Id, Expansion = new() {
            Scope = "all", Duration = "today", Multiplier = 3, ExpiresAt = now.AddYears(1) } };
        SpeechQuotaPolicy.Normalize(rule, profile, null, now);
        var tomorrow = now.Date.AddDays(1);
        Assert.Equal(tomorrow, rule.Expansion.ExpiresAt);
        Assert.Equal(6000, SpeechQuotaPolicy.Resolve(profile, rule, "owner", now).Daily);
        var next = new SpeechQuotaRule { ProfileId = profile.Id, IncludeQuickCreation = true,
            Expansion = new() { Scope = "all", Duration = "today", Multiplier = 3 } };
        SpeechQuotaPolicy.Normalize(next, profile, rule, tomorrow);
        Assert.Equal(2000, SpeechQuotaPolicy.Resolve(profile, next, "owner", tomorrow).Daily);
        next.Expansion.Renew = true;
        SpeechQuotaPolicy.Normalize(next, profile, rule, tomorrow);
        Assert.Equal(tomorrow.AddDays(1), next.Expansion.ExpiresAt);
        next.Expansion.Duration = "30d";
        SpeechQuotaPolicy.Normalize(next, profile, rule, now);
        Assert.Equal(now.AddDays(30), next.Expansion.ExpiresAt);
        next.Expansion.Duration = "permanent";
        SpeechQuotaPolicy.Normalize(next, profile, rule, now);
        Assert.Null(next.Expansion.ExpiresAt);
        next.Expansion.Multiplier = 5001;
        Assert.Throws<SpeechException>(() => SpeechQuotaPolicy.Normalize(next, profile, rule, now));
        next.Expansion.Multiplier = 2;
        next.Expansion.Scope = "users";
        Assert.Throws<SpeechException>(() => SpeechQuotaPolicy.Normalize(next, profile, rule, now));
    }

    [Fact]
    public void CatalogPreservesEveryQuickCreationVoiceAndItsProfileAcrossSearches()
    {
        const string xiaohe = "zh_female_wanwanxiaohe_moon_bigtts";
        var pcm = Profile("doubao-tts");
        pcm.Formats = ["pcm"];
        pcm.DefaultFormat = "pcm";
        pcm.IsDefault = false; // 无可用于配音的默认项时，保留旧目录推荐。
        var mp3 = Profile("doubao-tts");
        mp3.Id = "mp3";
        mp3.IsDefault = false;
        mp3.Voices.Add(new() { Id = xiaohe, Name = "湾湾小何", Languages = ["zh"], PreviewUrl = "https://example.org/test.mp3" });
        var disabled = Profile("doubao-tts");
        disabled.Id = "disabled";
        disabled.Enabled = false;
        var other = Profile("doubao-tts");
        other.IsDefault = false;
        other.Id = "opus";
        other.Formats = ["ogg_opus"];
        other.DefaultFormat = "ogg_opus";
        var openAi = Profile();
        openAi.IsDefault = false;
        openAi.Id = "openai";
        var profiles = new[] { pcm, disabled, other, openAi, mp3 };

        var all = SpeechVoiceCatalog.Read(profiles, false).ToArray();
        Assert.Equal(new[] { pcm.Id, other.Id, openAi.Id, mp3.Id }, all.Select(p => p.Profile.Id));
        var quick = SpeechVoiceCatalog.Read(profiles, true).ToArray();
        Assert.Equal(new[] { mp3.Id, pcm.Id }, quick.Select(p => p.Profile.Id));
        Assert.Equal(xiaohe, quick[0].PreferredVoiceId);
        Assert.Equal(pcm.DefaultVoiceId, quick[1].PreferredVoiceId);
        Assert.Equal("voice-a", mp3.DefaultVoiceId);
        Assert.Equal(2, SpeechVoiceCatalog.Read(profiles, true, "测试音色").Count());
        Assert.Empty(SpeechVoiceCatalog.Read(profiles, false, "未配置的声音"));
        Assert.Equal(all.Length, SpeechVoiceCatalog.Read(profiles, false, "  ").Count());
        foreach (var query in new[] { " 湾湾小何 ", "WANWANXIAOHE", xiaohe })
        {
            var entry = Assert.Single(SpeechVoiceCatalog.Read(profiles, true, query));
            Assert.Same(mp3, entry.Profile);
            var voice = Assert.Single(entry.Voices);
            Assert.Equal(xiaohe, voice.Id);
            Assert.True(voice.Recommended);
            Assert.Equal("zh", Assert.Single(voice.Languages));
            Assert.Equal(mp3.Voices.Last().PreviewUrl, voice.PreviewUrl);
        }
    }

    [Fact]
    public void QuickCreationAndMcpRecommendOnlyTheConfiguredDefaultBeforeFiltering()
    {
        var old = SpeechVoiceCatalog.DoubaoStarter("legacy");
        var second = SpeechVoiceCatalog.StarterForResource("second", DoubaoSpeech.Resource2);
        var third = SpeechVoiceCatalog.StarterForResource("third", DoubaoSpeech.Resource3);
        old.IsDefault = second.IsDefault = false;
        SpeechProfile[] profiles = [old, second, third];
        foreach (var quickOnly in new[] { false, true })
        {
            var entries = SpeechVoiceCatalog.Read(profiles, quickOnly).ToArray();
            Assert.Same(third, entries[0].Profile);
            Assert.Equal(DoubaoSpeech.Xiaohe3, entries[0].PreferredVoiceId);
            Assert.Equal(DoubaoSpeech.Xiaohe3, Assert.Single(entries.SelectMany(e => e.Voices), v => v.Recommended).Id);
            var explicitOld = Assert.Single(SpeechVoiceCatalog.Read(profiles, quickOnly, "湾湾小何"));
            Assert.Same(old, explicitOld.Profile);
            Assert.False(Assert.Single(explicitOld.Voices).Recommended);
        }

        // 选择同一模型的另一个默认音色，同样不能被写死的旧推荐覆盖。
        third.IsDefault = false;
        old.IsDefault = true;
        old.DefaultVoiceId = old.Voices[1].Id;
        var selected = SpeechVoiceCatalog.Read(profiles, true).First();
        Assert.Equal(old.DefaultVoiceId, selected.PreferredVoiceId);
        Assert.True(selected.Voices[0].Recommended);
        Assert.Equal(old.DefaultVoiceId, selected.Voices[0].Id);

        old.IsDefault = false;
        var nonNarration = Profile();
        var fallback = SpeechVoiceCatalog.Read([nonNarration, third, old], true).First();
        Assert.Same(old, fallback.Profile);
        Assert.Equal("zh_female_wanwanxiaohe_moon_bigtts", fallback.PreferredVoiceId);
    }

    [Fact]
    public void SwitchingDefaultPreservesPinnedRevisionsButRebindingStillInvalidatesThem()
    {
        var previous = Profile("doubao-tts");
        previous.Revision = 7;
        var current = Profile("doubao-tts");
        current.IsDefault = false;
        current.DailyCharacterQuota += 100;
        Assert.Equal(7, SpeechGenerationService.NextProfileRevision(previous, current, 9));
        Assert.Equal(9, SpeechGenerationService.NextProfileRevision(null, current, 9));
        current.OfferingId = "new-offering";
        Assert.Equal(9, SpeechGenerationService.NextProfileRevision(previous, current, 9));
        current.OfferingId = previous.OfferingId;
        current.Voices.Add(new() { Id = "another", Name = "另一个声音" });
        Assert.Equal(9, SpeechGenerationService.NextProfileRevision(previous, current, 9));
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
