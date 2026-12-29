using System.IO.Compression;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using ProjectScope = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.ProjectScope;

namespace PrdAgent.Infrastructure.Services.InfraAgentSessions;

public partial class InfraAgentSessionService
{
    private readonly ProjectDraftStorage? _draftStorage;
    private const string SaveWarning = "改动仍在工作区，云端副本尚未核实。请刷新重试，核实前无法回收容器。";

    // 和会话并列的状态，不能只用工作容器、Git 分支或已提交版本定位未提交文件。
    internal static string DraftEpoch(InfraAgentSession s) => DraftEpoch(s, s.LastTurnStartedAt);

    private static string DraftEpoch(InfraAgentSession s, DateTime? turnStartedAt) => Hash(JsonSerializer.Serialize(new
    {
        deployment = DeploymentScope.CurrentDurable, s.UserId, s.Id, s.ConnectionId, s.CdsProjectId, s.CdsSessionId,
        s.GitRepository, s.GitRef, s.RuntimeProfileId, turnStartedAt, s.LastCompletedMessageId, s.DraftBaseToken,
        s.ProjectCommit, s.ProjectRevision
    }));

    // 领取下一条消息时，开始时间已经改变。仍需核对上一轮完成的原文件，不能在空卷上继续。
    internal static bool MatchesLastSavedDraft(InfraAgentSession s, string revision) =>
        s.DraftCheckpoint is not { } copy || copy.Epoch != DraftEpoch(s, copy.TurnStartedAt)
        || revision == copy.Revision;

    internal static bool IsCurrentDraft(InfraAgentSession s, ProjectDraftCheckpoint pointer) =>
        s.ClientApp == "map-cloud-app" && ProjectScope.IsProject(s.ConnectionId)
        && s.Status == InfraAgentSessionStatuses.Idle && s.ToolPolicy == InfraAgentToolPolicies.CodeWritableConfirm
        && !s.IsArchived && !s.ManualTakeoverEnabled && !string.IsNullOrWhiteSpace(s.CdsSessionId)
        && s.ActiveMessageId == null && s.CurrentRuntimeRunId == null && s.StartAttemptId == null
        && s.CleanupRequestedAt == null && s.PendingCdsSessionIds.Count == 0
        && s.DraftCheckpoint == pointer && pointer.Deployment == DeploymentScope.CurrentDurable
        && s.LastTurnStartedAt == pointer.TurnStartedAt && pointer.Epoch == DraftEpoch(s)
        && pointer.Revision != s.ProjectRevision && (s.ProjectRecovery == null || s.ProjectRecovery.Revision == pointer.Revision);

    internal static FilterDefinition<InfraAgentSession> CheckpointFilter(InfraAgentSession s)
    {
        var f = Builders<InfraAgentSession>.Filter;
        return f.Where(x => x.Id == s.Id && x.UserId == s.UserId && x.ConnectionId == s.ConnectionId
            && x.CdsSessionId == s.CdsSessionId && x.CdsProjectId == s.CdsProjectId && x.GitRepository == s.GitRepository
            && x.GitRef == s.GitRef && x.RuntimeProfileId == s.RuntimeProfileId && x.ToolPolicy == s.ToolPolicy
            && x.UpdatedAt == s.UpdatedAt && x.LastTurnStartedAt == s.LastTurnStartedAt && x.ClientApp == s.ClientApp
            && x.LastCompletedMessageId == s.LastCompletedMessageId && x.DraftBaseToken == s.DraftBaseToken
            && x.ProjectCommit == s.ProjectCommit && x.ProjectRevision == s.ProjectRevision
            && x.ProjectReviewUntil == s.ProjectReviewUntil && x.ActiveMessageId == null && x.CurrentRuntimeRunId == null
            && x.StartAttemptId == null && x.CleanupRequestedAt == null && x.PendingCdsSessionIds.Count == 0
            && !x.IsArchived && !x.ManualTakeoverEnabled && x.Status == InfraAgentSessionStatuses.Idle
            && (x.ProjectRecovery == null || x.ProjectRecovery.Current != null))
            & (s.DraftCheckpoint == null ? f.Eq(x => x.DraftCheckpoint, null)
                : f.Eq(x => x.DraftCheckpoint!.Key, s.DraftCheckpoint.Key));
    }

