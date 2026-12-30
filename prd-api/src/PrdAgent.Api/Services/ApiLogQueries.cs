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

    // 页面会同时请求筛选项和首屏。错开同一实例、同一库的全历史聚合，等待计入调用方时限。
    // 缓存命中、进行中轮询和当页预览不排队。
    private static readonly ConditionalWeakTable<IMongoDatabase, SemaphoreSlim> Scans = new();

    private static async Task<T> ScanAsync<T>(IMongoDatabase database, CancellationToken ct, Func<Task<T>> read)
    {
        var gate = Scans.GetValue(database, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct);
        try { return await read(); }
        finally { gate.Release(); }
    }

    internal static Task<BsonDocument> MetadataAsync(IMongoCollection<ApiRequestLog> logs, CancellationToken ct)
    {
        var cache = Metadata.GetValue(logs.Database, _ => new(TimeSpan.FromMinutes(5)));
        return cache.GetAsync("api", async () =>
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            return await ScanAsync(logs.Database, deadline.Token, () => ReadMetadataAsync(logs, deadline.Token));
        }).WaitAsync(ct);
    }

    private static async Task<BsonDocument> ReadMetadataAsync(IMongoCollection<ApiRequestLog> logs, CancellationToken ct)
    {
        // 全历史按筛选值组合去重，分批读取。用户只收集 200 个，继续保留后续批次的低频应用。
        string[] fields = ["ClientType", "UserId", "AppName", "Direction", "Status"];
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

    internal static BsonDocument RankIds(int take) => new("$group", new BsonDocument
    {
        { "_id", BsonNull.Value }, { "total", new BsonDocument("$sum", 1) },
        { "ids", new BsonDocument("$topN", new BsonDocument
            {
                { "n", take }, { "sortBy", new BsonDocument { { "StartedAt", -1 }, { "_id", -1 } } },
                { "output", "$_id" }
            })
        }
    });

    internal static async Task<(List<ApiRequestLog> Items, long Total)> PageAsync(
        IMongoCollection<ApiRequestLog> logs, FilterDefinition<ApiRequestLog> filter,
        bool running, int page, int size, CancellationToken ct)
    {
        var offset = (long)(page - 1) * size;
        var options = new FindOptions { MaxTime = TimeLimit };
        var countOptions = new CountOptions { MaxTime = TimeLimit };
        var byTime = Builders<ApiRequestLog>.Sort.Descending(x => x.StartedAt);
        var historyOrder = byTime.Descending(x => x.Id);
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
        if (offset + size <= MaxRankedIds)
        {
            // 常用历史页一次遍历完成精确计数和排序，只保留有界的原生 _id（兼容历史 ObjectId）。
            var ranked = await ScanAsync(logs.Database, ct, () =>
                logs.Aggregate(new AggregateOptions { MaxTime = TimeLimit, AllowDiskUse = false })
                    .Match(filter).AppendStage<BsonDocument>(RankIds((int)offset + size)).FirstOrDefaultAsync(ct));
            if (ranked == null) return ([], 0);
            ids = new BsonArray(ranked["ids"].AsBsonArray.Skip((int)offset));
            count = ranked["total"].ToInt64();
        }
        else
        {
            // 深页仍按单字段时间定位。两端各多取少量键，在完整的并列组内用相同的 _id 次序切页。
            const int margin = 16;
            var start = (int)offset - margin;
            var limit = size + 2 * margin;
            var fields = new BsonDocument { { "_id", 1 }, { "StartedAt", 1 } };
            var keys = await logs.Find(filter, options).Sort(byTime).Skip(start).Limit(limit)
                .Project<BsonDocument>(fields).ToListAsync(ct);
            static BsonValue Time(BsonDocument key) => key.GetValue("StartedAt", BsonNull.Value);
            var firstTieMayExtend = keys.Count > margin && Time(keys[0]) == Time(keys[margin]);
            var lastTieMayExtend = keys.Count == limit && Time(keys[^1]) == Time(keys[margin + size - 1]);
            if (firstTieMayExtend || lastTieMayExtend)
            {
                // 并列组可能延伸到窗口外。只在这种情况下由数据库对键做完整排序，不能截断并列组。
                var exact = await logs.Find(filter, options).Sort(historyOrder).Skip((int)offset).Limit(size)
                    .Project<BsonDocument>(fields).ToListAsync(ct);
                ids = new BsonArray(exact.Select(k => k["_id"]));
            }
            else
            {
                ids = new BsonArray(keys.OrderByDescending(Time).ThenByDescending(k => k["_id"])
                    .Skip(margin).Take(size).Select(k => k["_id"]));
            }
            count = keys.Count > 0 && keys.Count < limit
                ? (long)start + keys.Count : await logs.CountDocumentsAsync(filter, countOptions, ct);
        }
        if (ids.Count == 0) return ([], count);
        var pageFilter = filter & new BsonDocument("_id", new BsonDocument("$in", ids));
        var items = await logs.Find(pageFilter, options).Sort(historyOrder).Project<ApiRequestLog>(ListProjection()).ToListAsync(ct);
        return (items, count);
    }
}
