using System.Net;
using System.Net.Http.Headers;
using System.Text;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Xunit;
using Service = PrdAgent.Infrastructure.Services.InfraAgentSessions.InfraAgentSessionService;

namespace PrdAgent.Api.Tests.Services;

public class InfraAgentApplicationPreviewTests
{
    private const string Source = """
        <!doctype html><html lang="zh-CN"><head><title>周末骑行</title></head>
        <body><div id="root"><h1>北岸绿道</h1><p>12 公里</p></div>
        <script type="module" src="/src/Entry.tsx"></script></body></html>
        """;
    private const string Built = """
        <!doctype html><html lang="zh-CN"><head><title>周末骑行</title>
        <script type="module" crossorigin src="/assets/trip-x9W5-local.js"></script>
        <link rel="modulepreload" crossorigin href="/assets/utils-eu9.js">
        <link rel="stylesheet" crossorigin href="/assets/trip-FWS.css">
        </head><body><div id="root"><h1>北岸绿道</h1><p>12 公里</p></div></body></html>
        """;
    private const string Page = "prd-admin/trip.html";
    private static readonly string Commit = new('a', 40);

    [Fact]
    public void SelectsOnlyOneReviewedStandaloneEntry()
    {
        Assert.Equal("trip.html", Service.ProjectPagePath([Page, "prd-admin/src/Entry.tsx", "prd-admin/vite.config.ts"]));
        foreach (var other in new[] { "prd-admin/index.html", "prd-admin/INDEX.html", "prd-admin/src/app.html",
            "prd-admin/../trip.html", "prd-admin//trip.html", "prd-admin/hidden.html?msg", "unrelated/trip.html" })
            Assert.Null(Service.ProjectPagePath([other]));
        Assert.Null(Service.ProjectPagePath([Page, "prd-admin/other.html"]));
        Assert.Null(Service.ProjectPagePath([Page, "prd-admin/public/trip.html"]));
        var session = new InfraAgentSession { ClientApp = "map-cloud-app", ConnectionId = "project-own", CdsSessionId = "cds",
            ProjectCommit = Commit, ProjectPreviewPath = "trip.html", ProjectApprovedPages = [new(Page, Source)] };
        Assert.Equal(Page, Service.CheckedPage(session, Commit).Path);
        Assert.Throws<InfraAgentSessionException>(() => Service.CheckedPage(session, new string('b', 40)));
        Assert.True(Service.CanReuseApplicationPage(session, Commit, ["prd-admin/src/Trip.tsx", "prd-admin/src/app.css"]));
        Assert.False(Service.CanReuseApplicationPage(session, "other", ["prd-admin/src/Trip.tsx"]));
        Assert.False(Service.CanReuseApplicationPage(session, Commit, ["prd-admin/other.html"]));
        Assert.False(Service.CanReuseApplicationPage(session, Commit, ["prd-admin/vite.config.ts"]));
        Assert.False(Service.CanReuseApplicationPage(session, Commit, ["prd-admin/src/alt.html"]));
        Assert.False(Service.CanReuseApplicationPage(session, Commit, ["prd-admin/src/README.md"]));
        session.ProjectApprovedPages = [new("prd-admin/public/trip.html", Source)];
        Assert.False(Service.CanReuseApplicationPage(session, Commit, ["prd-admin/src/Trip.tsx"]));
    }

    [Fact]
    public void NeedsBothRuntimeIdentifiersOnTheApprovedCommit()
    {
        var json = $$"""{"actualCommit":"{{Commit}}","expectedCommit":"{{Commit}}","commitMatch":"match"}""";
        Assert.True(Service.MatchesRunningApplication(Encoding.UTF8.GetBytes(json), Commit));
        foreach (var other in new[] { json.Replace("actualCommit", "commit"), json.Replace("expectedCommit", "commit"),
            json.Replace("match", "mismatch"), json.Replace(Commit, Commit[..8]), "[]", "null", "<html>Wait</html>", "{" })
            Assert.False(Service.MatchesRunningApplication(Encoding.UTF8.GetBytes(other), Commit));
    }

