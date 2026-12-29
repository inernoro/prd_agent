using System.Diagnostics;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using ProjectScope = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.ProjectScope;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.GitHub;
using PrdAgent.Infrastructure.Services.InfraConnections;

namespace PrdAgent.Infrastructure.Services.InfraAgentSessions;

public partial class InfraAgentSessionService
{
    private readonly GitHubUserConnectionService? _gitHubConnections;

    internal static InfraAgentSessionException PublishFailure(int? status) => status switch
    {
        401 => new("PROJECT_GITHUB_AUTH", "GitHub 授权失效，未提交。草稿已保留，请重新连接 GitHub 后再批准。", 409),
        403 or 404 => new("PROJECT_GITHUB_ACCESS", "GitHub 拒绝了提交，草稿已保留。请检查仓库写入权限和分支保护规则。", 409),
        429 => new("PROJECT_GITHUB_LIMIT", "GitHub 请求过于频繁，草稿已保留。请稍后再批准。", 429),
        _ => new("PROJECT_GITHUB_UNCONFIRMED", "尚未确认 GitHub 提交结果。草稿已保留，请先核对分支记录。", 409)
    };

    private async Task<string> ProjectPublisherToken(InfraAgentSession session, CancellationToken ct)
    {
        // 在审批锁内按项目所有者取现有 OAuth 授权。拒绝借用系统凭据、工作容器凭据或其他用户的令牌。
        if (!ProjectScope.IsProject(session.ConnectionId))
            return _configuration?[ProjectScope.Legacy + "GitHubToken"]
                ?? throw DraftConflict("尚未配置分支提交凭据，草稿已保留。");
        if (_gitHubConnections == null || ProjectScope.Find(_configuration, session.ConnectionId, session.UserId) == null)
            throw ProjectAccessDenied();
        try { return await _gitHubConnections.ResolveTokenAsync(session.UserId, ct); }
        catch (GitHubException) { throw PublishFailure(401); }
    }

    private static InfraAgentSessionException ProjectAccessDenied() =>
        new("project_draft_forbidden", "项目授权或开发配置已变更。草稿已保留，请管理员核对原项目、分支和模型。", 403);

    private string ProjectConfig(InfraAgentSession session) =>
        !ProjectScope.IsProject(session.ConnectionId) ? ProjectScope.Legacy
            : ProjectScope.Find(_configuration, session.ConnectionId, session.UserId)?.Prefix ?? throw ProjectAccessDenied();

    internal static void ValidateProjectSession(IConfiguration? config, InfraConnection connection, InfraAgentSession session)
    {
        if (!ProjectScope.IsProject(connection.Id)) return;
        var scope = ProjectScope.Find(config, connection.Id, session.UserId);
        var project = InfraConnectionService.CodeProject.Resolve(config, connection);
        if (scope == null || project == null || session.UserId != connection.CreatedByUserId
            || session.ConnectionId != connection.Id || session.CdsProjectId != connection.ProjectId
            || session.ClientApp != "map-cloud-app" || session.Runtime != InfraAgentRuntimes.ClaudeSdk
            || session.RuntimeProfileId != scope.ProfileId || session.ToolPolicy != InfraAgentToolPolicies.CodeWritableConfirm
            || session.WorkspaceRoot != null || session.HookProfileId != null
            || session.GitRepository != project.Repo || session.GitRef != project.Ref)
            throw ProjectAccessDenied();
    }

    private sealed record ProjectBinding(string Session, string Scope, string Repository, string Branch,
        string? Commit = null, string? Digest = null,
        [property: System.Text.Json.Serialization.JsonIgnore] bool HasPoolAccess = false);
    private sealed record DraftFile(string Path, string Text, string Diff);
    private sealed record WorkerDraft(string Base, string Digest, DraftFile[] Files,
        string? Executor = null, string? Model = null, string? ExecutionId = null, string? ExecutionStatus = null,
        string? SdkVersion = null, string? Container = null, bool VolumeMounted = false, bool? PoolBusy = null);
    private static readonly JsonSerializerOptions ProjectJson = new(JsonSerializerDefaults.Web);
    private static InfraAgentSessionException DraftConflict(string reason) =>
        new("project_draft_conflict", reason, StatusCodes.Status409Conflict);

