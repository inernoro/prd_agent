using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;

namespace PrdAgent.Core.Models;

/// <summary>
/// 一个成品授权给一位讲师的分支。起点固定在被选中的实现，源树、源任务和开发期对话不授予写权限。
/// </summary>
public sealed class EmergenceTeaching
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string TreeId { get; set; } = "";
    public string NodeId { get; set; } = "";
    public string NodeTitle { get; set; } = "";
    public string BuildId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string CdsUrl { get; set; } = "";
    public string OwnerId { get; set; } = "";
    public string OwnerName { get; set; } = "";
    public string TeacherId { get; set; } = "";
    public string TeacherName { get; set; } = "";
    public string Note { get; set; } = "";
    public TeachingSource Source { get; set; } = new();
    public List<TeachingTurn> Turns { get; set; } = [];
    public List<TeachingDirection> Directions { get; set; } = [];
    public List<TeachingArtifact> Artifacts { get; set; } = [];
    public TeachingShare? Share { get; set; }
    public string State { get; set; } = "idle";
    public string Phase { get; set; } = "";
    public string Failure { get; set; } = "";
    public string RequestId { get; set; } = "";
    public DateTime? RequestedAt { get; set; }
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? RevokedAt { get; set; }

    public static bool UsesWorker(string step) => step is "plan" or "video" or "tutorial";

    public static readonly TimeSpan MaxSilence = TimeSpan.FromMinutes(5);
    public static readonly TimeSpan MaxWait = TimeSpan.FromMinutes(20);
    public static bool QueueHealthy(IReadOnlyCollection<EmergenceTeaching> active, DateTime now) =>
        active.Select(r => r.RequestId).Distinct().Count() == active.Count &&
        active.All(r => r.RequestId.Length != 0 && r.RevokedAt == null &&
            r.UpdatedAt >= now - (r.State == "queued" ? MaxWait : MaxSilence));

    // 工作器的诊断文本可能含路径或原文，只有已知原因能影响前台提示。
    public static string DescribeWorkerFailure(string? code) => code switch
    {
        "source-mismatch" => "交接网页已变化，请联系开发者核对版本后重新交接。",
        "codex-unavailable" => "讲师智能体未能开始创作，请检查工作区登录状态后重试。",
        { } s when s.StartsWith("capture-", StringComparison.Ordinal) => "有一步无法在练习页完成，请核对操作要求后重试。",
        { } s when s.StartsWith("media-", StringComparison.Ordinal) => "教学作品未通过播放或配图检查，请重新生成。",
        _ => "本次创作没有完成，已保留此前成果。请核对要求和工作区连接后重试。"
    };

    public string? RoleFor(string userId)
    {
        if (RevokedAt != null || string.IsNullOrEmpty(userId)) return null;
        if (userId == OwnerId) return TeacherId == OwnerId ? "self" : "owner";
        return userId == TeacherId ? "teacher" : null;
    }

    public bool IsOperator(string userId, string step) =>
        step == "revoke" ? RoleFor(userId) == "owner" : RoleFor(userId) is "teacher" or "self";

    /// <summary>所有入口共用同一顺序。旧教程仍可看，录了新版后要再生成匹配的教程才能分享。</summary>
    public string? Validate(string step, string words, string choice, string? password, string? previousId)
    {
        if (RevokedAt != null) return "交接已收回，请联系开发者重新交接。";
        if (State == "saving") return "正在保存成果，请稍后刷新再操作。";
        var busy = State is "queued" or "running";
        if (step == "revoke") return null;
        if (previousId != null && previousId != RequestId) return "进度已经变化，请刷新确认当前任务。";
        if (step == "cancel") return busy ? null : "当前没有等待或进行中的任务，请刷新查看成果。";
        if (busy) return "讲师智能体正在处理上一条要求，请等它完成或先取消。";
        if (step == "unshare") return Share?.Active == true ? null : "分享已失效，请刷新查看最新状态。";
        if (Share?.Active == true) return "已有生效中的分享，请先取消分享再更新课程。";
        if (words.Length > 2000 || (UsesWorker(step) && string.IsNullOrWhiteSpace(words)))
            return "请说明本次教学要求，最多 2000 字。";
        return step switch
        {
            "plan" => Artifacts.Count == 0 ? null : "练习页已托管，请沿用当前方案继续创作。",
            "host" => Artifacts.Count == 0 && Directions.Any(x => x.Title == choice)
                ? null : "请从本次涌现的教学方向中选择一项，再托管练习页。",
            "video" => Artifacts.Any(x => x.Kind == "host") ? null : "请先将交接的页面托管为练习页。",
            "tutorial" => Artifacts.Any(x => x.Kind == "video") ? null : "请先生成教学视频，再制作跟练教程。",
            "share" when Artifacts.LastOrDefault()?.Kind != "tutorial" => "请先为最新视频生成跟练教程，再分享合集。",
            "share" => password?.Trim().Length is >= 6 and <= 64 ? null : "请设置 6 到 64 个字符的分享密码。",
            _ => "暂不支持这项操作，请刷新后重试。"
        };
    }

    public void Begin(string step, string words, string choice, string clientRequestId)
    {
        // 客户端只提供幂等键。执行凭据由服务端产生，跨分支同名请求也不能串写。
        RequestId = Guid.NewGuid().ToString("N");
        RequestedAt = DateTime.UtcNow;
        Turns.Add(new TeachingTurn
        {
            RequestId = RequestId, ClientRequestId = clientRequestId, Step = step,
            Words = step is "share" or "unshare" or "revoke" ? "" : words,
            Choice = step switch { "host" => choice, "plan" => "", _ => Turns.LastOrDefault()?.Choice ?? "" }
        });
        State = UsesWorker(step) ? "queued" : "saving";
        Phase = State == "queued" ? "等待讲师智能体领取" : "正在保存";
        Failure = "";
    }

    public bool AcceptsWorker(string requestId) => RevokedAt == null && State == "running" &&
        requestId.Length > 0 && RequestId == requestId && Turns.LastOrDefault() is { } turn &&
        turn.RequestId == requestId && UsesWorker(turn.Step);

    public void Finish(string? failure = null)
    {
        State = failure == null ? "idle" : "failed";
        Phase = "";
        Failure = failure ?? "";
    }

    public void Revoke()
    {
        if (Share != null) { Share.Active = false; Share.Url = ""; }
        RevokedAt = DateTime.UtcNow;
        State = "revoked";
        Phase = "";
        Failure = "";
    }

    public static bool IsPlan(List<TeachingDirection>? directions) => directions is { Count: >= 1 and <= 6 } &&
        directions.All(x => x != null && !string.IsNullOrWhiteSpace(x.Title) && x.Title.Length <= 80 &&
            !string.IsNullOrWhiteSpace(x.Detail) && x.Detail.Length <= 500) &&
        directions.Select(x => x.Title.Trim()).Distinct(StringComparer.Ordinal).Count() == directions.Count;

    public static bool IsPage(string? title, string? html) =>
        !string.IsNullOrWhiteSpace(title) && title.Length <= 120 && html is { Length: > 40 } &&
        Encoding.UTF8.GetByteCount(html) <= 1_800_000 &&
        html.TrimStart().StartsWith("<!doctype html", StringComparison.OrdinalIgnoreCase) &&
        html.TrimEnd().EndsWith("</html>", StringComparison.OrdinalIgnoreCase);
}

