using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using PrdAgent.Core.LlmGateway;

namespace PrdAgent.Infrastructure.LlmGateway.Adapters;

/// <summary>仅投影项目客户端所用的 Messages 子集。路由、鉴权、审计和实际发送留在网关。</summary>
public sealed class ClaudeProjectResponses : NativeResponsesEventReader
{
    public JsonObject Request { get; }
    public string Model { get; }
    public GatewayBillingFailure? BillingError { get; private set; }
    private readonly HashSet<string> _allowedTools;
    private readonly StringBuilder _pending = new();
    private JsonArray? _output;
    private int _delivered;

    private ClaudeProjectResponses(JsonObject request, string model, bool stream, HashSet<string> allowedTools) : base(stream)
    {
        Request = request;
        Model = model;
        _allowedTools = allowedTools;
    }

    private static string? Text(JsonNode? value) =>
        value is JsonValue token && token.TryGetValue<string>(out var text) ? text : null;

    private static string? PlainText(JsonNode? value)
    {
        if (value is not JsonArray blocks) return Text(value);
        var lines = new List<string>();
        foreach (var block in blocks)
        {
            if (block is not JsonObject part || Text(part["type"]) != "text" || Text(part["text"]) is not { } line)
                return null;
            lines.Add(line);
        }
        return string.Join("\n", lines);
    }

