using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 用户在涌现发起任务。主动连接的开发工作区以该用户自己的身份领取；MAP 不执行终端命令。
/// 前端只能提交意图和选择，不能写入交付内容或批准自己的执行结果。
/// </summary>
[ApiController]
[Route("api/emergence/builder")]
[Authorize]
[AdminController("emergence-agent", AdminPermissionCatalog.EmergenceAgentUse)]
public sealed class EmergenceBuilderController(MongoDbContext db, IConfiguration config, IMemoryCache cache) : ControllerBase
{
    private string Owner => this.GetRequiredUserId();
    private string Project => config["EmergenceBuilder:ProjectId"] ?? "";
    private string Site => (config["EmergenceBuilder:CdsUrl"] ?? "").TrimEnd('/');
    private string Key => config["EmergenceBuilder:WorkerKey"] ?? "";
    private string Pulse => $"emergence:builder:{Owner}:{Site}:{Project}";
    private bool Enabled => Key.Length >= 32 && Project.Length > 0 && Uri.TryCreate(Site, UriKind.Absolute, out var u)
        && u.UserInfo.Length == 0 && (u.Scheme == "https" || u.Scheme == "http" && u.IsLoopback);
    private bool IsWorker => Enabled && CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(Key),
        Encoding.UTF8.GetBytes(Request.Headers["X-Emergence-Worker"].ToString()));
    private IMongoCollection<EmergenceBuild> Jobs => db.Database.GetCollection<EmergenceBuild>("emergence_builds");
    private FilterDefinition<EmergenceBuild> Scope
    {
        get
        {
            var owner = Owner; var project = Project; var site = Site;
            return Builders<EmergenceBuild>.Filter.Where(x => x.OwnerId == owner && x.ProjectId == project && x.CdsUrl == site);
        }
    }
    private static FilterDefinitionBuilder<EmergenceBuild> F => Builders<EmergenceBuild>.Filter;
    private static UpdateDefinitionBuilder<EmergenceBuild> U => Builders<EmergenceBuild>.Update;
    private IActionResult Done(object value) => Ok(ApiResponse<object>.Ok(value));
    private IActionResult Bad(string text) => BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, text));
    private async Task<bool> Own(string treeId, string? nodeId = null)
    {
        var uid = Owner;
        return await db.EmergenceTrees.Find(x => x.Id == treeId && x.OwnerId == uid).AnyAsync()
            && (nodeId == null || await db.EmergenceNodes.Find(x => x.Id == nodeId && x.TreeId == treeId &&
                x.NodeType != EmergenceNodeType.Seed).AnyAsync());
    }

    [HttpGet("trees/{treeId}")]
    public async Task<IActionResult> Read(string treeId, [FromQuery] string? nodeId = null)
    {
        if (!Enabled || !await Own(treeId, nodeId)) return Done(new { configured = false });
        var filter = Scope & F.Eq(x => x.TreeId, treeId);
        if (nodeId != null) filter &= F.Eq(x => x.NodeId, nodeId);
        var jobs = await Jobs.Find(filter).ToListAsync();
        var online = cache.TryGetValue(Pulse, out _);
        if (!online && jobs.Count == 0) return Done(new { configured = false });
        return Done(new
        {
            configured = true, online, projectId = Project, projectName = config["EmergenceBuilder:ProjectName"] ?? Project,
            cdsUrl = Site, items = jobs.Select(job => new
            {
                job.Id, job.TreeId, job.NodeId, job.State, job.Phase, job.RequestId, job.Delivery,
                turns = nodeId == null ? null : job.Turns, job.UpdatedAt
            })
        });
    }

    public sealed record Submit(string TreeId, string NodeId, string RequestId, string PreviousId, string Step,
        string Words, string Brief, string FrameId, string BoardId, int Revision, string DesignId, int Version,
        bool ShareConsent, bool Confirmed, string ProjectId);

    [HttpPost("tasks")]
    public async Task<IActionResult> Send([FromBody] Submit input)
    {
        if (!Enabled || input.ProjectId != Project || !cache.TryGetValue(Pulse, out _))
            return Bad("项目的开发智能体尚未连接，请启动工作区后刷新。");
        if (!await Own(input.TreeId, input.NodeId)) return Bad("这个方向已经不在当前涌现里，请刷新后重选。");
        if (!Guid.TryParse(input.RequestId, out _) || string.IsNullOrWhiteSpace(input.Words)
            || input.Words.Length > 2000 || input.Brief.Length > 64000)
            return Bad("请核对本次输入，缩短过长的要求后重试。");
        var filter = Scope & F.Eq(x => x.TreeId, input.TreeId) & F.Eq(x => x.NodeId, input.NodeId);
        var job = await Jobs.Find(filter).FirstOrDefaultAsync();
        if (job == null)
        {
            if (input.Step != "board" || input.PreviousId.Length != 0 || string.IsNullOrWhiteSpace(input.Brief))
                return Bad("请从当前方向发起画板任务。");
            var keys = Builders<EmergenceBuild>.IndexKeys.Ascending(x => x.OwnerId).Ascending(x => x.TreeId)
                .Ascending(x => x.NodeId).Ascending(x => x.ProjectId).Ascending(x => x.CdsUrl);
            await Jobs.Indexes.CreateOneAsync(new CreateIndexModel<EmergenceBuild>(keys, new CreateIndexOptions { Unique = true }));
            job = new EmergenceBuild { TreeId = input.TreeId, NodeId = input.NodeId, OwnerId = Owner, ProjectId = Project, CdsUrl = Site };
            try { await Jobs.InsertOneAsync(job); }
            catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey)
            { job = await Jobs.Find(filter).FirstAsync(); }
        }
        if (job.Turns.Any(t => t.Id == input.RequestId)) return Done(new { job.Id, job.RequestId });
        var d = job.Delivery;
        if (job.State is "running" or "queued" || job.RequestId != input.PreviousId || d.BoardId != input.BoardId ||
            d.Revision != input.Revision || d.DesignId != input.DesignId || d.Version != input.Version ||
            !d.Allows(input.Step, input.FrameId, input.ShareConsent, input.Confirmed))
            return Bad("画框、版本或处理进度有变化，请刷新后核对，尚未再次发送。");
        var turn = new EmergenceBuildTurn { Id = input.RequestId, Step = input.Step, Words = input.Words,
            Brief = input.Step == "confirm" ? "" : input.Brief, FrameId = input.FrameId };
        var saved = await Jobs.UpdateOneAsync(filter & F.Eq(x => x.RequestId, job.RequestId) & F.Eq(x => x.State, job.State),
            U.Push(x => x.Turns, turn).Set(x => x.RequestId, turn.Id).Set(x => x.State, "queued")
                .Set(x => x.Phase, "等待开发智能体领取").Set(x => x.UpdatedAt, DateTime.UtcNow));
        if (saved.ModifiedCount == 0) return Bad("会话刚刚更新，请刷新查看最新任务。");
        return Done(new { job.Id, turnId = turn.Id });
    }

    [HttpPost("claim")]
    public async Task<IActionResult> Claim([FromQuery] string? resumeDesign = null)
    {
        if (!IsWorker) return Forbid();
        cache.Set(Pulse, true, TimeSpan.FromSeconds(50));
        if (resumeDesign != null)
        {
            var filter = Scope & F.Eq(x => x.RequestId, resumeDesign) & F.Eq(x => x.State, "failed");
            var prior = await Jobs.Find(filter).FirstOrDefaultAsync();
            if (prior == null || !prior.CanResumeDesign(resumeDesign) || !await Own(prior.TreeId, prior.NodeId))
                return Bad("没有可继续提交的设计稿，请回到当前方向核对。");
            var resumed = await Jobs.FindOneAndUpdateAsync(filter & F.Eq(x => x.Id, prior.Id),
                U.Set(x => x.State, "running").Set(x => x.Phase, "正在核对上次的原稿").Set(x => x.UpdatedAt, DateTime.UtcNow),
                new FindOneAndUpdateOptions<EmergenceBuild> { ReturnDocument = ReturnDocument.After });
            return Done(new { job = resumed });
        }
        var expire = DateTime.UtcNow.AddMinutes(-5);
        await Jobs.UpdateManyAsync(Scope & F.Eq(x => x.State, "running") & F.Lt(x => x.UpdatedAt, expire),
            U.Set(x => x.State, "interrupted").Set(x => x.Phase, "开发智能体已断开，请先核对 CDS 是否已有结果。"));
        var job = await Jobs.FindOneAndUpdateAsync(Scope & F.Eq(x => x.State, "queued"),
            U.Set(x => x.State, "running").Set(x => x.Phase, "正在读取任务").Set(x => x.UpdatedAt, DateTime.UtcNow),
            new FindOneAndUpdateOptions<EmergenceBuild> { ReturnDocument = ReturnDocument.After,
                Sort = Builders<EmergenceBuild>.Sort.Ascending(x => x.UpdatedAt) });
        if (job != null && !await Own(job.TreeId, job.NodeId))
        {
            await Jobs.DeleteOneAsync(Scope & F.Eq(x => x.Id, job.Id) & F.Eq(x => x.RequestId, job.RequestId));
            return Done(new { });
        }
        return Done(new { job });
    }

    public sealed record Update(string RequestId, string Phase, string? Reply, string? Failure, EmergenceBuildDelivery? Result);

    [HttpPost("progress")]
    public async Task<IActionResult> Progress([FromBody] Update input)
    {
        if (!IsWorker) return Forbid();
        cache.Set(Pulse, true, TimeSpan.FromSeconds(50));
        var filter = Scope & F.Eq(x => x.RequestId, input.RequestId) & F.Eq(x => x.State, "running");
        var job = await Jobs.Find(filter).FirstOrDefaultAsync();
        if (job == null || !await Own(job.TreeId, job.NodeId)) return Bad("本次任务已结束或方向已被删除，请刷新会话。");
        var turn = job.Turns[^1];
        var change = U.Set(x => x.Phase, input.Phase).Set(x => x.UpdatedAt, DateTime.UtcNow);
        if (input.Result != null || !string.IsNullOrEmpty(input.Failure))
        {
            turn.EndedAt = DateTime.UtcNow;
            if (!string.IsNullOrEmpty(input.Failure))
            {
                turn.Failure = input.Failure;
                change = change.Set(x => x.State, "failed");
            }
            else
            {
                if (input.Result == null || !job.Accept(input.Result) || string.IsNullOrWhiteSpace(input.Reply))
                    return Bad("交付内容与当前画板或定稿不一致，请核对该次任务。");
                turn.Failure = "";
                turn.Reply = input.Reply;
                turn.Result = turn.Step switch { "board" or "redraw" => "board", "build" => "preview", _ => "design" };
                change = change.Set(x => x.Delivery, job.Delivery).Set(x => x.State, "idle");
            }
            change = change.Set(x => x.Turns, job.Turns);
        }
        var result = await Jobs.UpdateOneAsync(filter, change);
        return Done(new { accepted = result.MatchedCount > 0 });
    }
}
