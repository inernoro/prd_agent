using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Controllers.Api;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using Moq.Protected;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Api.Services.Speech;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Security;
using PrdAgent.Infrastructure.LLM;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.LlmGateway.Transformers;
using PrdAgent.Infrastructure.Services.Assets;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Speech;

[CollectionDefinition("Speech environment isolation", DisableParallelization = true)]
public sealed class SpeechEnvironmentIsolationCollection { }

/// <summary>只使用显式启动的本地测试Mongo；每例独立随机数据库，不读取现有业务数据。</summary>
[Trait("Category", "Integration")]
[Collection("Speech environment isolation")]
public sealed class SpeechGenerationIntegrationTests : IAsyncLifetime
{
    private const string MongoConnection = "mongodb://127.0.0.1:27088/?serverSelectionTimeoutMS=5000";
    private readonly string databaseName = $"map_speech_test_{Guid.NewGuid():N}";
    private readonly string? previousProject = Environment.GetEnvironmentVariable("CDS_PROJECT_ID");
    private readonly MongoDbContext db;
    private readonly Mock<ILlmGateway> gateway = new();
    private readonly EphemeralDataProtectionProvider protection = new();
    private readonly MemoryStorage storage = new();
    private readonly TestHost host = new() { EnvironmentName = "SpeechTestEnvironmentA" };
    private readonly List<GatewayRawRequest> sent = new();
    private GatewayRawResponse upstream = new()
    {
        Success = true, StatusCode = 200, ContentType = "audio/mpeg", LogId = "test-gateway-log",
        // 100ms 的单声道静音 MP3；不依赖付费上游，也不把仅有文件头的字节当音频。
        BinaryContent = Convert.FromBase64String("SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYxLjcuMTAzAAAAAAAAAAAAAAD/4xjEAAAAA0gAAAAATEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/4xjEOwAAA0gAAAAAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/4xjEdgAAA0gAAAAAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/4xjEsQAAA0gAAAAAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU="),
    };
    private GatewayModelResolution resolution = Resolution("openai");
    private SpeechGenerationService service;

