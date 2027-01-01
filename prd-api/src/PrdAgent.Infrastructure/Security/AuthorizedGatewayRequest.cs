using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Security;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Security;

/// <summary>
/// 所有 MAP 模型运输共用的发送门。许可只由服务端 authorizer 核验，HTTP 自报字段不能开门。
/// 本类型不选模型、不消耗次数；次数由 serving 对每一次真正发送原子核销。
/// </summary>
public static class AuthorizedGatewayRequest
{
    public const string HttpClientName = "MapModelGateway";
    private sealed record AuthorizationStamp(Uri? Target, HttpMethod Method, string PermitId, string? ChatRequestId);
    private sealed record CancellationStamp(Uri Target, string RequestId);
    private static readonly HttpRequestOptionsKey<CancellationStamp> Cancellation = new("map.chat-stream-cancel");
    private static readonly HttpRequestOptionsKey<AuthorizationStamp?> Authorized = new("map.task-authorized");
    internal static readonly HttpRequestOptionsKey<GatewayRawRequest> RawOperation = new("map.raw-operation");

    public static async Task PrepareAsync(
        HttpRequestMessage message,
        ITaskExecutionAuthorizer? authorizer,
        string appCallerCode,
        GatewayRequestContext? context,
        CancellationToken ct)
    {
        message.Options.Set(Authorized, null);
        // 不能把请求自带头或旧 AutomaticTaskExecutionContext 当作许可。
        message.Headers.Remove("X-Gateway-Task-Permit");
        message.Headers.Remove("X-Gateway-Execution-Origin");
        message.Headers.Remove("X-Gateway-Source-Deployment");
        message.Headers.Remove("X-Gateway-Source-Task");
        message.Headers.Remove("X-Gateway-Trigger-Credential");
        message.Headers.Remove(TaskExecutionHeaders.VideoReceipt);
        if (authorizer is null)
            throw new TaskExecutionAdmissionException("TASK_EXECUTION_NOT_ADMITTED",
                "本次任务尚未获得执行许可，请从正常操作入口重新发起。", 403);

        await authorizer.AuthorizeOutboundAsync(message, appCallerCode, context, ct);
        if (!message.Headers.TryGetValues("X-Gateway-Task-Permit", out var permits)
            || permits.Count() != 1 || string.IsNullOrWhiteSpace(permits.Single()))
            throw new TaskExecutionAdmissionException("TASK_EXECUTION_NOT_ADMITTED",
                "本次任务尚未获得执行许可，请从正常操作入口重新发起。", 403);
        var chatId = appCallerCode == AppCallerRegistry.ChatAgent.Conversation
            && Guid.TryParseExact(context?.RequestId, "N", out _) ? context!.RequestId : null;
        message.Options.Set(Authorized, new(message.RequestUri, message.Method, permits.Single(), chatId));
    }

    // 只有已通过许可核验的原始对话流才能派生停止指令。控制操作沿用 M2M 身份，
    // 不携带付费任务许可，不重新授权模型，也不接受业务传入的 URL、调用方或请求编号。
    internal static HttpRequestMessage? CreateChatCancellation(HttpRequestMessage stream)
    {
        if (!WasAuthorized(stream) || stream.Method != HttpMethod.Post
            || stream.RequestUri is not { IsAbsoluteUri: true, AbsolutePath: "/gw/v1/stream" } origin
            || !stream.Options.TryGetValue(Authorized, out var stamp) || stamp?.ChatRequestId is not { } id)
            return null;
        var target = new Uri(origin, $"/gw/v1/requests/{id}/cancel");
        var cancel = new HttpRequestMessage(HttpMethod.Post, target);
        cancel.Options.Set(Cancellation, new(target, id));
        cancel.Headers.Add("X-Gateway-App-Caller", AppCallerRegistry.ChatAgent.Conversation);
        cancel.Headers.Add("X-Gateway-Source", "map");
        cancel.Headers.Add("X-Request-Id", id);
        return cancel;
    }

    internal static bool IsAuthorizedChatCancellation(HttpRequestMessage message)
        => message.Options.TryGetValue(Cancellation, out var stamp) && stamp is not null
           && message.Method == HttpMethod.Post && message.RequestUri == stamp.Target && message.Content is null
           && !message.Headers.Contains("X-Gateway-Task-Permit")
           && message.Headers.TryGetValues("X-Gateway-App-Caller", out var callers)
           && callers.SequenceEqual(new[] { AppCallerRegistry.ChatAgent.Conversation }, StringComparer.Ordinal)
           && message.Headers.TryGetValues("X-Request-Id", out var ids)
           && ids.SequenceEqual(new[] { stamp.RequestId }, StringComparer.Ordinal);

    internal static bool WasAuthorized(HttpRequestMessage message)
        => message.Options.TryGetValue(Authorized, out var stamp) && stamp is not null
           && message.RequestUri == stamp.Target && message.Method == stamp.Method
           && message.Headers.TryGetValues("X-Gateway-Task-Permit", out var permits)
           && permits.SequenceEqual(new[] { stamp.PermitId }, StringComparer.Ordinal);
}
