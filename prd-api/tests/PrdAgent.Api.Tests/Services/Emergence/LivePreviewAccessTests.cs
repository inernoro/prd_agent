using Microsoft.AspNetCore.Http;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services.Emergence;

public sealed class LivePreviewAccessTests
{
    [Fact]
    public void ScopeRequiresCdsPreviewAndNeverUsesMain()
    {
        Assert.Null(LivePreviewAccess.PreviewScope(null, "feature"));
        Assert.Null(LivePreviewAccess.PreviewScope("project", null));
        Assert.Null(LivePreviewAccess.PreviewScope("project::main", "main"));
        Assert.Equal("one::test", LivePreviewAccess.PreviewScope("one::test", "test"));
        Assert.False(LivePreviewAccess.ValidId(Guid.NewGuid().ToString("N")));
        Assert.True(LivePreviewAccess.ValidId("p" + Guid.NewGuid().ToString("N")));
    }

    [Fact]
    public void CrossSiteCannotJoinAndCookieIsScopedByRoom()
    {
        var ctx = new DefaultHttpContext();
        var req = ctx.Request;
        req.Method = "POST";
        req.Host = new HostString("container.local");
        req.Headers["X-CDS-Forwarded-Host"] = "live.example.test";
        req.Headers.Origin = "https://live.example.test";
        Assert.Null(LivePreviewAccess.Visitor(ctx, "room", true));
        req.Headers["X-Live-Intent"] = "join";
        req.Headers["Sec-Fetch-Site"] = "cross-site";
        Assert.False(LivePreviewAccess.SameSite(ctx));
        req.Headers["Sec-Fetch-Site"] = "same-origin";
        Assert.True(LivePreviewAccess.SameSite(ctx));
        Assert.Null(LivePreviewAccess.Visitor(ctx, "room"));
        var first = LivePreviewAccess.Visitor(ctx, "room", true);
        Assert.NotNull(first);
        var cookie = ctx.Response.Headers.SetCookie.ToString();
        Assert.Contains("httponly", cookie.ToLowerInvariant());
        Assert.Contains("secure", cookie.ToLowerInvariant());
        req.Headers.Cookie = cookie.Split(';')[0];
        Assert.Equal(first, LivePreviewAccess.Visitor(ctx, "room"));
        Assert.NotEqual(first, LivePreviewAccess.Visitor(ctx, "room2"));
        req.Headers.Origin = "http://live.example.test";
        Assert.Null(LivePreviewAccess.Visitor(ctx, "room"));
    }

    [Fact]
    public void OneFlightPerWaveAndNoPrivateContentOnStage()
    {
        var r = new EmergenceLiveRoom { PreviewSlot = "scope/0" };
        var flight = r.Arrive(10000);
        Assert.Equal(11450, flight);
        Assert.Equal(flight, r.Arrive(10900));
        Assert.Equal(1, r.Revision);
        Assert.Equal(flight, r.View("", true).FlightAt);
        Assert.True(r.Arrive(16000) > flight);
        Assert.Null(r.Post("guest","one","我自己先记着","teach",false));
        Assert.Null(r.Post("guest","two","从报名表里生成签到名单","build",true));
        Assert.Single(r.View("",true).Ideas);
        Assert.Single(r.View("someone",false).Ideas);
        Assert.Equal(2,r.View("human",false,"guest").Ideas.Count);
        Assert.Single(r.Claim(DateTime.UtcNow)!.Ideas);
        r.Closed = true;
        Assert.Equal(0, r.Arrive(25000));
    }
}
