using System.Diagnostics;
using MongoDB.Bson;
using MongoDB.Driver;
using MongoDB.Driver.Core.Clusters;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    // 在服务端一次统计并排序。按 32 字节/常规键，每批约 1 MiB，默认每页 30 条可覆盖 1,000 页。
    // 额外一条在跨批时作为包含端点。只转存键，不在 API 重新排序，也不保留整个聚合响应。
    internal static int WindowSize(int size) => 30_000 / size * size;

    // 预览和时间边界共用一次有限读取。边界只用于证明候选是否完整，不截断统计范围。
    internal static BsonDocument PreviewPositions() => new("$group", new BsonDocument
    {
        { "_id", BsonNull.Value }, { "n", new BsonDocument("$sum", 1) },
        { "floor", new BsonDocument("$min", "$StartedAt") }, { "ids", FirstPositions(PreviewCandidates) }
    });

    private static BsonDocument FirstPositions(int n) => new("$firstN", new BsonDocument
        { { "n", n }, { "input", new BsonArray { "$StartedAt", "$_id" } } });

    // 对整个二元组做字典序比较，时间与原 BSON ID 均降序。只排序有限的候选。
    private static BsonDocument OrderedPositions() =>
        new("$sortArray", new BsonDocument { { "input", "$ids" }, { "sortBy", -1 } });

    private static async Task<BsonDocument?> RankBroadAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, int take, long started, CancellationToken ct, BsonDateTime floor,
        bool trackOldest, long? previousCount, bool unbounded)
    {
        // 只有同一个独立实例的集合，才能从两个方向沿同一份物理顺序读取。
        // 日期区间的选择性未知，首次不能拿整个集合规模为日期查询分段。
        if (!trackOldest && (previousCount.HasValue || unbounded) &&
            logs.Database.Client?.Cluster.Description.Type == ClusterType.Standalone)
        {
            var sizeHint = previousCount ?? await logs.EstimatedDocumentCountAsync(new EstimatedDocumentCountOptions
            {
                MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
            }, ct);
            if (sizeHint >= 250_000 && sizeHint < int.MaxValue)
            {
                var limit = sizeHint / 2 + 4096;
                var parts = await Task.WhenAll(ReadEnd(1), ReadEnd(-1));
                ct.ThrowIfCancellationRequested();
                if (JoinEnds(parts[0], parts[1], limit, take) is { } joined) return joined;

                Task<BsonDocument?> ReadEnd(int direction) => ReadCandidatesAsync(logs, filter, take, started, ct,
                    floor, false, direction, (int)limit);
            }
        }
        var ranked = await ReadCandidatesAsync(logs, filter, take, started, ct, floor, trackOldest, 1, null);
        if (ranked == null || VerifyCandidates(ranked, take)) return ranked;

        // 例如旧边界内发生删除。候选不足时不拼接两次查询的键或总数。
        return await RankAsync(logs, filter, take, true, false, started, ct, new BsonDocument("$natural", -1));
    }

    private static async Task<BsonDocument?> ReadCandidatesAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, int take, long started, CancellationToken ct, BsonDateTime floor,
        bool trackOldest, int direction, int? limit)
    {
        var group = CountCandidates(take, floor);
        if (limit.HasValue)
            group["$group"].AsBsonDocument.Add("edge", new BsonDocument("$lastN", new BsonDocument
                { { "n", 32768 }, { "input", "$_id" } }));
        // 只有先选结束时间、再补开始时间时需要整个结果的最早时间。不要用预览或窗口的最早时间。
        if (trackOldest) group["$group"].AsBsonDocument.Add("oldest", new BsonDocument("$min", "$StartedAt"));
        var query = logs.Aggregate(new AggregateOptions
            {
                Hint = new BsonDocument("$natural", direction), AllowDiskUse = false,
                MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), RequestLimit)
            }).Match(filter);
        if (limit.HasValue) query = query.Limit(limit.Value);
        return await query.AppendStage<BsonDocument>(group)
            // $maxN 只负责选择集合，翻页显式沿用预览的时间、原始 BSON ID 双降序。
            .AppendStage<BsonDocument>(new BsonDocument("$project", new BsonDocument
            {
                { "total", 1 }, { "oldest", 1 }, { "ids", OrderedPositions() }, { "edge", 1, limit.HasValue }
            })).FirstOrDefaultAsync(ct);
    }

    // 若一端未达到上限，该端本身就是一次完整统计。否则两个有序后缀必须在唯一 ID
    // 上相遇且整个交集逐项镜像相等。不能按预估量补空隙或扣除未经核实的行。
    internal static BsonDocument? JoinEnds(BsonDocument? left, BsonDocument? right, long limit, int take)
    {
        if (left == null || right == null) return null;
        foreach (var part in new[] { left, right })
            if (part["total"].ToInt64() < limit)
                return VerifyCandidates(part, take) ? part : null;

        var a = left["edge"].AsBsonArray;
        var b = right["edge"].AsBsonArray;
        if (a.Count == 0 || b.Count == 0) return null;
        var first = a.IndexOf(b[^1]);
        var overlap = a.Count - first;
        if (first < 0 || overlap < 2 || overlap > b.Count) return null;
        for (var i = 0; i < overlap; i++)
            if (!a[first + i].Equals(b[b.Count - 1 - i])) return null;

        // 不以物理顺序排页。任一端都有可能含有晚写的旧请求或同毫秒的键。
        var total = left["total"].ToInt64() + right["total"].ToInt64() - overlap;
        var older = left["ids"].AsBsonArray;
        var newer = right["ids"].AsBsonArray;
        var ids = older.Count == 0 ? newer : older;
        if (older.Count != 0 && newer.Count != 0)
        {
            // 仅在比较规则确定相同的情况下合流，混合或非 ASCII 键保留 Mongo 原生排序。
            var merged = new Dictionary<BsonValue, BsonValue>();
            foreach (var pair in older.Concat(newer))
            {
                if (pair[0] is not BsonDateTime || pair[1] is not BsonString id || !System.Text.Ascii.IsValid(id.Value))
                    return null;
                if (merged.TryGetValue(id, out var other) && !pair[0].Equals(other[0])) return null;
                merged[id] = pair;
            }
            ids = new BsonArray(merged.Values.OrderByDescending(p => p[0].AsBsonDateTime.MillisecondsSinceEpoch)
                .ThenByDescending(p => p[1].AsString, StringComparer.Ordinal).Take(take));
        }
        var result = new BsonDocument { { "total", total }, { "ids", ids } };
        return VerifyCandidates(result, take) ? result : null;
    }

    internal static BsonDocument CountCandidates(int take, BsonDateTime floor) => new("$group", new BsonDocument
    {
        { "_id", BsonNull.Value }, { "total", new BsonDocument("$sum", 1) },
        // 下界只控制进入排序的键。$maxN 忽略 null，保留全体候选中最大的 N 个二元组，
        // 因此无论并列或补写在什么物理位置，只要填满窗口，未参与排序的旧记录都在窗口之后。
        { "ids", new BsonDocument("$maxN", new BsonDocument
            {
                { "n", take },
                { "input", new BsonDocument("$cond", new BsonArray
                    {
                        new BsonDocument("$gte", new BsonArray { "$StartedAt", floor }),
                        new BsonArray { "$StartedAt", "$_id" }, BsonNull.Value
                    }) }
            }) }
    });

    internal static bool VerifyCandidates(BsonDocument ranked, int take)
    {
        var ids = ranked["ids"].AsBsonArray;
        var total = ranked["total"].ToInt64();
        if (ids.Count != Math.Min(total, take)) return false;
        ranked["ids"] = new BsonArray(ids.Select(pair => new BsonArray { pair[1], pair[0] }));
        return true;
    }

    internal readonly record struct Position(Guid Packed, long Millis, BsonValue? Original)
    {
        public static Position From(BsonValue id, BsonValue time)
        {
            var ms = time is BsonDateTime dt ? dt.MillisecondsSinceEpoch : long.MinValue;
            if (id is BsonString { Value: { Length: 32 } text } &&
                !text.AsSpan().ContainsAnyInRange('A', 'F') && Guid.TryParseExact(text, "N", out var packed))
                return new(packed, ms, null);
            return new(default, ms, id);
        }

        public BsonValue Id => Original ?? new BsonString(Packed.ToString("N"));
        public long? Time => Millis == long.MinValue ? null : Millis;
        public long Bytes => 32L + (Original is BsonString s ? 64L + s.Value.Length * 2L : Original == null ? 0 : 48);
    }

    internal static (Position[] Keys, long Count, long Bytes) ReadWindow(BsonDocument? ranked, int take)
    {
        if (ranked == null) return ([], 0, 0);
        var count = ranked["total"].ToInt64();
        var rows = ranked["ids"].AsBsonArray;
        if (rows.Count != Math.Min(count, take)) throw new HistoryExpiredException();

        var keys = new Position[rows.Count];
        var seen = new HashSet<BsonValue>(rows.Count);
        long bytes = 0;
        for (var i = 0; i < rows.Count; i++)
        {
            if (rows[i] is not BsonArray { Count: 2 } pair || !seen.Add(pair[0]))
                throw new HistoryExpiredException();
            keys[i] = Position.From(pair[0], pair[1]);
            bytes += keys[i].Bytes;
        }
        return (keys, count, bytes);
    }
}
