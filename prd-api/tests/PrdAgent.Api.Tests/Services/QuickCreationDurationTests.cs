using System.Text.Json;
using PrdAgent.Api.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class QuickCreationDurationTests
{
    [Fact]
    public void DefaultForDocumentKeepsTheEstimatedDurationAndSceneCount()
    {
        var estimate = QuickCreationDuration.Estimate(1840, null);
        Assert.Equal("auto", estimate.Choice);
        Assert.Equal(180, estimate.TargetSec);
        Assert.Equal(13, estimate.Scenes);
        Assert.Equal(new[] { 35, 54 }, estimate.GenerateMin);
        Assert.True(estimate.TrialDefault);

        var selected = QuickCreationDuration.Estimate(1840, 600);
        Assert.Equal(600, selected.TargetSec);
        Assert.Equal(180, selected.AutoSec);
        Assert.Equal(40, selected.Scenes);
    }

    [Fact]
    public void TwoMinuteChoiceSetsTheManualTargetAndRelativeAdjustments()
    {
        var estimate = QuickCreationDuration.Estimate(1840, 120);

        Assert.Equal(120, estimate.TargetSec);
        Assert.Equal(180, estimate.AutoSec);
        Assert.Equal(9, estimate.Scenes);
        Assert.False(estimate.TrialDefault);
        Assert.Equal(120, QuickCreationDuration.Adjust(60, longer: true));
        Assert.Equal(120, QuickCreationDuration.Adjust(180, longer: false));
    }

    [Fact]
    public void ContinuationEstimateRemovesTrialWorkFromTheGenerationRange()
    {
        Assert.Equal(new[] { 31, 46 }, QuickCreationDuration.EstimateRemainingWorkMinutes(180));
        Assert.Equal(new[] { 22, 32 }, QuickCreationDuration.EstimateRemainingWorkMinutes(60));
    }

    [Fact]
    public void NewStyleUsesSimilarRunsWhenItHasNoOwnTimingHistory()
    {
        var estimate = QuickCreationDuration.EstimateWork([
            new("sketchnote", 690), new("subtitles", 480), new("watercolor", 0),
        ], "watercolor", film: true, trial: true, targetSeconds: 60);

        Assert.NotNull(estimate);
        Assert.Equal(690, estimate.Seconds);
        Assert.Contains("样本较少", estimate.Basis);
    }

    [Fact]
    public void EstablishedStyleUsesItsOwnTimingAndEmptyVideoHistoryUsesTheTrialEstimate()
    {
        var history = QuickCreationDuration.EstimateWork([
            new("watercolor", 450), new("watercolor", 550), new("watercolor", 650), new("sketchnote", 760),
        ], "watercolor", film: true, trial: true, targetSeconds: 60);
        var firstTrial = QuickCreationDuration.EstimateWork([], "watercolor", film: true, trial: true, targetSeconds: 60);
        var firstFilm = QuickCreationDuration.EstimateWork([], "watercolor", film: true, trial: false, targetSeconds: 60);

        Assert.Equal(550, history?.Seconds);
        Assert.Equal(QuickCreationDuration.Estimate(0, 60).TrialMin[1] * 60, firstTrial?.Seconds);
        Assert.Equal(QuickCreationDuration.Estimate(0, 60).GenerateMin[1] * 60, firstFilm?.Seconds);
        Assert.Null(QuickCreationDuration.EstimateWork([], "watercolor", film: false, trial: false, targetSeconds: null));
    }

    [Theory]
    [InlineData("\"auto\"", true, null)]
    [InlineData("120", true, 120)]
    [InlineData("300", true, 300)]
    [InlineData("45", false, null)]
    [InlineData("\"180\"", false, null)]
    public void DurationChoiceUsesTheVersionedWireFormat(string json, bool accepted, int? duration)
    {
        using var document = JsonDocument.Parse(json);
        Assert.Equal(accepted, QuickCreationDuration.TryRead(document.RootElement, out var actual));
        Assert.Equal(duration, actual);
    }

    [Theory]
    [InlineData(153, true)]
    [InlineData(207, true)]
    [InlineData(152, false)]
    [InlineData(208, false)]
    public void StoryboardToleranceIsFifteenPercent(int seconds, bool accepted) =>
        Assert.Equal(accepted, QuickCreationDuration.IsWithinTarget(seconds, 180));

    [Fact]
    public void StoryboardBudgetCorrectsActualNarrationLengthRatherThanModelStatedDuration()
    {
        var budget = QuickCreationDuration.StoryboardNarrationBudget(180, 13);
        Assert.Contains("每幕旁白平均 58 个非空白字符", budget);
        Assert.Contains("全片旁白合计以 756 个非空白字符为目标", budget);
        Assert.Contains("删减约 117 个字符", QuickCreationDuration.StoryboardCorrection(180, 873, 208));
        Assert.Contains("增加约 126 个字符", QuickCreationDuration.StoryboardCorrection(180, 630, 150));
    }
}