    public SpeechGenerationIntegrationTests()
    {
        Environment.SetEnvironmentVariable("CDS_PROJECT_ID", null);
        db = new MongoDbContext(MongoConnection, databaseName);
        gateway.Setup(x => x.GetAvailablePoolsAsync(It.IsAny<string>(), ModelTypes.Tts, It.IsAny<CancellationToken>()))
            .ReturnsAsync(() => new() { new() { Code = "future-unconfigured-tts-model", Name = "未来语音模型" } });
        gateway.Setup(x => x.ResolveModelMetadataAsync(It.IsAny<string>(), ModelTypes.Tts, It.IsAny<string>(),
                It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(() => resolution);
        gateway.Setup(x => x.ResolveRequiredLogicalModelAsync(It.IsAny<string>(), ModelTypes.Tts,
                It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(() => resolution);
        gateway.Setup(x => x.ResolveOfferingAsync(It.IsAny<string>(), ModelTypes.Tts,
                It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(() => resolution);
        gateway.Setup(x => x.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), It.IsAny<GatewayModelResolution>(), It.IsAny<CancellationToken>()))
            .Callback<GatewayRawRequest, GatewayModelResolution, CancellationToken>((request, _, _) => sent.Add(request))
            .ReturnsAsync(() => upstream);
        service = Service(host);
    }

    public async Task InitializeAsync() => await db.SpeechRuns.CountDocumentsAsync(FilterDefinition<SpeechRun>.Empty);
    public async Task DisposeAsync()
    {
        await new MongoClient(MongoConnection).DropDatabaseAsync(databaseName);
        Environment.SetEnvironmentVariable("CDS_PROJECT_ID", previousProject);
    }

    private SpeechGenerationService Service(IHostEnvironment environment, IAssetStorage? assetStorage = null, TimeProvider? time = null) => new(db, gateway.Object,
        new LLMRequestContextAccessor(), protection, assetStorage ?? storage, new SpeechQuotaService(db), environment,
        NullLogger<SpeechGenerationService>.Instance, timeProvider: time);

    private static GatewayModelResolution Resolution(string protocol, string offering = "pinned-offering", string model = "future-supplier-model",
        decimal? pricePerCall = null, decimal? inputPrice = null) => new()
    {
        Success = true, LogicalModelPublicId = "future-unconfigured-tts-model", OfferingId = offering,
        PricePerCall = pricePerCall, InputPricePerMillion = inputPrice,
        ActualModel = model, ActualPlatformName = "测试上游", Protocol = "openai",
        IsExchange = protocol == "doubao-tts", ExchangeTransformerType = protocol == "doubao-tts" ? protocol : null,
    };

    private async Task<SpeechProfile> ConfigureAsync(string protocol = "openai")
    {
        resolution = Resolution(protocol);
        var profile = SpeechCapabilityPolicyTests.Profile(protocol);
        if (protocol == "openai") profile.SupportsInstructions = true;
        else { profile.SupportsEmotion = true; profile.Emotions = new() { "happy" }; }
        return (await service.SaveSettingsAsync(0, new() { profile })).Profiles.Single();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StarterSkipsTransientFailuresButPreservesDirectoryErrors(bool timeout)
    {
        var pools = await service.GetModelPoolsAsync();
        resolution = Resolution("doubao-tts");
        var failed = new PrdAgent.Core.LlmGateway.AvailableModelPool { Code = "offline", IsDedicated = true };
        Exception error = timeout ? new TaskCanceledException() : new HttpRequestException();
        gateway.Setup(x => x.ResolveModelMetadataAsync(It.IsAny<string>(), ModelTypes.Tts, failed.Code,
            It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<CancellationToken>())).ThrowsAsync(error);
        Assert.Same(error, await Record.ExceptionAsync(() => service.GetDoubaoStarterAsync([failed], CancellationToken.None)));
        var starter = await service.GetDoubaoStarterAsync([failed, ..pools], CancellationToken.None);
        Assert.Equal(pools.Single().Code, starter?.ModelPoolId);
        Assert.Empty(sent);
    }

    [Fact]
    public async Task StarterStopsOnRequestCancellation()
    {
        var pools = await service.GetModelPoolsAsync();
        using var cancellation = new CancellationTokenSource();
        gateway.Setup(x => x.ResolveModelMetadataAsync(It.IsAny<string>(), ModelTypes.Tts, "cancel",
                It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<CancellationToken>()))
            .Callback(() => cancellation.Cancel()).ThrowsAsync(new TaskCanceledException());
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => service.GetDoubaoStarterAsync(
            [new() { Code = "cancel", IsDedicated = true }, ..pools], cancellation.Token));
        gateway.Verify(x => x.ResolveModelMetadataAsync(It.IsAny<string>(), ModelTypes.Tts, pools[0].Code,
            It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task FirstTimeSetupChecksRealRouteWithoutGeneratingAndRejectsStaleSuggestions()
    {
        var pools = await service.GetModelPoolsAsync();
        // 名称不是协议依据。无资源、协议不匹配或无法绑定到同一条线路时不要推荐。
        Assert.Null(await service.GetDoubaoStarterAsync([], CancellationToken.None));
        Assert.Null(await service.GetDoubaoStarterAsync(pools, CancellationToken.None));
        resolution = Resolution("doubao-tts", offering: "");
        Assert.Null(await service.GetDoubaoStarterAsync(pools, CancellationToken.None));
        resolution = Resolution("doubao-tts");
        var starter = await service.GetDoubaoStarterAsync(pools, CancellationToken.None);
        Assert.NotNull(starter);
        Assert.True(starter.Enabled && starter.IsDefault);
        Assert.Equal(20000, starter.DailyCharacterQuota);
        Assert.Equal("湾湾小何", starter.Voices.Single(v => v.Id == starter.DefaultVoiceId).Name);
        Assert.Contains(starter.Voices, v => v.Name == "少年梓辛");
        Assert.Equal(32, starter.Voices.DistinctBy(v => v.Id).Count());
        Assert.Empty((await service.GetSettingsAsync()).Profiles);
        resolution = Resolution("doubao-tts", offering: "another-resource");
        var stale = await Assert.ThrowsAsync<SpeechException>(() => service.SaveSettingsAsync(0, [starter], [], "admin"));
        Assert.Equal("VOICE_RESOURCE_CHANGED", stale.Code);
        Assert.Empty((await service.GetSettingsAsync()).Profiles);
        resolution = Resolution("doubao-tts");
        await service.SaveSettingsAsync(0, [starter], [], "admin");
        var repeat = await Assert.ThrowsAsync<SpeechException>(() => service.SaveSettingsAsync(0, [starter], [], "admin"));
        Assert.Equal("SETTINGS_CHANGED", repeat.Code);
        var shared = (await service.GetQuickCreationProfilesAsync()).Single();
        Assert.Equal(starter.Voices.Select(v => v.Id), shared.Voices.Select(v => v.Id));
        Assert.Empty(sent);
    }

    [Fact]
    public async Task TodayBoostIsScopedReversibleAndNeverRebindsOrReplacesCustomRules()
    {
        var profile = await ConfigureAsync("doubao-tts");
        var initial = await service.GetSettingsAsync();
        var included = await service.SaveSettingsAsync(initial.Revision, [profile],
            [new() { ProfileId = profile.Id, IncludeQuickCreation = true }], "admin");
        resolution = Resolution("doubao-tts", offering: "another-resource");
        var missing = await Assert.ThrowsAsync<SpeechException>(() => service.SetTodayBoostAsync(included.Revision, profile.Id, true, ""));
        Assert.Equal("SPEECH_USER_REQUIRED", missing.Code);
        var boosted = await service.SetTodayBoostAsync(included.Revision, profile.Id, true, "admin");
        var rule = Assert.Single(boosted.QuotaRules);
        Assert.True(rule.IncludeQuickCreation);
        Assert.Equal(profile.Revision, boosted.Profiles.Single().Revision);
        Assert.Equal("pinned-offering", boosted.Profiles.Single().OfferingId);
        Assert.Equal("admin", boosted.QuotaHistory.Last().OperatorId);
        var quota = (await service.GetQuotasAsync(boosted, "member"))[profile.Id];
        Assert.Equal(40000, quota.Daily);
        Assert.Equal(quota.ResetsAt, quota.ExpandedUntil);
        var stale = await Assert.ThrowsAsync<SpeechException>(() => service.SetTodayBoostAsync(included.Revision, profile.Id, true, "admin"));
        Assert.Equal("SETTINGS_CHANGED", stale.Code);
        var restored = await service.SetTodayBoostAsync(boosted.Revision, profile.Id, false, "admin");
        Assert.True(restored.QuotaRules.Single().IncludeQuickCreation);
        Assert.Null(restored.QuotaRules.Single().Expansion);
        resolution = Resolution("doubao-tts");
        var custom = await service.SaveSettingsAsync(restored.Revision, [profile], [new() { ProfileId = profile.Id,
            Expansion = new() { Scope = "all", Duration = "7d", Multiplier = 5 } }], "admin");
        var conflict = await Assert.ThrowsAsync<SpeechException>(() => service.SetTodayBoostAsync(custom.Revision, profile.Id, false, "admin"));
        Assert.Equal("QUOTA_RULE_ACTIVE", conflict.Code);
        Assert.Equal(5, (await service.GetSettingsAsync()).QuotaRules.Single().Expansion!.Multiplier);
        Assert.Empty(sent);
    }

    [Fact]
    public async Task QuotaChangesKeepExistingVoicesAndOnlyExpandSelectedAccounts()
    {
        var profile = await ConfigureAsync("doubao-tts");
        var settings = await service.GetSettingsAsync();
        await db.SpeechSettings.UpdateOneAsync(x => x.Id == settings.Id,
            Builders<SpeechSettings>.Update.Set("Profiles.0.DailyCharacterQuota", 500));
        Assert.Equal(2000, (await service.GetSettingsAsync()).Profiles.Single().DailyCharacterQuota);
        profile.DailyCharacterQuota = 1999;
        await Assert.ThrowsAsync<SpeechException>(() => service.SaveSettingsAsync(settings.Revision, [profile], [], "admin"));
        profile.DailyCharacterQuota = 2500;
        var rule = new SpeechQuotaRule { ProfileId = profile.Id,
            Expansion = new() { Scope = "users", UserIds = ["target-user"], Multiplier = 5, Duration = "7d" } };
        var missing = await Assert.ThrowsAsync<SpeechException>(() => service.SaveSettingsAsync(settings.Revision, [profile], [rule], "admin"));
        Assert.Equal("QUOTA_USER_INVALID", missing.Code);
        await db.Users.InsertOneAsync(new User { UserId = "target-user", Username = "target-user" });
        var updated = await service.SaveSettingsAsync(settings.Revision, [profile], [rule], "admin");
        Assert.Equal(settings.Profiles.Single().Revision, updated.Profiles.Single().Revision);
        var saved = await service.GetSettingsAsync();
        var entry = Assert.Single(saved.QuotaHistory);
        Assert.Equal(("admin", 2000, 2500), (entry.OperatorId, entry.PreviousBase, entry.CurrentBase));
        var until = saved.QuotaRules.Single().Expansion!.ExpiresAt;
        Assert.NotNull(until);
        Assert.Equal(12500, (await service.GetQuotasAsync(saved, "target-user"))[profile.Id].Daily);
        Assert.Equal(2500, (await service.GetQuotasAsync(saved, "other"))[profile.Id].Daily);
        Assert.DoesNotContain("target-user", JsonSerializer.Serialize(await service.GetCapabilitiesAsync("other")));
        var unchanged = await service.SaveSettingsAsync(saved.Revision, saved.Profiles, null, "admin");
        Assert.Equal(until, unchanged.QuotaRules.Single().Expansion!.ExpiresAt);
        Assert.Single(unchanged.QuotaHistory);
        var disabled = await service.SaveSettingsAsync(unchanged.Revision, unchanged.Profiles, [], "admin");
        Assert.Equal(2500, (await service.GetQuotasAsync(disabled, "target-user"))[profile.Id].Daily);
        Assert.Equal(2, disabled.QuotaHistory.Count);
    }

    [Fact]
    public async Task LongTextMergesSegmentsAndReplaysWithoutAdditionalCharges()
    {
        var profile = SpeechCapabilityPolicyTests.Profile();
        profile.MaxTextChars = 1000;
        profile.DailyCharacterQuota = 2000;
        var rule = new SpeechQuotaRule { ProfileId = profile.Id, Expansion = new() { Multiplier = 2, Scope = "all", Duration = "today" } };
        var settings = await service.SaveSettingsAsync(0, [profile], [rule], "admin");
        var request = new SpeechCreateRequest { Text = new string('甲', 999) + "𠀀" + new string('乙', 1100), ClientRequestId = "long" };
        var (run, _) = await service.CreateAsync("owner", "client", request);
        Assert.True(await service.ProcessNextAsync("worker"));
        var finished = (await service.GetRunAsync("owner", run.Id))!;
        Assert.True(finished.Status == SpeechRunStatus.Completed, finished.ErrorCode);
        Assert.Single(storage.Objects);
        Assert.Equal([1000, 1000, 100], finished.Segments.Select(s => s.Characters));
        Assert.Equal(request.Text, string.Concat(sent.Select(r => r.RequestBody!["input"]!.GetValue<string>())));
        Assert.Equal(3, sent.Select(r => r.Context!.RequestId).Distinct().Count());
        Assert.All(sent, r => Assert.Equal(("owner", run.Id), (r.Context!.UserId, r.Context.RunId)));
        var status = (await service.GetQuotasAsync(settings, "owner"))[profile.Id];
        Assert.Equal((4000, 2100, 1900), (status.Daily, status.Used, status.Remaining));
        Assert.True((await service.CreateAsync("owner", "client", request)).Deduplicated);
        var over = await Assert.ThrowsAsync<SpeechException>(() => service.CreateAsync("owner", null, new() { Text = request.Text }));
        Assert.Equal("SPEECH_QUOTA_EXCEEDED", over.Code);
        Assert.Equal(3, sent.Count);
    }

    [Fact]
    public async Task JoinLosslessSegmentsRegeneratesFlacTimeline()
    {
        // 24 kHz 单声道、100 ms 静音。合并后的 STREAMINFO 必须包含三段总样本数。
        var clip = Convert.FromBase64String("ZkxhQwAAACIJAAkAAAALAAAMBdwA8AAACWDnCTh7JO6yjCG2DlubZjnvhAAALAwAAABMYXZmNjEuNy4xMDMBAAAAFAAAAGVuY29kZXI9TGF2ZjYxLjcuMTAz//hHCACyAAAAy1L/+GcIAV9WAAAAPzY=");
        var joined = await SpeechAudioMedia.JoinAsync([clip, clip, clip], "flac");
        var samples = System.Buffers.Binary.BinaryPrimitives.ReadUInt64BigEndian(joined.AsSpan(18, 8)) & 0xFFFFFFFFFUL;
        Assert.Equal(7200UL, samples);
    }

    private sealed class QueueClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(true, true)]
    [InlineData(false, false)]
    public async Task DeliveryWaitKeepsOneRunAndRechecksOnlyTheRefusedWindow(bool allowWaiting, bool stillBusy)
    {
        var profile = await ConfigureAsync();
        var settings = await service.GetSettingsAsync();
        var input = new SpeechCreateRequest { Text = "两份原文", WaitForProviderWindow = allowWaiting, ClientRequestId = "lesson-segment" };
        var (run, _) = await service.CreateAsync("owner", null, input);
        gateway.Setup(x => x.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), It.IsAny<GatewayModelResolution>(), It.IsAny<CancellationToken>()))
            .Callback<GatewayRawRequest, GatewayModelResolution, CancellationToken>((request, _, _) => sent.Add(request))
            .ReturnsAsync(() => sent.Count == 1 || stillBusy
                ? new GatewayRawResponse { Success = false, StatusCode = 429, ErrorCode = "PROVIDER_RATE_LIMIT_EXHAUSTED", LogId = $"window-{sent.Count}" }
                : upstream);
        var slots = new SpeechWorkerSlots();
        var clock = new QueueClock { Now = new(2026, 7, 24, 8, 30, 59, 900, TimeSpan.Zero) };
        var worker = Service(host, time: clock);
        Assert.True(await worker.ProcessNextAsync("worker", slots));
        var (saved, replayed) = await service.CreateAsync("owner", null, input);
        Assert.True(replayed);
        Assert.Equal(run.Id, saved.Id);
        Assert.Equal(SpeechRunStatus.Queued, saved.Status);
        Assert.Contains(allowWaiting ? "下一分钟" : "配音排队中", saved.Stage);
        Assert.Equal(clock.Now.UtcDateTime.AddMilliseconds(600), saved.ResumeAfter);
        Assert.True(slots.TryTake("owner"));
        Assert.True(slots.TryTake("owner"));
        slots.Release("owner");
        slots.Release("owner");
        Assert.Null(saved.WorkerId);
        Assert.Null(saved.UpstreamStartedAt);
        Assert.Equal(0, saved.SubmittedCharacters);
        Assert.Equal(0, (await service.GetQuotasAsync(settings, "owner"))[profile.Id].Used);
        Assert.Single(sent);
        clock.Now = saved.ResumeAfter!.Value.AddMilliseconds(-1);
        Assert.False(await worker.ProcessNextAsync("other-worker"));
        clock.Now = saved.ResumeAfter.Value;
        Assert.True(await Service(host, time: clock).ProcessNextAsync("other-worker"));
        var (replay, duplicate) = await service.CreateAsync("owner", null, input);
        Assert.True(duplicate);
        Assert.Equal(run.Id, replay.Id);
        Assert.Equal(stillBusy ? SpeechRunStatus.Failed : SpeechRunStatus.Completed, replay.Status);
        Assert.Equal(2, sent.Count);
        Assert.Equal(sent.Count, sent.Select(s => s.Context!.RequestId).Distinct().Count());
        Assert.All(sent, s => { Assert.Equal(run.Id, s.Context!.RunId); Assert.Equal(run.OfferingId, s.RequiredOfferingId); });
        Assert.Equal(allowWaiting ? "window-1" : null, replay.RateLimitLogId);
        Assert.Single(replay.Segments);
        Assert.Equal(stillBusy ? 0 : run.CharacterCount, (await service.GetQuotasAsync(settings, "owner"))[profile.Id].Used);
        Assert.Equal(stillBusy ? 0 : 1, storage.Objects.Count);
    }

    [Fact]
    public async Task DeliveryWindowSurvivesInterleavedQueueRejectionsWithoutAnotherProviderRetry()
    {
        var profile = await ConfigureAsync();
        var settings = await service.GetSettingsAsync();
        var (run, _) = await service.CreateAsync("owner", null, new() { Text = "原文", WaitForProviderWindow = true });
        gateway.Setup(x => x.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), It.IsAny<GatewayModelResolution>(), It.IsAny<CancellationToken>()))
            .Callback<GatewayRawRequest, GatewayModelResolution, CancellationToken>((request, _, _) => sent.Add(request))
            .ReturnsAsync(() => sent.Count == 2
                ? new GatewayRawResponse { StatusCode = 429, ErrorCode = "GATEWAY_SAFETY_LIMITED", RejectedUntilUtc = DateTime.UtcNow.AddMinutes(2) }
                : new GatewayRawResponse { StatusCode = 429, ErrorCode = "PROVIDER_RATE_LIMIT_EXHAUSTED", LogId = $"window-{sent.Count}" });
        var clock = new QueueClock();
        for (var i = 1; i <= 2; i++)
        {
            Assert.True(await Service(host, time: clock).ProcessNextAsync($"worker-{i}"));
            var parked = (await service.GetRunAsync("owner", run.Id))!;
            Assert.Equal(SpeechRunStatus.Queued, parked.Status);
            Assert.Equal("window-1", parked.RateLimitLogId);
            Assert.Equal(i, parked.DispatchAttempt);
            clock.Now = parked.ResumeAfter!.Value;
        }
        Assert.True(await Service(host, time: clock).ProcessNextAsync("worker-3"));
        var failed = (await service.GetRunAsync("owner", run.Id))!;
        Assert.Equal(SpeechRunStatus.Failed, failed.Status);
        Assert.Equal("window-1", failed.RateLimitLogId);
        Assert.Equal("window-3", failed.LogId);
        Assert.Null(failed.UpstreamStartedAt);
        Assert.Equal(3, sent.Select(r => r.Context!.RequestId).Distinct().Count());
        Assert.Equal(0, (await service.GetQuotasAsync(settings, "owner"))[profile.Id].Used);
        Assert.Empty(storage.Objects);
    }

    [Fact]
    public async Task PersonalWindowsDoNotConsumeTheLessonProviderWindow()
    {
        var profile = await ConfigureAsync();
        var settings = await service.GetSettingsAsync();
        var (run, _) = await service.CreateAsync("owner", null, new() { Text = "原文", WaitForProviderWindow = true });
        var clock = new QueueClock();
        gateway.Setup(x => x.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), It.IsAny<GatewayModelResolution>(), It.IsAny<CancellationToken>()))
            .Callback<GatewayRawRequest, GatewayModelResolution, CancellationToken>((request, _, _) => sent.Add(request))
            .ReturnsAsync(() => sent.Count switch
            {
                <= 5 => new GatewayRawResponse { StatusCode = 429, ErrorCode = "GATEWAY_SAFETY_LIMITED",
                    PersonalRateWindow = true, RejectedUntilUtc = clock.Now.UtcDateTime.AddSeconds(15) },
                6 => new GatewayRawResponse { StatusCode = 429, ErrorCode = "PROVIDER_RATE_LIMIT_EXHAUSTED", LogId = "lesson-window" },
                _ => upstream
            });
        for (var i = 1; i <= 6; i++)
        {
            Assert.True(await Service(host, time: clock).ProcessNextAsync($"worker-{i}"));
            var parked = (await service.GetRunAsync("owner", run.Id))!;
            Assert.Equal(SpeechRunStatus.Queued, parked.Status);
            Assert.Equal(i == 6 ? "lesson-window" : null, parked.RateLimitLogId);
            clock.Now = parked.ResumeAfter!.Value;
        }
        Assert.True(await Service(host, time: clock).ProcessNextAsync("worker-7"));
        Assert.Equal(SpeechRunStatus.Completed, (await service.GetRunAsync("owner", run.Id))!.Status);
        Assert.Equal(7, sent.Select(r => r.Context!.RequestId).Distinct().Count());
        Assert.Equal(2, (await service.GetQuotasAsync(settings, "owner"))[profile.Id].Used);
        Assert.Single(storage.Objects);
    }

