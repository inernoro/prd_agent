using System.Security.Cryptography;
using System.Text;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>
/// 一条方向交出去时怎么写。分两份：
/// 交代（做什么、给谁看、还不知道的）只作为要求；材料（引用的原文）才可以写进作品。
/// 混在一起送，生成服务会把内部交代当成可以发布的内容。
/// </summary>
public static class EmergenceHandoff
{
    /// <summary>后面的话只给模型，不给用户看，也不进重试时回填的要求</summary>
    private const string GuardMark = "\n\n【只用来理解要求，不要写进页面】\n";

    /// <summary>做出来的东西怎么称呼，写进给模型的话里</summary>
    private static string Noun(string kind) => kind switch
    {
        EmergenceWorkKind.Video => "成片", EmergenceWorkKind.Deck => "演示", EmergenceWorkKind.Poster => "画面", _ => "页面",
    };
    /// <summary>网页生成要求的上限是 4000 字，留出补充说明的位置</summary>
    public const int MaxRequestCharacters = 4000;

    /// <summary>同一条方向的同一种作品只有一件</summary>
    public static string WorkId(string nodeId, string kind) => Hash($"emergence-work\n{nodeId}\n{kind}")[..32];

    /// <summary>接手页输入框里预先写好的要求，用户可以改</summary>
    public static string Request(EmergenceWork work)
    {
        var audience = work.Audience.Trim();
        var lines = work.Kind switch
        {
            EmergenceWorkKind.Video => new List<string>
            {
                $"做一支短片，{(audience.Length > 0 ? $"讲给{audience}" : "讲清这件事")}：先说他们卡在哪，再讲「{work.Title.Trim()}」怎么帮到他们。",
                // 「做什么」常常是一张网页、一张卡片，写进来会拍成「怎么做一张网页」
                $"思路：{work.Description.Trim()}", "数字和说法只用带入的原文。",
            },
            EmergenceWorkKind.Deck => new List<string>
            {
                $"做一份 6 页的演示，讲清「{work.Title.Trim()}」，5 分钟讲完。", audience.Length > 0 ? $"讲给{audience}听。" : string.Empty,
                $"思路：{work.Description.Trim()}", "最后一页写要听众决定的一件事。数字和说法只用带入的原文。",
            },
            EmergenceWorkKind.Poster => new List<string>
            {
                $"一张竖版海报，纯平面插画，大色块。", "主标题用一句读者看得懂的话，8 到 14 个字，说这件事对他们有什么用。", $"把这件事画成一个场景，一眼看懂：{work.Description.Trim()}",
                audience.Length > 0 ? $"给{audience}看。" : string.Empty,
            },
            _ => WebLines(),
        };
        var room = 2400;
        var notes = work.Notes.Select(x => $"{EmergenceNoteKind.Label(x.Kind)}：{x.Text.Trim()}").TakeWhile(x => (room -= x.Length) > 0).ToList();
        lines.AddRange(notes);
        if (notes.Count < work.Notes.Count) lines.Add($"另有 {work.Notes.Count - notes.Count} 条写不下，列在上面的交代里，也要做到。");
        return string.Join("\n", lines.Where(x => x.Length > 0));

        List<string> WebLines()
        {
            var web = new List<string> { work.Task.Trim() };
            if (audience.Length > 0) web.Add($"给{audience}看。");
            if (!string.IsNullOrWhiteSpace(work.Description) && work.Description.Trim() != work.Task.Trim()) web.Add($"思路：{work.Description.Trim()}");
            web.Add("数字和说法只用带入的原文。");
            return web;
        }
    }

    /// <summary>真正交给生成服务的要求：用户写的，加上哪些话不能出现</summary>
    public static string Instruction(EmergenceWork work, string request) => Visible(request).Trim() + Guard(work);

    /// <summary>哪些话只用来理解、不能出现在作品里。给模型看，不给用户看</summary>
    public static string Guard(EmergenceWork work)
    {
        var noun = Noun(work.Kind);
        var sb = new StringBuilder(GuardMark);
        if (!string.IsNullOrWhiteSpace(work.Unknown))
            sb.Append("还没有确认的事：").Append(work.Unknown.Trim()).Append("。").Append(noun).AppendLine("不要对这件事下结论，也不要把这句话写出来。"
                // 海报上除了标题和事实不写别的字，没有地方说「先问一下」
                + (work.Kind == EmergenceWorkKind.Poster ? string.Empty : "读者正好是这种情况时，用一句话告诉他：这种情况还没有定下来，先问一下再决定。不要留空，不要只给一个按钮，也不要编联系方式。"));
        sb.Append(noun).Append("只写读者要看的内容。不要出现「做什么」「给谁看」「还不知道」「依据」「资料」这类内部说法，")
          .Append("不要提到资料的名字、段落编号和来源，也不要复述上面的要求。");
        return sb.ToString();
    }

