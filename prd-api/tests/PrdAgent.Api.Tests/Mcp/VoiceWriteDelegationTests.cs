using System.Reflection;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Moq;
using PrdAgent.Core.Interfaces;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.WebUtilities;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Mcp;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Models;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Mcp;

public class VoiceWriteDelegationTests : IDisposable
{
    private static readonly DateTime Now = new(2026, 12, 22, 23, 59, 45, DateTimeKind.Utc);
    private static readonly ClaimsPrincipal Owner = new(new ClaimsIdentity(new[]
        { new Claim(ClaimTypes.Name, "小张"), new Claim(ClaimTypes.NameIdentifier, "u") }, "Bearer"));
    private static readonly string[] Voice = { McpCapabilityCatalog.ScopeSpeechGenerate };
    private readonly ECDsa _device = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    private readonly AgentApiKey _key = new() { OwnerUserId = "u", Scopes = Voice.ToList() };
    private string Code
    {
        get
        {
            var q = _device.ExportParameters(false).Q;
            return "mq1." + WebEncoders.Base64UrlEncode(new byte[] { 4 }.Concat(q.X!).Concat(q.Y!).ToArray());
        }
    }
    public void Dispose() => _device.Dispose();

    private McpVoiceWriteGrant Register()
    {
        _key.McpRelief = VoiceWriteDelegation.Register(_key, Owner, "u", Voice, Code, Now).ShouldNotBeNull();
        return VoiceWriteDelegation.Current(_key, Now).ShouldNotBeNull();
    }

    private VoiceWriteCommand Sign(McpVoiceWriteGrant grant, string action = "boost")
    {
        var cmd = new VoiceWriteCommand(_key.Id, grant.Id, action, action == "boost" ? _key.McpRelief!.Revision : "-",
            new DateTimeOffset(Now).ToUnixTimeSeconds(), "");
        var der = _device.SignData(Encoding.ASCII.GetBytes(cmd.Payload), HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence);
        return VoiceWriteCommand.Parse(cmd.Payload + "." + WebEncoders.Base64UrlEncode(der), Now).ShouldNotBeNull();
    }

