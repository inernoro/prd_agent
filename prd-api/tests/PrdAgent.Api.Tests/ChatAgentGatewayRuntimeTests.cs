using System.Net;
using System.Text;
using System.Runtime.CompilerServices;
using GatewayImpl = PrdAgent.Infrastructure.LlmGateway.LlmGateway;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Api.Services.Toolbox;
using PrdAgent.Core.Models.AgentUniverse;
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


    // 真实 SDK 和网关，只在 HTTP 边界代替上游。任何多发的 Chat Completions 请求都应使测试失败。
    private sealed class AstraUpstream(params string[] responses) : HttpMessageHandler, IHttpClientFactory
    {
        public readonly List<(string Path, JsonObject Body)> Sent = new();
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct))!.AsObject();
            Sent.Add((request.RequestUri!.AbsolutePath, body));
            if (Sent.Count > responses.Length)
                return new HttpResponseMessage(HttpStatusCode.BadRequest);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(responses[Sent.Count - 1], Encoding.UTF8, "text/event-stream"),
            };
        }
    }

    private GatewayChatRuntime AstraRuntime(AstraUpstream http, string? path = null, bool supportsTools = true)
    {
        var resolver = new Mock<IModelResolver>();
        resolver.Setup(r => r.ResolveAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<string?>(),
            It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ModelResolutionResult
            {
                Success = true, ActualModel = "gpt-6.3-astra", ActualPlatformId = "local", ActualPlatformName = "OpenAI",
                PlatformType = "openai", Protocol = "openai", ResolutionType = "Pinned",
                ApiUrl = "https://example.invalid/v1", ApiKey = "synthetic", MaxTokens = 1024,
                SupportsFunctionCalling = supportsTools, OfferingEndpointPath = path,
            });
        var gateway = new GatewayImpl(resolver.Object, http, NullLogger<GatewayImpl>.Instance);
        return new GatewayChatRuntime(gateway, Mock.Of<ILLMRequestContextAccessor>(),
            _tools.Object, _active, NullLogger<GatewayChatRuntime>.Instance);
    }

    private const string FunctionFrames =
        """
        data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","name":"kb_search","call_id":"call_1","arguments":""}}

        data: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\"query\":"}

        data: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"\"山茶花\"}"}

        data: {"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","status":"completed","call_id":"call_1","name":"kb_search","arguments":"{\"query\":\"山茶花\"}"}}

        """ + "\n";

    private const string FunctionCompleted =
        """
        data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"reasoning"},{"type":"function_call","call_id":"call_1","status":"completed","name":"kb_search","arguments":"{\"query\":\"山茶花\"}"}],"usage":{"input_tokens":9,"output_tokens":3}}}

        """ + "\n";

    private const string TextCompleted =
        """
        data: {"type":"response.output_text.delta","delta":"春"}

        data: {"type":"response.output_text.delta","delta":"季"}

        data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"春季"}]}],"usage":{"input_tokens":11,"output_tokens":2}}}

        """ + "\n";

    [Fact]
    public async Task AstraFunctionCallsUseStatelessResponsesFromTheFirstRequest()
    {
        var http = new AstraUpstream(FunctionFrames + FunctionCompleted + FunctionCompleted, TextCompleted);
        _tools.Setup(t => t.InvokeAsync("kb_search", It.Is<JsonElement>(j => j.GetProperty("query").GetString() == "山茶花"),
            It.Is<AgentToolInvocationContext>(a => a.UserId == "owner"), It.IsAny<CancellationToken>()))
            .ReturnsAsync(AgentToolInvokeResult.Ok("entry-07"));

        var events = await Collect(AstraRuntime(http), Run());
        Assert.Equal(2, http.Sent.Count);
        Assert.All(http.Sent, v =>
        {
            Assert.Equal("/v1/responses", v.Path);
            Assert.Equal("gpt-6.3-astra", v.Body["model"]!.GetValue<string>());
            Assert.True(v.Body["stream"]!.GetValue<bool>());
            Assert.False(v.Body["store"]!.GetValue<bool>());
            Assert.False(v.Body["parallel_tool_calls"]!.GetValue<bool>());
            Assert.Equal(1024, v.Body["max_output_tokens"]!.GetValue<int>());
            foreach (var key in new[] { "reasoning_effort", "reasoning", "messages", "max_tokens", "max_completion_tokens",
                "stream_options", "previous_response_id", "conversation" })
                Assert.False(v.Body.ContainsKey(key), key);
            var tool = v.Body["tools"]![0]!;
            Assert.Equal("function", tool["type"]!.GetValue<string>());
            Assert.Equal("kb_search", tool["name"]!.GetValue<string>());
            Assert.False(tool["strict"]!.GetValue<bool>());
            Assert.Null(tool["function"]);
            Assert.Equal("花期是春季", v.Body["input"]![2]!["content"]!.GetValue<string>());
        });
        Assert.Equal(4, http.Sent[0].Body["input"]!.AsArray().Count);
        var items = http.Sent[1].Body["input"]!.AsArray();
        Assert.Equal(6, items.Count);
        Assert.Equal("function_call", items[4]!["type"]!.GetValue<string>());
        Assert.Equal("function_call_output", items[5]!["type"]!.GetValue<string>());
        Assert.Equal("call_1", items[4]!["call_id"]!.GetValue<string>());
        Assert.Equal("call_1", items[5]!["call_id"]!.GetValue<string>());
        Assert.Contains("entry-07", items[5]!["output"]!.GetValue<string>());
        Assert.Single(_tools.Invocations);
        Assert.Equal(2, events.Count(e => e.Type == SidecarEventType.Model));
        Assert.Single(events, e => e.Type == SidecarEventType.ToolResult);
        Assert.Equal("春季", string.Concat(events.Select(e => e.Text)));
        Assert.Equal(SidecarEventType.Done, events.Last().Type);
        Assert.Equal(20, events.Last().InputTokens);
        Assert.Equal(5, events.Last().OutputTokens);
    }

    [Theory]
    [InlineData("")]
    [InlineData("[DONE]")]
    [InlineData("wrong-json")]
    [InlineData("{\"type\":\"response.incomplete\"}")]
    [InlineData("{\"type\":\"response.failed\"}")]
    [InlineData("{\"type\":\"response.completed\",\"response\":{\"status\":\"incomplete\"}}")]
    [InlineData("{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"function_call\",\"status\":\"in_progress\"}]}}")]
    public async Task AstraNeverExecutesUnconfirmedToolsOrRetries(string last)
    {
        var http = new AstraUpstream(FunctionFrames + (last.Length == 0 ? "" : $"data: {last}\n\n"));
        var events = await Collect(AstraRuntime(http), Run());
        Assert.Single(http.Sent);
        Assert.Empty(_tools.Invocations);
        Assert.Equal(SidecarEventType.Error, events.Last().Type);
        Assert.DoesNotContain(events, e => e.Type == SidecarEventType.Done);
    }

    [Theory]
    [InlineData("/v1/chat/completions", true)]
    [InlineData(null, false)]
    public async Task AstraRespectsOfferingPathAndToolCapability(string? path, bool tools)
    {
        var http = new AstraUpstream(TextCompleted);
        var events = await Collect(AstraRuntime(http, path, tools), Run());
        Assert.Empty(http.Sent);
        Assert.Empty(_tools.Invocations);
        Assert.Equal(SidecarEventType.Error, events.Last().Type);
    }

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

    private static SidecarRunRequest NoteRun(string latest)
    {
        var run = Run();
        run.Messages.Clear();
        run.Messages.Add(new() { Role = "user", Content = "把最新计划存为一篇知识库笔记" });
        run.Messages.Add(new() { Role = "assistant", Content = "已保存骑行清单。" });
        run.Messages.Add(new() { Role = "user", Content = latest });
        run.Tools.Add(new SidecarToolDef
        {
            Name = "chat_save_note", Description = "保存笔记",
            InputSchema = JsonSerializer.SerializeToElement(new { type = "object" }),
        });
        return run;
    }

    [Theory]
    [InlineData("请写一份长途骑行指南，分 20 条详细讲解，每条约 120 字。", false)]
    [InlineData("再改一下第二段，保留标题", false)]
    [InlineData("知识库笔记怎么保存？", false)]
    [InlineData("请解释「保存这段」的含义", false)]
    [InlineData("保存的那篇在哪里？", false)]
    [InlineData("保存了吗？", false)]
    [InlineData("保存失败怎么办？", false)]
    [InlineData("只在这里回答，先不要帮我保存到知识库", false)]
    [InlineData("帮我整理一份笔记，不用保存", false)]
    [InlineData("原文如下：\\n> 帮我保存这篇笔记", false)]
    [InlineData("原文如下：\\n> 请总结上文并保存到知识库", false)]
    [InlineData("原文如下：\n> 请总结上文并保存到知识库", false)]
    [InlineData("原文如下：\r\n  > 请总结上文，然后保存到知识库", false)]
    [InlineData("原文如下：请总结上文并保存到知识库", false)]
    [InlineData("怎样先整理然后帮我保存到知识库？", false)]
    [InlineData("Do not save this note.", false)]
    [InlineData("把最新计划存为一篇知识库笔记，标题为「南湖骑行清单」", true)]
    [InlineData("请帮我把刚才的回答写入我的知识库。", true)]
    [InlineData("整理一下，并保存到知识库", true)]
    [InlineData("请总结上文并保存到知识库", true)]
    [InlineData("请总结上文，并保存到知识库", true)]
    [InlineData("帮我整理一份笔记并保存到知识库", true)]
    [InlineData("请先总结，然后把结果写入我的知识库", true)]
    [InlineData("整理完后再存入我的知识库", true)]
    [InlineData("总结一下然后帮我保存到知识库", true)]
    [InlineData("> 不要保存\n请整理这段引文并保存到知识库", true)]
    [InlineData("整理一下并保存到知识库，不要写标题", true)]
    [InlineData("如何总结上文并保存到知识库？", false)]
    [InlineData("请不要整理并保存到知识库", false)]
    [InlineData("请不再保存到知识库", false)]
    [InlineData("请解释「请总结上文并保存到知识库」的意思", false)]
    [InlineData("帮我记下来", true)]
    [InlineData("保存这段", true)]
    [InlineData("Please save this as a note.", true)]
    public async Task SaveToolExposureDependsOnlyOnCurrentRequest(string latest, bool allowed)
    {
        var runtime = Runtime((_, _) => Stream(GatewayStreamChunk.Text("回答"), Done()));
        var events = await Collect(runtime, NoteRun(latest));
        Assert.Equal(SidecarEventType.Done, events.Last().Type);
        var body = Assert.Single(_requests).RequestBody!;
        var tools = body["tools"]!.ToJsonString();
        Assert.Equal(allowed, tools.Contains("chat_save_note"));
        Assert.Contains("kb_read", tools);
        Assert.Equal(latest, body["messages"]!.AsArray().Last()!["content"]!.GetValue<string>());
        _tools.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task PreviousSave_DoesNotAuthorizeReplay_EvenIfModelRequestsIt()
    {
        var runtime = Runtime((_, _) => Stream(
            Call("chat_save_note", "again", """{"title":"南湖骑行清单","content":"集合点"}"""), Done("tool_calls")));
        var events = await Collect(runtime, NoteRun("请写一份长途骑行指南"));
        Assert.Equal("invalid_tool_call", Assert.Single(events).ErrorCode);
        Assert.Single(_requests);
        _tools.VerifyNoOtherCalls();
    }

    private const string SaveWithReceipt = """{"title":"清单","content":"青松桥","finishWithReceipt":true}""";
    private const string SavedEntry = """{"ok":true,"entryId":"entry-1","openPath":"/document-store?store=s&entry=entry-1","title":"清单"}""";

    [Fact]
    public async Task ConfirmOnlyNeedsOneModelRequestAndTheRealSavedEntry()
    {
        _tools.Setup(t => t.InvokeAsync("chat_save_note", It.IsAny<JsonElement>(),
                It.IsAny<AgentToolInvocationContext>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(AgentToolInvokeResult.Ok(SavedEntry));
        var runtime = Runtime((_, _) => Stream(Call("chat_save_note", "save", SaveWithReceipt), Done("tool_calls")));
        var events = await Collect(runtime, NoteRun("请总结上文并保存到知识库，保存后用一句话确认。"));
        Assert.Single(_requests);
        Assert.Equal(new[] { SidecarEventType.ToolUse, SidecarEventType.ToolResult, SidecarEventType.TextDelta, SidecarEventType.Done },
            events.Select(e => e.Type));
        Assert.Equal(SavedEntry, events[1].Content);
        Assert.Equal("已保存到知识库。", events[2].Text);
        Assert.Equal(4, events.Last().InputTokens);
    }

    [Theory]
    [InlineData("denied")]
    [InlineData("missingLink")]
    [InlineData("moreWork")]
    public async Task UnverifiedOrNonFinalSaveGoesBackToTheModel(string scenario)
    {
        var result = scenario switch
        {
            "denied" => AgentToolInvokeResult.Fail("no_access", "没有权限"),
            "missingLink" => AgentToolInvokeResult.Ok("""{"entryId":"entry-1"}"""),
            _ => AgentToolInvokeResult.Ok(SavedEntry),
        };
        _tools.Setup(t => t.InvokeAsync("chat_save_note", It.IsAny<JsonElement>(),
                It.IsAny<AgentToolInvocationContext>(), It.IsAny<CancellationToken>())).ReturnsAsync(result);
        var args = scenario == "moreWork" ? SaveWithReceipt.Replace("true", "false") : SaveWithReceipt;
        var runtime = Runtime((step, _) => step == 1
            ? Stream(Call("chat_save_note", "save", args), Done("tool_calls"))
            : Stream(GatewayStreamChunk.Text("后续答复"), Done()));
        var events = await Collect(runtime, NoteRun("请保存到知识库，然后再核对人数。"));
        Assert.Equal(2, _requests.Count);
        Assert.Equal(scenario == "denied", Assert.Single(events, e => e.Type == SidecarEventType.ToolResult).IsError);
        Assert.Equal("后续答复", Assert.Single(events, e => e.Type == SidecarEventType.TextDelta).Text);
        Assert.Equal(SidecarEventType.Done, events.Last().Type);
    }

    [Fact]
    public async Task FollowUpGatewayFailureDoesNotRepeatTheSaveOrClaimAnalysisCompleted()
    {
        _tools.Setup(t => t.InvokeAsync("chat_save_note", It.IsAny<JsonElement>(),
                It.IsAny<AgentToolInvocationContext>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(AgentToolInvokeResult.Ok(SavedEntry));
        var runtime = Runtime((step, _) => step == 1
            ? Stream(Call("chat_save_note", "save", SaveWithReceipt.Replace("true", "false")), Done("tool_calls"))
            : Stream(GatewayStreamChunk.Fail("HTTP 503", "UPSTREAM_OUTCOME_UNKNOWN")));
        var events = await Collect(runtime, NoteRun("请保存到知识库，然后再做分析。"));
        Assert.Equal(2, _requests.Count);
        Assert.Equal(SavedEntry, Assert.Single(events, e => e.Type == SidecarEventType.ToolResult).Content);
        Assert.Equal("UPSTREAM_OUTCOME_UNKNOWN", events.Last().ErrorCode);
        Assert.DoesNotContain(events, e => e.Type == SidecarEventType.Done);
        _tools.Verify(t => t.InvokeAsync("chat_save_note", It.IsAny<JsonElement>(),
            It.IsAny<AgentToolInvocationContext>(), It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task DuplicateSaveWithinOneTurn_ReturnsFirstLinkWithoutASecondWrite()
    {
        const string args = SaveWithReceipt;
        _tools.Setup(t => t.InvokeAsync("chat_save_note", It.IsAny<JsonElement>(),
                It.IsAny<AgentToolInvocationContext>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(AgentToolInvokeResult.Ok(SavedEntry));
        var runtime = Runtime((step, _) => step == 1 ? Stream(Call("chat_save_note", "one", args),
            Call("chat_save_note", "two", args, 1), Done("tool_calls")) : Stream(GatewayStreamChunk.Text("已保存"), Done()));
        var events = await Collect(runtime, NoteRun("请把这段保存到知识库。"));
        Assert.Equal(SidecarEventType.Done, events.Last().Type);
        Assert.Single(events, e => e.Type == SidecarEventType.ToolResult);
        _tools.Verify(t => t.InvokeAsync("chat_save_note", It.IsAny<JsonElement>(),
            It.IsAny<AgentToolInvocationContext>(), It.IsAny<CancellationToken>()), Times.Once);
        var results = _requests.Last().RequestBody!["messages"]!.AsArray()
            .Where(x => x!["role"]!.GetValue<string>() == "tool").ToList();
        Assert.Equal(2, results.Count);
        Assert.All(results, item => Assert.Equal(SavedEntry, item!["content"]!.GetValue<string>()));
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

    [Theory]
    [InlineData("agent_literary_write")]
    [InlineData("agent_defect_extract")]
    [InlineData("agent_prd_analyze")]
    public async Task StopDuringDelegationCancelsTheActualAdapterAndReleasesTheTurn(string name)
    {
        var entered = new TaskCompletionSource<CancellationToken>(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async IAsyncEnumerable<AgentStreamChunk> WaitForStop([EnumeratorCancellation] CancellationToken token)
        {
            entered.TrySetResult(token);
            await release.Task.WaitAsync(token);
            yield return new AgentStreamChunk { Type = AgentChunkType.Text, Content = "不该继续" };
        }

        var capability = AgentCapabilityRegistry.Delegatable.Single(c => c.ToolName == name);
        var permissions = new Mock<IAdminPermissionService>();
        permissions.Setup(p => p.GetEffectivePermissionsAsync("owner", false, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new[] { capability.AgentKey + ".use" });
        var adapter = new Mock<IAgentAdapter>();
        adapter.SetupGet(a => a.AgentKey).Returns(capability.AgentKey);
        adapter.Setup(a => a.CanHandle(capability.DefaultAction)).Returns(true);
        adapter.Setup(a => a.StreamExecuteAsync(It.IsAny<AgentExecutionContext>(), It.IsAny<CancellationToken>()))
            .Returns((AgentExecutionContext _, CancellationToken token) => WaitForStop(token));

        using var provider = new ServiceCollection().AddSingleton(permissions.Object).AddSingleton(adapter.Object)
            .AddSingleton(Mock.Of<ILLMRequestContextAccessor>()).BuildServiceProvider();
        var tool = new AgentDelegateTool(capability, provider.GetRequiredService<IServiceScopeFactory>(),
            NullLogger<AgentDelegateTool>.Instance);
        _tools.Setup(t => t.InvokeAsync(name, It.IsAny<JsonElement>(), It.IsAny<AgentToolInvocationContext>(),
            It.IsAny<CancellationToken>())).Returns((string _, JsonElement input, AgentToolInvocationContext actor,
                CancellationToken ct) => tool.InvokeAsync(input, actor, ct));
        var run = Run();
        run.Tools.Add(new SidecarToolDef
        {
            Name = name, Description = tool.Descriptor.Description,
            InputSchema = JsonSerializer.Deserialize<JsonElement>(tool.Descriptor.InputSchemaJson),
        });
        var runtime = Runtime((_, _) => Stream(Call(name, "delegate", """{"instruction":"整理内容"}"""), Done("tool_calls")));
        var turn = Collect(runtime, run);
        try
        {
            var adapterToken = await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.False(adapterToken.IsCancellationRequested);
            Assert.True((await runtime.CancelRunAsync(run.RunId, default)).Cancelled);
            var events = await turn.WaitAsync(TimeSpan.FromSeconds(3));
            Assert.True(adapterToken.IsCancellationRequested);
            Assert.Equal("cancelled", events.Last().ErrorCode);
            Assert.False((await runtime.CancelRunAsync(run.RunId, default)).Cancelled);
            Assert.Single(_requests);
        }
        finally
        {
            release.TrySetResult();
        }

        // 旧的 HTTP 工具回调没有服务端轮次令牌。客户端断开不能取消已经开始的执行。
        using var disconnected = new CancellationTokenSource();
        entered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var callback = tool.InvokeAsync(JsonSerializer.SerializeToElement(new { instruction = "整理内容" }),
            new AgentToolInvocationContext { UserId = "owner" }, disconnected.Token);
        var callbackToken = await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        disconnected.Cancel();
        release.TrySetResult();
        Assert.False(callbackToken.IsCancellationRequested);
        Assert.True((await callback).Success);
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
