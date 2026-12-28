using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Api.Tests.Services;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.LlmGateway;
using Shouldly;
using Xunit;
using PrdAgent.Core.LlmGateway;

namespace PrdAgent.Api.Tests.Gateway;

public class GatewayDoubaoStreamAsrTests
{
    [Fact]
    public void RecognitionRequest_ShouldEnableNativeSpeakerInformation_ByDefault()
    {
        var request = DoubaoStreamAsrService.BuildRecognitionRequest(1, 16, 16000, null);

        request["request"]!["model_name"]!.GetValue<string>().ShouldBe("bigmodel");
        request["request"]!["result_type"]!.GetValue<string>().ShouldBe("full");
        request["request"]!["show_utterances"]!.GetValue<bool>().ShouldBeTrue();
        request["request"]!["enable_speaker_info"]!.GetValue<bool>().ShouldBeTrue();

        var explicitlyDisabled = DoubaoStreamAsrService.BuildRecognitionRequest(
            1,
            16,
            16000,
            new Dictionary<string, object> { ["enableSpeakerInfo"] = false });
        explicitlyDisabled["request"]!["enable_speaker_info"]!.GetValue<bool>().ShouldBeFalse();
    }

    [Theory]
    [InlineData("实时字幕", true)]
    [InlineData(" ", false)]
    public void LiveSession_ReportsTheSentModelEvenOnEmptyTranscript(string text, bool completed)
    {
        var result = DoubaoStreamAsrService.BuildLiveResult(text, "provider", true);
        var sent = DoubaoStreamAsrService.BuildRecognitionRequest(1, 16, 16000, null);
        Assert.Equal(sent["request"]!["model_name"]!.GetValue<string>(), result.Model);
        Assert.Equal(completed, result.Completed);
        Assert.Equal(!completed, result.Degraded);
        Assert.Equal(text, result.Transcript);
        Assert.True(result.ConsumedAudio);
    }

    private static AsrResponseFrame Frame(string json) =>
        new() { PayloadMsg = JsonSerializer.Deserialize<JsonElement>(json) };

    [Fact]
    public void BatchFallback_UsesOneCorrectedSnapshot_AndKeepsRepeatedSpeechAtDistinctTimes()
    {
        List<AsrResponseFrame> frames =
        [
            Frame("""{"result":{"text":"邮","utterances":[{"text":"邮","start_time":500,"end_time":700}]}}"""),
            Frame("""{"result":{"text":"邮局。明信骗","utterances":[{"text":"邮局。"},{"text":"明信骗"}]}}"""),
            Frame("""
                {"result":{"text":"邮局。明信片。明信片。","utterances":[
                    {"text":"邮局。","start_time":500,"end_time":1500,"speaker_id":"A"},
                    {"text":"明信片。","start_time":4000,"end_time":5500,"speaker":2},
                    {"text":"明信片。","start_time":6100,"end_time":7000,"speaker_info":{"speaker_id":2}}
                ]}}
                """),
            Frame("""{"result":{"text":" ","utterances":[]}}"""),
            new AsrResponseFrame { IsLastPackage = true },
        ];

        var snapshot = DoubaoStreamAsrService.ExtractFinalSnapshot(frames);
        snapshot.Text.ShouldBe("邮局。明信片。明信片。");
        snapshot.Segments.Select(s => s.Text).ShouldBe(new[] { "邮局。", "明信片。", "明信片。" });
        var result = new StreamAsrResult
        {
            FullText = snapshot.Text, Segments = snapshot.Segments, Responses = frames, Success = true,
        };
        using var doc = JsonDocument.Parse(LlmGateway.BuildDoubaoStreamAsrVerboseJson(result));
        var segments = doc.RootElement.GetProperty("segments").EnumerateArray().ToArray();
        string.Concat(segments.Select(s => s.GetProperty("text").GetString())).ShouldBe(snapshot.Text);
        segments.Select(s => s.GetProperty("start").GetDouble()).ShouldBe(new[] { 0.5, 4.0, 6.1 });
        segments.Select(s => s.GetProperty("end").GetDouble()).ShouldBe(new[] { 1.5, 5.5, 7.0 });
        segments.Select(s => s.GetProperty("speaker").GetString()).ShouldBe(new[] { "A", "2", "2" });
    }

