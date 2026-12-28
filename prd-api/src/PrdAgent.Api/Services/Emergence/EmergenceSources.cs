using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>标题一行，排在第几段前面（从 0 数）。原文里照样显示，但不编号：拿标题当依据，等于没有依据</summary>
public sealed record EmergenceHeading(int At, string Text);

/// <summary>这一刻读到的一份材料。Paragraphs 只有能引用的段落。读不到时为空，State 说明是哪一种</summary>
public sealed record LoadedMaterial(
    EmergenceMaterial Material, IReadOnlyList<string> Paragraphs, string State, string? Message = null)
{
    public bool Readable => State == EmergenceMaterialState.Ok;
    public IReadOnlyList<EmergenceHeading> Headings { get; init; } = Array.Empty<EmergenceHeading>();

    // 看不到的材料，名字和所在的库也不给看
    public const string HiddenTitle = "没有权限的材料";
    private bool Hidden => State == EmergenceMaterialState.Denied;
    public string Title => Hidden ? HiddenTitle : Material.Title;
    public string? StoreId => Hidden ? null : Material.StoreId;
    public string? StoreName => Hidden ? null : Material.StoreName;
    public string? EntryId => Hidden ? null : Material.EntryId;
}

public static class EmergenceMaterialState
{
    public const string Ok = "ok";
    public const string Denied = "denied";
    public const string Empty = "empty";
}

/// <summary>
/// 把材料切成段、编上号，再把模型写的编号换回真实的段落。
/// 编号只在这里产生，也只在这里核对：模型写了不存在、没读到或不在范围里的编号，一律不算。
/// </summary>
public sealed partial class EmergenceSources
{
    /// <summary>一次最多读多少字。和「从知识生成网页」同一个量级</summary>
    public const int MaxCharacters = 60_000;
    private const int LongParagraph = 700;
    private const int SplitTarget = 360;

    public sealed record Item(LoadedMaterial Source, int Index, int ReadCount);

    public IReadOnlyList<Item> Items { get; }
    public int Characters { get; }

    private EmergenceSources(IReadOnlyList<Item> items)
    {
        Items = items;
        Characters = items.Sum(x => x.Source.Paragraphs.Take(x.ReadCount).Sum(p => p.Length));
    }

    /// <summary>排出这次读到哪里。每份材料先分到一样多，用不完的再让给别的材料，不会让排在前面的一篇把后面的挤掉</summary>
    public static EmergenceSources Plan(IReadOnlyList<LoadedMaterial> materials, int budget = MaxCharacters)
    {
        var readable = materials.Where(x => x.Readable && x.Paragraphs.Count > 0).ToList();
        var counts = readable.ToDictionary(x => x, _ => 0);
        var left = budget;
        var open = readable.ToList();
        while (open.Count > 0 && left > 0)
        {
            var share = Math.Max(1, left / open.Count);
            var progressed = false;
            foreach (var item in open.ToList())
            {
                var used = 0;
                while (counts[item] < item.Paragraphs.Count)
                {
                    var length = item.Paragraphs[counts[item]].Length;
                    // 第一段总要读到，哪怕它自己就超过份额
                    if (used + length > share && !(counts[item] == 0 && used == 0)) break;
                    if (length > left && counts[item] > 0) break;
                    used += length; left -= length; counts[item]++; progressed = true;
                }
                if (counts[item] >= item.Paragraphs.Count || left <= 0) open.Remove(item);
            }
            if (!progressed) break;
        }
        return new EmergenceSources(readable.Select((x, i) => new Item(x, i + 1, counts[x])).ToList());
    }

    /// <summary>给模型看的全文：每段前面是编号</summary>
    public string ToPrompt()
    {
        var sb = new StringBuilder();
        foreach (var item in Items)
        {
            sb.Append("【材料 M").Append(item.Index).Append("：").Append(item.Source.Material.Title).AppendLine("】");
            for (var i = 0; i < item.ReadCount; i++)
            {
                // 标题没有编号，只让模型知道下面这几段在说什么
                foreach (var heading in item.Source.Headings.Where(x => x.At == i && !SameName(x.Text, item.Source.Material.Title))) sb.Append("（标题）").AppendLine(heading.Text);
                sb.Append('[').Append(Code(item, i + 1)).Append("] ").AppendLine(item.Source.Paragraphs[i]);
            }
            if (item.ReadCount < item.Source.Paragraphs.Count)
                sb.AppendLine($"（这份材料共 {item.Source.Paragraphs.Count} 段，这次只给了前 {item.ReadCount} 段，没给的不要猜）");
            sb.AppendLine();
        }
        return sb.ToString();
    }

