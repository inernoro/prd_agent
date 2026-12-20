using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Tests.Services;

public class EmergenceTeachingTests
{
    private const string Page = "<!doctype html><html><body>先选场次，再填写昵称。</body></html>";
    private const string UserKey = "92fa888ca628404d987eb38beb55fc85";

    private static EmergenceBuildDelivery Delivery() => new()
    {
        DesignId = "DSN-test", Version = 3, Frozen = 3,
        Prototype = "旧版原型", PreviewHtml = Page,
        Checks = [new("满员场次不可报名", "passed")],
        FrameId = "selected", Frames = [new("selected", "活动报名", "未交接的草稿")],
        ImplementationHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Page)))
    };

    private static EmergenceTeaching Branch() => new()
    {
        TeacherId = "teacher", OwnerId = "developer", Source = TeachingSource.Capture(Delivery(), "报名")!
    };

    [Fact]
    public void SourceIsTheVerifiedImplementationAndOnlyItsChecks()
    {
        var delivered = Delivery();
        var source = TeachingSource.Capture(delivered, "报名");
        Assert.NotNull(source);
        Assert.Equal(Page, source.Html);
        Assert.Equal(3, source.Version);
        Assert.Equal("活动报名", source.Title);
        Assert.Equal(delivered.ImplementationHash.ToLowerInvariant(), source.Hash);
        delivered.Checks.Clear();
        Assert.Equal("满员场次不可报名", Assert.Single(source.Checks));
        var payload = JsonSerializer.Serialize(source, new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
        Assert.DoesNotContain("未交接的草稿", payload);
        Assert.DoesNotContain("旧版原型", payload);
    }

    [Fact]
    public void UnconfirmedModifiedOrFailedDeliveryCannotBeHandedOver()
    {
        var d = Delivery();
        d.Version++;
        Assert.Null(TeachingSource.Capture(d, "报名"));
        d.Frozen = d.Version;
        d.Checks.Add(new("满员提示", "pending"));
        Assert.Null(TeachingSource.Capture(d, "报名"));
        d.Checks.Clear();
        Assert.Null(TeachingSource.Capture(d, "报名"));
        d.Checks.Add(new("满员提示", "passed"));
        d.PreviewHtml += " ";
        Assert.Null(TeachingSource.Capture(d, "报名"));
    }

    [Fact]
    public void OnlyTheRecipientCanTeachAndOnlyTheSenderCanRevoke()
    {
        var branch = Branch();
        foreach (var step in new[] { "plan", "host", "video", "tutorial", "share", "unshare", "cancel" })
        {
            Assert.True(branch.IsOperator("teacher", step));
            Assert.False(branch.IsOperator("developer", step));
            Assert.False(branch.IsOperator("other", step));
        }
        Assert.True(branch.IsOperator("developer", "revoke"));
        Assert.False(branch.IsOperator("teacher", "revoke"));
        Assert.Equal("owner", branch.RoleFor("developer"));
        Assert.Equal("teacher", branch.RoleFor("teacher"));
        Assert.Null(branch.RoleFor("other"));
    }

    [Fact]
    public void TheOwnerCanTeachTheirOwnBranchWithoutGrantingAnyoneElseAccess()
    {
        var branch = Branch();
        branch.TeacherId = branch.OwnerId;
        Assert.Equal("self", branch.RoleFor("developer"));
        Assert.Null(branch.RoleFor("teacher"));
        foreach (var step in new[] { "plan", "host", "video", "tutorial", "share", "unshare", "cancel" })
        {
            Assert.True(branch.IsOperator("developer", step));
            Assert.False(branch.IsOperator("teacher", step));
            Assert.False(branch.IsOperator("", step));
        }
        Assert.False(branch.IsOperator("developer", "revoke"));
        branch.RevokedAt = DateTime.UtcNow;
        Assert.Null(branch.RoleFor("developer"));
        Assert.False(branch.IsOperator("developer", "plan"));
    }

    [Fact]
    public void EachStepHasAPredecessorAndNewFilmNeedsANewTutorial()
    {
        var branch = Branch();
        string? Check(string step, string? password = "not-real") =>
            branch.Validate(step, "给第一次上手的同事", "实际练习", password, null);
        Assert.Null(Check("plan"));
        foreach (var action in new[] { "host", "video", "tutorial", "share", "unshare", "cancel", "unknown" })
            Assert.NotNull(Check(action));
        branch.Directions.Add(new("实际练习", "完成一次报名并核对凭证"));
        Assert.NotNull(branch.Validate("host", "", "已删除方向", null, null));
        Assert.Null(Check("host"));
        branch.Artifacts.Add(new() { Kind = "host", Html = Page });
        Assert.NotNull(Check("host"));
        Assert.NotNull(Check("plan"));
        Assert.Null(Check("video"));
        branch.Artifacts.Add(new() { Kind = "video", Version = 1 });
        Assert.Null(Check("tutorial"));
        Assert.NotNull(Check("share"));
        branch.Artifacts.Add(new() { Kind = "tutorial", Version = 1 });
        Assert.Null(Check("share"));
        Assert.NotNull(Check("share", "   abc   "));
        Assert.NotNull(Check("share", null));
        Assert.NotNull(Check("share", new string('x', 65)));
        branch.Artifacts.Add(new() { Kind = "video", Version = 2 });
        Assert.NotNull(Check("share"));
        branch.Artifacts.Add(new() { Kind = "tutorial", Version = 2 });
        Assert.Null(Check("share"));
        branch.Share = new() { Active = true };
        Assert.NotNull(Check("video"));
        Assert.NotNull(Check("tutorial"));
        Assert.NotNull(Check("share"));
        Assert.Null(Check("unshare"));
        Assert.Null(Check("revoke"));
    }

    [Fact]
    public void WorkerReceiptBelongsToOneActiveTaskEvenForIdenticalClientKeys()
    {
        var first = Branch();
        var second = Branch();
        first.Begin("plan", "第一次交接", "", UserKey);
        second.Begin("plan", "另一条分支", "", UserKey);
        var old = first.RequestId;
        Assert.Equal("queued", first.State);
        Assert.False(first.AcceptsWorker(old));
        first.State = second.State = "running";
        Assert.True(first.AcceptsWorker(old));
        Assert.False(second.AcceptsWorker(old));
        Assert.NotNull(first.Validate("plan", "再试一次", "", null, null));
        Assert.NotNull(first.Validate("cancel", "", "", null, second.RequestId));
        Assert.Null(first.Validate("cancel", "", "", null, old));
        first.Begin("cancel", "", "", Guid.NewGuid().ToString("N"));
        first.Finish();
        first.Begin("plan", "重新开始", "", Guid.NewGuid().ToString("N"));
        first.State = "running";
        Assert.False(first.AcceptsWorker(old));
        Assert.True(first.AcceptsWorker(first.RequestId));
        first.State = "saving";
        Assert.False(first.AcceptsWorker(first.RequestId));
        Assert.NotNull(first.Validate("revoke", "", "", null, null));
        first.Finish("已中断");
        Assert.False(first.AcceptsWorker(first.RequestId));
    }

    [Fact]
    public void RevocationStopsEveryFutureMutationAndLateWorker()
    {
        var branch = Branch();
        branch.Begin("plan", "提炼方向", "", UserKey);
        branch.State = "running";
        var id = branch.RequestId;
        branch.Share = new() { Active = true };
        branch.Revoke();
        Assert.False(branch.AcceptsWorker(id));
        Assert.False(branch.IsOperator("teacher", "plan"));
        Assert.False(branch.IsOperator("developer", "revoke"));
        Assert.False(branch.Share.Active);
        Assert.NotNull(branch.Validate("plan", "再试", "", null, null));
    }

    [Fact]
    public void ShareSecretIsNeverAVoiceTurnAndInternalKeysSurviveMongoOnly()
    {
        var branch = Branch();
        branch.Begin("host", "保存", "跟着操作", Guid.NewGuid().ToString("N"));
        branch.Finish();
        branch.Begin("share", "not-for-the-tree", "", UserKey);
        branch.Share = new() { Active = true, Id = "private-id", Url = "/s/12345" };
        var bytes = branch.ToBson();
        var stored = BsonSerializer.Deserialize<EmergenceTeaching>(bytes);
        Assert.Equal(UserKey, stored.Turns.Last().ClientRequestId);
        Assert.Equal("private-id", stored.Share?.Id);
        Assert.Equal("跟着操作", stored.Turns.Last().Choice);
        Assert.Empty(stored.Turns.Last().Words);
        var payload = JsonSerializer.Serialize(stored);
        Assert.DoesNotContain(UserKey, payload);
        Assert.DoesNotContain("private-id", payload);
        Assert.DoesNotContain("not-for-the-tree", payload);
        Assert.Contains("/s/12345", payload);
    }

    [Fact]
    public void RejectsPartialDuplicateOrOversizeAgentResults()
    {
        Assert.True(EmergenceTeaching.IsPlan([new("练习", "选择场次")]));
        Assert.False(EmergenceTeaching.IsPlan([]));
        Assert.False(EmergenceTeaching.IsPlan([new("练习", "第一个"), new("练习 ", "第二个")]));
        Assert.False(EmergenceTeaching.IsPlan([new("练习", "  ")]));
        Assert.False(EmergenceTeaching.IsPlan([new("练习", new string('x', 501))]));
        Assert.True(EmergenceTeaching.IsPage("操作教学", Page));
        Assert.False(EmergenceTeaching.IsPage("操作教学", Page[..^8]));
        Assert.False(EmergenceTeaching.IsPage(" ", Page));
        Assert.False(EmergenceTeaching.IsPage("操作教学", Page.Replace("再填写昵称", new string('中', 600_000))));
    }

    [Fact]
    public void WorkerFailureDescribesRecoveryWithoutEchoingDiagnostics()
    {
        const string diagnostic = "sensitive-path-or-token";
        foreach (var kind in new[] { "capture-", "media-", "other-" })
        {
            var text = EmergenceTeaching.DescribeWorkerFailure(kind + diagnostic);
            Assert.DoesNotContain(diagnostic, text);
            Assert.Contains("请", text);
        }
        Assert.Contains("练习页", EmergenceTeaching.DescribeWorkerFailure("capture-step-2"));
        Assert.Contains("重新交接", EmergenceTeaching.DescribeWorkerFailure("source-mismatch"));
    }

    [Fact]
    public void QueueProbeFlagsStaleOrDuplicateHoldersEvenWhenQueueLengthLooksNormal()
    {
        var now = DateTime.UtcNow;
        var task = new EmergenceTeaching { State = "running", UpdatedAt = now, RequestId = "one" };
        var waiting = new EmergenceTeaching { State = "queued", UpdatedAt = now.AddMinutes(-6), RequestId = "two" };
        Assert.True(EmergenceTeaching.QueueHealthy([task, waiting], now));
        Assert.False(EmergenceTeaching.QueueHealthy([task, task], now));
        Assert.False(EmergenceTeaching.QueueHealthy([new()], now));
        Assert.False(EmergenceTeaching.QueueHealthy([task], now.AddMinutes(6)));
        Assert.False(EmergenceTeaching.QueueHealthy([waiting], now.AddMinutes(15)));
        task.Revoke();
        Assert.False(EmergenceTeaching.QueueHealthy([task], now));
    }
}
