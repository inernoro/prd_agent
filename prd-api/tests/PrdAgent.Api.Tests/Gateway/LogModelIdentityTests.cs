using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Costs;
using PrdAgent.LlmGw.Mongo;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

public sealed class LogModelIdentityTests
{
    private const string Old = "doubao-tts-1.0";
    private const string One = "seed-tts-1.0";
    private const string Concurrent = "seed-tts-1.0-concurr";

    private static BsonDocument Speech(string id, string model, params string[] resources) => new()
    {
        { "_id", id }, { "RequestType", "tts" }, { "ExchangeTransformerType", "doubao-tts" },
        { "Model", model }, { "LogicalModelPublicId", "test-route" },
        { "Provider", "语音合成 1.0 字符版" }, { "Status", "succeeded" },
        { "ApiBase", "https://openspeech.bytedance.com" }, { "PriceCurrency", "CNY" },
        { "AnswerText", """{"usage":{"text_words":123}}""" },
        { "ProviderAttempts", new BsonArray(resources.Select(r => new LlmProviderAttempt
            { Model = model, SpeechBillingResourceId = r, ReachedProvider = true }.ToBsonDocument())) }
    };

    [Theory]
    [InlineData("tts", "doubao-tts", Old, One)]
    [InlineData("tts", "doubao-tts", One, One)]
    [InlineData("asr", "doubao-tts", Old, Old)]
    [InlineData("tts", "other", Old, Old)]
    [InlineData("chat", "other", "future-model-28", "future-model-28")]
    public void Reads_KeepHistoricalEvidenceAndRespectTheProtocol(string type, string adapter, string stored, string expected)
    {
        var row = Speech("old", stored).Set("RequestType", type).Set("ExchangeTransformerType", adapter);
        var original = row.DeepClone();
        Assert.Equal(expected, LogModelIdentity.Read(row));
        Assert.Equal(expected, LogModelIdentity.Read(row, new BsonDocument("Model", stored)));
        Assert.Equal(expected, LogModelIdentity.ForOverview(row));
        Assert.Equal("another-version", LogModelIdentity.Read(row, new BsonDocument("Model", "another-version")));
        Assert.Equal(original, row);
    }

    [Fact]
    public void UnknownResource_IsDistinctFromMissingLegacyEvidence()
    {
        Assert.False(new LlmProviderAttempt().ToBsonDocument().Contains("SpeechBillingResourceId"));
        var row = Speech("unknown", "", "");
        Assert.Equal("", row["ProviderAttempts"][0]["SpeechBillingResourceId"].AsString);
        Assert.Null(LogModelIdentity.ForOverview(row));
        Assert.Equal("test-route", LogModelIdentity.ForOverview(row.Set("ExchangeTransformerType", "other")));
    }

    [Fact]
    public void RetriedSpeech_OnlyLabelsTheLastProvenRoute()
    {
        var row = Speech("retry", One, One).Set("OfferingId", "first");
        var attempts = row["ProviderAttempts"].AsBsonArray;
        attempts.Insert(0, new BsonDocument("Stage", "candidate"));
        Assert.Equal("first", LogModelIdentity.ReadOfferingId(row));
        attempts.Add(new BsonDocument("Stage", "send"));
        Assert.Null(LogModelIdentity.ReadOfferingId(row));
        attempts[2].AsBsonDocument.Set("SpeechOfferingId", "last");
        Assert.Equal("last", LogModelIdentity.ReadOfferingId(row));
        Assert.Equal("first", LogModelIdentity.ReadOfferingId(row.Set("ExchangeTransformerType", "other")));
    }

