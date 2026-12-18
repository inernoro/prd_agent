using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.LlmGateway.Adapters;

namespace PrdAgent.Infrastructure.LlmGateway.Adapters;

/// <summary>每次请求独立使用，业务端保留现有的消息契约。只向官方 Responses 发送明确支持的字段。</summary>
internal sealed class OpenAIResponsesAdapter : IGatewayAdapter
{
    public string PlatformType => "openai";
    private readonly HashSet<string> _functions = new(StringComparer.Ordinal);
    private readonly StringBuilder _sent = new();
    private JsonArray? _calls;
    private string? _text;
    internal string? Remaining { get; private set; }
    internal JsonArray? CompletedCalls => _calls;

    public string BuildEndpoint(string apiBase, string modelType) => "https://api.openai.com/v1/responses";

    private static string? Text(JsonNode? node) =>
        node is JsonValue token && token.TryGetValue<string>(out var s) ? s : null;

    private static bool Content(JsonNode? raw, string role, out JsonNode? value)
    {
        value = null;
        if (Text(raw) is { } text) { value = text; return true; }
        if (raw is not JsonArray parts) return false;
        var blocks = new JsonArray();
        foreach (var block in parts)
        {
            if (block is not JsonObject part) return false;
            if (Text(part["type"]) is "text" or "input_text" && Text(part["text"]) is { } line)
                blocks.Add(new JsonObject { ["type"] = "input_text", ["text"] = line });
            else if (role == "user" && Text(part["type"]) == "image_url" && part["image_url"] is JsonObject image
                     && Text(image["url"]) is { Length: > 0 } address)
                blocks.Add(new JsonObject { ["type"] = "input_image", ["image_url"] = address,
                    ["detail"] = Text(image["detail"]) ?? "auto" });
            else return false;
        }
        if (blocks.Count == 0) return false;
        value = role == "assistant" ? JsonValue.Create(string.Concat(blocks.Select(block => Text(block?["text"])))) : blocks;
        return true;
    }

    // 先校验原始能力和预算，再切换物理协议。传给计费、日志和实际发送的是同一个 JSON。
    internal bool TryPrepare(JsonObject source, bool includeThinking, out JsonObject body, bool strict = false)
    {
        var input = new JsonArray();
        body = new JsonObject { ["model"] = source["model"]?.DeepClone(), ["store"] = false,
            ["stream"] = source["stream"]?.DeepClone() ?? false, ["input"] = input };
        if (source["messages"] is not JsonArray { Count: > 0 } messages ||
            source["n"] is { } n && n.ToJsonString() != "1" ||
            source["store"] is { } store && store.ToJsonString() != "false" ||
            new[] { "stop", "functions", "function_call", "previous_response_id", "conversation", "audio", "prediction",
                "logit_bias", "modalities", "web_search_options" }.Any(key => source[key] != null)) return false;

        if (strict && source.Any(pair => pair.Value != null && pair.Key is not (
                "model" or "messages" or "stream" or "n" or "store" or "tools" or "tool_choice" or
                "parallel_tool_calls" or "response_format" or "reasoning" or "reasoning_effort" or
                "max_completion_tokens" or "max_tokens" or "max_output_tokens" or "metadata" or
                "safety_identifier" or "service_tier" or "prompt_cache_key"))) return false;
        if (new[] { "max_completion_tokens", "max_tokens", "max_output_tokens" }.Count(key => source[key] != null) > 1)
            return false;
        foreach (var node in messages)
        {
            if (node is not JsonObject message || Text(message["role"]) is not { } role) return false;
            if (role == "tool")
            {
                if (Text(message["tool_call_id"]) is not { Length: > 0 } id || Text(message["content"]) is not { } result) return false;
                input.Add(new JsonObject { ["type"] = "function_call_output", ["call_id"] = id, ["output"] = result });
                continue;
            }
            if (role is not ("system" or "developer" or "user" or "assistant")) return false;
            if (message["content"] is not null)
            {
                if (!Content(message["content"], role, out var content)) return false;
                input.Add(new JsonObject { ["role"] = role, ["content"] = content });
            }
            else if (message["tool_calls"] is not JsonArray { Count: > 0 }) return false;
            if (message["tool_calls"] is null) continue;
            if (role != "assistant" || message["tool_calls"] is not JsonArray calls) return false;
            foreach (var item in calls)
            {
                if (item is not JsonObject call || Text(call["id"]) is not { Length: > 0 } callId ||
                    Text(call["type"]) != "function" || call["function"] is not JsonObject fn ||
                    Text(fn["name"]) is not { Length: > 0 } name || Text(fn["arguments"]) is not { } args) return false;
                input.Add(new JsonObject { ["type"] = "function_call", ["call_id"] = callId,
                    ["name"] = name, ["arguments"] = args });
            }
        }
        if (source["tools"] != null)
        {
            if (source["tools"] is not JsonArray tools) return false;
            var definitions = new JsonArray();
            foreach (var node in tools)
            {
                if (node is not JsonObject tool || Text(tool["type"]) != "function" ||
                    tool["function"] is not JsonObject fn || Text(fn["name"]) is not { Length: > 0 } name ||
                    !_functions.Add(name)) return false;
                var definition = fn.DeepClone().AsObject();
                definition["type"] = "function";
                // Chat 默认不严格，避免 Responses 自动将可选参数都转成必填。
                definition["strict"] ??= false;
                definitions.Add(definition);
            }
            body["tools"] = definitions;
        }
        if (source["tool_choice"] is JsonObject choice)
        {
            if (Text(choice["type"]) != "function" || choice["function"] is not JsonObject fn ||
                Text(fn["name"]) is not { } name || !_functions.Contains(name)) return false;
            body["tool_choice"] = new JsonObject { ["type"] = "function", ["name"] = name };
        }
        else if (source["tool_choice"] is { } mode)
        {
            if (Text(mode) is not ("auto" or "required" or "none")) return false;
            body["tool_choice"] = mode.DeepClone();
        }
        if (source["response_format"] != null)
        {
            if (source["response_format"] is not JsonObject format) return false;
            var type = Text(format["type"]);
            if (type is not ("text" or "json_object" or "json_schema")) return false;
            var target = new JsonObject();
            if (type == "json_schema")
            {
                if (format["json_schema"] is not JsonObject schema || schema["schema"] is not JsonObject) return false;
                target = schema.DeepClone().AsObject();
            }
            target["type"] = type;
            body["text"] = new JsonObject { ["format"] = target };
        }
        if (source["reasoning"] is not null and not JsonObject) return false;
        var reasoning = source["reasoning"]?.DeepClone().AsObject() ?? new JsonObject();
        if (source["reasoning_effort"] is { } effort) reasoning["effort"] = effort.DeepClone();
        if (includeThinking && Text(reasoning["effort"]) != "none") reasoning["summary"] ??= "auto";
        if (reasoning.Count != 0) body["reasoning"] = reasoning;
        if ((source["max_completion_tokens"] ?? source["max_tokens"] ?? source["max_output_tokens"]) is { } budget)
            body["max_output_tokens"] = budget.DeepClone();
        foreach (var key in new[] { "parallel_tool_calls", "metadata", "safety_identifier", "service_tier", "prompt_cache_key" })
            if (source[key] != null) body[key] = source[key]!.DeepClone();
        return true;
    }

