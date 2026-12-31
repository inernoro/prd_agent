using System.Security.Claims;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.Extensions.Options;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Authentication;

public sealed record VerifiedVoiceWrite(AgentApiKey Key, VoiceWriteCommand Command);

/// <summary>此身份不产生用户、客户端或权限声明，只给固定执行端点提供已验签的快照。</summary>
public sealed class VoiceWriteAuthenticationHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder,
    IAgentApiKeyService keys) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    public const string SchemeName = "MapVoiceV1";
    public const string Route = "api/mcp-console/voice-write/execute";

    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        if (!HttpMethods.IsPost(Request.Method) || Request.Path != "/" + Route
            || Request.QueryString.HasValue || Request.ContentLength is > 0 || Request.Headers.ContainsKey("Transfer-Encoding"))
            return AuthenticateResult.NoResult();
        var command = VoiceWriteCommand.Parse(Request.Headers.Authorization.ToString(), DateTime.UtcNow);
        if (command == null) return AuthenticateResult.NoResult();

        var key = await keys.GetByIdAsync(command.KeyId, Context.RequestAborted);
        if (key == null || VoiceWriteDelegation.Current(key, DateTime.UtcNow) is not { } grant
            || !VoiceWriteDelegation.Verify(grant, command))
            return AuthenticateResult.Fail("设备未授权或签名无效");

        Context.Features.Set(new VerifiedVoiceWrite(key, command));
        var principal = new ClaimsPrincipal(new ClaimsIdentity(SchemeName));
        return AuthenticateResult.Success(new AuthenticationTicket(principal, SchemeName));
    }
}
