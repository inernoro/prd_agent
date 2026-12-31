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
    internal sealed record PreviewTail(WriteStamp Stamp, Guid[] ReverseIds, int[] Counts, Position[] Keys,
        BsonArray Deferred, MetadataCache.Options Options)
    {
        public long Bytes => 20L * ReverseIds.Length + 32L * Keys.Length + 128L * 1024;
    }

    internal static BsonDocument TailGroup(BsonValue visible) => new("$group", new BsonDocument
    {
        { "_id", BsonNull.Value },
        { "keys", new BsonDocument("$push", new BsonDocument("$cond", new BsonArray
            {
                new BsonDocument("$eq", new BsonArray { new BsonDocument("$type", "$StartedAt"), "date" }),
                new BsonArray { "$_id", "$StartedAt", visible }, BsonNull.Value
            })) },
        { "options", new BsonDocument("$addToSet", new BsonDocument
            { { "AppName", "$AppName" }, { "ClientType", "$ClientType" }, { "Status", "$Status" } }) }
    });

    private static async Task<PreviewTail?> PreviewTailAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, OpenTime cutoff, int take, long started, CancellationToken ct)
    {
        try
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(ProbeBudget(Stopwatch.GetElapsedTime(started), ct));
            var stamp = await ReadStampAsync(logs, started, deadline.Token);
            var group = new BsonDocument();
            if (stamp is not { Running: not null, Records: > DatedPreviewLimit } ||
                !IncludeFilterOptions(group, filter, cutoff)) return null;
            var row = await logs.Aggregate(new AggregateOptions
                {
                    Hint = new BsonDocument("$natural", -1), AllowDiskUse = false,
                    MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
                }).Limit(TailLimit).AppendStage<BsonDocument>(TailGroup(group["_id"])).FirstOrDefaultAsync(ct);
            return row == null ? null : ParseTail(row, stamp, take);
        }
        catch (Exception ex) when (ex is MongoException or TimeoutException or OperationCanceledException)
        {
            ct.ThrowIfCancellationRequested();
            ProbeFailures.Record();
            Serilog.Log.Warning("API 日志首屏边界读取失败，保留原预览。Failure={Failure}", ex.GetType().Name);
            return null;
        }
    }

    internal static PreviewTail? ParseTail(BsonDocument row, WriteStamp stamp, int take)
    {
        var records = row["keys"].AsBsonArray;
        if (records.Count < take || records.Count > TailLimit) return null;
        var ids = new Guid[records.Count];
        var counts = new int[records.Count];
        var seen = new HashSet<Guid>(records.Count);
        var visible = new List<Position>(records.Count);
        var later = new BsonArray();
        for (var i = 0; i < records.Count; i++)
        {
            if (records[i] is not BsonArray { Count: 3 } item) return null;
            var key = Position.From(item[0], item[1]);
            // 只在可无损还原、排序与简单 BSON 字符串排序相同时复用。
            if (key.Original != null || key.Time == null || !seen.Add(key.Packed)) return null;
            ids[i] = key.Packed;
            if (item[2] == true) visible.Add(key);
            else if (item[2] == false) later.Add(item[0]);
            counts[i] = visible.Count;
        }
        if (visible.Count < take || later.Count > MaxDeferred) return null;
        // 小写定长 N 格式的字典序与 Guid 各段的无符号比较一致。
        visible.Sort((a, b) => a.Millis == b.Millis ? b.Packed.CompareTo(a.Packed) : b.Millis.CompareTo(a.Millis));
        var options = row["options"].AsBsonArray.Select(x => x.AsBsonDocument).ToArray();
        if (options.Length > 512 || options.Any(x => x.ToBson().Length > 256)) return null;
        return new(stamp, ids, counts, visible.Take(take).ToArray(), later,
            new(CollectOptions(options), CollectOptions(options.Where(Finished))));
    }

    internal static BsonDocument PrefixGroup(BsonValue visible) => new("$group", new BsonDocument
    {
        { "_id", new BsonDocument { { "state", visible }, { "AppName", "$AppName" }, { "ClientType", "$ClientType" } } },
        { "total", new BsonDocument("$sum", 1) },
        { "last", new BsonDocument("$last", "$_id") }
    });

    internal static long? JoinedTotal(PreviewTail tail, List<BsonDocument> groups, long limit)
    {
        // 正向读到的最后一行必然是某组的末行。逆序首次遇到的组末键就是唯一交界。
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
        if (boundary <= 0 || tail.Counts[boundary - 1] < tail.Keys.Length) return null;
        return total + tail.Counts[boundary - 1];
    }

    private static async Task<RefreshResult?> CountPrefixAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, OpenTime cutoff, PreviewTail tail, WriteStamp stamp,
        BsonValue anchor, ActiveRows? running, QueryLifetime source, long started, CancellationToken ct)
    {
        var key = new BsonString(tail.ReverseIds[0].ToString("N"));
        var group = new BsonDocument();
        var before = new BsonDateTime(tail.Keys[^1].Millis);
        if (cutoff.At == null || before > new BsonDateTime(cutoff.At.Value) ||
            !IncludeFilterOptions(group, filter, cutoff, before) || tail.Stamp.Running != stamp.Running) return null;
        var observed = new List<BsonDocument>();
        if (tail.Stamp.Records == stamp.Records && anchor != key) return null;
        if (tail.Stamp != stamp &&
            !await OnlyLaterAsync(logs, tail.Stamp, stamp, key, cutoff, started, ct, observed)) return null;

        // 与跨进程重建一样，为排除项留 4096 行。额度和估值都不能证明覆盖。
        var limit = tail.Stamp.Records - tail.Keys.Length - 4096;
        var groups = await logs.Aggregate(new AggregateOptions
            {
                Hint = new BsonDocument("$natural", 1), AllowDiskUse = false,
                MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), RequestLimit)
            }).Limit(limit).AppendStage<BsonDocument>(PrefixGroup(group["_id"])).Limit(513).ToListAsync(ct);
        var total = JoinedTotal(tail, groups, limit);
        var after = await ReadStampAsync(logs, started, ct);
        if (total == null || after == null ||
            stamp != after && !await OnlyLaterAsync(logs, stamp, after, anchor, cutoff, started, ct, observed))
        {
            Serilog.Log.Information("API 日志首屏边界未通过核对，按完整条件统计。");
            return null;
        }

        // 选项按集合合并，交集无需扣减。核对凭据止于首屏锚点，追加项留待下次复核。
        var options = groups.Select(g => g["_id"].AsBsonDocument);
        Metadata.GetValue(logs.Database, _ => new()).Publish(CollectOptions(options.Concat(observed), tail.Options.Values),
            tail.Stamp, CollectOptions(options.Where(x => x["state"] != "running").Concat(observed.Where(Finished)), tail.Options.Completed));
        Serilog.Log.Information("API 日志分段统计 CutoffMs={CutoffMs} Prefix={Prefix} Tail={Tail} ElapsedMs={ElapsedMs}",
            BsonUtils.ToMillisecondsSinceEpoch(cutoff.At!.Value), limit, tail.ReverseIds.Length, Stopwatch.GetElapsedTime(started).TotalMilliseconds);
        return new((tail.Keys, total.Value, 32L * tail.Keys.Length), new Checkpoint(tail.Stamp, key, tail.Deferred, running, source));
    }
}