/// <summary>只保留授权的交付物和验收条件。原画板、参考材料、其他节点与开发者的消息均不复制。</summary>
public sealed class TeachingSource
{
    public string Title { get; set; } = "";
    public string DesignId { get; set; } = "";
    public int Version { get; set; }
    public string Hash { get; set; } = "";
    public string Html { get; set; } = "";
    public List<string> Checks { get; set; } = [];

    public static TeachingSource? Capture(EmergenceBuildDelivery d, string nodeTitle)
    {
        if (d.Frozen <= 0 || d.Frozen != d.Version || string.IsNullOrEmpty(d.DesignId) ||
            d.Checks.Count == 0 || d.Checks.Any(x => x.Status != "passed") ||
            string.IsNullOrWhiteSpace(d.PreviewHtml) || d.PreviewHtml == d.Prototype) return null;
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(d.PreviewHtml))).ToLowerInvariant();
        if (!hash.Equals(d.ImplementationHash, StringComparison.OrdinalIgnoreCase)) return null;
        var title = d.Frames.FirstOrDefault(f => f.Id == d.FrameId)?.Title;
        return new TeachingSource
        {
            Title = string.IsNullOrWhiteSpace(title) ? nodeTitle : title,
            DesignId = d.DesignId, Version = d.Frozen, Hash = hash, Html = d.PreviewHtml,
            Checks = d.Checks.Select(c => c.Rule).ToList()
        };
    }
}

public sealed class TeachingTurn
{
    [JsonIgnore] public string ClientRequestId { get; set; } = "";
    public string RequestId { get; set; } = "";
    public string Step { get; set; } = "";
    public string Words { get; set; } = "";
    public string Choice { get; set; } = "";
    public string Reply { get; set; } = "";
}

public sealed record TeachingDirection(string Title, string Detail);

public sealed class TeachingArtifact
{
    public string Kind { get; set; } = "";
    public string Title { get; set; } = "";
    public string SiteId { get; set; } = "";
    public string Url { get; set; } = "";
    public int Version { get; set; }
    public string Html { get; set; } = "";
    public string? RevisionId { get; set; }
    public DateTime? ContentVersion { get; set; }
    public string? SourceText { get; set; }
}

public sealed class TeachingShare
{
    [JsonIgnore] public string Id { get; set; } = "";
    public string Url { get; set; } = "";
    public bool Active { get; set; }
    public int Views { get; set; }
}
