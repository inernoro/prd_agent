using System.Linq.Expressions;
using System.Text.RegularExpressions;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services;

/// <summary>按阅读权限筛过的条目检索。正文优先使用当前 ParsedPrd，只有缺失时才查附件。</summary>
internal static class DocumentSearch
{
    internal sealed record Hit(string EntryId, string StoreId, string Title, string Excerpt, int Score, DateTime UpdatedAt);
    internal const int SourceLimit = 8;
    private const int PreviewChars = 320;
    private const int SourceChars = 3000;

    public static bool IsContinuation(string query) => RefersOnlyToPrevious(query) || Regex.IsMatch(query,
        @"上(一轮|文|面|一条|一篇|次)|刚才|前面|上述|这些|那几|这几|它[们的呢是有]|第\s*[一二三四五六七八1-8]\s*(篇|份|条|个)|\[[1-8]\]|其中|两(篇|份|者)|这(个|篇|份|段|条)|^(那[么，, ]?|再|继续|还有|展开|接着|所以|换成|能再)|^.{0,12}呢[？?！!]?$");

    // 只有明确另找来源才排除上轮文档。“这几篇还有其他安排吗”问的是内容，不是其他资料。
    private const string SourceNoun = @"(?:文档|资料|文章|文件|来源)";
    private const string SourceObject = @"(?:(?:几|两|[一二三四五六七八1-8])?(?:篇|份)" + SourceNoun + "?|些?" + SourceNoun + ")";
    private const string OtherSources =
        @"(?:(?:那?还有(?:没有)?|有没有)?(?:其[他它]的?|别的|另外的?|还有哪些|再找)" + SourceObject +
        @"|(?:这|那|上述|刚才的?)" + SourceObject + @"(?:之外|以外))";

    public static bool RequestsOtherSources(string query) => Regex.IsMatch(query, OtherSources);

    // 明确说“这几篇中 / 第 2 篇”时，其他库碰巧有同一个关键词也不应混进本轮。
    // 普通衔接语（如“那接驳车呢”）仍需在选定范围检索新资料。
    public static bool RefersOnlyToPrevious(string query) =>
        Regex.IsMatch(query, @"(?:这|那|前|上[述面]?|刚才的?)(?:几|两|些|[一二三四五六七八1-8])?(?:篇|份|条|段|文章|文档|资料)|第\s*[一二三四五六七八1-8]\s*(?:篇|份|条|个)|\[[1-8]\]|两者|它们|其中")
        && !RequestsOtherSources(query) && !Regex.IsMatch(query, "之外|以外|另外|再找|所有知识库|全部知识库");

    public static bool IsOverview(string query) => Regex.IsMatch(query, "总结|概述|概览|综述|汇总|梳理|有哪些(文档|内容|资料)|主要内容");