    /// <summary>
    /// 海报只有一句话能说，没有单独的材料通道：能写上去的原文接在要求后面，单独成段。
    /// 除了标题和这些原文，别的字都不要写。
    /// </summary>
    public static string PosterFacts(IReadOnlyList<EmergenceRef> refs) => refs.Count == 0 ? string.Empty
        : "\n\n画面上可以写的事实（只能用这里的数字和说法，挑一两句最有力的，不必都写）：\n" + string.Join("\n", refs.Select(x => x.Quote.Trim()).Distinct().Select(x => $"- {EmergencePrompts.Clip(x, 160)}"))
            + "\n除了标题和上面的事实，画面上不要再写别的字。";

    public static string Visible(string instruction)
    {
        var at = instruction.IndexOf(GuardMark, StringComparison.Ordinal);
        return at < 0 ? instruction : instruction[..at];
    }

    /// <summary>
    /// 可以写进作品的原文。只有原文本身：不带材料名、段号，也不带标题，
    /// 生成服务会把资料里的标题当成页面必须有的章节。
    /// </summary>
    public static DesignUploadedSource Material(EmergenceWork work, IReadOnlyList<EmergenceRef> refs)
    {
        var text = refs.Count > 0
            ? string.Join("\n\n", refs.Select(x => x.Quote.Trim()).Distinct())
            : work.Description.Trim();
        var hash = Hash(text);
        return new DesignUploadedSource
        {
            AttachmentId = hash[..32], FileName = "带入的原文.md", MimeType = "text/markdown", Content = text, ContentHash = hash,
        };
    }

    /// <summary>
    /// 知识条目的正文：这条方向说了什么、依据哪几段。交代不进正文，
    /// 以后拿这篇条目去做网页时，也不会被写给读者看。
    /// </summary>
    public static string EntryBody(EmergenceWork work)
    {
        var sb = new StringBuilder();
        // 知识库拿正文的第一个标题当名字，不写就会叫「依据」
        sb.Append("# ").AppendLine(work.Title.ReplaceLineEndings(" ").Trim()).AppendLine();
        sb.AppendLine(work.Description.Trim()).AppendLine();
        sb.AppendLine("## 依据").AppendLine();
        if (work.Refs.Count > 0)
            foreach (var reference in work.Refs) sb.Append("> ").AppendLine(reference.Quote.Replace("\n", " ", StringComparison.Ordinal)).AppendLine();
        else
            // 旧方向没有逐段依据，照实写，不冒充原文
            sb.AppendLine("来自方向说明，不是逐段核对过的原文：").AppendLine().AppendLine(work.LegacyGrounding?.Trim() ?? "没有写下依据。").AppendLine();
        return sb.ToString().TrimEnd() + "\n";
    }

    /// <summary>评审要勾的一条规则，和用户勾了什么：no 不涉及，yes 涉及并且写了，gap 涉及但还没写，空是没勾</summary>
    public sealed record PlanCheck(string Category, string Text, string? Answer);

    /// <summary>文档头：用户填的几项，加上系统知道的作者、版本和日期</summary>
    public sealed record PlanHead(ReviewPlanHead Filled, string Author, int Version, DateTime Today);

    /// <summary>下一次送的是第几版。评审中途出错的那次没评成，重来还是同一版</summary>
    public static int NextVersion(ReviewSubmission? sent) => sent == null ? 1 : (sent.EmergenceVersion ?? 1) + (sent.Status == ReviewStatuses.Error ? 0 : 1);

    /// <summary>项目目的三句：都是方向上已有的话，按要紧的先后取前三样，不新编</summary>
    private static IEnumerable<string> Purposes(EmergenceWork work, string? goal, IReadOnlyList<EmergenceRef> refs, IReadOnlyList<EmergenceProbe> probes)
    {
        var risks = probes.Where(x => x.State is EmergenceProbeState.Open or EmergenceProbeState.Firm).Select(x => Line(x.Title)).Take(2).ToList();
        var quote = refs.FirstOrDefault(x => x.Quote.Length > 0)?.Quote;
        return new[]
        {
            string.IsNullOrWhiteSpace(goal) ? null : $"解决的问题：{Line(goal)}",
            string.IsNullOrWhiteSpace(work.Audience) ? null : $"帮到的人：{Line(work.Audience)}。{Line(work.Description)}",
            risks.Count == 0 ? null : $"做的时候要避开：{string.Join("；", risks)}",
            string.IsNullOrWhiteSpace(work.Unknown) ? null : $"要先定下来：{Line(work.Unknown)}",
            quote == null ? null : $"从现状出发：{EmergencePrompts.Clip(Line(quote), 80)}",
        }.OfType<string>().Take(3).Select((x, i) => $"{i + 1}. {x}");
    }

