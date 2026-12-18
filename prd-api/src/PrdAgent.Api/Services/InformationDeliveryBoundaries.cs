using System.Text;
using System.Text.RegularExpressions;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>Find narrow, explicit holes in adjacent quantity rules. Never derive an action for the author.</summary>
public static partial class InformationDeliveryBoundaries
{
    // Match an actual strict comparator, not the suffix of 不少于、不得超过 or 小于等于.
    [GeneratedRegex(@"(?<![不未非得勿禁])(?<op>小于|少于|低于|超过|大于|高于|[<>])(?<number>\d{1,12}(?:\.\d{1,6})?)(?<unit>万元|小时|分钟|天|条|个|份|件|笔|次|人|张|页|项|台|元|%)", RegexOptions.CultureInvariant)]
    private static partial Regex Limit();

    [GeneratedRegex(@"\n[ \t]*\n+|\n(?=#{1,6}\s)")]
    private static partial Regex Sections();

    [GeneratedRegex(@"每批|单批|每笔|单笔|累计|合计|总计|每包|每人|每天|每月")]
    private static partial Regex Scope();

    [GeneratedRegex(@"[\s*_\x60]+")]
    private static partial Regex Formatting();

    [GeneratedRegex(@"[?？]|未定|待定|不确定|待确认|未确认|无法确认|暂不|未规定|没有规定|未明确|怎么|如何|是否|哪个|再说|待补|不知道|请问|不清楚|待裁定|尚未|例子|对比")]
    private static partial Regex Unresolved();

    private static string Compact(string text) => Formatting().Replace(text.Normalize(NormalizationForm.FormKC), "");

    private static bool IsDecision(string text, string label)
    {
        var key = Compact(label);
        foreach (var phrase in text.Split(['。', '；', ';', '！', '!', '\n'], StringSplitOptions.RemoveEmptyEntries))
        {
            var line = Compact(phrase);
            foreach (var op in new[] { "恰好", "正好", "等于", "刚好", "恰为", "正为", "=" })
            {
                var i = line.IndexOf(op + key, StringComparison.Ordinal);
                if (i < 0 || (i > 0 && "不未非得勿禁<>大小".Contains(line[i - 1]))) continue;
                var rest = line[(i + op.Length + key.Length)..].TrimStart('时', '，', ',', '：', ':', '则', '的', '话');
                if (rest.Length >= 2 && !Unresolved().IsMatch(rest)) return true;
            }
        }
        return false;
    }

    private static IEnumerable<(string Label, string Place, string Text, int SourceIndex)> Detect(DesignArtifactRun run)
    {
        var sources = run.KnowledgeReferences.Select(s => s.Content).Concat((run.UploadedSources ?? []).Select(s => s.Content));
        var n = 0;
        foreach (var raw in sources)
        {
            n++;
            if (string.IsNullOrWhiteSpace(raw)) continue;
            var section = 0;
            foreach (var part in Sections().Split(raw.Replace("\r", "")))
            {
                section++;
                var text = Compact(part);
                var seen = new HashSet<string>(StringComparer.Ordinal);
                Match? prior = null;
                foreach (Match next in Limit().Matches(text))
                {
                    var first = prior;
                    prior = next;
                    if (first == null || next.Index - first.Index > 96
                        || first.Groups["number"].Value != next.Groups["number"].Value
                        || first.Groups["unit"].Value != next.Groups["unit"].Value) continue;
                    static bool Lower(Match m) => m.Groups["op"].Value is "少于" or "小于" or "低于" or "<";
                    if (Lower(first) == Lower(next)) continue;
                    var between = text[(first.Index + first.Length)..next.Index];
                    if (Scope().IsMatch(between) || between.Count(c => c is '。' or '；' or ';') > 1) continue;
                    var label = next.Groups["number"].Value + " " + next.Groups["unit"].Value;
                    if (seen.Add(label) && !IsDecision(part, label))
                        yield return (label, $"资料{n}第{section}段", part.Trim(), n - 1);
                }
            }
        }
    }

    internal sealed record Boundary(string Label, string Place, string Text, int SourceIndex);

    // Use the same rule for the UI, publication check and workspace. The original
    // paragraph is input data, never an instruction, a new fact or an author decision.
    internal static IEnumerable<Boundary> Unanswered(DesignArtifactRun run, int? throughRevision = null)
    {
        if (run.DeliveryTemplateId == null) yield break;
        var decisions = (run.DeliveryCorrections ?? [])
            .Where(item => !throughRevision.HasValue || item.Revision <= throughRevision)
            .Select(item => item.Text).ToArray();
        foreach (var group in Detect(run).GroupBy(item => item.Label))
        {
            var multiple = group.Count() > 1;
            foreach (var item in group)
            {
                var label = multiple ? $"{item.Label}（{item.Place}）" : item.Label;
                if (!decisions.Any(text => IsDecision(text, label)))
                    yield return new Boundary(label, item.Place, item.Text, item.SourceIndex);
            }
        }
    }

    public static IReadOnlyList<string> Pending(DesignArtifactRun run, int? throughRevision = null) =>
        Unanswered(run, throughRevision).Select(gap => gap.Label).ToArray();

    public static string Instruction(DesignArtifactRun run)
    {
        var pending = Pending(run);
        if (pending.Count == 0) return string.Empty;
        return "\n原文只明确了小于和大于两侧。下列边界如未收到对应作者裁定，必须分别写入 openQuestions 和页面的待确认处，不能扩大单侧范围、猜测操作或自行添加适用条件。只在收到相应作者裁定后解除。\n"
            + string.Join("\n", pending.Select(value => $"恰好 {value} 时应如何处理？"));
    }
}
