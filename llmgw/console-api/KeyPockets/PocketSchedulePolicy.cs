namespace PrdAgent.LlmGw.KeyPockets;

/// <summary>
/// 控制台侧三口袋选路与财务自动充值时间判据镜像（与数据面 PrdAgent.Core.Models.GatewayKeyPocketPolicy 逐字对齐，由单元测试逐例行为对照）。
/// </summary>
public static class PocketSchedulePolicy
{
    public const string CollectionName = "llmgw_key_pocket_groups";
    public const int MaxPockets = 3;

    public static string PocketRoleLabel(int slot) => slot switch
    {
        1 => "1号主力口袋",
        2 => "2号超限口袋",
        3 => "3号兜底口袋",
        _ => $"{slot}号口袋",
    };

    public static bool IsPocketEligible(
        int slot,
        string? apiKeyEncrypted,
        string? stateRaw,
        DateTime? nextRefillAt,
        DateTime nowUtc,
        out bool isRefillTrial)
    {
        isRefillTrial = false;
        if (slot is < 1 or > MaxPockets)
            return false;
        if (string.IsNullOrWhiteSpace(apiKeyEncrypted))
            return false;
        var state = (stateRaw ?? "ready").Trim().ToLowerInvariant();
        if (state is "disabled" or "invalid")
            return false;
        if (state == "exhausted")
        {
            if (nextRefillAt.HasValue && nowUtc >= nextRefillAt.Value)
            {
                isRefillTrial = true;
                return true;
            }
            return false;
        }
        return true;
    }

    public static string NormalizeSchedule(string? scheduleRaw)
    {
        var raw = (scheduleRaw ?? string.Empty).Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(raw))
            return "daily:10:00,18:00";
        if (raw == "manual")
            return "manual";
        if (raw.StartsWith("daily:", StringComparison.Ordinal)
            || raw.StartsWith("weekly:", StringComparison.Ordinal)
            || raw.StartsWith("monthly:", StringComparison.Ordinal)
            || raw.StartsWith("interval:", StringComparison.Ordinal))
            return raw;
        return "daily:10:00,18:00";
    }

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
