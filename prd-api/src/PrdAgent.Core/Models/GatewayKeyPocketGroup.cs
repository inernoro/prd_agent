using MongoDB.Bson.Serialization.Attributes;
using PrdAgent.Core.Attributes;

namespace PrdAgent.Core.Models;

/// <summary>
/// 上游供应方下的独立额度口袋组（方案 A：一个上游可配置多个独立口袋组以隔离财务结算卡，如「主力对话组」「生图隔离组」）。
/// 每个口袋组支持最多 6 个口袋（1 号主力口袋 -> 2 号超限口袋 -> 3~6 号备用兜底口袋按槽位顺延）：
///   - 平时固定走 1 号主力口袋（不乱轮询，保护上游 Prompt Cache 命中率与单卡财务对账）；
///   - 仅当当前口袋触发额度/余额不足（402 或 403/429 计费拒绝）时，当次请求内无感切入下一口袋；
///   - 遇到上游 5xx 全网宕机或连接超时，绝不在同上游的备用口袋浪费重试，直接由扁平模型池切其他上游；
///   - 每个口袋配置独立的财务自动充值刷新时间，到点自动恢复归位靠前口袋。
/// </summary>
[AppOwnership(AppNames.Llm, AppNames.LlmDisplay, IsPrimary = true)]
[BsonIgnoreExtraElements]
public sealed class GatewayKeyPocketGroup
{
    public const string CollectionName = "llmgw_key_pocket_groups";
    public const int MaxPockets = 6;

    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string TenantId { get; set; } = string.Empty;
    public string PlatformId { get; set; } = string.Empty;
    public string Name { get; set; } = string.Empty;
    public string NameNormalized { get; set; } = string.Empty;
    public bool IsDefault { get; set; }
    public bool Enabled { get; set; } = true;
    public string? Remark { get; set; }
    public List<GatewayKeyPocketSlot> Pockets { get; set; } = new();
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

[BsonIgnoreExtraElements]
public sealed class GatewayKeyPocketSlot
{
    /// <summary>口袋槽位：1 = 主力口袋，2 = 超限接力口袋，3 = 应急兜底口袋。</summary>
    public int Slot { get; set; } = 1;
    public string? Label { get; set; }
    public string ApiKeyEncrypted { get; set; } = string.Empty;
    public string? KeyFingerprint { get; set; }
    /// <summary>每次写入/替换槽位密钥时生成的独立凭据版本令牌（避免不足 20 字符的短密钥因展示指纹相同而发生并发旧写回串槽）。</summary>
    public string? KeyVersion { get; set; }

    /// <summary>
    /// 财务自动充值时间表达式（默认按 TimezoneOffsetMinutes 本地时区计算）：
    ///   - "daily:10:00,18:00" 或 "daily:10:00"
    ///   - "weekly:1:10:00" 或 "weekly:1,4:10:00"（1=周一 ... 7=周日）
    ///   - "monthly:1:00:00"（每月第 N 日 HH:mm，1..28）
    ///   - "interval:6h"（耗尽后每 N 小时自动重探）
    ///   - "manual"（仅手工点击已充值恢复）
    /// </summary>
    public string RefillSchedule { get; set; } = "daily:10:00,18:00";
    public int TimezoneOffsetMinutes { get; set; } = 480; // 默认 UTC+8

    /// <summary>口袋状态：ready（可用）/ exhausted（余额耗尽等待充值刷新）/ disabled（停用）。</summary>
    public string State { get; set; } = "ready";
    public DateTime? ExhaustedAt { get; set; }
    public DateTime? NextRefillAt { get; set; }
    public DateTime? LastRecoveredAt { get; set; }
    public DateTime? LastUsedAt { get; set; }
    public string? LastErrorCode { get; set; }
    public string? LastErrorReason { get; set; }
}

/// <summary>
/// 三口袋按序选路与财务自动充值时间计算的纯函数判据（运行时与控制台共用同一套口径）。
/// </summary>
public static class GatewayKeyPocketPolicy
{
    public static string PocketRoleLabel(int slot) => slot switch
    {
        1 => "1号主力口袋",
        2 => "2号超限口袋",
        3 => "3号兜底口袋",
        _ => $"{slot}号口袋",
    };