    [Fact]
    public void 签名仅用于独立端点且不能替代本人登记()
    {
        static string? Scheme(string name) => typeof(VoiceWriteController).GetMethod(name)!
            .GetCustomAttribute<AuthorizeAttribute>()?.AuthenticationSchemes;
        Scheme(nameof(VoiceWriteController.Manage)).ShouldBe("Bearer");
        Scheme(nameof(VoiceWriteController.Execute)).ShouldBe(VoiceWriteAuthenticationHandler.SchemeName);
        foreach (var auth in new[] { "agent-apikey", "ai-access-key", "stable-smoke-signature" })
        {
            var agent = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim("authType", auth) }, "Bearer"));
            McpReliefPolicy.IsOwnerSession(_key, agent, "u").ShouldBeFalse();
            VoiceWriteDelegation.Register(_key, agent, "u", Voice, Code, Now).ShouldBeNull();
        }
        VoiceWriteDelegation.Register(_key, Owner, "other", Voice, Code, Now).ShouldBeNull();
        VoiceWriteDelegation.Register(_key, Owner, "u", Array.Empty<string>(), Code, Now).ShouldBeNull();
        VoiceWriteDelegation.Register(_key, Owner, "u", Voice, "mq1." + new string('A', 87), Now).ShouldBeNull();
        VoiceWriteDelegation.Register(_key, Owner, "u", Voice, "mq1.B" + new string('A', 86), Now).ShouldBeNull();
        _key.ScopeMode = AgentApiKeyScopeMode.Auto;
        VoiceWriteDelegation.Current(_key, Now).ShouldBeNull();
        Register();
        VoiceWriteDelegation.Register(_key, Owner, "u", Voice, Code, Now).ShouldBeNull();
    }

    [Fact]
    public async Task 独立认证只允许固定端点且不会赋予用户身份()
    {
        var now = DateTime.UtcNow;
        _key.McpRelief = VoiceWriteDelegation.Register(_key, Owner, "u", Voice, Code, now).ShouldNotBeNull();
        var grant = VoiceWriteDelegation.Current(_key, now).ShouldNotBeNull();
        var cmd = new VoiceWriteCommand(_key.Id, grant.Id, "status", "-", new DateTimeOffset(now).ToUnixTimeSeconds(), "");
        var sig = _device.SignData(Encoding.ASCII.GetBytes(cmd.Payload), HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence);
        var header = cmd.Payload + "." + WebEncoders.Base64UrlEncode(sig);
        var keys = new Mock<IAgentApiKeyService>();
        keys.Setup(k => k.GetByIdAsync(_key.Id, It.IsAny<CancellationToken>())).ReturnsAsync(_key);
        var options = new Mock<IOptionsMonitor<AuthenticationSchemeOptions>>();
        options.Setup(o => o.Get(It.IsAny<string>())).Returns(new AuthenticationSchemeOptions());
        const string route = "/" + VoiceWriteAuthenticationHandler.Route;
        async Task<AuthenticateResult> Run(string value, string path = route)
        {
            var context = new DefaultHttpContext();
            context.Request.Path = path;
            context.Request.Method = "POST";
            context.Request.Headers.Authorization = value;
            var handler = new VoiceWriteAuthenticationHandler(options.Object, NullLoggerFactory.Instance, UrlEncoder.Default, keys.Object);
            var scheme = new AuthenticationScheme(VoiceWriteAuthenticationHandler.SchemeName, null, handler.GetType());
            await handler.InitializeAsync(scheme, context);
            var auth = await handler.AuthenticateAsync();
            (context.Features.Get<VerifiedVoiceWrite>() != null).ShouldBe(auth.Succeeded);
            return auth;
        }
        (await Run("Bearer test")).Succeeded.ShouldBeFalse();
        (await Run(header, "/api/mcp")).Succeeded.ShouldBeFalse();
        (await Run(header, "/api/mcp-console/overview")).Succeeded.ShouldBeFalse();
        (await Run(header.Replace("status", "boost"))).Succeeded.ShouldBeFalse();
        var result = await Run(header);
        result.Succeeded.ShouldBeTrue();
        result.Principal!.Claims.ShouldBeEmpty();
        _key.McpRelief = VoiceWriteDelegation.Revoke(_key, Owner, "u", grant.Id, now);
        (await Run(header)).Succeeded.ShouldBeFalse();
    }

    [Fact]
    public void 只接受当前客户端的设备签名且只读签名不能放行()
    {
        var grant = Register();
        var query = Sign(grant, "status");
        VoiceWriteDelegation.Verify(grant, query).ShouldBeTrue();
        VoiceWriteDelegation.Boost(_key, query, Voice, Now).ShouldBeNull();
        var cmd = Sign(grant);
        VoiceWriteDelegation.Verify(grant, cmd).ShouldBeTrue();
        VoiceWriteDelegation.Verify(grant, cmd with { Signature = query.Signature }).ShouldBeFalse();
        VoiceWriteDelegation.Verify(grant, cmd with { Revision = Guid.NewGuid().ToString("N") }).ShouldBeFalse();
        VoiceWriteDelegation.Verify(grant, cmd with { GrantId = Guid.NewGuid().ToString("N") }).ShouldBeFalse();
        VoiceWriteDelegation.Verify(grant, cmd with { KeyId = Guid.NewGuid().ToString("N") }).ShouldBeFalse();
        VoiceWriteDelegation.Verify(grant, cmd with { Signature = "bad" }).ShouldBeFalse();
        VoiceWriteCommand.Parse(cmd.Payload + "." + cmd.Signature, Now.AddMinutes(-2)).ShouldBeNull();
        VoiceWriteCommand.Parse(cmd.Payload + "." + cmd.Signature, Now.AddSeconds(16)).ShouldBeNull();
        VoiceWriteCommand.Parse(cmd.Payload.Replace("boost", "restore") + "." + cmd.Signature, Now).ShouldBeNull();
        VoiceWriteCommand.Parse("Bearer fake", Now).ShouldBeNull();
        VoiceWriteCommand.Parse("ApiKey fake", Now).ShouldBeNull();
    }

    [Fact]
    public void 只放到五百并发重放提前恢复后重放和跨日均不能再加码()
    {
        var grant = Register();
        var cmd = Sign(grant);
        McpReliefPolicy.Limit(_key, "write", Now).Current.ShouldBe(200);
        var render = new RenderArgs<AgentApiKey>(BsonSerializer.LookupSerializer<AgentApiKey>(), BsonSerializer.SerializerRegistry);
        var cas = VoiceWriteController.Unchanged(_key).Render(render).ToString();
        cas.ShouldContain(cmd.Revision);
        cas.ShouldContain("ReadOnly", Case.Insensitive);
        cas.ShouldContain("Scopes", Case.Insensitive);
        _key.McpRelief = VoiceWriteDelegation.Boost(_key, cmd, Voice, Now).ShouldNotBeNull();
        var saved = BsonSerializer.Deserialize<AgentApiKey>(_key.ToBson());
        JsonSerializer.Serialize(saved).ShouldNotContain(Code);
        VoiceWriteController.Unchanged(saved).Render(render).ToString().ShouldNotContain(cmd.Revision);
        McpReliefPolicy.Limit(saved, "write", Now).Current.ShouldBe(500);
        McpReliefPolicy.Limit(saved, "image", Now).Current.ShouldBe(50);
        McpReliefPolicy.Limit(saved, "rate", Now).Current.ShouldBe(60);
        McpReliefPolicy.Limit(saved, "write", Now.Date.AddDays(1)).Current.ShouldBe(200);
        saved.McpRelief!.History.Last().ActorName.ShouldBe("小张");
        saved.McpRelief.History.Last().VoiceGrantId.ShouldBe(grant.Id);
        VoiceWriteDelegation.Boost(_key, cmd, Voice, Now).ShouldBeNull();
        VoiceWriteDelegation.Boost(_key, Sign(grant), Voice, Now).ShouldBeNull();
        _key.McpRelief = McpReliefPolicy.Append(_key, Now, McpReliefPolicy.Plan(_key, "write", true, Now, Owner, null));
        VoiceWriteDelegation.Boost(_key, cmd, Voice, Now).ShouldBeNull();
        VoiceWriteDelegation.Boost(_key, Sign(grant), Voice, Now.AddSeconds(15)).ShouldBeNull();
        McpReliefPolicy.Limit(_key, "write", Now).Current.ShouldBe(200);
    }

    [Fact]
    public void 客户端和语音权限变化后失效且不能在其他环境使用()
    {
        var grant = Register();
        var cmd = Sign(grant);
        VoiceWriteDelegation.Boost(_key, cmd, Array.Empty<string>(), Now).ShouldBeNull();
        foreach (var mutate in new Action<AgentApiKey>[]
        {
            k => k.IsActive = false, k => k.ReadOnly = true, k => k.OwnerUserId = "other",
            k => k.RevokedAt = Now, k => k.ExpiresAt = Now.AddMinutes(-1), k => k.McpDailyWriteQuota = 500,
            k => k.McpRelief!.VoiceGrants![0].DeploymentSlug = "another-environment",
            k => k.McpRelief!.VoiceGrants![0].ExpiresAt = Now
        })
        {
            var other = BsonSerializer.Deserialize<AgentApiKey>(_key.ToBson());
            mutate(other);
            VoiceWriteDelegation.Boost(other, cmd, Voice, Now).ShouldBeNull();
        }
        foreach (var stamp in new[] { ("settings", "write"), ("read-only-on", "permission"), ("voice-disabled", "permission") })
        {
            var copy = BsonSerializer.Deserialize<AgentApiKey>(_key.ToBson());
            copy.McpRelief = McpReliefPolicy.Append(copy, Now, McpReliefPolicy.Stamp(copy, Owner, Now, stamp.Item1, stamp.Item2));
            VoiceWriteDelegation.Current(copy, Now).ShouldBeNull();
        }
    }

    [Theory]
    [InlineData(true, 200)]
    [InlineData(false, 500)]
    public void 撤销只结束本设备放行并保留手动调整和历史(bool delegated, int expected)
    {
        var grant = Register();
        _key.McpRelief = delegated ? VoiceWriteDelegation.Boost(_key, Sign(grant), Voice, Now)
            : McpReliefPolicy.Append(_key, Now, McpReliefPolicy.Plan(_key, "write", false, Now, Owner, null));
        _key.McpRelief = McpReliefPolicy.Append(_key, Now, McpReliefPolicy.Plan(_key, "image", false, Now, Owner, null));
        _key.McpRelief = VoiceWriteDelegation.Revoke(_key, Owner, "u", grant.Id, Now).ShouldNotBeNull();
        McpReliefPolicy.Limit(_key, "write", Now).Current.ShouldBe(expected);
        McpReliefPolicy.Limit(_key, "image", Now).Current.ShouldBe(100);
        VoiceWriteDelegation.Current(_key, Now).ShouldBeNull();
        _key.McpRelief.History.Select(x => x.Action).ShouldBe(new[] { "voice-grant", "boost", "boost", "voice-revoke" });
    }
}
