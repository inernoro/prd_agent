using PrdAgent.Core.Models;

namespace PrdAgent.Core.Services;

public sealed record SpeechQuotaLimit(int Base, int Daily, DateTime? ExpandedUntil, bool IncludeQuickCreation);

public static class SpeechQuotaPolicy
{
    public const int Minimum = 2000;
    public const int Maximum = 10_000_000;

    public static SpeechQuotaLimit Resolve(SpeechProfile profile, SpeechQuotaRule? rule, string owner, DateTime now)
    {
        var basic = Math.Max(Minimum, profile.DailyCharacterQuota);
        var include = rule?.IncludeQuickCreation == true;
        if (rule?.Expansion is { } extra && (extra.ExpiresAt == null || extra.ExpiresAt > now)
            && (extra.Scope == "all" || extra.Scope == "users" && extra.UserIds.Contains(owner, StringComparer.Ordinal)))
            return new(basic, checked(basic * extra.Multiplier), extra.ExpiresAt, include);
        return new(basic, basic, null, include);
    }

    // 只在真正启用、变更或显式续期时确定截止时间。客户端回传的时间不参与计算。
    public static void Normalize(SpeechQuotaRule rule, SpeechProfile profile, SpeechQuotaRule? previous, DateTime now)
    {
        if (rule.Expansion is not { } extra) return;
        if (extra.Multiplier < 2 || extra.Multiplier > Maximum / profile.DailyCharacterQuota)
            throw new SpeechException("QUOTA_MULTIPLIER_INVALID", "扩容倍数至少为 2，扩容后每日额度不能超过 10,000,000 字。");
        if (extra.UserIds == null || extra.Scope is not ("all" or "users")
            || extra.Scope == "all" && extra.UserIds.Count != 0
            || extra.Scope == "users" && (extra.UserIds.Count is < 1 or > 50
                || extra.UserIds.Any(id => string.IsNullOrWhiteSpace(id) || id.Length > 200)
                || extra.UserIds.Distinct(StringComparer.Ordinal).Count() != extra.UserIds.Count))
            throw new SpeechException("QUOTA_SCOPE_INVALID", "请选择全员或指定 1 到 50 位不同的使用者。");
        extra.UserIds.Sort(StringComparer.Ordinal);
        DateTime? expires = extra.Duration switch
        {
            "today" => now.Date.AddDays(1),
            "7d" => now.AddDays(7),
            "30d" => now.AddDays(30),
            "permanent" => null,
            _ => throw new SpeechException("QUOTA_DURATION_INVALID", "请选择当天、7 天、30 天或长期。"),
        };
        if (!extra.Renew && previous?.Expansion is { } old && old.Duration == extra.Duration
            && old.Multiplier == extra.Multiplier && old.Scope == extra.Scope && old.UserIds.SequenceEqual(extra.UserIds))
            expires = old.ExpiresAt;
        extra.Renew = false;
        extra.ExpiresAt = expires;
    }
}
