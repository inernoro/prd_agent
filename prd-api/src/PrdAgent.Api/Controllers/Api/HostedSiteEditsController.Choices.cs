using System.Text;
using AngleSharp.Dom;
using AngleSharp.Html.Parser;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api;

public sealed record SiteChoiceChange(int First, int Count, string From, string To);
internal sealed record SiteChoiceGroup(int Offset, int First, int Total, string Type, string Title,
    string[] Labels, int[] Selected, int[] Disabled, bool RenamesFields);

/// <summary>
/// 入口 HTML 中静态单选和多选组。客户端只能请求两种确定的转换，不能提交 HTML、选择器或属性。
/// 只重写命中的 input 起始标签。文案、值、样式、脚本以及周围 HTML 全部留在原处。
/// </summary>
internal static class SiteChoices
{
    internal const string Kind = "choice";
    private const string Changed = "这组选项已变化，请在当前网页重新选择。";
    private const string Selector = "input[type=checkbox i],input[type=radio i]";
    private const string Container = "fieldset,div,form,ul,ol,section,article,td,[role=group],[role=radiogroup]";
    private sealed record Tag(int Offset, int End, string Source);
    private sealed record Group(SiteChoiceGroup Info, Tag[] Tags, string[]? Converted);

    public static IEnumerable<SiteChoiceGroup> Read(string html) =>
        Parse(html).Select(group => group.Info);

    private static string Text(string? value) => string.Join(" ", (value ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));

    private static string Label(IElement input, ILookup<string, IElement> labels)
    {
        var label = input.Closest("label") ?? (input.Id is { Length: > 0 } id ? labels[id].FirstOrDefault() : null);
        return Text(label?.TextContent ?? input.GetAttribute("aria-label"));
    }

    private static List<Group> Parse(string html, int? convert = null)
    {
        var result = new List<Group>();
        if (!html.Contains("<input", StringComparison.OrdinalIgnoreCase)) return result;
        var ends = new Dictionary<int, int>();
        var parser = new HtmlParser(new HtmlParserOptions
        {
            IsKeepingSourceReferences = true,
            OnToken = (token, range) =>
            {
                if (token.Type == HtmlTokenType.StartTag && token.Data == "input")
                    ends[range.Start.Position - 1] = range.End.Position - 1;
            },
        });
        using var document = parser.ParseDocument(html);
        var all = document.QuerySelectorAll(Selector).ToArray();
        if (all.Length is < 2 or > 2000) return result;
        var labels = document.QuerySelectorAll("label[for]").ToLookup(el => el.GetAttribute("for")!);
        var names = document.QuerySelectorAll("input[name]").ToLookup(el => el.GetAttribute("name")!);
        // 找离控件最近且至少包含两个选项的容器。独立勾选项、脚本生成的控件、混合组不猜。
        var byParent = new Dictionary<IElement, List<int>>();
        foreach (var (el, i) in all.Select((el, i) => (el, i)))
        {
            for (var p = el.ParentElement; p != null; p = p.ParentElement)
            {
                if (!p.Matches(Container)) continue;
                if (!byParent.TryGetValue(p, out var indices)) byParent[p] = indices = new();
                indices.Add(i);
            }
        }
        var owners = all.Select(el =>
        {
            for (var p = el.ParentElement; p != null; p = p.ParentElement)
                if (byParent.TryGetValue(p, out var list) && list.Count >= 2) return p;
            return null;
        }).ToArray();
        foreach (var parent in owners.OfType<IElement>().Distinct())
        {
            var indices = byParent[parent];
            if (indices.Count > 80 || indices.Any(i => owners[i] != parent)) continue;
            var inputs = indices.Select(i => all[i]).ToArray();
            var type = inputs[0].GetAttribute("type")!.ToLowerInvariant();
            if (inputs.Any(x => !type.Equals(x.GetAttribute("type"), StringComparison.OrdinalIgnoreCase)
                    || x.Closest("template,noscript,svg,math,[contenteditable=true]") != null)
                // 同名 radio 跨表单仍能同时选中，不能承诺互斥。显式归属与外层表单都要一致。
                || inputs.Select(x => (x.GetAttribute("form"), x.Closest("form"))).Distinct().Count() > 1) continue;
            var labelText = inputs.Select(x => Label(x, labels)).ToArray();
            if (labelText.Any(l => l.Length is 0 or > 500)) continue;
            var first = indices[0];
            var name = inputs[0].GetAttribute("name");
            var sharedName = !string.IsNullOrWhiteSpace(name) && inputs.All(x => x.GetAttribute("name") == name)
                && names[name].Count() == inputs.Length;
            if (type == "radio" && !sharedName) continue;
            var tags = new List<Tag>();
            foreach (var input in inputs)
            {
                var start = (input.SourceReference?.Position.Position ?? 0) - 1;
                if (!ends.TryGetValue(start, out var end) || end <= start || end > html.Length || html[end - 1] != '>'
                    || !html.AsSpan(start).StartsWith("<input", StringComparison.OrdinalIgnoreCase)
                    || (tags.Count > 0 && tags[^1].End > start)) break;
                tags.Add(new Tag(start, end, html[start..end]));
            }
            if (tags.Count != inputs.Length) continue;
            var heading = parent.Children.FirstOrDefault(e => e.Matches("legend,h1,h2,h3,h4,h5,h6,strong"));
            var title = Text(heading?.TextContent);
            var info = new SiteChoiceGroup(tags[0].Offset, first, all.Length, type,
                title.Length is > 0 and <= 80 ? title : "选项组", labelText,
                Enumerable.Range(0, inputs.Length).Where(i => inputs[i].HasAttribute("checked")).ToArray(),
                Enumerable.Range(0, inputs.Length).Where(i => inputs[i].HasAttribute("disabled")).ToArray(),
                !sharedName && inputs.Any(x => x.HasAttribute("name")));
            string[]? converted = null;
            if (first == convert)
            {
                if (!sharedName)
                {
                    name = $"map-choice-{first + 1}";
                    while (names.Contains(name)) name += "-";
                }
                var single = type == "checkbox";
                var keep = single ? info.Selected.FirstOrDefault(-1) : info.Selected.LastOrDefault(-1);
                for (var i = 0; i < inputs.Length; i++)
                {
                    var input = inputs[i];
                    input.SetAttribute("type", single ? "radio" : "checkbox");
                    if (single) input.SetAttribute("name", name!);
                    if (input.GetAttribute("role") == type) input.SetAttribute("role", single ? "radio" : "checkbox");
                    if (i != keep) input.RemoveAttribute("checked");
                    if (input.HasAttribute("aria-checked")) input.SetAttribute("aria-checked", i == keep ? "true" : "false");
                }
                converted = inputs.Select(input => input.OuterHtml).ToArray();
            }
            result.Add(new Group(info, tags.ToArray(), converted));
        }
        return result;
    }

