using System.Text;
using System.Text.Json;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Infrastructure.LlmGateway.Adapters;

namespace PrdAgent.LlmGatewayHost;

public static partial class GatewayHttpEndpoints
{
    private sealed record ProjectResponsesRoute(string Model, ClaudeProjectResponses? Claude);

    // 只转换返回给项目客户端的消息，不创建第二次上游调用。计费失败前不发送 message_start。
    private sealed class ProjectClaudeWriter(HttpContext http, ClaudeProjectResponses bridge, string requestId, bool stream)
    {
        private bool _started;
        private bool _text;

        private async Task EventAsync(string name, object data)
        {
            var payload = JsonSerializer.Serialize(data, SnakeJson);
            await http.Response.WriteAsync($"event: {name}\ndata: {payload}\n\n", http.RequestAborted);
            await http.Response.Body.FlushAsync(http.RequestAborted);
        }

        private async Task StartAsync(int inputTokens)
        {
            if (_started) return;
            _started = true;
            http.Response.ContentType = "text/event-stream";
            http.Response.Headers.CacheControl = "no-store";
            http.Response.Headers["X-Accel-Buffering"] = "no";
            await EventAsync("message_start", new
            {
                type = "message_start",
                message = new { id = $"msg-{requestId}", type = "message", role = "assistant",
                    model = bridge.Model, content = Array.Empty<object>(), usage = new { inputTokens, outputTokens = 0 } },
            });
        }

        private async Task TextAsync(string text)
        {
            if (text.Length == 0) return;
            await StartAsync(0);
            if (!_text)
            {
                _text = true;
                await EventAsync("content_block_start", new { type = "content_block_start", index = 0,
                    contentBlock = new { type = "text", text = "" } });
            }
            await EventAsync("content_block_delta", new { type = "content_block_delta", index = 0,
                delta = new { type = "text_delta", text } });
        }

        public async Task WriteAsync(GatewayNativeResponseChunk chunk)
        {
            if (chunk.Data.IsEmpty) return;
            if (!stream)
            {
                bridge.ObserveBufferedBody(chunk.Data.Span);
                return;
            }
            if (!chunk.ContentType.StartsWith("text/event-stream", StringComparison.OrdinalIgnoreCase)) return;
            bridge.Append(chunk.Data.Span);
            await TextAsync(bridge.TakeText());
        }

        public async Task FinishAsync(GatewayRawResponse outcome, byte[]? refusal)
        {
            if (http.RequestAborted.IsCancellationRequested) return;
            if (stream) bridge.Complete();
            if (!outcome.Success || !bridge.TryFinish(out var text, out var calls))
            {
                var status = outcome.Success ? 502 : outcome.StatusCode;
                var code = outcome.ErrorCode ?? "PROJECT_RESPONSES_OUTPUT_INVALID";
                var message = outcome.ErrorMessage ?? "上游没有返回完整的编辑结果。请核对当前草稿后再试。";
                var billing = refusal is null ? bridge.BillingError
                    : GatewayBillingFailure.Classify(status, Encoding.UTF8.GetString(refusal));
                if (billing is not null)
                    (status, code, message) = (402, billing.Code, billing.UserMessage);
                else if (refusal is not null)
                    (code, message) = ProjectProviderError(status, refusal);
                // 保留真实上游用量及失败状态，只有本地无法转换终态时修正交付结果。
                if (outcome.Success) http.Items[GatewayBudgetCoordinator.HttpContextFinalStatusCodeKey] = status;
                if (http.Response.HasStarted)
                    await EventAsync("error", new { type = "error", error = new { type = "api_error", code, message } });
                else
                {
                    http.Response.Headers.CacheControl = "no-store";
                    await WriteCompatErrorAsync(http, message, "api_error", code, status);
                }
                return;
            }

            var usage = new { inputTokens = outcome.TokenUsage?.InputTokens ?? 0, outputTokens = outcome.TokenUsage?.OutputTokens ?? 0 };
            var stopReason = calls.Count == 0 ? "end_turn" : "tool_use";
            if (!stream)
            {
                http.Response.Headers.CacheControl = "no-store";
                http.Response.ContentType = "application/json";
                await http.Response.WriteAsync(JsonSerializer.Serialize(new
                {
                    id = $"msg-{requestId}", type = "message", role = "assistant", model = bridge.Model,
                    content = BuildClaudeContent(text, calls), stopReason, usage,
                }, SnakeJson), http.RequestAborted);
                return;
            }

            await StartAsync(usage.inputTokens);
            await TextAsync(text);
            if (_text) await EventAsync("content_block_stop", new { type = "content_block_stop", index = 0 });
            var tools = new ClaudeToolUseStreamBuffer();
            tools.Append(calls);
            foreach (var toolEvent in tools.Complete(_text ? 1 : 0))
                await EventAsync(toolEvent.Name, toolEvent.Data);
            await EventAsync("message_delta", new { type = "message_delta", delta = new { stopReason }, usage });
            await EventAsync("message_stop", new { type = "message_stop" });
        }
    }
}
