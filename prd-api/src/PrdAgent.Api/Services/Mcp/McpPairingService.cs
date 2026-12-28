using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using StackExchange.Redis;

namespace PrdAgent.Api.Services.Mcp;

/// <summary>
/// 配对码仅在创建客户端时交付。Redis 只保留摘要和密文，跨实例用 GETDEL 原子消费。
/// 短码本身是随机解密密钥，不能从数据库、缓存或公开技能说明恢复。
/// </summary>
public sealed class McpPairingService(IDatabase cache, IAgentApiKeyService keys)
{
    public static readonly TimeSpan Lifetime = TimeSpan.FromHours(48);
    private static string CacheKey(byte[] secret) =>
        $"map:pair:v1:{DeploymentScope.Current}:{Convert.ToHexString(SHA256.HashData(secret))}";

    public async Task<string> IssueAsync(string apiKey, TimeSpan? lifetime = null)
    {
        var secret = RandomNumberGenerator.GetBytes(32);
        var name = CacheKey(secret);
        var clear = Encoding.UTF8.GetBytes(apiKey);
        var envelope = new byte[12 + 16 + clear.Length];
        RandomNumberGenerator.Fill(envelope.AsSpan(0, 12));
        using var aes = new AesGcm(secret, 16);
        aes.Encrypt(envelope.AsSpan(0, 12), clear, envelope.AsSpan(28), envelope.AsSpan(12, 16),
            Encoding.UTF8.GetBytes(name));
        var ttl = lifetime is { } custom && custom > TimeSpan.Zero && custom < Lifetime ? custom : Lifetime;
        await cache.StringSetAsync(name, envelope, ttl);
        return WebEncoders.Base64UrlEncode(secret);
    }

    public async Task<string?> RedeemAsync(string? code, CancellationToken ct)
    {
        if (code is not { Length: 43 }) return null;
        byte[] secret;
        try { secret = WebEncoders.Base64UrlDecode(code); }
        catch (FormatException) { return null; }
        if (secret.Length != 32 || WebEncoders.Base64UrlEncode(secret) != code) return null;
        var name = CacheKey(secret);
        var envelope = (byte[]?)await cache.StringGetDeleteAsync(name);
        if (envelope is not { Length: > 28 }) return null;
        var clear = new byte[envelope.Length - 28];
        using var aes = new AesGcm(secret, 16);
        try
        {
            aes.Decrypt(envelope.AsSpan(0, 12), envelope.AsSpan(28), envelope.AsSpan(12, 16), clear,
                Encoding.UTF8.GetBytes(name));
        }
        catch (CryptographicException) { return null; }
        var apiKey = Encoding.UTF8.GetString(clear);
        // 配对期间可能已撤销、停用或删除。这里只交付原客户端，绝不另发一把钥匙。
        var lookup = await keys.LookupByPlaintextAsync(apiKey, ct);
        if (lookup == null) return null;
        await keys.MarkPairedAsync(lookup.Key.Id, ct);
        return apiKey;
    }
}
