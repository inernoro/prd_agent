using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using AngleSharp.Html.Parser;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

// 工作区预检可以指导修订，但不能代替交回时对冻结原件和当轮补答的核对。
internal static partial class InformationDeliverySources
{
    internal sealed record SourceName(int Position, string FileName, string Title);

    // 顺序与边界问题的资料位置一致。仅绑定同一原件自带的首标题，不能用同名或相似内容合并两份资料。
    internal static SourceName[] SourceNames(DesignArtifactRun run)
    {
        var items = run.KnowledgeReferences.Select(k => (Name: k.Title, k.Content))
            .Concat((run.UploadedSources ?? []).Select(s => (Name: s.FileName, s.Content)));
        var names = new List<SourceName>();
        var counts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        void Count(string name) => counts[name] = counts.GetValueOrDefault(name) + 1;
        var position = 0;
        foreach (var (name, content) in items)
        {
            position++;
            var label = (name ?? string.Empty).Trim();
            Count(label);
            using var text = new StringReader((content ?? string.Empty).TrimStart('\uFEFF', '\r', '\n'));
            var first = text.ReadLine()?.TrimStart();
            if (first?.StartsWith("# ", StringComparison.Ordinal) != true) continue;
            var title = first[2..].Trim();
            if (title.Equals(label, StringComparison.OrdinalIgnoreCase)) continue;
            Count(title);
            if (label.Length is > 0 and <= 180 && title.Length is > 0 and <= 180
                && title.IndexOfAny(['<', '>', '《', '》']) < 0)
                names.Add(new(position, label, title));
        }
        return names.Where(n => counts[n.Title] == 1 && counts[n.FileName] == 1).ToArray();
    }

    // 一份原件一个展示名。文件名等于正文首标题时没有别名，仍应能在卡内引用该标题。
    internal static string[] SourceTitles(DesignArtifactRun run, IReadOnlyDictionary<int, string> titled) =>
        run.KnowledgeReferences.Select(k => k.Title)
            .Concat((run.UploadedSources ?? []).Select(u => u.FileName))
            .Select((name, i) => titled.GetValueOrDefault(i + 1, name)?.Trim() ?? "")
            .Where(t => t.Length is > 0 and <= 180).ToArray();

    [GeneratedRegex(@"《([^《》]{1,180})》[和与、及]《([^《》]{1,180})》(?!(?:是|为|属于|指向|指的?是)同一(?:份|个)?(?:资料|文档|原件|文件))", RegexOptions.CultureInvariant, 500)]
    private static partial Regex PairedNames();

    internal static bool DuplicateSource(DesignArtifactRun run, JsonElement course, string readerText, string html)
    {
        var names = SourceNames(run);
        if (names.Length == 0) return false;
        // 同一原文的不同小节、括号内的文件定位信息都可以保留。只检查并列的两份依据。
        var labels = new HashSet<string>(StringComparer.Ordinal);
        if (course.TryGetProperty("sources", out var list) && list.ValueKind == JsonValueKind.Array)
            foreach (var row in list.EnumerateArray())
                if (row.ValueKind == JsonValueKind.String)
                    labels.Add(row.GetString()!.Split(new[] { '|', '｜', '：', ':', '·' }, 2)[0].Trim().Trim('《', '》'));
        if (names.Any(n => labels.Contains(n.FileName) && labels.Contains(n.Title))) return true;
        static string Join(string text) => string.Concat(text.Where(c => !char.IsWhiteSpace(c)));
        var compact = Join(readerText);
        var candidates = names.Select(n => (File: Join(n.FileName), Title: Join(n.Title)))
            .Where(n => compact.Contains($"《{n.File}》", StringComparison.Ordinal)
                && compact.Contains($"《{n.Title}》", StringComparison.Ordinal)).ToArray();
        if (candidates.Length == 0) return false;
        foreach (Match m in PairedNames().Matches(compact))
            if (candidates.Contains((m.Groups[1].Value, m.Groups[2].Value))
                || candidates.Contains((m.Groups[2].Value, m.Groups[1].Value))) return true;

        // 网页卡片可能是唯一漏改的位置。只核对独立署名，不把正文提到的全名当作另一条来源。
        using var document = new HtmlParser(new HtmlParserOptions { IsScripting = false }).ParseDocument(html);
        var cards = new HashSet<string>(StringComparer.Ordinal);
        foreach (var card in document.QuerySelectorAll("article,li,tr,aside,blockquote,.source-card,.source-item,.source-entry"))
        {
            var first = card.QuerySelector("strong,cite,b,th,h3,h4")?.TextContent ?? card.TextContent.Split(new[] { '|', '｜' }, 2)[0];
            cards.Add(Join(first));
        }
        return candidates.Any(n => cards.Contains($"《{n.File}》") && cards.Contains($"《{n.Title}》"));
    }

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

    // 只取能在本轮补答中定位、全部原件中都没有的“前置动作后由谁做什么”。
    // 中间允许插入时限。不同责任人、不同动作或读者练习题不能按同一句话处理。
    internal sealed record Duty(string After, string Role, string Action, string? Target);

    [GeneratedRegex(@"(?<after>确认|批准|审批|签收|完成|审核|验收|复核|核验|提交)(?:之)?后,?(?:再|仍然?|依然|依旧)?(?:由)?"
        + @"(?<role>主管|经理|[一-龥]{1,6}(?:人|员|主管|经理))(?:必须|须|应|负责|需)?"
        + @"(?:在[^。;,!?]{1,32}(?:前|内))?" + Action + @"(?<target>[一-龥]{2,16})?", RegexOptions.CultureInvariant, 500)]
    private static partial Regex AfterDuty();

    // 仅认领同一超时条件下明确写出的动作。多角色或否定句不猜责任人。
    private static IEnumerable<Duty> TimeoutDuties(string sentence)
    {
        if (!Regex.IsMatch(sentence, "超时|逾期") || !Regex.IsMatch(sentence, "批准|记录原因")
            || Regex.IsMatch(sentence, "是否|撤销|取消|(?:并非|不算|未|没有|不属于)(?:超时|逾期)|按时|正常|准时")) yield break;
        var roles = Regex.Matches(sentence, "审核人|审批人|复核人|主管|执行人|提交人|申请人|经办人|管理员")
            .Select(m => m.Value).Distinct().Take(2).ToArray();
        if (roles.Length != 1) yield break;
        var start = Math.Max(sentence.IndexOf(roles[0], StringComparison.Ordinal), Regex.Match(sentence, "超时|逾期").Index);
        foreach (Match action in Regex.Matches(sentence, @"批准(?=$|[。;,!]|并|且|和|及|后|再)|记录原因"))
        {
            if (action.Index < start) continue;
            var clause = sentence[(sentence.LastIndexOf(',', action.Index) + 1)..action.Index];
            if (!Regex.IsMatch(clause, "无须|无需|(?<!不)免|不(?!免除)|未(?!关闭)|别|没有"))
                yield return new("超时", roles[0], action.Value, null);
        }
    }

    private static IEnumerable<Duty> Duties(string compact)
    {
        foreach (var sentence in Regex.Split(compact, @"(?<=[。;!?])"))
        {
            if (sentence.EndsWith('?')) continue;
            foreach (var duty in TimeoutDuties(sentence)) yield return duty;
            foreach (Match m in AfterDuty().Matches(sentence))
            {
                var lead = sentence[(sentence.LastIndexOf(',', m.Index) + 1)..m.Index];
                if (Regex.IsMatch(lead, "是否|撤销|取消|不再|不采[用纳]|未$|假如")) continue;
                yield return new(m.Groups["after"].Value, m.Groups["role"].Value, m.Groups["action"].Value, m.Groups["target"].Value);
            }
        }
    }

