using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal sealed record MiduoBindingDecision(string Outcome, User? User = null, string? Error = null, string? Alert = null);

/// <summary>仅在星球已验证本次登录凭证后使用。手机号是首次绑定依据，用户 ID 不能创建或迁移账号。</summary>
internal static class MiduoPlanetIdentity
{
    internal static string? VerifiedIdHash(JsonElement root, string baseUrl, string appCode)
    {
        if (!root.TryGetProperty("return_code", out var code)
            || !(code.ValueKind == JsonValueKind.Number && code.GetRawText() == "0"
                || code.ValueKind == JsonValueKind.String && code.GetString() == "0")
            || !root.TryGetProperty("return_data", out var data) || data.ValueKind != JsonValueKind.Object
            || !data.TryGetProperty("valid", out var valid) || valid.ValueKind != JsonValueKind.True
            || !data.TryGetProperty("userId", out var id)) return null;

        var value = id.ValueKind switch
        {
            JsonValueKind.String => id.GetString(),
            JsonValueKind.Number when id.TryGetUInt64(out var n) && n > 0 => id.GetRawText(),
            _ => null
        };
        return IdentityHash(value, baseUrl, appCode);
    }

    internal static string? IdentityHash(string? value, string? baseUrl, string? appCode)
    {
        if (string.IsNullOrWhiteSpace(baseUrl) || string.IsNullOrWhiteSpace(appCode)) return null;
        if (string.IsNullOrEmpty(value) || value.Length > 128 || value.All(c => c is '0' or '-')
            || value.Equals("null", StringComparison.OrdinalIgnoreCase)
            || value.Equals("undefined", StringComparison.OrdinalIgnoreCase)
            || !char.IsAsciiLetterOrDigit(value[0])
            || value.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_' or '.' or ':'))) return null;
        // 不依赖会轮换的签名密钥，保留 ID 大小写及前导零。
        var material = JsonSerializer.Serialize(new[] { "miduo-planet/userId/v1", baseUrl, appCode, value });
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(material))).ToLowerInvariant();
    }

    private static async Task<bool> HasUniqueIndexesAsync(IMongoCollection<User> users, CancellationToken ct)
    {
        using var cursor = await users.Indexes.ListAsync(ct);
        var indexes = await cursor.ToListAsync(ct);
        bool Covers(string field) => indexes.Any(index =>
            index.GetValue("unique", false) == BsonBoolean.True
            && index["key"].Equals(new BsonDocument(field, 1))
            && index.TryGetValue("partialFilterExpression", out var partial)
            && (partial.Equals(new BsonDocument(nameof(User.MiduoSsoUserIdHash), new BsonDocument("$type", "string")))
                || partial.Equals(new BsonDocument(nameof(User.MiduoSsoUserIdHash), new BsonDocument("$type", 2)))));
        return Covers(nameof(User.MiduoSsoUserIdHash)) && Covers(nameof(User.MiduoSsoSubjectHash));
    }

    internal static async Task<MiduoBindingDecision> ResolveAsync(IMongoCollection<User> users, string subjectType,
        string? subjectHash, string? idHash, Func<string?, Task> create, CancellationToken ct)
    {
        var fallback = subjectHash == null;
        if (subjectType != "mobile") idHash = null;
        var conflict = new MiduoBindingDecision("conflict", Error: "SSO_BINDING_DUPLICATED",
            Alert: "米多星球身份与现有绑定冲突，已拒绝登录。请核对手机号和用户 ID 的归属。");
        if (fallback && (subjectType != "mobile" || idHash == null))
            return new("invalid_identity", Error: "SSO_PROFILE_INCOMPLETE", Alert: "手机号为空，且缺少可验证的星球用户 ID。");

        var canLink = false;
        if (idHash != null)
        {
            try { canLink = await HasUniqueIndexesAsync(users, ct); }
            catch (Exception ex) when (!ct.IsCancellationRequested && ex is MongoException or TimeoutException)
            {
                // 索引查询失败时只保留原手机号路径。账号查询和归属校验仍须成功。
            }
        }
        const string indexAlert = "星球绑定唯一索引未就绪，已暂停新增绑定和空手机号登录。请检查用户表索引。";
        if (fallback)
        {
            if (!canLink) return new("index_unavailable", Error: "SSO_BINDING_UNAVAILABLE", Alert: indexAlert);
            var linked = await users.Find(u => u.MiduoSsoUserIdHash == idHash).Limit(2).ToListAsync(ct);
            if (linked.Count == 0)
                return new("unbound", Error: "SSO_PROFILE_INCOMPLETE", Alert: "星球未返回手机号，用户 ID 尚未绑定。请恢复手机号后正常登录一次。");
            if (linked.Count != 1 || linked[0].MiduoSsoSubjectType != "mobile"
                || string.IsNullOrEmpty(linked[0].MiduoSsoSubjectHash)) return conflict;
            subjectHash = linked[0].MiduoSsoSubjectHash;
        }

        // 同时查两个方向。任何一方另有归属都不能创建账号或覆盖绑定。
        var filter = Builders<User>.Filter.Where(u => u.MiduoSsoSubjectType == subjectType && u.MiduoSsoSubjectHash == subjectHash);
        if (idHash != null) filter |= Builders<User>.Filter.Eq(u => u.MiduoSsoUserIdHash, idHash);
        var matches = await users.Find(filter).Limit(2).ToListAsync(ct);
        var initial = matches.Count == 0;
        if (initial && !fallback)
        {
            await create(canLink ? idHash : null);
            matches = await users.Find(filter).Limit(2).ToListAsync(ct);
            if (matches.Count == 0) return new("create_failed", Error: "SSO_AUTO_CREATE_FAILED");
        }
        if (matches.Count != 1) return conflict;
        var user = matches[0];
        var checkId = fallback || (idHash != null && user.MiduoSsoUserIdHash != null);
        if (user.MiduoSsoSubjectType != subjectType || user.MiduoSsoSubjectHash != subjectHash
            || (checkId && user.MiduoSsoUserIdHash != idHash))
            return conflict;
        if (user.UserType != UserType.Human || user.Status != UserStatus.Active)
            return new("account_unavailable", Error: user.UserType != UserType.Human ? ErrorCodes.INVALID_CREDENTIALS : ErrorCodes.ACCOUNT_DISABLED,
                Alert: fallback ? "星球手机号为空，已绑定账号不可用，已拒绝登录。" : null);
        if (fallback)
            return new("bound_user_id", user, Alert: "星球返回空手机号，已通过原有用户 ID 绑定核验身份。请检查上游手机号数据。");
        if (subjectType != "mobile") return new("primary", user);
        if (idHash == null) return new("mobile_only", user, Alert: "手机号验证通过，但未取得可信的星球用户 ID，未新增绑定。");
        if (!canLink) return new("index_unavailable", user, Alert: indexAlert);
        if (user.MiduoSsoUserIdHash == idHash) return new(initial ? "created_linked" : "matched", user);

        // 只允许从未绑定到已绑定。并发完成同一绑定可复用，不同绑定或管理员换绑则拒绝。
        try
        {
            var updated = await users.FindOneAndUpdateAsync<User>(
                u => u.UserId == user.UserId && u.Status == UserStatus.Active && u.UserType == UserType.Human
                    && u.MiduoSsoSubjectType == "mobile" && u.MiduoSsoSubjectHash == subjectHash
                    && (u.MiduoSsoUserIdHash == null || u.MiduoSsoUserIdHash == idHash),
                Builders<User>.Update.Set(u => u.MiduoSsoUserIdHash, idHash),
                new FindOneAndUpdateOptions<User> { ReturnDocument = ReturnDocument.After }, ct);
            return updated == null ? conflict : new("linked", updated);
        }
        catch (MongoCommandException ex) when (ex.Code == 11000) { return conflict; }
        catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey) { return conflict; }
    }
}