    public static ClaudeProjectResponses? Create(JsonObject body, string model)
    {
        if (body["messages"] is not JsonArray { Count: > 0 } messages ||
            body["stream"] is not null && (body["stream"] is not JsonValue flag || !flag.TryGetValue<bool>(out _)) ||
            body["store"] is not null && (body["store"] is not JsonValue store || !store.TryGetValue<bool>(out var save) || save) ||
            body["previous_response_id"] is not null || body["conversation"] is not null) return null;

        var stream = body["stream"]?.GetValue<bool>() == true;
        var input = new JsonArray();
        var request = new JsonObject { ["input"] = input, ["store"] = false, ["stream"] = stream };
        if (body["max_tokens"] is { } limit)
        {
            if (limit is not JsonValue number || !number.TryGetValue<int>(out var max) || max <= 0) return null;
            request["max_output_tokens"] = max;
        }
        if (body["system"] is { } system)
        {
            if (PlainText(system) is not { } instructions) return null;
            request["instructions"] = instructions;
        }

        // 保持历史块的先后顺序，使用 call_id 对应结果，不依赖供应商保存的 response 或 item id。
        var outstanding = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in messages)
        {
            if (item is not JsonObject message || Text(message["role"]) is not ("user" or "assistant")) return null;
            var role = Text(message["role"]);
            if (Text(message["content"]) is { } text)
            {
                input.Add(new JsonObject { ["role"] = role, ["content"] = text });
                continue;
            }
            if (message["content"] is not JsonArray { Count: > 0 } blocks) return null;
            foreach (var node in blocks)
            {
                if (node is not JsonObject block) return null;
                switch (Text(block["type"]))
                {
                    case "text" when Text(block["text"]) is { } line:
                        input.Add(new JsonObject { ["role"] = role, ["content"] = line });
                        break;
                    case "tool_use" when role == "assistant" && Text(block["name"]) is { Length: > 0 } name
                        && Text(block["id"]) is { Length: > 0 } id && outstanding.Add(id) && block["input"] is JsonObject args:
                        input.Add(new JsonObject { ["type"] = "function_call", ["call_id"] = id,
                            ["name"] = name, ["arguments"] = args.ToJsonString() });
                        break;
                    case "tool_result" when role == "user" && Text(block["tool_use_id"]) is { } callId
                        && outstanding.Remove(callId):
                        var result = block["content"] is null ? "" : PlainText(block["content"]);
                        if (result is null) return null;
                        if (block["is_error"] is JsonValue error && error.TryGetValue<bool>(out var failed) && failed)
                            result = JsonSerializer.Serialize(new { is_error = true, content = result });
                        input.Add(new JsonObject { ["type"] = "function_call_output", ["call_id"] = callId, ["output"] = result });
                        break;
                    default: return null;
                }
            }
        }
        if (outstanding.Count > 0) return null;
        var names = new HashSet<string>(StringComparer.Ordinal);
        if (body["tools"] is { } declarations)
        {
            if (declarations is not JsonArray tools) return null;
            var functions = new JsonArray();
            foreach (var node in tools)
            {
                if (node is not JsonObject tool || Text(tool["name"]) is not { Length: > 0 } name
                    || !names.Add(name) || tool["input_schema"] is not JsonObject schema) return null;
                // 不让 Responses 默认的严格模式把 Claude 可选工具参数变成必填项。
                var function = new JsonObject { ["type"] = "function", ["name"] = name,
                    ["parameters"] = schema.DeepClone(), ["strict"] = false };
                if (Text(tool["description"]) is { } description) function["description"] = description;
                functions.Add(function);
            }
            if (functions.Count > 0) request["tools"] = functions;
        }
        if (body["tool_choice"] is { } choice)
        {
            if (choice is not JsonObject option) return null;
            request["tool_choice"] = Text(option["type"]) switch
            {
                "auto" => "auto",
                "none" => "none",
                "any" when names.Count > 0 => "required",
                "tool" when Text(option["name"]) is { } forced && names.Contains(forced) =>
                    new JsonObject { ["type"] = "function", ["name"] = forced },
                _ => null,
            };
            if (request["tool_choice"] is null) return null;
            if (option["disable_parallel_tool_use"] is JsonValue parallel && parallel.TryGetValue<bool>(out var disabled))
                request["parallel_tool_calls"] = !disabled;
        }
        if (Text(request["tool_choice"]) == "none") names.Clear();
        else if (request["tool_choice"] is JsonObject selected)
            names.RemoveWhere(name => name != Text(selected["name"]));
        return new ClaudeProjectResponses(request, model, stream, names);
    }

    protected override void OnResponse(JsonObject root, bool isEvent)
    {
        var type = Text(root["type"]);
        if (isEvent && type == "response.output_text.delta")
            _pending.Append(Text(root["delta"]));
        var response = isEvent ? root["response"] as JsonObject : root;
        if (isEvent && type is "response.failed" or "response.incomplete" or "error")
            BillingError = GatewayBillingFailure.Classify(null, (response?["error"] ?? root["error"] ?? root).ToJsonString());
        if ((!isEvent || type == "response.completed") && Text(response?["status"]) == "completed")
            _output = response?["output"] as JsonArray;
    }

    public string TakeText()
    {
        var text = _pending.ToString();
        _pending.Clear();
        _delivered += text.Length;
        return text;
    }

    // 仅终态的完整函数可执行，不能把参数分片、推理或中断前的工具指令当成一次编辑。
    public bool TryFinish(out string remaining, out JsonArray calls)
    {
        remaining = string.Empty;
        calls = new JsonArray();
        if (_output is null) return false;
        var text = new StringBuilder();
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var node in _output)
        {
            if (node is not JsonObject item) return false;
            switch (Text(item["type"]))
            {
                case "reasoning": break;
                case "message" when item["content"] is JsonArray parts:
                    foreach (var part in parts)
                    {
                        if (part is not JsonObject block) return false;
                        if (Text(block["type"]) == "output_text") text.Append(Text(block["text"]));
                        else if (Text(block["type"]) == "refusal") text.Append(Text(block["refusal"]));
                        else return false;
                    }
                    break;
                case "function_call" when Text(item["call_id"]) is { Length: > 0 } id && ids.Add(id)
                    && Text(item["name"]) is { } name && _allowedTools.Contains(name)
                    && Text(item["arguments"]) is { } json:
                    try { if (JsonNode.Parse(json) is not JsonObject) return false; }
                    catch (JsonException) { return false; }
                    calls.Add(new JsonObject { ["id"] = id,
                        ["function"] = new JsonObject { ["name"] = name, ["arguments"] = json } });
                    break;
                default: return false;
            }
        }
        if (_delivered > text.Length || (text.Length == 0 && calls.Count == 0)) return false;
        remaining = text.ToString(_delivered, text.Length - _delivered);
        return true;
    }
}
