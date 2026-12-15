using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;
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

    internal static string? ProjectPagePath(IEnumerable<string> files)
    {
        const string root = "prd-admin/public/";
        var pages = files.Where(x => x.StartsWith(root, StringComparison.Ordinal) &&
            IsReviewableProjectFile(x) && x.EndsWith(".html", StringComparison.Ordinal)).Take(2).ToArray();
        return pages.Length == 1 ? pages[0][root.Length..] : null;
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