    [Theory]
    [InlineData("""{"result":{"text":"上船了。","additions":{"duration":"2300"}}}""")]
    [InlineData("""{"result":{"text":"上船了。","utterances":[]}}""")]
    [InlineData("""{"result":{"utterances":[{"text":"上船了。"}]}}""")]
    [InlineData("""{"result":{"text":"上船了。","utterances":[{"text":"上船"}]}}""")]
    [InlineData("""{"result":[{"text":"上船"},{"text":"了。"}]}""")]
    public void Snapshot_UsesFinalContentEvenWithoutCompleteTimestamps(string last)
    {
        var snapshot = DoubaoStreamAsrService.ExtractFinalSnapshot(
            [Frame("""{"result":{"text":"上"}}"""), Frame(last)]);
        snapshot.Text.ShouldBe("上船了。");
        string.Concat(snapshot.Segments.Select(s => s.Text)).ShouldBe(snapshot.Text);
    }

    [Fact]
    public void Gateway_WithoutFrames_UsesOnlyOneFallback()
    {
        var result = new StreamAsrResult { FullText = "甲乙" };
        using var plain = JsonDocument.Parse(LlmGateway.BuildDoubaoStreamAsrVerboseJson(result));
        plain.RootElement.GetProperty("segments").GetArrayLength().ShouldBe(1);
        result.Segments = [new() { Text = "甲", DurationSec = 1 }, new() { Text = "乙", DurationSec = 2 }];
        using var timed = JsonDocument.Parse(LlmGateway.BuildDoubaoStreamAsrVerboseJson(result));
        var segments = timed.RootElement.GetProperty("segments");
        segments.GetArrayLength().ShouldBe(2);
        segments[1].GetProperty("start").GetDouble().ShouldBe(1);
        segments[1].GetProperty("end").GetDouble().ShouldBe(3);
    }

    [Fact]
    public async Task RawDoubaoStreamAsr_ShouldExecuteInsideGateway_AndReturnVerboseJson()
    {
        var fakeAsr = new FakeDoubaoStreamAsrExecutor();
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(
            new NoopModelResolver(),
            new NoopHttpClientFactory(),
            NullLogger<LlmGateway>.Instance,
            logWriter,
            doubaoStreamAsr: fakeAsr);

        var response = await gateway.SendRawWithResolutionAsync(
            new GatewayRawRequest
            {
                AppCallerCode = AppCallerRegistry.DocumentStoreAgent.Subtitle.Audio,
                ModelType = ModelTypes.Asr,
                Context = new GatewayRequestContext { TenantId = "tenant-external" },
                IsMultipart = true,
                MultipartFields = new Dictionary<string, object>
                {
                    ["response_format"] = "verbose_json",
                },
                MultipartFiles = new Dictionary<string, (string FileName, byte[] Content, string MimeType)>
                {
                    ["file"] = ("audio.wav", [1, 2, 3, 4], "audio/wav"),
                },
            },
            new GatewayModelResolution
            {
                Success = true,
                UpstreamProxy = new global::PrdAgent.GatewayTransport.ResolvedUpstreamProxy("custom", "http://proxy.example:8080", null, null),
                ResolutionType = "DedicatedPool",
                ActualModel = "doubao-asr-stream",
                ActualPlatformId = "exchange-doubao-stream",
                ActualPlatformName = "Doubao Stream ASR",
                PlatformType = "exchange",
                ApiUrl = "wss://example.test/asr",
                ApiKey = "app-123|access-456",
                IsExchange = true,
                ExchangeName = "Doubao Stream ASR",
                ExchangeTransformerType = "doubao-asr-stream",
                ExchangeTransformerConfig = new Dictionary<string, object>
                {
                    ["resourceId"] = "volc.test",
                },
            });

        response.Success.ShouldBeTrue(response.ErrorMessage);
        response.StatusCode.ShouldBe(200);
        response.ContentType.ShouldBe("application/json");
        response.ResponseHeaders.ShouldNotBeNull();
        response.ResponseHeaders!["x-gateway-exchange-protocol"].ShouldBe("websocket");

        fakeAsr.WsUrl.ShouldBe("wss://example.test/asr");
        fakeAsr.AppKey.ShouldBe("app-123");
        fakeAsr.AccessKey.ShouldBe("access-456");
        fakeAsr.AudioBytes.ShouldBe([1, 2, 3, 4]);
        fakeAsr.RequirePublicPinnedWebSocket.ShouldBeTrue();
        fakeAsr.UpstreamProxy!.Address.ShouldBe("http://proxy.example:8080");

        using var doc = JsonDocument.Parse(response.Content!);
        var root = doc.RootElement;
        root.GetProperty("text").GetString().ShouldBe("第一句字幕");
        root.GetProperty("segments").GetArrayLength().ShouldBe(1);
        var segment = root.GetProperty("segments")[0];
        segment.GetProperty("start").GetDouble().ShouldBe(1);
        segment.GetProperty("end").GetDouble().ShouldBe(2.5);
        segment.GetProperty("text").GetString().ShouldBe("第一句字幕");
        segment.GetProperty("speaker").GetString().ShouldBe("2");
        root.GetProperty("gateway").GetProperty("protocol").GetString().ShouldBe("websocket");
        logWriter.Done.ShouldNotBeNull();
        logWriter.Done!.ProviderAttempts.ShouldNotBeNull();
        logWriter.Done.ProviderAttempts!.Single().ReachedProvider.ShouldBe(true);
        logWriter.Done.Model.ShouldBe("bigmodel");
        logWriter.Done.ProviderAttempts!.Single().Model.ShouldBe("bigmodel");
        response.Resolution!.ActualModel.ShouldBe("doubao-asr-stream");
        logWriter.Done.ProviderReportedCost.ShouldBeNull();
    }

