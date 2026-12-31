using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Driver;

namespace PrdAgent.LlmGw.Audits;

public sealed class AuditChainIntegrityResult
{
    public bool Verified { get; set; }
    public int CheckedCount { get; set; }
    public long ChainedCount { get; set; }
    public long LegacyUnchainedCount { get; set; }
    public long PendingCount { get; set; }
    public List<string> TamperedIds { get; set; } = new();
    public List<AuditTamperDetail> TamperedDetails { get; set; } = new();
    public long LatestSequence { get; set; }
    public string LatestHash { get; set; } = AuditHashChain.GenesisHash;
    public string VerifiedAt { get; set; } = string.Empty;
}

public sealed class AuditTamperDetail
{
    public string Id { get; set; } = string.Empty;
    public long? Sequence { get; set; }
    public string Reason { get; set; } = string.Empty;
}

/// <summary>
/// 追加式 SHA-256 不可篡改审计哈希链。
/// 每条新封印的审计记录按租户串行分配递增 ChainSequence，并绑定：
/// EntryHash = SHA256(ChainVersion|TenantId|ChainSequence|PrevEntryHash|OccurredAt|Actor|Action|TargetType|TargetId|Success|PayloadDigest)
/// 任何对历史记录的改动（成功态、目标、操作者、时间戳、Changes/Reason）或中间删行都会在校验时被检出。
/// </summary>
public static class AuditHashChain
{
    public const string ChainVersion = "v1";
    public const string GenesisHash = "0000000000000000000000000000000000000000000000000000000000000000";

    public const string FieldVersion = "ChainVersion";
    public const string FieldSequence = "ChainSequence";
    public const string FieldPrevHash = "PrevEntryHash";
    public const string FieldPayloadDigest = "PayloadDigest";
    public const string FieldEntryHash = "EntryHash";
    public const string FieldOccurredAt = "ChainOccurredAt";
    public const string FieldStatus = "ChainStatus";

    private static readonly ConcurrentDictionary<string, SemaphoreSlim> TenantLocks = new(StringComparer.Ordinal);

    public static SemaphoreSlim GetTenantLock(string tenantId)
        => TenantLocks.GetOrAdd(tenantId, static _ => new SemaphoreSlim(1, 1));

    public static DateTime NormalizeToMillisecondUtc(DateTime value)
    {
        var utc = value.Kind switch
        {
            DateTimeKind.Utc => value,
            DateTimeKind.Local => value.ToUniversalTime(),
            _ => DateTime.SpecifyKind(value, DateTimeKind.Utc),
        };
        var trimmedTicks = utc.Ticks - (utc.Ticks % TimeSpan.TicksPerMillisecond);
        return new DateTime(trimmedTicks, DateTimeKind.Utc);
    }