    /// <summary>判断某个口袋在当前时刻是否可参与调用（含已到达财务充值时间的自动回血试探）。</summary>
    public static bool IsPocketEligible(GatewayKeyPocketSlot? pocket, DateTime nowUtc, out bool isRefillTrial)
    {
        isRefillTrial = false;
        if (pocket is null || pocket.Slot is < 1 or > GatewayKeyPocketGroup.MaxPockets)
            return false;
        if (string.IsNullOrWhiteSpace(pocket.ApiKeyEncrypted))
            return false;
        var state = (pocket.State ?? "ready").Trim().ToLowerInvariant();
        if (state is "disabled" or "invalid")
            return false;
        if (state == "exhausted")
        {
            if (pocket.NextRefillAt.HasValue && nowUtc >= pocket.NextRefillAt.Value)
            {
                isRefillTrial = true;
                return true;
            }
            return false;
        }
        return true;
    }

    /// <summary>
    /// 按 1主力 -> 2超限 -> 3兜底 严格顺序返回当前可用口袋列表。
    /// 只要 1 号主力口袋可用（或已到财务充值刷新时刻），永远排在第一位，避免无脑轮询破坏 Prompt Cache。
    /// </summary>
    public static List<(GatewayKeyPocketSlot Pocket, bool IsRefillTrial)> SelectOrderedEligiblePockets(
        GatewayKeyPocketGroup? group,
        DateTime nowUtc)
    {
        if (group is null || !group.Enabled || group.Pockets is not { Count: > 0 })
            return [];

        var result = new List<(GatewayKeyPocketSlot, bool)>(GatewayKeyPocketGroup.MaxPockets);
        foreach (var pocket in group.Pockets.OrderBy(p => p.Slot))
        {
            if (IsPocketEligible(pocket, nowUtc, out var isTrial))
                result.Add((pocket, isTrial));
        }
        return result;
    }

    /// <summary>
    /// 根据口袋配置的财务充值计划计算下一次自动刷新回池的 UTC 时间。
    /// </summary>
    public static DateTime? ComputeNextRefillUtc(string? scheduleRaw, int timezoneOffsetMinutes, DateTime fromUtc)
    {
        var schedule = (scheduleRaw ?? "daily:10:00,18:00").Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(schedule) || schedule == "manual")
            return null;

        var offset = TimeSpan.FromMinutes(Math.Clamp(timezoneOffsetMinutes, -720, 840));
        var localNow = new DateTimeOffset(DateTime.SpecifyKind(fromUtc, DateTimeKind.Utc)).ToOffset(offset);

        if (schedule.StartsWith("interval:", StringComparison.Ordinal))
        {
            var token = schedule["interval:".Length..].Trim().TrimEnd('h');
            if (int.TryParse(token, out var hours) && hours is >= 1 and <= 720)
                return fromUtc.AddHours(hours);
            return fromUtc.AddHours(6);
        }

        if (schedule.StartsWith("daily:", StringComparison.Ordinal))
        {
            var times = ParseTimeList(schedule["daily:".Length..]);
            if (times.Count == 0) times.Add(new TimeSpan(10, 0, 0));
            for (var dayAdd = 0; dayAdd <= 2; dayAdd++)
            {
                var date = localNow.Date.AddDays(dayAdd);
                foreach (var tod in times)
                {
                    var candidate = new DateTimeOffset(date.Year, date.Month, date.Day, tod.Hours, tod.Minutes, 0, offset);
                    if (candidate > localNow)
                        return candidate.UtcDateTime;
                }
            }
        }

