using System.Text.Encodings.Web;
using System.Text.Json;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using StackExchange.Redis;

namespace PrdAgent.Infrastructure.Services;

/// <summary>
/// Redis Run 事件存储（高频写）：\n
/// - seq: INCR\n
/// - events: ZSET(score=seq, member=json)\n
/// - meta/snapshot: HASH\n
/// </summary>
public sealed class RedisRunEventStore : IRunEventStore, IDisposable
{
    private readonly ConnectionMultiplexer _redis;
    private readonly IDatabase _db;
    private readonly TimeSpan _defaultTtl;
    private readonly ITaskExecutionCoordinator? _taskExecutions;
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    // 高频流块一次往返完成序号分配、事件追加、游标及续期；同一 run 的并发追加不可交错。
    // JSON 在 .NET 序列化，仅在 Redis 拼入序号，避免 Lua cjson 改写 payload 中的数值或转义。
    private const string AppendEventScript = """
        redis.call('INCR', KEYS[1])
        local seq = redis.call('GET', KEYS[1])
        redis.call('ZADD', KEYS[2], seq, ARGV[1] .. seq .. '}')
        redis.call('HSET', KEYS[3], 'lastSeq', seq)
        redis.call('PEXPIRE', KEYS[1], ARGV[2])
        redis.call('PEXPIRE', KEYS[2], ARGV[2])
        redis.call('PEXPIRE', KEYS[3], ARGV[2])
        return seq
        """;

    public RedisRunEventStore(string connectionString, TimeSpan? defaultTtl = null, ITaskExecutionCoordinator? taskExecutions = null)
    {
        if (string.IsNullOrWhiteSpace(connectionString))
            throw new ArgumentException("Redis 连接字符串不能为空", nameof(connectionString));
        _redis = ConnectionMultiplexer.Connect(connectionString.Trim());
        _db = _redis.GetDatabase();
        _defaultTtl = defaultTtl ?? TimeSpan.FromHours(24);
        _taskExecutions = taskExecutions;
    }

    private static string Norm(string raw) => (raw ?? string.Empty).Trim();

    private static string SeqKey(string kind, string runId) => $"run:{Norm(kind)}:{Norm(runId)}:seq";
    private static string EventsKey(string kind, string runId) => $"run:{Norm(kind)}:{Norm(runId)}:events";
    private static string MetaKey(string kind, string runId) => $"run:{Norm(kind)}:{Norm(runId)}:meta";
    private static string SnapshotKey(string kind, string runId) => $"run:{Norm(kind)}:{Norm(runId)}:snapshot";

    private static TimeSpan TtlOrDefault(TimeSpan? ttl, TimeSpan def) => ttl.HasValue && ttl.Value > TimeSpan.Zero ? ttl.Value : def;

    public async Task<RunMeta?> GetRunAsync(string kind, string runId, CancellationToken ct = default)
    {
        var k = MetaKey(kind, runId);
        var entries = await _db.HashGetAllAsync(k);
        if (entries == null || entries.Length == 0) return null;

        var map = entries.ToDictionary(x => x.Name.ToString(), x => x.Value.ToString(), StringComparer.OrdinalIgnoreCase);
        var meta = new RunMeta
        {
            RunId = Norm(runId),
            Kind = Norm(kind),
            TaskPermitId = map.TryGetValue("taskPermitId", out var permitId) && !string.IsNullOrWhiteSpace(permitId) ? permitId : null,
            Status = map.TryGetValue("status", out var st) ? st : RunStatuses.Queued,
            GroupId = map.TryGetValue("groupId", out var gid) ? gid : null,
            SessionId = map.TryGetValue("sessionId", out var sid) ? sid : null,
            CreatedByUserId = map.TryGetValue("createdByUserId", out var uid) ? uid : null,
            UserMessageId = map.TryGetValue("userMessageId", out var um) ? um : null,
            AssistantMessageId = map.TryGetValue("assistantMessageId", out var am) ? am : null,
            ErrorCode = map.TryGetValue("errorCode", out var ec) ? ec : null,
            ErrorMessage = map.TryGetValue("errorMessage", out var em) ? em : null,
            InputJson = map.TryGetValue("inputJson", out var ij) ? ij : null,
        };

        if (map.TryGetValue("lastSeq", out var ls) && long.TryParse(ls, out var lsv) && lsv > 0) meta.LastSeq = lsv;
        if (map.TryGetValue("cancelRequested", out var cr) && bool.TryParse(cr, out var crv)) meta.CancelRequested = crv;
        if (map.TryGetValue("createdAt", out var ca) && DateTime.TryParse(ca, out var cav)) meta.CreatedAt = DateTime.SpecifyKind(cav, DateTimeKind.Utc);
        if (map.TryGetValue("startedAt", out var sa) && DateTime.TryParse(sa, out var sav)) meta.StartedAt = DateTime.SpecifyKind(sav, DateTimeKind.Utc);
        if (map.TryGetValue("endedAt", out var ea) && DateTime.TryParse(ea, out var eav)) meta.EndedAt = DateTime.SpecifyKind(eav, DateTimeKind.Utc);

        return meta;
    }