    [Fact, Trait("Category", "Integration")]
    public async Task Mongo_PreservesReceiptsAndGroupsOnlyTheMatchingSpeechVersion()
    {
        // 仅计算内联样例，不向测试库写入请求或调用厂商。
        var uri = Environment.GetEnvironmentVariable("LLMGW_TRACE_TEST_MONGO")
            ?? throw new InvalidOperationException("请指定隔离的 LLMGW_TRACE_TEST_MONGO");
        var database = new MongoClient(uri).GetDatabase("gateway_spend_checks");
        var examples = new BsonArray
        {
            Speech("old", Old),
            Speech("old-no-proof", Old).Set("Provider", "并发版"),
            Speech("unrelated", Old).Set("ExchangeTransformerType", "other"),
            Speech("v1", One, One).Set("Provider", "renamed"),
            Speech("v2", "seed-tts-2.0", "seed-tts-2.0"),
            Speech("v3", "doubao-seed-tts-3.0", "volc.seedtts3.default").Set("ApiBase", "https://voice.cn-beijing.volces.com"),
            Speech("last-char", One, Concurrent, One), Speech("last-concurrent", One, One, Concurrent),
            Speech("unknown", Old, ""), Speech("missing", One, One).Set("AnswerText", "{}"),
            Speech("changed-label", "future-label", One),
            Speech("untrusted", One, One).Set("ApiBase", "https://openspeech.bytedance.com.invalid"),
            Speech("actual", One, One).Set("ProviderReportedCost", 0.2m).Set("ProviderCostCurrency", "USD"),
            Speech("snapshot", One, One).Set("EstimatedCost", 0.1m).Set("EstimatedCostCurrency", "CNY").Set("CostStatus", "priced"),
        };
        static BsonDocument Filter(string id) => new("$match", LogModelIdentity.Filter(id)
            .Render(new RenderArgs<BsonDocument>(BsonSerializer.LookupSerializer<BsonDocument>(), BsonSerializer.SerializerRegistry)));
        var facets = new BsonDocument
        {
            { "all", new BsonArray { GatewaySpend.WithSpend() } },
            { "tasks", new BsonArray { LogTaskQuery.TaskGroupPreProjectStage, GatewaySpend.WithSpend() } },
            { "official", new BsonArray { Filter(One) } },
            { "unrelated", new BsonArray { Filter(Old) } }
        };
        var reply = await database.RunCommandAsync<BsonDocument>(new BsonDocument
        {
            { "aggregate", 1 }, { "cursor", new BsonDocument() },
            { "pipeline", new BsonArray { new BsonDocument("$documents", examples), new BsonDocument("$facet", facets) } }
        });
        var result = reply["cursor"]["firstBatch"][0];
        Dictionary<string, RequestSpend> Costs(string key) => result[key].AsBsonArray
            .ToDictionary(d => d["_id"].AsString, d => RequestSpend.Read(d.AsBsonDocument)!);
        var rows = Costs("all");
        var tasks = Costs("tasks");
        Assert.Equal(examples.Count, rows.Count);
        foreach (var (id, amount) in rows) Assert.Equal(amount, tasks[id]);
        foreach (var key in new[] { "v1", "old", "last-char", "changed-label" })
            Assert.Equal(0.0615m, rows[key].Cny);
        Assert.Equal(0.0369m, rows["v2"].Cny);
        Assert.Equal(0.01845m, rows["v3"].Cny);
        Assert.Equal(0.2m, rows["actual"].Usd);
        Assert.Null(rows["actual"].Cny);
        Assert.Equal(0.1m, rows["snapshot"].Cny);
        foreach (var key in new[] { "old-no-proof", "last-concurrent", "unknown", "missing", "untrusted", "unrelated" })
        {
            Assert.Null(rows[key].Cny);
            Assert.Equal("speech_pending", rows[key].Source);
        }
        Assert.Equal("unrelated", Assert.Single(result["unrelated"].AsBsonArray)["_id"].AsString);
        var official = result["official"].AsBsonArray.Select(row => row["_id"].AsString).ToList();
        Assert.Contains("old", official);
        Assert.Contains("last-concurrent", official);
        Assert.DoesNotContain("unrelated", official);
        Assert.DoesNotContain("v2", official);
    }
}