    private static string Line(string text) => text.ReplaceLineEndings(" ").Trim();

    /// <summary>
    /// 送评审的方案：把方向、依据、要求、追问和试过的结果排成评审要看的样子，一句判断都不新编。
    /// 依据只放原文，不带材料名和段号。
    /// </summary>
    public static string PlanBody(EmergenceWork work, string? goal, IReadOnlyList<EmergenceRef> refs, IReadOnlyList<EmergenceProbe> probes, EmergenceWork? trial, IReadOnlyList<PlanCheck> checks, PlanHead head)
    {
        var sb = new StringBuilder();
        void Section(string title, IEnumerable<string> lines)
        {
            var text = string.Join("\n\n", lines.Where(x => x.Length > 0));
            if (text.Length > 0) sb.Append("## ").AppendLine(title).AppendLine().AppendLine(text).AppendLine();
        }
        sb.Append("# ").AppendLine(work.Title.ReplaceLineEndings(" ").Trim()).AppendLine().AppendLine(work.Description.Trim()).AppendLine();
        sb.AppendLine("| 文档信息 | 内容 |").AppendLine("| --- | --- |");
        foreach (var (name, value) in new[]
        {
            ("文档名称", work.Title), ("产品线/模块", head.Filled.Product), ("版本", $"V{head.Version}（{head.Today:yyyy-MM-dd}）"),
            ("迭代类型", head.Filled.Iteration), ("作者", head.Author), ("审批人", head.Filled.Approver),
        }) sb.Append("| ").Append(name).Append(" | ").Append(Filled(value).Replace("|", "\\|", StringComparison.Ordinal)).AppendLine(" |");
        sb.AppendLine();
        Section("项目目的", new[] { string.Join("\n", Purposes(work, goal, refs, probes)) });
        Section("要解决的问题", new[] { goal?.Trim() ?? string.Empty });
        Section("现状和依据", refs.Count > 0 ? refs.Where(x => x.Quote.Length > 0).Select(x => "> " + x.Quote.ReplaceLineEndings(" ").Trim())
            : new[] { string.IsNullOrWhiteSpace(work.LegacyGrounding) ? string.Empty : $"{work.LegacyGrounding.Trim()}（来自方向说明，不是逐段核对过的原文）" });
        Section("给谁用", new[] { work.Audience.Trim() });
        Section("实现思路", new[] { $"**功能归属**：{Filled(head.Filled.Place)}", $"**做什么**：{work.Task.Trim()}" });
        // 试出来的要求和限制写在「找人试过的结果」里，这里不再写一遍
        var found = EmergenceTrials.WrittenBack(trial);
        Section("一直要守的", new[] { string.Join("\n", work.Notes.Where(x => !found.Contains(x.Text)).Select(x => $"- {EmergenceNoteKind.Label(x.Kind)}：{x.Text.Trim()}")) });
        Section("想过会出什么问题", probes.Where(x => x.State is EmergenceProbeState.Open or EmergenceProbeState.Firm or EmergenceProbeState.Grown)
            .Select(x => $"**{x.Title}**\n\n{x.Text}\n\n{(x.State == EmergenceProbeState.Open ? "打算这样补" : "已经补上")}：{x.Fix}"));
        Section("找人试过的结果", new[] { EmergenceTrials.Report(trial) });
        Section("还不确定的", new[] { work.Unknown?.Trim() ?? string.Empty });
        if (checks.Count > 0)
        {
            sb.AppendLine("## 全局规则检查清单").AppendLine().AppendLine("| 分类 | 检查项 | 是否涉及 | 方案是否包含 |").AppendLine("| --- | --- | --- | --- |");
            foreach (var check in checks)
                sb.Append("| ").Append(check.Category).Append(" | ").Append(check.Text).Append(" | ")
                    .Append(Box(check.Answer switch { "yes" or "gap" => true, "no" => false, _ => null })).Append(" | ")
                    .Append(Box(check.Answer switch { "yes" => true, "gap" => false, _ => null })).AppendLine(" |");
        }
        return sb.ToString().TrimEnd() + "\n";

        static string Filled(string? value) => string.IsNullOrWhiteSpace(value) ? "待定" : EmergencePrompts.Clip(Line(value), 80);
        static string Box(bool? yes) => $"{(yes == true ? "[√]" : "[ ]")}是 {(yes == false ? "[√]" : "[ ]")}否";
    }

    public static class EntryMetadata
    {
        public const string WorkId = "emergenceWorkId";
        public const string TreeId = "emergenceTreeId";
        public const string NodeId = "emergenceNodeId";
    }

    private static string Hash(string text) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();
}
