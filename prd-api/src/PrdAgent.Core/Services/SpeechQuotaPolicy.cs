using PrdAgent.Core.Models;

namespace PrdAgent.Core.Services;

public sealed record SpeechQuotaLimit(int Base, int Daily, DateTime? ExpandedUntil, bool IncludeQuickCreation);

public static class SpeechQuotaPolicy
{
    public const int Minimum = 2000;
    public const int Maximum = 50_000;

    public static int ClampBase(int value) => Math.Clamp(value, Minimum, Maximum);

    public static SpeechQuotaLimit Resolve(SpeechProfile profile, SpeechQuotaRule? rule, string owner, DateTime now)
    {
        var basic = ClampBase(profile.DailyCharacterQuota);
        var include = rule?.IncludeQuickCreation == true;
        if (rule?.Expansion is { Multiplier: >= 2 } extra && (extra.ExpiresAt == null || extra.ExpiresAt > now)
            && (extra.Scope == "all" || extra.Scope == "users" && extra.UserIds.Contains(owner, StringComparer.Ordinal)))
        {
            // 历史配置可能超过新上限。查询余额与并发预留都在此处封顶，保留当日用量与到期时间。
            var daily = (int)Math.Min(Maximum, (long)basic * extra.Multiplier);
            return new(basic, daily, extra.ExpiresAt, include);
        }
        return new(basic, basic, null, include);
    }

    // 只在真正启用、变更或显式续期时确定截止时间。客户端回传的时间不参与计算。
    public static void Normalize(SpeechQuotaRule rule, SpeechProfile profile, SpeechQuotaRule? previous, DateTime now)
    {
        if (rule.Expansion is not { } extra) return;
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
        // 旧规则已到期时可以保留记录，显式续期或调整时必须重新满足额度上限。
        if (extra.Multiplier < 2 || ((expires == null || expires > now)
            && (long)extra.Multiplier * ClampBase(profile.DailyCharacterQuota) > Maximum))
            throw new SpeechException("QUOTA_MULTIPLIER_INVALID", "扩容倍数至少为 2，扩容后每日额度不能超过 50,000 字。");
        extra.Renew = false;
        extra.ExpiresAt = expires;
    }
}
