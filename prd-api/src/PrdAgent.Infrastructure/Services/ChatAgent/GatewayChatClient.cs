using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.AI;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using ChatMessage = Microsoft.Extensions.AI.ChatMessage;

namespace PrdAgent.Infrastructure.Services.ChatAgent;

internal sealed class ChatGatewayException(string code, string message) : Exception(message)
{
    internal string Code { get; } = code;
}

/// <summary>
/// Microsoft.Extensions.AI 与 MAP 模型网关的协议转换。每次 SDK 请求只发一次网关请求。
/// 不接触供应商地址或密钥，不把思维链、工具参数或原始上游错误推给浏览器。
/// </summary>
internal sealed class GatewayChatClient(
    ILlmGateway gateway, ILLMRequestContextAccessor context, SidecarRunRequest run,
    Func<SidecarEvent, CancellationToken, ValueTask> publish) : IChatClient
{
    internal bool Finished { get; private set; }
    internal long? InputTokens { get; private set; }
    internal long? OutputTokens { get; private set; }

    public object? GetService(Type serviceType, object? serviceKey = null) =>
        serviceKey == null && serviceType.IsInstanceOfType(this) ? this : null;
    public void Dispose() { }

    public Task<ChatResponse> GetResponseAsync(
        IEnumerable<ChatMessage> messages, ChatOptions? options = null, CancellationToken cancellationToken = default) =>
        GetStreamingResponseAsync(messages, options, cancellationToken).ToChatResponseAsync(cancellationToken);

    public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages, ChatOptions? options = null,
        [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        var functions = options?.Tools?.OfType<AIFunction>().ToDictionary(t => t.Name, StringComparer.Ordinal)
            ?? new Dictionary<string, AIFunction>();
        var body = new JsonObject
        {
            ["messages"] = SerializeMessages(messages),
            ["max_tokens"] = run.MaxTokens,
            ["stream"] = true,
        };
        if (functions.Count != 0)
        {
            var definitions = new JsonArray();
            foreach (var tool in functions.Values)
                definitions.Add(new JsonObject
                {
                    ["type"] = "function",
                    ["function"] = new JsonObject
                    {
                        ["name"] = tool.Name, ["description"] = tool.Description,
                        ["parameters"] = JsonNode.Parse(tool.JsonSchema.GetRawText()),
                    },
                });
            body["tools"] = definitions;
        }

        const string caller = AppCallerRegistry.ChatAgent.Conversation;
        var requestId = Guid.NewGuid().ToString("N");
        using var scope = context.BeginScope(new LlmRequestContext(
            RequestId: requestId, GroupId: null, SessionId: run.MapSessionId, UserId: run.SubjectUserId,
            ViewRole: null, DocumentChars: null, DocumentHash: null, SystemPromptRedacted: null,
            RequestType: "chat", AppCallerCode: caller, RunId: run.RunId));
        var request = new GatewayRequest
        {
            AppCallerCode = caller,
            ModelType = ModelTypes.Chat,
            ExpectedModel = string.IsNullOrWhiteSpace(run.Model) ? null : run.Model,
            Stream = true,
            TimeoutSeconds = run.TimeoutSeconds,
            RequestBody = body,
            Context = new GatewayRequestContext
            {
                RequestId = requestId, SessionId = run.MapSessionId, UserId = run.SubjectUserId,
                RunId = run.RunId, QuestionText = run.Messages.LastOrDefault()?.Content,
            },
        };

        var calls = new SortedDictionary<int, ToolCall>();
        var hasText = false;
        await foreach (var chunk in gateway.StreamAsync(request, cancellationToken))
        {
            cancellationToken.ThrowIfCancellationRequested();
            switch (chunk.Type)
            {
                case GatewayChunkType.Start when chunk.Resolution is { } route && !string.IsNullOrWhiteSpace(route.ActualModel):
                    // 只向会话传递展示名。完整路由中还含有内部供应商、计费和授权信息。
                    await publish(new SidecarEvent
                    {
                        Type = SidecarEventType.Model, Model = route.ActualModel,
                        Platform = string.IsNullOrWhiteSpace(route.ActualPlatformName) ? route.PlatformType : route.ActualPlatformName,
                    }, cancellationToken);
                    break;
                case GatewayChunkType.Text when !string.IsNullOrEmpty(chunk.Content):
                    hasText |= !string.IsNullOrWhiteSpace(chunk.Content);
                    yield return new ChatResponseUpdate(ChatRole.Assistant, chunk.Content);
                    break;
                case GatewayChunkType.ToolCall:
                    AddDeltas(calls, chunk.ToolCallDelta);
                    break;
                case GatewayChunkType.Error:
                    throw new ChatGatewayException(chunk.ErrorCode ?? "gateway_error", "模型网关未完成本轮请求，已保留收到的内容。");
                case GatewayChunkType.Done:
                    if (chunk.TokenUsage?.InputTokens is int input) InputTokens = (InputTokens ?? 0) + input;
                    if (chunk.TokenUsage?.OutputTokens is int output) OutputTokens = (OutputTokens ?? 0) + output;
                    if (chunk.FinishReason is "length" or "max_tokens" or "content_filter" or "error")
                        throw new ChatGatewayException("incomplete_response", "模型输出提前结束，已保留收到的内容。");
                    if (calls.Count != 0)
                    {
                        // 同批参数全部通过校验后才交给 SDK，避免先执行半截写入。
                        var ids = new HashSet<string>(StringComparer.Ordinal);
                        var parts = new List<AIContent>();
                        foreach (var call in calls.Values)
                        {
                            if (!functions.ContainsKey(call.Name) || string.IsNullOrWhiteSpace(call.Id) || !ids.Add(call.Id))
                                throw InvalidCall();
                            parts.Add(new FunctionCallContent(call.Id, call.Name, call.ParseArguments()));
                        }
                        yield return new ChatResponseUpdate(ChatRole.Assistant, parts) { FinishReason = ChatFinishReason.ToolCalls };
                    }
                    else
                    {
                        if (chunk.FinishReason is "tool_calls" or "tool_use") throw InvalidCall();
                        if (!hasText) throw new ChatGatewayException("empty_response", "模型没有返回有效正文。");
                        Finished = true;
                        yield return new ChatResponseUpdate { Role = ChatRole.Assistant, FinishReason = ChatFinishReason.Stop };
                    }
                    yield break;
            }
        }
        throw new ChatGatewayException("runtime_stream_closed", "模型连接提前中断，已保留收到的内容。");
    }

    private static JsonArray SerializeMessages(IEnumerable<ChatMessage> messages)
    {
        var result = new JsonArray();
        foreach (var message in messages)
        {
            if (message.Role == ChatRole.Tool)
            {
                foreach (var response in message.Contents.OfType<FunctionResultContent>())
                    result.Add(new JsonObject
                    {
                        ["role"] = "tool", ["tool_call_id"] = response.CallId,
                        ["content"] = response.Result as string ?? JsonSerializer.Serialize(response.Result),
                    });
                continue;
            }

            var item = new JsonObject { ["role"] = message.Role.Value, ["content"] = message.Text };
            var calls = new JsonArray();
            foreach (var call in message.Contents.OfType<FunctionCallContent>())
                calls.Add(new JsonObject
                {
                    ["id"] = call.CallId, ["type"] = "function",
                    ["function"] = new JsonObject
                    {
                        ["name"] = call.Name, ["arguments"] = JsonSerializer.Serialize(call.Arguments),
                    },
                });
            if (calls.Count > 0) item["tool_calls"] = calls;
            result.Add(item);
        }
        return result;
    }

    private static ChatGatewayException InvalidCall() =>
        new("invalid_tool_call", "模型返回的工具名称或参数不完整，本次调用未执行。");

    private static void AddDeltas(SortedDictionary<int, ToolCall> calls, JsonArray? deltas)
    {
        if (deltas == null || deltas.Count == 0) throw InvalidCall();
        foreach (var delta in deltas)
        {
            if (delta is not JsonObject item) throw InvalidCall();
            var index = item["index"]?.GetValue<int>() ?? 0;
            if (index is < 0 or >= 32) throw InvalidCall();
            if (!calls.TryGetValue(index, out var call)) calls[index] = call = new ToolCall();
            if (item["id"]?.GetValue<string>() is { Length: > 0 } id)
            {
                if (call.Id.Length > 0 && call.Id != id) throw InvalidCall();
                call.Id = id;
            }
            if (item["function"] is not JsonObject function) continue;
            if (function["name"]?.GetValue<string>() is { Length: > 0 } name)
            {
                if (call.Name.Length > 0 && call.Name != name) throw InvalidCall();
                call.Name = name;
            }
            if (function["arguments"]?.GetValue<string>() is { } fragment)
            {
                call.Arguments.Append(fragment);
                if (call.Arguments.Length > 256 * 1024) throw InvalidCall();
            }
        }
    }

    private sealed class ToolCall
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public StringBuilder Arguments { get; } = new();

        public Dictionary<string, object?> ParseArguments()
        {
            try
            {
                return JsonSerializer.Deserialize<Dictionary<string, object?>>(Arguments.ToString()) ?? throw InvalidCall();
            }
            catch (JsonException) { throw InvalidCall(); }
        }
    }
}
