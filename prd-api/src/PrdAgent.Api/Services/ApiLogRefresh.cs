using System.Diagnostics;
using MongoDB.Bson;
using MongoDB.Bson.Serialization.Attributes;
using MongoDB.Driver;
using MongoDB.Driver.Core.Clusters;
using PrdAgent.Core.Diagnostics;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    private const int MaxAppend = 2048;
    // 一次 CDS 镜像切换期间实测新增约 2,430 条。仅在恢复时允许核对更长的
    // 尾段，仍串行且共用两秒预算。普通刷新不放宽。
    private const int MaxResumeAppend = 8192;
    private const int MaxDeferred = 256;
    private const string RunningIndex = "idx_api_request_logs_running_deadline";

    // 只统计探测故障。首次统计、正常写入导致的重算和用户取消不属于降级。
    private static readonly RollingMinuteCounter ProbeFailures = new(360, () => DateTime.UtcNow);

    internal static Dictionary<string, object> RefreshHealth(DateTime now)
    {
        var failures = ProbeFailures.CountWithinWindow();
        return new()
        {
            ["componentId"] = "api.log-refresh", ["componentType"] = "datastore",
            ["observedValue"] = failures, ["observedUnit"] = "count",
            ["status"] = failures == 0 ? "pass" : "warn", ["time"] = now.ToString("o"),
            ["output"] = failures == 0 ? "近六小时未记录日志增量核对异常" :
                "日志增量核对异常，刷新可能需要完整统计。请检查相关容器日志和统计读取权限。",
            ["cds:monitor"] = new
            {
                name = "MAP 日志增量核对异常", field = "observedValue", op = "eq", value = 0,
                intervalSeconds = 7200, failuresToAlarm = 1, severity = "P2",
                observeMode = "passive", sampleComponentId = "api.requests"
            }
        };
    }

    // 核对成功后推进物理边界，但沿用原完整统计的过期时间，不持有旧窗口或延长其寿命。
    private sealed record ActiveRows(BsonArray Ids, long Bytes);
    private sealed record Checkpoint(WriteStamp Stamp, BsonValue Anchor, BsonArray Deferred, ActiveRows? Active,
        QueryLifetime Source, bool Verified = false)
    {
        public int? Distance(WriteStamp next, bool restoring) =>
            Stamp.AppendLength(next, Active != null, Active?.Ids.Count ?? 0, restoring);
    }
    private sealed record RefreshResult((Position[] Keys, long Count, long Bytes) Window, Checkpoint? Checkpoint, BsonDateTime? Oldest = null);

    private static bool SupportsCheckpoints(IMongoCollection<ApiRequestLog> logs) =>
        logs.Database.Client?.Cluster.Description.Type == ClusterType.Standalone;

    // 调用次数、数据大小只用来排除变化和限制核对范围，绝不直接作为匹配数。
    // WiredTiger 的替换也可能走 insert。必须同时对上主键插入数、实际尾段和原边界。
    internal sealed record RunningStamp(string Uri, long Inserts, long Removes);
    internal sealed record WriteStamp(ObjectId Process, string Table, string Index, long Records, long Bytes,
        long Writes, long Inserts, long Keys, long Mutations)
    {
        // 这两项也必须随核对凭据往返。否则换进程后无法证明合法替换及零命中写入。
        [BsonElement("Running")]
        public RunningStamp? Running { get; init; }
        [BsonElement("InsertBytes")]
        public long? InsertBytes { get; init; }

        internal int? AppendLength(WriteStamp next, bool trackedRunning = false, int active = 0, bool restoring = false)
        {
            if (Process != next.Process || Table != next.Table || Index != next.Index ||
                Mutations != next.Mutations || next.Bytes < Bytes) return null;
            var n = next.Records - Records;
            if (n < 0 || n > (restoring ? MaxResumeAppend : MaxAppend) || next.Keys - Keys != n) return null;
            var replacements = next.Inserts - Inserts - n;
            if (replacements < 0 || replacements > n + active) return null;
            if (next.Writes - Writes != n + replacements)
            {
                // 零命中更新也增加命令数。纯追加仍须核对准确的插入字节（含每条 4 字节记录键）。
                // 有替换时多出的字节包含被替换的旧版本，下面还须逐项证明全部替换都移除了
                // 进行中索引键，核对成员、尾段原文大小和原始边界，不能仅凭字节差放行。
                if (next.Writes - Writes < n + replacements || InsertBytes is not long before ||
                    next.InsertBytes is not long after || after < before) return null;
                var excess = after - before - (next.Bytes - Bytes);
                if (replacements == 0 ? excess != n * 4 : excess <= (n + replacements) * 4) return null;
            }
            if (replacements == 0) return (int)n;
            // 慢查询本身会先写 running 再替换。非多键索引每次替换最多移除一个键。
            // 每次都移除了键，才能确定变动仅涉及原进行中集合和新增记录。前者还需复查。
            if (!trackedRunning || Running == null || next.Running == null || Running.Uri != next.Running.Uri ||
                next.Running.Inserts < Running.Inserts || next.Running.Inserts - Running.Inserts < replacements - active ||
                next.Running.Inserts - Running.Inserts > n ||
                next.Running.Removes - Running.Removes != replacements) return null;
            return (int)n;
        }
    }

    private static async Task<WriteStamp?> ReadStampAsync(IMongoCollection<ApiRequestLog> logs, long started,
        CancellationToken ct)
    {
        // 只在已核对的 8.0 单机普通集合上使用。拓扑变化或任一字段不可用均不延用窗口。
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
                { "storageStats.indexDetails._id_.cursor", 1 },
                { $"storageStats.indexDetails.{RunningIndex}.uri", 1 },
                { $"storageStats.indexDetails.{RunningIndex}.cursor", 1 }
            })).FirstOrDefaultAsync(ct);
        var stamp = ParseStamp(stats, process.Value);
        if (stamp == null)
        {
            ProbeFailures.Record();
            Serilog.Log.Warning("API 日志增量核对缺少完整集合指标，改用完整统计。");
        }
        return stamp;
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
        var index = Child(Child(storage, "indexDetails"), RunningIndex);
        RunningStamp? running = index?.GetValue("uri", BsonNull.Value) is BsonString { Value.Length: > 0 } uri &&
            Number(Child(index, "cursor"), "insert calls") is long entered &&
            Number(Child(index, "cursor"), "remove calls") is long left ? new(uri.Value, entered, left) : null;
        return new(process, t.Value, k.Value, records, bytes, writes, inserts, keys, mutations)
        {
            Running = running, InsertBytes = Number(dataCursor, "insert key and value bytes")
        };
    }

    // 完整读取现有部分索引的成员，超过 64 个或无法证明只含进行中记录就不认证替换。
    // 首次建立边界即使探测为空也要核对索引定义，历史统计可能据此省略 Status。
    private static async Task<ActiveRows?> RunningKeysAsync(IMongoCollection<ApiRequestLog> logs, bool excludeRunning,
        long started, CancellationToken ct, bool verifyEmpty = false)
    {
        var find = new BsonDocument
        {
            { "find", logs.CollectionNamespace.CollectionName }, { "filter", new BsonDocument() },
            { "hint", RunningIndex }, { "returnKey", true }, { "limit", 1 },
            { "maxTimeMS", (long)HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit).TotalMilliseconds }
        };
        var command = new BsonDocument { { "explain", find }, { "verbosity", "executionStats" } };
        var result = await logs.Database.RunCommandAsync<BsonDocument>(command, cancellationToken: ct);
        var count = RunningIndexProbe(result);
        if (count == 0 && !verifyEmpty) return new(new BsonArray(), 0);
        if (count == null || count == 1 && !excludeRunning) return null;
        if (!await HasRunningIndexAsync(logs, ct)) return null;
        if (count == 0) return new(new BsonArray(), 0);
        var rows = await logs.Find(Builders<ApiRequestLog>.Filter.Empty, new FindOptions
            {
                Hint = RunningIndex, MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
            }).Project<BsonDocument>(SizeProjection()).Limit(65).ToListAsync(ct);
        return RunningKeys(rows) is { } ids ? new(ids, rows.Sum(row => row["bytes"].ToInt64())) : null;
    }

    private static async Task<bool> HasRunningIndexAsync(IMongoCollection<ApiRequestLog> logs, CancellationToken ct)
    {
        using var indexes = await logs.Indexes.ListAsync(ct);
        return (await indexes.ToListAsync(ct)).Any(IsRunningIndex);
    }

    internal static bool IsRunningIndex(BsonDocument spec) =>
        spec.GetValue("name", "") == RunningIndex && !spec.Contains("collation") &&
        spec.GetValue("key", BsonNull.Value).Equals(new BsonDocument { { "Status", 1 }, { "EndedAt", 1 }, { "StartedAt", 1 } }) &&
        spec.GetValue("partialFilterExpression", BsonNull.Value).Equals(new BsonDocument("Status", "running"));

    private static BsonDocument SizeProjection() => new()
    {
        { "_id", 1 }, { "Status", 1 }, { "bytes", new BsonDocument("$bsonSize", "$$ROOT") },
        { "AppName", 1 }, { "ClientType", 1 }
    };

    internal static BsonArray? RunningKeys(List<BsonDocument> rows)
    {
        if (rows.Count is 0 or > 64 || rows.Any(r => r.GetValue("Status", "") != "running" ||
            r.GetValue("_id", BsonNull.Value) is not BsonString)) return null;
        var ids = rows.Select(r => r["_id"].AsString).ToHashSet(StringComparer.Ordinal);
        return ids.Count == rows.Count ? new BsonArray(ids.Order(StringComparer.Ordinal)) : null;
    }

    // 新成员必须都来自尾段。离开的成员不能多于已确认替换的数量，随后逐键复查。
    internal static bool RunningMatches(BsonArray? before, BsonArray? after, long growth, List<BsonDocument> tail,
        long replacements = 0)
    {
        if (before == null || after == null || after.Count - before.Count != growth ||
            before.Except(after).LongCount() > replacements) return false;
        return !after.Except(before).Except(tail.SkipLast(1).Select(row => row["_id"])).Any();
    }

    // 慢请求可能在首次统计开始前已进入部分索引，统计结束后才完成。只按主键重读这批
    // 已确认排除的记录，独立扣除它们的体积变化，不能用集合总大小直接推算尾段。
    private static async Task<List<BsonDocument>> ReadActiveAsync(IMongoCollection<ApiRequestLog> logs, ActiveRows before,
        long started, CancellationToken ct)
    {
        var ids = new BsonDocument("_id", new BsonDocument("$in", before.Ids));
        return await logs.Find(ids, new FindOptions
        {
            Hint = new BsonDocument("_id", 1),
            MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
        }).Project<BsonDocument>(SizeProjection()).Limit(65).ToListAsync(ct);
    }

    internal static long? ActiveByteDelta(BsonArray ids, long bytes, List<BsonDocument> rows) =>
        rows.Count == ids.Count && !ids.Except(rows.Select(r => r["_id"])).Any()
            ? rows.Sum(r => r["bytes"].ToInt64()) - bytes : null;

    internal static int? RunningIndexProbe(BsonDocument result)
    {
        if (result.GetValue("executionStats", BsonNull.Value) is not BsonDocument stats ||
            stats.GetValue("executionSuccess", false) != true ||
            stats.GetValue("nReturned", -1) != stats.GetValue("totalKeysExamined", -2) ||
            result.GetValue("queryPlanner", BsonNull.Value) is not BsonDocument planner ||
            planner.GetValue("winningPlan", BsonNull.Value) is not BsonDocument plan) return null;
        while (plan.GetValue("stage", BsonNull.Value) is BsonString { Value: "LIMIT" or "RETURN_KEY" } &&
               plan.GetValue("inputStage", BsonNull.Value) is BsonDocument child) plan = child;
        if (plan.GetValue("stage", "") != "IXSCAN" || plan.GetValue("indexName", "") != RunningIndex ||
            plan.GetValue("isMultiKey", true) != false || plan.GetValue("isPartial", false) != true ||
            plan.GetValue("indexBounds", BsonNull.Value) is not BsonDocument { ElementCount: 3 } bounds ||
            !bounds.Values.All(b => b is BsonArray { Count: 1 } range && range[0] == "[MinKey, MaxKey]")) return null;
        return stats["nReturned"] == 0 ? 0 : stats["nReturned"] == 1 ? 1 : null;
    }

    // 每条记录只判断一次时间。迟到组的键不全时仍有精确总数，只放弃增量刷新。
    private static BsonDocument VisibleAt(OpenTime cutoff, BsonDateTime? before = null)
    {
        var end = new BsonDateTime(cutoff.At!.Value);
        BsonDocument Visible(string name) => new("$lte", new BsonArray { name, end });
        if (!cutoff.ExcludeRunning) return Visible("$StartedAt");
        if (before != null)
            return new BsonDocument("$cond", new BsonArray
            {
                new BsonDocument("$lt", new BsonArray { "$StartedAt", before }), Visible("$EndedAt"), false
            });
        return new BsonDocument("$and", new BsonArray { Visible("$StartedAt"), Visible("$EndedAt") });
    }

    internal static BsonDocument? VisibleGroup(List<BsonDocument> groups)
    {
        var visible = groups.SingleOrDefault(g => g["_id"].AsBoolean);
        var later = groups.SingleOrDefault(g => !g["_id"].AsBoolean);
        if (visible != null && (later == null || (later["total"].ToInt64() <= MaxDeferred &&
            later["total"].ToInt64() == later["ids"].AsBsonArray.Count)))
            visible["deferred"] = later == null ? new BsonArray() :
                new BsonArray(later["ids"].AsBsonArray.Select(item => item[1]));
        return visible;
    }

    internal static TimeSpan ProbeBudget(TimeSpan elapsed, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return HistoryStageLimit(elapsed, TimeSpan.FromSeconds(1));
    }

    private static async Task<RefreshResult> RefreshAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, OpenTime cutoff, Block? previous, int take,
        BsonDateTime? floor, bool trackOldest, QueryLifetime source, long started, CancellationToken ct, PreviewTail? tail)
    {
        WriteStamp? stamp = null;
        BsonValue? anchor = null;
        ActiveRows? running = null;
        var budget = previous?.Proof == null ? ProbeBudget(Stopwatch.GetElapsedTime(started), ct)
            : HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeSpan.FromSeconds(2));
        try
        {
            // 探测与增量读取共用一个小预算。完整统计始终在此作用域之外，保留原请求截止时间。
            using var probe = CancellationTokenSource.CreateLinkedTokenSource(ct);
            probe.CancelAfter(budget);
            var plan = await InspectAsync(logs, filter, cutoff, previous, take, started, probe.Token);
            if (plan.Updated != null) return plan.Updated;
            (stamp, anchor, running) = (plan.Stamp, plan.Anchor, plan.Active);
            // 分段统计共用完整统计的截止点，不占用增量探测的短时预算。
            if (previous == null && tail != null && stamp != null && anchor != null &&
                await CountPrefixAsync(logs, filter, cutoff, tail, stamp, anchor, running, source, started, ct) is { } joined)
                return joined;
        }
        catch (Exception ex) when (ex is MongoException or TimeoutException or OperationCanceledException)
        {
            // 等待扫描锁或核对中用完总预算时，已无法重算，保留原请求超时语义。
            _ = ProbeBudget(Stopwatch.GetElapsedTime(started), ct);
            ProbeFailures.Record();
            Serilog.Log.Warning("API 日志边界核对失败，改用完整统计。Failure={Failure} MongoCode={Code}",
                ex.GetType().Name, (ex as MongoCommandException)?.Code);
        }

        // 无集合指标时也保留默认谓词和截止点，完整统计仍可同时收集选项，但不能生成增量依据。
        var ranked = await RankBroadAsync(logs, filter, take, started, ct, floor, trackOldest, cutoff, stamp);
        Serilog.Log.Information("API 日志完整统计 CutoffMs={CutoffMs} Baseline={Baseline} ElapsedMs={ElapsedMs}",
            cutoff.At.HasValue ? BsonUtils.ToMillisecondsSinceEpoch(cutoff.At.Value) : 0,
            previous != null, Stopwatch.GetElapsedTime(started).TotalMilliseconds);
        var window = ReadWindow(ranked, take);
        var deferred = cutoff.At == null ? new BsonArray() : ranked?.GetValue("deferred", BsonNull.Value) as BsonArray;
        var checkpoint = stamp != null && anchor != null && deferred is { Count: <= MaxDeferred } &&
            window.Keys.Length == take ? new Checkpoint(stamp, anchor, deferred, running, source) : null;
        return new(window, checkpoint, ranked?.GetValue("oldest", BsonNull.Value) as BsonDateTime);
    }

    private static async Task<(WriteStamp? Stamp, BsonValue? Anchor, ActiveRows? Active, RefreshResult? Updated)> InspectAsync(
        IMongoCollection<ApiRequestLog> logs, FilterDefinition<ApiRequestLog> filter, OpenTime cutoff,
        Block? previous, int take, long started, CancellationToken ct)
    {
        var stamp = await ReadStampAsync(logs, started, ct);
        BsonValue? anchor = null;
        var restoring = previous?.Proof != null;
        var shared = previous?.Proof?.Server == true && previous.Keys.Count == 0;
        for (var attempt = 0; stamp != null; attempt++)
        {
            var baseline = previous?.Checkpoint;
            var delta = baseline?.Distance(stamp, restoring);
            // 写入计数和主键计数可能在同一次采样中先后更新。重取一次完整指标，仍逐项校验。
            if (attempt == 0 && baseline != null && delta == null)
            {
                stamp = await ReadStampAsync(logs, started, ct);
                if (stamp == null) break;
                delta = baseline.Distance(stamp, restoring);
            }
            var tail = await logs.Aggregate(new AggregateOptions
                {
                    Hint = new BsonDocument("$natural", -1), AllowDiskUse = false,
                    MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
                }).Limit((delta ?? 0) + 1)
                .AppendStage<BsonDocument>(new BsonDocument("$project", SizeProjection())).ToListAsync(ct);
            anchor = tail.Count == 0 ? null : tail[0]["_id"];
            if (previous?.Checkpoint is not { } saved)
            {
                if (stamp.Running == null) break;
                var active = await RunningKeysAsync(logs, cutoff.ExcludeRunning, started, ct, verifyEmpty: true);
                if (active == null) return (stamp, anchor, null, null);
                var check = await ReadStampAsync(logs, started, ct);
                if (check == stamp) return (stamp, anchor, active, null);
                // 首次探测恰逢页面请求写入时，重取一次锚点和成员，不能沿用不同时间的采样。
                if (check == null || attempt != 0) return (stamp, anchor, null, null);
                stamp = check;
                continue;
            }
            if (delta is not int n)
            {
                Serilog.Log.Information("API 日志需完整统计 Probe=Stamp");
                break;
            }
            var meta = Metadata.GetValue(logs.Database, _ => new());
            var options = previous.Proof?.Options;
            // 无指标的扫描可以更新展示值，但不能作为增量依据。仅从同库默认摘要恢复
            // 原边界的全局选项，不借用它的排序键、分页标识或到期时间。
            if (options == null && meta.At(saved.Stamp) == null && DefaultScope(filter, cutoff, size: 30) is { } scope)
            {
                if (History.TryGetValue(logs.Database, out var history) &&
                    Restore(history, scope, logs, previous.Address.Scope, previous.Lifetime.Clock, null) is { } local &&
                    local.Checkpoint?.Stamp == saved.Stamp)
                    options = local.Proof?.Options;
                if (options == null)
                {
                    Serilog.Log.Information("API 日志需完整统计 Probe=FilterOptions");
                    break;
                }
            }
            WriteStamp? after;
            var replacements = stamp.Inserts - saved.Stamp.Inserts - n;
            var members = stamp.Running == saved.Stamp.Running ? saved.Active : null;
            if (members == null && stamp.Running != null)
                members = await RunningKeysAsync(logs, cutoff.ExcludeRunning, started, ct);
            var verified = replacements == 0 || RunningMatches(saved.Active?.Ids, members?.Ids,
                stamp.Running!.Inserts - saved.Stamp.Running!.Inserts - replacements, tail, replacements);
            var priorActive = saved.Active?.Ids ?? new BsonArray();
            var changed = verified && replacements > 0 && priorActive.Count > 0;
            List<BsonDocument> rechecked = changed ? await ReadActiveAsync(logs, saved.Active!, started, ct) : [];
            var difference = changed ? ActiveByteDelta(priorActive, saved.Active!.Bytes, rechecked) : 0;
            var matches = difference is long bytes && TailMatches(tail, saved.Anchor, n, stamp.Bytes - saved.Stamp.Bytes - bytes);
            if (matches && verified)
            {
                // 进程内持有不可变的排序键。跨进程恢复时须重建并核对整批排序。
                if (previous.Proof != null && previous.Keys.Count == 0)
                {
                    var rebuilt = await RebuildAsync(logs, filter, previous, take, n, started, ct);
                    if (rebuilt == null)
                    {
                        Serilog.Log.Information("API 日志需完整统计 Probe=Window");
                        break;
                    }
                    previous = rebuilt;
                }
                var additions = tail.Take(n).Select(row => row["_id"]).Concat(saved.Deferred);
                if (changed) additions = additions.Concat(priorActive.Except(members!.Ids));
                var updated = await RecheckAsync(logs, previous, filter, cutoff, new BsonArray(additions.Distinct()), take, started, ct);
                if (updated == null)
                {
                    Serilog.Log.Information("API 日志需完整统计 Probe=Recheck");
                    break;
                }
                after = await ReadStampAsync(logs, started, ct);
                if (stamp == after || (after != null && anchor != null &&
                    await VerifyAppendsAsync(logs, stamp, after, anchor, cutoff, started, ct) != null))
                {
                    // 只留核对规模与时间边界，便于按同一时刻独立复算。无条件文本、记录 ID 或正文。
                    Serilog.Log.Information("API 日志增量核对 CutoffMs={CutoffMs} Tail={Tail} Deferred={Deferred} Restored={Restored} ServerProof={ServerProof} SharedProof={SharedProof}",
                        cutoff.At.HasValue ? BsonUtils.ToMillisecondsSinceEpoch(cutoff.At.Value) : 0, n, saved.Deferred.Count,
                        previous.Proof != null, previous.Proof?.Server == true, shared);
                    var next = updated.Value.Deferred is { } pending && anchor != null
                        ? new Checkpoint(stamp, anchor, pending, members, saved.Source, Verified: true) : null;
                    meta.Advance(saved.Stamp, stamp, tail.Take(n).Concat(rechecked), replacements > 0, options);
                    return (null, null, null, new RefreshResult(updated.Value.Window, next));
                }
            }
            else after = await ReadStampAsync(logs, started, ct);

            // 核对中有新的追加时，从上次已核对边界重新读一次小尾段。不能接着合并未确认的结果。
            // 复用同一秒预算，既不并发也不在修改、删除或不明变化后重试。
            if (attempt != 0 || after == null || after == stamp ||
                stamp.AppendLength(after) == null ||
                saved.Distance(after, restoring) == null)
            {
                Serilog.Log.Information("API 日志需完整统计 Probe={Probe}",
                    !matches ? "Tail" : !verified ? "Running" : "Changed");
                break;
            }
            stamp = after;
        }
        var running = stamp?.Running == null ? null : await RunningKeysAsync(logs, cutoff.ExcludeRunning, started, ct);
        if (running != null && stamp != await ReadStampAsync(logs, started, ct)) running = null;
        return (stamp, anchor, running, null);
    }

    internal static bool TailMatches(List<BsonDocument> rows, BsonValue anchor, int n, long bytes) =>
        rows.Count == n + 1 && rows[^1]["_id"].Equals(anchor) &&
        rows.Take(n).Sum(r => r["bytes"].ToInt64()) == bytes;

    // 页面重入时其他请求会在点查期间结束。只核对这段新追加的记录，不反复重查整个尾段。
    // 返回与 before 对应的物理边界，下次刷新会正常纳入这批记录。
    private static async Task<(BsonValue Key, int Captured)?> VerifyAppendsAsync(IMongoCollection<ApiRequestLog> logs, WriteStamp before,
        WriteStamp after, BsonValue anchor, OpenTime cutoff, long started, CancellationToken ct,
        List<BsonDocument>? observed = null, PreviewTail? preview = null)
    {
        if (before.AppendLength(after) is not int n || n > 64) return null;
        if (n == 0)
        {
            if (preview != null && anchor != preview.ReverseIds[0].ToString("N")) return null;
            return before with { Writes = after.Writes } == after ? (anchor, 0) : null;
        }
        if (cutoff.At == null) return null;
        var rows = await logs.Aggregate(new AggregateOptions
            {
                Hint = new BsonDocument("$natural", -1), AllowDiskUse = false,
                MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
            }).Limit(n + 1)
            .AppendStage<BsonDocument>(new BsonDocument("$project", new BsonDocument
            {
                { "_id", 1 }, { "bytes", new BsonDocument("$bsonSize", "$$ROOT") },
                { "StartedAt", 1 }, { "EndedAt", 1 }, { "AppName", 1 }, { "ClientType", 1 }, { "Status", 1 }
            })).ToListAsync(ct);
        var until = BsonUtils.ToMillisecondsSinceEpoch(cutoff.At.Value);
        bool Later(BsonDocument row, string field) => row.GetValue(field, BsonNull.Value) is BsonDateTime dt &&
            dt.MillisecondsSinceEpoch > until;
        (BsonValue Key, int Captured)? prior = preview == null ? (anchor, 0) : preview.OriginalAnchor(rows, anchor);
        if (prior == null || !TailMatches(rows, prior.Value.Key, n, after.Bytes - before.Bytes) ||
            !rows.Take(n).All(row => Later(row, "StartedAt") || cutoff.ExcludeRunning && Later(row, "EndedAt")))
            return null;
        // 最后一次读取若又有追加，尚未核对其时间，不能据此发布早先的总数。
        if (after != await ReadStampAsync(logs, started, ct)) return null;
        observed?.AddRange(rows.Take(n));
        return prior;
    }

    private static async Task<((Position[] Keys, long Count, long Bytes) Window, BsonArray? Deferred)?> RecheckAsync(IMongoCollection<ApiRequestLog> logs,
        Block previous, FilterDefinition<ApiRequestLog> filter, OpenTime cutoff, BsonArray changes,
        int take, long started, CancellationToken ct)
    {
        if (cutoff.At < previous.Cutoff.At || cutoff.ExcludeRunning != previous.Cutoff.ExcludeRunning) return null;
        (Position[], long, long) Unchanged() => (previous.Keys.ToArray(), previous.Total!.Value, previous.Bytes);
        if (changes.Count == 0) return (Unchanged(), new BsonArray());
        var ids = new BsonDocument("_id", new BsonDocument("$in", changes));
        FindOptions Options() => new()
        {
            Hint = new BsonDocument("_id", 1),
            MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), TimeLimit)
        };
        var keys = new BsonDocument { { "_id", 1 }, { "StartedAt", 1 } };
        // 完整扫描可能读到采样后才写入的行。首次复核仍须排除重叠，固定区间也不能直接加行。
        // 增量已逐键核实至物理边界，之后新增、原先未计入和刚离开 running 的键均未计过。
        // 即使完成时间回填到旧截止点之前，也按本次条件合并。重复键仍由 MergeAdditions 拒绝。
        if ((cutoff.At == null || previous.Checkpoint?.Verified != true) &&
            await logs.Find(previous.Cutoff.Apply(filter) & ids, Options()).Project<BsonDocument>(keys)
                .Limit(1).FirstOrDefaultAsync(ct) != null) return null;
        if (cutoff.At == null) return (Unchanged(), new BsonArray());
        var fresh = await logs.Find(cutoff.Apply(filter) & ids, Options()).Project<BsonDocument>(keys).ToListAsync(ct);
        var window = fresh.Count == 0 ? Unchanged() : MergeAdditions(previous.Keys, previous.Total!.Value, fresh, take);
        if (window == null) return null;
        // 只保留尚未计入的键（可能含排除路径）。量大时按原筛选二次剔除无关项，
        // 超限则只返回本次精确结果，不发布残缺的核对边界。
        var pending = new BsonArray(changes.Except(fresh.Select(row => row["_id"])));
        if (pending.Count > MaxDeferred)
        {
            var remaining = new BsonDocument("_id", new BsonDocument("$in", pending));
            var later = await logs.Find(filter & remaining, Options()).Project<BsonDocument>(new BsonDocument("_id", 1))
                .Limit(MaxDeferred + 1).ToListAsync(ct);
            pending = new BsonArray(later.Select(row => row["_id"]));
        }
        return (window.Value, pending.Count <= MaxDeferred ? pending : null);
    }

    internal static (Position[] Keys, long Count, long Bytes)? MergeAdditions(IReadOnlyList<Position> keys, long total,
        List<BsonDocument> fresh, int take)
    {
        // ReadWindow 已保证旧窗口有序且键不重复。只为新增部分建集合，常规 GUID 无须逐条还原成字符串。
        var packed = new HashSet<Guid>();
        var original = new HashSet<string>(StringComparer.Ordinal);
        var extra = new List<Position>();
        foreach (var row in fresh)
        {
            if (row.GetValue("StartedAt", BsonNull.Value) is not BsonDateTime time ||
                row["_id"] is not BsonString id || !System.Text.Ascii.IsValid(id.Value)) return null;
            var added = Position.From(id, time);
            if (added.Original == null ? !packed.Add(added.Packed) : !original.Add(id.Value)) return null;
            extra.Add(added);
        }
        foreach (var key in keys)
        {
            if (key.Time == null) return null;
            if (key.Original == null)
            {
                if (packed.Contains(key.Packed)) return null;
            }
            else if (key.Original is not BsonString id || !System.Text.Ascii.IsValid(id.Value) ||
                     original.Contains(id.Value)) return null;
        }
        static int Compare(Position a, Position b) => a.Millis != b.Millis
            ? b.Millis.CompareTo(a.Millis) : string.CompareOrdinal(b.Id.AsString, a.Id.AsString);
        extra.Sort(Compare);
        var result = new Position[Math.Min(keys.Count + extra.Count, take)];
        int old = 0, next = 0;
        long bytes = 0;
        for (var i = 0; i < result.Length; i++)
        {
            result[i] = next < extra.Count && (old == keys.Count || Compare(extra[next], keys[old]) < 0)
                ? extra[next++] : keys[old++];
            bytes += result[i].Bytes;
        }
        return (result, total + fresh.Count, bytes);
    }
}
