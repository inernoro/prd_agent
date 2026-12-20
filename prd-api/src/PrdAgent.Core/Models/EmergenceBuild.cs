namespace PrdAgent.Core.Models;

/// <summary>一个方向在一个 CDS 项目中的交付记录。原话、智能体原文和实际成果分开保存。</summary>
public sealed class EmergenceBuild
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string TreeId { get; set; } = "";
    public string NodeId { get; set; } = "";
    public string OwnerId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string CdsUrl { get; set; } = "";
    public string State { get; set; } = "idle";
    public string Phase { get; set; } = "";
    public string RequestId { get; set; } = "";
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
    public List<EmergenceBuildTurn> Turns { get; set; } = new();
    public EmergenceBuildDelivery Delivery { get; set; } = new();

    // 只有同一工作区最后一次选版失败，才能继续提交那一份原稿。绝不代替用户定稿。
    public bool CanResumeDesign(string requestId) =>
        State == "failed" && !string.IsNullOrEmpty(requestId) && requestId == RequestId &&
        Turns.LastOrDefault() is { Step: "design", Failure.Length: > 0, Reply.Length: 0 } turn &&
        turn.Id == requestId && Delivery.Frozen == 0 && Delivery.DesignId.Length == 0 &&
        Delivery.Frames.Any(f => f.Id == turn.FrameId);

    /// <summary>只把当前步骤产出的字段写回。较早步骤留下的原文不可由后续任务替换。</summary>
    public bool Accept(EmergenceBuildDelivery result)
    {
        if (Turns.Count == 0 || RequestId != Turns[^1].Id) return false;
        var turn = Turns[^1];
        var d = Delivery;
        static bool Html(string? html) => html is { Length: > 40 and <= 500000 }
            && html.TrimEnd().EndsWith("</html>", StringComparison.OrdinalIgnoreCase);
        if (turn.Step is "board" or "redraw")
        {
            if (!d.Allows(turn.Step, turn.FrameId, false, false) || result.BoardId == d.BoardId ||
                !result.BoardId.StartsWith("BRD-", StringComparison.Ordinal) ||
                result.Revision < 1 || result.Frames.Count != 2 || result.Frames[0].Id == result.Frames[1].Id ||
                result.Frames.Any(f => string.IsNullOrWhiteSpace(f.Id) || string.IsNullOrWhiteSpace(f.Title) || !Html(f.Html))) return false;
            d.BoardId = result.BoardId;
            d.Revision = result.Revision;
            d.Frames = result.Frames;
            return true;
        }
        if (d.BoardId != result.BoardId || d.Revision != result.Revision || d.BoardId.Length == 0) return false;
        if (turn.Step is "design" or "revise")
        {
            if (d.Frozen != 0 || turn.FrameId != result.FrameId || !d.Frames.Any(f => f.Id == result.FrameId)
                || !result.DesignId.StartsWith("DSN-", StringComparison.Ordinal) || result.Version < 1
                || (d.DesignId.Length > 0 && (d.DesignId != result.DesignId || d.Version >= result.Version))
                || result.Checks.Count is 0 or > 80 || result.Checks.Any(c => string.IsNullOrWhiteSpace(c.Rule)
                    || c.Status is not ("passed" or "failed" or "pending")) || !Html(result.Prototype)) return false;
            d.DesignId = result.DesignId;
            d.FrameId = result.FrameId;
            d.Version = result.Version;
            d.Prototype = result.Prototype;
            d.Checks = result.Checks;
            return true;
        }
        if (turn.FrameId != d.FrameId || result.DesignId != d.DesignId || result.FrameId != d.FrameId || result.Version != d.Version ||
            d.Version < 1 || result.Frozen != d.Version || !d.Checks.Any() || d.Checks.Any(c => c.Status != "passed")) return false;
        if (turn.Step == "confirm")
        {
            d.Frozen = result.Frozen;
            return true;
        }
        if (turn.Step != "build" || d.Frozen != d.Version || !Html(result.PreviewHtml) ||
            !Uri.TryCreate(result.PreviewUrl, UriKind.Absolute, out var url) || url.UserInfo.Length > 0 ||
            !(url.Scheme == "https" || url.Scheme == "http" && url.IsLoopback) ||
            result.PreviewHtml == d.Prototype) return false;
        var hash = System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(result.PreviewHtml));
        if (!string.Equals(Convert.ToHexString(hash), result.ImplementationHash, StringComparison.OrdinalIgnoreCase)) return false;
        d.PreviewUrl = result.PreviewUrl;
        d.PreviewHtml = result.PreviewHtml;
        d.ImplementationHash = result.ImplementationHash;
        return true;
    }
}

public sealed class EmergenceBuildTurn
{
    public string Id { get; set; } = "";
    public string Step { get; set; } = "";
    public string Words { get; set; } = "";
    public string Brief { get; set; } = "";
    public string FrameId { get; set; } = "";
    public string Reply { get; set; } = "";
    public string Result { get; set; } = "";
    public string Failure { get; set; } = "";
    public DateTime StartedAt { get; set; } = DateTime.UtcNow;
    public DateTime? EndedAt { get; set; }
}

public sealed class EmergenceBuildDelivery
{
    public string BoardId { get; set; } = "";
    public int Revision { get; set; }
    public List<BuildFrame> Frames { get; set; } = new();
    public string FrameId { get; set; } = "";
    public string DesignId { get; set; } = "";
    public int Version { get; set; }
    public string Prototype { get; set; } = "";
    public List<BuildCriterion> Checks { get; set; } = new();
    public int Frozen { get; set; }
    public string PreviewUrl { get; set; } = "";
    public string PreviewHtml { get; set; } = "";
    public string ImplementationHash { get; set; } = "";

    public bool Allows(string step, string frameId, bool share, bool confirm) => step switch
    {
        "board" => BoardId.Length == 0,
        "redraw" => BoardId.Length > 0 && DesignId.Length == 0 && Frozen == 0 && frameId.Length == 0,
        "design" => share && Frames.Any(f => f.Id == frameId) && DesignId.Length == 0,
        "revise" => Frozen == 0 && DesignId.Length > 0 && FrameId == frameId,
        "confirm" => confirm && FrameId == frameId && Frozen == 0 && DesignId.Length > 0 && Version > 0 &&
                     Checks.Count > 0 && Checks.All(c => c.Status == "passed"),
        "build" => FrameId == frameId && Frozen == Version && Version > 0 && PreviewUrl.Length == 0,
        _ => false
    };
}

public sealed record BuildFrame(string Id, string Title, string Html);
public sealed record BuildCriterion(string Rule, string Status);
