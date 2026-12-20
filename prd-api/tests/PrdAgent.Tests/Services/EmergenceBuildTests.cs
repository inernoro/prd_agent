using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Tests.Services;

public class EmergenceBuildTests
{
    private const string Selected = "time-first";
    private const string Other = "form-first";
    private const string Prototype = "<html><body><p>选好场次，再填写报名信息</p></body></html>";
    private const string Implementation = "<html><body><button>选择有余位的场次</button></body></html>";

    private static string Hash(string html) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(html))).ToLowerInvariant();

    private static EmergenceBuildDelivery Board() => new()
    {
        BoardId = "BRD-17", Revision = 3,
        Frames = [new(Other, "先填表", "<html><body><p>先填写姓名，再查看场次</p></body></html>"),
                  new(Selected, "先选场次", Prototype)]
    };

    private static EmergenceBuildDelivery Design(int version = 1, string status = "passed") => new()
    {
        BoardId = "BRD-17", Revision = 3, FrameId = Selected,
        DesignId = "DSN-22", Version = version, Prototype = Prototype,
        Checks = [new("满员场次不可选", "passed"), new("切换场次保留已填信息", status)]
    };

    private static EmergenceBuildDelivery Preview(int version = 1, string html = Implementation) => new()
    {
        BoardId = "BRD-17", Revision = 3, FrameId = Selected,
        DesignId = "DSN-22", Version = version, Frozen = version,
        PreviewUrl = "http://127.0.0.1:8020/registration", PreviewHtml = html, ImplementationHash = Hash(html)
    };

    private static void Begin(EmergenceBuild job, string step)
    {
        var frame = step == "board" ? "" : Selected;
        Assert.True(job.Delivery.Allows(step, frame, share: step == "design", confirm: step == "confirm"));
        job.RequestId = Guid.NewGuid().ToString("N");
        job.Turns.Add(new() { Id = job.RequestId, Step = step, FrameId = frame });
    }

    [Fact]
    public void RedrawRequiresUnpublishedBoardAndNewPersonalCopy()
    {
        Assert.False(new EmergenceBuildDelivery().Allows("redraw", "", false, false));
        var job = WithBoard();
        Assert.True(job.Delivery.Allows("redraw", "", false, false));
        job.RequestId = Guid.NewGuid().ToString("N");
        job.Turns.Add(new() { Id = job.RequestId, Step = "redraw" });
        RejectWithoutChanges(job, Board());
        var next = Board();
        next.BoardId = "BRD-19";
        Assert.True(job.Accept(next));
        Assert.Equal("BRD-19", job.Delivery.BoardId);
        Assert.False(Design().Allows("redraw", "", false, false));
    }

    [Fact]
    public void ResumeRequiresCurrentFailedDesignAndExactSelection()
    {
        var job = WithBoard();
        Begin(job, "design");
        job.Turns[^1].Failure = "写入失败";
        Assert.False(job.CanResumeDesign(job.RequestId));
        job.State = "failed";
        Assert.True(job.CanResumeDesign(job.RequestId));
        Assert.False(job.CanResumeDesign("older"));
        job.Turns[^1].Step = "confirm";
        Assert.False(job.CanResumeDesign(job.RequestId));
        job.Turns[^1].Step = "design";
        job.Turns[^1].FrameId = "unknown";
        Assert.False(job.CanResumeDesign(job.RequestId));
        job.Turns[^1].FrameId = Selected;
        job.Delivery = Design();
        Assert.False(job.CanResumeDesign(job.RequestId));
    }

    private static EmergenceBuild WithBoard()
    {
        var job = new EmergenceBuild();
        Begin(job, "board");
        Assert.True(job.Accept(Board()));
        return job;
    }

    private static void RejectWithoutChanges(EmergenceBuild job, EmergenceBuildDelivery receipt)
    {
        var before = JsonSerializer.Serialize(job.Delivery);
        Assert.False(job.Accept(receipt));
        Assert.Equal(before, JsonSerializer.Serialize(job.Delivery));
    }

    [Fact]
    public void SelectedFrameSurvivesRevisionAndOnlyFrozenVersionCanBecomeAPreview()
    {
        var job = WithBoard();
        var delivery = job.Delivery;
        Assert.False(delivery.Allows("board", "", false, false));
        Assert.False(delivery.Allows("design", Selected, false, false));
        Assert.False(delivery.Allows("design", "missing", true, false));
        Begin(job, "design");
        Assert.True(job.Accept(Design(status: "failed")));
        Assert.False(delivery.Allows("design", Other, true, false));
        Assert.False(delivery.Allows("revise", Other, false, false));
        Assert.False(delivery.Allows("confirm", Selected, false, true));
        Begin(job, "revise");
        RejectWithoutChanges(job, Design(1));
        Assert.True(job.Accept(Design(2)));
        Assert.False(delivery.Allows("confirm", Selected, false, false));
        Assert.False(delivery.Allows("build", Selected, false, false));
        Begin(job, "confirm");
        // 即便提前返回预览字段，定稿也只能记录冻结版本。
        Assert.True(job.Accept(Preview(2)));
        Assert.Equal(2, delivery.Frozen);
        Assert.Empty(delivery.PreviewUrl);
        Assert.False(delivery.Allows("revise", Selected, false, false));
        Assert.False(delivery.Allows("confirm", Selected, false, true));
        Begin(job, "build");
        var result = Preview(2);
        Assert.True(job.Accept(result));
        Assert.Equal(result.PreviewUrl, delivery.PreviewUrl);
        Assert.Equal(Implementation, delivery.PreviewHtml);
        Assert.Equal(Hash(Implementation), delivery.ImplementationHash);
        Assert.Equal(Prototype, delivery.Prototype);
        Assert.Equal(Selected, delivery.FrameId);
        Assert.Equal(Board().Frames, delivery.Frames);
        Assert.Equal(Design(2).Checks, delivery.Checks);
        Assert.False(delivery.Allows("build", Selected, false, false));
    }

    [Fact]
    public void DesignRequiresCurrentTaskBoardRevisionAndSelectedFrame()
    {
        var job = WithBoard();
        Begin(job, "design");
        RejectWithoutChanges(job, new() { BoardId = "BRD-17", Revision = 3 });
        var wrong = Design();
        wrong.FrameId = Other;
        RejectWithoutChanges(job, wrong);
        var otherBoard = Design();
        otherBoard.BoardId = "BRD-99";
        RejectWithoutChanges(job, otherBoard);
        var stale = Design();
        stale.Revision--;
        RejectWithoutChanges(job, stale);
        job.RequestId = job.Turns[0].Id;
        RejectWithoutChanges(job, Design());
    }

    [Theory]
    [InlineData("pending")]
    [InlineData("failed")]
    public void ConfirmationRequiresEveryStoredCheckToPass(string status)
    {
        var job = WithBoard();
        Begin(job, "design");
        Assert.True(job.Accept(Design(status: status)));
        Assert.False(job.Delivery.Allows("confirm", Selected, false, true));
        job.Turns[^1].Step = "confirm";
        var receipt = Preview();
        receipt.Checks = Design().Checks;
        RejectWithoutChanges(job, receipt);
    }

    [Theory]
    [InlineData("confirm")]
    [InlineData("build")]
    public void ConfirmationAndBuildBindBothRequestAndReceiptToCurrentFrameAndVersion(string step)
    {
        var job = WithBoard();
        Begin(job, "design");
        Assert.True(job.Accept(Design(2)));
        if (step == "build")
        {
            Begin(job, "confirm");
            Assert.True(job.Accept(Preview(2)));
        }
        Assert.False(job.Delivery.Allows(step, Other, false, true));
        Begin(job, step);
        RejectWithoutChanges(job, Preview(1));
        var wrong = Preview(2);
        wrong.FrameId = Other;
        RejectWithoutChanges(job, wrong);
        var stale = Preview(2);
        stale.Frozen = 1;
        RejectWithoutChanges(job, stale);
        job.Turns[^1].FrameId = Other;
        RejectWithoutChanges(job, Preview(2));
    }

    [Fact]
    public void BuildRequiresSeparateImplementationMatchingItsHashAndAValidUrl()
    {
        var job = WithBoard();
        Begin(job, "design");
        Assert.True(job.Accept(Design()));
        Begin(job, "confirm");
        job.Turns[^1].Step = "build";
        RejectWithoutChanges(job, Preview());
        job.Turns[^1].Step = "confirm";
        Assert.True(job.Accept(Preview()));
        Begin(job, "build");
        RejectWithoutChanges(job, Preview(html: Prototype));
        var mismatched = Preview();
        mismatched.ImplementationHash = Hash(Prototype);
        RejectWithoutChanges(job, mismatched);
        var unsafeUrl = Preview();
        unsafeUrl.PreviewUrl = "http://preview.example/registration";
        RejectWithoutChanges(job, unsafeUrl);
        var valid = Preview();
        valid.PreviewUrl = "https://preview.example/registration";
        Assert.True(job.Accept(valid));
    }
}