    private static string Description(SiteChoiceGroup group, string type) =>
        $"{group.Title}（{group.Labels.Length} 项）{(type == "radio" ? "单选" : "多选")}";

    private static string Patch(string html, Tag[] tags, string[] values)
    {
        var output = new StringBuilder();
        var start = 0;
        for (var i = 0; i < tags.Length; i++)
        {
            output.Append(html, start, tags[i].Offset - start).Append(values[i]);
            start = tags[i].End;
        }
        return output.Append(html.AsSpan(start)).ToString();
    }

    public static string Replace(string html, SiteTextChange patch, out TextChangeDetail detail)
    {
        var change = patch.Choice!;
        var group = Parse(html, change.First).SingleOrDefault(g => g.Info.First == change.First)
            ?? throw new InvalidOperationException(Changed);
        var info = group.Info;
        if (patch.Offset != info.Offset || change.Count != info.Labels.Length || change.From != info.Type
            || change.To != (info.Type == "radio" ? "checkbox" : "radio")
            || patch.Original != null || patch.Replacement != null)
            throw new InvalidOperationException(Changed);
        detail = new(info.Offset, info.First, Description(info, change.From), Description(info, change.To), false) { Kind = Kind };
        return Patch(html, group.Tags, group.Converted!);
    }

    public static string Restore(string html, HostedSiteRevision target, HostedSiteRevision previous, out TextChangeDetail detail)
    {
        var change = target.TextChange!;
        if (html != target.Html && !SiteTextChanges.SameMarkup(html, SiteTextChanges.Read(html), target.Html, SiteTextChanges.Read(target.Html)))
            throw new InvalidOperationException(Changed);
        var current = Parse(html).SingleOrDefault(g => g.Info.First == change.Index);
        var old = Parse(previous.Html).SingleOrDefault(g => g.Info.First == change.Index);
        if (current == null || old == null || current.Tags.Length != old.Tags.Length || old.Info.Offset != change.Offset
            || old.Info.Type == current.Info.Type || Description(old.Info, old.Info.Type) != change.Before)
            throw new InvalidOperationException(Changed);
        detail = change with { Offset = current.Info.Offset, Before = change.After, After = change.Before, Undo = true };
        return Patch(html, current.Tags, old.Tags.Select(t => t.Source).ToArray());
    }
}