    public static string FormatOccurredAt(DateTime utc)
        => NormalizeToMillisecondUtc(utc).ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);

    public static string Sha256Hex(string input)
    {
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(input));
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    /// <summary>
    /// 对 Changes + Reason 做规范化（递归按键排序）摘要，避免 MongoDB BSON 往返导致字段顺序漂移。
    /// </summary>
    public static string ComputePayloadDigest(BsonDocument doc)
    {
        var payload = new SortedDictionary<string, object?>(StringComparer.Ordinal)
        {
            ["reason"] = ReadNullableString(doc, "Reason"),
            ["changes"] = doc.TryGetValue("Changes", out var changes) && !changes.IsBsonNull
                ? NormalizeBsonValue(changes)
                : new SortedDictionary<string, object?>(StringComparer.Ordinal),
        };
        var canonical = JsonSerializer.Serialize(payload);
        return Sha256Hex(canonical);
    }

    public static string ComputeEntryHash(
        string chainVersion,
        string tenantId,
        long chainSequence,
        string prevEntryHash,
        string occurredAtIso,
        string actor,
        string action,
        string targetType,
        string targetId,
        bool success,
        string payloadDigest)
    {
        var canonical = string.Join(
            '|',
            chainVersion,
            tenantId,
            chainSequence.ToString(CultureInfo.InvariantCulture),
            prevEntryHash,
            occurredAtIso,
            actor,
            action,
            targetType,
            targetId,
            success ? "true" : "false",
            payloadDigest);
        return Sha256Hex(canonical);
    }

    public static void StampDocument(
        BsonDocument doc,
        long sequence,
        string prevEntryHash)
    {
        var tenantId = ReadString(doc, "TenantId");
        var occurredAt = doc.TryGetValue("CreatedAt", out var createdVal) && createdVal.IsValidDateTime
            ? NormalizeToMillisecondUtc(createdVal.ToUniversalTime())
            : NormalizeToMillisecondUtc(DateTime.UtcNow);
        doc["CreatedAt"] = occurredAt;

        var occurredAtIso = FormatOccurredAt(occurredAt);
        var actor = ReadNullableString(doc, "ActorUsername")
            ?? ReadNullableString(doc, "ActorUserId")
            ?? ReadNullableString(doc, "Actor")
            ?? "system";
        var action = ReadString(doc, "Action");
        var targetType = ReadString(doc, "TargetType");
        var targetId = ReadString(doc, "TargetId");
        var success = ReadBool(doc, "Success");
        var payloadDigest = ComputePayloadDigest(doc);
        var entryHash = ComputeEntryHash(
            ChainVersion,
            tenantId,
            sequence,
            prevEntryHash,
            occurredAtIso,
            actor,
            action,
            targetType,
            targetId,
            success,
            payloadDigest);

        doc[FieldVersion] = ChainVersion;
        doc[FieldSequence] = sequence;
        doc[FieldPrevHash] = prevEntryHash;
        doc[FieldPayloadDigest] = payloadDigest;
        doc[FieldEntryHash] = entryHash;
        doc[FieldOccurredAt] = occurredAtIso;
        doc[FieldStatus] = "sealed";
    }

    public static bool IsChainedDocument(BsonDocument doc)
        => (doc.TryGetValue(FieldSequence, out var seqVal) && !seqVal.IsBsonNull)
           || (doc.TryGetValue(FieldEntryHash, out var hashVal) && !hashVal.IsBsonNull);

    public static bool IsPendingDocument(BsonDocument doc)
        => !IsChainedDocument(doc)
           && string.Equals(ReadNullableString(doc, "State"), "pending", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// 校验单个已上链文档自身的摘要与哈希（不检查前后链接）。
    /// </summary>
    public static (bool Ok, string? Reason) VerifySingleEntry(BsonDocument doc, string? expectedTenantId = null)
    {
        if (!doc.TryGetValue(FieldSequence, out var seqVal) || seqVal.IsBsonNull)
            return (false, "缺少链序号 ChainSequence");
        var sequence = ReadLong(doc, FieldSequence);
        if (sequence <= 0)
            return (false, "链序号必须为正整数");

        var version = ReadNullableString(doc, FieldVersion);
        if (!string.Equals(version, ChainVersion, StringComparison.Ordinal))
            return (false, $"链版本不受支持或被篡改：{version ?? "空"}");

        var storedPrev = ReadNullableString(doc, FieldPrevHash);
        if (string.IsNullOrWhiteSpace(storedPrev) || storedPrev.Length != 64)
            return (false, "前置哈希 PrevEntryHash 缺失或格式无效");

        var storedDigest = ReadNullableString(doc, FieldPayloadDigest);
        var actualDigest = ComputePayloadDigest(doc);
        if (!string.Equals(storedDigest, actualDigest, StringComparison.Ordinal))
            return (false, "载荷摘要 PayloadDigest 不一致（Changes 或 Reason 被修改）");

        var tenantId = ReadString(doc, "TenantId");
        if (!string.IsNullOrWhiteSpace(expectedTenantId) && !string.Equals(tenantId, expectedTenantId, StringComparison.Ordinal))
            return (false, "TenantId 与目标租户不一致");

        var storedOccurredAt = ReadNullableString(doc, FieldOccurredAt);
        var createdIso = doc.TryGetValue("CreatedAt", out var createdVal) && createdVal.IsValidDateTime
            ? FormatOccurredAt(createdVal.ToUniversalTime())
            : string.Empty;
        if (string.IsNullOrWhiteSpace(storedOccurredAt) || !string.Equals(storedOccurredAt, createdIso, StringComparison.Ordinal))
            return (false, "时间戳 CreatedAt 与封印记录 ChainOccurredAt 不一致");

        var actor = ReadNullableString(doc, "ActorUsername")
            ?? ReadNullableString(doc, "ActorUserId")
            ?? ReadNullableString(doc, "Actor")
            ?? "system";
        var action = ReadString(doc, "Action");
        var targetType = ReadString(doc, "TargetType");
        var targetId = ReadString(doc, "TargetId");
        var success = ReadBool(doc, "Success");

        var expectedHash = ComputeEntryHash(
            version!,
            tenantId,
            sequence,
            storedPrev,
            storedOccurredAt,
            actor,
            action,
            targetType,
            targetId,
            success,
            actualDigest);

        var storedHash = ReadNullableString(doc, FieldEntryHash);
        if (!string.Equals(storedHash, expectedHash, StringComparison.Ordinal))
            return (false, "条目哈希 EntryHash 校验失败（核心审计字段被篡改）");

        return (true, null);
    }

    /// <summary>
    /// 校验一组租户审计文档（可传入全量或尾部窗口 + anchorPrevHash/anchorSequence）。
    /// </summary>
    public static AuditChainIntegrityResult VerifyChain(
        IReadOnlyList<BsonDocument> docs,
        string? expectedTenantId = null,
        long? totalChainedInTenant = null,
        long? totalLegacyInTenant = null,
        long? totalPendingInTenant = null,
        long anchorSequence = 0,
        string? anchorHash = null)
    {
        var result = new AuditChainIntegrityResult
        {
            VerifiedAt = FormatOccurredAt(DateTime.UtcNow),
        };

        var chained = new List<BsonDocument>();
        long localLegacy = 0;
        long localPending = 0;

        foreach (var doc in docs)
        {
            if (IsChainedDocument(doc))
            {
                chained.Add(doc);
            }
            else if (IsPendingDocument(doc))
            {
                localPending++;
            }
            else
            {
                localLegacy++;
            }
        }

        chained.Sort((a, b) =>
        {
            var cmp = ReadLong(a, FieldSequence).CompareTo(ReadLong(b, FieldSequence));
            if (cmp != 0) return cmp;
            return string.CompareOrdinal(ReadString(a, "_id"), ReadString(b, "_id"));
        });

        result.CheckedCount = chained.Count;
        result.ChainedCount = totalChainedInTenant ?? chained.Count;
        result.LegacyUnchainedCount = totalLegacyInTenant ?? localLegacy;
        result.PendingCount = totalPendingInTenant ?? localPending;

        var expectedPrevHash = anchorSequence > 0 && !string.IsNullOrWhiteSpace(anchorHash)
            ? anchorHash!
            : GenesisHash;
        var expectedSeq = anchorSequence > 0 ? anchorSequence + 1 : 1L;
        var seenSequences = new HashSet<long>();

        for (var i = 0; i < chained.Count; i++)
        {
            var doc = chained[i];
            var id = ReadString(doc, "_id");
            var seq = ReadLong(doc, FieldSequence);
            var storedPrev = ReadNullableString(doc, FieldPrevHash) ?? string.Empty;
            var storedHash = ReadNullableString(doc, FieldEntryHash) ?? string.Empty;
            var reasons = new List<string>();

            if (!seenSequences.Add(seq))
            {
                reasons.Add($"链序号重复：#{seq}");
            }
            else if (seq != expectedSeq)
            {
                reasons.Add($"链序号断裂：预期 #{expectedSeq}，实际 #{seq}（可能存在记录被删除）");
            }

            if (!string.Equals(storedPrev, expectedPrevHash, StringComparison.Ordinal))
            {
                reasons.Add($"前置哈希不衔接：预期 {ShortHash(expectedPrevHash)}，实际 {ShortHash(storedPrev)}");
            }

            var (entryOk, entryReason) = VerifySingleEntry(doc, expectedTenantId);
            if (!entryOk && !string.IsNullOrWhiteSpace(entryReason))
            {
                reasons.Add(entryReason);
            }

            if (reasons.Count > 0)
            {
                result.TamperedIds.Add(id);
                result.TamperedDetails.Add(new AuditTamperDetail
                {
                    Id = id,
                    Sequence = seq > 0 ? seq : null,
                    Reason = string.Join("；", reasons),
                });
            }

            expectedSeq = seq + 1;
            expectedPrevHash = string.IsNullOrWhiteSpace(storedHash) ? expectedPrevHash : storedHash;
            if (seq >= result.LatestSequence)
            {
                result.LatestSequence = seq;
                result.LatestHash = string.IsNullOrWhiteSpace(storedHash) ? GenesisHash : storedHash;
            }
        }

        result.Verified = result.TamperedIds.Count == 0;
        return result;
    }

    public static string ShortHash(string? hash)
    {
        if (string.IsNullOrWhiteSpace(hash)) return "—";
        return hash.Length <= 12 ? hash : $"{hash[..8]}...{hash[^4..]}";
    }

    /// <summary>
    /// 在租户级串行锁下计算下一链序号并追加写入审计文档（只追加，不修改历史记录）。
    /// </summary>
    public static async Task AppendAsync(
        IMongoCollection<BsonDocument> audits,
        BsonDocument doc,
        CancellationToken ct = default)
    {
        var tenantId = ReadString(doc, "TenantId");
        if (string.IsNullOrWhiteSpace(tenantId))
            tenantId = "tenant_map_internal";
        doc["TenantId"] = tenantId;

        var gate = GetTenantLock(tenantId);
        await gate.WaitAsync(ct);
        try
        {
            var (seq, prevHash) = await GetLatestHeadAsync(audits, tenantId, ct);
            StampDocument(doc, seq + 1, prevHash);
            await audits.InsertOneAsync(doc, cancellationToken: ct);
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// 用于两阶段必写审计：待 CompleteRequiredOperationAuditAsync 落定最终 Success / Reason 后再一次性封印上链。
    /// </summary>
    public static async Task SealExistingAsync(
        IMongoCollection<BsonDocument> audits,
        string tenantId,
        string auditId,
        CancellationToken ct = default)
    {
        var gate = GetTenantLock(tenantId);
        await gate.WaitAsync(ct);
        try
        {
            var fb = Builders<BsonDocument>.Filter;
            var filter = fb.And(
                fb.Eq("_id", auditId),
                fb.Eq("TenantId", tenantId));
            var doc = await audits.Find(filter).FirstOrDefaultAsync(ct);
            if (doc is null || IsChainedDocument(doc))
                return;

            var (seq, prevHash) = await GetLatestHeadAsync(audits, tenantId, ct);
            StampDocument(doc, seq + 1, prevHash);

            var update = Builders<BsonDocument>.Update
                .Set("CreatedAt", doc["CreatedAt"])
                .Set(FieldVersion, doc[FieldVersion])
                .Set(FieldSequence, doc[FieldSequence])
                .Set(FieldPrevHash, doc[FieldPrevHash])
                .Set(FieldPayloadDigest, doc[FieldPayloadDigest])
                .Set(FieldEntryHash, doc[FieldEntryHash])
                .Set(FieldOccurredAt, doc[FieldOccurredAt])
                .Set(FieldStatus, doc[FieldStatus]);

            var sealedFilter = fb.And(
                filter,
                fb.Or(fb.Exists(FieldEntryHash, false), fb.Eq(FieldEntryHash, BsonNull.Value)));
            await audits.UpdateOneAsync(sealedFilter, update, cancellationToken: ct);
        }
        finally
        {
            gate.Release();
        }
    }

    public static async Task WriteChainedAuditAsync(
        IMongoCollection<BsonDocument> audits,
        string tenantId,
        string? teamId,
        string action,
        string targetType,
        string? targetId,
        string? targetName,
        string? actorUserId,
        string? actorUsername,
        bool success,
        string? reason,
        BsonDocument? changes = null,
        string? remoteIp = null,
        string? userAgent = null,
        CancellationToken ct = default)
    {
        try
        {
            var doc = new BsonDocument
            {
                { "_id", Guid.NewGuid().ToString("N") },
                { "TenantId", tenantId },
                { "TeamId", string.IsNullOrWhiteSpace(teamId) ? BsonNull.Value : teamId },
                { "Action", action },
                { "TargetType", targetType },
                { "TargetId", string.IsNullOrWhiteSpace(targetId) ? BsonNull.Value : targetId },
                { "TargetName", string.IsNullOrWhiteSpace(targetName) ? BsonNull.Value : targetName },
                { "ActorUserId", string.IsNullOrWhiteSpace(actorUserId) ? BsonNull.Value : actorUserId },
                { "ActorUsername", string.IsNullOrWhiteSpace(actorUsername) ? BsonNull.Value : actorUsername },
                { "Success", success },
                { "Reason", string.IsNullOrWhiteSpace(reason) ? BsonNull.Value : reason },
                { "Changes", changes ?? new BsonDocument() },
                { "RemoteIp", string.IsNullOrWhiteSpace(remoteIp) ? BsonNull.Value : remoteIp },
                { "UserAgent", string.IsNullOrWhiteSpace(userAgent) ? BsonNull.Value : userAgent },
                { "CreatedAt", NormalizeToMillisecondUtc(DateTime.UtcNow) },
            };
            await AppendAsync(audits, doc, ct);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[LlmGw] chained audit write failed: {ex.Message}");
        }
    }

    private static async Task<(long Sequence, string Hash)> GetLatestHeadAsync(
        IMongoCollection<BsonDocument> audits,
        string tenantId,
        CancellationToken ct)
    {
        var fb = Builders<BsonDocument>.Filter;
        var latest = await audits
            .Find(fb.And(fb.Eq("TenantId", tenantId), fb.Exists(FieldSequence, true), fb.Ne(FieldSequence, BsonNull.Value)))
            .Sort(Builders<BsonDocument>.Sort.Descending(FieldSequence))
            .Project(Builders<BsonDocument>.Projection.Include(FieldSequence).Include(FieldEntryHash))
            .Limit(1)
            .FirstOrDefaultAsync(ct);

        if (latest is null)
            return (0, GenesisHash);

        var seq = ReadLong(latest, FieldSequence);
        var hash = ReadNullableString(latest, FieldEntryHash);
        return (seq, string.IsNullOrWhiteSpace(hash) ? GenesisHash : hash);
    }

    private static object? NormalizeBsonValue(BsonValue value)
    {
        return value.BsonType switch
        {
            BsonType.Null or BsonType.Undefined => null,
            BsonType.Boolean => value.AsBoolean,
            BsonType.Int32 => value.AsInt32,
            BsonType.Int64 => value.AsInt64,
            BsonType.Double => value.AsDouble.ToString("G17", CultureInfo.InvariantCulture),
            BsonType.Decimal128 => value.AsDecimal128.ToString(),
            BsonType.String => value.AsString,
            BsonType.DateTime => FormatOccurredAt(value.ToUniversalTime()),
            BsonType.ObjectId => value.AsObjectId.ToString(),
            BsonType.Array => value.AsBsonArray.Select(NormalizeBsonValue).ToList(),
            BsonType.Document => value.AsBsonDocument.Elements
                .OrderBy(e => e.Name, StringComparer.Ordinal)
                .ToDictionary(e => e.Name, e => NormalizeBsonValue(e.Value), StringComparer.Ordinal),
            _ => value.ToString(),
        };
    }

    private static string ReadString(BsonDocument doc, string field)
        => ReadNullableString(doc, field) ?? string.Empty;

    private static string? ReadNullableString(BsonDocument doc, string field)
    {
        if (!doc.TryGetValue(field, out var value) || value.IsBsonNull)
            return null;
        return value.IsString ? value.AsString : value.ToString();
    }

    private static bool ReadBool(BsonDocument doc, string field)
    {
        if (!doc.TryGetValue(field, out var value) || value.IsBsonNull)
            return false;
        return value.BsonType switch
        {
            BsonType.Boolean => value.AsBoolean,
            BsonType.Int32 => value.AsInt32 != 0,
            BsonType.Int64 => value.AsInt64 != 0,
            BsonType.String => bool.TryParse(value.AsString, out var b) && b,
            _ => false,
        };
    }

    public static long ReadLong(BsonDocument doc, string field)
    {
        if (!doc.TryGetValue(field, out var value) || value.IsBsonNull)
            return 0;
        return value.BsonType switch
        {
            BsonType.Int64 => value.AsInt64,
            BsonType.Int32 => value.AsInt32,
            BsonType.Double => (long)value.AsDouble,
            BsonType.Decimal128 => (long)value.AsDecimal128,
            BsonType.String => long.TryParse(value.AsString, NumberStyles.Integer, CultureInfo.InvariantCulture, out var l) ? l : 0,
            _ => 0,
        };
    }
}