    [Fact]
    public async Task RawDoubaoStreamAsr_WhenAudioIsMissing_ShouldNotCountProviderCall()
    {
        var fakeAsr = new FakeDoubaoStreamAsrExecutor();
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(
            new NoopModelResolver(),
            new NoopHttpClientFactory(),
            NullLogger<LlmGateway>.Instance,
            logWriter,
            doubaoStreamAsr: fakeAsr);

        var response = await gateway.SendRawWithResolutionAsync(
            new GatewayRawRequest
            {
                AppCallerCode = AppCallerRegistry.DocumentStoreAgent.Subtitle.Audio,
                ModelType = ModelTypes.Asr,
                IsMultipart = true,
                MultipartFields = new Dictionary<string, object>
                {
                    ["response_format"] = "verbose_json",
                },
            },
            new GatewayModelResolution
            {
                Success = true,
                ResolutionType = "DedicatedPool",
                ActualModel = "doubao-asr-stream",
                ActualPlatformId = "exchange-doubao-stream",
                ActualPlatformName = "Doubao Stream ASR",
                PlatformType = "exchange",
                ApiUrl = "wss://example.test/asr",
                ApiKey = "app-123|access-456",
                IsExchange = true,
                ExchangeName = "Doubao Stream ASR",
                ExchangeTransformerType = "doubao-asr-stream",
            });

        response.Success.ShouldBeFalse();
        response.ErrorCode.ShouldBe("ASR_AUDIO_MISSING");
        fakeAsr.AudioBytes.ShouldBeEmpty();
        logWriter.Done.ShouldNotBeNull();
        logWriter.Done!.ProviderAttempts.ShouldNotBeNull();
        logWriter.Done.ProviderAttempts!.Single().ReachedProvider.ShouldBe(false);
        logWriter.Done.Model.ShouldNotBe("bigmodel");
        logWriter.Done.ProviderAttempts!.Single().Model.ShouldNotBe("bigmodel");
    }

