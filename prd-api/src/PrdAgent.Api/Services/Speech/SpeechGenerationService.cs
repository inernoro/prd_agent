using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.DataProtection;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Services.Speech;

public sealed class SpeechGenerationService(
    MongoDbContext db,
    PrdAgent.Core.LlmGateway.ILlmGateway gateway,
    ILLMRequestContextAccessor contextAccessor,
    IDataProtectionProvider protection,
    IAssetStorage storage,
    SpeechQuotaService quota,
    IHostEnvironment host,
    ILogger<SpeechGenerationService> logger,
    ITaskExecutionCoordinator? taskExecutions = null,
    LlmGatewayDataContext? gatewayData = null,
    IConfiguration? configuration = null,
    TimeProvider? timeProvider = null)
{
    public const string AppKey = "mcp-speech";
    private readonly TimeProvider clock = timeProvider ?? TimeProvider.System;
    private static readonly DateTime ProcessStartedAt = DateTime.UtcNow;
    // 能力配置跟随稳定环境；任务认领另按含revision的部署作用域隔离。
    public string EnvironmentId => DeploymentScope.CurrentDurable ?? host.EnvironmentName;
    private string SettingsId => SpeechCapabilityPolicy.Hash($"speech-settings:{EnvironmentId}");

    public async Task<SpeechSettings> GetSettingsAsync()
    {
        var settings = await db.SpeechSettings.Find(x => x.Id == SettingsId).FirstOrDefaultAsync()
            ?? new SpeechSettings { Id = SettingsId, Environment = EnvironmentId };
        foreach (var profile in settings.Profiles)
            profile.DailyCharacterQuota = Math.Max(SpeechQuotaPolicy.Minimum, profile.DailyCharacterQuota);
        return settings;
    }

    internal Task<Dictionary<string, SpeechQuotaStatus>> GetQuotasAsync(SpeechSettings settings, string owner)
        => quota.StatusesAsync(settings, owner);

    internal async Task<object> GetQuickUsageAsync()
    {
        var day = DateTime.UtcNow.ToString("yyyy-MM-dd");
        return await db.SpeechQuotaLedgers.Aggregate()
            .Match(l => l.Environment == EnvironmentId && l.Day == day && (l.QuickCreationCharacters > 0 || l.PreviewCharacters > 0))
            .Group(l => l.ProfileId, g => new { profileId = g.Key, users = g.Count(),
                narration = g.Sum(l => l.QuickCreationCharacters), preview = g.Sum(l => l.PreviewCharacters) })
            .ToListAsync();
    }

    public async Task<List<AvailableModelPool>> GetModelPoolsAsync()
        => await gateway.GetAvailablePoolsAsync(AppCallerRegistry.McpSpeech.Synthesize, ModelTypes.Tts, CancellationToken.None);

    // 仅查看本环境授权给语音合成的线路。不按模型名字猜协议，也不触发试听或保存。
    internal async Task<SpeechProfile?> GetDoubaoStarterAsync(IEnumerable<AvailableModelPool> pools, CancellationToken ct)
        => (await GetDoubaoStartersAsync(pools, ct)).FirstOrDefault();

    private static string? Resource(GatewayModelResolution route)
        => route.SpeechRouteContract ?? DoubaoSpeech.RouteContract(route.ExchangeTransformerType,
            route.ExchangeTransformerConfig, route.ExchangeAuthScheme, route.ApiUrl);

    // 旧能力绑定仍用原值核验线路。对外型号与网关日志一致，不能改写配置或任务快照。
    internal static string? ProviderModel(SpeechProfile? profile, string? model) =>
        profile?.Protocol == "doubao-tts" && model == "doubao-tts-1.0" ? "seed-tts-1.0" : model;

    internal async Task<List<SpeechProfile>> GetDoubaoStartersAsync(IEnumerable<AvailableModelPool> pools, CancellationToken ct)
    {
        var starters = new List<SpeechProfile>();
        Exception? unavailable = null;
        foreach (var pool in pools.OrderByDescending(p => p.IsDedicated).ThenByDescending(p => p.IsDefaultForType || p.IsDefault)
            .Where(p => !string.IsNullOrWhiteSpace(p.Code)).DistinctBy(p => p.Code))
        {
            ct.ThrowIfCancellationRequested();
            GatewayModelResolution metadata;
            try
            {
                metadata = await gateway.ResolveModelMetadataAsync(AppCallerRegistry.McpSpeech.Synthesize,
                    ModelTypes.Tts, pool.Code, ct: ct);
            }
            catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or TimeoutException)
            {
                ct.ThrowIfCancellationRequested();
                unavailable ??= ex;
                continue;
            }
            ct.ThrowIfCancellationRequested();
            var starter = SpeechVoiceCatalog.StarterForResource(pool.Code, Resource(metadata));
            try { ValidateResolution(starter, metadata); }
            catch (SpeechException) { continue; }
            starter.Model = metadata.ActualModel;
            starter.OfferingId = metadata.OfferingId;
            starters.Add(starter);
        }
        // 仅在没有可用线路时提示重试，避免把暂时不可达误报为未授权。
        if (starters.Count == 0 && unavailable != null) throw unavailable;
        return starters;
    }

    internal async Task<IEnumerable<SpeechVoiceCatalog.Entry>> GetQuickCreationProfilesAsync(SpeechSettings? settings = null, string? profileId = null)
    {
        settings ??= await GetSettingsAsync();
        var available = new List<SpeechVoiceCatalog.Entry>();
        foreach (var entry in SpeechVoiceCatalog.Read(settings.Profiles, quickCreationOnly: true))
        {
            if (profileId != null && entry.Profile.Id != profileId) continue;
            try
            {
                var route = await gateway.ResolveModelMetadataAsync(AppCallerRegistry.McpSpeech.Synthesize,
                    ModelTypes.Tts, entry.Profile.ModelPoolId, ct: CancellationToken.None);
                ValidateResolution(entry.Profile, route);
                available.Add(entry);
            }
            catch (Exception ex) when (ex is SpeechException or HttpRequestException or TimeoutException or TaskCanceledException)
            {
                logger.LogWarning("配音线路未通过校验 {ProfileId} {Reason}", entry.Profile.Id, ex.GetType().Name);
                // 首项是已配置的推荐音色，或用户明确选择的音色。不能把下一项悄悄提升为默认。
                if (available.Count == 0)
                {
                    if (ex is SpeechException) throw;
                    throw new SpeechException("VOICE_UNAVAILABLE", "暂时无法确认配音线路，请稍后重试。", 503);
                }
            }
        }
        return available;
    }

    private static void RequireOwner(string owner)
    {
        if (string.IsNullOrWhiteSpace(owner))
            throw new SpeechException("SPEECH_USER_REQUIRED", "无法确认语音任务的使用者，已停止生成。请重新登录或连接 MAP。", 401);
    }

    private static GatewayRequestContext SpeechContext(SpeechRun run, string requestId, string businessId, int chars, string hash)
        => new()
        {
            RequestId = requestId, RunId = businessId, UserId = run.OwnerUserId,
            SourceSystem = "map", AppCallerTitle = SpeechUsageSources.Title(run),
            DocumentChars = chars, DocumentHash = hash,
        };

    internal async Task<(List<List<byte[]>> Clips, string Format, List<string> LogIds)> SynthesizeNarrationAsync(
        string owner, string businessId, QuickCreationNarrationChoice choice, IReadOnlyList<string> lines, CancellationToken ct,
        bool previewOnly = false)
    {
        RequireOwner(owner);
        var settings = await GetSettingsAsync();
        var profile = SpeechVoiceCatalog.Read(settings.Profiles, quickCreationOnly: true).FirstOrDefault(e => e.Profile.Id == choice.ProfileId)?.Profile
            ?? throw new SpeechException("VOICE_UNAVAILABLE", "当前环境的豆包配音暂不可用。", 503);
        var options = SpeechVoiceCatalog.NarrationOptions(profile, choice.ProfileRevision, choice.VoiceId, choice.Speed, choice.StyleId);
        if (lines.Count == 0 || lines.Any(string.IsNullOrWhiteSpace))
            throw new SpeechException("NARRATION_TEXT_UNAVAILABLE", "没有读到可配音的字幕，请检查稿件与字幕后再试。", 409);
        var prepared = lines.Select(line => SplitNarrationLine(line, profile.MaxTextChars, previewOnly)).ToArray();
        var remainingCalls = GatewayTaskPermitRecord.MaximumCalls;
        if (gatewayData != null && TaskExecutionContext.Current is { } execution)
        {
            var budget = await gatewayData.Database.GetCollection<GatewayTaskPermitRecord>(GatewayTaskPermitRecord.CollectionName)
                .Find(permit => permit.Id == execution.PermitId)
                .Project(permit => new { permit.MaxCalls, permit.CallCount }).FirstOrDefaultAsync(ct);
            if (budget != null) remainingCalls = budget.MaxCalls - budget.CallCount;
        }
        if (prepared.Sum(line => line.Length) > remainingCalls)
            throw new SpeechException("NARRATION_CALL_BUDGET", "这次任务的配音处理次数已达上限。请分段制作，或稍后单独换配音。", 409);
        var resolution = await gateway.ResolveModelMetadataAsync(AppCallerRegistry.McpSpeech.Synthesize, ModelTypes.Tts, profile.ModelPoolId, ct: ct);
        if (!resolution.Success)
            throw NarrationFailure(GatewayRawResponse.Fail(resolution.FailureCode ?? "MODEL_UNAVAILABLE", "",
                GatewayRouteFailure.HttpStatusCode(resolution.FailureCode)));
        ValidateResolution(profile, resolution);
        var quotaRun = new SpeechRun { OwnerUserId = owner, Environment = EnvironmentId, ProfileId = profile.Id,
            UsageSource = previewOnly ? SpeechUsageSources.Preview : SpeechUsageSources.Narration,
            CharacterCount = prepared.SelectMany(line => line).Sum(SpeechCapabilityPolicy.CountCharacters), SubmittedCharacters = 0,
            ProfileSnapshot = profile, Instructions = options.Instructions, Emotion = options.Emotion,
            VoiceId = options.VoiceId!, Speed = options.Speed!.Value, Format = options.Format! };
        var originalToken = ct;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        // 教程可能跨越整点。试听不在交互请求里长时间等待。
        var maxMinutes = previewOnly ? 20 : 85;
        deadline.CancelAfter(TimeSpan.FromMinutes(maxMinutes));
        ct = deadline.Token;
        var queue = previewOnly ? null : await SpeechQueue.ForAsync(gatewayData, configuration,
            TaskExecutionContext.Current?.PermitId, owner, ct);
        var reserved = false;

        async Task<GatewayRawResponse> SendPartAsync(bool continuation)
        {
            var attempt = 0;
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                while (queue != null && await queue.NextAsync(ct) is { } pending)
                    await Task.Delay(SpeechQueue.Pause(pending), ct);

                // 第一段有机会发送才占并发和字数。等待期间额度和音色可能发生变化。
                if (!reserved)
                {
                    if (!previewOnly) settings = await GetSettingsAsync();
                    var current = settings.Profiles.FirstOrDefault(p => p.Id == profile.Id && p.Enabled);
                    if (current?.Revision != profile.Revision)
                        throw new SpeechException("PROFILE_CHANGED", "排队期间声音配置已更改，请重新选择音色。", 409);
                    quotaRun.ProfileSnapshot.DailyCharacterQuota = current.DailyCharacterQuota;
                    var rule = settings.QuotaRules.FirstOrDefault(r => r.ProfileId == profile.Id);
                    reserved = await quota.ReserveAsync(quotaRun, DateTime.UtcNow.AddMinutes(maxMinutes + 1), rule);
                    if (!reserved)
                    {
                        if (rule?.IncludeQuickCreation == true)
                            await CheckRemainingAsync(settings, owner, profile.Id, quotaRun.CharacterCount);
                        if (previewOnly)
                            throw new SpeechException("NARRATION_CONCURRENCY_LIMIT", "正在处理的语音任务已达到并发上限，请等当前语音任务结束后再试。", 429);
                        await Task.Delay(TimeSpan.FromSeconds(2), ct);
                        continue;
                    }
                }
                var result = await SendNarrationLineAsync(quotaRun, businessId, resolution, continuation, ct);
                if (previewOnly || SpeechQueue.RetryAt(result, DateTime.UtcNow, attempt++) is not { } reset)
                    return result;
                if (!continuation && quotaRun.SubmittedCharacters == 0)
                {
                    await quota.ReleaseAsync(quotaRun, refund: true);
                    reserved = false;
                }
                await WaitForWindowAsync(reset, result.PersonalRateWindow ? queue : null, ct);
            }
        }

        try
        {
            var clips = new List<List<byte[]>>(prepared.Length);
            var logIds = new List<string>();
            foreach (var line in prepared)
            {
                var lineClips = new List<byte[]>(line.Length);
                foreach (var part in line)
                {
                    quotaRun.Text = part;
                    // 网关分钟限流发生在发送前，成片只等待被拒的这一段。
                    var result = await SendPartAsync(clips.Count > 0 || lineClips.Count > 0);
                    if (!result.Success || result.BinaryContent is not { Length: > 0 and <= SpeechCapabilityPolicy.MaxAudioBytes } audio)
                    {
                        var failure = NarrationFailure(result);
                        logger.LogWarning("快速创作配音失败 run={RunId} gatewayLogId={GatewayLogId} sourceCode={SourceCode} code={Code}",
                            businessId, result.LogId, result.ErrorCode, failure.Code);
                        throw failure;
                    }
                    lineClips.Add(audio);
                    if (result.LogId is { Length: > 0 } logId) logIds.Add(logId);
                }
                clips.Add(lineClips);
            }
            return (clips, quotaRun.Format, logIds);
        }
        catch (OperationCanceledException) when (deadline.IsCancellationRequested && !originalToken.IsCancellationRequested)
        {
            throw new SpeechException("NARRATION_TIMEOUT", "平台等待配音超时，请稍后再试。", 504);
        }
        finally { if (reserved) await quota.ReleaseAsync(quotaRun, refund: false); }
    }

    internal static string[] SplitNarrationLine(string text, int segmentSize, bool previewOnly)
    {
        // 各段仍属于原字幕条目，汇总音频后按整条字幕重新对齐。
        var segments = SpeechCapabilityPolicy.SplitText(text.Trim(), segmentSize)
            .Where(part => !string.IsNullOrWhiteSpace(part));
        return (previewOnly ? segments.Take(1) : segments).ToArray();
    }

    internal static SpeechException NarrationFailure(GatewayRawResponse result)
    {
        if (GatewayBillingFailure.FromCode(result.ErrorCode) is { } billing)
            return new SpeechException(billing.Code, $"上游配音服务{billing.Reason}。{billing.RecoveryAction}处理完成后再试。",
                result.StatusCode is 402 or 403 or 429 ? result.StatusCode : 503);

        return result.ErrorCode switch
        {
            "PROVIDER_RATE_LIMIT_EXHAUSTED" or "PROVIDER_CONCURRENCY_EXHAUSTED" =>
                new("NARRATION_GATEWAY_BUSY", "平台到配音服务的线路暂时忙，请稍后重试。", 429),
            GatewayRouteFailure.ProviderQuotaExceeded =>
                new("NARRATION_UPSTREAM_LIMIT", "上游配音服务已达到使用上限，请稍后再试。持续出现时请联系管理员。", 429),
            GatewayRouteFailure.ProviderUnavailable =>
                new("NARRATION_UPSTREAM_UNAVAILABLE", "上游配音服务暂时不可用，请稍后再试。", 503),
            "TASK_ADMISSION_UNAVAILABLE" =>
                new("NARRATION_ADMISSION_UNAVAILABLE", "平台暂时无法核验配音任务，请稍后重试。", 503),
            var code when code?.StartsWith("TASK_", StringComparison.Ordinal) == true =>
                new("NARRATION_TASK_NOT_ADMITTED", "平台未能确认本次配音的执行许可，请查看任务状态后再重试。", 409),
            GatewayRouteFailure.GatewayConfigUnavailable =>
                new("NARRATION_CONFIG_UNAVAILABLE", "平台暂时无法读取配音线路设置，请稍后再试。", 503),
            GatewayRouteFailure.ModelPoolAllUnavailable =>
                new("NARRATION_ROUTE_UNAVAILABLE", "当前没有可用配音线路，请稍后再试。持续出现时请联系管理员。", 503),
            "MODEL_UNAVAILABLE" or "MODEL_NOT_FOUND" =>
                new("NARRATION_CONFIG_UNAVAILABLE", "当前音色的配音线路还没配置好，请联系管理员处理。", 503),
            var code when GatewayRouteFailure.IsConfigurationFault(code) =>
                new("NARRATION_CONFIG_UNAVAILABLE", "当前音色的配音线路还没配置好，请联系管理员处理。", 503),
            "LLM_ERROR" when result.StatusCode == 429 && result.Content != null =>
                new("NARRATION_UPSTREAM_LIMIT", "上游配音服务限制了请求频率，请稍后再试。", 429),
            "LLM_ERROR" or "UPSTREAM_OUTCOME_UNKNOWN" when result.StatusCode >= 500 && result.Content != null =>
                new("NARRATION_UPSTREAM_UNAVAILABLE", "上游配音服务返回故障，请稍后再试。", 503),
            "UPSTREAM_OUTCOME_UNKNOWN" =>
                new("NARRATION_UPSTREAM_UNCONFIRMED", "暂未确认上游配音结果，请稍后查看。持续出现时请联系管理员。", 503),
            _ when result.Success =>
                new("NARRATION_AUDIO_INVALID", "配音服务没有返回可播放的音频，请稍后重试。", 502),
            _ => new("NARRATION_SYNTHESIS_FAILED", "配音未完成，暂未确认原因。请联系管理员排查本次任务。", 502),
        };
    }

    private async Task<GatewayRawResponse> SendNarrationLineAsync(SpeechRun run, string businessId,
        GatewayModelResolution resolution, bool continuation, CancellationToken ct)
    {
        var chars = SpeechCapabilityPolicy.CountCharacters(run.Text);
        var hash = SpeechCapabilityPolicy.Hash(run.Text);
        var body = SpeechCapabilityPolicy.BuildRequestBody(run, continuation: continuation);
        var requestId = Guid.NewGuid().ToString("N");
        GatewayRawResponse result;
        await quota.AdjustQuickSubmissionAsync(run, chars);
        using (contextAccessor.BeginScope(new LlmRequestContext(requestId, null, null, run.OwnerUserId, null,
            chars, hash, null, RequestType: ModelTypes.Tts, AppCallerCode: AppCallerRegistry.McpSpeech.Synthesize, RunId: businessId)))
        {
            result = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
            {
                AppCallerCode = AppCallerRegistry.McpSpeech.Synthesize, ModelType = ModelTypes.Tts,
                ExpectedModel = run.ProfileSnapshot.ModelPoolId, RequiredLogicalModelPublicId = run.ProfileSnapshot.ModelPoolId,
                RequiredOfferingId = resolution.OfferingId, RequestBody = body, TimeoutSeconds = 60,
                Context = SpeechContext(run, requestId, businessId, chars, hash),
            }, resolution, ct);
        }
        if (WasNotSent(result)) await quota.AdjustQuickSubmissionAsync(run, -chars);
        return result;
    }

    private static async Task WaitForWindowAsync(DateTime until, SpeechQueue? queue, CancellationToken ct,
        Func<DateTime, Task>? onWaiting = null)
    {
        while (until > DateTime.UtcNow)
        {
            if (onWaiting != null) await onWaiting(until);
            await Task.Delay(SpeechQueue.Pause(until), ct);
            if (queue != null && await queue.NextAsync(ct) == null) return;
        }
    }

    internal static bool WasNotSent(GatewayRawResponse response) => !response.Success
        && (response.RejectedUntilUtc != null || response.ErrorCode is
        "PROVIDER_RATE_LIMIT_EXHAUSTED" or "PROVIDER_CONCURRENCY_EXHAUSTED"
        or "TASK_EXECUTION_LEASE_INVALID" or "TASK_ADMISSION_UNAVAILABLE" or "TASK_PERMIT_INVALID"
        or "TASK_CALL_BUDGET_EXHAUSTED" or "TASK_EXECUTION_NOT_ADMITTED"
        or "SPEECH_USER_REQUIRED" or "OFFERING_RESOLUTION_MISMATCH" or "LOGICAL_MODEL_RESOLUTION_MISMATCH");

    private async Task CheckRemainingAsync(SpeechSettings settings, string owner, string profileId, int requested)
    {
        var status = (await GetQuotasAsync(settings, owner))[profileId];
        if (requested > status.Remaining)
            throw new SpeechException("SPEECH_QUOTA_EXCEEDED",
                $"本次需要 {requested} 字，今日还剩 {status.Remaining} 字。每日 UTC 00:00 恢复，可联系管理员扩容。", 429);
    }

    public async Task<SpeechSettings> SaveSettingsAsync(long revision, List<SpeechProfile> profiles,
        List<SpeechQuotaRule>? quotaRules = null, string? operatorId = null)
    {
        if (profiles == null || profiles.Any(x => x == null) || profiles.Count > 30 || profiles.Select(x => x.Id).Distinct(StringComparer.Ordinal).Count() != profiles.Count
            || profiles.Count(x => x.Enabled && x.IsDefault) > 1)
            throw new SpeechException("SETTINGS_INVALID", "最多配置30项语音能力，标识不能重复，最多设置一个默认能力。");
        var settings = await GetSettingsAsync();
        if (settings.Revision != revision) throw new SpeechException("SETTINGS_CHANGED", "配置已被更新，请刷新后再保存。", 409);
        var pools = await GetModelPoolsAsync();
        foreach (var p in profiles)
        {
            SpeechCapabilityPolicy.ValidateProfile(p);
            if (p.Enabled && !pools.Any(x => x.Code == p.ModelPoolId))
                throw new SpeechException("MODEL_UNAVAILABLE", $"能力“{p.Name}”绑定的模型不在当前网关可用目录中，请检查网关授权。");
            if (p.Enabled)
            {
                var metadata = await gateway.ResolveModelMetadataAsync(AppCallerRegistry.McpSpeech.Synthesize, ModelTypes.Tts, p.ModelPoolId, ct: CancellationToken.None);
                // 首次启用必须仍是管理员看到的同一条线路，已有配置可由管理员显式重新绑定。
                ValidateResolution(p, metadata, allowRebind: settings.Profiles.Any(existing => existing.Id == p.Id));
                p.Model = metadata.ActualModel;
                p.OfferingId = metadata.OfferingId;
            }
            var previous = settings.Profiles.FirstOrDefault(x => x.Id == p.Id);
            p.Revision = NextProfileRevision(previous, p, settings.Revision + 1);
        }
        return await CommitSettingsAsync(settings, profiles, quotaRules, operatorId);
    }

    // 默认标记和每日额度仅影响后续选择与用量，不应让已有声音预设和排队任务失效。
    internal static long NextProfileRevision(SpeechProfile? previous, SpeechProfile current, long nextRevision)
    {
        if (previous == null) return nextRevision;
        static JsonObject VoiceConfig(SpeechProfile profile)
        {
            var config = JsonSerializer.SerializeToNode(profile)!.AsObject();
            config.Remove(nameof(SpeechProfile.Revision));
            config.Remove(nameof(SpeechProfile.DailyCharacterQuota));
            config.Remove(nameof(SpeechProfile.IsDefault));
            return config;
        }
        return JsonNode.DeepEquals(VoiceConfig(previous), VoiceConfig(current)) ? previous.Revision : nextRevision;
    }

    // 快捷操作只改指定能力的当日规则，不重新解析或切换已绑定的上游。
    internal async Task<SpeechSettings> SetTodayBoostAsync(long revision, string profileId, bool enabled, string actor)
    {
        RequireOwner(actor);
        var settings = await GetSettingsAsync();
        if (settings.Revision != revision)
            throw new SpeechException("SETTINGS_CHANGED", "配置已更新，请刷新后重试。", 409);
        if (!settings.Profiles.Any(p => p.Enabled && p.Id == profileId))
            throw new SpeechException("PROFILE_NOT_FOUND", "请先启用该语音能力。", 409);
        var rule = settings.QuotaRules.FirstOrDefault(r => r.ProfileId == profileId);
        if (rule?.Expansion is { } active && (active.ExpiresAt == null || active.ExpiresAt > DateTime.UtcNow)
            && active is not { Scope: "all", Multiplier: 2, Duration: "today" })
            throw new SpeechException("QUOTA_RULE_ACTIVE", "当前已有其他扩容设置，请在环境配置中调整。", 409);
        var rules = settings.QuotaRules.Where(r => r.ProfileId != profileId).ToList();
        rules.Add(new SpeechQuotaRule
        {
            ProfileId = profileId, IncludeQuickCreation = rule?.IncludeQuickCreation == true,
            Expansion = enabled ? new() { Scope = "all", Multiplier = 2, Duration = "today", Renew = true } : null,
        });
        return await CommitSettingsAsync(settings, settings.Profiles, rules, actor);
    }

    private async Task<SpeechSettings> CommitSettingsAsync(SpeechSettings settings, List<SpeechProfile> profiles,
        List<SpeechQuotaRule>? quotaRules, string? operatorId)
    {
        var revision = settings.Revision;
        var next = new SpeechSettings { Id = SettingsId, Environment = EnvironmentId, Revision = revision + 1, Profiles = profiles, UpdatedAt = DateTime.UtcNow };
        await ApplyQuotaSettingsAsync(settings, next, quotaRules, operatorId);
        if (revision == 0)
        {
            try { await db.SpeechSettings.InsertOneAsync(next, cancellationToken: CancellationToken.None); }
            catch (MongoWriteException ex) when (ex.WriteError.Category == ServerErrorCategory.DuplicateKey)
            { throw new SpeechException("SETTINGS_CHANGED", "配置已被更新，请刷新后再保存。", 409); }
        }
        else
        {
            var result = await db.SpeechSettings.ReplaceOneAsync(x => x.Id == SettingsId && x.Revision == revision, next, cancellationToken: CancellationToken.None);
            if (result.ModifiedCount != 1) throw new SpeechException("SETTINGS_CHANGED", "配置已被更新，请刷新后再保存。", 409);
        }
        return next;
    }

    private async Task ApplyQuotaSettingsAsync(SpeechSettings current, SpeechSettings next, List<SpeechQuotaRule>? rules, string? actor)
    {
        // 旧客户端不提交规则时保留已有扩容。显式提交空数组表示关闭。
        var ids = next.Profiles.Select(p => p.Id).ToHashSet(StringComparer.Ordinal);
        if (rules != null) RequireOwner(actor ?? "");
        rules ??= current.QuotaRules.Where(r => ids.Contains(r.ProfileId)).ToList();
        if (rules.Any(r => r == null || !ids.Contains(r.ProfileId)) || rules.DistinctBy(r => r.ProfileId).Count() != rules.Count)
            throw new SpeechException("QUOTA_PROFILE_INVALID", "额度配置必须绑定到唯一的语音能力。");
        var users = new HashSet<string>(StringComparer.Ordinal);
        foreach (var rule in rules)
        {
            var previous = current.QuotaRules.FirstOrDefault(r => r.ProfileId == rule.ProfileId);
            SpeechQuotaPolicy.Normalize(rule, next.Profiles.Single(p => p.Id == rule.ProfileId), previous, next.UpdatedAt);
            // 历史名单中的停用账号不应阻止管理员调整其他能力。新授权及续期仍须核验。
            if (rule.Expansion is { Scope: "users" } expansion &&
                JsonSerializer.Serialize(expansion) != JsonSerializer.Serialize(previous?.Expansion))
                users.UnionWith(expansion.UserIds);
            if (rule.IncludeQuickCreation || rule.Expansion != null) next.QuotaRules.Add(rule);
        }
        if (users.Count > 0 && await db.Users.CountDocumentsAsync(x => users.Contains(x.UserId) && x.Status == UserStatus.Active) != users.Count)
            throw new SpeechException("QUOTA_USER_INVALID", "扩容名单包含不存在或已停用的用户，请重新选择。");
        var history = current.QuotaHistory.ToList();
        foreach (var id in ids.Union(current.Profiles.Select(p => p.Id)))
        {
            var before = current.Profiles.FirstOrDefault(p => p.Id == id);
            var after = next.Profiles.FirstOrDefault(p => p.Id == id);
            var prior = current.QuotaRules.FirstOrDefault(r => r.ProfileId == id);
            var updated = next.QuotaRules.FirstOrDefault(r => r.ProfileId == id);
            if (before?.DailyCharacterQuota == after?.DailyCharacterQuota && JsonSerializer.Serialize(prior) == JsonSerializer.Serialize(updated)) continue;
            if (!string.IsNullOrWhiteSpace(actor))
                history.Add(new(actor, next.UpdatedAt, id, (after ?? before!).Name, before?.DailyCharacterQuota, after?.DailyCharacterQuota, prior, updated));
        }
        next.QuotaHistory = history.TakeLast(100).ToList();
    }

    public async Task<object> GetCapabilitiesAsync(string owner, string? voice = null, bool quickCreationOnly = false)
    {
        var settings = await GetSettingsAsync();
        var quotas = await GetQuotasAsync(settings, owner);
        List<AvailableModelPool> pools;
        try { pools = await GetModelPoolsAsync(); }
        catch (Exception ex) { logger.LogWarning(ex, "Speech capability directory unavailable"); pools = new(); }
        var profiles = new List<object>();
        foreach (var entry in SpeechVoiceCatalog.Read(settings.Profiles, quickCreationOnly, voice))
        {
            var p = entry.Profile;
            var exists = pools.Any(x => x.Code == p.ModelPoolId);
            var reason = exists ? null : "当前环境的网关模型目录不可用或未开放此模型，请联系管理员检查配置。";
            if (exists)
            {
                try
                {
                    var metadata = await gateway.ResolveModelMetadataAsync(AppCallerRegistry.McpSpeech.Synthesize, ModelTypes.Tts, p.ModelPoolId, ct: CancellationToken.None);
                    ValidateResolution(p, metadata);
                }
                catch (Exception ex) when (ex is SpeechException or HttpRequestException or TimeoutException or TaskCanceledException)
                { reason = "网关路由当前无法满足该语音能力，请检查模型和协议配置。"; }
            }
            profiles.Add(new { p.Id, p.Name, p.Protocol, Model = ProviderModel(p, p.Model), p.ModelPoolId, p.Revision, p.IsDefault, available = reason == null,
                unavailableReason = reason, p.MaxTextChars, entry.QuickCreation, entry.Voices, p.Formats, p.SupportsInstructions, p.SupportsEmotion,
                p.Emotions, p.MinSpeed, p.MaxSpeed, p.DefaultVoiceId, p.DefaultFormat, dailyCharacterQuota = quotas[p.Id].Daily,
                quota = quotas[p.Id], maxRequestChars = SpeechCapabilityPolicy.MaxRequestChars(p), p.MaxConcurrentRuns });
        }
        return new { environment = EnvironmentId, revision = settings.Revision, profiles };
    }

    public async Task<List<SpeechPreset>> GetPresetsAsync(string owner)
        => await db.SpeechPresets.Find(x => x.OwnerUserId == owner && x.Environment == EnvironmentId)
            .SortByDescending(x => x.UpdatedAt).Limit(100).ToListAsync();

    public async Task<SpeechPreset> SavePresetAsync(string owner, SpeechPresetRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Name) || request.Name.Length > 100)
            throw new SpeechException("PRESET_INVALID", "声音预设名称不能为空，最长100字。");
        var profile = SelectProfile(await GetSettingsAsync(), request.ProfileId);
        var options = SpeechCapabilityPolicy.ResolveOptions(profile, request);
        var preset = new SpeechPreset { OwnerUserId = owner, Environment = EnvironmentId, Name = request.Name.Trim(),
            ProfileId = profile.Id, ProfileRevision = profile.Revision, VoiceId = options.VoiceId, Format = options.Format,
            Speed = options.Speed, Instructions = options.Instructions, Emotion = options.Emotion };
        if (request.Id == null)
        {
            var count = await db.SpeechPresets.CountDocumentsAsync(x => x.OwnerUserId == owner && x.Environment == EnvironmentId);
            if (count >= 100) throw new SpeechException("PRESET_LIMIT", "最多保存100个声音预设。");
            await db.SpeechPresets.InsertOneAsync(preset, cancellationToken: CancellationToken.None);
        }
        else
        {
            if (request.Revision is not > 0) throw new SpeechException("PRESET_CHANGED", "更新声音预设需携带当前版本。", 409);
            preset.Id = request.Id;
            preset.Revision = request.Revision.Value + 1;
            var result = await db.SpeechPresets.ReplaceOneAsync(x => x.Id == preset.Id && x.OwnerUserId == owner
                && x.Environment == EnvironmentId && x.Revision == request.Revision, preset, cancellationToken: CancellationToken.None);
            if (result.ModifiedCount != 1) throw new SpeechException("PRESET_CHANGED", "预设已更新或不存在，请刷新后再保存。", 409);
        }
        return preset;
    }

    public async Task<(SpeechRun Run, bool Deduplicated)> CreateAsync(string owner, string? keyId, SpeechCreateRequest request,
        bool viaMcp = false)
    {
        RequireOwner(owner);
        if ((viaMcp || keyId != null) && string.IsNullOrWhiteSpace(keyId))
            throw new SpeechException("UNAUTHORIZED", "无法确认接入凭据，请重新连接 MAP。", 401);
        if (string.IsNullOrWhiteSpace(request.Text) || request.Text.Length > 80000 || request.Title?.Length > 150 || request.ClientRequestId?.Length > 512)
            throw new SpeechException("INPUT_INVALID", "请输入有效文字；标题最长150字，请求标识最长512位。");
        var fingerprint = SpeechCapabilityPolicy.RequestFingerprint(request);
        var normalizedRequestId = PrdAgent.Api.Mcp.McpIdempotency.Normalize(request.ClientRequestId);
        var idem = normalizedRequestId == null ? null
            : SpeechCapabilityPolicy.Hash($"speech-run:{EnvironmentId}:{owner}:{keyId ?? "web"}:{normalizedRequestId}")[..32];
        if (idem != null)
        {
            var prior = await db.SpeechRuns.Find(x => x.Id == idem && x.OwnerUserId == owner && x.Environment == EnvironmentId).FirstOrDefaultAsync();
            if (prior != null) return Replay(prior, fingerprint);
        }
        SpeechPreset? preset = null;
        if (request.PresetId != null)
        {
            preset = await db.SpeechPresets.Find(x => x.Id == request.PresetId && x.OwnerUserId == owner && x.Environment == EnvironmentId).FirstOrDefaultAsync();
            if (preset == null) throw new SpeechException("PRESET_NOT_FOUND", "声音预设不存在，请重新查询。", 404);
            if (request.ProfileId != null && request.ProfileId != preset.ProfileId)
                throw new SpeechException("PRESET_PROFILE_MISMATCH", "声音预设与指定语音能力不一致。");
        }
        var settings = await GetSettingsAsync();
        var (profile, resolvedVoiceId) = SelectProfileAndVoice(
            settings,
            request.ProfileId ?? preset?.ProfileId,
            request.VoiceId ?? preset?.VoiceId);
        if (preset != null && preset.ProfileRevision != profile.Revision)
            throw new SpeechException("PRESET_STALE", "声音预设绑定的能力已更新，请检查并重新保存预设。", 409);
        var options = SpeechCapabilityPolicy.ResolveOptions(profile, new SpeechOptions
        {
            ProfileRevision = request.ProfileRevision ?? preset?.ProfileRevision, VoiceId = resolvedVoiceId,
            Format = request.Format ?? preset?.Format, Speed = request.Speed ?? preset?.Speed,
            Instructions = request.Instructions ?? preset?.Instructions, Emotion = request.Emotion ?? preset?.Emotion,
        });
        var chars = SpeechCapabilityPolicy.CountCharacters(request.Text);
        if (chars > SpeechCapabilityPolicy.MaxRequestChars(profile))
            throw new SpeechException("TEXT_TOO_LONG", $"每个任务最多 {SpeechCapabilityPolicy.MaxRequestChars(profile)} 字，请分成多个任务生成。");
        await CheckRemainingAsync(settings, owner, profile.Id, chars);
        var pools = await GetModelPoolsAsync();
        if (!pools.Any(x => x.Code == profile.ModelPoolId))
            throw new SpeechException("MODEL_UNAVAILABLE", "当前环境未开放该语音模型，请联系管理员检查网关。", 503);
        var metadata = await gateway.ResolveModelMetadataAsync(AppCallerRegistry.McpSpeech.Synthesize, ModelTypes.Tts, profile.ModelPoolId, ct: CancellationToken.None);
        ValidateResolution(profile, metadata);
        var run = new SpeechRun { Id = idem ?? Guid.NewGuid().ToString("N"), OwnerUserId = owner, AgentApiKeyId = keyId,
            WaitForProviderWindow = request.WaitForProviderWindow && keyId == null && !viaMcp,
            UsageSource = viaMcp ? SpeechUsageSources.Mcp : keyId == null ? SpeechUsageSources.Console : SpeechUsageSources.OpenApi,
            TaskPermitId = TaskExecutionContext.Current?.PermitId,
            Environment = EnvironmentId, DeploymentSlug = DeploymentScope.Current, RequestFingerprint = fingerprint,
            Title = string.IsNullOrWhiteSpace(request.Title) ? string.Concat(request.Text.EnumerateRunes().Take(40)) : request.Title.Trim(), Text = request.Text,
            ProfileId = profile.Id, ProfileName = profile.Name, ProfileRevision = profile.Revision, ProfileSnapshot = profile,
            VoiceId = options.VoiceId!, Format = options.Format!, Speed = options.Speed!.Value,
            Instructions = options.Instructions, Emotion = options.Emotion, CharacterCount = chars,
            OfferingId = metadata.OfferingId, ActualModel = ProviderModel(profile, metadata.ActualModel), ActualPlatformName = metadata.ActualPlatformName };
        try { await db.SpeechRuns.InsertOneAsync(run, cancellationToken: CancellationToken.None); }
        catch (MongoWriteException ex) when (idem != null && ex.WriteError.Category == ServerErrorCategory.DuplicateKey)
        {
            var prior = await GetRunAsync(owner, idem) ?? throw new SpeechException("REQUEST_CONFLICT", "请求冲突，请重试。", 409);
            return Replay(prior, fingerprint);
        }
        return (run, false);
    }

    private static (SpeechRun, bool) Replay(SpeechRun run, string fingerprint)
    {
        if (run.RequestFingerprint != fingerprint) throw new SpeechException("IDEMPOTENCY_CONFLICT", "同一请求标识已用于不同内容，请为新任务使用新的请求标识。", 409);
        return (run, true);
    }

    private static SpeechProfile SelectProfile(SpeechSettings settings, string? id)
        => (id == null ? settings.Profiles.FirstOrDefault(x => x.Enabled && x.IsDefault) : settings.Profiles.FirstOrDefault(x => x.Id == id))
            ?? throw new SpeechException("PROFILE_NOT_FOUND", "当前环境未配置默认语音能力，或所选能力不存在。请在智能体接入台的语音设置中配置。", 503);

    /// <summary>
    /// 统一解析语音能力与音色：
    /// 1. 显式传了 profileId 时锁定该能力，并支持用音色 ID 或精确名称匹配该能力内的音色；
    /// 2. 未传 profileId 但传了 voiceId（ID 或名称）时，跨所有已启用能力（默认能力优先）按 ID -> 名称精确查找对应能力，
    ///    避免智能体必须额外查一遍 profileId/profileRevision；找不到时仍回退默认能力并保留原 voiceId，由 ResolveOptions 明确报错，绝不静默替换音色。
    /// </summary>
    internal static (SpeechProfile Profile, string? VoiceId) SelectProfileAndVoice(
        SpeechSettings settings, string? requestedProfileId, string? requestedVoiceId)
    {
        var query = string.IsNullOrWhiteSpace(requestedVoiceId) ? null : requestedVoiceId.Trim();
        if (requestedProfileId != null)
        {
            var explicitProfile = SelectProfile(settings, requestedProfileId);
            if (query == null) return (explicitProfile, null);
            var exactId = explicitProfile.Voices.FirstOrDefault(v => string.Equals(v.Id, query, StringComparison.OrdinalIgnoreCase));
            if (exactId != null) return (explicitProfile, exactId.Id);
            var byName = explicitProfile.Voices.Where(v => string.Equals(v.Name, query, StringComparison.OrdinalIgnoreCase)).ToList();
            if (byName.Count == 1) return (explicitProfile, byName[0].Id);
            return (explicitProfile, query);
        }

        if (query != null)
        {
            var enabled = settings.Profiles.Where(p => p.Enabled).OrderByDescending(p => p.IsDefault).ToList();
            foreach (var p in enabled)
            {
                var exactId = p.Voices.FirstOrDefault(v => string.Equals(v.Id, query, StringComparison.OrdinalIgnoreCase));
                if (exactId != null) return (p, exactId.Id);
            }
            foreach (var p in enabled)
            {
                var exactName = p.Voices.FirstOrDefault(v => string.Equals(v.Name, query, StringComparison.OrdinalIgnoreCase));
                if (exactName != null) return (p, exactName.Id);
            }
        }

        return (SelectProfile(settings, null), query);
    }

    public Task<SpeechRun?> GetRunAsync(string owner, string id) => db.SpeechRuns
        .Find(x => x.Id == id && x.OwnerUserId == owner && x.Environment == EnvironmentId).FirstOrDefaultAsync()!;

    public Task<List<SpeechRun>> ListRunsAsync(string owner, int limit) => db.SpeechRuns
        .Find(x => x.OwnerUserId == owner && x.Environment == EnvironmentId).SortByDescending(x => x.CreatedAt)
        .Limit(Math.Clamp(limit, 1, 100)).ToListAsync();

    public object ToResult(SpeechRun run, bool openApi = false, bool deduplicated = false) => new
    {
        run.Id, runId = run.Id, run.Title, run.Status, run.Stage, run.Text, run.Environment, run.ProfileId, run.ProfileName,
        run.ProfileRevision, run.VoiceId, run.Format, run.Speed, run.Instructions, run.Emotion, run.CharacterCount,
        run.CreatedAt, run.UpdatedAt, run.CompletedAt, ActualModel = ProviderModel(run.ProfileSnapshot, run.ActualModel), run.ActualPlatformName, run.OfferingId,
        userId = openApi ? null : run.OwnerUserId,
        usageSource = SpeechUsageSources.Of(run), usageSourceName = SpeechUsageSources.Title(run), run.BillingMode,
        run.Segments,
        run.LogId, run.ProviderUsage, run.ErrorCode, run.ErrorMessage, run.AssetId, run.SizeBytes, run.Mime, deduplicated,
        finished = SpeechRunStatus.IsTerminal(run.Status),
        url = $"/mcp-console?tab=speech&run={Uri.EscapeDataString(run.Id)}",
        audioUrl = run.Status == SpeechRunStatus.Completed ? $"/api/{(openApi ? "open/speech" : "mcp-speech")}/runs/{run.Id}/audio" : null,
    };

    public async Task<(byte[] Bytes, string Mime, string FileName)> ReadAudioAsync(string owner, string id, bool normalizeForMedia = false)
    {
        var run = await GetRunAsync(owner, id) ?? throw new SpeechException("RUN_NOT_FOUND", "语音任务不存在。", 404);
        if (run.Status != SpeechRunStatus.Completed || run.AssetKey == null) throw new SpeechException("AUDIO_NOT_READY", "音频尚未生成完成。", 409);
        var bytes = await storage.TryDownloadBytesAsync(run.AssetKey, CancellationToken.None)
            ?? throw new SpeechException("AUDIO_NOT_FOUND", "音频文件暂不可用，请联系管理员检查存储。", 503);
        try { bytes = Protector(run).Unprotect(bytes); }
        catch (CryptographicException) { throw new SpeechException("AUDIO_KEY_UNAVAILABLE", "当前环境无法解密该音频，请联系管理员检查持久化密钥。", 503); }
        if (normalizeForMedia && run.Format == "pcm")
            return (SpeechAudioMedia.WrapPcm16(bytes, SpeechCapabilityPolicy.PcmSampleRate, channels: 1), "audio/wav", $"speech-{run.Id}.wav");
        return (bytes, run.Mime ?? SpeechCapabilityPolicy.MimeFor(run.Format), $"speech-{run.Id}.{(run.Format == "ogg_opus" ? "ogg" : run.Format)}");
    }

    private IDataProtector Protector(SpeechRun run) => protection.CreateProtector("map.mcp-speech.audio.v1", run.Environment, run.OwnerUserId, run.Id);

    public static void ValidateResolution(SpeechProfile profile, GatewayModelResolution resolution, bool allowRebind = false)
    {
        if (!resolution.Success || !string.Equals(resolution.LogicalModelPublicId, profile.ModelPoolId, StringComparison.Ordinal))
            throw new SpeechException("MODEL_UNAVAILABLE", "当前网关无法解析所选语音模型，系统没有切换到其他模型。", 503);
        var protocol = resolution.IsExchange ? resolution.ExchangeTransformerType : resolution.Protocol ?? resolution.PlatformType;
        if (profile.Protocol == "doubao-tts" ? protocol != "doubao-tts" : resolution.IsExchange || protocol != "openai")
            throw new SpeechException("PROTOCOL_MISMATCH", "当前模型路由的协议与语音能力配置不一致，请检查网关配置。", 409);
        if (profile.Protocol == "doubao-tts")
        {
            var resource = Resource(resolution);
            if (resource != "unavailable" && profile.Voices.Any(v => !DoubaoSpeech.Matches(v.Id, resource)))
                throw new SpeechException("VOICE_RESOURCE_MISMATCH", "所选音色与配音线路版本不一致，请管理员重新核对该能力。", 409);
            if (resource == "unavailable")
                throw new SpeechException("VOICE_ROUTE_MISMATCH", "小何3.0 的连接方式未就绪，请管理员检查服务地址与授权。", 409);
        }
        if (string.IsNullOrWhiteSpace(resolution.OfferingId))
            throw new SpeechException("ROUTE_NOT_PINNABLE", "当前路由缺少稳定的上游标识，无法保证声音配置，请检查网关。", 503);
        if (!allowRebind && profile.OfferingId != null && profile.OfferingId != resolution.OfferingId)
            throw new SpeechException("VOICE_RESOURCE_CHANGED", "模型当前路由与音色绑定的账号资源不同，系统没有替换资源。请管理员重新核对能力配置。", 409);
        if (!allowRebind && !string.IsNullOrEmpty(profile.Model) && profile.Model != resolution.ActualModel)
            throw new SpeechException("VOICE_MODEL_CHANGED", "语音资源使用的模型已变化，请管理员核对音色和参数后重新保存能力配置。", 409);
    }

    // 只归还尚未送达供应商的任务。新的网关请求号不能复用已终结的拒绝记录。
    private async Task DeferAsync(SpeechRun run, string workerId, string stage, DateTime resume,
        TaskExecutionLease? lease = null, bool retry = false)
    {
        if (retry && run.QuotaLedgerId != null) await quota.ReleaseAsync(run, refund: true);
        await ParkAsync(db.SpeechRuns, run, workerId, stage, resume, lease, retry, logger);
    }

    internal static async Task ParkAsync(IMongoCollection<SpeechRun> runs, SpeechRun run, string workerId,
        string stage, DateTime resume, TaskExecutionLease? lease, bool retry, ILogger logger)
    {
        // 生命周期守卫会在写入时核验当前租约。必须先写排队状态，再归还未发送的许可。
        var update = Builders<SpeechRun>.Update.Set(x => x.Status, SpeechRunStatus.Queued)
            .Set(x => x.Stage, stage).Set(x => x.ResumeAfter, resume).Set(x => x.WorkerId, null)
            .Set(x => x.LeaseUntil, null).Set(x => x.UpstreamStartedAt, null).Set(x => x.SubmittedCharacters, run.SubmittedCharacters)
            .Set(x => x.RateLimitLogId, run.RateLimitLogId)
            .Set(x => x.QuotaLedgerId, null).Set(x => x.UpdatedAt, DateTime.UtcNow);
        if (retry) update = update.Inc(x => x.DispatchAttempt, 1);
        var parked = await runs.UpdateOneAsync(x => x.Id == run.Id && x.WorkerId == workerId &&
            x.TaskPermitId == run.TaskPermitId && (x.Status == SpeechRunStatus.Preparing || x.Status == SpeechRunStatus.Generating), update);
        if (parked.ModifiedCount != 1 || lease == null) return;
        try
        {
            if (await lease.TryReleaseParkedAsync()) return;
            // 租约拒绝归还时，只能终止这一轮排队。切勿覆盖后继执行者。
            await runs.UpdateOneAsync(x => x.Id == run.Id && x.TaskPermitId == run.TaskPermitId &&
                x.Status == SpeechRunStatus.Queued && x.WorkerId == null && x.ResumeAfter == resume,
                Builders<SpeechRun>.Update.Set(x => x.Status, SpeechRunStatus.Unknown)
                    .Set(x => x.Stage, "结果待核查").Set(x => x.ErrorCode, "TASK_EXECUTION_OUTCOME_UNKNOWN")
                    .Set(x => x.ErrorMessage, "无法确认执行许可，未重复提交本次配音。")
                    .Set(x => x.CompletedAt, DateTime.UtcNow).Set(x => x.UpdatedAt, DateTime.UtcNow));
        }
        catch (Exception error)
        {
            // 此时已经让出任务，不能从旧执行者的通用错误路径回写。再次认领仍须通过持久化执行许可。
            logger.LogWarning(error, "Speech queue release could not be verified {RunId}", run.Id);
        }
    }

    public Task<bool> ProcessNextAsync(string workerId) => ProcessNextAsync(workerId, null);

    internal async Task<bool> ProcessNextAsync(string workerId, SpeechWorkerSlots? slots)
    {
        await RecoverExpiredAsync();
        // 只接管当前进程启动前已入队、未发送上游的同环境任务。旧进程不能认领新构建之后的任务。
        var claimAt = clock.GetUtcNow().UtcDateTime;
        var claimFilter = Builders<SpeechRun>.Filter.Where(x => x.Environment == EnvironmentId
            && (x.DeploymentSlug == DeploymentScope.Current || x.CreatedAt < ProcessStartedAt)
            && x.Status == SpeechRunStatus.Queued && (x.ResumeAfter == null || x.ResumeAfter <= claimAt));
        if (slots?.FullOwners() is { Length: > 0 } full)
            claimFilter &= Builders<SpeechRun>.Filter.Nin(x => x.OwnerUserId, full);
        var run = await db.SpeechRuns.FindOneAndUpdateAsync<SpeechRun>(claimFilter,
            Builders<SpeechRun>.Update.Set(x => x.Status, SpeechRunStatus.Preparing).Set(x => x.Stage, "检查声音配置与额度")
                .Set(x => x.WorkerId, workerId).Set(x => x.LeaseUntil, DateTime.UtcNow.AddMinutes(6)).Set(x => x.UpdatedAt, DateTime.UtcNow),
            new FindOneAndUpdateOptions<SpeechRun, SpeechRun> { ReturnDocument = ReturnDocument.After, Sort = Builders<SpeechRun>.Sort.Ascending(x => x.UpdatedAt).Ascending(x => x.CreatedAt) });
        if (run == null) return false;
        var held = false;
        try
        {
            RequireOwner(run.OwnerUserId);
            // 并发出队可能同时读到空位。未抢到的任务不占用执行许可和字数。
            if (slots != null && !(held = slots.TryTake(run.OwnerUserId)))
            {
                await DeferAsync(run, workerId, "正在排队，前面的配音完成后自动继续", DateTime.UtcNow.AddSeconds(1));
                return true;
            }
            var queue = await SpeechQueue.ForAsync(gatewayData, configuration, run.TaskPermitId, run.OwnerUserId, CancellationToken.None);
            if (queue != null && await queue.NextAsync(CancellationToken.None) is { } blocked)
            {
                await DeferAsync(run, workerId, SpeechQueue.Stage(blocked), DateTime.UtcNow.Add(SpeechQueue.Pause(blocked)));
                return true;
            }
            await using var taskExecutionAttempt = await TaskExecutionAttempt.AcquireAsync(taskExecutions, run.TaskPermitId, run.Id);
            if (taskExecutionAttempt.ShouldSkip)
            {
                if (queue != null && await queue.IsFinishedAsync(run.TaskPermitId!, run.Id))
                {
                    await FinishAsync(run, SpeechRunStatus.Unknown, "TASK_EXECUTION_OUTCOME_UNKNOWN",
                        "原任务执行许可已经结束，未重复提交本次配音。", refund: false);
                    return true;
                }
                await DeferAsync(run, workerId, "等待原任务释放执行许可", DateTime.UtcNow.AddSeconds(3));
                return true;
            }
            using var execution = TaskExecutionContext.Enter(taskExecutionAttempt.Lease?.Identity
                ?? TaskExecutionContext.ForRun(run.TaskPermitId, run.Id));
            if (taskExecutions is not null && taskExecutionAttempt.Lease is null)
                throw new SpeechException("TASK_EXECUTION_NOT_ADMITTED", "此历史任务缺少执行许可，未调用语音上游；请重新明确提交生成。", 409);
            var current = await GetSettingsAsync();
            var currentProfile = current.Profiles.FirstOrDefault(x => x.Id == run.ProfileId && x.Enabled);
            if (currentProfile == null || currentProfile.Revision != run.ProfileRevision)
                throw new SpeechException("PROFILE_CHANGED", "生成前语音能力配置发生变化，任务未调用上游。请检查声音配置后重新生成。", 409);
            run.ProfileSnapshot.DailyCharacterQuota = currentProfile.DailyCharacterQuota;
            run.QuotaLedgerId = SpeechQuotaService.LedgerId(run);
            await db.SpeechRuns.UpdateOneAsync(x => x.Id == run.Id, Builders<SpeechRun>.Update.Set(x => x.QuotaLedgerId, run.QuotaLedgerId), cancellationToken: CancellationToken.None);
            if (!await quota.ReserveAsync(run, rule: current.QuotaRules.FirstOrDefault(r => r.ProfileId == run.ProfileId)))
            {
                await CheckRemainingAsync(current, run.OwnerUserId, run.ProfileId, run.CharacterCount);
                await DeferAsync(run, workerId, "正在排队，前面的配音完成后自动继续", DateTime.UtcNow.AddSeconds(3),
                    taskExecutionAttempt.Lease);
                return true;
            }
            using var scope = contextAccessor.BeginScope(new LlmRequestContext(run.Id, null, null, run.OwnerUserId, null,
                run.CharacterCount, SpeechCapabilityPolicy.Hash(run.Text), null, RequestType: ModelTypes.Tts,
                AppCallerCode: AppCallerRegistry.McpSpeech.Synthesize, RunId: run.Id));
            var resolution = await gateway.ResolveOfferingAsync(AppCallerRegistry.McpSpeech.Synthesize, ModelTypes.Tts,
                run.OfferingId ?? throw new SpeechException("ROUTE_NOT_PINNABLE", "任务缺少已绑定的语音资源，无法执行。"), CancellationToken.None);
            ValidateResolution(run.ProfileSnapshot, resolution);
            run.ActualModel = ProviderModel(run.ProfileSnapshot, resolution.ActualModel);
            run.ActualPlatformName = resolution.ActualPlatformName;
            run.OfferingId = resolution.OfferingId;
            var audio = await GeneratePartsAsync(run, workerId, resolution, queue, taskExecutionAttempt.Lease);
            if (audio == null) return true;
            run.Mime = SpeechCapabilityPolicy.MimeFor(run.Format);
            run.SizeBytes = audio.Length;
            run.Status = SpeechRunStatus.Saving;
            var encrypted = Protector(run).Protect(audio);
            var domain = AppDomainPaths.DomainMcpSpeech;
            run.AssetKey = storage.TryBuildContentAddressedKey(encrypted, "application/octet-stream", domain, AppDomainPaths.TypeBin, extensionHint: ".bin");
            await db.SpeechRuns.UpdateOneAsync(x => x.Id == run.Id && x.WorkerId == workerId,
                Builders<SpeechRun>.Update.Set(x => x.Status, SpeechRunStatus.Saving).Set(x => x.Stage, "正在保存音频资产")
                    .Set(x => x.AssetKey, run.AssetKey).Set(x => x.Mime, run.Mime).Set(x => x.SizeBytes, run.SizeBytes).Set(x => x.UpdatedAt, DateTime.UtcNow),
                cancellationToken: CancellationToken.None);
            StoredAsset? stored = null;
            for (var attempt = 0; attempt < 3; attempt++)
            {
                try
                {
                    stored = await storage.SaveAsync(encrypted, "application/octet-stream", CancellationToken.None, domain, AppDomainPaths.TypeBin, extensionHint: ".bin");
                    break;
                }
                catch (Exception ex) when (attempt < 2)
                { logger.LogWarning(ex, "Speech audio save retry {RunId} {Attempt}", run.Id, attempt); await Task.Delay(300 * (attempt + 1)); }
            }
            if (stored?.Key == null) throw new SpeechException("AUDIO_SAVE_FAILED", "语音已生成但资产保存失败，系统没有重新调用上游。请联系管理员核查存储。", 503);
            run.AssetKey = stored.Key;
            run.AssetSha256 = stored.Sha256;
            await CompleteAsync(run);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Speech run failed {RunId}", run.Id);
            var known = ex as SpeechException;
            var unknown = run.UpstreamStartedAt != null && run.Status != SpeechRunStatus.Saving && known == null;
            await FinishAsync(run, unknown ? SpeechRunStatus.Unknown : SpeechRunStatus.Failed,
                known?.Code ?? (unknown ? "UPSTREAM_RESULT_UNKNOWN" : "SPEECH_GENERATION_FAILED"),
                known?.Message ?? (unknown ? "执行中断，上游结果尚不能确认，系统没有重复生成。请联系管理员核查。" : "语音任务未完成，请联系管理员按任务标识检查日志。"),
                refund: run.UpstreamStartedAt == null);
        }
        finally { if (held) slots!.Release(run.OwnerUserId); }
        return true;
    }

    private async Task<byte[]?> GeneratePartsAsync(SpeechRun run, string workerId, GatewayModelResolution resolution,
        SpeechQueue? queue, TaskExecutionLease? lease)
    {
        var parts = SpeechCapabilityPolicy.SplitText(run.Text, run.ProfileSnapshot.MaxTextChars);
        if (parts.Length is 0 or > SpeechCapabilityPolicy.MaxSegments)
            throw new SpeechException("TEXT_TOO_LONG", "单个任务超出允许的分段数，请缩短后重试。");
        var clips = new List<byte[]>(parts.Length);
        var ct = lease?.LostToken ?? CancellationToken.None;
        async Task KeepWaiting(DateTime until, bool personal)
        {
            var update = await db.SpeechRuns.UpdateOneAsync(x => x.Id == run.Id && x.WorkerId == workerId
                && x.Status == SpeechRunStatus.Generating, Builders<SpeechRun>.Update
                .Set(x => x.Stage, SpeechQueue.Stage(until, personal)).Set(x => x.LeaseUntil, DateTime.UtcNow.AddMinutes(6))
                .Set(x => x.SubmittedCharacters, run.SubmittedCharacters).Set(x => x.UpdatedAt, DateTime.UtcNow),
                cancellationToken: ct);
            if (update.MatchedCount != 1) throw new OperationCanceledException("配音执行权已转移");
        }
        var attempt = run.DispatchAttempt;
        run.SubmittedCharacters = 0;
        run.BillingMode = GatewayCostCalculator.BillingMode(resolution);
        for (var index = 0; index < parts.Length; index++)
        {
            var part = parts[index];
            var chars = SpeechCapabilityPolicy.CountCharacters(part);
            if (index > 0 && queue != null && await queue.NextAsync(ct) is { } wait)
                await WaitForWindowAsync(wait, queue, ct, until => KeepWaiting(until, true));
            ct.ThrowIfCancellationRequested();
            var requestId = parts.Length == 1 ? run.Id : SpeechCapabilityPolicy.Hash($"{run.Id}:speech:{index}")[..32];
            if (attempt > 0) requestId = SpeechCapabilityPolicy.Hash($"{requestId}:unsent:{attempt}")[..32];
            var stage = parts.Length == 1 ? "正在合成语音" : $"正在合成第 {index + 1} / {parts.Length} 段";
            var started = run.UpstreamStartedAt ?? DateTime.UtcNow;
            var pending = run.SubmittedCharacters + chars;
            var claim = await db.SpeechRuns.UpdateOneAsync(x => x.Id == run.Id && x.WorkerId == workerId
                && (x.Status == SpeechRunStatus.Preparing || x.Status == SpeechRunStatus.Generating),
                Builders<SpeechRun>.Update.Set(x => x.Status, SpeechRunStatus.Generating).Set(x => x.Stage, stage)
                    .Set(x => x.LeaseUntil, DateTime.UtcNow.AddMinutes(6)).Set(x => x.ActualModel, run.ActualModel)
                    .Set(x => x.ActualPlatformName, run.ActualPlatformName).Set(x => x.BillingMode, run.BillingMode)
                    .Set(x => x.SubmittedCharacters, pending).Set(x => x.OfferingId, run.OfferingId)
                    .Set(x => x.UpstreamStartedAt, started).Set(x => x.UpdatedAt, DateTime.UtcNow));
            if (claim.MatchedCount != 1) return null;
            run.UpstreamStartedAt = started;
            run.SubmittedCharacters = pending;
            var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
            {
                AppCallerCode = AppCallerRegistry.McpSpeech.Synthesize, ModelType = ModelTypes.Tts,
                ExpectedModel = run.ProfileSnapshot.ModelPoolId, RequiredLogicalModelPublicId = run.ProfileSnapshot.ModelPoolId,
                RequiredOfferingId = resolution.OfferingId, RequestBody = SpeechCapabilityPolicy.BuildRequestBody(run, part, continuation: index > 0), TimeoutSeconds = 180,
                Context = SpeechContext(run, requestId, run.Id, chars, SpeechCapabilityPolicy.Hash(part)),
            }, resolution, CancellationToken.None);
            if (WasNotSent(response))
            {
                run.SubmittedCharacters -= chars;
                if (run.SubmittedCharacters == 0) run.UpstreamStartedAt = null;
            }

            // 教程单段的线路分钟限额只等一次。个人窗口和并发退避仍走普通队列，
            // 不能用总出队次数代替首次线路拒绝回执，也不能在二次拒绝后再套普通重试。
            var lessonWindow = run.WaitForProviderWindow && parts.Length == 1
                && response.ErrorCode == "PROVIDER_RATE_LIMIT_EXHAUSTED";
            var canRetry = !lessonWindow || (run.RateLimitLogId == null
                && !string.IsNullOrWhiteSpace(response.LogId) && !string.IsNullOrWhiteSpace(resolution.OfferingId));
            if (canRetry && SpeechQueue.RetryAt(response, clock.GetUtcNow().UtcDateTime, lessonWindow ? 0 : attempt) is { } reset)
            {
                if (index == 0)
                {
                    if (lessonWindow) run.RateLimitLogId = response.LogId;
                    var waitingStage = lessonWindow ? "正在等待下一分钟的配音额度"
                        : SpeechQueue.Stage(reset, response.PersonalRateWindow);
                    var resume = response.PersonalRateWindow && queue != null
                        ? DateTime.UtcNow.Add(SpeechQueue.Pause(reset)) : reset.AddMilliseconds(500);
                    await DeferAsync(run, workerId, waitingStage, resume, lease, retry: true);
                    return null;
                }
                // 已有成品片段时保留当前租约与音频，只重试被明确拒绝的那一段。
                await WaitForWindowAsync(reset, response.PersonalRateWindow ? queue : null, ct,
                    until => KeepWaiting(until, response.PersonalRateWindow));
                attempt++;
                index--;
                continue;
            }
            attempt = 0;
            var mode = GatewayCostCalculator.BillingMode(response.Resolution ?? resolution);
            run.Segments.Add(new(chars, response.LogId, mode, ReadUsage(response.Content)));
            run.LogId ??= response.LogId;
            run.BillingMode = run.Segments.All(s => s.BillingMode == mode) ? mode : null;
            // 缺失的供应商用量不当成零，各段原始计量仍可单独核对。
            run.ProviderUsage = run.Segments.All(s => s.ProviderUsage != null)
                ? run.Segments.SelectMany(s => s.ProviderUsage!).GroupBy(item => item.Key)
                    .Where(g => g.Count() == run.Segments.Count && g.Sum(x => (decimal)x.Value) <= long.MaxValue)
                    .ToDictionary(g => g.Key, g => g.Sum(x => x.Value))
                : null;
            var saved = await db.SpeechRuns.UpdateOneAsync(x => x.Id == run.Id && x.WorkerId == workerId,
                Builders<SpeechRun>.Update.Set(x => x.LogId, run.LogId).Set(x => x.BillingMode, run.BillingMode)
                    .Set(x => x.ProviderUsage, run.ProviderUsage).Set(x => x.Segments, run.Segments)
                    .Set(x => x.SubmittedCharacters, run.SubmittedCharacters)
                    .Set(x => x.UpstreamStartedAt, run.UpstreamStartedAt));
            if (saved.MatchedCount != 1) return null;
            if (!response.Success)
            {
                var uncertain = !WasNotSent(response) && (response.StatusCode is 0 or 408 or 499 or 502 or 503 or 504
                    || response.ErrorCode is "GATEWAY_HTTP_ERROR" or "UPSTREAM_OUTCOME_UNKNOWN"
                        or "GATEWAY_REQUEST_CANCELLED" or "GATEWAY_OUTCOME_UNKNOWN" or "GATEWAY_REQUEST_IN_PROGRESS");
                await FinishAsync(run, uncertain ? SpeechRunStatus.Unknown : SpeechRunStatus.Failed,
                    uncertain ? "UPSTREAM_RESULT_UNKNOWN" : response.ErrorCode ?? "SPEECH_GENERATION_FAILED",
                    uncertain ? "上游结果尚不能确认，系统未自动重复生成。请凭任务标识联系管理员核查。"
                        : response.ErrorCode == "PROVIDER_RATE_LIMIT_EXHAUSTED"
                            ? "已达到每分钟的配音额度。已完成的分段会保留，请稍后再试当前段。"
                        : response.ErrorCode == "TTS_RESOURCE_NOT_GRANTED"
                            ? "语音服务账户未获授权，暂时无法生成。请联系管理员在模型网关检查音色与资源授权，恢复后重试。"
                        : "上游未完成语音生成，请联系管理员按任务标识检查网关日志。", refund: false);
                return null;
            }
            if (response.BinaryContent is not { Length: > 0 } audio || clips.Sum(c => (long)c.Length) + audio.Length > SpeechCapabilityPolicy.MaxAudioBytes)
                throw new SpeechException("AUDIO_RESPONSE_INVALID", "音频为空或超过 32 MB，请分成多个任务生成。", 502);
            clips.Add(audio);
        }
        return await SpeechAudioMedia.JoinAsync(clips, run.Format);
    }

    private static Dictionary<string, long>? ReadUsage(string? content)
    {
        if (string.IsNullOrEmpty(content)) return null;
        try
        {
            using var body = JsonDocument.Parse(content);
            if (body.RootElement.ValueKind == JsonValueKind.Object
                && body.RootElement.TryGetProperty("usage", out var usage) && usage.ValueKind == JsonValueKind.Object)
                return usage.EnumerateObject().Where(x => x.Value.ValueKind == JsonValueKind.Number
                    && x.Value.TryGetInt64(out var n) && n >= 0).Take(16).ToDictionary(x => x.Name, x => x.Value.GetInt64());
        }
        catch (JsonException) { /* 旧网关未返回结构化用量时保持未知。 */ }
        return null;
    }

    private async Task CompleteAsync(SpeechRun run)
    {
        await db.SpeechRuns.UpdateOneAsync(x => x.Id == run.Id,
            Builders<SpeechRun>.Update.Set(x => x.Status, SpeechRunStatus.Completed).Set(x => x.Stage, "音频已保存到我的资产")
                .Set(x => x.AssetId, $"speech-{run.Id}").Set(x => x.AssetKey, run.AssetKey).Set(x => x.AssetSha256, run.AssetSha256)
                .Set(x => x.ErrorCode, null).Set(x => x.ErrorMessage, null)
                .Set(x => x.CompletedAt, DateTime.UtcNow).Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);
        await TryReleaseQuotaAsync(run, refund: false);
    }

    private async Task FinishAsync(SpeechRun run, string status, string code, string message, bool refund)
    {
        await db.SpeechRuns.UpdateOneAsync(x => x.Id == run.Id,
            Builders<SpeechRun>.Update.Set(x => x.Status, status).Set(x => x.Stage, status == SpeechRunStatus.Unknown ? "结果待核查" : "生成未完成")
                .Set(x => x.ErrorCode, code).Set(x => x.ErrorMessage, message).Set(x => x.CompletedAt, DateTime.UtcNow)
                .Set(x => x.QuotaRefundRequested, refund)
                .Set(x => x.SubmittedCharacters, run.SubmittedCharacters)
                .Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);
        await TryReleaseQuotaAsync(run, refund);
    }

    private async Task TryReleaseQuotaAsync(SpeechRun run, bool refund)
    {
        if (run.QuotaLedgerId == null) return;
        try
        {
            await quota.ReleaseAsync(run, refund);
            await db.SpeechRuns.UpdateOneAsync(x => x.Id == run.Id,
                Builders<SpeechRun>.Update.Set(x => x.QuotaReleased, true), cancellationToken: CancellationToken.None);
        }
        catch (Exception ex) { logger.LogError(ex, "Speech quota release deferred for reconciliation {RunId}", run.Id); }
    }

    private async Task RecoverExpiredAsync()
    {
        // 终态写入与并发槽位释放之间宕机时，幂等补偿释放，不能永久占住账号额度。
        var unsettled = await db.SpeechRuns.Find(x => x.Environment == EnvironmentId && x.QuotaLedgerId != null && !x.QuotaReleased
            && (x.Status == SpeechRunStatus.Completed || x.Status == SpeechRunStatus.Failed || x.Status == SpeechRunStatus.Unknown))
            .Limit(10).ToListAsync();
        foreach (var terminal in unsettled) await TryReleaseQuotaAsync(terminal, terminal.QuotaRefundRequested);
        var expired = await db.SpeechRuns.Find(x => x.Environment == EnvironmentId && x.Status != SpeechRunStatus.Queued
            && x.Status != SpeechRunStatus.Completed && x.Status != SpeechRunStatus.Failed && x.Status != SpeechRunStatus.Unknown
            && x.LeaseUntil < DateTime.UtcNow).Limit(10).ToListAsync();
        foreach (var stale in expired)
        {
            var owner = Guid.NewGuid().ToString("N");
            var claim = await db.SpeechRuns.UpdateOneAsync(x => x.Id == stale.Id && x.LeaseUntil < DateTime.UtcNow,
                Builders<SpeechRun>.Update.Set(x => x.LeaseUntil, DateTime.UtcNow.AddMinutes(6)).Set(x => x.WorkerId, owner), cancellationToken: CancellationToken.None);
            if (claim.ModifiedCount == 0) continue;
            if (stale.Status == SpeechRunStatus.Saving && stale.AssetKey != null && await storage.ExistsAsync(stale.AssetKey, CancellationToken.None))
                await CompleteAsync(stale);
            else await FinishAsync(stale, stale.UpstreamStartedAt == null ? SpeechRunStatus.Failed : SpeechRunStatus.Unknown,
                "WORKER_INTERRUPTED", "执行进程已中断，系统没有重新调用上游。请联系管理员按任务标识核查。", stale.UpstreamStartedAt == null);
        }
    }
}
