using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using MongoDB.Driver;
using ProjectScope = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.ProjectScope;

namespace PrdAgent.Infrastructure.Services.InfraAgentSessions;

public partial class InfraAgentSessionService
{
    private readonly ITaskScopedRuntimeGrantIssuer? _nativeGrants;
    // 客户端只选择执行器。模型、网关和授权均取自原项目的管理员配置。
    private sealed record NativeRequest(string Session, string Scope, string Repository, string Branch,
        string Executor, string Model, string BaseUrl, string ApiKey, string MessageHash, string AppCaller)
    {
        public override string ToString() => $"Project run {Executor} {Model}";
    }

    // Vite 多页应用和通用静态站都只认独立入口。原站首页不能成为本轮作品。
    internal static bool IsApplicationPage(string path) =>
        Regex.IsMatch(path, @"\A(?:prd-admin|public)/[a-zA-Z0-9_-]{1,80}\.html\z")
        && !path.EndsWith("/index.html", StringComparison.OrdinalIgnoreCase);

    private static string? PageRelativePath(string file)
    {
        if (IsApplicationPage(file)) return file[(file.IndexOf('/') + 1)..];
        const string legacy = "prd-admin/public/";
        return file.StartsWith(legacy, StringComparison.Ordinal) && IsReviewableProjectFile(file)
            && file.EndsWith(".html", StringComparison.Ordinal) ? file[legacy.Length..] : null;
    }

    internal static string? ProjectPagePath(IEnumerable<string> files)
    {
        var paths = files.Select(PageRelativePath).Where(x => x != null).Take(2).ToArray();
        return paths.Length == 1 ? paths[0] : null;
    }

    internal static string ProjectPreview(Uri origin, string? path) =>
        !string.IsNullOrEmpty(path) && Regex.IsMatch(path, @"\A(?:[a-zA-Z0-9_-][a-zA-Z0-9_. -]*/)*[a-zA-Z0-9_-][a-zA-Z0-9_. -]*\.html\z")
            ? new Uri(origin, path).AbsoluteUri : origin.AbsoluteUri;

    internal static string[] ConfiguredExecutors(IConfiguration config, string prefix) =>
        new[] { "codex", "claude" }.Where(key => Regex.IsMatch(config[prefix + key + "Model"] ?? "",
            @"\A[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}\z")).ToArray();

    internal static bool MatchesPreparation(JsonElement body, string executor, string model, string hash) =>
        body.ValueKind == JsonValueKind.Object && GetString(body, "executor") == executor
        && GetString(body, "model") == model && GetString(body, "messageHash") == hash
        && Regex.IsMatch(GetString(body, "executionId") ?? "", @"\A[a-f0-9]{32}\z");

    private string? ResolveProjectExecutor(InfraAgentSession session, string? executor, InfraAgentRuntimeProfileSecretView? profile)
    {
        if (!ProjectScope.IsProject(session.ConnectionId))
        {
            if (executor != null) throw ProjectAccessDenied();
            return null;
        }
        var prefix = ProjectConfig(session);
        var choices = ConfiguredExecutors(_configuration!, prefix);
        if (executor == null && choices.Length == 0) return null;
        executor ??= choices.FirstOrDefault();
        if (executor == null || !choices.Contains(executor, StringComparer.Ordinal) || profile == null
            || _configuration![prefix + "GatewayCaller"] != AppCallerRegistry.InfraAgent.NativeProject.Chat
            || profile.Id != session.RuntimeProfileId || profile.Model != session.Model || string.IsNullOrWhiteSpace(profile.ApiKey)
            || SecureOrigin(profile.BaseUrl) != SecureOrigin(_configuration![prefix + "GatewayOrigin"]))
            throw DraftConflict("本项目尚未授权这个编程工具或模型配置已变化。未发送，请核对项目连接后重试。");
        return executor;
    }

    // 只保留可用于跨层核对的短标识。标识格式不合法也算有回执，不能当作连接失败重放。
    internal sealed record ProjectReceipt(string Protocol, string? RequestId, string? EdgeId, bool Missing)
    {
        internal static ProjectReceipt Observe(HttpResponseMessage response, string body)
        {
            var headers = response.Headers;
            string? Id(string key, string pattern) =>
                headers.TryGetValues(key, out var values) && values.FirstOrDefault() is { Length: <= 48 } id
                && Regex.IsMatch(id, pattern) ? id : null;

            var missing = (int)response.StatusCode == 400 && body.Length == 0
                && response.Content.Headers.ContentLength is null or 0
                && !response.Content.Headers.Contains("Content-Type")
                && !headers.Contains("X-CDS-Request-Id") && !headers.Contains("Retry-After")
                && !headers.Contains("WWW-Authenticate") && !headers.Contains("Proxy-Authenticate")
                && !headers.Contains("Location") && !headers.Contains("CF-Mitigated");
            return new(response.Version.ToString(), Id("X-CDS-Request-Id", @"\A[a-fA-F0-9-]{8,36}\z"),
                Id("CF-Ray", @"\A[a-fA-F0-9]{16,32}(-[A-Z]{3})?\z"), missing);
        }
    }

