using System.Net;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Provisioning;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

public sealed class FalImageLayeringLogTests
{
    private const string Official = "fal-ai/qwen-image-layered";
    private const string Route = FalImageLayeringProvisioning.ModelId;

    [Theory]
    [InlineData(FalImageLayeringProvisioning.TargetUrl, Route, Official)]
    [InlineData("https://fal.run/fal-ai/qwen-image-layered/", "custom-route", Official)]
    [InlineData("https://queue.fal.run/fal-ai/qwen-image-layered", Route, Official)]
    [InlineData("http://fal.run/fal-ai/qwen-image-layered", Route, "")]
    [InlineData("https://fal.run:9000/fal-ai/qwen-image-layered", Route, "")]
    [InlineData("https://fal.run.invalid/fal-ai/qwen-image-layered", Route, "")]
    [InlineData("https://fal.run/fal-ai/qwen-image-layered/other", Route, "")]
    public async Task RawLogs_UseTheActualEndpointWithoutChangingRoutingOrCost(string url, string alias, string expected)
    {
        var provider = new Provider();
        var (start, done) = await Send(provider, url, alias);
        var wire = Assert.Single(provider.Requests);
        Assert.Equal(url.TrimEnd('/'), wire.Url);
        Assert.Null(wire.Body["model"]);
        Assert.Equal(3, wire.Body["num_layers"]!.GetValue<int>());
        Assert.Equal("https://example.com/input.png", wire.Body["image_url"]!.GetValue<string>());
        Assert.Equal("layer-offering", start.OfferingId);
        Assert.Equal(0.13m, start.PricePerCall);
        Assert.Equal(0.13m, done.EstimatedCallCost);
        Assert.Equal("USD", done.EstimatedCostCurrency);
        Assert.Equal(1, done.ImageSuccessCount);
        Assert.Equal(expected, start.Model);
        Assert.Equal(expected, Assert.Single(start.ProviderAttempts!).Model);
        Assert.Equal(expected, done.Model);
        Assert.Equal(expected, Assert.Single(done.ProviderAttempts!).Model);
        Assert.Null(Assert.Single(start.ProviderAttempts!).ProviderOfferingId);
        Assert.Equal("layer-offering", Assert.Single(done.ProviderAttempts!).ProviderOfferingId);
    }

    [Theory]
    [InlineData(FalImageLayeringProvisioning.TargetUrl, "https://proxy.example/fal-ai/qwen-image-layered", Official, "")]
    [InlineData("https://proxy.example/fal-ai/qwen-image-layered", FalImageLayeringProvisioning.TargetUrl, "", Official)]
    public async Task Retry_RecordsEachEndpointAndUsesOnlyTheSuccessfulPrice(
        string firstUrl, string secondUrl, string first, string last)
    {
        var provider = new Provider(rejectFirst: true);
        var (start, done) = await Send(provider, firstUrl, Route, new ModelResolutionResult
        {
            Success = true, IsExchange = true, PlatformType = "exchange", ActualPlatformId = "alternate",
            ActualModel = "alternate-route", ApiUrl = secondUrl, ExchangeTransformerType = "fal-image-layered",
            OfferingId = "alternate-offering", PricePerCall = 0.09m, PriceCurrency = "USD",
        });
        Assert.Equal(new[] { firstUrl, secondUrl }, provider.Requests.Select(request => request.Url));
        Assert.Equal(first, start.Model);
        Assert.Equal(first, Assert.Single(start.ProviderAttempts!).Model);
        Assert.Equal(last, done.Model);
        Assert.Equal(0.09m, done.EstimatedCallCost);
        Assert.Equal(new[] { first, last }, done.ProviderAttempts!.Select(a => a.Model));
        Assert.Equal(new[] { "layer-offering", "alternate-offering" }, done.ProviderAttempts!.Select(a => a.ProviderOfferingId));
        Assert.Equal(new int?[] { 403, 200 }, done.ProviderAttempts!.Select(a => a.StatusCode));
    }

    [Fact]
    public async Task UnsentRequest_DoesNotClaimAnOfferingOrModel()
    {
        var (_, done) = await Send(new Provider(failBeforeSend: true), FalImageLayeringProvisioning.TargetUrl,
            Route, expectSuccess: false);
        var attempt = Assert.Single(done.ProviderAttempts!);
        Assert.False(attempt.ReachedProvider);
        Assert.Null(attempt.ProviderOfferingId);
        Assert.Equal(string.Empty, attempt.Model);
        Assert.Equal(string.Empty, done.Model);
        var row = new BsonDocument
        {
            { "Model", done.Model },
            { "LogicalModelPublicId", "image-layering" },
            { "ProviderAttempts", new BsonArray { attempt.ToBsonDocument() } }
        };
        Assert.Null(LogModelIdentity.ForOverview(row));
    }

