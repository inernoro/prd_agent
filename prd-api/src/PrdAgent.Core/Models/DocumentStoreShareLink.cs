using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;

namespace PrdAgent.Core.Models;

public static class DocumentStoreShareAccessLevels
{
    public const string Public = "public";
    public const string Authenticated = "authenticated";
    public const string Team = "team";

    public static string Normalize(string? raw)
    {
        var v = (raw ?? string.Empty).Trim().ToLowerInvariant();
        return v switch
        {
            Authenticated => Authenticated,
            Team => Team,
            _ => Public,
        };
    }

    public static bool IsValid(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return true;
        var v = raw.Trim().ToLowerInvariant();
        return v is Public or Authenticated or Team;
    }
}

/// <summary>
/// 知识库分享链接 — 支持整库/单篇范围、三级访问门槛（匿名公开 / 登录可见 / 团队成员）、提取码慢哈希与防下载控制。
/// </summary>
public class DocumentStoreShareLink
{
    private const int Pbkdf2Iterations = 100_000;
    private const int HashByteLength = 32;

    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    /// <summary>短 Token（用于 URL）</summary>
    public string Token { get; set; } = GenerateToken();

    /// <summary>统一短链全局序号（/s/{seq}），0 表示尚未分配。</summary>
    public long ShortSeq { get; set; }

    /// <summary>关联的知识库 ID</summary>
    public string StoreId { get; set; } = string.Empty;

    /// <summary>知识库名称（快照）</summary>
    public string StoreName { get; set; } = string.Empty;

    /// <summary>
    /// 单篇文档分享：指向 DocumentEntry.Id。
    /// null = 分享整个知识库；非 null = 只分享该篇文档。
    /// </summary>
    public string? EntryId { get; set; }

    /// <summary>被分享文档的标题快照（仅单篇分享时有值）</summary>
    public string? EntryTitle { get; set; }

    /// <summary>分享标题（自定义）</summary>
    public string? Title { get; set; }

    /// <summary>分享描述</summary>
    public string? Description { get; set; }

    /// <summary>访问门槛：public（默认，兼容存量）/ authenticated（仅登录用户）/ team（仅库主与共享团队成员）</summary>
    public string AccessLevel { get; set; } = DocumentStoreShareAccessLevels.Public;

    /// <summary>是否允许访客下载原始附件（默认 true 兼容存量；false 时仅允许在线阅读正文，屏蔽并拒绝下载原件）。</summary>
    public bool AllowDownload { get; set; } = true;

    /// <summary>提取码 PBKDF2-SHA256 摘要（Base64，绝不对外序列化）。</summary>
    [JsonIgnore]
    public string? AccessCodeHash { get; set; }

    /// <summary>提取码随机盐（Base64，绝不对外序列化）。</summary>
    [JsonIgnore]
    public string? AccessCodeSalt { get; set; }

    /// <summary>是否启用了提取码保护（只读计算属性，供前端与开放接口安全展示）。</summary>
    public bool HasAccessCode => !string.IsNullOrEmpty(AccessCodeHash) && !string.IsNullOrEmpty(AccessCodeSalt);

    /// <summary>查看次数</summary>
    public long ViewCount { get; set; }
    public DateTime? LastViewedAt { get; set; }

    public string CreatedBy { get; set; } = string.Empty;
    public string? CreatedByName { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    /// <summary>过期时间（null 表示永不过期）</summary>
    public DateTime? ExpiresAt { get; set; }

    public bool IsRevoked { get; set; }

    public void SetAccessCode(string? rawCode)
    {
        var trimmed = rawCode?.Trim();
        if (string.IsNullOrEmpty(trimmed))
        {
            AccessCodeHash = null;
            AccessCodeSalt = null;
            return;
        }

        var salt = RandomNumberGenerator.GetBytes(16);
        var hash = Rfc2898DeriveBytes.Pbkdf2(
            Encoding.UTF8.GetBytes(trimmed),
            salt,
            Pbkdf2Iterations,
            HashAlgorithmName.SHA256,
            HashByteLength);
        AccessCodeSalt = Convert.ToBase64String(salt);
        AccessCodeHash = Convert.ToBase64String(hash);
    }

    public bool VerifyAccessCode(string? providedCode)
    {
        if (!HasAccessCode) return true;
        var trimmed = providedCode?.Trim();
        if (string.IsNullOrEmpty(trimmed)) return false;

        try
        {
            var salt = Convert.FromBase64String(AccessCodeSalt!);
            var expected = Convert.FromBase64String(AccessCodeHash!);
            var actual = Rfc2898DeriveBytes.Pbkdf2(
                Encoding.UTF8.GetBytes(trimmed),
                salt,
                Pbkdf2Iterations,
                HashAlgorithmName.SHA256,
                expected.Length);
            return CryptographicOperations.FixedTimeEquals(actual, expected);
        }
        catch (FormatException)
        {
            return false;
        }
    }

    private static string GenerateToken()
        => Convert.ToBase64String(RandomNumberGenerator.GetBytes(9))
            .Replace("+", "-").Replace("/", "_").TrimEnd('=');
}
