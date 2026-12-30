using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class ApiLogQueriesTests
{
    [Fact]
    public void PreviewIsBoundedOnServerAndDetailPreservesLegacyCurl()
    {
        var projection = ApiLogQueries.ListProjection();
        Assert.False(projection.Contains("ResponseBody"));
        Assert.False(ApiLogQueries.ReplayProjection().Contains("ResponseBody"));
        foreach (var field in new[] { "RequestBody", "Curl", "UserAgent" })
        {
            var args = projection[field]["$substrCP"].AsBsonArray;
            Assert.Equal("$" + field, args[0]["$ifNull"][0].AsString);
            Assert.Equal(field == "UserAgent" ? 181 : 801, args[2].AsInt32);
        }
        var log = new ApiRequestLog { Direction = "inbound", AbsoluteUrl = "https://example.invalid/", Curl = "legacy" };
        Assert.Equal("legacy", ApiLogReplay.Curl(log));
        log.Direction = "outbound";
        log.Curl = null;
        Assert.Null(ApiLogReplay.Curl(log));
    }

    [Fact]
    public async Task ConcurrentMetadataReadersShareOneFullHistoryGroupPerDatabase()
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        var database = Mock.Of<IMongoDatabase>();
        logs.SetupGet(x => x.Database).Returns(() => database);
        var result = new TaskCompletionSource<IAsyncCursor<BsonDocument>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var reads = 0;
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipeline, AggregateOptions opts, CancellationToken _) =>
            {
                var stages = pipeline.Render(new RenderArgs<ApiRequestLog>(BsonSerializer.LookupSerializer<ApiRequestLog>(),
                    BsonSerializer.SerializerRegistry)).Documents;
                var group = Assert.Single(stages)["$group"]["_id"].AsBsonDocument;
                foreach (var field in new[] { "ClientType", "AppName", "Direction", "Status", "UserId" })
                    Assert.Equal("$" + field, group[field].AsString);
                Assert.Equal(5, group.ElementCount);
                Assert.Equal(ApiLogQueries.TimeLimit, opts.MaxTime);
                reads++;
                return result.Task;
            });

        using var cancel = new CancellationTokenSource();
        var first = ApiLogQueries.MetadataAsync(logs.Object, cancel.Token);
        var second = ApiLogQueries.MetadataAsync(logs.Object, default);
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => first);
        var groups = Enumerable.Range(0, 205).Select(i => new BsonDocument("_id",
            new BsonDocument { { "AppName", "recent" }, { "UserId", "user-" + i } })).ToArray();
        var late = new BsonDocument("_id", new BsonDocument { { "AppName", "older" }, { "UserId", "user-205" } });
        var batches = new Mock<IAsyncCursor<BsonDocument>>();
        batches.SetupSequence(x => x.MoveNextAsync(It.IsAny<CancellationToken>())).ReturnsAsync(true)
            .ReturnsAsync(true).ReturnsAsync(false);
        batches.SetupSequence(x => x.Current).Returns(groups).Returns(new[] { late });
        result.SetResult(batches.Object);
        var metadata = await second;
        Assert.Equal(200, metadata["UserId"].AsBsonArray.Count);
        Assert.Equal(2, metadata["AppName"].AsBsonArray.Count);
        Assert.Contains("older", metadata["AppName"].AsBsonArray.Select(x => x.AsString));
        Assert.Same(await second, await ApiLogQueries.MetadataAsync(logs.Object, default));
        Assert.Equal(1, reads);

        database = Mock.Of<IMongoDatabase>();
        result = new(TaskCreationOptions.RunContinuationsAsynchronously);
        result.SetResult(Cursor<BsonDocument>([]));
        Assert.Empty(await ApiLogQueries.MetadataAsync(logs.Object, default));
        Assert.Equal(2, reads);
    }

    [Fact]
    public async Task RunningPollDoesNotCountAllRowsOrReadUnboundedPayloads()
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        var filter = Builders<ApiRequestLog>.Filter.Eq(x => x.Status, "running");
        logs.Setup(x => x.FindAsync(filter, It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Callback<FilterDefinition<ApiRequestLog>, FindOptions<ApiRequestLog, ApiRequestLog>, CancellationToken>((_, opts, _) =>
            {
                Assert.Equal(101, opts.Limit);
                Assert.Equal(ApiLogQueries.TimeLimit, opts.MaxTime);
                var projection = opts.Projection.Render(new RenderArgs<ApiRequestLog>(
                    BsonSerializer.LookupSerializer<ApiRequestLog>(), BsonSerializer.SerializerRegistry));
                Assert.Equal(ApiLogQueries.ListProjection(), projection.Document);
            })
            .ReturnsAsync(Cursor<ApiRequestLog>([]));

        var (rows, count) = await ApiLogQueries.PageAsync(logs.Object, filter, true, 1, 100, default);
        Assert.Empty(rows);
        Assert.Equal(0, count);
    }

    [Fact]
    public async Task DeepPageKeepsTheOriginalTimeSortAndComputesLastPageTotal()
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        var filter = Builders<ApiRequestLog>.Filter.Empty;
        logs.Setup(x => x.FindAsync(filter, It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Callback<FilterDefinition<ApiRequestLog>, FindOptions<ApiRequestLog, ApiRequestLog>, CancellationToken>((_, opts, _) =>
            {
                Assert.Equal(2000, opts.Skip);
                var sort = opts.Sort.Render(new RenderArgs<ApiRequestLog>(
                    BsonSerializer.LookupSerializer<ApiRequestLog>(), BsonSerializer.SerializerRegistry));
                Assert.Equal(new BsonDocument("StartedAt", -1), sort);
            })
            .ReturnsAsync(Cursor([new ApiRequestLog { Id = "last" }]));

        var (rows, count) = await ApiLogQueries.PageAsync(logs.Object, filter, false, 21, 100, default);
        Assert.Equal("last", Assert.Single(rows).Id);
        Assert.Equal(2001, count);
    }

    [Fact]
    public async Task HistoryRanksIdsAndReadsOnlyTheRequestedPage()
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.SetupGet(x => x.DocumentSerializer).Returns(BsonSerializer.LookupSerializer<ApiRequestLog>());
        var renderer = new RenderArgs<ApiRequestLog>(BsonSerializer.LookupSerializer<ApiRequestLog>(),
            BsonSerializer.SerializerRegistry);
        var ids = new BsonArray(Enumerable.Range(0, 20).Select(x => (BsonValue)$"id-{x}"));
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Callback<PipelineDefinition<ApiRequestLog, BsonDocument>, AggregateOptions, CancellationToken>((pipeline, _, _) =>
            {
                var stages = pipeline.Render(renderer).Documents;
                Assert.Equal("failed", stages.First()["$match"]["Status"].AsString);
                var group = stages.Single(x => x.Contains("$group"))["$group"];
                Assert.Equal(20, group["ids"]["$topN"]["n"].AsInt32);
                Assert.Equal("$_id", group["ids"]["$topN"]["output"].AsString);
            })
            .ReturnsAsync(Cursor([new BsonDocument { { "total", 78L }, { "ids", ids } }]));
        logs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Callback<FilterDefinition<ApiRequestLog>, FindOptions<ApiRequestLog, ApiRequestLog>, CancellationToken>((filter, _, _) =>
            {
                var doc = filter.Render(renderer);
                Assert.Equal("failed", doc["Status"].AsString);
                Assert.Equal(new BsonArray(ids.Skip(10)), doc["_id"]["$in"].AsBsonArray);
            })
            .ReturnsAsync(Cursor([new ApiRequestLog { Id = "id-10" }]));
        var (items, total) = await ApiLogQueries.PageAsync(logs.Object,
            Builders<ApiRequestLog>.Filter.Eq(x => x.Status, "failed"), false, 2, 10, default);
        Assert.Equal(78, total);
        Assert.Equal("id-10", Assert.Single(items).Id);
    }

    private static IAsyncCursor<T> Cursor<T>(T[] rows)
    {
        var cursor = new Mock<IAsyncCursor<T>>();
        cursor.SetupGet(x => x.Current).Returns(rows);
        cursor.SetupSequence(x => x.MoveNextAsync(It.IsAny<CancellationToken>())).ReturnsAsync(true).ReturnsAsync(false);
        return cursor.Object;
    }
}
