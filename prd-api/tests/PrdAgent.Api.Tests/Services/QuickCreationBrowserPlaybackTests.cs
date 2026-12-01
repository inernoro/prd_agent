using System.Text;
using System.Text.Json;
using PrdAgent.Api.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class QuickCreationBrowserPlaybackTests
{
    [Fact]
    public void HostedFilm_EmbedsTheExistingPlaybackInAnOpaqueSandbox()
    {
        var html = Encoding.UTF8.GetString(QuickCreationBrowserPlayback.BuildHostedHtml(
            "<成片>", Encoding.UTF8.GetBytes("""{"scenes":[],"aac":"AAAA"}""")));

        Assert.Contains("sandbox=\"allow-scripts\"", html);
        Assert.DoesNotContain("allow-same-origin", html);
        Assert.DoesNotContain("<成片>", html);
        Assert.Contains("AAAA", html);
    }

    [Fact]
    public void RenderSandbox_PreservesCompactAssetsAndPreventsClosingTheDataScript()
    {
        var bundle = Encoding.UTF8.GetBytes("""{"aac":"++++","captions":[{"text":"</script><img src=x>"}]}""");

        var html = QuickCreationBrowserPlayback.RenderSandbox(bundle);

        Assert.Contains("""{"aac":"++++","captions":""", html);
        Assert.Contains("""\u003c/script>\u003cimg src=x>""", html);
        Assert.DoesNotContain("</script><img", html);
    }

    [Fact]
    public void PlayerOnlyInsertsAValidatedInlineCover()
    {
        var bundle = Encoding.UTF8.GetBytes("{}");
        var player = QuickCreationBrowserPlayback.RenderSandbox(bundle, "data:image/webp;base64,abcd");
        Assert.Contains("src=\"data:image/webp;base64,abcd\"", player);
        Assert.Contains("aria-label=\"播放进度\"", player);
        Assert.DoesNotContain("<audio controls", player);
        var unsafeCover = QuickCreationBrowserPlayback.RenderSandbox(bundle, "https://example.test/poster.webp");
        Assert.Contains("alt=\"影片封面\" hidden", unsafeCover);
        Assert.DoesNotContain("example.test", unsafeCover);
    }

    [Fact]
    public void ChosenCoverSamplesOnlyTheRequestedScene()
    {
        using var scenes = JsonDocument.Parse("""[{"durationSec":8},{"durationSec":10},{"durationSec":20}]""");

        var times = QuickCreationHostingWorker.SelectCoverTimes(scenes.RootElement, 3);

        Assert.Equal(3, times.Length);
        Assert.All(times, time => Assert.InRange(time, 18, 38));
        Assert.Empty(QuickCreationHostingWorker.SelectCoverTimes(scenes.RootElement, 4));
    }

    [Fact]
    public void CoverCandidatesSkipTheUnpaintedOpeningAndStayWithinFirstTwoScenes()
    {
        using var scenes = JsonDocument.Parse("""[{"durationSec":8},{"durationSec":10},{"durationSec":20}]""");

        var times = QuickCreationHostingWorker.SelectCoverTimes(scenes.RootElement);

        Assert.Equal(5, times.Length);
        Assert.All(times[..3], time => Assert.InRange(time, 2, 7.5));
        Assert.All(times[3..], time => Assert.InRange(time, 14, 17));
    }
}
