using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

public partial class GatewayKeyGateContractTests
{
    private const string ProjectOpenAI = "gpt-6.3-astra";
    private const string OpenAIOrigin = "https://api.openai.com/v1";

    private static JsonObject ClaudeProjectInput() => JsonNode.Parse("""
        {"model":"native-model","stream":true,"max_tokens":32000,"temperature":1,"top_k":32,
         "system":[{"type":"text","text":"只编辑草稿","cache_control":{"type":"ephemeral"}}],
         "messages":[{"role":"user","content":[{"type":"text","text":"更新标题"}]}],
         "tools":[{"name":"Edit","description":"Edit a file","input_schema":{"type":"object",
            "properties":{"title":{"type":"string"},"subtitle":{"type":"string"}},"required":["title"]}}],
         "tool_choice":{"type":"tool","name":"Edit","disable_parallel_tool_use":true}}
        """)!.AsObject();

    private static HttpRequestMessage ProjectMessage(JsonObject body, string path = "/v1/messages")
    {
        var request = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", GatewayKey);
        request.Headers.Add("X-Gateway-App-Caller", AppCallerRegistry.InfraAgent.NativeProject.Chat);
        return request;
    }

    [Fact]
    public async Task ProjectClaude_StreamsTextBeforeCompletionAndRoundTripsToolThroughStatelessResponses()
    {
        const string prefix = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"准备\"}\r\n\r\n";
        const string suffix = """
            data: {"type":"response.function_call_arguments.delta","delta":"{"}

            data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"reasoning","encrypted_content":"private-sentinel"},{"type":"message","content":[{"type":"output_text","text":"准备好了"}]},{"type":"function_call","id":"fc_a","call_id":"call_a","name":"Edit","arguments":"{\"title\":\"新标题\"}"}],"usage":{"input_tokens":22,"output_tokens":8}}}

            """;
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var wire = new List<JsonObject>();
        var handler = new NativeResponsesHandler(async (request, ct) =>
        {
            request.RequestUri!.AbsoluteUri.ShouldBe(OpenAIOrigin + "/responses");
            var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct))!.AsObject();
            wire.Add(body);
            if (wire.Count == 1)
            {
                var content = new StreamContent(new NativeGatedStream(prefix, suffix, release.Task));
                content.Headers.ContentType = new("text/event-stream");
                return new HttpResponseMessage(HttpStatusCode.OK) { Content = content };
            }
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""
                    {"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"修改完成"}]}],"usage":{"input_tokens":32,"output_tokens":4}}
                    """, Encoding.UTF8, "application/json"),
            };
        });
        var starts = new List<LlmLogStart>();
        var dones = new List<LlmLogDone>();
        var gateway = NativeResponsesGateway(NativeResponsesResolver(model: ProjectOpenAI, apiUrl: OpenAIOrigin),
            handler, NativeResponsesLogWriter(starts, dones).Object);
        var grant = ProjectGrant();
        grant.BudgetMaxOutputTokens = 4096;
        grant.ReasoningMode = "effort";
        grant.ReasoningEffort = "low";
        var counter = new CapturingRuntimeGrantCallCounter();
        await using var app = BuildHostWithGateway(gateway, projectOpenAIModel: ProjectOpenAI,
            keyAuthorizer: new CapturingScopedKeyAuthorizer(_ => true, runtimeGrant: grant), runtimeGrantCallCounter: counter);
        await app.StartAsync();
        try
        {
            var client = GatewayAuthorizedTaskFixture.Client(app);
            var first = ClaudeProjectInput();
            using var response = await client.SendAsync(ProjectMessage(first), HttpCompletionOption.ResponseHeadersRead)
                .WaitAsync(TimeSpan.FromSeconds(10));
            response.StatusCode.ShouldBe(HttpStatusCode.OK);
            using var reader = new StreamReader(await response.Content.ReadAsStreamAsync());
            (await reader.ReadLineAsync()).ShouldBe("event: message_start");
            release.SetResult();
            var events = await reader.ReadToEndAsync();
            events.ShouldNotContain("private-sentinel");
            var parts = events.Split('\n').Where(line => line.StartsWith("data: "))
                .Select(line => JsonNode.Parse(line[6..])!.AsObject()).ToList();
            parts.Last()["type"]!.GetValue<string>().ShouldBe("message_stop");
            var deltas = parts.Where(x => x["type"]!.GetValue<string>() == "content_block_delta").ToArray();
            string.Concat(deltas.Select(x => x["delta"]!["text"]?.GetValue<string>())).ShouldBe("准备好了");
            var tool = parts.Single(x => x["content_block"]?["type"]?.GetValue<string>() == "tool_use")["content_block"]!;
            tool["id"]!.GetValue<string>().ShouldBe("call_a");
            tool["input"] = JsonNode.Parse(deltas.Last()["delta"]!["partial_json"]!.GetValue<string>());
            tool["input"]!["title"]!.GetValue<string>().ShouldBe("新标题");
            parts[^2]["delta"]!["stop_reason"]!.GetValue<string>().ShouldBe("tool_use");
            first["stream"] = false;
            first["messages"]!.AsArray().Add(new JsonObject { ["role"] = "assistant",
                ["content"] = new JsonArray(tool.DeepClone()) });
            first["messages"]!.AsArray().Add(JsonNode.Parse("""
                {"role":"user","content":[{"type":"tool_result","tool_use_id":"call_a","content":[{"type":"text","text":"saved"}]}]}
                """));
            using var second = await client.SendAsync(ProjectMessage(first));
            second.StatusCode.ShouldBe(HttpStatusCode.OK);
            var final = JsonNode.Parse(await second.Content.ReadAsStringAsync())!;
            final["stop_reason"]!.GetValue<string>().ShouldBe("end_turn");
            final["content"]![0]!["text"]!.GetValue<string>().ShouldBe("修改完成");
            final["usage"]!["output_tokens"]!.GetValue<int>().ShouldBe(4);
            wire.Count.ShouldBe(2);
            foreach (var sent in wire)
            {
                sent["model"]!.GetValue<string>().ShouldBe(ProjectOpenAI);
                sent["instructions"]!.GetValue<string>().ShouldBe("只编辑草稿");
                sent["store"]!.GetValue<bool>().ShouldBeFalse();
                sent["max_output_tokens"]!.GetValue<int>().ShouldBe(4096);
                sent["reasoning"]!["effort"]!.GetValue<string>().ShouldBe("low");
                sent["tools"]![0]!["name"]!.GetValue<string>().ShouldBe("Edit");
                sent["tools"]![0]!["strict"]!.GetValue<bool>().ShouldBeFalse();
                sent["tools"]![0]!["function"].ShouldBeNull();
                sent["tool_choice"]!["name"]!.GetValue<string>().ShouldBe("Edit");
                sent["parallel_tool_calls"]!.GetValue<bool>().ShouldBeFalse();
                foreach (var key in new[] { "messages", "max_tokens", "max_completion_tokens", "reasoning_effort",
                             "temperature", "top_k", "cache_control", "provider", "previous_response_id", "pinned_model_id" })
                    sent.ToJsonString().ShouldNotContain("\"" + key + "\"");
            }
            var history = wire[1]["input"]!.AsArray();
            history[1]!["type"]!.GetValue<string>().ShouldBe("function_call");
            history[1]!["call_id"]!.GetValue<string>().ShouldBe("call_a");
            history[2]!["type"]!.GetValue<string>().ShouldBe("function_call_output");
            history[2]!["call_id"]!.GetValue<string>().ShouldBe("call_a");
            history[2]!["output"]!.GetValue<string>().ShouldBe("saved");
            counter.CallCount.ShouldBe(2);
            starts.Count.ShouldBe(2);
            starts.All(x => x.AppCallerCode == grant.AppCallerCode && x.ServiceKeyId == "capturing-key").ShouldBeTrue();
            dones.Count.ShouldBe(2);
            dones.All(x => x.Status == "succeeded" && x.EstimatedCost > 0).ShouldBeTrue();
            dones.Sum(x => x.OutputTokens).ShouldBe(12);
        }
        finally { release.TrySetResult(); await app.StopAsync(); }
    }

    [Theory]
    [InlineData("shared-instance")]
    [InlineData("other-caller")]
    [InlineData("no-grant")]
    public async Task ProjectClaude_OnlyDedicatedVerifiedProjectSwitchesProtocol(string mode)
    {
        var grant = mode == "no-grant" ? null : ProjectGrant();
        if (mode == "other-caller") grant!.AppCallerCode = AppCallerRegistry.OpenApi.Proxy.Chat;
        var gateway = new EchoingGateway();
        await using var app = BuildHostWithGateway(gateway, projectOpenAIModel: mode == "shared-instance" ? null : ProjectOpenAI,
            keyAuthorizer: new CapturingScopedKeyAuthorizer(_ => true, runtimeGrant: grant),
            runtimeGrantCallCounter: new CapturingRuntimeGrantCallCounter());
        await app.StartAsync();
        try
        {
            using var request = ProjectMessage(ClaudeProjectInput());
            if (mode == "other-caller")
            {
                request.Headers.Remove("X-Gateway-App-Caller");
                request.Headers.Add("X-Gateway-App-Caller", grant!.AppCallerCode);
            }
            using var response = await GatewayAuthorizedTaskFixture.Client(app).SendAsync(request);
            response.StatusCode.ShouldBe(HttpStatusCode.OK);
            gateway.LastRequest!.RequestBody!.ContainsKey("messages").ShouldBeTrue();
        }
        finally { await app.StopAsync(); }
    }

    [Theory]
    [InlineData("wrong-host", 409, "PROJECT_OPENAI_TARGET_MISMATCH", 0)]
    [InlineData("wrong-model", 409, "PROJECT_OPENAI_TARGET_MISMATCH", 0)]
    [InlineData("chat", 400, "PROJECT_RESPONSES_REQUIRED", 0)]
    [InlineData("bad-history", 400, "PROJECT_MESSAGES_INVALID", 0)]
    [InlineData("state", 400, "PROJECT_MESSAGES_INVALID", 0)]
    [InlineData("quota", 402, "LLM_QUOTA_EXCEEDED", 1)]
    [InlineData("rate", 429, "project_upstream_rate_limited", 1)]
    [InlineData("unknown-tool", 502, "PROJECT_RESPONSES_OUTPUT_INVALID", 1)]
    [InlineData("invalid-tool", 502, "PROJECT_RESPONSES_OUTPUT_INVALID", 1)]
    [InlineData("interrupted", 200, "event: error", 1)]
    public async Task ProjectClaude_FailsClosedWithoutChatRetriesOrPartialEdits(string mode, int status, string error, int count)
    {
        var handler = new NativeResponsesHandler((_, _) =>
        {
            var payload = mode switch
            {
                "quota" => """{"error":{"code":"insufficient_quota","message":"private-sentinel"}}""",
                "rate" => """{"error":{"code":"rate_limit_exceeded","message":"private-sentinel"}}""",
                "unknown-tool" => "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"function_call\",\"call_id\":\"call_a\",\"name\":\"Unknown\",\"arguments\":\"{}\"}]}}\n\n",
                "interrupted" => "data: {\"type\":\"response.output_text.delta\",\"delta\":\"editing\"}\n\n"
                    + "data: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"function_call\",\"name\":\"Edit\",\"call_id\":\"call_a\",\"arguments\":\"{}\"}}\n\n",
                _ => "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"function_call\",\"call_id\":\"call_a\",\"name\":\"Edit\",\"arguments\":\"{\"}]}}\n\n",
            };
            var limited = mode is "quota" or "rate";
            return Task.FromResult(new HttpResponseMessage(limited ? HttpStatusCode.TooManyRequests : HttpStatusCode.OK)
            {
                Content = new StringContent(payload, Encoding.UTF8, limited ? "application/json" : "text/event-stream"),
            });
        });
        var gateway = NativeResponsesGateway(NativeResponsesResolver(model: mode == "wrong-model" ? "other" : ProjectOpenAI,
            apiUrl: mode == "wrong-host" ? "https://another-provider.test" : OpenAIOrigin), handler);
        var counter = new CapturingRuntimeGrantCallCounter();
        await using var app = BuildHostWithGateway(gateway, projectOpenAIModel: ProjectOpenAI,
            keyAuthorizer: new CapturingScopedKeyAuthorizer(_ => true, runtimeGrant: ProjectGrant()), runtimeGrantCallCounter: counter);
        await app.StartAsync();
        try
        {
            var body = ClaudeProjectInput();
            if (mode == "state") body["store"] = true;
            if (mode == "bad-history") body["messages"]!.AsArray().Add(JsonNode.Parse("""
                {"role":"user","content":[{"type":"tool_result","tool_use_id":"unknown","content":"saved"}]}
                """));
            using var response = await GatewayAuthorizedTaskFixture.Client(app).SendAsync(
                ProjectMessage(body, mode == "chat" ? "/v1/chat/completions" : "/v1/messages"));
            response.StatusCode.ShouldBe((HttpStatusCode)status);
            var result = await response.Content.ReadAsStringAsync();
            result.ShouldContain(error);
            result.ShouldNotContain("private-sentinel");
            result.ShouldNotContain("tool_use");
            result.ShouldNotContain("message_stop");
            handler.Count.ShouldBe(count);
            if (mode is "chat" or "bad-history" or "state") counter.CallCount.ShouldBe(0);
        }
        finally { await app.StopAsync(); }
    }
}
