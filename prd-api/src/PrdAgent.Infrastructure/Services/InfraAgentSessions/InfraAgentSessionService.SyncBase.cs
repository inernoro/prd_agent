using System.Text.Json;
using System.Text.RegularExpressions;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using ProjectScope = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.ProjectScope;

namespace PrdAgent.Infrastructure.Services.InfraAgentSessions;

public partial class InfraAgentSessionService
{
    internal static InfraAgentSessionException SyncBaseFailure(int? status) => status switch
    {
        401 or 403 => ProjectAccessDenied(),
        409 => DraftConflict("分支与草稿存在版本冲突，可能改动了同一文件。请刷新草稿并核对分支改动后再同步。"),
        503 => new("project_branch_unavailable", "暂时无法读取远端分支。请稍后刷新草稿，再同步分支。", 503, status),
        _ => new("project_draft_sync_unconfirmed", "尚未确认分支同步结果。请刷新原对话核对草稿，再决定是否重试。", 503, status)
    };

    internal static bool CanSyncSession(InfraAgentSession s, DateTime now) =>
        s.ClientApp == "map-cloud-app" && ProjectScope.IsProject(s.ConnectionId)
        && !string.IsNullOrWhiteSpace(s.CdsSessionId) && !s.IsArchived && !s.ManualTakeoverEnabled
        && (s.Status == InfraAgentSessionStatuses.Idle || CanReadFailedProject(s))
        && s.ActiveMessageId == null && s.CurrentRuntimeRunId == null && s.StartAttemptId == null
        && s.CleanupRequestedAt == null && s.PendingCdsSessionIds.Count == 0 && s.ProjectRecovery == null
        && (s.StopLeaseExpiresAt == null || s.StopLeaseExpiresAt < now)
        && (s.ProjectReviewUntil == null || s.ProjectReviewUntil < now);

    private static bool CanSyncBase(InfraAgentSession s, WorkerDraft d, string revision) =>
        CanSyncSession(s, DateTime.UtcNow) && d.VolumeMounted && d.PoolBusy is false
        && d.ExecutionStatus is "completed" or "failed" && d.Files.Length > 0
        && s.ProjectRevision != revision && (s.ProjectCommit == null) == (s.ProjectRevision == null);