    internal static Duty[] ReplyOnlyDuties(DesignArtifactRun run, string[] replies)
    {
        var claims = replies.SelectMany(r => Duties(Compact(r))).Distinct().ToArray();
        if (claims.Length == 0) return [];
        // 原件已规定同一角色在同一条件下做相同动作时，仅核对补答明确换过的对象。
        var known = Duties(Originals(run)).ToLookup(d => d with { Target = null }, d => d.Target);
        var result = new HashSet<Duty>();
        foreach (var claim in claims)
        {
            var key = claim with { Target = null };
            if (!known.Contains(key)) result.Add(key);
            else if (!string.IsNullOrEmpty(claim.Target) && known[key].All(t =>
                         !string.IsNullOrEmpty(t) && !t.EndsWith(claim.Target, StringComparison.Ordinal)
                         && !claim.Target.EndsWith(t, StringComparison.Ordinal))) result.Add(claim);
        }
        return result.ToArray();
    }

    private static string Visible(AngleSharp.Dom.IElement el) =>
        Compact(HostedSiteRevisionRules.ExtractVisibleText(el.OuterHtml)).Trim('。');

    private static bool Hidden(AngleSharp.Dom.IElement el)
    {
        for (var node = el; node != null; node = node.ParentElement)
            if (node.Matches("[hidden],[aria-hidden=true],template,noscript") ||
                node.GetAttribute("style") is { } style &&
                Regex.IsMatch(style, @"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)", RegexOptions.IgnoreCase))
                return true;
        return false;
    }

    private static bool MissingReplyCredit(DesignArtifactRun run, Duty[] claims, string html)
    {
        var labels = SourceTitles(run, SourceNames(run).ToDictionary(n => n.Position, n => n.Title))
            .Select(Compact).ToArray();
        using var doc = new HtmlParser(new HtmlParserOptions { IsScripting = false }).ParseDocument(html);
        const string tag = "span,cite,small,strong,b,em,p,h1,h2,h3,h4,h5,h6";
        foreach (var label in doc.QuerySelectorAll(tag))
        {
            if (label.ParentElement is not { } card || !card.Matches("article,aside,div,li,figure,blockquote")
                || (!label.TextContent.Contains('《') && !label.TextContent.Contains('·')) || Hidden(label)) continue;
            var name = Visible(label).TrimEnd(':');
            bool Section(string prefix) => name.StartsWith(prefix, StringComparison.Ordinal)
                && Regex.IsMatch(name[prefix.Length..], @"^[^。,;!?:]{1,60}$");
            // “文档名 · 操作版”标示当前读物的版本。书名号或实际章节标记仍作为署名。
            bool Edition(string title) => name.StartsWith(title + "·", StringComparison.Ordinal)
                && Regex.IsMatch(name[(title.Length + 1)..], @"^(?:操作|阅读|教学|培训|简明|简洁|精简|完整|图文|移动|手机|桌面|团队|试行|修订)版$");
            if (!labels.Any(t => name == "《" + t + "》" || Section("《" + t + "》·")
                || (Section(t + "·") && !Edition(t)))) continue;
            // 仅看卡片直属的署名及规则，不能从邻卡或子卡借用依据。
            var pieces = card.Children.Where(c => c.Matches(tag) && !Hidden(c)).Select(Visible).ToArray();
            if (pieces.SelectMany(p => Regex.Split(p, @"(?<=[。;!?])")).Any(c => Regex.IsMatch(c, "作者裁定|作者补答|替代裁定")
                && !Regex.IsMatch(c, "(?:未|没有|不)(?:涉及|规定|提及|说明|明确|要求|适用)|没有作者|无作者|并非作者|不是作者|待作者|是否|[?]"))) continue;
            if (pieces.SelectMany(Duties).Any(d => claims.Contains(d) || claims.Contains(d with { Target = null }))) return true;
        }
        return false;
    }

    internal sealed record SectionEvidence(string Title, SectionRule[] Sections);
    internal sealed record SectionRule(string Heading, string[] Anchors);

    // 只从一份小型、分节明确的原稿提取独有的条件原话。不能按相似词推断改写或混合来源。
    internal static SectionEvidence? SectionsFor(DesignArtifactRun run)
    {
        var inputs = run.KnowledgeReferences.Select(k => k.Content)
            .Concat((run.UploadedSources ?? []).Select(s => s.Content)).Take(2).ToArray();
        if (inputs.Length != 1 || inputs[0] is not { Length: > 0 and <= 32768 } text) return null;
        var raw = HostedSiteEditRunWorker.EvidenceOf(text).ReplaceLineEndings("\n").TrimStart('\uFEFF', '\n');
        if (!raw.StartsWith("# ", StringComparison.Ordinal) || raw.Contains("```", StringComparison.Ordinal)
            || raw.Contains("~~~", StringComparison.Ordinal)) return null;
        var parts = raw.Split("\n## ", StringSplitOptions.None);
        if (parts.Length is < 3 or > 17 || parts[0].TrimEnd().Contains('\n')) return null;
        var title = Compact(parts[0][2..]);
        if (title.Length is 0 or > 180) return null;
        var rows = parts.Skip(1).Select(p => p.Split('\n', 2))
            .Select(p => (Heading: Compact(p[0]), Text: p.Length == 1 ? "" : Compact(p[1]))).ToArray();
        if (rows.Any(r => r.Heading.Length is 0 or > 72 || r.Text.Length == 0 || r.Text.Contains('#'))
            || rows.Select(r => r.Heading).Distinct(StringComparer.Ordinal).Count() != rows.Length) return null;
        var sections = rows.Select(row => new SectionRule(row.Heading,
            row.Text.Split('。', ';', ',', '!', '?').Select(Anchor).Where(a => a.Length != 0)
                .Distinct(StringComparer.Ordinal).Take(8)
                .Where(p => !rows.Any(other => other.Heading != row.Heading && other.Text.Contains(p, StringComparison.Ordinal)))
                .ToArray())).ToArray();
        return sections.Any(r => r.Anchors.Length > 0) ? new(title, sections) : null;

        static string Anchor(string clause)
        {
            if (clause.Length is < 7 or > 48) return "";
            if (clause.EndsWith('时')) return clause;
            // 职责清单常把人名或角色放到独立列，保留该角色仍应履行的原动作。
            var duty = Regex.Match(clause, @"^[一-龥]{1,8}(?:人|员|主管)(?<duty>(?:继续|仍须|仍需)[一-龥]{2,24})$");
            return duty.Groups["duty"].Value;
        }
    }

