using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    internal sealed class HistoryExpiredException : Exception { }

    // 扫描按数据库串行执行，已完成的窗口按最近访问顺序淘汰。锁内只碰少量元数据。
    private static readonly ConditionalWeakTable<IMongoDatabase, HistoryCache> History = new();
    private readonly record struct Address(string Key, string Scope);
    private sealed record Block(Address Address, long Start, long Total, IReadOnlyList<Position> Keys, long Bytes, QueryLifetime Lifetime)
    {
        public long End => Start + Keys.Count;
        public bool IsBoundary(long offset) => End < Total && offset == End - 1;
    }

    private sealed class QueryLifetime(TimeProvider clock)
    {
        private readonly DateTimeOffset _until = clock.GetUtcNow().AddMinutes(30);
        private DateTimeOffset _idle = clock.GetUtcNow().AddMinutes(10);
        public bool Expired => clock.GetUtcNow() >= _idle || clock.GetUtcNow() >= _until;
        public void Touch() => _idle = clock.GetUtcNow().AddMinutes(10);
    }

    private sealed class HistoryCache
    {
        private const long MaxBytes = 32L * 1024 * 1024;
        private readonly LinkedList<Block> _blocks = new();
        private long _bytes;

        private void RemoveExpired()
        {
            for (var node = _blocks.Last; node != null;)
            {
                var previous = node.Previous;
                if (node.Value.Lifetime.Expired)
                {
                    _bytes -= node.Value.Bytes;
                    _blocks.Remove(node);
                }
                node = previous;
            }
        }

        public Block Find(Address address, long offset)
        {
            lock (_blocks)
            {
                RemoveExpired();
                Block? prior = null;
                for (var node = _blocks.First; node != null; node = node.Next)
                {
                    var block = node.Value;
                    if (block.Address != address || offset < block.Start || offset >= block.End) continue;
                    if (block.IsBoundary(offset)) { prior = block; continue; }
                    block.Lifetime.Touch();
                    _blocks.Remove(node);
                    _blocks.AddFirst(node);
                    return block;
                }
                return prior ?? throw new HistoryExpiredException();
            }
        }

        public void Add(Block block)
        {
            lock (_blocks)
            {
                RemoveExpired();
                if (block.Lifetime.Expired || block.Bytes > MaxBytes) throw new HistoryExpiredException();
                block.Lifetime.Touch();
                while (_blocks.Count >= 64 || _bytes + block.Bytes > MaxBytes)
                {
                    _bytes -= _blocks.Last!.Value.Bytes;
                    _blocks.RemoveLast();
                }
                _blocks.AddFirst(block);
                _bytes += block.Bytes;
            }
        }
    }

    private static (string Scope, bool Broad) Describe(FilterDefinition<ApiRequestLog> filter, string viewer, int size, bool widePreview)
    {
        var rendered = filter.Render(new RenderArgs<ApiRequestLog>(
            BsonSerializer.LookupSerializer<ApiRequestLog>(), BsonSerializer.SerializerRegistry));
        var fields = new BsonDocument { { "viewer", viewer }, { "size", size }, { "filter", rendered } };
        // 默认条件和已预览的宽区间从新写入侧开始排，减少 topN 替换。其余保留执行计划选择。
        var broad = rendered.Elements.All(e => e.Value is BsonDocument op &&
            (widePreview && e.Name == "StartedAt" || e.Name == "Status" && op.Contains("$ne") || e.Name == "Path" && op.Contains("$nin")));
        return (Convert.ToHexString(SHA256.HashData(fields.ToBson())), broad);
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
        string? historyKey, string? previewKey, long started, CancellationToken ct, TimeProvider? clock = null,
        bool widePreview = false)
    {
        var offset = (long)(page - 1) * size;
        var cache = History.GetValue(logs.Database, _ => new HistoryCache());
        var (scope, broad) = Describe(filter, viewer, size, widePreview);
        var address = new Address(historyKey ?? Guid.NewGuid().ToString("N"), scope);

        async Task<Block> ReadBlock()
        {
            var match = filter;
            Block? prior = null;
            if (historyKey != null)
            {
                // 等待期间可能已有相同的续查完成。
                prior = cache.Find(address, offset);
                if (!prior.IsBoundary(offset)) return prior;
                var boundary = prior.Keys[^1];
                match &= FromBoundary(boundary.Id, boundary.Time);
            }

            var take = WindowSize(size) + 1;
            var hint = broad && prior == null && !targeted ? new BsonDocument("$natural", -1) : null;
            var ranked = await RankAsync(logs, match, take, true, targeted, started, ct, hint);
            ct.ThrowIfCancellationRequested();
            var (keys, count, bytes) = ReadWindow(ranked, take);
            if (prior != null && (count != prior.Total - offset || keys.Length == 0 || prior.Keys[^1] != keys[0]))
                throw new HistoryExpiredException();

            var next = new Block(address, offset, prior?.Total ?? count, keys, bytes,
                prior?.Lifetime ?? new QueryLifetime(clock ?? TimeProvider.System));
            if (next.Total > size) cache.Add(next);
            return next;
        }

        var block = historyKey == null ? null : cache.Find(address, offset);
        if (block == null || block.IsBoundary(offset))
            block = await ScanAsync(logs.Database, ct, ReadBlock);

        var selected = block.Keys.Skip((int)(offset - block.Start)).Take(size).ToArray();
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
                (selected[i].Time is long time
                    ? BsonUtils.ToMillisecondsSinceEpoch(rows[i].StartedAt) != time
                    : rows[i].StartedAt != default))
                throw new HistoryExpiredException();
        }
        return new(rows, block.Total, ReplacePage: previewKey != null, HistoryKey: key);
    }
}
