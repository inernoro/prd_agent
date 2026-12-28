using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Api.Tests.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.LlmGateway.Transformers;
using Shouldly;
using Xunit;
using PrdAgent.Core.LlmGateway;

namespace PrdAgent.Api.Tests.Gateway;

public class DoubaoAsrTransformerTests
{
    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    public async Task AsyncSubmitOrQueryOverdue_PreservesBillingCauseAndResolution(int failOnRequest)
    {
        var http = new DoubaoAsyncHttpClientFactory(failOnRequest: failOnRequest);
        var logs = new CapturingLogWriter();
        var gateway = new LlmGateway(new NoopModelResolver(), http, NullLogger<LlmGateway>.Instance, logs);
        var result = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = AppCallerRegistry.DocumentStoreAgent.Subtitle.Audio, ModelType = ModelTypes.Asr,
            RequestBody = new JsonObject { ["audio_data"] = "UklGRg==" },
        }, DoubaoResolution());
        Assert.False(result.Success); Assert.Equal(GatewayBillingFailure.AccountOverdue, result.ErrorCode);
        Assert.Contains("账户欠费", result.ErrorMessage); Assert.Contains("补缴费用", result.ErrorMessage);
        Assert.Equal("Doubao ASR", result.Resolution?.ActualPlatformName);
        Assert.Equal(failOnRequest, http.RequestUris.Count);
        Assert.Equal("bigmodel", logs.Done!.Model);
        Assert.All(logs.Done.ProviderAttempts!, attempt => Assert.Equal("bigmodel", attempt.Model));
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_SubmitSuccessMustQueryBeforeTransformingResponse()
    {
        var http = new DoubaoAsyncHttpClientFactory();
        var gateway = new LlmGateway(
            new NoopModelResolver(),
            http,
            NullLogger<LlmGateway>.Instance);

        var response = await gateway.SendRawWithResolutionAsync(
            new GatewayRawRequest
            {
                AppCallerCode = AppCallerRegistry.DocumentStoreAgent.Subtitle.Audio,
                ModelType = ModelTypes.Asr,
                RequestBody = new JsonObject { ["audio_data"] = "UklGRg==" },
            },
            new GatewayModelResolution
            {
                Success = true,
                ActualModel = "doubao-asr-bigmodel",
                ActualPlatformId = "doubao-exchange",
                ActualPlatformName = "Doubao ASR",
                PlatformType = "exchange",
                ApiUrl = "https://openspeech.example/api/v3/auc/bigmodel/submit",
                ApiKey = "app-id|access-key",
                IsExchange = true,
                ExchangeName = "Doubao ASR",
                ExchangeAuthScheme = "DoubaoAsr",
                ExchangeTransformerType = "doubao-asr",
            });

        response.Success.ShouldBeTrue(response.ErrorMessage);
        http.RequestUris.Count.ShouldBe(2);
        http.RequestUris[0].ShouldEndWith("/submit");
        http.RequestUris[1].ShouldEndWith("/query");
        JsonNode.Parse(response.Content!)!["text"]!.GetValue<string>()
            .ShouldBe("真实查询结果");
    }

    [Theory]
    [InlineData("volc.bigasr.auc")]
    [InlineData("volc.seedasr.auc")]
    public async Task SendRawWithResolutionAsync_PendingQueryMustContinueUntilComplete(string resource)
    {
        var http = new DoubaoAsyncHttpClientFactory(pendingQueryCount: 1);
        var logs = new CapturingLogWriter();
        var gateway = new LlmGateway(
            new NoopModelResolver(),
            http,
            NullLogger<LlmGateway>.Instance, logs);

        var response = await gateway.SendRawWithResolutionAsync(
            new GatewayRawRequest
            {
                AppCallerCode = AppCallerRegistry.DocumentStoreAgent.Subtitle.Audio,
                ModelType = ModelTypes.Asr,
                RequestBody = new JsonObject { ["audio_data"] = "UklGRg==", ["model_name"] = "caller-guess" },
            },
            DoubaoResolution(resource));

        response.Success.ShouldBeTrue(response.ErrorMessage);
        http.RequestUris.Count.ShouldBe(3);
        http.RequestUris[1].ShouldEndWith("/query");
        http.RequestUris[2].ShouldEndWith("/query");
        Assert.Equal(new string?[] { "bigmodel", null, null }, http.Models);
        Assert.All(http.Resources, actual => Assert.Equal(resource, actual));
        Assert.Equal("doubao-asr-bigmodel", response.Resolution!.ActualModel);
        Assert.Equal("bigmodel", logs.Start!.Model);
        Assert.Equal("bigmodel", Assert.Single(logs.Start.ProviderAttempts!).Model);
        Assert.Equal("bigmodel", logs.Done!.Model);
        Assert.Equal(new[] { "send", "poll", "poll" }, logs.Done.ProviderAttempts!.Select(a => a.Stage));
        Assert.All(logs.Done.ProviderAttempts!, attempt => Assert.Equal("bigmodel", attempt.Model));
        Assert.Null(logs.Done.ProviderReportedCost);
        JsonNode.Parse(response.Content!)!["text"]!.GetValue<string>()
            .ShouldBe("真实查询结果");
    }

    [Fact]
    public async Task RetryOnAnotherProtocol_KeepsEachAttemptAndTheWinningRouteDistinct()
    {
        var http = new DoubaoAsyncHttpClientFactory(failOnRequest: 1);
        var logs = new CapturingLogWriter();
        var gateway = new LlmGateway(new NoopModelResolver(), http, NullLogger<LlmGateway>.Instance, logs);
        var backup = new ModelResolutionResult
        {
            Success = true, ActualModel = "other-asr", ActualPlatformId = "backup", OfferingId = "backup-asr",
            PlatformType = "exchange", IsExchange = true, ExchangeTransformerType = "passthrough",
            ApiUrl = "https://example.test/transcriptions", ApiKey = "test",
        };
        var result = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = AppCallerRegistry.DocumentStoreAgent.Subtitle.Audio, ModelType = ModelTypes.Asr,
            RequestBody = new JsonObject { ["audio_data"] = "UklGRg==" },
        }, DoubaoResolution(retry: backup));

        Assert.True(result.Success, result.ErrorMessage);
        Assert.Equal(new string?[] { "bigmodel", null }, http.Models);
        Assert.Equal(new[] { "bigmodel", "other-asr" }, logs.Done!.ProviderAttempts!.Select(a => a.Model));
        Assert.Equal("other-asr", logs.Done.Model);
        Assert.Equal(new[] { "primary-asr", "backup-asr" }, logs.Done.ProviderAttempts!.Select(a => a.ProviderOfferingId));
        Assert.Equal("backup-asr", LlmProviderAttempt.LastRoutedSend(logs.Done.ProviderAttempts)?.ProviderOfferingId);
    }

    [Fact]
    public void TransformResponse_ShouldReadCurrentResultObjectWithUtterances()
    {
        var raw = (JsonObject)JsonNode.Parse("""
        {
          "audio_info": { "duration": 2499 },
          "result": {
            "additions": { "duration": "2499" },
            "text": "关闭透传。",
            "utterances": [
              {
                "start_time": 450,
                "end_time": 1530,
                "speaker_id": "0",
                "text": "关闭透传。"
              }
            ]
          }
        }
        """)!;

        var transformed = new DoubaoAsrTransformer().TransformResponse(raw, null);

        transformed["text"]!.GetValue<string>().ShouldBe("关闭透传。");
        var segments = transformed["segments"]!.AsArray();
        segments.Count.ShouldBe(1);
        segments[0]!["start"]!.GetValue<double>().ShouldBe(0.45);
        segments[0]!["end"]!.GetValue<double>().ShouldBe(1.53);
        segments[0]!["text"]!.GetValue<string>().ShouldBe("关闭透传。");
        segments[0]!["speaker"]!.GetValue<string>().ShouldBe("0");
    }

    [Fact]
    public void TransformResponse_ShouldKeepLegacyResultArraySupport()
    {
        var raw = (JsonObject)JsonNode.Parse("""
        {
          "result": [
            {
              "additions": { "duration": "1200" },
              "text": "第一段。"
            },
            {
              "additions": { "duration": "800" },
              "text": "第二段。"
            }
          ]
        }
        """)!;

        var transformed = new DoubaoAsrTransformer().TransformResponse(raw, null);

        transformed["text"]!.GetValue<string>().ShouldBe("第一段。第二段。");
        var segments = transformed["segments"]!.AsArray();
        segments.Count.ShouldBe(2);
        segments[0]!["start"]!.GetValue<double>().ShouldBe(0);
        segments[0]!["end"]!.GetValue<double>().ShouldBe(1.2);
        segments[1]!["start"]!.GetValue<double>().ShouldBe(1.2);
        segments[1]!["end"]!.GetValue<double>().ShouldBe(2);
    }

    private static GatewayModelResolution DoubaoResolution(string? resource = null, ModelResolutionResult? retry = null)
        => new()
        {
            Success = true,
            ActualModel = "doubao-asr-bigmodel",
            ActualPlatformId = "doubao-exchange",
            ActualPlatformName = "Doubao ASR",
            PlatformType = "exchange",
            ApiUrl = "https://openspeech.example/api/v3/auc/bigmodel/submit",
            ApiKey = "app-id|access-key",
            IsExchange = true,
            ExchangeName = "Doubao ASR",
            ExchangeAuthScheme = "DoubaoAsr",
            ExchangeTransformerType = "doubao-asr",
            ExchangeTransformerConfig = resource is null ? null : new() { ["resourceId"] = resource },
            OfferingId = "primary-asr", RetryCandidates = retry is null ? null : [retry],
        };

    private sealed class DoubaoAsyncHttpClientFactory(int pendingQueryCount = 0, int? failOnRequest = null) : IHttpClientFactory
    {
        private int _requestCount;
        private int PendingQueryCount { get; } = pendingQueryCount;
        private int? FailOnRequest { get; } = failOnRequest;
        public List<string> RequestUris { get; } = [];
        public List<string?> Models { get; } = [];
        public List<string> Resources { get; } = [];

        public HttpClient CreateClient(string name)
            => new(new DoubaoAsyncHttpMessageHandler(this));

        private sealed class DoubaoAsyncHttpMessageHandler(DoubaoAsyncHttpClientFactory owner)
            : HttpMessageHandler
        {
            protected override async Task<HttpResponseMessage> SendAsync(
                HttpRequestMessage request,
                CancellationToken cancellationToken)
            {
                owner.RequestUris.Add(request.RequestUri?.ToString() ?? string.Empty);
                var payload = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancellationToken));
                owner.Models.Add(payload?["request"]?["model_name"]?.GetValue<string>());
                owner.Resources.Add(request.Headers.TryGetValues("X-Api-Resource-Id", out var values) ? values.Single() : "");
                var requestNumber = Interlocked.Increment(ref owner._requestCount);
                if (requestNumber == owner.FailOnRequest)
                {
                    var denied = new HttpResponseMessage(System.Net.HttpStatusCode.Forbidden)
                    {
                        Content = new StringContent("{\"error\":{\"code\":\"AccountOverdueError\",\"message\":\"rejected\"}}"),
                    };
                    denied.Headers.TryAddWithoutValidation("X-Api-Status-Code", "45000000");
                    denied.Headers.TryAddWithoutValidation("X-Api-Message", "账户欠费");
                    return denied;
                }
                var isSubmit = requestNumber == 1;
                var isPendingQuery = requestNumber > 1
                    && requestNumber <= owner.PendingQueryCount + 1;
                var body = isSubmit || isPendingQuery
                    ? "{}"
                    : """
                      {
                        "result": {
                          "text": "真实查询结果",
                          "utterances": [
                            { "start_time": 0, "end_time": 1000, "text": "真实查询结果" }
                          ]
                        }
                      }
                      """;
                var response = new HttpResponseMessage(System.Net.HttpStatusCode.OK)
                {
                    Content = new StringContent(body),
                };
                response.Headers.TryAddWithoutValidation(
                    "X-Api-Status-Code",
                    isPendingQuery ? "20000001" : "20000000");
                return response;
            }
        }
    }

    private sealed class NoopModelResolver : IModelResolver
    {
        public Task<ModelResolutionResult> ResolveAsync(
            string appCallerCode,
            string modelType,
            string? expectedModel = null,
            string? pinnedPlatformId = null,
            string? pinnedModelId = null,
            CancellationToken ct = default)
            => throw new InvalidOperationException("发送阶段不应重新 Resolve");

        public Task<List<AvailableModelPool>> GetAvailablePoolsAsync(
            string appCallerCode,
            string modelType,
            CancellationToken ct = default)
            => Task.FromResult(new List<AvailableModelPool>());

        public Task RecordSuccessAsync(ModelResolutionResult resolution, CancellationToken ct = default)
            => Task.CompletedTask;

        public Task RecordFailureAsync(ModelResolutionResult resolution, CancellationToken ct = default)
            => Task.CompletedTask;

        public Task RecordUnavailableAsync(ModelResolutionResult resolution, CancellationToken ct = default)
            => Task.CompletedTask;
    }
}
