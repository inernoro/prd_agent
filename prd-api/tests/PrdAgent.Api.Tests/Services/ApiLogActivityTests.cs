using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using MongoDB.Driver.Core.Clusters;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public partial class ApiLogQueriesTests
{
    private sealed class ActivityStore
    {
        internal readonly Mock<IMongoCollection<ApiRequestLog>> Logs = new(MockBehavior.Strict);
        internal int Added;
        internal int Changes;
        internal int FullUsage;
        internal int DeltaUsage;
        internal bool WriteDuringScan;
        internal int WritesDuringCapture;
        internal bool WriteDuringPointRead;
        internal int TailReads;
        internal readonly List<BsonDocument> Finds = [];
        internal readonly DateTime At = DateTime.UnixEpoch.AddDays(1);

        internal ActivityStore()
        {
            var db = new Mock<IMongoDatabase> { DefaultValue = DefaultValue.Mock };
            db.SetupGet(d => d.Client.Cluster.Description).Returns(
                new ClusterDescription(new ClusterId(), (bool?)null, null, ClusterType.Standalone, []));
            var hello = new BsonDocument { { "maxWireVersion", 25 }, { "topologyVersion", new BsonDocument("processId", ObjectId.GenerateNewId()) } };
            db.Setup(d => d.RunCommandAsync(It.IsAny<Command<BsonDocument>>(), null, It.IsAny<CancellationToken>())).ReturnsAsync(hello);
            Logs.SetupGet(l => l.Database).Returns(db.Object);
            var serializer = BsonSerializer.LookupSerializer<ApiRequestLog>();
            Logs.SetupGet(l => l.DocumentSerializer).Returns(serializer);
            var renderer = new RenderArgs<ApiRequestLog>(serializer, BsonSerializer.SerializerRegistry);
            Logs.Setup(l => l.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>())).Returns(
                (PipelineDefinition<ApiRequestLog, BsonDocument> pipe, AggregateOptions options, CancellationToken _) =>
                {
                    var stages = pipe.Render(renderer).Documents;
                    Task<IAsyncCursor<BsonDocument>> Result(params BsonDocument[] rows) => Task.FromResult(Cursor(rows));
                    if (stages[0].Contains("$collStats")) return Result(StoreStats(Added, 10 + Added, Changes));
                    if (options.Hint is BsonDocument hint && hint.Contains("$natural"))
                    {
                        TailReads++;
                        var tail = Enumerable.Range(0, stages[0]["$limit"].ToInt32())
                            .Select(i => new BsonDocument { { "_id", $"id-{Added - i}" }, { "bytes", 123 } }).ToArray();
                        if (TailReads <= WritesDuringCapture) Added++;
                        return Result(tail);
                    }
                    var delta = stages[0]["$match"].AsBsonDocument.Contains("_id");
                    if (delta)
                    {
                        Assert.Equal(new BsonDocument("_id", 1), options.Hint);
                        Assert.Equal("id-1", stages[0]["$match"]["_id"]["$in"][0].AsString);
                        DeltaUsage++;
                    }
                    else
                    {
                        FullUsage++;
                        if (WriteDuringScan) Added = 1;
                    }
                    return Result(new BsonDocument
                    {
                        { "_id", new BsonDocument { { "ak", "prd-agent" }, { "u", "user" } } },
                        { "c", delta ? 1 : 4 + Added },
                    });
                });
            Logs.Setup(l => l.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>())).Returns(
                (FilterDefinition<ApiRequestLog> filter, FindOptions<ApiRequestLog, ApiRequestLog> options, CancellationToken _) =>
                {
                    var match = filter.Render(renderer);
                    Assert.Equal(20, options.Limit);
                    Assert.Equal(new BsonDocument { { "StartedAt", -1 }, { "_id", -1 } }, options.Sort.Render(renderer));
                    if (match.Contains("_id")) Assert.Equal(new BsonDocument("_id", 1), options.Hint);
                    if (match.Contains("_id") && WriteDuringPointRead) Added++;
                    Finds.Add(match);
                    return Task.FromResult(Cursor([new ApiRequestLog { Id = "existing", StartedAt = At }]));
                });
        }

        internal Task<List<ApiRequestLog>> Recent(string user, string client, int seconds = 0, bool attachment = true) =>
            ApiLogQueries.DefectLogsAsync(Logs.Object, user, client, At.AddSeconds(seconds), attachment, default);
    }

    [Fact]
    public async Task DefectPreviewNarrowsOnlyTheSameUserClientAndForwardWindow()
    {
        var store = new ActivityStore();
        await store.Recent("alice", "web", attachment: false);
        store.Added = 1;
        await store.Recent("alice", "web", 2);
        Assert.False(store.Finds[0].Contains("_id"));
        Assert.Equal(ApiLogQueries.RecentMatch("alice", "web", store.At.AddSeconds(2),
            new BsonArray { "existing", "id-1" }), store.Finds[1]);
        await store.Recent("bob", "web");
        await store.Recent("alice", "mobile");
        await store.Recent("alice", "web", -1);
        store.Changes++;
        await store.Recent("alice", "web", 3);
        Assert.All(store.Finds.Skip(2), match => Assert.False(match.Contains("_id")));
        Assert.False(ApiLogQueries.RecentProjection(false).Contains("RequestBody"));
        Assert.True(ApiLogQueries.RecentProjection(true).Contains("RequestBody"));
        Assert.False(ApiLogQueries.RecentProjection(true).Contains("ResponseBody"));
    }

    [Fact]
    public async Task ActivityRechecksOverlappingAppendsWithoutLosingTheReadBoundary()
    {
        var store = new ActivityStore { WritesDuringCapture = 2, WriteDuringPointRead = true };
        await store.Recent("alice", "web", attachment: false);
        Assert.Equal(3, store.TailReads);
        await store.Recent("alice", "web");
        await store.Recent("alice", "web");
        Assert.Equal(3, store.Finds.Count);
        Assert.Equal(new BsonArray { "existing" }, store.Finds[1]["_id"]["$in"]);
        Assert.Equal(new BsonArray { "existing", "id-3" }, store.Finds[2]["_id"]["$in"]);

        var busy = new ActivityStore { WritesDuringCapture = 10 };
        await busy.Recent("alice", "web", attachment: false);
        await busy.Recent("alice", "web");
        Assert.Equal(3, busy.TailReads);
        Assert.All(busy.Finds, match => Assert.False(match.Contains("_id")));
    }

    [Fact]
    public async Task ExecutiveCanReuseAStableBoundaryAfterPageRequestsFinish()
    {
        var store = new ActivityStore { WritesDuringCapture = 1 };
        for (var i = 0; i < 2; i++)
        {
            var result = await ApiLogQueries.AgentUsageAsync(store.Logs.Object, store.At, default);
            Assert.Equal(5, Assert.Single(result).Count);
        }
        Assert.Equal(1, store.FullUsage);
        Assert.Equal(2, store.TailReads);
    }

    [Fact]
    public void DefectTopTwentyMustStillCoverTheCutoffEvenOnMillisecondTies()
    {
        var at = DateTime.UnixEpoch;
        var rows = Enumerable.Range(0, 20).Select(_ => new ApiRequestLog { Id = "a", StartedAt = at }).ToList();
        Assert.True(ApiLogQueries.CoversRecent(at, at, rows, "a"));
        Assert.False(ApiLogQueries.CoversRecent(at, at, rows, "b"));
        rows.RemoveAt(19);
        Assert.False(ApiLogQueries.CoversRecent(at, at.AddTicks(5), rows, "a"));
        Assert.True(ApiLogQueries.CoversRecent(at, at.AddMilliseconds(1), rows, "a"));
        Assert.True(ApiLogQueries.CoversRecent(null, at, [], ""));
    }

    [Theory]
    [InlineData(false, 1)]
    [InlineData(true, 2)]
    public async Task ExecutiveAddsOnlyVerifiedRowsAndNeverCountsConcurrentInsertsTwice(bool racing, int expectedScans)
    {
        var store = new ActivityStore { WriteDuringScan = racing };
        async Task<int> Read(int day) =>
            (await ApiLogQueries.AgentUsageAsync(store.Logs.Object, store.At.AddDays(day), default)).Sum(g => g.Count);
        Assert.Equal(racing ? 5 : 4, await Read(0));
        store.Added = 1;
        Assert.Equal(5, await Read(0));
        Assert.Equal(5, await Read(0));
        Assert.Equal(expectedScans, store.FullUsage);
        Assert.True(store.DeltaUsage > 0);
        store.Changes++;
        Assert.Equal(5, await Read(0));
        Assert.Equal(5, await Read(1));
        Assert.Equal(expectedScans + 2, store.FullUsage);
    }

    [Fact]
    public void TeamSignalsKeepBothClassificationsAndDisjointComparisonWindows()
    {
        var from = DateTime.UnixEpoch.AddDays(3);
        var end = from.AddDays(1);
        var insights = TeamActivityController.InsightPipeline(from, end);
        var branches = insights[0]["$match"]["$or"].AsBsonArray;
        Assert.Equal(401, branches[0]["StatusCode"]["$ne"].AsInt32);
        Assert.Equal(3000, branches[1]["DurationMs"]["$gte"].AsInt32);
        Assert.False(branches[1]["IsEventStream"].AsBoolean);
        var facet = insights[^1]["$facet"];
        Assert.Equal(branches[0], facet["ep"][0]["$match"]);
        Assert.Equal(branches[0], facet["codes"][0]["$match"]);
        Assert.Equal(branches[1], facet["slow"][0]["$match"]);
        var map = TeamActivityController.ExperiencePipeline(from, end);
        Assert.Equal(from.AddDays(-1), map[0]["$match"]["StartedAt"]["$gte"].ToUniversalTime());
        Assert.Equal(end, map[0]["$match"]["StartedAt"]["$lte"].ToUniversalTime());
        var groups = map.Where(d => d.Contains("$group")).Select(d => d["$group"]).ToList();
        Assert.Equal("$Path", groups[0]["_id"]["p"].AsString);
        Assert.Equal("$_np", groups[1]["_id"]["p"].AsString);
        Assert.Equal(from, groups[0]["count"]["$sum"]["$cond"][0]["$gte"][1].ToUniversalTime());
        Assert.Equal("$badPrev", groups[1]["badPrev"]["$sum"].AsString);
    }
}
