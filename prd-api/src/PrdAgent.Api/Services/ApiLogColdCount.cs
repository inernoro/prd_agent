using System.Diagnostics;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    // 只在完全冷启动时复用本次首屏的有限逆序读取。每行仅保存物理顺序、可见性和排序键。
    // 集合行数可能漂移，只用作正向读取的终点提示。两端必须在真实主键上相遇。
    private const int TailLimit = 36_000;
    // CDS 的行数估值曾少 844 条，按 64 条向上取整。偏差更大时仍按实键扩读。
    private const int OverlapAllowance = 896;
    private const int ExtendedTailLimit = TailLimit + 4096;
    internal sealed record PreviewTail(WriteStamp Stamp, Guid[] ReverseIds, int[] Counts, Position[] Keys,
        BsonArray Deferred, MetadataCache.Options Options, long EarliestMillis)
    {
        public long Bytes => 20L * ReverseIds.Length + 32L * Keys.Length + 128L * 1024;

        // 仅限制分组末键的复制，绝不裁掉计数或筛选项。覆盖整个尾段（含排除行和乱序行），
        // 再向过去多留一个尾段的时间跨度，给可能的扩读留余量。扩读后仍须验证真实下界。
        public long KeyFloor => (long)Int128.Max(long.MinValue, (Int128)EarliestMillis * 2 - Keys[0].Millis);

        // 采样到首屏查询开始之间可能已有请求结束。小尾段必须从刚复核的最新键开始，
        // 与首屏逐键连续相交直至旧采样边界。沿用旧锚点时交叠的新增行必须未计入首屏。
        public (BsonValue Key, int Captured)? OriginalAnchor(List<BsonDocument> rows, BsonValue latest, bool advancing = false)
        {
            if (rows.Count == 0 || rows[0]["_id"] != latest) return null;
            var head = ReverseIds[0].ToString("N");
            var start = rows.FindIndex(row => row["_id"] == head);
            var overlap = rows.Count - 1 - start;
            if (start < 0 || overlap >= ReverseIds.Length || !advancing && overlap > 0 && Counts[overlap - 1] != 0) return null;
            for (var i = 0; i <= overlap; i++)
                if (rows[start + i]["_id"] != ReverseIds[i].ToString("N")) return null;
            return (rows[^1]["_id"], overlap);
        }
    }

    // 同组的三个 $push 共享逆序输入，避免为每一行构造子数组和选项对象。
    // 缺字段可能令 $push 跳过该行，消费时必须检查等长、时间类型以及主键唯一性。
    internal static BsonDocument TailGroup(BsonValue visible)
    {
        static BsonDocument Completed(string field) => new("$addToSet",
            new BsonDocument("$cond", new BsonArray { IsRunning(), BsonNull.Value, field }));
        return new("$group", new BsonDocument
        {
            { "_id", BsonNull.Value }, { "ids", new BsonDocument("$push", "$_id") },
            { "times", new BsonDocument("$push", "$StartedAt") }, { "visible", new BsonDocument("$push", visible) },
            { "AppName", new BsonDocument("$addToSet", "$AppName") },
            { "ClientType", new BsonDocument("$addToSet", "$ClientType") },
            { "doneAppName", Completed("$AppName") }, { "doneClientType", Completed("$ClientType") }
        });
    }

    private static async Task<PreviewTail?> PreviewTailAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, OpenTime cutoff, int take, long started, CancellationToken ct)
    {
        try
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(ProbeBudget(Stopwatch.GetElapsedTime(started), ct));
            var stamp = await ReadStampAsync(logs, started, deadline.Token);
            if (stamp is not { Running: not null, Records: > DatedPreviewLimit } ||
                DefaultPaths(filter, cutoff) is not { } paths) return null;
            return await ReadTailAsync(logs, paths, cutoff, stamp, take, TailLimit, started, ct);
        }
        catch (Exception ex) when (ex is MongoException or TimeoutException or OperationCanceledException)
        {
            ct.ThrowIfCancellationRequested();
            ProbeFailures.Record();
            Serilog.Log.Warning("API 日志首屏边界读取失败，保留原预览。Failure={Failure}", ex.GetType().Name);
            return null;
        }
    }

    private static async Task<PreviewTail?> ReadTailAsync(IMongoCollection<ApiRequestLog> logs, BsonArray paths,
        OpenTime cutoff, WriteStamp stamp, int take, int limit, long started, CancellationToken ct)
    {
        var row = await logs.Aggregate(new AggregateOptions
            {
                Hint = new BsonDocument("$natural", -1), AllowDiskUse = false,
                MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), limit == TailLimit ? TimeLimit : RequestLimit)
            }).Limit(limit).AppendStage<BsonDocument>(TailGroup(DefaultVisibility(paths, cutoff)))
            .FirstOrDefaultAsync(ct);
        return row == null ? null : ParseTail(row, stamp, take);
    }

    internal static PreviewTail? ParseTail(BsonDocument row, WriteStamp stamp, int take)
    {
        var records = row["ids"].AsBsonArray;
        var times = row["times"].AsBsonArray;
        var states = row["visible"].AsBsonArray;
        if (records.Count < take || records.Count > ExtendedTailLimit ||
            records.Count != times.Count || records.Count != states.Count) return null;
        var ids = new Guid[records.Count];
        var counts = new int[records.Count];
        var seen = new HashSet<Guid>(records.Count);
        var visible = new List<Position>(records.Count);
        var later = new BsonArray();
        var earliest = long.MaxValue;
        for (var i = 0; i < records.Count; i++)
        {
            var key = Position.From(records[i], times[i]);
            // 只在可无损还原、排序与简单 BSON 字符串排序相同时复用。
            if (key.Original != null || key.Time == null || !seen.Add(key.Packed)) return null;
            earliest = Math.Min(earliest, key.Millis);
            ids[i] = key.Packed;
            if (states[i] == true) visible.Add(key);
            else if (states[i] == false) later.Add(records[i]);
            else if (!states[i].IsBsonNull && states[i] != "running") return null;
            counts[i] = visible.Count;
        }
        if (visible.Count < take || later.Count > MaxDeferred) return null;
        // 小写定长 N 格式的字典序与 Guid 各段的无符号比较一致。
        visible.Sort((a, b) => a.Millis == b.Millis ? b.Packed.CompareTo(a.Packed) : b.Millis.CompareTo(a.Millis));
        BsonDocument Options(string prefix) => new()
            { { "AppName", row[prefix + "AppName"] }, { "ClientType", row[prefix + "ClientType"] } };
        var all = Options("");
        var done = Options("done");
        if (all.Values.Concat(done.Values).Any(v => v is not BsonArray { Count: <= 512 }) ||
            all.ToBson().Length + done.ToBson().Length > 128 * 1024) return null;
        return new(stamp, ids, counts, visible.Take(take).ToArray(), later,
            new(CollectOptions([], all), CollectOptions([], done)), earliest);
    }

    internal static BsonDocument PrefixGroup(BsonValue visible, long keyFloor) => new("$group", new BsonDocument
    {
        { "_id", new BsonDocument { { "state", visible }, { "AppName", "$AppName" }, { "ClientType", "$ClientType" } } },
        { "total", new BsonDocument("$sum", 1) },
        { "last", new BsonDocument("$last", new BsonDocument("$cond", new BsonArray
            {
                new BsonDocument("$lt", new BsonArray { "$StartedAt", new BsonDateTime(keyFloor) }),
                BsonNull.Value, "$_id"
            })) }
    });

    internal static long? JoinedTotal(PreviewTail tail, List<BsonDocument> groups, long limit, out bool gap)
    {
        gap = false;
        // 若两段相交，正向最后一行必在尾段内，时间不低于末键下界，必然保留主键。
        // 正向读到的最后一行是某组的末行。逆序首次遇到的组末键就是唯一交界。
        // 若正向末行落在逆序范围以外，则任何组的末行都不可能命中。
        if (groups.Sum(g => g["total"].ToInt64()) != limit) return null;
        var ends = new HashSet<Guid>();
        long total = 0;
        foreach (var g in groups)
        {
            if (g["last"] is BsonString { Value.Length: 32 } id && !id.Value.AsSpan().ContainsAnyInRange('A', 'F') &&
                Guid.TryParseExact(id.Value, "N", out var parsed)) ends.Add(parsed);
            var state = g["_id"]["state"];
            // 前段若有晚到记录或可能进入本次窗口的记录（含并列时间），不能拼接。
            if (state == false) return null;
            if (state == true) total += g["total"].ToInt64();
        }
        var boundary = Array.FindIndex(tail.ReverseIds, ends.Contains);
        gap = boundary < 0;
        if (boundary <= 0 || tail.Counts[boundary - 1] < tail.Keys.Length) return null;
        return total + tail.Counts[boundary - 1];
    }

    private static async Task<RefreshResult?> CountPrefixAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, OpenTime cutoff, PreviewTail tail, WriteStamp stamp,
        BsonValue anchor, ActiveRows? running, QueryLifetime source, long started, CancellationToken ct)
    {
        var before = new BsonDateTime(tail.Keys[^1].Millis);
        if (cutoff.At == null || before > new BsonDateTime(cutoff.At.Value) ||
            DefaultPaths(filter, cutoff) is not { } paths || tail.Stamp.Running != stamp.Running) return null;
        var observed = new List<BsonDocument>();
        var original = await VerifyAppendsAsync(logs, tail.Stamp, stamp, anchor, cutoff, started, ct, observed, tail);
        // 截止前已完成的请求可能在首屏采样后才落库。仅在旧锚点不能沿用且能证明纯追加时，
        // 用原可见性条件复核这几条，推进至新锚点。已读入首屏的交叠部分绝不能再次计入。
        BsonDocument[] unseen = [];
        var checkpointStamp = tail.Stamp;
        if (original == null && tail.Stamp.AppendLength(stamp) is int n and > 0 and <= 64)
        {
            var projection = SizeProjection().Add("StartedAt", 1).Add("visible", DefaultVisibility(paths, cutoff));
            var rows = await logs.Aggregate(new AggregateOptions
                {
                    Hint = new BsonDocument("$natural", -1), AllowDiskUse = false,
                    MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
                }).Limit(n + 1).AppendStage<BsonDocument>(new BsonDocument("$project", projection)).ToListAsync(ct);
            if (tail.OriginalAnchor(rows, anchor, advancing: true) is { } edge &&
                TailMatches(rows, edge.Key, n, stamp.Bytes - tail.Stamp.Bytes) &&
                stamp == await ReadStampAsync(logs, started, ct))
            {
                unseen = rows.Take(n - edge.Captured).ToArray();
                observed.AddRange(rows.Take(n));
                original = (anchor, edge.Captured);
                checkpointStamp = stamp;
            }
        }
        if (original == null)
        {
            Serilog.Log.Information("API 日志需完整统计 Probe=PreviewAnchor");
            return null;
        }
        var (key, overlap) = original.Value;

        // 空范围探测和索引定义缺一不可。前后采样仍须证明没有替换、删除或索引重建。
        var noRunning = running is { Ids.Count: 0 };
        var visible = DefaultVisibility(paths, cutoff, before, noRunning);
        var keyFloor = tail.KeyFloor;
        var limit = tail.Stamp.Records + overlap - tail.ReverseIds.Length + OverlapAllowance;
        var groups = await logs.Aggregate(new AggregateOptions
            {
                Hint = new BsonDocument("$natural", 1), AllowDiskUse = false,
                MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), RequestLimit)
            }).Limit(limit).AppendStage<BsonDocument>(PrefixGroup(visible, keyFloor)).Limit(513).ToListAsync(ct);
        var total = JoinedTotal(tail, groups, limit, out var gap);
        if (gap)
        {
            // 估值偏低时只扩读一次尾段，避免直接重扫百万条。必须与原预览逐键相同。
            var extended = await ReadTailAsync(logs, paths, cutoff, tail.Stamp, tail.Keys.Length, ExtendedTailLimit, started, ct);
            if (extended == null || !extended.ReverseIds.AsSpan().StartsWith(tail.ReverseIds) ||
                !extended.Keys.AsSpan().SequenceEqual(tail.Keys)) return null;
            // 乱序行越过下界时，真正的交界可能被置空。不能拿更早的同组或异组末键代替。
            if (extended.EarliestMillis < keyFloor)
            {
                ProbeFailures.Record();
                Serilog.Log.Warning("API 日志扩读超出分组末键覆盖范围，按完整条件统计。");
                return null;
            }
            tail = extended;
            total = JoinedTotal(tail, groups, limit, out _);
        }
        var after = await ReadStampAsync(logs, started, ct);
        if (total == null || after == null ||
            stamp != after && await VerifyAppendsAsync(logs, stamp, after, anchor, cutoff, started, ct, observed) == null)
        {
            Serilog.Log.Information("API 日志首屏边界未通过核对，按完整条件统计。");
            return null;
        }

        var window = (Keys: tail.Keys, Count: total.Value, Bytes: 32L * tail.Keys.Length);
        var deferred = tail.Deferred;
        if (unseen.Length > 0)
        {
            var fresh = unseen.Where(row => row["visible"] == true).ToList();
            if (fresh.Count > 0)
            {
                if (MergeAdditions(tail.Keys, total.Value, fresh, tail.Keys.Length) is not { } merged) return null;
                window = merged;
            }
            deferred = new BsonArray(deferred.Concat(unseen.Where(row => row["visible"] == false).Select(row => row["_id"])));
            if (deferred.Count > MaxDeferred) return null;
        }
        // 选项按集合合并。核对凭据止于已逐键验证的锚点，其后写入的记录留给下次刷新。
        var options = groups.Select(g => g["_id"].AsBsonDocument);
        Metadata.GetValue(logs.Database, _ => new()).Publish(CollectOptions(options.Concat(observed), tail.Options.Values),
            checkpointStamp, CollectOptions(options.Where(x => x["state"] != "running").Concat(observed.Where(Finished)), tail.Options.Completed));
        Serilog.Log.Information("API 日志分段统计 CutoffMs={CutoffMs} Prefix={Prefix} Tail={Tail} Captured={Captured} Advanced={Advanced} NoRunning={NoRunning} Extended={Extended} ElapsedMs={ElapsedMs}",
            BsonUtils.ToMillisecondsSinceEpoch(cutoff.At!.Value), limit, tail.ReverseIds.Length, overlap, checkpointStamp != tail.Stamp, noRunning, gap, Stopwatch.GetElapsedTime(started).TotalMilliseconds);
        return new(window, new Checkpoint(checkpointStamp, key, deferred, running, source));
    }
}
