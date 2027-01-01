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
    private sealed record Block(Address Address, long Start, long? Total, IReadOnlyList<Position> Keys, long Bytes, QueryLifetime Lifetime)
    {
        // Total 为空时是只读预览。仅在同库 ScanAsync 临界区发布/读取最终地址，重试不再统计。
        public OpenTime Cutoff { get; init; }
        public BsonDateTime? Oldest { get; init; }
        public BsonDateTime? Floor { get; init; }
        public Checkpoint? Checkpoint { get; init; }
        public ResumeProof? Proof { get; init; }
        public BsonDocument? SharedPreview { get; init; }
        public PreviewTail? Tail { get; init; }
        public long ReadStarted { get; init; }
        public Address? Completed { get; set; }
        public long End => Start + Keys.Count;
        public bool Contains(long offset) => offset >= Start && (offset < End || offset == 0 && Total == 0);
        public bool IsBoundary(long offset) => End < Total && offset == End - 1;
    }

    private sealed class QueryLifetime(TimeProvider clock, DateTimeOffset? limit = null)
    {
        private readonly DateTimeOffset _until = limit ?? clock.GetUtcNow().AddMinutes(30);
        private DateTimeOffset _idle = clock.GetUtcNow().AddMinutes(10);
        public DateTimeOffset AbsoluteEnd => _until;
        public TimeProvider Clock => clock;
        public DateTimeOffset Expires => _idle < _until ? _idle : _until;
        public bool Expired => clock.GetUtcNow() >= Expires;
        public void Touch() => _idle = clock.GetUtcNow().AddMinutes(10);
    }

    private sealed class HistoryCache
    {
        // 在旧的 32 MiB 预算内为一个默认窗口预留 1 MiB。只引用已有的不可变键，
        // 原窗口淘汰后也不会突破上限。不保留查看者、翻页标识或正文。
        private const long MaxBytes = 31L * 1024 * 1024;
        private readonly LinkedList<Block> _blocks = new();
        private long _bytes;
        public volatile DefaultBaseline? DefaultProof;

        private void RemoveExpired()
        {
            if (DefaultProof is { } saved && saved.Expired)
                Interlocked.CompareExchange(ref DefaultProof, null, saved);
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

        public Block Find(Address address, long offset) =>
            TryFind(address, offset) ?? throw new HistoryExpiredException();

        // 只借用同一查看者、条件、页大小的已核对键。读取提示不延长旧窗口寿命。
        public Block? PreviousWindow(string scope, int take, bool checkpointOnly = false)
        {
            lock (_blocks)
            {
                RemoveExpired();
                Block? newest = null;
                foreach (var block in _blocks)
                    if (block.Start == 0 && block.Address.Scope == scope && block.Total != null &&
                        block.Keys.Count == take && block.Keys[^1].Time.HasValue)
                    {
                        if (!checkpointOnly) return block;
                        // 翻看旧页会调整 LRU 顺序，不能因此退回更早的核对边界。
                        if (block.Checkpoint is { Source.Expired: false } &&
                            (newest == null || block.ReadStarted > newest.ReadStarted)) newest = block;
                    }
                return newest;
            }
        }

        // 两个页面在统计启动前都已打开时，后一位等待者可复用这次读。刷新后不能用已经开始的旧扫描。
        public Block? OverlappingCount(Block preview)
        {
            lock (_blocks)
            {
                RemoveExpired();
                return _blocks.FirstOrDefault(b => b.Start == 0 && b.Total != null &&
                    b.Address.Scope == preview.Address.Scope && b.Cutoff == preview.Cutoff &&
                    b.ReadStarted > preview.ReadStarted);
            }
        }

        public Block? TryFind(Address address, long offset)
        {
            lock (_blocks)
            {
                RemoveExpired();
                Block? prior = null;
                for (var node = _blocks.First; node != null; node = node.Next)
                {
                    var block = node.Value;
                    if (block.Address != address || !block.Contains(offset)) continue;
                    if (block.IsBoundary(offset)) { prior = block; continue; }
                    block.Lifetime.Touch();
                    _blocks.Remove(node);
                    _blocks.AddFirst(node);
                    return block;
                }
                return prior;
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

    // 未指定结束时间时，翻页和总数都以打开查询的时刻为准。否定大于保留缺少开始时间的旧日志。
    internal readonly record struct OpenTime(DateTime? At, bool ExcludeRunning)
    {
        public FilterDefinition<ApiRequestLog> Apply(FilterDefinition<ApiRequestLog> filter)
        {
            if (At is not DateTime until) return filter;
            var f = Builders<ApiRequestLog>.Filter;
            filter &= f.Not(f.Gt(x => x.StartedAt, until));
            // 短请求在结束时才写入。打开时尚未完成的请求不能在统计时插入历史页。
            if (ExcludeRunning) filter &= f.Not(f.Gt(x => x.EndedAt, until));
            return filter;
        }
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
        bool widePreview = false, bool trackOldest = false, ResumeCache? resume = null)
    {
        var offset = (long)(page - 1) * size;
        var cache = History.GetValue(logs.Database, _ => new HistoryCache());
        var (scope, broad) = Describe(filter, viewer, size, widePreview);
        var address = new Address(historyKey ?? Guid.NewGuid().ToString("N"), scope);

        // 旧客户端可能仍带着上一版本的首页摘要。新预览标识必须属于本次登录用户和原筛选。
        var preview = Guid.TryParseExact(previewKey, "N", out _)
            ? cache.Find(new Address(previewKey!, scope), 0) : null;
        if (preview?.Total != null) throw new HistoryExpiredException();

        async Task<Block> ReadBlock()
        {
            // 仅统计允许在预览仍有效而统计窗口已被淘汰时重建。普通翻页仍严格拒绝缺失窗口。
            if (preview?.Completed is Address completed && cache.TryFind(completed, 0) is { } saved) return saved;
            if (preview?.Floor != null && cache.OverlappingCount(preview) is { } shared)
            {
                preview.Completed = shared.Address;
                return shared;
            }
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

            var cutoff = prior?.Cutoff ?? preview?.Cutoff ?? default;
            match = cutoff.Apply(match);
            var take = WindowSize(size) + 1;
            var initial = prior == null && !targeted;
            var readStarted = Stopwatch.GetTimestamp();
            BsonDateTime? oldestTime = null;
            Checkpoint? checkpoint = null;
            string? defaultScope = null;
            var issueCookie = false;
            (Position[] keys, long count, long bytes) window;
            // 历史结束时间逐渐远离写入端，有限预览可能足够翻页却不足以提供 30001 条的下界。
            // 这时全量取前 N，同时保留最早时间和核对边界，避免补选开始日期和刷新各重算一次。
            var dated = preview != null && cutoff.At == null && (trackOldest || widePreview) &&
                (broad || Describe(filter, viewer, size, widePreview: true).Broad);
            if (initial && preview != null && (preview.Floor != null || dated) &&
                (trackOldest || (broad && (cutoff.At.HasValue || widePreview))) && SupportsCheckpoints(logs))
            {
                var previous = trackOldest ? null : cache.PreviousWindow(scope, take, checkpointOnly: true);
                defaultScope = DefaultScope(filter, cutoff, size);
                if (previous == null && defaultScope != null)
                    previous = Restore(cache, defaultScope, logs, scope, preview.Lifetime.Clock, resume, preview.SharedPreview);
                var fresh = await RefreshAsync(logs, filter, cutoff, previous, take, preview.Floor, trackOldest, preview.Lifetime, started, ct, preview.Tail);
                window = fresh.Window;
                checkpoint = fresh.Checkpoint;
                issueCookie = checkpoint != null && (!checkpoint.Verified ||
                    previous?.Checkpoint?.Verified == false || previous?.Proof?.Server == true);
                oldestTime = fresh.Oldest;
            }
            else
            {
                var ranked = initial && preview?.Floor is { } boundaryTime
                    ? await RankBroadAsync(logs, match, take, started, ct, boundaryTime, trackOldest)
                    : await RankAsync(logs, match, take, true, targeted, started, ct,
                        initial && broad ? new BsonDocument("$natural", -1) : null);
                window = ReadWindow(ranked, take);
                oldestTime = ranked?.GetValue("oldest", BsonNull.Value) as BsonDateTime;
            }
            ct.ThrowIfCancellationRequested();
            var (keys, count, bytes) = window;
            if (prior != null && (count != prior.Total - offset || keys.Length == 0 || prior.Keys[^1] != keys[0]))
                throw new HistoryExpiredException();

            var next = new Block(address, offset, prior?.Total ?? count, keys, bytes,
                prior?.Lifetime ?? preview?.Lifetime ?? new QueryLifetime(clock ?? TimeProvider.System))
            {
                Cutoff = cutoff,
                ReadStarted = readStarted,
                Oldest = oldestTime, Checkpoint = checkpoint
            };
            if (defaultScope != null && checkpoint != null)
                await SaveAsync(cache, defaultScope, logs, next, resume, issueCookie, ct);
            if (next.Total > size || preview != null) cache.Add(next);
            if (preview != null) preview.Completed = next.Address;
            return next;
        }

        var block = historyKey == null ? null : cache.Find(address, offset);
        if (block == null || block.IsBoundary(offset))
            block = await ScanAsync(logs.Database, ct, ReadBlock);

        var selected = block.Keys.Skip((int)(offset - block.Start)).Take(size).ToArray();
        var ids = new BsonArray(selected.Select(k => k.Id));
        var key = block.Total == null || block.Total > size ? block.Address.Key : null;
        var sameOrder = preview != null
            ? block.Keys.Take(preview.Keys.Count).SequenceEqual(preview.Keys)
            : previewKey != null && PageKey(ids) == previewKey;
        if (sameOrder)
            return new([], block.Total, HistoryKey: key);

        var rows = await ReadRowsAsync(logs, block.Cutoff.Apply(filter), ids, started, ct);
        ValidateRows(rows, selected);
        return new(rows, block.Total, ReplacePage: previewKey != null, HistoryKey: key,
            PreviewHasMore: block.Total == null && offset + size < block.End);
    }

    // 原条件再次生效。删除、状态改变或顺序漂移时不展示残缺页，也不从后面补一条。
    private static void ValidateRows(List<ApiRequestLog> rows, ReadOnlySpan<Position> selected)
    {
        if (!MatchRows(rows, selected)) throw new HistoryExpiredException();
    }

    private static bool MatchRows(List<ApiRequestLog> rows, ReadOnlySpan<Position> selected)
    {
        if (rows.Count != selected.Length) return false;
        for (var i = 0; i < rows.Count; i++)
        {
            if (rows[i].Id != selected[i].Id.ToString() ||
                (selected[i].Time is long time
                    ? BsonUtils.ToMillisecondsSinceEpoch(rows[i].StartedAt) != time
                    : rows[i].StartedAt != default))
                return false;
        }
        return true;
    }
}
