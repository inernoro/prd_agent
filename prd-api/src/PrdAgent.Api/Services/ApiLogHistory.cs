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
    private readonly record struct Position(BsonValue Id, long? Time);
    private sealed record Block(long Total, Position[] Keys, QueryLifetime Lifetime);

    // 各批次独立受容量限制，同一轮查询共享空闲时限和首次查询起算的绝对时限。
    private sealed class QueryLifetime(TimeProvider clock)
    {
        private readonly DateTimeOffset _until = clock.GetUtcNow().AddMinutes(30);
        private DateTimeOffset _idle = clock.GetUtcNow().AddMinutes(10);

        public TimeSpan Touch()
        {
            lock (this)
            {
                var now = clock.GetUtcNow();
                if (now >= _until || now >= _idle) throw new HistoryExpiredException();
                _idle = now.AddMinutes(10);
                return _until - now;
            }
        }
    }

    private static (string Scope, bool DefaultRange) Describe(FilterDefinition<ApiRequestLog> filter, string viewer, int size)
    {
        var rendered = filter.Render(new RenderArgs<ApiRequestLog>(
            BsonSerializer.LookupSerializer<ApiRequestLog>(), BsonSerializer.SerializerRegistry));
        var fields = new BsonDocument { { "viewer", viewer }, { "size", size }, { "filter", rendered } };
        // 默认列表仅排除进行中和噪声路径。日期、精确筛选和跨批次范围仍由查询规划器决定读取顺序。
        var defaultRange = rendered.Elements.All(e => e.Value is BsonDocument op && op.ElementCount == 1 &&
            (e.Name == "Status" && op.Contains("$ne") || e.Name == "Path" && op.Contains("$nin")));
        return (Convert.ToHexString(SHA256.HashData(fields.ToBson())), defaultRange);
    }

    // 上一批多取一条，用它作为下一批的包含端点。并列时间按 ID 降序，空时间排在最后。
    internal static BsonDocument FromBoundary(BsonValue id, long? time)
    {
        var missing = new BsonDocument("StartedAt", BsonNull.Value);
        // 普通范围谓词只比较同 BSON 类型。表达式沿用排序的跨类型顺序，兼容旧键和字符串混排。
        var ids = new BsonDocument("$lte", new BsonArray { "$_id", new BsonDocument("$literal", id) });
        if (time == null) return missing.Add("$expr", ids);
        var date = new BsonDateTime(time.Value);
        return new BsonDocument("$or", new BsonArray
        {
            new BsonDocument("StartedAt", new BsonDocument("$lt", date)),
            new BsonDocument { { "StartedAt", date }, { "$expr", ids } },
            missing
        });
    }

    internal static Task<HistoryPage> ContinueAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> criteria, TimeRange range, bool targeted, int page, int size,
        string viewer, string historyKey, CancellationToken ct) =>
        HistoryAsync(logs, range.Apply(criteria), targeted, page, size, viewer, historyKey, null, Stopwatch.GetTimestamp(), ct);

    private static async Task<HistoryPage> HistoryAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, bool targeted, int page, int size, string viewer,
        string? historyKey, string? previewKey, long started, CancellationToken ct, TimeProvider? clock = null)
    {
        var capacity = Math.Min(20, 600 / size) * size;
        var offset = (long)(page - 1) * size;
        var start = offset - offset % capacity;
        var cache = History.GetValue(logs.Database, _ => new MemoryCache(new MemoryCacheOptions { SizeLimit = 64 }));
        var (scope, defaultRange) = Describe(filter, viewer, size);
        var address = new Address(historyKey ?? Guid.NewGuid().ToString("N"), scope, start);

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
                prior.Lifetime.Touch();
                var boundary = prior.Keys[capacity];
                match &= FromBoundary(boundary.Id, boundary.Time);
            }

            // 默认全范围先遇到新写入的记录，减少 topN 反复替换。排序和计数仍覆盖所有命中项。
            var hint = defaultRange && prior == null && !targeted ? new BsonDocument("$natural", -1) : null;
            var ranked = await RankAsync(logs, match, capacity + 1, true, targeted, started, ct, hint);
            var count = ranked?["total"].ToInt64() ?? 0;
            var keys = ranked?["ids"].AsBsonArray.Select(row => new Position(row["id"],
                row.AsBsonDocument.GetValue("time", BsonNull.Value) is BsonDateTime dt ? dt.MillisecondsSinceEpoch : null))
                .ToArray() ?? [];
            if (keys.Length != Math.Min(count, capacity + 1) || keys.DistinctBy(k => k.Id).Count() != keys.Length ||
                prior != null && (count != prior.Total - start || keys.Length == 0 || prior.Keys[capacity] != keys[0]))
                throw new HistoryExpiredException();

            var block = new Block(prior?.Total ?? count, keys, prior?.Lifetime ?? new QueryLifetime(clock ?? TimeProvider.System));
            if (block.Total > size)
            {
                if (cache.Count >= 64) cache.Compact(0.25);
                cache.Set(address, block, new MemoryCacheEntryOptions
                {
                    Size = 1, AbsoluteExpirationRelativeToNow = block.Lifetime.Touch()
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

        block.Lifetime.Touch();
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
            if (rows[i].Id != selected[i].Id.ToString() ||
                selected[i].Time is long time && BsonUtils.ToMillisecondsSinceEpoch(rows[i].StartedAt) != time)
                throw new HistoryExpiredException();
        }
        return new(rows, block.Total, ReplacePage: previewKey != null, HistoryKey: key);
    }
}
