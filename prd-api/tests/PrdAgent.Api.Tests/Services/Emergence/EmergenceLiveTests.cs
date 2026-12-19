using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services.Emergence;

public class EmergenceLiveTests
{
    private static EmergenceLiveRoom Room() => new()
    {
        OwnerId = "host-user", TreeId = "source-tree", NodeId = "source-node", Seed = "门店培训", SourceTitle = "报名页"
    };

    private static List<TeachingDirection> Directions() =>
        [new("提醒", "选择时间"), new("签到", "核对凭证"), new("取消", "重新选择场次")];

    [Fact]
    public void PrivateContributionsNeverReachTheStageOrTheWorkerIncludingTheHostsOwnIdea()
    {
        var room = Room();
        room.Post("host-user", "a", "private-first", "teach", false);
        room.Post("person-A", "b", "private-second", "build", false);
        Assert.Empty(room.View("host-user", true).Ideas);
        Assert.Null(room.Claim(DateTime.UtcNow));
        Assert.Equal(0, room.View("person-A", false).People);
        Assert.Equal("private-second", Assert.Single(room.View("person-A", false).Ideas).Text);
        Assert.NotNull(room.React("person-B", "c", room.Ideas[1].Id, "take", ""));
        room.Post("person-C", "d", "public-post", "teach", true);
        var job = room.Claim(DateTime.UtcNow);
        Assert.Equal("public-post", Assert.Single(job!.Ideas).Text);
        var payload = JsonSerializer.Serialize(new { job, stage = room.View("host-user", true), join = room.View("person-D", false) });
        foreach (var text in new[] { "private-", "person-", "source-node", "host-user" }) Assert.DoesNotContain(text, payload);
        Assert.Null(room.View("person-A", false).TreeId);
    }

    [Fact]
    public void SubmissionKeysAreScopedToTheUserAndDuplicateGesturesDoNotChangeTheResult()
    {
        var room = Room();
        room.Post("a", "same", "原文", "build", true);
        room.Post("a", "same", "重放", "teach", true);
        room.Post("b", "same", "第二条", "teach", true);
        var id = room.Ideas[0].Id;
        Assert.Equal(2, room.PublicCount);
        Assert.Equal("原文", room.Ideas[0].Text);
        Assert.NotNull(room.React("a", "self", id, "echo", ""));
        Assert.NotNull(room.React("a", "self", id, "take", ""));
        room.React("b", "1", id, "echo", "");
        room.React("b", "2", id, "echo", "");
        room.React("b", "3", id, "note", "加提醒");
        room.React("b", "3", id, "note", "作废");
        room.React("b", "4", id, "take", "我接手");
        room.React("b", "5", id, "take", "我再次接手");
        var view = room.View("b", false);
        Assert.Single(view.Ideas[0].Takes);
        Assert.Equal(1, view.Ideas[0].Echoes);
        Assert.Equal("加提醒", Assert.Single(view.Ideas[0].Notes));
        Assert.True(view.Ideas[0].Echoed);
        Assert.False(room.View("a", true).Ideas[0].Echoed);
    }

    [Fact]
    public void OldGroupingCannotConsumeANewerPublicIdeaAndEveryIdMustOccurExactlyOnce()
    {
        var room = Room();
        room.Post("a", "1", "第一条", "build", true);
        var first = room.Claim(DateTime.UtcNow)!;
        room.Post("b", "2", "新增", "teach", true);
        var id = first.Ideas.Single().Id;
        Assert.True(room.FinishGroups([new("旧组", [id])]));
        Assert.Empty(room.Groups);
        Assert.True(room.HasWork);
        var second = room.Claim(DateTime.UtcNow)!;
        Assert.NotEqual(first.RequestId, second.RequestId);
        Assert.Null(room.Claim(DateTime.UtcNow));
        Assert.False(room.FinishGroups([new("漏项", [id])]));
        Assert.False(room.FinishGroups([new("重复", [id, id])]));
        Assert.False(room.FinishGroups([new("未知", [id, "unknown"])]));
        room.Post("b", "3", "私人", "build", false);
        Assert.True(room.FinishGroups([new("本批", [id, second.Ideas[1].Id])]));
        Assert.False(room.HasWork);
        Assert.Equal(2, room.ClassifiedCount);
    }

