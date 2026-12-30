using System.Runtime.CompilerServices;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static class ApiLogQueries
{
    internal static readonly TimeSpan TimeLimit = TimeSpan.FromSeconds(5);
    private const int MaxRankedIds = 2000;

    // 按数据库对象隔离，同一进程内并发刷新共享一次读取。只缓存筛选值，不缓存用户名或正文。
    private static readonly ConditionalWeakTable<IMongoDatabase, TeamActivityQueryCache<BsonDocument>> Metadata = new();

    // 多个页面可能同时请求筛选项和首屏。错开同一实例、同一库的全历史聚合，等待计入调用方时限。
    // 缓存命中、进行中轮询和当页预览不排队。
    private static readonly ConditionalWeakTable<IMongoDatabase, SemaphoreSlim> Scans = new();

    private static async Task<T> ScanAsync<T>(IMongoDatabase database, CancellationToken ct, Func<Task<T>> read)
    {
        var gate = Scans.GetValue(database, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct);
        try { return await read(); }
        finally { gate.Release(); }
    }

    internal static Task<BsonDocument> MetadataAsync(IMongoCollection<ApiRequestLog> logs, CancellationToken ct, bool filtersOnly = false)
    {
        var cache = Metadata.GetValue(logs.Database, _ => new(TimeSpan.FromMinutes(5)));
        return cache.GetAsync(filtersOnly ? "filters" : "api", async () =>
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            return await ScanAsync(logs.Database, deadline.Token, () => ReadMetadataAsync(logs, deadline.Token, filtersOnly));
        }).WaitAsync(ct);
    }

    private static async Task<BsonDocument> ReadMetadataAsync(IMongoCollection<ApiRequestLog> logs, CancellationToken ct, bool filtersOnly)
    {
        // 日志页有独立的用户选择器，只需要应用与客户端。完整接口仍扫描低频选项并限制用户数。
        string[] fields = filtersOnly ? ["ClientType", "AppName"] : ["ClientType", "UserId", "AppName", "Direction", "Status"];
        var key = new BsonDocument();
        foreach (var field in fields) key[field] = "$" + field;
        BsonDocument[] stages = [new("$group", new BsonDocument("_id", key))];
        var options = new AggregateOptions { MaxTime = TimeLimit, AllowDiskUse = false };
        using var cursor = await logs.AggregateAsync<BsonDocument>(stages, options, ct);
        var values = fields.ToDictionary(k => k, _ => new HashSet<string>(StringComparer.OrdinalIgnoreCase));
        while (await cursor.MoveNextAsync(ct))
        {
            foreach (var row in cursor.Current)
            {
                var group = row["_id"].AsBsonDocument;
                foreach (var field in fields)
                {
                    if (field == "UserId" && values[field].Count >= 200) continue;
                    if (group.TryGetValue(field, out var value) && value.IsString && !string.IsNullOrWhiteSpace(value.AsString))
                        values[field].Add(value.AsString.Trim());
                }
            }
        }
        var result = new BsonDocument();
        foreach (var (field, set) in values)
            if (set.Count > 0) result[field] = new BsonArray(set);
        return result;
    }

    // 在 MongoDB 端按 Unicode 码点截取，多取一个用于判断省略号。历史大正文不传给 API。
    internal static BsonDocument ListProjection()
    {
        static BsonDocument Prefix(string field, int length) => new("$substrCP", new BsonArray
        {
            new BsonDocument("$ifNull", new BsonArray { "$" + field, "" }), 0, length + 1
        });
        return new BsonDocument
        {
            { "_id", 1 }, { "RequestId", 1 }, { "StartedAt", 1 }, { "EndedAt", 1 }, { "DurationMs", 1 },
            { "UserId", 1 }, { "GroupId", 1 }, { "SessionId", 1 }, { "Method", 1 }, { "Path", 1 },
            { "Query", 1 }, { "AbsoluteUrl", 1 }, { "StatusCode", 1 }, { "RequestContentType", 1 },
            { "ResponseContentType", 1 }, { "ApiSummary", 1 }, { "ErrorCode", 1 }, { "ClientType", 1 },
            { "ClientId", 1 }, { "AppId", 1 }, { "AppName", 1 }, { "ClientIp", 1 }, { "IsEventStream", 1 },
            { "RequestBodyTruncated", 1 }, { "Direction", 1 }, { "Status", 1 },
            { "UserAgent", Prefix("UserAgent", 180) }, { "RequestBody", Prefix("RequestBody", 800) },
            { "Curl", Prefix("Curl", 800) }
        };
    }

    // 明确需要复刻请求的缺陷附件与诊断样本也不取响应正文。
    internal static BsonDocument ReplayProjection() => new()
    {
        { "_id", 1 }, { "StartedAt", 1 }, { "Method", 1 }, { "Path", 1 }, { "Query", 1 },
        { "StatusCode", 1 }, { "DurationMs", 1 }, { "ApiSummary", 1 }, { "ErrorCode", 1 },
        { "AbsoluteUrl", 1 }, { "RequestContentType", 1 }, { "RequestBody", 1 }, { "Curl", 1 },
        { "IsEventStream", 1 }, { "ClientType", 1 }, { "ClientId", 1 }, { "Direction", 1 }
    };

    private static BsonDocument HistoryOrder() => new() { { "StartedAt", -1 }, { "_id", -1 } };

    internal static BsonDocument RankIds(int take) => new("$group", new BsonDocument
    {
        { "_id", BsonNull.Value }, { "total", new BsonDocument("$sum", 1) },
        { "ids", new BsonDocument("$topN", new BsonDocument
            {
                { "n", take }, { "sortBy", HistoryOrder() },
                { "output", "$_id" }
            })
        }
    });

    // 大范围首屏和深页均先按时间定位。精确计数时不做排名，只对目标页覆盖的小时排序。
    private static async Task<(BsonArray Ids, long Total)> PageByHourAsync(
        IMongoCollection<ApiRequestLog> logs, FilterDefinition<ApiRequestLog> filter, long offset, int size, CancellationToken ct)
    {
        var options = new AggregateOptions { MaxTime = TimeLimit, AllowDiskUse = false };
        var hours = new BsonDocument("$group", new BsonDocument
        {
            { "_id", new BsonDocument("$dateTrunc", new BsonDocument { { "date", "$StartedAt" }, { "unit", "hour" } }) },
            { "count", new BsonDocument("$sum", 1) }
        });
        using var cursor = await logs.Aggregate(options).Match(filter).AppendStage<BsonDocument>(hours)
            .Sort(new BsonDocument("_id", -1)).ToCursorAsync(ct);
        long total = 0, skip = 0;
        BsonValue? newest = null, oldest = null;
        while (await cursor.MoveNextAsync(ct))
        {
            foreach (var row in cursor.Current)
            {
                var end = total + row["count"].ToInt64();
                if (end > offset && total < offset + size)
                {
                    if (newest == null) skip = offset - total;
                    newest ??= row["_id"];
                    oldest = row["_id"];
                }
                total = end;
            }
        }

        if (newest == null || oldest == null) return (new BsonArray(), total);
        // 日期缺失的历史数据归入最后一个空桶，比较时间范围时 MongoDB 不会隐式匹配 null。
        var missing = new BsonDocument("StartedAt", BsonNull.Value);
        var window = missing;
        if (!newest.IsBsonNull)
        {
            var until = new BsonDateTime(newest.AsBsonDateTime.MillisecondsSinceEpoch + 3_600_000L);
            var bounds = new BsonDocument("$lt", until);
            if (!oldest.IsBsonNull) bounds.Add("$gte", oldest);
            window = new BsonDocument("StartedAt", bounds);
            if (oldest.IsBsonNull) window = new BsonDocument("$or", new BsonArray { window, missing });
        }

        // 原过滤条件保留在两次查询中。先投影两个排序键，整组并列按 MongoDB 原生 ID 顺序切页。
        var keys = await logs.Aggregate(options).Match(filter).Match(window)
            .Project<BsonDocument>(new BsonDocument { { "_id", 1 }, { "StartedAt", 1 } })
            .Sort(HistoryOrder()).Skip(skip).Limit(size).ToListAsync(ct);
        return (new BsonArray(keys.Select(k => k["_id"])), total);
    }

    internal static async Task<(List<ApiRequestLog> Items, long Total)> PageAsync(
        IMongoCollection<ApiRequestLog> logs, FilterDefinition<ApiRequestLog> filter,
        bool running, int page, int size, CancellationToken ct, bool targeted = false)
    {
        var offset = (long)(page - 1) * size;
        var options = new FindOptions { MaxTime = TimeLimit };
        var countOptions = new CountOptions { MaxTime = TimeLimit };
        var byTime = Builders<ApiRequestLog>.Sort.Descending(x => x.StartedAt);
        var historyOrder = HistoryOrder();
        if (offset > int.MaxValue)
            return ([], await logs.CountDocumentsAsync(filter, countOptions, ct));

        // 运行中轮询走 Status 部分索引。常见的空页/不足一页只查一次，不碰历史正文。
        if (running)
        {
            var rows = await logs.Find(filter, options).Sort(byTime).Skip((int)offset).Limit(size + 1)
                .Project<ApiRequestLog>(ListProjection()).ToListAsync(ct);
            var total = rows.Count <= size && (rows.Count > 0 || offset == 0)
                ? offset + rows.Count : await logs.CountDocumentsAsync(filter, countOptions, ct);
            if (rows.Count > size) rows.RemoveAt(size);
            return (rows, total);
        }

        BsonArray ids;
        long count;
        if (targeted && offset + size <= MaxRankedIds)
        {
            // 定向查某个请求、用户或应用时，命中较少，一次计数和排名省去第二次匹配。
            var ranked = await ScanAsync(logs.Database, ct, () =>
                logs.Aggregate(new AggregateOptions { MaxTime = TimeLimit, AllowDiskUse = false })
                    .Match(filter).AppendStage<BsonDocument>(RankIds((int)offset + size)).FirstOrDefaultAsync(ct));
            if (ranked == null) return ([], 0);
            ids = new BsonArray(ranked["ids"].AsBsonArray.Skip((int)offset));
            count = ranked["total"].ToInt64();
        }
        else
        {
            (ids, count) = await ScanAsync(logs.Database, ct, () => PageByHourAsync(logs, filter, offset, size, ct));
        }
        if (ids.Count == 0) return ([], count);
        var pageFilter = filter & new BsonDocument("_id", new BsonDocument("$in", ids));
        var items = await logs.Find(pageFilter, options).Sort(historyOrder).Project<ApiRequestLog>(ListProjection()).ToListAsync(ct);
        return (items, count);
    }
}
