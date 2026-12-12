using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>
/// 论点牌。四副来自《研发质量审查标准》，由 scripts/emergence-lenses.mjs 从公开仓库生成，句子照原文；
/// 用户自己放进来的存在自己名下，换一棵树还在。
/// </summary>
public sealed class EmergenceLensService(MongoDbContext db)
{
    public const int MaxPerImport = 120;
    public const int MaxOwned = 600;
    public const int MaxPinned = 12;

    /// <summary>还没自己挑过时置顶的：三种推演</summary>
    public static readonly IReadOnlyList<string> DefaultPins = new[] { "resident-collapse", "resident-playout", "resident-attack" };

    private static readonly Lazy<IReadOnlyList<EmergenceLens>> BuiltIn = new(Load);

    public static IReadOnlyList<EmergenceLens> Standard => BuiltIn.Value;

    /// <summary>自己的排在前面</summary>
    public async Task<List<EmergenceLens>> ListAsync(string userId)
    {
        var own = await db.EmergenceLenses.Find(x => x.OwnerId == userId).SortByDescending(x => x.CreatedAt).ThenBy(x => x.Order).ToListAsync(CancellationToken.None);
        return own.Concat(Standard).ToList();
    }

    /// <summary>放进来的同名同副的卡换成新的，不会越放越多。返回没放进去的原因</summary>
    public async Task<string?> AddAsync(string userId, IReadOnlyList<EmergenceLens> cards)
    {
        var ready = Prepare(cards, userId, DateTime.UtcNow);
        if (ready.Count == 0) return "没有可以放进来的论点。每张要有名字和一句要问的话";
        if (BuiltInDeck(ready) is { } taken) return $"「{taken}」是内置的一副，换个名字再放";
        var ids = ready.Select(x => x.Id).ToList();
        var others = await db.EmergenceLenses.CountDocumentsAsync(x => x.OwnerId == userId && !ids.Contains(x.Id), cancellationToken: CancellationToken.None);
        if (others + ready.Count > MaxOwned) return $"自己的论点最多 {MaxOwned} 张，先去掉几副不用的";
        foreach (var card in ready)
            await db.EmergenceLenses.ReplaceOneAsync(x => x.Id == card.Id, card, new ReplaceOptions { IsUpsert = true }, CancellationToken.None);
        return null;
    }

    /// <summary>置顶的几张，按置顶的先后。去掉了的牌自动不算</summary>
    public async Task<List<string>> PinsAsync(string userId, IReadOnlyCollection<EmergenceLens> lenses)
    {
        var mine = await db.EmergenceLensPins.Find(x => x.Id == userId).FirstOrDefaultAsync(CancellationToken.None);
        return Pinned(mine?.LensIds ?? DefaultPins, lenses);
    }

    /// <summary>换一份置顶。不认识的牌不收，最多 MaxPinned 张。返回没换成的原因</summary>
    public async Task<string?> SetPinsAsync(string userId, IReadOnlyList<string> lensIds)
    {
        var pins = Pinned(lensIds, await ListAsync(userId));
        if (pins.Count > MaxPinned) return $"最多置顶 {MaxPinned} 张，先取消几张";
        await db.EmergenceLensPins.ReplaceOneAsync(x => x.Id == userId, new EmergenceLensPins { Id = userId, LensIds = pins, UpdatedAt = DateTime.UtcNow },
            new ReplaceOptions { IsUpsert = true }, CancellationToken.None);
        return null;
    }

    /// <summary>只留还在的牌，去重，保持先后</summary>
    public static List<string> Pinned(IEnumerable<string> ids, IEnumerable<EmergenceLens> lenses)
    {
        var known = lenses.Select(x => x.Id).ToHashSet();
        return ids.Where(known.Contains).Distinct().ToList();
    }

    /// <summary>改一张自己的牌属于哪几类。内置的牌不能改。返回没改成的原因</summary>
    public async Task<string?> SetKindsAsync(string userId, string lensId, IEnumerable<string>? kinds)
    {
        if (EmergenceLensKinds.Valid(kinds) is not { } valid) return "至少选一类";
        var changed = await db.EmergenceLenses.UpdateOneAsync(x => x.Id == lensId && x.OwnerId == userId,
            Builders<EmergenceLens>.Update.Set(x => x.ChosenKinds, valid), cancellationToken: CancellationToken.None);
        return changed.MatchedCount == 0 ? "只有自己放进来的牌能改类别" : null;
    }

    public Task RemoveDeckAsync(string userId, string deck) =>
        db.EmergenceLenses.DeleteManyAsync(x => x.OwnerId == userId && x.Deck == deck, CancellationToken.None);

    /// <summary>同一次放进来的用同一个时间。列表先按时间倒着排，各取各的时间会把前面的卡排到后面</summary>
    public static List<EmergenceLens> Prepare(IEnumerable<EmergenceLens> cards, string userId, DateTime at) =>
        cards.Select((x, i) => Clean(x, userId, i, at)).OfType<EmergenceLens>().DistinctBy(x => x.Id).Take(MaxPerImport).ToList();

    /// <summary>撞上内置的是哪一副</summary>
    public static string? BuiltInDeck(IEnumerable<EmergenceLens> cards) => cards.FirstOrDefault(x => Standard.Any(s => s.Deck == x.Deck))?.Deck;