    public async Task<ProjectDraftView> SyncProjectBaseAsync(string userId, string id, ProjectBaseSync request,
        CancellationToken ct)
    {
        if (!Regex.IsMatch(request?.Revision ?? "", @"\A[a-f0-9]{64}\z"))
            throw new InfraAgentSessionException("project_revision_required", "缺少有效的草稿版本。请刷新后再同步。");
        var s = await FindOwnedSessionAsync(userId, id, ct);
        if (s == null || !ProjectScope.IsProject(s.ConnectionId) || s.ClientApp != "map-cloud-app")
            throw ProjectAccessDenied();
        var now = DateTime.UtcNow;
        var until = now.AddMinutes(3);
        if (!CanSyncSession(s, now)) throw DraftConflict("原对话还有未完成的操作，请处理后刷新草稿再同步。");
        // 与发送、停止、回收、审批共用租约。只使用原连接的身份与工作卷，客户端不能指定仓库或目标版本。
        var state = Builders<InfraAgentSession>.Filter.Where(x => x.Id == id && x.UserId == userId
            && x.ConnectionId == s.ConnectionId && x.CdsProjectId == s.CdsProjectId && x.CdsSessionId == s.CdsSessionId
            && x.GitRepository == s.GitRepository && x.GitRef == s.GitRef && x.ClientApp == s.ClientApp
            && x.Runtime == s.Runtime && x.RuntimeProfileId == s.RuntimeProfileId && x.ToolPolicy == s.ToolPolicy
            && x.WorkspaceRoot == null && x.HookProfileId == null
            && x.Status == s.Status && x.LastTurnStartedAt == s.LastTurnStartedAt && x.ActiveMessageId == null
            && x.CurrentRuntimeRunId == null && x.StartAttemptId == null && x.CleanupRequestedAt == null
            && !x.IsArchived && !x.ManualTakeoverEnabled && x.PendingCdsSessionIds.Count == 0 && x.ProjectRecovery == null
            && (x.StopLeaseExpiresAt == null || x.StopLeaseExpiresAt < now)
            && x.ProjectRevision == s.ProjectRevision && x.ProjectCommit == s.ProjectCommit);
        var held = Builders<InfraAgentSession>.Filter.Where(x => x.Id == id && x.UserId == userId && x.ProjectReviewUntil == until);
        var available = state & Builders<InfraAgentSession>.Filter.Where(x => x.ProjectReviewUntil == null || x.ProjectReviewUntil < now);
        var claim = await _db.InfraAgentSessions.UpdateOneAsync(available,
            Builders<InfraAgentSession>.Update.Set(x => x.ProjectReviewUntil, until), cancellationToken: ct);
        if (claim.ModifiedCount != 1) throw DraftConflict("对话已有新操作，请刷新草稿后再同步。");
        var release = Builders<InfraAgentSession>.Update.Unset(x => x.ProjectReviewUntil);
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(90));
            using var initial = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
            var binding = BindingFor(s, await GetActiveConnectionAsync(s, initial.Token), s.CdsSessionId)
                ?? throw ProjectAccessDenied();
            await CheckExclusivePoolAsync(s, initial.Token);
            var before = await ReadProjectDraft(s, binding, initial.Token);
            var revision = ReviewId(binding, before);
            if (revision != request!.Revision || !CanSyncBase(s, before, revision)
                || !await _db.InfraAgentSessions.Find(state & held).AnyAsync(initial.Token))
                throw DraftConflict("草稿版本或状态已变化，请刷新并核对未提交的改动后再同步。");
            // 请求交给工作卷之后，即使浏览器断开也要核对结果。不得重发或自动批准。
            initial.Token.ThrowIfCancellationRequested();
            // 已读旧草稿的并发审批即使在租约释放后才抢锁，也必须回到最新版本重新核对。
            release = release.Set(x => x.UpdatedAt, DateTime.UtcNow);
            // 同步回执可能丢失。先切换基线标识，旧草稿即使上传晚到也不能被当作新基线。
            var token = Guid.NewGuid().ToString("N");
            var leased = await _db.InfraAgentSessions.FindOneAndUpdateAsync(state & held,
                Builders<InfraAgentSession>.Update.Set(x => x.DraftBaseToken, token),
                new FindOneAndUpdateOptions<InfraAgentSession> { ReturnDocument = ReturnDocument.After }, timeout.Token);
            if (leased == null) throw SyncBaseFailure(null);
            var raw = await WorkerCall(s, binding with { Commit = before.Base, Digest = before.Digest }, "sync-base", timeout.Token);
            using var response = JsonDocument.Parse(raw);
            var head = GetString(response.RootElement, "base");
            WorkerDraft after;
            try { after = await ReadProjectDraft(s, binding, timeout.Token); }
            catch (InfraAgentSessionException ex) when (ex.HttpStatus != 403) { throw SyncBaseFailure(null); }
            if (after.Base != head || !after.Files.SequenceEqual(before.Files) || after.ExecutionId != before.ExecutionId
                || after.ExecutionStatus != before.ExecutionStatus || after.Executor != before.Executor || after.Model != before.Model
                || after.Container != before.Container || !after.VolumeMounted || after.PoolBusy is not false
                || !await _db.InfraAgentSessions.Find(state & held).AnyAsync(timeout.Token))
                throw SyncBaseFailure(null);
            return await CaptureDraftAsync(leased, binding, after, DraftView(s, binding, after, null, null),
                timeout.Token, syncing: true);
        }
        finally
        {
            await _db.InfraAgentSessions.UpdateOneAsync(held, release, cancellationToken: CancellationToken.None);
        }
    }
}