    private static string Code(Item item, int paragraph) => $"M{item.Index}-{paragraph}";

    /// <summary>一个编号换成引用。对不上就是空</summary>
    public EmergenceRef? Resolve(string? code)
    {
        var match = code == null ? Match.Empty : SingleCode().Match(code.Trim());
        if (!match.Success || !int.TryParse(match.Groups[1].Value, out var index)
            || !int.TryParse(match.Groups[2].Value, out var paragraph)) return null;
        var item = Items.FirstOrDefault(x => x.Index == index);
        if (item == null || paragraph < 1 || paragraph > item.ReadCount) return null;
        return ToRef(item.Source, paragraph);
    }

    public List<EmergenceRef> ResolveAll(IEnumerable<string> codes) =>
        codes.Select(Resolve).OfType<EmergenceRef>().DistinctBy(x => x.Key).ToList();

    /// <summary>引用换回编号，给模型看用户挑了哪几段。范围变了或原文改了，对不上的就略过</summary>
    public string? CodeOf(EmergenceRef reference)
    {
        var item = Items.FirstOrDefault(x => x.Source.Material.Id == reference.MaterialId);
        if (item == null) return null;
        var paragraph = Locate(item.Source.Paragraphs, reference);
        return paragraph is > 0 && paragraph <= item.ReadCount ? Code(item, paragraph.Value) : null;
    }

    /// <summary>这次读到、但还没被任何方向和目标用过的段落</summary>
    public List<string> UnusedCodes(IReadOnlyCollection<EmergenceRef> cited) => Items.SelectMany(item =>
    {
        var used = UsedParagraphs(item.Source, cited);
        return Enumerable.Range(1, item.ReadCount).Where(x => !used.Contains(x)).Select(x => Code(item, x));
    }).ToList();

    /// <summary>一份材料里被引用过的是哪几段，按现在的位置说。原文改掉了、找不到的不算</summary>
    public static SortedSet<int> UsedParagraphs(LoadedMaterial source, IEnumerable<EmergenceRef> cited) =>
        new(cited.Where(x => x.MaterialId == source.Material.Id).Select(x => Locate(source.Paragraphs, x)).OfType<int>());

    /// <summary>
    /// 回答里的编号换成角标。对不上的编号直接去掉，不留一个点不开的角标。
    /// 同一段在一个回答里只占一个角标。
    /// </summary>
    public (string Text, List<EmergenceRef> Refs) Cite(string answer)
    {
        var refs = new List<EmergenceRef>();
        var text = CodeGroup().Replace(answer, match =>
        {
            var marks = new StringBuilder();
            foreach (Match code in SingleCode().Matches(match.Value))
            {
                if (Resolve(code.Value) is not { } reference) continue;
                var at = refs.FindIndex(x => x.Key == reference.Key);
                if (at < 0) { refs.Add(reference); at = refs.Count - 1; }
                var mark = $"[{at + 1}]";
                if (!marks.ToString().Contains(mark, StringComparison.Ordinal)) marks.Append(mark);
            }
            return marks.ToString();
        });
        // 流式写到一半时，末尾可能停在半个编号上，先不显示
        text = HalfCode().Replace(text, string.Empty);
        return (text.Trim(), refs);
    }

