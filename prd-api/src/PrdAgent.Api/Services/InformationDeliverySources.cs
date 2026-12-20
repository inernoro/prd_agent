using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using AngleSharp.Html.Parser;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

// 工作区预检可以指导修订，但不能代替交回时对冻结原件和当轮补答的核对。
internal static partial class InformationDeliverySources
{
    // 有跨地区线索就留给作者判断。这里只限定追问的范围，不能据此补写时区或换算时刻。
    [GeneratedRegex(@"时\s*区|時區|时差|夏令时|标准时间|当地|本地时间|所在地|北京时间|跨(?:国|境|区|地区)|海外|境外|国际|全球|(?:多|各|两|异)地"
        + @"|(?<![a-z])(?:utc|gmt|[ecmp][ds]t|jst|bst|time[\s-]*zones?|local time)(?![a-z])|\d{1,2}:\d{2}(?::\d{2})?\s*(?:[+-]\d\d:?\d\d|Z\b)"
        + @"|(?:按|以|采用|使用)\p{L}{2,10}时间|(?:中[美欧英日]|\p{L}{2,6}[与和、]\p{L}{2,6})(?:团队|交接|协作|合作|接力|联合)"
        + @"|\p{L}{2,6}(?:执行人|团队|办公室|分部)[^。\n]{0,40}?[，,、]\p{L}{2,6}(?:审核人|执行人|团队|办公室|分部)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, 500)]
    private static partial Regex RegionalTime();

    internal static bool HasTimeZoneContext(DesignArtifactRun run, InformationDeliveryCorrection[] corrections)
    {
        var marker = run.Instruction.IndexOf(InformationDeliveryTemplate.FocusMarker, StringComparison.Ordinal);
        var focus = marker < 0 ? run.Instruction : run.Instruction[(marker + InformationDeliveryTemplate.FocusMarker.Length)..];
        // 绝不把工作区自查指令中的反例、旧版草稿或模型写出的提问当作用户资料。
        var evidence = run.KnowledgeReferences.SelectMany(k => new[] { k.Title, k.Content })
            .Concat((run.UploadedSources ?? []).SelectMany(s => new[] { s.FileName, s.Content }))
            .Append(focus).Concat(corrections.Select(c => c.Text));
        return evidence.Any(s => !string.IsNullOrEmpty(s) && RegionalTime().IsMatch(s.Normalize(NormalizationForm.FormKC)));
    }

    [GeneratedRegex(@"(?:记录|登记|记下|填写|填报|记载|注明)([\u4e00-\u9fff]{0,16}?)(?:时间|时刻|日期)", RegexOptions.CultureInvariant, 500)]
    private static partial Regex TimeLog();

    [GeneratedRegex(@"(?:无需|无须|不用|不再|禁止|不必|不得|不可|不允许|不要|免于|勿|已|查看|查阅|查询|检查|核对|历史|系统|自动|是否|可以不)$", RegexOptions.CultureInvariant, 500)]
    private static partial Regex NotAnOrder();

    [GeneratedRegex(@"(?:不超过|不少于|超过|少于|等于)\d+(?:\.\d+)?[条份个项页次件人包天]", RegexOptions.CultureInvariant, 500)]
    private static partial Regex Limit();

    // 在当前谓词附近判断否定和宾语，避免“记录原因并在规定时间内提交”被读成登记时间。
    private static IEnumerable<string> TimeEntries(string text)
    {
        text = Regex.Replace(text, @"(?:并且?|随后|(?<!不)再|以及|同时)(?=记录|登记|记下|填写|填报|记载|注明)", "。");
        foreach (Match match in TimeLog().Matches(text))
        {
            var before = text[Math.Max(0, match.Index - 12)..match.Index];
            var target = match.Groups[1].Value;
            var end = match.Index + match.Length;
            if (NotAnOrder().IsMatch(before) || (end < text.Length && text[end] == '?')
                || Regex.IsMatch(target, @"^[的中里上]|并在|并于|并按|后在|然后|之后|之前|以便|规定|为准|截至")) continue;
            yield return target.TrimEnd('的');
        }
    }

    private static IEnumerable<string> Limits(string text)
    {
        var canonical = text.Replace("大于", "超过").Replace("高于", "超过").Replace("多于", "超过")
            .Replace("超出", "超过").Replace("小于", "少于").Replace("低于", "少于")
            .Replace("正好", "等于").Replace("刚好", "等于").Replace("恰好", "等于");
        return Limit().Matches(canonical).Select(m => m.Value);
    }

    private static string Compact(string text) => string.Concat(text.Normalize(NormalizationForm.FormKC)
        .Where(c => !char.IsWhiteSpace(c) && c is not ('*' or '_')));

    internal static string? Problem(DesignArtifactRun run, string[] replies, JsonElement chapters, string html)
    {
        var originals = run.KnowledgeReferences.Select(k => k.Content)
            .Concat((run.UploadedSources ?? []).Select(u => u.Content))
            .Select(HostedSiteEditRunWorker.EvidenceOf);
        var source = Compact(string.Join('。', originals));
        var answers = Compact(string.Join('。', replies));
        var allowed = TimeEntries(source).Concat(TimeEntries(answers)).ToHashSet(StringComparer.Ordinal);
        var i = 0;
        foreach (var chapter in chapters.EnumerateArray())
        {
            i++;
            // 旧稿及练习草稿可能还没有 steps。完整性由课程结构检查单独处理。
            if (chapter.ValueKind != JsonValueKind.Object || !chapter.TryGetProperty("steps", out var list)
                || list.ValueKind != JsonValueKind.Array) continue;
            var steps = list.EnumerateArray().Where(s => s.ValueKind == JsonValueKind.String)
                .Select(s => Compact(s.GetString()!));
            if (steps.SelectMany(TimeEntries).Any(t => !allowed.Contains(t) && !allowed.Contains("")
                && (t.Length != 0 || allowed.Count == 0)))
                return $"第 {i} 章增加了记录时间的步骤。请核对原文和作者补答是否要求该角色登记时间。";
        }

        if (!html.Contains("作者裁定", StringComparison.Ordinal)) return null;
        var sourceOnly = Limits(source).Except(Limits(answers)).ToHashSet(StringComparer.Ordinal);
        if (sourceOnly.Count == 0) return null;
        using var document = new HtmlParser(new HtmlParserOptions { IsScripting = false }).ParseDocument(html);
        foreach (var label in document.QuerySelectorAll("span,cite,small,strong,b,em"))
        {
            if (label.ChildElementCount != 0 || label.TextContent.Trim().TrimEnd(':', '：').TrimEnd() != "作者裁定"
                || label.ParentElement is not { } parent || !parent.Matches("div,li,p,dd,aside,td,section")
                || parent.Children.Count(c => c.Matches("div,li,p,dd,aside,td,section,article,ul,ol,table")) > 1
                || parent.Children.Any(c => c.LocalName == "cite" && !string.IsNullOrWhiteSpace(c.TextContent)
                    && c.TextContent.Trim().TrimEnd(':', '：').TrimEnd() != "作者裁定")
                || label.Closest("[hidden],[aria-hidden=true],template,noscript") != null) continue;
            var block = Compact(HostedSiteRevisionRules.ExtractVisibleText(parent.OuterHtml));
            if (!block.Contains("作者裁定") || Regex.IsMatch(block, "《|原文|原始|资料|来源|被替代|不采用")) continue;
            if (Limits(block).Any(sourceOnly.Contains))
                return "单独标为作者裁定的数量条件只在原文中出现。请就近区分原始依据和作者补答。";
        }
        return null;
    }
}
