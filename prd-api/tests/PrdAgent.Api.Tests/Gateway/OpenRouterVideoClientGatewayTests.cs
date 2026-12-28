using System.Net;
using System.Collections.Concurrent;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit.Abstractions;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.LLM;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.Services;
using PrdAgent.LlmGw.Mongo;
using Shouldly;
using Xunit;
using PrdAgent.Core.LlmGateway;

namespace PrdAgent.Api.Tests.Gateway;

public class OpenRouterVideoClientGatewayTests
{
    private readonly ITestOutputHelper _output;
    public OpenRouterVideoClientGatewayTests(ITestOutputHelper output) => _output = output;

    [Fact]
    public void VideoErrors_ShouldNeverExposeProviderDiagnosticsToUsers()
    {
        var quota = VideoGenerationUserError.FromGateway(new GatewayRawResponse
        {
            Success = false,
            StatusCode = 402,
            ErrorCode = "LLM_QUOTA_EXCEEDED",
            ErrorMessage = "大模型平台额度已用尽或被限额。上游信息：Insufficient credits. Add more using https://openrouter.ai/settings/credits",
        });
        var generic = VideoGenerationUserError.FromGateway(new GatewayRawResponse
        {
            Success = false,
            StatusCode = 500,
            ErrorCode = "PROVIDER_ERROR",
            Content = "{\"error\":{\"message\":\"provider token invalid at https://provider.example/settings\"}}",
        });

        quota.ShouldBe(GatewayQuotaAlertPolicy.UserReadableQuotaMessage);
        generic.ShouldBe(VideoGenerationUserError.ServiceUnavailable());
        quota.ShouldNotContain("上游信息");
        quota.ShouldNotContain("http");
        generic.ShouldNotContain("provider");
        generic.ShouldNotContain("http");
    }

    [Fact]
    public void VideoErrors_ShouldKeepKnownRecoveryActionsWithoutRawProtocolDetails()
    {
        VideoGenerationUserError.FromDiagnostic(
                "Duration 6s is not supported for this model. Supported durations: 5, 10s")
            .ShouldBe("当前模型不支持 6 秒视频，仅支持 5, 10 秒。请改用支持的时长后重试。");
        VideoGenerationUserError.FromDiagnostic("upstream timeout", 408)
            .ShouldBe("视频生成等待超时，请稍后重试。");
        VideoGenerationUserError.FromDiagnostic("bad request details", 400)
            .ShouldBe("当前视频模型无法处理这次请求，请检查描述、参考图和视频参数后重试。");
    }

    [Fact]
    public void PersistenceGate_ShouldSanitizeWorkerAndHistoricalRunErrors()
    {
        const string upstream = "大模型平台额度已用尽或被限额，请充值或更换 API Key。上游信息：Insufficient credits. Add more using https://openrouter.ai/settings/credits";
        var run = new VideoGenRun
        {
            ErrorCode = "VIDEOGEN_ERROR",
            ErrorMessage = upstream,
            ExportErrorMessage = "ffmpeg provider failed at https://provider.example/log",
            Scenes = [new VideoGenScene { ErrorMessage = upstream }],
        };

        VideoGenerationUserError.ForPersistence("VIDEOGEN_ERROR", upstream)
            .ShouldBe(GatewayBillingFailure.FromCode(GatewayBillingFailure.InsufficientBalance)!.UserMessage);
        VideoGenerationUserError.ForPersistence("EMPTY_PROMPT", "directPrompt 为空")
            .ShouldBe("视频描述为空，请返回并输入内容后重试。");
        VideoGenerationUserError.ForPersistence("DOWNLOAD_FAILED", upstream)
            .ShouldBe(VideoGenerationUserError.DownloadUnavailable());

        VideoGenerationUserError.SanitizeForResponse(run);
        run.ErrorMessage.ShouldBe(GatewayBillingFailure.FromCode(GatewayBillingFailure.InsufficientBalance)!.UserMessage);
        run.ExportErrorMessage.ShouldBe("视频导出暂时失败，请稍后重试。若持续出现，请联系管理员。");
        run.Scenes.Single().ErrorMessage.ShouldBe(GatewayBillingFailure.FromCode(GatewayBillingFailure.InsufficientBalance)!.UserMessage);
        run.ErrorMessage.ShouldNotContain("上游信息");
        run.ExportErrorMessage.ShouldNotContain("http");
        run.Scenes.Single().ErrorMessage.ShouldNotContain("API Key");
    }

    [Fact]
    public void PersistenceGate_ShouldKeepSafeActionableVideoStates()
    {
        VideoGenerationUserError.ForPersistence("MODEL_RESOLVE_FAILED", "模型调度失败: provider token invalid")
            .ShouldBe("当前没有可用的视频生成模型，请联系管理员检查模型配置后重试。");
        VideoGenerationUserError.ForPersistence("EXPORT_FAILED", "存在尚未生成的视频分镜")
            .ShouldBe("仍有分镜尚未生成，请完成全部分镜后再导出。");
        VideoGenerationUserError.ForPersistence("SCENE_RENDER_FAILED", "生成提交进程已中断")
            .ShouldContain("手动重试");
    }

    [Theory]
    [InlineData("配音超过镜头可用时长", "缩短配音")]
    [InlineData("已采用的配音暂不可用", "重新采用语音")]
    [InlineData("中文字幕字体不可用", "恢复字体")]
    public void NarrationExportFailure_KeepsRecoveryActionAfterRepeatedSanitizing(string diagnostic, string recovery)
    {
        var message = VideoGenerationUserError.ForPersistence("EXPORT_FAILED", diagnostic);
        message.ShouldContain(recovery);
        VideoGenerationUserError.ForPersistence("EXPORT_FAILED", message).ShouldBe(message);
    }

    [Fact]
    public void HistoricalErrorEvents_ShouldBeSanitizedDuringReplay()
    {
        const string upstream = "provider token invalid at https://provider.example/settings";
        var runPayload = VideoGenerationUserError.SanitizeEventPayload(
            "run.error",
            $"{{\"code\":\"VIDEOGEN_ERROR\",\"message\":\"{upstream}\"}}");
        var scenePayload = VideoGenerationUserError.SanitizeEventPayload(
            "scene.render.error",
            $"{{\"sceneIndex\":1,\"message\":\"{upstream}\"}}");
        var progressPayload = "{\"progress\":35}";

        JsonNode.Parse(runPayload)!["message"]!.GetValue<string>()
            .ShouldBe(VideoGenerationUserError.ServiceUnavailable());
        runPayload.ShouldNotContain("provider");
        runPayload.ShouldNotContain("http");
        scenePayload.ShouldNotContain("token");
        VideoGenerationUserError.SanitizeEventPayload("phase.progress", progressPayload)
            .ShouldBe(progressPayload);
    }

