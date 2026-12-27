using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.DataProtection;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Mcp;

/// <summary>
/// 知识库开放协议短期分片上传凭证：不暴露长效主密钥，严格绑定单一部署与单一分片上传会话的进度查询、分片上传及完成路径。
/// 解包后仍由认证处理器校验原密钥有效性与当前用户写权限。
/// </summary>
public static class McpKbUploadTicket
{
    public const string Prefix = "sk-mcp-kb-upload-";
    public const string Purpose = "PrdAgent.Mcp.DocumentStoreUpload.v1";
    public static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(30);

    private static readonly Regex ValidSessionId = new("^[0-9a-f]{32}$", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private sealed record Grant(string ApiKey, string SessionId, string? Deployment, DateTime ExpiresAt);

    public static (string Token, DateTime ExpiresAt) Issue(
        IDataProtectionProvider provider,
        string apiKey,
        string sessionId,
        DateTime? now = null)
    {
        if (!apiKey.StartsWith("sk-ak-", StringComparison.Ordinal))
            throw new ArgumentException("知识库上传凭证只能由智能体密钥签发", nameof(apiKey));
        if (string.IsNullOrWhiteSpace(sessionId) || !ValidSessionId.IsMatch(sessionId))
            throw new ArgumentException("上传会话标识无效", nameof(sessionId));

        var expiresAt = (now ?? DateTime.UtcNow).Add(Lifetime);
        var grant = new Grant(apiKey, sessionId.ToLowerInvariant(), DeploymentScope.Current, expiresAt);
        var protectedPayload = provider.CreateProtector(Purpose).Protect(JsonSerializer.Serialize(grant));
        return (Prefix + protectedPayload, expiresAt);
    }

    public static bool TryRead(
        IDataProtectionProvider provider,
        string token,
        string method,
        string path,
        out string apiKey,
        DateTime? now = null)
    {
        apiKey = string.Empty;
        if (string.IsNullOrWhiteSpace(token)
            || !token.StartsWith(Prefix, StringComparison.Ordinal)
            || token.Length > 8192)
            return false;

        try
        {
            var json = provider.CreateProtector(Purpose).Unprotect(token[Prefix.Length..]);
            var grant = JsonSerializer.Deserialize<Grant>(json);
            if (grant == null
                || grant.ExpiresAt <= (now ?? DateTime.UtcNow)
                || !grant.ApiKey.StartsWith("sk-ak-", StringComparison.Ordinal)
                || !ValidSessionId.IsMatch(grant.SessionId)
                || !string.Equals(grant.Deployment, DeploymentScope.Current, StringComparison.Ordinal))
                return false;

            if (!IsAllowedSessionEndpoint(method, path, grant.SessionId))
                return false;

            apiKey = grant.ApiKey;
            return true;
        }
        catch (Exception ex) when (ex is CryptographicException or JsonException)
        {
            return false;
        }
    }

    public static bool IsAllowedSessionEndpoint(string method, string path, string sessionId)
    {
        var normalized = (path ?? string.Empty).Trim().TrimEnd('/');
        var baseRoute = $"/api/open/document-store/uploads/{sessionId}";

        if (string.Equals(method, "GET", StringComparison.OrdinalIgnoreCase)
            && string.Equals(normalized, baseRoute, StringComparison.OrdinalIgnoreCase))
            return true;

        if (string.Equals(method, "POST", StringComparison.OrdinalIgnoreCase)
            && string.Equals(normalized, $"{baseRoute}/complete", StringComparison.OrdinalIgnoreCase))
            return true;

        if (string.Equals(method, "PUT", StringComparison.OrdinalIgnoreCase)
            && normalized.StartsWith($"{baseRoute}/chunks/", StringComparison.OrdinalIgnoreCase))
        {
            var tail = normalized[$"{baseRoute}/chunks/".Length..];
            return tail.Length is > 0 and <= 7 && int.TryParse(tail, out var idx) && idx >= 0;
        }

        return false;
    }
}