    public async Task SetRunAsync(string kind, RunMeta meta, TimeSpan? ttl = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(meta);
        var runId = Norm(meta.RunId);
        if (string.IsNullOrWhiteSpace(runId)) throw new ArgumentException("runId 不能为空", nameof(meta));
        var k = MetaKey(kind, runId);
        var entries = new List<HashEntry>
        {
            new("status", meta.Status ?? RunStatuses.Queued),
            new("taskPermitId", meta.TaskPermitId ?? string.Empty),
            new("lastSeq", meta.LastSeq),
            new("createdAt", meta.CreatedAt.ToString("O")),
        };
        // 竞技场从排队切至运行时，旧快照不能覆盖刚刚在另一请求中写入的取消标志。
        // 缺省值按 false 读取；每一轮均有独立 runId。
        if (kind != RunKinds.Arena || meta.CancelRequested)
            entries.Add(new("cancelRequested", meta.CancelRequested ? "true" : "false"));
        if (!string.IsNullOrWhiteSpace(meta.GroupId)) entries.Add(new("groupId", meta.GroupId));
        if (!string.IsNullOrWhiteSpace(meta.SessionId)) entries.Add(new("sessionId", meta.SessionId));
        if (!string.IsNullOrWhiteSpace(meta.CreatedByUserId)) entries.Add(new("createdByUserId", meta.CreatedByUserId));
        if (!string.IsNullOrWhiteSpace(meta.UserMessageId)) entries.Add(new("userMessageId", meta.UserMessageId));
        if (!string.IsNullOrWhiteSpace(meta.AssistantMessageId)) entries.Add(new("assistantMessageId", meta.AssistantMessageId));
        if (meta.StartedAt.HasValue) entries.Add(new("startedAt", meta.StartedAt.Value.ToString("O")));
        if (meta.EndedAt.HasValue) entries.Add(new("endedAt", meta.EndedAt.Value.ToString("O")));
        if (!string.IsNullOrWhiteSpace(meta.ErrorCode)) entries.Add(new("errorCode", meta.ErrorCode));
        if (!string.IsNullOrWhiteSpace(meta.ErrorMessage)) entries.Add(new("errorMessage", meta.ErrorMessage));
        if (!string.IsNullOrWhiteSpace(meta.InputJson)) entries.Add(new("inputJson", meta.InputJson));

        await _db.HashSetAsync(k, entries.ToArray());
        var t = TtlOrDefault(ttl, _defaultTtl);
        await _db.KeyExpireAsync(k, t);
    }

    public async Task<bool> TryMarkCancelRequestedAsync(string kind, string runId, CancellationToken ct = default)
    {
        var k = MetaKey(kind, runId);
        var meta = await GetRunAsync(kind, runId, CancellationToken.None);
        if (meta?.TaskPermitId is { Length: > 0 } permitId)
        {
            if (_taskExecutions is null) throw new InvalidOperationException("任务存储未接入平台授权撤销。");
            await _taskExecutions.RevokeAsync(permitId, runId, CancellationToken.None);
        }
        // 先持久撤销，再发布取消状态；被动断线不会走这里。
        await _db.HashSetAsync(k, new[] { new HashEntry("cancelRequested", "true") });
        return true;
    }

