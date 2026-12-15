using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using ProjectScope = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.ProjectScope;

namespace PrdAgent.Infrastructure.Services.InfraAgentSessions;

public partial class InfraAgentSessionService
{
    // 部署凭证只来自当前用户已配对的项目。浏览器只提交自己看到的草稿版本。
    internal static (Uri Branch, string Profile, string Key) RecycleTarget(IConfiguration? config, InfraAgentSession session,
        string? pairedKey = null)
    {
        var prefix = ProjectScope.Find(config, session.ConnectionId, session.UserId)?.Prefix;
        if (config == null || prefix == null || session.CdsProjectId != config[prefix + "ProjectId"])
            throw ProjectAccessDenied();
        var branch = config[prefix + "PoolBranchId"];
        var profile = config[prefix + "PoolProfileId"];
        var key = pairedKey ?? config[prefix + "PoolDeployKey"];
        if (!Regex.IsMatch(branch ?? "", @"\A[A-Za-z0-9_-]{1,180}\z")
            || !Regex.IsMatch(profile ?? "", @"\A[A-Za-z0-9_-]{1,180}\z")
            || !Regex.IsMatch(key ?? "", @"\Acdsp_[a-zA-Z0-9._-]{32,180}\z"))
            throw DraftConflict("尚未配置专用容器的回收权限，请管理员检查该项目的分支、服务和部署密钥。");
        if (config.GetSection("InfraConnections:CodeProjects").GetChildren()
                .Count(c => c["ProjectId"] == session.CdsProjectId) != 1)
            throw DraftConflict("多个项目使用同一个编程池，不能单独回收。请先分配专用编程池。");
        var origin = SecureOrigin(config[prefix + "Origin"]);
        return (new Uri(origin, "api/branches/" + branch), profile!, key!);
    }

    private static InfraAgentSessionException RecycleUnconfirmed() =>
        new("project_recycle_unconfirmed", "尚未确认旧容器已回收、原草稿已恢复。已暂停写入，请稍后在原对话再次点回收核对，不会重复回收。", 409);

