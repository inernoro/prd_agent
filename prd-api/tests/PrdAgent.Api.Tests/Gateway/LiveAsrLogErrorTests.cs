using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway.Asr;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.LLM;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.LlmGateway.Asr;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

public sealed class LiveAsrLogErrorTests
{
    private static BsonDocument Fields(LlmLogError failure) =>
        LlmRequestLogBackground.BuildErrorUpdate(failure, DateTime.UnixEpoch).Render(new RenderArgs<LlmRequestLog>(
            BsonSerializer.LookupSerializer<LlmRequestLog>(), BsonSerializer.SerializerRegistry))["$set"].AsBsonDocument;

    [Fact]
    public void EmptyTranscript_PersistsSentModelWithoutChangingBilling()
    {
        var sent = DoubaoStreamAsrService.BuildLiveResult("", "live-provider", consumedAudio: true);
        var fields = Fields(new LiveAsrOrchestrationResult(sent, null)
            { SentStream = (sent.Provider, sent.Model!) }.ToLogError());

        Assert.Equal("bigmodel", fields["Model"].AsString);
        Assert.Equal("live-provider", fields["Provider"].AsString);
        Assert.Equal("failed", fields["Status"].AsString);
        Assert.Equal(502, fields["StatusCode"].AsInt32);
        Assert.Equal(sent.Error, fields["Error"].AsString);
        Assert.False(fields.Contains("EstimatedCost"));
    }

    [Fact]
    public void RejectedAfterSendingRecognitionRequest_PreservesModelBeforeReadyOrAudio()
    {
        var request = DoubaoStreamAsrService.BuildRecognitionRequest(1, 16, 16000, null);
        var sent = new LiveAsrSessionResult
        {
            Provider = "live-provider", Model = request["request"]!["model_name"]!.GetValue<string>(),
            Degraded = true, Error = "初始化失败",
        };
        var fields = Fields(new LiveAsrOrchestrationResult(sent, null)
            { SentStream = (sent.Provider, sent.Model!) }.ToLogError());

        Assert.Equal("bigmodel", fields["Model"].AsString);
        Assert.Equal("live-provider", fields["Provider"].AsString);
    }

    [Fact]
    public void FailedRetryHandshake_DoesNotReplaceAnEarlierSentIdentity()
    {
        var retry = new LiveAsrSessionResult { Provider = "unsent", Degraded = true, Error = "备用线路握手失败" };
        var fields = Fields(new LiveAsrOrchestrationResult(retry, "会话中断")
            { SentStream = ("live-provider", "bigmodel") }.ToLogError());

        Assert.Equal("bigmodel", fields["Model"].AsString);
        Assert.Equal("live-provider", fields["Provider"].AsString);
    }

    [Fact]
    public void FailedHandshake_DoesNotRecordPlannedProviderOrModel()
    {
        var planned = new LiveAsrSessionResult { Provider = "planned", Degraded = true, Error = "连接失败" };
        var fields = Fields(new LiveAsrOrchestrationResult(planned, "握手失败", StatusCode: 403).ToLogError());

        Assert.False(fields.Contains("Model"));
        Assert.False(fields.Contains("Provider"));
        Assert.Equal(403, fields["StatusCode"].AsInt32);
        Assert.Equal("握手失败", fields["Error"].AsString);
    }

    [Fact]
    public void BatchFallback_DoesNotCopyWindowRouteIntoFailedLiveSession()
    {
        var batch = new LiveAsrSessionResult { Provider = "batch", Model = "batch-route", Degraded = true };
        var fields = Fields(new LiveAsrOrchestrationResult(batch, "分段转写未完成").ToLogError());

        Assert.False(fields.Contains("Model"));
        Assert.False(fields.Contains("Provider"));
    }
}
