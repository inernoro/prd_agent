using System.Security.Claims;
using System.Text.RegularExpressions;
using PrdAgent.Api.Mcp;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.Mcp;

public sealed record McpLimitState(string Kind, int Base, int Current, int? Next, DateTime? ExpiresAt);

/// <summary>接入台、MCP 和直连共用同一份实际限额。操作记录只由服务端产生。</summary>
public static class McpReliefPolicy
{
    public const string Rate = "rate";
    public static readonly string[] Kinds = { McpUsageService.KindWrite, McpUsageService.KindImage, Rate };

    public static bool IsOwnerSession(AgentApiKey key, ClaimsPrincipal user, string userId) =>
        key.OwnerUserId == userId && user.Identity?.IsAuthenticated == true
        && !user.HasClaim(c => c.Type is "agentApiKeyId" or "appId" or "isAiSuperAccess" or "isStableSmokeAccess"
            || c.Type == "authType" && c.Value is "agent-apikey" or "ai-access-key" or "stable-smoke-signature");

    public static bool CanManage(AgentApiKey key, ClaimsPrincipal user, string userId, DateTime now) =>
        IsOwnerSession(key, user, userId) && AgentApiKey.IsUsableAt(key, now, out _);

    public static McpLimitState Limit(AgentApiKey? key, string kind, DateTime now)
    {
        var (normal, cap) = kind switch
        {
            McpUsageService.KindWrite => (key?.McpDailyWriteQuota ?? McpUsageService.DefaultDailyWriteQuota, 2000),
            McpUsageService.KindImage => (key?.McpDailyImageQuota ?? McpUsageService.DefaultDailyImageQuota, 500),
            Rate => (key?.McpRateLimitPerMin ?? McpUsageService.DefaultRateLimitPerMin, 600),
            _ => throw new ArgumentOutOfRangeException(nameof(kind))
        };
        var active = key?.McpRelief?.Active.FirstOrDefault(e => e.Kind == kind && e.Action == "boost"
            && e.DeploymentSlug == DeploymentScope.CurrentDurable && e.ActorUserId == key.OwnerUserId
            && (e.VoiceGrantId == null || (kind == McpUsageService.KindWrite && e.After == VoiceWriteDelegation.Today
                && VoiceWriteDelegation.Current(key, now)?.Id == e.VoiceGrantId))
            && e.At <= now && e.ExpiresAt > now && e.BaseLimit == normal && e.After > normal && e.After <= cap);
        var current = active?.After ?? normal;
        int? next = current >= cap || current < 1 ? null
            : kind == McpUsageService.KindWrite && current == 200 ? 500 : Math.Min(cap, current * 2);
        return new(kind, normal, current, next, active?.ExpiresAt);
    }

    public static McpReliefEvent Stamp(AgentApiKey key, ClaimsPrincipal user, DateTime now,
        string action, string kind, string? source = null) => new()
    {
        At = now, ActorUserId = key.OwnerUserId, DeploymentSlug = DeploymentScope.CurrentDurable,
        ActorName = McpInputBounds.ForAudit(user.FindFirst("unique_name")?.Value
            ?? user.FindFirst(ClaimTypes.Name)?.Value ?? user.Identity?.Name, 80) ?? "本人",
        Kind = kind, Action = action, SourceLogId = source
    };

    public static McpReliefEvent Plan(AgentApiKey key, string kind, bool restore, DateTime now,
        ClaimsPrincipal user, string? source)
    {
        var state = Limit(key, kind, now);
        var stamp = Stamp(key, user, now, restore ? "restore" : "boost", kind, source);
        stamp.BaseLimit = state.Base;
        stamp.Before = state.Current;
        stamp.After = restore ? state.Base : state.Next ?? throw new InvalidOperationException("已到最高限额");
        if (!restore) stamp.ExpiresAt = kind == Rate ? now.AddMinutes(15) : now.Date.AddDays(1);
        return stamp;
    }

    public static McpReliefLedger Append(AgentApiKey key, DateTime now, params McpReliefEvent[] events)
    {
        var old = key.McpRelief ?? new();
        var active = old.Active.Where(e => e.ExpiresAt > now).ToList();
        var grants = old.VoiceGrants?.Where(g => g.ExpiresAt == null || g.ExpiresAt > now).ToList();
        foreach (var stamp in events)
        {
            if (stamp.Action == "voice-grant") continue;
            if (stamp.Action == "voice-revoke" && stamp.VoiceGrantId != null)
            {
                grants?.RemoveAll(g => g.Id == stamp.VoiceGrantId && g.DeploymentSlug == stamp.DeploymentSlug);
                active.RemoveAll(e => e.VoiceGrantId == stamp.VoiceGrantId && e.DeploymentSlug == stamp.DeploymentSlug);
                continue;
            }
            if ((stamp.Action == "settings" && stamp.Kind == McpUsageService.KindWrite)
                || stamp.Action is "read-only-on" or "voice-disabled")
            {
                grants = null;
                active.RemoveAll(e => e.VoiceGrantId != null);
            }
            // 修改长期上限是密钥级操作，避免日后改回旧值导致先前的放行复活。
            active.RemoveAll(e => e.Kind == stamp.Kind &&
                (stamp.Action == "settings" || e.DeploymentSlug == stamp.DeploymentSlug));
            if (stamp.Action == "boost") active.Add(stamp);
        }
        return new() { Active = active, VoiceGrants = grants, History = old.History.Concat(events).TakeLast(100).ToList() };
    }

    public static (string? Kind, int? Limit) Denial(McpCallLog log)
    {
        if (log.Status != "denied" || log.ScopeDenied) return default;
        if (log.LimitKind is { } kind && Kinds.Contains(kind)) return (kind, log.DeniedLimit);
        // 存量记录只识别当时闸门的三种固定格式。解析结果只用于展示，不能决定授权或额度。
        if (log.ErrorMessage is not { Length: <= 512 } message) return default;
        var match = Regex.Match(message, @"^调用太频繁：这把密钥每分钟最多 ([0-9]{1,9}) 次工具调用，请等一分钟再试。$");
        if (match.Success) return (Rate, int.Parse(match.Groups[1].Value));
        match = Regex.Match(message, @"^今天的(写入|生图)额度用完了（已用 [0-9]+/([0-9]{1,9}) (次|张)，按 UTC 自然日计）。");
        if (!match.Success) return default;
        var limit = int.Parse(match.Groups[2].Value);
        if (match.Groups[1].Value == "生图" && log.ImageCount > 0 && match.Groups[3].Value == "张")
            return (McpUsageService.KindImage, limit);
        return match.Groups[1].Value == "写入" && log.IsWrite && log.ImageCount == 0 && match.Groups[3].Value == "次"
            ? (McpUsageService.KindWrite, limit) : default;
    }
}