    private static string? SectionProblem(SectionEvidence source, string html)
    {
        // 依据仅管直属容器。子卡片的出处不能套给相邻卡片，已有逐项署名时交给作者判读。
        using var doc = new HtmlParser(new HtmlParserOptions { IsScripting = false }).ParseDocument(html);
        foreach (var footer in doc.QuerySelectorAll("section > p:last-child, section > div > p:last-child"))
        {
            if (footer.Closest("[hidden],[aria-hidden=true],template") != null || footer.ParentElement is not { } scope) continue;
            var marker = "。依据:《" + source.Title + "》";
            if (!Compact(footer.TextContent).StartsWith(marker[1..], StringComparison.Ordinal)) continue;
            var text = Compact(HostedSiteRevisionRules.ExtractVisibleText(scope.OuterHtml)).Trim('。');
            var start = text.LastIndexOf(marker, StringComparison.Ordinal);
            if (start < 0) continue;
            var content = text[..start];
            if (content.Contains('《') || content.Contains("作者裁定", StringComparison.Ordinal)) continue;
            var cited = text[(start + marker.Length)..].TrimStart('—', '·', '-').Split('、');
            if (!cited.All(name => source.Sections.Any(s => name == "“" + s.Heading + "”"))) continue;
            var missing = source.Sections.Where(s => !cited.Contains("“" + s.Heading + "”")
                && s.Anchors.Any(a => content.Contains(a, StringComparison.Ordinal))).Select(s => s.Heading).ToArray();
            if (missing.Length > 0)
                return $"网页引用的小节未覆盖当前条件。请核对《{source.Title}》的“{string.Join("”、“", missing)}”，分别标明依据或合引。";
        }
        return null;
    }

    private static string Compact(string text) => string.Concat(text.Normalize(NormalizationForm.FormKC)
        .Where(c => !char.IsWhiteSpace(c) && c is not ('*' or '_')));

    // 仅给工作区的复核提示。多来源、不同计算对象或范围不明时，不能替作者断定有唯一口径。
    [GeneratedRegex(@"口径|计入|纳入|计数|去重|重复|作废|剔除|排除|过滤|合并|拆单|区分|分别统计|汇总|无效|有效条|"
        + @"另计|含税|含附件|两种|不同|待定|(?:如何|怎样|怎么).{0,6}(?:计算|统计)|统计范围|计算范围|统计方式|计算方式|是否包含|按.{1,24}还是按|"
        + @"(?:导入|原始|订单|商品|明细|记录|业务|实际|申请|用户|客户|多种)(?:条|件|项|个)?数", RegexOptions.CultureInvariant, 500)]
    private static partial Regex CountingScope();

    internal static bool SingleTotal(DesignArtifactRun run, InformationDeliveryCorrection[] corrections)
    {
        var sources = run.KnowledgeReferences.Select(k => (k.Title, k.Content))
            .Concat((run.UploadedSources ?? []).Select(s => (s.FileName, s.Content))).Take(2).ToArray();
        if (sources.Length != 1) return false;
        var (name, content) = sources[0];
        var marker = run.Instruction.IndexOf(InformationDeliveryTemplate.FocusMarker, StringComparison.Ordinal);
        var focus = marker >= 0 ? run.Instruction[(marker + InformationDeliveryTemplate.FocusMarker.Length)..]
            : run.Instruction.StartsWith("按平台模板《", StringComparison.Ordinal) ? "" : run.Instruction;
        var original = Compact(HostedSiteEditRunWorker.EvidenceOf(content));
        var total = Regex.Matches(original, @"(?:统计|清点|计算)总([条份件项个])数");
        if (total.Count != 1 || CountingScope().IsMatch(original) || CountingScope().IsMatch(name)
            || CountingScope().IsMatch(focus) || corrections.Any(c => CountingScope().IsMatch(c.Text))) return false;

        // 同一计量单位、同一界值的三种条件和每份上限都已给出，才建议沿用原文的总数。
        var unit = total[0].Groups[1].Value;
        if (Regex.IsMatch(original, @"(?<!总)" + unit + "数") || Regex.IsMatch(focus, @"总(?:[条份件项个]数|量)")
            || corrections.Any(c => Regex.IsMatch(c.Text, @"总(?:[条份件项个]数|量)"))) return false;
        var limits = Limits(original).ToHashSet(StringComparer.Ordinal);
        if (limits.Count != 3 || !Regex.IsMatch(original, @"每(?:一)?(?:包|批|份)(?:必须|应|须)?(?:少于|小于|低于)\d+" + unit)) return false;
        return limits.Where(s => s.StartsWith("等于", StringComparison.Ordinal) && s.EndsWith(unit, StringComparison.Ordinal))
            .Any(s => limits.Contains("少于" + s[2..]) && limits.Contains("超过" + s[2..]));
    }

    // 共同上限可先讲，逐份验数却需要已有分组。只对资料明确按数量拆分且有逐份上限的场景启用。
    [GeneratedRegex(@"每一?(?<unit>包|批|组)(?:必须|须|应|都|均)?(?:少于|低于|小于|不超过|至多)\d", RegexOptions.CultureInvariant, 500)]
    private static partial Regex GroupCap();

    [GeneratedRegex(@"先(?:逐一)?(?:检查|核对|核验|确认|清点|统计)每一?(?<unit>包|批|组)(?:的?(?:数量|条数|份数|件数|人数)(?!上限|限制|要求|标准|规定|规则|约束)|(?:是否)?(?:都|均|必须|应|须)?(?:少于|低于|小于|不超过|至多)\d)", RegexOptions.CultureInvariant, 500)]
    private static partial Regex GroupInspection();

    // 列表的先后次序本身就表示操作顺序。只看成品分组，排除原料、模板和上限等名词。
    private const string PrepareGroup = @"(?:准备好?|组好|建好|生成|组装|制作|划好|整理好)(?:每一?个?|各个?|所有|全部)?(?:归档|提交|数据|材料|文件)?(?<unit>包|批|组)(?:之?后)?(?=[,。;!?]|$)";
    [GeneratedRegex(PrepareGroup, RegexOptions.CultureInvariant, 500)]
    private static partial Regex GroupPreparation();

    // 每步可以先引用规则再写操作。只匹配明确的命令，不把“可单包提交”、岗位职责、
    // 提交前的检查、已完成的动作或下一批材料当成这次提交或准备。
    [GeneratedRegex(@"^(?:先|再|然后|接着|随后)?(?:由)?(?:执行人|提交人|经办人|操作人)?(?:先|再|须|应|必须|需要|请|按顺序){0,3}"
        + @"(?:(?<prepare>准备好?)|(?:逐(?<each>包|批|组))?提交)(?<object>归档|数据|材料|文件)?(?<unit>包|批|组)?(?=并(?:记录|登记|保存)|$)",
        RegexOptions.CultureInvariant, 500)]
    private static partial Regex GroupCommand();

    private static IEnumerable<(bool Preparation, string Name)> GroupCommands(string text, string unit)
    {
        foreach (Match sentence in Regex.Matches(text, @"[^。;!?]+[。;!?]?"))
        {
            if (sentence.Value.EndsWith('?')) continue;
            foreach (var part in Regex.Split(sentence.Value.TrimEnd('。', ';', '!'), @"[,:]"))
            {
                var command = GroupCommand().Match(part);
                if (!command.Success) continue;
                var each = command.Groups["each"].Value;
                var target = command.Groups["unit"].Value;
                var name = command.Groups["object"].Value;
                if ((each.Length > 0 && each != unit) || (target.Length > 0 && target != unit)) continue;
                // 允许“逐包提交”省略宾语，但不推断“提交材料”或“准备”的对象。
                if (target.Length == 0 && (each.Length == 0 || name.Length > 0)) continue;
                yield return (command.Groups["prepare"].Success, name);
            }
        }
    }