    /// <summary>追问单独保存，不能混入正文、引用或下一轮的对话历史。流式输出也在同一位置截断。</summary>
    public (string Text, List<EmergenceRef> Refs, List<string> FollowUps) Discussion(string raw, IEnumerable<string>? asked = null)
    {
        var start = FollowUpMarker().Match(raw);
        var (text, refs) = Cite(start.Success ? raw[..start.Index] : raw);
        var questions = new List<string>();
        // 流式阶段只显示正文，完成后再用完整提问记录去重一次。
        if (!start.Success || asked is null) return (text, refs, questions);

        static string Key(string question) => question.Trim().TrimEnd('？', '?').TrimEnd();
        var seen = asked.Select(Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var line in raw[start.Index..].Split('\n', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
        {
            var question = FollowUpMarker().Replace(line, "").Trim();
            if (question.Length is < 3 or > 80 || question[^1] is not ('？' or '?')
                || question[..^1].IndexOfAny(['？', '?', '。', '！', '[', '【']) >= 0 || SingleCode().IsMatch(question)
                || !seen.Add(Key(question))) continue;
            questions.Add(question);
            if (questions.Count == 3) break;
        }
        return (text, refs, questions);
    }

    // 只认行首标记。分块可能恰好停在“追”或“追问”后，先不把半个标记显示给用户。
    [GeneratedRegex(@"^[ \t]*追(?:问[:：]|问?\z)", RegexOptions.Multiline)]
    private static partial Regex FollowUpMarker();

    public static EmergenceRef ToRef(LoadedMaterial source, int paragraph) => new()
    {
        MaterialId = source.Material.Id,
        Paragraph = paragraph,
        MaterialTitle = source.Material.Title,
        Quote = source.Paragraphs[paragraph - 1],
        Hash = Hash(source.Paragraphs[paragraph - 1]),
    };

    /// <summary>引用的那一段现在在第几段。还在原位就是原位；挪了位置按指纹找；改过就是空</summary>
    public static int? Locate(IReadOnlyList<string> paragraphs, EmergenceRef reference)
    {
        if (reference.Paragraph >= 1 && reference.Paragraph <= paragraphs.Count
            && Hash(paragraphs[reference.Paragraph - 1]) == reference.Hash) return reference.Paragraph;
        for (var i = 0; i < paragraphs.Count; i++)
            if (Hash(paragraphs[i]) == reference.Hash) return i + 1;
        return null;
    }

    /// <summary>
    /// 引用换成现在的段号。以前标题也算一段，存下来的段号会比现在大，所以段号一律按指纹重新认。
    /// 那时引用的就是标题的，段号记成 0。原文改过、认不出来的不动，打开时会说明原文已更新。
    /// </summary>
    public static EmergenceRef Follow(LoadedMaterial source, EmergenceRef reference)
    {
        var paragraph = Locate(source.Paragraphs, reference) ?? (source.Headings.Any(x => Hash(x.Text) == reference.Hash) ? 0 : reference.Paragraph);
        return paragraph == reference.Paragraph ? reference : new EmergenceRef
        {
            MaterialId = reference.MaterialId, Paragraph = paragraph, MaterialTitle = reference.MaterialTitle, Quote = reference.Quote, Hash = reference.Hash,
        };
    }

    public static string Hash(string text) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant()[..16];

    /// <summary>
    /// 正文切成段：一行一段，去掉只为排版存在的行和行首标记。
    /// 整篇挤在一行的（例如网页转出来的文字）按句子再切，不然引用一段等于引用全文。
    /// </summary>
    public static List<string> Split(string? body, string? title = null) => Read(body, title).Paragraphs;

    /// <summary>
    /// 正文切成段落，标题单独放。标题是 Markdown 的标题行，和跟文章名一样的第一行。
    /// 整篇只有标题的，就当普通段落，不然这份材料一段都用不了。
    /// </summary>
    public static (List<string> Paragraphs, List<EmergenceHeading> Headings) Read(string? body, string? title = null)
    {
        var lines = Lines(body, title);
        var plain = lines.All(x => x.Heading);
        var paragraphs = new List<string>();
        var headings = new List<EmergenceHeading>();
        foreach (var (text, heading) in lines)
            if (heading && !plain) headings.Add(new(paragraphs.Count, text)); else paragraphs.Add(text);
        return (paragraphs, headings);
    }

    private static bool SameName(string text, string? title) =>
        !string.IsNullOrWhiteSpace(title) && string.Equals(EmergenceMaterialService.CleanTitle(text), EmergenceMaterialService.CleanTitle(title), StringComparison.OrdinalIgnoreCase);

    private static List<(string Text, bool Heading)> Lines(string? body, string? title)
    {
        var result = new List<(string Text, bool Heading)>();
        if (string.IsNullOrWhiteSpace(body)) return result;
        var lines = body.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
        var start = 0;
        if (lines[0].Trim() == "---")
        {
            var close = Array.FindIndex(lines, 1, x => x.Trim() is "---" or "...");
            if (close > 0 && close < 60) start = close + 1;
        }
        var code = false;
        for (var i = start; i < lines.Length; i++)
        {
            var line = lines[i].Trim();
            if (line.StartsWith("```", StringComparison.Ordinal) || line.StartsWith("~~~", StringComparison.Ordinal)) code = !code;
            if (line.Length == 0 || LayoutOnly().IsMatch(line)) continue;
            // 代码里的 # 是注释，不是标题
            var heading = !code && (HeadingMark().IsMatch(line) || Underlined(line, i + 1 < lines.Length ? lines[i + 1].Trim() : string.Empty));
            line = Image().Replace(line, string.Empty);
            line = LeadingMark().Replace(line, string.Empty).Replace("**", string.Empty).Replace("__", string.Empty).Trim();
            if (line.StartsWith('|') && line.EndsWith('|'))
                line = string.Join(" | ", line.Trim('|').Split('|').Select(x => x.Trim()));
            if (line.Length == 0) continue;
            heading |= result.Count == 0 && SameName(line, title);
            if (line.Length <= LongParagraph) { result.Add((line, heading)); continue; }
            var sb = new StringBuilder();
            foreach (var sentence in Sentence().Matches(line).Select(x => x.Value))
            {
                // 连句号都没有的超长文本，按长度切，保证每一段都点得清楚
                foreach (var piece in sentence.Length > LongParagraph ? sentence.Chunk(SplitTarget).Select(x => new string(x)) : new[] { sentence })
                {
                    sb.Append(piece);
                    if (sb.Length < SplitTarget) continue;
                    result.Add((sb.ToString().Trim(), false)); sb.Clear();
                }
            }
            if (sb.ToString().Trim() is { Length: > 0 } tail) result.Add((tail, false));
        }
        return result;
    }

    /// <summary>下面画一道线的标题。只认短的、不成句的一行，免得把分隔线上面的正文当成标题</summary>
    private static bool Underlined(string line, string next) =>
        line.Length <= 40 && Underline().IsMatch(next) && !LeadingMark().IsMatch(line) && !line.StartsWith('|') && !"。！？!?；;：:，,".Contains(line[^1]);

    [GeneratedRegex(@"^(?:={3,}|-{3,})$")]
    private static partial Regex Underline();

    [GeneratedRegex(@"^#{1,6}\s+\S")]
    private static partial Regex HeadingMark();

    [GeneratedRegex(@"M(\d{1,3})\s*[-－–—]\s*(\d{1,5})", RegexOptions.IgnoreCase)]
    private static partial Regex SingleCode();

    /// <summary>一组编号，连同外面的括号和中间的顿号</summary>
    [GeneratedRegex(@"[\[【(（]*\s*M\d{1,3}\s*[-－–—]\s*\d{1,5}(?:[\]】)）\s,，、;；和]*[\[【(（]*\s*M\d{1,3}\s*[-－–—]\s*\d{1,5})*\s*[\]】)）]*", RegexOptions.IgnoreCase)]
    private static partial Regex CodeGroup();

    [GeneratedRegex(@"[\[【(（]\s*(?:M[\d\s\-－–—]*)?$", RegexOptions.IgnoreCase)]
    private static partial Regex HalfCode();

    /// <summary>分隔线、代码围栏、表格的横线</summary>
    [GeneratedRegex(@"^(?:[-*_=]{3,}|`{3,}.*|~{3,}.*|\|?[\s:|-]*-{2,}[\s:|-]*\|?)$")]
    private static partial Regex LayoutOnly();

    [GeneratedRegex(@"!\[[^\]]*\]\([^)]*\)")]
    private static partial Regex Image();

    [GeneratedRegex(@"^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?)+")]
    private static partial Regex LeadingMark();

    [GeneratedRegex(@"[^。！？!?；;]+[。！？!?；;]*|[。！？!?；;]+")]
    private static partial Regex Sentence();
}