    private ProjectBinding? BindingFor(InfraAgentSession session, InfraConnection connection, string? remote)
    {
        if (session.ClientApp != "map-cloud-app" || string.IsNullOrEmpty(_configuration?[ProjectConfig(session) + "WorkerUrl"]))
            return null;
        var project = InfraConnectionService.CodeProject.Resolve(_configuration, connection);
        if (project == null) return null;
        if (session.UserId != _configuration![ProjectConfig(session) + "DeveloperUserId"]
            || (!ProjectScope.IsProject(session.ConnectionId) && session.ConnectionId != _configuration[ProjectConfig(session) + "ConnectionId"])
            || session.ToolPolicy != InfraAgentToolPolicies.CodeWritableConfirm
            || remote == null || session.GitRepository != project.Repo || session.GitRef != project.Ref
            || !project.Ref.StartsWith("codex/", StringComparison.Ordinal))
            throw new InfraAgentSessionException("project_draft_forbidden",
                "此对话没有该开发分支的修改权限。请使用原连接和已授权的分支。", 403);
        var scope = Hash(JsonSerializer.Serialize(new[] { connection.Id, project.Id, session.UserId,
            session.Id, project.Repo, project.Ref }));
        return new(remote, scope, project.Repo, project.Ref, HasPoolAccess:
            ProjectScope.IsProject(connection.Id) && !string.IsNullOrEmpty(_connections.ReadPoolGrant(connection)));
    }

