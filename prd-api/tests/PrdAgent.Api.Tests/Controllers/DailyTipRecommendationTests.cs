using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class DailyTipRecommendationTests
{
    private static readonly DateTime Now = new(2026, 12, 2, 8, 0, 0, DateTimeKind.Utc);

    [Theory]
    [InlineData(0, false, "onboarding", null)]
    [InlineData(6, true, "onboarding", null)]
    [InlineData(7, false, null, "update")]
    [InlineData(90, true, null, null)]
    public void AutomaticTipsMatchAccountAgeAndPreference(
        int accountDays, bool muted, string? onboarding, string? update)
    {
        var user = new User { CreatedAt = Now.AddDays(-accountDays), DailyTipUpdatesMuted = muted };
        var guide = new DailyTip { Kind = "card", SourceId = "example-page-guide" };
        var newTask = new DailyTip { Kind = "card", SourceId = "example-task", RecommendFrom = Now };
        Assert.Equal(onboarding, DailyTipsController.AutomaticRecommendation(user, guide, Now));
        Assert.Equal(update, DailyTipsController.AutomaticRecommendation(user, newTask, Now));
    }

    [Theory]
    [InlineData(-7, null)]
    [InlineData(-6, "update")]
    [InlineData(1, null)]
    public void RecommendationExpiresWithoutExpiringTheManualTip(int releaseDays, string? mode)
    {
        var user = new User { CreatedAt = Now.AddMonths(-2) };
        var tip = new DailyTip { Kind = "card", RecommendFrom = Now.AddDays(releaseDays) };
        Assert.Equal(mode, DailyTipsController.AutomaticRecommendation(user, tip, Now));
        Assert.Null(tip.EndAt);
    }

    [Fact]
    public void OldLearningProgressDoesNotImplyAnExplicitMute()
    {
        var user = new User
        {
            CreatedAt = Now.AddMonths(-1),
            LearnedTips = new List<UserLearnedTip> { new() { SourceId = "old-guide", Version = int.MaxValue } }
        };
        var tip = new DailyTip { Kind = "card", SourceType = "feature-release", CreatedAt = Now };
        Assert.Equal("update", DailyTipsController.AutomaticRecommendation(user, tip, Now));
    }
}
