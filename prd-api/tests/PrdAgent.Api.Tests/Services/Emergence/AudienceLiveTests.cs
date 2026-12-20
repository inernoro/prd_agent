using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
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

    private static string Answer(LiveWork job, string topic) => JsonSerializer.Serialize(new
    {
        groups = new[] { new { title = topic, indices = Enumerable.Range(1, job.Ideas.Count) } }
    });

    [Fact]
    public void MongoPollKeepsTheOldRoomLimitOffTheAudienceBranchAndRenewsOnlyItsOwnBatch()
    {
        var now = DateTime.UtcNow;
        var args = new RenderArgs<EmergenceLiveRoom>(
            BsonSerializer.LookupSerializer<EmergenceLiveRoom>(), BsonSerializer.SerializerRegistry);
        var query = EmergenceLiveWorker.Ready("rehearsal", now).Render(args);
        Assert.Equal("rehearsal", query["ProjectId"].AsString);
        Assert.False(query["Closed"].AsBoolean);
        Assert.True(query["HasWork"].AsBoolean);
        Assert.True(query.Contains("ExpiresAt"));
        Assert.False(query.Contains("PublicCount"));
        var cases = query["$or"].AsBsonArray.Select(v => v.AsBsonDocument).ToArray();
        Assert.Equal(2, cases.Length);
        var audience = Assert.Single(cases, branch => branch["Audience"] == true);
        var legacy = Assert.Single(cases, branch => branch["Audience"] != true);
        Assert.Equal(60, legacy["PublicCount"]["$lte"].AsInt32);
        Assert.False(audience.Contains("PublicCount"));
        var triggers = audience["$or"].AsBsonArray;
        Assert.Contains(triggers, t => t.AsBsonDocument.Contains("GroupReadyAt"));
        Assert.Contains(triggers, t => t.AsBsonDocument.Contains("GroupRuns"));
        Assert.Contains(triggers, t => t.AsBsonDocument.Contains("TakeFirst"));

        var room = Room(1);
        Assert.True(room.GroupReadyAt > now);
        var job = room.Claim(now)!;
        var (filter, update) = EmergenceLiveWorker.GroupProgress("rehearsal", job, "整理中", now);
        var owned = filter.Render(args);
        Assert.Equal("rehearsal", owned["ProjectId"].AsString);
        Assert.Equal(room.Id, owned["_id"].AsString);
        var batch = owned["GroupRuns"]["$elemMatch"].AsBsonDocument;
        Assert.Equal(job.RequestId, batch["RequestId"].AsString);
        Assert.Equal(new BsonDateTime(now - EmergenceLiveRoom.Lease), batch["Heartbeat"]["$gte"]);
        var fields = update.Render(args).AsBsonDocument;
        Assert.Equal("整理中", fields["$set"]["GroupRuns.$.Phase"].AsString);
        Assert.Equal(new BsonDateTime(now), fields["$set"]["GroupRuns.$.Heartbeat"]);
        Assert.Equal(1, fields["$inc"]["Version"].AsInt64);
        Assert.Equal(1, fields["$inc"]["Revision"].AsInt64);
    }

    [Theory]
    [InlineData(300)]
    [InlineData(500)]
    [InlineData(1500)]
    public void IncrementalBatchesAreDisjointAndPreserveLiveSubmissionsEvenWhenCompletingInReverse(int count)
    {
        var room = Room(count);
        Assert.Equal(DateTime.UnixEpoch, room.GroupReadyAt);
        var first = room.Claim(DateTime.UtcNow)!;
        Assert.Null(room.Claim(DateTime.UtcNow));
        room.Post("private", "x", "仅我自己能看", "teach", false);
        room.Post("late", "y", "后来的一条公开投稿", "teach", true);
        room.Ideas[^1].TaskPermitId = "permit-late";
        Assert.Equal(25, first.Ideas.Count);
        Assert.Equal(("guest-25", "permit-25"), EmergenceLiveWorker.Source(room, first));
        var prompt = EmergenceLiveWorker.BuildRequest(room, first).RequestBody!["messages"]![1]!["content"]!.GetValue<string>();
        Assert.DoesNotContain("后来的一条公开投稿", prompt);
        Assert.DoesNotContain("仅我自己能看", prompt);
        EmergenceLiveWorker.Apply(room, first, Answer(first, "新人带教"));
        Assert.Equal(25, room.ClassifiedCount);
        Assert.Equal("新人带教", Assert.Single(room.Groups).Title);
        Assert.Throws<InvalidDataException>(() => EmergenceLiveWorker.Apply(room, first, Answer(first, "禁止重放")));

        var permits = new HashSet<string?> { "permit-25" };
        var previousTitles = Array.Empty<string>();
        var before = room.Groups[0].IdeaIds.ToArray();
        while (room.HasWork)
        {
            var jobs = new List<LiveWork>();
            while (room.Claim(DateTime.UtcNow) is { } next)
            {
                Assert.Equal("classify", next.Step);
                Assert.InRange(next.Ideas.Count, 1, 25);
                var source = EmergenceLiveWorker.Source(room, next);
                Assert.NotNull(source.Permit);
                Assert.True(permits.Add(source.Permit));
                var content = EmergenceLiveWorker.BuildRequest(room, next).RequestBody!["messages"]![1]!["content"]!.GetValue<string>();
                Assert.Contains("新人带教", content);
                Assert.DoesNotContain("仅我自己能看", content);
                Assert.DoesNotContain("permit-", content);
                jobs.Add(next);
            }
            Assert.InRange(jobs.Count, 1, 5);
            if (permits.Count == 6) Assert.Equal(5, jobs.Count);
            var ids = jobs.SelectMany(t => t.Ideas.Select(i => i.Id)).ToArray();
            Assert.Equal(ids.Length, ids.Distinct().Count());
            Assert.Null(room.GroupReadyAt);
            room = BsonSerializer.Deserialize<EmergenceLiveRoom>(room.ToBson());
            foreach (var job in jobs.AsEnumerable().Reverse())
            {
                var prior = room.ClassifiedCount;
                var title = prior > 200 ? "新人带教" : $"主题{prior}";
                EmergenceLiveWorker.Apply(room, job, Answer(job, title));
                Assert.Equal(prior + job.Ideas.Count, room.ClassifiedCount);
                Assert.Equal(previousTitles, room.Groups.Take(previousTitles.Length).Select(g => g.Title));
                previousTitles = room.Groups.Select(g => g.Title).ToArray();
                Assert.InRange(room.Groups.Count, 1, 6);
            }
        }
        Assert.Equal("更多灵感", room.Groups[^1].Title);
        Assert.Equal(before, room.Groups[0].IdeaIds.Take(25));
        Assert.Equal(count + 1, room.ClassifiedCount);
        Assert.Equal(count / 25 + 1, permits.Count);
        Assert.Equal(room.Ideas.Where(i => i.IsPublic).Select(i => i.Id).Order(),
            room.Groups.SelectMany(g => g.IdeaIds).Order());
        Assert.Contains("permit-late", permits);
        Assert.Empty(room.GroupRuns);
        Assert.Null(room.GroupReadyAt);
    }

    [Fact]
    public void TruncatedAnswersRetryOnlyTheOriginalPublicIdsInSmallerDisjointGroups()
    {
        var room = Room(50);
        var first = room.Claim(DateTime.UtcNow)!;
        room.Interrupt(first.RequestId, incomplete: true);
        Assert.Equal(first.Ideas.Select(x => x.Id), room.GroupRetries.SelectMany(ids => ids));
        Assert.All(room.GroupRetries, ids => Assert.InRange(ids.Count, 1, 9));
        var seen = new HashSet<string>();
        while (room.Claim(DateTime.UtcNow) is { } job)
        {
            Assert.InRange(job.Ideas.Count, 1, 10);
            Assert.All(job.Ideas, i => Assert.True(seen.Add(i.Id)));
            var actor = room.Ideas.Single(i => i.Id == job.Ideas[^1].Id);
            Assert.Equal((actor.Actor, actor.TaskPermitId), EmergenceLiveWorker.Source(room, job));
            EmergenceLiveWorker.Apply(room, job, Answer(job, "回访"));
        }
        Assert.Equal(50, room.ClassifiedCount);
        Assert.Empty(room.GroupRetries);
        Assert.False(room.HasWork);
    }

    [Fact]
    public void LongQuotaWindowHoldsAllGroupsEvenAsNewIdeasArriveOrShorterRejectionsFinish()
    {
        var room = Room(100);
        var first = room.Claim(DateTime.UtcNow)!;
        EmergenceLiveWorker.Apply(room, first, Answer(first, "日报"));
        var held = room.Claim(DateTime.UtcNow)!;
        var late = room.Claim(DateTime.UtcNow)!;
        var start = DateTime.UtcNow;
        room.Interrupt(held.RequestId, retryAfterSeconds: 318);
        var resume = room.GroupRetryAfter!.Value;
        Assert.True(resume >= start.AddSeconds(318));
        room.Interrupt(late.RequestId, retryAfterSeconds: 10);
        room.Post("guest-101", "new", "稍后发的想法", "teach", true);
        room = BsonSerializer.Deserialize<EmergenceLiveRoom>(room.ToBson());
        Assert.Equal(resume, room.GroupReadyAt);
        Assert.Equal(101, room.View("", true).Ideas.Count);
        Assert.Null(room.Claim(resume.AddMilliseconds(-1)));
        Assert.Equal(held.Ideas, room.Claim(resume)!.Ideas);
        Assert.Null(room.Claim(resume));
        Assert.Empty(room.DeferredIds);
    }

    [Fact]
    public void BusyGatewayDrainsActiveBatchesAndResumesWithoutConsumingUnstartedIdeas()
    {
        var room = Room(500);
        var first = room.Claim(DateTime.UtcNow)!;
        EmergenceLiveWorker.Apply(room, first, Answer(first, "日报"));
        var busy = room.Claim(DateTime.UtcNow)!;
        var active = room.Claim(DateTime.UtcNow)!;
        room.Interrupt(busy.RequestId, gatewayBusy: true);
        var ready = room.GroupRetryAfter!.Value;
        Assert.Null(room.GroupReadyAt);
        Assert.Null(room.Claim(ready.AddSeconds(5)));
        EmergenceLiveWorker.Apply(room, active, Answer(active, "日报"));
        Assert.Equal(ready, room.GroupReadyAt);
        Assert.Null(room.Claim(ready.AddMilliseconds(-1)));
        var retry = room.Claim(ready)!;
        Assert.Equal(busy.Ideas.Take(9), retry.Ideas);
        Assert.Equal(("guest-34", "permit-34"), EmergenceLiveWorker.Source(room, retry));
        Assert.Equal(busy.Ideas.Skip(9).Select(i => i.Id), room.GroupRetries.SelectMany(ids => ids));
        Assert.True(room.UseShortGroups);
        Assert.Null(room.Claim(ready));
        EmergenceLiveWorker.Apply(room, retry, Answer(retry, "日报"));
        while (room.Claim(ready) is { } next)
        {
            Assert.Null(room.Claim(ready));
            Assert.InRange(next.Ideas.Count, 1, 10);
            EmergenceLiveWorker.Apply(room, next, Answer(next, "日报"));
        }
        Assert.Equal(500, room.ClassifiedCount);
        Assert.Equal(500, room.Groups.SelectMany(group => group.IdeaIds).Distinct().Count());
        Assert.Empty(room.DeferredIds);
        Assert.False(room.HasWork);
    }

    [Fact]
    public void BadGroupCannotConsumeOtherBatchesOrReborrowTheirPermits()
    {
        var room = Room(75);
        var first = room.Claim(DateTime.UtcNow)!;
        EmergenceLiveWorker.Apply(room, first, Answer(first, "日报"));
        var bad = room.Claim(DateTime.UtcNow)!;
        var other = room.Claim(DateTime.UtcNow)!;
        Assert.Throws<InvalidDataException>(() => EmergenceLiveWorker.Apply(room, bad,
            """{"groups":[{"title":"错分","indices":[1,1]}]}"""));
        Assert.False(room.FinishGroups([new("越界", other.Ideas.Select(i => i.Id).ToList())], bad.RequestId));
        room.Interrupt(bad.RequestId);
        Assert.True(EmergenceLiveWorker.Owns(room, other, DateTime.UtcNow));
        Assert.False(EmergenceLiveWorker.Owns(room, bad, DateTime.UtcNow));
        room.Post("late", "2", "后来的一条", "teach", true);
        room = BsonSerializer.Deserialize<EmergenceLiveRoom>(room.ToBson());
        var retry = room.Claim(DateTime.UtcNow)!;
        Assert.NotEqual(bad.RequestId, retry.RequestId);
        Assert.Equal(bad.Ideas, retry.Ideas);
        Assert.Equal(("guest-50", "permit-50"), EmergenceLiveWorker.Source(room, retry));
        room.Interrupt(bad.RequestId);
        Assert.True(EmergenceLiveWorker.Owns(room, retry, DateTime.UtcNow));
        room.Interrupt(retry.RequestId);
        var last = room.Claim(DateTime.UtcNow)!;
        Assert.Equal("后来的一条", Assert.Single(last.Ideas).Text);
        EmergenceLiveWorker.Apply(room, last, Answer(last, "更新"));
        EmergenceLiveWorker.Apply(room, other, Answer(other, "日报"));
        Assert.Equal(51, room.ClassifiedCount);
        Assert.Equal(25, room.DeferredIds.Count);
        Assert.Equal(76, room.View("", true).Ideas.Count);
        Assert.NotEmpty(room.Error);
        Assert.False(room.HasWork);
        Assert.Null(room.Claim(DateTime.UtcNow));
    }

    [Fact]
    public void TakeAndGroupingCanProgressIndependentlyAndTakeRetainsTheTwoLatestNotes()
    {
        var room = Room(50);
        var batch = room.Claim(DateTime.UtcNow)!;
        var idea = room.Ideas[0];
        for (var i = 1; i <= 3; i++) room.React("guest-2", $"note-{i}", idea.Id, "note", $"补充{i}");
        room.React("member", "1", idea.Id, "take", "我来接手");
        room.React("other", "1", idea.Id, "take", "再接手");
        room.Ideas[0].Takes[0].TaskPermitId = "member-permit";
        var take = room.Claim(DateTime.UtcNow)!;
        Assert.Equal("take", take.Step);
        Assert.Equal(new[] { "补充2", "补充3" }, take.Notes);
        Assert.Equal(3, idea.Notes.Count);
        Assert.Equal(("member", "member-permit"), EmergenceLiveWorker.Source(room, take));
        EmergenceLiveWorker.Apply(room, batch, Answer(batch, "签到"));
        var second = room.Claim(DateTime.UtcNow)!;
        Assert.Equal("classify", second.Step);
        Assert.True(EmergenceLiveWorker.Owns(room, take, DateTime.UtcNow));
        Assert.True(room.PrepareTree([new("报名", "填表"), new("签到", "确认到场"), new("改期", "重选时间")]));
        EmergenceLiveWorker.Apply(room, second, Answer(second, "签到"));
        Assert.True(room.Execution!.Saving);
        room.TreeSaved();
        Assert.Equal(1, room.View("", true).CompletedTakes);
        Assert.Equal(50, Assert.Single(room.Groups).IdeaIds.Count);
        Assert.Equal("再接手", room.Claim(DateTime.UtcNow)!.Words);
    }
}
