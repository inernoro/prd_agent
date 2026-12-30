using System.Diagnostics;
using MongoDB.Bson;
using MongoDB.Driver;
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
        FilterDefinition<ApiRequestLog> filter, int take, long started, CancellationToken ct, BsonDocument hint, BsonDateTime floor, bool trackOldest)
    {
        var group = CountCandidates(take, floor);
        // 只有先选结束时间、再补开始时间时需要整个结果的最早时间。不要用预览或窗口的最早时间。
        if (trackOldest) group["$group"].AsBsonDocument.Add("oldest", new BsonDocument("$min", "$StartedAt"));
        var ranked = await logs.Aggregate(new AggregateOptions
            {
                Hint = hint, AllowDiskUse = false, MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), RequestLimit)
            }).Match(filter)
            .AppendStage<BsonDocument>(group)
            .AppendStage<BsonDocument>(new BsonDocument("$project", new BsonDocument
            {
                { "total", 1 }, { "included", 1 }, { "oldest", 1 }, { "ids", OrderedPositions() }
            })).FirstOrDefaultAsync(ct);
        if (ranked == null || VerifyCandidates(ranked, take, floor)) return ranked;

        // 同一时刻的记录过多或有乱序补写时，用完整排序确定页序和总数。
        return await RankAsync(logs, filter, take, true, false, started, ct, hint);
    }

    internal static BsonDocument CountCandidates(int take, BsonDateTime floor) => new("$group", new BsonDocument
    {
        { "_id", BsonNull.Value }, { "total", new BsonDocument("$sum", 1) },
        { "included", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray
            { new BsonDocument("$gte", new BsonArray { "$StartedAt", floor }), 1, 0 })) },
        { "ids", FirstPositions(take + 2000) }
    });

    internal static bool VerifyCandidates(BsonDocument ranked, int take, BsonDateTime floor)
    {
        var ids = ranked["ids"].AsBsonArray;
        var total = ranked["total"].ToInt64();
        var included = ranked["included"].ToInt64();
        // 候选是全体的子集。若排序后第 included 条仍达到下界，所有达到下界的键都在候选中，
        // 即使下界上有并列时间或更老的物理位置有补写，也不会漏掉排在前 take 位的记录。
        if (total != ids.Count && (included < take || included > ids.Count ||
            ids[(int)included - 1][0] is not BsonDateTime last || last.MillisecondsSinceEpoch < floor.MillisecondsSinceEpoch))
            return false;
        ranked["ids"] = new BsonArray(ids.Take(take).Select(pair => new BsonArray { pair[1], pair[0] }));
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
