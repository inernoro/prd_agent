using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Security.Claims;
using Microsoft.IdentityModel.Tokens;
using MongoDB.Bson;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Models;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

/// <summary>
/// 网关控制台登录有效期：默认一个月 + 用后自动续期（滑动窗口），
/// 且显式缩短的会话（MAP SSO 这类联邦短会话）不得被悄悄拉长。
/// </summary>
public sealed class GatewaySessionLifetimeTests
{
    private const string Secret = "llmgw-test-secret-at-least-32-bytes-long!!";
    private const string Issuer = "prdagent-llmgw-test";

    [Fact]
    public void MapPreviewTicket_BelongsToOnePreviewAndCannotBecomeAPasswordSession()
    {
        var scope = MapPreviewGrant.Scope("map", "https://alice.example.test/")!;
        var now = DateTimeOffset.FromUnixTimeSeconds(DateTimeOffset.UtcNow.ToUnixTimeSeconds()).UtcDateTime;
        var grant = new MapPreviewGrant(Guid.NewGuid().ToString("N"), scope, now.AddSeconds(45));
        var ticket = new BsonDocument { { "Purpose", MapSsoTicketStore.Purpose }, { "ExpiresAt", now.AddMinutes(1) }, { "MapIsRoot", false } };
        MapSsoTicketStore.TryReadGrant(ticket, null, now, out var local).ShouldBeTrue();
        local.ShouldBeNull();
        grant.ApplyTo(ticket);
        ticket["ExpiresAt"].ToUniversalTime().ShouldBe(grant.ExpiresAt);
        MapSsoTicketStore.TryReadGrant(ticket, null, now, out _).ShouldBeFalse();
        MapSsoTicketStore.TryReadGrant(ticket, MapPreviewGrant.Scope("map", "https://bob.example.test"), now, out _).ShouldBeFalse();
        MapSsoTicketStore.TryReadGrant(ticket, scope, grant.ExpiresAt, out _).ShouldBeFalse();
        MapSsoTicketStore.TryReadGrant(ticket, scope, now, out var parsed).ShouldBeTrue();
        parsed.ShouldBe(grant);
        var jwt = new GwJwt(Secret, Issuer);
        var (token, expires) = jwt.Issue(BuildUser(), BuildTenant(), BuildMembership(), federatedSession: true, previewGrant: parsed);
        expires.ShouldBe(grant.ExpiresAt);
        var user = ReadPrincipal(jwt, token);
        GwJwt.IsPreviewSession(user).ShouldBeTrue();
        user.FindFirst(GwJwt.FederatedSessionClaim).ShouldBeNull();
        user.FindFirst(GwJwt.PreviewScopeClaim)!.Value.ShouldBe(scope);
        user.FindFirst(GwJwt.PreviewSessionClaim)!.Value.ShouldBe(grant.TicketId);
        user.Claims.Any(c => c.Value == grant.SessionId).ShouldBeFalse();
        jwt.TryRenew(user, now.AddHours(2)).ShouldBeNull();
        ticket.Remove(MapPreviewGrant.ExpiryField);
        MapSsoTicketStore.TryReadGrant(ticket, scope, now, out _).ShouldBeFalse();
    }

    [Fact]
    public void OnlyUnfinishedFirstLoginCanCreateMissingMembership()
    {
        var account = new LlmGwUser { ExternalSubjectId = "map:u", IdentityProvider = "map", TenantIds = ["t"] };
        bool CanResume() => MapSsoTicketStore.CanCompleteFirstLogin(account, "map:u", "t");
        CanResume().ShouldBeFalse();
        account.PendingMapTenantId = "t";
        CanResume().ShouldBeTrue();
        MapSsoTicketStore.CanCompleteFirstLogin(account, "map:other", "t").ShouldBeFalse();
        account.IsActive = false;
        CanResume().ShouldBeFalse();
        account.IsActive = true;
        account.SecurityVersion++;
        CanResume().ShouldBeFalse();
    }