    // 有序项的动作在标题，正文往往只是解释。按可见项逐对读，不把序号和说明串去下一步。
    private static string? OrderedGroupProblem(IEnumerable<string> steps, string unit)
    {
        var prepare = false;
        var submitted = new Dictionary<string, int>();
        var index = 0;
        foreach (var item in steps)
        {
            var text = Regex.Replace(Compact(item), @"^。*(?:(?:步骤|第)?[一二三四五六七八九十\d]{1,3}(?:步)?[。.:、)-]*)?", "");
            if (text.Length == 0) continue;
            index++;
            foreach (var (preparation, name) in GroupCommands(text, unit))
            {
                if (!preparation)
                    submitted.TryAdd(name, index);
                else if (submitted.TryGetValue(name, out var step) || submitted.TryGetValue("", out step))
                {
                    var position = step == index ? $"第 {step} 步中先提交才准备" : $"第 {step} 步先提交，第 {index} 步才准备";
                    return $"分组步骤倒置。{position}。请把准备放在提交前，同步调整网页、教程与讲稿，保留条件和出处。";
                }
            }
            var lead = Regex.Split(text, @"[。;!?:]")[0];
            var affirmative = !text.StartsWith(lead + "?", StringComparison.Ordinal)
                && !Regex.IsMatch(lead, @"无需|不必|是否先|勿|不能|不应|不要|不得|禁止|不可|不再|重新分|已分|已选|已确定|已决定|分好|负责|职责");
            if (prepare && affirmative && Regex.IsMatch(lead,
                @"(?:选择|决定|判断|确定)(?:并|是否|如何|采用|允许的|单" + unit + @"(?:或是|或者|或|还是|与|和|、)){0,3}分" + unit + @"(?=方式|方案|提交|处理|,|$)"
                + @"|(?:按|根据|依据)(?:提交|本次|归档|条目|记录|的){0,3}(?:数量|总量|总数|总条数)(?:条件|规则|要求|范围|来|进行|决定|确定|执行){0,3}分" + unit + @"(?=,|$|并|再|提交)"))
                return $"分组步骤倒置。第 {index - 1} 步先准备实际各份，第 {index} 步才决定怎么拆分。请同步调整网页步骤标题、教程与讲稿。若只收集原料，写清准备的对象。";
            prepare = affirmative && GroupPreparation().Matches(lead).Any(m => m.Groups["unit"].Value == unit)
                && !Regex.IsMatch(text, @"只(?:需|是|要)?(?:收集|整理|准备)(?:原始|待)|(?:不|未|无需)(?:组|分)" + unit);
        }
        return null;
    }

    private const string GroupOrderError = "分组步骤倒置。可以先说明共同上限。先按总量选择是否拆分，再准备实际各份、核对数量。请核对原文和补答。";

    private static string? OrderedPageProblem(string html, string unit)
    {
        using var doc = new HtmlParser(new HtmlParserOptions { IsScripting = false }).ParseDocument(html);
        // 只在这份临时解析树内由内向外检查，子列表的命令不能冒充父项命令。
        foreach (var list in doc.QuerySelectorAll("ol,ul").Reverse())
        {
            if (!Hidden(list))
            {
                var items = list.Children.Where(c => c.LocalName == "li" && !Hidden(c)).Select(Visible);
                if (list.LocalName == "ol" && OrderedGroupProblem(items, unit) is { } issue) return issue;
                if (BeforeGrouping(Visible(list), unit)) return GroupOrderError;
            }
            list.Parent?.RemoveChild(list);
        }
        return doc.Body != null && BeforeGrouping(Visible(doc.Body), unit) ? GroupOrderError : null;
    }

    private static bool PreparesBeforeChoice(string text, string unit)
    {
        foreach (Match m in GroupPreparation().Matches(text))
        {
            if (m.Groups["unit"].Value != unit) continue;
            var before = text[Math.Max(0, m.Index - 32)..m.Index];
            if (Regex.IsMatch(before, @"(?:不必|无需|不应|不要|不得|禁止|不能|不可|不用|勿|是否|切勿|不需要|不建议|负责|职责是|职责为)(?:再|先|提前|直接)?$|(?:已分|分好|分完|分组后|分包后|分批后|已决定|已选择)[^。!?;]{0,18}$")) continue;
            var rest = text[(m.Index + m.Length)..Math.Min(text.Length, m.Index + m.Length + 100)];
            if (Regex.IsMatch(rest, @"^[^。!?;]*\?")) continue;
            var choice = Regex.Match(rest, @"^[^。!?;]{0,36}?[,。;]+[^。!?;]{0,20}?(?:选择|决定|判断|确定)(?:允许的|采用|应当|要|需|是否|如何|怎样|需要|适用的|单" + unit + @"(?:或是|或者|或|还是|与|和|、)){0,4}分" + unit + @"(?=方式|方案|提交|处理|[,。;!?]|$)");
            if (choice.Success && !Regex.IsMatch(rest[choice.Length..], @"^[^。;!]*\?")
                && !Regex.IsMatch(choice.Value, @"无需|不必|不要|不能|禁止|不可|不再|重新分|已选|已确定|已决定")) return true;
        }
        return false;
    }

    private static bool BeforeGrouping(string text, string unit)
    {
        if (PreparesBeforeChoice(text, unit)) return true;
        foreach (Match m in GroupInspection().Matches(text))
        {
            if (m.Groups["unit"].Value != unit) continue;
            var prefix = text[Math.Max(0, m.Index - 22)..m.Index];
            if (Regex.IsMatch(prefix, @"(?:无需|不必|不要|不用|不应|不能|不可|不得|不要求|是否|并非|禁止|勿|不需要|不宜|不建议)(?:再|必须)?$|(?:已分|分好|分完|形成|分组后|分包后|分批后)[^。!?;]{0,12}$")) continue;
            var next = text[m.Index..Math.Min(text.Length, m.Index + 100)];
            if (Regex.IsMatch(next, @"^[^。!?;]*\?")) continue;
            if (Regex.IsMatch(next, @"^[^。!?;]{1,35}[,。;]+(?:[^。!?;]{0,20}(?:选择|决定|判断|确定)|[^。!?;]{0,35}单" + unit + ")[^。!?;]{0,16}分" + unit)) return true;
        }
        return false;
    }

    private static string? GroupDecision(string evidence)
    {
        var units = GroupCap().Matches(evidence).Select(m => m.Groups["unit"].Value).Distinct().ToArray();
        if (units.Length != 1) return null;
        var unit = units[0];
        if (!Regex.IsMatch(evidence, @"(?:少于|超过|等于|达到|恰好|小于|大于|低于)\d+[^。!?;]{0,16}分" + unit)
            || BeforeGrouping(evidence, unit)
            || Regex.IsMatch(evidence, @"(?:已分|预分|分好|重新分|(?:现有|原有|已有)(?:分|归档)?)" + unit)) return null;
        return unit;
    }

    // 只从明确的裁定提取动作和时刻。两个动作可以同一时刻截止，不能仅按数字匹配。
    internal sealed record Deadline(string Action, string Clock);
    internal sealed record ActionChecks(Deadline[] Deadlines, string[] ReasonWriters, Deadline? ExceptionCutoff = null,
        string? GroupUnit = null, bool TimeoutApproval = false)
    {
        internal bool HasRules => Deadlines.Length > 0 || ReasonWriters.Length > 0 || ExceptionCutoff != null || GroupUnit != null || TimeoutApproval;
    }
    private const string Clock = @"(?<![\d:])0?(?<clock>[0-9]|1[0-9]|2[0-3]):(?<minute>[0-5][0-9])(?![\d:])";
    private const string Action = @"(?<action>关闭|提交|完成|交接|审批|签收|上报|交付|确认)";
    [GeneratedRegex(Clock, RegexOptions.CultureInvariant, 500)]
    private static partial Regex ClockValue();
    private static string TimeOf(Match m) => m.Groups["clock"].Value + ":" + m.Groups["minute"].Value;

