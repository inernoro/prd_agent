using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Mcp;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 智能体接入台 —— 用户自己看的那一页：我授权了什么、连着哪几台客户端、它们刚才做了什么。
///
/// 鉴权走用户 JWT（这是给人用的界面，不是给智能体用的）。智能体那侧走 /api/mcp。
///
/// 三个问题必须在这一页里答完，用户不该再去别处翻：
///   1. 我的智能体能替我做什么（能力卡 + 每块能力挂着哪些工具）
///   2. 它刚才做了什么（调用记录 + 产物直达）
///   3. 它还能做多少（今日额度）
/// </summary>
[ApiController]
[Route("api/mcp-console")]
[Authorize]
public class McpConsoleController : ControllerBase
{
    private readonly MongoDbContext _db;
    private readonly IAgentApiKeyService _keyService;
    private readonly IAdminPermissionService _permissions;
    private readonly Services.Mcp.McpUsageService _usage;

    public McpConsoleController(
        MongoDbContext db,
        IAgentApiKeyService keyService,
        IAdminPermissionService permissions,
        Services.Mcp.McpUsageService usage)
    {
        _db = db;
        _keyService = keyService;
        _permissions = permissions;
        _usage = usage;
    }

    /// <summary>
    /// MCP 端点地址 —— 用户要把它复制进客户端配置，所以必须是对外真实可达的那个。
    ///
    /// 不能用 Request.Scheme/Host：nginx 终止 TLS 后转给 Kestrel 的是明文 HTTP，
    /// 直接拼会给出一个 http:// 的地址，粘进客户端就连不上。走转发头解析。
    /// </summary>
    private string BuildEndpointUrl() => $"{Request.ResolveExternalBaseUrl()}/api/mcp";

    public sealed record PairRequest(string Code);

    [HttpPost("~/api/mcp/pair")]
    [AllowAnonymous]
    [RequestSizeLimit(1024)]
    public async Task<IActionResult> Pair([FromBody] PairRequest request,
        [FromServices] McpPairingService pairing, CancellationToken ct)
    {
        Response.Headers.CacheControl = "no-store";
        var apiKey = await pairing.RedeemAsync(request.Code, ct);
        if (apiKey == null)
            return Unauthorized(ApiResponse<object>.Fail(ErrorCodes.INVALID_CREDENTIALS,
                "配对码无效、已过期或已使用，请检查已有连接或返回智能体接入台重新接入。"));
        return Ok(ApiResponse<object>.Ok(new { apiKey }));
    }