    // 搜索框按字面检索。问句先取短语，再用相邻汉字召回分散在多篇文档的条件。
    public static string[] Terms(string query, bool forAnswer)
    {
        if (!forAnswer) return [query.Trim()];
        // 排除只描述回答格式的独立分句，避免“请用表格”的命中淹没业务词。
        var subject = string.Join(" ", Regex.Split(query, @"[，,。！？!?；;\n]").Where(part =>
            !Regex.IsMatch(part.Trim(), @"^(?:我习惯|我喜欢|我偏好|以后|今后|默认|请记住|请用|用)(?:请|用|先|比较时|回答时|给出|列出|给|说|中文|英文|表格|列表|分点|要点|简洁|结论|再|依据|回答|比较|呈现|一下|原文|引用|出处|的方式|地|记住|明细)+$")));
        // “其他资料提到…”是检索指令，不能只因正文有“其他资料”就把无关文档交给模型。
        subject = Regex.Replace(subject, OtherSources + @"(?:提到|提及|说到|写到|关于)?", " ");
        var pieces = Regex.Split(subject.ToLowerInvariant(),
            @"主要内容|概述|概览|汇总|梳理|综述|这两篇|这两份|这几份|有哪些文档|请问|请帮我|请根据|请用|请给出|为什么|怎么|什么|哪些|多少|是否|应该|需要|如何|可以|分别|对比|比较|根据|提供|告诉我|总结|说明|引用|给出|依据|请|这几篇|全文|文档|知识库|目前|的|和|与|在|了|吗|呢|有|是|及|跟|或|[^\p{L}\d_\-]+")
            .Where(s => s.Length >= 2 && s is not ("一下" or "所有" or "时候" or "以及" or "还有" or "这个" or "那些" or "这些" or "其中" or "原文" or "内容" or "资料" or "时间" or "地点" or "请教" or "回答" or "相关" or "可能" or "提到" or "这里" or "分别"))
            .Distinct().ToArray();
        var pairs = pieces.Where(s => s.Length > 2).SelectMany(s =>
            Enumerable.Range(0, s.Length - 1).Where(i => IsHan(s[i]) && IsHan(s[i + 1])).Select(i => s.Substring(i, 2)));
        return pieces.Where(s => s.Length <= 40).Concat(pairs).Distinct().Take(32).ToArray();

        static bool IsHan(char ch) => ch is >= '\u3400' and <= '\u9fff';
    }

    public static int Relevance(string text, string[] terms) => terms.Sum(term =>
        text.Contains(term, StringComparison.OrdinalIgnoreCase) ? Math.Min(term.Length * term.Length, 100) : 0);

    public static string Excerpt(string content, string[] terms, int length = SourceChars)
    {
        if (content.Length <= length) return content.Trim();
        var match = terms.Select(term => (term, index: content.IndexOf(term, StringComparison.OrdinalIgnoreCase)))
            .Where(x => x.index >= 0).OrderByDescending(x => x.term.Length).ThenBy(x => x.index).FirstOrDefault();
        var start = Math.Clamp(match.index - length / 3, 0, content.Length - length);
        if (start > 0 && char.IsLowSurrogate(content[start])) start--;
        var end = Math.Min(content.Length, start + length);
        if (char.IsHighSurrogate(content[end - 1])) end--;
        return (start > 0 ? "…" : "") + content[start..end].Trim() + (end < content.Length ? "…" : "");
    }

    // 让数据库在原文中定位，进程只接收命中处的小段文字。保留无匹配但有正文的键，以免误用旧附件。
    private static async Task<Dictionary<string, string>> PreviewsAsync<T>(
        IMongoCollection<T> collection, IEnumerable<string?> ids, Expression<Func<T, string>> key,
        string member, string pattern, CancellationToken ct)
    {
        var keys = ids.OfType<string>().Where(id => id.Length > 0).Distinct().ToArray();
        if (keys.Length == 0) return new();
        var field = BsonClassMap.LookupClassMap(typeof(T)).GetMemberMap(member).ElementName;
        var body = "$" + field;
        var filter = Builders<T>.Filter.In(key, keys) & Builders<T>.Filter.Type(field, BsonType.String)
            & Builders<T>.Filter.Ne(field, "");
        var at = new BsonDocument("$regexFind", new BsonDocument
        {
            ["input"] = body, ["regex"] = new BsonRegularExpression(pattern, "i")
        });
        var start = new BsonDocument("$max", new BsonArray { 0, new BsonDocument("$subtract", new BsonArray { "$$hit.idx", 80 }) });
        var snippet = new BsonDocument("$substrCP", new BsonArray { body, start, PreviewChars });
        var projection = new BsonDocument
        {
            ["_id"] = 1,
            ["preview"] = new BsonDocument("$let", new BsonDocument
            {
                ["vars"] = new BsonDocument("hit", at),
                ["in"] = new BsonDocument("$cond", new BsonArray { "$$hit", snippet, "" })
            })
        };
        var rows = await collection.Aggregate().Match(filter).Project<BsonDocument>(projection).ToListAsync(ct);
        return rows.ToDictionary(row => row["_id"].ToString()!, row => row["preview"].AsString);
    }