    // 入口会连续返回空响应。沿用整轮截止时间，最多再等三次，不给每次申请新时限。
    private static int ProjectRetryDelayMs(int attempt) => attempt switch { 0 => 400, 1 => 1400, 2 => 4000, _ => 0 };

    private static InfraAgentSessionException ProjectNotDelivered() =>
        new("project_delivery_rejected",
            "项目消息未送达(project_delivery_rejected)。草稿已保留，请稍后刷新原对话，核对后再发送。", 502, 400);

    private async Task RecordProjectDeliveryAsync(InfraAgentSession session, NativeDelivery delivery,
        string? clientMessageId = null, string? executor = null)
    {
        var read = clientMessageId == null;
        try
        {
            await DocumentOperation(session, read ? "cds/inspect" : "cds/messages", delivery.Start,
                delivery.Status, delivery.Body, delivery.Result, dispatch: new
                {
                    clientMessageId, projectId = session.CdsProjectId, executor, delivery.Attempt, delivery.Media,
                    delivery.Receipt, delivery.DelayMs, method = read ? "GET" : "POST",
                    timeoutMs = CdsCreateRecoveryTimeout.TotalMilliseconds
                });
        }
        catch (Exception ex)
        {
            // 记录异常不能改变这次授权的接单状态，更不能因此重发一轮。
            _logger.LogError("原生项目消息送达审计失败 session={SessionId} attempt={Attempt} reason={Type}",
                session.Id, delivery.Attempt, ex.GetType().Name);
        }
    }

    internal static bool NativeSessionMissing(InfraAgentSession session, int status, string body)
    {
        if (status is 401 or 403)
            throw DraftConflict("无法读取原项目会话，消息未发送。请管理员核对项目配对和读取权限。");
        try
        {
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            if (root.ValueKind == JsonValueKind.Object)
            {
                if (status == 404 && !root.TryGetProperty("item", out _)
                    && root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.Object
                    && GetString(error, "code") == "session_not_found") return true;
                if (status == 200 && !root.TryGetProperty("error", out _)
                    && root.TryGetProperty("item", out var item) && item.ValueKind == JsonValueKind.Object
                    && GetString(item, "id") == session.CdsSessionId && GetString(item, "projectId") == session.CdsProjectId
                    && GetString(item, "clientUser") == session.UserId && GetString(item, "clientApp") == session.ClientApp
                    && GetString(item, "gitRepository") == session.GitRepository && GetString(item, "gitRef") == session.GitRef
                    && GetString(item, "status") is "running" or "idle") return false;
            }
        }
        catch (JsonException) { /* 代理错误页和截断的响应均不能证明会话已消失。 */ }
        throw DraftConflict("暂时无法确认原项目会话，消息未发送。请刷新原对话后重试。");
    }

    private async Task CheckNativeSessionBeforeSendAsync(InfraAgentSession session, CancellationToken ct)
    {
        var remote = RequireDispatchableCdsSessionId(session.Status, session.CdsSessionId);
        if (session.ActiveMessageId != null || session.IsArchived || session.CleanupRequestedAt != null)
            throw DraftConflict("原对话正在处理其他操作或已归档。请核对会话状态后再发送。");
        var connection = await GetActiveConnectionAsync(session, ct);
        var read = BuildCdsSessionReadRequest(session.CdsProjectId, remote);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(CdsCreateRecoveryTimeout);
        try
        {
            using var response = await SendCdsJsonAsync(read.Method, connection, await GetLongTokenAsync(connection, deadline.Token),
                read.Path, null, deadline.Token, allowErrorResponse: true,
                nativeAudit: delivery => RecordProjectDeliveryAsync(session, delivery));
            if (!NativeSessionMissing(session, (int)response.StatusCode, await response.Content.ReadAsStringAsync(deadline.Token))) return;
        }
        catch (Exception ex) when (!ct.IsCancellationRequested && ex is HttpRequestException or IOException or OperationCanceledException)
        {
            throw DraftConflict("无法连接原项目会话，消息未发送。请稍后在原对话重试。");
        }

        // 仅解除读取时的旧绑定。后续沿用 StartAsync 的创建租约、原工作卷和已完成对话恢复。
        var now = DateTime.UtcNow;
        var update = Builders<InfraAgentSession>.Update.Set(x => x.CdsSessionId, null).Set(x => x.Status, InfraAgentSessionStatuses.Idle);
        var expected = Builders<InfraAgentSession>.Filter.Where(x => x.Id == session.Id && x.UserId == session.UserId
            && x.ConnectionId == session.ConnectionId && x.CdsProjectId == session.CdsProjectId && x.CdsSessionId == remote
            && x.GitRepository == session.GitRepository && x.GitRef == session.GitRef && x.Status == session.Status
            && x.LastTurnStartedAt == session.LastTurnStartedAt && x.ActiveMessageId == null && x.StartAttemptId == null
            && !x.IsArchived && !x.ManualTakeoverEnabled && x.CleanupRequestedAt == null && x.PendingCdsSessionIds.Count == 0
            && (x.ProjectReviewUntil == null || x.ProjectReviewUntil < now));
        if (session.ProjectRecovery is { } recovery)
        {
            if (recovery.Current == null) throw RecycleUnconfirmed();
            expected &= Builders<InfraAgentSession>.Filter.Where(x => x.ProjectRecovery != null
                && x.ProjectRecovery.Current == recovery.Current && x.ProjectRecovery.Revision == recovery.Revision
                && x.ProjectRecovery.RevisionSessionId == recovery.RevisionSessionId);
            if (recovery.RevisionSessionId == null)
                update = update.Set(x => x.ProjectRecovery!.RevisionSessionId, remote);
        }
        else expected &= Builders<InfraAgentSession>.Filter.Eq(x => x.ProjectRecovery, null);
        var reset = await _db.InfraAgentSessions.UpdateOneAsync(expected, update, cancellationToken: ct);
        if (reset.ModifiedCount != 1) throw DraftConflict("原项目会话已经变化，消息未发送。请刷新后确认草稿。");
        session.CdsSessionId = null;
        session.Status = InfraAgentSessionStatuses.Idle;
    }

