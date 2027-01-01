using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    internal static readonly TimeSpan TimeLimit = TimeSpan.FromSeconds(5);
    internal static readonly TimeSpan RequestLimit = TimeSpan.FromSeconds(10);
    private const int MaxRankedIds = 2000;
    private const int DatedPreviewLimit = 131072;
    private const int PreviewCandidates = 2048;

    // 筛选项先由默认统计填充，独立请求和统计在同一把扫描锁内复查。完整元数据单独保留。
    private static readonly ConditionalWeakTable<IMongoDatabase, MetadataCache> Metadata = new();

    internal sealed class MetadataCache
    {
        private static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(5);
        internal sealed record Options(BsonDocument Values, BsonDocument Completed);
        private sealed record Entry(BsonDocument Values, long Created, WriteStamp? Stamp, BsonDocument? Completed);
        private volatile Entry? _filters;
        public readonly TeamActivityQueryCache<BsonDocument> Full = new(Lifetime);
        public BsonDocument? Filters => _filters is { } entry && Stopwatch.GetElapsedTime(entry.Created) < Lifetime
            ? entry.Values : null;
        public void Publish(BsonDocument filters, WriteStamp? stamp = null, BsonDocument? completed = null) =>
            _filters = new(filters, Stopwatch.GetTimestamp(), stamp, completed);

        public Options? At(WriteStamp stamp) =>
            _filters is { Completed: { } completed } entry && entry.Stamp == stamp
                ? new(entry.Values, completed) : null;

        // 与完整扫描共用数据库串行锁。只接续同一物理边界，独立元数据读取没有该凭据。
        // 没有替换时沿用全部选项。有替换时所有原进行中记录均已重读，重新合成当前选项。
        public void Advance(WriteStamp before, WriteStamp after, IEnumerable<BsonDocument> rows, bool replaced,
            Options? restored = null)
        {
            var prior = At(before) ?? restored;
            if (prior == null) return;
            var values = CollectOptions(rows, replaced ? prior.Completed : prior.Values);
            Publish(values, after, CollectOptions(rows.Where(Finished), prior.Completed));
        }
    }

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
        var cache = Metadata.GetValue(logs.Database, _ => new());
        if (filtersOnly && cache.Filters is { } ready) return Task.FromResult(ready).WaitAsync(ct);
        if (filtersOnly) return ScanAsync(logs.Database, ct, async () =>
        {
            if (cache.Filters is { } filled) return filled;
            var values = await ReadMetadataAsync(logs, ct, true);
            cache.Publish(values);
            return values;
        });
        return cache.Full.GetAsync("api", async () =>
        {
            using var deadline = new CancellationTokenSource(RequestLimit);
            return await ScanAsync(logs.Database, deadline.Token, () => ReadMetadataAsync(logs, deadline.Token, false));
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

    internal static BsonDocument RankIds(int take, bool withTime = false) => new("$group", new BsonDocument
    {
        { "_id", BsonNull.Value }, { "total", new BsonDocument("$sum", 1) },
        { "ids", new BsonDocument("$topN", new BsonDocument
            {
                { "n", take }, { "sortBy", HistoryOrder() },
                { "output", withTime
                    ? new BsonArray { "$_id", "$StartedAt" }
                    : (BsonValue)"$_id" }
            })
        }
    });

    internal readonly record struct TimeRange(DateTime? From, DateTime? To)
    {
        // 单侧日期不能推断命中量。双侧至少 30 天且确实取得预览才按宽区间优化精确统计。
        internal bool Wide => From is DateTime from && To is DateTime to && to - from >= TimeSpan.FromDays(30);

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

    // 调用方在 ScanAsync 内执行，已缓存的分页不参与全量查询排队。
    private static async Task<BsonDocument?> RankAsync(
        IMongoCollection<ApiRequestLog> logs, FilterDefinition<ApiRequestLog> filter, int take, bool withTime,
        bool targeted, long started, CancellationToken ct, BsonDocument? hint = null) =>
        await logs.Aggregate(new AggregateOptions
            {
                Hint = hint,
                MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), targeted ? TimeLimit : RequestLimit),
                AllowDiskUse = false
            })
            .Match(filter).AppendStage<BsonDocument>(RankIds(take, withTime)).FirstOrDefaultAsync(ct);

    private static async Task<List<ApiRequestLog>> ReadRowsAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, BsonArray ids, long started, CancellationToken ct)
    {
        if (ids.Count == 0) return [];
        var options = new FindOptions { MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit) };
        var pageFilter = filter & new BsonDocument("_id", new BsonDocument("$in", ids));
        return await logs.Find(pageFilter, options).Sort(HistoryOrder())
            .Project<ApiRequestLog>(ListProjection()).ToListAsync(ct);
    }

    internal sealed record HistoryPage(List<ApiRequestLog> Items, long? Total, string? PreviewKey = null,
        bool ReplacePage = false, string? HistoryKey = null, bool PreviewHasMore = false);

    // 仅用于核对 ID 和次序。所有查询都重新应用原筛选条件，不从客户端接收待查 ID。
    private static string PageKey(BsonArray ids) =>
        Convert.ToHexString(SHA256.HashData(new BsonDocument("ids", ids).ToBson()));

    internal static async Task<HistoryPage> FirstPageAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> criteria, TimeRange range, bool targeted, int size, string viewer, CancellationToken ct,
        TimeProvider? clock = null, string? previousKey = null, bool excludeRunning = false, ResumeCache? resume = null)
    {
        var started = Stopwatch.GetTimestamp();
        var filter = range.Apply(criteria);
        if (!targeted)
        {
            // 结束时间可能早于最近一次写入。预览限制扫描量和候选量，不足一页时不能据此推断总数。
            var (scope, simple) = Describe(filter, viewer, size, widePreview: true);
            var cache = History.GetValue(logs.Database, _ => new HistoryCache());
            // 仅允许在同一份已核对的历史结果上补开始时间。原条件、查看者、页大小和结束时间必须相同。
            if (simple && range.From is DateTime from && range.To is DateTime to &&
                Guid.TryParseExact(previousKey, "N", out _) &&
                BsonUtils.ToMillisecondsSinceEpoch(to) <= (clock ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds())
            {
                var original = new TimeRange(null, to).Apply(criteria);
                var source = new Address(previousKey!, Describe(original, viewer, size, widePreview: true).Scope);
                if (cache.TryFind(source, 0) is { Oldest: { } oldest } saved &&
                    BsonUtils.ToMillisecondsSinceEpoch(from) <= oldest.MillisecondsSinceEpoch)
                {
                    // 新条件有自己的分页标识，沿用原过期时间。仍按当前条件核对本页记录。
                    var address = new Address(Guid.NewGuid().ToString("N"), scope);
                    cache.Add(saved with { Address = address, ReadStarted = 0 });
                    var page = await HistoryAsync(logs, filter, targeted, 1, size, viewer, address.Key, null, started, ct);
                    return page with { PreviewKey = previousKey };
                }
            }

            var take = WindowSize(size) + 1;
            var previous = simple ? cache.PreviousWindow(scope, take) : null;
            var previousFloor = previous?.Keys[^1].Time is long ms ? new BsonDateTime(ms) : null;
            var cutoff = new OpenTime(range.To.HasValue ? null : (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime, excludeRunning);
            // 预览只借用排序下界，避免换进程后在预览和核对中各读三万行。下界不参与过滤，
            // 不能证明旧结果有效。统计仍须核对全部排序键，重算时仍检查候选是否填满。
            BsonDocument? shared = null;
            PreviewTail? tail = null;
            if (previousFloor == null && DefaultScope(filter, cutoff, size) is { } defaultScope)
            {
                var time = clock ?? TimeProvider.System;
                previousFloor = Restore(cache, defaultScope, logs, scope, time, resume)?.Floor;
                if (previousFloor == null && resume != null && SupportsCheckpoints(logs))
                {
                    // 无本地依据才读一次共享摘要。放在本次预览内，精确统计再次检查时效及范围。
                    shared = await resume.ReadSharedAsync(logs.CollectionNamespace.FullName, defaultScope, ct);
                    if (shared != null)
                        previousFloor = Restore(cache, defaultScope, logs, scope, time, null, shared)?.Floor;
                }
                if (previousFloor == null && SupportsCheckpoints(logs))
                    tail = await PreviewTailAsync(logs, filter, cutoff, take, started, ct);
            }
            var previewFilter = cutoff.Apply(filter);
            HistoryPage SavePreview(Position[] keys, List<ApiRequestLog> rows, BsonDateTime? floor)
            {
                var address = new Address(Guid.NewGuid().ToString("N"), scope);
                cache.Add(new Block(address, 0, null, keys,
                    keys.Sum(k => k.Bytes) + (shared == null ? 0 : ResumeCache.MaxPayload) + (tail?.Bytes ?? 0),
                    new QueryLifetime(clock ?? TimeProvider.System))
                    { Floor = floor, Cutoff = cutoff, ReadStarted = started, SharedPreview = shared, Tail = tail });
                return new(rows, null, address.Key, HistoryKey: address.Key, PreviewHasMore: keys.Length > size);
            }

            // 过去的宽区间离写入端很远。按原条件重取上次首屏，省去找预览的逆向扫描。
            // 仍创建无总数的新预览。补写改变顺序时，统计完成后整体切换到新窗口。
            if (previous != null && range.Wide && range.To <= (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime)
            {
                var keys = previous.Keys.Take(1500 / size * size).ToArray();
                var ids = new BsonArray(keys.Take(size).Select(k => k.Id));
                var rows = await ReadRowsAsync(logs, previewFilter, ids, started, ct);
                if (MatchRows(rows, keys.AsSpan(0, size))) return SavePreview(keys, rows, previousFloor);
            }

            if (tail != null)
            {
                var keys = tail.Keys.Take(1500).ToArray();
                var ids = new BsonArray(keys.Take(size).Select(k => k.Id));
                var rows = await ReadRowsAsync(logs, previewFilter, ids, started, ct);
                if (MatchRows(rows, keys.AsSpan(0, size)))
                    return SavePreview(keys, rows, new BsonDateTime(tail.Keys[^1].Millis));
                // 两次读取之间缺行或顺序变化，丢弃整段，重新按原条件读取首页。
                tail = null;
            }

            var sample = await logs.Aggregate(new AggregateOptions
                {
                    Hint = new BsonDocument("$natural", -1), MaxTime = TimeLimit, AllowDiskUse = false
                })
                .Limit(range.To.HasValue || simple ? DatedPreviewLimit : PreviewCandidates)
                .Match(previewFilter).Limit(simple && previousFloor == null ? take : PreviewCandidates)
                .AppendStage<BsonDocument>(PreviewPositions())
                .AppendStage<BsonDocument>(new BsonDocument("$project", new BsonDocument
                {
                    { "floor", 1 }, { "n", 1 },
                    { "ids", new BsonDocument("$slice", new BsonArray { OrderedPositions(), 1500 }) }
                })).FirstOrDefaultAsync(ct);
            if (sample?["ids"] is BsonArray recent && recent.Count > size)
            {
                // 只开放完整页。预览和最终结果使用不同标识，迟到的预览请求不会跨入新排序。
                var keys = recent.Take(recent.Count / size * size)
                    .Select(row => Position.From(row[1], row[0])).ToArray();
                var ids = new BsonArray(keys.Take(size).Select(k => k.Id));
                var rows = await ReadRowsAsync(logs, previewFilter, ids, started, ct);
                if (rows.Count == size && keys.Select(k => k.Id).Distinct().Count() == keys.Length)
                {
                    ValidateRows(rows, keys.AsSpan(0, size));
                    var floor = previousFloor ?? (simple && sample["n"].ToInt32() == take
                        ? sample["floor"] as BsonDateTime : null);
                    return SavePreview(keys, rows, floor);
                }
            }
        }

        // 稀疏结果和定向条件直接取精确排序与总数。
        return await HistoryAsync(logs, filter, targeted, 1, size, viewer, null, null, started, ct, clock);
    }

    internal static async Task<HistoryPage> TotalAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> criteria, TimeRange range, bool targeted, int size, string? previewKey,
        string viewer, CancellationToken ct, ResumeCache? resume = null)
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
        return await HistoryAsync(logs, filter, targeted, 1, size, viewer, null, previewKey, started, ct,
            widePreview: range.Wide, trackOldest: !range.From.HasValue && range.To.HasValue, resume: resume);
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
            var ranked = await ScanAsync(logs.Database, ct, () =>
                RankAsync(logs, filter, (int)offset + size, false, targeted, started, ct));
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