    [Theory]
    [InlineData("expired")]
    [InlineData("revoked")]
    [InlineData("active")]
    public async Task QueuedLessonRevalidatesPermitBeforeResuming(string state)
    {
        var profile = await ConfigureAsync();
        var settings = await service.GetSettingsAsync();
        var (run, _) = await service.CreateAsync("owner", null, new() { Text = "原文", WaitForProviderWindow = true });
        var data = new LlmGatewayDataContext(MongoConnection, databaseName);
        var permits = data.Database.GetCollection<GatewayTaskPermitRecord>(GatewayTaskPermitRecord.CollectionName);
        var permit = new GatewayTaskPermitRecord
        {
            TenantId = "speech", SubjectUserIds = ["owner"], ActorUserId = "owner", TriggerCredentialId = "test",
            ExecutionContractVersion = TaskExecutionCoordinator.ContractVersion, ExpiresAt = DateTime.UtcNow.AddHours(1)
        };
        await permits.InsertOneAsync(permit);
        await db.SpeechRuns.UpdateOneAsync(x => x.Id == run.Id, Builders<SpeechRun>.Update.Set(x => x.TaskPermitId, permit.Id));
        var clock = new QueueClock();
        var worker = new SpeechGenerationService(db, gateway.Object, new LLMRequestContextAccessor(), protection,
            storage, new SpeechQuotaService(db), host, NullLogger<SpeechGenerationService>.Instance,
            new TaskExecutionCoordinator(data), data, timeProvider: clock);
        var success = upstream;
        upstream = new GatewayRawResponse { StatusCode = 429, ErrorCode = "PROVIDER_RATE_LIMIT_EXHAUSTED", LogId = "denied" };
        Assert.True(await worker.ProcessNextAsync("worker-1"));
        var parked = (await service.GetRunAsync("owner", run.Id))!;
        Assert.Equal(SpeechRunStatus.Queued, parked.Status);
        Assert.Equal(TaskExecutionLeaseStates.Pending, Assert.Single((await permits.Find(p => p.Id == permit.Id).SingleAsync()).Executions).State);
        if (state != "active")
            await permits.UpdateOneAsync(p => p.Id == permit.Id, state == "expired"
                ? Builders<GatewayTaskPermitRecord>.Update.Set(p => p.ExpiresAt, DateTime.UtcNow.AddSeconds(-1))
                : Builders<GatewayTaskPermitRecord>.Update.Set(p => p.RevokedAt, DateTime.UtcNow));
        clock.Now = parked.ResumeAfter!.Value;
        upstream = success;
        Assert.True(await worker.ProcessNextAsync("worker-2"));
        var finished = (await service.GetRunAsync("owner", run.Id))!;
        Assert.Equal(state == "active" ? SpeechRunStatus.Completed : SpeechRunStatus.Failed, finished.Status);
        if (state != "active") Assert.Equal("TASK_EXECUTION_NOT_ADMITTED", finished.ErrorCode);
        Assert.Equal(state == "active" ? 2 : 1, sent.Count);
        Assert.Equal(state == "active" ? 2 : 0, (await service.GetQuotasAsync(settings, "owner"))[profile.Id].Used);
        Assert.False(await worker.ProcessNextAsync("worker-3"));
    }

    [Theory]
    [InlineData("TASK_EXECUTION_LEASE_INVALID", 403, SpeechRunStatus.Failed, 0)]
    [InlineData("TASK_PERMIT_INVALID", 403, SpeechRunStatus.Failed, 0)]
    [InlineData("TASK_ADMISSION_UNAVAILABLE", 503, SpeechRunStatus.Failed, 0)]
    [InlineData("GATEWAY_HTTP_ERROR", 500, SpeechRunStatus.Unknown, 4)]
    [InlineData("UPSTREAM_OUTCOME_UNKNOWN", 500, SpeechRunStatus.Unknown, 4)]
    [InlineData("GATEWAY_OUTCOME_UNKNOWN", 409, SpeechRunStatus.Unknown, 4)]
    [InlineData("GATEWAY_REQUEST_CANCELLED", 409, SpeechRunStatus.Unknown, 4)]
    [InlineData("GATEWAY_REQUEST_IN_PROGRESS", 409, SpeechRunStatus.Unknown, 4)]
    [InlineData("PROVIDER_RATE_LIMIT_EXHAUSTED", 429, SpeechRunStatus.Failed, 0)]
    [InlineData("LLM_ERROR", 429, SpeechRunStatus.Failed, 4)]
    [InlineData("GATEWAY_ERROR", 503, SpeechRunStatus.Unknown, 4)]
    public async Task UnsentWaitAndUncertainTransportHaveDifferentCharges(string code, int statusCode, string status, int used)
    {
        var profile = await ConfigureAsync();
        var settings = await service.GetSettingsAsync();
        upstream = new GatewayRawResponse { Success = false, StatusCode = statusCode, ErrorCode = code };
        var (run, _) = await service.CreateAsync("owner", null, new() { Text = "两份原文", WaitForProviderWindow = true });
        Assert.True(await service.ProcessNextAsync("worker"));
        var result = await service.GetRunAsync("owner", run.Id);
        Assert.Equal(status, result!.Status);
        Assert.Single(sent);
        Assert.Equal(used, result.SubmittedCharacters);
        Assert.Equal(used == 0, result.UpstreamStartedAt == null);
        Assert.Equal(used, (await service.GetQuotasAsync(settings, "owner"))[profile.Id].Used);
    }

