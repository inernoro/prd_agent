using Microsoft.Extensions.Configuration;
using PrdAgent.Core.LlmGateway;

namespace PrdAgent.Infrastructure.LlmGateway;

/// <summary>独立网关实例的出站策略。禁用时不改变共享网关和其他实例的模型配置。</summary>
public sealed class OpenAIOnlyPolicy : DelegatingHandler
{
    public const string ClientName = "OpenAIOnly";
    public static bool Enabled(IConfiguration? configuration) =>
        configuration?.GetValue<bool>("LlmGateway:OpenAIOnly") == true;

    private static bool Official(Uri uri) =>
        uri.IsAbsoluteUri && uri.Scheme == Uri.UriSchemeHttps && uri.IsDefaultPort
        && uri.UserInfo.Length == 0 && uri.Query.Length == 0 && uri.Fragment.Length == 0
        && uri.IdnHost.Equals("api.openai.com", StringComparison.OrdinalIgnoreCase);

    internal static bool CanUse(ModelResolutionResult route) =>
        route.Success && !route.IsExchange && route.UpstreamProxy == null
        && Uri.TryCreate(route.ApiUrl, UriKind.Absolute, out var uri) && Official(uri)
        && uri.AbsolutePath is "/" or "/v1" or "/v1/"
        && string.Equals(string.IsNullOrWhiteSpace(route.Protocol) ? route.PlatformType : route.Protocol,
            "openai", StringComparison.OrdinalIgnoreCase);

    internal static ModelResolutionResult Restrict(ModelResolutionResult selected, string caller)
    {
        if (!selected.Success) return selected;
        if (!CanUse(selected))
            return ModelResolutionResult.NotFound(selected.ExpectedModel,
                "当前入口只允许使用 OpenAI，所选模型没有可用的直连线路。请管理员检查上游配置。",
                GatewayRouteFailure.RouteConfigIncompatible, "openai-only", caller,
                selected.LogicalModelPublicId, selected.OfferingId);
        selected.RetryCandidates?.Clear();
        return selected;
    }

    // 同时检查最终地址，拦住被端点模板改写的请求。客户端禁用重定向与环境代理。
    internal static bool Permits(HttpRequestMessage request) =>
        request.Method == HttpMethod.Post && request.Headers.Host is null
        && request.RequestUri is { } uri && Official(uri)
        && uri.AbsolutePath is "/v1/responses" or "/v1/images/generations" or "/v1/images/edits"
            or "/v1/audio/transcriptions" or "/v1/audio/speech" or "/v1/embeddings" or "/v1/moderations";

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) =>
        Permits(request) ? base.SendAsync(request, ct)
            : Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.BadRequest)
            {
                RequestMessage = request,
                Content = new StringContent("""{"error":{"code":"OPENAI_ONLY_ENDPOINT","message":"当前入口仅支持已配置的 OpenAI 官方接口。请管理员检查线路和请求格式。"}}""",
                    System.Text.Encoding.UTF8, "application/json")
            });
}