    private async Task CaptureCompletedTurnAsync(InfraAgentSession session, string remote, string? message)
    {
        if (_draftStorage?.Available != true || !ProjectScope.IsProject(session.ConnectionId)
            || session.ClientApp != "map-cloud-app" || string.IsNullOrWhiteSpace(message)) return;
        // 用户可先关闭页面。按已完成的轮次保存，失败不将成功完成的模型请求转成失败或重发。
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        try
        {
            var ct = deadline.Token;
            var s = await FindOwnedSessionAsync(session.UserId, session.Id, ct);
            if (s == null || s.CdsSessionId != remote || s.LastCompletedMessageId != message
                || !CanInspectOffline(s) || s.Status != InfraAgentSessionStatuses.Idle
                || s.DraftCheckpoint is { } known && IsCurrentDraft(s, known)) return;
            var binding = BindingFor(s, await GetActiveConnectionAsync(s, ct), remote);
            if (binding != null) await StoreCurrentAsync(s, binding, await ReadProjectDraft(s, binding, ct), ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning("项目轮次完成后未能保存云端草稿 session={Session} type={Type}", session.Id, ex.GetType().Name);
        }
    }

    private async Task<ProjectDraftView> CaptureDraftAsync(InfraAgentSession s, ProjectBinding binding,
        WorkerDraft draft, ProjectDraftView view, CancellationToken ct, bool syncing = false)
    {
        if (!ProjectScope.IsProject(s.ConnectionId) || (!syncing && !CanInspectOffline(s)) || s.Status != InfraAgentSessionStatuses.Idle
            || draft.ExecutionStatus != "completed" || !draft.VolumeMounted || draft.PoolBusy != false)
            return view;
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(12));
            var saved = await StoreCurrentAsync(s, binding, draft, timeout.Token);
            if (saved != null) return view with { SavedAt = saved.SavedAt };
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _logger.LogWarning("项目草稿未完成云端核对 session={Session} type={Type}", s.Id, ex.GetType().Name);
        }
        return draft.Files.Length == 0 ? view : view with { Warning = SaveWarning, CanRecycle = false };
    }

    private async Task<ProjectDraftCheckpoint?> StoreCurrentAsync(InfraAgentSession s, ProjectBinding b,
        WorkerDraft draft, CancellationToken ct)
    {
        if (_draftStorage?.Available != true || !draft.VolumeMounted || draft.PoolBusy != false
            || draft.ExecutionStatus != "completed" || !CanReadQuietProject(s)) return null;
        var prior = s.DraftCheckpoint;
        var revision = ReviewId(b, draft);
        if (prior != null && prior.Deployment != DeploymentScope.CurrentDurable) return null;
        if (prior != null && IsCurrentDraft(s, prior))
        {
            // 未发生新轮次、同步或审批时，工作区消失或返回不同内容都不能覆盖已保存的版本。
            if (prior.Revision != revision) throw DraftConflict("当前工作区与已保存的改动不一致。");
            try
            {
                await _draftStorage.ReadAsync(prior, bypassCache: false, ct);
                return prior;
            }
            catch (InvalidDataException) when (!ct.IsCancellationRequested)
            {
                // 对象缺失或损坏，只能从同版本、已完成的工作区重建新对象并重新读回。
            }
        }
        if (draft.Files.Length == 0 && prior == null) return null;

        var start = DateTime.UtcNow;
        var result = "failed";
        ProjectDraftCheckpoint? next = null;
        try
        {
            if (draft.Files.Length > 0)
            {
                // 工作容器身份和状态不是可恢复数据。每次从工作区重新获取实时操作权限。
                var portable = draft with { VolumeMounted = false, PoolBusy = null, Container = null };
                next = await _draftStorage.StoreAsync(DraftEpoch(s), revision, s.LastTurnStartedAt,
                    JsonSerializer.SerializeToUtf8Bytes(portable, ProjectJson), ct);
            }
            var update = Builders<InfraAgentSession>.Update;
            // 迟到的上传只能丢弃自己的对象。若数据库写入结果未知，不能删除可能已生效的对象。
            var written = await _db.InfraAgentSessions.UpdateOneAsync(CheckpointFilter(s),
                next == null ? update.Unset(x => x.DraftCheckpoint) : update.Set(x => x.DraftCheckpoint, next),
                cancellationToken: CancellationToken.None);
            if (written.MatchedCount == 0)
            {
                result = "superseded";
                if (next != null) await _draftStorage.ReleaseAsync(next);
                var newer = await FindOwnedSessionAsync(s.UserId, s.Id, ct);
                return newer?.DraftCheckpoint is { } same && same.Epoch == DraftEpoch(s)
                    && same.Revision == revision && IsCurrentDraft(newer, same) ? same : null;
            }
            result = next == null ? "cleared" : "verified";
            s.DraftCheckpoint = next;
            if (prior != null) await _draftStorage.ReleaseAsync(prior);
            return next;
        }
        finally
        {
            await RecordCheckpointAsync(s, "checkpoint/save", start, next, result);
        }
    }

    private async Task RecordCheckpointAsync(InfraAgentSession s, string action, DateTime start,
        ProjectDraftCheckpoint? saved, string result)
    {
        try
        {
            // 对象正文、存储地址和密钥不进日志。此处记录返回内容的校验值，以及本地读回判定。
            await DocumentOperation(s, action, start, null, "", result, dispatch: new
            {
                saved?.Provider, saved?.ContentHash, saved?.Bytes, saved?.Revision
            });
        }
        catch (Exception ex)
        {
            _logger.LogWarning("项目草稿核对日志写入失败 session={Session} type={Type}", s.Id, ex.GetType().Name);
        }
    }

    private async Task<WorkerDraft> ReadCopyAsync(ProjectDraftCheckpoint pointer, ProjectBinding b,
        bool bypassCache, CancellationToken ct)
    {
        if (_draftStorage == null) throw DraftConflict(SaveWarning);
        var bytes = await _draftStorage.ReadAsync(pointer, bypassCache, ct);
        return ParseCopy(pointer, b, bytes);
    }

    private static WorkerDraft ParseCopy(ProjectDraftCheckpoint pointer, ProjectBinding b, byte[] bytes)
    {
        var draft = ValidateDraft(JsonSerializer.Deserialize<WorkerDraft>(bytes, ProjectJson));
        if (draft.Files.Length == 0 || draft.ExecutionStatus != "completed" || ReviewId(b, draft) != pointer.Revision)
            throw DraftConflict("草稿版本已变化，请刷新原对话。");
        return draft;
    }

    private async Task RequireRecoveryCopyAsync(InfraAgentSession s, ProjectBinding b, WorkerDraft draft, CancellationToken ct)
    {
        var start = DateTime.UtcNow;
        var confirmed = false;
        ProjectDraftCheckpoint? saved = null;
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(15));
            saved = await StoreCurrentAsync(s, b, draft, timeout.Token);
            if (saved == null || !IsCurrentDraft(s, saved)
                || (await ReadCopyAsync(saved, b, true, timeout.Token)).Digest != draft.Digest)
                throw DraftConflict(SaveWarning);
            confirmed = true;
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _logger.LogWarning("回收前未确认独立草稿 session={Session} type={Type}", s.Id, ex.GetType().Name);
            throw DraftConflict(SaveWarning);
        }
        finally
        {
            await RecordCheckpointAsync(s, "checkpoint/recycle", start, saved, confirmed ? "verified" : "blocked");
        }
    }

    private async Task<WorkerDraft?> ReadOwnedCopyAsync(InfraAgentSession s, ProjectBinding binding,
        ProjectDraftCheckpoint pointer, bool bypassCache, CancellationToken ct, byte[]? openingCopy = null)
    {
        if (!IsCurrentDraft(s, pointer)) return null;
        WorkerDraft draft;
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(7));
            draft = openingCopy != null && !bypassCache
                ? ParseCopy(pointer, binding, openingCopy)
                : await ReadCopyAsync(pointer, binding, bypassCache, timeout.Token);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _logger.LogWarning("云端草稿读取失败 session={Session} type={Type}", s.Id, ex.GetType().Name);
            return null;
        }
        var current = await FindOwnedSessionAsync(s.UserId, s.Id, ct);
        if (current == null || !IsCurrentDraft(current, pointer)
            || current.ProjectRecovery?.Current != s.ProjectRecovery?.Current
            || current.ProjectRecovery?.Revision != s.ProjectRecovery?.Revision
            || BindingFor(current, await GetActiveConnectionAsync(current, ct), current.CdsSessionId) != binding)
            throw DraftConflict("项目授权或草稿版本已变化，请刷新原对话。");
        return draft;
    }

    public async Task<(InfraAgentSessionView? Session, ProjectDraftView? SavedDraft)> OpenProjectSessionAsync(
        string userId, string id, CancellationToken ct)
    {
        var s = await FindOwnedSessionAsync(userId, id, ct);
        if (s == null) return (null, null);
        var session = ToView(s);
        if (s.DraftCheckpoint is not { } pointer || !IsCurrentDraft(s, pointer)) return (session, null);
        try
        {
            // 仅复用已经核验的密文。连接和版本复核慢时让对话先打开，沿用独立草稿请求。
            if (_draftStorage?.TryReadOpeningCopy(pointer) is not { } bytes) return (session, null);
            using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
            budget.CancelAfter(TimeSpan.FromMilliseconds(200));
            var binding = BindingFor(s, await GetActiveConnectionAsync(s, budget.Token), s.CdsSessionId);
            if (binding == null) return (session, null);
            var saved = await SavedViewAsync(s, binding, budget.Token, bytes);
            budget.Token.ThrowIfCancellationRequested();
            return (session, saved);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _logger.LogDebug("首次打开会话时未附带草稿 session={Session} type={Type}", id, ex.GetType().Name);
            return (session, null);
        }
    }

    private async Task<ProjectDraftView?> SavedViewAsync(InfraAgentSession s, ProjectBinding binding,
        CancellationToken ct, byte[]? openingCopy = null)
    {
        if (s.DraftCheckpoint is not { } pointer
            || await ReadOwnedCopyAsync(s, binding, pointer, false, ct, openingCopy) is not { } draft)
            return null;
        var recovering = s.ProjectRecovery is { Current: null };
        return new(binding.Branch, draft.Base, pointer.Revision,
            draft.Files.Select(f => ForReview(f.Path, f.Diff, f.Text)).ToArray(),
            null, null, null, CanRecycle: recovering, Recovering: recovering, SavedAt: pointer.SavedAt, FromCheckpoint: true);
    }

    public async Task<byte[]> DownloadProjectDraftAsync(string userId, string id, string revision, CancellationToken ct)
    {
        var s = await FindOwnedSessionAsync(userId, id, ct);
        if (s?.DraftCheckpoint is not { } pointer || !IsCurrentDraft(s, pointer)
            || revision != pointer.Revision) throw DraftConflict("这份草稿已变化，请刷新后下载最新改动。");
        var b = BindingFor(s, await GetActiveConnectionAsync(s, ct), s.CdsSessionId) ?? throw ProjectAccessDenied();
        var start = DateTime.UtcNow;
        var draft = await ReadOwnedCopyAsync(s, b, pointer, true, ct);
        await RecordCheckpointAsync(s, "checkpoint/download", start, pointer, draft == null ? "unavailable" : "verified");
        if (draft == null) throw DraftConflict("暂时无法取回云端草稿，请稍后重试。");
        return DraftZip(draft.Files.Select(f => (f.Path, f.Text)));
    }

    internal static byte[] DraftZip(IEnumerable<(string Path, string Text)> files)
    {
        using var output = new MemoryStream();
        using (var zip = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var file in files)
            {
                if (!IsReviewableProjectFile(file.Path)) throw DraftConflict("无法读取草稿文件。");
                using var part = zip.CreateEntry(file.Path).Open();
                part.Write(Encoding.UTF8.GetBytes(file.Text));
            }
        }
        return output.ToArray();
    }
}
