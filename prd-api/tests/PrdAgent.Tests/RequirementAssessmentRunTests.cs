using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Tests;

public class RequirementAssessmentRunTests
{
    private static readonly DateTime Now = new(2026, 12, 12, 0, 0, 0, DateTimeKind.Utc);

    [Fact]
    public void InterruptedAssessmentExpiresAtItsDeadline()
    {
        var run = new RequirementAssessmentRun
        {
            Status = RequirementAssessmentStatuses.Running,
            StartedAt = Now - RequirementAssessmentRun.ExecutionTimeout,
            ScoredCount = 60,
            ItemCount = 174,
        };

        Assert.False(run.HasExecutionExpired(Now.AddSeconds(-1)));
        Assert.True(run.HasExecutionExpired(Now));
        Assert.Equal(60, run.ScoredCount);
    }

    [Fact]
    public void OldRunningAssessmentWithoutStartedAtCanBeRetried()
    {
        var run = new RequirementAssessmentRun
        {
            Status = RequirementAssessmentStatuses.Running,
            CreatedAt = Now.AddDays(-2),
        };

        Assert.True(run.HasExecutionExpired(Now));
        run.StartedAt = Now;
        Assert.False(run.HasExecutionExpired(Now));
    }

    [Theory]
    [InlineData(RequirementAssessmentStatuses.Draft)]
    [InlineData(RequirementAssessmentStatuses.Queued)]
    [InlineData(RequirementAssessmentStatuses.Done)]
    [InlineData(RequirementAssessmentStatuses.Error)]
    public void OnlyRunningAssessmentsExpire(string status)
    {
        var run = new RequirementAssessmentRun { Status = status, CreatedAt = Now.AddDays(-2) };

        Assert.False(run.HasExecutionExpired(Now));
    }
}
