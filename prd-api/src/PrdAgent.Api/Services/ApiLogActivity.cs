using System.Diagnostics;
using System.Runtime.CompilerServices;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    // 只保留主键或分组。数据库实例隔离，短期内每次使用仍须验证，过期不续期。
    private static readonly ConditionalWeakTable<IMongoDatabase, MemoryCache> ActivityCache = new();
    private static MemoryCache ActivityResults(IMongoCollection<ApiRequestLog> logs) =>
        ActivityCache.GetValue(logs.Database, _ => new(new MemoryCacheOptions { SizeLimit = 16384 }));

    private sealed record Boundary(WriteStamp Stamp, BsonValue Anchor, ActiveRows? Running);
    private sealed record ChangeSet(Boundary Current, BsonArray? Added);
    private sealed record Recent(Boundary Start, DateTime Since, string[] Ids, DateTime? Floor);
    private sealed record Usage(Boundary Start, AgentUsage[] Groups, bool Stable);
    private const int RecentLimit = 20;

    private static string ReadSource(bool cold, ChangeSet? changes) =>
        changes == null ? "unavailable" : cold ? "cold" : changes.Added == null ? "changed" : "recheck";

    // 和日志页共用同一套校验原语。只认可旧记录完全未动的追加，包含新增请求自身从
    // running 到终态的转换。原有 running 离开、更新、删除、重启等一律重新查业务条件。
    private static async Task<ChangeSet?> ChangesAsync(IMongoCollection<ApiRequestLog> logs,
        Boundary? previous, CancellationToken ct)
    {
        if (!SupportsCheckpoints(logs)) return null;
        var started = Stopwatch.GetTimestamp();
        using var probe = CancellationTokenSource.CreateLinkedTokenSource(ct);
        probe.CancelAfter(TimeSpan.FromSeconds(1));
        try
        {
            var token = probe.Token;
            var stamp = await ReadStampAsync(logs, started, token);
            // 打开弹窗、刷新面板会同时发出多条其他请求，首个采样常跨越它们的
            // 落库时刻。只在采样跨写时重新取整组边界，串行且共用同一个一秒预算。
            for (var attempt = 0; attempt < 3; attempt++)
            {
                if (stamp == null || stamp.Records == 0) return null;
                if (previous?.Stamp == stamp) return new(previous, new BsonArray());

                var n = previous?.Stamp.AppendLength(stamp, previous.Running != null);
                var tail = await logs.Aggregate(new AggregateOptions
                    {
                        Hint = new BsonDocument("$natural", -1), MaxTime = TimeSpan.FromSeconds(1),
                        Comment = "map.activity.boundary"
                    }).Limit((n ?? 0) + 1)
                    .AppendStage<BsonDocument>(new BsonDocument("$project", SizeProjection())).ToListAsync(token);
                if (tail.Count == 0) return null;
                var running = stamp.Running == null ? null :
                    await RunningKeysAsync(logs, true, started, token, verifyEmpty: true);
                var after = await ReadStampAsync(logs, started, token);
                if (stamp != after)
                {
                    stamp = after;
                    continue;
                }

                var current = new Boundary(stamp, tail[0]["_id"], running);
                if (previous == null || n == null ||
                    !TailMatches(tail, previous.Anchor, n.Value, stamp.Bytes - previous.Stamp.Bytes))
                    return new(current, null);
                var replacements = stamp.Inserts - previous.Stamp.Inserts - n.Value;
                if (replacements > 0 && !RunningMatches(previous.Running?.Ids, running?.Ids,
                    stamp.Running!.Inserts - previous.Stamp.Running!.Inserts - replacements, tail))
                    return new(current, null);
                return new(current, new BsonArray(tail.Take(n.Value).Select(row => row["_id"])));
            }
            return null;
        }
        catch (Exception ex) when (ex is MongoException or TimeoutException or OperationCanceledException)
        {
            ct.ThrowIfCancellationRequested();
            ProbeFailures.Record();
            Serilog.Log.Warning("业务日志增量核对失败，按原条件查询。Failure={Failure}", ex.GetType().Name);
            return null;
        }
    }

    // 点查期间又有无关追加时，已验证边界内的数据仍完整。只有再次确认全部旧记录
    // 未被改写才可按点查前的时刻返回，本次不推进缓存，下次仍会读取全部新增记录。
    private static async Task<bool> PreservedAsync(IMongoCollection<ApiRequestLog> logs, Boundary boundary,
        CancellationToken ct) => (await ChangesAsync(logs, boundary, ct))?.Added != null;

    internal static BsonDocument RecentMatch(string userId, string clientId, DateTime since, BsonArray? ids)
    {
        var match = new BsonDocument
        {
            { "UserId", userId }, { "ClientId", clientId }, { "StartedAt", new BsonDocument("$gte", since) }
        };
        if (ids != null) match.Add("_id", new BsonDocument("$in", ids));
        return match;
    }

    internal static BsonDocument RecentProjection(bool attachment) => attachment ? ReplayProjection() : new()
    {
        { "_id", 1 }, { "StartedAt", 1 }, { "Method", 1 }, { "Path", 1 }, { "StatusCode", 1 },
        { "DurationMs", 1 }, { "ErrorCode", 1 }, { "ApiSummary", 1 }
    };

    // 预览扫描期间也可能插入、完成请求。旧窗口已满时，只有新的第 20 条仍覆盖旧边界
    // 或旧边界已在十分钟之外，才能排除被挤掉的第 21 条。同毫秒按主键降序比较。
    internal static bool CoversRecent(DateTime? floor, DateTime since, List<ApiRequestLog> rows, string lastId) =>
        floor == null || BsonUtils.ToMillisecondsSinceEpoch(since) > BsonUtils.ToMillisecondsSinceEpoch(floor.Value) ||
        rows.Count == RecentLimit && (rows[^1].StartedAt > floor ||
            rows[^1].StartedAt == floor && string.CompareOrdinal(rows[^1].Id, lastId) >= 0);

    internal static async Task<List<ApiRequestLog>> DefectLogsAsync(IMongoCollection<ApiRequestLog> logs,
        string userId, string clientId, DateTime since, bool attachment, CancellationToken ct)
    {
        var cache = ActivityResults(logs);
        var key = (userId, clientId);
        var prior = cache.Get<Recent>(key);
        if (prior?.Since > since) prior = null;
        var changes = prior == null && attachment ? null : await ChangesAsync(logs, prior?.Start, ct);

        var source = ReadSource(prior == null, changes);
        Task<List<ApiRequestLog>> Read(BsonArray? ids) =>
            logs.Find(RecentMatch(userId, clientId, since, ids), new FindOptions
                {
                    Hint = ids == null ? null : new BsonDocument("_id", 1),
                    Comment = (attachment ? "map.defect.attachment." : "map.defect.preview.") + (ids == null ? source : "ids")
                })
                .Sort(HistoryOrder()).Limit(RecentLimit)
                .Project<ApiRequestLog>(RecentProjection(attachment)).ToListAsync(ct);

        if (prior != null && changes?.Added is { } added)
        {
            var ids = new BsonArray(prior.Ids).AddRange(added);
            var matched = await Read(ids);
            if (CoversRecent(prior.Floor, since, matched, prior.Ids.LastOrDefault() ?? "") &&
                await PreservedAsync(logs, changes.Current, ct)) return matched;
        }
        var rows = await Read(null);
        if (!attachment && changes != null)
        {
            var recent = new Recent(changes.Current, since, rows.Select(row => row.Id).ToArray(),
                rows.Count == RecentLimit ? rows[^1].StartedAt : null);
            cache.Set(key, recent, new MemoryCacheEntryOptions().SetSize(RecentLimit).SetAbsoluteExpiration(TimeSpan.FromMinutes(5)));
        }
        return rows;
    }

    internal sealed record AgentUsage(string Agent, string? User, int Count);

    // 一次提取含尾斜杠的前缀，再按用户分组，避免传输资源路径和为每行逐条尝试多个正则。
    internal static BsonDocument[] UsagePipeline(DateTime start, BsonArray? ids = null)
    {
        var match = new BsonDocument
        {
            { "StartedAt", new BsonDocument("$gte", start) },
            { "Method", new BsonDocument("$ne", "GET") },
            { "StatusCode", new BsonDocument { { "$gte", 200 }, { "$lt", 400 } } },
        };
        if (ids != null) match.Add("_id", new BsonDocument("$in", ids));
        const string route = "^/api/(?:v1/)?(open-platform)/|^/api/(prd-agent|visual-agent|literary-agent|defect-agent|ai-toolbox|report-agent|video-agent)/";
        return
        [
            new("$match", match),
            new("$project", new BsonDocument
            {
                { "UserId", 1 },
                { "route", new BsonDocument("$regexFind", new BsonDocument
                    {
                        { "input", new BsonDocument("$ifNull", new BsonArray { "$Path", "" }) },
                        { "regex", route }, { "options", "i" },
                    }) },
            }),
            new("$match", new BsonDocument("route", new BsonDocument("$ne", BsonNull.Value))),
            new("$group", new BsonDocument
            {
                { "_id", new BsonDocument
                    {
                        { "ak", new BsonDocument("$toLower", new BsonDocument("$ifNull", new BsonArray {
                            new BsonDocument("$arrayElemAt", new BsonArray { "$route.captures", 0 }),
                            new BsonDocument("$arrayElemAt", new BsonArray { "$route.captures", 1 }),
                        })) },
                        { "u", "$UserId" }
                    } },
                { "c", new BsonDocument("$sum", 1) },
            }),
        ];
    }

    internal static async Task<AgentUsage[]> AgentUsageAsync(IMongoCollection<ApiRequestLog> logs,
        DateTime start, CancellationToken ct)
    {
        var cache = ActivityResults(logs);
        var prior = cache.Get<Usage>(start);
        var changes = await ChangesAsync(logs, prior?.Start, ct);
        var source = ReadSource(prior == null, changes);
        async Task<AgentUsage[]> Read(BsonArray? ids)
        {
            if (ids is { Count: 0 }) return [];
            using var cursor = await logs.AggregateAsync<BsonDocument>(UsagePipeline(start, ids), new AggregateOptions
            {
                AllowDiskUse = true, Hint = ids == null ? null : new BsonDocument("_id", 1),
                Comment = "map.executive.usage." + (ids == null ? source : "ids")
            }, ct);
            var rows = await cursor.ToListAsync(ct);
            return rows.Select(row =>
            {
                var id = row["_id"].AsBsonDocument;
                return new AgentUsage(id["ak"].AsString, id.GetValue("u", BsonNull.Value) is BsonString user ? user.Value : null,
                    row["c"].ToInt32());
            }).ToArray();
        }

        if (prior != null && changes?.Added is { } added)
        {
            var delta = await Read(added);
            if (added.Count == 0 || await PreservedAsync(logs, changes.Current, ct))
            {
                if (delta.Length == 0) return prior.Groups;
                // 首次统计期间有写入，无法判断是否已计入，不能叠加。
                if (prior.Stable) return [.. prior.Groups, .. delta];
            }
        }

        var groups = await Read(null);
        if (changes != null && groups.Length <= 4096)
        {
            var after = await ChangesAsync(logs, changes.Current, ct);
            if (after?.Added != null)
            {
                var usage = new Usage(changes.Current, groups, after.Added.Count == 0);
                cache.Set(start, usage, new MemoryCacheEntryOptions().SetSize(groups.Length + 1)
                    .SetAbsoluteExpiration(TimeSpan.FromMinutes(2)));
            }
        }
        return groups;
    }
}
