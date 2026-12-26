namespace PrdAgent.LlmGw.Organization;

public readonly record struct ServiceKeyAttention(string State, string? Reason);

/// <summary>
/// 接入密钥需处理状态（B8）纯函数判定。
/// 状态集合：'ok' | 'soon' | 'idle' | 'legacy' | 'expired' | 'revoked'。
/// 优先级：已撤销 &gt; 已过期 &gt; 旧共享/待收口撤销 &gt; 即将过期（14 天内） &gt; 长期未用（90 天未用） &gt; 有效正常。
/// </summary>
public static class ServiceKeyAttentionPolicy
{
    public const string StateOk = "ok";
    public const string StateSoon = "soon";
    public const string StateIdle = "idle";
    public const string StateLegacy = "legacy";
    public const string StateExpired = "expired";
    public const string StateRevoked = "revoked";

    public static readonly TimeSpan ExpiringSoonWindow = TimeSpan.FromDays(14);
    public static readonly TimeSpan IdleWindow = TimeSpan.FromDays(90);

    private const string LegacyUnlabeledClientCode = "历史未标注";

    public static ServiceKeyAttention Evaluate(
        bool enabled,
        DateTime? expiresAtUtc,
        DateTime? lastUsedAtUtc,
        DateTime? createdAtUtc,
        string? rotationState,
        string? rotatedByKeyId,
        string? sourceSystem,
        string? clientCode,
        DateTime nowUtc,
        bool isLegacyShared = false)
    {
        if (!enabled)
        {
            var revokedReason = string.Equals(rotationState, "old-key-revoked", StringComparison.OrdinalIgnoreCase)
                ? "轮换完成后旧密钥已撤销"
                : "密钥已撤销";
            return new ServiceKeyAttention(StateRevoked, revokedReason);
        }

        if (expiresAtUtc.HasValue && expiresAtUtc.Value <= nowUtc)
        {
            return new ServiceKeyAttention(StateExpired, "密钥已过期，网关拒绝该凭据调用");
        }

        if (isLegacyShared
            || string.Equals(sourceSystem?.Trim(), "legacy", StringComparison.OrdinalIgnoreCase)
            || string.IsNullOrWhiteSpace(clientCode)
            || string.Equals(clientCode.Trim(), LegacyUnlabeledClientCode, StringComparison.Ordinal))
        {
            return new ServiceKeyAttention(StateLegacy, "旧共享密钥待替换收口");
        }

        if (string.Equals(rotationState, "client-switched", StringComparison.OrdinalIgnoreCase)
            && !string.IsNullOrWhiteSpace(rotatedByKeyId))
        {
            return new ServiceKeyAttention(StateLegacy, "客户端已切换至新密钥，旧密钥待撤销");
        }

        if (expiresAtUtc.HasValue)
        {
            var remaining = expiresAtUtc.Value - nowUtc;
            if (remaining <= ExpiringSoonWindow)
            {
                var daysLeft = Math.Max(1, (int)Math.Ceiling(remaining.TotalDays));
                var reason = remaining < TimeSpan.FromDays(1)
                    ? "将在 24 小时内过期，请尽快轮换"
                    : $"将在 {daysLeft} 天后过期，建议提前轮换";
                return new ServiceKeyAttention(StateSoon, reason);
            }
        }

        if (lastUsedAtUtc.HasValue)
        {
            var idleDuration = nowUtc - lastUsedAtUtc.Value;
            if (idleDuration >= IdleWindow)
            {
                var idleDays = Math.Max(90, (int)Math.Floor(idleDuration.TotalDays));
                return new ServiceKeyAttention(StateIdle, $"已连续 {idleDays} 天未使用，不再使用可撤销");
            }
        }
        else if (createdAtUtc.HasValue && nowUtc - createdAtUtc.Value >= IdleWindow)
        {
            var createdDays = Math.Max(90, (int)Math.Floor((nowUtc - createdAtUtc.Value).TotalDays));
            return new ServiceKeyAttention(StateIdle, $"创建已 {createdDays} 天从未使用，不再使用可撤销");
        }

        return new ServiceKeyAttention(StateOk, null);
    }
}
