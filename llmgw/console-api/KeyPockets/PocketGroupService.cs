using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Alerts;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.KeyLoop;
using PrdAgent.LlmGw.Mongo;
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

        if (pocketArray.Count == 0)
            throw new KeyLoopException("EMPTY_POCKETS", "至少需要为 1 号主力口袋填入一把通讯密钥。", 400);

        var isDefault = body.IsDefault || existingForPlatform.Count == 0;
        if (isDefault && existingForPlatform.Count > 0)
        {
            await PocketGroups.UpdateManyAsync(
                Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                    Builders<BsonDocument>.Filter.Eq("PlatformId", platformId)),
                Builders<BsonDocument>.Update.Set("IsDefault", false),
                cancellationToken: ct);
        }

        var id = "pg-" + Guid.NewGuid().ToString("N")[..20];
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
        return MapPocketGroup(doc, platformMap, modelDocs, revealFp: true, now);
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

        var existingBySlot = ReadPocketDocsBySlot(existing);
        var now = DateTime.UtcNow;
        var pocketArray = body.Pockets is not null
            ? BuildPocketSlotsArray(body.Pockets, existingBySlot, inheritPlatformEncryptedKey: null, now)
            : (existing.TryGetValue("Pockets", out var pv) && pv.IsBsonArray ? pv.AsBsonArray : new BsonArray());

        if (pocketArray.Count == 0)
            throw new KeyLoopException("EMPTY_POCKETS", "口袋组至少需要保留一个有效密钥口袋。", 400);

        if (body.IsDefault)
        {
            await PocketGroups.UpdateManyAsync(
                Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                    Builders<BsonDocument>.Filter.Eq("PlatformId", platformId),
                    Builders<BsonDocument>.Filter.Ne("_id", id)),
                Builders<BsonDocument>.Update.Set("IsDefault", false),
                cancellationToken: ct);
        }

        var update = Builders<BsonDocument>.Update
            .Set("Name", name)
            .Set("NameNormalized", normalizedName)
            .Set("IsDefault", body.IsDefault)
            .Set("Enabled", body.Enabled)
            .Set("Remark", string.IsNullOrWhiteSpace(body.Remark) ? (BsonValue)BsonNull.Value : body.Remark.Trim())
            .Set("Pockets", pocketArray)
            .Set("UpdatedAt", now);

        await PocketGroups.UpdateOneAsync(filter, update, cancellationToken: ct);
        var fresh = await PocketGroups.Find(filter).FirstOrDefaultAsync(ct) ?? existing;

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
                    { "pocketCount", pocketArray.Count },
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
            throw new KeyLoopException("INVALID_SLOT", "口袋编号仅支持 1、2、3。", 400);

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

        var encrypted = pocketDoc.GetStringOrEmpty("ApiKeyEncrypted");
        var decResult = GwApiKeyCrypto.Decrypt(encrypted, _config);
        if (!decResult.Success || string.IsNullOrWhiteSpace(decResult.PlainText))
            throw new KeyLoopException("KEY_UNREADABLE", $"{slot} 号口袋密钥无法解开，请重新粘贴新密钥。", 409);

        var platformId = groupDoc.GetStringOrEmpty("PlatformId");
        var platformMap = await LoadPlatformMapAsync(tenantId, ct);
        if (!platformMap.TryGetValue(platformId, out var platformDoc))
            throw new KeyLoopException("PLATFORM_NOT_FOUND", "所属上游供应方不存在。", 404);

        var platformName = platformDoc.GetStringOrEmpty("Name");
        var baseUrl = platformDoc.GetStringOrEmpty("ApiUrl");
        var platformType = platformDoc.AsNullableString("PlatformType") ?? "openai";
        var correlationId = "pkt-recover-" + Guid.NewGuid().ToString("N")[..16];

        var probe = await _invoker.VerifyAuthAndModelsAsync(
            tenantId: tenantId,
            correlationId: correlationId,
            targetType: "pocket_group",
            targetId: $"{id}:slot{slot}",
            serviceName: $"{platformName} ({PocketSchedulePolicy.PocketRoleLabel(slot)})",
            protocolOrType: platformType,
            baseUrl: baseUrl,
            plainKey: decResult.PlainText,
            proxyOwnerDoc: platformDoc,
            exchangeAuthScheme: null,
            exchangeModelHint: null,
            timeoutSeconds: 15,
            ct: ct);

        var now = DateTime.UtcNow;
        var recovered = probe.Connected && probe.AuthPassed;
        var slotFilter = Builders<BsonDocument>.Filter.And(
            filter,
            Builders<BsonDocument>.Filter.ElemMatch("Pockets", Builders<BsonDocument>.Filter.Eq("Slot", slot)));

        if (recovered)
        {
            var recoverUpdate = Builders<BsonDocument>.Update
                .Set("Pockets.$.State", "ready")
                .Set("Pockets.$.ExhaustedAt", BsonNull.Value)
                .Set("Pockets.$.NextRefillAt", BsonNull.Value)
                .Set("Pockets.$.LastRecoveredAt", now)
                .Set("Pockets.$.LastErrorCode", BsonNull.Value)
                .Set("Pockets.$.LastErrorReason", BsonNull.Value)
                .Set("UpdatedAt", now);
            await PocketGroups.UpdateOneAsync(slotFilter, recoverUpdate, cancellationToken: ct);
            await _barkService.TryNotifyRefillRecoveredAsync(
                tenantId, platformName, groupDoc.GetStringOrEmpty("Name"), slot, manualTrigger: true, ct);
        }
        else
        {
            var failUpdate = Builders<BsonDocument>.Update
                .Set("Pockets.$.LastErrorCode", probe.FailureKind ?? $"HTTP_{probe.HttpStatus?.ToString() ?? "ERR"}")
                .Set("Pockets.$.LastErrorReason", probe.Reason ?? probe.ShortText)
                .Set("UpdatedAt", now);
            await PocketGroups.UpdateOneAsync(slotFilter, failUpdate, cancellationToken: ct);
        }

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
            { "Reason", recovered ? BsonNull.Value : (probe.Reason ?? probe.ShortText) },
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
            Message = recovered
                ? $"{PocketSchedulePolicy.PocketRoleLabel(slot)}探测通过，已立即恢复可用并归位。"
                : $"{PocketSchedulePolicy.PocketRoleLabel(slot)}探测仍未通过：{probe.ShortText}",
            Reason = probe.Reason,
            Next = probe.Next,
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

        await PocketGroups.DeleteOneAsync(filter, ct);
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
        var dueFilter = Builders<BsonDocument>.Filter.And(
            Builders<BsonDocument>.Filter.Eq("Enabled", true),
            Builders<BsonDocument>.Filter.ElemMatch(
                "Pockets",
                Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("State", "exhausted"),
                    Builders<BsonDocument>.Filter.Lte("NextRefillAt", now))));

        var dueGroups = await PocketGroups.Find(dueFilter).Limit(25).ToListAsync(ct);
        if (dueGroups.Count == 0) return;

        foreach (var groupDoc in dueGroups)
        {
            var tenantId = groupDoc.GetStringOrEmpty("TenantId");
            var groupId = groupDoc.GetStringOrEmpty("_id");
            var groupName = groupDoc.GetStringOrEmpty("Name");
            var platformId = groupDoc.GetStringOrEmpty("PlatformId");
            if (tenantId.Length == 0 || groupId.Length == 0 || platformId.Length == 0) continue;

            var platformMap = await LoadPlatformMapAsync(tenantId, ct);
            if (!platformMap.TryGetValue(platformId, out var platformDoc)) continue;
            if (platformDoc.AsNullableBool("Enabled") == false) continue;

            var platformName = platformDoc.GetStringOrEmpty("Name");
            var baseUrl = platformDoc.GetStringOrEmpty("ApiUrl");
            var platformType = platformDoc.AsNullableString("PlatformType") ?? "openai";

            foreach (var (slot, pocketDoc) in ReadPocketDocsBySlot(groupDoc).OrderBy(k => k.Key))
            {
                var state = (pocketDoc.AsNullableString("State") ?? "ready").Trim().ToLowerInvariant();
                var nextRefill = pocketDoc.AsNullableUtcDateTime("NextRefillAt");
                if (state != "exhausted" || !nextRefill.HasValue || nextRefill.Value > now)
                    continue;

                var decResult = GwApiKeyCrypto.Decrypt(pocketDoc.GetStringOrEmpty("ApiKeyEncrypted"), _config);
                if (!decResult.Success || string.IsNullOrWhiteSpace(decResult.PlainText))
                    continue;

                var probe = await _invoker.VerifyAuthAndModelsAsync(
                    tenantId: tenantId,
                    correlationId: "pkt-auto-" + Guid.NewGuid().ToString("N")[..16],
                    targetType: "pocket_group_auto_refill",
                    targetId: $"{groupId}:slot{slot}",
                    serviceName: $"{platformName} ({PocketSchedulePolicy.PocketRoleLabel(slot)})",
                    protocolOrType: platformType,
                    baseUrl: baseUrl,
                    plainKey: decResult.PlainText,
                    proxyOwnerDoc: platformDoc,
                    exchangeAuthScheme: null,
                    exchangeModelHint: null,
                    timeoutSeconds: 12,
                    ct: ct);

                var slotFilter = Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                    Builders<BsonDocument>.Filter.Eq("_id", groupId),
                    Builders<BsonDocument>.Filter.ElemMatch("Pockets", Builders<BsonDocument>.Filter.Eq("Slot", slot)));

                if (probe.Connected && probe.AuthPassed)
                {
                    await PocketGroups.UpdateOneAsync(
                        slotFilter,
                        Builders<BsonDocument>.Update
                            .Set("Pockets.$.State", "ready")
                            .Set("Pockets.$.ExhaustedAt", BsonNull.Value)
                            .Set("Pockets.$.NextRefillAt", BsonNull.Value)
                            .Set("Pockets.$.LastRecoveredAt", DateTime.UtcNow)
                            .Set("Pockets.$.LastErrorCode", BsonNull.Value)
                            .Set("Pockets.$.LastErrorReason", BsonNull.Value)
                            .Set("UpdatedAt", DateTime.UtcNow),
                        cancellationToken: ct);

                    _logger.LogInformation(
                        "[PocketRefillWorker] {Platform} 口袋组 {Group} 的 {Slot} 号口袋到达财务充值时间并探测通过，已自动归位",
                        platformName, groupName, slot);

                    await _barkService.TryNotifyRefillRecoveredAsync(
                        tenantId, platformName, groupName, slot, manualTrigger: false, ct);
                }
                else
                {
                    // 若财务延迟充值或鉴权仍失败，延后 15 分钟再自动复探，避免每分钟高频打扰上游。
                    var retryAt = DateTime.UtcNow.AddMinutes(15);
                    await PocketGroups.UpdateOneAsync(
                        slotFilter,
                        Builders<BsonDocument>.Update
                            .Set("Pockets.$.NextRefillAt", retryAt)
                            .Set("Pockets.$.LastErrorReason", probe.Reason ?? probe.ShortText)
                            .Set("UpdatedAt", DateTime.UtcNow),
                        cancellationToken: ct);
                }
            }
        }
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
                throw new KeyLoopException("INVALID_SLOT", "每个额度口袋组最多支持 3 个口袋（槽位 1、2、3）。", 400);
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
            string state = input.Enabled ? "ready" : "disabled";
            DateTime? exhaustedAt = null;
            DateTime? nextRefillAt = null;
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
                    nextRefillAt = string.Equals(prevSched, schedule, StringComparison.OrdinalIgnoreCase)
                        ? (prev.AsNullableUtcDateTime("NextRefillAt") ?? PocketSchedulePolicy.ComputeNextRefillUtc(schedule, tzOffset, now))
                        : PocketSchedulePolicy.ComputeNextRefillUtc(schedule, tzOffset, now);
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
                state = input.Enabled ? "ready" : "disabled";
            }

            if (string.IsNullOrWhiteSpace(encrypted))
                continue;

            arr.Add(new BsonDocument
            {
                { "Slot", input.Slot },
                { "Label", string.IsNullOrWhiteSpace(input.Label) ? BsonNull.Value : input.Label.Trim() },
                { "ApiKeyEncrypted", encrypted },
                { "KeyFingerprint", fingerprint is not null ? (BsonValue)fingerprint : BsonNull.Value },
                { "RefillSchedule", schedule },
                { "TimezoneOffsetMinutes", tzOffset },
                { "State", state },
                { "ExhaustedAt", exhaustedAt.HasValue ? (BsonValue)exhaustedAt.Value : BsonNull.Value },
                { "NextRefillAt", nextRefillAt.HasValue ? (BsonValue)nextRefillAt.Value : BsonNull.Value },
                { "LastRecoveredAt", lastRecoveredAt.HasValue ? (BsonValue)lastRecoveredAt.Value : BsonNull.Value },
                { "LastErrorCode", lastErrorCode is not null ? (BsonValue)lastErrorCode : BsonNull.Value },
                { "LastErrorReason", lastErrorReason is not null ? (BsonValue)lastErrorReason : BsonNull.Value },
            });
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
}
