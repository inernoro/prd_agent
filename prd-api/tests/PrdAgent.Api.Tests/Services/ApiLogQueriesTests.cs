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
    public async Task FilterOptionsOnlyReadTwoFieldsAndNeverReplaceTheFullMetadataCache()
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        var reads = 0;
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipeline, AggregateOptions _, CancellationToken _) =>
            {
                var stages = pipeline.Render(new RenderArgs<ApiRequestLog>(BsonSerializer.LookupSerializer<ApiRequestLog>(),
                    BsonSerializer.SerializerRegistry)).Documents;
                var fields = Assert.Single(stages)["$group"]["_id"].AsBsonDocument;
                if (++reads == 1)
                    Assert.Equal(new BsonDocument { { "ClientType", "$ClientType" }, { "AppName", "$AppName" } }, fields);
                else Assert.Equal(5, fields.ElementCount);
                var key = new BsonDocument(fields.Names.Select(name => new BsonElement(name, name + "-value")));
                return Task.FromResult(Cursor([new BsonDocument("_id", key)]));
            });
        var compact = await ApiLogQueries.MetadataAsync(logs.Object, default, filtersOnly: true);
        Assert.Equal("AppName-value", compact["AppName"][0].AsString);
        Assert.False(compact.Contains("UserId"));
        var full = await ApiLogQueries.MetadataAsync(logs.Object, default);
        Assert.Equal("UserId-value", full["UserId"][0].AsString);
        Assert.Same(compact, await ApiLogQueries.MetadataAsync(logs.Object, default, filtersOnly: true));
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

    [Fact]
    public void ColdHistoryCountAndSortShareOneDeadlineIncludingQueueTime()
    {
        var deadline = ApiLogQueries.RequestLimit;
        var count = TimeSpan.FromSeconds(7);
        var sort = ApiLogQueries.TimeLimit;
        Assert.Equal(TimeSpan.FromSeconds(10), deadline);
        Assert.Equal(TimeSpan.FromSeconds(9), ApiLogQueries.HistoryStageLimit(TimeSpan.FromSeconds(1), deadline));
        Assert.Equal(count, ApiLogQueries.HistoryStageLimit(TimeSpan.Zero, count));
        Assert.Equal(TimeSpan.FromSeconds(6), ApiLogQueries.HistoryStageLimit(TimeSpan.FromSeconds(4), count));
        Assert.Equal(TimeSpan.FromSeconds(5), ApiLogQueries.HistoryStageLimit(TimeSpan.FromSeconds(2), sort));
        Assert.Equal(TimeSpan.FromSeconds(3), ApiLogQueries.HistoryStageLimit(TimeSpan.FromSeconds(7), sort));
        Assert.Throws<OperationCanceledException>(() => ApiLogQueries.HistoryStageLimit(TimeSpan.FromMilliseconds(9999.5), sort));
        Assert.Throws<OperationCanceledException>(() => ApiLogQueries.HistoryStageLimit(deadline, deadline));
    }

    [Theory]
    [InlineData(68, null, null, 60, 120, "$lt")]
    [InlineData(69, 0, 90, 60, 90, "$lte")]
    [InlineData(68, null, 90, 60, 90, "$lte")]
    [InlineData(68, 73, null, 73, 120, "$lt")]
    [InlineData(68, 73, 120, 73, 120, "$lt")]
    [InlineData(68, 73, 89, 73, 89, "$lte")]
    public async Task DeepHistoryIntersectsThePageHourWithInclusiveUserBounds(
        int page, int? from, int? to, int lower, int upper, string upperOp)
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        logs.SetupGet(x => x.DocumentSerializer).Returns(BsonSerializer.LookupSerializer<ApiRequestLog>());
        var renderer = new RenderArgs<ApiRequestLog>(BsonSerializer.LookupSerializer<ApiRequestLog>(),
            BsonSerializer.SerializerRegistry);
        var f = Builders<ApiRequestLog>.Filter;
        var filter = f.Ne(x => x.Status, "running") & f.Nin(x => x.Path, new[] { "/api/logs/api" });
        DateTime? start = from is int a ? DateTime.UnixEpoch.AddMinutes(a) : null;
        DateTime? end = to is int b ? DateTime.UnixEpoch.AddMinutes(b) : null;
        var original = filter;
        if (start.HasValue) original &= f.Gte(x => x.StartedAt, start.Value);
        if (end.HasValue) original &= f.Lte(x => x.StartedAt, end.Value);
        var calls = 0;
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipeline, AggregateOptions opts, CancellationToken _) =>
            {
                var stages = pipeline.Render(renderer).Documents;
                Assert.Equal(TimeSpan.FromSeconds(calls == 0 ? 7 : 5), opts.MaxTime);
                if (++calls == 1)
                {
                    Assert.Equal(original.Render(renderer), stages[0]["$match"]);
                    Assert.False(stages[1]["$group"].AsBsonDocument.Contains("ids"));
                    return Task.FromResult(Cursor<BsonDocument>([new() { { "_id", new BsonDateTime(3600000) }, { "count", 3100 } }]));
                }
                Assert.Equal(filter.Render(renderer), stages[0]["$match"]);
                var window = stages[1]["$match"]["StartedAt"];
                Assert.Equal(2, window.AsBsonDocument.ElementCount);
                Assert.Equal(new BsonDateTime(lower * 60000L), window["$gte"]);
                Assert.Equal(new BsonDateTime(upper * 60000L), window[upperOp]);
                Assert.Equal((page - 1) * 30, stages[4]["$skip"].ToInt32());
                Assert.Equal(30, stages[5]["$limit"].ToInt32());
                return Task.FromResult(Cursor<BsonDocument>([]));
            });
        var (_, count) = await ApiLogQueries.PageAsync(logs.Object, filter, false, page, 30, default, range: new(start, end));
        Assert.Equal(3100, count);
        Assert.Equal(2, calls);
    }

    [Theory]
    [InlineData(2001, 2)]
    [InlineData(2001, 40)]
    [InlineData(2101, 2)]
    [InlineData(2120, 40)]
    [InlineData(2500, 40)]
    public async Task DeepPageSortsOnlyOverlappingHoursWithTheSameTieBreakAsRanking(int total, int equalTimes)
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        logs.SetupGet(x => x.DocumentSerializer).Returns(BsonSerializer.LookupSerializer<ApiRequestLog>());
        var renderer = new RenderArgs<ApiRequestLog>(BsonSerializer.LookupSerializer<ApiRequestLog>(),
            BsonSerializer.SerializerRegistry);
        var filter = Builders<ApiRequestLog>.Filter.Eq(x => x.Status, "failed");
        var order = ApiLogQueries.RankIds(2000)["$group"]["ids"]["$topN"]["sortBy"].AsBsonDocument;
        Assert.Equal(new BsonDocument { { "StartedAt", -1 }, { "_id", -1 } }, order);
        // 最近一小时 1990 条。目标页从前一个小时的第 11 条开始，可能跨小时或在并列组内结束。
        const long hour = 3600000;
        var keys = Enumerable.Range(1, total).Select(i => new BsonDocument
        {
            { "_id", $"id-{i:D4}" },
            { "StartedAt", new BsonDateTime(i > total - 1990 ? 2 * hour : i <= equalTimes ? 0 : hour) }
        }).ToArray();
        var queries = 0;
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipeline, AggregateOptions opts, CancellationToken _) =>
            {
                var stages = pipeline.Render(renderer).Documents;
                Assert.Equal(TimeSpan.FromSeconds(queries == 0 ? 7 : 5), opts.MaxTime);
                Assert.False(opts.AllowDiskUse);
                Assert.Equal("failed", stages[0]["$match"]["Status"].AsString);
                if (++queries == 1)
                {
                    Assert.Equal("hour", stages[1]["$group"]["_id"]["$dateTrunc"]["unit"].AsString);
                    Assert.Equal(new BsonDocument("_id", -1), stages[2]["$sort"]);
                    return Task.FromResult(Cursor(keys.GroupBy(k => k["StartedAt"]).OrderByDescending(g => g.Key)
                        .Select(g => new BsonDocument { { "_id", g.Key }, { "count", g.Count() } }).ToArray()));
                }
                var range = stages[1]["$match"]["StartedAt"];
                var from = range["$gte"].AsBsonDateTime.MillisecondsSinceEpoch;
                var to = range["$lt"].AsBsonDateTime.MillisecondsSinceEpoch;
                Assert.Equal(total - equalTimes >= 2100 ? hour : 0L, from);
                Assert.Equal(total - equalTimes <= 2000 ? hour : 2 * hour, to);
                Assert.Equal(new BsonDocument { { "_id", 1 }, { "StartedAt", 1 } }, stages[2]["$project"]);
                Assert.Equal(order, stages[3]["$sort"]);
                var skip = stages[4]["$skip"].ToInt32();
                Assert.Equal(100, stages[5]["$limit"].ToInt32());
                var selected = keys.Where(k => k["StartedAt"].AsBsonDateTime.MillisecondsSinceEpoch >= from &&
                        k["StartedAt"].AsBsonDateTime.MillisecondsSinceEpoch < to)
                    .OrderByDescending(k => k["StartedAt"]).ThenByDescending(k => k["_id"])
                    .Skip(skip).Take(100).ToArray();
                return Task.FromResult(Cursor(selected));
            });
        logs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Returns((FilterDefinition<ApiRequestLog> f, FindOptions<ApiRequestLog, ApiRequestLog> opts, CancellationToken _) =>
            {
                Assert.Equal(order, opts.Sort.Render(renderer));
                Assert.Equal(ApiLogQueries.ListProjection(), opts.Projection.Render(renderer).Document);
                var doc = f.Render(renderer);
                Assert.Equal("failed", doc["Status"].AsString);
                var ids = doc["_id"]["$in"].AsBsonArray;
                return Task.FromResult(Cursor(ids.Select(id => new ApiRequestLog { Id = id.AsString }).ToArray()));
            });

        var (rows, count) = await ApiLogQueries.PageAsync(logs.Object, filter, false, 21, 100, default, targeted: true);
        Assert.Equal(Enumerable.Range(1, total).Reverse().Skip(2000).Take(100).Select(i => $"id-{i:D4}"),
            rows.Select(r => r.Id));
        Assert.Equal(2, queries);
        Assert.Equal(total, count);
    }

    [Theory]
    [InlineData(2000)]
    [InlineData(2005)]
    public async Task DeepPageKeepsUndatedRowsAtTheEnd(int dated)
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        logs.SetupGet(x => x.DocumentSerializer).Returns(BsonSerializer.LookupSerializer<ApiRequestLog>());
        var calls = 0;
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipeline, AggregateOptions _, CancellationToken _) =>
            {
                if (++calls == 1) return Task.FromResult(Cursor<BsonDocument>([
                    new() { { "_id", new BsonDateTime(0) }, { "count", dated } },
                    new() { { "_id", BsonNull.Value }, { "count", 10 } }
                ]));
                var stages = pipeline.Render(new RenderArgs<ApiRequestLog>(BsonSerializer.LookupSerializer<ApiRequestLog>(),
                    BsonSerializer.SerializerRegistry)).Documents;
                var window = stages[1]["$match"];
                var missing = new BsonDocument("StartedAt", BsonNull.Value);
                if (dated == 2000) Assert.Equal(missing, window);
                else
                {
                    Assert.Equal(missing, window["$or"][1]);
                    Assert.Equal(new BsonDocument("$lt", new BsonDateTime(3600000)), window["$or"][0]["StartedAt"]);
                }
                Assert.Equal(dated == 2000 ? 0 : 2000, stages[4]["$skip"].ToInt32());
                return Task.FromResult(Cursor<BsonDocument>([]));
            });
        var (_, count) = await ApiLogQueries.PageAsync(logs.Object, Builders<ApiRequestLog>.Filter.Empty,
            false, 21, 100, default);
        Assert.Equal(dated + 10, count);
        Assert.Equal(2, calls);
    }

    [Fact]
    public async Task DeepPageBeyondTheEndOnlyCountsOnceAndSkipsReadingTheKeys()
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        logs.SetupGet(x => x.DocumentSerializer).Returns(BsonSerializer.LookupSerializer<ApiRequestLog>());
        var batches = new Mock<IAsyncCursor<BsonDocument>>();
        batches.SetupSequence(x => x.MoveNextAsync(It.IsAny<CancellationToken>())).ReturnsAsync(true)
            .ReturnsAsync(true).ReturnsAsync(false);
        batches.SetupSequence(x => x.Current)
            .Returns(new[] { new BsonDocument { { "_id", new BsonDateTime(0) }, { "count", 2000 } } })
            .Returns(new[] { new BsonDocument { { "_id", BsonNull.Value }, { "count", 10 } } });
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>())).ReturnsAsync(batches.Object);
        var (rows, total) = await ApiLogQueries.PageAsync(logs.Object, Builders<ApiRequestLog>.Filter.Empty,
            false, 68, 30, default);
        Assert.Empty(rows);
        Assert.Equal(2010, total);
        logs.Verify(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
            It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()), Times.Once);
    }

    [Theory]
    [InlineData(false, 1, 30, false)]
    [InlineData(false, 2, 30, true)]
    [InlineData(false, 20, 100, true)]
    [InlineData(true, 2, 10, true)]
    public async Task ShallowHistoryCountsAndRanksInOneScanAndFetchesOnlyTheRequestedPage(
        bool targeted, int page, int size, bool dated)
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        logs.SetupGet(x => x.DocumentSerializer).Returns(BsonSerializer.LookupSerializer<ApiRequestLog>());
        var renderer = new RenderArgs<ApiRequestLog>(BsonSerializer.LookupSerializer<ApiRequestLog>(),
            BsonSerializer.SerializerRegistry);
        var ids = new BsonArray(Enumerable.Range(0, page * size).Select(x => (BsonValue)$"id-{x}"));
        var f = Builders<ApiRequestLog>.Filter;
        var criteria = f.Ne(x => x.Status, "running") & f.Nin(x => x.Path, new[] { "/api/logs/api" });
        if (targeted) criteria &= f.Eq(x => x.AppName, "market");
        var range = dated ? new ApiLogQueries.TimeRange(DateTime.UnixEpoch, DateTime.UnixEpoch.AddMonths(5)) : default;
        var expected = range.Apply(criteria).Render(renderer);
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Callback<PipelineDefinition<ApiRequestLog, BsonDocument>, AggregateOptions, CancellationToken>((pipeline, options, _) =>
            {
                var stages = pipeline.Render(renderer).Documents;
                Assert.True(stages[1]["$group"].AsBsonDocument.Contains("ids"));
                Assert.False(options.AllowDiskUse);
                if (targeted) Assert.Equal(ApiLogQueries.TimeLimit, options.MaxTime);
                else Assert.InRange(options.MaxTime!.Value, TimeSpan.FromSeconds(8), ApiLogQueries.RequestLimit);
                Assert.Equal(expected, stages[0]["$match"]);
                var group = stages.Single(x => x.Contains("$group"))["$group"];
                Assert.Equal(1, group["total"]["$sum"].AsInt32);
                Assert.Equal(page * size, group["ids"]["$topN"]["n"].AsInt32);
                Assert.Equal(new BsonDocument { { "StartedAt", -1 }, { "_id", -1 } }, group["ids"]["$topN"]["sortBy"]);
                Assert.Equal("$_id", group["ids"]["$topN"]["output"].AsString);
            })
            .ReturnsAsync(Cursor([new BsonDocument { { "total", 1039350L }, { "ids", ids } }]));
        logs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Callback<FilterDefinition<ApiRequestLog>, FindOptions<ApiRequestLog, ApiRequestLog>, CancellationToken>((filter, _, _) =>
            {
                var doc = filter.Render(renderer);
                Assert.Equal(new BsonArray(ids.Skip((page - 1) * size)), doc["_id"]["$in"].AsBsonArray);
                doc.Remove("_id");
                Assert.Equal(expected, doc);
            })
            .ReturnsAsync(Cursor([new ApiRequestLog { Id = $"id-{(page - 1) * size}" }]));
        var (items, total) = await ApiLogQueries.PageAsync(logs.Object, criteria, false, page, size, default,
            targeted: targeted, range: range);
        Assert.Equal(1039350, total);
        Assert.Equal($"id-{(page - 1) * size}", Assert.Single(items).Id);
        logs.Verify(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
            It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()), Times.Once);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RecentPreviewDoesNotCountAndTheFullRankingOnlyReloadsChangedRows(bool changed)
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        var serializer = BsonSerializer.LookupSerializer<ApiRequestLog>();
        var renderer = new RenderArgs<ApiRequestLog>(serializer, BsonSerializer.SerializerRegistry);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        logs.SetupGet(x => x.DocumentSerializer).Returns(serializer);
        var f = Builders<ApiRequestLog>.Filter;
        var filter = f.Ne(x => x.Status, "running") & f.Nin(x => x.Path, new[] { "/api/logs/api" });
        var ids = new BsonArray { "new", "old" };
        var exact = changed ? new BsonArray { "late", "new" } : ids;
        var calls = 0;
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipeline, AggregateOptions options, CancellationToken _) =>
            {
                var stages = pipeline.Render(renderer).Documents;
                Assert.False(options.AllowDiskUse);
                if (++calls == 1)
                {
                    Assert.Equal(new BsonDocument("$natural", -1), options.Hint);
                    Assert.Equal(512, stages[0]["$limit"].ToInt32());
                    Assert.Equal(filter.Render(renderer), stages[1]["$match"]);
                    Assert.Equal(new BsonDocument { { "_id", 1 }, { "StartedAt", 1 } }, stages[2]["$project"]);
                    Assert.Equal(new BsonDocument { { "StartedAt", -1 }, { "_id", -1 } }, stages[3]["$sort"]);
                    Assert.Equal(3, stages[4]["$limit"].ToInt32());
                    Assert.DoesNotContain(stages, s => s.Contains("$group") || s.Contains("$count"));
                    return Task.FromResult(Cursor(new[] { "new", "old", "older" }.Select(id => new BsonDocument("_id", id)).ToArray()));
                }
                Assert.Null(options.Hint);
                Assert.Equal(filter.Render(renderer), stages[0]["$match"]);
                Assert.Equal(ApiLogQueries.RankIds(2), stages[1]);
                return Task.FromResult(Cursor([new BsonDocument { { "total", 500L }, { "ids", exact } }]));
            });

        var reads = 0;
        logs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Returns((FilterDefinition<ApiRequestLog> query, FindOptions<ApiRequestLog, ApiRequestLog> options, CancellationToken _) =>
            {
                var selected = ++reads == 1 ? ids : exact;
                Assert.Equal(selected, query.Render(renderer)["_id"]["$in"]);
                Assert.Equal(ApiLogQueries.ListProjection(), options.Projection.Render(renderer).Document);
                return Task.FromResult(Cursor(selected.Select(id => new ApiRequestLog { Id = id.AsString }).ToArray()));
            });
        var first = await ApiLogQueries.FirstPageAsync(logs.Object, filter, default, false, 2, default);
        Assert.Null(first.Total);
        Assert.NotNull(first.PreviewKey);
        Assert.Equal(1, calls);
        Assert.Equal("new", first.Items[0].Id);
        var total = await ApiLogQueries.TotalAsync(logs.Object, filter, default, false, 2, first.PreviewKey, default);
        Assert.Equal(500, total.Total);
        Assert.Equal(changed, total.ReplacePage);
        if (changed) Assert.Equal("late", total.Items[0].Id);
        else Assert.Empty(total.Items);
        Assert.Equal(changed ? 2 : 1, reads);
        Assert.Equal(2, calls);
    }

    [Theory]
    [InlineData(false, 0)]
    [InlineData(false, 3)]
    [InlineData(true, 2)]
    [InlineData(true, 3)]
    public async Task HistoricalOrSparseFirstPageReadsOneExtraKeyThenCountsOnlyWhenNecessary(bool dated, int returned)
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        var serializer = BsonSerializer.LookupSerializer<ApiRequestLog>();
        var renderer = new RenderArgs<ApiRequestLog>(serializer, BsonSerializer.SerializerRegistry);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        logs.SetupGet(x => x.DocumentSerializer).Returns(serializer);
        var filter = Builders<ApiRequestLog>.Filter.Eq(x => x.StatusCode, 503);
        var range = dated ? new ApiLogQueries.TimeRange(DateTime.UnixEpoch, DateTime.UnixEpoch.AddDays(30)) : default;
        var expected = range.Apply(filter).Render(renderer);
        var calls = 0;
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipeline, AggregateOptions options, CancellationToken _) =>
            {
                if (++calls == 1 && !dated) return Task.FromResult(Cursor<BsonDocument>([]));
                Assert.Null(options.Hint);
                var stages = pipeline.Render(renderer).Documents;
                Assert.Equal(expected, stages[0]["$match"]);
                var group = stages[1]["$group"].AsBsonDocument;
                Assert.False(group.Contains("total"));
                Assert.Equal(3, group["ids"]["$topN"]["n"].AsInt32);
                var ids = new BsonArray(Enumerable.Range(1, returned).Select(i => (BsonValue)$"row-{i}"));
                return Task.FromResult(Cursor<BsonDocument>(returned == 0 ? [] : [new("ids", ids)]));
            });
        logs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Callback<FilterDefinition<ApiRequestLog>, FindOptions<ApiRequestLog, ApiRequestLog>, CancellationToken>(
                (query, _, _) => Assert.Equal(new BsonArray { "row-1", "row-2" }, query.Render(renderer)["_id"]["$in"]))
            .ReturnsAsync(Cursor([new ApiRequestLog { Id = "row-1" }, new ApiRequestLog { Id = "row-2" }]));
        var first = await ApiLogQueries.FirstPageAsync(logs.Object, filter, range, false, 2, default);
        Assert.Null(first.PreviewKey);
        Assert.Equal(dated ? 1 : 2, calls);
        if (returned <= 2)
        {
            Assert.Equal(returned, first.Total);
            return;
        }
        Assert.Null(first.Total);
        logs.Setup(x => x.CountDocumentsAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<CountOptions>(), It.IsAny<CancellationToken>()))
            .Callback<FilterDefinition<ApiRequestLog>, CountOptions, CancellationToken>((query, options, _) =>
            {
                Assert.Equal(expected, query.Render(renderer));
                Assert.Null(options.Limit);
                Assert.Null(options.Skip);
            }).ReturnsAsync(1039350);
        var total = await ApiLogQueries.TotalAsync(logs.Object, filter, range, false, 2, null, default);
        Assert.Equal(1039350, total.Total);
        Assert.Empty(total.Items);
        Assert.False(total.ReplacePage);
        Assert.Equal(dated ? 1 : 2, calls);
    }

    private static IAsyncCursor<T> Cursor<T>(T[] rows)
    {
        var cursor = new Mock<IAsyncCursor<T>>();
        cursor.SetupGet(x => x.Current).Returns(rows);
        cursor.SetupSequence(x => x.MoveNextAsync(It.IsAny<CancellationToken>())).ReturnsAsync(true).ReturnsAsync(false);
        return cursor.Object;
    }
}