    [Fact]
    public async Task SubmitStatusAndDownload_ShouldUseGatewayRawPath()
    {
        var gateway = new CapturingGateway();
        var contextAccessor = new LLMRequestContextAccessor();
        using var contextScope = contextAccessor.BeginScope(new LlmRequestContext(
            RequestId: "req-1",
            GroupId: null,
            SessionId: "video-run-1",
            UserId: "user-1",
            ViewRole: null,
            DocumentChars: null,
            DocumentHash: null,
            SystemPromptRedacted: null,
            RequestType: ModelTypes.VideoGen,
            AppCallerCode: AppCallerRegistry.VideoAgent.VideoGen.Generate,
            RunId: "video-run-1",
            LogicalRequestId: "video-run-1"));
        var client = new OpenRouterVideoClient(
            gateway,
            new SingleClientFactory(new HttpClient(new CapturingHandler(_ => throw new NotSupportedException()))),
            new AllowingUrlValidator(),
            NullLogger<OpenRouterVideoClient>.Instance,
            contextAccessor);

        var submit = await client.SubmitAsync(new OpenRouterVideoSubmitRequest
        {
            AppCallerCode = AppCallerRegistry.VideoAgent.VideoGen.Generate,
            Model = "openrouter/test-video",
            Prompt = "生成一个产品演示视频",
            FirstFrameImageUrl = "https://example.test/frame.png",
            LastFrameImageUrl = "https://example.test/last.png",
            ReferenceImageUrls = ["https://example.test/character.png"],
            AspectRatio = "16:9",
            Resolution = "720p",
            DurationSeconds = 6,
            GenerateAudio = true,
            Seed = 42,
            UserId = "user-1",
            RequestId = "req-1",
        });

        submit.Success.ShouldBeTrue(submit.ErrorMessage);
        submit.JobId.ShouldBe("job-123");
        submit.ActualModel.ShouldBe("openrouter/test-video");
        submit.ActualDurationSeconds.ShouldBe(5);

        var status = await client.GetStatusAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate, "job-123");
        status.Status.ShouldBe("completed");
        status.VideoUrl.ShouldBe("https://example.test/video.mp4");