        if (schedule.StartsWith("weekly:", StringComparison.Ordinal))
        {
            // weekly:1,4:10:00 (1=Monday .. 7=Sunday)
            var rest = schedule["weekly:".Length..];
            var firstColon = rest.IndexOf(':');
            if (firstColon > 0)
            {
                var dayTokens = rest[..firstColon].Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
                var days = new HashSet<int>();
                foreach (var dt in dayTokens)
                    if (int.TryParse(dt, out var d) && d is >= 1 and <= 7) days.Add(d);
                if (days.Count == 0) days.Add(1);
                var times = ParseTimeList(rest[(firstColon + 1)..]);
                if (times.Count == 0) times.Add(new TimeSpan(10, 0, 0));

                for (var dayAdd = 0; dayAdd <= 8; dayAdd++)
                {
                    var date = localNow.Date.AddDays(dayAdd);
                    var isoDow = date.DayOfWeek == DayOfWeek.Sunday ? 7 : (int)date.DayOfWeek;
                    if (!days.Contains(isoDow)) continue;
                    foreach (var tod in times)
                    {
                        var candidate = new DateTimeOffset(date.Year, date.Month, date.Day, tod.Hours, tod.Minutes, 0, offset);
                        if (candidate > localNow)
                            return candidate.UtcDateTime;
                    }
                }
            }
        }

        if (schedule.StartsWith("monthly:", StringComparison.Ordinal))
        {
            // monthly:1:00:00
            var rest = schedule["monthly:".Length..];
            var firstColon = rest.IndexOf(':');
            if (firstColon > 0 && int.TryParse(rest[..firstColon], out var dom))
            {
                dom = Math.Clamp(dom, 1, 28);
                var times = ParseTimeList(rest[(firstColon + 1)..]);
                var tod = times.Count > 0 ? times[0] : TimeSpan.Zero;
                for (var monthAdd = 0; monthAdd <= 2; monthAdd++)
                {
                    var targetMonth = new DateTime(localNow.Year, localNow.Month, 1).AddMonths(monthAdd);
                    var candidate = new DateTimeOffset(targetMonth.Year, targetMonth.Month, dom, tod.Hours, tod.Minutes, 0, offset);
                    if (candidate > localNow)
                        return candidate.UtcDateTime;
                }
            }
        }

        // 默认兜底：下一个本地 10:00 或 18:00
        return ComputeNextRefillUtc("daily:10:00,18:00", timezoneOffsetMinutes, fromUtc);
    }

    public static string DescribeSchedule(string? scheduleRaw)
    {
        var s = (scheduleRaw ?? "").Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(s)) return "每日 10:00 / 18:00";
        if (s == "manual") return "仅手动确认恢复";
        if (s.StartsWith("daily:", StringComparison.Ordinal))
            return "每日 " + s["daily:".Length..].Replace(",", " / ");
        if (s.StartsWith("interval:", StringComparison.Ordinal))
            return "每 " + s["interval:".Length..].TrimEnd('h') + " 小时自动重探";
        if (s.StartsWith("weekly:", StringComparison.Ordinal))
        {
            var rest = s["weekly:".Length..];
            var idx = rest.IndexOf(':');
            if (idx > 0)
            {
                var names = rest[..idx].Split(',', StringSplitOptions.RemoveEmptyEntries)
                    .Select(d => d.Trim() switch
                    {
                        "1" => "周一", "2" => "周二", "3" => "周三", "4" => "周四",
                        "5" => "周五", "6" => "周六", "7" => "周日", _ => d
                    });
                return "每" + string.Join("/", names) + " " + rest[(idx + 1)..];
            }
        }
        if (s.StartsWith("monthly:", StringComparison.Ordinal))
        {
            var rest = s["monthly:".Length..];
            var idx = rest.IndexOf(':');
            if (idx > 0) return $"每月 {rest[..idx]} 日 {rest[(idx + 1)..]}";
        }
        return scheduleRaw!;
    }

    private static List<TimeSpan> ParseTimeList(string csv)
    {
        var list = new List<TimeSpan>();
        foreach (var item in csv.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var parts = item.Split(':');
            if (parts.Length >= 2
                && int.TryParse(parts[0], out var hh) && hh is >= 0 and <= 23
                && int.TryParse(parts[1], out var mm) && mm is >= 0 and <= 59)
            {
                list.Add(new TimeSpan(hh, mm, 0));
            }
        }
        list.Sort();
        return list;
    }
}
