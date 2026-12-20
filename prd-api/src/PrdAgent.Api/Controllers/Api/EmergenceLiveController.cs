using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>会场只以公开投稿为输入。接手人得到独立的私有树，原会场保留生成当时的方向。</summary>
[ApiController]
[Route("api/emergence/live")]
[Authorize]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
[AdminController("emergence-agent", AdminPermissionCatalog.EmergenceAgentUse)]
public sealed class EmergenceLiveController(MongoDbContext db, IConfiguration config,
    ILogger<EmergenceLiveController> logger) : ControllerBase
{
    private string Me => this.GetRequiredUserId();
    private string Project => config["EmergenceBuilder:ProjectId"] ?? "";
    private string Site => (config["EmergenceBuilder:CdsUrl"] ?? "").TrimEnd('/');
    private string Key => config["EmergenceBuilder:WorkerKey"] ?? "";
    private bool Configured => Project.Length > 0 && Site.Length > 0 && Key.Length >= 32;
    private bool Worker => Configured && CryptographicOperations.FixedTimeEquals(
        Encoding.UTF8.GetBytes(Key), Encoding.UTF8.GetBytes(Request.Headers["X-Emergence-Worker"].ToString()));
    private IMongoCollection<EmergenceLiveRoom> Rooms => db.Database.GetCollection<EmergenceLiveRoom>("emergence_live_rooms");
    private static FilterDefinitionBuilder<EmergenceLiveRoom> F => Builders<EmergenceLiveRoom>.Filter;
    private FilterDefinition<EmergenceLiveRoom> Scope => F.Eq(r => r.ProjectId, Project) & F.Eq(r => r.CdsUrl, Site);
    private FilterDefinition<EmergenceLiveRoom> Owned => Scope & F.Eq(r => r.OwnerId, Me);
    private IActionResult Done(object value) => Ok(ApiResponse<object>.Ok(value));
    private IActionResult Bad(string error) => BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, error));
    private IActionResult Missing() => NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "无法打开这个会场，请核对邀请或从原方向重新进入。"));
    private IActionResult Busy() => Conflict(ApiResponse<object>.Fail("LIVE_BUSY", "会场正在更新，请保留原文，稍后重试。"));
    private IActionResult Received(bool accepted) => Done(new { accepted });

    private async Task<bool> Member()
    {
        return Configured && await Human();
    }

    private async Task<bool> Human()
    {
        if (User.HasClaim("authType", "agent-apikey")) return false;
        var user = Me;
        return await db.Users.Find(x => x.UserId == user && x.Status == UserStatus.Active && x.UserType == UserType.Human).AnyAsync();
    }

    // 演示访客进入受保护的涌现路径后，仍要经过 MAP 登录、涌现权限和真人账号校验。
    [HttpGet("preview/{id}")]
    public async Task<IActionResult> ResumePreview(string id, CancellationToken ct, long? since = null,
        int? page = null, string? topic = null, string? ideaId = null, int? number = null)
    {
        if (LivePreviewAccess.Scope == null || !LivePreviewAccess.ValidId(id) || !await Human() ||
            LivePreviewAccess.Visitor(HttpContext, id, true) is not { } guest) return Missing();
        var room = await HttpContext.RequestServices.GetRequiredService<LiveAudienceStore>().ReadAsync(id, ct);
        return room == null ? Missing() : Done(LiveAudienceStore.Project(room, Me, false, guest, since, page, topic, ideaId, number));
    }

    [HttpPost("preview/{id}/take")]
    public async Task<IActionResult> TakePreview(string id, [FromBody] Reaction input, CancellationToken ct)
    {
        if (!Guid.TryParse(input.ClientId, out var key) || input.Action != "take" ||
            LivePreviewAccess.Visitor(HttpContext, id) is not { } guest || !await Human()) return Missing();
        var audience = HttpContext.RequestServices.GetRequiredService<LiveAudienceStore>();
        var snapshot = await audience.ReadAsync(id, ct);
        if (snapshot == null) return Missing();
        if (snapshot.Audience)
        {
            var request = new AudienceAction(guest, key.ToString("N"), "take", input.Text?.Trim() ?? "",
                IdeaId: input.IdeaId, Member: Me);
            var result = await audience.SubmitAsync(snapshot, request, async () =>
                (await HttpContext.RequestServices.GetRequiredService<TaskAdmissionService>()
                    .AdmitAuthenticatedPaidBranchAsync(HttpContext, ct)).PermitId, ct);
            return result.Error != null ? Bad(result.Error) : result.View == null ? Missing() : Done(result.View);
        }
        string? permit = null;
        var (view, error) = await LivePreviewAccess.UpdateAsync(db, id, guest, Me, room =>
        {
            if (room.Ideas.Any(i => i.Id == input.IdeaId && i.Actor == guest))
                return "请选择另一位参与者的公开想法。";
            return room.React(Me, key.ToString("N"), input.IdeaId, "take", input.Text?.Trim() ?? "");
        }, ct, async room =>
        {
            permit ??= (await HttpContext.RequestServices.GetRequiredService<TaskAdmissionService>()
                .AdmitAuthenticatedPaidBranchAsync(HttpContext, ct)).PermitId;
            room.Ideas.Single(i => i.Id == input.IdeaId).Takes[^1].TaskPermitId = permit;
        });
        return error != null ? Bad(error) : view == null ? Missing() : Done(view);
    }

    private async Task<bool> Attached(EmergenceLiveRoom room) =>
        await db.EmergenceTrees.Find(x => x.Id == room.TreeId && x.OwnerId == room.OwnerId).AnyAsync() &&
        await db.EmergenceNodes.Find(x => x.Id == room.NodeId && x.TreeId == room.TreeId).AnyAsync();

    private async Task<bool> Store(EmergenceLiveRoom room, long version) =>
        (await Rooms.ReplaceOneAsync(Scope & F.Eq(r => r.Id, room.Id) & F.Eq(r => r.Version, version), room)).MatchedCount == 1;

    [HttpGet("mine")]
    public async Task<IActionResult> Mine([FromQuery] string treeId)
    {
        var user = Me;
        if (!await Member() || !await db.EmergenceTrees.Find(x => x.Id == treeId && x.OwnerId == user).AnyAsync())
            return Done(new { items = Array.Empty<object>() });
        var items = await Rooms.Find(Owned & F.Eq(x => x.TreeId, treeId)).SortByDescending(x => x.UpdatedAt)
            .Project(x => new { x.Id, x.TreeId, x.NodeId, x.Closed, count = x.PublicCount }).ToListAsync();
        return Done(new { items });
    }

    public sealed record Start(string TreeId, string NodeId);

    [HttpPost("rooms")]
    public async Task<IActionResult> Open([FromBody] Start input)
    {
        if (!await Member()) return Bad("当前工作区无法开场，请检查登录和开发工作区配置。");
        var user = Me;
        var project = Project;
        var site = Site;
        var tree = await db.EmergenceTrees.Find(x => x.Id == input.TreeId && x.OwnerId == user).FirstOrDefaultAsync();
        var node = await db.EmergenceNodes.Find(x => x.Id == input.NodeId && x.TreeId == input.TreeId &&
            x.NodeType != EmergenceNodeType.Seed).FirstOrDefaultAsync();
        if (tree == null || node == null) return Missing();
        var build = await db.Database.GetCollection<EmergenceBuild>("emergence_builds").Find(x =>
            x.TreeId == input.TreeId && x.NodeId == input.NodeId && x.OwnerId == user && x.State == "idle" &&
            x.ProjectId == project && x.CdsUrl == site).FirstOrDefaultAsync();
        if (build == null || TeachingSource.Capture(build.Delivery, node.Title) is not { } source)
            return Bad("这条方向尚未交付成品，请先完成开发并核对预览。");
        var seed = await db.EmergenceNodes.Find(x => x.TreeId == input.TreeId && x.NodeType == EmergenceNodeType.Seed)
            .Project(x => x.Title).FirstOrDefaultAsync();
        var teaching = await db.Database.GetCollection<EmergenceTeaching>("emergence_teaching").Find(x =>
            x.BuildId == build.Id && x.OwnerId == user && x.ProjectId == project && x.CdsUrl == site && x.RevokedAt == null &&
            x.Artifacts.Any(a => a.Kind == "tutorial")).AnyAsync();
        var idx = Builders<EmergenceLiveRoom>.IndexKeys;
        await Rooms.Indexes.CreateManyAsync([
            new(idx.Ascending(x => x.BuildId), new CreateIndexOptions<EmergenceLiveRoom> {
                Unique = true, PartialFilterExpression = F.Eq(r => r.Closed, false) }),
            new(idx.Ascending(x => x.OwnerId).Ascending(x => x.TreeId)),
            new(idx.Ascending(x => x.OwnerId).Ascending(x => x.HasWork).Descending(x => x.TakeFirst).Ascending(x => x.UpdatedAt))
        ]);
        var room = new EmergenceLiveRoom
        {
            OwnerId = user, ProjectId = project, CdsUrl = site, TreeId = tree.Id, NodeId = node.Id, BuildId = build.Id,
            Seed = string.IsNullOrWhiteSpace(seed) ? tree.Title : seed, SourceTitle = source.Title, HasTeaching = teaching
        };
        try { await Rooms.InsertOneAsync(room); }
        catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey)
        {
            room = await Rooms.Find(Owned & F.Eq(r => r.BuildId, build.Id) & F.Eq(r => r.Closed, false)).FirstOrDefaultAsync();
            if (room == null) return Busy();
        }
        return Done(room.View(user, true));
    }

    [HttpGet("rooms/{id}")]
    public async Task<IActionResult> Room(string id, [FromQuery] bool stage = false)
    {
        if (!await Member()) return Missing();
        var room = await Rooms.Find((stage ? Owned : Scope) & F.Eq(r => r.Id, id)).FirstOrDefaultAsync();
        if (room == null || !await Attached(room)) return Missing();
        return Done(room.View(Me, stage));
    }

    public sealed record Submission(string ClientId, string Text, string Role, bool IsPublic);
    public sealed record Reaction(string ClientId, string IdeaId, string Action, string? Text);

    [HttpPost("rooms/{id}/arrive")]
    public Task<IActionResult> Arrive(string id) => Change(id, false, room =>
    {
        room.Arrive(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        return null;
    });

    [HttpPost("rooms/{id}/ideas")]
    public Task<IActionResult> Submit(string id, [FromBody] Submission input) =>
        Guid.TryParse(input.ClientId, out var key)
            ? Change(id, false, r => r.Post(Me, key.ToString("N"), input.Text.Trim(), input.Role, input.IsPublic))
            : Task.FromResult(Bad("这次投稿未发送，请重试。"));

    [HttpPost("rooms/{id}/react")]
    public Task<IActionResult> React(string id, [FromBody] Reaction input) =>
        Guid.TryParse(input.ClientId, out var key)
            ? Change(id, false, r => r.React(Me, key.ToString("N"), input.IdeaId, input.Action, input.Text?.Trim() ?? ""))
            : Task.FromResult(Bad("这次操作未发送，请重试。"));

    [HttpPost("rooms/{id}/close")]
    public Task<IActionResult> Close(string id) => Change(id, true, r =>
    {
        if (!r.Closed) { r.Closed = true; r.Changed(); }
        return null;
    });

    // 房间版本保护投稿、接手和关场的顺序。争用时重读并重放同一幂等键，不丢其他人的更新。
    private async Task<IActionResult> Change(string id, bool hostOnly, Func<EmergenceLiveRoom, string?> apply)
    {
        if (!await Member()) return Missing();
        var filter = (hostOnly ? Owned : Scope) & F.Eq(r => r.Id, id);
        for (var attempt = 0; attempt < 40; attempt++)
        {
            var room = await Rooms.Find(filter).FirstOrDefaultAsync();
            if (room == null || (attempt == 0 && !await Attached(room))) return Missing();
            var version = room.Version;
            if (apply(room) is { } error) return Bad(error);
            if (!hostOnly && room.ToBson().Length > 12_000_000) return Bad("本场已满，请联系主持人另开一场。");
            if (version == room.Version || await Store(room, version)) return Done(room.View(Me, hostOnly));
            await Task.Delay(Random.Shared.Next(1, Math.Min(120, 5 * (attempt + 1))));
        }
        return Busy();
    }

    [HttpPost("claim")]
    public async Task<IActionResult> Claim()
    {
        if (!Worker || !await Member()) return Forbid();
        var rooms = await Rooms.Find(Owned & F.Eq(r => r.HasWork, true))
            .SortByDescending(r => r.TakeFirst).ThenBy(r => r.UpdatedAt).ToListAsync();
        foreach (var room in rooms)
        {
            var now = DateTime.UtcNow;
            var version = room.Version;
            if (room.Execution is { } active && active.Heartbeat >= now - EmergenceLiveRoom.Lease) continue;
            if (!await Attached(room))
            {
                room.HasWork = false;
                room.Version++;
                await Store(room, version);
                continue;
            }
            if (room.Execution?.Saving == true)
            {
                await PublishTree(room);
                continue;
            }
            if (room.Execution != null)
            {
                logger.LogWarning("Live task expired in room {RoomId}, request {RequestId}", room.Id, room.Execution.RequestId);
                room.Interrupt();
            }
            var job = room.Claim(now);
            if (room.Version == version || !await Store(room, version)) continue;
            if (job != null) return Done(new { job });
        }
        return Done(new { job = (object?)null });
    }

    public sealed record Report(string Id, string RequestId, string? Phase, List<LiveGroup>? Groups,
        List<TeachingDirection>? Directions, string? Error);

    [HttpPost("progress")]
    public async Task<IActionResult> Progress([FromBody] Report input)
    {
        if (!Worker || !await Member()) return Forbid();
        var filter = Owned & F.Eq(r => r.Id, input.Id);
        for (var attempt = 0; attempt < 40; attempt++)
        {
            var room = await Rooms.Find(filter).FirstOrDefaultAsync();
            var now = DateTime.UtcNow;
            if (room?.Execution is not { } run || run.RequestId != input.RequestId || run.Saving ||
                run.Heartbeat < now - EmergenceLiveRoom.Lease || !await Attached(room)) return Received(false);
            var version = room.Version;
            if (!string.IsNullOrWhiteSpace(input.Error))
            {
                logger.LogWarning("Live task failed in room {RoomId}, request {RequestId}, step {Step}", room.Id, run.RequestId, run.Step);
                room.Interrupt();
            }
            else if (input.Groups != null)
            {
                if (input.Directions != null || !room.FinishGroups(input.Groups)) return Bad("分组与本批公开投稿不一致，请重新整理。");
            }
            else if (input.Directions != null)
            {
                if (!room.PrepareTree(input.Directions)) return Bad("未取得三个完整方向，请重新生成。");
            }
            else
            {
                if (string.IsNullOrWhiteSpace(input.Phase) || input.Phase.Length > 160) return Bad("进度说明不完整，请重试。");
                var changed = run.Phase != input.Phase;
                run.Phase = input.Phase;
                run.Heartbeat = now;
                room.Changed(changed);
            }
            if (!await Store(room, version)) continue;
            if (room.Execution?.Saving == true) return Received(await PublishTree(room));
            return Received(true);
        }
        return Busy();
    }

    // 写入顺序是方向、私有树、会场回执。保存前已固定所有编号，断线重做不会复制一棵树或覆盖后续编辑。
    private Task<bool> PublishTree(EmergenceLiveRoom room) => SaveBranch(db, Rooms, Owned, room, logger);

    internal static Task<bool> PublishPreviewTree(MongoDbContext db, EmergenceLiveRoom room, ILogger logger)
    {
        var scope = LivePreviewAccess.Scope;
        return scope == null || room.ProjectId != scope ? Task.FromResult(false) :
            SaveBranch(db, LivePreviewAccess.Rooms(db), LivePreviewAccess.Active(scope), room, logger);
    }

    private static async Task<bool> SaveBranch(MongoDbContext db, IMongoCollection<EmergenceLiveRoom> rooms,
        FilterDefinition<EmergenceLiveRoom> filter, EmergenceLiveRoom room, ILogger logger)
    {
        var request = room.Execution!;
        var take = room.CurrentTake()!;
        var idea = room.Ideas.Single(i => i.Id == request.Inputs.Single());
        try
        {
            if (!await db.EmergenceTrees.Find(t => t.Id == take.TreeId && t.OwnerId == take.Actor).AnyAsync())
            {
                var (tree, nodes) = Branch(room, idea, take);
                foreach (var node in nodes)
                {
                    var fields = node.ToBsonDocument();
                    fields.Remove("_id");
                    await db.EmergenceNodes.UpdateOneAsync(x => x.Id == node.Id && x.TreeId == tree.Id,
                        new BsonDocument("$setOnInsert", fields), new UpdateOptions { IsUpsert = true });
                }
                try { await db.EmergenceTrees.InsertOneAsync(tree); }
                catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey)
                {
                    if (!await db.EmergenceTrees.Find(t => t.Id == tree.Id && t.OwnerId == take.Actor).AnyAsync()) throw;
                }
            }
            for (var attempt = 0; attempt < 40; attempt++)
            {
                var latest = await rooms.Find(filter & F.Eq(r => r.Id, room.Id)).FirstOrDefaultAsync();
                if (latest?.Execution?.RequestId != request.RequestId || !latest.Execution.Saving) return false;
                var version = latest.Version;
                latest.TreeSaved();
                if ((await rooms.ReplaceOneAsync(filter & F.Eq(r => r.Id, room.Id) & F.Eq(r => r.Version, version), latest)).MatchedCount == 1)
                    return true;
            }
        }
        catch (Exception error)
        {
            logger.LogWarning("Saving live branch {RequestId} interrupted ({Category}), will retry", request.RequestId, error.GetType().Name);
        }
        return false;
    }

    internal static (EmergenceTree Tree, List<EmergenceNode> Nodes) Branch(EmergenceLiveRoom room, LiveIdea idea, LiveTake take)
    {
        var body = new List<string> { $"现场想法：{idea.Text}" };
        body.AddRange(take.Notes.Select(note => $"公开补充：{note}"));
        if (!string.IsNullOrWhiteSpace(take.Words)) body.Add($"接手要求：{take.Words}");
        var tree = new EmergenceTree
        {
            Id = take.TreeId!, OwnerId = take.Actor, Title = EmergencePrompts.Clip(idea.Text.ReplaceLineEndings(" "), 60),
            SeedSourceType = EmergenceSeedSourceType.Workbench, SeedSourceId = $"live:{room.Id}:{idea.Id}",
            SeedContent = string.Join("\n\n", body), IsPublic = false, NodeCount = take.Directions.Count + 1, MaxDepth = 1
        };
        var material = new EmergenceMaterial { Id = EmergenceMaterialKind.SeedId, TreeId = tree.Id, OwnerId = tree.OwnerId,
            Kind = EmergenceMaterialKind.Seed, Title = tree.Title + "（原文）" };
        var source = new LoadedMaterial(material, EmergenceSources.Split(tree.SeedContent, material.Title), EmergenceMaterialState.Ok);
        var refs = Enumerable.Range(1, Math.Min(source.Paragraphs.Count, 3)).Select(n => EmergenceSources.ToRef(source, n)).ToList();
        var origin = new EmergenceNode
        {
            Id = take.NodeIds[0], TreeId = tree.Id, Title = tree.Title, Description = idea.Text, Drive = EmergenceDrive.Idea,
            NodeType = EmergenceNodeType.Seed, Status = EmergenceNodeStatus.Done, Refs = refs,
            GroundingType = EmergenceGroundingType.UserInput, GroundingContent = idea.Text, ValueScore = 5, DifficultyScore = 1
        };
        var nodes = new List<EmergenceNode> { origin };
        for (var i = 0; i < take.Directions.Count; i++)
        {
            var direction = take.Directions[i];
            nodes.Add(new EmergenceNode
            {
                Id = take.NodeIds[i + 1], TreeId = tree.Id, ParentId = origin.Id, ParentIds = [origin.Id],
                Title = direction.Title, Description = direction.Detail, Task = direction.Detail, Face = i,
                Refs = refs, GroundingType = EmergenceGroundingType.UserInput, GroundingContent = idea.Text,
                ValueScore = 3, DifficultyScore = 3, CreatedAt = origin.CreatedAt.AddMilliseconds(i + 1)
            });
        }
        return (tree, nodes);
    }
}
