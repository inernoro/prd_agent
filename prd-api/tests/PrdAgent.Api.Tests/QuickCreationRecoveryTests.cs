using PrdAgent.Core.Models;
using Xunit;
using Quick = PrdAgent.Api.Controllers.Api.DesignArtifactsController;

namespace PrdAgent.Api.Tests;

public sealed class QuickCreationRecoveryTests
{
    [Fact]
    public void PauseRequiresBothOwnerRequestAndWorkerAcknowledgement()
    {
        var run = new DesignArtifactRun { UserId = "mine", Status = RunStatuses.Running,
            CancelRequestedAt = DateTime.UtcNow, CancelRequestedByUserId = "mine" };
        Assert.Equal("running", Quick.QuickStatus(run));
        Assert.False(Quick.CanRecoverQuickRun(run));
        run.Status = RunStatuses.Cancelled;
        Assert.Equal("paused", Quick.QuickStatus(run));
        Assert.True(Quick.CanRecoverQuickRun(run));
        run.CancelRequestedByUserId = "somebody-else";
        Assert.Equal("failed", Quick.QuickStatus(run));
        Assert.False(Quick.CanRecoverQuickRun(run));
        run.CancelRequestedByUserId = "mine";
        run.CancelRequestedAt = null;
        Assert.False(Quick.UserPaused(run));
        run.Status = RunStatuses.Error;
        Assert.True(Quick.CanRecoverQuickRun(run));
        run.Status = RunStatuses.Committing;
        Assert.False(Quick.CanRecoverQuickRun(run));
    }

    [Fact]
    public void QueueEstimatesCountDownUntilTheEvidenceRunsOut()
    {
        Assert.Equal(110, Quick.QueueDelay(1, 0, 120, [10]));
        Assert.Equal(75, Quick.QueueDelay(1, 0, 120, [45]));
        Assert.Equal(195, Quick.QueueDelay(1, 1, 120, [45]));
        Assert.Null(Quick.QueueDelay(1, 0, 120, [130]));
        Assert.Null(Quick.QueueDelay(1, 0, null, [12]));
        Assert.Equal(0, Quick.QueueDelay(1, 0, null, []));
        Assert.Equal(0, Quick.QueueDelay(2, 0, 120, [10]));
        Assert.Equal(15, Quick.QueueDelay(2, 0, 120, [10, 105]));
        Assert.Equal(110, Quick.QueueDelay(2, 1, 120, [10, 105]));
        Assert.Equal(120, Quick.QueueDelay(2, 2, 120, [10]));
        Assert.Equal(86400, Quick.QueueDelay(2, long.MaxValue, 900, [12]));
    }

    [Fact]
    public void MissingArtifactAndInvalidArtifactHaveDifferentRecoveryMessages()
    {
        Assert.Equal("生成服务没有交回影片文件。原稿已保存，可重新排队。", Quick.OutputProblem("design_output_missing", true, false));
        Assert.Equal("影片未通过打包校验。已保留进度，可接着制作。", Quick.OutputProblem("design_output_invalid", true, true));
        Assert.Contains("网页", Quick.OutputProblem("design_output_invalid", false, false));
        Assert.Null(Quick.OutputProblem("unknown", true, false));
    }
}
