using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Alerts;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.KeyLoop;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Provisioning;
using PrdAgent.LlmGw.Security;

namespace PrdAgent.LlmGw.KeyPockets;

public sealed class PocketGroupsDataDto
{
    public List<PocketGroupItemDto> Items { get; set; } = new();
}

public sealed class PocketGroupItemDto
{
    public string Id { get; set; } = "";
    public string PlatformId { get; set; } = "";
    public string PlatformName { get; set; } = "";
    public string Name { get; set; } = "";
    public bool IsDefault { get; set; }
    public bool Enabled { get; set; } = true;
    public string? Remark { get; set; }
    public int? ActivePocketSlot { get; set; }
    public bool AllExhausted { get; set; }
    public int BoundModelCount { get; set; }
    public List<string> BoundModelNames { get; set; } = new();
    public List<PocketSlotItemDto> Pockets { get; set; } = new();
    public string? CreatedAt { get; set; }
    public string? UpdatedAt { get; set; }
}

public sealed class PocketSlotItemDto
{
    public int Slot { get; set; }
    public string RoleLabel { get; set; } = "";
    public string? Label { get; set; }
    public bool HasKey { get; set; }
    public string? KeyFingerprint { get; set; }
    public string RefillSchedule { get; set; } = "daily:10:00,18:00";
    public string RefillScheduleText { get; set; } = "";
    public int TimezoneOffsetMinutes { get; set; } = 480;
    public string State { get; set; } = "ready";
    public bool IsActiveCurrent { get; set; }
    public bool IsRefillDue { get; set; }
    public string? ExhaustedAt { get; set; }
    public string? NextRefillAt { get; set; }
    public string? LastRecoveredAt { get; set; }
    public string? LastErrorCode { get; set; }
    public string? LastErrorReason { get; set; }
}

public sealed class UpsertPocketGroupRequestDto
{
    public string? PlatformId { get; set; }
    public string? Name { get; set; }
    public bool IsDefault { get; set; }
    public bool Enabled { get; set; } = true;
    public string? Remark { get; set; }
    /// <summary>首次为上游建立口袋组时，允许 1 号主力口袋直接继承上游已保存的密钥而无需重新粘贴。</summary>
    public bool InheritPlatformKeyForSlot1 { get; set; }
    public List<UpsertPocketSlotInputDto>? Pockets { get; set; }
}

public sealed class UpsertPocketSlotInputDto
{
    public int Slot { get; set; }
    public string? Label { get; set; }
    public string? ApiKey { get; set; }
    public bool ClearKey { get; set; }
    public string? RefillSchedule { get; set; }
    public int? TimezoneOffsetMinutes { get; set; }
    public bool Enabled { get; set; } = true;
}

public sealed class RecoverPocketSlotResultDto
{
    public string PocketGroupId { get; set; } = "";
    public int Slot { get; set; }
    public bool Recovered { get; set; }
    public int? HttpStatus { get; set; }
    public long ElapsedMs { get; set; }
    public string Message { get; set; } = "";
    public string? Reason { get; set; }
    public string? Next { get; set; }
    public PocketGroupItemDto Group { get; set; } = new();
}

/// <summary>
/// 上游多额度口袋组（1主力 / 2超限 / 3兜底）管理、立即充值探测归位与后台财务充值时刻自动回血服务。
/// </summary>
public sealed class PocketGroupService
{
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, SemaphoreSlim> PlatformDefaultGates = new(StringComparer.Ordinal);
    private readonly IMongoDatabase _gatewayDb;
    private readonly IMongoDatabase _mapDb;
    private readonly IConfiguration _config;
    private readonly string _internalTenantId;
    private readonly UpstreamTestInvoker _invoker;
    private readonly BarkAlertConsoleService _barkService;
    private readonly ILogger<PocketGroupService> _logger;

    public PocketGroupService(
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        IConfiguration config,
        string internalTenantId,
        UpstreamTestInvoker invoker,
        BarkAlertConsoleService barkService,
        ILogger<PocketGroupService> logger)
    {
        _gatewayDb = gatewayDb;
        _mapDb = mapDb;
        _config = config;
        _internalTenantId = internalTenantId;
        _invoker = invoker;
        _barkService = barkService;
        _logger = logger;
    }

    private IMongoCollection<BsonDocument> PocketGroups => _gatewayDb.GetCollection<BsonDocument>(PocketSchedulePolicy.CollectionName);
    private IMongoCollection<BsonDocument> GwPlatforms => _gatewayDb.GetCollection<BsonDocument>("llmgw_platforms");
    private IMongoCollection<BsonDocument> MapPlatforms => _mapDb.GetCollection<BsonDocument>("llmplatforms");
    private IMongoCollection<BsonDocument> GwModels => _gatewayDb.GetCollection<BsonDocument>("llmgw_models");
    private IMongoCollection<BsonDocument> MapModels => _mapDb.GetCollection<BsonDocument>("llmmodels");
    private IMongoCollection<BsonDocument> Audits => _gatewayDb.GetCollection<BsonDocument>("llmgw_operation_audits");

    public async Task<PocketGroupsDataDto> ListAsync(HttpContext http, string? platformId, CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var revealFp = TenantAccess.HasPermission(http.User, LlmGwPermissions.ConfigWrite);
        var fb = Builders<BsonDocument>.Filter;
        var filter = fb.Eq("TenantId", access.TenantId);
        if (!string.IsNullOrWhiteSpace(platformId))
            filter &= fb.Eq("PlatformId", platformId.Trim());

        var groupDocs = await PocketGroups.Find(filter)
            .Sort(Builders<BsonDocument>.Sort.Descending("IsDefault").Ascending("CreatedAt"))
            .ToListAsync(ct);

        var platformMap = await LoadPlatformMapAsync(access.TenantId, ct);
        var modelDocs = await GwModels.Find(fb.Eq("TenantId", access.TenantId))
            .Project(Builders<BsonDocument>.Projection
                .Include("Name").Include("ModelName").Include("PlatformId")
                .Include("PocketGroupId").Include("ApiKeyEncrypted"))
            .ToListAsync(ct);

        var nowUtc = DateTime.UtcNow;
        var items = groupDocs
            .Select(doc => MapPocketGroup(doc, platformMap, modelDocs, revealFp, nowUtc))
            .ToList();

        return new PocketGroupsDataDto { Items = items };
    }

