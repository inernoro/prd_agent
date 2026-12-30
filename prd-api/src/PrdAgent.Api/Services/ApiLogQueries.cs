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

    internal static Task<BsonDocument> MetadataAsync(IMongoCollection<ApiRequestLog> logs, CancellationToken ct)
    {
        var cache = Metadata.GetValue(logs.Database, _ => new(TimeSpan.FromMinutes(5)));
        return cache.GetAsync("api", async () =>
        {
            // 全历史按筛选值组合去重，分批读取。用户只收集 200 个，继续保留后续批次的低频应用。
            string[] fields = ["ClientType", "UserId", "AppName", "Direction", "Status"];
            var key = new BsonDocument();
            foreach (var field in fields) key[field] = "$" + field;
            BsonDocument[] stages = [new("$group", new BsonDocument("_id", key))];
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var options = new AggregateOptions { MaxTime = TimeLimit, AllowDiskUse = false };
            using var cursor = await logs.AggregateAsync<BsonDocument>(stages, options, deadline.Token);
            var values = fields.ToDictionary(k => k, _ => new HashSet<string>(StringComparer.OrdinalIgnoreCase));
            while (await cursor.MoveNextAsync(deadline.Token))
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
        }).WaitAsync(ct);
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

        // 运行中轮询走 Status 部分索引。常见的空页/不足一页只查一次，不碰历史正文。
        // 深页保留原来的单字段排序，避免依赖额外的复合索引。
        if (running || offset + size > MaxRankedIds)
        {
            if (offset > int.MaxValue)
                return ([], await logs.CountDocumentsAsync(filter, countOptions, ct));

            var rows = await logs.Find(filter, options).Sort(byTime).Skip((int)offset).Limit(size + 1)
                .Project<ApiRequestLog>(ListProjection()).ToListAsync(ct);
            var total = rows.Count <= size && (rows.Count > 0 || offset == 0)
                ? offset + rows.Count : await logs.CountDocumentsAsync(filter, countOptions, ct);
            if (rows.Count > size) rows.RemoveAt(size);
            return (rows, total);
        }

        // 常用历史页一次遍历完成精确计数和排序，只保留有界的原生 _id（兼容历史 ObjectId）。
        var ranked = await logs.Aggregate(new AggregateOptions { MaxTime = TimeLimit, AllowDiskUse = false })
            .Match(filter).AppendStage<BsonDocument>(RankIds((int)offset + size)).FirstOrDefaultAsync(ct);
        if (ranked == null) return ([], 0);
        var ids = new BsonArray(ranked["ids"].AsBsonArray.Skip((int)offset));
        var count = ranked["total"].ToInt64();
        if (ids.Count == 0) return ([], count);
        var pageFilter = filter & new BsonDocument("_id", new BsonDocument("$in", ids));
        var items = await logs.Find(pageFilter, options).Sort(byTime.Descending(x => x.Id)).Project<ApiRequestLog>(ListProjection()).ToListAsync(ct);
        return (items, count);
    }
}
