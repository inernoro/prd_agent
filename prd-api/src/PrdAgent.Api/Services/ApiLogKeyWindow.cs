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
        FilterDefinition<ApiRequestLog> filter, int take, long started, CancellationToken ct, BsonDateTime? floor,
        bool trackOldest, OpenTime? moving = null, WriteStamp? stamp = null)
    {
        var group = CountCandidates(take, floor);
        var meta = Metadata.GetValue(logs.Database, _ => new());
        var combined = floor != null && moving is { At: not null, ExcludeRunning: true } && !trackOldest &&
            // 核对未通过时，五分钟内的旧选项也可能已失效。在本次扫描中一起重建。
            (stamp == null || meta.Filters == null || meta.At(stamp) == null) &&
            IncludeFilterOptions(group["$group"].AsBsonDocument, filter, moving.Value);
        if (!combined && moving?.At != null)
        {
            if (stamp != null) group["$group"]["_id"] = VisibleAt(moving.Value);
            else
            {
                filter = moving.Value.Apply(filter);
                moving = null;
            }
        }
        if (trackOldest) group["$group"].AsBsonDocument.Add("oldest", new BsonDocument("$min", "$StartedAt"));
        // 一次顺序读取，不再根据集合估值从两端重复读交集。
        IAggregateFluent<ApiRequestLog> Query() => logs.Aggregate(new AggregateOptions
            {
                // 单侧结束时间不能推断命中量。没有预览下界时保留原有查询计划选择。
                Hint = floor == null && trackOldest ? null : new BsonDocument("$natural", floor == null ? -1 : 1),
                AllowDiskUse = false,
                MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), RequestLimit)
            });
        Task<List<BsonDocument>> WithOptions(IAggregateFluent<BsonDocument> counted) =>
            counted.AppendStage<BsonDocument>(FilterRows())
                .AppendStage<BsonDocument>(new BsonDocument("$unwind", "$rows"))
                .AppendStage<BsonDocument>(new BsonDocument("$replaceWith", "$rows")).ToListAsync(ct);
        List<BsonDocument> groups;
        if (combined)
        {
            var stages = GroupFilterCandidates(group);
            try
            {
                groups = await WithOptions(Query().AppendStage<BsonDocument>(stages[0])
                    .AppendStage<BsonDocument>(stages[1]).AppendStage<BsonDocument>(stages[2]));
            }
            catch (MongoCommandException ex) when (ex.Code is 146 or 292)
            {
                // 极端并列或高基数组合超出服务端内存时，仅在原预算内按可见性直接取有界窗口。
                ct.ThrowIfCancellationRequested();
                ProbeFailures.Record();
                Serilog.Log.Warning("API 日志分组超出内存限制，改用直接统计。MongoCode={Code}", ex.Code);
                groups = await WithOptions(Query().AppendStage<BsonDocument>(group));
            }
            ct.ThrowIfCancellationRequested();
            meta.Publish(CollectOptions(groups), stamp, CollectOptions(groups.Where(Finished)));
            groups.RemoveAll(g => !g.GetValue("_id", BsonNull.Value).IsBoolean);
        }
        else
        {
            groups = await Query().Match(filter).AppendStage<BsonDocument>(group)
                .AppendStage<BsonDocument>(new BsonDocument("$project", new BsonDocument
                {
                    { "total", 1 }, { "oldest", 1 }, { "ids", OrderedPositions() }
                })).ToListAsync(ct);
        }
        var ranked = moving?.At == null ? groups.SingleOrDefault() : VisibleGroup(groups);
        if (ranked == null || VerifyCandidates(ranked, take)) return ranked;

        // 删除导致时间下界过高时，重新按完整条件排名。
        return await RankAsync(logs, moving?.Apply(filter) ?? filter, take, true, false, started, ct,
            new BsonDocument("$natural", -1));
    }

    internal static BsonDocument CountCandidates(int take, BsonDateTime? floor) => new("$group", new BsonDocument
    {
        { "_id", BsonNull.Value }, { "total", new BsonDocument("$sum", 1) },
        // 下界只控制进入排序的键。$maxN 忽略 null，保留全体候选中最大的 N 个二元组，
        // 因此无论并列或补写在什么物理位置，只要填满窗口，未参与排序的旧记录都在窗口之后。
        { "ids", new BsonDocument("$maxN", new BsonDocument
            {
                { "n", take },
                { "input", floor == null ? (BsonValue)new BsonArray { "$StartedAt", "$_id" } :
                    new BsonDocument("$cond", new BsonArray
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
