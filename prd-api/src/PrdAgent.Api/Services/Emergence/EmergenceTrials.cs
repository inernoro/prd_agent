using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>
/// 试一次：把一条方向还靠不住的地方排成几件事，找真实的人试，再把结果写回来。
/// 有问题的写下试出来怎样，成为限制；要先弄清的写下答案，成为要求。往下拆和做作品时都带着。规矩都在这里，不碰数据库。
/// </summary>
public static class EmergenceTrials
{
    public const int MaxRows = 4;

    /// <summary>要试的几件事：要先弄清的、论点问出来的、给谁看的看不看得明白。没处理的问题排在加固过的前面</summary>
    public static List<EmergenceTrialRow> Rows(EmergenceNode node, IEnumerable<EmergenceProbe> probes)
    {
        var rows = new List<EmergenceTrialRow>();
        if (UnknownOf(node) is { } unknown)
            rows.Add(new() { Id = EmergenceTrialRow.UnknownId, Ask = unknown, How = "拿这句话去问能拍板的人，要到一个明确的答复。", From = "要先弄清" });
        rows.AddRange(probes.Where(x => x.NodeId == node.Id && x.State is EmergenceProbeState.Open or EmergenceProbeState.Firm)
            .OrderBy(x => x.State == EmergenceProbeState.Open ? 0 : 1).ThenBy(x => x.CreatedAt)
            .Select(x => new EmergenceTrialRow { Id = x.Id, Ask = x.Title, How = x.See, From = x.Lens.Title }));
        rows.Add(new()
        {
            Id = "read", Ask = $"{(string.IsNullOrWhiteSpace(node.Audience) ? "第一次看到它的人" : node.Audience.Trim())}用得明白",
            How = "找 5 位试用，不解释，看他们卡在哪一步，再请他们复述一遍。", From = "给谁看",
        });
        return rows.Take(MaxRows).ToList();
    }

    /// <summary>写过任何一件，就不再跟着方向变：试到一半，要试的事不能换掉</summary>
    public static bool Started(EmergenceWork work) => work.SettledAt != null || work.Rows.Any(x => x.Held != null);

    public const int MaxFinding = 120;

    public static bool IsAnswer(EmergenceTrialRow row) => row.Held == true && row.Id == EmergenceTrialRow.UnknownId;

    /// <summary>写回方向的话，就是用户写的那一句：有问题的是限制，弄清了的是要求。问句留在清单里，后面的作品看不懂它要避开什么</summary>
    public static List<EmergenceNote> NotesOf(EmergenceWork work) =>
        work.Rows.Where(x => x.Found != null).Select(x => new EmergenceNote { Kind = IsAnswer(x) ? EmergenceNoteKind.Must : EmergenceNoteKind.Limit, Text = EmergencePrompts.Clip(x.Found!.ReplaceLineEndings(" "), MaxFinding) })
            .DistinctBy(x => x.Text).ToList();

    /// <summary>加上「试出来怎样」以前，有问题的写回方向时是这样一句</summary>
    private static string OldLimit(EmergenceTrialRow row) => $"试过有问题，要避开：{EmergencePrompts.Clip(row.Ask.ReplaceLineEndings(" ").Trim(), 80)}";

    /// <summary>这次试用写回到方向上的是哪几句</summary>
    public static HashSet<string> WrittenBack(EmergenceWork? trial) => trial?.SettledAt == null ? new()
        : NotesOf(trial).Select(x => x.Text).Concat(trial.Rows.Where(x => x.Held == false).Select(OldLimit)).ToHashSet(StringComparer.Ordinal);

    /// <summary>方案里的「找人试过的结果」：只有试出来的话，怎么试是给试的人看的，不写</summary>
    public static string Report(EmergenceWork? trial)
    {
        if (trial?.SettledAt == null) return "还没试。";
        var lines = trial.Rows.Where(x => x.Held == false || x.Found != null)
            .Select(x => $"- {(IsAnswer(x) ? "弄清了，照这个做" : "有问题，要避开")}：{(x.Found ?? x.Ask).ReplaceLineEndings(" ").Trim()}").ToList();
        return lines.Count > 0 ? string.Join("\n", lines) : "试过，没有发现问题，没有留下观察记录。";
    }

    public static (string State, string Label) StateOf(EmergenceWork work)
    {
        var left = work.Rows.Count(x => x.Open);
        var failed = work.Rows.Count(x => x.Held == false);
        if (work.SettledAt != null) return ("done", failed == 0 ? $"试过，{work.Rows.Count} 件都没问题" : $"试过，{failed} 件有问题");
        return ("draft", left == 0 ? "都写好了，还没写回方向" : !Started(work) ? $"{left} 件事等你去试" : $"还有 {left} 件没写结果");
    }

    /// <summary>旧方向没有「要先弄清」，用它当时写的假设和缺口</summary>
    public static string? UnknownOf(EmergenceNode node) => !string.IsNullOrWhiteSpace(node.Unknown) ? node.Unknown.Trim()
        : string.Join("；", node.BridgeAssumptions.Concat(node.MissingCapabilities)) is { Length: > 0 } legacy ? legacy : null;

    /// <summary>试过并写回以后，这件事就不再是「还不知道」：没问题的弄清了，有问题的已经是限制</summary>
    public static string? StillUnknown(EmergenceNode node, EmergenceWork? trial) =>
        UnknownOf(node) is { } unknown && trial?.SettledAt != null && trial.Rows.Any(x => x.Ask == unknown) ? null : UnknownOf(node);
}
