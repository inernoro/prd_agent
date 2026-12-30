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
    public async Task ColdMetadataAndHistoryAvoidConcurrentScansAndCancelledWaitsDoNotRun()
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        logs.SetupGet(x => x.DocumentSerializer).Returns(BsonSerializer.LookupSerializer<ApiRequestLog>());
        var metadata = new TaskCompletionSource<IAsyncCursor<BsonDocument>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var scans = 0;
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Returns(() => ++scans == 1 ? metadata.Task : Task.FromResult(Cursor<BsonDocument>([])));

        var pending = ApiLogQueries.MetadataAsync(logs.Object, default);
        Task<(List<ApiRequestLog> Items, long Total)> History(CancellationToken ct) =>
            ApiLogQueries.PageAsync(logs.Object, Builders<ApiRequestLog>.Filter.Empty, false, 1, 30, ct);
        using var cancel = new CancellationTokenSource();
        var abandoned = History(cancel.Token);
        var firstPage = History(default);
        Assert.Equal(1, scans);
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => abandoned);
        metadata.SetResult(Cursor<BsonDocument>([]));
        await pending;
        Assert.Empty((await firstPage.WaitAsync(TimeSpan.FromSeconds(3))).Items);
        Assert.Equal(2, scans);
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

    [Theory]
    [InlineData(2001, 2, 1)]
    [InlineData(2001, 40, 2)]
    [InlineData(2101, 2, 1)]
    [InlineData(2120, 40, 2)]
    public async Task DeepPageBreaksTimeTiesLikeRankingAndComputesTotal(int total, int equalTimes, int expectedReads)
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        var filter = Builders<ApiRequestLog>.Filter.Empty;
        var renderer = new RenderArgs<ApiRequestLog>(BsonSerializer.LookupSerializer<ApiRequestLog>(),
            BsonSerializer.SerializerRegistry);
        var order = ApiLogQueries.RankIds(2000)["$group"]["ids"]["$topN"]["sortBy"].AsBsonDocument;
        Assert.Equal(new BsonDocument { { "StartedAt", -1 }, { "_id", -1 } }, order);
        // 最早的一组时间相同，分别跨越页首、页尾。仅按时间排序时数据库可恰好逆序返回整个并列组。
        var keys = Enumerable.Range(1, total).Select(i => new BsonDocument
        {
            { "_id", $"id-{i:D4}" }, { "StartedAt", new BsonDateTime(Math.Max(i, equalTimes)) }
        }).ToArray();
        var reads = 0;
        logs.Setup(x => x.CountDocumentsAsync(filter, It.IsAny<CountOptions>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(total);
        logs.Setup(x => x.FindAsync(filter, It.IsAny<FindOptions<ApiRequestLog, BsonDocument>>(), It.IsAny<CancellationToken>()))
            .Returns((FilterDefinition<ApiRequestLog> _, FindOptions<ApiRequestLog, BsonDocument> opts, CancellationToken _) =>
            {
                var sort = opts.Sort.Render(renderer);
                Assert.Equal(reads++ == 0 ? new BsonDocument("StartedAt", -1) : order, sort);
                Assert.Equal(new BsonDocument { { "_id", 1 }, { "StartedAt", 1 } }, opts.Projection.Render(renderer).Document);
                var sorted = keys.OrderByDescending(k => k["StartedAt"]);
                if (sort.Contains("_id")) sorted = sorted.ThenByDescending(k => k["_id"]);
                return Task.FromResult(Cursor(sorted.Skip(opts.Skip!.Value).Take(opts.Limit!.Value).ToArray()));
            });
        logs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Callback<FilterDefinition<ApiRequestLog>, FindOptions<ApiRequestLog, ApiRequestLog>, CancellationToken>((_, opts, _) =>
            {
                Assert.Equal(order, opts.Sort.Render(renderer));
            })
            .Returns((FilterDefinition<ApiRequestLog> f, FindOptions<ApiRequestLog, ApiRequestLog> _, CancellationToken _) =>
            {
                var ids = f.Render(renderer)["_id"]["$in"].AsBsonArray;
                return Task.FromResult(Cursor(ids.Select(id => new ApiRequestLog { Id = id.AsString }).ToArray()));
            });

        var (rows, count) = await ApiLogQueries.PageAsync(logs.Object, filter, false, 21, 100, default);
        Assert.Equal(Enumerable.Range(1, total).Reverse().Skip(2000).Take(100).Select(i => $"id-{i:D4}"),
            rows.Select(r => r.Id));
        Assert.Equal(expectedReads, reads);
        Assert.Equal(total, count);
        logs.Verify(x => x.CountDocumentsAsync(filter, It.IsAny<CountOptions>(), It.IsAny<CancellationToken>()),
            total <= 2101 ? Times.Never() : Times.Once());
    }

    [Fact]
    public async Task HistoryRanksIdsAndReadsOnlyTheRequestedPage()
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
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