    [GeneratedRegex(Action + @"(?:时限|期限|截止时间)[^。；;,，!?？]{0,18}?" + Clock + @"(?:之)?前", RegexOptions.CultureInvariant, 500)]
    private static partial Regex DueAction();

    [GeneratedRegex(Clock + @"整?(?:也|即|就|已)?(?:算|视为|属于|按|为)(?:超时|逾期)", RegexOptions.CultureInvariant, 500)]
    private static partial Regex InclusiveTimeout();

    [GeneratedRegex(@"(?<!不)(?:超过|晚于|迟于)(?:首次|初次|最后一次)?(?:提交|申请|发起)?(?:当天|当日)?" + Clock + @"整?" + Action, RegexOptions.CultureInvariant, 500)]
    private static partial Regex StrictTimeout();

    [GeneratedRegex(@"(?<role>审核人|审批人|复核人|主管)(?:必须|需|还须|应|须)?(?:明确)?(?:批准并|批准且)?记录原因", RegexOptions.CultureInvariant, 500)]
    private static partial Regex ReasonWriter();

    [GeneratedRegex(@"(?:取得|获取|拿到|收取)(?:[\u4e00-\u9fff]{1,5}的)?(?:明确)?(?:批准[与和及])?(?:超时)?原因记录", RegexOptions.CultureInvariant, 500)]
    private static partial Regex Receipt();

    [GeneratedRegex(@"(?:无需|无须|不用|不再|禁止|不必|不得|不可|不允许|不要|免于|不需要|不要求|是否|不须)(?:另行|再|另|向[\u4e00-\u9fff]{1,5})?$", RegexOptions.CultureInvariant, 500)]
    private static partial Regex NoReceipt();

    private static bool RequiresReceipt(string text) => Receipt().Matches(text).Any(m =>
    {
        var prefix = text[Math.Max(0, m.Index - 12)..m.Index];
        return !NotAnOrder().IsMatch(prefix) && !NoReceipt().IsMatch(prefix)
            && !text.AsSpan(m.Index + m.Length).StartsWith("?");
    });

    [GeneratedRegex(@"(?<![\d:])0?(?<time>(?:[0-9]|1[0-9]|2[0-3]):[0-5][0-9])整?(?:也)?不(?:再)?(?:算|视为|属于|按|为)(?:超时|逾期)", RegexOptions.CultureInvariant, 500)]
    private static partial Regex WithdrawnTimeout();

    [GeneratedRegex(@"(?:任务)?超时(?:时)?(?:由|,由)(执行人|提交人|申请人|经办人)(?:须|应|负责)?记录原因", RegexOptions.CultureInvariant, 500)]
    private static partial Regex ReassignedRecord();

    private static string Originals(DesignArtifactRun run) => Compact(string.Join('。', run.KnowledgeReferences
        .Select(k => k.Content).Concat((run.UploadedSources ?? []).Select(u => u.Content))
        .Select(HostedSiteEditRunWorker.EvidenceOf)));

    // “某时前完成，超时另须批准”不能简写成“超过某时才须批准”。不替原件裁定有争议的整点。
    [GeneratedRegex(@"(?:^|[。;,])[^。;,!?]{0,12}?(?:应|须|必须|应当|需|需要|请)(?:在|于)[^。;,!?]{0,20}?"
        + Clock + @"(?:之)?前" + Action + @"[^。;,!?]{0,12}[。;,](?:若|如)?(?:超时|逾期)(?:时|后)?[^。;!?]{0,48}(?:批准|记录原因)",
        RegexOptions.CultureInvariant, 500)]
    private static partial Regex BeforeWithException();

    [GeneratedRegex(@"(?:超过|晚于|迟于)(?:首次|初次|最后一次)?(?:提交|申请|发起)?(?:当天|当日)?" + Clock + @"整?",
        RegexOptions.CultureInvariant, 500)]
    private static partial Regex AfterClock();

    // 仅从同一条有效例外提取必须审批。只要求记录原因不能推断还要审批。
    [GeneratedRegex(@"(?:超时|逾期)(?:时|后)?[^。;!?]{0,44}?(?<![不无])(?:必须|须|需|应当|应|需要)(?:由)?(?:审核人|审批人|复核人|主管)?(?:明确)?(?:批准|审批)", RegexOptions.CultureInvariant, 500)]
    private static partial Regex TimeoutNeedsApproval();

    [GeneratedRegex(@"(?:没有要求|没有规定|未要求|未规定|无需|无须|不用|不必|不需要|不要求|可免去?)(?:额外的?|另行|再)?(?:获得|取得|申请|进行|办理)?(?:额外的?|另行)?(?:明确)?(?:审批|批准)(?=$|[,。;!?]|即可|也可|便可|就能|流程)", RegexOptions.CultureInvariant, 500)]
    private static partial Regex DeniedApproval();

    [GeneratedRegex(@"按时|准时|正常|常规|未(?:曾)?(?:超时|逾期)|(?:时限|期限|规定时间)内|\d{1,2}:\d\d(?:之)?前|超时|逾期", RegexOptions.CultureInvariant, 500)]
    private static partial Regex ApprovalScope();

    [GeneratedRegex(@"(关闭|提交|完成|交接|审批|签收|上报|交付|确认)(?:申请|归档包|材料|操作|环节|任务)?(?:时|阶段)?$", RegexOptions.CultureInvariant, 500)]
    private static partial Regex ApprovalAction();

    private static bool DeniesApproval(string statement, Deadline? cutoff)
    {
        foreach (Match m in DeniedApproval().Matches(statement))
        {
            var before = statement[Math.Max(0, m.Index - 40)..m.Index];
            if (Regex.IsMatch(before, @"(?:并非|不是|不能认为|不可认为|不要认为|是否|不能说|不代表|不等于|不表示|并不意味着)$")) continue;
            var scope = ApprovalScope().Matches(before).LastOrDefault();
            if (scope != null && scope.Value is not ("超时" or "逾期") && before.Length - scope.Index <= 18)
            {
                var time = ClockValue().Match(scope.Value);
                if (!time.Success || cutoff == null ||
                    string.CompareOrdinal(TimeOf(time).PadLeft(5, '0'), cutoff.Clock.PadLeft(5, '0')) <= 0) continue;
            }
            // “逐包确认，无需批准即可关闭”的免批并不修饰前一个动作。
            var action = ApprovalAction().Match(before);
            if (cutoff != null && action.Success && action.Groups[1].Value != cutoff.Action) continue;
            return true;
        }
        return false;
    }

