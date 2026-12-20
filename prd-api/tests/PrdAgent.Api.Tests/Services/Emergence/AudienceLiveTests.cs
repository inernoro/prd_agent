using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services.Emergence;

public sealed class AudienceLiveTests
{
    private static EmergenceLiveRoom Room(int count)
    {
        var room = new EmergenceLiveRoom { Audience = true, PreviewSlot = "rehearsal/1" };
        for (var n = 1; n <= count; n++)
        {
            room.Post($"guest-{n}", "1", $"发言{n}", "build", true);
            room.Ideas[^1].TaskPermitId = $"permit-{n}";
        }
        return room;
    }

    [Fact]
    public void AudienceHasOneFlightAndReturnsPublicCountsWithoutExposingPrivateReceipts()
    {
        var room = Room(52);
        var first = room.Arrive(10_000);
        Assert.Equal(11_450, first);
        Assert.Equal(first, room.Arrive(30_000));
        room.Arrivals = 60;
        room.Post("guest-1", "2", "私有草稿", "teach", false);
        room.Post("guest-2", "2", "另一位的草稿", "teach", false);
        room.Post("guest-3", "2", "最后一条", "build", true);
        room.React("member", "take", room.Ideas[1].Id, "take", "接手要求");
        room.Ideas[1].Takes[0].State = "done";
        room.Ideas[1].Takes[0].TreeId = "personal-tree";
        room.Ideas[1].Takes[0].Directions = [new("方向", "私有详情")];
        room = BsonSerializer.Deserialize<EmergenceLiveRoom>(room.ToBson());

        var stage = room.View("member", true, "guest-1");
        Assert.True(stage.Audience);
        Assert.Equal(60, stage.Arrivals);
        Assert.Equal(53, stage.PublicCount);
        Assert.Equal(53, stage.Ideas.Count);
        Assert.Equal(1, stage.CompletedTakes);
        Assert.Equal(53, stage.Ideas[^1].Number);
        var data = JsonSerializer.Serialize(stage);
        foreach (var value in new[] { "草稿", "personal-tree", "私有详情", "接手要求", "guest-", "permit-" })
            Assert.DoesNotContain(value, data);
        Assert.Empty(stage.Ideas[1].Takes[0].Directions);
        var phone = room.View("member", false, "guest-1", ideaId: room.Ideas[53].Id);
        Assert.Equal(28, phone.Ideas.Count);
        Assert.True(phone.Ideas[0].Mine);
        Assert.Equal("personal-tree", phone.Ideas[1].Takes[0].TreeId);
        Assert.Equal(29, phone.Ideas[2].Number);
        Assert.Null(Assert.Single(phone.Ideas, i => !i.IsPublic).Number);
        Assert.Equal("私有草稿", Assert.Single(phone.Ideas, i => !i.IsPublic).Text);
    }

    [Fact]
    public void AudiencePhonePagesByPublicOrderAndCanResumeAnIdeaFromAnOlderPage()
    {
        var room = Room(125);
        var topic = room.Ideas.Where((_, i) => i % 2 == 0).Select(i => i.Id).Reverse().ToList();
        room.Groups = [new("活动", topic)];
        room.ClassifiedCount = topic.Count;
        var phone = room.View("viewer", false, page: 1, topic: "活动");
        Assert.Equal(63, phone.ClassifiedCount);
        Assert.Equal(63, phone.Groups[0].IdeaIds.Count);
        Assert.Equal(25, phone.Ideas.Count);
        Assert.Equal(27, phone.Ideas[0].Number);
        Assert.Equal(75, phone.Ideas[^1].Number);
        var resume = room.View("viewer", false, page: 1, topic: "活动", ideaId: room.Ideas[0].Id);
        Assert.Equal(26, resume.Ideas.Count);
        Assert.Equal(Enumerable.Range(0, 25).Select(i => 75 - 2 * i), resume.PageNumbers);
        Assert.Equal(1, resume.Ideas[0].Number);
        Assert.Empty(room.View("viewer", false, page: int.MaxValue).Ideas);
        Assert.Empty(room.View("viewer", false, topic: "不存在").Ideas);
        Assert.Equal(125, room.View("viewer", true, page: 0, topic: "活动").Ideas.Count);
    }
}