    public static async Task<List<Hit>> FindAsync(MongoDbContext db, FilterDefinition<DocumentEntry> scope,
        string[] terms, IReadOnlySet<string> previous, bool overview, CancellationToken ct)
    {
        var results = new List<Hit>();
        if (terms.Length == 0 && previous.Count == 0 && !overview) return results;
        var regex = string.Join('|', terms.Select(Regex.Escape));
        using var cursor = await db.DocumentEntries.Find(scope, new FindOptions { BatchSize = 500 })
            .Project(e => new { e.Id, e.StoreId, e.Title, e.Summary, e.DocumentId, e.AttachmentId, e.UpdatedAt })
            .ToCursorAsync(ct);
        while (await cursor.MoveNextAsync(ct))
        {
            var batch = cursor.Current.ToList();
            if (terms.Length == 0)
            {
                results.AddRange(batch.Where(e => previous.Contains(e.Id) || overview)
                    .Select(e => new Hit(e.Id, e.StoreId, e.Title, "", previous.Contains(e.Id) ? 1 : 0, e.UpdatedAt)));
                continue;
            }
            var docs = await PreviewsAsync(db.Documents, batch.Select(e => e.DocumentId),
                d => d.Id, nameof(ParsedPrd.RawContent), regex, ct);
            var attachments = await PreviewsAsync(db.Attachments,
                batch.Where(e => e.DocumentId == null || !docs.ContainsKey(e.DocumentId)).Select(e => e.AttachmentId),
                a => a.AttachmentId, nameof(Attachment.ExtractedText), regex, ct);
            foreach (var entry in batch)
            {
                var preview = docs.GetValueOrDefault(entry.DocumentId ?? "") ?? attachments.GetValueOrDefault(entry.AttachmentId ?? "") ?? "";
                var summary = entry.Summary ?? "";
                var score = Relevance(entry.Title, terms) * 3 + Relevance(summary, terms) + Relevance(preview, terms) * 2;
                if (score == 0 && !previous.Contains(entry.Id)) continue;
                // 上轮来源可用于补充上下文，但不能靠固定加分压过本轮真正的关键词命中。
                results.Add(new Hit(entry.Id, entry.StoreId, entry.Title, preview.Length > 0 ? preview : Excerpt(summary, terms, PreviewChars),
                    score, entry.UpdatedAt));
            }
        }
        return results;
    }

    // 用户给出精确标题、编号时，只碰巧重合一个常用双字词的资料不应凑满来源列表。
    // 单独搜索按字面分页，不裁剪命中结果。
    public static List<Hit> Focused(List<Hit> hits, IReadOnlySet<string> previous)
    {
        if (hits.Count == 0) return hits;
        var threshold = hits.Max(x => x.Score) / 10.0;
        return hits.Where(x => previous.Contains(x.EntryId) || x.Score >= threshold).ToList();
    }

    public static IEnumerable<Hit> Rank(IEnumerable<Hit> hits, bool diversify)
    {
        var ordered = hits.OrderByDescending(x => x.Score).ThenByDescending(x => x.UpdatedAt)
            .ThenBy(x => x.EntryId, StringComparer.Ordinal);
        if (!diversify) return ordered;
        // 相似资料扎堆时，先给其他有强命中的知识库留出引用位置，随后按相关度补齐。
        var sorted = ordered.ToList();
        var threshold = (sorted.FirstOrDefault()?.Score ?? 0) / 3.0;
        return sorted.Where(hit => hit.Score >= threshold).DistinctBy(hit => hit.StoreId)
            .Take(SourceLimit / 2).Concat(sorted).DistinctBy(hit => hit.EntryId);
    }
}
