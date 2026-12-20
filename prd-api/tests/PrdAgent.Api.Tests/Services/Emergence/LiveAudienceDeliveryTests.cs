using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services.Emergence;

public sealed class LiveAudienceDeliveryTests
{
    private static AudienceAction Arrive(string guest) => new(guest, AudienceAction.Arrival, AudienceAction.Arrival);
    private static AudienceAction Say(string guest, string key, bool publish = true) =>
        new(guest, key, "post", $"第{key}次", "build", publish);

    [Fact]
    public void SharedExitDoesNotUseOneGlobalVisitorBucket()
    {
        var buckets = Enumerable.Range(0, 500)
            .Select(i => LiveAudienceStore.RateBucket("ip:shared", "room", $"visitor-{i:X8}")).ToHashSet();
        Assert.Equal(128, buckets.Count);
        Assert.DoesNotContain(LiveAudienceStore.RateBucket("ip:shared", "another", "visitor-00000001"), buckets);
    }

    [Fact]
    public void BurstOfFiveHundredKeepsOneFlightAndReceiptsThroughRepeatedRequests()
    {
        var room = new EmergenceLiveRoom { Audience = true };
        var people = Enumerable.Range(0, 500).Select(i => $"person{i}").ToArray();
        foreach (var guest in people) Assert.Null(Arrive(guest).Apply(room, null));
        var jump = room.FlightAt;
        foreach (var guest in people)
        {
            Assert.Null(Arrive(guest).Apply(room, null));
            for (int r = 1; r <= 3; r++)
            {
                var cmd = Say(guest, $"{r}", r != 2);
                Assert.Null(cmd.Apply(room, "granted"));
                var version = room.Version;
                Assert.Null(cmd.Apply(room, "granted"));
                Assert.Equal(version, room.Version);
            }
            Assert.NotNull(Say(guest, "4").Apply(room, "granted"));
        }
        Assert.Equal(500, room.Arrivals);
        Assert.Equal(1500, room.Ideas.Count);
        Assert.Equal(jump, room.Arrive(jump + 30000));
        var stage = room.View("", true);
        Assert.Equal(1000, stage.PublicCount);
        Assert.All(stage.Ideas, x => Assert.True(x.IsPublic && !x.Mine));
        var mixed = Say(people[0], "3").Receipt(room);
        Assert.Equal(3, mixed.Ideas.Count(i => i.Mine));
        Assert.Single(mixed.Ideas, i => !i.IsPublic);
        Assert.Equal(25, mixed.PageNumbers.Count);
        var found = Assert.IsType<LiveView>(LiveAudienceStore.Project(room, people[^1], false, null, room.Revision,
            null, null, null, 1));
        Assert.Contains(found.Ideas, i => i.Number == 1 && !i.Mine);
        Assert.IsNotType<LiveView>(LiveAudienceStore.Project(room, people[0], false, null, room.Revision,
            null, null, null, null));
    }

    [Fact]
    public void CapacityIsIndependentAndOnlyValidPaidActionsCanStartWork()
    {
        var room = new EmergenceLiveRoom { Audience = true };
        var owner = Say("visitor", "1");
        Assert.NotNull(owner.Apply(room, null));
        Assert.Equal(0, room.Arrivals);
        Assert.Null(owner.Apply(room, "permission"));
        var idea = Assert.Single(room.Ideas);
        var take = new AudienceAction("other", "t", "take", IdeaId: idea.Id, Member: "person");
        Assert.NotNull((take with { Guest = owner.Guest }).Apply(room, "permit"));
        Assert.NotNull((take with { Member = null }).Apply(room, "permit"));
        Assert.NotNull(take.Apply(room, null));
        Assert.Null(take.Apply(room, "permit"));
        Assert.Equal("permit", Assert.Single(idea.Takes).TaskPermitId);
        var echo = new AudienceAction("other", "x", "echo", IdeaId: idea.Id);
        Assert.Null(echo.Apply(room, null));
        Assert.Null(echo.Apply(room, null));
        Assert.Single(idea.Echoes);
        for (var n = 1; n <= 3; n++) Assert.Null(Say("other", n.ToString()).Apply(room, "permit"));
        var note = new AudienceAction("other", "n", "note", "补充", IdeaId: idea.Id);
        Assert.Null(note.Apply(room, null));
        Assert.Single(idea.Notes);
        Assert.Equal(2, room.Arrivals);
        Assert.NotNull(Say("other", "4").Apply(room, "permit"));
        room.Arrivals = AudienceAction.Seats;
        Assert.NotNull(Arrive("overflow").Apply(room, null));
        Assert.Null(Arrive("other").Apply(room, null));
        Assert.NotNull(Say("overflow", "1").Apply(room, "permit"));
        Assert.NotNull(Arrive("other").Apply(new EmergenceLiveRoom(), null));
    }
}