    private async Task<bool> DispatchNativeProject(InfraAgentSession session, InfraAgentMessage turn, CancellationToken ct)
    {
        try
        {
            var connection = await GetActiveConnectionAsync(session, ct);
            var remote = RequireDispatchableCdsSessionId(session.Status, session.CdsSessionId);
            using var response = await SendCdsMessageIdempotentlyAsync(connection, await GetLongTokenAsync(connection, ct),
                session, remote, turn.Content, turn.Id, ct, turn.ProjectExecutor);
            await ReadCdsItemAsync(response, ct);
            await SetOutboundMessageStatusAsync(turn, InfraAgentMessageStatuses.Completed, remote, CancellationToken.None);
            await _db.InfraAgentSessions.UpdateOneAsync(BuildCdsActiveTurnWritableFilter(session.Id, remote, turn.Id),
                Builders<InfraAgentSession>.Update.Set(x => x.NeedsResumeContext, false), cancellationToken: CancellationToken.None);
            return true;
        }
        catch (CdsMessageDispatchUncertainException)
        {
            // 请求结果不明确时只继续跟随 CDS 已有事件，不再准备新授权或重复派发。
            return true;
        }
        catch (Exception ex)
        {
            var reason = ex switch
            {
                InfraAgentSessionException failure => failure.Message,
                TaskExecutionAdmissionException denied => denied.Message,
                _ => "原生编程工具暂时无法接收这条消息。请核对草稿和原会话后再试。"
            };
            await SetOutboundMessageStatusAsync(turn, InfraAgentMessageStatuses.Failed, null, CancellationToken.None);
            await ApplyCdsFailedTurnProjectionAsync(session.Id, session.CdsSessionId!, turn.Id, reason,
                preserveActiveMessage: false, CancellationToken.None);
            return false;
        }
    }

    private async Task PrepareProjectTurn(InfraAgentSession session, ProjectBinding binding, string? executor,
        string content, string messageId, CancellationToken ct)
    {
        await CheckRecoveredProjectAsync(session, binding, ct);
        if (executor == null)
        {
            await WorkerCall(session, binding, "bind", ct);
            return;
        }
        var profile = await ResolveRuntimeProfileForSessionAsync(session.UserId, session.RuntimeProfileId, ct);
        ResolveProjectExecutor(session, executor, profile);
        var model = _configuration![ProjectConfig(session) + executor + "Model"]!;
        if (_nativeGrants == null) throw ProjectAccessDenied();
        var grant = await _nativeGrants.PrepareAsync(new SidecarRunRequest
        {
            RunId = messageId, MapSessionId = session.Id, SubjectUserId = session.UserId, Model = model,
            AppCallerCode = AppCallerRegistry.InfraAgent.NativeProject.Chat,
            Protocol = executor == "codex" ? "openai-compatible" : "anthropic",
            TimeoutSeconds = Math.Clamp(session.TimeoutSeconds, 60, 900)
        }, ct);
        if (string.IsNullOrEmpty(grant.ApiKey) || grant.Model != model || SecureOrigin(grant.BaseUrl) != SecureOrigin(profile!.BaseUrl))
            throw DraftConflict("单次授权与项目网关配置不一致。修改未开始，请管理员检查项目模型入口。");
        var root = SecureOrigin(grant.BaseUrl).AbsoluteUri.TrimEnd('/');
        var body = new NativeRequest(binding.Session, binding.Scope, binding.Repository, binding.Branch, executor,
            model, root, grant.ApiKey, Hash(content), AppCallerRegistry.InfraAgent.NativeProject.Chat);
        await WorkerCall(session, binding, "prepare", ct, body);
    }
}