    public async Task<bool> IsCancelRequestedAsync(string kind, string runId, CancellationToken ct = default)
    {
        var k = MetaKey(kind, runId);
        var v = await _db.HashGetAsync(k, "cancelRequested");
        return !v.IsNullOrEmpty && string.Equals(v.ToString(), "true", StringComparison.OrdinalIgnoreCase);
    }

    public async Task<long> AppendEventAsync(string kind, string runId, string eventName, object payload, TimeSpan? ttl = null, CancellationToken ct = default)
    {
        var rid = Norm(runId);
        if (string.IsNullOrWhiteSpace(rid)) throw new ArgumentException("runId 不能为空", nameof(runId));

        var seqKey = SeqKey(kind, rid);
        var evKey = EventsKey(kind, rid);
        var metaKey = MetaKey(kind, rid);

        var record = new
        {
            RunId = rid,
            EventName = (eventName ?? string.Empty).Trim(),
            PayloadJson = JsonSerializer.Serialize(payload ?? new { }, JsonOptions),
            CreatedAt = DateTime.UtcNow
        };
        var memberPrefix = JsonSerializer.Serialize(record, JsonOptions)[..^1] + ",\"seq\":";
        var t = TtlOrDefault(ttl, _defaultTtl);
        var ttlMilliseconds = Math.Max(1L, (long)Math.Ceiling(t.TotalMilliseconds));
        // NoScriptCache 保证冷连接也只发一次 EVAL，不先 EVALSHA 再因 NOSCRIPT 重发。
        // 错误仍交由调用方原有投影退化处理；不重试，避免未知结果时重复追加。
        return (long)await _db.ScriptEvaluateAsync(
            AppendEventScript,
            new RedisKey[] { seqKey, evKey, metaKey },
            new RedisValue[] { memberPrefix, ttlMilliseconds },
            CommandFlags.NoScriptCache);
    }

    public async Task<IReadOnlyList<RunEventRecord>> GetEventsAsync(string kind, string runId, long afterSeq, int limit, CancellationToken ct = default)
    {
        var take = Math.Clamp(limit, 1, 500);
        var evKey = EventsKey(kind, runId);
        var min = afterSeq <= 0 ? 1 : afterSeq + 1;

        var values = await _db.SortedSetRangeByScoreAsync(evKey, start: min, stop: double.PositiveInfinity, exclude: Exclude.None, order: Order.Ascending, skip: 0, take: take);
        if (values == null || values.Length == 0) return Array.Empty<RunEventRecord>();

        var list = new List<RunEventRecord>(values.Length);
        foreach (var v in values)
        {
            if (v.IsNullOrEmpty) continue;
            try
            {
                var rec = JsonSerializer.Deserialize<RunEventRecord>(v!, JsonOptions);
                if (rec != null) list.Add(rec);
            }
            catch
            {
                // ignore bad record
            }
        }
        return list;
    }

    public async Task<RunSnapshot?> GetSnapshotAsync(string kind, string runId, CancellationToken ct = default)
    {
        var k = SnapshotKey(kind, runId);
        var seqRaw = await _db.HashGetAsync(k, "seq");
        var json = await _db.HashGetAsync(k, "json");
        if (seqRaw.IsNullOrEmpty || json.IsNullOrEmpty) return null;
        if (!long.TryParse(seqRaw.ToString(), out var seq) || seq <= 0) return null;
        return new RunSnapshot
        {
            Seq = seq,
            SnapshotJson = json.ToString(),
            UpdatedAt = DateTime.UtcNow
        };
    }

    public async Task SetSnapshotAsync(string kind, string runId, RunSnapshot snapshot, TimeSpan? ttl = null, CancellationToken ct = default)
    {
        var k = SnapshotKey(kind, runId);
        var t = TtlOrDefault(ttl, _defaultTtl);
        await _db.HashSetAsync(k, new[]
        {
            new HashEntry("seq", snapshot.Seq),
            new HashEntry("json", snapshot.SnapshotJson ?? "{}"),
            new HashEntry("updatedAt", snapshot.UpdatedAt.ToString("O")),
        });
        await _db.KeyExpireAsync(k, t);
    }

    public void Dispose()
    {
        _redis.Dispose();
    }
}