    [HttpGet("overview")]
    public async Task<IActionResult> Overview(CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var isRoot = string.Equals(User.FindFirst("isRoot")?.Value, "1", StringComparison.Ordinal);
        var ownedPermissions = await _permissions.GetEffectivePermissionsAsync(userId, isRoot, ct);

        var nowUtc = DateTime.UtcNow;
        var allKeys = await _keyService.ListByOwnerAsync(userId, ct);
        var usedKeys = await KeysWithCallHistoryAsync(userId, allKeys, ct);
        // 「还能用吗」走鉴权那一处判据（AgentApiKey.IsUsableAt），不是光看 IsActive ——
        // 过了宽限期的钥匙 IsActive 仍是 true，照着它判会把一台每个请求都被拒的客户端
        // 显示成「已连接、能力已授权」。面板和智能体遇到的必须是同一件事。
        var activeKeys = allKeys.Where(k => AgentApiKey.IsUsableAt(k, nowUtc, out _)).ToList();
        // 「已授权」要跟鉴权口径一致：受权限位把关的 scope，权限被回收后鉴权时就会被剥掉，
        // 面板不能还显示成已授权 —— 否则用户看到的和智能体实际能用的是两回事。
        var catalog = await McpCapabilityCatalog.ForOwnerAsync(_db, userId, ct);
        var grantedScopes = activeKeys.SelectMany(k => EffectiveScopesOf(k, ownedPermissions, catalog))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

        var since = McpUsageService.TodayStartUtc();
        // 计数走聚合，不再靠「取最近 N 条再在内存里数」：按每分钟 60 次的上限，
        // 十几分钟就能超过任何截断阈值，之后面板会系统性少报。列表只取要展示的那几条。
        var tally = await TodayTallyAsync(userId, since, ct);
        var recentLogs = await RecentLogsAsync(userId, since, 5, ct);
        // 「今天没调用」不等于「从来没接过」，而上面这几个数全是今天的
        var hasHistory = await HasAnyHistoryAsync(userId, ct);
        var callTrend = await CallTrendAsync(userId, nowUtc, ct);

        var capabilities = catalog.Select(cap =>
        {
            var tools = McpCapabilityCatalog.ToolsOf(cap);
            var scopes = cap.AllScopes().ToList();
            var canWrite = ScopeAvailable(cap.WriteScope, ownedPermissions);
            return new
            {
                key = cap.Key,
                title = cap.Title,
                summary = cap.Summary,
                readScope = cap.Key == "web" && canWrite ? null : cap.ReadScope,
                writeScope = cap.Key == "web" && !canWrite ? null : cap.WriteScope,
                writeNeedsApproval = cap.WriteNeedsApproval,
                // 我自己有没有这块能力的权限位 —— 没有的话向导里勾了也签不出密钥，得先说清楚。
                // 判据与签发校验同一个（IsIssuancePermissionChecked）：真正没有权限位的 scope
                //（海鲜市场：闸门在接口自己身上）恒为可用，拿权限位去判会把「其实签得出来」的显示成灰的；
                // 而 document-store 有真实权限位、且等价于文档空间的读写权限，签发要查，这里就得跟着灰。
                //
                // 分档模块需要独立返回写入可用状态。
                // 合成一个 Any() 会让向导把写入勾选框也点亮，勾了之后在后端交集校验那里才失败 ——
                // 用户在最后一步才知道自己不该勾，这是把系统本来就知道的事推给他去撞。
                availableToMe = ScopeAvailable(cap.ReadScope ?? cap.WriteScope, ownedPermissions),
                writeAvailableToMe = canWrite,
                granted = scopes.Any(s => McpCapabilityCatalog.ScopeSatisfies(grantedScopes, s)),
                todayCalls = tally.ByCapability.TryGetValue(cap.Key, out var capCalls) ? capCalls : 0,
                tools = tools.Select(t => new
                {
                    name = t.Name,
                    description = t.Description,
                    requiredScope = t.RequiredScope,
                    isWrite = McpUsageService.IsWriteTool(t),
                    granted = McpCapabilityCatalog.ScopeSatisfies(grantedScopes, t.RequiredScope),
                }),
            };
        }).ToList();

        // 今日用量要覆盖「今天有过调用」的**全部**密钥，不只是现在还列得出来的那几把。
        // 密钥可以被撤销，也可以被硬删（AgentApiKeysController.Delete 只删密钥，不动日志与计数器）——
        // 两种情况下 today.calls 都还算着它的调用，而 today.images/writes 会把它的量整个抹掉，
        // 同一屏两个数字自己跟自己对不上。用不着另存一份「历史密钥」：今天出现过的 keyId
        // 就在调用记录的聚合里，取并集即可。
        var usageKeyIds = new HashSet<string>(allKeys.Select(k => k.Id), StringComparer.Ordinal);
        foreach (var loggedKeyId in tally.ByKey.Keys) usageKeyIds.Add(loggedKeyId);
        var usageByKey = await _usage.GetTodayUsageAsync(usageKeyIds, ct);

        var clientRows = allKeys.Select(k =>
        {
            var usable = AgentApiKey.IsUsableAt(k, nowUtc, out _);
            var expired = !usable && !k.RevokedAt.HasValue && k.HasExpiredAt(nowUtc);
            var scopes = McpCapabilityCatalog.EffectiveScopesForKey(k, ownedPermissions, nowUtc, catalog);
            return new
            {
                keyId = k.Id,
                name = k.Name,
                keyPrefix = k.KeyPrefix,
                // 自动模式的清单是现算的，不是库里存的那份（存的是空）。面板必须显示「它此刻真拿得到什么」，
                // 否则一把自动模式的钥匙在界面上会是「零个能力」，而它实际什么都调得动。
                // 「已停用 / 过了宽限期」的那些要显示成零个 —— 这一行下面就写着 isActive=false，
                // 旁边却列一串它根本调不动的能力，是同一行自己说两种话。
                scopes,
                scopeMode = k.ScopeMode == AgentApiKeyScopeMode.Auto ? "auto" : "manual",
                blockDestructive = k.BlockDestructive,
                readOnly = k.ReadOnly,
                pendingPairExpiresAt = k.PendingPairExpiresAt,
                createdAt = k.CreatedAt,
                totalRequests = k.TotalRequests,
                webPublicExposureAllowed = scopes
                    .Contains(McpCapabilityCatalog.ScopeWebPagesWrite, StringComparer.OrdinalIgnoreCase),
                mcpLiteraryImageModelMode = k.McpLiteraryImageModelMode == McpLiteraryImageModelMode.Fixed
                    ? "fixed"
                    : "follow-user-panel",
                mcpLiteraryImageModelPublicId = k.McpLiteraryImageModelPublicId,
                // 手动模式才有「你有、但没开给它」这件事 —— 自动模式按定义不会缺。
                // 这正是「用户知道、钥匙没权限」：平台新上一块能力、或者他当初没勾，都落在这里。
                // 用不了的钥匙也不谈「你还能再给它什么」—— 那句话的前提是它还能用。
                missingCapabilities = k.ScopeMode == AgentApiKeyScopeMode.Auto
                                      || !usable
                    ? new List<object>()
                    : MissingCapabilitiesOf(k, ownedPermissions, catalog),
                isActive = usable,
                unusableReason = usable ? null : k.RevokedAt.HasValue ? "revoked"
                    : expired ? "expired" : "disabled",
                // 存量凭证没有停用时间，按最后一次使用或创建时间排序。
                historyAt = usable ? (DateTime?)null : k.RevokedAt ?? (expired
                    ? k.ExpiresAt!.Value.AddDays(Math.Max(0, k.GracePeriodDays))
                    : k.LastUsedAt ?? k.CreatedAt),
                cleanupReason = CleanupReason(k, nowUtc, usedKeys),
                expiresAt = k.ExpiresAt,
                lastUsedAt = k.LastUsedAt,
                todayCalls = tally.ByKey.TryGetValue(k.Id, out var keyCalls) ? keyCalls : 0,
                limits = usable ? McpReliefPolicy.Kinds.Select(kind => McpReliefPolicy.Limit(k, kind, nowUtc)).ToArray() : null,
                rateBlockedUntil = usable ? McpUsageService.RateBlockedUntil(k, nowUtc) : null,
                reliefRevision = k.McpRelief?.Revision,
                voiceGrant = VoiceWriteDelegation.Summary(k, nowUtc),
                canGrantVoice = VoiceWriteDelegation.Eligible(k, scopes, nowUtc)
                    && McpReliefPolicy.Limit(k, McpUsageService.KindWrite, nowUtc).Current == VoiceWriteDelegation.Normal,
                dayUtc = since.ToString("yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture),
                reliefHistory = k.McpRelief?.History.Where(e => e.DeploymentSlug == DeploymentScope.CurrentDurable
                    && e.ActorUserId == userId).Reverse().ToArray(),
                dailyImageQuota = k.McpDailyImageQuota ?? McpUsageService.DefaultDailyImageQuota,
                dailyWriteQuota = k.McpDailyWriteQuota ?? McpUsageService.DefaultDailyWriteQuota,
                rateLimitPerMin = k.McpRateLimitPerMin ?? McpUsageService.DefaultRateLimitPerMin,
                // 已用数读闸门那份计数器，不再由日志推算：两边口径必须是同一个，
                // 否则面板显示还剩很多、智能体那边却已经被挡（或反过来）。
                todayImages = usageByKey.TryGetValue(k.Id, out var u1) ? u1.Images : 0,
                todayWrites = usageByKey.TryGetValue(k.Id, out var u2) ? u2.Writes : 0,
            };
        }).ToList();

        return Ok(ApiResponse<object>.Ok(new
        {
            endpointUrl = BuildEndpointUrl(),
            capabilities,
            clients = clientRows.Where(client => client.unusableReason != "revoked"),
            revokedClients = clientRows.Where(client => client.unusableReason == "revoked"),
            today = new
            {
                // 「今天」按 UTC 自然日切，与额度口径一致；界面上要写明白，别让人以为是本地零点
                sinceUtc = since,
                calls = tally.Total,
                images = usageByKey.Values.Sum(u => u.Images),
                writes = usageByKey.Values.Sum(u => u.Writes),
                denied = tally.ByStatus.TryGetValue("denied", out var denied) ? denied : 0,
                failed = tally.ByStatus.TryGetValue("error", out var failed) ? failed : 0,
            },
            hasHistory,
            callTrend,
            recentCalls = recentLogs.Select(ToLogDto),
        }));
    }

    public sealed record RevokeClientsRequest(Dictionary<string, string> Clients);

    [HttpPost("clients/revoke")]
    public async Task<IActionResult> RevokeClients([FromBody] RevokeClientsRequest request, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var ids = request.Clients.Keys.ToArray();
        var keys = await _db.AgentApiKeys.Find(key => key.OwnerUserId == userId
            && ids.Contains(key.Id)).ToListAsync(ct);
        var usedKeys = await KeysWithCallHistoryAsync(userId, keys, ct);
        var now = DateTime.UtcNow;
        var filters = Builders<AgentApiKey>.Filter;
        var updates = Builders<AgentApiKey>.Update
            .Set(key => key.IsActive, false)
            .Set(key => key.RevokedAt, now)
            .Unset(key => key.PendingPairExpiresAt);
        var candidates = new List<FilterDefinition<AgentApiKey>>();
        foreach (var key in keys)
        {
            var reason = CleanupReason(key, now, usedKeys);
            if (reason == null || reason != request.Clients[key.Id]) continue;
            // 以确认时的凭证为准，续期或使用记录在写入前变化时跳过该凭证。
            var filter = filters.Where(item => item.Id == key.Id && item.OwnerUserId == userId
                && item.RevokedAt == null && item.ExpiresAt == key.ExpiresAt);
            if (reason == "expired")
            {
                filter &= SameGracePeriod(key);
            }
            else
            {
                filter &= filters.Eq(item => item.LastUsedAt, null)
                    & filters.Or(filters.Eq(item => item.TotalRequests, 0), filters.Exists(item => item.TotalRequests, false));
            }
            candidates.Add(filter);
        }
        var revoked = candidates.Count == 0 ? 0 : (await _db.AgentApiKeys.UpdateManyAsync(
            filters.Or(candidates), updates, cancellationToken: ct)).ModifiedCount;
        return Ok(ApiResponse<object>.Ok(new { revoked, skipped = request.Clients.Count - revoked }));
    }

    public sealed record DeleteClientsRequest(List<string>? KeyIds = null, bool UnusedOnly = false, bool PendingOnly = false);

    /// <summary>
    /// 彻底删除客户端条目（从列表移除，保留历史调用日志供审计）。
    /// 支持两种模式：
    /// 1. unusedOnly=true：一键清除所有从未配对/使用且无历史调用记录的条目（传 pendingOnly=true 时额外要求仍处于未配对等待期）；
    /// 2. keyIds=[...]：删除用户勾选的指定条目（含活跃、未使用、已过期或已停用条目）。
    /// </summary>
    [HttpPost("clients/delete")]
    public async Task<IActionResult> DeleteClients([FromBody] DeleteClientsRequest request, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var now = DateTime.UtcNow;
        if (request.UnusedOnly)
        {
            var allKeys = await _keyService.ListByOwnerAsync(userId, ct);
            var usedKeys = await KeysWithCallHistoryAsync(userId, allKeys, ct);
            var unusedIds = SelectUnusedDeletionIds(allKeys, now, usedKeys, request.KeyIds, request.PendingOnly);
            if (unusedIds.Count == 0)
                return Ok(ApiResponse<object>.Ok(new { deleted = 0, deletedIds = Array.Empty<string>(), skipped = 0 }));

            var f = Builders<AgentApiKey>.Filter;
            var filter = f.And(
                f.Eq(k => k.OwnerUserId, userId),
                f.In(k => k.Id, unusedIds),
                f.Eq(k => k.IsActive, true),
                f.Eq(k => k.RevokedAt, null),
                f.Eq(k => k.LastUsedAt, null),
                f.Or(f.Eq(k => k.TotalRequests, 0), f.Exists(k => k.TotalRequests, false)));
            if (request.PendingOnly)
                filter = f.And(filter, f.Ne(k => k.PendingPairExpiresAt, null));
            var result = await _db.AgentApiKeys.DeleteManyAsync(filter, ct);
            return Ok(ApiResponse<object>.Ok(new
            {
                deleted = result.DeletedCount,
                deletedIds = unusedIds,
                skipped = Math.Max(0, unusedIds.Count - (int)result.DeletedCount),
            }));
        }

        var ids = (request.KeyIds ?? new List<string>())
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim())
            .Distinct(StringComparer.Ordinal)
            .ToList();
        if (ids.Count == 0)
            return BadRequest(ApiResponse<object>.Fail("INVALID_REQUEST", "请先勾选要删除的客户端条目。"));

        var deleteFilter = Builders<AgentApiKey>.Filter.And(
            Builders<AgentApiKey>.Filter.Eq(k => k.OwnerUserId, userId),
            Builders<AgentApiKey>.Filter.In(k => k.Id, ids));
        var res = await _db.AgentApiKeys.DeleteManyAsync(deleteFilter, ct);
        return Ok(ApiResponse<object>.Ok(new
        {
            deleted = res.DeletedCount,
            deletedIds = ids,
            skipped = Math.Max(0, ids.Count - (int)res.DeletedCount),
        }));
    }

