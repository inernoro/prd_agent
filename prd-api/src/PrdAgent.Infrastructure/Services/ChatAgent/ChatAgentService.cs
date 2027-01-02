using PrdAgent.Core.Security;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Infrastructure.Services.ChatAgent;

/// <summary>
/// 通用对话智能体适配层实现。
///
/// 全文没有任何「问模型 - 调工具 - 回灌 - 再问」的循环，这是有意的硬约束：
/// 循环属于 agent 运行时里的官方 SDK，我们只负责把一轮转过去、把事件翻译回来。
/// 出现自研循环即触发设计文档里的红线熔断。
/// </summary>
public sealed class ChatAgentService : IChatAgentService
{
    private readonly PrdAgent.Core.Interfaces.ITaskExecutionCoordinator? _taskExecutions;
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);

    private readonly MongoDbContext _db;
    private readonly IChatAgentRuntime _runtime;
    private readonly IAgentToolRegistry _tools;
    private readonly IChatAgentTurnQueue _queue;
    private readonly IChatAgentOneOffRunRegistry _oneOffRuns;
    private readonly IOptionsMonitor<ChatAgentOptions> _options;
    private readonly ILogger<ChatAgentService> _logger;
    private readonly string? _releaseRelayId;

    public ChatAgentService(
        MongoDbContext db,
        IChatAgentRuntime runtime,
        IAgentToolRegistry tools,
        IChatAgentTurnQueue queue,
        IChatAgentOneOffRunRegistry oneOffRuns,
        IOptionsMonitor<ChatAgentOptions> options,
        ILogger<ChatAgentService> logger,
        PrdAgent.Core.Interfaces.ITaskExecutionCoordinator? taskExecutions = null,
        IConfiguration? configuration = null)
    {
        _taskExecutions = taskExecutions;
        _db = db;
        _runtime = runtime;
        _tools = tools;
        _queue = queue;
        _oneOffRuns = oneOffRuns;
        _options = options;
        _logger = logger;
        _releaseRelayId = configuration?["Deployment:ReleaseRelayId"];
    }

    // ──────────────────────────────────────────────────────────────
    // 会话
    // ──────────────────────────────────────────────────────────────

    public async Task<IReadOnlyList<ChatAgentSessionView>> ListSessionsAsync(string userId, CancellationToken ct)
    {
        var items = await _db.ChatAgentSessions
            .Find(OwnedByFilter(userId))
            .SortByDescending(s => s.UpdatedAt)
            .Limit(200)
            .ToListAsync(ct);

        return items.Select(ToView).ToList();
    }

    public async Task<ChatAgentSessionView> CreateSessionAsync(
        string userId, string? title, string? model, CancellationToken ct)
    {
        var session = new ChatAgentSession
        {
            UserId = userId,
            Title = string.IsNullOrWhiteSpace(title) ? "新会话" : title.Trim(),
            Model = string.IsNullOrWhiteSpace(model) ? null : model.Trim(),
            DeploymentSlug = DeploymentScope.Current,
        };
        await _db.ChatAgentSessions.InsertOneAsync(session, cancellationToken: ct);
        return ToView(session);
    }

    public async Task<ChatAgentSessionView?> GetSessionAsync(string userId, string sessionId, CancellationToken ct)
    {
        var session = await LoadOwnedAsync(userId, sessionId, ct);
        return session == null ? null : ToView(session);
    }

    public async Task<ChatAgentSessionView?> RenameSessionAsync(
        string userId, string sessionId, string title, CancellationToken ct)
    {
        var trimmed = title.Trim();
        if (trimmed.Length == 0) return null;

        var updated = await _db.ChatAgentSessions.FindOneAndUpdateAsync(
            OwnedByFilter(userId) & Builders<ChatAgentSession>.Filter.Eq(s => s.Id, sessionId),
            Builders<ChatAgentSession>.Update
                .Set(s => s.Title, trimmed)
                .Set(s => s.UpdatedAt, DateTime.UtcNow),
            new FindOneAndUpdateOptions<ChatAgentSession> { ReturnDocument = ReturnDocument.After },
            ct);

        return updated == null ? null : ToView(updated);
    }

    public async Task<bool> DeleteSessionAsync(string userId, string sessionId, CancellationToken ct)
    {
        // 软删除：历史事件与消息保留，排障时还能查。
        var res = await _db.ChatAgentSessions.UpdateOneAsync(
            OwnedByFilter(userId) & Builders<ChatAgentSession>.Filter.Eq(s => s.Id, sessionId),
            Builders<ChatAgentSession>.Update
                .Set(s => s.Deleted, true)
                .Set(s => s.UpdatedAt, DateTime.UtcNow),
            cancellationToken: ct);

        return res.ModifiedCount > 0;
    }

    // ──────────────────────────────────────────────────────────────
    // 消息
    // ──────────────────────────────────────────────────────────────

    public async Task<IReadOnlyList<ChatAgentMessageView>> ListMessagesAsync(
        string userId, string sessionId, int limit, CancellationToken ct)
    {
        var session = await LoadOwnedAsync(userId, sessionId, ct);
        if (session == null) return Array.Empty<ChatAgentMessageView>();

        var capped = Math.Clamp(limit, 1, 500);
        var items = await _db.ChatAgentMessages
            .Find(Builders<ChatAgentMessage>.Filter.Eq(m => m.SessionId, sessionId))
            .SortByDescending(m => m.CreatedAt)
            .ThenByDescending(m => m.Ordinal)
            .Limit(capped)
            .ToListAsync(ct);

        // 倒序取最近 N 条再翻回来，得到按 (CreatedAt, Ordinal) 升序的一页
        items.Reverse();

        // 执行中的轮次从起点续订。其余轮次只取实际模型和已完成的工具展示事件，不回传参数、检索片段或模型上下文。
        var turns = items.Where(m => m.Role == ChatAgentRoles.Assistant && m.Status != ChatAgentMessageStatus.Running)
            .Select(m => m.TurnId).ToList();
        ChatAgentMessageView View(ChatAgentMessage m)
        {
            var view = ToView(m);
            if (m != items[^1]) return view;
            var cursor = m.Status == ChatAgentMessageStatus.Running && m.TurnId == session.RunningTurnId
                ? session.RunningTurnStartSeq ?? session.EventSeq : session.EventSeq;
            return view with { ResumeAfterSeq = cursor };
        }
        if (turns.Count == 0) return items.Select(View).ToList();

        var completed = await _db.ChatAgentEvents
            .Find(e => e.SessionId == sessionId && turns.Contains(e.TurnId)
                && (e.Type == ChatAgentEventTypes.ToolFinished || e.Type == ChatAgentEventTypes.Model))
            .SortBy(e => e.Seq)
            .Project(e => new { e.TurnId, e.Type, e.PayloadJson })
            .ToListAsync(ct);
        var models = new Dictionary<string, ChatAgentModelView>();
        var tools = new Dictionary<string, List<ChatAgentToolView>>();
        foreach (var item in completed)
        {
            try
            {
                if (item.Type == ChatAgentEventTypes.Model)
                {
                    // 一轮工具调用可能多次请求模型。历史展示最后实际提供结果的线路。
                    var model = JsonSerializer.Deserialize<ChatAgentModelView>(item.PayloadJson, JsonOpts);
                    if (!string.IsNullOrWhiteSpace(model?.Model)) models[item.TurnId] = model;
                    continue;
                }
                var card = JsonSerializer.Deserialize<ChatAgentToolPresentation.ToolCardPayload>(item.PayloadJson, JsonOpts);
                if (card?.ToolUseId == null || card.Tool == null) continue;
                if (!tools.TryGetValue(item.TurnId, out var list)) tools[item.TurnId] = list = new();
                list.Add(new ChatAgentToolView(card.ToolUseId, card.Tool, card.Label,
                    ChatAgentToolPresentation.ToolSteps(card.Tool), card.Ok ? "done" : "failed",
                    card.Message, card.ImageUrl, card.EntryId, card.StoreName, card.Title, card.OpenPath));
            }
            catch (JsonException)
            {
                _logger.LogWarning("[ChatAgent] 历史模型或工具展示记录不完整 turn={TurnId}", item.TurnId);
            }
        }
        return items.Select(m => m.Role == ChatAgentRoles.Assistant
            ? View(m) with
            {
                Tools = tools.GetValueOrDefault(m.TurnId),
                ResolvedModel = models.GetValueOrDefault(m.TurnId),
            }
            : View(m)).ToList();
    }

    // 仅临时组回滚到旧镜像时暂停接单。登记后复核闸门，消除检查与写库之间的空隙。
    // 标记只覆盖接单，入队后的长任务由 RunningTurnId 保护。
    internal static async Task<FileStream> BeginRelayClaimAsync(string temp, CancellationToken ct)
    {
        var gate = Path.Combine(temp, "map-restore-pending");
        bool Paused() => File.Exists(gate) && File.GetLastWriteTimeUtc(gate) > DateTime.UtcNow.AddMinutes(-30);
        while (true)
        {
            while (Paused()) await Task.Delay(200, ct);
            var claim = new FileStream(Path.Combine(temp, $"map-claim-{Guid.NewGuid():N}"),
                FileMode.CreateNew, FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose);
            if (!Paused()) return claim;
            claim.Dispose();
        }
    }

    public async Task<ChatAgentTurnAccepted> SendMessageAsync(
        string userId, string sessionId, string content, CancellationToken ct)
    {
        using var admission = string.IsNullOrEmpty(_releaseRelayId)
            ? null : await BeginRelayClaimAsync(Path.GetTempPath(), ct);
        var session = await LoadOwnedAsync(userId, sessionId, ct)
                      ?? throw new InvalidOperationException("会话不存在");

        if (!string.IsNullOrEmpty(session.RunningTurnId))
            throw new InvalidOperationException("这个会话还有一轮没跑完，等它结束再发");

        var trimmed = content.Trim();
        if (trimmed.Length == 0)
            throw new InvalidOperationException("消息不能为空");

        var turnId = Guid.NewGuid().ToString("N");
        var scope = DeploymentScope.Current;

        var userMessage = new ChatAgentMessage
        {
            TaskPermitId = TaskExecutionContext.Current?.PermitId,
            SessionId = sessionId,
            TurnId = turnId,
            Role = ChatAgentRoles.User,
            Ordinal = 0,
            Content = trimmed,
            Status = ChatAgentMessageStatus.Completed,
            CompletedAt = DateTime.UtcNow,
            DeploymentSlug = scope,
        };
        var assistantMessage = new ChatAgentMessage
        {
            TaskPermitId = TaskExecutionContext.Current?.PermitId,
            SessionId = sessionId,
            TurnId = turnId,
            Role = ChatAgentRoles.Assistant,
            Ordinal = 1,
            Content = string.Empty,
            Status = ChatAgentMessageStatus.Running,
            DeploymentSlug = scope,
        };
        // 服务端权威：接单这几步一旦开始就必须整体落地，客户端断开不许把它撕成半截。
        // 首条用户消息顺手把会话标题定下来，省得列表里一排「新会话」。
        var titleUpdate = Builders<ChatAgentSession>.Update
            .Set(s => s.RunningTurnId, turnId)
            .Set(s => s.UpdatedAt, DateTime.UtcNow);
        // 与占用轮次在同一条原子更新里写入，排空不会把新组刚接到的对话算给旧组。
        if (scope == null)
            titleUpdate = string.IsNullOrEmpty(_releaseRelayId)
                ? titleUpdate.Unset(s => s.RunningTurnRelayId)
                : titleUpdate.Set(s => s.RunningTurnRelayId, _releaseRelayId);
        if (session.Title == "新会话")
        {
            var title = trimmed.Length > _options.CurrentValue.TitleLength
                ? trimmed[.._options.CurrentValue.TitleLength] + "…"
                : trimmed;
            titleUpdate = titleUpdate.Set(s => s.Title, title);
        }
        // 两个标签页可能同时通过上面的预检。先原子占用这一轮，再创建消息，避免双写与重复调用工具。
        var claim = await _db.ChatAgentSessions.UpdateOneAsync(
            s => s.Id == sessionId && s.UserId == userId && (s.RunningTurnId == null || s.RunningTurnId == ""),
            titleUpdate, cancellationToken: ct);
        if (claim.MatchedCount == 0)
            throw new InvalidOperationException("这个会话还有一轮没跑完，等它结束再发");

        try
        {
            await _db.ChatAgentMessages.InsertManyAsync(new[] { userMessage, assistantMessage }, cancellationToken: CancellationToken.None);
            var seq = await AppendEventAsync(sessionId, turnId, ChatAgentEventTypes.TurnStarted, new
            {
                turnId,
                userMessageId = userMessage.Id,
                assistantMessageId = assistantMessage.Id,
            }, CancellationToken.None);

            // 记下本轮起始序号，断线重连据此精确补齐本轮增量。
            await _db.ChatAgentSessions.UpdateOneAsync(
                s => s.Id == sessionId && s.RunningTurnId == turnId,
                Builders<ChatAgentSession>.Update.Set(s => s.RunningTurnStartSeq, seq),
                cancellationToken: CancellationToken.None);

            // 入队后立刻返回：这一轮的生命周期与 HTTP 请求解绑，客户端断开不取消它。
            await _queue.EnqueueAsync(new ChatAgentTurnJob(sessionId, turnId) { TaskPermitId = userMessage.TaskPermitId }, CancellationToken.None);

            return new ChatAgentTurnAccepted(turnId, userMessage.Id, assistantMessage.Id, seq);
        }
        catch
        {
            try
            {
                await FailTurnAsync(sessionId, turnId, "", "enqueue_failed", "本轮对话未能开始。", CancellationToken.None);
            }
            finally
            {
                await ClearRunningAsync(sessionId, turnId, CancellationToken.None);
            }
            throw;
        }
    }

    public async Task<bool> StopTurnAsync(string userId, string sessionId, string turnId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(turnId)) return false;
        var session = await LoadOwnedAsync(userId, sessionId, ct);
        if (session?.RunningTurnId != turnId) return false;

        // 锁定当前部署的本轮助手消息。旧标签页和其他预览不能停止后来发出的轮次。
        var running = AssistantOfTurn(sessionId, turnId)
            & Builders<ChatAgentMessage>.Filter.Eq(m => m.DeploymentSlug, DeploymentScope.Current)
            & Builders<ChatAgentMessage>.Filter.Eq(m => m.Status, ChatAgentMessageStatus.Running);
        if (!await _db.ChatAgentMessages.Find(running).AnyAsync(ct)) return false;
        if (_queue.FindDispatch(sessionId, turnId) is { } dispatch)
        {
            if (dispatch.TryStopBeforeDispatch()) return true;
            // HTTP 派发途中不要抢先调用 cancel。请求方即使断连，也要完成已提交的停止操作。
            if (!await dispatch.Acceptance) return false;
        }

        // 确认接收取消请求后仍由运行时的终态事件结算，避免截断已生成内容。
        var result = await _runtime.CancelRunAsync(turnId, CancellationToken.None);
        return result.Cancelled;
    }

    // ──────────────────────────────────────────────────────────────
    // 一轮的执行：转发给运行时 + 翻译事件。没有循环。
    // ──────────────────────────────────────────────────────────────

    public async Task RunTurnAsync(string sessionId, string turnId, CancellationToken ct)
    {
        var session = await _db.ChatAgentSessions
            .Find(Builders<ChatAgentSession>.Filter.Eq(s => s.Id, sessionId))
            .FirstOrDefaultAsync(ct);
        if (session == null)
        {
            _logger.LogWarning("[ChatAgent] 轮次的会话已不存在 session={SessionId} turn={TurnId}", sessionId, turnId);
            return;
        }

        var turn = await _db.ChatAgentMessages.Find(message => message.SessionId == sessionId
            && message.TurnId == turnId && message.Role == ChatAgentRoles.User).FirstOrDefaultAsync(ct);
        await using var taskExecutionAttempt = await TaskExecutionAttempt.AcquireAsync(_taskExecutions, turn?.TaskPermitId, turnId);
        if (taskExecutionAttempt.ShouldSkip) return;
        using var taskExecutionScope = TaskExecutionContext.Enter(taskExecutionAttempt.Lease?.Identity
            ?? TaskExecutionContext.ForRun(turn?.TaskPermitId, turnId));

        var opts = _options.CurrentValue;
        var history = await BuildHistoryAsync(sessionId, turnId, opts.HistoryLimit, ct);

        var request = new SidecarRunRequest
        {
            RunId = turnId,
            DispatchGate = _queue.FindDispatch(sessionId, turnId),
            SubjectUserId = session.UserId,
            Model = string.IsNullOrWhiteSpace(session.Model) ? opts.Model : session.Model!,
            SystemPrompt = opts.SystemPrompt,
            Messages = history,
            // 工具只按白名单暴露，且实现全是转发（出图转给出图流水线，
            // 存/搜/读知识库转给文档空间）。要不要用、什么时候用由官方套件决定，我们不写调度。
            Tools = BuildTools(opts),
            // 空数组 = 连运行时自带的只读文件工具也不开。通用对话不该顺带具备读仓库的能力。
            BuiltinTools = Array.Empty<string>(),
            MaxTokens = opts.MaxTokens,
            MaxTurns = opts.MaxTurns,
            TimeoutSeconds = opts.TimeoutSeconds,
            MapSessionId = sessionId,
            TraceId = turnId,
            StickyKey = sessionId,
            AppCallerCode = AppCallerRegistry.ChatAgent.Conversation,
        };

        var text = new StringBuilder();
        long? inputTokens = null;
        long? outputTokens = null;
        var finished = false;
        var toolNames = new Dictionary<string, string>(StringComparer.Ordinal);

        if (request.DispatchGate?.StopRequested == true)
        {
            await CompleteTurnAsync(sessionId, turnId, string.Empty, null, null, CancellationToken.None, stopped: true);
            return;
        }

        try
        {
            await foreach (var evt in _runtime.RunStreamAsync(request, ct))
            {
                var eventTool = ChatAgentToolPresentation.TrackToolName(toolNames, evt.ToolName, evt.ToolUseId);
                switch (evt.Type)
                {
                    case SidecarEventType.Model when !string.IsNullOrWhiteSpace(evt.Model):
                        await AppendEventAsync(sessionId, turnId, ChatAgentEventTypes.Model,
                            new ChatAgentModelView(evt.Model, evt.Platform), ct);
                        break;
                    case SidecarEventType.TextDelta:
                        if (string.IsNullOrEmpty(evt.Text)) break;
                        text.Append(evt.Text);
                        await AppendEventAsync(sessionId, turnId, ChatAgentEventTypes.TextDelta,
                            new { text = evt.Text }, ct);
                        break;

                    case SidecarEventType.Thinking:
                        if (string.IsNullOrEmpty(evt.Text)) break;
                        await AppendEventAsync(sessionId, turnId, ChatAgentEventTypes.Thinking,
                            new { text = evt.Text }, ct);
                        break;

                    case SidecarEventType.Usage:
                        inputTokens = evt.InputTokens ?? inputTokens;
                        outputTokens = evt.OutputTokens ?? outputTokens;
                        await AppendEventAsync(sessionId, turnId, ChatAgentEventTypes.Usage,
                            new { inputTokens = evt.InputTokens, outputTokens = evt.OutputTokens }, ct);
                        break;

                    case SidecarEventType.Done:
                        // 运行时给了定稿全文就以它为准，否则用累积的增量拼。
                        if (!string.IsNullOrEmpty(evt.FinalText))
                        {
                            text.Clear();
                            text.Append(evt.FinalText);
                        }
                        inputTokens = evt.InputTokens ?? inputTokens;
                        outputTokens = evt.OutputTokens ?? outputTokens;
                        await CompleteTurnAsync(sessionId, turnId, text.ToString(), inputTokens, outputTokens, ct);
                        finished = true;
                        break;

                    case SidecarEventType.Error when evt.ErrorCode == "cancelled":
                        await CompleteTurnAsync(sessionId, turnId, text.ToString(), inputTokens, outputTokens, CancellationToken.None, stopped: true);
                        finished = true;
                        break;

                    case SidecarEventType.Error:
                        await FailTurnAsync(sessionId, turnId, text.ToString(),
                            evt.ErrorCode ?? "runtime_error",
                            HumanizeError(evt.ErrorCode, evt.Message), ct);
                        finished = true;
                        break;

                    case SidecarEventType.ToolUse:
                        var toolName = eventTool;
                        await AppendEventAsync(sessionId, turnId, ChatAgentEventTypes.ToolStarted, new
                        {
                            toolUseId = evt.ToolUseId,
                            tool = toolName,
                            label = ChatAgentToolPresentation.ToolLabel(toolName),
                            steps = ChatAgentToolPresentation.ToolSteps(toolName),
                        }, ct);
                        break;

                    case SidecarEventType.ToolResult:
                        await AppendEventAsync(sessionId, turnId, ChatAgentEventTypes.ToolFinished,
                            ChatAgentToolPresentation.BuildToolCardPayload(
                                eventTool, evt.ToolUseId, evt.Content, evt.IsError), ct);
                        break;

                    case SidecarEventType.Keepalive:
                    case SidecarEventType.RuntimeInit:
                    case SidecarEventType.Unknown:
                    default:
                        break;
                }

                if (finished) break;
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            await FailTurnAsync(sessionId, turnId, text.ToString(),
                "server_shutdown", "服务重启打断了这一轮，可以重新发一次。", CancellationToken.None);
            return;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[ChatAgent] 轮次执行失败 session={SessionId} turn={TurnId}", sessionId, turnId);
            await FailTurnAsync(sessionId, turnId, text.ToString(),
                "adapter_error", "本轮对话未完成，已保留收到的内容。", CancellationToken.None);
            return;
        }

        if (!finished)
        {
            // 运行时把流断了却没给终态，这本身就是异常，不能让会话永远挂着「进行中」。
            await FailTurnAsync(sessionId, turnId, text.ToString(),
                "runtime_stream_closed", "运行时提前断开了，没有给出结束标记。可以重新发一次。", CancellationToken.None);
        }
    }

    public async Task<int> ReconcileInterruptedTurnsAsync(DateTime processStartedAt, CancellationToken ct)
    {
        // 只认本部署作用域：共享 Mongo 里跑着别的分支预览与生产，
        // 无差别清空会把别人正在跑的轮次判死（cross-project-isolation 通道 8）。
        var scope = DeploymentScope.Current;
        var stuck = await _db.ChatAgentSessions
            .Find(Builders<ChatAgentSession>.Filter.Ne(s => s.RunningTurnId, null)
                  & Builders<ChatAgentSession>.Filter.Eq(s => s.DeploymentSlug, scope)
                  // 早于本进程启动 = 上一个进程留下的。本进程自己刚接下的轮次不会落进
                  // 这个窗口，不存在「启动瞬间把新轮次误杀」。
                  // 已知边界：同一作用域跑多个实例时，后启动的实例会把先启动实例正在跑的
                  // 轮次判死。当前部署形态是「一个作用域一个容器」，成立；真要横向扩容，
                  // 这里要换成心跳过期收割（concurrency-gate-discipline 第 4 件套）。
                  & Builders<ChatAgentSession>.Filter.Lt(s => s.UpdatedAt, processStartedAt))
            .Limit(500)
            .ToListAsync(ct);

        var healed = 0;
        foreach (var session in stuck)
        {
            var turnId = session.RunningTurnId;
            if (string.IsNullOrEmpty(turnId)) continue;
            try
            {
                var partial = await _db.ChatAgentMessages
                    .Find(AssistantOfTurn(session.Id, turnId))
                    .FirstOrDefaultAsync(ct);

                await FailTurnAsync(session.Id, turnId, partial?.Content ?? string.Empty,
                    "server_restart", "上一轮被服务重启打断了，可以重新发一次。", CancellationToken.None);
                healed++;
            }
            catch (Exception ex)
            {
                // 一条收不动不该挡住其余的：会话卡住的代价远大于日志里多一行。
                _logger.LogError(ex, "[ChatAgent] 启动收敛失败 session={SessionId} turn={TurnId}", session.Id, turnId);
            }
        }

        if (healed > 0)
            _logger.LogWarning("[ChatAgent] 启动收敛：{Count} 轮被上次重启打断，已判死并放开会话", healed);

        return healed;
    }

    // ──────────────────────────────────────────────────────────────
    // 事件读取（SSE 续订用）
    // ──────────────────────────────────────────────────────────────

    public async Task<ChatAgentEventPage> ReadEventsAsync(
        string userId, string sessionId, long afterSeq, int limit, CancellationToken ct)
    {
        var session = await LoadOwnedAsync(userId, sessionId, ct);
        if (session == null) return new ChatAgentEventPage(Array.Empty<ChatAgentEventView>(), afterSeq, false);

        var capped = Math.Clamp(limit, 1, 500);
        var items = await _db.ChatAgentEvents
            .Find(Builders<ChatAgentEvent>.Filter.Eq(e => e.SessionId, sessionId)
                  & Builders<ChatAgentEvent>.Filter.Gt(e => e.Seq, afterSeq))
            .SortBy(e => e.Seq)
            .Limit(capped)
            .ToListAsync(ct);

        var last = items.Count > 0 ? items[^1].Seq : afterSeq;
        var views = items
            .Select(e => new ChatAgentEventView(e.Seq, e.TurnId, e.Type, e.PayloadJson, e.CreatedAt))
            .ToList();

        return new ChatAgentEventPage(views, last, !string.IsNullOrEmpty(session.RunningTurnId));
    }

    // ──────────────────────────────────────────────────────────────
    // 内部
    // ──────────────────────────────────────────────────────────────

    /// <summary>只看自己的、没删的会话。所有读写入口都必须先过这一层。</summary>
    private static FilterDefinition<ChatAgentSession> OwnedByFilter(string userId) =>
        Builders<ChatAgentSession>.Filter.Eq(s => s.UserId, userId)
        & Builders<ChatAgentSession>.Filter.Ne(s => s.Deleted, true);

    private Task<ChatAgentSession?> LoadOwnedAsync(string userId, string sessionId, CancellationToken ct) =>
        _db.ChatAgentSessions
            .Find(OwnedByFilter(userId) & Builders<ChatAgentSession>.Filter.Eq(s => s.Id, sessionId))
            .FirstOrDefaultAsync(ct)!;

    // ──────────────────────────────────────────────────────────────
    // 一次性转派：给「自己已经有上下文与持久化」的宿主借脑子用
    // ──────────────────────────────────────────────────────────────

    public ChatAgentRuntimeStatus GetRuntimeStatus()
    {
        var opts = _options.CurrentValue;
        if (opts.MaxTokens < 1 || opts.MaxTurns < 1 || opts.TimeoutSeconds < 1 || opts.HistoryLimit < 1)
            return new ChatAgentRuntimeStatus(false, "通用对话参数配置无效，请联系管理员。");
        // 运行时随 API 进程启动。模型与额度由网关按用户和会话在发送时核验。
        return new ChatAgentRuntimeStatus(true, null);
    }

    public async IAsyncEnumerable<ChatAgentOneOffEvent> StreamOneOffAsync(
        ChatAgentOneOffRequest request,
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
    {
        var status = GetRuntimeStatus();
        if (!status.Available)
        {
            yield return Event(ChatAgentEventTypes.Error,
                new { code = "runtime_unavailable", message = status.Reason });
            yield break;
        }

        var opts = _options.CurrentValue;
        var runId = Guid.NewGuid().ToString("N");
        var taskIdentity = TaskExecutionContext.Current;
        await using var taskExecutionAttempt = await TaskExecutionAttempt.AcquireAsync(_taskExecutions, taskIdentity?.PermitId, runId);
        if (taskExecutionAttempt.ShouldSkip) yield break;
        using var taskExecutionScope = TaskExecutionContext.Enter(taskExecutionAttempt.Lease?.Identity
            ?? TaskExecutionContext.ForRun(taskIdentity?.PermitId, runId));

        var messages = new List<SidecarChatMessage>();
        foreach (var item in request.History ?? Array.Empty<ChatAgentOneOffMessage>())
        {
            if (string.IsNullOrWhiteSpace(item.Content)) continue;
            messages.Add(new SidecarChatMessage
            {
                Role = item.Role == ChatAgentRoles.Assistant ? ChatAgentRoles.Assistant : ChatAgentRoles.User,
                Content = item.Content,
            });
        }
        // 历史同样受条数上限约束：宿主可能攒了很长一串，别把上下文撑爆
        if (messages.Count > opts.HistoryLimit)
            messages.RemoveRange(0, messages.Count - opts.HistoryLimit);
        messages.Add(new SidecarChatMessage { Role = ChatAgentRoles.User, Content = request.UserMessage });

        var systemPrompt = string.IsNullOrWhiteSpace(request.ExtraSystemPrompt)
            ? opts.SystemPrompt
            : opts.SystemPrompt + "\n\n" + request.ExtraSystemPrompt!.Trim();

        var sidecarRequest = new SidecarRunRequest
        {
            RunId = runId,
            SubjectUserId = request.UserId,
            Model = opts.Model,
            SystemPrompt = systemPrompt,
            Messages = messages,
            Tools = BuildTools(opts),
            BuiltinTools = Array.Empty<string>(),
            MaxTokens = opts.MaxTokens,
            MaxTurns = opts.MaxTurns,
            TimeoutSeconds = opts.TimeoutSeconds,
            TraceId = runId,
            AppCallerCode = AppCallerRegistry.ChatAgent.Conversation,
        };

        // 工具回调只带 runId 回来。不登记这一笔，工具全都会因为「没有用户身份」而拒绝执行，
        // 表现成「说调了工具但什么也没发生」。
        _oneOffRuns.Register(runId, request.UserId);
        var toolNames = new Dictionary<string, string>(StringComparer.Ordinal);
        try
        {
            await foreach (var evt in _runtime.RunStreamAsync(sidecarRequest, ct))
            {
                var translated = TranslateOneOff(evt, ChatAgentToolPresentation.TrackToolName(toolNames, evt.ToolName, evt.ToolUseId));
                if (translated != null) yield return translated;
                if (evt.Type is SidecarEventType.Done or SidecarEventType.Error) yield break;
            }

            // 运行时把流断了却没给终态：这本身是异常，不能让宿主一直等下去
            yield return Event(ChatAgentEventTypes.Error, new
            {
                code = "runtime_stream_closed",
                message = "运行时提前断开了，没有给出结束标记。可以重新发一次。",
            });
        }
        finally
        {
            _oneOffRuns.Release(runId);
        }
    }

    /// <summary>
    /// 运行时事件 → 对外事件。**刻意与会话路径共用同一套事件类型与载荷形状**，
    /// 否则前端要认两种协议，工具卡的判据也会分裂成两份各自漂移。
    /// </summary>
    private static ChatAgentOneOffEvent? TranslateOneOff(SidecarEvent evt, string? toolName) => evt.Type switch
    {
        SidecarEventType.TextDelta when !string.IsNullOrEmpty(evt.Text) =>
            Event(ChatAgentEventTypes.TextDelta, new { text = evt.Text }),

        SidecarEventType.Thinking when !string.IsNullOrEmpty(evt.Text) =>
            Event(ChatAgentEventTypes.Thinking, new { text = evt.Text }),

        SidecarEventType.ToolUse => Event(ChatAgentEventTypes.ToolStarted, new
        {
            toolUseId = evt.ToolUseId,
            tool = ChatAgentToolPresentation.NormalizeToolName(toolName),
            label = ChatAgentToolPresentation.ToolLabel(toolName),
            steps = ChatAgentToolPresentation.ToolSteps(toolName),
        }),

        SidecarEventType.ToolResult => Event(ChatAgentEventTypes.ToolFinished,
            ChatAgentToolPresentation.BuildToolCardPayload(
                toolName, evt.ToolUseId, evt.Content, evt.IsError)),

        SidecarEventType.Done => Event(ChatAgentEventTypes.Done, new { text = evt.FinalText }),

        SidecarEventType.Error => Event(ChatAgentEventTypes.Error, new
        {
            code = evt.ErrorCode ?? "runtime_error",
            message = HumanizeError(evt.ErrorCode, evt.Message),
        }),

        _ => null,
    };

    private static ChatAgentOneOffEvent Event(string type, object payload) =>
        new(type, JsonSerializer.Serialize(payload, JsonOpts));

    private async Task<List<SidecarChatMessage>> BuildHistoryAsync(
        string sessionId, string turnId, int limit, CancellationToken ct)
    {
        var items = await _db.ChatAgentMessages
            .Find(Builders<ChatAgentMessage>.Filter.Eq(m => m.SessionId, sessionId))
            .SortByDescending(m => m.CreatedAt)
            .ThenByDescending(m => m.Ordinal)
            .Limit(Math.Clamp(limit, 2, 200))
            .ToListAsync(ct);

        items.Reverse();

        // 知识库权限可在两轮之间撤销。历史助手回答可能包含旧原文，即使历史里不重放
        // tool result，也不能直接再送模型。知识会话只保留用户问题，每轮重新检索核权。
        var usedKnowledge = await _db.ChatAgentEvents.Find(
            Builders<ChatAgentEvent>.Filter.Eq(e => e.SessionId, sessionId)
            & Builders<ChatAgentEvent>.Filter.Eq(e => e.Type, ChatAgentEventTypes.ToolStarted)
            & Builders<ChatAgentEvent>.Filter.Regex(e => e.PayloadJson,
                new MongoDB.Bson.BsonRegularExpression("\"tool\"\\s*:\\s*\"kb_(search|read|index)\"")))
            .AnyAsync(ct);

        // 本轮的助手占位消息还是空的，带上去只会污染上下文；失败轮的空消息同理。
        return BuildCurrentHistory(items, turnId, usedKnowledge);
    }

    public static List<SidecarChatMessage> BuildCurrentHistory(
        IEnumerable<ChatAgentMessage> items, string turnId, bool usedKnowledge)
    {
        var history = items.ToList();
        // 用户手动停止、超时或未执行的指令不应随下一句再次送入模型。
        var interrupted = history
            .Where(m => m.Role == ChatAgentRoles.Assistant &&
                m.Status is ChatAgentMessageStatus.Stopped or ChatAgentMessageStatus.Failed)
            .Select(m => m.TurnId).ToHashSet(StringComparer.Ordinal);
        return history
            .Where(m => m.Content.Length > 0 && !interrupted.Contains(m.TurnId))
            .Where(m => !usedKnowledge || m.Role != ChatAgentRoles.Assistant)
            .Where(m => !(m.TurnId == turnId && m.Role == ChatAgentRoles.Assistant))
            .Select(m => new SidecarChatMessage { Role = m.Role, Content = m.Content })
            .ToList();
    }

    /// <summary>
    /// 取号并落事件。序号来自会话文档的原子自增，保证同一会话内单调递增，
    /// 前端才能按 afterSeq 精确续订。
    /// </summary>
    private async Task<long> AppendEventAsync(
        string sessionId, string turnId, string type, object payload, CancellationToken ct)
    {
        // ct 只用于「要不要继续拉流」；落库一律用 None，
        // 否则关闭或断开会把已经收到的内容丢掉（server-authority 规则 1）。
        _ = ct;
        var session = await _db.ChatAgentSessions.FindOneAndUpdateAsync(
            Builders<ChatAgentSession>.Filter.Eq(s => s.Id, sessionId),
            Builders<ChatAgentSession>.Update.Inc(s => s.EventSeq, 1L),
            new FindOneAndUpdateOptions<ChatAgentSession> { ReturnDocument = ReturnDocument.After },
            CancellationToken.None);

        if (session == null) return 0;

        await _db.ChatAgentEvents.InsertOneAsync(new ChatAgentEvent
        {
            SessionId = sessionId,
            TurnId = turnId,
            Seq = session.EventSeq,
            Type = type,
            PayloadJson = JsonSerializer.Serialize(payload, JsonOpts),
            DeploymentSlug = DeploymentScope.Current,
        }, cancellationToken: CancellationToken.None);

        return session.EventSeq;
    }

    private async Task CompleteTurnAsync(
        string sessionId, string turnId, string content, long? inputTokens, long? outputTokens, CancellationToken ct, bool stopped = false)
    {
        await _db.ChatAgentMessages.UpdateOneAsync(
            AssistantOfTurn(sessionId, turnId),
            Builders<ChatAgentMessage>.Update
                .Set(m => m.Content, content)
                .Set(m => m.Status, stopped ? ChatAgentMessageStatus.Stopped : ChatAgentMessageStatus.Completed)
                .Set(m => m.InputTokens, inputTokens)
                .Set(m => m.OutputTokens, outputTokens)
                .Set(m => m.CompletedAt, DateTime.UtcNow),
            cancellationToken: ct);

        await AppendEventAsync(sessionId, turnId, ChatAgentEventTypes.Done,
            new { text = content, inputTokens, outputTokens, stopped }, ct);

        await ClearRunningAsync(sessionId, turnId, ct);
    }

    private async Task FailTurnAsync(
        string sessionId, string turnId, string partial, string code, string message, CancellationToken ct)
    {
        await _db.ChatAgentMessages.UpdateOneAsync(
            AssistantOfTurn(sessionId, turnId),
            Builders<ChatAgentMessage>.Update
                .Set(m => m.Content, partial)
                .Set(m => m.Status, ChatAgentMessageStatus.Failed)
                .Set(m => m.ErrorCode, code)
                .Set(m => m.Error, message)
                .Set(m => m.CompletedAt, DateTime.UtcNow),
            cancellationToken: ct);

        await AppendEventAsync(sessionId, turnId, ChatAgentEventTypes.Error,
            new { code, message, partial }, ct);

        await ClearRunningAsync(sessionId, turnId, ct);
    }

    /// <summary>
    /// 只在「当前正在跑的确实是这一轮」时才清空。多个 worker 或重试并存时，
    /// 无条件清空会把别人正在跑的轮次误判成空闲。
    /// </summary>
    private Task ClearRunningAsync(string sessionId, string turnId, CancellationToken ct) =>
        _db.ChatAgentSessions.UpdateOneAsync(
            Builders<ChatAgentSession>.Filter.Eq(s => s.Id, sessionId)
            & Builders<ChatAgentSession>.Filter.Eq(s => s.RunningTurnId, turnId),
            Builders<ChatAgentSession>.Update
                .Set(s => s.RunningTurnId, (string?)null)
                .Unset(s => s.RunningTurnRelayId)
                .Set(s => s.RunningTurnStartSeq, (long?)null)
                .Set(s => s.UpdatedAt, DateTime.UtcNow),
            cancellationToken: ct);

    private static FilterDefinition<ChatAgentMessage> AssistantOfTurn(string sessionId, string turnId) =>
        Builders<ChatAgentMessage>.Filter.Eq(m => m.SessionId, sessionId)
        & Builders<ChatAgentMessage>.Filter.Eq(m => m.TurnId, turnId)
        & Builders<ChatAgentMessage>.Filter.Eq(m => m.Role, ChatAgentRoles.Assistant);

    /// <summary>按白名单取工具描述，交给运行时。白名单为空就是真的不给工具。</summary>
    private List<SidecarToolDef> BuildTools(ChatAgentOptions opts)
    {
        var list = new List<SidecarToolDef>();
        foreach (var d in _tools.Filter(opts.Tools))
        {
            JsonElement schema;
            try
            {
                schema = JsonDocument.Parse(d.InputSchemaJson).RootElement.Clone();
            }
            catch (JsonException ex)
            {
                // 某把工具的 schema 坏了不该让整个对话不可用：跳过它并留下痕迹。
                _logger.LogError(ex, "[ChatAgent] 工具 {Tool} 的入参 schema 无法解析，本轮跳过", d.Name);
                continue;
            }
            list.Add(new SidecarToolDef { Name = d.Name, Description = d.Description, InputSchema = schema });
        }
        return list;
    }

    /// <summary>
    /// 把运行时的错误码翻成用户能看懂的一句话。翻不了就原样透出，
    /// 但绝不吞掉——失败必须说清楚是哪一层的问题。
    /// </summary>
    private static string HumanizeError(string? code, string? message) => code switch
    {
        "sidecar_not_configured" => "对话运行时还没配置好，管理员需要先启用它。",
        "no_healthy_sidecar" => "对话运行时暂时不可用，稍后再试或联系管理员。",
        "sidecar_token_missing" => "对话运行时缺少访问凭据，管理员需要补上配置。",
        _ => string.IsNullOrWhiteSpace(message) ? "这一轮失败了，可以重新发一次。" : message!,
    };

    private ChatAgentSessionView ToView(ChatAgentSession s) => new(
        s.Id,
        s.Title,
        s.Model,
        string.IsNullOrWhiteSpace(s.Model) ? _options.CurrentValue.Model : s.Model!,
        !string.IsNullOrEmpty(s.RunningTurnId),
        s.EventSeq,
        s.RunningTurnStartSeq,
        s.CreatedAt,
        s.UpdatedAt);

    private static ChatAgentMessageView ToView(ChatAgentMessage m) => new(
        m.Id, m.TurnId, m.Role, m.Content, m.Status, m.Error, m.ErrorCode,
        m.InputTokens, m.OutputTokens, m.CreatedAt, m.CompletedAt);
}