    private static Deadline? SourceExceptionCutoff(DesignArtifactRun run, string[] replies, out string? sourceWriter, out bool approval)
    {
        sourceWriter = null;
        approval = false;
        // 只在同一原件的唯一时限和紧邻例外可明确绑定时启用。更正、其他时限、设问和旧版引文不自动推定。
        if (run.KnowledgeReferences.Count + (run.UploadedSources?.Count ?? 0) != 1) return null;
        var instructions = Compact(run.Instruction ?? "") + string.Join('。', replies);
        if (Regex.IsMatch(instructions, @"\d{1,2}[:点时]|改为|改成|不采用|作废|更正|撤销")) return null;
        var raw = run.KnowledgeReferences.FirstOrDefault()?.Content ?? run.UploadedSources?.FirstOrDefault()?.Content;
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var original = Compact(HostedSiteRevisionRules.ExtractVisibleText(raw));
        if (ClockValue().Matches(original).Count != 1 || Regex.IsMatch(original, "作废|不再采用|不算超时|不视为超时")) return null;
        var rule = BeforeWithException().Match(original);
        if (!rule.Success || Regex.IsMatch(rule.Value, "是否|无需|无须|不得|不应|不必|不用|不需要")) return null;
        // 没有作者补答时，仅从这条时限所附的例外中取记录责任人，不能跨段推定。
        if (replies.Length == 0 && ReasonWriter().Match(rule.Value) is { Success: true } writer)
            sourceWriter = writer.Groups["role"].Value;
        approval = TimeoutNeedsApproval().IsMatch(rule.Value);
        return new(rule.Groups["action"].Value, TimeOf(rule));
    }

    // 时限分栏可能分成标题、逐项确认、审批。按顺序核对，不能跳过中间的其他内容。
    [GeneratedRegex(@"^(?:时|后|以后|之后)?[,:]?(?:[0-9]{1,2}[.、:]?)?(?:审核人|审批人|复核人|主管)?(?:仍|还|继续|要|需|须|必须|应|完成|需由){0,4}(?:逐[包项份条笔]|全部|所有|每[包项份条笔])(?:明确|书面)?确认(?:仍然适用|仍适用|仍然有效|不变|不能省略)?[。;,]", RegexOptions.CultureInvariant, 500)]
    private static partial Regex ContinuesConfirmation();

    [GeneratedRegex(@"^(?:[0-9]{1,2}[.、:]?)?(?:随后|同时|此外|另外|并且|且|并)?[,]?(?:审核人|审批人|复核人|主管)?(?:仍|还|另|须|需|必须|应|要|由){0,4}(?:审核人|审批人|复核人|主管)?(?:明确)?(?:批准|审批)(?:超时|逾期)?(?=$|[。;,!]|并|且|和|同时|另)", RegexOptions.CultureInvariant, 500)]
    private static partial Regex ContinuesApproval();

    private static bool DelaysException(string text, Deadline cutoff, string next, string last)
    {
        var clock = cutoff.Clock;
        foreach (Match match in AfterClock().Matches(text))
        {
            if (TimeOf(match) != clock) continue;
            var before = text[Math.Max(0, match.Index - 14)..match.Index];
            if (before.EndsWith(clock + "整或", StringComparison.Ordinal) || before.EndsWith(clock + "或", StringComparison.Ordinal)
                || before.EndsWith("达到或", StringComparison.Ordinal)) continue;
            var tail = text[(match.Index + match.Length)..];
            if (!Regex.IsMatch(before, "例如|比如|举例|假设|假如|情景|场景|案例|已(?:经)?$"))
            {
                var heading = Regex.IsMatch(tail, @"^(?:时|后|以后|之后)?[:。;]?$");
                var first = heading ? next : tail;
                if (heading && ContinuesApproval().IsMatch(first)) return true;
                var confirmation = ContinuesConfirmation().Match(first);
                if (confirmation.Success)
                {
                    // “逐项确认，另须批准”和两项列表按同一顺序检查。
                    var rest = first[confirmation.Length..];
                    if (ContinuesApproval().IsMatch(rest.Length > 0 ? rest : heading ? last : next)) return true;
                }
            }
            if (tail.StartsWith(cutoff.Action, StringComparison.Ordinal)
                && Regex.IsMatch(tail, @"^[^,。;!?]{2,14}(?:时|后|,)[^。;!?]{0,38}(?:批准|记录原因|超时|逾期)")) return true;
            if (Regex.IsMatch(before, "(?:核对|确认|检查|判断)是否$") && Regex.IsMatch(tail, "^[。!,]?$")) return true;
            if (Regex.IsMatch(tail, @"^(?:时|后|以后|之后)?[,：:]?(?:审核人|审批人|复核人|主管|则|仍|还|另|须|需|应|必须|要|无须|无需|由|才|算|视为)[^。;!?]{0,38}(?:批准|记录原因|超时|逾期)"))
                return true;
        }
        return false;
    }

    // replies 按新到旧排列。最新更正覆盖同一动作的旧时限。工作区和交回检查使用同一份规则。
    internal static ActionChecks ChecksFor(DesignArtifactRun run, string[] replies)
    {
        var answers = replies.Select(Compact).ToArray();
        var exception = SourceExceptionCutoff(run, answers, out var sourceWriter, out var approval);
        // 只读最新的超时审批裁定。补答里的常规操作、其他问题不能清除原件中的例外。
        foreach (var line in answers.SelectMany(a => Regex.Matches(a, @"[^。!?;]+[。!?;]?").Reverse()).Select(m => m.Value))
        {
            if (line.EndsWith('?') || !Regex.IsMatch(line, "(?<!未)(?:超时|逾期)") || !Regex.IsMatch(line, "批准|审批")) continue;
            approval = !Regex.IsMatch(line, "取消|撤销|废止|不再|是否") && TimeoutNeedsApproval().IsMatch(line);
            break;
        }
        var originals = Originals(run);
        var group = GroupDecision(string.Join('。', answers.Prepend(originals)));
        var deadlines = new List<Deadline>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var withdrawn = new HashSet<string>(StringComparer.Ordinal);
        foreach (var reply in answers)
        {
            foreach (Match m in WithdrawnTimeout().Matches(reply)) withdrawn.Add(m.Groups["time"].Value);
            foreach (Match m in DueAction().Matches(reply))
            {
                var action = m.Groups["action"].Value;
                if (!seen.Add(action)) continue;
                var rest = reply[(m.Index + m.Length)..Math.Min(reply.Length, m.Index + m.Length + 32)];
                var timeout = InclusiveTimeout().Match(rest);
                if (!withdrawn.Contains(TimeOf(m)) && timeout.Success && TimeOf(timeout) == TimeOf(m)) deadlines.Add(new(action, TimeOf(m)));
            }
        }
        string[] writers = sourceWriter != null ? [sourceWriter] : answers.SelectMany(a => ReasonWriter().Matches(a).Select(m => m.Groups["role"].Value))
            .Distinct(StringComparer.Ordinal).ToArray();
        if (writers.Length != 0)
        {
            var latest = answers.FirstOrDefault(Receipt().IsMatch) ?? originals;
            if (RequiresReceipt(latest) || ReassignedRecord().IsMatch(originals)
                || answers.Any(ReassignedRecord().IsMatch)) writers = [];
            // 同一时刻的另一动作本来就有“超过”条款时，保留逐动作核对，不做无动作推断。
            if (deadlines.Count == 1 && writers.Length > 0 &&
                !answers.Append(originals).Any(a => AfterClock().Matches(a).Any(m => TimeOf(m) == deadlines[0].Clock)))
                exception = deadlines[0];
        }
        return new(deadlines.ToArray(), writers, exception, group, approval);
    }

    // “确认后”回答了先后顺序，无法回答已裁定的截止时刻。判断单位是一对题答。
    [GeneratedRegex(@"(?:何时|什么时候|几点|哪个时刻)(?:起|前|之前|时)?(?:才|由谁|该|应当|应该|应|必须|可以|能|最迟|须|需要|才能){0,5}" + Action, RegexOptions.CultureInvariant, 500)]
    private static partial Regex AskedAction();