    [Fact]
    public async Task FirstRejectionYieldsToAnotherUserThenResumesWithoutDoubleCharging()
    {
        var profile = SpeechCapabilityPolicyTests.Profile();
        var settings = await service.SaveSettingsAsync(0, [profile]);
        gateway.Setup(x => x.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), It.IsAny<GatewayModelResolution>(), It.IsAny<CancellationToken>()))
            .Callback<GatewayRawRequest, GatewayModelResolution, CancellationToken>((request, _, _) => sent.Add(request))
            .ReturnsAsync(() => sent.Count == 1 ? new GatewayRawResponse { StatusCode = 429,
                ErrorCode = "AUTOMATIC_CONSUMPTION_LIMITED", RejectedUntilUtc = DateTime.UtcNow.AddMinutes(2) } : upstream);
        var (first, _) = await service.CreateAsync("owner", null, new() { Text = "第一段" });
        Assert.True(await service.ProcessNextAsync("worker"));
        Assert.Equal(SpeechRunStatus.Queued, (await service.GetRunAsync("owner", first.Id))!.Status);
        Assert.Equal(0, (await service.GetQuotasAsync(settings, "owner"))[profile.Id].Used);
        var (other, _) = await service.CreateAsync("other", null, new() { Text = "别人的" });
        Assert.True(await service.ProcessNextAsync("worker"));
        Assert.Equal(SpeechRunStatus.Completed, (await service.GetRunAsync("other", other.Id))!.Status);
        Assert.False(await service.ProcessNextAsync("worker"));
        await db.SpeechRuns.UpdateOneAsync(r => r.Id == first.Id, Builders<SpeechRun>.Update.Set(r => r.ResumeAfter, DateTime.UtcNow));
        Assert.True(await service.ProcessNextAsync("worker"));
        Assert.Equal(SpeechRunStatus.Completed, (await service.GetRunAsync("owner", first.Id))!.Status);
        Assert.Equal(3, (await service.GetQuotasAsync(settings, "owner"))[profile.Id].Used);
        Assert.Equal(3, sent.Select(r => r.Context!.RequestId).Distinct().Count());
        Assert.Equal(2, storage.Objects.Count);
    }

    [Fact]
    public async Task WaitingOnLaterSegmentDoesNotResubmitFinishedAudio()
    {
        var profile = SpeechCapabilityPolicyTests.Profile();
        profile.MaxTextChars = 3;
        var settings = await service.SaveSettingsAsync(0, [profile]);
        gateway.Setup(x => x.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), It.IsAny<GatewayModelResolution>(), It.IsAny<CancellationToken>()))
            .Callback<GatewayRawRequest, GatewayModelResolution, CancellationToken>((request, _, _) => sent.Add(request))
            .ReturnsAsync(() => sent.Count == 2 ? new GatewayRawResponse { StatusCode = 429,
                ErrorCode = "GATEWAY_SAFETY_LIMITED", RejectedUntilUtc = DateTime.UtcNow.AddMilliseconds(100) } : upstream);
        var (run, _) = await service.CreateAsync("owner", null, new() { Text = "甲乙丙丁戊己庚" });
        Assert.True(await service.ProcessNextAsync("worker"));
        var finished = (await service.GetRunAsync("owner", run.Id))!;
        Assert.Equal(SpeechRunStatus.Completed, finished.Status);
        Assert.Equal(["甲乙丙", "丁戊己", "丁戊己", "庚"], sent.Select(r => r.RequestBody!["input"]!.GetValue<string>()));
        Assert.Equal([3, 3, 1], finished.Segments.Select(s => s.Characters));
        Assert.Equal(7, (await service.GetQuotasAsync(settings, "owner"))[profile.Id].Used);
    }

    [Theory]
    [InlineData("TASK_EXECUTION_NOT_ADMITTED", 403)]
    [InlineData("PROVIDER_RATE_LIMIT_EXHAUSTED", 429)]
    [InlineData("PROVIDER_CONCURRENCY_EXHAUSTED", 429)]
    public async Task OnlySubmittedSegmentsCountAfterRefusal(string refusal, int statusCode)
    {
        var profile = SpeechCapabilityPolicyTests.Profile();
        profile.MaxTextChars = 3;
        var settings = await service.SaveSettingsAsync(0, [profile]);
        gateway.Setup(x => x.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), It.IsAny<GatewayModelResolution>(), It.IsAny<CancellationToken>()))
            .Callback<GatewayRawRequest, GatewayModelResolution, CancellationToken>((request, _, _) => sent.Add(request))
            .ReturnsAsync(() => sent.Count switch
            {
                1 => upstream,
                // 让第二段经历五次已到期的准入窗口，覆盖退避用尽后的两种线路拒绝。
                <= 6 when statusCode == 429 => new GatewayRawResponse { StatusCode = 429,
                    ErrorCode = "GATEWAY_SAFETY_LIMITED", RejectedUntilUtc = DateTime.UtcNow },
                _ => new GatewayRawResponse { StatusCode = statusCode, ErrorCode = refusal }
            });
        var (run, _) = await service.CreateAsync("owner", null, new() { Text = "甲乙丙丁戊己庚" });
        Assert.True(await service.ProcessNextAsync("worker"));
        var failed = (await service.GetRunAsync("owner", run.Id))!;
        Assert.Equal(SpeechRunStatus.Failed, failed.Status);
        Assert.Equal(refusal, failed.ErrorCode);
        Assert.Equal(3, failed.SubmittedCharacters);
        Assert.NotNull(failed.UpstreamStartedAt);
        Assert.Equal(statusCode == 429 ? 7 : 2, sent.Count);
        Assert.Equal(sent.Count, sent.Select(r => r.Context!.RequestId).Distinct().Count());
        Assert.All(sent.Skip(1), r => Assert.Equal("丁戊己", r.RequestBody!["input"]!.GetValue<string>()));
        Assert.Equal(3, (await service.GetQuotasAsync(settings, "owner"))[profile.Id].Used);
        Assert.Empty(storage.Objects);
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task ConcurrencyRefusalDoesNotCountUnsentNarrationOrPreview(bool shared, bool preview)
    {
        var profile = await ConfigureAsync("doubao-tts");
        var settings = await service.GetSettingsAsync();
        if (shared)
            settings = await service.SaveSettingsAsync(settings.Revision, [profile],
                [new() { ProfileId = profile.Id, IncludeQuickCreation = true }], "admin");
        var choice = new QuickCreationNarrationChoice(profile.Id, profile.Revision, "voice-a", "测试音色", 1);
        var rejected = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        gateway.Setup(x => x.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), It.IsAny<GatewayModelResolution>(), It.IsAny<CancellationToken>()))
            .Callback<GatewayRawRequest, GatewayModelResolution, CancellationToken>((request, _, _) => { sent.Add(request); rejected.TrySetResult(); })
            .ReturnsAsync(() => sent.Count == 1 ? new GatewayRawResponse { StatusCode = 429, ErrorCode = "PROVIDER_CONCURRENCY_EXHAUSTED" } : upstream);
        if (preview)
        {
            var error = await Assert.ThrowsAsync<SpeechException>(() =>
                service.SynthesizeNarrationAsync("owner", "busy", choice, ["未发送"], CancellationToken.None, previewOnly: true));
            Assert.Equal("NARRATION_GATEWAY_BUSY", error.Code);
            Assert.Single(sent);
        }
        else
        {
            var pending = service.SynthesizeNarrationAsync("owner", "busy", choice, ["未发送"], CancellationToken.None);
            await rejected.Task.WaitAsync(TimeSpan.FromSeconds(10));
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
            while (!await db.SpeechQuotaLedgers.Find(x => x.OwnerUserId == "owner" && x.ActiveRuns == 0 &&
                x.Characters == 0 && x.QuickCreationCharacters == 0).AnyAsync(timeout.Token))
                await Task.Delay(25, timeout.Token);
            var result = await pending;
            Assert.Single(result.Clips);
            Assert.Equal(2, sent.Count);
        }
        var quota = (await service.GetQuotasAsync(settings, "owner"))[profile.Id];
        Assert.Equal((shared && !preview ? 3 : 0, preview ? 0L : 3L, 0L),
            (quota.Used, quota.QuickCreationCharacters, quota.PreviewCharacters));
    }

    [Fact]
    public async Task QuickCreationSwitchOnlyCountsSubsequentRequests()
    {
        var profile = await ConfigureAsync("doubao-tts");
        var choice = new QuickCreationNarrationChoice(profile.Id, profile.Revision, "voice-a", "测试音色", 1);
        await service.SynthesizeNarrationAsync("owner", "observe", choice, ["仅统计"], CancellationToken.None);
        var settings = await service.GetSettingsAsync();
        profile.DailyCharacterQuota = 2000;
        settings = await service.SaveSettingsAsync(settings.Revision, [profile],
            [new() { ProfileId = profile.Id, IncludeQuickCreation = true }], "admin");
        await service.SynthesizeNarrationAsync("owner", "preview", choice, ["试听"], CancellationToken.None, previewOnly: true);
        await service.SynthesizeNarrationAsync("owner", "charged", choice, [new string('甲', 1998)], CancellationToken.None);
        var over = await Assert.ThrowsAsync<SpeechException>(() =>
            service.SynthesizeNarrationAsync("owner", "over", choice, ["超"], CancellationToken.None, previewOnly: true));
        Assert.Equal("SPEECH_QUOTA_EXCEEDED", over.Code);
        Assert.Equal(3, sent.Count);
        var status = (await service.GetQuotasAsync(settings, "owner"))[profile.Id];
        Assert.Equal((2000, 0, 2001L, 2L), (status.Used, status.Remaining, status.QuickCreationCharacters, status.PreviewCharacters));
        var summary = JsonSerializer.SerializeToElement(await service.GetQuickUsageAsync())[0];
        Assert.Equal(2001, summary.GetProperty("narration").GetInt64());
        Assert.Equal(1, summary.GetProperty("users").GetInt32());
        Assert.Equal(2, summary.GetProperty("preview").GetInt64());
    }

    [Fact]
    public async Task SourceAndBillingFollowTheOriginalCallerAndExecutionPrice()
    {
        var profile = await ConfigureAsync("doubao-tts");
        var loopback = new McpLoopbackSignal();
        var http = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("boundUserId", "owner"), new Claim("agentApiKeyId", "key-ref")], "ApiKey")) };
        var api = new SpeechOpenApiController(service, loopback) { ControllerContext = new() { HttpContext = http } };
        var request = new SpeechCreateRequest { ProfileId = profile.Id, ProfileRevision = profile.Revision,
            Text = "来源和计费测试", ClientRequestId = "first" };
        http.Request.Headers[McpLoopbackSignal.HeaderName] = loopback.Token;
        await api.Create(request);
        http.Request.Headers[McpLoopbackSignal.HeaderName] = "external-header";
        await api.Create(request);
        var original = Assert.Single(await service.ListRunsAsync("owner", 10));
        Assert.Equal("mcp", original.UsageSource);
        Assert.Null(original.BillingMode);
        resolution = Resolution("doubao-tts", pricePerCall: 0m, inputPrice: 1m);
        upstream = new GatewayRawResponse { Success = true, StatusCode = 200, BinaryContent = upstream.BinaryContent,
            ContentType = upstream.ContentType, LogId = "log-mcp", Resolution = Resolution("doubao-tts", inputPrice: 2m) };
        Assert.True(await service.ProcessNextAsync("worker"));
        var result = (await service.GetRunAsync("owner", original.Id))!;
        Assert.Equal(SpeechRunStatus.Completed, result.Status);
        Assert.Equal("per_million_tokens", result.BillingMode);
        Assert.Equal("log-mcp", result.LogId);
        var context = Assert.Single(sent).Context!;
        Assert.Equal(("owner", "map", "MCP · 语音合成", original.Id),
            (context.UserId, context.SourceSystem, context.AppCallerTitle, context.RunId));
        var dto = JsonSerializer.SerializeToElement(service.ToResult(result, openApi: true), new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.Equal("mcp", dto.GetProperty("usageSource").GetString());
        Assert.Equal("per_million_tokens", dto.GetProperty("billingMode").GetString());
        Assert.DoesNotContain("key-ref", dto.GetRawText());
        Assert.DoesNotContain("owner", dto.GetRawText());

        request.ClientRequestId = "second";
        await api.Create(request);
        Assert.True(await service.ProcessNextAsync("worker"));
        Assert.Equal("开放 API · 语音合成", sent[1].Context!.AppCallerTitle);
        Assert.Equal("open-api", (await service.GetRunAsync("owner", sent[1].Context!.RunId!))!.UsageSource);

        var web = await service.CreateAsync("owner", null, request);
        upstream = new GatewayRawResponse { Success = true, StatusCode = 200, BinaryContent = upstream.BinaryContent, ContentType = upstream.ContentType };
        Assert.True(await service.ProcessNextAsync("worker"));
        Assert.Equal("智能体接入台 · 语音创作", sent[2].Context!.AppCallerTitle);
        Assert.Equal("per_call", (await service.GetRunAsync("owner", web.Run.Id))!.BillingMode);
        Assert.False(await service.ProcessNextAsync("worker"));
        Assert.Equal(3, sent.Count);
    }

    [Fact]
    public async Task ActualGatewayLogKeepsPreviewOwnerSourceAndPriceWithoutExposingText()
    {
        var profile = await ConfigureAsync("doubao-tts");
        var handler = new Mock<HttpMessageHandler>(MockBehavior.Strict);
        handler.Protected().Setup<Task<HttpResponseMessage>>("SendAsync", ItExpr.IsAny<HttpRequestMessage>(), ItExpr.IsAny<CancellationToken>())
            .ReturnsAsync(() => new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent("{\"code\":0,\"data\":\"SUQz\"}\n{\"code\":20000000}"),
            });
        var clients = new Mock<IHttpClientFactory>();
        clients.Setup(x => x.CreateClient(It.IsAny<string>())).Returns(() => new HttpClient(handler.Object, disposeHandler: false));
        var background = new LlmRequestLogBackground(db, NullLogger<LlmRequestLogBackground>.Instance, storage,
            clients.Object, Mock.Of<PrdAgent.Core.Interfaces.ISafeOutboundUrlValidator>());
        var settings = new Mock<PrdAgent.Core.Interfaces.IAppSettingsService>();
        settings.Setup(x => x.GetSettingsAsync(It.IsAny<CancellationToken>())).ReturnsAsync(new AppSettings());
        var writer = new LlmRequestLogWriter(db, NullLogger<LlmRequestLogWriter>.Instance, background,
            settings.Object, storage, new ConfigurationBuilder().Build());
        var real = new LlmGateway(Mock.Of<IModelResolver>(), clients.Object, NullLogger<LlmGateway>.Instance, writer);
        gateway.Setup(x => x.SendRawWithResolutionAsync(It.IsAny<GatewayRawRequest>(), It.IsAny<GatewayModelResolution>(), It.IsAny<CancellationToken>()))
            .Returns((GatewayRawRequest r, GatewayModelResolution _, CancellationToken ct) => real.SendRawWithResolutionAsync(r, new()
            {
                Success = true, ActualModel = resolution.ActualModel, OfferingId = resolution.OfferingId,
                LogicalModelPublicId = profile.ModelPoolId, ActualPlatformId = "tts", PlatformType = "exchange",
                IsExchange = true, ExchangeTransformerType = "doubao-tts", ExchangeAuthScheme = "XApiKey",
                ExchangeTransformerConfig = new() { ["resourceId"] = "seed-tts-2.0" },
                ApiUrl = "https://speech.example/api/v3/tts/unidirectional", ApiKey = "fixture",
                PricePerCall = 0m, InputPricePerMillion = 1m, PriceCurrency = "USD",
            }, ct));
        var sample = await service.SynthesizeNarrationAsync("owner", "sample",
            new(profile.Id, profile.Revision, profile.DefaultVoiceId, "音色", 1), ["仅供朗读"], default, previewOnly: true);
        var logId = Assert.Single(sample.LogIds);
        var log = await db.LlmRequestLogs.Find(x => x.Id == logId).SingleAsync();
        Assert.Equal(("owner", "sample", "map", "快速创作 · 配音试听", "per_call"),
            (log.UserId, log.RunId, log.SourceSystem, log.AppCallerCodeDisplayName, log.BillingMode));
        Assert.Equal(0m, log.PricePerCall);
        Assert.DoesNotContain("仅供朗读", log.RequestBodyRedacted);
    }

    [Fact]
    public async Task MissingUserStopsBeforeQuotaQueueOrGatewayIncludingLegacyRuns()
    {
        var request = new SpeechCreateRequest { Text = "无法归属" };
        var missing = await Assert.ThrowsAsync<SpeechException>(() => service.CreateAsync(" ", null, request));
        Assert.Equal("SPEECH_USER_REQUIRED", missing.Code);
        var api = new SpeechOpenApiController(service, new McpLoopbackSignal()) { ControllerContext = new()
        {
            HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("boundUserId", "owner")], "ApiKey")) },
        } };
        Assert.Equal(401, (await Assert.ThrowsAsync<SpeechException>(() => api.Create(request))).StatusCode);
        foreach (var preview in new[] { true, false })
        {
            var error = await Assert.ThrowsAsync<SpeechException>(() => service.SynthesizeNarrationAsync("", "film",
                new("id", 1, "voice", "音色", 1), ["测试"], default, preview));
            Assert.Equal("SPEECH_USER_REQUIRED", error.Code);
        }
        Assert.Equal(0, await db.SpeechRuns.CountDocumentsAsync(_ => true));
        var legacy = new SpeechRun { Environment = service.EnvironmentId, CreatedAt = DateTime.UtcNow.AddDays(-1) };
        await db.SpeechRuns.InsertOneAsync(legacy);
        Assert.True(await service.ProcessNextAsync("worker"));
        var stopped = await db.SpeechRuns.Find(x => x.Id == legacy.Id).SingleAsync();
        Assert.Equal(SpeechRunStatus.Failed, stopped.Status);
        Assert.Equal("SPEECH_USER_REQUIRED", stopped.ErrorCode);
        Assert.Null(stopped.UpstreamStartedAt);
        Assert.Equal(0, await db.SpeechQuotaLedgers.CountDocumentsAsync(_ => true));
        Assert.Empty(gateway.Invocations);
    }

    [Fact]
    public async Task EveryQuickCreationVoiceIsDiscoverableAndXiaoheReachesThePinnedOffering()
    {
        const string xiaohe = "zh_female_wanwanxiaohe_moon_bigtts";
        resolution = Resolution("doubao-tts");
        var first = SpeechCapabilityPolicyTests.Profile("doubao-tts");
        var second = SpeechCapabilityPolicyTests.Profile("doubao-tts");
        second.Id = "second";
        second.IsDefault = false;
        second.DefaultVoiceId = xiaohe;
        for (var index = 1; index < 199; index++)
            second.Voices.Add(new() { Id = $"voice-{index}", Name = $"音色 {index}" });
        second.Voices.Add(new() { Id = xiaohe, Name = "湾湾小何" });
        await service.SaveSettingsAsync(0, [first, second]);

        var quick = new QuickCreationNarrationService(service, storage, protection);
        var api = new SpeechOpenApiController(service, new McpLoopbackSignal()) { ControllerContext = new()
        {
            HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("boundUserId", "owner")], "ApiKey")) },
        } };
        var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var options = JsonSerializer.SerializeToElement(await quick.GetOptionsAsync("owner"), json);
        async Task<JsonElement> Catalog(string? voice = null, bool quickCreationOnly = false)
        {
            var response = Assert.IsType<OkObjectResult>(await api.Capabilities(voice, quickCreationOnly));
            return JsonSerializer.SerializeToElement(response.Value, json).GetProperty("data").GetProperty("profiles");
        }
        var all = await Catalog();
        var filtered = await Catalog(quickCreationOnly: true);
        Assert.Equal(2, filtered.GetArrayLength());
        Assert.Equal(first.Id, filtered[0].GetProperty("id").GetString());
        Assert.Equal(200, filtered[1].GetProperty("voices").GetArrayLength());
        static (string?, string?, bool) Voice(JsonElement v) =>
            (v.GetProperty("id").GetString(), v.GetProperty("name").GetString(), v.GetProperty("recommended").GetBoolean());
        foreach (var group in options.GetProperty("profiles").EnumerateArray())
        {
            var id = group.GetProperty("profileId").GetString();
            foreach (var catalog in new[] { all, filtered })
            {
                var entry = catalog.EnumerateArray().Single(p => p.GetProperty("id").GetString() == id);
                Assert.True(entry.GetProperty("quickCreation").GetBoolean());
                Assert.Equal(group.GetProperty("profileRevision").GetInt64(), entry.GetProperty("revision").GetInt64());
                Assert.Equal(group.GetProperty("voices").EnumerateArray().Select(Voice),
                    entry.GetProperty("voices").EnumerateArray().Select(Voice));
            }
        }
        var match = Assert.Single((await Catalog("湾湾小何")).EnumerateArray());
        var selected = Assert.Single(match.GetProperty("voices").EnumerateArray());
        var preferred = await quick.ResolveAsync(null, required: true);
        Assert.Equal(first.DefaultVoiceId, preferred!.VoiceId);
        Assert.False(selected.GetProperty("recommended").GetBoolean());
        var (run, _) = await service.CreateAsync("owner", "client", new SpeechCreateRequest
        {
            Text = "你好", ProfileId = match.GetProperty("id").GetString(),
            ProfileRevision = match.GetProperty("revision").GetInt64(), VoiceId = selected.GetProperty("id").GetString(),
        });
        Assert.Equal(second.Id, run.ProfileId);
        // 仅切换环境默认项。显式选择仍指向原能力，之前排队的任务也应能执行。
        first.IsDefault = false;
        second.IsDefault = true;
        var switched = await service.SaveSettingsAsync(1, [first, second]);
        Assert.Equal(run.ProfileRevision, switched.Profiles.Single(p => p.Id == second.Id).Revision);
        Assert.Equal(xiaohe, (await quick.ResolveAsync(null, required: true))!.VoiceId);
        Assert.Equal(second.Id, (await Catalog())[0].GetProperty("id").GetString());
        Assert.True(await service.ProcessNextAsync("worker"));
        var actual = Assert.Single(sent);
        Assert.Equal("pinned-offering", actual.RequiredOfferingId);
        Assert.Equal(xiaohe, actual.RequestBody!["voice"]!.GetValue<string>());
        // 这里检索的是 Moon 版湾湾小何，不能把旧音色发给 2.0 资源。
        var transformer = new DoubaoTtsTransformer();
        Assert.Throws<ArgumentException>(() => transformer.TransformRequest(actual.RequestBody,
            new() { ["resourceId"] = DoubaoSpeech.Resource2 }));
        var doubao = transformer.TransformRequest(actual.RequestBody, new() { ["resourceId"] = "seed-tts-1.0" });
        Assert.Equal(xiaohe, doubao["req_params"]!["speaker"]!.GetValue<string>());
        Assert.Equal(SpeechRunStatus.Completed, (await service.GetRunAsync("owner", run.Id))!.Status);

        // 同一次配置更新后，两端都应立即移除旧音色，无需重接 MCP。
        first.IsDefault = true;
        second.IsDefault = false;
        second.Voices.RemoveAt(second.Voices.Count - 1);
        second.DefaultVoiceId = second.Voices[0].Id;
        await service.SaveSettingsAsync(switched.Revision, [first, second]);
        Assert.Empty((await Catalog("湾湾小何")).EnumerateArray());
        Assert.Equal(first.DefaultVoiceId, (await quick.ResolveAsync(null, required: true))!.VoiceId);
    }

    [Theory]
    [InlineData("openai")]
    [InlineData("doubao-tts")]
    public async Task PcmMediaRead_UsesSameAuthorizedNormalizationForAdoptionAndExport(string protocol)
    {
        resolution = Resolution(protocol);
        var profile = SpeechCapabilityPolicyTests.Profile(protocol);
        profile.Formats.Add("pcm");
        profile = (await service.SaveSettingsAsync(0, [profile])).Profiles.Single();
        var pcm = new byte[24000 * 3]; // 无容器头的1.5秒16-bit单声道。
        upstream = new GatewayRawResponse {
            Success = true, StatusCode = 200, ContentType = "audio/pcm", LogId = "test-pcm-log", BinaryContent = pcm,
        };
        var created = await service.CreateAsync("owner-a", "client-a", new() {
            Text = "原始PCM配音", ProfileId = profile.Id, ProfileRevision = profile.Revision, Format = "pcm",
        });
        Assert.True(await service.ProcessNextAsync("worker-a"));
        var raw = await service.ReadAudioAsync("owner-a", created.Run.Id);
        Assert.Equal(pcm, raw.Bytes);Assert.Equal("audio/pcm", raw.Mime);Assert.EndsWith(".pcm", raw.FileName);
        var media = await service.ReadAudioAsync("owner-a", created.Run.Id, normalizeForMedia: true);
        Assert.Equal("audio/wav", media.Mime);Assert.EndsWith(".wav", media.FileName);
        Assert.Equal(pcm, media.Bytes.AsSpan(44).ToArray());
        Assert.InRange(await PrdAgent.Api.Services.VideoNarrationMedia.ProbeAudioDurationAsync(media.Bytes), 1.49, 1.51);
        var controller = new McpSpeechController(service, Mock.Of<PrdAgent.Core.Interfaces.IAdminPermissionService>()) {
            ControllerContext = new() { HttpContext = new DefaultHttpContext {
                User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, "owner-a")], "fixture")),
            } },
        };
        var playable = Assert.IsType<FileContentResult>(await controller.Audio(created.Run.Id, playable: true));
        Assert.Equal(media.Bytes, playable.FileContents);Assert.Equal("audio/wav", playable.ContentType);
        var download = Assert.IsType<FileContentResult>(await controller.Audio(created.Run.Id));
        Assert.Equal(pcm, download.FileContents);Assert.Equal("audio/pcm", download.ContentType);
        Assert.Equal("RUN_NOT_FOUND", (await Assert.ThrowsAsync<SpeechException>(() =>
            service.ReadAudioAsync("other-owner", created.Run.Id, normalizeForMedia: true))).Code);
        Assert.Single(sent);
    }

    [Theory]
    [InlineData("openai")]
    [InlineData("doubao-tts")]
    public async Task GenerateStoresEncryptedAudioAndPublishesOwnedAsset(string protocol)
    {
        var profile = await ConfigureAsync(protocol);
        const string original = "  这段文字必须原样朗读。\n保留换行。";
        var request = new SpeechCreateRequest
        {
            Text = original, ProfileId = profile.Id, ProfileRevision = profile.Revision, ClientRequestId = "request-1",
            Instructions = protocol == "openai" ? "平缓朗读" : null,
            Emotion = protocol == "doubao-tts" ? "happy" : null,
        };
        var created = await service.CreateAsync("owner-a", "client-a", request);
        Assert.False(created.Deduplicated);
        Assert.True(await service.ProcessNextAsync("worker-a"));
        var run = (await service.GetRunAsync("owner-a", created.Run.Id))!;
        Assert.Equal(SpeechRunStatus.Completed, run.Status);
        Assert.Equal(original, run.Text);
        Assert.Equal("test-gateway-log", run.LogId);
        Assert.Equal($"speech-{run.Id}", run.AssetId);
        Assert.Single(storage.Objects);
        Assert.False(upstream.BinaryContent!.SequenceEqual(storage.Objects.Values.Single()));
        var audio = await service.ReadAudioAsync("owner-a", run.Id);
        Assert.Equal(upstream.BinaryContent, audio.Bytes);
        Assert.Equal("audio/mpeg", audio.Mime);
        var lostKeyService = new SpeechGenerationService(db, gateway.Object, new LLMRequestContextAccessor(),
            new EphemeralDataProtectionProvider(), storage, new SpeechQuotaService(db), host,
            NullLogger<SpeechGenerationService>.Instance);
        Assert.Equal("AUDIO_KEY_UNAVAILABLE", (await Assert.ThrowsAsync<SpeechException>(() =>
            lostKeyService.ReadAudioAsync("owner-a", run.Id))).Code);
        Assert.Equal("RUN_NOT_FOUND", (await Assert.ThrowsAsync<SpeechException>(() => service.ReadAudioAsync("other-owner", run.Id))).Code);
        var assets = await new SpeechAssetProvider(db, host).GetAssetsAsync("owner-a", 20, default);
        var asset = Assert.Single(assets);
        Assert.Equal("audio", asset.Type);
        Assert.Equal($"/api/mcp-speech/runs/{run.Id}/audio", asset.Url);
        Assert.Empty(await new SpeechAssetProvider(db, host).GetAssetsAsync("other-owner", 20, default));
        var actual = Assert.Single(sent);
        Assert.Equal("pinned-offering", actual.RequiredOfferingId);
        Assert.Equal(profile.ModelPoolId, actual.RequiredLogicalModelPublicId);
        Assert.Equal(original, actual.RequestBody!["input"]!.GetValue<string>());
        Assert.Equal(protocol == "openai" ? "平缓朗读" : null, actual.RequestBody["instructions"]?.GetValue<string>());
        Assert.Equal(protocol == "doubao-tts" ? "happy" : null, actual.RequestBody["emotion"]?.GetValue<string>());
        Assert.Equal("owner-a", actual.Context!.UserId);
        var ledger = await db.SpeechQuotaLedgers.Find(FilterDefinition<SpeechQuotaLedger>.Empty).SingleAsync();
        Assert.Equal(run.CharacterCount, ledger.Characters);
        Assert.Equal(0, ledger.ActiveRuns);
    }

    [Theory]
    [InlineData("openai")]
    [InlineData("doubao-tts")]
    public async Task RealLocalStoragePersistsEncryptedAudioUsingRegisteredPaths(string protocol)
    {
        var directory = Path.Combine(Path.GetTempPath(), $"map-speech-assets-test-{Guid.NewGuid():N}");
        try
        {
            service = Service(host, new LocalAssetStorage(directory));
            await ConfigureAsync(protocol);
            var created = await service.CreateAsync("owner-a", "client-a", new() { Text = "真实存储路径必须允许保存语音产物" });
            Assert.True(await service.ProcessNextAsync("worker-a"));
            var run = (await service.GetRunAsync("owner-a", created.Run.Id))!;
            Assert.Equal(SpeechRunStatus.Completed, run.Status);
            Assert.StartsWith("mcp-speech/bin/", run.AssetKey);
            Assert.EndsWith(".bin", run.AssetKey);
            var file = Assert.Single(Directory.EnumerateFiles(directory, "*", SearchOption.AllDirectories));
            Assert.Equal(run.AssetKey, Path.GetRelativePath(directory, file).Replace(Path.DirectorySeparatorChar, '/'));
            var encrypted = await File.ReadAllBytesAsync(file);
            Assert.False(upstream.BinaryContent!.SequenceEqual(encrypted));
            Assert.Equal(Convert.ToHexString(SHA256.HashData(encrypted)).ToLowerInvariant(), run.AssetSha256);
            // 换一个真实存储实例读取磁盘，确保下载不会意外依赖替身中的字典。
            var reader = Service(host, new LocalAssetStorage(directory));
            var audio = await reader.ReadAudioAsync("owner-a", run.Id);
            Assert.Equal(upstream.BinaryContent, audio.Bytes);
            Assert.Equal("audio/mpeg", audio.Mime);
            Assert.Equal("RUN_NOT_FOUND", (await Assert.ThrowsAsync<SpeechException>(() =>
                reader.ReadAudioAsync("other-owner", run.Id))).Code);
            var asset = Assert.Single(await new SpeechAssetProvider(db, host).GetAssetsAsync("owner-a", 20, default));
            Assert.Equal($"/api/mcp-speech/runs/{run.Id}/audio", asset.Url);
            Assert.Single(sent);
        }
        finally
        {
            if (Directory.Exists(directory)) Directory.Delete(directory, recursive: true);
        }
    }

    [Fact]
    public async Task ConcurrentIdempotentCreatesProduceOneRunAndChangedContentConflicts()
    {
        await ConfigureAsync();
        var request = new SpeechCreateRequest { Text = "完全相同的请求", ClientRequestId = "one-logical-request" };
        var results = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => service.CreateAsync("owner-a", "client-a", request)));
        Assert.Single(results.Select(x => x.Run.Id).Distinct());
        Assert.Single(results.Where(x => !x.Deduplicated));
        Assert.Equal(1, await db.SpeechRuns.CountDocumentsAsync(FilterDefinition<SpeechRun>.Empty));
        var conflict = await Assert.ThrowsAsync<SpeechException>(() => service.CreateAsync("owner-a", "client-a",
            new() { Text = "已经改变的请求", ClientRequestId = "one-logical-request" }));
        Assert.Equal("IDEMPOTENCY_CONFLICT", conflict.Code);
        Assert.Empty(sent);
    }

    [Fact]
    public async Task UpstreamTimeoutRemainsUnknownAndCannotBeAutomaticallyRetried()
    {
        await ConfigureAsync();
        upstream = new() { Success = false, StatusCode = 504, ErrorCode = "TIMEOUT", LogId = "timeout-log" };
        var request = new SpeechCreateRequest { Text = "可能已计费的朗读请求", ClientRequestId = "timeout-request" };
        var created = await service.CreateAsync("owner-a", "client-a", request);
        Assert.True(await service.ProcessNextAsync("worker-a"));
        var run = (await service.GetRunAsync("owner-a", created.Run.Id))!;
        Assert.Equal(SpeechRunStatus.Unknown, run.Status);
        Assert.Equal("UPSTREAM_RESULT_UNKNOWN", run.ErrorCode);
        Assert.False(await service.ProcessNextAsync("worker-b"));
        var replay = await service.CreateAsync("owner-a", "client-a", request);
        Assert.True(replay.Deduplicated);
        Assert.Equal(SpeechRunStatus.Unknown, replay.Run.Status);
        Assert.Single(sent);
        Assert.Empty(storage.Objects);
        var ledger = await db.SpeechQuotaLedgers.Find(FilterDefinition<SpeechQuotaLedger>.Empty).SingleAsync();
        Assert.Equal(run.CharacterCount, ledger.Characters);
        Assert.Equal(0, ledger.ActiveRuns);
    }

    [Fact]
    public async Task FailedRouteBeforePhysicalCallRefundsCharacterReservation()
    {
        await ConfigureAsync();
        var created = await service.CreateAsync("owner-a", null, new() { Text = "路由变化不得错误发送" });
        resolution = new() { Success = false };
        Assert.True(await service.ProcessNextAsync("worker-a"));
        var run = (await service.GetRunAsync("owner-a", created.Run.Id))!;
        Assert.Equal(SpeechRunStatus.Failed, run.Status);
        Assert.Equal("MODEL_UNAVAILABLE", run.ErrorCode);
        Assert.Empty(sent);
        var ledger = await db.SpeechQuotaLedgers.Find(FilterDefinition<SpeechQuotaLedger>.Empty).SingleAsync();
        Assert.Equal(0, ledger.Characters);
        Assert.Equal(0, ledger.ActiveRuns);
    }

    [Fact]
    public async Task ResourceRefusalIsPersistedWithSafeRecoveryActionWithoutRepeatingTheCall()
    {
        await ConfigureAsync();
        upstream = new() { Success = false, StatusCode = 403, ErrorCode = "TTS_RESOURCE_NOT_GRANTED",
            ErrorMessage = "raw private-request-id token=secret", LogId = "resource-refused-log" };
        var created = await service.CreateAsync("owner-a", null, new() { Text = "资源拒绝验收" });
        Assert.True(await service.ProcessNextAsync("worker-a"));
        var run = (await service.GetRunAsync("owner-a", created.Run.Id))!;
        Assert.Equal(SpeechRunStatus.Failed, run.Status);
        Assert.Equal("TTS_RESOURCE_NOT_GRANTED", run.ErrorCode);
        Assert.Contains("未获授权", run.ErrorMessage);
        Assert.Contains("模型网关", run.ErrorMessage);
        Assert.Contains("恢复后重试", run.ErrorMessage);
        Assert.DoesNotContain("secret", run.ErrorMessage);
        Assert.Equal("resource-refused-log", run.LogId);
        Assert.Single(sent);
        Assert.Empty(storage.Objects);
        Assert.False(await service.ProcessNextAsync("worker-b"));
    }

    [Fact]
    public async Task ChangedProfileInvalidatesPresetAndOptimisticUpdateRejectsStaleSettings()
    {
        var profile = await ConfigureAsync();
        var preset = await service.SavePresetAsync("owner-a", new() { Name = "旁白", ProfileId = profile.Id, ProfileRevision = profile.Revision });
        var settings = await service.GetSettingsAsync();
        settings.Profiles.Single().Name = "已更新的能力";
        await service.SaveSettingsAsync(settings.Revision, settings.Profiles);
        Assert.Equal("PRESET_STALE", (await Assert.ThrowsAsync<SpeechException>(() =>
            service.CreateAsync("owner-a", null, new() { Text = "原文", PresetId = preset.Id }))).Code);
        Assert.Equal("SETTINGS_CHANGED", (await Assert.ThrowsAsync<SpeechException>(() =>
            service.SaveSettingsAsync(settings.Revision, settings.Profiles))).Code);
        Assert.Equal("PRESET_NOT_FOUND", (await Assert.ThrowsAsync<SpeechException>(() =>
            service.CreateAsync("other-owner", null, new() { Text = "原文", PresetId = preset.Id }))).Code);
        Assert.Empty(sent);
    }

    [Fact]
    public async Task EnvironmentIsolatesSettingsPresetsRunsAndAssets()
    {
        var profile = await ConfigureAsync();
        await service.SavePresetAsync("owner-a", new() { Name = "旁白", ProfileId = profile.Id });
        var created = await service.CreateAsync("owner-a", null, new() { Text = "环境隔离的音频" });
        await service.ProcessNextAsync("worker-a");
        var environmentB = new TestHost { EnvironmentName = "SpeechTestEnvironmentB" };
        var otherService = Service(environmentB);
        Assert.Empty((await otherService.GetSettingsAsync()).Profiles);
        Assert.Empty(await otherService.GetPresetsAsync("owner-a"));
        Assert.Empty(await otherService.ListRunsAsync("owner-a", 30));
        Assert.Null(await otherService.GetRunAsync("owner-a", created.Run.Id));
        Assert.Empty(await new SpeechAssetProvider(db, environmentB).GetAssetsAsync("owner-a", 30, default));
        Assert.Equal("RUN_NOT_FOUND", (await Assert.ThrowsAsync<SpeechException>(() => otherService.ReadAudioAsync("owner-a", created.Run.Id))).Code);
    }

    [Fact]
    public async Task DeletedAndRecreatedProfileDoesNotReviveOldPreset()
    {
        var profile = await ConfigureAsync();
        var preset = await service.SavePresetAsync("owner-a", new() { Name = "旧旁白", ProfileId = profile.Id });
        var settings = await service.GetSettingsAsync();
        var removed = await service.SaveSettingsAsync(settings.Revision, new());
        var recreated = await service.SaveSettingsAsync(removed.Revision, new() { SpeechCapabilityPolicyTests.Profile() });
        Assert.True(recreated.Profiles.Single().Revision > preset.ProfileRevision);
        Assert.Equal("PRESET_STALE", (await Assert.ThrowsAsync<SpeechException>(() =>
            service.CreateAsync("owner-a", null, new() { Text = "原文", PresetId = preset.Id }))).Code);
    }

    [Fact]
    public async Task ConcurrentQuotaReservationIsAtomicAndReleaseIsExactlyOnce()
    {
        var quota = new SpeechQuotaService(db);
        var profile = SpeechCapabilityPolicyTests.Profile();
        profile.DailyCharacterQuota = 2000;
        profile.MaxConcurrentRuns = 10;
        var runs = Enumerable.Range(0, 20).Select(_ => new SpeechRun
        {
            Environment = "quota-test", OwnerUserId = "owner-a", ProfileId = profile.Id,
            ProfileSnapshot = profile, CharacterCount = 600,
        }).ToList();
        var decisions = await Task.WhenAll(runs.Select(run => quota.ReserveAsync(run)));
        Assert.Equal(3, decisions.Count(x => x));
        var ledger = await db.SpeechQuotaLedgers.Find(FilterDefinition<SpeechQuotaLedger>.Empty).SingleAsync();
        Assert.Equal(1800, ledger.Characters);
        Assert.Equal(3, ledger.ActiveRuns);
        var admitted = runs.Where((_, index) => decisions[index]).ToList();
        await Task.WhenAll(admitted.SelectMany(run => new[] { quota.ReleaseAsync(run, true), quota.ReleaseAsync(run, true) }));
        ledger = await db.SpeechQuotaLedgers.Find(FilterDefinition<SpeechQuotaLedger>.Empty).SingleAsync();
        Assert.Equal(0, ledger.Characters);
        Assert.Equal(0, ledger.ActiveRuns);
    }

    [Fact]
    public async Task QuickCreationNarrationExceedsDailyCharacterCapWithoutTakingExtraConcurrentSlots()
    {
        const string owner = "narration-owner";
        const string selectedVoice = "male-custom";
        var profile = SpeechCapabilityPolicyTests.Profile("doubao-tts");
        profile.Voices.Add(new() { Id = selectedVoice, Name = "渊博小叔" });
        profile.DailyCharacterQuota = 2000;
        profile.MaxTextChars = 100;
        profile.MaxConcurrentRuns = 1;
        resolution = Resolution("doubao-tts");
        profile = (await service.SaveSettingsAsync(0, [profile])).Profiles.Single();
        var quota = new SpeechQuotaService(db);
        var ordinarySpeech = new SpeechRun
        {
            OwnerUserId = owner, Environment = service.EnvironmentId, ProfileId = profile.Id,
            ProfileSnapshot = profile, CharacterCount = profile.DailyCharacterQuota,
        };
        var choice = new QuickCreationNarrationChoice(profile.Id, profile.Revision, selectedVoice, "渊博小叔", 1);
        var captions = new[] { new string('甲', 252), "第二条字幕" };

        Assert.True(await quota.ReserveAsync(ordinarySpeech));
        var waiting = service.SynthesizeNarrationAsync(owner, "test-film", choice, captions, CancellationToken.None);
        await Task.Delay(200);
        Assert.False(waiting.IsCompleted);
        Assert.Empty(sent);
        await quota.ReleaseAsync(ordinarySpeech, refund: false);

        var mix = await waiting.WaitAsync(TimeSpan.FromSeconds(8));
        Assert.Equal(new[] { 3, 1 }, mix.Clips.Select(clips => clips.Count));
        Assert.Equal(new[] { 100, 100, 52, 5 },
            sent.Select(request => SpeechCapabilityPolicy.CountCharacters(request.RequestBody!["input"]!.GetValue<string>())));
        Assert.All(sent, request => Assert.Equal(selectedVoice, request.RequestBody!["voice"]!.GetValue<string>()));
        Assert.All(sent, request => Assert.Equal((owner, "test-film", "map", "快速创作 · 视频配音"),
            (request.Context!.UserId, request.Context.RunId, request.Context.SourceSystem, request.Context.AppCallerTitle)));
        await service.SynthesizeNarrationAsync(owner, "sample", choice, ["试听"], CancellationToken.None, previewOnly: true);
        var preview = sent.Last().Context!;
        Assert.Equal((owner, "sample", "map", "快速创作 · 配音试听"),
            (preview.UserId, preview.RunId, preview.SourceSystem, preview.AppCallerTitle));
        var ledger = await db.SpeechQuotaLedgers.Find(x => x.Id == ordinarySpeech.QuotaLedgerId).SingleAsync();
        Assert.Equal(owner, ledger.OwnerUserId);
        Assert.Equal(2000, ledger.Characters);
        Assert.Equal(257, ledger.QuickCreationCharacters);
        Assert.Equal(2, ledger.PreviewCharacters);
        Assert.Equal(0, ledger.ActiveRuns);
        Assert.Empty(ledger.Reservations);
    }

    [Theory]
    [InlineData(true, false, 3)]
    [InlineData(true, true, 0)]
    [InlineData(false, true, 2)]
    [InlineData(false, false, 0)]
    public async Task ExpiredQuickReservationReturnsOnlyUnsubmittedUsageOnce(bool shared, bool preview, int submitted)
    {
        var quota = new SpeechQuotaService(db);
        var profile = await ConfigureAsync("doubao-tts");
        var settings = await service.GetSettingsAsync();
        var run = new SpeechRun { Environment = settings.Environment, OwnerUserId = "owner", ProfileId = profile.Id,
            ProfileSnapshot = profile, CharacterCount = 8, SubmittedCharacters = 0,
            UsageSource = preview ? SpeechUsageSources.Preview : SpeechUsageSources.Narration };
        Assert.True(await quota.ReserveAsync(run, DateTime.UtcNow.AddMinutes(21), new() { IncludeQuickCreation = shared }));
        if (submitted > 0) await quota.AdjustQuickSubmissionAsync(run, submitted);
        // 模拟进程在下一段发送前退出，丢弃内存进度，不执行 finally。
        run.SubmittedCharacters = 0;
        await db.SpeechQuotaLedgers.UpdateOneAsync(x => x.Id == run.QuotaLedgerId,
            Builders<SpeechQuotaLedger>.Update.Set($"Reservations.{run.Id}.ExpiresAt", DateTime.UtcNow.AddMinutes(-1)));
        var reads = await Task.WhenAll(Enumerable.Range(0, 3).Select(_ =>
            new SpeechQuotaService(db).StatusesAsync(settings, run.OwnerUserId)));
        foreach (var status in reads.Select(x => x[profile.Id]))
            Assert.Equal((shared ? submitted : 0, preview ? 0L : submitted, preview ? submitted : 0L),
                (status.Used, status.QuickCreationCharacters, status.PreviewCharacters));
        await Assert.ThrowsAsync<SpeechException>(() => quota.AdjustQuickSubmissionAsync(run, 1));
        await quota.ReleaseAsync(run, true);
        var ledger = await db.SpeechQuotaLedgers.Find(x => x.Id == run.QuotaLedgerId).SingleAsync();
        Assert.Equal(shared ? submitted : 0, ledger.Characters);
        Assert.Equal(0, ledger.ActiveRuns);
        Assert.Empty(ledger.Reservations);
    }

    [Fact]
    public async Task ExpiredQuickReservationCannotRefundTheFollowingDay()
    {
        var quota = new SpeechQuotaService(db);
        var profile = SpeechCapabilityPolicyTests.Profile();
        profile.MaxConcurrentRuns = 1;
        var old = new SpeechRun { Environment = "test", OwnerUserId = "owner", ProfileId = profile.Id, ProfileSnapshot = profile,
            CharacterCount = 8, UsageSource = SpeechUsageSources.Narration, SubmittedCharacters = 0 };
        Assert.True(await quota.ReserveAsync(old, DateTime.UtcNow.AddMinutes(-1), new() { IncludeQuickCreation = true }));
        var yesterday = DateTime.UtcNow.AddDays(-1).ToString("yyyy-MM-dd");
        await db.SpeechQuotaLedgers.UpdateOneAsync(x => x.Id == old.QuotaLedgerId,
            Builders<SpeechQuotaLedger>.Update.Set(x => x.Day, yesterday).Set($"Reservations.{old.Id}.Day", yesterday));
        var today = new SpeechRun { Environment = old.Environment, OwnerUserId = old.OwnerUserId, ProfileId = profile.Id,
            ProfileSnapshot = profile, CharacterCount = 6 };
        Assert.True(await quota.ReserveAsync(today));
        var ledger = await db.SpeechQuotaLedgers.Find(x => x.Id == old.QuotaLedgerId).SingleAsync();
        Assert.Equal(6, ledger.Characters);
        Assert.Equal(1, ledger.ActiveRuns);
        Assert.False(ledger.Reservations.ContainsKey(old.Id));
    }

    [Fact]
    public async Task MidnightResetPreservesConcurrencyAndDoesNotRefundYesterdayIntoToday()
    {
        var quota = new SpeechQuotaService(db);
        var profile = SpeechCapabilityPolicyTests.Profile();
        profile.DailyCharacterQuota = 10;
        profile.MaxConcurrentRuns = 1;
        var old = new SpeechRun { Environment = "quota-test", OwnerUserId = "owner-a", ProfileId = profile.Id,
            ProfileSnapshot = profile, CharacterCount = 3 };
        Assert.True(await quota.ReserveAsync(old));
        var yesterday = DateTime.UtcNow.AddDays(-1).ToString("yyyy-MM-dd");
        await db.SpeechQuotaLedgers.UpdateOneAsync(x => x.Id == old.QuotaLedgerId,
            Builders<SpeechQuotaLedger>.Update.Set(x => x.Day, yesterday).Set($"Reservations.{old.Id}.Day", yesterday));
        var today = new SpeechRun { Environment = old.Environment, OwnerUserId = old.OwnerUserId, ProfileId = profile.Id,
            ProfileSnapshot = profile, CharacterCount = 3 };
        Assert.False(await quota.ReserveAsync(today));
        var ledger = await db.SpeechQuotaLedgers.Find(x => x.Id == old.QuotaLedgerId).SingleAsync();
        Assert.Equal(0, ledger.Characters);
        Assert.Equal(1, ledger.ActiveRuns);
        await quota.ReleaseAsync(old, true);
        ledger = await db.SpeechQuotaLedgers.Find(x => x.Id == old.QuotaLedgerId).SingleAsync();
        Assert.Equal(0, ledger.Characters);
        Assert.Equal(0, ledger.ActiveRuns);
        Assert.Empty(ledger.Reservations);
        Assert.True(await quota.ReserveAsync(today));
        ledger = await db.SpeechQuotaLedgers.Find(x => x.Id == old.QuotaLedgerId).SingleAsync();
        Assert.Equal(3, ledger.Characters);
        Assert.Equal(1, ledger.ActiveRuns);
    }

    [Theory]
    [InlineData("offering", "VOICE_RESOURCE_CHANGED")]
    [InlineData("model", "VOICE_MODEL_CHANGED")]
    [InlineData("protocol", "PROTOCOL_MISMATCH")]
    public async Task RouteChangesCannotSilentlyReplaceTheSubmittedVoice(string change, string expectedCode)
    {
        await ConfigureAsync();
        var created = await service.CreateAsync("owner-a", null, new() { Text = "声音必须保持提交时的资源" });
        resolution = change switch
        {
            "offering" => Resolution("openai", offering: "other-account-offering"),
            "model" => Resolution("openai", model: "other-model"),
            _ => Resolution("doubao-tts"),
        };
        await service.ProcessNextAsync("worker-a");
        var run = (await service.GetRunAsync("owner-a", created.Run.Id))!;
        Assert.Equal(SpeechRunStatus.Failed, run.Status);
        Assert.Equal(expectedCode, run.ErrorCode);
        Assert.Empty(sent);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task InterruptedWorkerRecoversSavedAudioOrMarksUnknownWithoutRegenerating(bool saved)
    {
        await ConfigureAsync();
        var run = (await service.CreateAsync("owner-a", null, new() { Text = "恢复任务不得再次调用上游" })).Run;
        Assert.True(await new SpeechQuotaService(db).ReserveAsync(run));
        run.UpstreamStartedAt = DateTime.UtcNow.AddMinutes(-8);
        run.Status = saved ? SpeechRunStatus.Saving : SpeechRunStatus.Generating;
        run.LeaseUntil = DateTime.UtcNow.AddMinutes(-1);
        run.WorkerId = "interrupted-worker";
        if (saved)
        {
            var encrypted = protection.CreateProtector("map.mcp-speech.audio.v1", run.Environment, run.OwnerUserId, run.Id)
                .Protect(upstream.BinaryContent!);
            var stored = await storage.SaveAsync(encrypted, "application/octet-stream", default, "mcp-speech", AppDomainPaths.TypeBin);
            run.AssetKey = stored.Key;
            run.Mime = "audio/mpeg";
            run.SizeBytes = upstream.BinaryContent!.Length;
        }
        await db.SpeechRuns.ReplaceOneAsync(x => x.Id == run.Id, run);
        Assert.False(await service.ProcessNextAsync("recovery-worker"));
        var recovered = (await service.GetRunAsync("owner-a", run.Id))!;
        Assert.Equal(saved ? SpeechRunStatus.Completed : SpeechRunStatus.Unknown, recovered.Status);
        if (saved) Assert.Equal(upstream.BinaryContent, (await service.ReadAudioAsync("owner-a", run.Id)).Bytes);
        else Assert.Equal("WORKER_INTERRUPTED", recovered.ErrorCode);
        Assert.Empty(sent);
        var ledger = await db.SpeechQuotaLedgers.Find(FilterDefinition<SpeechQuotaLedger>.Empty).SingleAsync();
        Assert.Equal(run.CharacterCount, ledger.Characters);
        Assert.Equal(0, ledger.ActiveRuns);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TerminalRunResumesQuotaSettlementAfterCrash(bool refund)
    {
        await ConfigureAsync();
        var run = (await service.CreateAsync("owner-a", null, new() { Text = "终态与额度释放之间的中断" })).Run;
        Assert.True(await new SpeechQuotaService(db).ReserveAsync(run));
        run.Status = refund ? SpeechRunStatus.Failed : SpeechRunStatus.Unknown;
        run.QuotaRefundRequested = refund;
        if (!refund) run.UpstreamStartedAt = DateTime.UtcNow.AddMinutes(-1);
        await db.SpeechRuns.ReplaceOneAsync(x => x.Id == run.Id, run);
        Assert.False(await service.ProcessNextAsync("recovery-worker"));
        var settled = (await service.GetRunAsync("owner-a", run.Id))!;
        Assert.True(settled.QuotaReleased);
        var ledger = await db.SpeechQuotaLedgers.Find(FilterDefinition<SpeechQuotaLedger>.Empty).SingleAsync();
        Assert.Equal(refund ? 0 : run.CharacterCount, ledger.Characters);
        Assert.Equal(0, ledger.ActiveRuns);
        Assert.Empty(ledger.Reservations);
        Assert.False(await service.ProcessNextAsync("another-worker"));
        ledger = await db.SpeechQuotaLedgers.Find(FilterDefinition<SpeechQuotaLedger>.Empty).SingleAsync();
        Assert.Equal(refund ? 0 : run.CharacterCount, ledger.Characters);
        Assert.Equal(0, ledger.ActiveRuns);
        Assert.Empty(sent);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task WorkerOnlyTakesOtherDeploymentQueuedJobsThatPredateStartup(bool predatesStartup)
    {
        await ConfigureAsync();
        var run = (await service.CreateAsync("owner-a", null, new() { Text = "同环境部署升级时接管旧的排队任务" })).Run;
        await db.SpeechRuns.UpdateOneAsync(x => x.Id == run.Id,
            Builders<SpeechRun>.Update.Set(x => x.DeploymentSlug, "other-deployment-revision")
                .Set(x => x.CreatedAt, predatesStartup ? DateTime.UtcNow.AddHours(-1) : DateTime.UtcNow));
        Assert.Equal(predatesStartup, await service.ProcessNextAsync("new-worker"));
        var result = (await service.GetRunAsync("owner-a", run.Id))!;
        Assert.Equal(predatesStartup ? SpeechRunStatus.Completed : SpeechRunStatus.Queued, result.Status);
        Assert.Equal(predatesStartup ? 1 : 0, sent.Count);
    }

    private sealed class TestHost : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "SpeechTests";
        public string ApplicationName { get; set; } = "SpeechTests";
        public string ContentRootPath { get; set; } = Path.GetTempPath();
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class MemoryStorage : IAssetStorage
    {
        public ConcurrentDictionary<string, byte[]> Objects { get; } = new();
        public string? TryBuildContentAddressedKey(byte[] bytes, string mime, string? domain = null, string? type = null,
            string? fileName = null, string? extensionHint = null) => $"{AppDomainPaths.NormDomain(domain)}/{AppDomainPaths.NormType(type)}/{Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant()}{extensionHint}";
        public Task<StoredAsset> SaveAsync(byte[] bytes, string mime, CancellationToken ct, string? domain = null,
            string? type = null, string? fileName = null, string? extensionHint = null)
        {
            var key = TryBuildContentAddressedKey(bytes, mime, domain, type, fileName, extensionHint)!;
            Objects[key] = bytes.ToArray();
            return Task.FromResult(new StoredAsset(Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant(), "https://unused.invalid/", bytes.Length, mime, key));
        }
        public Task<byte[]?> TryDownloadBytesAsync(string key, CancellationToken ct)
            => Task.FromResult(Objects.TryGetValue(key, out var bytes) ? bytes.ToArray() : null);
        public Task<bool> ExistsAsync(string key, CancellationToken ct) => Task.FromResult(Objects.ContainsKey(key));
        public Task<(byte[] bytes, string mime)?> TryReadByShaAsync(string sha256, CancellationToken ct, string? domain = null, string? type = null)
            => Task.FromResult<(byte[], string)?>(null);
        public Task DeleteByShaAsync(string sha256, CancellationToken ct, string? domain = null, string? type = null) => Task.CompletedTask;
        public string? TryBuildUrlBySha(string sha256, string mime, string? domain = null, string? type = null) => null;
        public Task UploadToKeyAsync(string key, byte[] bytes, string? contentType, CancellationToken ct, string? cacheControl = null)
        { Objects[key] = bytes.ToArray(); return Task.CompletedTask; }
        public string BuildUrlForKey(string key) => $"https://unused.invalid/{key}";
        public Task DeleteByKeyAsync(string key, CancellationToken ct) { Objects.TryRemove(key, out _); return Task.CompletedTask; }
        public string BuildSiteKey(string siteId, string filePath) => $"{siteId}/{filePath}";
    }
}