    [Fact]
    public void TracksTheTransformedEntryAndRejectsSpaFallbackOrForeignAssets()
    {
        Assert.Equal(new[] { "/assets/trip-x9W5-local.js", "/assets/utils-eu9.js", "/assets/trip-FWS.css" },
            Service.ApplicationAssets(Source, Built));
        foreach (var stale in new[] { Source, "", Built.Replace("北岸绿道", "旧路线"), Built.Replace("周末骑行", "MAP"),
            Built.Replace("<head>", "<head><base href='https://other.example/'>"),
            Built.Replace("<head>", "<head><meta http-equiv='refresh' content='0'>"),
            Built.Replace("<body>", "<body><script>alert(1)</script>"),
            Built.Replace("/assets/", "//external.example/"), Built.Replace("/assets/utils", "/assets/../private"),
            Built.Replace("/assets/trip-FWS.css", "https://different.example/theme.css"),
            Built.Replace("/assets/trip-FWS.css", "/assets/style.css?redirect=1") })
            Assert.Empty(Service.ApplicationAssets(Source, stale));
    }

    [Theory]
    [InlineData(200, "text/html", "<html>Wait", false)]
    [InlineData(200, "application/javascript", " <html>", false)]
    [InlineData(200, "application/javascript", "", false)]
    [InlineData(200, "application/javascript", "    ", false)]
    [InlineData(200, "application/javascript", "\uFEFF <html>", false)]
    [InlineData(404, "application/javascript", "missing", false)]
    [InlineData(302, "application/javascript", "redirect", false)]
    [InlineData(206, "application/javascript", "import", false)]
    [InlineData(200, "text/javascript", "import", true)]
    public void RequiresLiveJavascript(int status, string type, string content, bool ready)
    {
        using var result = new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(content, Encoding.UTF8, type) };
        Assert.Equal(ready, Service.IsBuiltAsset("/assets/trip.js", result, Encoding.UTF8.GetBytes(content)));
    }

    [Fact]
    public void RangedEntryNeedsTheEntireHtmlFileBeforeItCanBeParsed()
    {
        using var request = Service.PreviewRequest("https://preview.example.org/trip.html", 327679);
        Assert.Equal("bytes=0-327679", request.Headers.Range?.ToString());
        Assert.Equal("empty", Assert.Single(request.Headers.GetValues("Sec-Fetch-Dest")));
        using var result = new HttpResponseMessage(HttpStatusCode.PartialContent)
            { Content = new StringContent(Built, Encoding.UTF8, "text/html") };
        var count = Encoding.UTF8.GetByteCount(Built);
        var headers = result.Content.Headers;
        Assert.False(Service.CompleteHtml(result, count));
        headers.ContentRange = new ContentRangeHeaderValue(0, count - 1, count);
        Assert.True(Service.CompleteHtml(result, count));
        Assert.False(Service.CompleteHtml(result, count - 1));
        headers.ContentRange = new ContentRangeHeaderValue(0, count - 1, count + 1);
        Assert.False(Service.CompleteHtml(result, count));
        result.StatusCode = HttpStatusCode.OK;
        Assert.False(Service.CompleteHtml(result, count));
        headers.ContentRange = null;
        Assert.True(Service.CompleteHtml(result, count));
        headers.ContentType = new MediaTypeHeaderValue("application/json");
        Assert.False(Service.CompleteHtml(result, count));
    }

    [Fact]
    public void CssNeedsTheRequestedFirstBytes()
    {
        using var result = new HttpResponseMessage(HttpStatusCode.PartialContent) { Content = new StringContent("body", Encoding.UTF8, "text/css") };
        result.Content.Headers.ContentRange = new ContentRangeHeaderValue(0, 3, 4);
        Assert.True(Service.IsBuiltAsset("/assets/trip.css", result, "body"u8));
        Assert.False(Service.IsBuiltAsset("/assets/trip.js", result, "body"u8));
        result.Content.Headers.ContentRange = new ContentRangeHeaderValue(0, 3, 2000);
        Assert.False(Service.IsBuiltAsset("/assets/trip.css", result, "body"u8));
        result.Content.Headers.ContentRange = new ContentRangeHeaderValue(0, 255, 2000);
        Assert.True(Service.IsBuiltAsset("/assets/trip.css", result, Encoding.UTF8.GetBytes(new string('a', 256))));
        result.Content.Headers.ContentRange = new ContentRangeHeaderValue(1, 4, 2000);
        Assert.False(Service.IsBuiltAsset("/assets/trip.css", result, "body"u8));
    }
}