    public HttpRequestMessage BuildHttpRequest(string endpoint, string? apiKey, JsonObject requestBody,
        bool enablePromptCache = false, bool includeThinking = false)
    {
        var message = new HttpRequestMessage(HttpMethod.Post, endpoint)
        {
            Content = new StringContent(requestBody.ToJsonString(), Encoding.UTF8, "application/json")
        };
        message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
        return message;
    }

    internal bool Accept(JsonObject result, bool stream)
    {
        if (Text(result["status"]) != "completed" || result["error"] is not null ||
            result["output"] is not JsonArray output) return false;
        var calls = new JsonArray();
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var complete = new StringBuilder();
        foreach (var node in output)
        {
            if (node is not JsonObject item) return false;
            if (Text(item["type"]) == "reasoning") continue;
            if (item["status"] != null && Text(item["status"]) != "completed") return false;
            if (Text(item["type"]) == "message" && item["content"] is JsonArray parts)
            {
                foreach (var part in parts)
                {
                    if (part is not JsonObject block || Text(block["type"]) != "output_text" ||
                        Text(block["text"]) is not { } line) return false;
                    complete.Append(line);
                }
                continue;
            }
            if (Text(item["type"]) != "function_call" || Text(item["name"]) is not { } name ||
                !_functions.Contains(name) || Text(item["call_id"]) is not { Length: > 0 } id || !ids.Add(id)
                || Text(item["arguments"]) is not { } args) return false;
            try { if (JsonNode.Parse(args) is not JsonObject) return false; } catch (JsonException) { return false; }
            var call = new JsonObject { ["id"] = id, ["type"] = "function",
                ["function"] = new JsonObject { ["name"] = name, ["arguments"] = args } };
            if (stream) call["index"] = calls.Count;
            calls.Add(call);
        }
        if (complete.Length == 0 && calls.Count == 0) return false;
        var text = complete.ToString();
        if (!text.StartsWith(_sent.ToString(), StringComparison.Ordinal)) return false;
        Remaining = text[_sent.Length..];
        _calls = calls.Count > 0 ? calls : null;
        _text = text.Length > 0 ? text : null;
        return true;
    }

    internal bool AcceptBuffered(string body)
    {
        try { return JsonNode.Parse(body) is JsonObject obj && Accept(obj, false); }
        catch (JsonException) { return false; }
    }

    public GatewayStreamChunk? ParseStreamChunk(string sseData)
    {
        try
        {
            if (JsonNode.Parse(sseData) is not JsonObject evt) return Invalid();
            switch (Text(evt["type"]))
            {
                case "response.output_text.delta":
                    if (Text(evt["delta"]) is not { } line) return Invalid();
                    _sent.Append(line);
                    return GatewayStreamChunk.Text(line);
                case "response.reasoning_summary_text.delta":
                    return Text(evt["delta"]) is { } summary ? GatewayStreamChunk.Thinking(summary) : Invalid();
                case "response.completed":
                    if (evt["response"] is not JsonObject result || !Accept(result, true)) return Invalid();
                    return GatewayStreamChunk.Done(_calls == null ? "stop" : "tool_calls", ParseTokenUsage(result.ToJsonString()));
                case "error" or "response.failed" or "response.incomplete" or "response.refusal.delta" or null:
                    return Invalid();
                default: return null;
            }
        }
        catch (JsonException) { return Invalid(); }
        static GatewayStreamChunk Invalid() => GatewayStreamChunk.Fail("OpenAI 未返回完整的可用结果。请检查任务记录。");
    }

    public GatewayTokenUsage? ParseTokenUsage(string responseBody) =>
        LlmGateway.ToGatewayTokenUsage(RawGatewayUsageParser.Parse(responseBody));
    public string? ParseMessageContent(string responseBody) => _text;
    public JsonArray? ParseToolCalls(string responseBody) => _calls;
}