    public async Task<PocketGroupItemDto> CreateAsync(HttpContext http, UpsertPocketGroupRequestDto? body, CancellationToken ct)
    {
        if (body is null)
            throw new KeyLoopException("INVALID_INPUT", "请求体不能为空。", 400);

        var access = TenantAccess.GetRequired(http);
        var tenantId = access.TenantId;
        var platformId = (body.PlatformId ?? string.Empty).Trim();
        if (platformId.Length == 0)
            throw new KeyLoopException("INVALID_PLATFORM_ID", "缺少上游供应方 platformId。", 400);

        var platformMap = await LoadPlatformMapAsync(tenantId, ct);
        if (!platformMap.TryGetValue(platformId, out var platformDoc))
            throw new KeyLoopException("PLATFORM_NOT_FOUND", "上游供应方不存在或不属于当前租户。", 404);

        var name = (body.Name ?? string.Empty).Trim();
        if (name.Length is < 2 or > 80)
            throw new KeyLoopException("INVALID_NAME", "口袋组名称请填写 2 到 80 个字符（如「主力对话口袋组」）。", 400);
        var normalizedName = name.ToLowerInvariant();

        var existingForPlatform = await PocketGroups
            .Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("PlatformId", platformId)))
            .ToListAsync(ct);

        if (existingForPlatform.Any(x => string.Equals(x.AsNullableString("NameNormalized") ?? x.GetStringOrEmpty("Name").ToLowerInvariant(), normalizedName, StringComparison.Ordinal)))
            throw new KeyLoopException("DUPLICATE_POCKET_GROUP", $"该上游下已存在名为「{name}」的额度口袋组。", 409);

        var now = DateTime.UtcNow;
        var pocketArray = BuildPocketSlotsArray(
            body.Pockets,
            existingPocketsBySlot: null,
            inheritPlatformEncryptedKey: body.InheritPlatformKeyForSlot1 ? platformDoc.AsNullableString("ApiKeyEncrypted") : null,
            now);

        if (pocketArray.Count == 0 || !HasPrimarySlotKey(pocketArray))
            throw new KeyLoopException("PRIMARY_POCKET_REQUIRED", "1 号主力口袋必须配置有效通讯密钥。", 400);

        var platformGate = GetPlatformGate(tenantId, platformId);
        await platformGate.WaitAsync(ct);
        BsonDocument fresh;
        bool isDefault;
        var id = "pg-" + Guid.NewGuid().ToString("N")[..20];
        try
        {
            var latestForPlatform = await PocketGroups
                .Find(Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                    Builders<BsonDocument>.Filter.Eq("PlatformId", platformId)))
                .ToListAsync(ct);

            if (latestForPlatform.Any(x => string.Equals(x.AsNullableString("NameNormalized") ?? x.GetStringOrEmpty("Name").ToLowerInvariant(), normalizedName, StringComparison.Ordinal)))
                throw new KeyLoopException("DUPLICATE_POCKET_GROUP", $"该上游下已存在名为「{name}」的额度口袋组。", 409);

            isDefault = body.IsDefault || latestForPlatform.Count == 0;
            var doc = new BsonDocument
            {
                { "_id", id },
                { "TenantId", tenantId },
                { "PlatformId", platformId },
                { "Name", name },
                { "NameNormalized", normalizedName },
                { "IsDefault", isDefault },
                { "Enabled", body.Enabled },
                { "Remark", string.IsNullOrWhiteSpace(body.Remark) ? BsonNull.Value : body.Remark.Trim() },
                { "Pockets", pocketArray },
                { "CreatedAt", now },
                { "UpdatedAt", now },
            };

            await PocketGroups.InsertOneAsync(doc, cancellationToken: ct);
            await ReconcilePlatformSingleDefaultAsync(
                tenantId,
                platformId,
                explicitWinnerId: body.IsDefault ? id : null,
                preferOtherThanId: null,
                ct);
            fresh = await PocketGroups.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("_id", id))).FirstOrDefaultAsync(ct) ?? doc;
            isDefault = fresh.AsNullableBool("IsDefault") ?? isDefault;
        }
        finally
        {
            platformGate.Release();
        }

        await Audits.InsertOneAsync(new BsonDocument
        {
            { "_id", Guid.NewGuid().ToString("N") },
            { "TenantId", tenantId },
            { "Actor", access.Username },
            { "Action", "pocket_group.create" },
            { "TargetType", "llmgw_key_pocket_group" },
            { "TargetId", id },
            { "TargetName", name },
            { "Success", true },
            { "Changes", new BsonDocument
                {
                    { "platformId", platformId },
                    { "isDefault", isDefault },
                    { "pocketCount", pocketArray.Count },
                }
            },
            { "CreatedAt", now },
        }, cancellationToken: ct);

        var modelDocs = await GwModels.Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId)).ToListAsync(ct);
        return MapPocketGroup(fresh, platformMap, modelDocs, revealFp: true, now);
    }

    public async Task<PocketGroupItemDto> UpdateAsync(HttpContext http, string id, UpsertPocketGroupRequestDto? body, CancellationToken ct)
    {
        if (body is null)
            throw new KeyLoopException("INVALID_INPUT", "请求体不能为空。", 400);

        var access = TenantAccess.GetRequired(http);
        var tenantId = access.TenantId;
        var filter = Builders<BsonDocument>.Filter.And(
            Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
            Builders<BsonDocument>.Filter.Eq("_id", id));

        var existing = await PocketGroups.Find(filter).FirstOrDefaultAsync(ct);
        if (existing is null)
            throw new KeyLoopException("NOT_FOUND", "额度口袋组不存在。", 404);

        var platformId = existing.GetStringOrEmpty("PlatformId");
        var name = string.IsNullOrWhiteSpace(body.Name) ? existing.GetStringOrEmpty("Name") : body.Name.Trim();
        if (name.Length is < 2 or > 80)
            throw new KeyLoopException("INVALID_NAME", "口袋组名称请填写 2 到 80 个字符。", 400);
        var normalizedName = name.ToLowerInvariant();

        var duplicateConflict = await PocketGroups.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("PlatformId", platformId),
                Builders<BsonDocument>.Filter.Ne("_id", id),
                Builders<BsonDocument>.Filter.Eq("NameNormalized", normalizedName)))
            .AnyAsync(ct);
        if (duplicateConflict)
            throw new KeyLoopException("DUPLICATE_POCKET_GROUP", $"该上游下已存在名为「{name}」的额度口袋组。", 409);

        var platformGate = GetPlatformGate(tenantId, platformId);
        await platformGate.WaitAsync(ct);
        BsonDocument fresh;
        var savedPocketCount = 0;
        var now = DateTime.UtcNow;
        try
        {
            const int maxConcurrencyAttempts = 4;
            var updated = false;
            for (var attempt = 0; attempt < maxConcurrencyAttempts; attempt++)
            {
                var currentDoc = attempt == 0
                    ? (await PocketGroups.Find(filter).FirstOrDefaultAsync(ct) ?? existing)
                    : await PocketGroups.Find(filter).FirstOrDefaultAsync(ct);
                if (currentDoc is null)
                    throw new KeyLoopException("NOT_FOUND", "额度口袋组不存在。", 404);

                now = DateTime.UtcNow;
                var currentBySlot = ReadPocketDocsBySlot(currentDoc);
                var pocketArray = body.Pockets is not null
                    ? BuildPocketSlotsArray(body.Pockets, currentBySlot, inheritPlatformEncryptedKey: null, now)
                    : (currentDoc.TryGetValue("Pockets", out var pv) && pv.IsBsonArray ? pv.AsBsonArray : new BsonArray());

                if (pocketArray.Count == 0 || !HasPrimarySlotKey(pocketArray))
                    throw new KeyLoopException("PRIMARY_POCKET_REQUIRED", "1 号主力口袋必须保留有效通讯密钥。", 400);

                savedPocketCount = pocketArray.Count;
                var concurrencyFilter = currentDoc.TryGetValue("UpdatedAt", out var prevUpdatedAt)
                    ? Builders<BsonDocument>.Filter.And(filter, Builders<BsonDocument>.Filter.Eq("UpdatedAt", prevUpdatedAt))
                    : Builders<BsonDocument>.Filter.And(filter, Builders<BsonDocument>.Filter.Exists("UpdatedAt", false));

                var update = Builders<BsonDocument>.Update
                    .Set("Name", name)
                    .Set("NameNormalized", normalizedName)
                    .Set("IsDefault", body.IsDefault)
                    .Set("Enabled", body.Enabled)
                    .Set("Remark", string.IsNullOrWhiteSpace(body.Remark) ? (BsonValue)BsonNull.Value : body.Remark.Trim())
                    .Set("Pockets", pocketArray)
                    .Set("UpdatedAt", now);

                var res = await PocketGroups.UpdateOneAsync(concurrencyFilter, update, cancellationToken: ct);
                if (res.MatchedCount > 0)
                {
                    updated = true;
                    break;
                }
            }

            if (!updated)
                throw new KeyLoopException("CONCURRENT_MODIFICATION", "口袋组运行状态刚刚发生变化，请刷新后重试保存。", 409);

            await ReconcilePlatformSingleDefaultAsync(
                tenantId,
                platformId,
                explicitWinnerId: body.IsDefault ? id : null,
                preferOtherThanId: body.IsDefault ? null : id,
                ct);
            fresh = await PocketGroups.Find(filter).FirstOrDefaultAsync(ct) ?? existing;
        }
        finally
        {
            platformGate.Release();
        }

        await Audits.InsertOneAsync(new BsonDocument
        {
            { "_id", Guid.NewGuid().ToString("N") },
            { "TenantId", tenantId },
            { "Actor", access.Username },
            { "Action", "pocket_group.update" },
            { "TargetType", "llmgw_key_pocket_group" },
            { "TargetId", id },
            { "TargetName", name },
            { "Success", true },
            { "Changes", new BsonDocument
                {
                    { "isDefault", body.IsDefault },
                    { "enabled", body.Enabled },
                    { "pocketCount", savedPocketCount },
                }
            },
            { "CreatedAt", now },
        }, cancellationToken: ct);

        var platformMap = await LoadPlatformMapAsync(tenantId, ct);
        var modelDocs = await GwModels.Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId)).ToListAsync(ct);
        return MapPocketGroup(fresh, platformMap, modelDocs, revealFp: true, now);
    }

    public async Task<RecoverPocketSlotResultDto> RecoverSlotNowAsync(
        HttpContext http,
        string id,
        int slot,
        CancellationToken ct)
    {
        if (slot is < 1 or > PocketSchedulePolicy.MaxPockets)
            throw new KeyLoopException("INVALID_SLOT", $"口袋编号仅支持 1 ~ {PocketSchedulePolicy.MaxPockets}。", 400);

        var access = TenantAccess.GetRequired(http);
        var tenantId = access.TenantId;
        var filter = Builders<BsonDocument>.Filter.And(
            Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
            Builders<BsonDocument>.Filter.Eq("_id", id));

        var groupDoc = await PocketGroups.Find(filter).FirstOrDefaultAsync(ct);
        if (groupDoc is null)
            throw new KeyLoopException("NOT_FOUND", "额度口袋组不存在。", 404);

        var pocketsBySlot = ReadPocketDocsBySlot(groupDoc);
        if (!pocketsBySlot.TryGetValue(slot, out var pocketDoc))
            throw new KeyLoopException("SLOT_NOT_FOUND", $"该口袋组尚未配置 {slot} 号口袋。", 404);

        var initialState = (pocketDoc.AsNullableString("State") ?? "ready").Trim().ToLowerInvariant();
        if (initialState == "disabled")
            throw new KeyLoopException("SLOT_DISABLED", $"{slot} 号口袋当前处于停用状态，请先启用口袋后再执行恢复探测。", 409);

        var encrypted = pocketDoc.GetStringOrEmpty("ApiKeyEncrypted");
        var decResult = GwApiKeyCrypto.Decrypt(encrypted, _config);
        if (!decResult.Success || string.IsNullOrWhiteSpace(decResult.PlainText))
            throw new KeyLoopException("KEY_UNREADABLE", $"{slot} 号口袋密钥无法解开，请重新粘贴新密钥。", 409);

        var platformId = groupDoc.GetStringOrEmpty("PlatformId");
        var platformMap = await LoadPlatformMapAsync(tenantId, ct);
        if (!platformMap.TryGetValue(platformId, out var platformDoc))
            throw new KeyLoopException("PLATFORM_NOT_FOUND", "所属上游供应方不存在。", 404);

        var platformName = platformDoc.GetStringOrEmpty("Name");
        var testedFp = KeyLoopPolicy.ComputeSafeFingerprint(decResult.PlainText);
        var correlationId = "pkt-recover-" + Guid.NewGuid().ToString("N")[..16];

        var probe = await VerifyPocketQuotaRecoveryAsync(
            tenantId: tenantId,
            groupDoc: groupDoc,
            slot: slot,
            plainKey: decResult.PlainText,
            keyFingerprint: testedFp,
            platformDoc: platformDoc,
            correlationId: correlationId,
            timeoutSeconds: 15,
            ct: ct);

        var now = DateTime.UtcNow;
        var recovered = probe.QuotaConfirmed;
        var slotFilter = Builders<BsonDocument>.Filter.And(
            filter,
            Builders<BsonDocument>.Filter.ElemMatch(
                "Pockets",
                Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("Slot", slot),
                    Builders<BsonDocument>.Filter.Eq("ApiKeyEncrypted", encrypted),
                    Builders<BsonDocument>.Filter.Ne("State", "disabled"))));

        UpdateResult updateRes;
        if (recovered)
        {
            var recoverUpdate = Builders<BsonDocument>.Update
                .Set("Pockets.$.State", "ready")
                .Set("Pockets.$.ExhaustedAt", BsonNull.Value)
                .Set("Pockets.$.NextRefillAt", BsonNull.Value)
                .Unset("Pockets.$.RefillWorkerNextProbeAt")
                .Set("Pockets.$.LastRecoveredAt", now)
                .Set("Pockets.$.LastErrorCode", BsonNull.Value)
                .Set("Pockets.$.LastErrorReason", BsonNull.Value)
                .Set("UpdatedAt", now);
            updateRes = await PocketGroups.UpdateOneAsync(slotFilter, recoverUpdate, cancellationToken: ct);
            if (updateRes.MatchedCount > 0)
            {
                await _barkService.TryNotifyRefillRecoveredAsync(
                    tenantId, platformName, groupDoc.GetStringOrEmpty("Name"), slot, manualTrigger: true, ct);
            }
        }
        else if (probe.AuthOnlyWithoutInferenceModel)
        {
            // 上游鉴权连通，但该供应方暂无可用于低成本额度试调用的对话/向量型号：
            // 不提前把耗尽态标为 ready，而是把 NextRefillAt 设为当前时刻，交由下一次真实业务请求在首字节前无感试探额度并确认恢复。
            var armTrialUpdate = Builders<BsonDocument>.Update
                .Set("Pockets.$.NextRefillAt", now)
                .Set("Pockets.$.RefillWorkerNextProbeAt", now.AddHours(6))
                .Set("Pockets.$.LastErrorCode", "QUOTA_TRIAL_ARMED")
                .Set("Pockets.$.LastErrorReason", probe.Reason ?? probe.ShortText)
                .Set("UpdatedAt", now);
            updateRes = await PocketGroups.UpdateOneAsync(slotFilter, armTrialUpdate, cancellationToken: ct);
        }
        else
        {
            var failUpdate = Builders<BsonDocument>.Update
                .Set("Pockets.$.LastErrorCode", probe.FailureKind ?? $"HTTP_{probe.HttpStatus?.ToString() ?? "ERR"}")
                .Set("Pockets.$.LastErrorReason", probe.Reason ?? probe.ShortText)
                .Set("UpdatedAt", now);
            updateRes = await PocketGroups.UpdateOneAsync(slotFilter, failUpdate, cancellationToken: ct);
        }

        const string slotMutatedReason = "探测期间该口袋已被停用、移除或已更换密钥，未覆盖当前状态。";
        var slotMutated = updateRes.MatchedCount == 0;
        if (slotMutated)
        {
            recovered = false;
        }

        var auditReason = slotMutated
            ? (BsonValue)slotMutatedReason
            : recovered
                ? BsonNull.Value
                : (probe.Reason ?? probe.ShortText);

        await Audits.InsertOneAsync(new BsonDocument
        {
            { "_id", Guid.NewGuid().ToString("N") },
            { "TenantId", tenantId },
            { "Actor", access.Username },
            { "Action", "pocket_group.recover_slot" },
            { "TargetType", "llmgw_key_pocket_group" },
            { "TargetId", id },
            { "TargetName", $"{groupDoc.GetStringOrEmpty("Name")} #{slot}" },
            { "Success", recovered },
            { "Reason", auditReason },
            { "CreatedAt", now },
        }, cancellationToken: ct);

        var fresh = await PocketGroups.Find(filter).FirstOrDefaultAsync(ct) ?? groupDoc;
        var modelDocs = await GwModels.Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId)).ToListAsync(ct);

        return new RecoverPocketSlotResultDto
        {
            PocketGroupId = id,
            Slot = slot,
            Recovered = recovered,
            HttpStatus = probe.HttpStatus,
            ElapsedMs = probe.ElapsedMs,
            Message = slotMutated
                ? $"{PocketSchedulePolicy.PocketRoleLabel(slot)}{slotMutatedReason}"
                : recovered
                    ? $"{PocketSchedulePolicy.PocketRoleLabel(slot)}真实额度试调用通过，已立即恢复可用并归位。"
                    : probe.AuthOnlyWithoutInferenceModel
                        ? $"{PocketSchedulePolicy.PocketRoleLabel(slot)}鉴权已连通；因暂无对话/向量型号可用于零成本试调用，已开放下一次真实业务请求在首字节前自动核验额度并归位。"
                        : $"{PocketSchedulePolicy.PocketRoleLabel(slot)}额度探测仍未通过：{probe.ShortText}",
            Reason = slotMutated ? slotMutatedReason : probe.Reason,
            Next = slotMutated ? "请刷新口袋组面板确认该口袋最新状态后再试。" : probe.Next,
            Group = MapPocketGroup(fresh, platformMap, modelDocs, revealFp: true, now),
        };
    }

    public async Task<object> DeleteAsync(HttpContext http, string id, CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var tenantId = access.TenantId;
        var filter = Builders<BsonDocument>.Filter.And(
            Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
            Builders<BsonDocument>.Filter.Eq("_id", id));

        var existing = await PocketGroups.Find(filter).FirstOrDefaultAsync(ct);
        if (existing is null)
            throw new KeyLoopException("NOT_FOUND", "额度口袋组不存在。", 404);

        var boundModels = await GwModels.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("PocketGroupId", id)))
            .Project(Builders<BsonDocument>.Projection.Include("Name").Include("ModelName"))
            .ToListAsync(ct);

        if (boundModels.Count > 0)
        {
            var sample = string.Join("、", boundModels.Take(3).Select(m => m.AsNullableString("Name") ?? m.GetStringOrEmpty("ModelName")));
            throw new KeyLoopException(
                "POCKET_GROUP_IN_USE",
                $"仍有 {boundModels.Count} 个自定义/专属模型绑定在此口袋组（{sample}），请先在模型设置中改绑其他口袋组后再删除。",
                409);
        }

        var deletedPlatformId = existing.GetStringOrEmpty("PlatformId");
        var platformGate = GetPlatformGate(tenantId, deletedPlatformId);
        await platformGate.WaitAsync(ct);
        try
        {
            await PocketGroups.DeleteOneAsync(filter, ct);
            if (deletedPlatformId.Length > 0)
            {
                await ReconcilePlatformSingleDefaultAsync(
                    tenantId,
                    deletedPlatformId,
                    explicitWinnerId: null,
                    preferOtherThanId: id,
                    ct);
            }
        }
        finally
        {
            platformGate.Release();
        }
        await Audits.InsertOneAsync(new BsonDocument
        {
            { "_id", Guid.NewGuid().ToString("N") },
            { "TenantId", tenantId },
            { "Actor", access.Username },
            { "Action", "pocket_group.delete" },
            { "TargetType", "llmgw_key_pocket_group" },
            { "TargetId", id },
            { "TargetName", existing.GetStringOrEmpty("Name") },
            { "Success", true },
            { "CreatedAt", DateTime.UtcNow },
        }, cancellationToken: ct);

        return new { deleted = true, id };
    }

    public async Task ProbeDueRefillsOnceAsync(CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var fb = Builders<BsonDocument>.Filter;
        var duePocketElemFilter = fb.And(
            fb.Eq("State", "exhausted"),
            fb.Lte("NextRefillAt", now),
            fb.Or(
                fb.Exists("RefillWorkerNextProbeAt", false),
                fb.Eq("RefillWorkerNextProbeAt", BsonNull.Value),
                fb.Lte("RefillWorkerNextProbeAt", now)));
        var dueFilter = fb.And(
            fb.Eq("Enabled", true),
            fb.ElemMatch("Pockets", duePocketElemFilter),
            fb.Or(
                fb.Exists("RefillProbeLeaseUntil", false),
                fb.Eq("RefillProbeLeaseUntil", BsonNull.Value),
                fb.Lt("RefillProbeLeaseUntil", now)));

        var dueGroups = await PocketGroups.Find(dueFilter)
            .Sort(Builders<BsonDocument>.Sort
                .Ascending("RefillWorkerLastScannedAt")
                .Ascending("Pockets.NextRefillAt"))
            .Limit(25)
            .ToListAsync(ct);
        if (dueGroups.Count == 0) return;

        foreach (var snapshot in dueGroups)
        {
            ct.ThrowIfCancellationRequested();
            var tenantId = snapshot.GetStringOrEmpty("TenantId");
            var groupId = snapshot.GetStringOrEmpty("_id");
            var platformId = snapshot.GetStringOrEmpty("PlatformId");
            if (groupId.Length == 0) continue;

            var leaseUntil = DateTime.UtcNow.AddSeconds(55);
            var claimed = await PocketGroups.FindOneAndUpdateAsync(
                fb.And(dueFilter, fb.Eq("_id", groupId)),
                Builders<BsonDocument>.Update
                    .Set("RefillProbeLeaseUntil", leaseUntil)
                    .Set("RefillWorkerLastScannedAt", now),
                new FindOneAndUpdateOptions<BsonDocument> { ReturnDocument = ReturnDocument.After },
                ct);
            if (claimed is null) continue;

            try
            {
                var groupName = claimed.GetStringOrEmpty("Name");
                if (tenantId.Length == 0 || platformId.Length == 0)
                {
                    await SnoozeDuePocketsInGroupAsync(claimed, now, now.AddMinutes(30), "INVALID_GROUP_META", "口袋组缺少租户或供应方元数据，延后复探。");
                    continue;
                }

                var platformMap = await LoadPlatformMapAsync(tenantId, ct);
                if (!platformMap.TryGetValue(platformId, out var platformDoc))
                {
                    await SnoozeDuePocketsInGroupAsync(claimed, now, now.AddMinutes(30), "PLATFORM_NOT_FOUND", "所属上游供应方不存在，延后自动复探。");
                    continue;
                }
                if (platformDoc.AsNullableBool("Enabled") == false)
                {
                    await SnoozeDuePocketsInGroupAsync(claimed, now, now.AddMinutes(15), "PLATFORM_DISABLED", "所属上游供应方当前已停用，延后自动复探。");
                    continue;
                }

                var platformName = platformDoc.GetStringOrEmpty("Name");

                foreach (var (slot, pocketDoc) in ReadPocketDocsBySlot(claimed).OrderBy(k => k.Key))
                {
                    var state = (pocketDoc.AsNullableString("State") ?? "ready").Trim().ToLowerInvariant();
                    var nextRefill = pocketDoc.AsNullableUtcDateTime("NextRefillAt");
                    var workerNextProbe = pocketDoc.AsNullableUtcDateTime("RefillWorkerNextProbeAt");
                    if (state != "exhausted" || !nextRefill.HasValue || nextRefill.Value > now)
                        continue;
                    if (workerNextProbe.HasValue && workerNextProbe.Value > now)
                        continue;

                    var initialState = (pocketDoc.AsNullableString("State") ?? "ready").Trim().ToLowerInvariant();
        if (initialState == "disabled")
            throw new KeyLoopException("SLOT_DISABLED", $"{slot} 号口袋当前处于停用状态，请先启用口袋后再执行恢复探测。", 409);

        var encrypted = pocketDoc.GetStringOrEmpty("ApiKeyEncrypted");
                    var slotFilter = fb.And(
                        fb.Eq("TenantId", tenantId),
                        fb.Eq("_id", groupId),
                        fb.ElemMatch(
                            "Pockets",
                            fb.And(
                                fb.Eq("Slot", slot),
                                fb.Eq("State", "exhausted"),
                                fb.Eq("ApiKeyEncrypted", encrypted))));

                    var decResult = GwApiKeyCrypto.Decrypt(encrypted, _config);
                    if (!decResult.Success || string.IsNullOrWhiteSpace(decResult.PlainText))
                    {
                        await PocketGroups.UpdateOneAsync(
                            slotFilter,
                            Builders<BsonDocument>.Update
                                .Set("Pockets.$.NextRefillAt", DateTime.UtcNow.AddMinutes(30))
                                .Set("Pockets.$.LastErrorCode", "KEY_UNREADABLE")
                                .Set("Pockets.$.LastErrorReason", "口袋密钥无法解密，延后自动复探。")
                                .Set("UpdatedAt", DateTime.UtcNow),
                            cancellationToken: ct);
                        continue;
                    }

                    var testedFp = KeyLoopPolicy.ComputeSafeFingerprint(decResult.PlainText);
                    var probe = await VerifyPocketQuotaRecoveryAsync(
                        tenantId: tenantId,
                        groupDoc: claimed,
                        slot: slot,
                        plainKey: decResult.PlainText,
                        keyFingerprint: testedFp,
                        platformDoc: platformDoc,
                        correlationId: "pkt-auto-" + Guid.NewGuid().ToString("N")[..16],
                        timeoutSeconds: 12,
                        ct: ct);

                    if (probe.QuotaConfirmed)
                    {
                        var updateRes = await PocketGroups.UpdateOneAsync(
                            slotFilter,
                            Builders<BsonDocument>.Update
                                .Set("Pockets.$.State", "ready")
                                .Set("Pockets.$.ExhaustedAt", BsonNull.Value)
                                .Set("Pockets.$.NextRefillAt", BsonNull.Value)
                                .Unset("Pockets.$.RefillWorkerNextProbeAt")
                                .Set("Pockets.$.LastRecoveredAt", DateTime.UtcNow)
                                .Set("Pockets.$.LastErrorCode", BsonNull.Value)
                                .Set("Pockets.$.LastErrorReason", BsonNull.Value)
                                .Set("UpdatedAt", DateTime.UtcNow),
                            cancellationToken: ct);

                        if (updateRes.MatchedCount > 0)
                        {
                            _logger.LogInformation(
                                "[PocketRefillWorker] {Platform} 口袋组 {Group} 的 {Slot} 号口袋到达财务充值时间并通过真实额度探测，已自动归位",
                                platformName, groupName, slot);

                            await _barkService.TryNotifyRefillRecoveredAsync(
                                tenantId, platformName, groupName, slot, manualTrigger: false, ct);
                        }
                    }
                    else if (probe.AuthOnlyWithoutInferenceModel)
                    {
                        // 暂无对话/向量型号可低成本探测真实余额：保留 NextRefillAt <= now 供数据面下一次真实请求首字节前无感试探，同时延后后台巡检防止重复空跑。
                        await PocketGroups.UpdateOneAsync(
                            slotFilter,
                            Builders<BsonDocument>.Update
                                .Set("Pockets.$.RefillWorkerNextProbeAt", DateTime.UtcNow.AddHours(6))
                                .Set("Pockets.$.LastErrorCode", "QUOTA_TRIAL_ARMED")
                                .Set("Pockets.$.LastErrorReason", probe.Reason ?? probe.ShortText)
                                .Set("UpdatedAt", DateTime.UtcNow),
                            cancellationToken: ct);
                    }
                    else
                    {
                        // 若财务延迟充值或推理仍因额度/鉴权失败，延后 15 分钟再自动复探，避免每分钟高频打扰上游。
                        var retryAt = DateTime.UtcNow.AddMinutes(15);
                        await PocketGroups.UpdateOneAsync(
                            slotFilter,
                            Builders<BsonDocument>.Update
                                .Set("Pockets.$.NextRefillAt", retryAt)
                                .Set("Pockets.$.LastErrorCode", probe.FailureKind ?? $"HTTP_{probe.HttpStatus?.ToString() ?? "ERR"}")
                                .Set("Pockets.$.LastErrorReason", probe.Reason ?? probe.ShortText)
                                .Set("UpdatedAt", DateTime.UtcNow),
                            cancellationToken: ct);
                    }
                }
            }
            finally
            {
                await PocketGroups.UpdateOneAsync(
                    fb.And(fb.Eq("_id", groupId), fb.Eq("RefillProbeLeaseUntil", leaseUntil)),
                    Builders<BsonDocument>.Update.Unset("RefillProbeLeaseUntil"),
                    cancellationToken: CancellationToken.None);
            }
        }
    }

    private static string NewPocketKeyVersion()
        => "kv-" + Guid.NewGuid().ToString("N")[..16];

    private static string? ComputeFallbackKeyVersion(string? encrypted)
    {
        if (string.IsNullOrWhiteSpace(encrypted))
            return null;
        var hash = System.Security.Cryptography.SHA256.HashData(
            System.Text.Encoding.UTF8.GetBytes(encrypted));
        return "enc:" + Convert.ToHexString(hash).ToLowerInvariant()[..24];
    }

    private BsonArray BuildPocketSlotsArray(
        List<UpsertPocketSlotInputDto>? inputs,
        Dictionary<int, BsonDocument>? existingPocketsBySlot,
        string? inheritPlatformEncryptedKey,
        DateTime now)
    {
        var arr = new BsonArray();
        if (inputs is null || inputs.Count == 0)
        {
            if (!string.IsNullOrWhiteSpace(inheritPlatformEncryptedKey))
            {
                var dec = GwApiKeyCrypto.Decrypt(inheritPlatformEncryptedKey, _config);
                var fp = dec.Success ? KeyLoopPolicy.ComputeSafeFingerprint(dec.PlainText) : null;
                arr.Add(new BsonDocument
                {
                    { "Slot", 1 },
                    { "Label", "主力结算卡" },
                    { "ApiKeyEncrypted", inheritPlatformEncryptedKey },
                    { "KeyFingerprint", fp is not null ? (BsonValue)fp : BsonNull.Value },
                    { "KeyVersion", NewPocketKeyVersion() },
                    { "RefillSchedule", "daily:10:00,18:00" },
                    { "TimezoneOffsetMinutes", 480 },
                    { "State", "ready" },
                });
            }
            return arr;
        }

        var seenSlots = new HashSet<int>();
        foreach (var input in inputs.OrderBy(x => x.Slot))
        {
            if (input.Slot is < 1 or > PocketSchedulePolicy.MaxPockets)
                throw new KeyLoopException("INVALID_SLOT", $"每个额度口袋组最多支持 {PocketSchedulePolicy.MaxPockets} 个口袋（槽位 1 ~ {PocketSchedulePolicy.MaxPockets}）。", 400);
            if (!seenSlots.Add(input.Slot))
                throw new KeyLoopException("DUPLICATE_SLOT", $"口袋槽位 {input.Slot} 重复提交。", 400);
            if (input.ClearKey)
                continue;

            var schedule = PocketSchedulePolicy.NormalizeSchedule(input.RefillSchedule);
            var tzOffset = Math.Clamp(input.TimezoneOffsetMinutes ?? 480, -720, 840);
            var rawKey = (input.ApiKey ?? string.Empty).Trim();
            var hasExisting = existingPocketsBySlot is not null && existingPocketsBySlot.TryGetValue(input.Slot, out var prevDoc);

            string? encrypted = null;
            string? fingerprint = null;
            string? keyVersion = null;
            string state = input.Enabled ? "ready" : "disabled";
            DateTime? exhaustedAt = null;
            DateTime? nextRefillAt = null;
            DateTime? refillWorkerNextProbeAt = null;
            DateTime? lastRecoveredAt = null;
            string? lastErrorCode = null;
            string? lastErrorReason = null;

            if (rawKey.Length > 0)
            {
                try
                {
                    encrypted = GwApiKeyCrypto.Encrypt(rawKey, _config);
                }
                catch (InvalidOperationException ex)
                {
                    throw new KeyLoopException("API_KEY_CRYPTO_NOT_READY", ex.Message, 500);
                }
                fingerprint = KeyLoopPolicy.ComputeSafeFingerprint(rawKey);
                keyVersion = NewPocketKeyVersion();
                // 换入新卡密钥后若启用则立即进入 ready 状态
                state = input.Enabled ? "ready" : "disabled";
            }
            else if (hasExisting)
            {
                var prev = existingPocketsBySlot![input.Slot];
                encrypted = prev.AsNullableString("ApiKeyEncrypted");
                var dec = GwApiKeyCrypto.Decrypt(encrypted, _config);
                fingerprint = dec.Success
                    ? KeyLoopPolicy.ComputeSafeFingerprint(dec.PlainText)
                    : prev.AsNullableString("KeyFingerprint");
                keyVersion = prev.AsNullableString("KeyVersion") ?? ComputeFallbackKeyVersion(encrypted);
                var prevState = (prev.AsNullableString("State") ?? "ready").Trim().ToLowerInvariant();
                if (!input.Enabled)
                {
                    state = "disabled";
                }
                else if (prevState == "exhausted")
                {
                    state = "exhausted";
                    exhaustedAt = prev.AsNullableUtcDateTime("ExhaustedAt") ?? now;
                    var prevSched = prev.AsNullableString("RefillSchedule");
                    var sameSched = string.Equals(prevSched, schedule, StringComparison.OrdinalIgnoreCase);
                    nextRefillAt = sameSched
                        ? (prev.AsNullableUtcDateTime("NextRefillAt") ?? PocketSchedulePolicy.ComputeNextRefillUtc(schedule, tzOffset, now))
                        : PocketSchedulePolicy.ComputeNextRefillUtc(schedule, tzOffset, now);
                    if (sameSched)
                    {
                        refillWorkerNextProbeAt = prev.AsNullableUtcDateTime("RefillWorkerNextProbeAt");
                    }
                    lastErrorCode = prev.AsNullableString("LastErrorCode");
                    lastErrorReason = prev.AsNullableString("LastErrorReason");
                }
                else
                {
                    state = "ready";
                }
                lastRecoveredAt = prev.AsNullableUtcDateTime("LastRecoveredAt");
            }
            else if (input.Slot == 1 && !string.IsNullOrWhiteSpace(inheritPlatformEncryptedKey))
            {
                encrypted = inheritPlatformEncryptedKey;
                var dec = GwApiKeyCrypto.Decrypt(encrypted, _config);
                fingerprint = dec.Success ? KeyLoopPolicy.ComputeSafeFingerprint(dec.PlainText) : null;
                keyVersion = NewPocketKeyVersion();
                state = input.Enabled ? "ready" : "disabled";
            }

            if (string.IsNullOrWhiteSpace(encrypted))
                continue;

            var slotDoc = new BsonDocument
            {
                { "Slot", input.Slot },
                { "Label", string.IsNullOrWhiteSpace(input.Label) ? BsonNull.Value : input.Label.Trim() },
                { "ApiKeyEncrypted", encrypted },
                { "KeyFingerprint", fingerprint is not null ? (BsonValue)fingerprint : BsonNull.Value },
                { "KeyVersion", keyVersion is not null ? (BsonValue)keyVersion : BsonNull.Value },
                { "RefillSchedule", schedule },
                { "TimezoneOffsetMinutes", tzOffset },
                { "State", state },
                { "ExhaustedAt", exhaustedAt.HasValue ? (BsonValue)exhaustedAt.Value : BsonNull.Value },
                { "NextRefillAt", nextRefillAt.HasValue ? (BsonValue)nextRefillAt.Value : BsonNull.Value },
                { "LastRecoveredAt", lastRecoveredAt.HasValue ? (BsonValue)lastRecoveredAt.Value : BsonNull.Value },
                { "LastErrorCode", lastErrorCode is not null ? (BsonValue)lastErrorCode : BsonNull.Value },
                { "LastErrorReason", lastErrorReason is not null ? (BsonValue)lastErrorReason : BsonNull.Value },
            };
            if (refillWorkerNextProbeAt.HasValue)
            {
                slotDoc["RefillWorkerNextProbeAt"] = refillWorkerNextProbeAt.Value;
            }
            arr.Add(slotDoc);
        }

        return arr;
    }

    private PocketGroupItemDto MapPocketGroup(
        BsonDocument doc,
        Dictionary<string, BsonDocument> platformMap,
        List<BsonDocument> modelDocs,
        bool revealFp,
        DateTime nowUtc)
    {
        var id = doc.GetStringOrEmpty("_id");
        var platformId = doc.GetStringOrEmpty("PlatformId");
        var isDefault = doc.AsNullableBool("IsDefault") ?? false;
        var enabled = doc.AsNullableBool("Enabled") ?? true;
        var platformName = platformMap.TryGetValue(platformId, out var pDoc)
            ? pDoc.GetStringOrEmpty("Name")
            : platformId;

        var boundModels = modelDocs
            .Where(m =>
            {
                if (!string.Equals(m.AsNullableString("PlatformId"), platformId, StringComparison.Ordinal))
                    return false;
                var pgId = m.AsNullableString("PocketGroupId");
                if (!string.IsNullOrWhiteSpace(pgId))
                    return string.Equals(pgId, id, StringComparison.Ordinal);
                return isDefault && string.IsNullOrWhiteSpace(m.AsNullableString("ApiKeyEncrypted"));
            })
            .Select(m => m.AsNullableString("Name") ?? m.GetStringOrEmpty("ModelName"))
            .Where(n => n.Length > 0)
            .Distinct(StringComparer.Ordinal)
            .OrderBy(n => n, StringComparer.Ordinal)
            .ToList();

        var pocketDocs = ReadPocketDocsBySlot(doc).Values.OrderBy(p => p.AsNullableInt("Slot") ?? 1).ToList();
        int? activeSlot = null;
        var slots = new List<PocketSlotItemDto>(pocketDocs.Count);

        foreach (var p in pocketDocs)
        {
            var slot = p.AsNullableInt("Slot") ?? 1;
            var encrypted = p.AsNullableString("ApiKeyEncrypted");
            var state = (p.AsNullableString("State") ?? "ready").Trim().ToLowerInvariant();
            var nextRefill = p.AsNullableUtcDateTime("NextRefillAt");
            var isTrial = false;
            var eligible = enabled && PocketSchedulePolicy.IsPocketEligible(slot, encrypted, state, nextRefill, nowUtc, out isTrial);
            if (eligible && !activeSlot.HasValue)
                activeSlot = slot;

            string? fp = null;
            if (revealFp && !string.IsNullOrWhiteSpace(encrypted))
            {
                var decResult = GwApiKeyCrypto.Decrypt(encrypted, _config);
                fp = decResult.Success
                    ? KeyLoopPolicy.ComputeSafeFingerprint(decResult.PlainText)
                    : p.AsNullableString("KeyFingerprint");
            }

            var sched = p.AsNullableString("RefillSchedule") ?? "daily:10:00,18:00";
            slots.Add(new PocketSlotItemDto
            {
                Slot = slot,
                RoleLabel = PocketSchedulePolicy.PocketRoleLabel(slot),
                Label = p.AsNullableString("Label"),
                HasKey = !string.IsNullOrWhiteSpace(encrypted),
                KeyFingerprint = fp,
                RefillSchedule = sched,
                RefillScheduleText = PocketSchedulePolicy.DescribeSchedule(sched),
                TimezoneOffsetMinutes = p.AsNullableInt("TimezoneOffsetMinutes") ?? 480,
                State = state,
                IsActiveCurrent = activeSlot == slot && eligible,
                IsRefillDue = isTrial,
                ExhaustedAt = p.AsNullableUtcDateTime("ExhaustedAt").ToIso(),
                NextRefillAt = nextRefill.ToIso(),
                LastRecoveredAt = p.AsNullableUtcDateTime("LastRecoveredAt").ToIso(),
                LastErrorCode = p.AsNullableString("LastErrorCode"),
                LastErrorReason = p.AsNullableString("LastErrorReason"),
            });
        }

        return new PocketGroupItemDto
        {
            Id = id,
            PlatformId = platformId,
            PlatformName = platformName,
            Name = doc.GetStringOrEmpty("Name"),
            IsDefault = isDefault,
            Enabled = enabled,
            Remark = doc.AsNullableString("Remark"),
            ActivePocketSlot = activeSlot,
            AllExhausted = enabled && slots.Count > 0 && !activeSlot.HasValue,
            BoundModelCount = boundModels.Count,
            BoundModelNames = boundModels.Take(10).ToList(),
            Pockets = slots,
            CreatedAt = doc.AsNullableUtcDateTime("CreatedAt").ToIso(),
            UpdatedAt = doc.AsNullableUtcDateTime("UpdatedAt").ToIso(),
        };
    }

    private static Dictionary<int, BsonDocument> ReadPocketDocsBySlot(BsonDocument groupDoc)
    {
        var dict = new Dictionary<int, BsonDocument>();
        if (!groupDoc.TryGetValue("Pockets", out var pv) || !pv.IsBsonArray) return dict;
        foreach (var item in pv.AsBsonArray.Where(x => x.IsBsonDocument).Select(x => x.AsBsonDocument))
        {
            var slot = item.AsNullableInt("Slot") ?? 0;
            if (slot is >= 1 and <= PocketSchedulePolicy.MaxPockets)
                dict[slot] = item;
        }
        return dict;
    }

    private async Task<Dictionary<string, BsonDocument>> LoadPlatformMapAsync(string tenantId, CancellationToken ct)
    {
        var gwDocs = await GwPlatforms.Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId)).ToListAsync(ct);
        var dict = new Dictionary<string, BsonDocument>(StringComparer.Ordinal);
        foreach (var d in gwDocs)
        {
            var id = d.GetStringOrEmpty("_id");
            if (id.Length > 0) dict[id] = d;
        }
        if (string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal))
        {
            var mapDocs = await MapPlatforms.Find(FilterDefinition<BsonDocument>.Empty).ToListAsync(ct);
            foreach (var d in mapDocs)
            {
                var id = d.GetStringOrEmpty("_id");
                if (id.Length > 0 && !dict.ContainsKey(id)) dict[id] = d;
            }
        }
        return dict;
    }

    private sealed record PocketQuotaRecoveryProbeResult(
        bool QuotaConfirmed,
        bool AuthOnlyWithoutInferenceModel,
        int? HttpStatus,
        long ElapsedMs,
        string? FailureKind,
        string ShortText,
        string? Reason,
        string? Next);

    private static bool HasPrimarySlotKey(BsonArray pocketArray)
    {
        return pocketArray
            .Where(x => x.IsBsonDocument)
            .Select(x => x.AsBsonDocument)
            .Any(p => (p.AsNullableInt("Slot") ?? 0) == 1
                      && !string.IsNullOrWhiteSpace(p.AsNullableString("ApiKeyEncrypted")));
    }

    private static SemaphoreSlim GetPlatformGate(string tenantId, string platformId)
        => PlatformDefaultGates.GetOrAdd($"{tenantId}::{platformId}", _ => new SemaphoreSlim(1, 1));

    private async Task ReconcilePlatformSingleDefaultAsync(
        string tenantId,
        string platformId,
        string? explicitWinnerId,
        string? preferOtherThanId,
        CancellationToken ct)
    {
        var groups = await PocketGroups
            .Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("PlatformId", platformId)))
            .ToListAsync(ct);

        if (groups.Count == 0)
            return;

        var winner = (!string.IsNullOrWhiteSpace(explicitWinnerId)
                ? groups.FirstOrDefault(g => string.Equals(g.GetStringOrEmpty("_id"), explicitWinnerId, StringComparison.Ordinal))
                : null)
            ?? groups
                .Where(g => g.AsNullableBool("IsDefault") == true)
                .OrderBy(g => g.AsNullableUtcDateTime("CreatedAt") ?? DateTime.MaxValue)
                .ThenBy(g => g.GetStringOrEmpty("_id"), StringComparer.Ordinal)
                .FirstOrDefault()
            ?? groups
                .Where(g => !string.Equals(g.GetStringOrEmpty("_id"), preferOtherThanId, StringComparison.Ordinal)
                            && (g.AsNullableBool("Enabled") ?? true))
                .OrderBy(g => g.AsNullableUtcDateTime("CreatedAt") ?? DateTime.MaxValue)
                .ThenBy(g => g.GetStringOrEmpty("_id"), StringComparer.Ordinal)
                .FirstOrDefault()
            ?? groups
                .Where(g => !string.Equals(g.GetStringOrEmpty("_id"), preferOtherThanId, StringComparison.Ordinal))
                .OrderBy(g => g.AsNullableUtcDateTime("CreatedAt") ?? DateTime.MaxValue)
                .ThenBy(g => g.GetStringOrEmpty("_id"), StringComparer.Ordinal)
                .FirstOrDefault()
            ?? groups
                .OrderBy(g => g.AsNullableUtcDateTime("CreatedAt") ?? DateTime.MaxValue)
                .ThenBy(g => g.GetStringOrEmpty("_id"), StringComparer.Ordinal)
                .First();

        var winnerId = winner.GetStringOrEmpty("_id");
        if (winnerId.Length == 0) return;

        if (winner.AsNullableBool("IsDefault") != true)
        {
            await PocketGroups.UpdateOneAsync(
                Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                    Builders<BsonDocument>.Filter.Eq("_id", winnerId)),
                Builders<BsonDocument>.Update
                    .Set("IsDefault", true)
                    .Set("UpdatedAt", DateTime.UtcNow),
                cancellationToken: ct);
        }

        await PocketGroups.UpdateManyAsync(
            Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("PlatformId", platformId),
                Builders<BsonDocument>.Filter.Ne("_id", winnerId),
                Builders<BsonDocument>.Filter.Eq("IsDefault", true)),
            Builders<BsonDocument>.Update.Set("IsDefault", false),
            cancellationToken: ct);

        // 跨副本并发收敛兜底：若另一控制台副本恰好交叉清除了本次 winner，
        // 所有副本按同一无状态确定性排序（Enabled 降序 -> CreatedAt 升序 -> _id 升序）只做单文档置 true、不再二次清除，确保绝不出现零默认组。
        var stillHasDefault = await PocketGroups
            .Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("PlatformId", platformId),
                Builders<BsonDocument>.Filter.Eq("IsDefault", true)))
            .AnyAsync(ct);
        if (!stillHasDefault)
        {
            var latestGroups = await PocketGroups
                .Find(Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                    Builders<BsonDocument>.Filter.Eq("PlatformId", platformId)))
                .ToListAsync(ct);
            var canonical = latestGroups
                .OrderByDescending(g => g.AsNullableBool("Enabled") ?? true)
                .ThenBy(g => g.AsNullableUtcDateTime("CreatedAt") ?? DateTime.MaxValue)
                .ThenBy(g => g.GetStringOrEmpty("_id"), StringComparer.Ordinal)
                .FirstOrDefault();
            var canonicalId = canonical?.GetStringOrEmpty("_id") ?? string.Empty;
            if (canonicalId.Length > 0)
            {
                await PocketGroups.UpdateOneAsync(
                    Builders<BsonDocument>.Filter.And(
                        Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                        Builders<BsonDocument>.Filter.Eq("_id", canonicalId)),
                    Builders<BsonDocument>.Update
                        .Set("IsDefault", true)
                        .Set("UpdatedAt", DateTime.UtcNow),
                    cancellationToken: ct);
            }
        }
    }

    private async Task SnoozeDuePocketsInGroupAsync(
        BsonDocument groupDoc,
        DateTime now,
        DateTime retryAt,
        string errorCode,
        string errorReason)
    {
        var groupId = groupDoc.GetStringOrEmpty("_id");
        if (groupId.Length == 0) return;
        foreach (var (slot, pocketDoc) in ReadPocketDocsBySlot(groupDoc))
        {
            var state = (pocketDoc.AsNullableString("State") ?? "ready").Trim().ToLowerInvariant();
            var nextRefill = pocketDoc.AsNullableUtcDateTime("NextRefillAt");
            if (state != "exhausted" || !nextRefill.HasValue || nextRefill.Value > now)
                continue;

            await PocketGroups.UpdateOneAsync(
                Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("_id", groupId),
                    Builders<BsonDocument>.Filter.ElemMatch(
                        "Pockets",
                        Builders<BsonDocument>.Filter.And(
                            Builders<BsonDocument>.Filter.Eq("Slot", slot),
                            Builders<BsonDocument>.Filter.Eq("State", "exhausted")))),
                Builders<BsonDocument>.Update
                    .Set("Pockets.$.NextRefillAt", retryAt)
                    .Set("Pockets.$.LastErrorCode", errorCode)
                    .Set("Pockets.$.LastErrorReason", errorReason)
                    .Set("UpdatedAt", DateTime.UtcNow),
                cancellationToken: CancellationToken.None);
        }
    }

    private async Task<PocketQuotaRecoveryProbeResult> VerifyPocketQuotaRecoveryAsync(
        string tenantId,
        BsonDocument groupDoc,
        int slot,
        string plainKey,
        string? keyFingerprint,
        BsonDocument platformDoc,
        string correlationId,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var groupId = groupDoc.GetStringOrEmpty("_id");
        var platformId = groupDoc.GetStringOrEmpty("PlatformId");
        var isDefaultGroup = groupDoc.AsNullableBool("IsDefault") ?? false;
        var platformName = platformDoc.GetStringOrEmpty("Name");
        var baseUrl = platformDoc.GetStringOrEmpty("ApiUrl");
        var platformType = platformDoc.AsNullableString("PlatformType") ?? "openai";

        var probeModel = await TryFindQuotaProbeModelAsync(tenantId, platformId, groupId, isDefaultGroup, ct);
        if (probeModel is not null)
        {
            var modelId = probeModel.GetStringOrEmpty("_id");
            var upstreamModel = probeModel.GetStringOrEmpty("ModelName");
            var modelBaseUrl = probeModel.AsNullableString("ApiUrl") ?? baseUrl;
            var modelProto = probeModel.AsNullableString("Protocol") ?? platformType;

            var target = new ResolvedInvokeTarget(
                TenantId: tenantId,
                TargetType: "model",
                TargetId: modelId,
                TargetName: upstreamModel,
                ProviderName: platformName,
                PlatformId: platformId,
                Protocol: modelProto,
                BaseUrl: modelBaseUrl,
                EndpointPath: null,
                UpstreamModelId: upstreamModel,
                PlainApiKey: plainKey,
                KeyFingerprint: keyFingerprint ?? string.Empty,
                ProxyOwnerDoc: platformDoc,
                ModelDoc: probeModel);

            var invoke = await _invoker.InvokeMinimalModelProbeAsync(
                target: target,
                correlationId: correlationId,
                requestPurpose: KeyLoopConstants.PurposeKeyVerification,
                writeRequestLog: false,
                timeoutSeconds: timeoutSeconds,
                ct: ct);

            return new PocketQuotaRecoveryProbeResult(
                QuotaConfirmed: invoke.Passed,
                AuthOnlyWithoutInferenceModel: false,
                HttpStatus: invoke.HttpStatus,
                ElapsedMs: invoke.ElapsedMs,
                FailureKind: invoke.FailureKind,
                ShortText: invoke.Passed ? "额度已恢复" : (invoke.Reason ?? invoke.FailureKind ?? "试调用未通过"),
                Reason: invoke.Reason,
                Next: invoke.Next);
        }

        var authProbe = await _invoker.VerifyAuthAndModelsAsync(
            tenantId: tenantId,
            correlationId: correlationId,
            targetType: "pocket_group",
            targetId: $"{groupId}:slot{slot}",
            serviceName: $"{platformName} ({PocketSchedulePolicy.PocketRoleLabel(slot)})",
            protocolOrType: platformType,
            baseUrl: baseUrl,
            plainKey: plainKey,
            proxyOwnerDoc: platformDoc,
            exchangeAuthScheme: null,
            exchangeModelHint: null,
            timeoutSeconds: timeoutSeconds,
            ct: ct);

        if (authProbe.Connected && authProbe.AuthPassed)
        {
            return new PocketQuotaRecoveryProbeResult(
                QuotaConfirmed: false,
                AuthOnlyWithoutInferenceModel: true,
                HttpStatus: authProbe.HttpStatus,
                ElapsedMs: authProbe.ElapsedMs,
                FailureKind: "QUOTA_TRIAL_ARMED",
                ShortText: "鉴权已通，待真实请求核验额度",
                Reason: "该供应方下暂无可用于低成本试调用的对话或向量型号，已开放下一次真实业务请求在首字节前自动核验额度。",
                Next: "发起一次真实请求即可自动核验并完成恢复归位；或在该上游登记一个对话/向量型号后重新点击恢复探测。");
        }

        return new PocketQuotaRecoveryProbeResult(
            QuotaConfirmed: false,
            AuthOnlyWithoutInferenceModel: false,
            HttpStatus: authProbe.HttpStatus,
            ElapsedMs: authProbe.ElapsedMs,
            FailureKind: authProbe.FailureKind,
            ShortText: authProbe.ShortText,
            Reason: authProbe.Reason,
            Next: authProbe.Next);
    }

    private async Task<BsonDocument?> TryFindQuotaProbeModelAsync(
        string tenantId,
        string platformId,
        string groupId,
        bool isDefaultGroup,
        CancellationToken ct)
    {
        var gwModels = await GwModels.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("PlatformId", platformId)))
            .ToListAsync(ct);

        var candidates = new List<BsonDocument>(gwModels);
        if (string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal))
        {
            var seenIds = new HashSet<string>(gwModels.Select(m => m.GetStringOrEmpty("_id")), StringComparer.Ordinal);
            var mapModels = await MapModels.Find(Builders<BsonDocument>.Filter.Eq("PlatformId", platformId)).ToListAsync(ct);
            foreach (var mm in mapModels)
            {
                var id = mm.GetStringOrEmpty("_id");
                if (id.Length > 0 && seenIds.Add(id))
                    candidates.Add(mm);
            }
        }

        static bool SupportsLowCostQuotaProbe(BsonDocument m)
        {
            if ((m.AsNullableBool("Enabled") ?? true) == false) return false;
            var modelName = m.GetStringOrEmpty("ModelName");
            if (modelName.Length == 0) return false;
            var caps = KeyLoopPolicy.ReadEnabledCapabilities(m);
            var inferred = ProviderPresets.InferCapabilities(modelName);
            var hasChatOrEmb = caps.Contains("chat") || caps.Contains("code") || caps.Contains("vision")
                || caps.Contains("intent") || caps.Contains("embedding")
                || (caps.Count == 0 && (inferred.Contains("chat") || inferred.Contains("code") || inferred.Contains("vision") || inferred.Contains("embedding")));
            if (!hasChatOrEmb) return false;
            var isPureImageOnly = ((m.AsNullableBool("IsImageGen") == true) || caps.Contains("image_generation") || caps.Contains("generation"))
                && !(caps.Contains("chat") || caps.Contains("code") || caps.Contains("vision") || caps.Contains("intent"));
            return !isPureImageOnly;
        }

        bool BelongsToThisGroup(BsonDocument m)
        {
            var pgId = m.AsNullableString("PocketGroupId");
            if (!string.IsNullOrWhiteSpace(pgId))
                return string.Equals(pgId.Trim(), groupId, StringComparison.Ordinal);
            return isDefaultGroup && string.IsNullOrWhiteSpace(m.AsNullableString("ApiKeyEncrypted"));
        }

        return candidates
            .Where(SupportsLowCostQuotaProbe)
            .OrderByDescending(BelongsToThisGroup)
            .ThenBy(m => m.AsNullableInt("Priority") ?? 100)
            .FirstOrDefault();
    }
}
