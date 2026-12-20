using System.Security.Cryptography;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using static PrdAgent.Api.Services.Emergence.LivePreviewAccess;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>只给显式创建的全员预览场合并写入。普通预演和工作台会场仍走各自的原始路径。</summary>
public sealed class LiveAudienceStore(MongoDbContext db, IMemoryCache memory, ILogger<LiveAudienceStore> log)
{
    private static readonly FilterDefinitionBuilder<EmergenceLiveRoom> F = Builders<EmergenceLiveRoom>.Filter;
    private static string Key(string scope, string id) => $"live:audience:{scope}:{id}";
    private readonly SemaphoreSlim _lookup = new(1, 1);

    // 预览分支最多三个槽位。仅对已核实的有效邀请分摊同出口流量，分桶数量固定，不接受客户端指定桶号。
    internal bool Known(string id) => Scope is { } scope &&
        memory.TryGetValue<RoomQueue>(Key(scope, id), out var room) && room?.Valid == true;

    internal static string RateBucket(string ip, string id, string? guest)
    {
        var slot = guest == null ? RandomNumberGenerator.GetInt32(128) :
            (int)(uint.Parse(guest.AsSpan(guest.Length - 8), System.Globalization.NumberStyles.HexNumber) % 128);
        return $"{ip}:audience:{id}:{slot}";
    }

    internal void Remember(EmergenceLiveRoom room)
    {
        if (room.Audience && room.ExpiresAt is { } expires && expires > DateTime.UtcNow)
            memory.Set(Key(room.ProjectId, room.Id), new RoomQueue(db, log, room), new DateTimeOffset(expires, TimeSpan.Zero));
    }

    internal async Task<EmergenceLiveRoom?> ReadAsync(string id, CancellationToken ct)
    {
        if (Scope is not { } scope || !ValidId(id)) return null;
        var key = Key(scope, id);
        if (!memory.TryGetValue<RoomQueue>(key, out var queue))
        {
            await _lookup.WaitAsync(ct);
            try
            {
                if (!memory.TryGetValue(key, out queue))
                {
                    var found = await Rooms(db).Find(Active(scope) & F.Eq(r => r.Id, id)).FirstOrDefaultAsync(ct);
                    if (found != null) Remember(found);
                    return found;
                }
            }
            finally { _lookup.Release(); }
        }
        return await queue!.ReadAsync(ct);
    }

