using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.ChatAgent;
using Xunit;

namespace PrdAgent.Api.Tests;

public class ChatAgentGatewayRuntimeTests
{
    private readonly List<GatewayRequest> _requests = new();
    private readonly Mock<IAgentToolRegistry> _tools = new(MockBehavior.Strict);
    private readonly ChatAgentActiveRuns _active = new();

    private GatewayChatRuntime Runtime(Func<int, CancellationToken, IAsyncEnumerable<GatewayStreamChunk>> response)
    {
        var gateway = new Mock<ILlmGateway>(MockBehavior.Strict);
        gateway.Setup(g => g.StreamAsync(It.IsAny<GatewayRequest>(), It.IsAny<CancellationToken>()))
            .Returns((GatewayRequest request, CancellationToken token) =>
            {
                _requests.Add(request);
                return response(_requests.Count, token);
            });
        return new GatewayChatRuntime(gateway.Object, Mock.Of<ILLMRequestContextAccessor>(),
            _tools.Object, _active, NullLogger<GatewayChatRuntime>.Instance);
    }

    private static SidecarRunRequest Run(SidecarDispatchGate? gate = null, string? sessionId = "conversation", int max = 4) =>
        new()
        {
            DispatchGate = gate, RunId = "run", MapSessionId = sessionId, SubjectUserId = "owner",
            SystemPrompt = "请核对原文", Model = "selected-pool", MaxTurns = max,
            Messages =
            {
                new() { Role = "user", Content = "上次提到山茶花" },
                new() { Role = "assistant", Content = "花期是春季" },
                new() { Role = "user", Content = "查一下资料" },
            },
            Tools = new[] { "kb_search", "kb_read", "kb_index", "admin_tool" }.Select(n => new SidecarToolDef
            {
                Name = n, Description = "test", InputSchema = JsonSerializer.SerializeToElement(new { type = "object" }),
            }).ToList(),
        };

    private static async Task<List<SidecarEvent>> Collect(GatewayChatRuntime runtime, SidecarRunRequest run)
    {
        var events = new List<SidecarEvent>();
        await foreach (var evt in runtime.RunStreamAsync(run, default)) events.Add(evt);
        return events;
    }

    private static async IAsyncEnumerable<GatewayStreamChunk> Stream(params GatewayStreamChunk[] chunks)
    {
        await Task.Yield();
        foreach (var chunk in chunks) yield return chunk;
    }

    private static GatewayStreamChunk Call(string? name, string? id, string args, int index = 0) =>
        GatewayStreamChunk.ToolCallChunk(new JsonArray(new JsonObject
        {
            ["index"] = index, ["id"] = id,
            ["function"] = new JsonObject { ["name"] = name, ["arguments"] = args },
        }));

    private static GatewayStreamChunk Done(string reason = "stop") =>
        new() { Type = GatewayChunkType.Done, FinishReason = reason, TokenUsage = new() { InputTokens = 4, OutputTokens = 2 } };

    [Fact]
    public async Task SendsActualModelAndPlatformBeforeAnyText()
    {
        var runtime = Runtime((_, _) => Stream(
            GatewayStreamChunk.Start(new GatewayModelResolution
            {
                ActualModel = "model-live", ActualPlatformName = "platform-live", LogicalModelPublicId = "route-alias",
            }),
            GatewayStreamChunk.Text("结果"), Done()));
        var events = await Collect(runtime, Run());
        Assert.Equal(SidecarEventType.Model, events[0].Type);
        Assert.Equal("model-live", events[0].Model);
        Assert.Equal("platform-live", events[0].Platform);
        Assert.Equal(SidecarEventType.TextDelta, events[1].Type);
    }

    [Fact]
    public async Task SdkInvokesFragmentedCallsWithOwnerAndFeedsBackResultsExactlyOnce()
    {
        var invocations = new List<(string Name, JsonElement Input, AgentToolInvocationContext Actor)>();
        _tools.Setup(t => t.InvokeAsync(It.IsAny<string>(), It.IsAny<JsonElement>(),
                It.IsAny<AgentToolInvocationContext>(), It.IsAny<CancellationToken>()))
            .Returns((string name, JsonElement input, AgentToolInvocationContext actor, CancellationToken _) =>
            {
                invocations.Add((name, input, actor));
                return Task.FromResult(AgentToolInvokeResult.Ok(name == "kb_search" ? "entry-07" : "原文：春季"));
            });

        var runtime = Runtime((iteration, _) => iteration switch
        {
            1 => Stream(Call("kb_search", "one", "{\"query\":\"山"), Call(null, null, "茶花\"}"), Done("tool_calls")),
            2 => Stream(Call("kb_read", "two", "{\"id\":\"entry-07\"}"), Done("tool_calls")),
            _ => Stream(GatewayStreamChunk.Thinking("隐藏"), GatewayStreamChunk.Text("春"), GatewayStreamChunk.Text("季"), Done()),
        });
        var events = await Collect(runtime, Run());

        Assert.Equal(new[] { "kb_search", "kb_read" }, invocations.Select(i => i.Name));
        Assert.Equal("山茶花", invocations[0].Input.GetProperty("query").GetString());
        Assert.All(invocations, i =>
        {
            Assert.Equal("owner", i.Actor.UserId);
            Assert.Equal("run", i.Actor.RunId);
            Assert.Equal(AppCallerRegistry.ChatAgent.Conversation, i.Actor.AppCallerCode);
        });
        Assert.Equal(3, _requests.Count);
        Assert.All(_requests, request =>
        {
            Assert.Equal("selected-pool", request.ExpectedModel);
            Assert.Equal("owner", request.Context?.UserId);
            Assert.Equal("conversation", request.Context?.SessionId);
            Assert.Equal(AppCallerRegistry.ChatAgent.Conversation, request.AppCallerCode);
            Assert.DoesNotContain("admin_tool", request.RequestBody!["tools"]!.ToJsonString());
        });
        var messages = _requests.Last().RequestBody!["messages"]!.AsArray();
        Assert.Equal(new[] { "system", "user", "assistant", "user", "assistant", "tool", "assistant", "tool" },
            messages.Select(m => m!["role"]!.GetValue<string>()));
        Assert.Equal("花期是春季", messages[2]!["content"]!.GetValue<string>());
        Assert.Equal("one", messages[4]!["tool_calls"]![0]!["id"]!.GetValue<string>());
        Assert.Equal("one", messages[5]!["tool_call_id"]!.GetValue<string>());
        Assert.Equal("entry-07", messages[5]!["content"]!.GetValue<string>());
        Assert.Equal("原文：春季", messages[7]!["content"]!.GetValue<string>());
        Assert.Equal(new[] { "one", "one", "two", "two" }, events.Take(4).Select(e => e.ToolUseId));
        Assert.Equal(new[] { SidecarEventType.ToolUse, SidecarEventType.ToolResult,
            SidecarEventType.ToolUse, SidecarEventType.ToolResult }, events.Take(4).Select(e => e.Type));
        Assert.Equal("春季", string.Concat(events.Select(e => e.Text)));
        Assert.Equal(SidecarEventType.Done, events.Last().Type);
        Assert.Equal(12, events.Last().InputTokens);
        Assert.Equal(6, events.Last().OutputTokens);
    }