    public sealed record DisableClientsRequest(List<string> KeyIds);

    /// <summary>
    /// 批量停用客户端凭证（作废密钥并保留在已停用列表，不删除条目）。
    /// 与 clients/delete 明确分离，避免用户误解「断开」是保留还是删除。
    /// </summary>
    [HttpPost("clients/disable")]
    public async Task<IActionResult> DisableClients([FromBody] DisableClientsRequest request, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var ids = (request.KeyIds ?? new List<string>())
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim())
            .Distinct(StringComparer.Ordinal)
            .ToList();
        if (ids.Count == 0)
            return BadRequest(ApiResponse<object>.Fail("INVALID_REQUEST", "请先勾选要停用的客户端条目。"));

        var now = DateTime.UtcNow;
        var f = Builders<AgentApiKey>.Filter;
        var filter = f.And(
            f.Eq(k => k.OwnerUserId, userId),
            f.In(k => k.Id, ids),
            f.Eq(k => k.RevokedAt, null));
        var update = Builders<AgentApiKey>.Update
            .Set(k => k.IsActive, false)
            .Set(k => k.RevokedAt, now)
            .Unset(k => k.PendingPairExpiresAt);
        var res = await _db.AgentApiKeys.UpdateManyAsync(filter, update, cancellationToken: ct);
        return Ok(ApiResponse<object>.Ok(new
        {
            disabled = res.ModifiedCount,
            skipped = Math.Max(0, ids.Count - (int)res.ModifiedCount),
        }));
    }

    private static FilterDefinition<AgentApiKey> SameGracePeriod(AgentApiKey key)
    {
        var filters = Builders<AgentApiKey>.Filter;
        var same = filters.Eq(item => item.GracePeriodDays, key.GracePeriodDays);
        return key.GracePeriodDays == 7 ? same | filters.Exists(item => item.GracePeriodDays, false) : same;
    }

    internal static List<string> SelectUnusedDeletionIds(
        IEnumerable<AgentApiKey> allKeys,
        DateTime now,
        IReadOnlySet<string> usedKeys,
        IEnumerable<string>? confirmedKeyIds,
        bool pendingOnly = false)
    {
        HashSet<string>? allowed = null;
        if (confirmedKeyIds != null)
        {
            allowed = confirmedKeyIds
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Select(id => id.Trim())
                .ToHashSet(StringComparer.Ordinal);
            if (allowed.Count == 0) return new List<string>();
        }
        return allKeys
            .Where(k => (allowed == null || allowed.Contains(k.Id))
                && (!pendingOnly || k.PendingPairExpiresAt.HasValue)
                && CleanupReason(k, now, usedKeys) == "unused")
            .Select(k => k.Id)
            .ToList();
    }

    internal static string? CleanupReason(AgentApiKey key, DateTime now, IReadOnlySet<string> usedKeys)
    {
        if (key.RevokedAt.HasValue) return null;
        if (key.HasExpiredAt(now)) return "expired";
        return key.IsActive && key.LastUsedAt == null && key.TotalRequests == 0 && !usedKeys.Contains(key.Id) ? "unused" : null;
    }

    private async Task<HashSet<string>> KeysWithCallHistoryAsync(string userId, IEnumerable<AgentApiKey> keys, CancellationToken ct)
    {
        var ids = keys.Where(key => key.RevokedAt == null && key.LastUsedAt == null && key.TotalRequests == 0)
            .Select(key => key.Id).ToArray();
        if (ids.Length == 0) return new HashSet<string>(StringComparer.Ordinal);
        // 凭证可在多个环境间复用，任一环境有调用记录都不应归为从未使用。
        var seen = await _db.McpCallLogs.DistinctAsync(log => log.KeyId,
            log => log.OwnerUserId == userId && ids.Contains(log.KeyId), cancellationToken: ct);
        return (await seen.ToListAsync(ct)).ToHashSet(StringComparer.Ordinal);
    }

    /// <summary>调用记录（分页，最新在前）。</summary>
    [HttpGet("calls")]
    public async Task<IActionResult> Calls(
        [FromQuery] string? keyId,
        [FromQuery] string? capability,
        [FromQuery] string? status,
        [FromQuery] int skip,
        [FromQuery] int limit,
        CancellationToken ct,
        [FromQuery] bool todayOnly = false)
    {
        var userId = this.GetRequiredUserId();
        var resolvedLimit = limit is > 0 and <= 200 ? limit : 50;
        var resolvedSkip = skip > 0 ? skip : 0;

        var f = Builders<McpCallLog>.Filter;
        var filter = f.And(
            f.Eq(x => x.OwnerUserId, userId),
            f.Eq(x => x.DeploymentSlug, DeploymentScope.CurrentDurable));
        if (todayOnly) filter &= f.Gte(x => x.CreatedAt, McpUsageService.TodayStartUtc());
        if (!string.IsNullOrWhiteSpace(keyId)) filter = f.And(filter, f.Eq(x => x.KeyId, keyId));
        if (!string.IsNullOrWhiteSpace(capability)) filter = f.And(filter, f.Eq(x => x.Capability, capability));
        long total;
        List<McpCallLog> items;
        if (status is "error" or "success")
        {
            // 异步语音的HTTP受理成功不代表成品成功。分页与计数必须读取任务当前状态，
            // 不能先按HTTP调用状态筛掉失败任务，再让客户端按产物状态补判。
            var lookup = new BsonDocument("$lookup", new BsonDocument
            {
                { "from", "speech_runs" },
                { "let", new BsonDocument { { "runId", "$ArtifactId" }, { "owner", "$OwnerUserId" } } },
                { "pipeline", new BsonArray
                    {
                        new BsonDocument("$match", new BsonDocument("$expr", new BsonDocument("$and", new BsonArray
                        {
                            new BsonDocument("$eq", new BsonArray { "$_id", "$$runId" }),
                            new BsonDocument("$eq", new BsonArray { "$OwnerUserId", "$$owner" }),
                        }))),
                        new BsonDocument("$project", new BsonDocument("Status", 1)),
                    }
                },
                { "as", "speechOutcome" },
            });
            var outcome = status == "error"
                ? new BsonDocument("$or", new BsonArray
                {
                    new BsonDocument("Status", "error"),
                    new BsonDocument { { "ArtifactKind", "audio-run" }, { "speechOutcome.Status", new BsonDocument("$in", new BsonArray { SpeechRunStatus.Failed, SpeechRunStatus.Unknown }) } },
                })
                : new BsonDocument { { "Status", "success" }, { "$or", new BsonArray
                {
                    new BsonDocument("ArtifactKind", new BsonDocument("$ne", "audio-run")),
                    new BsonDocument("speechOutcome.Status", SpeechRunStatus.Completed),
                } } };
            var pipeline = _db.McpCallLogs.Aggregate().Match(filter).AppendStage<McpCallLog>(lookup).Match(outcome);
            total = (await pipeline.Count().FirstOrDefaultAsync(ct))?.Count ?? 0;
            items = await pipeline.SortByDescending(x => x.CreatedAt).Skip(resolvedSkip).Limit(resolvedLimit).ToListAsync(ct);
        }
        else
        {
            if (!string.IsNullOrWhiteSpace(status)) filter = f.And(filter, f.Eq(x => x.Status, status));
            total = await _db.McpCallLogs.CountDocumentsAsync(filter, cancellationToken: ct);
            items = await _db.McpCallLogs.Find(filter).SortByDescending(x => x.CreatedAt).Skip(resolvedSkip).Limit(resolvedLimit).ToListAsync(ct);
        }
        await EnrichSpeechArtifactsAsync(items, userId, ct);

        var isRoot = string.Equals(User.FindFirst("isRoot")?.Value, "1", StringComparison.Ordinal);
        var permissions = await _permissions.GetEffectivePermissionsAsync(userId, isRoot, ct);
        var keys = (await _keyService.ListByOwnerAsync(userId, ct)).ToDictionary(key => key.Id);
        var now = DateTime.UtcNow;
        return Ok(ApiResponse<object>.Ok(new
        {
            total,
            skip = resolvedSkip,
            limit = resolvedLimit,
            items = items.Select(log =>
            {
                var key = keys.GetValueOrDefault(log.KeyId);
                var scope = McpCallAuthorization.RequiredScope(log, key, permissions, now);
                var requested = McpCallAuthorization.RequestedScope(log);
                var authorized = requested != null && McpCallAuthorization.WasScopeDenied(log, requested)
                    && key != null && McpCapabilityCatalog.ScopeSatisfies(
                        McpCapabilityCatalog.EffectiveScopesForKey(key, permissions, now, McpCapabilityCatalog.All), requested);
                return ToLogDto(log, scope, authorized);
            }),
        }));
    }

    public sealed record ReliefRequest(string Kind, int ExpectedLimit, string? Revision, string DayUtc,
        bool Restore = false, string? SourceLogId = null);

    // 同一版本的两次点击最多成功一次。撤销、续期、改配额也都使旧快照失效。
    internal static FilterDefinition<AgentApiKey> UnchangedKey(AgentApiKey key) =>
        Builders<AgentApiKey>.Filter.Where(k => k.Id == key.Id && k.OwnerUserId == key.OwnerUserId
            && k.IsActive && k.RevokedAt == null && k.ExpiresAt == key.ExpiresAt
            && k.McpDailyWriteQuota == key.McpDailyWriteQuota && k.McpDailyImageQuota == key.McpDailyImageQuota
            && k.McpRateLimitPerMin == key.McpRateLimitPerMin)
        & SameGracePeriod(key)
        & Builders<AgentApiKey>.Filter.Eq(k => k.McpRelief!.Revision, key.McpRelief?.Revision);

    [HttpPost("keys/{id}/relief")]
    [Authorize(AuthenticationSchemes = "Bearer")]
    public async Task<IActionResult> Relieve(string id, [FromBody] ReliefRequest request, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        if (!McpReliefPolicy.Kinds.Contains(request.Kind))
            return BadRequest(ApiResponse<object>.Fail("INVALID_LIMIT", "请选择写入、生图或分钟频率。"));
        var key = await _keyService.GetByIdAsync(id, ct);
        if (key == null || !McpReliefPolicy.CanManage(key, User, userId, DateTime.UtcNow))
            return NotFound(ApiResponse<object>.Fail("KEY_UNAVAILABLE", "客户端不可用，请检查凭证状态。"));
        if (request.SourceLogId is { } logId)
        {
            var log = await _db.McpCallLogs.Find(l => l.OwnerUserId == userId && l.KeyId == id
                && l.Id == logId && l.DeploymentSlug == DeploymentScope.CurrentDurable).FirstOrDefaultAsync(ct);
            if (log == null || McpReliefPolicy.Denial(log).Kind != request.Kind)
                return Conflict(ApiResponse<object>.Fail("LOG_UNAVAILABLE", "未找到对应的拦截记录。"));
        }
        // 主人可从客户端主动扩容。来源记录只作关联凭据，不决定可放行的数值或时间。
        var now = DateTime.UtcNow;
        var state = McpReliefPolicy.Limit(key, request.Kind, now);
        if (!AgentApiKey.IsUsableAt(key, now, out _) || request.Revision != key.McpRelief?.Revision
            || request.DayUtc != now.ToString("yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture)
            || request.ExpectedLimit != state.Current || (request.Restore ? !state.ExpiresAt.HasValue : !state.Next.HasValue))
            return Conflict(ApiResponse<object>.Fail("LIMIT_CHANGED", "上限或有效期已变化，请刷新后查看。"));

        var stamp = McpReliefPolicy.Plan(key, request.Kind, request.Restore, now, User, request.SourceLogId);
        var changed = await _db.AgentApiKeys.UpdateOneAsync(UnchangedKey(key),
            Builders<AgentApiKey>.Update.Set(k => k.McpRelief, McpReliefPolicy.Append(key, now, stamp)), cancellationToken: ct);
        if (changed.MatchedCount == 0)
            return Conflict(ApiResponse<object>.Fail("KEY_CHANGED", "客户端已有新设置，请刷新后查看。"));
        return Ok(ApiResponse<object>.Ok(new { keyId = id, stamp }));
    }

    public sealed record AuthorizeCallRequest(string Scope);

    [HttpPost("calls/{id}/authorize")]
    [Authorize(AuthenticationSchemes = "Bearer")]
    public async Task<IActionResult> AuthorizeCall(string id, [FromBody] AuthorizeCallRequest request, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var log = await _db.McpCallLogs.Find(log => log.Id == id && log.OwnerUserId == userId
            && log.DeploymentSlug == DeploymentScope.CurrentDurable).FirstOrDefaultAsync(ct);
        if (log == null) return NotFound(ApiResponse<object>.Fail("NOT_FOUND", "调用记录不存在或无权访问。"));
        var key = await _keyService.GetByIdAsync(log.KeyId, ct);
        var isRoot = string.Equals(User.FindFirst("isRoot")?.Value, "1", StringComparison.Ordinal);
        var permissions = await _permissions.GetEffectivePermissionsAsync(userId, isRoot, ct);
        var now = DateTime.UtcNow;
        var scope = McpCallAuthorization.RequiredScope(log, key, permissions, now);
        if (scope == null || scope != request.Scope || key == null || !McpReliefPolicy.CanManage(key, User, userId, now))
            return Conflict(ApiResponse<object>.Fail("AUTHORIZATION_UNAVAILABLE", "当前无法直接授权，请刷新后检查凭证状态及已有权限。"));
        // 原子追加单个 scope，保留其他授权，且不改变自动模式或恢复已撤销的凭证。
        var keyFilter = Builders<AgentApiKey>.Filter;
        // 存量密钥可能没有 ScopeMode 字段，模型约定缺省为 Manual。
        var manual = keyFilter.Or(keyFilter.Eq(item => item.ScopeMode, AgentApiKeyScopeMode.Manual),
            keyFilter.Exists(item => item.ScopeMode, false));
        var stamp = McpReliefPolicy.Stamp(key, User, now, "authorize", "permission", id);
        stamp.Scope = scope;
        var changed = await _db.AgentApiKeys.UpdateOneAsync(
            UnchangedKey(key) & manual & !keyFilter.AnyEq(item => item.Scopes, scope),
            Builders<AgentApiKey>.Update.AddToSet(item => item.Scopes, scope)
                .Set(item => item.McpRelief, McpReliefPolicy.Append(key, now, stamp)), cancellationToken: ct);
        if (changed.MatchedCount == 0)
            return Conflict(ApiResponse<object>.Fail("KEY_CHANGED", "凭证状态已改变，请刷新后重试。"));
        return Ok(ApiResponse<object>.Ok(new { keyId = key.Id, grantedScope = scope }));
    }

    /// <summary>
    /// 能力自检：这把密钥现在能看到哪些工具。
    ///
    /// 服务端按 scope 直接算，与 /api/mcp 的 tools/list 同一个判据 —— 不发网络请求，
    /// 所以它回答的是「授权对不对」，不是「你的客户端能不能连上」。界面上要如实这么写。
    /// </summary>
    [HttpGet("keys/{keyId}/visible-tools")]
    public async Task<IActionResult> VisibleTools(string keyId, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var key = await _keyService.GetByIdAsync(keyId, ct);
        if (key == null || key.OwnerUserId != userId)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "密钥不存在或无权访问"));

        // 先问「这把钥匙现在还用得了吗」，再算它能看见什么。
        //
        // 停用、撤销、过了宽限期的钥匙，/api/mcp 在 LookupByPlaintextAsync 那一步就直接拒了，
        // 一个工具也调不动。而这里原来只按存下来的 scope 算清单，照样能算出一串名字，
        // 弹窗接着报「授权自检通过」—— 用户拿着一把已经作废的钥匙去接，接不上还找不着原因。
        // isActive 字段当时是回了的，但没人拿它拦这段计算：算出来的东西本身就是错的，
        // 不该指望展示层去补救（形状 1：判据比它该管的范围窄）。
        var usable = AgentApiKey.IsUsableAt(key, DateTime.UtcNow, out var inGrace);
        if (!usable)
            return Ok(ApiResponse<object>.Ok(new
            {
                endpointUrl = BuildEndpointUrl(),
                keyId = key.Id,
                keyName = key.Name,
                keyPrefix = key.KeyPrefix,
                isActive = false,
                expiresAt = key.ExpiresAt,
                unusableReason = key.RevokedAt.HasValue ? "这把钥匙已经吊销了"
                    : !key.IsActive ? "这把钥匙被停用了"
                    : "这把钥匙已经过期，连宽限期也过了",
                toolCount = 0,
                tools = Array.Empty<VisibleTool>(),
            }));

        // 与 /api/mcp 的 tools/list 同口径：权限被回收的 scope 在鉴权时就被剥掉了，
        // 自检不能照着存下来的 scope 报一串对方其实看不见的工具。
        var isRoot = string.Equals(User.FindFirst("isRoot")?.Value, "1", StringComparison.Ordinal);
        var ownedPermissions = await _permissions.GetEffectivePermissionsAsync(userId, isRoot, ct);
        // 自动模式的钥匙库里存的是空清单 —— 照着它算，自检会报「0 个工具」，
        // 而它连上去其实什么都调得动。走与鉴权同一处的推导。
        var endpoints = await McpCapabilityCatalog.RegisteredForAsync(_db, userId, ct);
        var scopes = EffectiveScopesOf(key, ownedPermissions, McpCapabilityCatalog.WithRegistered(endpoints))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        var visible = McpBuiltinTools.All
            .Where(t => !(key.ReadOnly && McpDestructiveActions.IsBlockedUnderReadOnly(t.Method, t.PathTemplate)))
            .Where(t => !(key.BlockDestructive && McpDestructiveActions.IsBlockedUnderNoDelete(t.Method, t.PathTemplate)))
            .Where(t => McpCapabilityCatalog.ScopeSatisfies(scopes, t.RequiredScope))
            .Select(t => new VisibleTool(
                t.Name, t.Description, McpCapabilityCatalog.ByScope(t.RequiredScope)?.Key, McpUsageService.IsWriteTool(t)))
            .ToList();

        // tools/list 除了内置工具还会列出登记表里的动态开放接口（agent.* scope）。
        // 自检只扫内置的话，一把只带动态 scope 的钥匙会被报成「0 个工具」，
        // 而它连上去其实好好的 —— 自检的用处就是回答「授权对不对」，报少了比不报还糟。
        // 可见性判据复用网关那一处 McpGatewayController.DynamicToolVisible，不另写一份。
        visible.AddRange(endpoints
            .Where(e => McpGatewayController.DynamicToolVisible(e, scopes, key.OwnerUserId, key.BlockDestructive, key.ReadOnly))
            .Select(e => new VisibleTool(
                McpGatewayController.DynamicToolName(e),
                string.IsNullOrWhiteSpace(e.Description) ? e.Title : $"{e.Title} — {e.Description}",
                null,
                !string.Equals(e.HttpMethod, "GET", StringComparison.OrdinalIgnoreCase))));

        return Ok(ApiResponse<object>.Ok(new
        {
            endpointUrl = BuildEndpointUrl(),
            keyId = key.Id,
            keyName = key.Name,
            keyPrefix = key.KeyPrefix,
            isActive = true,
            blockDestructive = key.BlockDestructive,
            readOnly = key.ReadOnly,
            expiresAt = key.ExpiresAt,
            // 宽限期内还能用，但用户得知道它正在倒计时 —— 不说的话，某天突然全部调不动。
            unusableReason = inGrace ? "这把钥匙已经过期，正在宽限期里，续期之前随时会停" : null,
            toolCount = visible.Count,
            tools = visible,
        }));
    }

    /// <summary>自检里的一行工具。内置与动态两路要合成一张清单，所以给它一个名字，不用匿名类型。</summary>
    private sealed record VisibleTool(string Name, string Description, string? Capability, bool IsWrite);

    /// <summary>
    /// 这把钥匙此刻实际拿得到哪些 scope。判据与 <c>ApiKeyAuthenticationHandler</c> 同源：
    /// 自动模式现算（主人当前权限 ∩ 平台当前开放），手动模式读存的那份再按权限位过一遍。
    ///
    /// 面板与鉴权必须走同一个口径 —— 上一版就栽在这上面：面板照 IsActive 判、鉴权照能不能用判，
    /// 于是用户看到「已连接、已授权」，而它发的每个请求都被拒。
    /// </summary>
    private static IReadOnlyList<string> EffectiveScopesOf(AgentApiKey key, IReadOnlyList<string> ownedPermissions, IReadOnlyList<McpCapability> catalog)
        => McpCapabilityCatalog.EffectiveScopesForKey(key, ownedPermissions, DateTime.UtcNow, catalog);

    /// <summary>
    /// 「你自己有、但没开给这台客户端」的能力。只对手动模式成立。
    ///
    /// 不去追「平台是哪天新增的」：那需要给能力目录记时间戳，而用户要回答的问题从来不是
    /// 「这是不是新的」，而是「我还能给它什么」。按当前权限与当前授权做差，两种来源
    ///（平台新上的、他当初没勾的）都落进同一句话里。
    ///
    /// 两条判据缺一不可，缺任何一条这一行都会跟它自己上半行的能力标签打架：
    ///   1. 「有没有」用 <see cref="McpCapabilityCatalog.ScopeSatisfies"/>，不是集合直接 Contains ——
    ///      知识库与网页托管声明了 WriteImpliesRead，只存 `:write` 的钥匙闸门认它连读一起满足；
    ///   2. 只报**整块一点都没给**的能力（All 而不是 Any）—— 只给了读档的钥匙，那块能力是
    ///      部分授权，标签上写着已授权，这里若因为缺写档就把整块报成「还没开给它」，就是同一行
    ///      自己说两种话。
    ///
    /// 代价是：「你还可以再给它写入档」这句话现在说不出来。那要给这个字段带上档位
    ///（read/write），是新的语义类别 —— 按 §5.5 归后续 PR，见 https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.md #23。
    /// </summary>
    private static List<object> MissingCapabilitiesOf(AgentApiKey key, IReadOnlyList<string> ownedPermissions, IReadOnlyList<McpCapability> catalog)
    {
        // held 必须取**有效**清单，不能读库里存的那份原始 scope。
        // 权限被回收之后两者会分叉：一把存着写入 scope 的手动钥匙，主人失去该模块权限时，
        // 有效清单里那条 write 已经被剥掉（鉴权也不会认），可原始清单里它还在 ——
        // 而 ScopeSatisfies 认 write 蕴含 read，于是这里会判「读档也满足了」，
        // 把 Web 整块从「还能给它什么」里漏掉：那一行同时显示「一块能力都没有」和「没有缺的」。
        // 与展示、鉴权同一处判据，不在这里读第二份数据。
        var held = McpCapabilityCatalog
            .EffectiveScopesFor(key.ScopeMode, key.Scopes, ownedPermissions)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        return catalog
            .Where(cap => cap.AllScopes().Any(s => ScopeAvailable(s, ownedPermissions))
                          && cap.AllScopes().All(s =>
                              !ScopeAvailable(s, ownedPermissions) || !McpCapabilityCatalog.ScopeSatisfies(held, s)))
            .Select(cap => (object)new { key = cap.Key, title = cap.Title })
            .ToList();
    }

    /// <summary>
    /// 某个 scope 我自己签不签得出来：不受权限位把关的恒真，受把关的看权限位。
    ///
    /// 判据按 **scope** 而不是按能力整块判，且用的是签发口径（IsIssuancePermissionChecked）——
    /// 与 AgentApiKeysController.ValidateScope 同一个函数。两处不同口径的后果是
    /// 面板上写着「可以开通」，一点却被签发接口打回来：把用户请到门口再关门。
    /// </summary>
    private static bool ScopeAvailable(string? scope, IReadOnlyCollection<string> ownedPermissions)
    {
        if (string.IsNullOrEmpty(scope)) return false;
        if (!McpCapabilityCatalog.IsIssuancePermissionChecked(scope!)) return true;
        return McpCapabilityCatalog.PermissionsAllowScope(ownedPermissions, scope!);
    }

    private sealed record TodayTally(
        long Total,
        IReadOnlyDictionary<string, long> ByStatus,
        IReadOnlyDictionary<string, long> ByKey,
        IReadOnlyDictionary<string, long> ByCapability);

    /// <summary>
    /// 这个人在这套部署上**有没有过**任何一次调用 —— 不带时间下界。
    ///
    /// 面板上其余数字都按 UTC 自然日切，而「从来没接过」是一句关于**全部历史**的话：
    /// 一把昨天用过、今天之前被撤销的钥匙会让 clients 空、today 全零，
    /// 照着今天的数据说「还没有客户端接进来」，等于把一段真实历史说成从来没有。
    ///
    /// 前端一度想用 overview 的 recentCalls 代替这个判据 —— 那是错的，
    /// 它同样走 TodayFilter，今天没调用时必然为空。跨天的那份是「它干了什么」
    /// 那个端点（listMcpCalls），不是这里。两个数据源同名不同义，别再混。
    /// </summary>
    private async Task<bool> HasAnyHistoryAsync(string userId, CancellationToken ct)
    {
        var f = Builders<McpCallLog>.Filter;
        var scoped = f.And(
            f.Eq(x => x.OwnerUserId, userId),
            f.Eq(x => x.DeploymentSlug, DeploymentScope.CurrentDurable));
        return await _db.McpCallLogs.Find(scoped).Limit(1).AnyAsync(ct);
    }

    private FilterDefinition<McpCallLog> TodayFilter(string userId, DateTime since)
    {
        var f = Builders<McpCallLog>.Filter;
        return f.And(
            f.Eq(x => x.OwnerUserId, userId),
            f.Eq(x => x.DeploymentSlug, DeploymentScope.CurrentDurable),
            f.Gte(x => x.CreatedAt, since));
    }

    /// <summary>今日计数：交给 Mongo 分组统计，条数再多也是准的。</summary>
    private async Task<TodayTally> TodayTallyAsync(string userId, DateTime since, CancellationToken ct)
    {
        var groups = await _db.McpCallLogs.Aggregate()
            .Match(TodayFilter(userId, since))
            .Group(new BsonDocument
            {
                { "_id", new BsonDocument
                    {
                        { "status", "$Status" },
                        { "keyId", "$KeyId" },
                        { "capability", "$Capability" },
                    }
                },
                { "n", new BsonDocument("$sum", 1) },
            })
            .ToListAsync(ct);

        long total = 0;
        var byStatus = new Dictionary<string, long>(StringComparer.Ordinal);
        var byKey = new Dictionary<string, long>(StringComparer.Ordinal);
        var byCapability = new Dictionary<string, long>(StringComparer.Ordinal);

        foreach (var doc in groups)
        {
            var n = doc["n"].ToInt64();
            total += n;
            var id = doc["_id"].AsBsonDocument;
            Accumulate(byStatus, ReadKey(id, "status"), n);
            Accumulate(byKey, ReadKey(id, "keyId"), n);
            Accumulate(byCapability, ReadKey(id, "capability"), n);
        }

        return new TodayTally(total, byStatus, byKey, byCapability);

        static string? ReadKey(BsonDocument id, string name)
            => id.TryGetValue(name, out var v) && !v.IsBsonNull ? v.AsString : null;

        static void Accumulate(Dictionary<string, long> map, string? key, long n)
        {
            if (string.IsNullOrEmpty(key)) return;
            map[key] = map.TryGetValue(key, out var cur) ? cur + n : n;
        }
    }

    private async Task<McpCallTrend.Window> CallTrendAsync(string userId, DateTime nowUtc, CancellationToken ct)
    {
        var filter = TodayFilter(userId, McpCallTrend.Start(nowUtc))
                     & Builders<McpCallLog>.Filter.Lte(x => x.CreatedAt, nowUtc);
        // 对全部匹配日志聚合，不从分页列表或最近五条估算频率。
        var buckets = await _db.McpCallLogs.Aggregate().Match(filter)
            .Group(new BsonDocument
            {
                { "_id", new BsonDocument("$dateToString", new BsonDocument
                    { { "format", "%Y-%m-%dT%H:00:00Z" }, { "date", "$CreatedAt" }, { "timezone", "UTC" } }) },
                { "calls", new BsonDocument("$sum", 1) },
            }).ToListAsync(ct);
        var counts = buckets.ToDictionary(
            bucket => DateTime.Parse(bucket["_id"].AsString, System.Globalization.CultureInfo.InvariantCulture,
                System.Globalization.DateTimeStyles.AdjustToUniversal | System.Globalization.DateTimeStyles.AssumeUniversal),
            bucket => bucket["calls"].ToInt64());
        return McpCallTrend.Build(nowUtc, counts);
    }

    private async Task<List<McpCallLog>> RecentLogsAsync(string userId, DateTime since, int limit, CancellationToken ct)
    {
        var logs = await _db.McpCallLogs.Find(TodayFilter(userId, since))
            .SortByDescending(x => x.CreatedAt).Limit(limit).ToListAsync(ct);
        await EnrichSpeechArtifactsAsync(logs, userId, ct);
        return logs;
    }

    private async Task EnrichSpeechArtifactsAsync(List<McpCallLog> logs, string userId, CancellationToken ct)
    {
        var ids = logs.Where(x => x.ArtifactKind == "audio-run" && x.ArtifactId != null).Select(x => x.ArtifactId!).Distinct().ToList();
        if (ids.Count == 0) return;
        // IDs来自已按当前部署过滤的调用记录，查询再按用户归属限制；不依赖客户端是否轮询过任务。
        var runs = await _db.SpeechRuns.Find(x => x.OwnerUserId == userId && ids.Contains(x.Id)).ToListAsync(ct);
        var byId = runs.ToDictionary(x => x.Id, StringComparer.Ordinal);
        foreach (var log in logs)
        {
            if (log.ArtifactKind != "audio-run" || log.ArtifactId == null || !byId.TryGetValue(log.ArtifactId, out var run)) continue;
            log.ArtifactStatus = McpInputBounds.ForAudit(run.Status, 32);
            if (run.ErrorMessage != null) log.ErrorMessage = run.ErrorMessage;
        }
    }

    private static object ToLogDto(McpCallLog l) => ToLogDto(l, null);

    private static object ToLogDto(McpCallLog l, string? authorizationScope, bool currentlyAuthorized = false)
    {
        var requestedScope = McpCallAuthorization.RequestedScope(l);
        var permissionDenied = McpCallAuthorization.WasScopeDenied(l, requestedScope);
        var (limitKind, deniedLimit) = McpReliefPolicy.Denial(l);
        return new
        {
            id = l.Id,
            authorizationScope,
            requestedScope,
            permissionDenied,
            currentlyAuthorized,
            limitKind,
            deniedLimit,
            keyId = l.KeyId,
            keyName = l.KeyName,
            toolName = l.ToolName,
            capability = l.Capability,
            status = l.Status,
            isWrite = l.IsWrite,
            deduplicated = l.Deduplicated,
            imageCount = l.ImageCount,
            // 原始状态码不发给这个页面：它是普通用户（access 权限）的页面，不是管理员诊断面。
            // 结果由 status 说，失败原因由 errorMessage 用人话说；状态码留在 mcp_call_logs 里备查。
            durationMs = l.DurationMs,
            argumentsPreview = l.ArgumentsPreview,
            errorMessage = permissionDenied ? "调用时客户端缺少所需权限。" : l.ErrorMessage,
            artifact = l.ArtifactKind == null && l.ArtifactUrl == null ? null : new
            {
                kind = l.ArtifactKind,
                id = l.ArtifactId,
                url = l.ArtifactUrl,
                title = l.ArtifactTitle,
                status = l.ArtifactStatus,
            },
            createdAt = l.CreatedAt,
        };
    }
}