    internal static object Project(EmergenceLiveRoom room, string actor, bool stage, string? visitor,
        long? since, int? page, string? topic, string? ideaId, int? number)
    {
        if (room.Audience && since == room.Revision && page == null && topic == null && ideaId == null && number == null)
            return new { unchanged = true, room.Revision, room.FlightAt, serverTime = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
        if (room.Audience && !stage && number is > 0 && number <= room.PublicCount)
            ideaId = room.Ideas.Where(i => i.IsPublic).ElementAtOrDefault(number.Value - 1)?.Id;
        return room.View(actor, stage, visitor, page, topic, ideaId);
    }

    internal async Task<(LiveView? View, string? Error)> SubmitAsync(EmergenceLiveRoom snapshot,
        AudienceAction request, Func<Task<string>>? authorize, CancellationToken ct)
    {
        if (!snapshot.Audience || snapshot.ProjectId != Scope ||
            !memory.TryGetValue<RoomQueue>(Key(snapshot.ProjectId, snapshot.Id), out var room) || room?.Valid != true)
            return (null, null);
        if (snapshot.Seen(request.Actor, request.Key)) return (request.Receipt(snapshot), null);
        if (request.Check(snapshot) is { } error) return (null, error);
        // 在请求自己的作用域里申请许可。批量落库或版本冲突重放都不重复申领。
        var permit = authorize == null ? null : await authorize();
        var ticket = new Ticket(request, permit);
        if (!room.Enqueue(ticket)) return (null, "大家正在同时发言。请稍后重试这一次提交。");
        var result = await ticket.Completion.Task.WaitAsync(ct);
        return (result.Error == null && result.Room != null ? request.Receipt(result.Room) : null, result.Error);
    }

    private sealed record Ticket(AudienceAction Request, string? Permit)
    {
        internal TaskCompletionSource<(EmergenceLiveRoom? Room, string? Error)> Completion { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    // 同一房间只有一个本地写队列。Mongo 版本条件处理多实例以及归类、接手同时写入。
    // 只读快照绝不原地修改。回执等持久化成功后发出，请求断开也能按原编号取回。
    private sealed class RoomQueue(MongoDbContext db, ILogger logger, EmergenceLiveRoom initial)
    {
        private readonly Queue<Ticket> _waiting = new();
        private readonly SemaphoreSlim _refresh = new(1, 1);
        private volatile EmergenceLiveRoom? _current = initial;
        private readonly string _scope = initial.ProjectId;
        private long _readAt = Environment.TickCount64;
        private bool _writing;
        private readonly FilterDefinition<EmergenceLiveRoom> _key =
            F.Eq(r => r.Id, initial.Id) & F.Eq(r => r.Audience, true);
        public bool Valid => _current is { Closed: false } room && room.ExpiresAt > DateTime.UtcNow &&
            room.ProjectId == Scope;
        private bool Fresh => Environment.TickCount64 - Interlocked.Read(ref _readAt) < 220;

        public async Task<EmergenceLiveRoom?> ReadAsync(CancellationToken ct)
        {
            if (!Valid) return null;
            if (Fresh) return _current;
            await _refresh.WaitAsync(ct);
            try
            {
                if (!Fresh)
                {
                    var r = await Rooms(db).Find(Active(_scope) & _key).FirstOrDefaultAsync(ct);
                    Publish(r);
                }
                return Valid ? _current : null;
            }
            finally { _refresh.Release(); }
        }

        private void Publish(EmergenceLiveRoom? r)
        {
            lock (_waiting)
            {
                if (r == null || _current is { } old && r.Version >= old.Version) _current = r;
                Interlocked.Exchange(ref _readAt, Environment.TickCount64);
            }
        }

        public bool Enqueue(Ticket ticket)
        {
            lock (_waiting)
            {
                if (_waiting.Count >= 2048) return false;
                _waiting.Enqueue(ticket);
                if (_writing) return true;
                _writing = true;
            }
            using (ExecutionContext.SuppressFlow()) _ = Task.Run(DrainAsync);
            return true;
        }

        private async Task DrainAsync()
        {
            while (true)
            {
                // 在同一帧收集到达的操作，减少热点文档上的竞争。
                await Task.Delay(12);
                List<Ticket> batch = [];
                lock (_waiting)
                {
                    if (_waiting.Count == 0) { _writing = false; return; }
                    while (batch.Count < 256 && _waiting.TryDequeue(out var item)) batch.Add(item);
                }
                try
                {
                    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
                    await CommitAsync(batch, timeout.Token);
                }
                catch (Exception e)
                {
                    logger.LogWarning("Audience batch of {Count} could not confirm storage ({Category})", batch.Count, e.GetType().Name);
                    foreach (var item in batch)
                        item.Completion.TrySetResult((null, "暂时无法确认提交，请用原来的内容重试。"));
                }
            }
        }

        private async Task CommitAsync(List<Ticket> batch, CancellationToken ct)
        {
            var collection = Rooms(db);
            for (int attempt = 0; attempt < 48 && Scope == _scope; attempt++)
            {
                var r = await collection.Find(Active(_scope) & _key).FirstOrDefaultAsync(ct);
                if (r == null)
                {
                    Publish(null);
                    foreach (var item in batch) item.Completion.TrySetResult((null, null));
                    return;
                }
                long version = r.Version;
                var errors = new string?[batch.Count];
                for (var i = 0; i < batch.Count; i++)
                    errors[i] = batch[i].Request.Apply(r, batch[i].Permit);
                if (r.Version != version && (await collection.ReplaceOneAsync(
                        Active(_scope) & _key & F.Eq(s => s.Version, version), r, cancellationToken: ct)).MatchedCount != 1)
                {
                    await Task.Delay(Random.Shared.Next(3, 15), ct);
                    continue;
                }
                Publish(r);
                for (var i = 0; i < batch.Count; i++) batch[i].Completion.TrySetResult((r, errors[i]));
                return;
            }
            throw new TimeoutException();
        }
    }
}

internal sealed record AudienceAction(string Guest, string Key, string Kind, string Text = "", string Role = "",
    bool IsPublic = false, string? IdeaId = null, string? Member = null)
{
    internal const int Seats = 600;
    internal const int Rounds = 3;
    internal const string Arrival = "arrival";
    internal string Actor => Member ?? Guest;

    internal string? Check(EmergenceLiveRoom room)
    {
        if (!room.Audience || room.Closed) return "本次彩排已结束，请重新扫码。";
        if (!room.Seen(Guest, Arrival) && room.Arrivals >= Seats) return "入场人数已满，请联系主持人。";
        if (Kind == Arrival) return null;
        if (Kind == "post")
        {
            if (Text.Length is < 1 or > 500 || Role is not ("build" or "teach"))
                return "请选择角色，写下 1 到 500 个字的想法。";
            if (room.Ideas.Count >= Seats * Rounds || room.Ideas.Count(i => i.Actor == Actor) >= Rounds)
                return "本轮已收下三次发言。你还可以给其他人补充或共鸣。";
            return null;
        }
        var idea = room.Ideas.Find(i => i.Id == IdeaId && i.IsPublic);
        if (idea == null) return "没有找到这条公开想法，请刷新后再选。";
        if (Kind is "echo" or "take" && (idea.Actor == Guest || idea.Actor == Actor))
            return "请选择另一位参与者的公开想法。";
        if (Kind == "take")
        {
            if (Member == null || Text.Length > 1000) return "请登录 MAP 后用一千字以内说明接手要求。";
            if (idea.Takes.Any(t => t.Actor == Member && t.State != "failed")) return null;
            if (room.Ideas.Sum(i => i.Takes.Count) >= Seats ||
                room.Ideas.Any(i => i.Takes.Any(t => t.Actor == Member && t.State != "failed")))
                return "本场每人可以接手一条。请回到个人涌现树继续。";
        }
        else if (Kind == "echo")
        {
            if (!idea.Echoes.Contains(Actor) && room.Ideas.Count(i => i.Echoes.Contains(Actor)) >= 4)
                return "本场已记录四次共鸣，你还可以补充想法。";
        }
        else if (Kind == "note")
        {
            if (Text.Length is 0 or > 500) return "请填写 1 到 500 个字的公开补充。";
            if (room.Ideas.Sum(i => i.Notes.Count(n => n.Actor == Actor)) >= 2)
                return "本场已记录两次补充，你还可以给其他想法点共鸣。";
        }
        else return "请选择共鸣、补充或登录后接手。";
        if (room.Submissions.Count - room.Arrivals - room.Ideas.Count >= Seats * 7)
            return "本次互动已满，你仍可查看原话和归类。";
        return null;
    }

    internal string? Apply(EmergenceLiveRoom room, string? permit)
    {
        if (room.Seen(Actor, Key)) return null;
        if (Check(room) is { } error) return error;
        if ((Kind == "post" && IsPublic || Kind == "take") && string.IsNullOrWhiteSpace(permit))
            return "暂时无法启动智能体，请稍后重试。";
        if (Kind == Arrival || !room.Seen(Guest, Arrival))
        {
            room.Submissions.Add(new(Guest, Arrival));
            room.Arrivals++;
            var before = room.Version;
            room.Arrive(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            if (room.Version == before) room.Changed();
            if (Kind == Arrival) return null;
        }
        var version = room.Version;
        var failure = Kind == "post"
            ? room.Post(Actor, Key, Text, Role, IsPublic)
            : room.React(Actor, Key, IdeaId!, Kind, Text);
        if (failure == null && room.Version != version)
        {
            if (Kind == "post") room.Ideas[^1].TaskPermitId = permit;
            if (Kind == "take") room.Ideas.Find(i => i.Id == IdeaId)!.Takes[^1].TaskPermitId = permit;
        }
        return failure;
    }

    internal LiveView Receipt(EmergenceLiveRoom room)
    {
        var view = room.View(Actor, false, Guest, ideaId: IdeaId);
        return Kind == Arrival && view.FlightAt < view.ServerTime
            ? view with { FlightAt = view.ServerTime + 150 } : view;
    }
}
