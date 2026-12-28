using System.Text;
using System.Text.Json;
using Jint;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class QuickCreationBrowserPlaybackTests
{
    [Fact]
    public void PublishedCoverYieldsOnlyToLiveExportAndKeepsBusyBackoff()
    {
        var now = DateTime.UtcNow;
        var rule = QuickCreationHostingWorker.CoverDue(now);
        var due = rule.Compile();
        var film = new DesignArtifactRun();
        Assert.False(due(film));
        film.QuickCreationPublishedSiteId = "film";
        Assert.True(due(film));
        film.BrowserFilmExport = new() { Status = "queued" };
        Assert.True(due(film));
        film.BrowserFilmExport.Status = "running";
        film.BrowserFilmExport.ExpiresAt = now.AddMinutes(1);
        Assert.False(due(film));
        Assert.True(QuickCreationHostingWorker.CoverDue(now.AddMinutes(1)).Compile()(film));
        film.BrowserFilmExport.Status = "done";
        Assert.True(due(film));
        film.BrowserFilmCover = new() { At = now, HttpStatus = 409, Result = "http_409" };
        Assert.False(due(film));
        film.BrowserFilmCover.At = now.AddSeconds(-11);
        Assert.True(due(film));
        film.BrowserFilmCover.Result = "saved";
        Assert.False(due(film));

        // 同一条件用于扫描和领取，必须能被 MongoDB 驱动翻译。
        var query = Builders<DesignArtifactRun>.Filter.Where(rule).Render(new RenderArgs<DesignArtifactRun>(
            BsonSerializer.LookupSerializer<DesignArtifactRun>(), BsonSerializer.SerializerRegistry));
        Assert.Contains("BrowserFilmExport.ExpiresAt", query.ToString());
    }

    [Theory]
    [InlineData("aac", "AAC+保留", "")]
    [InlineData("opus", "", "Opus-original")]
    [InlineData(null, "AAC+保留", "Opus-original")]
    [InlineData("unknown", "AAC+保留", "Opus-original")]
    public void QuickPreviewOnlyOmitsAnUnneededTopLevelTrack(string? codec, string aac, string opus)
    {
        var bundle = """
            { "version":1, "opus": "Opus-original", "scenes":[{"aac":"不是音轨","code":"</script>"}],
              "aac": "AAC+保留", "captions": [ "第一句" ] }
            """u8.ToArray();
        var original = bundle.ToArray();
        var html = Encoding.UTF8.GetString(QuickCreationBrowserPlayback.PlaybackHtml(bundle, null, false, codec));
        const string marker = "<script type=\"application/json\" id=\"film\">";
        var start = html.IndexOf(marker, StringComparison.Ordinal) + marker.Length;
        using var film = JsonDocument.Parse(html[start..html.IndexOf("</script>", start, StringComparison.Ordinal)]);
        var data = film.RootElement;
        Assert.Equal(aac, data.GetProperty("aac").GetString());
        Assert.Equal(opus, data.GetProperty("opus").GetString());
        Assert.Equal("不是音轨", data.GetProperty("scenes")[0].GetProperty("aac").GetString());
        Assert.Equal("</script>", data.GetProperty("scenes")[0].GetProperty("code").GetString());
        Assert.Equal("第一句", data.GetProperty("captions")[0].GetString());
        Assert.Equal(original, bundle);
    }

    [Theory]
    [InlineData("""{"version":1,"aac":"ONLY"}""", "opus")]
    [InlineData("""{"version":1,"aac":"","opus":"ONLY"}""", "aac")]
    [InlineData("""{"version":1,"aac":"ONLY","opus":null}""", "opus")]
    [InlineData("""{"version":1,"aac":"ONLY","aac":"SECOND","opus":"OTHER"}""", "opus")]
    public void QuickPreviewPreservesSingleAndAmbiguousAudio(string json, string codec)
    {
        var bundle = Encoding.UTF8.GetBytes(json);
        Assert.Equal(QuickCreationBrowserPlayback.PlaybackHtml(bundle, null, false),
            QuickCreationBrowserPlayback.PlaybackHtml(bundle, null, false, codec));
    }

    [Theory]
    [InlineData("quick")]
    [InlineData("project")]
    [InlineData("direct")]
    [InlineData("hosted")]
    public void EarlyPlaybackOnlyAcceptsTheOwningFrame(string source)
    {
        var html = source is "quick" or "project"
            ? Encoding.UTF8.GetString(QuickCreationBrowserPlayback.PlaybackHtml("{}"u8.ToArray(), null, false))
            : QuickCreationFilmDelivery.PlaybackShell(null, null, hosted: source == "hosted");
        var listener = html[html.IndexOf("window.addEventListener('message'", StringComparison.Ordinal)
            ..html.IndexOf("window.parent.postMessage({type:'map-film-ready'", StringComparison.Ordinal)];
        using var js = new Engine();
        js.Execute("""
            let plays=0, asked=false, started=false, receive;
            const audio={paused:true}, parent={parent:{}}, window={addEventListener(_,fn){receive=fn}};
            function togglePlayback(){plays++}
            function ask(source){receive({source,data:{type:'map-film-play'}})}
            """);
        if (source == "project") js.Execute("window.name='map-film-controls-below'");
        else if (source != "hosted") js.Execute("window.name='map-quick-film'");
        js.Execute(listener);
        var owner = source == "hosted" ? "parent.parent" : "parent";
        var other = source == "hosted" ? "parent" : "parent.parent";
        js.Execute($"ask({other}); ask(window); ask({{}});");
        Assert.Equal(0, js.Evaluate("plays").AsNumber());
        js.Execute($"ask({owner}); started=true; ask({owner}); started=false; asked=true; ask({owner});");
        Assert.Equal(1, js.Evaluate("plays").AsNumber());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void OpeningSilenceOnlyOffsetsFirstSceneAfterMappingTheSelectedVoice(bool capture)
    {
        var html = QuickCreationBrowserPlayback.RenderSandbox(Encoding.UTF8.GetBytes("{}"), captureOnly: capture);
        var source = html[html.IndexOf("function sourceTime(", StringComparison.Ordinal)
            ..html.IndexOf("async function paint()", StringComparison.Ordinal)];
        using var player = new Engine();
        player.Execute("""
            const film={openingHoldSeconds:2,scenes:[{durationSec:12},{durationSec:5}],
              captions:[{fromSec:3,toSec:6,text:'第一句'}]};
            const end=[12,17],duration=17,sceneAt=t=>t<12?0:1;
            const caption={},canvas={},selectedCoverReady=false;
            let activeScene=0,lastTime=-1;
            const getScene=async()=>({prepare:async()=>{},renderFrame:async(_,s)=>{lastTime=s;}});
            """);
        player.Execute(source);
        double Frame(string t)
        {
            player.Evaluate($"draw({t},true)").UnwrapIfPromise();
            return player.Evaluate("lastTime").AsNumber();
        }

        // 老片只有封面停留时间，不能据此推断曾给音轨补过静音。
        Assert.Equal(3, Frame("3"));
        player.Execute("film.introPaddingSec=1.25");
        Assert.Equal(0, Frame("1.9"));
        Assert.Equal(0.75, Frame("2"));
        Assert.Equal(1.75, Frame("3"));
        Assert.Equal("第一句", player.Evaluate("caption.textContent").AsString());
        player.Execute("film.scenes[0].timeMap=[{at:0,source:0},{at:2,source:2},{at:12,source:17}]");
        Assert.Equal(3.75, Frame("4"));
        Assert.Equal("第一句", player.Evaluate("caption.textContent").AsString());
        Assert.Equal(15.75, Frame("12-1e-10"), 8);
        Assert.Equal(0, Frame("12"));
        Assert.Equal(1, Frame("13"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void PlaybackAndExport_ReplaceOnlyShortBrokenFramesWithinTheSameCue(bool capture)
    {
        var html = QuickCreationBrowserPlayback.RenderSandbox(Encoding.UTF8.GetBytes("{}"), captureOnly: capture);
        var source = html[html.IndexOf("function sourceTime(", StringComparison.Ordinal)
            ..html.IndexOf("async function paint()", StringComparison.Ordinal)];
        using var player = new Engine();
        player.Execute("""
            const film={scenes:[{durationSec:2},{durationSec:3,timeMap:[{at:0,source:0},{at:3,source:6}]}],
              captions:[{fromSec:2,toSec:3.06,text:'本句'},{fromSec:3.06,toSec:5,text:'下一句'}]};
            const end=[2,5],duration=5,sceneAt=t=>t<2?0:1;
            const caption={},canvas={dataset:{},resets:0,set width(value){this.resets++},get width(){return 1920}};
            let activeScene=1,attempts=[];
            const getScene=async()=>({renderFrame:async(_,s)=>{
              attempts.push(s);
              if(Math.abs(s-2)<0.12)throw Error('glyph unavailable');
            }});
            """);
        player.Execute(source);
        player.Evaluate("draw(3,true)").UnwrapIfPromise();
        Assert.Equal("1", player.Evaluate("canvas.dataset.recoveredFrames").AsString());
        Assert.Equal(3, player.Evaluate("canvas.resets").AsNumber());
        Assert.Equal("本句", player.Evaluate("caption.textContent").AsString());
        Assert.Equal(2 - 4.0 / 24, player.Evaluate("attempts.at(-1)").AsNumber(), 8);

        // A valid next scene or subtitle cannot stand in for an unavailable one.
        player.Execute("""
            const missing={renderFrame:async(_,s)=>{attempts.push(s);throw Error('broken')}};
            attempts=[];
            """);
        Assert.True(player.Evaluate("renderScene(missing,1,0).then(()=>false,()=>true)").UnwrapIfPromise().AsBoolean());
        Assert.Equal(3, player.Evaluate("attempts.length").AsNumber());
        Assert.True(player.Evaluate("attempts.every(s=>s>=0&&s<=4/24)").AsBoolean());
        player.Execute("attempts=[]");
        Assert.True(player.Evaluate("renderScene(missing,1,1.05).then(()=>false,()=>true)").UnwrapIfPromise().AsBoolean());
        Assert.True(player.Evaluate("attempts.every(s=>s<=2.1)").AsBoolean());
        Assert.Equal("1", player.Evaluate("canvas.dataset.recoveredFrames").AsString());
    }

    [Fact]
    public void PausedPlayback_RoundTripsFractionalSceneBoundariesWithMicrosecondAudioClock()
    {
        // 直接执行托管播放器的时间轴和按钮回调，暂停时没有后续的时钟推进来纠正落点。
        var html = QuickCreationBrowserPlayback.RenderSandbox(Encoding.UTF8.GetBytes("{}"));
        var timeline = html[html.IndexOf("const end=film.scenes", StringComparison.Ordinal)
            ..html.IndexOf("async function getScene", StringComparison.Ordinal)];
        var controls = html[html.IndexOf("seek.oninput=", StringComparison.Ordinal)
            ..html.IndexOf("if(canShowCaptions)toggle.onclick", StringComparison.Ordinal)];
        using var player = new Engine();
        player.Execute("""
            const film={scenes:[4.649708333333334,3.511234667,3].map(durationSec=>({durationSec}))};
            const previous={},next={},seek={};
            let clock=0;
            const audio={
              paused:true,
              get currentTime(){return clock;},
              set currentTime(v){clock=Math.trunc(v*1e6)/1e6;}
            };
            """);
        player.Execute(timeline);
        player.Execute(controls);
        foreach (var (button, scene) in new[] { ("next", 1), ("next", 2), ("previous", 1), ("previous", 0) })
        {
            player.Execute($"{button}.onclick()");
            Assert.Equal(scene, player.Evaluate("sceneAt(audio.currentTime)").AsNumber());
            Assert.Equal(scene > 0 ? scene : -1, player.Evaluate("pausedScene").AsNumber());
        }
        Assert.Equal(0, player.Evaluate("audio.currentTime").AsNumber());

        player.Execute("next.onclick()");
        Assert.InRange(player.Evaluate("audio.currentTime").AsNumber(), 4.64970834, 4.650709);
        Assert.Equal(1.5, player.Evaluate("stillOffset(pausedScene)").AsNumber());
        player.Execute("seek.value=4.8;seek.oninput()");
        Assert.Equal(-1, player.Evaluate("pausedScene").AsNumber());
        Assert.Equal(4.8, player.Evaluate("audio.currentTime").AsNumber());
        player.Execute("audio.paused=false;next.onclick()");
        Assert.Equal(-1, player.Evaluate("pausedScene").AsNumber());
    }

    [Theory]
    [InlineData("map-film-controls-below", false, true)]
    [InlineData("map-film-controls-below", true, false)]
    [InlineData("", false, false)]
    [InlineData("other", false, false)]
    public void Player_ControlsUseSeparateSpaceOnlyForOptedInPlayback(string name, bool capture, bool separate)
    {
        var html = QuickCreationBrowserPlayback.RenderSandbox(Encoding.UTF8.GetBytes("{}"), captureOnly: capture);
        var setup = html[html.IndexOf("picture.classList.toggle('portrait'", StringComparison.Ordinal)
            ..html.IndexOf("const cover=document", StringComparison.Ordinal)];
        using var player = new Engine();
        player.SetValue("captureOnly", capture);
        player.SetValue("frameName", name);
        player.Execute("""
            const film={width:1280,height:720},window={name:frameName},applied=[];
            const picture={classList:{toggle(){},add(cls){applied.push(cls)}}};
            """ + setup);
        Assert.Equal(separate, player.Evaluate("applied.includes('controls-below')").AsBoolean());
    }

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

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void FrameCaptureOmitsBothAudioTracksButKeepsTimelineAndOriginalPlayback(bool export)
    {
        var audio = new string('A', 1024 * 1024);
        var bundle = JsonSerializer.SerializeToUtf8Bytes(new
        {
            aac = audio, opus = "OPUS-original", durationSec = 181.65, captionSource = "overlay",
            captions = new[] { new { text = "</script>正文" } }, scenes = new[] { new { code = "FRAME", durationSec = 181.65 } },
        });
        var capture = QuickCreationBrowserPlayback.RenderSandbox(bundle, captureOnly: true, useSelectedCover: export);
        Assert.True(capture.Length < 64 * 1024);
        Assert.DoesNotContain("OPUS-original", capture);
        Assert.Contains("FRAME", capture);
        Assert.Contains("181.65", capture);
        Assert.Contains("if(!captureOnly)", capture);
        Assert.Contains(@"\u003c/script>正文", capture);
        var playback = QuickCreationBrowserPlayback.RenderSandbox(bundle);
        Assert.Contains(audio, playback);
        Assert.Contains("OPUS-original", playback);
    }

    [Fact]
    public void PlayerOnlyInsertsAValidatedInlineCover()
    {
        var bundle = Encoding.UTF8.GetBytes("{}");
        var player = QuickCreationBrowserPlayback.RenderSandbox(bundle, "data:image/webp;base64,abcd");
        Assert.Contains("src=\"data:image/webp;base64,abcd\"", player);
        Assert.Contains("aria-label=\"播放进度\"", player);
        Assert.Contains("#cover-duration{position:absolute;pointer-events:none", player);
        Assert.Contains("#cover-duration,#previous-scene,#next-scene{display:none}", player);
        Assert.Contains("const captureOnly=false;", player);
        Assert.DoesNotContain("<audio controls", player);
        var unsafeCover = QuickCreationBrowserPlayback.RenderSandbox(bundle, "https://example.test/poster.webp");
        Assert.Contains("alt=\"影片封面\" hidden", unsafeCover);
        Assert.DoesNotContain("example.test", unsafeCover);

        var capture = QuickCreationBrowserPlayback.RenderSandbox(bundle, captureOnly: true);
        Assert.Contains("const captureOnly=true;", capture);
        Assert.Contains("asked=captureOnly", capture);
        Assert.Contains("await previewFrame.catch", capture);
        Assert.Contains("const useSelectedCover=false;", capture);

        var selected = QuickCreationBrowserPlayback.RenderSandbox(bundle, "data:image/webp;base64,abcd",
            captureOnly: true, useSelectedCover: true);
        Assert.Contains("const useSelectedCover=true;", selected);
        Assert.Contains("src=\"data:image/webp;base64,abcd\"", selected);
    }

    private static string Refresh(string html, string? cover, bool suppressCaptionOverlay = false) =>
        string.Concat(QuickCreationBrowserPlayback.HostedPreviewParts(
            Encoding.UTF8.GetBytes(html), cover, suppressCaptionOverlay, false)
            .Select(part => Encoding.UTF8.GetString(part.Span)));

    [Theory]
    [InlineData("aac", true, false)]
    [InlineData("opus", false, true)]
    [InlineData(null, true, true)]
    [InlineData("unknown", true, true)]
    public void BrowserPreviewOnlyTransfersRequestedAudioWithoutChangingOriginal(string? format, bool aac, bool opus)
    {
        var bundle = """{"version":1,"scenes":[{"code":"KEEP"}],"aac":"AAC+original","opus":"Opus-original"}"""u8.ToArray();
        var saved = QuickCreationBrowserPlayback.BuildHostedHtml("影片", bundle);
        var original = saved.ToArray();
        var preview = string.Concat(QuickCreationBrowserPlayback.HostedPreviewParts(saved, null, false, false, format)
            .Select(part => Encoding.UTF8.GetString(part.Span)));
        var html = System.Net.WebUtility.HtmlDecode(preview);
        Assert.Contains("map-film-play", html);
        Assert.Equal(aac != opus, html.Contains("allow=\"autoplay *\"", StringComparison.Ordinal));
        Assert.Contains("KEEP", html);
        Assert.Contains(aac ? "\"aac\":\"AAC+original\"" : "\"aac\":\"\"", html);
        Assert.Contains(opus ? "\"opus\":\"Opus-original\"" : "\"opus\":\"\"", html);
        Assert.Equal(original, saved);
    }

    [Fact]
    public void HostedPreviewUpgradesOnlyTheSavedPlayerShell()
    {
        const string data = """{"version":1,"aac":"AAC-original","opus":"Opus-original","scenes":[{"code":"KEEP"}]}""";
        const string trailer = "<p>作者补充的站点内容</p>";
        const string oldShell = "<script type=\"application/json\" id=\"film\">" + data + "</script><button>旧播放器</button>";
        var hosted = "<iframe title=\"影片\" sandbox=\"allow-scripts\" srcdoc=\""
            + System.Text.Encodings.Web.HtmlEncoder.Default.Encode(oldShell) + "\" allowfullscreen></iframe>" + trailer;

        var html = Refresh(hosted, "data:image/webp;base64,abcd");

        Assert.Contains("main:not(.capture)", html);
        Assert.DoesNotContain("main{align-items:start}", html);
        Assert.Contains("AAC-original", html);
        Assert.Contains("Opus-original", html);
        Assert.Contains("KEEP", html);
        Assert.Contains("id=&quot;play-film&quot;", html);
        Assert.Contains("data:image/webp;base64,abcd", html);
        Assert.EndsWith(trailer, html);
        Assert.Equal(trailer, Refresh(trailer, "data:image/webp;base64,abcd"));
    }

    [Fact]
    public void HostedPreviewSuppressesAnExtraLayerForAnOlderFilmWithDrawnCaptions()
    {
        var html = Encoding.UTF8.GetString(QuickCreationBrowserPlayback.BuildHostedHtml(
            "视觉笔记", Encoding.UTF8.GetBytes("""{"version":1,"aac":"AAC","opus":"Opus","scenes":[],"defaultCaptions":true}""")));

        var refreshed = System.Net.WebUtility.HtmlDecode(Refresh(
            html, null, suppressCaptionOverlay: !QuickCreationCatalog.ShowCaptionsByDefault("sketchnote")));

        Assert.Contains("film.captionSource ?? (true || film.defaultCaptions===false", refreshed);
        Assert.Contains("toggle.hidden=!canShowCaptions", refreshed);
        Assert.Contains("const caption=canShowCaptions?", refreshed);
        Assert.Contains("film.captionSource ?? (false || film.defaultCaptions===false", System.Net.WebUtility.HtmlDecode(html));
    }

    [Theory]
    [InlineData("caption-news", "done", 0, true)]
    [InlineData("sketchnote", "done", 0, true)]
    [InlineData("sketchnote", "queued", 0, false)]
    [InlineData("sketchnote", "done", 1, false)]
    [InlineData("whiteboard", "done", 0, false)]
    public void OnlyAnOldExportOfADrawnSubtitleStyleNeedsReExport(string template, string status, int revision, bool expected)
    {
        var run = new DesignArtifactRun
        {
            QuickCreation = new QuickCreationInput { TemplateId = template },
            BrowserFilmExport = new QuickCreationBrowserExport { Status = status, CaptionPolicyVersion = revision },
        };
        Assert.Equal(expected, QuickCreationExportWorker.NeedsCaptionRefresh(run));
    }

    [Theory]
    [InlineData("先想清楚，再让 AI 做图。\nThink it through. Let AI make the graphics.", "先想清楚，再让 AI 做图。")]
    [InlineData("试试看。\r\nTry it.\r\n接着做。", "试试看。\n接着做。")]
    [InlineData("The first step\ncomes next.", "The first step\ncomes next.")]
    [InlineData("让 AI 画图。", "让 AI 画图。")]
    public void NarrationUsesThePrimarySpokenTextWithoutReadingItsVisualTranslation(string caption, string expected)
        => Assert.Equal(expected, QuickCreationNarrationService.SpokenCaptionText(caption));

    [Theory]
    [InlineData("caption-news", false, false, true)]
    [InlineData("caption-news", true, false, false)]
    [InlineData("sketchnote", false, false, false)]
    [InlineData("caption-news", false, true, false)]
    public void OnlyTheLegacyCaptionNewsTrackWithConsistentGlossesIsShortened(string template, bool declared, bool isolated, bool shortened)
    {
        QuickCreationCaption[] captions = [new(1, 2, "先想清楚。\nThink it through."),
            new(2, 3, isolated ? "接着画图。" : "接着画图。\nThen draw it.")];
        var track = QuickCreationNarrationService.ReadSpokenCaptionTrack(new QuickCreationInput { TemplateId = template }, declared, captions);
        var expected = shortened ? new[] { "先想清楚。", "接着画图。" } : captions.Select(cue => cue.Text).ToArray();
        Assert.Equal(expected, track);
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