    [Theory]
    [InlineData(false, "")]
    [InlineData(true, "bigmodel")]
    public async Task FailedWebSocket_OnlyLabelsASentRecognitionFrame(bool sent, string expected)
    {
        var logs = new CapturingLogWriter();
        var gateway = new LlmGateway(new NoopModelResolver(), new NoopHttpClientFactory(),
            NullLogger<LlmGateway>.Instance, logs, doubaoStreamAsr: new FakeDoubaoStreamAsrExecutor(sent));
        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = AppCallerRegistry.DocumentStoreAgent.Subtitle.Audio, ModelType = ModelTypes.Asr,
            RequestBody = new System.Text.Json.Nodes.JsonObject { ["audio_data"] = "UklGRg==" },
        }, new GatewayModelResolution
        {
            Success = true, IsExchange = true, ExchangeTransformerType = "doubao-asr-stream",
            ActualPlatformId = "exchange-stream", ActualModel = "stream-route", OfferingId = "stream-offering",
            ApiUrl = "wss://example.test/asr", ApiKey = "test",
        });
        Assert.False(response.Success);
        Assert.Equal("DOUBAO_STREAM_ASR_FAILED", response.ErrorCode);
        Assert.Equal(expected, logs.Done!.Model);
        var physical = Assert.Single(logs.Done.ProviderAttempts!);
        Assert.Equal(expected, physical.Model);
        Assert.Equal(sent, physical.ReachedProvider);
        Assert.Equal(sent ? "stream-offering" : null, physical.ProviderOfferingId);
        Assert.Equal(sent ? "exchange-stream" : null, logs.Done.PlatformId);
    }

    [Fact]
    public async Task DoubaoStreamAsrFailure_ShouldKeepInitializedDiagnostic()
    {
        var service = new DoubaoStreamAsrService(NullLogger<DoubaoStreamAsrService>.Instance);

        var result = await service.TranscribeAsync(
            "not-a-ws-url",
            "",
            "single-access-key",
            CreateSilentWav(),
            new Dictionary<string, object>
            {
                ["resourceId"] = "volc.test.resource",
            });

        result.Success.ShouldBeFalse();
        result.RecognitionRequestSent.ShouldBeFalse();
        result.Error.ShouldNotBeNullOrWhiteSpace();
        result.Diagnostic.WsUrl.ShouldBe("not-a-ws-url");
        result.Diagnostic.ResourceId.ShouldBe("volc.test.resource");
        result.Diagnostic.RequestId.ShouldNotBeNullOrWhiteSpace();
        result.Diagnostic.AuthMode.ShouldBe("单Key (x-api-key)");
        result.Diagnostic.AppKeyPreview.ShouldBe("(空)");
        result.Diagnostic.AccessKeyPreview!.ShouldContain("len=17");
        result.Diagnostic.RawErrorChain.ShouldNotBeNullOrWhiteSpace();
        result.Diagnostic.FriendlyError.ShouldNotBeNullOrWhiteSpace();
        result.Diagnostic.WscatCommand!.ShouldContain("not-a-ws-url");
        result.Diagnostic.Audio.ShouldNotBeNull();
        result.Diagnostic.Audio!.SegmentCount.ShouldBeGreaterThan(0);
    }

    private static byte[] CreateSilentWav()
    {
        const int sampleRate = 16000;
        const short channels = 1;
        const short bitsPerSample = 16;
        const int samples = sampleRate / 10;
        var pcmBytes = samples * channels * bitsPerSample / 8;

        using var ms = new MemoryStream();
        using var writer = new BinaryWriter(ms);
        writer.Write("RIFF"u8.ToArray());
        writer.Write(36 + pcmBytes);
        writer.Write("WAVE"u8.ToArray());
        writer.Write("fmt "u8.ToArray());
        writer.Write(16);
        writer.Write((short)1);
        writer.Write(channels);
        writer.Write(sampleRate);
        writer.Write(sampleRate * channels * bitsPerSample / 8);
        writer.Write((short)(channels * bitsPerSample / 8));
        writer.Write(bitsPerSample);
        writer.Write("data"u8.ToArray());
        writer.Write(pcmBytes);
        writer.Write(new byte[pcmBytes]);
        return ms.ToArray();
    }

    private sealed class FakeDoubaoStreamAsrExecutor(bool? failedAfterSend = null) : IDoubaoStreamAsrExecutor
    {
        public string? WsUrl { get; private set; }
        public string? AppKey { get; private set; }
        public string? AccessKey { get; private set; }
        public byte[] AudioBytes { get; private set; } = [];
        public bool RequirePublicPinnedWebSocket { get; private set; }
        public global::PrdAgent.GatewayTransport.ResolvedUpstreamProxy? UpstreamProxy { get; private set; }

        public Task<StreamAsrResult> TranscribeAsync(
            string wsUrl,
            string appKey,
            string accessKey,
            byte[] audioData,
            Dictionary<string, object>? config = null,
            CancellationToken ct = default,
            bool requirePublicPinnedWebSocket = false,
            global::PrdAgent.GatewayTransport.ResolvedUpstreamProxy? upstreamProxy = null)
        {
            WsUrl = wsUrl;
            AppKey = appKey;
            AccessKey = accessKey;
            AudioBytes = audioData;
            RequirePublicPinnedWebSocket = requirePublicPinnedWebSocket;
            UpstreamProxy = upstreamProxy;
            if (failedAfterSend is bool sent)
                return Task.FromResult(new StreamAsrResult { RecognitionRequestSent = sent, Error = "failed" });

            using var payload = JsonDocument.Parse("""
                {
                  "result": {
                    "text": "第一句字幕",
                    "utterances": [
                      { "start_time": 1000, "end_time": 2500, "text": "第一句字幕", "speaker_info": { "speaker_id": 2 } }
                    ]
                  }
                }
                """);

            return Task.FromResult(new StreamAsrResult
            {
                Success = true,
                FullText = "第一句字幕",
                // 执行器同时提供原始帧和已解析分段，两者描述的是同一次发言。
                Segments = [new StreamAsrSegment { Text = "第一句字幕", DurationSec = 1.5, SpeakerId = "2" }],
                Responses =
                [
                    Frame("""{"result":{"text":"第一","utterances":[{"text":"第一","start_time":1000,"end_time":1500}]}}"""),
                    new AsrResponseFrame
                    {
                        Code = 0,
                        IsLastPackage = true,
                        PayloadMsg = payload.RootElement.Clone(),
                    },
                ],
            });
        }
    }

    private sealed class NoopHttpClientFactory : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => throw new InvalidOperationException("不应走 HTTP fallback");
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
