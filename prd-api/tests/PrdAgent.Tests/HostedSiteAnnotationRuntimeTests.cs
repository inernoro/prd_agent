using System.Text;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using Xunit;

namespace PrdAgent.Tests;

public class HostedSiteAnnotationRuntimeTests
{
    [Fact]
    public void Republishing_UsesExactlyOneCurrentRuntimeBeforeBodyCloses()
    {
        const string html = "<html><body><main>正文</main></body></html>";
        var first = HostedSiteAnnotationRuntime.Inject(html);
        var second = HostedSiteAnnotationRuntime.Inject(first);
        Assert.Equal(first, second);
        Assert.Single(second.Split("data-map-annotations=\"v1\"").Skip(1));
        Assert.True(second.IndexOf("data-map-annotations", StringComparison.Ordinal)
            < second.IndexOf("</body>", StringComparison.Ordinal));
        Assert.Equal(html, HostedSiteAnnotationRuntime.Strip(second));
    }

    [Fact]
    public void VerifiedPackageReaderKeepsTheOriginalPolicyAndRelativeAssets()
    {
        var paths = new[] { "index.html", "assets/site.css", "assets/site.js" };
        const string source = """
            <!doctype html><html><head><link rel="stylesheet" href="assets/site.css"></head>
            <body><main>原始正文</main><script src="assets/site.js"></script></body></html>
            """;
        var verified = HostedSiteRevisionRules.HardenVerifiedPackageHtml(source, paths);

        var reader = HostedSiteAnnotationRuntime.PrepareVerifiedPackageReader(verified, paths);

        Assert.NotNull(reader);
        Assert.Contains("assets/site.css", reader, StringComparison.Ordinal);
        Assert.Contains("assets/site.js", reader, StringComparison.Ordinal);
        Assert.Contains("data-map-annotations", reader, StringComparison.Ordinal);
        Assert.Equal(verified, HostedSiteAnnotationRuntime.Strip(reader));
    }

    [Fact]
    public void ReaderDoesNotAlterDeclarativeOrCustomPolicies()
    {
        const string source = "<!doctype html><html><head></head><body><main>正文</main></body></html>";
        var declarative = HostedSiteRevisionRules.HardenGeneratedHtml(source);
        var interactive = HostedSiteRevisionRules.HardenVerifiedPackageHtml(source, ["index.html"]);
        var custom = interactive.Replace("connect-src 'none'", "connect-src 'self'", StringComparison.Ordinal);

        Assert.Null(HostedSiteAnnotationRuntime.PrepareVerifiedPackageReader(declarative, ["index.html"]));
        Assert.Null(HostedSiteAnnotationRuntime.PrepareVerifiedPackageReader(custom, ["index.html"]));
    }

    [Fact]
    public void DeclarativePublication_RemovesHistoricalAnnotationScripts()
    {
        const string html = "<html data-map-artifact-mode='declarative-only'><body>正文<script data-map-annotations='v0'>old()</script></body></html>";
        var rewritten = Encoding.UTF8.GetString(HostedSiteService.RewritePublishedEntryHtml(Encoding.UTF8.GetBytes(html), "index.html"));
        Assert.DoesNotContain("<script", rewritten, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("正文", rewritten);
    }
}
