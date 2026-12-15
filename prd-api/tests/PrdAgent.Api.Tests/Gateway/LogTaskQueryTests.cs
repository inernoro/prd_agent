using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

[Trait("Category", "Integration")]
public sealed class LogTaskQueryTests
{
    [Fact]
    public async Task Page_UsesRecordedAmountsBeforeEstimates_AndKeepsCurrenciesSeparate()
    {
        var connection = Environment.GetEnvironmentVariable("LLMGW_TRACE_TEST_MONGO")
            ?? throw new InvalidOperationException("显式指定隔离 Mongo：LLMGW_TRACE_TEST_MONGO");
        var mongo = new MongoClient(connection);
        var db = mongo.GetDatabase("task_cost_" + Guid.NewGuid().ToString("N"));
        try
        {
            var logs = db.GetCollection<BsonDocument>("logs");
            BsonDocument Request(string run, int index) => new()
            {
                { "_id", $"{run}-{index}" }, { "SourceSystem", "map" }, { "RunId", run },
                { "TenantId", "a" }, { "StartedAt", DateTime.UnixEpoch.AddSeconds(index) },
                { "EndedAt", DateTime.UnixEpoch.AddSeconds(index + 2) }, { "Status", "succeeded" }
            };

            // Ten vendor charges despite missing gateway prices, plus two rows without usage.
            var rows = Enumerable.Range(0, 12).Select(i => Request("actual", i)).ToList();
            foreach (var row in rows.Take(10))
            {
                row["ProviderReportedCost"] = new BsonDecimal128(0.11425m);
                row["CostStatus"] = "unpriced";
                row["InputTokens"] = 2;
                row["OutputTokens"] = 5;
            }
            rows[0]["EstimatedCost"] = 99;
            rows[0]["EstimatedCostCurrency"] = "CNY";
            rows[1]["ProviderCostCurrency"] = " usd ";
            rows[10]["CostStatus"] = "no_usage";

            var mixed = Enumerable.Range(0, 7).Select(i => Request("mixed", i)).ToArray();
            mixed[0]["EstimatedCost"] = "1.23";
            mixed[0]["EstimatedCostCurrency"] = "CNY";
            mixed[0]["CostStatus"] = "stale_currency";
            mixed[1]["ProviderReportedCost"] = 2;
            mixed[1]["ProviderCostCurrency"] = "cny";
            mixed[2]["ProviderReportedCost"] = 0;
            mixed[2]["EstimatedCost"] = 99;
            mixed[3]["EstimatedCost"] = 3;
            mixed[4]["EstimatedCostUsd"] = 4;
            mixed[4]["InputTokens"] = 6;
            mixed[5]["CostStatus"] = "unpriced";
            mixed[6]["OutputTokens"] = 0;
            rows.AddRange(mixed);
            rows.Add(Request("unknown", 0));
            rows.Add(Request("unknown", 1).Add("CostStatus", "unpriced"));
            rows.Add(Request("actual", 15).Set("TenantId", "b").Add("ProviderReportedCost", 500));
            await logs.InsertManyAsync(rows);

            async Task<LogTaskSummary> TaskAt(int page, string run)
            {
                var data = await LogTaskQuery.PageAsync(logs, Builders<BsonDocument>.Filter.Eq("TenantId", "a"),
                    page, 1, d => new LlmLogListItem { Id = d["_id"].AsString }, CancellationToken.None);
                Assert.Equal(3, data.Total);
                var item = Assert.Single(data.Items);
                Assert.Equal(run + "-0", item.Id);
                return Assert.IsType<LogTaskSummary>(item.TaskSummary);
            }

            var actual = await TaskAt(1, "actual");
            Assert.Equal(12, actual.Count);
            Assert.Equal(20, actual.InputTokens);
            Assert.Equal(50, actual.OutputTokens);
            Assert.Equal(70, actual.Tokens);
            Assert.Equal(13000, actual.ElapsedMs);
            Assert.Equal(1.1425m, actual.CostUsd);
            Assert.Equal(new LogTaskCost("USD", 1.1425m, 10, 0), Assert.Single(actual.Costs));
            Assert.Equal(0, actual.MissingCost);
            Assert.Equal(2, actual.NoUsageCount);

            var separate = await TaskAt(2, "mixed");
            Assert.Equal(0m, separate.CostUsd);
            Assert.Equal(0, separate.OutputTokens);
            Assert.Equal(2, separate.MissingCost);
            Assert.Equal(1, separate.NoUsageCount);
            Assert.Collection(separate.Costs,
                c => Assert.Equal(new LogTaskCost("CNY", 3.23m, 1, 1), c),
                c => Assert.Equal(new LogTaskCost("USD", 0m, 1, 0), c),
                c => Assert.Equal(new LogTaskCost(null, 3m, 0, 1), c));

            var unknown = await TaskAt(3, "unknown");
            Assert.Empty(unknown.Costs);
            Assert.Null(unknown.CostUsd);
            Assert.Null(unknown.InputTokens);
            Assert.Null(unknown.OutputTokens);
            Assert.Equal(1, unknown.MissingCost);
            Assert.Equal(1, unknown.NoUsageCount);
        }
        finally
        {
            await mongo.DropDatabaseAsync(db.DatabaseNamespace.DatabaseName);
        }
    }
}