    [Fact]
    public void HistoricalLogs_OnlyProjectTheLayeringRouteAndPreserveTheEvidence()
    {
        var row = new BsonDocument
        {
            { "RequestType", "generation" }, { "ExchangeTransformerType", "fal-image-layered" },
            { "Model", Route }, { "LogicalModelPublicId", "image-layering" },
            { "ApiBase", FalImageLayeringProvisioning.TargetUrl }, { "Path", Official },
            { "OfferingId", "old-offering" }, { "EstimatedCost", 0.25m }
        };
        var original = row.DeepClone();
        Assert.Equal(Official, LogModelIdentity.Read(row));
        Assert.Equal(Official, LogModelIdentity.Read(row, new BsonDocument("Model", Route)));
        Assert.Equal(Official, LogModelIdentity.ForOverview(row));
        Assert.Equal("old-offering", LogModelIdentity.ReadOfferingId(row));
        Assert.Equal(original, row);
        Assert.Null(LogModelIdentity.Read(row.Set("ApiBase", "https://fal.run.invalid")));
        row.Set("ApiBase", "https://fal.run");
        Assert.Equal(Official, LogModelIdentity.Read(row));
        Assert.False(new LlmProviderAttempt().ToBsonDocument().Contains("ProviderOfferingId"));
        var attempts = new BsonArray { new BsonDocument("Stage", "send"), new BsonDocument("Stage", "send") };
        row.Set("ProviderAttempts", attempts);
        Assert.Null(LogModelIdentity.ReadOfferingId(row));
        attempts[1].AsBsonDocument.Set("ProviderOfferingId", "last");
        Assert.Equal("last", LogModelIdentity.ReadOfferingId(row));
        attempts[1].AsBsonDocument.Set("ProviderOfferingId", "");
        Assert.Null(LogModelIdentity.ReadOfferingId(row));
        attempts[0].AsBsonDocument.Set("ReachedProvider", false);
        attempts[1].AsBsonDocument.Set("ReachedProvider", false);
        Assert.Null(LogModelIdentity.ReadOfferingId(row));
        Assert.Null(LogModelIdentity.ForOverview(row.Set("Model", "")));
        Assert.Equal(Route, LogModelIdentity.Read(row.Set("Model", Route).Set("ExchangeTransformerType", "other")));
    }

    [Fact]
    public void HistoricalRetry_DoesNotLendTheFinalEndpointOrTheFirstOfferingToOtherAttempts()
    {
        var first = new BsonDocument { { "Stage", "send" }, { "Model", Route }, { "ReachedProvider", false } };
        var last = new BsonDocument { { "Stage", "send" }, { "Model", Route }, { "ReachedProvider", true } };
        var row = new BsonDocument
        {
            { "RequestType", "generation" }, { "ExchangeTransformerType", "fal-image-layered" },
            { "Model", Route }, { "OfferingId", "first" }, { "ApiBase", FalImageLayeringProvisioning.TargetUrl },
            { "Path", Official }, { "ProviderAttempts", new BsonArray { first, last } }
        };
        Assert.Null(LogModelIdentity.ReadOfferingId(row));
        Assert.Null(LogModelIdentity.Read(row, first));
        Assert.Null(LogModelIdentity.Read(row, new BsonDocument { { "Model", Route }, { "Stage", "candidate" } }));
        Assert.Equal(Official, LogModelIdentity.Read(row));
        Assert.Equal(Official, LogModelIdentity.Read(row, last));
        first.Set("ReachedProvider", true);
        Assert.Null(LogModelIdentity.Read(row, first));
        Assert.Equal(Official, LogModelIdentity.Read(row, last));
        first.Set("ReachedProvider", false);
        last.Set("ReachedProvider", false);
        Assert.Null(LogModelIdentity.Read(row));
        Assert.Null(LogModelIdentity.ForOverview(row));
    }

    [Fact]
    public void HistoricalLayering_RequiresTheFinalSendOnlyWhenAttemptsExist()
    {
        var attempts = new BsonArray();
        var row = new BsonDocument
        {
            { "RequestType", "generation" }, { "ExchangeTransformerType", "fal-image-layered" },
            { "Model", Route }, { "OfferingId", "primary" }, { "ApiBase", FalImageLayeringProvisioning.TargetUrl },
            { "Path", Official }, { "ProviderAttempts", attempts }
        };
        Assert.Equal(Official, LogModelIdentity.ForOverview(row));
        Assert.Equal("primary", LogModelIdentity.ReadOfferingId(row));
        attempts.Add(new BsonDocument { { "Stage", "candidate" }, { "Model", Route } });
        Assert.Null(LogModelIdentity.Read(row));
        Assert.Null(LogModelIdentity.ReadOfferingId(row));

        var legacy = new BsonDocument("Model", Route);
        attempts.Add(legacy);
        var poll = new BsonDocument { { "Stage", "poll" }, { "Model", Route }, { "ReachedProvider", true } };
        attempts.Add(poll);
        Assert.Equal(Official, LogModelIdentity.Read(row, legacy));
        Assert.Null(LogModelIdentity.Read(row, poll));
        Assert.Equal("primary", LogModelIdentity.ReadOfferingId(row));

        // 旧主记录的末次端点属于未发出的备选，不能据此识别前一次发送。
        legacy.Set("ReachedProvider", true);
        attempts.Add(new BsonDocument { { "Stage", "send" }, { "Model", Route }, { "ReachedProvider", false } });
        Assert.Null(LogModelIdentity.Read(row));
        Assert.Null(LogModelIdentity.Read(row, legacy));
        Assert.Null(LogModelIdentity.ReadOfferingId(row));
        legacy.Set("ProviderOfferingId", "proven");
        Assert.Equal("proven", LogModelIdentity.ReadOfferingId(row));
    }