    [Fact]
    public void AnyoneTakingAnIdeaGetsALinkOnlyToTheirOwnTreeWithThreeReopenableDirections()
    {
        var room = Room();
        room.Post("author", "1", "需要签到台", "build", true);
        var id = room.Ideas.Single().Id;
        room.React("c", "2", id, "note", "需要核对入场凭证");
        room.React("guest-user", "3", id, "take", "先做扫码");
        room.React("b", "4", id, "take", "先做手工签到");
        room.React("c", "5", id, "note", "接手之后的新补充");
        var job = room.Claim(DateTime.UtcNow)!;
        Assert.Equal("take", job.Step);
        Assert.Equal("需要核对入场凭证", Assert.Single(job.Notes));
        Assert.Equal("先做扫码", job.Words);
        Assert.False(room.PrepareTree([Directions().First()]));
        Assert.False(room.PrepareTree([Directions().First(), Directions().First(), Directions().Last()]));
        Assert.True(room.PrepareTree(Directions()));
        Assert.Null(room.View("guest-user", false).Ideas[0].Takes[0].TreeId);
        room = BsonSerializer.Deserialize<EmergenceLiveRoom>(room.ToBson());
        var (tree, nodes) = EmergenceLiveController.Branch(room, room.Ideas[0], room.CurrentTake()!);
        var retry = EmergenceLiveController.Branch(room, room.Ideas[0], room.CurrentTake()!);
        Assert.Equal(tree.Id, retry.Tree.Id);
        Assert.Equal(nodes.Select(n => n.Id), retry.Nodes.Select(n => n.Id));
        Assert.False(tree.IsPublic);
        Assert.Equal("guest-user", tree.OwnerId);
        Assert.Contains("先做扫码", tree.SeedContent);
        Assert.DoesNotContain("先做手工签到", tree.SeedContent);
        Assert.DoesNotContain("接手之后", tree.SeedContent);
        Assert.Equal(4, tree.NodeCount);
        var roots = EmergenceTreeRules.Roots(nodes);
        Assert.Equal(3, roots.Count);
        Assert.All(roots, n =>
        {
            Assert.Equal(tree.Id, n.TreeId);
            Assert.Equal(nodes[0].Id, n.ParentId);
            Assert.NotEmpty(n.Refs);
            Assert.Equal(1, EmergenceSources.Locate(EmergenceSources.Split(tree.SeedContent), n.Refs[0]));
        });
        room.TreeSaved();
        Assert.Equal(tree.Id, room.View("guest-user", false).Ideas[0].Takes[0].TreeId);
        Assert.Null(room.View("b", false).Ideas[0].Takes[0].TreeId);
        var stage = room.View("host-user", true);
        Assert.Equal(3, stage.Ideas[0].Takes[0].Directions.Count);
        Assert.DoesNotContain(tree.Id, JsonSerializer.Serialize(stage));
        Assert.DoesNotContain("guest-user", JsonSerializer.Serialize(stage));
        Assert.Equal("先做手工签到", room.Claim(DateTime.UtcNow)!.Words);
    }

    [Fact]
    public void ClosedRoomRetainsReceiptsAndDrainsPendingWorkButAllowsNoNewActions()
    {
        var room = Room();
        room.Post("person-a", "a", "原话", "teach", true);
        var id = room.Ideas[0].Id;
        room.React("person-b", "b", id, "take", "");
        room.Closed = true;
        room.Changed();
        Assert.Null(room.Post("person-a", "a", "原话", "teach", true));
        Assert.NotNull(room.Post("person-a", "new", "新投稿", "teach", true));
        Assert.NotNull(room.React("person-c", "new", id, "echo", ""));
        Assert.Equal("take", room.Claim(DateTime.UtcNow)?.Step);
        Assert.True(room.PrepareTree(Directions()));
        room.TreeSaved();
        Assert.Equal("classify", room.Claim(DateTime.UtcNow)?.Step);
        Assert.True(room.FinishGroups([new("教学", [id])]));
        Assert.False(room.HasWork);
        Assert.Equal("done", room.View("person-b", false).Ideas[0].Takes[0].State);
    }

    [Fact]
    public void ExpiredTaskCanBeRetriedAndFailedGroupsDoNotLoopForever()
    {
        var room = Room();
        room.Post("a", "1", "活动改期", "build", true);
        var id = room.Ideas.Single().Id;
        room.React("b", "2", id, "take", "");
        var previous = room.Claim(DateTime.UtcNow)!;
        room.Interrupt();
        Assert.Equal("failed", room.View("b", false).Ideas[0].Takes[0].State);
        room.React("b", "3", id, "take", "重试");
        var next = room.Claim(DateTime.UtcNow)!;
        Assert.NotEqual(previous.RequestId, next.RequestId);
        Assert.Equal("重试", next.Words);
        room.Interrupt();
        for (var i = 0; i < 2; i++)
        {
            Assert.Equal("classify", room.Claim(DateTime.UtcNow)?.Step);
            room.Interrupt();
        }
        Assert.False(room.HasWork);
        Assert.NotEmpty(room.Error);
        room.Post("a", "new", "改期要提前通知", "teach", true);
        Assert.True(room.HasWork);
        Assert.Equal(2, room.Claim(DateTime.UtcNow)!.Ideas.Count);
    }
}
