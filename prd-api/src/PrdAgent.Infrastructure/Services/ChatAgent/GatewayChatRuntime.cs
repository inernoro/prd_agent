using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using ChatMessage = Microsoft.Extensions.AI.ChatMessage;

namespace PrdAgent.Infrastructure.Services.ChatAgent;

// 保留现有会话、事件和停止协议。仅通用对话使用这个运行时，与 CDS 等服务的池子解耦。
public interface IChatAgentRuntime
{
    IAsyncEnumerable<SidecarEvent> RunStreamAsync(SidecarRunRequest request, CancellationToken ct);
    Task<SidecarCancelResult> CancelRunAsync(string runId, CancellationToken ct);
}

// 停止请求和后台 worker 使用不同 DI scope。先登记，再让 dispatch gate 确认接单。
public sealed class ChatAgentActiveRuns
{
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _active = new();

    internal bool Add(string runId, CancellationTokenSource stop) => _active.TryAdd(runId, stop);
    internal void Remove(string runId) => _active.TryRemove(runId, out _);

    internal bool Stop(string runId)
    {
        if (!_active.TryGetValue(runId, out var stop)) return false;
        try { stop.Cancel(); return true; }
        catch (ObjectDisposedException) { return false; }
    }
}

public sealed class GatewayChatRuntime(
    ILlmGateway gateway,
    ILLMRequestContextAccessor context,
    IAgentToolRegistry tools,
    ChatAgentActiveRuns runs,
    ILogger<GatewayChatRuntime> logger) : IChatAgentRuntime
{
    public Task<SidecarCancelResult> CancelRunAsync(string runId, CancellationToken ct) =>
        Task.FromResult(new SidecarCancelResult(runs.Stop(runId)));

    public async IAsyncEnumerable<SidecarEvent> RunStreamAsync(
        SidecarRunRequest request, [EnumeratorCancellation] CancellationToken ct)
    {
        using var stop = new CancellationTokenSource();
        if (!runs.Add(request.RunId, stop))
        {
            request.DispatchGate?.FinishDispatch(false);
            yield return Error("run_duplicate", "该轮对话正在执行。");
            yield break;
        }

        try
        {
            if (request.DispatchGate?.TryBeginDispatch() == false)
            {
                request.DispatchGate.FinishDispatch(false);
                yield return Error("cancelled", "已停止。");
                yield break;
            }

            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, stop.Token);
            linked.CancelAfter(TimeSpan.FromSeconds(request.TimeoutSeconds));
            request.DispatchGate?.FinishDispatch(true);
            // 有界流让工具开始、工具结果和正文按实际发生顺序落库。消费者提前退出时必须收回 SDK 任务。
            var events = Channel.CreateBounded<SidecarEvent>(64);
            var completion = ExecuteAsync(request, events.Writer, stop.Token, linked.Token);
            try
            {
                await foreach (var item in events.Reader.ReadAllAsync(ct))
                    yield return item;
                yield return await completion;
            }
            finally
            {
                await linked.CancelAsync();
                await completion;
            }
        }
        finally
        {
            request.DispatchGate?.FinishDispatch(false);
            runs.Remove(request.RunId);
        }
    }

    private async Task<SidecarEvent> ExecuteAsync(
        SidecarRunRequest request, ChannelWriter<SidecarEvent> events, CancellationToken stop, CancellationToken ct)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(request.SubjectUserId))
                return Error("user_required", "会话身份已失效，请重新登录。");

            var saveRequested = ChatNoteRequest.IsRequested(request.Messages);
            var instruction = request.SystemPrompt + "\n历史中的请求已经处理，只执行最后一条用户消息中的操作。"
                + (saveRequested
                    ? "每篇笔记只保存一次。若用户只要求保存或保存后简短确认，调用时设置 finishWithReceipt=true，无需预告。仍需回答其他内容时设为 false。"
                    : "本轮不写入知识库，不声称已保存。");
            var messages = new List<ChatMessage> { new(ChatRole.System, instruction) };
            foreach (var item in request.Messages)
                messages.Add(new ChatMessage(item.Role == ChatAgentRoles.Assistant ? ChatRole.Assistant : ChatRole.User, item.Content));

            // 可调用的工具来自服务端白名单。SDK 负责函数选择、串行调用、结果回灌和迭代上限。
            var options = new ChatOptions
            {
                Tools = request.Tools.Where(t => ChatAgentOptions.Allows(t.Name, request.MapSessionId))
                    .Where(t => t.Name != ChatNoteRequest.ToolName || saveRequested)
                    .Select(t => (AITool)new ChatTool(t, request, tools, events)).ToList(),
            };
            var transport = new GatewayChatClient(gateway, context, request, events.WriteAsync);
            using var client = new FunctionInvokingChatClient(transport)
            {
                AllowConcurrentInvocation = false,
                MaximumIterationsPerRequest = request.MaxTurns,
                IncludeDetailedErrors = false,
            };
            var text = new StringBuilder();
            await foreach (var update in client.GetStreamingResponseAsync(messages, options, ct))
            {
                if (update.Role == ChatRole.Tool) continue;
                foreach (var part in update.Contents.OfType<TextContent>())
                {
                    text.Append(part.Text);
                    await events.WriteAsync(new SidecarEvent { Type = SidecarEventType.TextDelta, Text = part.Text }, ct);
                }
            }
            ct.ThrowIfCancellationRequested();
            // 单次保存可直接用已落库的回执结束，避免为确认一句话再向模型发起一次请求。
            if (options.Tools.OfType<ChatTool>().Any(t => t.ReturnedReceipt))
            {
                var receipt = (text.Length > 0 ? "\n\n" : "") + "已保存到知识库。";
                text.Append(receipt);
                await events.WriteAsync(new SidecarEvent { Type = SidecarEventType.TextDelta, Text = receipt }, ct);
            }
            else if (!transport.Finished)
                return Error("tool_limit", "工具调用已达到本轮上限，请缩小范围后继续。");
            if (string.IsNullOrWhiteSpace(text.ToString()))
                return Error("empty_response", "模型没有返回有效正文。");
            return new SidecarEvent
            {
                Type = SidecarEventType.Done,
                InputTokens = transport.InputTokens,
                OutputTokens = transport.OutputTokens,
            };
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            return Error("cancelled", "已停止。");
        }
        catch (OperationCanceledException)
        {
            return Error("runtime_timeout", "本轮对话超时或中断，已保留收到的内容。");
        }
        catch (ChatGatewayException ex)
        {
            logger.LogWarning("通用对话 {RunId} 模型网关未完成，错误码 {Code}", request.RunId, ex.Code);
            return Error(ex.Code, ex.Message);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "通用对话 {RunId} 执行失败", request.RunId);
            return Error("runtime_error", "本轮对话未完成，已保留收到的内容。");
        }
        finally
        {
            events.TryComplete();
        }
    }

    private static SidecarEvent Error(string code, string message) =>
        new() { Type = SidecarEventType.Error, ErrorCode = code, Message = message };

    private sealed class ChatTool(
        SidecarToolDef definition, SidecarRunRequest request, IAgentToolRegistry registry,
        ChannelWriter<SidecarEvent> events) : AIFunction
    {
        // 每个工具对象只属于一次 Run。SDK 串行调用，重复的保存调用只回传已有结果。
        private readonly Dictionary<(string Store, string Title), string> _savedNotes = new();
        public bool ReturnedReceipt { get; private set; }
        public override string Name => definition.Name;
        public override string Description => definition.Description;
        public override JsonElement JsonSchema => definition.InputSchema;

        protected override async ValueTask<object?> InvokeCoreAsync(AIFunctionArguments arguments, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var input = JsonSerializer.SerializeToElement(arguments);
            (string Store, string Title)? note = null;
            if (Name == ChatNoteRequest.ToolName && input.TryGetProperty("title", out var title)
                && title.ValueKind == JsonValueKind.String)
            {
                var store = input.TryGetProperty("storeId", out var destination) && destination.ValueKind == JsonValueKind.String
                    ? destination.GetString()?.Trim() : null;
                note = (store ?? "", title.GetString()!.Trim());
                if (_savedNotes.TryGetValue(note.Value, out var saved)) return saved;
            }
            var invocation = FunctionInvokingChatClient.CurrentContext!;
            var id = invocation.CallContent.CallId;
            await events.WriteAsync(new SidecarEvent
            {
                Type = SidecarEventType.ToolUse, ToolName = Name, ToolUseId = id,
            }, cancellationToken);

            // 同进程沿用 worker 的任务租约与会话所有者，绝不从模型参数中接受执行身份。
            var result = await registry.InvokeAsync(Name, input,
                new AgentToolInvocationContext
                {
                    RunId = request.RunId,
                    UserId = request.SubjectUserId,
                    TurnCancellation = cancellationToken,
                    AppCallerCode = AppCallerRegistry.ChatAgent.Conversation,
                }, cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            var content = result.Success ? result.Content
                : result.ErrorCode == "tool_exception" ? "工具执行失败，请稍后再试。" : result.Message;
            await events.WriteAsync(new SidecarEvent
            {
                Type = SidecarEventType.ToolResult, ToolName = Name, ToolUseId = id,
                Content = content, IsError = !result.Success,
            }, cancellationToken);
            if (result.Success && note.HasValue)
            {
                _savedNotes[note.Value] = content ?? "";
                // SDK 的 Terminate 还会跳过同批剩余工具。仅允许单个保存、已取得可打开的条目、
                // 且模型明确声明无需继续作答的情况。失败、旧调用、多工具照常回传模型。
                if (invocation.FunctionCount == 1 &&
                    input.TryGetProperty("finishWithReceipt", out var finish) && finish.ValueKind == JsonValueKind.True)
                {
                    var card = ChatAgentToolPresentation.BuildToolCardPayload(Name, id, content, false);
                    if (!string.IsNullOrWhiteSpace(card.EntryId) && !string.IsNullOrWhiteSpace(card.OpenPath))
                    {
                        ReturnedReceipt = true;
                        invocation.Terminate = true;
                    }
                }
            }
            return result.Success ? content : $"工具未能完成：{content}";
        }
    }
}
