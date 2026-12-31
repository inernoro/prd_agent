using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.WebUtilities;
using PrdAgent.Api.Mcp;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.Mcp;

/// <summary>授权不进入能力目录，也不接受调用者指定的额度、期限或用户身份。</summary>
public static class VoiceWriteDelegation
{
    public const int Normal = 200;
    public const int Today = 500;
    private const string Write = McpUsageService.KindWrite;

    public static bool Eligible(AgentApiKey key, IReadOnlyList<string> scopes, DateTime now) =>
        CanWrite(key, now) && McpCapabilityCatalog.ScopeSatisfies(scopes, McpCapabilityCatalog.ScopeSpeechGenerate);

    private static bool CanWrite(AgentApiKey key, DateTime now) =>
        !key.ReadOnly && AgentApiKey.IsUsableAt(key, now, out var grace) && !grace
        && key.PendingPairExpiresAt == null && (key.ExpiresAt == null || key.ExpiresAt > now)
        && (key.McpDailyWriteQuota ?? McpUsageService.DefaultDailyWriteQuota) == Normal;

    public static McpVoiceWriteGrant? Registered(AgentApiKey key, DateTime now) =>
        key.McpRelief?.VoiceGrants?.FirstOrDefault(g =>
            g.DeploymentSlug == DeploymentScope.CurrentDurable && g.OwnerUserId == key.OwnerUserId
            && g.KeyId == key.Id && g.GrantedAt <= now && (g.ExpiresAt == null || g.ExpiresAt > now));

    public static McpVoiceWriteGrant? Current(AgentApiKey key, DateTime now) =>
        CanWrite(key, now) ? Registered(key, now) : null;

    public static object? Summary(AgentApiKey key, DateTime now) =>
        Registered(key, now) is { } grant ? new { grant.Id, grant.GrantedAt, grant.ExpiresAt } : null;

    public static McpReliefLedger? Register(AgentApiKey key, ClaimsPrincipal user, string owner,
        IReadOnlyList<string> scopes, string code, DateTime now)
    {
        if (!McpReliefPolicy.CanManage(key, user, owner, now) || !Eligible(key, scopes, now)
            || Registered(key, now) != null || McpReliefPolicy.Limit(key, Write, now).Current != Normal
            || !Guid.TryParseExact(key.Id, "N", out _)) return null;
        using var publicKey = OpenPublicKey(code);
        if (publicKey == null) return null;
        var stamp = McpReliefPolicy.Stamp(key, user, now, "voice-grant", Write);
        var grant = new McpVoiceWriteGrant
        {
            OwnerUserId = owner, OwnerName = stamp.ActorName, KeyId = key.Id, PublicKey = code,
            DeploymentSlug = stamp.DeploymentSlug, GrantedAt = now, ExpiresAt = key.ExpiresAt
        };
        stamp.VoiceGrantId = grant.Id;
        stamp.ExpiresAt = grant.ExpiresAt;
        var ledger = McpReliefPolicy.Append(key, now, stamp);
        (ledger.VoiceGrants ??= new()).Add(grant);
        return ledger;
    }

    public static McpReliefLedger? Revoke(AgentApiKey key, ClaimsPrincipal user, string owner,
        string grantId, DateTime now)
    {
        if (!McpReliefPolicy.CanManage(key, user, owner, now)
            || Registered(key, now) is not { } grant || grant.Id != grantId) return null;
        var stamp = McpReliefPolicy.Stamp(key, user, now, "voice-revoke", Write);
        stamp.VoiceGrantId = grant.Id;
        stamp.Before = McpReliefPolicy.Limit(key, Write, now).Current;
        var ledger = McpReliefPolicy.Append(key, now, stamp);
        stamp.After = ledger.Active.FirstOrDefault(e => e.Kind == Write && e.DeploymentSlug == stamp.DeploymentSlug
            && e.ActorUserId == owner)?.After ?? (key.McpDailyWriteQuota ?? McpUsageService.DefaultDailyWriteQuota);
        return ledger;
    }