    // 部署就绪不代表旧实例已删除。CDS 会在旧实例退役未完成时保留 retainedRuntimes。
    internal static string PoolContainer(string raw, string project, string branch, string profile)
    {
        using var doc = JsonDocument.Parse(raw);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("branch", out var b)
            || b.ValueKind != JsonValueKind.Object || GetString(b, "projectId") != project || GetString(b, "id") != branch
            || GetString(b, "branch") != "cds-managed-runtime" || GetString(b, "githubCommitSha") != "cds-managed-runtime"
            || !b.TryGetProperty("services", out var services) || services.ValueKind != JsonValueKind.Object
            || services.EnumerateObject().Count() != 1 || !services.TryGetProperty(profile, out var service)
            || service.ValueKind != JsonValueKind.Object || GetString(service, "profileId") != profile)
            throw DraftConflict("未能确认这是该项目独享的单服务编程池。请管理员核对原连接与服务。");
        var container = GetString(service, "containerId");
        if (GetBool(b, "deleting") || GetString(b, "status") != "running" || GetString(service, "status") != "running"
            || !Regex.IsMatch(container ?? "", @"\A[a-f0-9]{64}\z")
            || service.TryGetProperty("pendingRuntime", out var pending) && pending.ValueKind != JsonValueKind.Null
            || service.TryGetProperty("servingRuntime", out var serving) && serving.ValueKind != JsonValueKind.Null
                && (serving.ValueKind != JsonValueKind.Object || GetString(serving, "containerId") != container)
            || service.TryGetProperty("retainedRuntimes", out var retained)
                && (retained.ValueKind != JsonValueKind.Array || retained.GetArrayLength() != 0)
            || b.TryGetProperty("previewDeployment", out var deployment) && deployment.ValueKind == JsonValueKind.Object
                && GetString(deployment, "status") != "running")
            throw DraftConflict("编程池尚未就绪或旧实例仍在清理，请稍后在原对话重新核对。");
        return container![..12];
    }

    internal static void CheckPoolDraft(string container, string? worker, bool mounted, bool? poolBusy, string? execution,
        string expectedRevision, string actualRevision, int fileCount, InfraProjectRecovery? previous, bool published = false)
    {
        if (poolBusy != false || execution != "completed")
            throw DraftConflict("尚未确认编程池空闲且本轮修改已完成，请稍后刷新草稿再试。");
        if (!mounted || !Regex.IsMatch(worker ?? "", @"\A[a-f0-9]{12}([a-f0-9]{4})?\z")
            || worker!.Length == 12 && worker != container)
            throw DraftConflict("无法确认专用容器及工作卷，请管理员检查原工作区挂载。");
        if (!published && (fileCount == 0 || expectedRevision != actualRevision || previous != null && previous.Revision != actualRevision))
            throw DraftConflict("当前草稿与核对的版本不一致。已暂停操作，请先查看原对话的文件改动。");
        if (previous != null && (previous.Previous == container || previous.Worker == worker
            || previous.Current != null && previous.Current != container))
            throw RecycleUnconfirmed();
    }

    internal static bool RecycleCompleted(string raw)
    {
        // CDS 流里的 log/probe 甚至 HTTP 200 均不作为部署成功的凭据。
        var terminal = raw.Replace("\r\n", "\n").TrimEnd().Split("\n\n").Last();
        const string complete = "event: complete\ndata: ";
        if (!terminal.StartsWith(complete, StringComparison.Ordinal)) return false;
        using var doc = JsonDocument.Parse(terminal[complete.Length..]);
        return doc.RootElement.ValueKind == JsonValueKind.Object && GetBool(doc.RootElement, "ok");
    }

    private async Task<string> PoolRequest(InfraAgentSession s, (Uri Branch, string Profile, string Key) target,
        bool deploy, CancellationToken ct)
    {
        var url = deploy ? new Uri(target.Branch.AbsoluteUri + "/deploy/" + target.Profile + "?force=1") : target.Branch;
        using var req = new HttpRequestMessage(deploy ? HttpMethod.Post : HttpMethod.Get, url);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", target.Key);
        if (deploy) req.Content = JsonContent.Create(new { });
        var started = DateTime.UtcNow;
        var raw = "";
        int? status = null;
        var result = "unconfirmed";
        try
        {
            using var response = await _http.SendAsync(req, ct);
            status = (int)response.StatusCode;
            raw = await response.Content.ReadAsStringAsync(ct);
            if (status is 400 or 401 or 403 or 404 or 409 or 422 or 429)
            {
                result = "rejected";
                throw new InfraAgentSessionException("project_pool_rejected", status switch
                {
                    401 or 403 => "CDS 拒绝了项目凭证，请管理员核对该项目的读取与部署权限。",
                    429 => "CDS 请求过于频繁，请稍后重试。",
                    409 => "CDS 暂时无法部署此服务，请核对正在进行的操作后重试。",
                    _ => "CDS 未接受该项目的容器操作，请管理员检查分支与服务配置。"
                }, status == 429 ? 429 : 409, status);
            }
            if (!response.IsSuccessStatusCode || deploy && !RecycleCompleted(raw)) throw RecycleUnconfirmed();
            if (deploy) return result = "deployed";
            var id = PoolContainer(raw, s.CdsProjectId, target.Branch.Segments.Last(), target.Profile);
            result = "running/" + id;
            return id;
        }
        catch (Exception ex) when (ex is JsonException or HttpRequestException or OperationCanceledException)
        {
            result = ex.GetType().Name;
            throw deploy ? RecycleUnconfirmed() : DraftConflict("暂时无法从 CDS 核对项目容器，请稍后重试。");
        }
        finally { await DocumentOperation(s, deploy ? "pool/deploy" : "pool/inspect", started, status, raw, result); }
    }

    private async Task CheckExclusivePoolAsync(InfraAgentSession s, CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        if (await _db.InfraConnections.Find(c => c.ProjectId == s.CdsProjectId && c.Status == "active").AnyAsync(ct)
            || await _db.Database.GetCollection<InfraConnection>("infra_code_project_connections")
                .Find(c => c.ProjectId == s.CdsProjectId && c.Id != s.ConnectionId && c.Status == "active").AnyAsync(ct))
            throw DraftConflict("此编程池仍在被其他连接使用，请管理员核对专用连接。");
        if (await _db.InfraAgentSessions.Find(x => x.CdsProjectId == s.CdsProjectId && x.Id != s.Id
                && (x.ActiveMessageId != null || x.StartAttemptId != null || x.CleanupRequestedAt != null
                    || x.Status == InfraAgentSessionStatuses.Running || x.Status == InfraAgentSessionStatuses.Creating
                    || x.Status == InfraAgentSessionStatuses.Stopping || x.PendingCdsSessionIds.Count > 0
                    || x.ProjectReviewUntil >= now || x.ProjectRecovery != null && x.ProjectRecovery.Current == null)).AnyAsync(ct))
            throw DraftConflict("编程池还有其他任务或待核验的容器，请完成后再操作。");
    }

    public async Task SetProjectPoolAccessAsync(string userId, string id, string? key, CancellationToken ct)
    {
        var s = await FindOwnedSessionAsync(userId, id, ct);
        if (s == null || !ProjectScope.IsProject(s.ConnectionId) || s.ClientApp != "map-cloud-app")
            throw ProjectAccessDenied();
        var connection = await GetActiveConnectionAsync(s, ct);
        if (!string.IsNullOrEmpty(_configuration![ProjectConfig(s) + "PoolDeployKey"]))
            throw DraftConflict("这个项目已有部署配置，请在原配置处管理回收权限。");
        if (key != null)
        {
            var target = RecycleTarget(_configuration, s, key);
            await CheckExclusivePoolAsync(s, ct);
            // 仅核验项目归属和当前实例，不发起部署。实际回收时会重新检查独占、草稿与工作卷。
            await PoolRequest(s, target, false, ct);
        }
        if (!await _connections.SetPoolGrantAsync(connection, key, ct))
            throw DraftConflict("原项目配对已变化，未修改回收权限。请重新打开原对话后再试。");
    }

    public async Task<ProjectRecycleResult?> RecycleProjectAsync(
        string userId, string id, ProjectApproval request, CancellationToken ct)
    {
        var snapshot = await FindOwnedSessionAsync(userId, id, ct);
        if (snapshot == null || snapshot.ClientApp != "map-cloud-app" || snapshot.IsArchived || snapshot.CdsSessionId == null)
            return null;
        if (!ProjectScope.IsProject(snapshot.ConnectionId)) throw ProjectAccessDenied();
        var now = DateTime.UtcNow;
        var until = now.AddMinutes(3);
        var updates = Builders<InfraAgentSession>.Update;
        // 先与发送、停止、审批互斥，拿到加锁后的最新核验记录，避免旧页面重复回收。
        var available = Builders<InfraAgentSession>.Filter.Where(x => x.Id == id && x.UserId == userId
            && x.ConnectionId == snapshot.ConnectionId && x.CdsProjectId == snapshot.CdsProjectId
            && x.CdsSessionId == snapshot.CdsSessionId && x.ActiveMessageId == null && x.StartAttemptId == null
            && x.CleanupRequestedAt == null && x.PendingCdsSessionIds.Count == 0 && !x.ManualTakeoverEnabled && !x.IsArchived
            && x.Status == InfraAgentSessionStatuses.Idle && x.LastTurnStartedAt == snapshot.LastTurnStartedAt
            && (x.ProjectReviewUntil == null || x.ProjectReviewUntil < now));
        var s = await _db.InfraAgentSessions.FindOneAndUpdateAsync(available,
            updates.Set(x => x.ProjectReviewUntil, until),
            new FindOneAndUpdateOptions<InfraAgentSession> { ReturnDocument = ReturnDocument.After }, ct);
        if (s == null) throw DraftConflict("对话正在处理其他操作。请等本轮结束，刷新草稿后再回收。");
        var lease = Builders<InfraAgentSession>.Filter.Where(x => x.Id == id && x.UserId == userId
            && x.ProjectReviewUntil == until && x.CdsSessionId == s.CdsSessionId);
        async Task Save(InfraProjectRecovery? record)
        {
            var saved = await _db.InfraAgentSessions.UpdateOneAsync(lease, updates.Set(x => x.ProjectRecovery, record),
                cancellationToken: CancellationToken.None);
            if (saved.MatchedCount != 1) throw RecycleUnconfirmed();
        }
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(90));
            using var initial = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
            var connection = await GetActiveConnectionAsync(s, initial.Token);
            var target = RecycleTarget(_configuration, s, _connections.ReadPoolGrant(connection));
            var binding = BindingFor(s, connection, s.CdsSessionId)
                ?? throw ProjectAccessDenied();
            if (s.ProjectRevision == request.Revision || s.ProjectRecovery != null && s.ProjectRecovery.Revision != request.Revision)
                throw DraftConflict("这不是当前未提交的草稿，请刷新原对话后核对版本。");
            await CheckExclusivePoolAsync(s, initial.Token);
            var record = s.ProjectRecovery;
            if (record == null)
            {
                var before = await PoolRequest(s, target, false, initial.Token);
                var draft = await ReadProjectDraft(s, binding, initial.Token);
                CheckPoolDraft(before, draft.Container, draft.VolumeMounted, draft.PoolBusy, draft.ExecutionStatus,
                    request.Revision, ReviewId(binding, draft), draft.Files.Length, null);
                initial.Token.ThrowIfCancellationRequested();
                record = new() { Previous = before, Worker = draft.Container!, Revision = request.Revision,
                    RevisionSessionId = binding.Session };
                await Save(record);
                // 请求一旦发出，浏览器断开不代表 CDS 停止。只在 CDS 明确拒绝受理时允许再次发起。
                try { await PoolRequest(s, target, true, timeout.Token); }
                catch (InfraAgentSessionException ex) when (ex.ErrorCode == "project_pool_rejected")
                {
                    await Save(null);
                    throw;
                }
            }

            var current = await PoolRequest(s, target, false, timeout.Token);
            if (current == record.Previous) throw RecycleUnconfirmed();
            var restored = await ReadProjectDraft(s, binding, timeout.Token);
            CheckPoolDraft(current, restored.Container, restored.VolumeMounted, restored.PoolBusy, restored.ExecutionStatus,
                request.Revision, ReviewId(binding, restored), restored.Files.Length, record);
            record.Current = current;
            await Save(record);
            return new ProjectRecycleResult(record.Previous, current, record.Revision);
        }
        finally
        {
            await _db.InfraAgentSessions.UpdateOneAsync(lease, updates.Unset(x => x.ProjectReviewUntil),
                cancellationToken: CancellationToken.None);
        }
    }

    private async Task CheckRecoveredProjectAsync(InfraAgentSession session, ProjectBinding binding, CancellationToken ct)
    {
        if (!ProjectScope.IsProject(session.ConnectionId)) return;
        // 已领取本轮 ActiveMessageId 后检查其他会话的回收租约，覆盖同时发消息和回收的竞争窗口。
        var now = DateTime.UtcNow;
        if (await _db.InfraAgentSessions.Find(x => x.CdsProjectId == session.CdsProjectId && x.Id != session.Id
            && (x.ProjectReviewUntil >= now || x.ProjectRecovery != null && x.ProjectRecovery.Current == null)).AnyAsync(ct))
            throw DraftConflict("专用编程池正在核对工作区，请稍后再发送。");
        var s = await FindOwnedSessionAsync(session.UserId, session.Id, ct);
        if (s == null || s.ConnectionId != session.ConnectionId || s.CdsSessionId != binding.Session) throw ProjectAccessDenied();
        if (s.ProjectRecovery is not { } record) return;
        if (record.Current == null) throw RecycleUnconfirmed();
        var draft = await ReadProjectDraft(s, binding, ct);
        // 用户先批准再继续时，工作区应已切换到刚才批准的提交。
        var published = s.ProjectRevision == record.Revision && s.ProjectCommit == draft.Base && draft.Files.Length == 0;
        // 读取仍使用新会话，仅重算原快照的哈希时还原旧编号，其余范围、文件内容和差异必须相同。
        var original = binding with { Session = record.RevisionSessionId ?? binding.Session };
        CheckPoolDraft(record.Current, draft.Container, draft.VolumeMounted, draft.PoolBusy, draft.ExecutionStatus,
            record.Revision, ReviewId(original, draft), draft.Files.Length, record, published);
        var cleared = await _db.InfraAgentSessions.UpdateOneAsync(x => x.Id == s.Id && x.UserId == s.UserId
            && x.CdsSessionId == binding.Session && x.ActiveMessageId != null && x.ActiveMessageId == s.ActiveMessageId
            && x.ProjectRecovery != null && x.ProjectRecovery.Revision == record.Revision
            && x.ProjectRecovery.Current == record.Current, Builders<InfraAgentSession>.Update.Unset(x => x.ProjectRecovery),
            cancellationToken: ct);
        if (cleared.ModifiedCount != 1) throw RecycleUnconfirmed();
    }
}