        var download = await client.DownloadVideoBytesAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate, "job-123");
        download.Success.ShouldBeTrue(download.ErrorMessage);
        download.Bytes.ShouldBe([1, 2, 3, 4]);
        download.ContentType.ShouldBe("video/mp4");

        gateway.ResolveCalls.Count.ShouldBe(1);
        gateway.ResolveCalls[0].AppCallerCode.ShouldBe(AppCallerRegistry.VideoAgent.VideoGen.Generate);
        gateway.ResolveCalls[0].ModelType.ShouldBe(ModelTypes.VideoGen);
        gateway.ResolveCalls[0].ExpectedModel.ShouldBe("openrouter/test-video");

        gateway.RawCalls.Count.ShouldBe(3);

        var submitCall = gateway.RawCalls[0];
        submitCall.Request.AppCallerCode.ShouldBe(AppCallerRegistry.VideoAgent.VideoGen.Generate);
        submitCall.Request.ModelType.ShouldBe(ModelTypes.VideoGen);
        submitCall.Request.EndpointPath.ShouldBe("/videos");
        submitCall.Request.HttpMethod.ShouldBe("POST");
        submitCall.Request.Context.ShouldNotBeNull();
        submitCall.Request.Context!.RequestId.ShouldBe("req-1");
        submitCall.Request.Context.UserId.ShouldBe("user-1");
        submitCall.Request.Context.QuestionText.ShouldBe("生成一个产品演示视频");
        submitCall.Request.Context.RunId.ShouldBe("video-run-1");
        submitCall.Request.Context.LogicalRequestId.ShouldBe("video-run-1");
        submitCall.Request.Context.ProviderTaskId.ShouldBeNull();
        submitCall.Resolution.ActualModel.ShouldBe("openrouter/test-video");
        submitCall.Request.RequestBody.ShouldNotBeNull();
        submitCall.Request.RequestBody!["model"]!.GetValue<string>().ShouldBe("openrouter/test-video");
        submitCall.Request.RequestBody!["prompt"]!.GetValue<string>().ShouldBe("生成一个产品演示视频");
        submitCall.Request.RequestBody!["duration"]!.GetValue<int>().ShouldBe(5);
        var frameImages = submitCall.Request.RequestBody!["frame_images"]!.AsArray();
        frameImages.Count.ShouldBe(3);
        frameImages[0]!["frame_type"]!.GetValue<string>().ShouldBe("first_frame");
        frameImages[1]!["frame_type"]!.GetValue<string>().ShouldBe("last_frame");
        frameImages[2]!["frame_type"]!.GetValue<string>().ShouldBe("reference_image");

        var statusCall = gateway.RawCalls[1];
        statusCall.Request.EndpointPath.ShouldBe("/videos/job-123");
        statusCall.Request.HttpMethod.ShouldBe("GET");
        statusCall.Resolution.ShouldBe(gateway.Resolution);
        statusCall.Request.Context.ShouldNotBeNull();
        statusCall.Request.Context!.RequestId.ShouldBeNull();
        statusCall.Request.Context.RunId.ShouldBe("video-run-1");
        statusCall.Request.Context.LogicalRequestId.ShouldBe("video-run-1");
        statusCall.Request.Context.ProviderTaskId.ShouldBe("job-123");

        var downloadCall = gateway.RawCalls[2];
        downloadCall.Request.EndpointPath.ShouldBe("/videos/job-123/content?index=0");
        downloadCall.Request.HttpMethod.ShouldBe("GET");
        downloadCall.Request.ExpectBinaryResponse.ShouldBeTrue();
        downloadCall.Resolution.ShouldBe(gateway.Resolution);
        downloadCall.Request.Context.ShouldNotBeNull();
        downloadCall.Request.Context!.LogicalRequestId.ShouldBe("video-run-1");
        downloadCall.Request.Context.ProviderTaskId.ShouldBe("job-123");
    }

    [Fact]
    public async Task DirectDownload_ShouldExposeAuthenticatedResponseStreamWithoutGatewayBuffering()
    {
        var gateway = new CapturingGateway();
        var requestCount = 0;
        var http = new HttpClient(new CapturingHandler(request =>
        {
            requestCount++;
            request.RequestUri!.ToString().ShouldBe("https://openrouter.ai/api/v1/videos/job-123/content?index=0");
            request.Headers.Authorization!.Scheme.ShouldBe("Bearer");
            request.Headers.Authorization.Parameter.ShouldBe("sk-test");
            request.Headers.GetValues("X-OpenRouter-Title").Single()
                .ShouldBe($"G-{AppCallerRegistry.VideoAgent.VideoGen.Generate}");
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StreamContent(new MemoryStream([4, 3, 2, 1]))
                {
                    Headers =
                    {
                        ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json"),
                        ContentLength = 4,
                    },
                },
            });
        }));
        var client = new OpenRouterVideoClient(
            gateway,
            new SingleClientFactory(http),
            new AllowingUrlValidator(),
            NullLogger<OpenRouterVideoClient>.Instance);

        await using var opened = await client.OpenVideoStreamForOfferingAsync(
            AppCallerRegistry.VideoAgent.VideoGen.Generate,
            "job-123",
            0,
            "openrouter/test-video",
            null);

        opened.Success.ShouldBeTrue(opened.ErrorMessage);
        opened.ContentType.ShouldBe("video/mp4");
        opened.ContentLength.ShouldBe(4);
        using var copy = new MemoryStream();
        await opened.Content!.CopyToAsync(copy);
        copy.ToArray().ShouldBe([4, 3, 2, 1]);
        requestCount.ShouldBe(1);
        gateway.RawCalls.ShouldBeEmpty();
    }

    [Fact]
    public async Task DirectDownload_WithoutResolvedApiKey_ShouldUseGatewayBinaryResponse()
    {
        var gateway = new CapturingGateway(new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "GatewayRegistryPool",
            ActualModel = "openrouter/test-video",
            ActualPlatformId = "openrouter",
            ActualPlatformName = "OpenRouter",
            PlatformType = "openrouter",
            ApiUrl = "https://openrouter.ai/api/v1",
            ApiKey = null,
        });
        var client = new OpenRouterVideoClient(
            gateway,
            new SingleClientFactory(new HttpClient(new CapturingHandler(_ => throw new NotSupportedException()))),
            new AllowingUrlValidator(),
            NullLogger<OpenRouterVideoClient>.Instance);

        await using var opened = await client.OpenVideoStreamForOfferingAsync(
            AppCallerRegistry.VideoAgent.VideoGen.Generate,
            "job-123",
            0,
            "openrouter/test-video",
            null);

        opened.Success.ShouldBeTrue(opened.ErrorMessage);
        opened.ContentType.ShouldBe("video/mp4");
        opened.ContentLength.ShouldBe(4);
        using var copy = new MemoryStream();
        await opened.Content!.CopyToAsync(copy);
        copy.ToArray().ShouldBe([1, 2, 3, 4]);
        gateway.ResolveCalls.Count.ShouldBe(1);
        gateway.RawCalls.Count.ShouldBe(1);
        gateway.RawCalls[0].Request.EndpointPath.ShouldBe("/videos/job-123/content?index=0");
        gateway.RawCalls[0].Request.ExpectBinaryResponse.ShouldBeTrue();
    }

    [Fact]
    public async Task RestartedPollingClient_ShouldResolveStatusAndDownloadWithRecordedModel()
    {
        var gateway = new CapturingGateway();
        var client = new OpenRouterVideoClient(
            gateway,
            new SingleClientFactory(new HttpClient(new CapturingHandler(_ => throw new NotSupportedException()))),
            new AllowingUrlValidator(),
            NullLogger<OpenRouterVideoClient>.Instance);

        var status = await client.GetStatusAsync(
            AppCallerRegistry.VideoAgent.VideoGen.Generate,
            "job-123",
            "recorded/video-model");
        var download = await client.DownloadVideoBytesAsync(
            AppCallerRegistry.VideoAgent.VideoGen.Generate,
            "job-123",
            expectedModel: "recorded/video-model");

        status.IsCompleted.ShouldBeTrue();
        download.Success.ShouldBeTrue(download.ErrorMessage);
        gateway.ResolveCalls.Count.ShouldBe(2);
        gateway.ResolveCalls.ShouldAllBe(call => call.ExpectedModel == "recorded/video-model");
    }

    [Theory]
    [InlineData(HttpStatusCode.OK, false)]
    [InlineData(HttpStatusCode.Forbidden, false)]
    [InlineData(null, false)]
    [InlineData(null, true)]
    public async Task VolcengineRetry_LogsTheSentVideoModelOnTheActualOffering(HttpStatusCode? lastStatus, bool firstDnsFailure)
    {
        static ModelResolutionResult Route(string name, decimal price) => ModelResolutionResult.FromExchangePool(
            "LogicalModel", null,
            new ModelGroupItem { ModelId = "future-video-" + name, PlatformId = name, PricePerCall = price, PriceCurrency = "USD" },
            new ModelGroup { Id = "future-video", ModelType = ModelTypes.VideoGen },
            new ModelExchange
            {
                Id = name, Name = name, TransformerType = "volcengine-video",
                ModelAlias = "future-video-" + name, TargetUrl = $"https://{name}.example/api/v3/contents/generations/tasks",
            },
            apiKey: null, logicalModelId: "future-video", logicalModelPublicId: "future-video",
            offeringId: "offering-" + name, offeringTargetKind: "exchange");
        var primary = Route("primary", 1m);
        var backup = Route("backup", 2m);
        primary.RetryCandidates = [backup];
        var caller = AppCallerRegistry.VideoAgent.VideoGen.Generate;
        var resolver = new Mock<IModelResolver>();
        resolver.Setup(r => r.ResolveAsync(caller, ModelTypes.VideoGen, null, null, null, It.IsAny<CancellationToken>()))
            .ReturnsAsync(primary);
        var logs = new Mock<ILlmRequestLogWriter>();
        logs.Setup(l => l.StartAsync(It.IsAny<LlmLogStart>(), It.IsAny<CancellationToken>())).ReturnsAsync("video");
        var sent = new List<(string Host, string Model)>();
        var factory = new SingleClientFactory(new HttpClient(new CapturingHandler(async request =>
        {
            var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync())!;
            sent.Add((request.RequestUri!.Host, body["model"]!.GetValue<string>()));
            var status = sent.Count == 1 && !firstDnsFailure ? HttpStatusCode.Forbidden : lastStatus;
            if (status is null) throw new HttpRequestException(HttpRequestError.NameResolutionError, "模拟域名解析失败");
            return new HttpResponseMessage(status.Value)
            {
                Content = new StringContent(status == HttpStatusCode.OK ? """{"id":"task-1"}"""
                    : """{"error":{"message":"route unavailable"}}""", Encoding.UTF8, "application/json"),
            };
        })));
        var gateway = new LlmGateway(resolver.Object, factory, NullLogger<LlmGateway>.Instance, logs.Object);
        var result = await StatusQueryClient(gateway).SubmitAsync(new OpenRouterVideoSubmitRequest
        {
            AppCallerCode = caller, Prompt = "测试镜头", UserId = "video-user", RequestId = "video-request",
        });
        Assert.Equal(lastStatus == HttpStatusCode.OK, result.Success);
        Assert.Equal(new[] { ("primary.example", "future-video-primary"), ("backup.example", "future-video-primary") }, sent);
        var start = (LlmLogStart)logs.Invocations.Single(i => i.Method.Name == "StartAsync").Arguments[0];
        var done = (LlmLogDone)logs.Invocations.Single(i => i.Method.Name == "MarkDone").Arguments[1];
        Assert.Equal(primary.OfferingId, start.OfferingId);
        Assert.Equal(sent[0].Model, start.Model);
        Assert.Null(Assert.Single(start.ProviderAttempts!).ProviderOfferingId);
        if (firstDnsFailure)
        {
            Assert.All(done.ProviderAttempts!, a => { Assert.False(a.ReachedProvider); Assert.Null(a.ProviderOfferingId); });
            Assert.Equal(string.Empty, done.Model);
            Assert.Null(done.PlatformId);
            var rejected = RenderDoneFields(done);
            Assert.Equal(string.Empty, rejected["Model"].AsString);
            Assert.True(rejected["OfferingId"].IsBsonNull);
            Assert.True(rejected["ApiBase"].IsBsonNull);
            Assert.True(rejected["PlatformId"].IsBsonNull);
            Assert.Null(LogModelIdentity.ReadOfferingId(rejected));
            Assert.Null(LogModelIdentity.ForOverview(rejected.Set("LogicalModelPublicId", "video-route")));
            Assert.Null(done.EstimatedCallCost);
            return;
        }
        var reached = lastStatus is not null ? backup : primary;
        Assert.Equal(reached.ActualPlatformId, done.PlatformId);
        Assert.Equal(reached.ActualPlatformName, done.PlatformName);
        Assert.Equal(reached.ActualPlatformName, done.Provider);
        Assert.Equal(sent.Select(x => x.Model), done.ProviderAttempts!.Select(a => a.Model));
        Assert.Collection(done.ProviderAttempts!,
            first => { Assert.True(first.ReachedProvider); Assert.Equal(primary.OfferingId, first.ProviderOfferingId); },
            last =>
            {
                Assert.Equal(lastStatus is not null, last.ReachedProvider);
                Assert.Equal(lastStatus is not null ? backup.OfferingId : null, last.ProviderOfferingId);
            });
        Assert.Equal(sent[1].Model, done.Model);
        Assert.Equal(result.Success ? backup.PricePerCall : null, done.EstimatedCallCost);
        var fields = RenderDoneFields(done);
        Assert.Equal(sent[1].Model, LogModelIdentity.Read(fields));
        Assert.Equal(sent[1].Model, LogModelIdentity.Read(fields, fields["ProviderAttempts"][1].AsBsonDocument));
        Assert.Equal(reached.OfferingId, LogModelIdentity.ReadOfferingId(fields));
        Assert.Equal(reached.ActualPlatformId, fields["PlatformId"].AsString);
        Assert.Equal(new Uri(reached.ApiUrl!).Host, new Uri(fields["ApiBase"].AsString).Host);
        Assert.All(fields["ProviderAttempts"].AsBsonArray, a => Assert.False(a.AsBsonDocument.Contains("RawRoute")));
        Assert.Equal(lastStatus is not null, fields["ProviderAttempts"][1].AsBsonDocument.Contains("ProviderOfferingId"));
        if (result.Success)
        {
            Assert.Equal(backup.ActualModel, result.ActualModel);
            Assert.Equal(backup.OfferingId, result.OfferingId);
        }
    }

    private static BsonDocument RenderDoneFields(LlmLogDone done) =>
        LlmRequestLogBackground.BuildDoneUpdate(done).Render(new RenderArgs<LlmRequestLog>(
            BsonSerializer.LookupSerializer<LlmRequestLog>(), BsonSerializer.SerializerRegistry))["$set"].AsBsonDocument;

    [Theory]
    [InlineData(ModelTypes.VideoGen, "volcengine-video")]
    [InlineData(ModelTypes.Asr, "doubao-asr")]
    [InlineData(ModelTypes.Asr, "doubao-asr-stream")]
    [InlineData(ModelTypes.ImageGen, "fal-image-layered")]
    public void DoneOffering_AdmissionDeniedBeforeSendDoesNotClaimThePlannedRoute(string type, string adapter)
    {
        var request = new GatewayRawRequest { AppCallerCode = "audit", ModelType = type, HttpMethod = "POST" };
        var plan = new ModelResolutionResult
        {
            ActualModel = "planned-only", IsExchange = true, ExchangeTransformerType = adapter,
            ActualPlatformId = "unavailable", OfferingId = "not-sent",
        };
        var attempt = new LlmProviderAttempt { Model = plan.ActualModel, ReachedProvider = false };
        LlmGateway.CompleteRawAdmissionRejection(request, plan, [attempt], "busy");
        Assert.Equal(429, attempt.StatusCode);
        Assert.Equal("failed", attempt.Status);
        Assert.Empty(attempt.Model!);
        Assert.False(attempt.ReachedProvider);
        Assert.Null(attempt.ProviderOfferingId);
        Assert.Equal("planned-only", plan.ActualModel);
        var fields = RenderDoneFields(new LlmLogDone(
            429, null, null, null, null, null, null, null, null, null, null, null,
            "failed", DateTime.UtcNow, 0, ProviderAttempts: [attempt], Model: attempt.Model));
        Assert.True(fields["OfferingId"].IsBsonNull);
        Assert.True(fields["PlatformId"].IsBsonNull);
        Assert.True(fields["ExchangeTransformerType"].IsBsonNull);
        Assert.Null(LogModelIdentity.ForOverview(fields.Set("LogicalModelPublicId", "planned-only")));
    }

    [Fact]
    public void DoneOffering_RespectsLegacySpeechAndSendEvidence()
    {
        BsonDocument Fields(params LlmProviderAttempt[] attempts) => RenderDoneFields(new LlmLogDone(
            200, null, null, null, null, null, null, null, null, null, null, null,
            "succeeded", DateTime.UtcNow, 1, ProviderAttempts: attempts.ToList()));

        var historical = new LlmProviderAttempt { ReachedProvider = true };
        Assert.False(historical.ToBsonDocument().Contains("ProviderOfferingId"));
        Assert.False(Fields(historical).Contains("OfferingId"));
        Assert.False(Fields(new LlmProviderAttempt { ReachedProvider = false, ProviderOfferingId = "not-sent" }).Contains("OfferingId"));
        var sent = new LlmProviderAttempt { ReachedProvider = true, ProviderOfferingId = "backup" };
        Assert.Equal("backup", Fields(sent, new LlmProviderAttempt { Stage = "poll", ReachedProvider = true })["OfferingId"].AsString);
        Assert.False(Fields(sent, historical).Contains("OfferingId"));
        Assert.True(Fields(new LlmProviderAttempt { ReachedProvider = true, ProviderOfferingId = "" })["OfferingId"].IsBsonNull);
        Assert.Equal("speech", Fields(new LlmProviderAttempt
        {
            ReachedProvider = true, SpeechBillingResourceId = "seed-tts-2.0", SpeechOfferingId = "speech"
        })["OfferingId"].AsString);
    }

    [Fact]
    public async Task ProviderRetry_ShouldPersistAndReuseSuccessfulOffering()
    {
        var initial = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            LogicalModelPublicId = "video2",
            OfferingId = "offering-primary",
            ActualModel = "video-primary",
        };
        var successful = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            LogicalModelPublicId = "video2",
            OfferingId = "offering-backup",
            ActualModel = "video-backup",
        };
        var gateway = new CapturingGateway(initial, successful);
        var client = new OpenRouterVideoClient(
            gateway,
            new SingleClientFactory(new HttpClient(new CapturingHandler(_ => throw new NotSupportedException()))),
            new AllowingUrlValidator(),
            NullLogger<OpenRouterVideoClient>.Instance);

        var submit = await client.SubmitAsync(new OpenRouterVideoSubmitRequest
        {
            AppCallerCode = AppCallerRegistry.VideoAgent.VideoGen.Generate,
            Model = "video2",
            Prompt = "生成视频",
        });
        submit.ActualModel.ShouldBe("video-backup");
        submit.OfferingId.ShouldBe("offering-backup");

        await client.GetStatusForOfferingAsync(
            AppCallerRegistry.VideoAgent.VideoGen.Generate,
            submit.JobId!,
            submit.ActualModel,
            submit.OfferingId);
        gateway.RawCalls[1].Resolution.ShouldBe(successful);

        var restartedClient = new OpenRouterVideoClient(
            gateway,
            new SingleClientFactory(new HttpClient(new CapturingHandler(_ => throw new NotSupportedException()))),
            new AllowingUrlValidator(),
            NullLogger<OpenRouterVideoClient>.Instance);
        await restartedClient.GetStatusForOfferingAsync(
            AppCallerRegistry.VideoAgent.VideoGen.Generate,
            submit.JobId!,
            submit.ActualModel,
            submit.OfferingId);
        gateway.OfferingResolveCalls.ShouldContain("offering-backup");
    }

    [Fact]
    public async Task SubmitWithoutContext_ShouldBindProviderTaskAsLogicalFallback()
    {
        var gateway = new CapturingGateway();
        var logWriter = new CapturingLogWriter();
        var client = new OpenRouterVideoClient(
            gateway,
            new SingleClientFactory(new HttpClient(new CapturingHandler(_ => throw new NotSupportedException()))),
            new AllowingUrlValidator(),
            NullLogger<OpenRouterVideoClient>.Instance,
            contextAccessor: null,
            logWriter: logWriter);

        var submit = await client.SubmitAsync(new OpenRouterVideoSubmitRequest
        {
            AppCallerCode = AppCallerRegistry.VideoAgent.VideoGen.Generate,
            Prompt = "直连视频任务",
        });
        var status = await client.GetStatusAsync(
            AppCallerRegistry.VideoAgent.VideoGen.Generate,
            submit.JobId!);

        submit.Success.ShouldBeTrue(submit.ErrorMessage);
        status.IsCompleted.ShouldBeTrue();
        logWriter.BindCalls.ShouldBe(
        [
            ("submit-log-1", "job-123", "job-123")
        ]);
        gateway.RawCalls[0].Request.Context!.LogicalRequestId.ShouldBeNull();
        gateway.RawCalls[1].Request.Context!.LogicalRequestId.ShouldBe("job-123");
    }

    [Fact]
    public async Task VolcengineVideoExchange_ShouldUseGatewayStatusAndDownloadSignedUrl()
    {
        var gateway = new CapturingGateway(new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "DedicatedPool",
            ActualModel = "doubao-seedance-2-0-fast-260128",
            ActualPlatformId = "exchange-volc-video",
            ActualPlatformName = "Exchange:火山方舟 Seedance 视频生成",
            PlatformType = "exchange",
            Protocol = "exchange",
            ApiUrl = "https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks",
            ApiKey = "ark-test",
            IsExchange = true,
            ExchangeId = "exchange-volc-video",
            ExchangeName = "火山方舟 Seedance 视频生成",
            ExchangeTransformerType = "volcengine-video",
            ExchangeAuthScheme = "Bearer",
        });
        var downloadHttp = new HttpClient(new CapturingHandler(request =>
        {
            request.RequestUri!.ToString().ShouldBe("https://tos.example.test/video.mp4");
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent([9, 8, 7])
                {
                    Headers = { ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("video/mp4") }
                },
            });
        }));
        var client = new OpenRouterVideoClient(
            gateway,
            new SingleClientFactory(downloadHttp),
            new AllowingUrlValidator(),
            NullLogger<OpenRouterVideoClient>.Instance);

        var submit = await client.SubmitAsync(new OpenRouterVideoSubmitRequest
        {
            AppCallerCode = AppCallerRegistry.VideoAgent.VideoGen.Generate,
            Model = "doubao-seedance-2-0-fast-260128",
            Prompt = "产品演示视频",
        });

        submit.Success.ShouldBeTrue(submit.ErrorMessage);
        submit.JobId.ShouldBe("cgt-123");

        var status = await client.GetStatusAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate, "cgt-123");
        status.IsCompleted.ShouldBeTrue();
        status.VideoUrl.ShouldBe("https://tos.example.test/video.mp4");

        var download = await client.DownloadVideoBytesAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate, "cgt-123");
        download.Success.ShouldBeTrue(download.ErrorMessage);
        download.Bytes.ShouldBe([9, 8, 7]);

        gateway.RawCalls.Count.ShouldBe(3);
        gateway.RawCalls[0].Request.EndpointPath.ShouldBe("/videos");
        gateway.RawCalls[1].Request.HttpMethod.ShouldBe("GET");
        gateway.RawCalls[1].Request.RequestBody.ShouldNotBeNull();
        gateway.RawCalls[1].Request.RequestBody!["_gateway_operation"]!.GetValue<string>().ShouldBe("status");
        gateway.RawCalls[1].Request.RequestBody!["task_id"]!.GetValue<string>().ShouldBe("cgt-123");
        gateway.RawCalls[2].Request.RequestBody!["task_id"]!.GetValue<string>().ShouldBe("cgt-123");
    }

    [Fact]
    public async Task ProviderVideoRedirects_ShouldValidateEveryHopBeforeDownload()
    {
        var gateway = new CapturingGateway(VolcengineResolution());
        var requestCount = 0;
        var downloadHttp = new HttpClient(new CapturingHandler(_ =>
        {
            requestCount++;
            return Task.FromResult(requestCount == 1
                ? new HttpResponseMessage(HttpStatusCode.Redirect)
                {
                    Headers = { Location = new Uri("https://cdn.example.test/final.mp4") },
                }
                : new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent([7, 6, 5]),
                });
        }));
        var validator = new AllowingUrlValidator();
        var client = new OpenRouterVideoClient(
            gateway,
            new SingleClientFactory(downloadHttp),
            validator,
            NullLogger<OpenRouterVideoClient>.Instance);

        var download = await client.DownloadVideoBytesAsync(
            AppCallerRegistry.VideoAgent.VideoGen.Generate,
            "cgt-123");

        download.Success.ShouldBeTrue(download.ErrorMessage);
        requestCount.ShouldBe(2);
        validator.ValidatedUrls.ShouldBe([
            "https://tos.example.test/video.mp4",
            "https://cdn.example.test/final.mp4",
        ]);
    }

    [Fact]
    public async Task ProviderVideoUrlRejectedBySafetyPolicy_ShouldNotReachHttpClient()
    {
        var gateway = new CapturingGateway(VolcengineResolution());
        var requestCount = 0;
        var client = new OpenRouterVideoClient(
            gateway,
            new SingleClientFactory(new HttpClient(new CapturingHandler(_ =>
            {
                requestCount++;
                throw new InvalidOperationException("不应发送请求");
            }))),
            new RejectingUrlValidator(),
            NullLogger<OpenRouterVideoClient>.Instance);

        var download = await client.DownloadVideoBytesAsync(
            AppCallerRegistry.VideoAgent.VideoGen.Generate,
            "cgt-123");

        download.Success.ShouldBeFalse();
        download.ErrorMessage.ShouldBe("视频下载地址不可用，请稍后重试或重新生成");
        requestCount.ShouldBe(0);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("recorded-offering")]
    public async Task StatusProvenance_ResolutionFailureMustNotPretendSupplierTerminal(string? offeringId)
    {
        var gateway = new Mock<ILlmGateway>(MockBehavior.Strict);
        var resolution = new GatewayModelResolution { Success = false, ErrorMessage = "provider configuration unavailable" };
        if (offeringId is null)
            gateway.Setup(x => x.ResolveModelAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate,
                    ModelTypes.VideoGen, "recorded/video-model", null, null, It.IsAny<CancellationToken>()))
                .ReturnsAsync(resolution);
        else
            gateway.Setup(x => x.ResolveOfferingAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate,
                    ModelTypes.VideoGen, offeringId, It.IsAny<CancellationToken>()))
                .ReturnsAsync(resolution);

        var error = await Should.ThrowAsync<InvalidOperationException>(() => StatusQueryClient(gateway.Object)
            .GetStatusForOfferingAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate,
                "job-123", "recorded/video-model", offeringId));

        error.Message.ShouldBe(VideoGenerationUserError.ServiceUnavailable());
        gateway.Invocations.Count.ShouldBe(1); // 无 Offering/模型只解析一次，不提交或查询其它任务。
        gateway.VerifyAll();
        gateway.VerifyNoOtherCalls();
    }

    [Theory]
    [InlineData(false, 503, "{\"status\":\"failed\"}")]
    [InlineData(false, 402, "provider token invalid at https://provider.example/settings")]
    [InlineData(true, 200, null)]
    [InlineData(true, 200, "")]
    [InlineData(true, 200, " \t")]
    public async Task StatusProvenance_QueryFailureOrEmptyBodyMustNotPretendSupplierTerminal(
        bool success, int statusCode, string? content)
    {
        var raw = new GatewayRawResponse
        {
            Success = success, StatusCode = statusCode, Content = content,
            ErrorCode = statusCode == 402 ? "LLM_QUOTA_EXCEEDED" : "PROVIDER_ERROR",
            ErrorMessage = "provider token invalid at https://provider.example/settings",
        };
        var gateway = StatusQueryGateway(raw);

        var error = await Should.ThrowAsync<HttpRequestException>(() => StatusQueryClient(gateway.Object)
            .GetStatusForOfferingAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate,
                "job-123", "recorded/video-model", "recorded-offering"));

        error.Message.ShouldBe(VideoGenerationUserError.FromGateway(raw));
        error.Message.ShouldNotContain("provider");
        error.Message.ShouldNotContain("http");
        gateway.Invocations.Count.ShouldBe(2); // 同一已记录 Offering/job 只查一次；不补 Submit/Download。
        gateway.VerifyAll();
        gateway.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task StatusProvenance_EmptyJobMustNotPretendSupplierTerminal()
    {
        var gateway = new Mock<ILlmGateway>(MockBehavior.Strict);
        await Should.ThrowAsync<ArgumentException>(() => StatusQueryClient(gateway.Object)
            .GetStatusAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate, ""));
        gateway.VerifyNoOtherCalls();
    }

    [Theory]
    [InlineData("pending", false, false, null)]
    [InlineData("in_progress", false, false, null)]
    [InlineData("completed", true, false, 0.34)]
    [InlineData("failed", false, true, null)]
    [InlineData("cancelled", false, true, 0.0)]
    [InlineData("expired", false, true, 0.56)]
    public async Task StatusProvenance_ObservedSupplierStatusAndNullableCostMustRemainUnchanged(
        string observed, bool completed, bool failed, double? cost)
    {
        var doc = new JsonObject { ["status"] = observed };
        if (completed) doc["unsigned_urls"] = new JsonArray("https://example.test/video.mp4");
        if (failed) doc["error"] = "provider token invalid at https://provider.example/settings";
        if (cost.HasValue) doc["usage"] = new JsonObject { ["cost"] = cost.Value };
        var gateway = StatusQueryGateway(new GatewayRawResponse
        {
            Success = true, StatusCode = 200, Content = doc.ToJsonString(),
        });

        var status = await StatusQueryClient(gateway.Object).GetStatusForOfferingAsync(
            AppCallerRegistry.VideoAgent.VideoGen.Generate, "job-123", "recorded/video-model", "recorded-offering");

        status.Status.ShouldBe(observed);
        status.IsCompleted.ShouldBe(completed);
        status.IsFailed.ShouldBe(failed);
        status.IsTerminal.ShouldBe(completed || failed);
        status.Cost.ShouldBe(cost); // 真 failed 的未知费用仍为 null，不能补 0。
        status.VideoUrl.ShouldBe(completed ? "https://example.test/video.mp4" : null);
        status.ErrorMessage.ShouldBe(failed ? VideoGenerationUserError.ServiceUnavailable() : null);
        gateway.Invocations.Count.ShouldBe(2);
        gateway.VerifyAll();
        gateway.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task StatusProvenance_ThrownQueryFailureMustUseExistingExceptionChannelWithoutRetry()
    {
        var failure = new TimeoutException("受控查询超时");
        var gateway = StatusQueryGateway(new GatewayRawResponse { Success = true, Content = "{}" }, failure);

        var actual = await Should.ThrowAsync<TimeoutException>(() => StatusQueryClient(gateway.Object)
            .GetStatusForOfferingAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate,
                "job-123", "recorded/video-model", "recorded-offering"));

        actual.ShouldBeSameAs(failure);
        gateway.Invocations.Count.ShouldBe(2);
        gateway.VerifyAll();
        gateway.VerifyNoOtherCalls();
    }

    [Theory]
    [Trait("Category", "Integration")]
    [InlineData(0, 1)]
    [InlineData(1, 2)]
    [InlineData(2, 2)]
    public async Task StatusProvenance_LoopbackHttpFailureMustNotPretendSupplierTerminal(int mode, int expectedRequests)
    {
        const string job = "local-only-job", offering = "local-only-offering", model = "local-only/video";
        var key = Guid.NewGuid().ToString("N");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var rows = new ConcurrentQueue<LocalStatusHttp>();
        var completed = 0;
        var served = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var host = new WebHostBuilder().UseKestrel().UseUrls("http://127.0.0.1:0").Configure(app => app.Run(async context =>
        {
            if (context.Request.ContentLength is not (> 0 and <= 8192) || rows.Count >= expectedRequests)
                throw new InvalidOperationException("本地HTTP请求超过有界契约");
            var request = await new StreamReader(context.Request.Body).ReadToEndAsync(deadline.Token);
            var body = JsonNode.Parse(request)!.AsObject();
            var path = context.Request.Path.ToString();
            var local = context.Connection.RemoteIpAddress is { } ip && IPAddress.IsLoopback(ip);
            var valid = context.Request.Method == "POST"
                && local && context.Request.Headers["X-Gateway-Key"] == key
                && body["AppCallerCode"]?.GetValue<string>() == AppCallerRegistry.VideoAgent.VideoGen.Generate
                && body["ModelType"]?.GetValue<string>() == ModelTypes.VideoGen
                && (path == "/gw/v1/resolve" && rows.Count == 0 && body["OfferingId"]?.GetValue<string>() == offering
                    || path == "/gw/v1/raw" && mode != 0 && rows.Count == 1
                    && body["HttpMethod"]?.GetValue<string>() == "GET" && body["EndpointPath"]?.GetValue<string>() == "/videos/" + job
                    && body["RequiredOfferingId"]?.GetValue<string>() == offering && body["ExpectedModel"]?.GetValue<string>() == model
                    && body["Context"]?["ProviderTaskId"]?.GetValue<string>() == job
                    && body["Context"]?["GatewayTransport"]?.GetValue<string>() == "http" && body["RequestBody"] is null);
            var status = !valid ? 400 : mode == 0 || path == "/gw/v1/raw" && mode == 1 ? 503 : 200;
            var response = path == "/gw/v1/resolve" && mode != 0
                ? JsonSerializer.Serialize(new GatewayModelResolution { Success = true, ActualModel = model, OfferingId = offering })
                : mode == 2 ? JsonSerializer.Serialize(new GatewayRawResponse { Success = true, StatusCode = 200, Content = "" })
                : "{\"error\":\"owned-loopback-503\"}";
            context.Response.StatusCode = status;
            context.Response.ContentType = "application/json";
            rows.Enqueue(new LocalStatusHttp(context.Request.Method, path, request, status, response, valid));
            await context.Response.WriteAsync(response, deadline.Token);
            if (Interlocked.Increment(ref completed) == expectedRequests) served.TrySetResult();
        })).Build();
        try
        {
            await host.StartAsync(deadline.Token);
            var address = host.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();
            var endpoint = new Uri(address);
            endpoint.Host.ShouldBe("127.0.0.1");
            using var factory = new LocalStatusHttpFactory(endpoint.Port, expectedRequests);
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["LlmGateway:ServeBaseUrl"] = address, ["LlmGwServe:ApiKey"] = key,
            }).Build();
            // 这里只验证真实回环 HTTP 的状态查询契约；正常准入门仍启用，
            // 使用既有运输测试许可，避免在发出 raw 请求前被缺失许可拦截。
            var gateway = new HttpLlmGatewayClient(factory, config, NullLogger<HttpLlmGatewayClient>.Instance,
                taskAuthorizer: TransportTestTaskAuthorizer.Instance);
            var downloads = new Mock<IHttpClientFactory>(MockBehavior.Strict);
            var validator = new Mock<ISafeOutboundUrlValidator>(MockBehavior.Strict);
            var client = new OpenRouterVideoClient(gateway, downloads.Object, validator.Object, NullLogger<OpenRouterVideoClient>.Instance);
            OpenRouterVideoStatus? returned = null;
            var error = await Record.ExceptionAsync(async () => { returned = await client.GetStatusForOfferingAsync(
                AppCallerRegistry.VideoAgent.VideoGen.Generate, job, model, offering, deadline.Token); });
            await served.Task.WaitAsync(deadline.Token);
            _output.WriteLine(JsonSerializer.Serialize(new
            {
                Kind = "local-fixture-real-http-not-provider-uat", Mode = mode, Endpoint = address,
                Rows = rows.ToArray(), ReturnedStatus = returned?.Status, ErrorType = error?.GetType().Name,
                DeadlineExpired = deadline.IsCancellationRequested, ExternalRequests = 0,
            }));
            rows.Count.ShouldBe(expectedRequests);
            factory.Created.ShouldBe(expectedRequests);
            rows.ShouldAllBe(r => r.Valid && !r.Request.Contains(key, StringComparison.Ordinal));
            rows.Count(r => r.Path == "/gw/v1/resolve").ShouldBe(1);
            rows.Count(r => r.Path == "/gw/v1/raw").ShouldBe(expectedRequests - 1);
            rows.Last().Status.ShouldBe(mode == 2 ? 200 : 503);
            deadline.IsCancellationRequested.ShouldBeFalse();
            if (mode == 0) error.ShouldBeOfType<InvalidOperationException>();
            else error.ShouldBeOfType<HttpRequestException>();
            error!.Message.ShouldBe(VideoGenerationUserError.ServiceUnavailable());
            returned.ShouldBeNull("查询失败不得返回虚构的供应商failed或费用");
            downloads.VerifyNoOtherCalls();
            validator.VerifyNoOtherCalls();
        }
        finally
        {
            using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            await host.StopAsync(stop.Token);
            _output.WriteLine(JsonSerializer.Serialize(new { Kind = "local-fixture-stopped", Mode = mode, Requests = rows.Count }));
        }
    }

    private sealed record LocalStatusHttp(string Method, string Path, string Request, int Status, string Response, bool Valid)
    {
        public int RequestLength => Encoding.UTF8.GetByteCount(Request);
        public string RequestSha256 => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Request))).ToLowerInvariant();
        public int ResponseLength => Encoding.UTF8.GetByteCount(Response);
        public string ResponseSha256 => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Response))).ToLowerInvariant();
    }

    private sealed class LocalStatusHttpFactory : IHttpClientFactory, IDisposable
    {
        private readonly SocketsHttpHandler _handler;
        private readonly int _budget;
        public int Created { get; private set; }
        public LocalStatusHttpFactory(int port, int budget)
        {
            _budget = budget;
            _handler = new SocketsHttpHandler
            {
                UseProxy = false, AllowAutoRedirect = false,
                ConnectCallback = async (context, ct) =>
                {
                    if (context.DnsEndPoint.Host != "127.0.0.1" || context.DnsEndPoint.Port != port)
                        throw new InvalidOperationException("本地诊断禁止任何其它目标");
                    var socket = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
                    try
                    {
                        await socket.ConnectAsync(new IPEndPoint(IPAddress.Loopback, port), ct);
                        return new NetworkStream(socket, ownsSocket: true);
                    }
                    catch { socket.Dispose(); throw; }
                },
            };
        }
        public HttpClient CreateClient(string name)
        {
            if (++Created > _budget) throw new InvalidOperationException("本地HTTP诊断预算已用尽，禁止重试");
            return new HttpClient(_handler, disposeHandler: false);
        }
        public void Dispose() => _handler.Dispose();
    }

    private static OpenRouterVideoClient StatusQueryClient(ILlmGateway gateway) => new(
        gateway,
        new Mock<IHttpClientFactory>(MockBehavior.Strict).Object,
        new Mock<ISafeOutboundUrlValidator>(MockBehavior.Strict).Object,
        NullLogger<OpenRouterVideoClient>.Instance);

    private static Mock<ILlmGateway> StatusQueryGateway(GatewayRawResponse response, Exception? failure = null)
    {
        var gateway = new Mock<ILlmGateway>(MockBehavior.Strict);
        var resolution = new GatewayModelResolution
        {
            Success = true, ActualModel = "recorded/video-model", OfferingId = "recorded-offering",
        };
        gateway.Setup(x => x.ResolveOfferingAsync(AppCallerRegistry.VideoAgent.VideoGen.Generate,
                ModelTypes.VideoGen, "recorded-offering", It.IsAny<CancellationToken>()))
            .ReturnsAsync(resolution);
        var query = gateway.Setup(x => x.SendRawWithResolutionAsync(It.Is<GatewayRawRequest>(r =>
                    r.AppCallerCode == AppCallerRegistry.VideoAgent.VideoGen.Generate
                    && r.ModelType == ModelTypes.VideoGen && r.HttpMethod == "GET"
                    && r.EndpointPath == "/videos/job-123" && r.RequiredOfferingId == "recorded-offering"
                    && r.Context != null && r.Context.ProviderTaskId == "job-123"),
                resolution, It.IsAny<CancellationToken>()));
        if (failure is null) query.ReturnsAsync(response);
        else query.ThrowsAsync(failure);
        return gateway;
    }

    private static GatewayModelResolution VolcengineResolution() => new()
    {
        Success = true,
        ResolutionType = "DedicatedPool",
        ActualModel = "doubao-seedance-2-0-fast-260128",
        ActualPlatformId = "exchange-volc-video",
        ActualPlatformName = "Exchange:火山方舟 Seedance 视频生成",
        PlatformType = "exchange",
        Protocol = "exchange",
        ApiUrl = "https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks",
        ApiKey = "ark-test",
        IsExchange = true,
        ExchangeId = "exchange-volc-video",
        ExchangeName = "火山方舟 Seedance 视频生成",
        ExchangeTransformerType = "volcengine-video",
        ExchangeAuthScheme = "Bearer",
    };

    private sealed class CapturingGateway : ILlmGateway
    {
        public CapturingGateway()
            : this(new GatewayModelResolution
            {
                Success = true,
                ResolutionType = "DedicatedPool",
                ActualModel = "openrouter/test-video",
                ActualPlatformId = "openrouter",
                ActualPlatformName = "OpenRouter",
                PlatformType = "openrouter",
                ApiUrl = "https://openrouter.ai/api/v1",
                ApiKey = "sk-test",
            })
        {
        }

        public CapturingGateway(
            GatewayModelResolution resolution,
            GatewayModelResolution? submitResponseResolution = null)
        {
            Resolution = resolution;
            SubmitResponseResolution = submitResponseResolution;
        }

        public GatewayModelResolution Resolution { get; }
        public GatewayModelResolution? SubmitResponseResolution { get; }

        public List<(string AppCallerCode, string ModelType, string? ExpectedModel)> ResolveCalls { get; } = [];
        public List<string> OfferingResolveCalls { get; } = [];
        public List<(GatewayRawRequest Request, GatewayModelResolution Resolution)> RawCalls { get; } = [];

        public Task<GatewayModelResolution> ResolveModelAsync(
            string appCallerCode,
            string modelType,
            string? expectedModel = null,
            string? pinnedPlatformId = null,
            string? pinnedModelId = null,
            CancellationToken ct = default)
        {
            ResolveCalls.Add((appCallerCode, modelType, expectedModel));
            return Task.FromResult(Resolution);
        }

        public Task<GatewayModelResolution> ResolveOfferingAsync(
            string appCallerCode,
            string modelType,
            string offeringId,
            CancellationToken ct = default)
        {
            OfferingResolveCalls.Add(offeringId);
            return Task.FromResult(SubmitResponseResolution ?? Resolution);
        }

        public Task<GatewayRawResponse> SendRawWithResolutionAsync(
            GatewayRawRequest request,
            GatewayModelResolution resolution,
            CancellationToken ct = default)
        {
            RawCalls.Add((request, resolution));
            if (resolution.IsExchange
                && string.Equals(resolution.ExchangeTransformerType, "volcengine-video", StringComparison.OrdinalIgnoreCase))
            {
                return Task.FromResult(request.RequestBody?["_gateway_operation"]?.GetValue<string>() == "status"
                    ? new GatewayRawResponse
                    {
                        Success = true,
                        StatusCode = 200,
                        ContentType = "application/json",
                        Content = """
                                  {"status":"completed","unsigned_urls":["https://tos.example.test/video.mp4"],"usage":{"cost":0.56}}
                                  """,
                    }
                    : new GatewayRawResponse
                    {
                        Success = true,
                        StatusCode = 200,
                        ContentType = "application/json",
                        Content = """
                                  {"id":"cgt-123","status":"pending"}
                                  """,
                    });
            }

            return Task.FromResult(request.EndpointPath switch
            {
                "/videos" => new GatewayRawResponse
                {
                    Success = true,
                    StatusCode = 200,
                    ContentType = "application/json",
                    Resolution = SubmitResponseResolution,
                    LogId = "submit-log-1",
                    Content = """
                              {"id":"job-123","usage":{"cost":0.12}}
                              """,
                },
                "/videos/job-123" => new GatewayRawResponse
                {
                    Success = true,
                    StatusCode = 200,
                    ContentType = "application/json",
                    Content = """
                              {"status":"completed","unsigned_urls":["https://example.test/video.mp4"],"usage":{"cost":0.34}}
                              """,
                },
                "/videos/job-123/content?index=0" => new GatewayRawResponse
                {
                    Success = true,
                    StatusCode = 200,
                    ContentType = "application/json",
                    BinaryContent = [1, 2, 3, 4],
                },
                _ => new GatewayRawResponse
                {
                    Success = false,
                    StatusCode = 404,
                    ErrorCode = "UNEXPECTED_PATH",
                    ErrorMessage = request.EndpointPath,
                }
            });
        }

        public Task<GatewayResponse> SendAsync(GatewayRequest request, CancellationToken ct = default)
            => throw new NotSupportedException();

        public IAsyncEnumerable<GatewayStreamChunk> StreamAsync(GatewayRequest request, CancellationToken ct = default)
            => throw new NotSupportedException();

        public Task<List<AvailableModelPool>> GetAvailablePoolsAsync(
            string appCallerCode,
            string modelType,
            CancellationToken ct = default)
            => Task.FromResult(new List<AvailableModelPool>());

        public ILLMClient CreateClient(
            string appCallerCode,
            string modelType,
            int maxTokens = 4096,
            double temperature = 0.2,
            bool includeThinking = false,
            string? expectedModel = null,
            string? pinnedPlatformId = null,
            string? pinnedModelId = null)
            => throw new NotSupportedException();
    }

    private sealed class CapturingLogWriter : ILlmRequestLogWriter
    {
        public List<(string LogId, string ProviderTaskId, string? FallbackLogicalRequestId)> BindCalls { get; } = [];

        public Task<string?> StartAsync(LlmLogStart start, CancellationToken ct = default)
            => Task.FromResult<string?>(null);

        public Task BindProviderTaskAsync(
            string logId,
            string providerTaskId,
            string? fallbackLogicalRequestId = null,
            CancellationToken ct = default)
        {
            BindCalls.Add((logId, providerTaskId, fallbackLogicalRequestId));
            return Task.CompletedTask;
        }

        public void MarkFirstByte(string logId, DateTime at)
        {
        }

        public void MarkDone(string logId, LlmLogDone done)
        {
        }

        public void MarkError(string logId, string error, int? statusCode = null)
        {
        }
    }

    private sealed class CapturingHandler : HttpMessageHandler
    {
        private readonly Func<HttpRequestMessage, Task<HttpResponseMessage>> _handler;

        public CapturingHandler(Func<HttpRequestMessage, Task<HttpResponseMessage>> handler)
        {
            _handler = handler;
        }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => _handler(request);
    }

    private sealed class AllowingUrlValidator : ISafeOutboundUrlValidator
    {
        public List<string> ValidatedUrls { get; } = [];

        public Task<Uri> EnsureSafeHttpUrlAsync(string? url, string purpose, CancellationToken ct = default)
        {
            var value = url ?? throw new InvalidOperationException(purpose);
            ValidatedUrls.Add(value);
            return Task.FromResult(new Uri(value, UriKind.Absolute));
        }

        public bool IsSafeAddress(IPAddress address) => true;
    }

    private sealed class RejectingUrlValidator : ISafeOutboundUrlValidator
    {
        public Task<Uri> EnsureSafeHttpUrlAsync(string? url, string purpose, CancellationToken ct = default)
            => throw new InvalidOperationException("blocked");

        public bool IsSafeAddress(IPAddress address) => false;
    }

    private sealed class SingleClientFactory : IHttpClientFactory
    {
        private readonly HttpClient _client;

        public SingleClientFactory(HttpClient client)
        {
            _client = client;
        }

        public HttpClient CreateClient(string name) => _client;
    }
}