    private static EmergenceLens? Clean(EmergenceLens card, string userId, int order, DateTime at)
    {
        string? Text(string? value, int max) => string.IsNullOrWhiteSpace(value) ? null : EmergencePrompts.Clip(value.ReplaceLineEndings(" ").Trim(), max);
        var title = Text(card.Title, 24);
        var ask = Text(card.Ask, 300);
        var deck = Text(card.Deck, 24) ?? "我写的";
        if (title == null || ask == null) return null;
        return new EmergenceLens
        {
            Id = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"emergence-lens\n{userId}\n{deck}\n{title}"))).ToLowerInvariant()[..32],
            OwnerId = userId, Deck = deck, Title = title, Ask = ask, Part = Text(card.Part, 40), Code = Text(card.Code, 12), Source = Text(card.Source, 80),
            Breaks = Text(card.Breaks, 600), See = Text(card.See, 600), Fix = Text(card.Fix, 600), ChosenKinds = EmergenceLensKinds.Valid(card.ChosenKinds), Order = order, CreatedAt = at,
        };
    }

    private static IReadOnlyList<EmergenceLens> Load()
    {
        var assembly = Assembly.GetExecutingAssembly();
        var name = assembly.GetManifestResourceNames().Single(x => x.EndsWith("emergence-lenses.json", StringComparison.Ordinal));
        using var stream = assembly.GetManifestResourceStream(name)!;
        var book = JsonSerializer.Deserialize<Book>(stream, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        return book.Items;
    }

    private sealed record Book(List<EmergenceLens> Items);
}

/// <summary>追问的几条规矩，不碰数据库，方便逐条核对</summary>
public static class EmergenceProbes
{
    public const int MaxPerDeck = 3;

    /// <summary>同一个论点对同一条方向只有一份结果。再问一次就是打开它</summary>
    public static string IdOf(string nodeId, string lensId) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"emergence-probe\n{nodeId}\n{lensId}"))).ToLowerInvariant()[..32];

    /// <summary>给模型看的牌：编号从 1 数，模型只能写这些编号</summary>
    public static string Cards(IReadOnlyList<EmergenceLens> lenses)
    {
        var sb = new StringBuilder();
        for (var i = 0; i < lenses.Count; i++)
        {
            var x = lenses[i];
            sb.Append("[L").Append(i + 1).Append("] ").Append(x.Title).Append("：").AppendLine(x.Ask);
            // 一整副几十张时只给问句，免得模型照抄标准；单张或几张才把标准里的办法一起给它参考
            if (lenses.Count > 12) continue;
            if (x.Breaks != null) sb.Append("  标准里说什么时候不成立：").AppendLine(x.Breaks);
            if (x.See != null) sb.Append("  标准里说怎么验：").AppendLine(x.See);
            if (x.Fix != null) sb.Append("  标准里的常用办法：").AppendLine(x.Fix);
        }
        return sb.ToString();
    }

    /// <summary>模型在用哪一张。对不上、已经问过的不算</summary>
    public static int? LensOf(string? code, int count)
    {
        var digits = new string((code ?? string.Empty).Where(char.IsAsciiDigit).ToArray());
        return int.TryParse(digits, out var n) && n >= 1 && n <= count ? n - 1 : null;
    }

    /// <summary>
    /// 模型写的一条追问。照抄标准原话的不算，那不是在说这条方向；
    /// 说「没问出问题」的也留一条记录，下次再问直接打开，不重复花钱。
    /// </summary>
    public static EmergenceProbe? Read(System.Text.Json.Nodes.JsonObject item, EmergenceLens lens, EmergenceSources sources)
    {
        var title = EmergenceTreeRules.Text(item, "title", 40);
        var text = EmergenceTreeRules.Text(item, "text", 300);
        if (title == null || text == null) return null;
        var probe = new EmergenceProbe { Lens = Snapshot(lens), Title = title, Text = text, Refs = sources.ResolveAll(EmergenceTreeRules.Strings(item, "refs")) };
        if (item["clear"] is System.Text.Json.Nodes.JsonValue clear && clear.ToString() == "true") { probe.State = EmergenceProbeState.Clear; return probe; }
        var see = EmergenceTreeRules.Text(item, "see", 300);
        var fix = EmergenceTreeRules.Text(item, "fix", 200);
        if (see == null || fix == null || Copied(fix, lens.Fix) || Copied(text, lens.Breaks) || Copied(text, lens.Ask)) return null;
        probe.See = see; probe.Fix = fix;
        return probe;
    }

    private static bool Copied(string written, string? standard) =>
        standard != null && Bare(written) is { Length: >= 8 } mine && Bare(standard).Contains(mine, StringComparison.Ordinal);

    private static string Bare(string text) => new(text.Where(char.IsLetterOrDigit).ToArray());

    /// <summary>问的时候这张牌写的是什么。牌以后改了或去掉了，结果仍说得清</summary>
    private static EmergenceLens Snapshot(EmergenceLens x) => new()
    { Id = x.Id, Deck = x.Deck, Part = x.Part, Code = x.Code, Title = x.Title, Ask = x.Ask, Source = x.Source, Severe = x.Severe, ChosenKinds = x.ChosenKinds };
}
