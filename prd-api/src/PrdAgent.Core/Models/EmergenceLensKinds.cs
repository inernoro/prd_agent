using System.Text.RegularExpressions;

namespace PrdAgent.Core.Models;

/// <summary>
/// 推演分五类，取《孙子兵法》的五种用兵：崩（动根基）、推（往前推演）、攻（找破绽）、守（加固）、算（掂量）。
/// 一张牌可以属于几类，第一类决定卡片上播哪种动效。内置的几副按牌组定好；用户放进来的按牌面上的字归类，归错了可以改。
/// </summary>
public static class EmergenceLensKinds
{
    /// <summary>「避实而击虚」：把默认成立的前提拿掉，看会不会塌</summary>
    public const string Break = "break";
    /// <summary>「以迂为直」：按时间一步步往下走，看走到哪一步出事</summary>
    public const string Push = "push";
    /// <summary>「知彼知己」：站到对手那边，专找能打进来的地方</summary>
    public const string Attack = "attack";
    /// <summary>「先为不可胜」：一层层看有没有兜住</summary>
    public const string Guard = "guard";
    /// <summary>「多算胜」：拿一把尺子量依据和结论</summary>
    public const string Weigh = "weigh";

    public static readonly IReadOnlyList<string> All = new[] { Break, Push, Attack, Guard, Weigh };

    /// <summary>一张牌最多归几类</summary>
    public const int MaxPerLens = 3;

    /// <summary>只留认识的类别，去重，保持先后。一个都不剩时是 null</summary>
    public static List<string>? Valid(IEnumerable<string>? kinds)
    {
        var list = (kinds ?? Array.Empty<string>()).Select(x => x?.Trim().ToLowerInvariant() ?? string.Empty).Where(All.Contains).Distinct().Take(MaxPerLens).ToList();
        return list.Count > 0 ? list : null;
    }

    /* 三张常驻推演和「加固六问」每张问的事不同，逐张定；其余内置牌组整副一类 */
    private static readonly Dictionary<string, string> ById = new()
    {
        ["resident-collapse"] = Break, ["resident-playout"] = Push, ["resident-attack"] = Attack,
    };
    private static readonly Dictionary<string, string> SixQuestions = new()
    {
        ["打破关键假设"] = Break, ["最糟的一天"] = Push, ["只做一半"] = Push, ["换成反对者"] = Attack, ["谁会吃亏"] = Attack, ["怎么知道错了"] = Guard,
    };
    private static readonly Dictionary<string, string> ByDeck = new()
    {
        ["关键假设"] = Break, ["真实场景"] = Push, ["五层防线"] = Guard, ["核心价值观"] = Weigh,
    };

    /* 用户自己的牌按字面归类。一个词都对不上的算「算」：拿尺子量是最一般的推演 */
    private static readonly (string Kind, Regex Words)[] Words =
    {
        (Break, new Regex("假设|前提|默认|万一|不成立|根基|崩|塌|失效|没了会")),
        (Push, new Regex("一步步|按时间|按分钟|往下走|推演|场景|那一天|上线后|过了.{0,4}(天|周|月)|第[一二三四五六七八九十\\d]+(天|步|周)")),
        (Attack, new Regex("攻击|对手|反对|竞争|绕过|绕开|恶意|漏洞|破绽|滥用|作弊|伪造|篡改|越权|吃亏")),
        (Guard, new Regex("防线|防止|兜底|兜住|拦截|拦住|监控|告警|恢复|回滚|加固|封存|备份|容错|降级")),
        (Weigh, new Regex("依据|评分|打分|标准|可核|核对|复核|证据|衡量|尺度|结论|价值|权重|考核")),
    };

    public static List<string> Classify(EmergenceLens lens)
    {
        if (ById.TryGetValue(lens.Id, out var resident)) return new() { resident };
        if (lens.Deck == "加固六问" && SixQuestions.TryGetValue(lens.Title, out var six)) return new() { six };
        if (ByDeck.TryGetValue(lens.Deck, out var deck)) return new() { deck };
        var text = $"{lens.Title}\n{lens.Ask}\n{lens.Breaks}";
        var hits = Words.Select((x, order) => (x.Kind, order, Match: x.Words.Match(text)))
            .Where(x => x.Match.Success).OrderBy(x => x.Match.Index).ThenBy(x => x.order).Select(x => x.Kind).Take(MaxPerLens).ToList();
        return hits.Count > 0 ? hits : new() { Weigh };
    }
}
