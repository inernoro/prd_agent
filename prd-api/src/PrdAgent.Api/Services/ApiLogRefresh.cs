using System.Diagnostics;
using MongoDB.Bson;
using MongoDB.Driver;
using MongoDB.Driver.Core.Clusters;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    private const int MaxAppend = 2048;
    private const int MaxDeferred = 64;

    // 只有精确扫描产生基准。增量结果不再成为下一次增量的基准，不滚动延长有效期。
    private sealed record Checkpoint(WriteStamp Stamp, BsonValue Anchor, BsonArray Deferred);
    private sealed record RefreshResult((Position[] Keys, long Count, long Bytes) Window, Checkpoint? Checkpoint, BsonDateTime? Oldest = null);

    private static bool SupportsCheckpoints(IMongoCollection<ApiRequestLog> logs) =>
        logs.Database.Client?.Cluster.Description.Type == ClusterType.Standalone;

    // 调用次数、数据大小只用来排除变化和限制核对范围，绝不直接作为匹配数。
    // WiredTiger 的替换也可能走 insert。必须同时对上主键插入数、实际尾段和原边界。
    internal sealed record WriteStamp(ObjectId Process, string Table, string Index, long Records, long Bytes,
        long Writes, long Inserts, long Keys, long Mutations)
    {
        internal int? AppendLength(WriteStamp next)
        {
            if (Process != next.Process || Table != next.Table || Index != next.Index ||
                Mutations != next.Mutations || next.Bytes < Bytes) return null;
            var n = next.Records - Records;
            if (n < 0 || n > MaxAppend || next.Inserts - Inserts != n ||
                next.Keys - Keys != n || next.Writes - Writes != n) return null;
            return (int)n;
        }
    }

    private static async Task<WriteStamp?> ReadStampAsync(IMongoCollection<ApiRequestLog> logs, long started,
        CancellationToken ct)
    {
        // 只在已核对的 8.0 单机普通集合上使用。拓扑变化或任一字段不可用均不延用窗口。
        try
        {
            var hello = await logs.Database.RunCommandAsync<BsonDocument>(new BsonDocument("hello", 1), cancellationToken: ct);
            if (hello.GetValue("maxWireVersion", 0) != 25 || hello.Contains("setName") || hello.Contains("msg") ||
                hello.GetValue("topologyVersion", BsonNull.Value) is not BsonDocument topology ||
                topology.GetValue("processId", BsonNull.Value) is not BsonObjectId process) return null;
            var options = new AggregateOptions { MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit) };
            var stats = await logs.Aggregate(options)
                .AppendStage<BsonDocument>(new BsonDocument("$collStats", new BsonDocument
                {
                    { "storageStats", new BsonDocument() }, { "latencyStats", new BsonDocument() }
                })).AppendStage<BsonDocument>(new BsonDocument("$project", new BsonDocument
                {
                    { "latencyStats.writes.ops", 1 }, { "storageStats.count", 1 }, { "storageStats.size", 1 },
                    { "storageStats.capped", 1 }, { "storageStats.wiredTiger.uri", 1 },
                    { "storageStats.wiredTiger.cursor", 1 }, { "storageStats.indexDetails._id_.uri", 1 },
                    { "storageStats.indexDetails._id_.cursor", 1 }
                })).FirstOrDefaultAsync(ct);
            return ParseStamp(stats, process.Value);
        }
        catch (MongoCommandException ex) when (ex.Code is 13 or 59 or 115)
        {
            Serilog.Log.Warning("API 日志无法读取集合变更指标，使用完整统计。MongoCode={Code}", ex.Code);
            return null;
        }
    }

    internal static WriteStamp? ParseStamp(BsonDocument? stats, ObjectId process)
    {
        static BsonDocument? Child(BsonDocument? doc, string key) => doc?.GetValue(key, BsonNull.Value) as BsonDocument;
        static long? Number(BsonDocument? doc, string key) => doc?.GetValue(key, BsonNull.Value) is { } v &&
            (v.IsInt32 || v.IsInt64) && v.ToInt64() >= 0 ? v.ToInt64() : null;
        var storage = Child(stats, "storageStats");
        var table = Child(storage, "wiredTiger");
        var primary = Child(Child(storage, "indexDetails"), "_id_");
        var dataCursor = Child(table, "cursor");
        var keyCursor = Child(primary, "cursor");
        if (storage?.GetValue("capped", BsonNull.Value) is not BsonBoolean { Value: false } ||
            table?.GetValue("uri", BsonNull.Value) is not BsonString { Value.Length: > 0 } t ||
            primary?.GetValue("uri", BsonNull.Value) is not BsonString { Value.Length: > 0 } k ||
            Number(storage, "count") is not long records || Number(storage, "size") is not long bytes ||
            Number(Child(Child(stats, "latencyStats"), "writes"), "ops") is not long writes ||
            Number(dataCursor, "insert calls") is not long inserts || Number(keyCursor, "insert calls") is not long keys)
            return null;
        long mutations = 0;
        foreach (var cursor in new[] { dataCursor, keyCursor })
        foreach (var field in new[] { "modify", "update calls", "remove calls", "truncate calls", "bulk loaded cursor insert calls" })
        {
            if (Number(cursor, field) is not long n || n > long.MaxValue - mutations) return null;
            mutations += n;
        }
        return new(process, t.Value, k.Value, records, bytes, writes, inserts, keys, mutations);
    }

    // 时间滚动时，已存在但还没到可见时间的请求也要重查。最多额外保留 64 个 ID。
    internal static void IncludeDeferred(BsonDocument count, OpenTime cutoff)
    {
        var end = new BsonDateTime(cutoff.At!.Value);
        BsonDocument Visible(string name) => new("$lte", new BsonArray { name, end });
        var eligible = cutoff.ExcludeRunning
            ? new BsonDocument("$and", new BsonArray { Visible("$StartedAt"), Visible("$EndedAt") })
            : Visible("$StartedAt");
        var group = count["$group"].AsBsonDocument;
        group["total"] = new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { eligible, 1, 0 }));
        var input = group["ids"]["$maxN"]["input"]["$cond"].AsBsonArray;
        input[0] = new BsonDocument("$and", new BsonArray { input[0], eligible });
        group["deferred"] = new BsonDocument("$maxN", new BsonDocument
        {
            { "n", MaxDeferred + 1 },
            { "input", new BsonDocument("$cond", new BsonArray { eligible, BsonNull.Value, "$_id" }) }
        });
    }

    private static async Task<RefreshResult> RefreshAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, OpenTime cutoff, Block? previous, int take,
        BsonDateTime floor, bool trackOldest, long started, CancellationToken ct)
    {
        var stamp = await ReadStampAsync(logs, started, ct);
        BsonValue? anchor = null;
        if (stamp != null)
        {
            var delta = previous?.Checkpoint?.Stamp.AppendLength(stamp);
            var tail = await logs.Aggregate(new AggregateOptions
                {
                    Hint = new BsonDocument("$natural", -1), AllowDiskUse = false,
                    MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
                }).Limit((delta ?? 0) + 1)
                .AppendStage<BsonDocument>(new BsonDocument("$project", new BsonDocument
                {
                    { "_id", 1 }, { "bytes", new BsonDocument("$bsonSize", "$$ROOT") }
                })).ToListAsync(ct);
            if (tail.Count > 0) anchor = tail[0]["_id"];
            if (delta is int n && previous?.Checkpoint is { } saved &&
                TailMatches(tail, saved.Anchor, n, stamp.Bytes - saved.Stamp.Bytes))
            {
                var additions = tail.Take(n).Select(row => row["_id"]).Concat(saved.Deferred).Distinct();
                var updated = await RecheckAsync(logs, previous, filter, cutoff, new BsonArray(additions), take, started, ct);
                if (updated != null && stamp == await ReadStampAsync(logs, started, ct)) return new(updated.Value, null);
            }
        }
        var ranked = await RankBroadAsync(logs, stamp == null ? cutoff.Apply(filter) : filter, take, started,
            ct, floor, trackOldest, stamp == null ? null : cutoff);
        var window = ReadWindow(ranked, take);
        var deferred = cutoff.At == null ? new BsonArray() : ranked?.GetValue("deferred", BsonNull.Value) as BsonArray;
        var checkpoint = stamp != null && anchor != null && deferred is { Count: <= MaxDeferred } &&
            window.Keys.Length == take ? new Checkpoint(stamp, anchor, deferred) : null;
        return new(window, checkpoint, ranked?.GetValue("oldest", BsonNull.Value) as BsonDateTime);
    }

    internal static bool TailMatches(List<BsonDocument> rows, BsonValue anchor, int n, long bytes) =>
        rows.Count == n + 1 && rows[^1]["_id"].Equals(anchor) &&
        rows.Take(n).Sum(r => r["bytes"].ToInt64()) == bytes;

    private static async Task<(Position[] Keys, long Count, long Bytes)?> RecheckAsync(IMongoCollection<ApiRequestLog> logs,
        Block previous, FilterDefinition<ApiRequestLog> filter, OpenTime cutoff, BsonArray changes,
        int take, long started, CancellationToken ct)
    {
        if (cutoff.At < previous.Cutoff.At || cutoff.ExcludeRunning != previous.Cutoff.ExcludeRunning) return null;
        if (changes.Count == 0) return (previous.Keys.ToArray(), previous.Total!.Value, previous.Bytes);
        var ids = new BsonDocument("_id", new BsonDocument("$in", changes));
        FindOptions Options() => new()
        {
            Hint = new BsonDocument("_id", 1),
            MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
        };
        var keys = new BsonDocument { { "_id", 1 }, { "StartedAt", 1 } };
        // 补写可能在上次扫描期间可见。若它满足旧条件，不能断言旧结果不含它。
        if (await logs.Find(previous.Cutoff.Apply(filter) & ids, Options()).Project<BsonDocument>(keys)
            .Limit(1).FirstOrDefaultAsync(ct) != null) return null;
        if (cutoff.At == null) return (previous.Keys.ToArray(), previous.Total!.Value, previous.Bytes);
        var fresh = await logs.Find(cutoff.Apply(filter) & ids, Options()).Project<BsonDocument>(keys).ToListAsync(ct);
        if (fresh.Count == 0) return (previous.Keys.ToArray(), previous.Total!.Value, previous.Bytes);
        return MergeAdditions(previous.Keys, previous.Total!.Value, fresh, take);
    }

    internal static (Position[] Keys, long Count, long Bytes)? MergeAdditions(IReadOnlyList<Position> keys, long total,
        List<BsonDocument> fresh, int take)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var key in keys)
            if (key.Time == null || key.Id is not BsonString id || !System.Text.Ascii.IsValid(id.Value) ||
                !seen.Add(id.Value)) return null;
        var extra = new List<Position>();
        foreach (var row in fresh)
        {
            if (row.GetValue("StartedAt", BsonNull.Value) is not BsonDateTime time ||
                row["_id"] is not BsonString id || !System.Text.Ascii.IsValid(id.Value) || !seen.Add(id.Value)) return null;
            extra.Add(Position.From(id, time));
        }
        var result = keys.Concat(extra).OrderByDescending(p => p.Time)
            .ThenByDescending(p => p.Id.AsString, StringComparer.Ordinal).Take(take).ToArray();
        return (result, total + fresh.Count, result.Sum(p => p.Bytes));
    }
}
