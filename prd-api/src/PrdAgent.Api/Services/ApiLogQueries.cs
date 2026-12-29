using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static class ApiLogQueries
{
    internal static readonly TimeSpan TimeLimit = TimeSpan.FromSeconds(5);
    internal const int MetaSampleSize = 4096;
    private const int MaxRankedIds = 2000;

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
        var order = Builders<ApiRequestLog>.Sort.Descending(x => x.StartedAt).Descending(x => x.Id);

        // 运行中轮询走 Status 部分索引。常见的空页/不足一页只查一次，不碰历史正文。
        // 深页沿用分页，避免把不受限的用户输入传给 $topN。
        if (running || offset + size > MaxRankedIds)
        {
            if (offset > int.MaxValue)
                return ([], await logs.CountDocumentsAsync(filter, countOptions, ct));

            var rows = await logs.Find(filter, options).Sort(order).Skip((int)offset).Limit(size + 1)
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
        var items = await logs.Find(pageFilter, options).Sort(order).Project<ApiRequestLog>(ListProjection()).ToListAsync(ct);
        return (items, count);
    }
}
