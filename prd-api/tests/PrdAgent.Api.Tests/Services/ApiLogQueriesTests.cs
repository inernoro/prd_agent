using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using MongoDB.Driver.Core.Clusters;
using MongoDB.Driver.Core.Connections;
using MongoDB.Driver.Core.Servers;
using Moq;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public partial class ApiLogQueriesTests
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
    [InlineData(false, false, false)]
    [InlineData(true, false, false)]
    [InlineData(false, true, false)]
    [InlineData(false, true, true)]
    [InlineData(false, false, true)]
    public async Task PreviewPagesAndDuplicateTotalsShareOneVerifiedScan(bool reordered, bool upperOnly, bool shortSample)
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        var serializer = BsonSerializer.LookupSerializer<ApiRequestLog>();
        var renderer = new RenderArgs<ApiRequestLog>(serializer, BsonSerializer.SerializerRegistry);
        var database = new Mock<IMongoDatabase>();
        if (shortSample)
        {
            database.DefaultValue = DefaultValue.Mock;
            database.SetupGet(d => d.Client.Cluster.Description).Returns(
                new ClusterDescription(new ClusterId(), (bool?)null, null, ClusterType.Standalone, []));
            database.Setup(d => d.RunCommandAsync(It.IsAny<Command<BsonDocument>>(), null, It.IsAny<CancellationToken>()))
                .ReturnsAsync(new BsonDocument());
        }
        logs.SetupGet(x => x.Database).Returns(database.Object);
        logs.SetupGet(x => x.DocumentSerializer).Returns(serializer);
        var filter = Builders<ApiRequestLog>.Filter.Ne(x => x.Status, "running");
        var range = new ApiLogQueries.TimeRange(upperOnly ? null : DateTime.UnixEpoch, DateTime.UnixEpoch.AddDays(90));
        var expected = range.Apply(filter).Render(renderer);
        var ids = Enumerable.Range(1, 30002).Reverse().Select(i => i.ToString("D5")).ToArray();
        var pending = new TaskCompletionSource<IAsyncCursor<BsonDocument>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var previews = 0;
        var scans = 0;
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipeline, AggregateOptions options, CancellationToken _) =>
            {
                var stages = pipeline.Render(renderer).Documents;
                Assert.False(options.AllowDiskUse);
                if (upperOnly && shortSample && !stages[0].Contains("$limit")) Assert.Null(options.Hint);
                else Assert.Equal(new BsonDocument("$natural", stages[0].Contains("$limit") || shortSample ? -1 : 1), options.Hint);
                if (stages[0].Contains("$limit"))
                {
                    if (++previews == 1) Assert.Equal(expected, stages[1]["$match"]);
                    Assert.Equal(30001, stages[2]["$limit"].ToInt32());
                    Assert.Equal(ApiLogQueries.PreviewPositions(), stages[3]);
                    return Task.FromResult(Cursor([new BsonDocument
                    {
                        { "n", shortSample ? 12000 : 30001 }, { "floor", new BsonDateTime(1000) },
                        { "ids", new BsonArray(ids.Take(95).Select(id => new BsonArray { new BsonDateTime(1000), id })) }
                    }]));
                }
                scans++;
                Assert.Equal(expected, stages[0]["$match"]);
                var count = ApiLogQueries.CountCandidates(30001, shortSample ? null : new BsonDateTime(1000));
                if (upperOnly) count["$group"].AsBsonDocument.Add("oldest", new BsonDocument("$min", "$StartedAt"));
                Assert.Equal(count, stages[1]);
                var retained = stages[1]["$group"]["ids"]["$maxN"];
                Assert.Equal(30001, retained["n"].AsInt32);
                if (shortSample) Assert.Equal(new BsonArray { "$StartedAt", "$_id" }, retained["input"]);
                else
                {
                    var input = retained["input"]["$cond"].AsBsonArray;
                    Assert.Equal(new BsonArray { "$StartedAt", new BsonDateTime(1000) }, input[0]["$gte"]);
                    Assert.Equal(new BsonArray { "$StartedAt", "$_id" }, input[1]);
                    Assert.True(input[2].IsBsonNull);
                }
                Assert.Equal(1, stages[1]["$group"]["total"]["$sum"].AsInt32);
                var ordering = stages[2]["$project"]["ids"]["$sortArray"];
                Assert.Equal("$ids", ordering["input"].AsString);
                Assert.Equal(-1, ordering["sortBy"].AsInt32);
                Assert.Equal(1, stages[2]["$project"]["total"].AsInt32);
                Assert.Equal(1, stages[2]["$project"]["oldest"].AsInt32);
                return pending.Task;
            });
        logs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Returns((FilterDefinition<ApiRequestLog> query, FindOptions<ApiRequestLog, ApiRequestLog> _, CancellationToken _) =>
                Task.FromResult(Cursor(query.Render(renderer)["_id"]["$in"].AsBsonArray.Select(id => new ApiRequestLog
                    { Id = id.AsString, StartedAt = DateTime.UnixEpoch.AddSeconds(1) }).ToArray())));
        var first = await ApiLogQueries.FirstPageAsync(logs.Object, filter, range, false, 30, "viewer", default);
        Assert.True(first.PreviewHasMore);
        Assert.Equal(first.PreviewKey, first.HistoryKey);
        Task<ApiLogQueries.HistoryPage> Total(string viewer) =>
            ApiLogQueries.TotalAsync(logs.Object, filter, range, false, 30, first.PreviewKey, viewer, default);
        Task<ApiLogQueries.HistoryPage> Page(int page, string key) =>
            ApiLogQueries.ContinueAsync(logs.Object, filter, range, false, page, 30, "viewer", key, default);
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => Total("another"));
        var counting = Total("viewer");
        var simultaneous = Total("viewer");
        var second = await Page(2, first.HistoryKey!);
        var third = await Page(3, first.HistoryKey!);
        Assert.Null(second.Total);
        Assert.True(second.PreviewHasMore);
        Assert.False(third.PreviewHasMore);
        Assert.Equal(ids.Take(90), first.Items.Concat(second.Items).Concat(third.Items).Select(i => i.Id));
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => Page(4, first.HistoryKey!));
        Assert.False(counting.IsCompleted);
        if (reordered) ids[42] += "a"; // 变更只落在第二页，不能仅核对首页。
        pending.SetResult(Cursor([new BsonDocument
        {
            { "total", 1039350 }, { "oldest", new BsonDateTime(1), upperOnly },
            { "ids", new BsonArray(ids.Take(30001).Select(id => new BsonArray { new BsonDateTime(1000), id })) }
        }]));
        var result = await counting;
        Assert.Equal(1039350, result.Total);
        Assert.Equal(reordered, result.ReplacePage);
        Assert.Equal(result.HistoryKey, (await simultaneous).HistoryKey);
        Assert.Equal(result.HistoryKey, (await Total("viewer")).HistoryKey);
        Assert.NotEqual(first.HistoryKey, result.HistoryKey);
        Assert.Equal(ids.Skip(90).Take(30), (await Page(4, result.HistoryKey!)).Items.Select(i => i.Id));
        Assert.Equal(1, previews);
        if (upperOnly)
        {
            Task<ApiLogQueries.HistoryPage> Refine(int ms, string viewer = "viewer", int days = 90) =>
                ApiLogQueries.FirstPageAsync(logs.Object, filter, new(DateTime.UnixEpoch.AddMilliseconds(ms),
                    DateTime.UnixEpoch.AddDays(days)), false, 30, viewer, default, previousKey: result.HistoryKey);
            foreach (var bound in new[] { 0, 1 })
            {
                var same = await Refine(bound);
                Assert.Equal(result.Total, same.Total);
                Assert.Equal(result.HistoryKey, same.PreviewKey);
                Assert.NotEqual(result.HistoryKey, same.HistoryKey);
                var page = await ApiLogQueries.ContinueAsync(logs.Object, filter,
                    new(DateTime.UnixEpoch.AddMilliseconds(bound), range.To), false, 2, 30, "viewer", same.HistoryKey!, default);
                Assert.Equal(ids.Skip(30).Take(30), page.Items.Select(i => i.Id));
            }
            Assert.Equal(1, previews);
            Assert.Null((await Refine(2)).Total); // 只差一毫秒也要重新查，不能拿窗口最早时间代替。
            Assert.Null((await Refine(0, "other")).Total);
            Assert.Null((await Refine(0, days: 91)).Total);
            Assert.Equal(4, previews);
        }
        Assert.Equal(1, scans);
    }

    [Theory]
    [InlineData(2, 2, 3, true)]
    [InlineData(4, 3, 3, true)]
    [InlineData(100, 3, 3, true)]
    [InlineData(100, 4, 3, false)]
    [InlineData(0, 0, 3, true)]
    [InlineData(100, 2, 3, false)]
    public void CandidateProofRequiresAFullWindowOrTheEntireResult(int total, int included, int take, bool valid)
    {
        var doc = new BsonDocument
        {
            { "total", total },
            { "ids", new BsonArray(new[] { 9, 8, 8, 7 }.Take(included).Select((ts, i) => new BsonArray { new BsonDateTime(ts), 4 - i })) }
        };
        Assert.Equal(valid, ApiLogQueries.VerifyCandidates(doc, take));
        if (valid)
        {
            var window = ApiLogQueries.ReadWindow(doc, take);
            Assert.Equal(total, window.Count);
            Assert.Equal(new[] { 4, 3, 2 }.Take(included), window.Keys.Select(k => k.Id.AsInt32));
        }
    }

    [Theory]
    [InlineData(false, false, null, null, true)]
    [InlineData(true, false, null, null, true)]
    [InlineData(false, true, null, null, false)]
    [InlineData(true, false, 0, 129600, true)]
    [InlineData(false, false, 0, 43200, true)]
    [InlineData(false, false, 0, 43199, false)]
    [InlineData(false, false, 0, 15, false)]
    [InlineData(false, false, 0, null, false)]
    [InlineData(false, false, null, 0, false)]
    [InlineData(false, true, 0, 129600, false)]
    public async Task RecentPreviewDoesNotCountAndTheFullRankingOnlyReloadsChangedRows(
        bool changed, bool filtered, int? startMinutes, int? endMinutes, bool reverseScan)
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        var serializer = BsonSerializer.LookupSerializer<ApiRequestLog>();
        var renderer = new RenderArgs<ApiRequestLog>(serializer, BsonSerializer.SerializerRegistry);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        logs.SetupGet(x => x.DocumentSerializer).Returns(serializer);
        var f = Builders<ApiRequestLog>.Filter;
        var filter = f.Ne(x => x.Status, "running") & f.Nin(x => x.Path, new[] { "/api/logs/api" });
        if (filtered) filter &= f.Eq(x => x.Method, "GET");
        static DateTime? At(int? minutes) => minutes.HasValue ? DateTime.UnixEpoch.AddMinutes(minutes.Value) : null;
        var range = new ApiLogQueries.TimeRange(At(startMinutes), At(endMinutes));
        var clock = new HistorySource(0) { Now = DateTimeOffset.UnixEpoch.AddDays(10) };
        var captured = clock.Now.UtcDateTime;
        var expected = new ApiLogQueries.OpenTime(range.To.HasValue ? null : captured, true).Apply(range.Apply(filter)).Render(renderer);
        if (!range.To.HasValue)
        {
            Assert.Equal(new BsonDateTime(captured), expected["StartedAt"]["$not"]["$gt"]);
            Assert.Equal(new BsonDateTime(captured), expected["EndedAt"]["$not"]["$gt"]);
            Assert.False(new ApiLogQueries.OpenTime(captured, false).Apply(filter).Render(renderer).Contains("EndedAt"));
        }
        else Assert.False(expected.Contains("EndedAt"));
        var ids = new BsonArray { "new", "old" };
        var exact = changed ? new BsonArray { "late", "new" } : ids;
        var calls = 0;
        logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
            .Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipeline, AggregateOptions options, CancellationToken _) =>
            {
                var stages = pipeline.Render(renderer).Documents;
                Assert.False(options.AllowDiskUse);
                if (++calls > 1)
                {
                    if (reverseScan) Assert.Equal(new BsonDocument("$natural", -1), options.Hint);
                    else Assert.Null(options.Hint);
                    Assert.Equal(expected, stages[0]["$match"]);
                    Assert.Equal(ApiLogQueries.RankIds(30001, true), stages[1]);
                    var keys = exact.Concat(Enumerable.Range(3, 498).Select(i => (BsonValue)$"older-{i}"));
                    return Task.FromResult(Cursor([Ranked(keys.Select((id, i) => Pair(id, -i)), 500)]));
                }
                Assert.Equal(new BsonDocument("$natural", -1), options.Hint);
                Assert.Equal(endMinutes.HasValue || !filtered ? 131072 : 2048, stages[0]["$limit"].ToInt32());
                Assert.Equal(expected, stages[1]["$match"]);
                Assert.Equal(filtered ? 2048 : 30001, stages[2]["$limit"].ToInt32());
                Assert.Equal(ApiLogQueries.PreviewPositions(), stages[3]);
                Assert.Equal(1500, stages[4]["$project"]["ids"]["$slice"][1].AsInt32);
                Assert.DoesNotContain(stages, s => s.Contains("$count"));
                return Task.FromResult(Cursor([new BsonDocument
                {
                    { "n", 3 }, { "ids", new BsonArray(new[] { "new", "old", "older" }
                        .Select((id, i) => new BsonArray { new BsonDateTime(-i), id })) }
                }]));
            });
        var reads = 0;
        logs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Returns((FilterDefinition<ApiRequestLog> query, FindOptions<ApiRequestLog, ApiRequestLog> options, CancellationToken _) =>
            {
                var selected = ++reads == 1 ? ids : exact;
                Assert.Equal(expected["StartedAt"], query.Render(renderer)["StartedAt"]);
                if (!range.To.HasValue) Assert.Equal(expected["EndedAt"], query.Render(renderer)["EndedAt"]);
                Assert.Equal(selected, query.Render(renderer)["_id"]["$in"]);
                Assert.Equal(ApiLogQueries.ListProjection(), options.Projection.Render(renderer).Document);
                return Task.FromResult(Cursor(selected.Select((id, i) => new ApiRequestLog { Id = id.AsString, StartedAt = DateTime.UnixEpoch.AddMilliseconds(-i) }).ToArray()));
            });
        var first = await ApiLogQueries.FirstPageAsync(logs.Object, filter, range, false, 2, "viewer", default, clock, excludeRunning: true);
        clock.Now = clock.Now.AddMinutes(1);
        Assert.Null(first.Total);
        Assert.NotNull(first.PreviewKey);
        Assert.Equal(1, calls);
        Assert.Equal("new", first.Items[0].Id);
        var total = await ApiLogQueries.TotalAsync(logs.Object, filter, range, false, 2, first.PreviewKey, "viewer", default);
        Assert.Equal(500, total.Total);
        Assert.NotNull(total.HistoryKey);
        Assert.Equal(changed, total.ReplacePage);
        if (changed) Assert.Equal("late", total.Items[0].Id);
        else Assert.Empty(total.Items);
        Assert.Equal(changed ? 2 : 1, reads);
        var retry = await ApiLogQueries.TotalAsync(logs.Object, filter, range, false, 2, first.PreviewKey, "viewer", default);
        Assert.Equal(total.HistoryKey, retry.HistoryKey);
        Assert.Equal(total.Total, retry.Total);
        clock.Now = clock.Now.AddMinutes(1);
        var again = await ApiLogQueries.ContinueAsync(logs.Object, filter, range, false, 1, 2, "viewer", total.HistoryKey!, default);
        Assert.Equal(exact.Select(x => x.AsString), again.Items.Select(x => x.Id));
        Assert.Equal(2, calls);
    }

    [Theory]
    [InlineData(false, 0)]
    [InlineData(false, 3)]
    [InlineData(true, 2)]
    [InlineData(true, 3)]
    public async Task HistoricalOrSparseFirstPageCountsAndRanksTogether(bool dated, int returned)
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
                if (++calls == 1) return Task.FromResult(Cursor<BsonDocument>([]));
                var stages = pipeline.Render(renderer).Documents;
                Assert.False(options.AllowDiskUse);
                Assert.Null(options.Hint);
                Assert.Equal(expected, stages[0]["$match"]);
                Assert.Equal(ApiLogQueries.RankIds(30001, true), stages[1]);
                if (returned == 0) return Task.FromResult(Cursor<BsonDocument>([]));
                var keys = Enumerable.Range(1, returned).Select(i => Pair($"row-{i}", 100 - i));
                return Task.FromResult(Cursor([Ranked(keys, returned)]));
            });
        logs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
            .Callback<FilterDefinition<ApiRequestLog>, FindOptions<ApiRequestLog, ApiRequestLog>, CancellationToken>(
                (query, _, _) => Assert.Equal(new BsonArray { "row-1", "row-2" }, query.Render(renderer)["_id"]["$in"]))
            .ReturnsAsync(Cursor([new ApiRequestLog { Id = "row-1", StartedAt = DateTime.UnixEpoch.AddMilliseconds(99) },
                new ApiRequestLog { Id = "row-2", StartedAt = DateTime.UnixEpoch.AddMilliseconds(98) }]));
        var first = await ApiLogQueries.FirstPageAsync(logs.Object, filter, range, false, 2, "viewer", default);
        Assert.Null(first.PreviewKey);
        Assert.Equal(2, calls);
        Assert.Equal(returned, first.Total);
        Assert.Equal(returned > 2, first.HistoryKey != null);
    }

    [Fact]
    public async Task LegacyCountRequestKeepsAllFilters()
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
        var renderer = new RenderArgs<ApiRequestLog>(BsonSerializer.LookupSerializer<ApiRequestLog>(), BsonSerializer.SerializerRegistry);
        var filter = Builders<ApiRequestLog>.Filter.Eq(x => x.StatusCode, 503);
        var range = new ApiLogQueries.TimeRange(DateTime.UnixEpoch, DateTime.UnixEpoch.AddDays(30));
        var expected = range.Apply(filter).Render(renderer);
        logs.Setup(x => x.CountDocumentsAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                It.IsAny<CountOptions>(), It.IsAny<CancellationToken>()))
            .Callback<FilterDefinition<ApiRequestLog>, CountOptions, CancellationToken>((query, options, _) =>
            {
                Assert.Equal(expected, query.Render(renderer));
                Assert.Null(options.Limit);
                Assert.Null(options.Skip);
            }).ReturnsAsync(1039350);
        var total = await ApiLogQueries.TotalAsync(logs.Object, filter, range, false, 2, null, "viewer", default);
        Assert.Equal(1039350, total.Total);
        Assert.Empty(total.Items);
        Assert.False(total.ReplacePage);
    }

    private static BsonArray Pair(BsonValue id, long time) => [id, new BsonDateTime(time)];

    private static BsonDocument Ranked(IEnumerable<BsonArray> keys, long total) =>
        new() { { "total", total }, { "ids", new BsonArray(keys) } };

    [Fact]
    public void MongoDefinesTheOrderAndKeepsOriginalTypesAndUndatedKeys()
    {
        var stage = ApiLogQueries.RankIds(30001, true)["$group"];
        Assert.Equal(1, stage["total"]["$sum"].ToInt32());
        var top = stage["ids"]["$topN"];
        Assert.Equal(30001, top["n"].ToInt32());
        Assert.Equal(new BsonDocument { { "StartedAt", -1 }, { "_id", -1 } }, top["sortBy"]);
        Assert.Equal(new BsonArray { "$_id", "$StartedAt" }, top["output"]);
        BsonValue[] ids = [new BsonObjectId(new ObjectId("507f1f77bcf86cd799439011")),
            "ffffffffffffffffffffffffffffffff", "ABCDEF0123456789ABCDEF0123456789", "00000000000000000000000000000000"];
        var ranked = Ranked(ids.Select(id => Pair(id, 42)).Append(new BsonArray { "undated", BsonNull.Value }), 5);
        var (keys, count, bytes) = ApiLogQueries.ReadWindow(ranked, 30001);
        Assert.Equal(5, count);
        Assert.Equal(ids.Append("undated"), keys.Select(k => k.Id));
        Assert.Equal(42, keys[0].Time);
        Assert.Null(keys[^1].Time);
        Assert.Null(keys[1].Original);
        Assert.NotNull(keys[2].Original);
        Assert.True(bytes > 5 * 32);
        Assert.Throws<ApiLogQueries.HistoryExpiredException>(() => ApiLogQueries.ReadWindow(Ranked([Pair("a", 1)], 5), 3));
    }

    [Fact]
    public async Task EqualTimeLegacyIdsUseMongoBinaryStringOrderAcrossPages()
    {
        var source = new HistorySource(0);
        // UTF-8 字节降序。补充平面字符排在 BMP 私用区之前，大小写与标点按字节比较。
        source.Ids.AddRange(["\U00010000", "\uE000"]);
        source.Ids.AddRange(Enumerable.Range(1, 26).Reverse().Select(i => $"z-{i:D2}"));
        source.Ids.AddRange(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "a_1", "a-1",
            "_", "Z", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "11111111111111111111111111111111"]);
        var first = await source.Start();
        var second = await source.Page(first.HistoryKey!, 2);
        Assert.Equal(source.Ids, first.Items.Concat(second.Items).Select(row => row.Id));
        Assert.Equal(1, source.Scans);
    }

    [Theory]
    [InlineData(10)]
    [InlineData(30)]
    [InlineData(187)]
    [InlineData(200)]
    public void RankingReservesOnlyWholePagesWithinKeyBudget(int size)
    {
        var capacity = ApiLogQueries.WindowSize(size);
        Assert.Equal(0, capacity % size);
        Assert.InRange(capacity, 30_001 - size, 30_000);
        Assert.True((capacity + 1) * ApiLogQueries.Position.From("ffffffffffffffffffffffffffffffff",
            new BsonDateTime(42)).Bytes <= 1024 * 1024);
    }

    [Fact]
    public async Task CancellationDisposesTheRankCursorAndNeverReturnsAPartialTotal()
    {
        using var stop = new CancellationTokenSource();
        var source = new HistorySource(1000) { OnBatch = stop.Cancel };
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => source.Start(stop.Token));
        Assert.Equal(1, source.Disposed);
        Assert.Equal(0, source.Reads);
        source.OnBatch = null;
        Assert.Equal(1000, (await source.Start()).Total);
        Assert.Equal(2, source.Disposed);
    }

    [Fact]
    public async Task HistoricalNavigationFreezesTotalAndReadsOnlyPageKeysAcrossTiesAndNewWrites()
    {
        var data = new HistorySource(1837);
        var first = await data.Start();
        Assert.Equal(1837, first.Total);
        var key = Assert.IsType<string>(first.HistoryKey);
        var expected = data.Ids.ToArray();
        // 后写入的记录排在首页之前，重新按偏移定位会导致第二页重复。
        data.Ids.Insert(0, "newer");
        var seen = first.Items.Select(row => row.Id).ToList();
        for (var page = 2; page <= 62; page++)
        {
            var result = await data.Page(key, page);
            Assert.Equal(1837, result.Total);
            Assert.Equal(key, result.HistoryKey);
            Assert.Equal(1, data.Scans);
            seen.AddRange(result.Items.Select(row => row.Id));
        }
        Assert.Equal(expected, seen);
        Assert.Equal(expected.Length, seen.Distinct().Count());
        Assert.Equal(expected.Skip(570).Take(30), (await data.Page(key, 20)).Items.Select(row => row.Id));
        Assert.Equal(expected.Take(30), (await data.Page(key, 1)).Items.Select(row => row.Id));
        Assert.Equal(1, data.Scans);
        Assert.Equal(1838, (await data.Start()).Total);
        Assert.Equal(2, data.Scans);
    }

    [Fact]
    public async Task MixedLegacyAndStringIdsRetainTheirBsonTypesAcrossTheBoundary()
    {
        var source = new HistorySource(637)
        {
            StoreId = id => int.Parse(id) >= 37
                ? new BsonObjectId(new ObjectId(id.PadLeft(24, '0')))
                : new BsonString(id)
        };
        var first = await source.Start();
        Assert.Equal(source.StoreId(source.Ids[0]).ToString(), first.Items[0].Id);
        var secondBlock = await source.Page(first.HistoryKey!, 21);
        Assert.Equal(637, secondBlock.Total);
        Assert.Equal(source.Ids.Skip(600).Take(30).Select(id => source.StoreId(id).ToString()),
            secondBlock.Items.Select(row => row.Id));
        Assert.Equal(1, source.Scans);
    }

    [Fact]
    public async Task AllBlocksShareActivityButCannotExtendTheOriginalAbsoluteDeadline()
    {
        var source = new HistorySource(670);
        var first = await source.Start();
        var key = first.HistoryKey!;
        await source.Page(key, 21);
        source.Now = source.Now.AddMinutes(8);
        await source.Page(key, 22);
        source.Now = source.Now.AddMinutes(8);
        Assert.Equal(first.Items.Select(row => row.Id), (await source.Page(key, 1)).Items.Select(row => row.Id));
        source.Now = source.Now.AddMinutes(8);
        await source.Page(key, 21);
        source.Now = source.Now.AddMinutes(6);
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(key, 22));
        Assert.Equal(1, source.Scans);
    }

    [Fact]
    public async Task RetryCanRebuildAnEvictedResultOnlyWhileItsOriginalPreviewIsLive()
    {
        var source = new HistorySource(100) { Preview = true };
        var preview = (await source.Start()).PreviewKey!;
        var first = await source.Total(preview);
        // 64 个缓存槽。持续访问预览，使已完成的窗口先淘汰。
        await source.Page(preview, 2);
        for (var i = 0; i < 63; i++) await source.Start();
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(first.HistoryKey!, 2));
        Assert.Equal(1, source.Scans);
        var rebuilt = await source.Total(preview);
        Assert.NotEqual(first.HistoryKey, rebuilt.HistoryKey);
        Assert.Equal(first.Total, rebuilt.Total);
        Assert.Equal(rebuilt.HistoryKey, (await source.Total(preview)).HistoryKey);
        Assert.Equal(2, source.Scans);
        source.Now = source.Now.AddMinutes(11);
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Total(preview));
        Assert.Equal(2, source.Scans);
    }

    [Fact]
    public async Task IdleQueryExpiresBeforeReadingOrScanningAnotherPage()
    {
        var source = new HistorySource(650);
        var key = (await source.Start()).HistoryKey!;
        source.Now = source.Now.AddMinutes(10);
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(key, 2));
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(key, 21));
        Assert.Equal(1, source.Scans);
        Assert.Equal(1, source.Reads);
    }

    [Fact]
    public async Task PaginationRejectsOtherUsersFiltersSizesDatabasesAndExpiredKeysWithoutOffsetFallback()
    {
        var source = new HistorySource(150);
        var key = (await source.Start()).HistoryKey!;
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(key, 2, viewer: "someone"));
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(key, 2, size: 25));
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(key, 2, shift: 1));
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(Guid.NewGuid().ToString("N"), 1));
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => new HistorySource(150).Page(key, 2));
        Assert.Equal(1, source.Scans);
        Assert.Equal(1, source.Reads);
    }

    [Theory]
    [InlineData(600)]
    [InlineData(601)]
    public async Task ExactBlockBoundariesDoNotDropOrDuplicateTheLookahead(int count)
    {
        var source = new HistorySource(count);
        var first = await source.Start();
        var lastFull = await source.Page(first.HistoryKey!, 20);
        Assert.Equal(source.Ids.Skip(570).Take(30), lastFull.Items.Select(r => r.Id));
        Assert.Equal(count, lastFull.Total);
        Assert.Equal(1, source.Scans);
        if (count > 600)
        {
            var last = await source.Page(first.HistoryKey!, 21);
            Assert.Equal(source.Ids[600], Assert.Single(last.Items).Id);
            Assert.Equal(count, last.Total);
            Assert.Equal(1, source.Scans);
        }
    }

    [Fact]
    public async Task DuplicateRankKeysCannotCreateAContinuablePage()
    {
        var source = new HistorySource(500);
        source.Ids[30] = source.Ids[29];
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Start());
        Assert.Equal(0, source.Reads);
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("reordered")]
    [InlineData("changedTime")]
    public async Task ChangedPageNeverSilentlyReturnsAPartialOrDifferentResult(string mutation)
    {
        var source = new HistorySource(90);
        var key = (await source.Start()).HistoryKey!;
        if (mutation == "missing") source.Ids.RemoveAt(32);
        if (mutation == "reordered") source.ReverseRows = true;
        if (mutation == "changedTime") source.ShiftTime = true;
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(key, 2));
        Assert.Equal(1, source.Scans);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task LaterPagesKeepTheirOriginalPositionsOrExpireWhenSelectedRowsDisappear(bool outsidePage)
    {
        var source = new HistorySource(640);
        var key = (await source.Start()).HistoryKey!;
        source.Ids.RemoveAt(outsidePage ? 632 : 600);
        if (outsidePage)
        {
            Assert.Equal(640, (await source.Page(key, 21)).Total);
            await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(key, 22));
        }
        else await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(key, 21));
        Assert.Equal(1, source.Scans);
        Assert.Equal(outsidePage ? 3 : 2, source.Reads);
    }

    [Theory]
    [InlineData(30000)]
    [InlineData(30001)]
    [InlineData(30047)]
    public async Task OnlyTheActualWindowEndCanStartAnotherRank(int count)
    {
        var source = new HistorySource(count);
        var key = (await source.Start()).HistoryKey!;
        var lastFull = await source.Page(key, 1000);
        Assert.Equal(source.Ids.Skip(29970).Take(30), lastFull.Items.Select(r => r.Id));
        Assert.Equal(1, source.Scans);
        if (count == 30000) return;
        source.Ids.Insert(0, "newer");
        var next = await source.Page(key, 1001);
        Assert.Equal(count, next.Total);
        Assert.Equal(source.Ids.Skip(30001).Take(30), next.Items.Select(r => r.Id));
        Assert.Equal(lastFull.Items.Select(r => r.Id), (await source.Page(key, 1000)).Items.Select(r => r.Id));
        Assert.Equal(next.Items.Select(r => r.Id), (await source.Page(key, 1001)).Items.Select(r => r.Id));
        Assert.Equal(count > 30001 ? 2 : 1, source.Scans);
    }

    [Theory]
    [InlineData(30000)]
    [InlineData(30032)]
    public async Task NextWindowChecksBothBoundaryAndRemainingCount(int removed)
    {
        var source = new HistorySource(30040);
        var key = (await source.Start()).HistoryKey!;
        source.Ids.RemoveAt(removed);
        await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => source.Page(key, 1001));
        Assert.Equal(2, source.Scans);
        Assert.Equal(1, source.Reads);
    }

    [Fact]
    public async Task ConcurrentBroadPreviewsShareOnlyAnExactReadStartedAfterBothOpened()
    {
        var source = new HistorySource(30040) { Preview = true, Broad = true };
        var first = await source.Start();
        var overlapping = await source.Start();
        Assert.NotEqual(first.PreviewKey, overlapping.PreviewKey);
        var a = await source.Total(first.PreviewKey!);
        var b = await source.Total(overlapping.PreviewKey!);
        Assert.Equal(30040, a.Total);
        Assert.Equal(a.HistoryKey, b.HistoryKey);
        Assert.Equal(1, source.Scans);

        // 后续刷新只能缩短预览，新增、删除和同一时间的补写必须重新计算。
        source.Ids.RemoveAt(25000);
        source.Ids.Insert(0, "newer");
        source.Ids.Insert(31, "tied");
        var fresh = await source.Start();
        Assert.Equal(new[] { 30001, 30001, 2048 }, source.PreviewLimits);
        Assert.Null(fresh.Total);
        var c = await source.Total(fresh.PreviewKey!);
        Assert.NotEqual(a.HistoryKey, c.HistoryKey);
        Assert.Equal(30041, c.Total);
        Assert.Equal(2, source.Scans);
        var second = await source.Page(c.HistoryKey!, 2);
        Assert.Equal(source.Ids.Take(60), fresh.Items.Concat(second.Items).Select(x => x.Id));
        Assert.Equal(source.Ids.Skip(600).Take(30), (await source.Page(c.HistoryKey!, 21)).Items.Select(x => x.Id));
        Assert.Equal(2, source.Scans);

        source.Now = source.Now.AddMinutes(11);
        await source.Start();
        Assert.Equal(30001, source.PreviewLimits[^1]);
    }

    [Fact]
    public async Task DeletedCandidatesCannotTurnAPreviousBoundaryIntoACountOrAnIncompletePage()
    {
        var source = new HistorySource(30040) { Preview = true, Broad = true };
        var first = await source.Start();
        await source.Total(first.PreviewKey!);
        var refresh = await source.Start();
        source.Ids.RemoveRange(80, 90);
        source.Insufficient = true;
        var result = await source.Total(refresh.PreviewKey!);
        Assert.Equal(29950, result.Total);
        Assert.Equal(3, source.Scans);
        Assert.Equal(source.Ids.Skip(60).Take(30), (await source.Page(result.HistoryKey!, 3)).Items.Select(r => r.Id));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WideRefreshReadsThePageByIdThenReplacesThePreviewAfterALateWrite(bool deleteFirst)
    {
        var source = new HistorySource(30040)
        {
            Preview = true, Broad = true, Wide = true, Now = DateTimeOffset.UnixEpoch.AddDays(2)
        };
        var original = await source.Total((await source.Start()).PreviewKey!);
        var head = source.Ids[0];
        if (deleteFirst) source.Ids.RemoveAt(0);
        source.Ids.Insert(0, "newer");
        var fresh = await source.Start();
        Assert.Equal(deleteFirst ? 2 : 1, source.PreviewLimits.Count);
        Assert.Null(fresh.Total);
        Assert.NotEqual(original.HistoryKey, fresh.HistoryKey);
        Assert.Equal(deleteFirst ? "newer" : head, fresh.Items[0].Id);
        var exact = await source.Total(fresh.PreviewKey!);
        Assert.Equal(deleteFirst ? 30040 : 30041, exact.Total);
        Assert.Equal(!deleteFirst, exact.ReplacePage);
        var first = exact.ReplacePage ? exact.Items : fresh.Items;
        var second = await source.Page(exact.HistoryKey!, 2);
        Assert.Equal(source.Ids.Take(60), first.Concat(second.Items).Select(r => r.Id));
        Assert.Equal(2, source.Scans);
    }

    private static BsonDocument StoreStats(long n, long writes, long changes = 0)
    {
        BsonDocument Tree(string id, long count) => new()
        {
            { "uri", id },
            { "cursor", new BsonDocument
            {
                { "insert calls", count }, { "modify", 0 }, { "update calls", 0 }, { "remove calls", 0 },
                { "truncate calls", 0 }, { "bulk loaded cursor insert calls", 0 }
            } }
        };
        return new BsonDocument
        {
            { "latencyStats", new BsonDocument("writes", new BsonDocument("ops", writes)) },
            { "storageStats", new BsonDocument
            {
                { "capped", false }, { "count", 1_100_000L + n }, { "size", 4_000_000_000L + n * 123 },
                { "wiredTiger", Tree("data", n + changes) },
                { "indexDetails", new BsonDocument("_id_", Tree("index", n)) }
            } }
        };
    }

    [Fact]
    public void ProbeBudgetPreservesCallerCancellationAndTheRemainingRequestLimit()
    {
        var limit = ApiLogQueries.RequestLimit;
        Assert.Equal(TimeSpan.FromSeconds(1), ApiLogQueries.ProbeBudget(TimeSpan.Zero, default));
        Assert.Equal(TimeSpan.FromMilliseconds(1), ApiLogQueries.ProbeBudget(limit - TimeSpan.FromMilliseconds(1), default));
        Assert.Throws<OperationCanceledException>(() => ApiLogQueries.ProbeBudget(limit - TimeSpan.FromTicks(1), default));
        Assert.Throws<OperationCanceledException>(() => ApiLogQueries.ProbeBudget(limit, default));
        var cancelled = new CancellationToken(true);
        var failure = Assert.Throws<OperationCanceledException>(() => ApiLogQueries.ProbeBudget(TimeSpan.Zero, cancelled));
        Assert.Equal(cancelled, failure.CancellationToken);
    }

    [Fact]
    public void OnlyAnObservedAppendMayUseTheBoundedRead()
    {
        var process = ObjectId.GenerateNewId();
        var stamp = ApiLogQueries.ParseStamp(StoreStats(0, 11), process)!;
        var next = ApiLogQueries.ParseStamp(StoreStats(2, 13), process)!;
        Assert.Equal(2, stamp.AppendLength(next));
        var bytes = stamp with { InsertBytes = 500 };
        var extraCommand = next with { Writes = 14, InsertBytes = 754 };
        Assert.Equal(2, bytes.AppendLength(extraCommand));
        Assert.Null(bytes.AppendLength(extraCommand with { InsertBytes = 755 }));
        Assert.Null(bytes.AppendLength(extraCommand with { Mutations = 1 }));
        Assert.Null(bytes.AppendLength(extraCommand with { Writes = 12 }));
        Assert.Null(bytes.AppendLength(extraCommand with { Inserts = 3 }));
        Assert.Equal(0, stamp.AppendLength(stamp));
        Assert.Null(stamp.AppendLength(next with { Writes = 14 }));
        Assert.Null(stamp.AppendLength(next with { Inserts = 3 })); // 替换可以是表 insert，但没有新主键
        Assert.Null(stamp.AppendLength(next with { Keys = 1 }));
        Assert.Null(stamp.AppendLength(next with { Mutations = 1 }));
        Assert.Null(stamp.AppendLength(next with { Index = "new" }));
        Assert.Null(stamp.AppendLength(next with { Table = "other" }));
        Assert.Null(stamp.AppendLength(next with { Process = ObjectId.GenerateNewId() }));
        Assert.Null(stamp.AppendLength(next with { Bytes = 0 }));
        Assert.Null(next.AppendLength(stamp));
        Assert.Null(stamp.AppendLength(ApiLogQueries.ParseStamp(StoreStats(2049, 2060), process)!));
        var replaced = StoreStats(0, 11);
        replaced["storageStats"]["wiredTiger"]["cursor"]["remove calls"] = 1L;
        Assert.Null(stamp.AppendLength(ApiLogQueries.ParseStamp(replaced, process)!));
        replaced["storageStats"]["wiredTiger"]["cursor"].AsBsonDocument.Remove("remove calls");
        Assert.Null(ApiLogQueries.ParseStamp(replaced, process));
        Assert.Null(ApiLogQueries.ParseStamp(new BsonDocument(), process));
        var tail = new List<BsonDocument>
        {
            new() { { "_id", "new" }, { "bytes", 123 } },
            new() { { "_id", "old" }, { "bytes", 500 } }
        };
        Assert.True(ApiLogQueries.TailMatches(tail, "old", 1, 123));
        Assert.False(ApiLogQueries.TailMatches(tail, "old", 1, 122));
        Assert.False(ApiLogQueries.TailMatches(tail, "other", 1, 123));
        Assert.False(ApiLogQueries.TailMatches(tail, "old", 2, 123));
    }

    [Fact]
    public void LongerDeploymentTailsStillRequireMatchingPrimaryInsertsAndNoMutations()
    {
        var process = ObjectId.GenerateNewId();
        var before = ApiLogQueries.ParseStamp(StoreStats(0, 11), process)!;
        ApiLogQueries.WriteStamp Append(int n) => ApiLogQueries.ParseStamp(StoreStats(n, 11 + n), process)!;
        var next = Append(2432);
        Assert.Null(before.AppendLength(next));
        Assert.Equal(2432, before.AppendLength(next, restoring: true));
        Assert.Equal(8192, before.AppendLength(Append(8192), restoring: true));
        Assert.Null(before.AppendLength(Append(8193), restoring: true));
        Assert.Null(before.AppendLength(next with { Keys = next.Keys - 1 }, restoring: true));
        Assert.Null(before.AppendLength(next with { Mutations = 1 }, restoring: true));
    }

    [Fact]
    public void ExtraTableWritesRequireOneRemovalEachFromTheSameTrackedIndex()
    {
        var process = ObjectId.GenerateNewId();
        var before = ApiLogQueries.ParseStamp(StoreStats(0, 11), process)! with { Running = new("idx", 10, 10) };
        var next = ApiLogQueries.ParseStamp(StoreStats(2, 14, 1), process)! with { Running = new("idx", 11, 11) };
        Assert.Equal(2, before.AppendLength(next, true));
        Assert.Equal(2, before.AppendLength(next with { Running = new("idx", 12, 11) }, true));
        Assert.Null(before.AppendLength(next with { Running = new("idx", 13, 11) }, true));
        Assert.Null(before.AppendLength(next));
        Assert.Null(before.AppendLength(next with { Running = new("other", 11, 11) }, true));
        Assert.Null(before.AppendLength(next with { Inserts = 4, Writes = 15 }, true));
        Assert.Null(before.AppendLength(next with { Running = new("idx", 11, 10) }, true));
        Assert.Null(before.AppendLength(next with { Running = null }, true));
        Assert.Null(before.AppendLength(next with { Mutations = 1 }, true));
        // 看门狗的零命中写入可以与一条进行中请求的完整替换同时发生。
        var tracked = before with { InsertBytes = 800 };
        var extra = next with { InsertBytes = 1200, Writes = 15 };
        Assert.Equal(2, tracked.AppendLength(extra, true));
        Assert.Null(tracked.AppendLength(extra with { InsertBytes = 1058 }, true));
        Assert.Null(tracked.AppendLength(extra with { Mutations = 1 }, true));
        Assert.Null(tracked.AppendLength(extra with { Running = before.Running }, true));
        Assert.Null(tracked.AppendLength(extra, false));
    }

    [Fact]
    public void ResumeCookiePreservesRunningCompletionAndExtraWriteEvidence()
    {
        var provider = new EphemeralDataProtectionProvider();
        var context = new DefaultHttpContext();
        var stamp = ApiLogQueries.ParseStamp(StoreStats(0, 11), ObjectId.GenerateNewId())! with
        {
            Running = new("running-index", 10, 9), InsertBytes = 800
        };
        new ApiLogQueries.ResumeCache(provider, context).Write(
            new BsonDocument("stamp", stamp.ToBsonDocument()), DateTimeOffset.UtcNow.AddMinutes(1));
        var next = new DefaultHttpContext();
        next.Request.Headers.Cookie = Assert.Single(context.Response.Headers.SetCookie)!.Split(';')[0];
        var doc = new ApiLogQueries.ResumeCache(provider, next).Read()!;
        var restored = BsonSerializer.Deserialize<ApiLogQueries.WriteStamp>(doc["stamp"].AsBsonDocument);
        Assert.Equal(stamp.Running, restored.Running);
        Assert.Equal(stamp.InsertBytes, restored.InsertBytes);
        Assert.Equal(stamp, restored);
        // 原进行中记录完成，另有一次零命中写入，无新记录。两项证据缺一不可。
        var after = stamp with
        {
            Writes = 13, Inserts = stamp.Inserts + 1, Bytes = stamp.Bytes + 70, InsertBytes = 1200,
            Running = new("running-index", 10, 10)
        };
        Assert.Equal(0, restored.AppendLength(after, trackedRunning: true, active: 1));
        Assert.Null(restored.AppendLength(after with { InsertBytes = 870 }, trackedRunning: true, active: 1));
        Assert.Null(restored.AppendLength(after with { Running = stamp.Running }, trackedRunning: true, active: 1));
    }

    [Fact]
    public void SlowRequestAlreadyRunningAtTheStartMustBeAccountedForSeparatelyFromTheTail()
    {
        var before = ApiLogQueries.ParseStamp(StoreStats(0, 11), ObjectId.GenerateNewId())! with
            { Running = new("idx", 10, 9) };
        var after = before with
        {
            Writes = 12, Inserts = before.Inserts + 1, Bytes = before.Bytes + 70, Running = new("idx", 10, 10)
        };
        Assert.Null(before.AppendLength(after, true));
        Assert.Equal(0, before.AppendLength(after, true, 1));
        Assert.Null(before.AppendLength(after with { Running = new("idx", 10, 9) }, true, 1));
        var old = new BsonArray { "slow" };
        var edge = new BsonDocument("_id", "edge");
        Assert.True(ApiLogQueries.RunningMatches(old, new BsonArray(), -1, [edge], 1));
        Assert.False(ApiLogQueries.RunningMatches(old, new BsonArray(), -1, [edge], 0));
        var finished = new BsonDocument { { "_id", "slow" }, { "bytes", 150 } };
        Assert.Null(ApiLogQueries.ActiveByteDelta(old, 80, []));
        Assert.Null(ApiLogQueries.ActiveByteDelta(new BsonArray { "other" }, 80, [finished]));
        var changed = ApiLogQueries.ActiveByteDelta(old, 80, [finished]);
        Assert.Equal(70, changed);
        Assert.False(ApiLogQueries.TailMatches([edge], "edge", 0, after.Bytes - before.Bytes));
        Assert.True(ApiLogQueries.TailMatches([edge], "edge", 0, after.Bytes - before.Bytes - changed!.Value));
    }

    [Fact]
    public void OnlyAFullRangeNonMultikeyPlanCanCertifyRunningTransitions()
    {
        static BsonArray Range() => new() { "[MinKey, MaxKey]" };
        var scan = new BsonDocument
        {
            { "stage", "IXSCAN" }, { "indexName", "idx_api_request_logs_running_deadline" },
            { "isMultiKey", false }, { "isPartial", true },
            { "indexBounds", new BsonDocument { { "Status", Range() }, { "EndedAt", Range() }, { "StartedAt", Range() } } }
        };
        var plan = new BsonDocument { { "stage", "LIMIT" }, { "inputStage", scan } };
        var stats = new BsonDocument { { "executionSuccess", true }, { "nReturned", 0L }, { "totalKeysExamined", 0L } };
        var explain = new BsonDocument
        {
            { "executionStats", stats }, { "queryPlanner", new BsonDocument("winningPlan", plan) }
        };
        Assert.Equal(0, ApiLogQueries.RunningIndexProbe(explain));
        stats["nReturned"] = 1;
        Assert.Null(ApiLogQueries.RunningIndexProbe(explain));
        stats["totalKeysExamined"] = 1;
        Assert.Equal(1, ApiLogQueries.RunningIndexProbe(explain));
        stats["nReturned"] = stats["totalKeysExamined"] = 0;
        scan["isMultiKey"] = true;
        Assert.Null(ApiLogQueries.RunningIndexProbe(explain));
        scan["isMultiKey"] = false;
        scan["indexBounds"]["EndedAt"] = new BsonArray { "[0, 1]" };
        Assert.Null(ApiLogQueries.RunningIndexProbe(explain));
        Assert.Null(ApiLogQueries.RunningIndexProbe(new BsonDocument()));
    }

    [Fact]
    public void RunningMembershipIsBoundedAndMustMatchByIdEvenWithTheSameCount()
    {
        static BsonDocument Row(string id, string status = "running") => new() { { "_id", id }, { "Status", status } };
        var saved = ApiLogQueries.RunningKeys([Row("z"), Row("b")])!;
        Assert.True(saved.Equals(ApiLogQueries.RunningKeys([Row("b"), Row("z")])));
        Assert.False(saved.Equals(ApiLogQueries.RunningKeys([Row("z"), Row("c")])));
        Assert.False(saved.Equals(new BsonArray()));
        Assert.Null(ApiLogQueries.RunningKeys([Row("z"), Row("z")]));
        Assert.Null(ApiLogQueries.RunningKeys([Row("z", "completed")]));
        Assert.Null(ApiLogQueries.RunningKeys(Enumerable.Range(0, 65).Select(i => Row(i.ToString())).ToList()));
        var extra = new BsonArray { "b", "c", "z" };
        Assert.True(ApiLogQueries.RunningMatches(saved, extra, 1, [Row("c"), Row("edge")]));
        Assert.False(ApiLogQueries.RunningMatches(saved, extra, 0, [Row("c"), Row("edge")]));
        Assert.False(ApiLogQueries.RunningMatches(saved, extra, 1, [Row("x"), Row("c")]));
        Assert.False(ApiLogQueries.RunningMatches(saved, new BsonArray { "b", "c" }, 0, [Row("c"), Row("edge")]));
        Assert.False(ApiLogQueries.RunningMatches(saved, null, 0, [Row("edge")]));
    }

    [Fact]
    public void IncompleteFutureKeysOnlyPreventReuseAndDoNotEnterTheVisibleTotal()
    {
        var later = new BsonDocument { { "_id", false }, { "total", 1 }, { "ids", new BsonArray() } };
        var now = new BsonDocument { { "_id", true }, { "total", 30_001 } };
        Assert.Null(ApiLogQueries.VisibleGroup([later]));
        var result = ApiLogQueries.VisibleGroup([now, later])!;
        Assert.Equal(30_001, result["total"].ToInt32());
        Assert.False(result.Contains("deferred"));
        Assert.Empty(ApiLogQueries.VisibleGroup([now])!["deferred"].AsBsonArray);
    }

    [Fact]
    public void IncrementKeepsStableTieOrderAndCountsOlderRowsOutsideTheWindow()
    {
        static ApiLogQueries.Position Key(string id) => ApiLogQueries.Position.From(id, new BsonDateTime(1000));
        static BsonDocument Added(BsonValue id, long ms) => new() { { "_id", id }, { "StartedAt", new BsonDateTime(ms) } };
        ApiLogQueries.Position[] before = [Key("f"), Key("c"), Key("b")];
        var result = ApiLogQueries.MergeAdditions(before, 25,
            [Added("a", 2000), Added("d", 1000), Added("x", 10)], 3)!.Value;
        Assert.Equal(28, result.Count);
        Assert.Equal(new[] { "a", "f", "d" }, result.Keys.Select(p => p.Id.AsString));
        Assert.Equal(new[] { "f", "c", "b" }, before.Select(p => p.Id.AsString));
        Assert.Null(ApiLogQueries.MergeAdditions(before, 25, [Added("b", 1000)], 3));
        Assert.Null(ApiLogQueries.MergeAdditions(before, 25, [Added(ObjectId.GenerateNewId(), 1000)], 3));
        Assert.Null(ApiLogQueries.MergeAdditions(before, 25, [Added("非", 1000)], 3));
        Assert.Null(ApiLogQueries.MergeAdditions(before, 25, [new BsonDocument("_id", "x")], 3));
    }

    [Fact]
    public void OnlyVerifiedOptionsAdvanceAndRunningOnlyValuesDisappearOnReplacement()
    {
        var cache = new ApiLogQueries.MetadataCache();
        var stamp = ApiLogQueries.ParseStamp(StoreStats(0, 40), ObjectId.GenerateNewId())!;
        var next = stamp with { Records = stamp.Records + 1 };
        var completed = new BsonDocument("AppName", new BsonArray { "only excluded" });
        var all = new BsonDocument("AppName", new BsonArray { "only excluded", "temporary" });
        cache.Publish(all, stamp, completed);
        cache.Advance(next, next, [new BsonDocument("AppName", "unrelated")], false);
        Assert.Same(all, cache.Filters);
        cache.Advance(stamp, next, [
            new BsonDocument { { "Status", "running" }, { "AppName", "still running" } },
            new BsonDocument { { "ClientType", " desktop " }, { "AppName", " late " } }
        ], false);
        var before = cache.Filters!;
        Assert.Equal(new[] { "only excluded", "temporary", "still running", "late" }, before["AppName"].AsBsonArray.Select(v => v.AsString));
        cache.Advance(next, next with { Writes = next.Writes + 1 }, [
            new BsonDocument { { "Status", "completed" }, { "AppName", "final" }, { "ClientType", "DESKTOP" } },
            new BsonDocument { { "Status", "running" }, { "AppName", "still running" } }
        ], true);
        Assert.Equal(new[] { "only excluded", "late", "final", "still running" }, cache.Filters!["AppName"].AsBsonArray.Select(v => v.AsString));
        Assert.Equal(new BsonArray { "desktop" }, cache.Filters["ClientType"]);
        Assert.Contains("temporary", before["AppName"].AsBsonArray);
        cache.Publish(all);
        cache.Advance(stamp, next, [], true);
        Assert.Same(all, cache.Filters);
    }

    private static BsonDocument TailColumns(BsonArray rows) => new()
    {
        { "ids", new BsonArray(rows.Select(r => r[0])) },
        { "times", new BsonArray(rows.Select(r => r[1])) },
        { "visible", new BsonArray(rows.Select(r => r[2])) },
        { "AppName", new BsonArray { "Excluded", "Later" } }, { "ClientType", new BsonArray { "Rare", "Web" } },
        { "doneAppName", new BsonArray { "Excluded", BsonNull.Value } }, { "doneClientType", new BsonArray { "Rare" } }
    };

    [Fact]
    public void ColdCountRequiresAnActualOverlapAndKeepsTheWholeTimeTieInBsonOrder()
    {
        var stamp = ApiLogQueries.ParseStamp(StoreStats(0, 40), ObjectId.GenerateNewId())!;
        var ids = new[] { "7fffffff", "ffffffff", "00000000", "80000000", "00000001", "00000002" }
            .Select(x => x.PadRight(32, '0')).ToArray();
        var rows = new BsonArray(ids.Select((id, i) =>
            new BsonArray { id, new BsonDateTime(i < 4 ? 200 : 100), i == 2 ? BsonNull.Value : BsonBoolean.True }));
        var doc = TailColumns(rows);
        var tail = ApiLogQueries.ParseTail(doc, stamp, 3)!;
        Assert.Contains("Later", tail.Options.Values["AppName"].AsBsonArray);
        Assert.DoesNotContain("Later", tail.Options.Completed["AppName"].AsBsonArray);
        Assert.Equal(new BsonArray { "Rare" }, tail.Options.Completed["ClientType"]);
        Assert.Equal(new[] { ids[1], ids[3], ids[0] }, tail.Keys.Select(x => x.Id.AsString));
        BsonDocument Group(BsonValue state, string id, int n) => new()
        {
            { "_id", new BsonDocument("state", state) }, { "last", id }, { "total", n }
        };
        var old = Group(true, ids[5], 400);
        var excluded = Group(BsonNull.Value, ids[4], 4);
        // 组的返回顺序任意。交界本身已在前段，只加入交界以后的可见行。
        Assert.Equal(403, ApiLogQueries.JoinedTotal(tail, [old, excluded], 404, out var gap));
        Assert.False(gap);
        Assert.Equal(403, ApiLogQueries.JoinedTotal(tail, [excluded, old], 404, out _));
        Assert.Null(ApiLogQueries.JoinedTotal(tail, [old, excluded], 405, out gap));
        Assert.False(gap);
        Assert.Null(ApiLogQueries.JoinedTotal(tail, [Group(false, ids[4], 400)], 400, out gap));
        Assert.False(gap);
        Assert.Null(ApiLogQueries.JoinedTotal(tail, [Group(true, "other", 400)], 400, out gap));
        Assert.True(gap);
        Assert.Null(ApiLogQueries.JoinedTotal(tail, [Group(true, ids[3], 400)], 400, out gap));
        Assert.False(gap);
        doc["ids"][5] = doc["ids"][0];
        Assert.Null(ApiLogQueries.ParseTail(doc, stamp, 3));
        doc["ids"][5] = "legacy";
        Assert.Null(ApiLogQueries.ParseTail(doc, stamp, 3));
        doc["ids"][5] = ids[5];
        doc["times"][5] = BsonNull.Value;
        Assert.Null(ApiLogQueries.ParseTail(doc, stamp, 3));
        doc["times"].AsBsonArray.RemoveAt(0);
        Assert.Null(ApiLogQueries.ParseTail(doc, stamp, 3));
        doc = TailColumns(rows);
        doc["visible"].AsBsonArray.RemoveAt(2);
        Assert.Null(ApiLogQueries.ParseTail(doc, stamp, 3));
    }

    [Fact]
    public void ColdCountKeepsTheWholeUnsortedTailIncludingHiddenRowsWhenMaskingOldKeys()
    {
        var stamp = ApiLogQueries.ParseStamp(StoreStats(0, 40), ObjectId.GenerateNewId())!;
        var ids = Enumerable.Range(1, 5).Select(i => i.ToString("D32")).ToArray();
        BsonArray Row(int i, long ms, BsonValue visible) => new() { ids[i], new BsonDateTime(ms), visible };
        var data = new BsonArray { Row(0, 120, true), Row(1, 110, true), Row(2, 70, BsonNull.Value),
            Row(3, 90, "running"), Row(4, 100, false) };
        var tail = ApiLogQueries.ParseTail(TailColumns(data), stamp, 2)!;
        Assert.Equal(70, tail.EarliestMillis);
        Assert.Equal(20, tail.KeyFloor);
        var group = ApiLogQueries.PrefixGroup(true, tail.KeyFloor)["$group"];
        var mask = group["last"]["$last"]["$cond"];
        Assert.Equal(new BsonArray { "$StartedAt", new BsonDateTime(20) }, mask[0]["$lt"]);
        Assert.True(mask[1].IsBsonNull);
        Assert.Equal("$_id", mask[2]);
        BsonDocument Part(BsonValue state, BsonValue last, long n) => new()
            { { "_id", new BsonDocument("state", state) }, { "last", last }, { "total", n } };
        var older = Part(true, BsonNull.Value, 1000);
        Assert.Equal(1002, ApiLogQueries.JoinedTotal(tail, [older, Part(BsonNull.Value, ids[2], 1)], 1001, out _));
        Assert.Null(ApiLogQueries.JoinedTotal(tail, [older], 1000, out var gap));
        Assert.True(gap);
        data[2] = Row(2, long.MinValue + 1, BsonNull.Value);
        Assert.Equal(long.MinValue, ApiLogQueries.ParseTail(TailColumns(data), stamp, 2)!.KeyFloor);
    }

    [Fact]
    public void AppendsDuringPreviewMustFormAnUncountedContiguousPrefixThroughTheOriginalAnchor()
    {
        var ids = Enumerable.Range(0, 5).Select(i => i.ToString("D32")).ToArray();
        BsonDocument Row(int n) => new("_id", ids[n]);
        var stamp = ApiLogQueries.ParseStamp(StoreStats(0, 40), ObjectId.GenerateNewId())!;
        var keys = new BsonArray(ids.Skip(1).Select((id, i) => new BsonArray { id, new BsonDateTime(200 - i), i >= 2 }));
        var doc = TailColumns(keys);
        var tail = ApiLogQueries.ParseTail(doc, stamp, 2)!;
        var matched = tail.OriginalAnchor([Row(0), Row(1), Row(2), Row(3)], ids[0]);
        Assert.Equal(ids[3], matched!.Value.Key);
        Assert.Equal(2, matched.Value.Captured);
        Assert.Equal(0, tail.OriginalAnchor([Row(0), Row(1)], ids[0])!.Value.Captured);
        Assert.Null(tail.OriginalAnchor([Row(0), Row(1), Row(3)], ids[0]));
        Assert.Null(tail.OriginalAnchor([Row(0), Row(2)], ids[0]));
        Assert.Null(tail.OriginalAnchor([Row(0), Row(1)], ids[1]));
        Assert.Null(tail.OriginalAnchor([Row(1), Row(2), Row(3), Row(4)], ids[1]));
    }

    private static BsonDocument RunningDefinition() => new()
    {
        { "name", "idx_api_request_logs_running_deadline" },
        { "key", new BsonDocument { { "Status", 1 }, { "EndedAt", 1 }, { "StartedAt", 1 } } },
        { "partialFilterExpression", new BsonDocument("Status", "running") }
    };

    [Fact]
    public void EmptyIndexMustCoverExactlyRunningAndThePreviewAlwaysChecksStatus()
    {
        var spec = RunningDefinition();
        Assert.True(ApiLogQueries.IsRunningIndex(spec));
        spec["partialFilterExpression"]["Status"] = "completed";
        Assert.False(ApiLogQueries.IsRunningIndex(spec));
        spec = RunningDefinition();
        spec["collation"] = new BsonDocument("locale", "en");
        Assert.False(ApiLogQueries.IsRunningIndex(spec));
        spec = RunningDefinition();
        spec["key"].AsBsonDocument.Remove("EndedAt");
        Assert.False(ApiLogQueries.IsRunningIndex(spec));
        var paths = new BsonArray { "/logs", "/auth" };
        var at = new ApiLogQueries.OpenTime(DateTime.UnixEpoch, true);
        var visible = ApiLogQueries.DefaultVisibility(paths, at, noRunning: true);
        var preview = visible["$cond"];
        Assert.Equal("running", preview[1]);
        var group = ApiLogQueries.TailGroup(visible)["$group"];
        Assert.Equal("$_id", group["ids"]["$push"]);
        Assert.Equal("$StartedAt", group["times"]["$push"]);
        Assert.Equal(visible, group["visible"]["$push"]);
        foreach (var field in new[] { "AppName", "ClientType" })
        {
            Assert.Equal("$" + field, group[field]["$addToSet"]);
            Assert.Equal(new BsonArray { preview[0], BsonNull.Value, "$" + field },
                group["done" + field]["$addToSet"]["$cond"]);
        }
    }

    [Theory]
    [InlineData("valid", 1, 1_103_702)]
    [InlineData("partition", 1, 1_094_899)]
    [InlineData("partition-empty", 1, 1_094_899)]
    [InlineData("partition-other-index", 1, 1_094_899)]
    [InlineData("partition-gap", 1, 1_094_900)]
    [InlineData("partition-captured", 1, 1_094_900)]
    [InlineData("partition-visible", 1, 1_094_900)]
    [InlineData("partition-pending", 1, 1_094_900)]
    [InlineData("partition-gap-older", 2, 1_103_702)]
    [InlineData("partition-gap-moved", 2, 1_103_702)]
    [InlineData("partition-gap-newer", 2, 1_103_702)]
    [InlineData("partition-no-boundary", 2, 1_103_702)]
    [InlineData("partition-tie", 2, 1_103_702)]
    [InlineData("partition-mutation", 2, 1_103_702)]
    [InlineData("partition-preview-short", 1, 1_103_702)]
    [InlineData("partition-preview-reordered", 1, 1_103_702)]
    [InlineData("combined", 1, 1_103_702)]
    [InlineData("resume", 1, 1_103_702)]
    [InlineData("resume-long", 1, 1_106_132)]
    [InlineData("resume-expired", 2, 1_103_699)]
    [InlineData("resume-viewer", 2, 1_103_699)]
    [InlineData("resume-filter", 2, 1_103_699)]
    [InlineData("resume-invalid", 2, 1_103_699)]
    [InlineData("resume-mutation", 2, 1_103_699)]
    [InlineData("resume-wrong-key", 2, 1_103_699)]
    [InlineData("resume-duplicate", 2, 1_103_699)]
    [InlineData("resume-short", 2, 1_103_699)]
    [InlineData("resume-swap", 2, 1_103_699)]
    [InlineData("resume-server", 1, 1_103_702)]
    [InlineData("resume-server-viewer", 1, 1_103_702)]
    [InlineData("resume-server-disabled", 1, 1_103_702)]
    [InlineData("resume-server-expired", 2, 1_103_699)]
    [InlineData("resume-server-filter", 2, 1_103_699)]
    [InlineData("resume-server-collection", 2, 1_103_699)]
    [InlineData("resume-server-mutation", 2, 1_103_699)]
    [InlineData("resume-redis", 1, 1_103_702)]
    [InlineData("resume-redis-swap", 2, 1_103_699)]
    [InlineData("resume-redis-mutation", 2, 1_103_699)]
    [InlineData("resume-redis-expired", 2, 1_103_699)]
    [InlineData("resume-redis-isolated", 2, 1_103_699)]
    [InlineData("resume-redis-corrupt", 2, 1_103_699)]
    [InlineData("resume-redis-down", 2, 1_103_699)]
    [InlineData("partial-stamp", 1, 1_103_702)]
    [InlineData("memory-limit", 1, 1_103_702)]
    [InlineData("reopen", 1, 1_103_702)]
    [InlineData("append-during-read", 1, 1_103_702)]
    [InlineData("later-during-read", 1, 1_103_702)]
    [InlineData("changed-during-later-check", 2, 1_103_699)]
    [InlineData("append-after-later-check", 2, 1_103_699)]
    [InlineData("move-anchor", 1, 1_103_702)]
    [InlineData("continuous", 2, 1_103_699)]
    [InlineData("unchanged", 1, 1_103_701)]
    [InlineData("replacement", 2, 1_103_699)]
    [InlineData("backfill", 2, 1_103_699)]
    [InlineData("missing-anchor", 2, 1_103_699)]
    [InlineData("during-read", 2, 1_103_699)]
    [InlineData("stats-timeout", 2, 1_103_699)]
    [InlineData("index-timeout", 2, 1_103_699)]
    [InlineData("second-stamp", 2, 1_103_699)]
    [InlineData("no-stats", 2, 1_103_699)]
    [InlineData("combined-no-stats", 2, 1_103_699)]
    [InlineData("combined-recover", 2, 1_103_702)]
    [InlineData("combined-no-proof", 3, 1_103_699)]
    public async Task StandaloneRechecksActualKeysAndRejectsAmbiguousChanges(string scenario, int scans, long total)
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        var db = new Mock<IMongoDatabase> { DefaultValue = DefaultValue.Mock };
        db.SetupGet(d => d.Client.Cluster.Description).Returns(
            new ClusterDescription(new ClusterId(), (bool?)null, null, ClusterType.Standalone, []));
        var hello = new BsonDocument { { "maxWireVersion", 25 }, { "topologyVersion", new BsonDocument("processId", ObjectId.GenerateNewId()) } };
        var commands = 0;
        db.Setup(d => d.RunCommandAsync(It.IsAny<Command<BsonDocument>>(), null, It.IsAny<CancellationToken>())).ReturnsAsync(() =>
        {
            if (scenario == "index-timeout" && ++commands % 2 == 0) throw new OperationCanceledException();
            return hello;
        });
        logs.SetupGet(l => l.CollectionNamespace).Returns(new CollectionNamespace("db", "logs"));
        logs.SetupGet(l => l.Database).Returns(db.Object);
        var serializer = BsonSerializer.LookupSerializer<ApiRequestLog>();
        logs.SetupGet(l => l.DocumentSerializer).Returns(serializer);
        var renderer = new RenderArgs<ApiRequestLog>(serializer, BsonSerializer.SerializerRegistry);
        var resume = scenario.StartsWith("resume", StringComparison.Ordinal);
        var recovering = scenario is "combined-recover" or "combined-no-proof";
        var partition = scenario.StartsWith("partition", StringComparison.Ordinal);
        var advance = scenario is "partition-visible" or "partition-pending";
        var captured = advance || scenario == "partition-captured";
        var joined = captured || scenario is "partition" or "partition-empty" or "partition-other-index" or "partition-gap";
        var pendingId = captured ? 37000.ToString("D32") : "noise";
        var reopening = false;
        var extended = 0;
        if (scenario is "partition-empty" or "partition-other-index")
        {
            var index = RunningDefinition();
            if (scenario == "partition-other-index") index["partialFilterExpression"]["Status"] = "failed";
            var indexes = new Mock<IMongoIndexManager<ApiRequestLog>>();
            indexes.Setup(m => m.ListAsync(It.IsAny<CancellationToken>())).ReturnsAsync(Cursor([index]));
            logs.SetupGet(l => l.Indexes).Returns(indexes.Object);
            var bounds = new BsonDocument(index["key"].AsBsonDocument.Names.Select(n =>
                new BsonElement(n, new BsonArray { "[MinKey, MaxKey]" })));
            hello["queryPlanner"] = new BsonDocument("winningPlan", new BsonDocument
            {
                { "stage", "IXSCAN" }, { "indexName", index["name"] }, { "isMultiKey", false },
                { "isPartial", true }, { "indexBounds", bounds }
            });
            hello["executionStats"] = new BsonDocument
                { { "executionSuccess", true }, { "nReturned", 0 }, { "totalKeysExamined", 0 } };
        }
        var changedPreview = scenario.StartsWith("partition-preview-", StringComparison.Ordinal);
        var previewReads = 0;
        var withOptions = scenario is "combined" or "combined-no-stats" || recovering || partition;
        var server = scenario.StartsWith("resume-server", StringComparison.Ordinal);
        var browser = resume && scenario != "resume-server-disabled";
        var shared = scenario.StartsWith("resume-redis", StringComparison.Ordinal);
        var project = "cds-test";
        var redis = new Mock<ICacheManager>();
        var saved = new Dictionary<string, byte[]>();
        var gets = 0;
        redis.Setup(c => c.GetAsync<byte[]>(It.IsAny<string>())).Returns((string key) =>
        {
            gets++;
            if (gets > 1 && scenario == "resume-redis-down") throw new TimeoutException();
            return Task.FromResult(saved.GetValueOrDefault(key));
        });
        redis.Setup(c => c.SetAsync(It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<TimeSpan?>()))
            .Returns((string key, byte[] value, TimeSpan? _) =>
            {
                saved[key] = value;
                return Task.CompletedTask;
            });
        var protection = new EphemeralDataProtectionProvider();
        var http = new DefaultHttpContext();
        var viewer = "viewer";
        var rebuilt = 0;
        var positions = new BsonArray(Enumerable.Range(1, 30001).Reverse()
            .Select(i => new BsonArray { new BsonDateTime(1000), i.ToString(resume || partition || scenario == "combined-recover" ? "D32" : "D5") }));
        int reads = 0, stats = 0, changes = 0, limited = 0;
        var previewing = false;
        var clock = new HistorySource(0) { Now = DateTimeOffset.UnixEpoch.AddHours(2) };
        logs.Setup(l => l.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
            It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>())).Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipe,
            AggregateOptions options, CancellationToken _) =>
        {
            var stages = pipe.Render(renderer).Documents;
            Task<IAsyncCursor<BsonDocument>> Result(params BsonDocument[] rows) => Task.FromResult(Cursor(rows));
            if (stages[0].Contains("$collStats"))
            {
                // 无进行中索引的预览仍须走旧管线。以下序列仅模拟统计和刷新时的采样。
                if (partition)
                {
                    if (!previewing) stats++;
                    var added = reopening || captured && !previewing ? 2 : 0;
                    var data = StoreStats(added, 40 + added, scenario == "partition-mutation" && stats == 2 ? 1 : 0);
                    data["storageStats"]["indexDetails"]["idx_api_request_logs_running_deadline"] =
                        StoreStats(0, 40)["storageStats"]["indexDetails"]["_id_"];
                    return Result(data);
                }
                if (previewing) return Result(StoreStats(0, 40));
                stats++;
                if (scenario is "no-stats" or "combined-no-stats" || recovering && stats == 2) return Result(new BsonDocument());
                var n = stats == 1 || scenario == "unchanged" ? 0 : 2;
                if (scenario == "resume-long" && stats > 1) n = 2432;
                if (scenario == "reopen" && stats >= 4) n = 3;
                if (stats >= 3 && scenario is "append-during-read" or "move-anchor" or "continuous" or
                    "later-during-read" or "changed-during-later-check")
                    n = scenario == "continuous" ? stats : 3;
                if (stats >= 3 && scenario == "append-after-later-check") n = stats == 3 ? 3 : 4;
                var mutation = scenario is "replacement" or "resume-mutation" or "resume-server-mutation" or "resume-redis-mutation" && stats > 1 ||
                    scenario == "during-read" && stats == 3;
                if (scenario == "changed-during-later-check" && stats >= 4) mutation = true;
                if (scenario == "stats-timeout") throw new TimeoutException();
                if (scenario == "second-stamp" && stats == 3) throw new MongoException("stats failed");
                var result = StoreStats(n, 40 + n, mutation ? 1 : 0);
                if (scenario == "partial-stamp" && stats == 2)
                    result["storageStats"]["indexDetails"]["_id_"]["cursor"]["insert calls"] = 1;
                if (scenario == "index-timeout")
                    result["storageStats"]["indexDetails"]["idx_api_request_logs_running_deadline"] =
                        result["storageStats"]["indexDetails"]["_id_"];
                return Result(result);
            }
            if (resume && stages[0].Contains("$skip"))
            {
                rebuilt++;
                Assert.Equal(-1, options.Hint!["$natural"].AsInt32);
                Assert.Equal(scenario == "resume-long" ? 2432 : 2, stages[0]["$skip"].ToInt32());
                Assert.Equal(34097, stages[1]["$limit"].ToInt32());
                Assert.Equal(new BsonDateTime(DateTime.UnixEpoch.AddHours(2)), stages[2]["$match"]["StartedAt"]["$not"]["$gt"]);
                Assert.Equal(30001, stages[3]["$group"]["ids"]["$maxN"]["n"]);
                var ordered = new BsonArray(positions);
                if (scenario == "resume-wrong-key") ordered[19832] = new BsonArray { new BsonDateTime(999), "a".PadLeft(32, '0') };
                if (scenario == "resume-duplicate") ordered[8732] = ordered[8731];
                if (scenario == "resume-short") ordered.RemoveAt(8732);
                if (scenario is "resume-swap" or "resume-redis-swap")
                    (ordered[8731], ordered[8732]) = (ordered[8732], ordered[8731]);
                return Result(new BsonDocument("ids", ordered));
            }
            if (stages[0].Contains("$limit"))
            {
                if (partition && stages[1].Contains("$group"))
                {
                    if (options.Hint!["$natural"] == -1)
                    {
                        Assert.Equal(previewing ? 36000 : 40096, stages[0]["$limit"].ToInt32());
                        Assert.False(options.AllowDiskUse);
                        var keys = new BsonArray(positions.Select(p => new BsonArray { p[1], p[0], true }));
                        keys.AddRange(Enumerable.Range(30002, 5998).Select(i =>
                            new BsonArray { i.ToString("D32"), new BsonDateTime(10), BsonNull.Value }));
                        keys.Add(new BsonArray { "00000000000000000000000000000000", new BsonDateTime(10), BsonNull.Value });
                        if (captured)
                        {
                            keys.RemoveAt(keys.Count - 2);
                            keys.Insert(0, new BsonArray { pendingId, new BsonDateTime(advance ? 1000 : 2000), advance });
                        }
                        if (!previewing)
                        {
                            extended++;
                            if (scenario == "partition-gap-moved") (keys[0], keys[1]) = (keys[1], keys[0]);
                            var extraTime = scenario switch
                            {
                                "partition-gap-newer" => 2000,
                                "partition-gap-older" => -981,
                                _ => -980
                            };
                            keys.Add(new BsonArray { 36000.ToString("D32"), new BsonDateTime(extraTime), true });
                            keys.Add(new BsonArray { 36001.ToString("D32"), new BsonDateTime(10), true });
                        }
                        return Result(TailColumns(keys));
                    }
                    Assert.False(changedPreview);
                    reads++;
                    Assert.Equal(1, options.Hint!["$natural"].AsInt32);
                    var limit = stages[0]["$limit"].ToInt64();
                    Assert.Equal(1100000 - 36000 + 896 + (captured ? 1 : 0), limit);
                    var mask = stages[1]["$group"]["last"]["$last"]["$cond"];
                    Assert.Equal(new BsonArray { "$StartedAt", new BsonDateTime(-980) }, mask[0]["$lt"]);
                    Assert.True(mask[1].IsBsonNull);
                    Assert.Equal("$_id", mask[2]);
                    var rule = stages[1]["$group"]["_id"]["state"];
                    Assert.Equal(scenario != "partition-empty", rule.ToJson().Contains("$Status"));
                    var path = scenario == "partition-empty" ? rule : rule["$cond"][2];
                    var state = path["$cond"][2]["$cond"];
                    Assert.Equal(new BsonArray { "$StartedAt", new BsonDateTime(1000) }, state[0]["$lt"]);
                    Assert.Equal("$EndedAt", state[1]["$lte"][0]);
                    Assert.False(state[2].AsBoolean);
                    return Result(new BsonDocument
                    {
                        { "_id", new BsonDocument { { "state", scenario != "partition-tie" }, { "AppName", "Main" } } },
                        { "total", limit },
                        { "last", scenario == "partition-no-boundary" ? "other" :
                            scenario.StartsWith("partition-gap", StringComparison.Ordinal) ? 36001.ToString("D32") : 0.ToString("D32") }
                    });
                }
                Assert.Equal(-1, options.Hint!["$natural"].AsInt32);
                if (stages[1].Contains("$project"))
                {
                    var edge = new BsonDocument { { "_id", partition ? positions[0][1] : "anchor" }, { "bytes", 123 } };
                    if (advance && stages[1]["$project"].AsBsonDocument.TryGetValue("visible", out var predicate))
                    {
                        Assert.Equal(3, stages[0]["$limit"].ToInt32());
                        Assert.Contains("$Path", predicate.ToJson());
                        Assert.Contains("$EndedAt", predicate.ToJson());
                        BsonDocument Recent(string id, bool visible) => new()
                        {
                            { "_id", id }, { "bytes", 123 }, { "StartedAt", new BsonDateTime(1000) }, { "visible", visible }
                        };
                        return Result(Recent("z", scenario == "partition-visible"), Recent(pendingId, true), edge);
                    }
                    if (stages[1]["$project"].AsBsonDocument.Contains("EndedAt"))
                    {
                        if (captured)
                        {
                            Assert.Equal(3, stages[0]["$limit"].ToInt32());
                            BsonDocument Late(string id) => new()
                            {
                                { "_id", id }, { "bytes", 123 }, { "StartedAt", new BsonDateTime(2000) },
                                { "EndedAt", new BsonDateTime(clock.Now.ToUnixTimeMilliseconds() + 1) }
                            };
                            return Result(Late("z"), Late(pendingId), edge);
                        }
                        Assert.Equal(2, stages[0]["$limit"].ToInt32());
                        var ms = clock.Now.ToUnixTimeMilliseconds();
                        if (scenario is "later-during-read" or "changed-during-later-check") ms++;
                        // 第三次采样后的第一条确实更晚，但最终确认又插入了等于截止时间的可见记录。
                        if (scenario == "append-after-later-check" && stats == 3) ms++;
                        return Result(new BsonDocument { { "_id", "more" }, { "bytes", 123 },
                            { "StartedAt", new BsonDateTime(1000) }, { "EndedAt", new BsonDateTime(ms) } },
                            new BsonDocument { { "_id", stats == 3 ? "z" : "more" }, { "bytes", 123 } });
                    }
                    if (stages[0]["$limit"].ToInt32() == 1) return Result(captured ? new BsonDocument("_id", "z") : edge);
                    if (scenario == "reopen" && stats >= 4)
                    {
                        Assert.Equal(2, stages[0]["$limit"].ToInt32());
                        return Result(new BsonDocument { { "_id", "later" }, { "bytes", 123 } },
                            new BsonDocument { { "_id", "z" }, { "bytes", 123 } });
                    }
                    if (stats >= 3 && scenario is "append-during-read" or "move-anchor" or "continuous" or
                        "changed-during-later-check" or "append-after-later-check")
                    {
                        Assert.Equal(4, stages[0]["$limit"].ToInt32());
                        return Result(new BsonDocument { { "_id", "more" }, { "bytes", 123 } },
                            new BsonDocument { { "_id", "z" }, { "bytes", 123 } },
                            new BsonDocument { { "_id", "noise" }, { "bytes", 123 } }, edge);
                    }
                    if (scenario == "resume-long")
                    {
                        Assert.Equal(2433, stages[0]["$limit"].ToInt32());
                        return Result(Enumerable.Range(0, 2432).Select(i => new BsonDocument
                        {
                            { "_id", i == 0 ? "noise" : $"new-{i:D4}" }, { "bytes", 123 }
                        }).Append(edge).ToArray());
                    }
                    Assert.Equal(3, stages[0]["$limit"].ToInt32());
                    if (scenario is "missing-anchor" or "move-anchor") edge["_id"] = "wrong";
                    Assert.Equal(1, stages[1]["$project"]["AppName"]);
                    Assert.Equal(1, stages[1]["$project"]["ClientType"]);
                    return Result(new BsonDocument { { "_id", "z" }, { "bytes", 123 }, { "AppName", "new" } },
                        new BsonDocument { { "_id", pendingId }, { "bytes", 123 }, { "ClientType", "filtered" } }, edge);
                }
                if (resume)
                {
                    var reusableFloor = reads > 0 && scenario is not ("resume-viewer" or "resume-filter" or "resume-invalid"
                        or "resume-expired" or "resume-server-expired" or "resume-server-filter" or "resume-server-collection"
                        or "resume-redis-expired" or "resume-redis-isolated" or "resume-redis-corrupt" or "resume-redis-down");
                    Assert.Equal(reusableFloor ? 2048 : 30001, stages[2]["$limit"].ToInt32());
                }
                return Result(new BsonDocument
                {
                    { "n", 30001 }, { "floor", new BsonDateTime(1000) }, { "ids", new BsonArray(positions.Take(90)) }
                });
            }
            Assert.Equal(1, options.Hint!["$natural"].AsInt32);
            if (scenario == "memory-limit")
            {
                Assert.False(options.AllowDiskUse);
                if (limited++ == 0)
                {
                    Assert.Equal(6, stages.Count);
                    throw new MongoCommandException(
                        new ConnectionId(new ServerId(new ClusterId(), new System.Net.DnsEndPoint("localhost", 27017))),
                        "limit", new BsonDocument("aggregate", "logs"), new BsonDocument("code", 292));
                }
                Assert.Equal(4, stages.Count);
                Assert.Equal(30001, stages[0]["$group"]["ids"]["$maxN"]["n"]);
                Assert.Equal("$AppName", stages[0]["$group"]["AppName"]["$addToSet"]);
                reads++;
                return Result(new BsonDocument { { "_id", true }, { "total", 1103700 }, { "ids", positions } },
                    new BsonDocument { { "_id", false }, { "total", 1 },
                        { "ids", new BsonArray { new BsonArray { new BsonDateTime(2000), "elapsed" } } } });
            }
            if (withOptions || resume)
            {
                if (reads > 0 && (resume || scenario == "combined-no-stats" || recovering))
                {
                    reads++;
                    Assert.Equal(6, stages.Count);
                    return Result(new BsonDocument { { "_id", true }, { "total", 1103699 }, { "ids", positions } },
                        new BsonDocument("AppName", reads == 3 ? "Confirmed" : "Rebuilt"));
                }
                // 不能先 $match，排除的记录和晚到记录也可能包含唯一的应用和客户端。
                Assert.Equal(6, stages.Count);
                var fields = stages[0]["$group"];
                Assert.False(options.AllowDiskUse);
                Assert.Equal("$ClientType", fields["_id"]["client"]);
                Assert.Equal("$AppName", fields["_id"]["app"]);
                var candidate = fields["keys"]["$push"]["$cond"];
                Assert.Equal("$StartedAt", candidate[0]["$gte"][0]);
                Assert.Equal(new BsonArray { "$StartedAt", "$_id" }, candidate[1]);
                Assert.Equal("$$REMOVE", candidate[2]);
                Assert.True(stages[1]["$unwind"]["preserveNullAndEmptyArrays"].AsBoolean);
                Assert.Equal("i", stages[1]["$unwind"]["includeArrayIndex"]);
                var combined = stages[2]["$group"];
                Assert.Equal("$_id.visible", combined["_id"]);
                Assert.Equal("$_id.client", combined["ClientType"]["$addToSet"]);
                Assert.Equal("$_id.app", combined["AppName"]["$addToSet"]);
                Assert.Equal(30001, combined["ids"]["$maxN"]["n"]);
                Assert.Equal("$keys", combined["ids"]["$maxN"]["input"]);
                Assert.Equal(new BsonArray { new BsonDocument("$gt", new BsonArray { "$i", 0 }), 0, "$total" },
                    combined["total"]["$sum"]["$cond"]);
                var exclusion = fields["_id"]["visible"]["$cond"];
                Assert.Equal("running", exclusion[1]);
                var status = exclusion[0]["$cond"];
                var path = exclusion[2]["$cond"][0]["$cond"];
                Assert.Equal(new BsonArray { "$Status", "running" }, status[0]["$lt"]);
                Assert.False(status[1].AsBoolean);
                Assert.Equal(new BsonArray { "$Path", "/auth" }, path[0]["$lt"]);
                Assert.False(path[1].AsBoolean);
                var remaining = path[2]["$cond"];
                Assert.Equal(new BsonArray { "$Path", "/auth" }, remaining[0]["$gt"]);
                Assert.Equal(new BsonArray { "$Path", "/auth" }, remaining[2]["$eq"]);
                var arrays = new[] { status[2]["$cond"], remaining[1]["$cond"] };
                Assert.Equal(new[] { "$Status", "$Path" }, arrays.Select(rule => rule[0]["$isArray"].AsString));
                Assert.Equal(new BsonArray { "running" }, arrays[0][1]["$ne"][0]["$setIntersection"][1]);
                Assert.Equal(new BsonArray { "/auth", "/logs" }, arrays[1][1]["$ne"][0]["$setIntersection"][1]);
                Assert.All(arrays, rule => Assert.Empty(rule[1]["$ne"][1].AsBsonArray));
                Assert.Equal(new BsonArray { "$Status", "running" }, arrays[0][2]["$eq"]);
                Assert.Equal(new BsonArray { "$Path", "/logs" }, arrays[1][2]["$eq"]);
                Assert.Contains("$EndedAt", fields["_id"].ToJson());
                var rows = stages[3]["$project"]["rows"]["$concatArrays"].AsBsonArray;
                Assert.Equal(3, rows.Count);
                Assert.Equal(new[] { "_id", "total", "ids" }, rows[0][0].AsBsonDocument.Names);
                Assert.Equal("$AppName", rows[1]["$map"]["input"]);
                Assert.Equal("$ClientType", rows[2]["$map"]["input"]);
                Assert.Equal("$_id", rows[1]["$map"]["in"]["Status"]);
                Assert.Equal("$_id", rows[2]["$map"]["in"]["Status"]);
                Assert.Equal("$rows", stages[4]["$unwind"]);
                Assert.Equal("$rows", stages[5]["$replaceWith"]);
                reads++;
                return Result(new BsonDocument
                {
                    { "_id", true }, { "total", 1103700 }, { "ids", positions }
                }, new BsonDocument("AppName", "Main"), new BsonDocument("AppName", " "),
                    new BsonDocument("AppName", BsonNull.Value), new BsonDocument("ClientType", "Web"), new BsonDocument
                {
                    { "_id", false }, { "total", 1 },
                    { "ids", new BsonArray { new BsonArray { new BsonDateTime(2000), "elapsed" } } }
                }, new BsonDocument("AppName", " Later "), new BsonDocument("ClientType", "web"), new BsonDocument
                {
                    { "_id", BsonNull.Value }, { "total", 90 }, { "ids", new BsonArray() }
                }, new BsonDocument("AppName", "main"), new BsonDocument("AppName", "Excluded"),
                    new BsonDocument("ClientType", "Rare"));
            }
            Assert.Equal("running", stages[0]["$match"]["Status"]["$ne"].AsString);
            var group = stages[1]["$group"];
            Assert.False(group.AsBsonDocument.Contains("edge"));
            var exact = scenario is "no-stats" or "stats-timeout" or "index-timeout" || scenario == "second-stamp" && stats == 3;
            if (exact) Assert.Equal(stages[0]["$match"]["StartedAt"], stages[0]["$match"]["EndedAt"]);
            else
            {
                Assert.Equal(1, group["total"]["$sum"].AsInt32);
                Assert.Equal("$EndedAt", group["_id"]["$and"][1]["$lte"][0].AsString);
            }
            var ranked = new BsonDocument
            {
                { "_id", true }, { "total", ++reads == 1 ? 1103700 : 1103699 }, { "ids", positions }
            };
            if (exact) return Result(ranked);
            return Result(new BsonDocument
            {
                { "_id", false }, { "total", 1 },
                { "ids", new BsonArray { new BsonArray { new BsonDateTime(2000), "elapsed" } } }
            }, ranked);
        });
        logs.Setup(l => l.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
            It.IsAny<FindOptions<ApiRequestLog, BsonDocument>>(), It.IsAny<CancellationToken>())).Returns(
            (FilterDefinition<ApiRequestLog> f, FindOptions<ApiRequestLog, BsonDocument> opt, CancellationToken _) =>
        {
            var match = f.Render(renderer);
            Assert.Equal("running", match["Status"]["$ne"].AsString);
            Assert.Equal(match["StartedAt"], match["EndedAt"]);
            var reopened = scenario == "reopen" && stats >= 4;
            if (reopened) Assert.Equal(new BsonArray { "later", "noise" }, match["_id"]["$in"]);
            else if (advance) Assert.Equal(new BsonArray { "z" }, match["_id"]["$in"]);
            else if (joined) Assert.Equal(new BsonArray { "z", pendingId }, match["_id"]["$in"]);
            else Assert.Contains(new BsonString("elapsed"), match["_id"]["$in"].AsBsonArray);
            Assert.Equal(1, opt.Hint!["_id"].AsInt32);
            changes++;
            // 第二次重入的补写符合上次截止时间。此时不应再用旧时间条件把它当重叠记录。
            if (opt.Limit == 1 && scenario != "backfill" && !reopened) return Task.FromResult(Cursor<BsonDocument>([]));
            if (scenario == "resume-long")
            {
                var changed = match["_id"]["$in"].AsBsonArray;
                Assert.Equal(2433, changed.Count);
                return Task.FromResult(Cursor(changed.Where(id => id != "noise").Select(id => new BsonDocument
                    { { "_id", id }, { "StartedAt", new BsonDateTime(1000) } }).ToArray()));
            }
            var eligible = reopened ? new[] { "later", "noise" } :
                advance ? new[] { "z" } : joined ? new[] { "z", pendingId } :
                scenario == "unchanged" ? new[] { "elapsed" } : new[] { "elapsed", "z" };
            return Task.FromResult(Cursor(eligible.Select(id => new BsonDocument
                { { "_id", id }, { "StartedAt", new BsonDateTime(1000) } }).ToArray()));
        });
        logs.Setup(l => l.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
            It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>())).Returns(
            (FilterDefinition<ApiRequestLog> f, FindOptions<ApiRequestLog, ApiRequestLog> opt, CancellationToken _) =>
        {
            var rows = f.Render(renderer)["_id"]["$in"].AsBsonArray.Select(id => new ApiRequestLog
                { Id = id.AsString, StartedAt = DateTime.UnixEpoch.AddSeconds(1) }).ToArray();
            if (previewing && ++previewReads == 1 && changedPreview)
            {
                if (scenario == "partition-preview-short") rows = rows[..^1];
                else (rows[0], rows[1]) = (rows[1], rows[0]);
            }
            return Task.FromResult(Cursor(rows));
        });
        var criteria = Builders<ApiRequestLog>.Filter.Ne(l => l.Status, "running");
        if (withOptions || scenario == "memory-limit" || resume)
            criteria &= Builders<ApiRequestLog>.Filter.Nin(l => l.Path, new[] { "/auth", "/logs" });
        ApiLogQueries.ResumeCache? Cache() => browser
            ? new ApiLogQueries.ResumeCache(protection, http, clock, shared ? redis.Object : null, project) : null;
        async Task<ApiLogQueries.HistoryPage> Open()
        {
            previewing = true;
            var page = await ApiLogQueries.FirstPageAsync(logs.Object, criteria, default, false, 30,
                viewer, default, clock, excludeRunning: true, resume: Cache());
            previewing = false;
            return await ApiLogQueries.TotalAsync(logs.Object, criteria, default, false, 30,
                page.PreviewKey, viewer, default, Cache());
        }
        var before = (long)ApiLogQueries.RefreshHealth(DateTime.UtcNow)["observedValue"];
        var first = await Open();
        reopening = true;
        if (changedPreview) Assert.Equal(2, previewReads);
        Assert.Equal(advance ? total - (scenario == "partition-visible" ? 0 : 1) : joined ? total - 2 : 1103700, first.Total);
        if (advance)
        {
            Assert.Equal(scenario == "partition-visible", first.ReplacePage);
            if (first.ReplacePage) Assert.Equal("z", first.Items[0].Id);
        }
        Assert.Equal(scenario.StartsWith("partition-gap", StringComparison.Ordinal) || scenario == "partition-no-boundary" ? 1 : 0, extended);
        if (withOptions)
        {
            var fields = await ApiLogQueries.MetadataAsync(logs.Object, default, filtersOnly: true);
            Assert.Equal(new[] { "Excluded", "Later", "Main" }, fields["AppName"].AsBsonArray.Select(x => x.AsString).Order());
            Assert.Equal(new[] { "Rare", "Web" }, fields["ClientType"].AsBsonArray.Select(x => x.AsString).Order());
            Assert.Equal(2, fields.ElementCount);
            Assert.Same(fields, await ApiLogQueries.MetadataAsync(logs.Object, default, filtersOnly: true));
        }
        if (server)
        {
            // 新浏览器没有核对 Cookie。换人或空闲超过十分钟后，原分页标识必须仍然无效。
            http = new DefaultHttpContext();
            if (scenario == "resume-server-expired") clock.Now = clock.Now.AddMinutes(30);
            else if (scenario == "resume-server") clock.Now = clock.Now.AddMinutes(10);
            else viewer = "someone-else";
            if (scenario == "resume-server-collection")
                logs.SetupGet(l => l.CollectionNamespace).Returns(new CollectionNamespace("db", "other"));
            if (scenario == "resume-server-filter")
                criteria = Builders<ApiRequestLog>.Filter.Ne(l => l.Status, "running") &
                    Builders<ApiRequestLog>.Filter.Nin(l => l.Path, new[] { "/auth", "/other" });
            await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => ApiLogQueries.ContinueAsync(
                logs.Object, criteria, default, false, 2, 30, viewer, first.HistoryKey!, default));
        }
        else if (resume)
        {
            var cookie = Assert.Single(http.Response.Headers.SetCookie)!;
            Assert.Contains("httponly", cookie.ToLowerInvariant());
            Assert.Contains("secure", cookie.ToLowerInvariant());
            Assert.Contains("samesite=strict", cookie.ToLowerInvariant());
            Assert.Contains("path=/api/logs/api", cookie);
            Assert.DoesNotContain("Excluded", cookie);
            Assert.InRange(cookie.Length, 1, 3800);
            http = new DefaultHttpContext();
            if (shared)
            {
                // 换进程、换查看者且没有 Cookie。即使缓存层错误返回过期数据也必须自行校验。
                var entry = Assert.Single(saved);
                Assert.StartsWith("map:logs:default:v1:", entry.Key);
                Assert.DoesNotContain("Excluded", System.Text.Encoding.UTF8.GetString(entry.Value));
                redis.Verify(c => c.SetAsync(entry.Key, It.IsAny<byte[]>(), TimeSpan.FromMinutes(30)), Times.Once);
                if (scenario == "resume-redis-corrupt") entry.Value[^1] ^= 1;
                if (scenario == "resume-redis-isolated") project = "unrelated";
                clock.Now = clock.Now.AddMinutes(scenario == "resume-redis-expired" ? 30 : 11);
                viewer = "someone-else";
            }
            else http.Request.Headers.Cookie = cookie.Split(';')[0] + (scenario == "resume-invalid" ? "bad" : "");
            // 另一进程完全没有内存窗口，且不能再用上一进程发的分页标识。
            var cold = new Mock<IMongoDatabase> { DefaultValue = DefaultValue.Mock };
            cold.SetupGet(d => d.Client.Cluster.Description).Returns(db.Object.Client.Cluster.Description);
            cold.Setup(d => d.RunCommandAsync(It.IsAny<Command<BsonDocument>>(), null, It.IsAny<CancellationToken>())).ReturnsAsync(hello);
            logs.SetupGet(l => l.Database).Returns(cold.Object);
            await Assert.ThrowsAsync<ApiLogQueries.HistoryExpiredException>(() => ApiLogQueries.ContinueAsync(
                logs.Object, criteria, default, false, 2, 30, viewer, first.HistoryKey!, default));
            if (scenario == "resume-expired") clock.Now = clock.Now.AddMinutes(7);
            if (scenario == "resume-viewer") viewer = "someone-else";
            if (scenario == "resume-filter") criteria = Builders<ApiRequestLog>.Filter.Ne(l => l.Status, "running") &
                Builders<ApiRequestLog>.Filter.Nin(l => l.Path, new[] { "/auth", "/other" });
        }
        if (recovering)
        {
            // 中间一次缺指标，必须立即看到本次扫描的选项。下次核对只能用原先有依据的选项。
            clock.Now = clock.Now.AddMinutes(1);
            Assert.Equal(1103699, (await Open()).Total);
            Assert.Equal(new BsonArray { "Rebuilt" },
                (await ApiLogQueries.MetadataAsync(logs.Object, default, filtersOnly: true))["AppName"]);
        }
        clock.Now = clock.Now.AddMinutes(3);
        var refresh = await Open();
        Assert.Equal(total, refresh.Total);
        Assert.Equal(scans, reads);
        Assert.Equal(scans == 1 || partition || scenario == "combined-recover", refresh.ReplacePage);
        Assert.NotEqual(first.HistoryKey, refresh.HistoryKey);
        if (scenario == "combined-no-stats")
        {
            // 指标缺失时每次重新统计，选项来自同一次读取，不接受前一次未过期的旧选项。
            var current = await ApiLogQueries.MetadataAsync(logs.Object, default, filtersOnly: true);
            Assert.Equal(new BsonArray { "Rebuilt" }, current["AppName"]);
            Assert.Equal(2, reads);
            Assert.Equal(0, changes);
        }
        if (resume)
        {
            if (shared) Assert.Equal(2, gets);
            Assert.Equal(scenario is "resume" or "resume-long" or "resume-wrong-key" or "resume-duplicate" or "resume-short"
                or "resume-swap" or "resume-redis" or "resume-redis-swap" ? 1 : 0, rebuilt);
            if (scans > 1)
                Assert.Equal(new BsonArray { "Rebuilt" },
                    (await ApiLogQueries.MetadataAsync(logs.Object, default, filtersOnly: true))["AppName"]);
        }
        if (scenario == "combined-no-proof")
            Assert.Equal(new BsonArray { "Confirmed" },
                (await ApiLogQueries.MetadataAsync(logs.Object, default, filtersOnly: true))["AppName"]);
        if (scenario is "combined" or "combined-recover" or "resume" or "resume-redis" || server && scans == 1)
        {
            var updated = await ApiLogQueries.MetadataAsync(logs.Object, default, filtersOnly: true);
            Assert.DoesNotContain("Rebuilt", updated["AppName"].AsBsonArray);
            Assert.Contains("new", updated["AppName"].AsBsonArray);
            Assert.Contains("Excluded", updated["AppName"].AsBsonArray);
            Assert.Contains("filtered", updated["ClientType"].AsBsonArray);
        }
        if (scenario == "reopen")
        {
            // 回看旧页会提升其 LRU 优先级。下次重入仍只查新边界后的键及上次未计入的记录。
            var old = await ApiLogQueries.ContinueAsync(logs.Object, criteria, default, false, 2, 30,
                "viewer", first.HistoryKey!, default);
            Assert.Equal(first.Total, old.Total);
            clock.Now = clock.Now.AddMinutes(3);
            var latest = await Open();
            Assert.Equal(1103704, latest.Total);
            Assert.Equal(1, reads);
            Assert.Equal(3, changes);
            clock.Now = clock.Now.AddMinutes(8);
            Assert.Equal(1103699, (await Open()).Total);
            Assert.Equal(2, reads);
            return;
        }
        var health = ApiLogQueries.RefreshHealth(DateTime.UtcNow);
        var failures = (long)health["observedValue"] - before;
        Assert.Equal(scenario switch
        {
            "stats-timeout" or "index-timeout" or "no-stats" or "combined-no-stats" => 2L,
            "second-stamp" or "memory-limit" or "resume-redis-corrupt" or "resume-redis-down" or
                "combined-recover" or "combined-no-proof" or "partition-gap-older" => 1L,
            _ => 0L
        }, failures);
        if (failures > 0)
        {
            Assert.Equal("warn", health["status"]);
            var monitor = System.Text.Json.JsonSerializer.SerializeToElement(health["cds:monitor"]);
            Assert.Equal("observedValue", monitor.GetProperty("field").GetString());
            Assert.Equal("eq", monitor.GetProperty("op").GetString());
            Assert.Equal(0, monitor.GetProperty("value").GetInt32());
            Assert.Equal(1, monitor.GetProperty("failuresToAlarm").GetInt32());
        }
        if (scans == 1) Assert.Equal(scenario switch
        {
            "append-during-read" => 4,
            "partition-visible" => 0, // 两条都已计入新锚点，刷新无需再按主键读取。
            _ => 2
        }, changes);
        if (scenario == "continuous") Assert.Equal(4, changes);
    }

    [Fact]
    public void ColdCountPathBranchesMatchOnlyExcludedValues()
    {
        var f = Builders<ApiRequestLog>.Filter;
        foreach (var paths in new[]
        {
            new[] { "/only" },
            new[] { "/z", "/a", "/ab", "/c", "/b", "/aa", "/d" },
            new[] { "/test", "/x", "/test", "/x" }
        })
        {
            var group = new BsonDocument();
            var filter = f.Ne(l => l.Status, "running") & f.Nin(l => l.Path, paths);
            Assert.True(ApiLogQueries.IncludeFilterOptions(group, filter, new(DateTime.UnixEpoch, true)));
            var branch = group["_id"]["$cond"][2]["$cond"][0];
            // 走实际生成的标量分支，覆盖上下界、区间内未命中、乱序、重复值和单值。
            foreach (var path in paths.Concat(paths.Select(p => p + "/extra")).Append("/0").Append("/zz"))
            {
                var node = branch;
                while (node is BsonDocument condition && condition.TryGetValue("$cond", out var rule))
                {
                    var test = rule[0].AsBsonDocument.GetElement(0);
                    var yes = test.Name switch
                    {
                        "$lt" => string.CompareOrdinal(path, test.Value[1].AsString) < 0,
                        "$gt" => string.CompareOrdinal(path, test.Value[1].AsString) > 0,
                        "$isArray" => false,
                        _ => throw new InvalidOperationException(test.Name)
                    };
                    node = rule[yes ? 1 : 2];
                }
                var excluded = node.IsBoolean ? node.AsBoolean : node["$eq"][1] == path;
                Assert.Equal(paths.Contains(path), excluded);
            }
        }
    }

    [Fact]
    public void LimitedQueriesCannotSeedGlobalFilterOptions()
    {
        var f = Builders<ApiRequestLog>.Filter;
        var filter = f.Ne(l => l.Status, "running") & f.Nin(l => l.Path, new[] { "/logs" });
        var at = new ApiLogQueries.OpenTime(DateTime.UnixEpoch, true);
        Assert.True(ApiLogQueries.IncludeFilterOptions(new(), filter, at));
        Assert.False(ApiLogQueries.IncludeFilterOptions(new(), filter, default));
        Assert.False(ApiLogQueries.IncludeFilterOptions(new(), filter, new(DateTime.UnixEpoch, false)));
        Assert.False(ApiLogQueries.IncludeFilterOptions(new(), filter & f.Eq(l => l.UserId, "a"), at));
        Assert.False(ApiLogQueries.IncludeFilterOptions(new(), filter & f.Gte(l => l.StartedAt, DateTime.UnixEpoch), at));
        Assert.False(ApiLogQueries.IncludeFilterOptions(new(), filter & f.Eq(l => l.AppName, "a"), at));
        Assert.False(ApiLogQueries.IncludeFilterOptions(new(), f.Ne(l => l.Status, "failed") &
            f.Nin(l => l.Path, new[] { "/logs" }), at));
    }

    [Fact]
    public void OnlyNewKeysAreSortedAndPackedTiesMatchTheDatabaseOrder()
    {
        static string Id(int i) => i.ToString("x32");
        static BsonDocument Row(int i) => new() { { "_id", Id(i) }, { "StartedAt", new BsonDateTime(i / 15) } };
        var keys = Enumerable.Range(1, 30001).Reverse().Select(i =>
            ApiLogQueries.Position.From(Id(i * 2), new BsonDateTime(i * 2 / 15))).ToArray();
        List<BsonDocument> added = [Row(5), Row(60003), Row(3), Row(59999), Row(1)];
        var ranked = ApiLogQueries.MergeAdditions(keys, 50000, added, 30001)!.Value;
        Assert.Equal(50005, ranked.Count);
        Assert.Equal(keys.Select(k => k.Id.AsString).Concat(added.Select(r => r["_id"].AsString))
            .OrderDescending(StringComparer.Ordinal).Take(30001), ranked.Keys.Select(k => k.Id.AsString));
        Assert.Equal(30001 * 32, ranked.Bytes);
        Assert.Null(ApiLogQueries.MergeAdditions(keys, 50000, [Row(4)], 30001));
        Assert.Null(ApiLogQueries.MergeAdditions(keys, 50000, [Row(3), Row(3)], 30001));
    }

    [Fact]
    public void ContinuationIncludesTiedIdsAndDoesNotLoseUndatedRows()
    {
        var undated = ApiLogQueries.FromBoundary("z", null);
        Assert.True(undated["StartedAt"].IsBsonNull);
        Assert.Equal("z", undated["$expr"]["$lte"][1]["$literal"].AsString);
        var cases = ApiLogQueries.FromBoundary("z", 456)["$or"].AsBsonArray;
        Assert.Equal(456, cases[0]["StartedAt"]["$lt"].AsBsonDateTime.MillisecondsSinceEpoch);
        Assert.Equal(456, cases[1]["StartedAt"].AsBsonDateTime.MillisecondsSinceEpoch);
        Assert.Equal("$_id", cases[1]["$expr"]["$lte"][0].AsString);
        Assert.Equal("z", cases[1]["$expr"]["$lte"][1]["$literal"].AsString);
        Assert.True(cases[2]["StartedAt"].IsBsonNull);
    }

    private sealed class HistorySource : TimeProvider
    {
        private static readonly DateTime At = DateTime.UnixEpoch.AddHours(1);
        public DateTimeOffset Now { get; set; } = DateTimeOffset.UnixEpoch;
        public override DateTimeOffset GetUtcNow() => Now;
        public Func<string, BsonValue> StoreId { get; init; } = id => new BsonString(id);
        private readonly Mock<IMongoCollection<ApiRequestLog>> _logs = new(MockBehavior.Strict);
        private readonly FilterDefinition<ApiRequestLog> _filter = Builders<ApiRequestLog>.Filter.Ne(x => x.Status, "running");
        public List<string> Ids { get; }
        public int Scans { get; private set; }
        public int Disposed { get; private set; }
        public Action? OnBatch { get; set; }
        public int Reads { get; private set; }
        public bool ReverseRows { get; set; }
        public bool ShiftTime { get; set; }
        public bool Preview { get; init; }
        public bool Broad { get; init; }
        public bool Wide { get; init; }
        private DateTime? From => Wide ? At.AddDays(-150) : null;
        public bool Insufficient { get; set; }
        public List<int> PreviewLimits { get; } = [];

        public HistorySource(int count)
        {
            Ids = Enumerable.Range(1, count).Reverse().Select(i => i.ToString("D5")).ToList();
            var serializer = BsonSerializer.LookupSerializer<ApiRequestLog>();
            var renderer = new RenderArgs<ApiRequestLog>(serializer, BsonSerializer.SerializerRegistry);
            _logs.SetupGet(x => x.Database).Returns(Mock.Of<IMongoDatabase>());
            _logs.SetupGet(x => x.DocumentSerializer).Returns(serializer);
            _logs.Setup(x => x.AggregateAsync(It.IsAny<PipelineDefinition<ApiRequestLog, BsonDocument>>(),
                    It.IsAny<AggregateOptions>(), It.IsAny<CancellationToken>()))
                .Returns((PipelineDefinition<ApiRequestLog, BsonDocument> pipeline, AggregateOptions options, CancellationToken _) =>
                {
                    var stages = pipeline.Render(renderer).Documents;
                    Assert.False(options.AllowDiskUse);
                    if (stages[0].Contains("$limit"))
                    {
                        if (!Preview) return Task.FromResult(Cursor<BsonDocument>([]));
                        var limit = stages[2]["$limit"].ToInt32();
                        PreviewLimits.Add(limit);
                        return Task.FromResult(Cursor([new BsonDocument
                        {
                            { "n", Broad ? Math.Min(limit, Ids.Count) : 60 },
                            { "floor", new BsonDateTime(At), Broad },
                            { "ids", new BsonArray(Ids.Take(60).Select(id =>
                                new BsonArray { new BsonDateTime(At), StoreId(id) })) }
                        }]));
                    }
                    Scans++;
                    var match = stages[0]["$match"].AsBsonDocument;
                    Assert.Equal("running", match["Status"]["$ne"].AsString);
                    Assert.Equal(new BsonDateTime(At), match["StartedAt"]["$lte"]);
                    var remaining = Ids.AsEnumerable();
                    if (Broad && stages[1]["$group"]["ids"].AsBsonDocument.Contains("$maxN"))
                    {
                        Assert.Equal(new BsonDocument("$natural", 1), options.Hint);
                        Assert.Equal(new BsonDateTime(At), stages[1]["$group"]["ids"]["$maxN"]["input"]["$cond"][0]["$gte"][1]);
                        var candidates = Ids.Take(Insufficient ? 50 : 30001);
                        return Task.FromResult(Cursor([new BsonDocument
                        {
                            { "total", Ids.Count },
                            { "ids", new BsonArray(candidates.Select(id => new BsonArray { new BsonDateTime(At), StoreId(id) })) }
                        }]));
                    }
                    if (match.TryGetValue("$or", out var bounds))
                    {
                        Assert.Null(options.Hint);
                        var last = bounds[1]["$expr"]["$lte"][1]["$literal"];
                        Assert.Equal(ApiLogQueries.FromBoundary(last, 3600000)["$or"], bounds);
                        remaining = remaining.Where(id => StoreId(id).CompareTo(last) <= 0);
                    }
                    else if (Broad) Assert.Equal(new BsonDocument("$natural", -1), options.Hint);
                    else Assert.Null(options.Hint);
                    Assert.Equal(ApiLogQueries.RankIds(30001, true), stages[1]);
                    var result = Ranked(remaining.Take(30001).Select(id => Pair(StoreId(id), 3600000)), remaining.Count());
                    return Task.FromResult<IAsyncCursor<BsonDocument>>(new TestCursor<BsonDocument>(
                        [[result]], OnBatch, () => Disposed++));
                });
            _logs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(),
                    It.IsAny<FindOptions<ApiRequestLog, ApiRequestLog>>(), It.IsAny<CancellationToken>()))
                .Returns((FilterDefinition<ApiRequestLog> query, FindOptions<ApiRequestLog, ApiRequestLog> options, CancellationToken _) =>
                {
                    Reads++;
                    var match = query.Render(renderer);
                    Assert.Equal("running", match["Status"]["$ne"].AsString);
                    Assert.Equal(new BsonDateTime(At), match["StartedAt"]["$lte"]);
                    Assert.Equal(ApiLogQueries.ListProjection(), options.Projection.Render(renderer).Document);
                    var selected = match["_id"]["$in"].AsBsonArray.ToList();
                    Assert.InRange(selected.Count, 1, 30);
                    if (ReverseRows) selected.Reverse();
                    var available = Ids.Select(StoreId).ToHashSet();
                    return Task.FromResult(Cursor(selected.Where(available.Contains)
                        .Select(id => new ApiRequestLog { Id = id.ToString()!, StartedAt = ShiftTime ? At.AddSeconds(-1) : At }).ToArray()));
                });
        }

        public Task<ApiLogQueries.HistoryPage> Start(CancellationToken ct = default) =>
            ApiLogQueries.FirstPageAsync(_logs.Object, _filter, new(From, At), false, 30, "viewer", ct, this);

        public Task<ApiLogQueries.HistoryPage> Total(string preview) =>
            ApiLogQueries.TotalAsync(_logs.Object, _filter, new(From, At), false, 30, preview, "viewer", default);

        public Task<ApiLogQueries.HistoryPage> Page(string key, int page, int size = 30, string viewer = "viewer", int shift = 0) =>
            ApiLogQueries.ContinueAsync(_logs.Object, _filter, new(From, At.AddDays(shift)), false, page, size, viewer, key, default);
    }

    private static IAsyncCursor<T> Cursor<T>(T[] rows) => new TestCursor<T>([rows]);

    private sealed class TestCursor<T>(IEnumerable<T[]> batches, Action? onBatch = null, Action? onDispose = null) : IAsyncCursor<T>
    {
        private readonly IEnumerator<T[]> _rows = batches.GetEnumerator();
        private bool _disposed;
        public IEnumerable<T> Current => _rows.Current;
        public bool MoveNext(CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!_rows.MoveNext()) return false;
            onBatch?.Invoke();
            return true;
        }

        public Task<bool> MoveNextAsync(CancellationToken cancellationToken = default) =>
            Task.FromResult(MoveNext(cancellationToken));

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _rows.Dispose();
            onDispose?.Invoke();
        }
    }
}