    private static string Hash(string content) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(content))).ToLowerInvariant();

    private static Uri SecureOrigin(string? origin) =>
        Uri.TryCreate(origin, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps
        && uri.AbsolutePath == "/" && uri.Query == "" && uri.Fragment == "" && uri.UserInfo == ""
            ? uri : throw DraftConflict("项目连接配置不完整，请联系管理员检查专用编程池。");

    private async Task DocumentOperation(InfraAgentSession session, string action, DateTime start, int? status,
        string raw, string result, string? upstreamId = null, object? dispatch = null)
    {
        // 只保留返回中允许展示的字段。草稿内容、原始文件、凭证不写入事件。
        string? code = null, revision = null;
        object? run = null;
        int? count = null;
        try
        {
            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;
            if (root.ValueKind == JsonValueKind.Object)
            {
                revision = GetString(root, "base");
                if (GetString(root, "executor") is "codex" or "claude")
                {
                    string? Field(string key) => GetString(root, key) is { } value
                        && Regex.IsMatch(value, @"\A[\w./:-]{1,160}\z") ? value : null;
                    run = new { executor = Field("executor"), model = Field("model"), id = Field("executionId"),
                        state = Field("executionStatus"), sdk = Field("sdkVersion"), messageHash = Field("messageHash") };
                }
                if (root.TryGetProperty("files", out var files) && files.ValueKind == JsonValueKind.Array)
                    count = files.GetArrayLength();
                if (root.TryGetProperty("errors", out var errors) && errors.ValueKind == JsonValueKind.Array
                    && errors.GetArrayLength() > 0 && errors[0].ValueKind == JsonValueKind.Object)
                    code = GetString(errors[0], "type");
                if (root.TryGetProperty("data", out var data) && data.ValueKind == JsonValueKind.Object
                    && data.TryGetProperty("createCommitOnBranch", out var pushed) && pushed.ValueKind == JsonValueKind.Object
                    && pushed.TryGetProperty("commit", out var commit) && commit.ValueKind == JsonValueKind.Object)
                    revision = GetString(commit, "oid");
            }
        }
        catch (JsonException) { }
        var evidence = new { source = "project-review", action, start, durationMs = (DateTime.UtcNow-start).TotalMilliseconds,
            status, result, upstreamId, dispatch, size = Encoding.UTF8.GetByteCount(raw), responseHash = Hash(raw), count,
            revision = Regex.IsMatch(revision ?? "", "^[a-f0-9]{40}$") ? revision : null,
            code = Regex.IsMatch(code ?? "", "^[A-Za-z_]{1,50}$") ? code : null,
            session.UserId, session.GitRepository, session.GitRef, run };
        await AppendRawEventAsync(session.Id, await NextEventSeqAsync(session.Id, CancellationToken.None),
            InfraAgentEventTypes.Log, JsonSerializer.Serialize(evidence), CancellationToken.None);
    }

    private async Task<string> WorkerCall(InfraAgentSession session, ProjectBinding binding, string action, CancellationToken ct,
        object? payload = null)
    {
        var origin = SecureOrigin(_configuration![ProjectConfig(session) + "WorkerUrl"]);
        var credential = ProjectScope.IsProject(session.ConnectionId)
            ? _connections.ReadProjectToken(await GetActiveConnectionAsync(session, ct), worker: true)
            : _configuration[ProjectScope.Legacy + "WorkerToken"];
        if (credential is not { Length: >= 32 }) throw DraftConflict("编程池未完成配对，请联系管理员。");
        using var req = new HttpRequestMessage(HttpMethod.Post, new Uri(origin, "v1/project/" + action));
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
        req.Content = JsonContent.Create(payload ?? binding);
        var start = DateTime.UtcNow;
        int? status = null;
        var raw = "";
        var result = "unavailable";
        try
        {
            using var res = await _http.SendAsync(req, ct);
            status = (int)res.StatusCode;
            raw = await res.Content.ReadAsStringAsync(ct);
            if (action == "draft" && DraftAccessFailure(status.Value) is { } denied)
            {
                result = denied.ErrorCode;
                throw denied;
            }
            if (action == "sync-base" && !res.IsSuccessStatusCode)
            {
                var failure = SyncBaseFailure(status);
                result = failure.ErrorCode;
                throw failure;
            }
            if (!res.IsSuccessStatusCode)
                throw DraftConflict(status == 409 ? "工作区或版本已变化，请刷新草稿后重试。"
                    : "暂时无法读取原工作区，请等待专用编程池恢复后重试。");
            using var doc = JsonDocument.Parse(raw);
            if (action == "sync-base" && (doc.RootElement.ValueKind != JsonValueKind.Object
                || doc.RootElement.TryGetProperty("error", out _)
                || !Regex.IsMatch(GetString(doc.RootElement, "base") ?? "", @"\A[a-f0-9]{40}\z")))
                throw new JsonException();
            if (action == "bind" && (!doc.RootElement.TryGetProperty("bound", out var ok) || ok.ValueKind != JsonValueKind.True)
                || action == "published" && GetString(doc.RootElement, "base") != binding.Commit)
                throw new JsonException();
            if (action == "prepare" && (payload is not NativeRequest prepared
                || !MatchesPreparation(doc.RootElement, prepared.Executor, prepared.Model, prepared.MessageHash)))
                throw new JsonException();
            result = "confirmed";
            return raw;
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or JsonException or IOException)
        {
            result = ex.GetType().Name;
            if (action == "sync-base") throw SyncBaseFailure(null);
            if (action == "draft")
            {
                ct.ThrowIfCancellationRequested();
                if (status == null && ex is HttpRequestException or OperationCanceledException or IOException)
                    throw WorkspaceUnavailable(null);
            }
            throw DraftConflict("编程池暂时无法确认草稿状态，请稍后刷新原对话。");
        }
        finally { await DocumentOperation(session, "worker/" + action, start, status, raw, result); }
    }

    internal static bool IsReviewableProjectFile(string path) =>
        Regex.IsMatch(path, @"\A[a-zA-Z0-9_][a-zA-Z0-9_.@/ -]{0,239}\.(html|css|tsx?|jsx?|vue|md|cs|py)\z")
        && !path.Split('/').Any(part => part.Length == 0 || part.StartsWith('.') || part is "node_modules" or "bin" or "obj")
        && !path.StartsWith("scripts/", StringComparison.Ordinal);

    // 只在原会话所有者已经获准核对的同一份草稿中提供页面，不从差异反推源码。
    internal static ProjectFileChange ForReview(string path, string diff, string text) =>
        new(path, diff, path.EndsWith(".html", StringComparison.Ordinal) && IsReviewableProjectFile(path) ? text : null);

    private async Task<WorkerDraft> ReadProjectDraft(InfraAgentSession s, ProjectBinding binding, CancellationToken ct)
    {
        var raw = await WorkerCall(s, binding, "draft", ct);
        WorkerDraft? draft;
        try { draft = JsonSerializer.Deserialize<WorkerDraft>(raw, ProjectJson); }
        catch (JsonException) { draft = null; }
        return ValidateDraft(draft);
    }

    private static WorkerDraft ValidateDraft(WorkerDraft? draft)
    {
        if (draft?.Files == null || !Regex.IsMatch(draft.Base ?? "", "^[a-f0-9]{40}$")
            || draft.Files.Length > 12 || draft.Files.Any(f => f is null || f.Path is null || !IsReviewableProjectFile(f.Path)
                || f.Text == null || f.Text.Contains('\0') || string.IsNullOrEmpty(f.Diff))
            || draft.Files.Select(f => f.Path).Distinct(StringComparer.OrdinalIgnoreCase).Count() != draft.Files.Length
            || draft.Files.Sum(f => Encoding.UTF8.GetByteCount(f.Text)) > 262144
            || draft.Digest != Hash(draft.Base + string.Concat(draft.Files.Select(f => "\0" + f.Path + "\0" + f.Text))))
            throw DraftConflict("无法核对所有文件，请检查工作区内容后重试。");
        return draft;
    }

    private static string ReviewId(ProjectBinding b, WorkerDraft d) =>
        Hash(b.Scope + b.Session + d.Digest + JsonSerializer.Serialize(d.Files.Select(f => f.Diff)));

    // 已终止的一轮只允许查看原工作卷。新消息仍由 StartAsync 重新连回原项目。
    internal static bool CanReadFailedProject(InfraAgentSession s) =>
        s.Status == InfraAgentSessionStatuses.Failed && CanReadQuietProject(s);

    private static bool CanReadQuietProject(InfraAgentSession s) =>
        s.ClientApp == "map-cloud-app"
        && ProjectScope.IsProject(s.ConnectionId) && !string.IsNullOrWhiteSpace(s.CdsSessionId)
        && !s.IsArchived && !s.ManualTakeoverEnabled && s.ActiveMessageId == null && s.CurrentRuntimeRunId == null
        && s.StartAttemptId == null && s.CleanupRequestedAt == null && s.PendingCdsSessionIds.Count == 0
        && s.ProjectRecovery is not { Current: null };

    internal static bool CanApproveExecution(string? status) => status is null or "completed";

    // 续改组件或样式时，GitHub 的同基线增量提交不会再次包含入口。
    // 仅沿用本次会话、同一基线、唯一且未被改写的应用入口。分支同步后不推断入口。
    internal static bool CanReuseApplicationPage(InfraAgentSession s, string revisionBase, IEnumerable<string> changed)
        => !string.IsNullOrEmpty(revisionBase) && s.ProjectCommit == revisionBase && s.ProjectApprovedPages is [var page]
            && IsApplicationPage(page.Path) && ProjectPagePath([page.Path]) == s.ProjectPreviewPath
            && changed.All(path => IsReviewableProjectFile(path) && (page.Path.StartsWith("public/", StringComparison.Ordinal)
                ? (path.StartsWith("public/", StringComparison.Ordinal) && Path.GetExtension(path) is ".js" or ".css")
                    || (path.StartsWith("tests/", StringComparison.Ordinal) && path.EndsWith(".test.js", StringComparison.Ordinal))
                : path.StartsWith("prd-admin/src/", StringComparison.Ordinal)
                    && Path.GetExtension(path) is ".tsx" or ".ts" or ".jsx" or ".js" or ".css" or ".vue"));

    private static ProjectApprovedPage[] ApprovedPages(InfraAgentSession s, WorkerDraft draft) =>
        CanReuseApplicationPage(s, draft.Base, draft.Files.Select(f => f.Path)) ? s.ProjectApprovedPages! :
        draft.Files.Select(f => ForReview(f.Path, string.Empty, f.Text))
            .Where(f => !string.IsNullOrWhiteSpace(f.PreviewHtml))
            .Select(f => new ProjectApprovedPage(f.Path, f.PreviewHtml!)).ToArray();

    private ProjectDraftView DraftView(InfraAgentSession s, ProjectBinding binding, WorkerDraft draft,
        string? commit, string? preview, string? warning = null)
    {
        var prefix = ProjectConfig(s);
        var dedicated = ProjectScope.IsProject(s.ConnectionId);
        var executors = dedicated && draft.VolumeMounted ? ConfiguredExecutors(_configuration!, prefix) : [];
        var recovering = s.ProjectRecovery is { Current: null };
        var canRecycle = s.Status == InfraAgentSessionStatuses.Idle && dedicated && draft.VolumeMounted && draft.PoolBusy is false
            && (recovering || draft.ExecutionStatus == "completed") && draft.Files.Length > 0 && s.ProjectRecovery?.Current == null
            && !string.IsNullOrEmpty(_configuration![prefix + "PoolBranchId"])
            && !string.IsNullOrEmpty(_configuration[prefix + "PoolProfileId"])
            && (binding.HasPoolAccess || !string.IsNullOrEmpty(_configuration[prefix + "PoolDeployKey"]));
        var restored = commit != null && draft.Files.Length == 0 && commit == s.ProjectCommit && draft.Base == commit;
        var revision = restored && s.ProjectRevision != null ? s.ProjectRevision : ReviewId(binding, draft);
        var pages = !dedicated || commit == null ? null : restored ? s.ProjectApprovedPages : ApprovedPages(s, draft);
        // GitHub 确认提交时，CDS 可能仍在提供上一版。单页作品等线上内容核对成功后再给直达链接。
        var verifyPreview = pages != null && ProjectPagePath(pages.Select(f => f.Path)) != null;
        return new(binding.Branch, draft.Base, revision,
            commit == null ? draft.Files.Select(f => ForReview(f.Path, f.Diff, f.Text)).ToArray() : [],
            commit, commit != null && !verifyPreview ? preview : null, warning, executors, draft.Executor, draft.Model,
            draft.ExecutionId, draft.ExecutionStatus, draft.SdkVersion, draft.Container, draft.VolumeMounted,
            canRecycle, recovering, commit == null && CanSyncBase(s, draft, revision), pages, verifyPreview);
    }

    // 仅查看允许在当前用户和原绑定下读取历史快照。审批、视频取稿等业务操作必须读取真实工作卷。
    public Task<ProjectDraftView?> InspectProjectDraftAsync(string userId, string id, CancellationToken ct) =>
        ReviewDraftAsync(userId, id, null, allowSnapshot: true, ct);

    public Task<ProjectDraftView?> OpenProjectDraftAsync(string userId, string id, CancellationToken ct) =>
        ReviewDraftAsync(userId, id, null, allowSnapshot: true, ct, preferSaved: true);

    public Task<ProjectDraftView?> ProjectDraftAsync(string userId, string id, ProjectApproval? approval, CancellationToken ct) =>
        ReviewDraftAsync(userId, id, approval, allowSnapshot: false, ct);

    private async Task<ProjectDraftView?> ReviewDraftAsync(string userId, string id, ProjectApproval? approval,
        bool allowSnapshot, CancellationToken ct, bool preferSaved = false)
    {
        var s = await FindOwnedSessionAsync(userId, id, ct);
        if (s is null)
            throw new InfraAgentSessionException(InfraAgentSessionErrorCodes.SessionNotFound,
                "找不到这条对话，请从自己的项目列表重新打开。", StatusCodes.Status404NotFound);
        if (s.ClientApp != "map-cloud-app" || s.IsArchived || s.CdsSessionId == null) return null;
        var binding = BindingFor(s, await GetActiveConnectionAsync(s, ct), s.CdsSessionId);
        if (binding == null) return null;
        var failedRead = approval == null && CanReadFailedProject(s);
        if (s.ActiveMessageId != null || s.Status != InfraAgentSessionStatuses.Idle && !failedRead)
            throw DraftConflict("请等待这一轮修改完成，再核对草稿。");
        var prefix = ProjectConfig(s);
        var origin = SecureOrigin(_configuration![prefix + "PreviewUrl"]);
        if (allowSnapshot && approval == null && (preferSaved || s.ProjectRecovery is { Current: null })
            && await SavedViewAsync(s, binding, ct) is { } saved) return saved;
        // 换容器时工作区可能短暂离线。保留核对入口，不依赖尚未就绪的实例返回草稿。
        if (approval == null && s.ProjectRecovery is { Current: null } recovering && ProjectScope.IsProject(s.ConnectionId))
            return new(binding.Branch, "", recovering.Revision, [], null, null, null, CanRecycle: true, Recovering: true);
        WorkerDraft draft;
        try { draft = await ReadProjectDraft(s, binding, ct); }
        catch (InfraAgentSessionException ex) when (allowSnapshot && approval == null && CanInspectOffline(s)
            && ex.ErrorCode == "project_workspace_unavailable" && !ct.IsCancellationRequested)
        {
            if (await SavedViewAsync(s, binding, ct) is { } copy)
                return copy with { WorkspaceUnavailable = true, Warning = "工作区暂时离线，可先查看和下载已保存的改动。" };
            return await InspectOfflineAsync(s, binding, ex.UpstreamStatus, ct);
        }
        var revision = ReviewId(binding, draft);
        if (s.DraftCheckpoint is { } prior && IsCurrentDraft(s, prior) && revision != prior.Revision)
        {
            const string message = "当前工作区与已保存的改动不一致，已暂停修改和提交。请先下载已保存的文件，再核对工作区。";
            if (allowSnapshot && approval == null && await SavedViewAsync(s, binding, ct) is { } retained)
                return retained with { WorkspaceUnavailable = true, Warning = message };
            throw DraftConflict(message);
        }
        var previewPath = draft.Files.Length == 0 ? s.ProjectPreviewPath : ProjectPagePath(ApprovedPages(s, draft).Select(x => x.Path));
        var preview = ProjectPreview(origin, previewPath);
        ProjectDraftView View(string? commit, string? warning = null) => DraftView(s, binding, draft, commit, preview, warning);
        if (approval == null)
        {
            var view = View(draft.Files.Length == 0 && draft.Base == s.ProjectCommit ? draft.Base : null);
            return allowSnapshot ? await CaptureDraftAsync(s, binding, draft, view, ct) : view;
        }
        if (!CanApproveExecution(draft.ExecutionStatus))
            throw DraftConflict("上一轮修改没有完成。请在原对话继续修改，完成后再查看改动并提交。");
        if (s.ProjectRecovery is { Current: null } || draft.PoolBusy == true)
            throw DraftConflict("正在恢复工作区或修改文件，请稍后刷新草稿再批准。");
        if (draft.Files.Length == 0 || revision != approval.Revision)
            throw DraftConflict("草稿已经变化，请重新核对改动后再批准。");

        var now = DateTime.UtcNow;
        var until = now.AddMinutes(3);
        var claim = await _db.InfraAgentSessions.UpdateOneAsync(x => x.Id == id && x.UserId == userId
            && x.CdsSessionId == s.CdsSessionId && x.ActiveMessageId == null && !x.IsArchived
            && x.UpdatedAt == s.UpdatedAt && x.ProjectRevision == s.ProjectRevision && x.ProjectCommit == s.ProjectCommit
            && x.Status == InfraAgentSessionStatuses.Idle && x.LastTurnStartedAt == s.LastTurnStartedAt
            && (x.ProjectRecovery == null || x.ProjectRecovery.Current != null)
            && (x.ProjectReviewUntil == null || x.ProjectReviewUntil < now),
            Builders<InfraAgentSession>.Update.Set(x => x.ProjectReviewUntil, until), cancellationToken: ct);
        if (claim.ModifiedCount != 1) throw DraftConflict("对话已有新操作，请刷新草稿后再批准。");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(65));
        try
        {
            await DocumentOperation(s, "approval/" + revision, now, null, "", "approved");
            var commit = s.ProjectCommit != null && s.ProjectRevision == revision
                ? s.ProjectCommit : await PublishProject(s, binding, draft, revision, timeout.Token);
            var previous = await _db.InfraAgentSessions.FindOneAndUpdateAsync(x => x.Id == id && x.UserId == userId && x.ProjectReviewUntil == until,
                Builders<InfraAgentSession>.Update.Set(x => x.ProjectCommit, commit).Set(x => x.ProjectRevision, revision)
                    .Unset(x => x.DraftCheckpoint)
                    .Set(x => x.ProjectPreviewPath, previewPath)
                    .Set(x => x.ProjectApprovedPages, ProjectScope.IsProject(s.ConnectionId) ? ApprovedPages(s, draft) : null),
                cancellationToken: CancellationToken.None);
            if (previous?.DraftCheckpoint is { } old && _draftStorage != null) await _draftStorage.ReleaseAsync(old);
            try
            {
                await WorkerCall(s, binding with { Commit = commit, Digest = draft.Digest }, "published", timeout.Token);
                return View(commit);
            }
            catch (InfraAgentSessionException)
            {
                return View(commit, "已提交，工作区还未同步。请刷新后重试同步，无需重复提交。");
            }
        }
        finally
        {
            await _db.InfraAgentSessions.UpdateOneAsync(x => x.Id == id && x.ProjectReviewUntil == until,
                Builders<InfraAgentSession>.Update.Unset(x => x.ProjectReviewUntil), cancellationToken: CancellationToken.None);
        }
    }

    private async Task<string> PublishProject(InfraAgentSession session, ProjectBinding b, WorkerDraft draft, string revision, CancellationToken ct)
    {
        // GitHub 原子校验基线。凭证仅存在于受信任的 MAP 进程，CDS 和模型均无仓库写权限。
        const string mutation = "mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}";
        var payload = JsonSerializer.Serialize(new { query = mutation, variables = new { input = new {
            branch = new { repositoryNameWithOwner = b.Repository, branchName = b.Branch },
            expectedHeadOid = draft.Base,
            message = new { headline = "feat(map): 应用本轮已审批的轻应用改动", body = "MAP review " + revision },
            fileChanges = new { additions = draft.Files.Select(f => new { path = f.Path,
                contents = Convert.ToBase64String(Encoding.UTF8.GetBytes(f.Text)) }) }
        } } });
        var start = DateTime.UtcNow;
        var raw = "";
        int? status = null;
        string? upstreamId = null;
        var outcome = "unconfirmed";
        try
        {
            if (!ProjectScope.IsProject(session.ConnectionId) && _configuration![ProjectScope.Legacy + "UseGitHubCli"] == "true")
            {
                var info = new ProcessStartInfo("gh") { UseShellExecute = false, RedirectStandardInput = true,
                    RedirectStandardOutput = true, RedirectStandardError = true };
                foreach (var arg in new[] { "api", "graphql", "--hostname", "github.com", "--input", "-" }) info.ArgumentList.Add(arg);
                using var gh = Process.Start(info) ?? throw new InvalidOperationException();
                using var reg = ct.Register(() => { try { if (!gh.HasExited) gh.Kill(); } catch (InvalidOperationException) { } });
                var output = gh.StandardOutput.ReadToEndAsync(ct);
                var error = gh.StandardError.ReadToEndAsync(ct);
                await gh.StandardInput.WriteAsync(payload.AsMemory(), ct);
                gh.StandardInput.Close();
                await gh.WaitForExitAsync(ct);
                raw = await output;
                _ = await error;
            }
            else
            {
                var token = await ProjectPublisherToken(session, ct);
                if (string.IsNullOrEmpty(token)) throw DraftConflict("尚未配置分支提交凭据，草稿已保留。");
                using var request = new HttpRequestMessage(HttpMethod.Post, "https://api.github.com/graphql");
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                request.Headers.UserAgent.ParseAdd("MAP-Project-Review/1.0");
                request.Content = new StringContent(payload, Encoding.UTF8, "application/json");
                using var response = await _http.SendAsync(request, ct);
                status = (int)response.StatusCode;
                if (response.Headers.TryGetValues("X-GitHub-Request-Id", out var ids)) upstreamId = ids.FirstOrDefault();
                raw = await response.Content.ReadAsStringAsync(ct);
                if (!response.IsSuccessStatusCode) throw PublishFailure(status);
            }
            using var doc = JsonDocument.Parse(raw);
            if (doc.RootElement.TryGetProperty("errors", out var errors) && errors.GetArrayLength() > 0)
            {
                var type = GetString(errors[0], "type");
                if (type == "STALE_DATA" || raw.Contains("expectedHeadOid", StringComparison.OrdinalIgnoreCase))
                    throw DraftConflict("远端分支已经变化，已停止提交。请先核对最新版本。");
                throw PublishFailure(type switch { "FORBIDDEN" or "NOT_FOUND" => 403, "RATE_LIMITED" => 429, _ => null });
            }
            var sha = doc.RootElement.GetProperty("data").GetProperty("createCommitOnBranch").GetProperty("commit").GetProperty("oid").GetString();
            if (sha == null || !Regex.IsMatch(sha, "^[a-f0-9]{40}$")) throw new JsonException();
            outcome = "committed";
            return sha;
        }
        catch (InfraAgentSessionException ex)
        {
            outcome = ex.ErrorCode;
            throw;
        }
        catch (Exception ex)
        {
            outcome = ex.GetType().Name;
            throw PublishFailure(null);
        }
        finally { await DocumentOperation(session, "github/createCommitOnBranch", start, status, raw, outcome, upstreamId); }
    }
}
