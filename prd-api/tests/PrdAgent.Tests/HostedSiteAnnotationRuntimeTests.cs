using System.Text;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using Xunit;

namespace PrdAgent.Tests;

public class HostedSiteAnnotationRuntimeTests
{
    [Fact]
    public void PreparingReaderContent_UsesExactlyOneCurrentRuntimeBeforeBodyCloses()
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

    [Theory]
    [InlineData("<!doctype html><title>目录</title><script data-map-annotations='v0'>old()</script><h1>资源目录</h1>")]
    [InlineData("<!doctype html><html><body><script data-map-annotations='v0'>old()</script><h1>资源目录</h1></body></html>")]
    public void Publication_RemovesLegacyAnnotationRuntimeAndDoesNotWriteItAgain(string html)
    {
        var published = Encoding.UTF8.GetString(HostedSiteService.RewritePublishedEntryHtml(Encoding.UTF8.GetBytes(html), "index.html"));
        Assert.DoesNotContain("data-map-annotations", published);
        Assert.Contains("<h1>资源目录</h1>", published);
        Assert.Single(HostedSiteAnnotationRuntime.Inject(published).Split("data-map-annotations=\"v1\"").Skip(1));
    }

    [Fact]
    public void OneHtmlDocumentWithMediaCanBePreparedForReading()
    {
        var site = new HostedSite
        {
            EntryFile = "index.html",
            Files = [new() { Path = "index.html" }, new() { Path = "assets/cover.webp" }, new() { Path = "assets/clip.mp4" }]
        };
        Assert.Equal(HostedSiteContentShapes.MultiFile, HostedSiteContentShapeRules.Resolve(site));
        Assert.True(site.CanPreviewPassivePackage);
        site.Files.Add(new() { Path = "next.html" });
        Assert.False(site.CanPreviewPassivePackage);
        site.Files.RemoveAt(site.Files.Count - 1);
        site.Files.Add(new() { Path = "assets/component.js" });
        Assert.False(site.CanPreviewPassivePackage);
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