    [Theory]
    [InlineData("unknown")]
    [InlineData("broken")]
    [InlineData("duplicate")]
    [InlineData("truncated")]
    [InlineData("no_calls")]
    [InlineData("one_off_index")]
    public async Task InvalidOrUnauthorizedToolResponseNeverStartsAnyTool(string failure)
    {
        var first = Call("kb_search", "one", "{}");
        var runtime = Runtime((_, _) => failure switch
        {
            "unknown" => Stream(first, Call("admin_tool", "two", "{}", 1), Done("tool_calls")),
            "broken" => Stream(first, Call("kb_read", "two", "{", 1), Done("tool_calls")),
            "duplicate" => Stream(first, Call("kb_read", "one", "{}", 1), Done("tool_calls")),
            "truncated" => Stream(first, Done("length")),
            "no_calls" => Stream(Done("tool_calls")),
            _ => Stream(Call("kb_index", "one", "{}"), Done("tool_calls")),
        });
        var events = await Collect(runtime, Run(sessionId: null));
        Assert.Equal(SidecarEventType.Error, Assert.Single(events).Type);
        Assert.Single(_requests);
        Assert.DoesNotContain("kb_index", _requests[0].RequestBody!["tools"]!.ToJsonString());
        _tools.VerifyNoOtherCalls();
    }

    [Theory]
    [InlineData("eof", "runtime_stream_closed")]
    [InlineData("upstream", "quota")]
    [InlineData("empty", "empty_response")]
    public async Task FailedGatewayDoesNotResendOrEmitDone(string scenario, string code)
    {
        var runtime = Runtime((_, _) => scenario switch
        {
            "eof" => Stream(GatewayStreamChunk.Text("未完成")),
            "upstream" => Stream(new GatewayStreamChunk { Type = GatewayChunkType.Error, ErrorCode = "quota", Error = "internal" }),
            _ => Stream(Done()),
        });
        var events = await Collect(runtime, Run());
        Assert.Single(_requests);
        Assert.Equal(code, events.Last().ErrorCode);
        Assert.DoesNotContain("internal", events.Last().Message);
        Assert.DoesNotContain(events, item => item.Type == SidecarEventType.Done);
    }

    [Fact]
    public async Task StopBeforeDispatchNeverCallsGateway()
    {
        var gate = new SidecarDispatchGate();
        Assert.True(gate.TryStopBeforeDispatch());
        var events = await Collect(Runtime((_, _) => Stream(Done())), Run(gate));
        Assert.Equal("cancelled", Assert.Single(events).ErrorCode);
        Assert.False(await gate.Acceptance);
        Assert.Empty(_requests);
    }

    [Fact]
    public async Task StopAcrossScopesCancelsJustTheInFlightTurnAndKeepsPartialText()
    {
        static async IAsyncEnumerable<GatewayStreamChunk> Slow([EnumeratorCancellation] CancellationToken token)
        {
            yield return GatewayStreamChunk.Text("开头");
            await Task.Delay(TimeSpan.FromSeconds(12), token);
            yield return Done();
        }

        var writer = Runtime((_, ct) => Slow(ct));
        var stopper = Runtime((_, _) => throw new InvalidOperationException());
        var gate = new SidecarDispatchGate();
        await using var events = writer.RunStreamAsync(Run(gate), default).GetAsyncEnumerator();
        Assert.True(await events.MoveNextAsync());
        Assert.Equal("开头", events.Current.Text);
        Assert.True(await gate.Acceptance);
        Assert.False((await stopper.CancelRunAsync("other", default)).Cancelled);
        Assert.True((await stopper.CancelRunAsync("run", default)).Cancelled);
        Assert.True(await events.MoveNextAsync());
        Assert.Equal("cancelled", events.Current.ErrorCode);
        Assert.False(await events.MoveNextAsync());
        Assert.False((await stopper.CancelRunAsync("run", default)).Cancelled);
        Assert.Single(_requests);
    }
}
