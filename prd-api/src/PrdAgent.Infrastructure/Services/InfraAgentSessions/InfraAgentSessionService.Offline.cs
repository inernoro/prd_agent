using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Services.InfraAgentSessions;

public partial class InfraAgentSessionService
{
    private static InfraAgentSessionException WorkspaceUnavailable(int? status) =>
        new("project_workspace_unavailable", "暂时连不上原工作区。请在项目对话里重新连接，核对草稿后再操作。", 503, status);

    internal static InfraAgentSessionException? DraftAccessFailure(int status) => status switch
    {
        502 or 503 or 504 => WorkspaceUnavailable(status),
        401 or 403 => new("project_draft_forbidden", "工作区拒绝了连接，请联系管理员核对这个项目的配对权限。", 403, status),
        429 => new("project_workspace_busy", "工作区请求过多，请稍后重新连接。", 429, status),
        _ => null,
    };

    private async Task<ProjectDraftView> InspectOfflineAsync(InfraAgentSession s, ProjectBinding binding,
        int? status, CancellationToken ct)
    {
        var link = status == 503
            ? await SleepingProjectLink(s, await GetActiveConnectionAsync(s, ct), ct)
            : null;
        // 等待原工作区和 CDS 时可能已被撤权、切到新容器、产生提交或开始下一轮。
        ct.ThrowIfCancellationRequested();
        var current = await FindOwnedSessionAsync(s.UserId, s.Id, ct);
        if (current == null || !CanInspectOffline(current) || current.ConnectionId != s.ConnectionId
            || current.Status != s.Status || current.LastTurnStartedAt != s.LastTurnStartedAt
            || current.CdsProjectId != s.CdsProjectId || current.ProjectCommit != s.ProjectCommit
            || current.ProjectRevision != s.ProjectRevision
            || BindingFor(current, await GetActiveConnectionAsync(current, ct), current.CdsSessionId) != binding)
            throw ProjectAccessDenied();
        return OfflineDraft(current, link);
    }

    private static bool CanInspectOffline(InfraAgentSession s) =>
        (s.Status is InfraAgentSessionStatuses.Idle or InfraAgentSessionStatuses.Failed)
        && CanReadQuietProject(s) && s.ToolPolicy == InfraAgentToolPolicies.CodeWritableConfirm
        && !(s.ProjectReviewUntil >= DateTime.UtcNow);

    internal static ProjectDraftView OfflineDraft(InfraAgentSession s, string? wakeUrl)
    {
        if (!CanInspectOffline(s)) throw ProjectAccessDenied();
        ProjectApprovedPage? page = null;
        if (s.ProjectCommit is { } commit && Regex.IsMatch(s.ProjectRevision ?? "", @"\A[a-f0-9]{64}\z"))
        {
            try { page = CheckedPage(s, commit); }
            catch (InfraAgentSessionException ex) when (ex.ErrorCode == "project_draft_conflict") { }
        }
        // 只回已审阅的唯一入口，不带任何草稿文件、可提交的修订号、执行器或新写入凭据。
        return new(s.GitRef!, page == null ? "" : s.ProjectCommit!, "", [],
            page == null ? null : s.ProjectCommit, null,
            page == null ? "暂时连不上工作区，请重新连接后核对草稿。" : "只能查看上次已提交的页面，请重新连接后核对草稿。",
            ApprovedPages: page == null ? null : [page], VerifyPreview: page != null,
            WorkspaceUnavailable: true, WakeUrl: wakeUrl);
    }

