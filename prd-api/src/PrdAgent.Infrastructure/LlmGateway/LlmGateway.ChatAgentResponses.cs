using System.Text.Json;
using System.Text.Json.Nodes;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.LlmGateway;

public partial class LlmGateway
{
    // Astra 的 Chat Completions 既拒绝工具与默认推理并用，也不接受 none。
    // 仅为通用对话自己生成的函数请求选协议，按每个候选的物理型号判定，绝不先试发一次。
    private static bool NeedsChatAgentResponses(
        GatewayRequest request, ModelResolutionResult resolution, JsonObject body)
        => request.AppCallerCode == AppCallerRegistry.ChatAgent.Conversation
            && request.ModelType == ModelTypes.Chat && UsesOpenAiProtocol(resolution)
            && IsAstra(resolution.ActualModel) && RequestHasTools(body);

    private static bool TryPrepareChatAgentResponses(
        ModelResolutionResult resolution, JsonObject body, out GatewayResponse? error)
    {
        if (!SupportsNativeResponsesRoute(resolution.IsExchange, resolution.Protocol,
                resolution.PlatformType, resolution.OfferingEndpointPath))
        {
            error = GatewayResponse.Fail("ASTRA_TOOLS_REQUIRE_RESPONSES",
                "Astra 使用工具需要已配置的原生 Responses 线路。", 400);
            return false;
        }

        error = GatewayResponse.Fail("CHAT_AGENT_INPUT_INVALID", "对话消息或工具定义不完整。", 400);
        if (body["messages"] is not JsonArray messages || messages.Count == 0 || body["tools"] is not JsonArray tools)
            return false;

        static string? Str(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
        var input = new JsonArray();
        foreach (var node in messages)
        {
            if (node is not JsonObject message || Str(message["role"]) is not { } role) return false;
            var text = Str(message["content"]);
            if (role == "tool")
            {
                if (text is null || Str(message["tool_call_id"]) is not { Length: > 0 } callId) return false;
                input.Add(new JsonObject { ["type"] = "function_call_output", ["call_id"] = callId, ["output"] = text });
                continue;
            }
            if (role is not ("system" or "developer" or "user" or "assistant")) return false;
            if (!string.IsNullOrEmpty(text)) input.Add(new JsonObject { ["role"] = role, ["content"] = text });
            if (message["tool_calls"] is null)
            {
                if (text is null) return false;
                continue;
            }
            if (role != "assistant" || message["tool_calls"] is not JsonArray calls) return false;
            foreach (var item in calls)
            {
                if (item is not JsonObject call || Str(call["type"]) != "function"
                    || Str(call["id"]) is not { Length: > 0 } id || call["function"] is not JsonObject fn
                    || Str(fn["name"]) is not { Length: > 0 } name || Str(fn["arguments"]) is not { } args)
                    return false;
                input.Add(new JsonObject
                {
                    ["type"] = "function_call", ["call_id"] = id, ["name"] = name, ["arguments"] = args,
                });
            }
        }

        var functions = new JsonArray();
        foreach (var item in tools)
        {
            if (item is not JsonObject tool || Str(tool["type"]) != "function" || tool["function"] is not JsonObject fn
                || string.IsNullOrWhiteSpace(Str(fn["name"])) || fn["parameters"] is not JsonObject) return false;
            var definition = fn.DeepClone().AsObject();
            definition["type"] = "function";
            // Responses 默认会把可选参数收紧成必填；保持原工具声明的必填集合与显式 strict。
            definition["strict"] ??= false;
            functions.Add(definition);
        }

        if (input.Count == 0 || body.ContainsKey("input") || body.ContainsKey("store")) return false;
        body.Remove("messages");
        body["input"] = input;
        body["tools"] = functions;
        body["parallel_tool_calls"] = false;
        body["store"] = false;
        // 这里已由平台裁剪过最大输出，保留限额用于预占和发送。
        if (body.Remove(MaxCompletionTokensField, out var budget)) body["max_output_tokens"] = budget;
        if (body.Remove("reasoning_effort", out var effort))
        {
            if (Str(effort) is not ("low" or "medium" or "high" or "xhigh") || body.ContainsKey("reasoning"))
            {
                error = GatewayResponse.Fail("ASTRA_REASONING_UNSUPPORTED", "Astra 不支持指定的推理强度。", 400);
                return false;
            }
            body["reasoning"] = new JsonObject { ["effort"] = effort };
        }
        if (ValidateNativeResponsesBody(body) != null) return false;
        error = null;
        return true;
    }

    // 文本逐段交付。参数增量、item.done 和最终 output 是同一批调用的不同视图。
    // 只从完整 response.completed 取一次整批调用，避免断流、重复帧触发写入。
    private static GatewayStreamChunk? ReadChatAgentResponseEvent(string data, out JsonArray? calls)
    {
        calls = null;
        var frame = JsonNode.Parse(data) as JsonObject ?? throw new JsonException();
        switch (frame["type"]?.GetValue<string>())
        {
            case "response.output_text.delta":
            case "response.refusal.delta":
                return GatewayStreamChunk.Text(frame["delta"]!.GetValue<string>());
            case "response.completed":
                break;
            case "response.incomplete":
            case "response.failed":
            case "response.cancelled":
            case "error":
            case null:
                return GatewayStreamChunk.Fail("Responses 请求未完整结束。");
            default:
                return null;
        }

        if (frame["response"] is not JsonObject response || response["status"]?.GetValue<string>() != "completed"
            || response["error"] != null || response["output"] is not JsonArray output)
            return GatewayStreamChunk.Fail("Responses 缺少完整的结束事件。");

        var batch = new JsonArray();
        foreach (var item in output)
        {
            if (item?["type"]?.GetValue<string>() != "function_call") continue;
            if (item["status"]?.GetValue<string>() is not (null or "completed"))
                return GatewayStreamChunk.Fail("函数调用未完整结束。");
            batch.Add(new JsonObject
            {
                ["index"] = batch.Count, ["type"] = "function", ["id"] = item["call_id"]!.GetValue<string>(),
                ["function"] = new JsonObject
                {
                    ["name"] = item["name"]!.GetValue<string>(), ["arguments"] = item["arguments"]!.GetValue<string>(),
                },
            });
        }
        var usage = ToGatewayTokenUsage(RawGatewayUsageParser.Parse(response.ToJsonString()));
        calls = batch;
        return GatewayStreamChunk.Done(batch.Count > 0 ? "tool_calls" : "stop", usage);
    }
}
