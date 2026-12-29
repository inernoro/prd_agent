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

    private static InfraAgentSessionException RecoveryPending(int? upstreamStatus = null) =>
        new("project_recycle_pending", "正在等待专用工作区并核对草稿，确认前已暂停修改与提交。", 409, upstreamStatus);

    // 首帧只证明已受理。成功仍须回读同一专用池、旧实例退役、工作卷与草稿。
    internal static string? AcceptedDeployment(string frame)
    {
        const string prefix = "event: deployment-run\ndata: ";
        if (!frame.StartsWith(prefix, StringComparison.Ordinal)) return null;
        using var doc = JsonDocument.Parse(frame[prefix.Length..]);
        var id = doc.RootElement.ValueKind == JsonValueKind.Object ? GetString(doc.RootElement, "runId") : null;
        return id != null && Regex.IsMatch(id, @"\Adr_[0-9a-f]{24}\z") ? id : null;
    }

    // 部署就绪不代表旧实例已删除。CDS 会在旧实例退役未完成时保留 retainedRuntimes。
    internal static string PoolContainer(string raw, string project, string branch, string profile)
        => ReadPool(raw, project, branch, profile, null).Container;

    internal sealed record PoolState(string Container, string? RunId = null, bool StoppedBeforeReplacement = false, bool QueueTimedOut = false);

    // CDS 在等待启动额度前已预约名称、端口和网络。只有明确超时、旧实例仍在服务、
    // 且这份预约明确没有创建容器时，才允许继续读旧草稿；不能据此认定已回收。
    private static bool IsUnstartedReservation(JsonElement branch, JsonElement service, JsonElement pending)
    {
        if (pending.ValueKind != JsonValueKind.Object
            || !service.TryGetProperty("servingRuntime", out var serving) || serving.ValueKind != JsonValueKind.Object
            || GetString(serving, "containerId") != GetString(service, "containerId")
            || GetString(service, "containerName") is not { Length: > 0 } name || GetString(serving, "containerName") != name
            || GetString(pending, "containerName") is not { } candidate
            || GetString(branch, "replacementNetwork") is not { Length: > 0 } network || GetString(pending, "networkName") != network
            || !pending.TryGetProperty("containerId", out var id) || id.ValueKind != JsonValueKind.Null
            || !pending.TryGetProperty("creationIssued", out var issued) || issued.ValueKind is not (JsonValueKind.Null or JsonValueKind.False)
            || !pending.TryGetProperty("runtimeKind", out var kind) || kind.ValueKind != JsonValueKind.Null
            || !pending.TryGetProperty("staticWeb", out var web) || web.ValueKind != JsonValueKind.Null)
            return false;
        var prefix = name[..Math.Min(name.Length, 92)] + "-r-";
        return candidate.StartsWith(prefix, StringComparison.Ordinal)
            && Regex.IsMatch(candidate[prefix.Length..], @"\A[0-9a-f]{32}\z");
    }

    private static bool DedicatedService(JsonElement b, string project, string branch, string profile, out JsonElement service)
    {
        service = default;
        return b.ValueKind == JsonValueKind.Object && GetString(b, "projectId") == project && GetString(b, "id") == branch
            && GetString(b, "branch") == "cds-managed-runtime" && GetString(b, "githubCommitSha") == "cds-managed-runtime"
            && b.TryGetProperty("services", out var services) && services.ValueKind == JsonValueKind.Object
            && services.EnumerateObject().Count() == 1 && services.TryGetProperty(profile, out service)
            && service.ValueKind == JsonValueKind.Object && GetString(service, "profileId") == profile;
    }

    internal static PoolState ReadPool(string raw, string project, string branch, string profile, InfraProjectRecovery? recovery)
    {
        using var doc = JsonDocument.Parse(raw);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("branch", out var b)
            || !DedicatedService(b, project, branch, profile, out var service))
            throw DraftConflict("未能确认这是该项目独享的单服务编程池。请管理员核对原连接与服务。");
        var container = GetString(service, "containerId");
        var hasDeployment = b.TryGetProperty("previewDeployment", out var deployment) && deployment.ValueKind == JsonValueKind.Object;
        var state = hasDeployment ? GetString(deployment, "status") : null;
        var runId = hasDeployment ? GetString(deployment, "id") : null;
        if (GetBool(b, "deleting") || recovery?.DeploymentRunId != null && recovery.DeploymentRunId != runId)
            throw RecycleUnconfirmed();
        if (recovery != null && state is "pending" or "queued" or "preparing" or "building" or "starting" or "verifying")
            throw RecoveryPending();
        var stopped = state is "failed" or "cancelled" && runId != null && Regex.IsMatch(runId, @"\Adr_[0-9a-f]{24}\z")
            && GetString(b, "lastDeploymentRunId") == runId;
        var timedOut = stopped && state == "failed" && GetString(service, "errorMessage") == "部署阶段等待超时，旧服务保持可用";
        var hasPending = service.TryGetProperty("pendingRuntime", out var pending) && pending.ValueKind != JsonValueKind.Null;
        // CDS 启动超时时可以保留旧实例。只有后面实际读回同一工作卷和草稿，才能解除保护。
        if ((GetString(b, "status") != "running" && !(stopped && GetString(b, "status") == "error"))
            || (GetString(service, "status") != "running" && !(stopped && GetString(service, "status") == "error"))
            || !Regex.IsMatch(container ?? "", @"\A[a-f0-9]{64}\z")
            || hasPending && !(timedOut && IsUnstartedReservation(b, service, pending))
            || service.TryGetProperty("servingRuntime", out var serving) && serving.ValueKind != JsonValueKind.Null
                && (serving.ValueKind != JsonValueKind.Object || GetString(serving, "containerId") != container)
            || service.TryGetProperty("retainedRuntimes", out var retained)
                && (retained.ValueKind != JsonValueKind.Array || retained.GetArrayLength() != 0)
            || hasDeployment && state != "running" && !stopped)
            throw recovery == null ? DraftConflict("编程池尚未就绪或旧实例仍在清理，请稍后在原对话重新核对。") : RecoveryPending();
        return new(container![..12], runId, stopped, timedOut);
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

    internal static void CheckPoolRejection(int status, ProjectReceipt receipt, bool deploy, InfraProjectRecovery? recovery)
    {
        // 回收已受理后，CDS 状态查询偶尔返回空白 400。沿用有时限的只读核对，不重发回收。
        if (!deploy && receipt.Missing)
        {
            if (recovery is { Current: null, DeploymentRunId: { } run } && Regex.IsMatch(run, @"\Adr_[0-9a-f]{24}\z"))
                throw RecoveryPending(status);
            if (recovery == null)
                throw new InfraAgentSessionException("project_pool_no_response",
                    "暂时无法核对专用容器状态，未发起回收。请稍后在原对话重试。", 503, status);
        }

        if (status is 400 or 401 or 403 or 404 or 409 or 422 or 429)
        {
            throw new InfraAgentSessionException("project_pool_rejected", status switch
            {
                400 when receipt.Missing => "没有收到容器操作的回执。请先刷新原对话，核对容器和草稿状态。",
                401 or 403 => "CDS 拒绝了项目凭证，请管理员核对该项目的读取与部署权限。",
                429 => "CDS 请求过于频繁，请稍后重试。",
                409 => "CDS 暂时无法部署此服务，请核对正在进行的操作后重试。",
                _ => "CDS 未接受该项目的容器操作，请管理员检查分支与服务配置。"
            }, status == 429 ? 429 : 409, status);
        }
    }

    private async Task<PoolState> PoolRequest(InfraAgentSession s, (Uri Branch, string Profile, string Key) target,
        bool deploy, CancellationToken ct, InfraProjectRecovery? recovery = null)
    {
        // 仅在回收前的只读检查退避。部署请求不重放，已受理的部署由原回执驱动状态核对。
        for (var attempt = 0; ; attempt++)
        {
            try { return await PoolAttempt(s, target, deploy, ct, recovery, attempt); }
            catch (InfraAgentSessionException ex) when (!deploy && recovery == null
                && ex.ErrorCode == "project_pool_no_response" && ProjectRetryDelayMs(attempt) > 0)
            {
                await Task.Delay(ProjectRetryDelayMs(attempt), ct);
            }
        }
    }

    private async Task<PoolState> PoolAttempt(InfraAgentSession s, (Uri Branch, string Profile, string Key) target,
        bool deploy, CancellationToken ct, InfraProjectRecovery? recovery, int attempt)
    {
        var url = deploy ? new Uri(target.Branch.AbsoluteUri + "/deploy/" + target.Profile + "?force=1") : target.Branch;
        using var req = new HttpRequestMessage(deploy ? HttpMethod.Post : HttpMethod.Get, url);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", target.Key);
        if (deploy) req.Content = JsonContent.Create(new { });
        if (attempt > 0) req.Headers.ConnectionClose = true;
        ProjectReceipt? receipt = null;
        var started = DateTime.UtcNow;
        var raw = "";
        int? status = null;
        var result = "unconfirmed";
        try
        {
            using var response = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
            status = (int)response.StatusCode;
            if (deploy && response.IsSuccessStatusCode && response.Content.Headers.ContentType?.MediaType == "text/event-stream")
            {
                using var reader = new StreamReader(await response.Content.ReadAsStreamAsync(ct));
                // 部署由 CDS 持有。拿到回执即可结束浏览器请求，排队期间不占用长连接。
                var lines = new List<string>();
                while (await reader.ReadLineAsync(ct) is { } line)
                {
                    if (line.Length > 65536 || lines.Count > 64) throw RecycleUnconfirmed();
                    if (line.Length > 0) { lines.Add(line); continue; }
                    raw = string.Join('\n', lines);
                    lines.Clear();
                    if (AcceptedDeployment(raw) is { } accepted)
                    {
                        receipt = ProjectReceipt.Observe(response, raw);
                        result = "accepted/" + accepted;
                        return new("", accepted);
                    }
                    if (raw.StartsWith("event: complete\n", StringComparison.Ordinal)) break;
                }
            }
            else raw = await response.Content.ReadAsStringAsync(ct);
            receipt = ProjectReceipt.Observe(response, raw);
            CheckPoolRejection(status.Value, receipt, deploy, recovery);
            if (!response.IsSuccessStatusCode || deploy && !RecycleCompleted(raw)) throw RecycleUnconfirmed();
            if (deploy) { result = "deployed"; return new(""); }
            var pool = ReadPool(raw, s.CdsProjectId, target.Branch.Segments.Last(), target.Profile, recovery);
            result = (pool.StoppedBeforeReplacement ? "failed/" : "running/") + pool.Container;
            return pool;
        }
        catch (InfraAgentSessionException ex)
        {
            result = ex.ErrorCode;
            throw;
        }
        catch (Exception ex) when (ex is JsonException or HttpRequestException or OperationCanceledException)
        {
            result = ex.GetType().Name;
            throw deploy ? RecycleUnconfirmed() : DraftConflict("暂时无法从 CDS 核对项目容器，请稍后重试。");
        }
        finally
        {
            await DocumentOperation(s, deploy ? "pool/deploy" : "pool/inspect", started, status, raw, result,
                recovery?.DeploymentRunId, new { attempt = attempt + 1, receipt });
        }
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
        string userId, string id, ProjectApproval request, CancellationToken ct, bool checkOnly = false)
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
        if (s == null) throw checkOnly ? RecoveryPending() : DraftConflict("对话正在处理其他操作。请等本轮结束，刷新草稿后再回收。");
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
            if (record == null && checkOnly)
                throw new InfraAgentSessionException("project_recycle_absent", "没有待核对的回收，请刷新原对话查看草稿。", 409);
            if (record == null)
            {
                var before = (await PoolRequest(s, target, false, initial.Token)).Container;
                var draft = await ReadProjectDraft(s, binding, initial.Token);
                CheckPoolDraft(before, draft.Container, draft.VolumeMounted, draft.PoolBusy, draft.ExecutionStatus,
                    request.Revision, ReviewId(binding, draft), draft.Files.Length, null);
                // 回收前强制从对象存储读回，不接受浏览器、内存缓存或仅上传成功的回执。
                await RequireRecoveryCopyAsync(s, binding, draft, initial.Token);
                initial.Token.ThrowIfCancellationRequested();
                record = new() { Previous = before, Worker = draft.Container!, Revision = request.Revision,
                    RevisionSessionId = binding.Session };
                await Save(record);
                // 请求一旦发出，浏览器断开不代表 CDS 停止。只在 CDS 明确拒绝受理时允许再次发起。
                try
                {
                    var accepted = await PoolRequest(s, target, true, timeout.Token);
                    if (accepted.RunId != null)
                    {
                        record.DeploymentRunId = accepted.RunId;
                        await Save(record);
                        throw RecoveryPending();
                    }
                }
                catch (InfraAgentSessionException ex) when (ex.ErrorCode == "project_pool_rejected")
                {
                    await Save(null);
                    throw;
                }
            }

            var pool = await PoolRequest(s, target, false, timeout.Token, record);
            var current = pool.Container;
            if (pool.StoppedBeforeReplacement)
            {
                if (record.Current != null || current != record.Previous) throw RecycleUnconfirmed();
                var original = await ReadProjectDraft(s, binding, timeout.Token);
                if (original.Container != record.Worker) throw RecycleUnconfirmed();
                CheckPoolDraft(current, original.Container, original.VolumeMounted, original.PoolBusy, original.ExecutionStatus,
                    request.Revision, ReviewId(binding, original), original.Files.Length, null);
                await Save(null);
                if (pool.QueueTimedOut)
                    throw new InfraAgentSessionException("project_recycle_queue_timeout",
                        "CDS 启动排队超时，容器未更换。原草稿已核对，可以继续编辑或稍后重试回收。", 409);
                throw new InfraAgentSessionException("project_recycle_not_replaced",
                    "专用容器未能更换，已核对原容器和草稿。可以继续编辑，或稍后重新发起回收。", 409);
            }
            if (current == record.Previous) throw RecycleUnconfirmed();
            var restored = await ReadProjectDraft(s, binding, timeout.Token);
            CheckPoolDraft(current, restored.Container, restored.VolumeMounted, restored.PoolBusy, restored.ExecutionStatus,
                request.Revision, ReviewId(binding, restored), restored.Files.Length, record);
            record.Current = current;
            await Save(record);
            // 复用刚从新容器核验过的工作卷。返回文件前再次确认同一租约、项目授权和已保存版本。
            var receipt = new ProjectRecycleResult(record.Previous, current, record.Revision);
            var owner = await _db.InfraAgentSessions.Find(lease).FirstOrDefaultAsync(timeout.Token);
            if (owner?.DraftCheckpoint is not { } copy || !IsCurrentDraft(owner, copy)
                || owner.ProjectRecovery?.Current != current || copy.Revision != record.Revision
                || BindingFor(owner, await GetActiveConnectionAsync(owner, timeout.Token), owner.CdsSessionId) != binding)
                return receipt;
            var view = DraftView(owner, binding, restored, null, null) with { SavedAt = copy.SavedAt };
            return receipt with { Draft = view };
        }
        finally
        {
            await _db.InfraAgentSessions.UpdateOneAsync(lease, updates.Unset(x => x.ProjectReviewUntil),
                cancellationToken: CancellationToken.None);
        }
    }

    internal static async Task CheckContinuedProjectAsync(InfraAgentSession session, Func<Task<bool>> readMountedDraft)
    {
        // 首轮准备时也已有远端会话和启动时间。受控回收仍走下方原有的容器和草稿版本核对。
        if (!ProjectScope.IsProject(session.ConnectionId) || session.ClientApp != "map-cloud-app"
            || session.ProjectRecovery != null || (string.IsNullOrWhiteSpace(session.LastCompletedMessageId)
                && string.IsNullOrWhiteSpace(session.ProjectCommit))) return;
        // 新挂载的空卷没有旧卷上的就绪标记。原草稿不存在或读取失败时不能继续绑定、授权或重新克隆。
        if (!await readMountedDraft()) throw DraftConflict("未确认原工作区，已暂停修改。请管理员恢复原项目工作卷后重试。");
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
        await CheckContinuedProjectAsync(s, async () =>
        {
            var current = await ReadProjectDraft(s, binding, ct);
            return current.VolumeMounted && (current.ExecutionStatus == "failed"
                || MatchesLastSavedDraft(s, ReviewId(binding, current)));
        });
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
