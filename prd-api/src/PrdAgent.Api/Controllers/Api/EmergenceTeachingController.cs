using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 讲师从自己的收件清单打开同一棵树的授权分支。授权不改变原树的访问权，也不公开开发者的草稿。
/// 只有讲师本人的工作区能领取任务。用户端只提交意图，不能把任意 HTML 写成智能体成果。
/// </summary>
[ApiController]
[Route("api/emergence/teaching")]
[Authorize]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
[AdminController("emergence-agent", AdminPermissionCatalog.EmergenceAgentUse)]
public sealed class EmergenceTeachingController(MongoDbContext db, IConfiguration config, IMemoryCache cache,
    IAdminPermissionService permissions, IHostedSiteService sites, IHostedSitePrivateSourceGate gate,
    ILogger<EmergenceTeachingController> logger) : ControllerBase
{
    private string Me => this.GetRequiredUserId();
    private string Project => config["EmergenceBuilder:ProjectId"] ?? "";
    private string Site => (config["EmergenceBuilder:CdsUrl"] ?? "").TrimEnd('/');
    private string Key => config["EmergenceBuilder:WorkerKey"] ?? "";
    private bool Configured => Project.Length > 0 && Site.Length > 0 && Key.Length >= 32;
    private string Pulse => $"emergence:teaching:{Me}:{Site}:{Project}";
    private bool IsWorker => Configured && CryptographicOperations.FixedTimeEquals(
        Encoding.UTF8.GetBytes(Key), Encoding.UTF8.GetBytes(Request.Headers["X-Emergence-Worker"].ToString()));
    private TeachingPublishing Publishing => new(db, sites, gate);
    private IMongoCollection<EmergenceTeaching> Lessons => db.Database.GetCollection<EmergenceTeaching>("emergence_teaching");
    private static FilterDefinitionBuilder<EmergenceTeaching> F => Builders<EmergenceTeaching>.Filter;
    private static UpdateDefinitionBuilder<EmergenceTeaching> U => Builders<EmergenceTeaching>.Update;
    private FilterDefinition<EmergenceTeaching> Scope => F.Eq(x => x.ProjectId, Project) & F.Eq(x => x.CdsUrl, Site)
        & F.Eq(x => x.RevokedAt, null);
    private FilterDefinition<EmergenceTeaching> Accessible => Scope & (F.Eq(x => x.OwnerId, Me) | F.Eq(x => x.TeacherId, Me));
    private FilterDefinition<EmergenceTeaching> MyQueue => Scope & F.Eq(x => x.TeacherId, Me);
    private IActionResult Done(object value) => Ok(ApiResponse<object>.Ok(value));
    private IActionResult Bad(string error) => BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, error));
    private IActionResult Missing() => NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "交接已失效或无法访问，请回到涌现查看最新交接。"));
    private IActionResult Changed() => Conflict(ApiResponse<object>.Fail("TEACHING_CHANGED", "进度刚刚有变化，请刷新查看最新结果。"));
    private IActionResult NoPermission() => StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED,
        "当前账号无法操作该教学分支，请核对交接账号和网页托管权限。"));

    private async Task<bool> CanTeach(string userId)
    {
        if (User.HasClaim("authType", "agent-apikey")) return false;
        if (!await db.Users.Find(u => u.UserId == userId && u.UserType == UserType.Human &&
            u.Status == UserStatus.Active).AnyAsync()) return false;
        var allowed = await permissions.GetEffectivePermissionsAsync(userId, userId == Me && User.HasClaim("isRoot", "1"));
        return allowed.Contains(AdminPermissionCatalog.Super) ||
            (allowed.Contains(AdminPermissionCatalog.Access) && allowed.Contains(AdminPermissionCatalog.EmergenceAgentUse) &&
             allowed.Contains(AdminPermissionCatalog.WebPagesRead) && allowed.Contains(AdminPermissionCatalog.WebPagesWrite));
    }

    private Task<bool> DirectionExists(EmergenceTeaching lesson) => db.EmergenceNodes.Find(x =>
        x.Id == lesson.NodeId && x.TreeId == lesson.TreeId && x.NodeType != EmergenceNodeType.Seed).AnyAsync();

    private async Task<bool> StillAttached(EmergenceTeaching lesson) =>
        await db.EmergenceTrees.Find(x => x.Id == lesson.TreeId && x.OwnerId == lesson.OwnerId).AnyAsync()
        && await DirectionExists(lesson);

    private async Task<EmergenceTeaching?> ReadAsync(string id)
    {
        if (!Configured) return null;
        var lesson = await Lessons.Find(Accessible & F.Eq(x => x.Id, id)).FirstOrDefaultAsync();
        if (lesson == null || (lesson.TeacherId == Me && !await CanTeach(Me)) || !await StillAttached(lesson)) return null;
        if (lesson.Share != null) lesson.Share = await Publishing.ReadShareAsync(lesson);
        return lesson;
    }

    private object View(EmergenceTeaching l, bool worker = false) => new
    {
        l.Id, l.TreeId, l.NodeId, l.NodeTitle, l.OwnerName, l.TeacherName, l.Note,
        role = l.RoleFor(Me), teacherId = worker ? l.TeacherId : null,
        state = l.State == "saving" ? "running" : l.State, l.Phase, l.Failure, l.RequestId, l.UpdatedAt,
        source = l.Source, l.Turns, l.Directions, l.Artifacts, l.Share
    };

    [HttpGet("mine")]
    public async Task<IActionResult> Mine([FromQuery] string? treeId = null)
    {
        if (!Configured) return Done(new { items = Array.Empty<object>(), online = false });
        var filter = Accessible;
        if (!string.IsNullOrWhiteSpace(treeId)) filter &= F.Eq(x => x.TreeId, treeId);
        await ExpireAsync(filter);
        var rows = await Lessons.Find(filter).SortByDescending(x => x.UpdatedAt)
            .Project<EmergenceTeaching>(Builders<EmergenceTeaching>.Projection.Exclude(x => x.Source.Html)
                .Exclude("Artifacts.Html").Exclude("Artifacts.SourceText")).ToListAsync();
        if (rows.Count > 0)
        {
            var treeIds = rows.Select(x => x.TreeId).Distinct().ToArray();
            var nodeIds = rows.Select(x => x.NodeId).Distinct().ToArray();
            var trees = (await db.EmergenceTrees.Find(x => treeIds.Contains(x.Id)).Project(x => new { x.Id, x.OwnerId })
                .ToListAsync()).ToDictionary(x => x.Id, x => x.OwnerId);
            var nodes = (await db.EmergenceNodes.Find(x => nodeIds.Contains(x.Id) && x.NodeType != EmergenceNodeType.Seed)
                .Project(x => new { x.Id, x.TreeId }).ToListAsync()).ToDictionary(x => x.Id, x => x.TreeId);
            rows.RemoveAll(x => trees.GetValueOrDefault(x.TreeId) != x.OwnerId || nodes.GetValueOrDefault(x.NodeId) != x.TreeId);
            if (rows.Any(x => x.TeacherId == Me) && !await CanTeach(Me)) rows.RemoveAll(x => x.TeacherId == Me);
            foreach (var row in rows.Where(x => x.Share != null)) row.Share = await Publishing.ReadShareAsync(row);
        }
        return Done(new { items = rows.Select(x => View(x)), online = cache.TryGetValue(Pulse, out _) });
    }

    [HttpGet("{id}")]
    public async Task<IActionResult> Detail(string id)
    {
        await ExpireAsync(Accessible & F.Eq(x => x.Id, id));
        return await ReadAsync(id) is { } lesson ? Done(View(lesson)) : Missing();
    }

    // 旧客户端可按登录名交接。新客户端只能选本人或一个目录账号，不能同时指定两者。
    public sealed record Transfer(string TreeId, string NodeId, string? Username, string? Note,
        string? TeacherId = null, bool Self = false, int? Version = null);

    [HttpPost("handoff")]
    public async Task<IActionResult> Handoff([FromBody] Transfer input)
    {
        if (!Configured) return Bad("开发工作区暂未接入，请联系管理员检查后再交接。");
        var owner = Me;
        var username = input.Username?.Trim() ?? "";
        var teacherId = input.TeacherId?.Trim() ?? "";
        var choices = (input.Self ? 1 : 0) + (teacherId.Length > 0 ? 1 : 0) + (username.Length > 0 ? 1 : 0);
        if (choices != 1 || username.Length > 128 || teacherId.Length > 128)
            return Bad("请选择交给自己，或从列表选择一位讲师。");
        if (input.Note?.Length > 1000) return Bad("交接说明最多 1000 字，请精简后再试。");
        if (input.Self) teacherId = owner;
        var project = Project;
        var site = Site;
        if (!await db.EmergenceTrees.Find(x => x.Id == input.TreeId && x.OwnerId == owner).AnyAsync()) return Missing();
        var node = await db.EmergenceNodes.Find(x => x.TreeId == input.TreeId && x.Id == input.NodeId &&
            x.NodeType != EmergenceNodeType.Seed).FirstOrDefaultAsync();
        if (node == null) return Missing();
        var build = await db.Database.GetCollection<EmergenceBuild>("emergence_builds").Find(x =>
            x.TreeId == input.TreeId && x.NodeId == input.NodeId && x.OwnerId == owner &&
            x.ProjectId == project && x.CdsUrl == site && x.State == "idle").FirstOrDefaultAsync();
        if (build == null || TeachingSource.Capture(build.Delivery, node.Title) is not { } source)
            return Bad("还没有可交接的成品，请先完成开发并核对预览。");
        if (input.Version.HasValue && source.Version != input.Version)
            return Bad("成品已更新，请先核对最新预览再交接。");
        var users = Builders<User>.Filter;
        var recipient = teacherId.Length > 0 ? users.Eq(u => u.UserId, teacherId) : users.Eq(u => u.Username, username);
        var teacher = await db.Users.Find(recipient & users.Eq(u => u.Status, UserStatus.Active) &
            users.Eq(u => u.UserType, UserType.Human)).Project(x => new { x.UserId, x.DisplayName, x.Username }).FirstOrDefaultAsync();
        if (teacher == null || !await CanTeach(teacher.UserId))
            return Bad("该账号暂时无法接收，请核对涌现和网页托管权限。");
        if (!input.Self && teacher.UserId == owner) return Bad("这是你的账号，请选择「交给自己」。");
        var sender = await db.Users.Find(x => x.UserId == owner && x.Status == UserStatus.Active &&
            x.UserType == UserType.Human).Project(x => new { x.DisplayName, x.Username }).FirstOrDefaultAsync();
        if (sender == null) return NoPermission();
        var lesson = new EmergenceTeaching
        {
            TreeId = node.TreeId, NodeId = node.Id, NodeTitle = node.Title, OwnerId = owner,
            OwnerName = string.IsNullOrWhiteSpace(sender.DisplayName) ? sender.Username : sender.DisplayName,
            TeacherId = teacher.UserId, TeacherName = string.IsNullOrWhiteSpace(teacher.DisplayName) ? teacher.Username : teacher.DisplayName,
            ProjectId = project, CdsUrl = site, BuildId = build.Id, Source = source, Note = input.Note?.Trim() ?? ""
        };
        var idx = Builders<EmergenceTeaching>.IndexKeys;
        await Lessons.Indexes.CreateManyAsync([
            new(idx.Ascending(x => x.BuildId).Ascending(x => x.TeacherId), new CreateIndexOptions<EmergenceTeaching>
                { Unique = true, PartialFilterExpression = F.Eq(x => x.RevokedAt, null) }),
            new(idx.Ascending(x => x.TeacherId).Ascending(x => x.State).Ascending(x => x.UpdatedAt)),
            new(idx.Ascending(x => x.OwnerId).Ascending(x => x.TreeId))
        ]);
        try { await Lessons.InsertOneAsync(lesson); }
        catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey)
        {
            var existing = await Lessons.Find(Accessible & F.Eq(x => x.BuildId, build.Id) & F.Eq(x => x.TeacherId, teacher.UserId))
                .FirstOrDefaultAsync();
            if (existing == null || existing.OwnerId != owner || existing.TreeId != input.TreeId ||
                existing.NodeId != input.NodeId || existing.Source.Version != source.Version ||
                existing.Source.Hash != source.Hash || existing.Source.DesignId != source.DesignId) return Changed();
            if (existing.Note != lesson.Note)
                return Bad("这位讲师已经接过该成果。若要更换说明，请先收回原交接再发起。");
            lesson = existing;
        }
        return Done(View(lesson));
    }

    public sealed record Command(string Step, string RequestId, string? Words, string? Choice, string? Password, string? PreviousId);

    [HttpPost("/api/quick-creation/teaching/{id}")]
    public Task<IActionResult> QuickVideo(string id, [FromBody] Command input) => input.Step == "video"
        ? Act(id, input) : Task.FromResult(Bad("请从教学分支选择要制作的视频。"));

    [HttpPost("{id}/act")]
    public async Task<IActionResult> Act(string id, [FromBody] Command input)
    {
        if (!Guid.TryParse(input.RequestId, out var clientId)) return Bad("本次操作未提交，请重新点击。");
        await ExpireAsync(Accessible & F.Eq(x => x.Id, id));
        if (await ReadAsync(id) is not { } lesson) return Missing();
        var step = input.Step;
        if (!lesson.IsOperator(Me, step) || User.HasClaim("authType", "agent-apikey")) return NoPermission();
        if (lesson.Turns.FirstOrDefault(t => t.ClientRequestId == clientId.ToString("N")) is { } replay)
            return replay.Step == step ? Done(View(lesson)) : Changed();
        var words = input.Words?.Trim() ?? "";
        var choice = input.Choice?.Trim() ?? "";
        if (lesson.Validate(step, words, choice, input.Password, input.PreviousId) is { } problem) return Bad(problem);
        if (step == "video" && !(config.GetValue<bool>("DesignRuntime:QuickCreation:Enabled") &&
            config.GetValue<bool>("DesignRuntime:QuickCreation:BrowserFilmEnabled")))
            return Bad("当前工作区未启用快速创作视频，请联系管理员启用后重试。");
        if (EmergenceTeaching.UsesWorker(step) && !cache.TryGetValue(Pulse, out _))
            return Bad("讲师智能体已断开，请连接讲师工作区后重试。");
        var before = Current(lesson);
        lesson.Begin(step, words, choice, clientId.ToString("N"));
        if (step is "video" or "tutorial")
        {
            try { await Publishing.CheckSourceAsync(lesson); }
            catch (Exception e)
            {
                LogFailure(lesson, e);
                return Bad(PublicationError(e, "暂时无法核对原练习页，请在网页托管中确认它仍然可用且版本未变。"));
            }
        }
        if (step == "cancel") lesson.Finish();
        if (!await ReplaceAsync(before, lesson)) return Changed();
        if (lesson.State == "saving")
        {
            try
            {
                if (step == "host")
                    lesson.Artifacts.Add(await Publishing.SaveAsync(lesson, "host", lesson.Source.Title, lesson.Source.Html));
                else if (step == "share") lesson.Share = await Publishing.ShareAsync(lesson, input.Password!.Trim());
                else if (step is "unshare" or "revoke" && lesson.Share?.Active == true)
                {
                    await Publishing.RevokeAsync(lesson);
                    lesson.Share.Active = false;
                    lesson.Share.Url = "";
                }
                if (step == "revoke") lesson.Revoke();
                else lesson.Finish();
            }
            catch (Exception e)
            {
                LogFailure(lesson, e);
                lesson.Finish(PublicationError(e, step switch
                {
                    "host" => "练习页没有保存成功，请核对网页托管后重试。",
                    "share" => "合集没有分享成功，请确认三份托管内容仍可用且版本未变，再重试。",
                    _ => "暂时无法确认分享是否已撤回，请核对网页托管后重试。"
                }));
            }
            if (!await ReplaceAsync(Current(lesson, "saving"), lesson)) return Changed();
            if (lesson.State == "failed") return Bad(lesson.Failure);
        }
        return Done(View(lesson));
    }

    private FilterDefinition<EmergenceTeaching> Current(EmergenceTeaching row, string? state = null) => Accessible &
        F.Eq(x => x.Id, row.Id) & F.Eq(x => x.RequestId, row.RequestId) & F.Eq(x => x.State, state ?? row.State);

    private async Task<bool> ReplaceAsync(FilterDefinition<EmergenceTeaching> filter, EmergenceTeaching lesson)
    {
        lesson.UpdatedAt = DateTime.UtcNow;
        return (await Lessons.ReplaceOneAsync(filter, lesson)).MatchedCount == 1;
    }

    private static string PublicationError(Exception error, string fallback) => error switch
    {
        TeachingPublicationException known => known.Message,
        UnauthorizedAccessException => "当前无法使用这些托管网页，请核对所属账号和分享权限后重试。",
        TimeoutException or OperationCanceledException => "网页托管暂时没有响应，请先核对已有成果再重试。",
        _ => fallback
    };

    private void LogFailure(EmergenceTeaching lesson, Exception error)
    {
        var cause = error.GetBaseException();
        logger.LogWarning(
            "Teaching branch {LessonId} request {RequestId} step {Step} failed ({Category}, cause={Cause}, status={Status})",
            lesson.Id, lesson.RequestId, lesson.Turns.LastOrDefault()?.Step, error.GetType().Name,
            cause.GetType().Name, (cause as HttpRequestException)?.StatusCode);
    }

    // 收件箱轮询、任务领取与详情读取均处理断线，重连后旧回执无法写入新一轮。
    private async Task ExpireAsync(FilterDefinition<EmergenceTeaching> scope)
    {
        var now = DateTime.UtcNow;
        var stale = (F.In(x => x.State, new[] { "running", "saving" }) & F.Lt(x => x.UpdatedAt, now - EmergenceTeaching.MaxSilence))
            | (F.Eq(x => x.State, "queued") & F.Lt(x => x.UpdatedAt, now - EmergenceTeaching.MaxWait));
        var result = await Lessons.UpdateManyAsync(scope & stale, U.Set(x => x.State, "failed").Set(x => x.Phase, "")
            .Set(x => x.Failure, "任务已断开，请先核对网页托管中的最新成果，再重新提交。").Set(x => x.UpdatedAt, now));
        if (result.ModifiedCount > 0) logger.LogWarning("Expired {Count} inactive teaching tasks", result.ModifiedCount);
    }

    [HttpGet("health")]
    public async Task<IActionResult> Health()
    {
        if (!IsWorker || !await CanTeach(Me)) return NoPermission();
        var active = await Lessons.Find(MyQueue & F.In(x => x.State, new[] { "queued", "running", "saving" }))
            .Project<EmergenceTeaching>(Builders<EmergenceTeaching>.Projection.Include(x => x.RequestId)
                .Include(x => x.State).Include(x => x.RequestedAt).Include(x => x.UpdatedAt)).ToListAsync();
        var jobs = active.Select(row => new { row.Id, row.RequestId, row.State, row.RequestedAt, row.UpdatedAt }).ToArray();
        var status = new { holders = jobs.Where(row => row.State != "queued"), waiters = jobs.Where(row => row.State == "queued") };
        if (EmergenceTeaching.QueueHealthy(active, DateTime.UtcNow)) return Done(status);
        var problem = ApiResponse<object>.Fail("TEACHING_INTERRUPTED", "有教学任务失去连接，请核对工作区状态。");
        problem.Data = status;
        return StatusCode(503, problem);
    }

    [HttpPost("claim")]
    public async Task<IActionResult> Claim()
    {
        if (!IsWorker || !await CanTeach(Me)) return NoPermission();
        cache.Set(Pulse, true, TimeSpan.FromSeconds(50));
        await ExpireAsync(MyQueue);
        var lesson = await Lessons.FindOneAndUpdateAsync(MyQueue & F.Eq(x => x.State, "queued"),
            U.Set(x => x.State, "running").Set(x => x.Phase, "正在读取这条方向的成品").Set(x => x.UpdatedAt, DateTime.UtcNow),
            new FindOneAndUpdateOptions<EmergenceTeaching> { ReturnDocument = ReturnDocument.After,
                Sort = Builders<EmergenceTeaching>.Sort.Ascending(x => x.UpdatedAt) });
        if (lesson != null && !await StillAttached(lesson))
        {
            await Lessons.DeleteOneAsync(Current(lesson));
            lesson = null;
        }
        return Done(new { job = lesson == null ? null : View(lesson, worker: true) });
    }

    public sealed record Report(string RequestId, string? Phase, string? Reply, string? Failure,
        List<TeachingDirection>? Directions, string? Html, string? Title, string? FailureCode);

    [HttpPost("progress")]
    [RequestSizeLimit(5_000_000)]
    public async Task<IActionResult> Progress([FromBody] Report input)
    {
        if (!IsWorker || !await CanTeach(Me)) return NoPermission();
        cache.Set(Pulse, true, TimeSpan.FromSeconds(50));
        var filter = MyQueue & F.Eq(x => x.RequestId, input.RequestId) & F.Eq(x => x.State, "running")
            & F.Gte(x => x.UpdatedAt, DateTime.UtcNow - EmergenceTeaching.MaxSilence);
        var lesson = await Lessons.Find(filter).FirstOrDefaultAsync();
        if (lesson == null || !lesson.AcceptsWorker(input.RequestId) || !await StillAttached(lesson))
            return Done(new { accepted = false });
        if (!string.IsNullOrWhiteSpace(input.Failure))
        {
            lesson.Finish(EmergenceTeaching.DescribeWorkerFailure(input.FailureCode));
            logger.LogWarning("Teaching branch {LessonId} request {RequestId} step {Step} interrupted ({Reason})",
                lesson.Id, lesson.RequestId, lesson.Turns[^1].Step, lesson.Failure);
            return Done(new { accepted = await ReplaceAsync(filter, lesson) });
        }
        if (input.Reply == null && input.Directions == null && input.Html == null)
        {
            if (string.IsNullOrWhiteSpace(input.Phase) || input.Phase.Length > 160)
                return Bad("进度说明不完整，请重新提交。");
            var saved = await Lessons.UpdateOneAsync(filter, U.Set(x => x.Phase, input.Phase).Set(x => x.UpdatedAt, DateTime.UtcNow));
            return Done(new { accepted = saved.MatchedCount == 1 });
        }
        var turn = lesson.Turns[^1];
        if (string.IsNullOrWhiteSpace(input.Reply) || input.Reply.Length > 1600)
            return Bad("创作结果缺少简要说明，请重新生成。");
        if (turn.Step == "plan")
        {
            if (!EmergenceTeaching.IsPlan(input.Directions) || input.Html != null)
                return Bad("教学方向不完整，请重新生成。");
            lesson.Directions = input.Directions!.Select(d => new TeachingDirection(d.Title.Trim(), d.Detail.Trim())).ToList();
        }
        else
        {
            if (!EmergenceTeaching.IsPage(input.Title, input.Html) || input.Directions != null)
                return Bad("生成的教学页面不完整或过大，请精简后重试。");
            if (lesson.ToBson().Length + Encoding.UTF8.GetByteCount(input.Html!) > 14_000_000)
                return Bad("教学分支的历史版本已满，请另开交接并保留已有成果。");
            // 将运行状态原子地切到保存状态。重复回执、中止和撤销不能与创建托管站点并行。
            lesson.State = "saving";
            lesson.Phase = "正在将教学成果保存到网页托管";
            if (!await ReplaceAsync(filter, lesson)) return Done(new { accepted = false });
            filter = Current(lesson);
            try
            {
                lesson.Artifacts.Add(await Publishing.SaveAsync(lesson, turn.Step, input.Title!.Trim(), input.Html!));
            }
            catch (Exception e)
            {
                LogFailure(lesson, e);
                lesson.Finish(PublicationError(e, "未能保存教学成果，请核对练习页的版本和网页托管状态后重试。"));
                await ReplaceAsync(filter, lesson);
                return Done(new { accepted = false });
            }
        }
        turn.Reply = input.Reply.Trim();
        lesson.Finish();
        return Done(new { accepted = await ReplaceAsync(filter, lesson) });
    }
}
