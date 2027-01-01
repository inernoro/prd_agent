using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.IdentityModel.Tokens;
using MongoDB.Bson;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Controllers;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Api.Tests.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.Security;
using PrdAgent.LlmGw.Auth;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class CdsSsoTests
{
    private const string Issuer = "https://cds.shared.test/api/oidc";
    private const string ClientId = "cds-site:map-preview";
    private const string ReturnUri = "https://map.shared.test/api/v1/auth/cds/callback";

    private static IConfiguration Preview(string branch)
    {
        var config = Configuration($"https://{branch}.shared.test/api/v1/auth/cds/callback");
        config["CdsSso:ClientId"] = $"cds-site:map-{branch}";
        config["CDS_PROJECT_ID"] = "map";
        config["CDS_PREVIEW_SSO_TRUST_GATEWAY"] = "1";
        config["MongoDB:DatabaseName"] = "mapdb";
        config["CdsSso:PreviewBindingSites"] = JsonSerializer.Serialize(new
        {
            Issuer, ProjectId = "map", Database = "mapdb",
            Sites = new Dictionary<string, string> { ["map-preview"] = "https://map.shared.test" }
        });
        return config;
    }

    private static IDeploymentLoginPolicies LoginPolicies(DeploymentLoginPolicy? policy = null)
    {
        var policies = new Mock<IDeploymentLoginPolicies>();
        policies.Setup(p => p.ReadAsync(It.IsAny<CancellationToken>())).ReturnsAsync(policy ?? new());
        return policies.Object;
    }

    [Fact]
    public async Task MapAndPairedGatewayShareDeploymentPolicyAcrossRequests()
    {
        var policy = new DeploymentLoginPolicy();
        using var server = new TestServer(new WebHostBuilder()
            .ConfigureServices(services =>
            {
                services.AddControllers().AddApplicationPart(typeof(CdsSsoController).Assembly).AddControllersAsServices();
                services.AddTransient(_ => GatewayController(GatewayPreview(), policy));
            })
            .Configure(app => app.UseRouting().UseAuthorization().UseEndpoints(routes => routes.MapControllers())));
        using var client = server.CreateClient();
        client.BaseAddress = new Uri("https://one.shared.test" + CdsSsoSettings.AuthPath + "/");
        client.DefaultRequestHeaders.Add("Origin", "https://gateway.shared.test");
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("gateway/status")).StatusCode);
        policy.Page = new() { MethodOrder = [MapLoginSettings.Google] };
        foreach (var path in new[] { "start", "status/start", "gateway/status", "callback?state=gw-" + new string('a', 43) })
            Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(path)).StatusCode);
        using var form = new FormUrlEncodedContent(new Dictionary<string, string> { ["returnTo"] = "/" });
        Assert.Equal(HttpStatusCode.NotFound, (await client.PostAsync("gateway/start", form)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.PostAsync("complete", null)).StatusCode);
        policy.Page.MethodOrder = [DeploymentLoginPolicies.Cds];
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("gateway/status")).StatusCode);
    }

    private static CdsSsoController GatewayController(IConfiguration config, DeploymentLoginPolicy? policy = null)
    {
        var settings = CdsSsoSettings.Read(config);
        var factory = new Mock<IHttpClientFactory>();
        factory.Setup(f => f.CreateClient(It.IsAny<string>())).Returns(() => new HttpClient(new FixtureHandler(r =>
            new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(
                r.RequestUri!.AbsolutePath.EndsWith("/jwks", StringComparison.Ordinal) ? "{\"keys\":[]}" :
                JsonSerializer.Serialize(new { issuer = Issuer, authorization_endpoint = Issuer + "/auth",
                    token_endpoint = Issuer + "/token", userinfo_endpoint = Issuer + "/me", jwks_uri = Issuer + "/jwks" })) })));
        var context = new DefaultHttpContext();
        context.Request.Host = new HostString("one.shared.test");
        context.Request.Scheme = "https";
        context.Request.Headers.Origin = "https://gateway.shared.test";
        return new CdsSsoController(settings, new CdsSsoClient(settings, factory.Object), null!,
            new EphemeralDataProtectionProvider(), null!, null!, null!, config, NullLogger<CdsSsoController>.Instance, LoginPolicies(policy))
            { ControllerContext = new() { HttpContext = context } };
    }

    private static IConfiguration GatewayPreview()
    {
        var config = Preview("one");
        config["CDS_PREVIEW_URL"] = "https://one.shared.test";
        config["CDS_CONSOLE_URL"] = "https://gateway.shared.test";
        return config;
    }

    [Theory]
    [InlineData(true, "1", true, "/api/v1/auth/cds/start?returnUrl=%2Fsettings&useCurrentAccount=true")]
    [InlineData(false, "1", true, "/login?returnUrl=%2Fsettings&cdsChecked=1")]
    [InlineData(true, "0", true, "/login?returnUrl=%2Fsettings&cdsChecked=1")]
    [InlineData(true, "1", false, "/login?cdsChecked=1")]
    public void CdsIdentityStartsNormalLoginOnlyForMatchingReadyProjectCheck(
        bool automatic, string ready, bool valid, string expected)
    {
        var config = Preview("one");
        config["CdsSso:ClientId"] = "cds-site:project:map";
        var controller = GatewayController(config);
        var check = Assert.IsType<RedirectResult>(controller.StartProjectCheck("/settings", automatic));
        var uri = new Uri(check.Url);
        Assert.Equal("/api/hosted-sso/project-session", uri.AbsolutePath);
        var state = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(uri.Query)["state"].ToString();
        controller.Request.Headers.Cookie = Assert.Single(controller.Response.Headers.SetCookie)!.Split(';')[0];
        var result = controller.CompleteProjectCheck(valid ? state : "other", ready);
        Assert.Equal(expected, Assert.IsType<LocalRedirectResult>(result).Url);
        Assert.DoesNotContain(controller.Response.Headers.SetCookie, value => value!.StartsWith("__Host-map-cds-ready="));
    }

    [Fact]
    public void GatewayPreviewLifetimeDefaultsToThirtyDaysAndRespectsConfiguredBounds()
    {
        Assert.Equal(TimeSpan.FromDays(30), CdsSsoClient.MaxLifetime);

        var defaultConfig = GatewayPreview();
        Assert.Equal(30 * 24 * 60, GatewayController(defaultConfig).GatewayAccessLimitMinutes());

        var customDays = GatewayPreview();
        customDays["LlmGwJwt:LifetimeDays"] = "14";
        Assert.Equal(14 * 24 * 60, GatewayController(customDays).GatewayAccessLimitMinutes());

        var clampedDays = GatewayPreview();
        clampedDays["LlmGwJwt:LifetimeDays"] = "90";
        Assert.Equal(30 * 24 * 60, GatewayController(clampedDays).GatewayAccessLimitMinutes());

        var shortenedFederation = GatewayPreview();
        shortenedFederation["LlmGwJwt:MapSsoLifetimeMinutes"] = "45";
        Assert.Equal(45, GatewayController(shortenedFederation).GatewayAccessLimitMinutes());
    }

    [Fact]
    public async Task GatewayOnlyAcceptsTheExplicitPreviewPair()
    {
        foreach (var (key, value) in new[] {
            ("CDS_PREVIEW_SSO_TRUST_GATEWAY", "0"), ("CDS_PREVIEW_URL", "https://two.shared.test"),
            ("CDS_CONSOLE_URL", ""), ("CDS_CONSOLE_URL", "http://gateway.shared.test"),
            ("CDS_CONSOLE_URL", "https://cds.shared.test"), ("CDS_CONSOLE_URL", "https://gateway.shared.test/login"),
            ("CdsSso:ClientId", "cds-site:project:map") })
        {
            var config = GatewayPreview();
            config[key] = value;
            var invalid = GatewayController(config);
            Assert.IsType<NotFoundResult>(invalid.GatewayStatus());
            Assert.IsType<NotFoundResult>(await invalid.StartGateway("/", default));
        }
        var controller = GatewayController(GatewayPreview());
        foreach (var origin in new[] { "", "null", "https://gateway.shared.test.example", "https://two.shared.test" })
        {
            controller.Request.Headers.Origin = origin;
            var result = await controller.StartGateway("/", default);
            Assert.Equal(403, Assert.IsType<StatusCodeResult>(result).StatusCode);
            Assert.False(controller.Response.Headers.ContainsKey("Set-Cookie"));
        }
        controller.Request.Host = new HostString("two.shared.test");
        Assert.IsType<NotFoundResult>(controller.GatewayStatus());
    }

    [Fact]
    public async Task GatewayUsesIndependentFlowCookieAndReturnsToConsoleOnFailure()
    {
        var controller = GatewayController(GatewayPreview());
        var hint = Assert.IsType<ContentResult>(controller.GatewayStatus()).Content;
        Assert.Contains("bindingCheck=live", hint);
        Assert.Contains("s.switchAccount === true ? 'switch-account' : 'signed-out'", hint);
        Assert.Contains("frame-ancestors https://gateway.shared.test;", controller.Response.Headers.ContentSecurityPolicy.ToString());
        Assert.DoesNotContain("ticket", hint);
        const string destination = "/usage?range=day&filter=mine";
        var start = Assert.IsType<RedirectResult>(await controller.StartGateway(destination, default));
        var query = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(new Uri(start.Url).Query);
        Assert.Equal("https://one.shared.test/api/v1/auth/cds/callback", query["redirect_uri"].ToString());
        Assert.Equal("S256", query["code_challenge_method"].ToString());
        Assert.Equal("cds-current-account", query["login_hint"].ToString());
        var cookie = Assert.Single(controller.Response.Headers.SetCookie)!;
        Assert.StartsWith("__Host-map-cds-gateway-flow=", cookie);
        Assert.Contains("httponly", cookie.ToLowerInvariant());
        Assert.Contains("secure", cookie.ToLowerInvariant());
        controller.Request.Headers.Cookie = cookie.Split(';')[0];
        var state = query["state"].ToString();
        var stale = Assert.IsType<RedirectResult>(await controller.Callback(state[..^1] + "!", null, "access_denied", default));
        Assert.Equal("https://gateway.shared.test/login?cdsSso=expired", stale.Url);
        var cancel = Assert.IsType<RedirectResult>(await controller.Callback(state, null, "access_denied", default));
        var retry = new Uri(cancel.Url);
        Assert.Equal("https://gateway.shared.test/login", retry.GetLeftPart(UriPartial.Path));
        var retryQuery = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(retry.Query);
        Assert.Equal("cancelled", retryQuery["cdsSso"].ToString());
        Assert.Equal(destination, retryQuery["returnTo"].ToString());
        Assert.DoesNotContain("__Host-map-cds-ready", controller.Response.Headers.SetCookie.ToString());
    }

    [Theory]
    [InlineData("/logs?requestId=sample", "/logs?requestId=sample")]
    [InlineData("https://other.test/", "/")]
    [InlineData("//other.test/", "/")]
    [InlineData("/%2fother.test", "/")]
    [InlineData("/logs/../auth/map", "/")]
    [InlineData("/auth/map?via=cds", "/")]
    [InlineData("/login", "/")]
    public void GatewayReturnStaysInsideTheConsole(string path, string expected) =>
        Assert.Equal(expected, CdsSsoController.GatewayDestination(path));

    [Fact]
    public async Task DirectTicketIsReadableOnlyInTheIssuingPreviewAndRequiresALiveSource()
    {
        var database = new Mock<IMongoDatabase>();
        var tickets = new Mock<IMongoCollection<BsonDocument>>();
        database.Setup(d => d.GetCollection<BsonDocument>("llmgw_map_sso_tickets", null)).Returns(tickets.Object);
        BsonDocument? saved = null;
        tickets.Setup(t => t.InsertOneAsync(It.IsAny<BsonDocument>(), null, It.IsAny<CancellationToken>()))
            .Callback<BsonDocument, InsertOneOptions, CancellationToken>((doc, _, _) => saved = doc)
            .Returns(Task.CompletedTask);
        var user = new User { UserId = "map-id", Username = "person", DisplayName = "Person" };
        var now = DateTime.UtcNow;
        var scope = MapPreviewGrant.Scope("map", "https://one.shared.test")!;
        var grant = new MapPreviewGrant(Guid.NewGuid().ToString("N"), scope, now.AddSeconds(35));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            LlmGatewaySsoController.IssueAsync(database.Object, user, false, grant, null, default));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            LlmGatewaySsoController.IssueAsync(database.Object, user, true, grant, "check", default));
        Assert.Null(saved);

        var (code, expires) = await LlmGatewaySsoController.IssueAsync(database.Object, user, false, grant, "check", default);
        Assert.NotNull(saved);
        Assert.Equal(43, code.Length);
        Assert.Equal(MapSsoTicketStore.HashCode(code), saved["CodeHash"].AsString);
        Assert.DoesNotContain(code, saved.ToString());
        Assert.Equal(MapSsoTicketStore.Audience, saved["Audience"].AsString);
        Assert.Equal("map-id", saved["MapUserId"].AsString);
        Assert.Equal("check", saved[MapPreviewGrant.CheckField].AsString);
        Assert.True(expires <= grant.ExpiresAt);
        Assert.True(MapSsoTicketStore.TryReadGrant(saved, scope, now, out var read));
        Assert.Equal(grant.SessionId, read!.SessionId);
        Assert.False(MapSsoTicketStore.TryReadGrant(saved, null, now, out _));
        Assert.False(MapSsoTicketStore.TryReadGrant(saved, MapPreviewGrant.Scope("map", "https://two.shared.test"), now, out _));
        Assert.False(MapSsoTicketStore.TryReadGrant(saved, scope, now.AddMinutes(1), out _));
    }

    [Fact]
    public void PreviewSharesOnlyBindingScopeWithinProjectIssuerAndDatabase()
    {
        var a = CdsSsoSettings.Read(Preview("one"));
        var b = CdsSsoSettings.Read(Preview("two"));
        Assert.NotNull(a.PreviewBindingScope);
        Assert.Equal(a.PreviewBindingScope, b.PreviewBindingScope);
        Assert.NotEqual(a.Scope, b.Scope);
        Assert.Equal(CdsSsoSettings.Read(Configuration(ReturnUri)).Scope, Assert.Single(a.LegacyBindingScopes));
        Assert.Null(CdsSsoSettings.Read(Configuration(ReturnUri)).PreviewBindingScope);
        foreach (var (key, value) in new[] {
            ("CDS_PROJECT_ID", "other"), ("MongoDB:DatabaseName", "isolated"),
            ("CdsSso:Issuer", "https://other.shared.test/api/oidc"),
            ("CDS_PREVIEW_SSO_TRUST_GATEWAY", "0"), ("CdsSso:ClientId", "cds-site:project:map") })
        {
            var config = Preview("two");
            config[key] = value;
            var isolated = CdsSsoSettings.Read(config);
            Assert.NotEqual(a.PreviewBindingScope, isolated.PreviewBindingScope);
            Assert.Empty(isolated.LegacyBindingScopes);
        }
        var malformed = Preview("two");
        malformed["CdsSso:PreviewBindingSites"] = "{";
        Assert.Empty(CdsSsoSettings.Read(malformed).LegacyBindingScopes);
    }

    [Fact]
    public async Task BindingProbeUsesOnlyConfiguredSiteAndRejectsOtherProjects()
    {
        var factory = new Mock<IHttpClientFactory>();
        var calls = 0;
        var project = "other";
        factory.Setup(f => f.CreateClient(nameof(CdsSsoClient))).Returns(() => new HttpClient(new FixtureHandler(request =>
        {
            calls++;
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal("https://cds.shared.test/api/hosted-sso/panel/check", request.RequestUri!.AbsoluteUri);
            Assert.Null(request.Headers.Authorization);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(JsonSerializer.Serialize(new { sub = "person", projectId = project }),
                    System.Text.Encoding.UTF8, "application/json")
            };
        })));
        var settings = CdsSsoSettings.Read(Preview("one"));
        var client = new CdsSsoClient(settings, factory.Object);
        var proof = new string('A', 43);
        var ct = CancellationToken.None;
        var isolated = new CdsSsoClient(CdsSsoSettings.Read(Configuration(ReturnUri)), factory.Object);
        Assert.Null(await isolated.CheckBindingTicketAsync(proof, ct));
        Assert.Null(await client.CheckBindingTicketAsync(new string('!', 43), ct));
        Assert.Equal(0, calls);
        Assert.Null(await client.CheckBindingTicketAsync(proof, ct));
        project = "map";
        Assert.Equal("person", await client.CheckBindingTicketAsync(proof, ct));
        Assert.Equal(2, calls);
    }

    [Fact]
    public void ConflictingHistoricalPreferencesRequireChoiceUntilUserSetsDefault()
    {
        var a = new CdsSsoAccountBinding { Scope = "first", LocalAccount = "a" };
        var b = new CdsSsoAccountBinding { Scope = "second", LocalAccount = "b" };
        Assert.Null(CdsSsoSessions.ResolvePreference([], "project").Account);
        Assert.True(CdsSsoSessions.ResolvePreference([a, b], "project").Choose);
        var added = new CdsSsoAccountBinding { Scope = "project", LocalAccount = "c" };
        Assert.Equal(("a", false), CdsSsoSessions.ResolvePreference([added, a], "project"));
        Assert.True(CdsSsoSessions.ResolvePreference([added, a, b], "project").Choose);
        var stale = new CdsSsoAccountBinding { Scope = "project", LocalAccount = "b", PreferredAccount = "unknown" };
        Assert.True(CdsSsoSessions.ResolvePreference([stale, a, b], "project").Choose);
        var saved = new CdsSsoAccountBinding { Scope = "project", LocalAccount = "c", AdditionalAccounts = ["b"], PreferredAccount = "b" };
        var result = CdsSsoSessions.ResolvePreference([saved, a, b], "project");
        Assert.False(result.Choose);
        Assert.Equal("b", result.Account);
    }

    [Fact]
    public void LoginIsOptInAndLimitedToTheConfiguredHost()
    {
        var request = new DefaultHttpContext().Request;
        request.Host = new HostString("map.shared.test");
        var disabled = CdsSsoSettings.Read(new ConfigurationBuilder().Build());
        Assert.False(disabled.IsForRequest(request));

        var enabled = CdsSsoSettings.Read(Configuration(ReturnUri));
        Assert.True(enabled.IsForRequest(request));
        request.Host = new HostString("another.preview.test");
        Assert.False(enabled.IsForRequest(request));
        request.Host = new HostString("map.shared.test:8443");
        Assert.False(enabled.IsForRequest(request));
        Assert.Throws<InvalidOperationException>(() => CdsSsoSettings.Read(Configuration("http://map.shared.test/api/v1/auth/cds/callback")));
        Assert.Throws<InvalidOperationException>(() => CdsSsoSettings.Read(Configuration("https://cds.shared.test/api/v1/auth/cds/callback")));
        Assert.Throws<InvalidOperationException>(() => CdsSsoSettings.Read(Configuration(ReturnUri + "?extra=1")));
        Assert.Equal("existing-map-id", enabled.LocalAccount("cds-user-1"));
        Assert.Null(enabled.LocalAccount("another-cds-id"));
    }

    [Fact]
    public void ForwardedPublicHostRequiresTheConfiguredProxyAndAnExactAuthority()
    {
        var config = Configuration(ReturnUri);
        var context = new DefaultHttpContext();
        var request = context.Request;
        request.Host = new HostString("127.0.0.1:5500");
        request.Headers[CdsSsoSettings.ForwardedHostHeader] = "map.shared.test";
        context.Connection.RemoteIpAddress = IPAddress.Loopback;
        Assert.False(CdsSsoSettings.Read(config).IsForRequest(request));

        config["CdsSso:TrustedProxyIps:0"] = "127.0.0.1";
        var settings = CdsSsoSettings.Read(config);
        context.Connection.RemoteIpAddress = IPAddress.Loopback.MapToIPv6();
        Assert.True(settings.IsForRequest(request));
        context.Connection.RemoteIpAddress = IPAddress.Parse("192.0.2.1");
        Assert.False(settings.IsForRequest(request));

        context.Connection.RemoteIpAddress = IPAddress.Loopback;
        request.Headers[CdsSsoSettings.ForwardedHostHeader] = "other.shared.test";
        request.Headers["X-Forwarded-Host"] = "map.shared.test";
        Assert.False(settings.IsForRequest(request));
        request.Headers[CdsSsoSettings.ForwardedHostHeader] = new[] { "map.shared.test", "other.shared.test" };
        Assert.False(settings.IsForRequest(request));
    }

    [Theory]
    [InlineData("cds-site:project:map")]
    [InlineData("cds-site:map-preview")]
    public void EnterpriseBindingProofIsBoundToTheCurrentMapHostAccountAndSession(string clientId)
    {
        var provider = new EphemeralDataProtectionProvider();
        var callback = new Uri("https://map.external.test/api/v1/auth/cds/callback");
        var settings = new CdsSsoSettings(new Uri(Issuer), clientId, callback);
        var browser = new DefaultHttpContext();

        Assert.False(CdsSsoBindingProof.Verify(browser.Request, provider, settings, "person", "session"));
        browser.Request.Host = new HostString("other.external.test");
        browser.Request.Headers.Origin = "https://map.external.test";
        CdsSsoBindingProof.RecordForRequest(browser.Request, provider, settings, "person", "session");
        Assert.False(browser.Response.Headers.ContainsKey("Set-Cookie"));

        browser.Request.Host = new HostString("map.external.test");
        browser.Request.Headers.Origin = "https://other.external.test";
        CdsSsoBindingProof.RecordForRequest(browser.Request, provider, settings, "person", "session");
        Assert.False(browser.Response.Headers.ContainsKey("Set-Cookie"));

        browser.Request.Headers.Origin = "https://map.external.test";
        CdsSsoBindingProof.RecordForRequest(browser.Request, provider, settings, "person", "session");
        var cookie = browser.Response.Headers.SetCookie.ToString();
        Assert.Contains("secure", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
        browser.Request.Headers.Cookie = cookie.Split(';', 2)[0];

        Assert.True(CdsSsoBindingProof.Verify(browser.Request, provider, settings, "person", "session"));
        Assert.False(CdsSsoBindingProof.Verify(browser.Request, provider, settings, "other", "session"));
        Assert.False(CdsSsoBindingProof.Verify(browser.Request, provider, settings, "person", "different-session"));
        Assert.False(CdsSsoBindingProof.Verify(browser.Request, provider, settings with { ClientId = "cds-site:other" }, "person", "session"));
    }

    [Theory]
    [InlineData("https://elsewhere.test/", "/")]
    [InlineData("//elsewhere.test/", "/")]
    [InlineData("/\\elsewhere.test/", "/")]
    [InlineData("/%5celsewhere.test/", "/")]
    [InlineData("/auth/sso#code=private", "/")]
    [InlineData("/login?cdsSso=complete", "/")]
    [InlineData("/document-store?entry=1&fragRef=ref", "/document-store?entry=1&fragRef=ref")]
    public void ReturnUrlStaysInMap(string value, string expected) => Assert.Equal(expected, CdsSsoController.SafeReturnUrl(value));

    [Fact]
    public void IdTokenRequiresTrustedSigningKeyIssuerAudienceLifetimeAndNonce()
    {
        using var trustedRsa = RSA.Create(2048);
        using var otherRsa = RSA.Create(2048);
        var trustedKey = new RsaSecurityKey(trustedRsa) { KeyId = "fixture-key" };
        var otherKey = new RsaSecurityKey(otherRsa) { KeyId = "fixture-key" };
        var factory = new Mock<IHttpClientFactory>();
        factory.Setup(f => f.CreateClient(It.IsAny<string>())).Returns(() => new HttpClient());
        var client = new CdsSsoClient(CdsSsoSettings.Read(Configuration(ReturnUri)), factory.Object);
        var now = DateTime.UtcNow;

        string Token(string issuer, string audience, string nonce, SecurityKey key, DateTime expires, string? secondAudience = null)
        {
            var claims = new List<Claim> { new("sub", "cds-user-1"), new("nonce", nonce) };
            if (secondAudience is not null) claims.Add(new Claim("aud", secondAudience));
            return new JwtSecurityTokenHandler().WriteToken(new JwtSecurityToken(issuer, audience, claims,
                now.AddMinutes(-2), expires, new SigningCredentials(key, SecurityAlgorithms.RsaSha256)));
        }

        Assert.Equal("cds-user-1", client.ValidateIdToken(Token(Issuer, ClientId, "expected", trustedKey, now.AddMinutes(1)), [trustedKey], "expected"));
        Assert.Null(client.ValidateIdToken(Token(Issuer, ClientId, "wrong", trustedKey, now.AddMinutes(1)), [trustedKey], "expected"));
        Assert.Null(client.ValidateIdToken(Token(Issuer, ClientId, "expected", trustedKey, now.AddMinutes(1), "another-app"), [trustedKey], "expected"));
        Assert.ThrowsAny<SecurityTokenException>(() => client.ValidateIdToken(Token(Issuer, ClientId, "expected", otherKey, now.AddMinutes(1)), [trustedKey], "expected"));
        Assert.Throws<SecurityTokenInvalidAudienceException>(() => client.ValidateIdToken(Token(Issuer, "other-site", "expected", trustedKey, now.AddMinutes(1)), [trustedKey], "expected"));
        Assert.Throws<SecurityTokenInvalidIssuerException>(() => client.ValidateIdToken(Token("https://other.test", ClientId, "expected", trustedKey, now.AddMinutes(1)), [trustedKey], "expected"));
        Assert.Throws<SecurityTokenExpiredException>(() => client.ValidateIdToken(Token(Issuer, ClientId, "expected", trustedKey, now.AddMinutes(-1)), [trustedKey], "expected"));
    }

    [Fact]
    public async Task DiscoversCdsEndpointsWithoutFollowingAnotherHost()
    {
        var settings = CdsSsoSettings.Read(Configuration(ReturnUri));
        var flow = new CdsSsoFlow("state", "nonce", "verifier", "proof", "/");
        var calls = new List<string>();

        CdsSsoClient ClientFor(string keysUri)
        {
            var factory = new Mock<IHttpClientFactory>();
            factory.Setup(f => f.CreateClient(It.IsAny<string>())).Returns(() => new HttpClient(new FixtureHandler(request =>
            {
                calls.Add(request.RequestUri!.AbsoluteUri);
                var payload = request.RequestUri.AbsolutePath.EndsWith("/jwks", StringComparison.Ordinal)
                    ? "{\"keys\":[]}"
                    : JsonSerializer.Serialize(new
                    {
                        issuer = Issuer, authorization_endpoint = Issuer + "/auth",
                        token_endpoint = Issuer + "/token", userinfo_endpoint = Issuer + "/me", jwks_uri = keysUri,
                    });
                return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(payload) };
            })));
            return new CdsSsoClient(settings, factory.Object);
        }

        var authorize = await ClientFor(Issuer + "/jwks").AuthorizationUrlAsync(flow, true, default);
        Assert.StartsWith(Issuer + "/auth?", authorize);
        Assert.Contains("prompt=select_account", authorize);
        Assert.EndsWith("/jwks", calls[1]);

        calls.Clear();
        var currentAccount = await ClientFor(Issuer + "/jwks").AuthorizationUrlAsync(flow, false, default, useCurrentAccount: true);
        Assert.Contains("login_hint=cds-current-account", currentAccount);
        Assert.DoesNotContain("prompt=", currentAccount);

        calls.Clear();
        await Assert.ThrowsAsync<InvalidOperationException>(() => ClientFor("https://elsewhere.test/jwks").AuthorizationUrlAsync(flow, false, default));
        Assert.Single(calls);
    }

    [Fact]
    public async Task CdsResponsesDoNotRedirectThroughTheSharedEgressHandler()
    {
        var config = Configuration(ReturnUri);
        var writer = new Mock<IMiduoPlanetSsoAuditWriter>();
        writer.Setup(w => w.BeginAsync(It.IsAny<ApiRequestLog>())).ReturnsAsync(true);
        var calls = new List<Uri>();
        var auditHandler = new CdsSsoAuditHandler(writer.Object, new HttpContextAccessor(), CdsSsoSettings.Read(config), config)
        {
            InnerHandler = new FixtureHandler(request =>
            {
                calls.Add(request.RequestUri!);
                return new HttpResponseMessage(HttpStatusCode.Found)
                {
                    Content = new StringContent("{}"),
                    Headers = { Location = new Uri("https://other.shared.test/userinfo") }
                };
            })
        };
        using var client = new HttpClient(new MapModelEgressHandler(nameof(CdsSsoClient), new Uri("https://gateway.shared.test/"))
        {
            InnerHandler = auditHandler
        });
        var endpoint = new Uri(Issuer + "/userinfo");
        using var response = await client.GetAsync(endpoint);

        Assert.Equal(HttpStatusCode.Found, response.StatusCode);
        Assert.Equal(endpoint, Assert.Single(calls));
    }

    [Fact]
    public async Task ExchangeAuditPreservesProtocolFailureWithoutSensitiveValues()
    {
        const string sensitive = "fixture-sensitive-token";
        const string json = "{\"error\":\"invalid_grant\",\"error_description\":\"fixture-sensitive-token\",\"sub\":null,\"preferred_username\":\"fixture-local-user\",\"access_token\":\"fixture-sensitive-token\"}";
        var config = Configuration(ReturnUri);
        var writer = new Mock<IMiduoPlanetSsoAuditWriter>();
        writer.Setup(w => w.BeginAsync(It.IsAny<ApiRequestLog>())).ReturnsAsync(true);
        ApiRequestLog? evidence = null;
        writer.Setup(w => w.CompleteAsync(It.IsAny<ApiRequestLog>())).Callback<ApiRequestLog>(log => evidence = log).ReturnsAsync(true);
        var handler = new CdsSsoAuditHandler(writer.Object, new HttpContextAccessor(), CdsSsoSettings.Read(config), config)
        {
            InnerHandler = new FixtureHandler(_ => new HttpResponseMessage(HttpStatusCode.BadRequest) { Content = new StringContent(json) })
        };
        using var client = new HttpClient(handler);
        using var response = await client.PostAsync(Issuer + "/token", new StringContent(sensitive));

        Assert.Equal(json, await response.Content.ReadAsStringAsync());
        writer.Verify(w => w.BeginAsync(It.IsAny<ApiRequestLog>()), Times.Once);
        Assert.NotNull(evidence);
        Assert.Equal("invalid_grant", evidence.ErrorCode);
        Assert.Equal(400, evidence.StatusCode);
        Assert.DoesNotContain(sensitive, evidence.ResponseBody!);
        Assert.DoesNotContain(sensitive, evidence.RequestBody!);
        using var audit = JsonDocument.Parse(evidence.ResponseBody!);
        var fields = audit.RootElement.GetProperty("upstreamResponse").GetProperty("fields");
        Assert.Equal("present", fields.GetProperty("preferred_username").GetProperty("state").GetString());
        Assert.DoesNotContain("fixture-local-user", evidence.ResponseBody!);
        Assert.Equal("null", fields.GetProperty("sub").GetProperty("state").GetString());
        Assert.Equal("missing", fields.GetProperty("id_token").GetProperty("state").GetString());
    }

    [Theory]
    [InlineData("<html>sample private content</html>", "markup")]
    [InlineData("{\"status\":\"sample private content\"", "json_object")]
    public async Task UnparseableResponseRetainsRedactedAuditEvidence(string content, string format)
    {
        var config = Configuration(ReturnUri);
        var writer = new Mock<IMiduoPlanetSsoAuditWriter>();
        ApiRequestLog? evidence = null;
        writer.Setup(w => w.BeginAsync(It.IsAny<ApiRequestLog>()))
            .Callback<ApiRequestLog>(log => evidence = log).ReturnsAsync(true);
        var handler = new CdsSsoAuditHandler(writer.Object, new HttpContextAccessor(), CdsSsoSettings.Read(config), config)
        {
            InnerHandler = new FixtureHandler(_ => new HttpResponseMessage(HttpStatusCode.BadGateway)
            {
                Content = new StringContent(content)
            })
        };
        using var client = new HttpClient(handler);
        await Assert.ThrowsAnyAsync<JsonException>(() => client.GetAsync(Issuer + "/userinfo"));

        Assert.NotNull(evidence);
        Assert.Equal("invalid_json", evidence.ErrorCode);
        Assert.Equal(502, evidence.StatusCode);
        Assert.DoesNotContain("sample private content", evidence.ResponseBody!);
        using var audit = JsonDocument.Parse(evidence.ResponseBody!);
        var summary = audit.RootElement.GetProperty("upstreamResponse");
        Assert.Equal(format, summary.GetProperty("format").GetString());
        Assert.False(summary.GetProperty("parseSucceeded").GetBoolean());
        Assert.Matches("^[0-9a-f]{64}$", summary.GetProperty("bodyFingerprint").GetString()!);
        Assert.Equal("complete_body", summary.GetProperty("fingerprintScope").GetString());
    }

    [Fact]
    public async Task EmptyBearerChallengeOnUserInfoDoesNotThrowJsonReaderException()
    {
        var config = Configuration(ReturnUri);
        var writer = new Mock<IMiduoPlanetSsoAuditWriter>();
        ApiRequestLog? evidence = null;
        writer.Setup(w => w.BeginAsync(It.IsAny<ApiRequestLog>()))
            .Callback<ApiRequestLog>(log => evidence = log).ReturnsAsync(true);
        var handler = new CdsSsoAuditHandler(writer.Object, new HttpContextAccessor(), CdsSsoSettings.Read(config), config)
        {
            InnerHandler = new FixtureHandler(_ => new HttpResponseMessage(HttpStatusCode.Unauthorized)
            {
                Content = new ByteArrayContent([])
            })
        };
        using var client = new HttpClient(handler);
        using var response = await client.GetAsync(Issuer + "/userinfo");

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.NotNull(evidence);
        Assert.Equal("invalid_token", evidence.ErrorCode);
        Assert.Equal(401, evidence.StatusCode);
    }

    [Theory]
    [InlineData("admin", "cds-fixture-session", "", true, false)]
    [InlineData("admin", "local-session", "", true, true)]
    [InlineData("admin", "cds-fixture-session", "synthetic-test", false, false)]
    [InlineData("admin", "cds-fixture-session", "agent-apikey", false, false)]
    [InlineData("desktop", "cds-fixture-session", "", false, false)]
    [InlineData("admin", "", "", false, false)]
    public void MapAccessDoesNotGrantIndependentFederation(string client, string key, string type, bool read, bool issue)
    {
        var session = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("clientType", client), new Claim("sessionKey", key), new Claim("authType", type)], "jwt"));
        Assert.Equal(issue, FederatedConsoleSessionPolicy.IsIndependentBrowserSession(session));
        var http = new DefaultHttpContext { User = session };
        Assert.Equal(issue, FederatedConsoleSessionPolicy.CanUseMap(http));
        Assert.Equal(issue, FederatedConsoleSessionPolicy.TryGetGatewayAccess(http, "preview", DateTime.UtcNow, out var grant));
        Assert.Null(grant);
        ((ClaimsIdentity)session.Identity!).AddClaim(new Claim("sub", "alice"));
        http.Features.Set(new CdsSsoSessions.VerifiedLogin("fixture", "alice", DateTime.UtcNow.AddMinutes(1)));
        Assert.Equal(read, FederatedConsoleSessionPolicy.CanUseMap(http));
        Assert.Equal(read, FederatedConsoleSessionPolicy.TryGetGatewayAccess(http, "preview", DateTime.UtcNow, out grant));
        Assert.Equal(read && !issue, grant is not null);
        Assert.Equal(issue, FederatedConsoleSessionPolicy.IsIndependentBrowserSession(session));
    }

    [Fact]
    public void OnlyTheVerifiedPreviewLoginMayOpenItsGateway()
    {
        var now = DateTime.UtcNow;
        var http = new DefaultHttpContext();
        var identity = new ClaimsIdentity([
            new Claim("clientType", "admin"), new Claim("sub", "alice"), new Claim("sessionKey", "cds-fixture")
        ], "jwt");
        http.User = new ClaimsPrincipal(identity);
        Assert.False(FederatedConsoleSessionPolicy.TryGetGatewayAccess(http, "preview", now, out _));
        var verified = new CdsSsoSessions.VerifiedLogin(Guid.NewGuid().ToString("N"), "alice", now.AddMinutes(2));
        http.Features.Set(verified);
        Assert.False(FederatedConsoleSessionPolicy.TryGetGatewayAccess(http, null, now, out _));
        Assert.False(FederatedConsoleSessionPolicy.TryGetGatewayAccess(http, "preview", verified.ExpiresAt, out _));
        Assert.True(FederatedConsoleSessionPolicy.TryGetGatewayAccess(http, "preview", now, out var grant));
        Assert.Equal(verified.Id, grant!.SessionId);
        Assert.Equal(verified.ExpiresAt, grant.ExpiresAt);
        Assert.False(FederatedConsoleSessionPolicy.IsIndependentBrowserSession(http.User));
        http.Features.Set(verified with { ExpiresAt = now.AddMinutes(-1) });
        Assert.False(FederatedConsoleSessionPolicy.CanUseMap(http));
        http.Features.Set(verified with { UserId = "bob" });
        Assert.False(FederatedConsoleSessionPolicy.CanUseMap(http));
        Assert.False(FederatedConsoleSessionPolicy.TryGetGatewayAccess(http, "preview", now, out _));
        http.Features.Set(verified);
        identity.AddClaim(new Claim("isRoot", "1"));
        Assert.False(FederatedConsoleSessionPolicy.CanUseMap(http));
        Assert.False(FederatedConsoleSessionPolicy.TryGetGatewayAccess(http, "preview", now, out _));
    }

    [Fact]
    public async Task VerifiedCdsLoginCannotReadOrChangeExportSettingsOrInspectDataScope()
    {
        var http = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity([
                new Claim("clientType", "admin"), new Claim("sub", "alice"), new Claim("sessionKey", "cds-fixture")
            ], "jwt"))
        };
        http.Features.Set(new CdsSsoSessions.VerifiedLogin("fixture", "alice", DateTime.UtcNow.AddMinutes(2)));
        Assert.True(FederatedConsoleSessionPolicy.CanUseMap(http));
        var provider = new DataSyncProviderController(null!, Configuration(ReturnUri), NullLogger<DataSyncProviderController>.Instance)
        {
            ControllerContext = new() { HttpContext = http }
        };
        var ct = CancellationToken.None;
        foreach (var result in new[] {
            await provider.ScopeCatalog(null, ct),
            await provider.GetProviderSettings(ct),
            await provider.UpdateProviderSettings(new(), ct),
        })
        {
            var denial = Assert.IsType<ObjectResult>(result);
            Assert.Equal(StatusCodes.Status403Forbidden, denial.StatusCode);
            Assert.Equal("MAP_INDEPENDENT_LOGIN_REQUIRED", Assert.IsType<ApiResponse<object>>(denial.Value).Error?.Code);
        }
    }

    [Fact]
    public async Task LabCannotIssueAnIndependentSessionForACdsLogin()
    {
        var session = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim(ClaimTypes.NameIdentifier, "fixture-user"), new Claim("sessionKey", "cds-fixture-session")], "jwt"));
        var jwt = new Mock<IJwtService>(MockBehavior.Strict);
        var sessions = new Mock<IAuthSessionService>(MockBehavior.Strict);
        var lab = new LabController(null!, Configuration(ReturnUri), NullLogger<LabController>.Instance,
            null!, null!, null!, null!, null!, null!, jwt.Object, sessions.Object)
        {
            ControllerContext = new() { HttpContext = new DefaultHttpContext { User = session } }
        };

        var result = Assert.IsType<ObjectResult>(await lab.Impersonate(new AdminImpersonateRequest { UserId = "fixture-user" }));

        Assert.Equal(StatusCodes.Status403Forbidden, result.StatusCode);
        Assert.Equal("MAP_INDEPENDENT_LOGIN_REQUIRED", Assert.IsType<ApiResponse<object>>(result.Value).Error?.Code);
        jwt.VerifyNoOtherCalls();
        sessions.VerifyNoOtherCalls();
    }

    [Fact]
    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    public async Task CurrentCdsSubjectCanChooseMultipleAccountsOnlyWithinItsSite()
    {
        if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")))
            throw new InvalidOperationException("Specify the isolated MongoDB test instance.");

        await using var mongo = await RunMongoFixture.CreateAsync("cds_account_link");
        var settings = CdsSsoSettings.Read(Configuration(ReturnUri));
        var protection = new EphemeralDataProtectionProvider();
        var authorized = true;
        var factory = new Mock<IHttpClientFactory>();
        factory.Setup(f => f.CreateClient(It.IsAny<string>())).Returns(() => new HttpClient(new FixtureHandler(request =>
        {
            var body = request.RequestUri!.AbsolutePath switch
            {
                "/api/oidc/.well-known/openid-configuration" => JsonSerializer.Serialize(new
                {
                    issuer = Issuer,
                    authorization_endpoint = Issuer + "/auth",
                    token_endpoint = Issuer + "/token",
                    userinfo_endpoint = Issuer + "/userinfo",
                    jwks_uri = Issuer + "/jwks"
                }),
                "/api/oidc/jwks" => "{\"keys\":[]}",
                "/api/oidc/userinfo" when authorized => "{\"sub\":\"linked-cds-subject\"}",
                _ => "{}"
            };
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(body, System.Text.Encoding.UTF8, "application/json")
            };
        })));
        var client = new CdsSsoClient(settings, factory.Object);
        var sessions = new CdsSsoSessions(settings, client, mongo.Db, protection);
        var first = new CdsSsoDelegation("linked-cds-subject", "map-editor", "fixture", DateTime.UtcNow.AddMinutes(5));
        var second = first with { LocalAccount = "map-reviewer" };
        var ct = CancellationToken.None;

        Assert.Equal(CdsSsoSessions.BindingResult.Linked, await sessions.BindAsync(first, ct));
        Assert.Equal(CdsSsoSessions.BindingResult.Linked, await sessions.BindAsync(second, ct));
        Assert.Equal(CdsSsoSessions.BindingResult.Linked, await sessions.BindAsync(second, ct));
        Assert.Equal(new[] { "map-editor", "map-reviewer" }, await sessions.BoundAccountsAsync(first.Subject, ct));
        Assert.True(await sessions.HasBindingAsync(second.LocalAccount, ct));
        Assert.Equal(first.LocalAccount, (await sessions.ResolveLoginAsync(first.Subject, ct)).Account);

        await sessions.RememberAccountAsync(second.Subject, second.LocalAccount, ct);
        Assert.Equal(second.LocalAccount, (await sessions.ResolveLoginAsync(first.Subject, ct)).Account);
        await sessions.RememberAccountAsync(second.Subject, "unbound-user", ct);
        Assert.Equal(second.LocalAccount, (await sessions.ResolveLoginAsync(first.Subject, ct)).Account);
        Assert.True(await sessions.IsAuthorizedAsync(first, ct));
        Assert.False(await sessions.IsAuthorizedAsync(first with { LocalAccount = "unbound-user" }, ct));
        await mongo.Db.Users.InsertManyAsync([
            new User { UserId = first.LocalAccount, Username = "map-editor" },
            new User { UserId = second.LocalAccount, Username = "map-reviewer", Status = UserStatus.Disabled },
            new User { UserId = "unbound-user", Username = "unbound-user" }
        ], cancellationToken: ct);
        var available = Assert.Single(await sessions.BoundLoginUsersAsync(first.Subject, ct));
        Assert.Equal(first.LocalAccount, available.UserId);
        Assert.Null(await sessions.FindLoginUserAsync(second.LocalAccount, ct));

        var context = new DefaultHttpContext();
        context.Request.Host = new HostString("map.shared.test");
        context.Request.Headers.Origin = "https://map.shared.test";
        context.User = new ClaimsPrincipal(new ClaimsIdentity([
            new Claim("sub", first.LocalAccount), new Claim("clientType", "admin"),
            new Claim("sessionKey", CdsSsoSessions.SessionKey("fixture-login"))], "jwt"));
        context.Features.Set(new CdsSsoSessions.VerifiedLogin("fixture", first.LocalAccount, DateTime.UtcNow.AddMinutes(2)));
        var controller = new CdsSsoController(settings, client, sessions, protection, null!, null!, null!,
            Configuration(ReturnUri), NullLogger<CdsSsoController>.Instance, LoginPolicies()) { ControllerContext = new() { HttpContext = context } };
        var panel = Assert.IsType<OkObjectResult>(await controller.Binding(ct, panel: true));
        var data = JsonSerializer.SerializeToElement(panel.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("data");
        Assert.True(data.GetProperty("linked").GetBoolean());
        Assert.True(data.GetProperty("eligible").GetBoolean());
        Assert.Equal("reauth", data.GetProperty("verification").GetString());
        Assert.Equal(first.LocalAccount, data.GetProperty("account").GetString());
        Assert.IsType<ForbidResult>(await controller.StartBinding(new(PanelReturnUrl: "/"), null!, ct));

        var otherSite = new CdsSsoSessions(settings with { ClientId = "cds-site:another-preview" },
            client, mongo.Db, protection);
        Assert.Empty(await otherSite.BoundAccountsAsync(first.Subject, ct));
        Assert.Empty(await sessions.BoundAccountsAsync("another-subject", ct));

        var preview = new CdsSsoSessions(CdsSsoSettings.Read(Preview("one")), client, mongo.Db, protection);
        var sibling = new CdsSsoSessions(CdsSsoSettings.Read(Preview("two")), client, mongo.Db, protection);
        Assert.Equal(second.LocalAccount, (await preview.ResolveLoginAsync(first.Subject, ct)).Account);
        Assert.Empty(await preview.BoundAccountsAsync("another-subject", ct));
        Assert.True(await preview.HasBindingAsync(first.LocalAccount, ct));
        Assert.Equal(first.LocalAccount, Assert.Single(await preview.BoundLoginUsersAsync(first.Subject, ct)).UserId);
        await preview.RememberAccountAsync(first.Subject, first.LocalAccount, ct);
        Assert.Equal(first.LocalAccount, (await sibling.ResolveLoginAsync(first.Subject, ct)).Account);
        Assert.Equal(second.LocalAccount, (await sessions.ResolveLoginAsync(first.Subject, ct)).Account);
        Assert.Equal(CdsSsoSessions.BindingResult.Linked, await preview.BindAsync(first with { LocalAccount = "third" }, ct));
        Assert.Contains("third", await sibling.BoundAccountsAsync(first.Subject, ct));
        Assert.DoesNotContain("third", await sessions.BoundAccountsAsync(first.Subject, ct));

        var pendingKey = CdsSsoSessions.SessionKey("fixture-choice");
        var choice = first with { LocalAccount = "" };
        Assert.True(await sessions.AddAsync(pendingKey, choice, ct));
        Assert.Null(await preview.RedeemAsync(pendingKey, ct));
        Assert.Equal(choice, await sessions.ReadPendingAsync(pendingKey, ct));
        Assert.Equal(choice, await sessions.RedeemAsync(pendingKey, ct));
        Assert.Null(await sessions.RedeemAsync(pendingKey, ct));

        var key = CdsSsoSessions.SessionKey("preview-gateway");
        Assert.True(await sessions.AddAsync(key, first, ct));
        Assert.NotNull(await sessions.RedeemAsync(key, ct));
        var role = available.Role.ToString();
        var login = await sessions.VerifyCurrentAsync(key, first.LocalAccount, role, first.ExpiresAt, ct);
        Assert.NotNull(login);
        var proof = sessions.ProtectGatewayCheck(login, role, 1);
        var local = new Mock<IAuthSessionService>();
        var version = 1;
        local.Setup(x => x.GetTokenVersionAsync(first.LocalAccount, "admin", ct)).ReturnsAsync(() => version);
        var permissions = new Mock<IAdminPermissionService>();
        permissions.Setup(x => x.GetEffectivePermissionsAsync(first.LocalAccount, false, ct))
            .ReturnsAsync(new[] { AdminPermissionCatalog.LlmGatewayAccess });
        Task<bool> CheckGateway() => sessions.VerifyGatewayAsync(proof, local.Object, permissions.Object, ct);
        Assert.True(await CheckGateway());
        Assert.False(await otherSite.VerifyGatewayAsync(proof, local.Object, permissions.Object, ct));
        version = 2;
        Assert.False(await CheckGateway());
        version = 1;
        authorized = false;
        Assert.False(await CheckGateway());
        Assert.False(await sessions.IsAuthorizedAsync(first, ct));
        Assert.False(await sibling.IsAuthorizedAsync(first, ct));
    }

    private static IConfiguration Configuration(string redirectUri) => new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
        ["CdsSso:Enabled"] = "true",
        ["CdsSso:Issuer"] = Issuer,
        ["CdsSso:ClientId"] = ClientId,
        ["CdsSso:RedirectUri"] = redirectUri,
        ["CdsSso:Accounts:cds-user-1"] = "existing-map-id",
        ["Jwt:Secret"] = "fixture-sso-audit-key-with-sufficient-length",
    }).Build();

    private sealed class FixtureHandler(Func<HttpRequestMessage, HttpResponseMessage> reply) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(reply(request));
    }
}