    [Fact]
    public void Verification_AcceptsBothLogVersionsForSuccessfulLayersOnly()
    {
        var args = new RenderArgs<BsonDocument>(BsonSerializer.LookupSerializer<BsonDocument>(), BsonSerializer.SerializerRegistry);
        var filter = ImageLayeringCapabilityRules.VerifiedLogFilter("tenant-a").Render(args);
        Assert.Equal("tenant-a", filter["TenantId"].AsString);
        Assert.Equal("image-layering", filter["LogicalModelPublicId"].AsString);
        Assert.Equal(new BsonArray { Official, Route }, filter["Model"]["$in"]);
        Assert.Equal(200, filter["StatusCode"]["$gte"].AsInt32);
        Assert.Equal(300, filter["StatusCode"]["$lt"].AsInt32);
        Assert.Equal(0, filter["ImageSuccessCount"]["$gt"].AsInt32);

        var matches = LogModelIdentity.Filter(Official).Render(args)["$or"].AsBsonArray;
        Assert.Equal(Official, matches[0]["Model"].AsString);
        Assert.Equal(Route, matches[1]["Model"].AsString);
        Assert.Equal("generation", matches[1]["RequestType"].AsString);
        Assert.Equal("fal-image-layered", matches[1]["ExchangeTransformerType"].AsString);
        Assert.Equal(Official, matches[1]["Path"].AsString);
        Assert.Contains(FalImageLayeringProvisioning.TargetUrl, matches[1]["ApiBase"]["$in"].AsBsonArray.Select(x => x.AsString));
        var evidence = matches[1]["$or"].AsBsonArray;
        Assert.False(evidence[0]["ProviderAttempts.0"]["$exists"].AsBoolean);
        var reduce = evidence[1]["$expr"]["$reduce"];
        Assert.False(reduce["initialValue"].AsBoolean);
        Assert.Contains("$$this.Stage", reduce["in"].ToJson());
        Assert.Contains("$$this.ReachedProvider", reduce["in"].ToJson());
    }

    private static async Task<(LlmLogStart, LlmLogDone)> Send(Provider provider, string url, string alias,
        ModelResolutionResult? retry = null, bool expectSuccess = true)
    {
        var logs = new Mock<ILlmRequestLogWriter>();
        logs.Setup(l => l.StartAsync(It.IsAny<LlmLogStart>(), It.IsAny<CancellationToken>())).ReturnsAsync("layers");
        var gateway = new LlmGateway(Mock.Of<IModelResolver>(), provider, NullLogger<LlmGateway>.Instance, logs.Object);
        var result = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = AppCallerRegistry.VisualAgent.Image.Layering,
            ModelType = ModelTypes.ImageGen,
            RequestBody = new JsonObject { ["n"] = 3, ["image_url"] = "https://example.com/input.png" },
        }, new GatewayModelResolution
        {
            Success = true, IsExchange = true, PlatformType = "exchange", ActualPlatformId = "layer-exchange",
            ActualModel = alias, ApiUrl = url, ExchangeTransformerType = FalImageLayeringProvisioning.TransformerType,
            OfferingId = "layer-offering", LogicalModelPublicId = FalImageLayeringProvisioning.CapabilityId,
            PricePerCall = 0.13m, PriceCurrency = "USD",
            RetryCandidates = retry is null ? null : [retry],
        });
        Assert.Equal(expectSuccess, result.Success);
        if (expectSuccess) Assert.Equal(retry?.ActualModel ?? alias, result.Resolution!.ActualModel);
        return ((LlmLogStart)logs.Invocations.Single(i => i.Method.Name == "StartAsync").Arguments[0],
            (LlmLogDone)logs.Invocations.Single(i => i.Method.Name == "MarkDone").Arguments[1]);
    }

    private sealed class Provider(bool rejectFirst = false, bool failBeforeSend = false) : HttpMessageHandler, IHttpClientFactory
    {
        public List<(string Url, JsonNode Body)> Requests { get; } = [];
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (failBeforeSend) throw new HttpRequestException(HttpRequestError.NameResolutionError, "No connection");
            Requests.Add((request.RequestUri!.AbsoluteUri, JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct))!));
            if (rejectFirst && Requests.Count == 1)
                return new HttpResponseMessage(HttpStatusCode.Forbidden) { Content = new StringContent("{}") };
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"images":[{"url":"https://example.com/layer.png"}]}""")
            };
        }
    }
}