    // 只查询此项目这一个分支。唤醒由用户主动打开 CDS 的公开预览，让 CDS 自己检查容量和停机原因。
    private async Task<string?> SleepingProjectLink(InfraAgentSession s, InfraConnection connection, CancellationToken ct)
    {
        (Uri Branch, string Profile, string Key) target;
        Uri worker;
        try
        {
            target = RecycleTarget(_configuration, s, _connections.ReadPoolGrant(connection));
            worker = SecureOrigin(_configuration![ProjectConfig(s) + "WorkerUrl"]);
            await CheckExclusivePoolAsync(s, ct);
        }
        catch (InfraAgentSessionException) { return null; }

        var branch = target.Branch.Segments.Last();
        var url = new Uri(target.Branch, "/api/branches?project=" + Uri.EscapeDataString(s.CdsProjectId)
            + "&branch=" + Uri.EscapeDataString(branch));
        using var req = new HttpRequestMessage(HttpMethod.Get, url);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", target.Key);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        var start = DateTime.UtcNow;
        int? status = null;
        string? type = null;
        long? bytes = null;
        var raw = "";
        var result = "no_response";
        ProjectReceipt? receipt = null;
        try
        {
            using var res = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            status = (int)res.StatusCode;
            type = res.Content.Headers.ContentType?.MediaType;
            bytes = res.Content.Headers.ContentLength;
            receipt = ProjectReceipt.Observe(res, raw);
            const int limit = 512 * 1024;
            await using var stream = await res.Content.ReadAsStreamAsync(timeout.Token);
            var data = new byte[limit + 1];
            var read = await stream.ReadAtLeastAsync(data, data.Length, throwOnEndOfStream: false, timeout.Token);
            raw = Encoding.UTF8.GetString(data, 0, Math.Min(read, limit));
            if (read > limit) { result = "oversize"; return null; }
            if (status != 200 || type != "application/json") { result = "not_confirmed"; return null; }
            var link = SleepingProjectPreview(raw, s.CdsProjectId, branch, target.Profile, worker);
            result = link == null ? "not_eligible" : "scheduler_stopped";
            return link;
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or JsonException or OperationCanceledException)
        {
            result = ct.IsCancellationRequested ? "cancelled" : ex.GetType().Name;
            ct.ThrowIfCancellationRequested();
            return null;
        }
        finally
        {
            await DocumentOperation(s, "pool/preview", start, status, raw, result, receipt?.RequestId,
                new { method = "GET", endpoint = "branches", attempt = 1, receipt, type, bytes,
                    clipped = result == "oversize", timeoutMs = 5000, project = s.CdsProjectId, branch });
        }
    }

    internal static string? SleepingProjectPreview(string raw, string project, string branch, string profile, Uri worker)
    {
        using var doc = JsonDocument.Parse(raw);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("branches", out var rows)
            || rows.ValueKind != JsonValueKind.Array || rows.GetArrayLength() != 1) return null;
        var b = rows[0];
        static bool Present(JsonElement item, string key) =>
            item.TryGetProperty(key, out var value) && value.ValueKind is not (JsonValueKind.Null or JsonValueKind.False);
        if (!DedicatedService(b, project, branch, profile, out var service)
            || GetString(b, "status") != "idle" || GetString(b, "lastStopSource") != "scheduler"
            || GetString(b, "previewRuntime") != "sleeping" || Present(b, "archive")
            || Present(b, "paused") || Present(b, "projectPaused") || Present(b, "deleting") || Present(b, "executorId")
            || Present(b, "mirror") || Present(b, "replacementNetwork") || GetString(b, "ciImageStatus") == "waiting"
            || GetString(service, "status") != "stopped" || Present(service, "pendingRuntime")
            || Present(service, "servingRuntime") || !Regex.IsMatch(GetString(service, "containerId") ?? "", @"\A[0-9a-f]{64}\z")
            || service.TryGetProperty("retainedRuntimes", out var old) && old.ValueKind != JsonValueKind.Null
                && (old.ValueKind != JsonValueKind.Array || old.GetArrayLength() != 0)) return null;
        if (b.TryGetProperty("previewDeployment", out var deployment) && deployment.ValueKind != JsonValueKind.Null
            && (deployment.ValueKind != JsonValueKind.Object || GetString(deployment, "status") != "running"))
            return null;
        if (worker.Scheme != Uri.UriSchemeHttps || !worker.IsDefaultPort || !string.IsNullOrEmpty(worker.UserInfo)
            || worker.HostNameType != UriHostNameType.Dns || worker.IsLoopback || worker.PathAndQuery != "/" || worker.Fragment != "")
            return null;
        var preview = GetString(b, "previewUrl");
        if (preview != worker.GetLeftPart(UriPartial.Authority) && preview != worker.AbsoluteUri) return null;
        if (!b.TryGetProperty("previewEntries", out var entries) || entries.ValueKind != JsonValueKind.Array
            || entries.GetArrayLength() != 1 || entries[0].ValueKind != JsonValueKind.Object
            || !GetBool(entries[0], "primary") || GetString(entries[0], "url") != preview || Present(entries[0], "hidden")
            || Present(entries[0], "serviceId") && GetString(entries[0], "serviceId") != profile)
            return null;
        return new Uri(worker, "healthz").AbsoluteUri;
    }
}
