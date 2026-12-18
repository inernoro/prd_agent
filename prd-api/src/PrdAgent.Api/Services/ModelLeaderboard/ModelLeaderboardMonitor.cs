using PrdAgent.Api.Services.BackgroundTasks;

namespace PrdAgent.Api.Services.ModelLeaderboard;

/// <summary>与榜单页面采用同一可见性和时限。只公开计数和时间，不暴露上游、异常或部署身份。</summary>
public sealed class ModelLeaderboardMonitor(BackgroundTaskAdmissionRegistry? admission = null)
{
    public static readonly TimeSpan MaxAge = TimeSpan.FromHours(48);

    internal sealed record Reading(string Board, DateTime FetchedAt, DateTime? PublishedAt, string? DeploymentSlug);

    internal sealed record Coverage(int Total, int Missing, int Stale, int FetchOverdue, DateTime? OldestAt)
    {
        // 不能把刚刚超时的样本四舍五入成合格的 48.0，比较时保留原始精度。
        public double AgeHours(DateTime now) => Missing == 0 && OldestAt is { } oldest && oldest <= now
            ? (now - oldest).TotalHours : 9999;
    }

    internal static Coverage Measure(IEnumerable<Reading> readings, IEnumerable<string> catalog, string? scope, DateTime now)
    {
        var keys = catalog.ToHashSet(StringComparer.OrdinalIgnoreCase);
        var visible = readings.Where(r => keys.Contains(r.Board))
            .GroupBy(r => r.Board, StringComparer.OrdinalIgnoreCase)
            .Select(group => ModelLeaderboardScope.PickVisible(group, r => r.DeploymentSlug, r => r.FetchedAt, scope))
            .OfType<Reading>().ToArray();
        return new Coverage(keys.Count, keys.Count - visible.Length,
            visible.Count(r => now - (r.PublishedAt ?? r.FetchedAt) > MaxAge),
            visible.Count(r => now - r.FetchedAt > MaxAge),
            visible.Min(r => r.PublishedAt ?? (DateTime?)r.FetchedAt));
    }

    // 仅陈述当前进程。区分刚启动、此实例不承担任务和实际执行错误。
    public sealed record Round(string Phase, DateTime? StartedAt, DateTime? EndedAt = null,
        int Succeeded = 0, int SourceFailures = 0, int StorageFailures = 0, int OtherFailures = 0);

    private volatile Round _round = new("unobserved", null);
    public Round Latest
    {
        get
        {
            // 启动准入可能在构造同步任务前就已拒绝。只读取真实准入结果，不重新判断或改动授权。
            var round = _round;
            if (round.Phase == "unobserved" && admission?.Snapshot().Any(state =>
                    state.Service == typeof(ModelLeaderboardSyncWorker).FullName && !state.Allowed) == true)
                return new Round("inactive", null);
            return round;
        }
    }
    internal void Inactive() => _round = new("inactive", null);
    internal void Begin(DateTime now) => _round = new("running", now);
    internal void Failed(DateTime now) => _round = new("failed", _round.StartedAt, now, OtherFailures: 1);

    internal void End(IReadOnlyList<ModelLeaderboardSyncService.BoardResult> results, DateTime now)
    {
        var errors = results.Where(r => !r.Ok).Select(r => r.ErrorCode).ToArray();
        var source = errors.Count(e => e is ModelLeaderboardSyncService.SyncErrorCodes.Unreachable
            or ModelLeaderboardSyncService.SyncErrorCodes.MarkupChanged);
        var storage = errors.Count(e => e == ModelLeaderboardSyncService.SyncErrorCodes.StoreFailed);
        _round = new("completed", _round.StartedAt, now, results.Count - errors.Length,
            source, storage, errors.Length - source - storage);
    }
}
