using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>生成任务的开始、领取和收尾。一棵树同时只有一次，收尾时放开</summary>
public static class EmergenceRunStore
{
    public const string Interrupted = "服务更新时这次停下了。已经落位的都在，可以再点一次。";
    /// <summary>执行器每 0.8 秒报一次平安，这么久没动静就是没人在跑了</summary>
    private static readonly TimeSpan RunningSilence = TimeSpan.FromSeconds(60);
    /// <summary>排队没有人报平安，给足时间</summary>
    private static readonly TimeSpan QueuedSilence = TimeSpan.FromMinutes(5);

    public static bool IsActive(EmergenceRun run) => run.Status is RunStatuses.Queued or RunStatuses.Running;

    public static bool IsAbandoned(EmergenceRun run, DateTime now) => run.Status switch
    {
        RunStatuses.Running => now - run.HeartbeatAt > RunningSilence,
        RunStatuses.Queued => now - run.CreatedAt > QueuedSilence,
        _ => false,
    };

    /// <summary>读一次任务。没人在跑的当场收尾，不让页面一直等一个不会有结果的东西</summary>
    public static async Task<EmergenceRun?> ReadAsync(MongoDbContext db, string runId, CancellationToken ct)
    {
        var run = await db.EmergenceRuns.Find(x => x.Id == runId).FirstOrDefaultAsync(ct);
        if (run == null || !IsAbandoned(run, DateTime.UtcNow)) return run;
        await FinishAsync(db, run, RunStatuses.Error, Interrupted);
        return await db.EmergenceRuns.Find(x => x.Id == runId).FirstOrDefaultAsync(ct);
    }

    /// <summary>占住这棵树再入队。已经有一次在跑时返回 false</summary>
    public static async Task<bool> TryStartAsync(MongoDbContext db, string treeId, EmergenceRun run)
    {
        var tree = await db.EmergenceTrees.Find(x => x.Id == treeId).FirstOrDefaultAsync(CancellationToken.None);
        if (tree == null) return false;
        if (tree.ActiveRunId is { } holder && await ReadAsync(db, holder, CancellationToken.None) is { } active && IsActive(active)) return false;
        // 上一步可能刚替没人跑的任务收了尾，占位已经放开；也可能任务记录不在了，占位还留着
        var held = tree.ActiveRunId;
        var taken = await db.EmergenceTrees.UpdateOneAsync(x => x.Id == treeId && (x.ActiveRunId == null || x.ActiveRunId == held),
            Builders<EmergenceTree>.Update.Set(x => x.ActiveRunId, run.Id).Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);
        if (taken.ModifiedCount == 0) return false;
        try { await db.EmergenceRuns.InsertOneAsync(run, cancellationToken: CancellationToken.None); }
        catch { await ReleaseAsync(db, run); throw; }
        return true;
    }

    public static async Task<EmergenceRun?> ClaimAsync(MongoDbContext db, CancellationToken ct) =>
        await db.EmergenceRuns.FindOneAndUpdateAsync(
            Builders<EmergenceRun>.Filter.Eq(x => x.Status, RunStatuses.Queued)
                & Builders<EmergenceRun>.Filter.Eq(x => x.DeploymentSlug, DeploymentScope.Current),
            Builders<EmergenceRun>.Update.Set(x => x.Status, RunStatuses.Running).Set(x => x.StartedAt, DateTime.UtcNow)
                .Set(x => x.HeartbeatAt, DateTime.UtcNow).Inc(x => x.Revision, 1),
            new FindOneAndUpdateOptions<EmergenceRun>
            { ReturnDocument = ReturnDocument.After, Sort = Builders<EmergenceRun>.Sort.Ascending(x => x.CreatedAt) }, ct);

    public static async Task FinishAsync(MongoDbContext db, EmergenceRun run, string status, string? notice)
    {
        // 只收尾还没收尾的：用户停下和服务停机可能同时到
        await db.EmergenceRuns.UpdateOneAsync(
            x => x.Id == run.Id && (x.Status == RunStatuses.Queued || x.Status == RunStatuses.Running),
            Builders<EmergenceRun>.Update.Set(x => x.Status, status).Set(x => x.Notice, notice).Set(x => x.EndedAt, DateTime.UtcNow)
                .Set(x => x.DraftTitle, null).Set(x => x.DraftDescription, null).Set(x => x.ThinkingTail, null).Inc(x => x.Revision, 1),
            cancellationToken: CancellationToken.None);
        await ReleaseAsync(db, run);
    }

    private static Task ReleaseAsync(MongoDbContext db, EmergenceRun run) =>
        db.EmergenceTrees.UpdateOneAsync(x => x.Id == run.TreeId && x.ActiveRunId == run.Id,
            Builders<EmergenceTree>.Update.Set(x => x.ActiveRunId, null).Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);

    /// <summary>同一种生成最近的用时中位数。少于 3 次不给，不拿一两次冒充规律</summary>
    public static async Task<int?> EstimateSecondsAsync(MongoDbContext db, string kind, CancellationToken ct)
    {
        var recent = await db.EmergenceRuns.Find(x => x.Kind == kind && x.Status == RunStatuses.Done)
            .SortByDescending(x => x.CreatedAt).Limit(20).ToListAsync(ct);
        return MedianSeconds(recent);
    }

    public static int? MedianSeconds(IEnumerable<EmergenceRun> runs)
    {
        var seconds = runs.Where(x => x.StartedAt != null && x.EndedAt != null)
            .Select(x => (x.EndedAt!.Value - x.StartedAt!.Value).TotalSeconds).OrderBy(x => x).ToList();
        return seconds.Count < 3 ? null : Math.Max(1, (int)Math.Round(seconds[seconds.Count / 2]));
    }
}
