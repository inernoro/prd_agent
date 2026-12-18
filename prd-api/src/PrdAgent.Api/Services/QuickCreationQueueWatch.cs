using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Security;

namespace PrdAgent.Api.Services;

/// <summary>复用现有恢复扫描。按连续空闲时间计时，排满时等了多久都不计入。</summary>
internal sealed class QuickCreationQueueWatch
{
    private readonly Dictionary<string, DateTime> _idleSince = new();
    private readonly HashSet<string> _reported = new();
    private DateTime _lastScan;

    internal async Task CheckAsync(IServiceProvider services, IReadOnlyList<Uri> slots, DateTime now,
        ILogger logger, CancellationToken ct)
    {
        var db = services.GetRequiredService<MongoDbContext>();
        var deployment = DeploymentScope.Current;
        var queue = db.DesignArtifactRuns;
        var waiting = Builders<DesignArtifactRun>.Filter.Where(r => r.DeploymentSlug == deployment
            && r.Status == RunStatuses.Queued && r.LeaseOwnerId == null && r.CancelRequestedAt == null);
        // 在数据库只取队首标识，不将素材、标题或其他用户信息带入通知。
        var heads = await queue.Aggregate().Match(waiting).SortBy(r => r.CreatedAt).ThenBy(r => r.Id)
            .Group(r => new { Film = r.ArtifactType == DesignArtifactTypes.CodeFilm, Slot = r.CodeFilmRuntimeSlot },
                g => new { g.Key, Run = g.First().Id, Quick = g.First().QuickCreation != null })
            .ToListAsync(ct);
        var idle = new HashSet<string>();
        if (heads.Any(h => h.Quick))
        {
            var active = await queue.Find(r => r.DeploymentSlug == deployment
                    && (r.Status == RunStatuses.Running || r.Status == RunStatuses.Committing))
                .Project(r => new { Film = r.ArtifactType == DesignArtifactTypes.CodeFilm, Slot = r.CodeFilmRuntimeSlot })
                .ToListAsync(ct);
            foreach (var head in heads.Where(h => h.Quick))
            {
                var bound = head.Key.Film && slots.Any(s => s.AbsoluteUri == head.Key.Slot);
                var available = slots.Count == 0 ? active.Count == 0
                    : !head.Key.Film ? active.All(a => a.Film)
                    : bound ? active.All(a => a.Slot != head.Key.Slot)
                    : active.Count(a => a.Film) < slots.Count;
                if (available) idle.Add(head.Run);
            }
        }
        if (now - _lastScan > HostedSiteEditRunWorker.RecoveryInterval * 2) _idleSince.Clear();
        _lastScan = now;
        foreach (var id in _idleSince.Keys.Where(id => !idle.Contains(id)).ToList()) _idleSince.Remove(id);
        _reported.IntersectWith(idle);
        foreach (var id in idle)
        {
            _idleSince.TryAdd(id, now);
            if (_reported.Contains(id) || now - _idleSince[id] < TimeSpan.FromMinutes(1)) continue;
            if (!await queue.Find(waiting & Builders<DesignArtifactRun>.Filter.Eq(r => r.Id, id)).AnyAsync(ct)) continue;
            logger.LogWarning("快速创作有空位但队首任务超过一分钟没有开始 runId={RunId}", id);
            if (!DeploymentAuthority.IsAuthoritativeDeployment(services.GetRequiredService<IConfiguration>())
                || deployment != null || await NotifyAsync(db, services, id, ct))
                _reported.Add(id);
        }
    }

    private static async Task<bool> NotifyAsync(MongoDbContext db, IServiceProvider services, string id, CancellationToken ct)
    {
        var audience = services.GetRequiredService<IAdminNotificationAudience>();
        var events = services.GetRequiredService<AdminNotificationEventService>();
        var admins = await db.Users.Find(u => u.Role == UserRole.ADMIN && u.UserType == UserType.Human
                && u.Status == UserStatus.Active && u.UserId != "")
            .Project(u => u.UserId).ToListAsync(ct);
        var notified = false;
        foreach (var admin in admins)
        {
            if (string.IsNullOrWhiteSpace(admin) || !await audience.CanReceiveAdminAsync(admin, ct)) continue;
            await events.CreateAsync(new AdminNotificationEventRequest
            {
                Source = "system-alert", Section = AdminNotificationSections.Admin, TargetUserId = admin,
                DedupKey = "quick-creation-queue:" + id, Level = "warning", Title = "快速创作排队异常",
                Message = "队列有空位，但排在首位的任务已超过 1 分钟没有开始。请检查生成服务和队列消费状态。"
            }, "system", ct);
            notified = true;
        }
        return notified;
    }
}
