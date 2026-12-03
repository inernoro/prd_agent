using System.Text.RegularExpressions;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.ProductAgent;

/// <summary>仅归一化产品申领输入的方案字段，不改变通知模板或共享登记解析行为。</summary>
public static class ProductVersionNoticeParser
{
    private static readonly Regex Field = new(
        @"^(?:[-*]\s+)?(?<labelStart>\*\*)?(?<label>产品立项方案名称|立项方案名称|产品方案名称|上线方案名称|方案名称|产品方案地址|方案地址|产品方案链接|方案链接)(?<labelEnd>\*\*)?\s*[：:]\s*(?<value>.*)$",
        RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(200));
    private static readonly Regex MarkdownLink = new(
        @"^\[(?<title>[^\r\n]*)\]\((?<url>https?://[^\r\n]+)\)$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(200));

    private static readonly Regex NoticeField = new(
        @"(?<!\S)(?:[-*][ \t]*)?(?:\*\*)?(?<label>项目类别|项目类型|版本类别|版本类型|需求来源|产品立项方案名称|立项方案名称|产品方案名称|上线方案名称|方案名称|产品方案地址|方案地址|产品方案链接|方案链接|项目组成员|项目成员|是否需要\s*UI\s*设计|是否属于\s*AI\s*POC\s*项目|是否为\s*AI\s*POC\s*项目|计划立项时间|立项时间|是否全域开放|全域开放|计划上线时间|上线时间|预计培训时长(?:[（(]分钟[）)])?|预计培训时间|计划培训时间|备注|所属部门|产品负责人|合同签订方|当前开放品牌)(?:\*\*)?[ \t]*[：:][ \t]*",
        RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(200));
    private static readonly Regex Url = new(@"https?://[^\s<>\[\]（）【】]+",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(200));

    public static VersionRegistrationMessageParseResult Parse(string? text, string? kind)
    {
        var input = (text ?? string.Empty).Replace('\u00a0', ' ');
        var fields = NoticeField.Matches(input);
        string? sourceDetails = null;
        for (var index = 0; index < fields.Count; index++)
        {
            if (fields[index].Groups["label"].Value != "需求来源") continue;
            var end = index + 1 < fields.Count ? fields[index + 1].Index : input.Length;
            sourceDetails = input[(fields[index].Index + fields[index].Length)..end].Trim();
            break;
        }
        // 同时支持通知按行粘贴和聊天中空格连写，已有 Markdown 方案解析继续复用。
        input = NoticeField.Replace(input, match => "\n" + match.Value.TrimStart());
        var lines = input.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
        string? titleUrl = null;
        for (var i = 0; i < lines.Length; i++)
        {
            var line = lines[i].Trim();
            var field = Field.Match(line);
            if (!field.Success) continue;
            var label = field.Groups["label"].Value;
            var isUrl = label.EndsWith("地址", StringComparison.Ordinal) || label.EndsWith("链接", StringComparison.Ordinal);
            var value = field.Groups["value"].Value.Trim();
            if (field.Groups["labelStart"].Success && !field.Groups["labelEnd"].Success)
            {
                if (value.StartsWith("**", StringComparison.Ordinal)) value = value[2..].TrimStart();
                else if (value.EndsWith("**", StringComparison.Ordinal)) value = value[..^2].TrimEnd();
            }
            value = Unbold(value);
            if (value.Length == 0)
            {
                var next = i + 1;
                while (next < lines.Length && string.IsNullOrWhiteSpace(lines[next])) next++;
                if (next < lines.Length)
                {
                    var candidate = Unbold(lines[next].Trim());
                    var canRead = isUrl ? ReadUrl(candidate) != null
                        : MarkdownLink.IsMatch(candidate) || !candidate.StartsWith("【", StringComparison.Ordinal)
                          && !Regex.IsMatch(candidate, @"^[^：:]{1,40}[：:]|^[TV]\d+\.\d+\.\d+$", RegexOptions.CultureInvariant);
                    if (canRead) { value = candidate; lines[next] = string.Empty; }
                }
            }
            var link = MarkdownLink.Match(value);
            if (isUrl)
                lines[i] = "方案地址：" + (ReadUrl(value) ?? string.Empty);
            else
            {
                if (link.Success && ReadUrl(link.Groups["url"].Value) is { } url)
                {
                    value = link.Groups["title"].Value;
                    titleUrl ??= url;
                }
                lines[i] = label + "：" + value;
            }
        }
        var result = VersionRegistrationMessageParser.Parse(string.Join("\n", lines), kind);
        if (string.IsNullOrWhiteSpace(result.PlanUrl) && titleUrl != null)
        {
            result.PlanUrl = titleUrl;
            if (!result.MatchedFields.Contains("planUrl")) result.MatchedFields.Add("planUrl");
        }
        if (!string.IsNullOrWhiteSpace(sourceDetails) && sourceDetails != "无")
        {
            // 来源是申请人填写的内容，不根据链接改写成另一种来源。
            result.DemandSource = sourceDetails;
            if (!result.MatchedFields.Contains("demandSource")) result.MatchedFields.Add("demandSource");
        }
        var tapdDetails = sourceDetails ?? input.Trim();
        var links = new List<string>();
        var seenUrls = new HashSet<string>(StringComparer.Ordinal);
        var previousEnd = 0;
        foreach (Match match in Url.Matches(tapdDetails))
        {
            var url = match.Value.TrimEnd('.', ',', '，', '。', ';', '；', ')');
            if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)
                || !(uri.Host.Equals("tapd.cn", StringComparison.OrdinalIgnoreCase)
                    || uri.Host.EndsWith(".tapd.cn", StringComparison.OrdinalIgnoreCase))) continue;
            var prefix = tapdDetails[previousEnd..match.Index].Trim();
            var title = prefix.Split('\n').LastOrDefault()?.Trim().TrimEnd('(').Trim('[', ']');
            previousEnd = match.Index + match.Length;
            if (seenUrls.Add(url)) links.Add(string.IsNullOrWhiteSpace(title) ? url : title + "\n" + url);
        }
        if (links.Count > 0)
        {
            result.RequirementDescription = string.Join("\n", links);
            result.MatchedFields.Add("requirementDescription");
        }
        return result;
    }

    private static string Unbold(string value) => value.Length >= 4 && value.StartsWith("**", StringComparison.Ordinal)
        && value.EndsWith("**", StringComparison.Ordinal) ? value[2..^2].Trim() : value;

    private static string? ReadUrl(string value)
    {
        value = Unbold(value.Trim());
        var link = MarkdownLink.Match(value);
        if (link.Success) value = link.Groups["url"].Value;
        if (value.StartsWith('<') && value.EndsWith('>')) value = value[1..^1];
        return Uri.TryCreate(value, UriKind.Absolute, out var uri)
            && (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp) ? value : null;
    }
}
