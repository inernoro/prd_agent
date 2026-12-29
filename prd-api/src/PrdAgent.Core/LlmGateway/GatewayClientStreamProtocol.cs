using System.Text.Json;
using PrdAgent.Core.Interfaces;

namespace PrdAgent.Core.LlmGateway;

/// <summary>仅供已鉴权的 /gw/v1/client-stream 在进程间传递可选首帧回执。
/// 混合部署期间，旧客户端忽略新字段，旧网关没有此字段时不能确认自愈。</summary>
public static class GatewayClientStreamProtocol
{
    private const string Receipt = "GatewayRouteReceipt";

    public static string Encode(LLMStreamChunk chunk, JsonSerializerOptions json)
    {
        if (chunk.Type != "start" || chunk.RouteReceipt is null)
            return JsonSerializer.Serialize(chunk, json);
        var frame = JsonSerializer.SerializeToNode(chunk, json)!.AsObject();
        frame[Receipt] = JsonSerializer.SerializeToNode(chunk.RouteReceipt, json);
        return frame.ToJsonString(json);
    }

    public static LLMStreamChunk? Decode(string data, JsonSerializerOptions json)
    {
        var chunk = JsonSerializer.Deserialize<LLMStreamChunk>(data, json);
        if (chunk?.Type != "start") return chunk;
        using var frame = JsonDocument.Parse(data);
        if (frame.RootElement.TryGetProperty(Receipt, out var receipt))
        {
            // 可选回执格式有误也不能截断原业务流。缺失或不同的回执会保留告警。
            try { chunk.RouteReceipt = receipt.Deserialize<StreamRouteReceipt>(json); }
            catch (JsonException) { chunk.RouteReceipt = null; }
        }
        return chunk;
    }
}