    private sealed class SourceHandler : HttpMessageHandler
    {
        public HttpStatusCode Response = HttpStatusCode.NoContent;
        public Exception? Failure;
        public int Calls;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            request.RequestUri!.AbsoluteUri.ShouldBe("https://preview.example.test/api/v1/auth/cds/gateway-check");
            Calls++;
            if (Failure is not null) throw Failure;
            var response = new HttpResponseMessage(Response);
            response.Headers.Add("X-Request-Id", "fixture");
            if (Response != HttpStatusCode.NoContent) response.Content = new StringContent("fixture");
            return Task.FromResult(response);
        }
    }

    [Fact]
    public async Task GatewayRechecksMapAndRejectsRevocationOrUnexpectedResponses()
    {
        var handler = new SourceHandler();
        using var http = new HttpClient(handler);
        var ticket = new BsonDocument();
        var evidence = new List<BsonDocument>();
        Task<bool> Check() => MapSsoTicketStore.CheckSourceAsync(ticket, new Uri("https://preview.example.test/?private=fixture"),
            default, row => { evidence.Add(row); return Task.CompletedTask; }, http);
        (await Check()).ShouldBeFalse();
        evidence.ShouldBeEmpty();
        ticket[MapPreviewGrant.CheckField] = "fixture";
        (await Check()).ShouldBeTrue();
        handler.Response = HttpStatusCode.Unauthorized;
        (await Check()).ShouldBeFalse();
        handler.Response = HttpStatusCode.OK;
        (await Check()).ShouldBeFalse();
        handler.Failure = new HttpRequestException("fixture");
        (await Check()).ShouldBeFalse();
        handler.Failure = new TaskCanceledException("fixture");
        (await Check()).ShouldBeFalse();
        handler.Calls.ShouldBe(5);
        evidence.Select(row => row["Outcome"].AsString).ToArray()
            .ShouldBe(new[] { "active", "rejected", "unexpected-response", "transport-error", "timeout" });
        evidence[1]["Status"].AsInt32.ShouldBe(401);
        evidence[3]["Received"].AsBoolean.ShouldBeFalse();
        foreach (var row in evidence) row.ToString().ShouldNotContain("fixture");
    }

    [Theory]
    [InlineData(HttpStatusCode.NoContent, true)]
    [InlineData(HttpStatusCode.Unauthorized, false)]
    public async Task AuditTimeoutDoesNotChangeMapDecision(HttpStatusCode response, bool expected)
    {
        using var client = new HttpClient(new SourceHandler { Response = response });
        var ticket = new BsonDocument(MapPreviewGrant.CheckField, "fixture");
        var accepted = await MapSsoTicketStore.CheckSourceAsync(ticket, new Uri("https://preview.example.test/"),
            default, _ => throw new TaskCanceledException(), client);
        accepted.ShouldBe(expected);
    }

    [Fact]
    public async Task ProbeSourceWithRetry_DistinguishesRevocationFromTransientUnavailabilityAndRecoversOnRetry()
    {
        var ticket = new BsonDocument(MapPreviewGrant.CheckField, "fixture");
        var target = new Uri("https://preview.example.test/");
        var evidence = new List<BsonDocument>();

        // 1. 明确 401 吊销：立即返回 Rejected，绝不重试
        var rejectHandler = new SourceHandler { Response = HttpStatusCode.Unauthorized };
        using (var client = new HttpClient(rejectHandler))
        {
            var rejected = await MapSsoTicketStore.ProbeSourceWithRetryAsync(
                ticket, target, default, row => { evidence.Add(row); return Task.CompletedTask; }, client);
            rejected.ShouldBe(PreviewSourceCheckOutcome.Rejected);
            rejectHandler.Calls.ShouldBe(1);
        }

        // 2. 瞬时 503 后恢复为 204：自动重试 1 次成功返回 Active，且两次尝试均落审计证据
        evidence.Clear();
        var calls = 0;
        using (var recoveringClient = new HttpClient(new DelegatingStubHandler(_ =>
        {
            calls++;
            return new HttpResponseMessage(calls == 1 ? HttpStatusCode.ServiceUnavailable : HttpStatusCode.NoContent);
        })))
        {
            var recovered = await MapSsoTicketStore.ProbeSourceWithRetryAsync(
                ticket, target, default, row => { evidence.Add(row); return Task.CompletedTask; }, recoveringClient);
            recovered.ShouldBe(PreviewSourceCheckOutcome.Active);
            calls.ShouldBe(2);
            evidence.Select(x => x["Attempt"].AsInt32).ShouldBe(new[] { 1, 2 });
            evidence.Select(x => x["Outcome"].AsString).ShouldBe(new[] { "unexpected-response", "active" });
        }

        // 3. 持续 503（如源站滚动重启窗口）：严格 fail-closed 返回 Unavailable（不误判为 Active，也不混同为 Rejected 清会话）
        var downHandler = new SourceHandler { Response = HttpStatusCode.ServiceUnavailable };
        using (var downClient = new HttpClient(downHandler))
        {
            var unavailable = await MapSsoTicketStore.ProbeSourceWithRetryAsync(
                ticket, target, default, _ => Task.CompletedTask, downClient);
            unavailable.ShouldBe(PreviewSourceCheckOutcome.Unavailable);
            downHandler.Calls.ShouldBe(2);
        }
    }

    private sealed class DelegatingStubHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) =>
            Task.FromResult(responder(request));
    }

    private static LlmGwUser BuildUser() => new()
    {
        Id = "user-1",
        Username = "alice",
        DisplayName = "Alice",
        SecurityVersion = 3,
        IsActive = true,
    };

    private static LlmGwTenant BuildTenant() => new() { Id = "tenant-1", Name = "Tenant One", Status = "active" };

    private static LlmGwMembership BuildMembership() => new()
    {
        Id = "membership-1",
        TenantId = "tenant-1",
        UserId = "user-1",
        Role = LlmGwTenantRoles.Owner,
        Status = "active",
        Version = 5,
    };

    /// <summary>把签发的 token 还原成 ClaimsPrincipal，模拟 JwtBearer 校验后的请求上下文。</summary>
    private static ClaimsPrincipal ReadPrincipal(GwJwt jwt, string token)
    {
        var handler = new JwtSecurityTokenHandler();
        return handler.ValidateToken(token, new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuer = Issuer,
            ValidateAudience = false,
            ValidateIssuerSigningKey = true,
            IssuerSigningKey = jwt.SigningKey,
            // 续期场景要读「已经用了一段时间」的 token，这里不校验时间窗。
            ValidateLifetime = false,
        }, out _);
    }

    /// <summary>
    /// 默认会话时长跟着生产常量走，不写死一个字面量：用户要的是「一个月」，
    /// 此前这里钉着 7 天，改成 30 天之后这条用例反过来锁住了旧行为
    /// （predicate-and-wiring-discipline 形状 4a：测试逐字要求那个已被推翻的实现存在）。
    /// 读常量仍然能红——把生产默认值改小，下面的区间立刻不成立。
    /// </summary>
    [Fact]
    public void Issue_DefaultsToConfiguredLifetime()
    {
        var jwt = new GwJwt(Secret, Issuer);
        var (_, expiresAt) = jwt.Issue(BuildUser(), BuildTenant(), BuildMembership());

        var expected = GwJwt.DefaultLifetimeDays;
        expected.ShouldBeGreaterThan(7, "用户明确要求「一个月」，默认会话不得退回周级");
        (expiresAt - DateTime.UtcNow).TotalDays.ShouldBeInRange(expected - 0.1, expected + 0.01);
    }

    [Fact]
    public void TryRenew_ReturnsNullWhileTokenIsStillFresh()
    {
        var jwt = new GwJwt(Secret, Issuer);
        var (token, _) = jwt.Issue(BuildUser(), BuildTenant(), BuildMembership());

        jwt.TryRenew(ReadPrincipal(jwt, token)).ShouldBeNull();
    }

    [Fact]
    public void TryRenew_IssuesFreshTokenAfterRenewIntervalAndKeepsIdentityClaims()
    {
        var jwt = new GwJwt(Secret, Issuer);
        var (token, _) = jwt.Issue(BuildUser(), BuildTenant(), BuildMembership());
        var principal = ReadPrincipal(jwt, token);

        // 模拟「用了 3 天之后又来请求」：应换发一枚重新计时的 token。
        var renewed = jwt.TryRenew(principal, DateTime.UtcNow.AddDays(3));

        renewed.ShouldNotBeNull();
        // 续期是「重新计时」，所以换发出来的仍是一整个默认时长，而不是把旧的补齐。
        (renewed!.Value.ExpiresAt - DateTime.UtcNow.AddDays(3)).TotalDays
            .ShouldBeInRange(GwJwt.DefaultLifetimeDays - 0.1, GwJwt.DefaultLifetimeDays + 0.01);

        var renewedPrincipal = ReadPrincipal(jwt, renewed.Value.Token);
        renewedPrincipal.FindFirst(ClaimTypes.NameIdentifier)?.Value.ShouldBe("user-1");
        renewedPrincipal.FindFirst(ClaimTypes.Name)?.Value.ShouldBe("alice");
        renewedPrincipal.FindFirst(TenantAccess.TenantClaim)?.Value.ShouldBe("tenant-1");
        renewedPrincipal.FindFirst(TenantAccess.MembershipClaim)?.Value.ShouldBe("membership-1");
        renewedPrincipal.FindFirst(TenantAccess.MembershipVersionClaim)?.Value.ShouldBe("5");
        renewedPrincipal.FindFirst(TenantAccess.UserSecurityVersionClaim)?.Value.ShouldBe("3");
        // jti 必须换新，避免新旧 token 共用同一个标识（直接读原始 token，绕开 claim 映射）。
        var handler = new JwtSecurityTokenHandler();
        var renewedJti = handler.ReadJwtToken(renewed.Value.Token).Id;
        renewedJti.ShouldNotBeNullOrWhiteSpace();
        renewedJti.ShouldNotBe(handler.ReadJwtToken(token).Id);
    }

    [Fact]
    public void TryRenew_PreservesMustChangePasswordGate()
    {
        var jwt = new GwJwt(Secret, Issuer);
        var user = BuildUser();
        user.MustChangePassword = true;
        var (token, _) = jwt.Issue(user, BuildTenant(), BuildMembership());

        var renewed = jwt.TryRenew(ReadPrincipal(jwt, token), DateTime.UtcNow.AddDays(3));

        renewed.ShouldNotBeNull();
        ReadPrincipal(jwt, renewed!.Value.Token).HasClaim(c => c.Type == "mcp" && c.Value == "1").ShouldBeTrue();
    }

    [Fact]
    public void TryRenew_DoesNotExtendExplicitlyShortenedSessions()
    {
        var jwt = new GwJwt(Secret, Issuer);
        // MAP SSO 可被配置成 15 分钟联邦会话；这种短会话不进滑动续期，否则等于偷偷放宽策略。
        var (token, _) = jwt.Issue(BuildUser(), BuildTenant(), BuildMembership(), TimeSpan.FromMinutes(15));

        jwt.TryRenew(ReadPrincipal(jwt, token), DateTime.UtcNow.AddDays(3)).ShouldBeNull();
    }

    [Fact]
    public void RenewInterval_NeverExceedsLifetime()
    {
        // 配置失误（续期间隔 > 生命周期）时必须自动收敛，否则永远等不到续期就先过期。
        var jwt = new GwJwt(Secret, Issuer, lifetimeDays: 1, renewAfterHours: 240);
        var (token, _) = jwt.Issue(BuildUser(), BuildTenant(), BuildMembership());

        jwt.TryRenew(ReadPrincipal(jwt, token), DateTime.UtcNow.AddHours(13)).ShouldNotBeNull();
    }

    [Fact]
    public void Issue_WithAbsoluteDeadline_IsNotLiftedByTheFiveMinuteFloor()
    {
        // 这条钉的是那个 5 分钟下限**不许**作用在硬截止上。
        //
        // 联邦会话（fed_session）带着「免旧口令改密」的特权，它的边界就是到期时刻。
        // 续签走 lifetime 时，下限会把「只剩 2 分钟」抬成 5 分钟——每 2 分钟续一次
        // 就能把特权无限续下去。所以硬截止必须原样落在 exp 上，一秒都不许往后挪
        // （Codex PR #1364 P1 第二轮；我上一版误以为这个下限无害，正是它把洞留下的）。
        var jwt = new GwJwt(Secret, Issuer, lifetimeDays: 7, renewAfterHours: 24);
        var deadline = DateTime.UtcNow.AddMinutes(2);

        var (token, expiresAt) = jwt.Issue(
            BuildUser(), BuildTenant(), BuildMembership(), federatedSession: true, absoluteExpiresAt: deadline);

        // 允许一秒级误差（JWT 的 exp 精度到秒），但绝不允许被抬到 5 分钟。
        expiresAt.ShouldBeLessThan(DateTime.UtcNow.AddMinutes(3));
        var exp = ReadPrincipal(jwt, token).FindFirst(JwtRegisteredClaimNames.Exp)!.Value;
        var expUtc = DateTimeOffset.FromUnixTimeSeconds(long.Parse(exp)).UtcDateTime;
        (expUtc - deadline).Duration().ShouldBeLessThan(TimeSpan.FromSeconds(2));
    }

    [Fact]
    public void Issue_WithElapsedAbsoluteDeadline_ThrowsInsteadOfBuildingAnInvalidToken()
    {
        // 鉴权配了 1 分钟 ClockSkew，token 过期后一分钟内仍能通过校验，
        // 于是 exp 有可能已经在过去。直接拿去签发会因为 expires <= notBefore 抛异常，
        // 而改密那条路上此时口令已经落库——用户会拿到「改成功了但是 500」。
        // 正确的兜底是：调用方在写入之前就拒绝，这里只负责不造非法 token（Codex PR #1364 P2）。
        var jwt = new GwJwt(Secret, Issuer);

        Should.Throw<ArgumentOutOfRangeException>(() => jwt.Issue(
            BuildUser(), BuildTenant(), BuildMembership(),
            federatedSession: true, absoluteExpiresAt: DateTime.UtcNow.AddSeconds(-30)));
    }

    [Fact]
    public void Issue_WithoutAbsoluteDeadline_StillFloorsShortLifetimes()
    {
        // 反面：不传硬截止时，原来的 5 分钟下限行为保持不变——
        // 上一条不是把下限删了，而是让它不作用在硬截止那条路上。
        var jwt = new GwJwt(Secret, Issuer, lifetimeDays: 7, renewAfterHours: 24);

        var (_, expiresAt) = jwt.Issue(
            BuildUser(), BuildTenant(), BuildMembership(), lifetime: TimeSpan.FromMinutes(2));

        expiresAt.ShouldBeGreaterThan(DateTime.UtcNow.AddMinutes(4));
    }
}
