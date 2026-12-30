using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    internal sealed class HistoryExpiredException : Exception { }

    // 只在当前 API 实例内暂存排序键。每库至多 64 批，每批至多 600 条加一个跨批次边界。
    private static readonly ConditionalWeakTable<IMongoDatabase, MemoryCache> History = new();
    private readonly record struct Address(string Key, string Scope, long Offset);
    private readonly record struct Position(string Id, long? Time);
    private sealed record Block(long Total, Position[] Keys);

    private static string Scope(FilterDefinition<ApiRequestLog> filter, string viewer, int size)
    {
        var rendered = filter.Render(new RenderArgs<ApiRequestLog>(
            BsonSerializer.LookupSerializer<ApiRequestLog>(), BsonSerializer.SerializerRegistry));
        var fields = new BsonDocument { { "viewer", viewer }, { "size", size }, { "filter", rendered } };
        return Convert.ToHexString(SHA256.HashData(fields.ToBson()));
    }

    // 上一批多取一条，用它作为下一批的包含端点。并列时间按 ID 降序，空时间排在最后。
    internal static BsonDocument FromBoundary(string id, long? time)
    {
        var missing = new BsonDocument("StartedAt", BsonNull.Value);
        var ids = new BsonDocument("$lte", id);
        if (time == null) return missing.Add("_id", ids);
        var date = new BsonDateTime(time.Value);
        return new BsonDocument("$or", new BsonArray
        {
            new BsonDocument("StartedAt", new BsonDocument("$lt", date)),
            new BsonDocument { { "StartedAt", date }, { "_id", ids } },
            missing
        });
    }

    internal static Task<HistoryPage> ContinueAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> criteria, TimeRange range, bool targeted, int page, int size,
        string viewer, string historyKey, CancellationToken ct) =>
        HistoryAsync(logs, range.Apply(criteria), targeted, page, size, viewer, historyKey, null, Stopwatch.GetTimestamp(), ct);

    private static async Task<HistoryPage> HistoryAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, bool targeted, int page, int size, string viewer,
        string? historyKey, string? previewKey, long started, CancellationToken ct)
    {
        var capacity = Math.Min(20, 600 / size) * size;
        var offset = (long)(page - 1) * size;
        var start = offset - offset % capacity;
        var cache = History.GetValue(logs.Database, _ => new MemoryCache(new MemoryCacheOptions { SizeLimit = 64 }));
        var address = new Address(historyKey ?? Guid.NewGuid().ToString("N"), Scope(filter, viewer, size), start);

        async Task<Block> ReadBlock()
        {
            // 两个请求同时跨入下一批时，排队后复查，避免重复聚合。
            if (cache.Get<Block>(address) is { } hit) return hit;
            Block? prior = null;
            var match = filter;
            if (historyKey != null)
            {
                prior = cache.Get<Block>(address with { Offset = start - capacity });
                if (start == 0 || prior == null || prior.Keys.Length <= capacity)
                    throw new HistoryExpiredException();
                var boundary = prior.Keys[capacity];
                match &= FromBoundary(boundary.Id, boundary.Time);
            }

            var ranked = await RankAsync(logs, match, capacity + 1, true, targeted, started, ct);
            var count = ranked?["total"].ToInt64() ?? 0;
            var keys = ranked?["ids"].AsBsonArray.Select(row => new Position(row["id"].AsString,
                row.AsBsonDocument.GetValue("time", BsonNull.Value) is BsonDateTime dt ? dt.MillisecondsSinceEpoch : null))
                .ToArray() ?? [];
            if (keys.Length != Math.Min(count, capacity + 1) || keys.DistinctBy(k => k.Id).Count() != keys.Length ||
                prior != null && (count != prior.Total - start || keys.Length == 0 || prior.Keys[capacity] != keys[0]))
                throw new HistoryExpiredException();

            var block = new Block(prior?.Total ?? count, keys);
            if (block.Total > size)
            {
                if (cache.Count >= 64) cache.Compact(0.25);
                cache.Set(address, block, new MemoryCacheEntryOptions
                {
                    Size = 1, SlidingExpiration = TimeSpan.FromMinutes(10),
                    AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(30)
                });
            }
            return block;
        }

        var block = cache.Get<Block>(address);
        if (block == null)
        {
            // 只允许顺着上一批的边界续查，失效的页码不能悄悄变成实时偏移查询。
            if (historyKey != null && (start == 0 || offset != start ||
                cache.Get<Block>(address with { Offset = start - capacity }) == null))
                throw new HistoryExpiredException();
            block = await ScanAsync(logs.Database, ct, ReadBlock);
        }

        var selected = block.Keys.Skip((int)(offset - start)).Take(size).ToArray();
        var ids = new BsonArray(selected.Select(k => k.Id));
        var key = block.Total > size ? address.Key : null;
        if (previewKey != null && PageKey(ids) == previewKey)
            return new([], block.Total, HistoryKey: key);

        var rows = await ReadRowsAsync(logs, filter, ids, started, ct);
        // 原条件再次生效。删除、状态改变或顺序漂移时不展示残缺页，也不从后面补一条。
        if (rows.Count != selected.Length) throw new HistoryExpiredException();
        for (var i = 0; i < rows.Count; i++)
        {
            if (rows[i].Id != selected[i].Id ||
                selected[i].Time is long time && BsonUtils.ToMillisecondsSinceEpoch(rows[i].StartedAt) != time)
                throw new HistoryExpiredException();
        }
        return new(rows, block.Total, ReplacePage: previewKey != null, HistoryKey: key);
    }
}
