using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.Security;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

public sealed class ChatAgentStreamCancellationTests
{
    private const string Caller = AppCallerRegistry.ChatAgent.Conversation;
    private const string Id = "8ccbede487d048e08a7a139967c11e26";
    private const string Root = "https://gateway.test";
    private const string CancelPath = "/gw/v1/requests/" + Id + "/cancel";

    [Theory]
    [InlineData(HttpStatusCode.Accepted)]
    [InlineData(HttpStatusCode.NotFound)]
    [InlineData(HttpStatusCode.BadGateway)]
    [InlineData(null)]
    public async Task StopDuringAnswer_CancelsOnlyTheOriginalStream_AndNeverReplays(HttpStatusCode? status)
    {
        using var transport = new Transport { ControlStatus = status };
        using var stop = new CancellationTokenSource();
        var client = Client(transport);
        await using (var stream = client.StreamAsync(Request(), stop.Token).GetAsyncEnumerator())
        {
            Assert.True(await stream.MoveNextAsync());
            Assert.Equal(GatewayChunkType.Text, stream.Current.Type);
            stop.Cancel();
        }
        Assert.Equal(new[] { "/gw/v1/stream", CancelPath }, transport.Paths);
        Assert.True(transport.ValidControl);
    }

    [Fact]
    public async Task StopWhileWaitingForHeaders_UsesIndependentControlToken()
    {
        using var stop = new CancellationTokenSource();
        using var transport = new Transport { OnStream = stop.Cancel };
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
        {
            await foreach (var _ in Client(transport).StreamAsync(Request(), stop.Token)) { }
        });
        Assert.Equal(new[] { "/gw/v1/stream", CancelPath }, transport.Paths);
        Assert.True(transport.ValidControl);
    }

    [Fact]
    public async Task OtherConsumers_KeepTheirConnectionErrorContract()
    {
        using var stop = new CancellationTokenSource();
        using var transport = new Transport { OnStream = stop.Cancel };
        var chunks = new List<GatewayStreamChunk>();
        await foreach (var chunk in Client(transport).StreamAsync(Request("page.qa::chat"), stop.Token))
            chunks.Add(chunk);
        Assert.Equal(GatewayChunkType.Error, Assert.Single(chunks).Type);
        Assert.Equal(new[] { "/gw/v1/stream" }, transport.Paths);
    }

    [Fact]
    public async Task StopBeforeDispatch_SendsNothing()
    {
        using var stop = new CancellationTokenSource();
        using var transport = new Transport();
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
        {
            await foreach (var _ in Client(transport).StreamAsync(Request(), stop.Token)) { }
        });
        Assert.Empty(transport.Paths);
    }

    [Theory]
    [InlineData(Caller, Id, GatewayChunkType.Text, false)]
    [InlineData(Caller, Id, GatewayChunkType.Done, true)]
    [InlineData(Caller, Id, GatewayChunkType.Error, true)]
    [InlineData("page.qa::chat", Id, GatewayChunkType.Text, true)]
    [InlineData(Caller, "../wrong", GatewayChunkType.Text, true)]
    public async Task ReaderDisposal_TerminalFrame_OrUnrelatedCall_DoesNotStop(
        string caller, string id, GatewayChunkType type, bool cancel)
    {
        using var stop = new CancellationTokenSource();
        using var transport = new Transport { Chunk = type };
        await using (var stream = Client(transport).StreamAsync(Request(caller, id), stop.Token).GetAsyncEnumerator())
        {
            Assert.True(await stream.MoveNextAsync());
            Assert.Equal(type, stream.Current.Type);
            if (cancel) stop.Cancel();
        }
        Assert.Equal(new[] { "/gw/v1/stream" }, transport.Paths);
    }

    [Fact]
    public async Task Cancellation_RequiresOriginalAuthorization_AndCannotChangeTargetOrCaller()
    {
        using var transport = new Transport();
        using var http = transport.CreateClient(AuthorizedGatewayRequest.HttpClientName);
        using var original = new HttpRequestMessage(HttpMethod.Post, Root + "/gw/v1/stream");
        Assert.Null(AuthorizedGatewayRequest.CreateChatCancellation(original));
        await AuthorizedGatewayRequest.PrepareAsync(original, TransportTestTaskAuthorizer.Instance,
            Caller, Request().Context, CancellationToken.None);
        using var wrongRoute = AuthorizedGatewayRequest.CreateChatCancellation(original)!;
        wrongRoute.RequestUri = new Uri(Root + "/gw/v1/send");
        await Assert.ThrowsAsync<TaskExecutionAdmissionException>(() => http.SendAsync(wrongRoute));
        using var wrongCaller = AuthorizedGatewayRequest.CreateChatCancellation(original)!;
        wrongCaller.Headers.Remove("X-Gateway-App-Caller");
        wrongCaller.Headers.Add("X-Gateway-App-Caller", "page.qa::chat");
        await Assert.ThrowsAsync<TaskExecutionAdmissionException>(() => http.SendAsync(wrongCaller));
        using var forged = new HttpRequestMessage(HttpMethod.Post, Root + CancelPath);
        forged.Headers.Add("X-Gateway-App-Caller", Caller);
        forged.Headers.Add("X-Request-Id", Id);
        await Assert.ThrowsAsync<TaskExecutionAdmissionException>(() => http.SendAsync(forged));
        Assert.Empty(transport.Paths);
    }

    private static GatewayRequest Request(string caller = Caller, string id = Id) => new()
    {
        AppCallerCode = caller,
        ModelType = "chat",
        Stream = true,
        Context = new GatewayRequestContext { RequestId = id },
    };

    private static HttpLlmGatewayClient Client(Transport transport) =>
        new(transport, new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["LlmGateway:ServeBaseUrl"] = Root,
            ["LlmGwServe:ApiKey"] = "transport-test",
        }).Build(), NullLogger<HttpLlmGatewayClient>.Instance, taskAuthorizer: TransportTestTaskAuthorizer.Instance);

    private sealed class Transport : HttpMessageHandler, IHttpClientFactory
    {
        internal Action? OnStream { get; init; }
        internal GatewayChunkType Chunk { get; init; } = GatewayChunkType.Text;
        internal HttpStatusCode? ControlStatus { get; init; } = HttpStatusCode.Accepted;
        internal List<string> Paths { get; } = [];
        internal bool ValidControl { get; private set; }

        public HttpClient CreateClient(string name) =>
            new(new MapModelEgressHandler(name, new Uri(Root)) { InnerHandler = this });

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.AbsolutePath;
            Paths.Add(path);
            if (path == "/gw/v1/stream")
            {
                OnStream?.Invoke();
                ct.ThrowIfCancellationRequested();
                var frame = JsonSerializer.Serialize(new GatewayStreamChunk { Type = Chunk });
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                    { Content = new StringContent("data: " + frame + "\n\n") });
            }
            ValidControl = request.Method == HttpMethod.Post && path == CancelPath
                && request.Headers.GetValues("X-Gateway-Key").Single() == "transport-test"
                && request.Headers.GetValues("X-Gateway-App-Caller").Single() == Caller
                && request.Headers.GetValues("X-Request-Id").Single() == Id
                && !request.Headers.Contains("X-Gateway-Task-Permit") && request.Content is null
                && ct.CanBeCanceled && !ct.IsCancellationRequested;
            return ControlStatus is { } status
                ? Task.FromResult(new HttpResponseMessage(status))
                : throw new HttpRequestException("control unavailable");
        }
    }
}
