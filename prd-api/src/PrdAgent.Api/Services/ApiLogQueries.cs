using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static class ApiLogQueries
{
    internal static readonly TimeSpan TimeLimit = TimeSpan.FromSeconds(5);
    internal static readonly TimeSpan RequestLimit = TimeSpan.FromSeconds(10);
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
            using var deadline = new CancellationTokenSource(RequestLimit);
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

    internal static BsonDocument RankIds(int take, bool includeTotal = true) => new("$group", new BsonDocument
    {
        { "_id", BsonNull.Value }, { "total", new BsonDocument("$sum", 1), includeTotal },
        { "ids", new BsonDocument("$topN", new BsonDocument
            {
                { "n", take }, { "sortBy", HistoryOrder() },
                { "output", "$_id" }
            })
        }
    });

    internal readonly record struct TimeRange(DateTime? From, DateTime? To)
    {
        internal FilterDefinition<ApiRequestLog> Apply(FilterDefinition<ApiRequestLog> filter)
        {
            if (From.HasValue) filter &= Builders<ApiRequestLog>.Filter.Gte(x => x.StartedAt, From.Value);
            if (To.HasValue) filter &= Builders<ApiRequestLog>.Filter.Lte(x => x.StartedAt, To.Value);
            return filter;
        }

        // 用户起止时间均包含端点。目标时段的下一个整点不属于这一页。
        // 取交集后只比较一组上下界，避免宽范围中的每条记录重复判断日期。
        internal BsonDocument Window(BsonValue newest, BsonValue oldest)
        {
            var missing = new BsonDocument("StartedAt", BsonNull.Value);
            if (newest.IsBsonNull) return missing;
            var until = newest.AsBsonDateTime.MillisecondsSinceEpoch + 3_600_000L;
            var bounds = new BsonDocument();
            if (!oldest.IsBsonNull)
            {
                var lower = oldest.AsBsonDateTime.MillisecondsSinceEpoch;
                if (From is DateTime start) lower = Math.Max(lower, BsonUtils.ToMillisecondsSinceEpoch(start));
                bounds.Add("$gte", new BsonDateTime(lower));
            }
            var end = To is DateTime to ? new BsonDateTime(to) : null;
            if (end != null && end.MillisecondsSinceEpoch < until) bounds.Add("$lte", end);
            else bounds.Add("$lt", new BsonDateTime(until));

            // 仅不限制时间时，最后一页可能同时包含有时间和缺失时间的历史数据。
            var window = new BsonDocument("StartedAt", bounds);
            return oldest.IsBsonNull ? new BsonDocument("$or", new BsonArray { window, missing }) : window;
        }
    }

    // 所有阶段共用含排队时间的请求预算。余量不足 1 毫秒时不向 MongoDB 传可能取整为 0 的时限。
    internal static TimeSpan HistoryStageLimit(TimeSpan elapsed, TimeSpan limit)
    {
        var remaining = RequestLimit - elapsed;
        if (remaining < TimeSpan.FromMilliseconds(1)) throw new OperationCanceledException();
        return remaining < limit ? remaining : limit;
    }

    // 深页先按时间定位，计数最多 7 秒，只对目标页覆盖的小时排序。
    private static async Task<(BsonArray Ids, long Total)> PageByHourAsync(
        IMongoCollection<ApiRequestLog> logs, FilterDefinition<ApiRequestLog> criteria, TimeRange range,
        long offset, int size, long started, CancellationToken ct)
    {
        AggregateOptions Options(bool counting) => new()
        {
            MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), counting ? TimeSpan.FromSeconds(7) : TimeLimit),
            AllowDiskUse = false
        };
        var hours = new BsonDocument("$group", new BsonDocument
        {
            { "_id", new BsonDocument("$dateTrunc", new BsonDocument { { "date", "$StartedAt" }, { "unit", "hour" } }) },
            { "count", new BsonDocument("$sum", 1) }
        });
        using var cursor = await logs.Aggregate(Options(counting: true)).Match(range.Apply(criteria)).AppendStage<BsonDocument>(hours)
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

        // 原过滤条件保留在两次查询中。先投影两个排序键，整组并列按 MongoDB 原生 ID 顺序切页。
        var keys = await logs.Aggregate(Options(counting: false)).Match(criteria).Match(range.Window(newest, oldest))
            .Project<BsonDocument>(new BsonDocument { { "_id", 1 }, { "StartedAt", 1 } })
            .Sort(HistoryOrder()).Skip(skip).Limit(size).ToListAsync(ct);
        return (new BsonArray(keys.Select(k => k["_id"])), total);
    }

    private static async Task<BsonDocument?> RankAsync(
        IMongoCollection<ApiRequestLog> logs, FilterDefinition<ApiRequestLog> filter, int take, bool includeTotal,
        bool targeted, long started, CancellationToken ct) =>
        await ScanAsync(logs.Database, ct, () => logs.Aggregate(new AggregateOptions
            {
                MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), targeted ? TimeLimit : RequestLimit),
                AllowDiskUse = false
            })
            .Match(filter).AppendStage<BsonDocument>(RankIds(take, includeTotal)).FirstOrDefaultAsync(ct));

    private static async Task<List<ApiRequestLog>> ReadRowsAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, BsonArray ids, long started, CancellationToken ct)
    {
        if (ids.Count == 0) return [];
        var options = new FindOptions { MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit) };
        var pageFilter = filter & new BsonDocument("_id", new BsonDocument("$in", ids));
        return await logs.Find(pageFilter, options).Sort(HistoryOrder())
            .Project<ApiRequestLog>(ListProjection()).ToListAsync(ct);
    }

    internal sealed record FirstPage(List<ApiRequestLog> Items, long? Total, string? PreviewKey = null, bool ReplacePage = false);

    // 仅用于核对 ID 和次序。所有查询都重新应用原筛选条件，不从客户端接收待查 ID。
    private static string PageKey(BsonArray ids) =>
        Convert.ToHexString(SHA256.HashData(new BsonDocument("ids", ids).ToBson()));

    internal static async Task<FirstPage> FirstPageAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> criteria, TimeRange range, bool targeted, int size, CancellationToken ct)
    {
        var started = Stopwatch.GetTimestamp();
        var filter = range.Apply(criteria);
        if (!targeted && !range.To.HasValue)
        {
            // 自然顺序只用于找最近写入的候选。先限量再过滤，不足一页不能据此判断没有历史。
            var recent = await logs.Aggregate(new AggregateOptions
                {
                    Hint = new BsonDocument("$natural", -1), MaxTime = TimeLimit, AllowDiskUse = false
                })
                .Limit(512).Match(filter)
                .Project<BsonDocument>(new BsonDocument { { "_id", 1 }, { "StartedAt", 1 } })
                .Sort(HistoryOrder()).Limit(size + 1).ToListAsync(ct);
            if (recent.Count > size)
            {
                var preview = new BsonArray(recent.Take(size).Select(row => row["_id"]));
                var rows = await ReadRowsAsync(logs, filter, preview, started, ct);
                if (rows.Count == size) return new(rows, null, PageKey(preview));
            }
        }

        // 历史日期、定向筛选或稀疏命中按全范围取一页，多取一个 ID 判断下一页，不累计总数。
        var ranked = await RankAsync(logs, filter, size + 1, false, targeted, started, ct);
        if (ranked == null) return new([], 0);
        var ids = ranked["ids"].AsBsonArray;
        var page = await ReadRowsAsync(logs, filter, new BsonArray(ids.Take(size)), started, ct);
        return new(page, ids.Count > size ? null : ids.Count);
    }

    internal static async Task<FirstPage> TotalAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> criteria, TimeRange range, bool targeted, int size, string? previewKey, CancellationToken ct)
    {
        var started = Stopwatch.GetTimestamp();
        var filter = range.Apply(criteria);
        if (string.IsNullOrEmpty(previewKey))
        {
            var count = await ScanAsync(logs.Database, ct, () => logs.CountDocumentsAsync(filter,
                new CountOptions { MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), RequestLimit) }, ct));
            return new([], count);
        }

        // 补写和并发完成可能改变按请求时间排列的首页。一次统计同时核对，顺序相同则不重读预览。
        var ranked = await RankAsync(logs, filter, size, true, targeted, started, ct);
        if (ranked == null) return new([], 0, ReplacePage: true);
        var ids = ranked["ids"].AsBsonArray;
        var total = ranked["total"].ToInt64();
        if (PageKey(ids) == previewKey) return new([], total);
        return new(await ReadRowsAsync(logs, filter, ids, started, ct), total, ReplacePage: true);
    }

    internal static async Task<(List<ApiRequestLog> Items, long Total)> PageAsync(
        IMongoCollection<ApiRequestLog> logs, FilterDefinition<ApiRequestLog> criteria,
        bool running, int page, int size, CancellationToken ct, bool targeted = false, TimeRange range = default)
    {
        var filter = range.Apply(criteria);
        var offset = (long)(page - 1) * size;
        var options = new FindOptions { MaxTime = TimeLimit };
        var countOptions = new CountOptions { MaxTime = TimeLimit };
        var byTime = Builders<ApiRequestLog>.Sort.Descending(x => x.StartedAt);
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
        var started = Stopwatch.GetTimestamp();
        if (offset + size <= MaxRankedIds)
        {
            // 前 2,000 条同时计数和保留页尾之前的 ID，避免先按小时计数再遍历一次历史。
            // 宽范围只有这一次聚合，使用排队后剩余的时间。定向查询保留 5 秒上限。
            var ranked = await RankAsync(logs, filter, (int)offset + size, true, targeted, started, ct);
            if (ranked == null) return ([], 0);
            ids = new BsonArray(ranked["ids"].AsBsonArray.Skip((int)offset));
            count = ranked["total"].ToInt64();
        }
        else
        {
            (ids, count) = await ScanAsync(logs.Database, ct, () => PageByHourAsync(logs, criteria, range, offset, size, started, ct));
        }
        return (await ReadRowsAsync(logs, filter, ids, started, ct), count);
    }
}
