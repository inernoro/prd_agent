using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using AngleSharp.Dom;
using AngleSharp.Html.Parser;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>只从本轮作者的明确编排要求取章数和题纲。资料正文、平台示例、旧稿标题均不作指令。</summary>
internal sealed partial record InformationDeliveryOutline(int Count, string[] Titles)
{
    private static readonly string[] Numbers = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"];

    [GeneratedRegex(@"^(?:请)?(?:课程|教程|全文)?(?:使用|采用|分成|分为|安排为|改为|改成|调整为|写成|做成|共|一共|总共|生成)\s*(?<count>1[0-2]|[1-9]|十[一二]?|[一二两三四五六七八九])\s*章(?:$|[,、: ]\s*(?<rest>.*)$)", RegexOptions.CultureInvariant, 250)]
    private static partial Regex ExplicitCount();

    [GeneratedRegex(@"^(?:按|依次(?:是|为)?|分别(?:是|为)?|顺序(?:是|为)?|标题(?:是|为)?|章节(?:是|为)?):?\s*(?<names>[^,。；;:]{1,900}?)(?:来教|来写|来讲|的顺序)?(?:,|$)", RegexOptions.CultureInvariant, 250)]
    private static partial Regex OrderedTopics();

    internal static InformationDeliveryOutline? From(DesignArtifactRun run, int throughRevision)
    {
        if (run.DeliveryTemplateId == null) return null;
        var marker = run.Instruction.IndexOf(InformationDeliveryTemplate.FocusMarker, StringComparison.Ordinal);
        var plan = marker >= 0 ? Read(run.Instruction[(marker + InformationDeliveryTemplate.FocusMarker.Length)..]) : null;
        foreach (var edit in (run.DeliveryCorrections ?? []).Where(c => c.Revision <= throughRevision).OrderBy(c => c.Revision))
            plan = Read(edit.Text, plan);
        return plan;
    }

    private static InformationDeliveryOutline? Read(string instruction, InformationDeliveryOutline? plan = null)
    {
        foreach (var line in instruction.Normalize(NormalizationForm.FormKC).Split(['。', ';', '\r', '\n', '!', '?'], StringSplitOptions.TrimEntries))
        {
            var match = ExplicitCount().Match(line);
            if (!match.Success) continue;
            var number = match.Groups["count"].Value;
            var count = int.TryParse(number, out var value) ? value : Array.IndexOf(Numbers, number == "两" ? "二" : number);
            if (count is < 1 or > 12) continue;
            var rest = match.Groups["rest"].Value;
            var names = OrderedTopics().Match(rest).Groups["names"].Value
                .Split('、', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
            if (names.Length != count || names.Any(name => name.Length > 100) || names.Distinct().Count() != count)
                names = [];
            // 只重复既有章数并没有撤销此前的有序题纲。最后的明确改动优先。
            if (names.Length != 0 || count != plan?.Count)
                plan = new(count, names);
        }
        return plan;
    }

    [GeneratedRegex(@"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?%?)\s*(?:!\s*important\s*)?(?:;|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, 250)]
    private static partial Regex HiddenStyle();

    // 这里仅能核对静态正文结构，样式表和脚本的最终显示仍由浏览器实测验证。
    private static bool Visible(IElement heading)
    {
        if (heading.Closest("[hidden],[aria-hidden=true],template,nav,footer,aside,noscript,style,script") != null)
            return false;
        for (IElement? node = heading; node != null; node = node.ParentElement)
            if (node.GetAttribute("style") is { } style && HiddenStyle().IsMatch(style))
                return false;
        return true;
    }

    internal string? Problem(JsonElement course, string html)
    {
        var chapters = course.GetProperty("chapters");
        if (chapters.GetArrayLength() != Count)
            return $"作者指定 {Count} 章，教程目前有 {chapters.GetArrayLength()} 章。请按原要求重新编排。";
        static string Compact(string text) => string.Concat(text.Normalize(NormalizationForm.FormKC).Where(c => !char.IsWhiteSpace(c)));
        var actual = chapters.EnumerateArray().Select(c => Compact(c.GetProperty("title").GetString() ?? "")).ToArray();
        if (Titles.Length != 0 && !Titles.Select(Compact).SequenceEqual(actual))
            return "教程章名或顺序与作者指定的题纲不一致。请按指定顺序重新编排。";
        using var document = new HtmlParser().ParseDocument(html);
        foreach (var hidden in document.QuerySelectorAll("h2 *").Where(e => !Visible(e)).ToArray())
            hidden.Remove();
        var headings = document.QuerySelectorAll("h2").Where(Visible)
            .Select(h => Compact(h.TextContent)).ToArray();
        // 文首摘要、文后引用不是章节。正文不能漏章、重排或夹进旧稿章节。
        var start = Array.IndexOf(headings, actual[0]);
        return start >= 0 && headings.Skip(start).Take(Count).SequenceEqual(actual)
            && !headings.Take(start).Concat(headings.Skip(start + Count)).Any(actual.Contains)
            ? null : "网页的章节与教程不一致。请按作者指定的章名和顺序逐章核对网页。";
    }
}
