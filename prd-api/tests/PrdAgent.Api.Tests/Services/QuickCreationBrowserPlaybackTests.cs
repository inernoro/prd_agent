using System.Text;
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
}
