using System.Collections.Concurrent;
using System.Formats.Cbor;
using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Api.Controllers;
using PrdAgent.Api.Models.Responses;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using StackExchange.Redis;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class MapLoginMethodsTests
{
    private const string Origin = "https://map.test";
    private const string Site = "cds-site:project:map";
    private const string Account = "map-user";
    private readonly User _user = new() { UserId = Account, Username = "map-member", Email = "match@example.net" };
    private readonly Mock<IUserService> _users = new();
    private readonly Mock<IAuthSessionService> _sessions = new();
    private readonly DeploymentLoginPolicy _policy = new();
    private readonly Mock<IMapLoginStore> _store = new();
    private readonly ConcurrentDictionary<string, MapLoginBinding> _bindings = new();
    private readonly Dictionary<string, string> _cookies = new();
    private readonly MapLoginMethodsController _controller;
    private readonly GoogleLoginClient _google;
    private readonly MapLoginProof _proof;
    private readonly LoginChallenges _challenges;
    private readonly List<ApiRequestLog> _audit = [];
    private string _nonce = "";
    private string _challenge = "";
    private bool _wrongNonce;
    private bool _readyTimeout;
    private bool _providerEnabled = true;
    private HttpStatusCode _readyStatus = HttpStatusCode.OK;
    private string? _readyBody;
    private readonly TestClock _clock = new();
    private sealed class TestClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => Now;
    }
    private string _subject = "google-user";
    private bool _reject;
    private static readonly CancellationToken Ct = default;

    public MapLoginMethodsTests()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["CdsSso:Enabled"] = "true", ["CdsSso:Issuer"] = "https://cds.test/api/oidc",
            ["CdsSso:ClientId"] = Site, ["CdsSso:RedirectUri"] = Origin + CdsSsoSettings.CallbackPath
        }).Build();
        var settings = new MapLoginSettings(config, CdsSsoSettings.Read(config));
        var protection = new EphemeralDataProtectionProvider();
        _proof = new MapLoginProof(settings, protection, NullLogger<MapLoginProof>.Instance);
        var cache = new ConcurrentDictionary<RedisKey, RedisValue>();
        var redis = new Mock<IDatabase>(MockBehavior.Strict);
        redis.Setup(d => d.StringSetAsync(It.IsAny<RedisKey>(), It.IsAny<RedisValue>(),
                LoginChallenges.Lifetime, false, When.NotExists, CommandFlags.None))
            .Returns((RedisKey key, RedisValue value, TimeSpan? _, bool _, When _, CommandFlags _) =>
                Task.FromResult(cache.TryAdd(key, value)));
        redis.Setup(d => d.StringGetDeleteAsync(It.IsAny<RedisKey>(), CommandFlags.None))
            .Returns((RedisKey key, CommandFlags _) => Task.FromResult(cache.TryRemove(key, out var data) ? data : RedisValue.Null));
        _challenges = new LoginChallenges(redis.Object, settings, protection);

        _users.Setup(s => s.GetByIdAsync(Account)).ReturnsAsync(_user);
        _store.Setup(s => s.ListAsync(Account, Ct)).ReturnsAsync(() => _bindings.Values.ToList());
        _store.Setup(s => s.AddAsync(It.IsAny<MapLoginBinding>(), Ct))
            .ReturnsAsync((MapLoginBinding b, CancellationToken _) => _bindings.TryAdd(b.Id, b));
        _store.Setup(s => s.FindAsync(It.IsAny<string>(), It.IsAny<string>(), Ct))
            .ReturnsAsync((string provider, string key, CancellationToken _) => _bindings.GetValueOrDefault(settings.BindingKey(provider, key)));
        _store.Setup(s => s.UseAsync(It.IsAny<MapLoginBinding>(), It.IsAny<long>(), Ct)).ReturnsAsync(true);
        _sessions.Setup(s => s.CreateRefreshSessionAsync(Account, "admin", Ct)).ReturnsAsync(("session", "refresh"));

        var writer = new Mock<IMiduoPlanetSsoAuditWriter>();
        writer.Setup(w => w.BeginAsync(It.IsAny<ApiRequestLog>())).Callback<ApiRequestLog>(_audit.Add).ReturnsAsync(true);
        writer.Setup(w => w.CompleteAsync(It.IsAny<ApiRequestLog>())).ReturnsAsync(true);
        var factory = new Mock<IHttpClientFactory>();
        factory.Setup(f => f.CreateClient(nameof(GoogleLoginClient))).Returns(() => new HttpClient(
            new GoogleLoginAuditHandler(writer.Object, new HttpContextAccessor(), settings, config)
            {
                InnerHandler = new IdentityCenter(this)
            }));
        _google = new GoogleLoginClient(settings, factory.Object, NullLogger<GoogleLoginClient>.Instance, _clock);
        var policies = new Mock<IDeploymentLoginPolicies>();
        policies.Setup(p => p.ReadAsync(It.IsAny<CancellationToken>())).ReturnsAsync(_policy);
        _controller = new MapLoginMethodsController(settings, _proof, _challenges, _store.Object, _google,
            _users.Object, _sessions.Object, Mock.Of<IJwtService>(), config, NullLogger<MapLoginMethodsController>.Instance, policies.Object);
        Browser();
    }

    private sealed class IdentityCenter(MapLoginMethodsTests owner) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
        {
            var uri = req.RequestUri!;
            Assert.Equal("https://cds.test", uri.GetLeftPart(UriPartial.Authority));
            if (uri.AbsolutePath == "/api/hosted-sso/google/ready")
            {
                Assert.Equal(HttpMethod.Get, req.Method);
                var query = QueryHelpers.ParseQuery(uri.Query);
                Assert.Equal(Site, query["client_id"]);
                Assert.Equal(Origin + MapLoginSettings.GoogleCallback, query["redirect_uri"]);
                if (owner._readyTimeout) await Task.Delay(Timeout.Infinite, ct);
                return new HttpResponseMessage(owner._readyStatus)
                {
                    Content = owner._readyBody is { } readyBody ? new StringContent(readyBody)
                        : JsonContent.Create(new { enabled = owner._providerEnabled })
                };
            }
            Assert.Equal("/api/hosted-sso/google/exchange", uri.AbsolutePath);
            Assert.Equal(HttpMethod.Post, req.Method);
            var body = await req.Content!.ReadFromJsonAsync<JsonElement>(cancellationToken: ct);
            Assert.Equal(Site, body.GetProperty("client_id").GetString());
            Assert.Equal(Origin + MapLoginSettings.GoogleCallback, body.GetProperty("redirect_uri").GetString());
            Assert.False(body.TryGetProperty("client_secret", out _));
            Assert.Equal(owner._challenge, Encode(SHA256.HashData(Encoding.ASCII.GetBytes(body.GetProperty("code_verifier").GetString()!))));
            if (owner._reject) return new HttpResponseMessage(HttpStatusCode.BadRequest)
                { Content = JsonContent.Create(new { error = "invalid_grant", error_description = "private@example.net" }) };
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = JsonContent.Create(new
                {
                    sub = Encode(SHA256.HashData(Encoding.UTF8.GetBytes(owner._subject))),
                    nonce = owner._wrongNonce ? "wrong" : owner._nonce, maskedEmail = "m***@example.net"
                })
            };
        }
    }

    private void Browser(string? session = null, string origin = Origin)
    {
        if (_controller.ControllerContext.HttpContext is { } previous)
        {
            foreach (var setCookie in previous.Response.Headers.SetCookie)
            {
                var pair = setCookie!.Split(';')[0].Split('=', 2);
                _cookies[pair[0]] = pair[1];
            }
        }
        var context = new DefaultHttpContext();
        context.Request.Scheme = "https";
        context.Request.Host = new HostString("map.test");
        context.Request.Headers.Origin = origin;
        context.Request.Headers.Cookie = string.Join("; ", _cookies.Select(kv => kv.Key + "=" + kv.Value));
        if (session != null)
            context.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", Account),
                new Claim("clientType", "admin"), new Claim("sessionKey", session)], "jwt"));
        _controller.ControllerContext = new ControllerContext { HttpContext = context };
    }

    private void VerifyMap()
    {
        _proof.Record(_controller.Request, _user, "verified");
        Browser("verified");
    }

    private static JsonElement Data(IActionResult result) =>
        JsonSerializer.SerializeToElement(Assert.IsType<OkObjectResult>(result).Value,
            new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("data");

    private async Task<string> Google(bool bind)
    {
        var start = bind ? await _controller.StartGoogleBinding() : await _controller.StartGoogle(new("/settings"));
        Assert.Equal(MapLoginSettings.Path + "/google/authorize", Data(start).GetProperty("url").GetString());
        Browser();
        var url = new Uri(Assert.IsType<RedirectResult>(await _controller.GoogleAuthorize()).Url);
        Assert.Equal("https://cds.test/api/hosted-sso/google/authorize", url.GetLeftPart(UriPartial.Path));
        var query = QueryHelpers.ParseQuery(url.Query);
        Assert.Equal("S256", query["code_challenge_method"]);
        Assert.Equal(Origin + MapLoginSettings.GoogleCallback, query["redirect_uri"]);
        Assert.Equal(Site, query["client_id"]);
        _challenge = query["code_challenge"].ToString();
        _nonce = query["nonce"].ToString();
        Browser();
        var redirect = Assert.IsType<LocalRedirectResult>(await _controller.GoogleCallback(query["state"], LoginChallenges.RandomId(), null, Ct));
        Browser(bind ? "verified" : null);
        return redirect.Url;
    }

    [Fact]
    public async Task GoogleMatchesOnlyBoundSubjectEvenWhenEmailIsIdentical()
    {
        Assert.Contains("googleLogin=unbound", await Google(false));
        VerifyMap();
        Assert.Contains("googleBind=complete", await Google(true));
        Assert.True(Data(await _controller.BindGoogle(Ct)).GetProperty("linked").GetBoolean());
        var binding = Assert.Single(_bindings).Value;
        Assert.Equal("m***@example.net", binding.MaskedEmail);
        Assert.DoesNotContain(_subject, JsonSerializer.Serialize(binding));
        Assert.Contains("googleBind=conflict", await Google(true));
        _subject = "different-google-user";
        Assert.Contains("googleLogin=unbound", await Google(false));
        _subject = "google-user";
        Assert.Contains("googleLogin=complete", await Google(false));
        Assert.Equal(Account, Data(await _controller.LoginGoogle(Ct)).GetProperty("user").GetProperty("userId").GetString());
        Assert.IsType<BadRequestObjectResult>(await _controller.LoginGoogle(Ct));
        _sessions.Verify(s => s.CreateRefreshSessionAsync(Account, "admin", Ct), Times.Once);
        _users.Verify(s => s.GetByUsernameAsync(It.IsAny<string>()), Times.Never);
        _users.Verify(s => s.RegisterAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<string>(),
            It.IsAny<UserRole>(), It.IsAny<string?>()), Times.Never);
        Assert.Contains(_audit, log => log.AppId == "google-sso" && log.Status == "completed");
        Assert.DoesNotContain(_nonce, JsonSerializer.Serialize(_audit));
        Assert.DoesNotContain(_user.Email!, JsonSerializer.Serialize(_audit));
    }

    [Fact]
    public async Task GoogleBindingCannotBeReplayedInAnotherMapSession()
    {
        VerifyMap();
        Assert.Contains("googleBind=complete", await Google(true));
        _proof.Record(_controller.Request, _user, "different");
        Browser("different");
        Assert.IsType<BadRequestObjectResult>(await _controller.BindGoogle(Ct));
        Assert.Empty(_bindings);
    }

    [Theory]
    [InlineData("disabled")]
    [InlineData("reset")]
    [InlineData("bot")]
    [InlineData("deleted")]
    [InlineData("unlinked")]
    public async Task GoogleRechecksAccountAndLinkBeforeIssuingSession(string change)
    {
        VerifyMap();
        await Google(true);
        Data(await _controller.BindGoogle(Ct));
        await Google(false);
        if (change == "disabled") _user.Status = UserStatus.Disabled;
        if (change == "reset") _user.MustResetPassword = true;
        if (change == "bot") _user.UserType = UserType.Bot;
        if (change == "deleted") _users.Setup(s => s.GetByIdAsync(Account)).ReturnsAsync((User?)null);
        if (change == "unlinked") _bindings.Clear();
        Assert.IsType<UnauthorizedObjectResult>(await _controller.LoginGoogle(Ct));
        _sessions.Verify(s => s.CreateRefreshSessionAsync(Account, "admin", Ct), Times.Never);
    }

    [Fact]
    public async Task GoogleRefusesIncorrectNonceAndStateAndAuditsCenterRejection()
    {
        await _controller.StartGoogle(new("/"));
        Browser();
        var stale = Assert.IsType<LocalRedirectResult>(await _controller.GoogleCallback(LoginChallenges.RandomId(), "code", null, Ct));
        Assert.Contains("expired", stale.Url);
        Assert.Single(_audit); // readiness only, no ticket exchange
        _wrongNonce = true;
        Assert.Contains("denied", await Google(false));
        _audit.Clear();
        _reject = true;
        Assert.Contains("denied", await Google(false));
        Assert.Equal("invalid_grant", Assert.Single(_audit).ErrorCode);
        Assert.DoesNotContain("private@example.net", JsonSerializer.Serialize(_audit));
    }

    [Fact]
    public async Task ManagementRequiresIndependentRecentMapLoginAndSameOrigin()
    {
        Browser("verified");
        Assert.Equal(403, Assert.IsType<ObjectResult>(await _controller.RegistrationOptions(Ct)).StatusCode);
        VerifyMap();
        Browser("cds-delegated");
        Assert.Equal(403, Assert.IsType<ObjectResult>(await _controller.StartGoogleBinding()).StatusCode);
        Browser("verified", "https://another.test");
        Assert.IsType<NotFoundResult>(await _controller.AssertionOptions());
        Assert.Equal(403, Assert.IsType<ObjectResult>(await _controller.Remove("unknown", Ct)).StatusCode);
        _store.VerifyNoOtherCalls();
        Assert.False(MapLoginSettings.Eligible(new User { UserId = "root" }));
    }

    [Fact]
    public async Task DelegatedSessionCanRequestReauthenticationButCannotListCredentialsOrBind()
    {
        Browser("cds-delegated");
        _controller.HttpContext.Features.Set(new CdsSsoSessions.VerifiedLogin("cds-delegated", Account, DateTime.UtcNow.AddMinutes(2)));
        var methods = Data(await _controller.Methods(Ct));
        Assert.True(methods.GetProperty("available").GetBoolean());
        Assert.False(methods.GetProperty("verified").GetBoolean());
        Assert.Empty(methods.GetProperty("items").EnumerateArray());
        Assert.Equal(403, Assert.IsType<ObjectResult>(await _controller.StartGoogleBinding()).StatusCode);
        _store.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task RemovalUsesVerifiedAccountAndInvalidatesSubsequentLogin()
    {
        VerifyMap();
        await Google(true);
        Data(await _controller.BindGoogle(Ct));
        var binding = Assert.Single(_bindings).Value;
        _store.Setup(s => s.RemoveAsync(Account, binding.BindingId, Ct))
            .ReturnsAsync(() => _bindings.TryRemove(binding.Id, out _));
        Assert.True(Data(await _controller.Remove(binding.BindingId, Ct)).GetProperty("removed").GetBoolean());
        Assert.Contains("googleLogin=unbound", await Google(false));
        _sessions.Verify(s => s.CreateRefreshSessionAsync(Account, "admin", Ct), Times.Never);
    }

    [Fact]
    public void EmptyComposeOriginUsesOnlyConfiguredCdsHostAndHonorsTrustedProxy()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["MapLogin:Origin"] = "", ["CdsSso:Enabled"] = "true", ["CdsSso:Issuer"] = "https://cds.test/api/oidc",
            ["CdsSso:ClientId"] = "cds-site:project:map", ["CdsSso:RedirectUri"] = Origin + CdsSsoSettings.CallbackPath,
            ["CdsSso:TrustedProxyIps:0"] = "127.0.0.1"
        }).Build();
        var settings = new MapLoginSettings(config, CdsSsoSettings.Read(config));
        Assert.Equal(Origin, settings.Origin);
        Assert.True(settings.GoogleEnabled);
        Assert.True(settings.IsSameOrigin(_controller.Request));
        _controller.HttpContext.Connection.RemoteIpAddress = IPAddress.Loopback;
        _controller.Request.Headers[CdsSsoSettings.ForwardedHostHeader] = "other.test";
        Assert.False(settings.Matches(_controller.Request));
    }

    [Fact]
    public async Task DeploymentRestrictsBothCredentialOffersAndCompletedSignInsWithoutDeletingBindings()
    {
        VerifyMap();
        await Google(true);
        Data(await _controller.BindGoogle(Ct));
        Assert.Contains("googleLogin=complete", await Google(false));
        _policy.Page = new() { MethodOrder = [DeploymentLoginPolicies.Planet] };
        Assert.IsType<NotFoundResult>(await _controller.LoginGoogle(Ct));
        Assert.IsType<NotFoundResult>(await _controller.StartGoogle(new("/")));
        Assert.IsType<NotFoundResult>(await _controller.AssertionOptions());
        VerifyMap();
        Assert.IsType<NotFoundResult>(await _controller.RegistrationOptions(Ct));
        var methods = Data(await _controller.Methods(Ct));
        Assert.False(methods.GetProperty("googleEnabled").GetBoolean());
        Assert.False(methods.GetProperty("passkeyEnabled").GetBoolean());
        Assert.Single(_bindings);
        _sessions.Verify(s => s.CreateRefreshSessionAsync(Account, "admin", Ct), Times.Never);
    }

    [Fact]
    public async Task GoogleReadinessTimeoutKeepsConfiguredEntryAndOnlyAllowsBoundAccounts()
    {
        _policy.Page = new() { MethodOrder = [DeploymentLoginPolicies.Planet, MapLoginSettings.Google, MapLoginSettings.Passkey] };
        _readyTimeout = true;
        VerifyMap();
        var methodsRequest = _controller.Methods(Ct);
        var loginPageRequest = _google.IsAvailableAsync(_policy, Ct);
        var methods = Data(await methodsRequest);
        Assert.True(await loginPageRequest);
        Assert.True(methods.GetProperty("googleEnabled").GetBoolean());
        Assert.True(methods.GetProperty("passkeyEnabled").GetBoolean());
        Assert.Equal("cancelled_or_timed_out", Assert.Single(_audit).ErrorCode);
        Assert.Contains("googleLogin=unbound", await Google(false));
        _sessions.Verify(s => s.CreateRefreshSessionAsync(Account, "admin", Ct), Times.Never);
        VerifyMap();
        Assert.Contains("googleBind=complete", await Google(true));
        Data(await _controller.BindGoogle(Ct));
        Assert.Contains("googleLogin=complete", await Google(false));
        Assert.Equal(Account, Data(await _controller.LoginGoogle(Ct)).GetProperty("user").GetProperty("userId").GetString());
        Assert.Single(_audit, a => a.Path.EndsWith("/ready", StringComparison.Ordinal));
        Assert.Equal((1L, 1), _google.ReadinessStats);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TimeoutPreservesLastCenterDecisionUntilNextSuccessfulCheck(bool enabled)
    {
        _policy.Page = new() { MethodOrder = [MapLoginSettings.Google] };
        _providerEnabled = enabled;
        Assert.Equal(enabled, await _google.IsAvailableAsync(_policy, Ct));
        _clock.Now = _clock.Now.AddSeconds(31);
        _readyTimeout = true;
        Assert.Equal(enabled, await _google.IsAvailableAsync(_policy, Ct));
        if (!enabled) Assert.IsType<NotFoundResult>(await _controller.StartGoogle(new("/")));
        _readyTimeout = false;
        _providerEnabled = !enabled;
        Assert.Equal(enabled, await _google.IsAvailableAsync(_policy, Ct));
        Assert.Equal((2L, 1), _google.ReadinessStats);
        _clock.Now = _clock.Now.AddSeconds(16);
        Assert.Equal(!enabled, await _google.IsAvailableAsync(_policy, Ct));
        Assert.Equal((3L, 1), _google.ReadinessStats);
        _clock.Now = _clock.Now.AddHours(7);
        Assert.Equal((0L, 0), _google.ReadinessStats);
    }

    [Theory]
    [InlineData(HttpStatusCode.RequestTimeout)]
    [InlineData(HttpStatusCode.GatewayTimeout)]
    public async Task ColdTimeoutDoesNotGuessUnconfiguredSitesOrCacheOnePagesChoice(HttpStatusCode status)
    {
        _readyStatus = status;
        Assert.False(await _google.IsAvailableAsync(_policy, Ct));
        _policy.Page = new() { MethodOrder = [MapLoginSettings.Google] };
        Assert.True(await _google.IsAvailableAsync(_policy, Ct));
        Assert.True(await _google.IsConfiguredAsync(_policy, Ct));
        _policy.Page.MethodOrder = [MapLoginSettings.Passkey];
        Assert.IsType<NotFoundResult>(await _controller.StartGoogle(new("/")));
        Assert.False(await _google.IsAvailableAsync(_policy, Ct));
        Assert.Equal((1L, 1), _google.ReadinessStats);
    }

    [Theory]
    [InlineData(HttpStatusCode.GatewayTimeout, "<html>gateway error private@example.net</html>", true)]
    [InlineData(HttpStatusCode.RequestTimeout, "", true)]
    [InlineData(HttpStatusCode.GatewayTimeout, "[]", true)]
    [InlineData(HttpStatusCode.NotFound, "<html>missing</html>", false)]
    [InlineData(HttpStatusCode.OK, "[]", false)]
    public async Task GoogleReadinessUsesHttpStatusEvenWithUnexpectedBody(HttpStatusCode status, string content, bool offered)
    {
        _policy.Page = new() { MethodOrder = [MapLoginSettings.Google] };
        _readyStatus = status;
        _readyBody = content;
        var result = await _controller.StartGoogle(new("/"));
        if (offered) Assert.IsType<OkObjectResult>(result);
        else Assert.IsType<NotFoundResult>(result);
        var entry = Assert.Single(_audit);
        Assert.Equal((int)status, entry.StatusCode);
        Assert.Equal("invalid_json", entry.ErrorCode);
        Assert.DoesNotContain("private@example.net", entry.ResponseBody);
        Assert.Equal((1L, offered ? 1 : 0), _google.ReadinessStats);
    }

    [Fact]
    public async Task RequestCancellationDoesNotRecordTimeoutOrCacheADecision()
    {
        _policy.Page = new() { MethodOrder = [MapLoginSettings.Google] };
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            _google.IsAvailableAsync(_policy, new CancellationToken(true)));
        Assert.Equal((0L, 0), _google.ReadinessStats);
        _providerEnabled = false;
        Assert.False(await _google.IsAvailableAsync(_policy, Ct));
        Assert.Equal((1L, 0), _google.ReadinessStats);
    }

    [Fact]
    public async Task MissingCenterDoesNotOfferGoogleOrBlockPasskeys()
    {
        _readyStatus = HttpStatusCode.NotFound;
        _policy.Page = new() { MethodOrder = [MapLoginSettings.Google, MapLoginSettings.Passkey] };
        VerifyMap();
        var data = Data(await _controller.Methods(Ct));
        Assert.False(data.GetProperty("googleEnabled").GetBoolean());
        Assert.True(data.GetProperty("passkeyEnabled").GetBoolean());
        Assert.IsType<NotFoundResult>(await _controller.StartGoogle(new("/")));
        Assert.Single(_audit);
    }

    [Fact]
    public void OnlyGoogleBindingsAreSharedAcrossRegisteredPreviewsOfOneProjectAndDatabase()
    {
        static MapLoginSettings Settings(string branch, string project = "map", string database = "preview", bool gateway = true)
        {
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["CdsSso:Enabled"] = "true", ["CdsSso:Issuer"] = "https://cds.test/api/oidc",
                ["CdsSso:ClientId"] = branch == "prod" ? Site : "cds-site:" + branch,
                ["CdsSso:RedirectUri"] = "https://" + branch + ".test" + CdsSsoSettings.CallbackPath,
                ["CDS_PROJECT_ID"] = project, ["MongoDB:DatabaseName"] = database,
                ["CDS_PREVIEW_SSO_TRUST_GATEWAY"] = gateway ? "1" : "0"
            }).Build();
            return new MapLoginSettings(config, CdsSsoSettings.Read(config));
        }
        var a = Settings("a");
        var b = Settings("b");
        Assert.True(a.GoogleEnabled && b.GoogleEnabled);
        Assert.False(Settings("b", gateway: false).GoogleEnabled);
        var key = a.BindingKey("google", "subject");
        Assert.Equal(key, b.BindingKey("google", "subject"));
        Assert.NotEqual(key, Settings("b", project: "other").BindingKey("google", "subject"));
        Assert.NotEqual(key, Settings("b", database: "other").BindingKey("google", "subject"));
        Assert.NotEqual(key, Settings("prod").BindingKey("google", "subject"));
        Assert.NotEqual(a.BindingKey("passkey", "credential"), b.BindingKey("passkey", "credential"));
    }

    [Fact]
    public async Task OnlyOneConcurrentRequestCanUseAChallenge()
    {
        var id = await _challenges.IssueAsync("assert", "options");
        Assert.Null(await _challenges.ConsumeAsync<string>("create", id));
        var values = await Task.WhenAll(Enumerable.Range(0, 5).Select(_ => _challenges.ConsumeAsync<string>("assert", id)));
        Assert.Single(values, value => value == "options");
    }

    private static string Encode(byte[] bytes) => WebEncoders.Base64UrlEncode(bytes);

    [Fact]
    public async Task DiscoverablePasskeyRequiresSignatureVerificationOwnershipAndFreshChallenge()
    {
        VerifyMap();
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var point = key.ExportParameters(false).Q;
        var cose = new CborWriter();
        cose.WriteStartMap(5);
        cose.WriteInt32(1); cose.WriteInt32(2);
        cose.WriteInt32(3); cose.WriteInt32(-7);
        cose.WriteInt32(-1); cose.WriteInt32(1);
        cose.WriteInt32(-2); cose.WriteByteString(point.X!);
        cose.WriteInt32(-3); cose.WriteByteString(point.Y!);
        cose.WriteEndMap();
        var create = Data(await _controller.RegistrationOptions(Ct));
        var options = create.GetProperty("publicKey");
        Assert.Equal("required", options.GetProperty("authenticatorSelection").GetProperty("residentKey").GetString());
        var handle = options.GetProperty("user").GetProperty("id").GetString();
        var rpHash = SHA256.HashData("map.test"u8);
        var id = RandomNumberGenerator.GetBytes(32);
        var attestation = new CborWriter();
        attestation.WriteStartMap(3);
        attestation.WriteTextString("fmt"); attestation.WriteTextString("none");
        attestation.WriteTextString("attStmt"); attestation.WriteStartMap(0); attestation.WriteEndMap();
        attestation.WriteTextString("authData");
        attestation.WriteByteString([..rpHash, 0x45, 0, 0, 0, 0, ..new byte[16], 0, 32, ..id, ..cose.Encode()]);
        attestation.WriteEndMap();
        var registration = new MapLoginMethodsController.PasskeyResponse(create.GetProperty("flowId").GetString()!,
            JsonSerializer.SerializeToElement(new
            {
                id = Encode(id), rawId = Encode(id), type = "public-key", clientExtensionResults = new { },
                response = new { attestationObject = Encode(attestation.Encode()), clientDataJSON = Encode(JsonSerializer.SerializeToUtf8Bytes(
                    new { type = "webauthn.create", challenge = options.GetProperty("challenge"), origin = Origin })) }
            }));
        Data(await _controller.Register(registration, Ct));
        Assert.Single(_bindings);
        Assert.IsType<BadRequestObjectResult>(await _controller.Register(registration, Ct));
        Browser();

        async Task<MapLoginMethodsController.PasskeyResponse> Assertion(string? owner, byte flags = 5, string origin = Origin)
        {
            var start = Data(await _controller.AssertionOptions());
            var request = start.GetProperty("publicKey");
            Assert.Equal("required", request.GetProperty("userVerification").GetString());
            var client = JsonSerializer.SerializeToUtf8Bytes(new { type = "webauthn.get", challenge = request.GetProperty("challenge"), origin });
            byte[] auth = [..rpHash, flags, 0, 0, 0, 1];
            var signed = key.SignData((byte[])[..auth, ..SHA256.HashData(client)], HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence);
            return new(start.GetProperty("flowId").GetString()!, JsonSerializer.SerializeToElement(new
            {
                id = Encode(id), rawId = Encode(id), type = "public-key", clientExtensionResults = new { },
                response = new { clientDataJSON = Encode(client), authenticatorData = Encode(auth), signature = Encode(signed), userHandle = owner }
            }));
        }
        Assert.IsType<BadRequestObjectResult>(await _controller.AssertPasskey(await Assertion(handle, 1), Ct));
        Assert.IsType<BadRequestObjectResult>(await _controller.AssertPasskey(await Assertion(handle, origin: "https://other.test"), Ct));
        Assert.IsType<UnauthorizedObjectResult>(await _controller.AssertPasskey(await Assertion(Encode([1, 2, 3])), Ct));
        var valid = await Assertion(handle);
        Assert.Equal(Account, Data(await _controller.AssertPasskey(valid, Ct)).GetProperty("user").GetProperty("userId").GetString());
        Assert.IsType<BadRequestObjectResult>(await _controller.AssertPasskey(valid, Ct));
        _bindings.Clear();
        Assert.IsType<UnauthorizedObjectResult>(await _controller.AssertPasskey(await Assertion(handle), Ct));
        _sessions.Verify(s => s.CreateRefreshSessionAsync(Account, "admin", Ct), Times.Once);
    }
}