    private static string? MissingPracticeTime(ActionChecks checks, JsonElement chapter)
    {
        if (checks.Deadlines.Length == 0 || !chapter.TryGetProperty("practice", out var practice)
            || practice.ValueKind != JsonValueKind.Object
            || !practice.TryGetProperty("question", out var q) || q.ValueKind != JsonValueKind.String
            || !practice.TryGetProperty("answer", out var a) || a.ValueKind != JsonValueKind.String) return null;
        var question = Compact(q.GetString()!);
        // 题面可能并列多个候选时限，只核验作答。保留数字之间的冒号。
        var answer = Regex.Replace(Compact(a.GetString()!), @"(?<![0-9]):(?=[0-9])", "。");
        foreach (var clause in question.Split('。', '!', '?', ';'))
        {
            if (Regex.IsMatch(clause, "(?:超时|超过时限|逾期)(?:之后|后|时)|仅就.{0,8}顺序|只(?:考虑|讨论|问|看).{0,8}(?:顺序|先后|前置条件)")) continue;
            foreach (Match m in AskedAction().Matches(clause))
            {
                var due = checks.Deadlines.FirstOrDefault(d => d.Action == m.Groups["action"].Value);
                if (due == null) continue;
                if (DueClock().Matches(answer).Any(t => TimeOf(t) == due.Clock)) continue;
                var parts = due.Clock.Split(':');
                var minutes = parts[1] == "00" ? @"(?:整|00?分)?(?![0-9半])" : "0?" + parts[1].TrimStart('0') + "分";
                if (!Regex.IsMatch(answer, $@"(?<![0-9:])0?{parts[0]}[点时]{minutes}"))
                    return "练习时限缺失或不符。题目询问" + due.Action + "时间，请在本题答中写明生效时限、行动条件及例外，或将题目改为只问实际回答的内容。";
            }
        }
        return null;
    }

    [GeneratedRegex(Clock, RegexOptions.CultureInvariant, 500)]
    private static partial Regex DueClock();

    private static string? ActionProblem(ActionChecks checks, string instruction)
    {
        if (checks.GroupUnit is { } unit && BeforeGrouping(instruction, unit))
            return GroupOrderError;
        // 设问、已作废的引文只中断当前语境，不得越过它们借用后面的动作。
        var parts = Regex.Matches(instruction, @"[^。!?;]+[。!?;]?", RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(500));
        string InstructionAt(int index)
        {
            if (index >= parts.Count) return "";
            var line = parts[index].Value;
            return line.EndsWith('?') || line.Contains("已被作者裁定替代", StringComparison.Ordinal) ? "" : line;
        }
        for (var i = 0; i < parts.Count; i++)
        {
            var line = InstructionAt(i);
            if (line.Length == 0) continue;
            if (StatementProblem(checks, line, InstructionAt(i + 1), InstructionAt(i + 2)) is { } error) return error;
        }
        return null;
    }

    private static string? StatementProblem(ActionChecks checks, string instruction, string next, string last)
    {
        if (checks.ExceptionCutoff is { } cutoff && DelaysException(instruction, cutoff, next, last))
            return "时限漏掉整点。请保留原件或裁定中的截止条件和超时后的要求，不把超时审批缩成超过时刻后才执行。";
        if (checks.TimeoutApproval && DeniesApproval(instruction, checks.ExceptionCutoff))
            return "否定了超时审批。请删去无条件免批的结论，保留原文或裁定中的例外与责任人。";
        foreach (Match m in StrictTimeout().Matches(instruction))
        {
            var time = TimeOf(m);
            if (!checks.Deadlines.Contains(new Deadline(m.Groups["action"].Value, time))) continue;
            var before = instruction[Math.Max(0, m.Index - 10)..m.Index];
            if (before.EndsWith(time + "整或", StringComparison.Ordinal)
                || before.EndsWith(time + "或", StringComparison.Ordinal) || before.EndsWith("达到或", StringComparison.Ordinal)) continue;
            return "时限漏掉整点。请在本处按裁定写清到达该时刻即算超时，不要等到超过该时刻才处理。";
        }
        if (checks.ReasonWriters.Length > 0 && ReassignedRecord().IsMatch(instruction))
            return "改变了超时原因的记录人。请按原文或作者裁定保留记录责任。";
        if (checks.ReasonWriters.Length > 0 && RequiresReceipt(instruction))
            return "增加了取得原因记录的要求。请保留原责任人记录原因的动作，不要让其他人另行取得记录。";
        return null;
    }

    private static IEnumerable<string> Instructions(JsonElement chapter)
    {
        foreach (var key in new[] { "title", "narration" })
            if (chapter.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.String) yield return field.GetString()!;
        if (chapter.TryGetProperty("steps", out var list) && list.ValueKind == JsonValueKind.Array)
            yield return string.Join('。', list.EnumerateArray().Where(s => s.ValueKind == JsonValueKind.String).Select(s => s.GetString()));
        if (chapter.TryGetProperty("practice", out var practice) && practice.ValueKind == JsonValueKind.Object
            && practice.TryGetProperty("answer", out var answer) && answer.ValueKind == JsonValueKind.String)
            yield return answer.GetString()!;
    }

    // 只提示当前补答未提到的比较条件。工作区据此查出处，收稿时仍要从同一轮原件重新计算。
    private static HashSet<string> SourceOnlyLimits(string source, string answers) =>
        Limits(source).Except(Limits(answers)).ToHashSet(StringComparer.Ordinal);

    internal static string[] SourceOnlyLimits(DesignArtifactRun run, InformationDeliveryCorrection[] corrections) =>
        SourceOnlyLimits(Originals(run), Compact(string.Join('。', corrections.Select(c => c.Text))))
            .Order(StringComparer.Ordinal).Take(64).ToArray();

    // 原文和补答可以共同署名。单独署名时，同句的分号并不会切换出处。
    // 在可见正文上取声明范围，内联强调和步骤序号不应改变归属。
    private static bool Misattributed(string text, HashSet<string> sourceOnly)
    {
        const string marker = "作者裁定:";
        if (!text.Contains(marker, StringComparison.Ordinal)) return false;
        foreach (var line in text.Split('。', '!', '?'))
        {
            var author = false;
            foreach (var clause in line.Split(';'))
            {
                if (clause.Contains(marker, StringComparison.Ordinal)) author = true;
                if (!author) continue;
                if (Regex.IsMatch(clause, @"《|原文|原始|资料|来源|被替代|不采用"))
                {
                    author = false;
                    continue;
                }
                var at = clause.IndexOf(marker, StringComparison.Ordinal);
                if (Limits(at < 0 ? clause : clause[(at + marker.Length)..]).Any(sourceOnly.Contains)) return true;
            }
        }
        return false;
    }

    // 肯定式标题会把它下面的规则署给作者。不能把限定说明、否定句或提问当成全卡署名。
    [GeneratedRegex(@"^作者(?:裁定|补答)(?:已?(?:明确|规定|确认)了?(?:以下|下列|如下|当前|生效的?)?(?:执行规则|操作规则|处理方式|提交方式|规则|要求|做法|条件))?[:。]?$", RegexOptions.CultureInvariant, 500)]
    private static partial Regex AuthorHeading();

