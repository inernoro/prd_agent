using System.Buffers.Binary;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class QuickCreationNarrationTimelineTests
{
    private const int Rate = SpeechCapabilityPolicy.PcmSampleRate;
    private static byte[] Sound(double seconds, double head = 0, double tail = 0)
    {
        var pcm = new byte[(int)Math.Round((seconds + head + tail) * Rate) * 2];
        for (var i = (int)(head * Rate); i < (int)((head + seconds) * Rate); i++)
            BinaryPrimitives.WriteInt16LittleEndian(pcm.AsSpan(2 * i), i % 2 == 0 ? short.MinValue : short.MaxValue);
        return pcm;
    }

    private static QuickCreationNarrationTimeline.Clip Clip(double seconds, double head = 0, double tail = 0)
        => QuickCreationNarrationTimeline.Measure(Sound(seconds, head, tail), 0);

    [Fact]
    public void CrossSceneCaption_InsertsOnlyOneGapAndSplitsAtTheRightFrame()
    {
        var track = new QuickCreationNarrationTimeline([10, 10], [new(9, 11, "跨幕"), new(13, 18, "结尾")],
            [[Clip(2)], [Clip(5)]], 20);
        var mix = new QuickCreationNarrationMix();
        var scenes = track.Align(track.Samples, ["跨幕", "结尾"], mix);
        Assert.Equal(20, mix.DurationSec);
        Assert.Equal(13, mix.Captions[1].FromSec);
        Assert.Equal(18, mix.Captions[1].ToSec);
        Assert.All(scenes, s => Assert.Equal(10, s.DurationSec));
        Assert.Equal(new QuickCreationNarrationTimeline.TimeAnchor(1, 1), scenes[1].Anchors[1]);
    }

    [Fact]
    public void StretchedLineSpansThreeScenes_InterpolatesAndKeepsGaps()
    {
        var track = new QuickCreationNarrationTimeline([4, 4, 4], [new(2, 10, "中间")],
            [[Clip(4), Clip(8)]], null);
        var mix = new QuickCreationNarrationMix();
        var scenes = track.Align(track.Samples, ["中间"], mix);
        Assert.Equal(new double[] { 5, 6, 5 }, scenes.Select(x => x.DurationSec));
        Assert.Equal(new QuickCreationCaption(2, 14, "中间"), Assert.Single(mix.Captions));
        Assert.Equal(16, mix.DurationSec);
    }

    [Theory]
    [InlineData(null, 14)]
    [InlineData(10, 10.22)]
    [InlineData(13, 14)]
    public void TrimsOnlyOverTargetPadding_SplitClipsAndRealSilenceStayIntact(int? target, double expected)
    {
        var track = new QuickCreationNarrationTimeline([10], [new(2, 10, "完整台词")],
            [[Clip(8, 1, 3)]], target);
        Assert.Equal(expected, track.Samples / (double)Rate, 5);
        Assert.Equal(2 * Rate, track.Intro);
        Assert.Equal(1, track.Tempo);
    }

    [Fact]
    public void PreservesInternalPauseAndNonSilentEdgeSamples()
    {
        var sound = Sound(3, 0, 1).Concat(Sound(3, 1, 0)).ToArray();
        var track = new QuickCreationNarrationTimeline([6], [new(0, 6, "有停顿")], [[QuickCreationNarrationTimeline.Measure(sound, 0)]], 6);
        Assert.Equal(0, track.Lines[0].Parts[0].Offset);
        Assert.Equal(sound.Length / 2, track.Lines[0].Parts[0].Samples);
        Assert.Equal(1.16, track.Tempo);
    }

    [Theory]
    [InlineData(300, 355.986, 321.012)]
    [InlineData(600, 710, 642.009)]
    public void TimingsUseActualEncoderOutput_IntroAndLastCaptionMatchAudio(int target, double raw, double rendered)
    {
        var track = new QuickCreationNarrationTimeline([target * .5, target * .5],
            [new(2, target / 2, "开头"), new(target / 2, target, "最后一句")],
            [[Clip((raw - 2) / 2)], [Clip((raw - 2) / 2)]], target);
        Assert.Equal(raw, track.Samples / (double)Rate, 4);
        Assert.InRange(Math.Abs(rendered - (2 + (raw - 2) / track.Tempo)), 0, 0.025);
        QuickCreationNarrationTimeline.CheckDuration(rendered, target);
        Assert.InRange(track.Tempo, 1.01, 1.16);
        var mix = new QuickCreationNarrationMix();
        var scenes = track.Align((long)Math.Round(rendered * Rate), ["开头", "最后一句"], mix);
        Assert.Equal(2, mix.Captions[0].FromSec);
        Assert.Equal(rendered, mix.Captions[^1].ToSec, 5);
        Assert.Equal(rendered, scenes.Sum(s => s.DurationSec), 5);
        Assert.Equal(target, scenes.Sum(s => s.SourceDurationSec));
        Assert.All(scenes, s =>
        {
            Assert.Equal(s.DurationSec, s.Anchors[^1].At, 7);
            Assert.Equal(s.SourceDurationSec, s.Anchors[^1].Source);
            Assert.True(s.Anchors.Zip(s.Anchors.Skip(1)).All(p => p.First.At < p.Second.At && p.First.Source <= p.Second.Source));
        });
    }

    [Theory]
    [InlineData(300, 417.2)]
    [InlineData(600, 830)]
    [InlineData(300, 218)]
    public void OutOfRangeAfterSafeTempo_RejectsInsteadOfCuttingOrReportingSuccess(int target, double seconds)
    {
        var line = new QuickCreationNarrationTimeline.Clip(0, (int)Math.Round((seconds - 2) * Rate), 0, 0);
        var track = new QuickCreationNarrationTimeline([target], [new(2, target, "最后一句")], [[line]], target);
        Assert.InRange(track.Tempo, 0.9, 1.16);
        var actual = 2 + (seconds - 2) / track.Tempo;
        var error = Assert.Throws<SpeechException>(() => QuickCreationNarrationTimeline.CheckDuration(actual, target));
        Assert.Equal("NARRATION_DURATION_OUT_OF_RANGE", error.Code);
        Assert.Contains("已保留原片", error.Message);
    }

    [Theory]
    [InlineData(true, false, 1.0, 300, 300)]
    [InlineData(true, false, 1.0, 600, 600)]
    [InlineData(true, false, 1.1, 600, null)]
    [InlineData(true, true, 1.0, 600, null)]
    [InlineData(false, false, 1.0, 300, null)]
    [InlineData(true, false, 1.0, 120, null)]
    public void ExistingWorkflows_KeepUserSpeed(bool initial, bool trial, double speed, int duration, int? expected)
    {
        var run = new DesignArtifactRun { QuickCreation = new() { Trial = trial, TargetDurationSec = duration } };
        var target = QuickCreationNarrationService.FitTarget(run, initial, new("profile", 1, "voice", "原音色", speed));
        Assert.Equal(expected, target);
    }

    [Theory]
    [InlineData(300, 417.2)]
    [InlineData(600, 430)]
    public void FailedInitialNarration_SameOptionsRetryStillChecksDuration(int duration, double raw)
    {
        var original = new QuickCreationNarrationChoice("profile", 1, "voice", "原音色", 1) { StyleId = "calm" };
        var run = new DesignArtifactRun
        {
            QuickCreation = new() { BrowserFilm = true, TargetDurationSec = duration, Narration = original },
            QuickCreationNarrationError = "首次配音未完成",
        };
        var retry = original with { ProfileRevision = 2, VoiceName = "新显示名" };
        var target = QuickCreationNarrationService.FitTarget(run, false, retry);
        Assert.Equal(duration, target);
        Assert.Equal(target, QuickCreationNarrationService.FitTarget(run, false, original));
        var clip = new QuickCreationNarrationTimeline.Clip(0, (int)Math.Round((raw - 2) * Rate), 0, 0);
        var track = new QuickCreationNarrationTimeline([duration], [new(2, duration, "尾句")], [[clip]], target);
        var actual = 2 + (raw - 2) / track.Tempo;
        var error = Assert.Throws<SpeechException>(() => QuickCreationNarrationTimeline.CheckDuration(actual, target));
        Assert.Equal("NARRATION_DURATION_OUT_OF_RANGE", error.Code);
    }

    [Fact]
    public void ManualChangesAndLegacyFilms_DoNotReplayInitialTiming()
    {
        var original = new QuickCreationNarrationChoice("profile", 1, "voice", "原音色", 1) { StyleId = "calm" };
        var input = new QuickCreationInput { BrowserFilm = true, TargetDurationSec = 300, Narration = original };
        var run = new DesignArtifactRun { QuickCreation = input };
        int? Retry(QuickCreationNarrationChoice choice) => QuickCreationNarrationService.FitTarget(run, false, choice);
        Assert.Null(Retry(original));
        run.QuickCreationNarrationError = "首次配音未完成";
        Assert.Null(Retry(original with { ProfileId = "other" }));
        Assert.Null(Retry(original with { VoiceId = "other" }));
        Assert.Null(Retry(original with { StyleId = null }));
        Assert.Null(Retry(original with { Speed = 1.1 }));
        input.Narration = original with { Speed = 1.1 };
        Assert.Null(Retry(original));
        input.Narration = null;
        Assert.Null(Retry(original));
        input.Narration = original;
        run.QuickCreationNarrationMix = new() { Choice = original };
        Assert.Null(Retry(original));
    }
}