    public static McpReliefLedger? Boost(AgentApiKey key, VoiceWriteCommand command,
        IReadOnlyList<string> scopes, DateTime now)
    {
        if (command.Action != "boost" || !command.Fresh(now) || command.KeyId != key.Id
            || key.McpRelief?.Revision != command.Revision || !Eligible(key, scopes, now)
            || Current(key, now) is not { } grant || grant.Id != command.GrantId
            || McpReliefPolicy.Limit(key, Write, now).Current != Normal) return null;

        var end = now.Date.AddDays(1);
        if (grant.ExpiresAt is { } expiry && expiry < end) end = expiry;
        if (key.ExpiresAt is { } keyExpiry && keyExpiry < end) end = keyExpiry;
        var stamp = new McpReliefEvent
        {
            At = now, ActorUserId = key.OwnerUserId, ActorName = grant.OwnerName, DeploymentSlug = grant.DeploymentSlug,
            Action = "boost", Kind = Write, VoiceGrantId = grant.Id,
            Before = Normal, BaseLimit = Normal, After = Today, ExpiresAt = end
        };
        return McpReliefPolicy.Append(key, now, stamp);
    }

    // Apple Security 输出 ANSI X9.63 未压缩的 P-256 公钥，签名使用 X9.62 DER。
    private static ECDsa? OpenPublicKey(string? code)
    {
        if (code is not { Length: 91 } || !code.StartsWith("mq1.", StringComparison.Ordinal)) return null;
        try
        {
            var bytes = WebEncoders.Base64UrlDecode(code[4..]);
            if (bytes.Length != 65 || bytes[0] != 4 || WebEncoders.Base64UrlEncode(bytes) != code[4..]) return null;
            return ECDsa.Create(new ECParameters
            {
                Curve = ECCurve.NamedCurves.nistP256,
                Q = new ECPoint { X = bytes[1..33], Y = bytes[33..] }
            });
        }
        catch (Exception ex) when (ex is FormatException or CryptographicException or ArgumentException) { return null; }
    }

    public static bool Verify(McpVoiceWriteGrant grant, VoiceWriteCommand command)
    {
        using var verifier = OpenPublicKey(grant.PublicKey);
        if (verifier == null || command.GrantId != grant.Id || command.KeyId != grant.KeyId) return false;
        try
        {
            return verifier.VerifyData(Encoding.ASCII.GetBytes(command.Payload),
                WebEncoders.Base64UrlDecode(command.Signature), HashAlgorithmName.SHA256,
                DSASignatureFormat.Rfc3279DerSequence);
        }
        catch (Exception ex) when (ex is FormatException or CryptographicException or ArgumentException) { return false; }
    }
}

// status 只读。boost 必须签入当前版本，任意放行、提前恢复或撤权都会使旧签名失效。
public sealed record VoiceWriteCommand(string KeyId, string GrantId, string Action, string Revision,
    long Timestamp, string Signature)
{
    public string Payload => FormattableString.Invariant($"MapVoiceV1 {KeyId}.{GrantId}.{Action}.{Revision}.{Timestamp}");

    public bool Fresh(DateTime now)
    {
        var seconds = new DateTimeOffset(now).ToUnixTimeSeconds();
        return Timestamp >= seconds - 60 && Timestamp <= seconds + 60 && Timestamp / 86400 == seconds / 86400;
    }

    public static VoiceWriteCommand? Parse(string? header, DateTime now)
    {
        if (header is not { Length: <= 256 } || !header.StartsWith("MapVoiceV1 ", StringComparison.Ordinal)) return null;
        var p = header["MapVoiceV1 ".Length..].Split('.');
        if (p.Length != 6 || !Id(p[0]) || !Id(p[1])
            || !(p[2] == "status" && p[3] == "-" || p[2] == "boost" && Id(p[3]))
            || !long.TryParse(p[4], out var seconds) || p[5].Length is < 8 or > 96) return null;
        var signed = new VoiceWriteCommand(p[0], p[1], p[2], p[3], seconds, p[5]);
        return signed.Fresh(now) && header == signed.Payload + "." + signed.Signature ? signed : null;

        static bool Id(string id) => id.Length == 32 && Guid.TryParseExact(id, "N", out _);
    }
}