    // 与工作区的 sectionCredit 一致。分区可有独立的标题栏，每个下属规则卡仍要单独说明依据。
    private static bool SectionCreditProblem(AngleSharp.Dom.IDocument document, HashSet<string> sourceOnly,
        string[] titles, Func<AngleSharp.Dom.IElement, bool> jointCitation)
    {
        const string cards = "article,aside,li,figure";
        const string lines = "p,span,cite,small,b,strong,em,blockquote,h1,h2,h3,h4,h5,h6";
        const string headings = "h1,h2,h3,h4,h5,h6";
        var active = new Dictionary<AngleSharp.Dom.IElement, char>();
        var wrappers = new HashSet<AngleSharp.Dom.IElement>();
        foreach (var node in document.QuerySelectorAll(headings + "," + cards + ",div"))
        {
            if (node.Closest("section") is not { } section || Hidden(node)) continue;
            if (node.Matches(headings))
            {
                if (node.Closest(cards) is { } container && container.Closest("section") == section) continue;
                var previous = node.PreviousElementSibling;
                while (previous != null && Hidden(previous)) previous = previous.PreviousElementSibling;
                if (AuthorHeading().IsMatch(Visible(node)) ||
                    previous != null && previous.Matches("p,span,small,strong") && AuthorHeading().IsMatch(Visible(previous)))
                    active[section] = node.LocalName[1];
                else if (active.TryGetValue(section, out var level) && node.LocalName[1] <= level) active.Remove(section);
                continue;
            }

            if (!active.ContainsKey(section) || wrappers.Contains(node)) continue;
            var direct = node.Children.Where(c => c.Matches(lines) && !Hidden(c)).ToList();
            // 单行 div 只是同一卡片的排版层，并列 div 仍须分别核对。
            if (node.Matches(cards))
            {
                var layers = node.Children.Where(c => c.LocalName == "div" && !Hidden(c)).Take(2).ToArray();
                if (layers.Length == 1 && layers[0].Children.Where(c => !Hidden(c)).Take(2).ToArray() is [var line]
                    && line.Matches(lines))
                {
                    wrappers.Add(layers[0]);
                    direct.Add(line);
                }
            }
            if (direct.Any(jointCitation)) continue;
            var parts = direct.Select(Visible).ToArray();
            if (parts.Any(s => Regex.IsMatch(s, "《[^》]+》|(?:原文|原始资料|出处|来源)[:“]")
                || titles.Any(t => s.Length > t.Length && s.StartsWith(t, StringComparison.Ordinal)))) continue;
            if (parts.SelectMany(Limits).Any(sourceOnly.Contains)) return true;
        }
        return false;
    }

    internal static string? Problem(DesignArtifactRun run, string[] replies, JsonElement chapters, string html)
    {
        var source = Originals(run);
        var checks = ChecksFor(run, replies);
        string? pageText = null;
        if (checks.HasRules)
        {
            var index = 0;
            foreach (var chapter in chapters.EnumerateArray())
            {
                index++;
                if (chapter.ValueKind != JsonValueKind.Object) continue;
                if (MissingPracticeTime(checks, chapter) is { } missing) return $"第 {index} 章{missing}";
                if (checks.GroupUnit is { } unit && chapter.TryGetProperty("steps", out var steps)
                    && steps.ValueKind == JsonValueKind.Array && OrderedGroupProblem(steps.EnumerateArray()
                        .Where(v => v.ValueKind == JsonValueKind.String).Select(v => v.GetString()!), unit) is { } order)
                    return $"第 {index} 章{order}";
                foreach (var part in Instructions(chapter))
                    if (ActionProblem(checks, Compact(part)) is { } issue) return $"第 {index} 章{issue}";
            }
            pageText = Compact(HostedSiteRevisionRules.ExtractVisibleText(html));
            // 列表间没有先后关系，分组单独核对。时限与角色仍核对完整页面。
            var pageChecks = checks;
            if (checks.GroupUnit is { } group && html.Contains("<ol", StringComparison.OrdinalIgnoreCase))
            {
                if (OrderedPageProblem(html, group) is { } orderIssue) return "网页" + orderIssue;
                pageChecks = checks with { GroupUnit = null };
            }
            if (ActionProblem(pageChecks, pageText) is { } page)
                return "网页" + page;
        }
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

        if (replies.Length == 0 && SectionsFor(run) is { } evidence && SectionProblem(evidence, html) is { } gap)
            return gap;
        if (ReplyOnlyDuties(run, replies) is { Length: > 0 } duties && MissingReplyCredit(run, duties, html))
            return "网页卡片只列了原文，却包含作者补答才有的职责。请在同一卡内区分原文和作者裁定，保留前提、责任人和动作。";
        var sourceOnly = SourceOnlyLimits(source, answers);
        if (sourceOnly.Count == 0) return null;
        const string issueText = "单独标为作者裁定的数量条件只在原文中出现。请就近区分原始依据和作者补答。";
        var number = 0;
        foreach (var chapter in chapters.EnumerateArray())
        {
            number++;
            if (chapter.ValueKind != JsonValueKind.Object) continue;
            if (Instructions(chapter).Any(part => Misattributed(Compact(part), sourceOnly))
                || (chapter.TryGetProperty("basis", out var basis) && basis.ValueKind == JsonValueKind.Array
                    && basis.EnumerateArray().Any(b => b.ValueKind == JsonValueKind.String && Misattributed(Compact(b.GetString()!), sourceOnly))))
                return $"第 {number} 章{issueText}";
        }
        pageText ??= Compact(HostedSiteRevisionRules.ExtractVisibleText(html));
        if (!pageText.Contains("作者裁定", StringComparison.Ordinal) && !pageText.Contains("作者补答", StringComparison.Ordinal)) return null;
        if (Misattributed(pageText, sourceOnly)) return issueText;
        using var document = new HtmlParser(new HtmlParserOptions { IsScripting = false }).ParseDocument(html);
        // 署名只管当前卡片。标题不算另一条规则，不跨多个规则区块合并归属。
        const string card = "div,li,p,dd,aside,td,section,article,figure,blockquote";
        const string credit = "span,cite,small,strong,b,em,h1,h2,h3,h4,h5,h6";
        var titles = SourceTitles(run, SourceNames(run).ToDictionary(n => n.Position, n => n.Title))
            .Select(title => Compact(title) + "·").ToArray();
        bool JointCitation(AngleSharp.Dom.IElement item)
        {
            if (!item.Matches(credit) || Hidden(item)) return false;
            var text = Visible(item);
            if (text.Length == 0 || AuthorHeading().IsMatch(text)) return false;
            return item.LocalName == "cite" || titles.Any(t => text.Length > t.Length && text.StartsWith(t, StringComparison.Ordinal));
        }

        if (SectionCreditProblem(document, sourceOnly, titles, JointCitation)) return issueText;
        foreach (var label in document.QuerySelectorAll(credit))
        {
            if (label.ParentElement is not { } parent || !parent.Matches(card)
                || !label.TextContent.Contains('作') || Hidden(label) || !AuthorHeading().IsMatch(Visible(label))
                || parent.Children.Count(c => c.Matches(card + ",ul,ol,table") && !Hidden(c)) > 1
                || parent.Children.Any(JointCitation)) continue;
            var block = Visible(parent);
            if (Regex.IsMatch(block, "《|原文|原始|资料|来源|被替代|不采用|作者裁定:[^。!?]")) continue;
            if (Limits(block).Any(sourceOnly.Contains))
                return issueText;
        }
        return null;
    }
}
