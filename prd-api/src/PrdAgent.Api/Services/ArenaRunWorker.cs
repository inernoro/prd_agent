using PrdAgent.Core.Security;
using System.Text;
using System.Text.Json;
using PrdAgent.Core.Helpers;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Security;
using MongoDB.Driver;
using PrdAgent.Core.LlmGateway;

namespace PrdAgent.Api.Services;

/// <summary>
/// 竞技场 Run 后台执行器：将多模型并行 LLM 调用与 HTTP SSE 连接解耦。
/// 前端通过 afterSeq 实现断线重连，刷新页面不丢失已生成内容。
/// </summary>
public sealed class ArenaRunWorker : BackgroundService
{
    private readonly PrdAgent.Core.Interfaces.ITaskExecutionCoordinator? _taskExecutions;
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly IRunQueue _queue;
    private readonly IRunEventStore _runStore;
    private readonly IConfiguration _config;
    private readonly ILogger<ArenaRunWorker> _logger;

    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    public ArenaRunWorker(
        IServiceScopeFactory scopeFactory,
        IRunQueue queue,
        IRunEventStore runStore,
        IConfiguration config,
        ILogger<ArenaRunWorker> logger,
        PrdAgent.Core.Interfaces.ITaskExecutionCoordinator? taskExecutions = null)
    {
        _taskExecutions = taskExecutions;
        _scopeFactory = scopeFactory;
        _queue = queue;
        _runStore = runStore;
        _config = config;
        _logger = logger;
    }

    private sealed record ArenaRunInput(
        string Prompt,
        string GroupKey,
        List<ArenaSlotInput> Slots,
        string UserId,
        List<string> AttachmentIds);

    private sealed record ArenaSlotInput(
        string SlotId,
        string LogicalModelId,
        string PlatformId,
        string ModelId,
        string Label,
        int LabelIndex);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            string? runId = null;
            try
            {
                runId = await _queue.DequeueAsync(RunKinds.Arena, TimeSpan.FromSeconds(1), stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "ArenaRunWorker dequeue failed");
            }

            if (string.IsNullOrWhiteSpace(runId))
            {
                try { await Task.Delay(300, stoppingToken); }
                catch (OperationCanceledException) { break; }
                continue;
            }

            try
            {
                await ProcessRunAsync(runId.Trim(), stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "ArenaRunWorker process failed: {RunId}", runId);
                try
                {
                    var meta = await _runStore.GetRunAsync(RunKinds.Arena, runId, CancellationToken.None);
                    if (meta != null)
                    {
                        meta.Status = RunStatuses.Error;
                        meta.EndedAt = DateTime.UtcNow;
                        meta.ErrorCode = ErrorCodes.INTERNAL_ERROR;
                        meta.ErrorMessage = ex.Message;
                        await _runStore.SetRunAsync(RunKinds.Arena, meta, ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
                        await _runStore.AppendEventAsync(RunKinds.Arena, runId, "run",
                            new { type = "error", errorCode = ErrorCodes.INTERNAL_ERROR, errorMessage = ex.Message },
                            ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
                    }
                }
                catch { /* ignore */ }
            }
        }
    }

    private static ArenaRunInput? ParseInput(string? inputJson)
    {
        if (string.IsNullOrWhiteSpace(inputJson)) return null;
        try
        {
            using var doc = JsonDocument.Parse(inputJson);
            var root = doc.RootElement;
            var prompt = root.TryGetProperty("prompt", out var p) ? (p.GetString() ?? "") : "";
            var groupKey = root.TryGetProperty("groupKey", out var gk) ? (gk.GetString() ?? "") : "";
            var userId = root.TryGetProperty("userId", out var uid) ? (uid.GetString() ?? "") : "";

            var slots = new List<ArenaSlotInput>();
            if (root.TryGetProperty("slots", out var slotsArr) && slotsArr.ValueKind == JsonValueKind.Array)
            {
                foreach (var s in slotsArr.EnumerateArray())
                {
                    var slotId = s.TryGetProperty("slotId", out var si) ? (si.GetString() ?? "") : "";
                    var logicalModelId = s.TryGetProperty("logicalModelId", out var lm) ? (lm.GetString() ?? "") : "";
                    var platformId = s.TryGetProperty("platformId", out var pi) ? (pi.GetString() ?? "") : "";
                    var modelId = s.TryGetProperty("modelId", out var mi) ? (mi.GetString() ?? "") : "";
                    var label = s.TryGetProperty("label", out var lb) ? (lb.GetString() ?? "") : "";
                    var labelIndex = s.TryGetProperty("labelIndex", out var li) && li.TryGetInt32(out var liVal) ? liVal : 0;
                    if (!string.IsNullOrWhiteSpace(slotId) && !string.IsNullOrWhiteSpace(platformId) && !string.IsNullOrWhiteSpace(modelId))
                        slots.Add(new ArenaSlotInput(slotId.Trim(), logicalModelId.Trim(), platformId.Trim(), modelId.Trim(), label.Trim(), labelIndex));
                }
            }

            if (string.IsNullOrWhiteSpace(prompt) || slots.Count == 0) return null;

            var attachmentIds = new List<string>();
            if (root.TryGetProperty("attachmentIds", out var aIds) && aIds.ValueKind == JsonValueKind.Array)
            {
                foreach (var aid in aIds.EnumerateArray())
                {
                    if (aid.ValueKind != JsonValueKind.String) continue;
                    var v = (aid.GetString() ?? "").Trim();
                    if (!string.IsNullOrWhiteSpace(v)) attachmentIds.Add(v);
                }
            }

            return new ArenaRunInput(prompt.Trim(), groupKey.Trim(), slots, userId.Trim(), attachmentIds);
        }
        catch { return null; }
    }

    private async Task FinishQueuedCancellationAsync(RunMeta meta)
    {
        meta.CancelRequested = true;
        meta.Status = RunStatuses.Cancelled;
        meta.EndedAt = DateTime.UtcNow;
        await _runStore.SetRunAsync(RunKinds.Arena, meta, ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
        await _runStore.AppendEventAsync(RunKinds.Arena, meta.RunId, "run",
            new { type = "runDone", runId = meta.RunId, status = meta.Status },
            ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
    }

    private async Task ProcessRunAsync(string runId, CancellationToken stoppingToken)
    {
        var meta = await _runStore.GetRunAsync(RunKinds.Arena, runId, stoppingToken);
        if (meta == null || meta.Status is RunStatuses.Done or RunStatuses.Error or RunStatuses.Cancelled) return;
        // 取消可能先于 worker 领单。许可已撤销时也要写入终态，订阅者才能结束等待。
        if (meta.CancelRequested || await _runStore.IsCancelRequestedAsync(RunKinds.Arena, runId, stoppingToken))
        {
            await FinishQueuedCancellationAsync(meta);
            return;
        }
        await using var taskExecutionAttempt = await TaskExecutionAttempt.AcquireAsync(_taskExecutions, meta.TaskPermitId, meta.RunId);
        if (taskExecutionAttempt.ShouldSkip)
        {
            if (await _runStore.IsCancelRequestedAsync(RunKinds.Arena, runId, stoppingToken))
                await FinishQueuedCancellationAsync(meta);
            return;
        }
        using var taskExecutionScope = TaskExecutionContext.Enter(taskExecutionAttempt.Lease?.Identity
            ?? TaskExecutionContext.ForRun(meta.TaskPermitId, meta.RunId));
        var input = ParseInput(meta.InputJson);
        if (input == null)
        {
            meta.Status = RunStatuses.Error;
            meta.EndedAt = DateTime.UtcNow;
            meta.ErrorCode = ErrorCodes.INVALID_FORMAT;
            meta.ErrorMessage = "arena run input 为空或不合法";
            await _runStore.SetRunAsync(RunKinds.Arena, meta, ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
            await _runStore.AppendEventAsync(RunKinds.Arena, runId, "run",
                new { type = "error", errorCode = ErrorCodes.INVALID_FORMAT, errorMessage = meta.ErrorMessage },
                ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
            return;
        }

        meta.Status = RunStatuses.Running;
        meta.StartedAt = DateTime.UtcNow;
        await _runStore.SetRunAsync(RunKinds.Arena, meta, ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);

        // Emit runStart event
        await _runStore.AppendEventAsync(RunKinds.Arena, runId, "run",
            new { type = "runStart", runId },
            ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);

        using var scope = _scopeFactory.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<MongoDbContext>();
        var httpClientFactory = scope.ServiceProvider.GetRequiredService<IHttpClientFactory>();
        var ctxAccessor = scope.ServiceProvider.GetRequiredService<ILLMRequestContextAccessor>();
        var gateway = scope.ServiceProvider.GetRequiredService<PrdAgent.Core.LlmGateway.ILlmGateway>();

        // Check for cancel
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
        var monitor = Task.Run(async () =>
        {
            while (!cts.IsCancellationRequested)
            {
                try
                {
                    if (await _runStore.IsCancelRequestedAsync(RunKinds.Arena, runId, CancellationToken.None))
                    {
                        cts.Cancel();
                        break;
                    }
                }
                catch { /* ignore */ }
                try { await Task.Delay(200, cts.Token); }
                catch (OperationCanceledException) { break; }
            }
        }, CancellationToken.None);

        // Load attachments (shared across all slots)
        var llmAttachments = new List<LLMAttachment>();
        var battleAttachments = new List<ArenaBattleAttachment>();
        if (input.AttachmentIds.Count > 0)
        {
            try
            {
                var attachments = await db.Attachments
                    .Find(Builders<Attachment>.Filter.In(a => a.AttachmentId, input.AttachmentIds))
                    .ToListAsync(CancellationToken.None);

                foreach (var att in attachments)
                {
                    battleAttachments.Add(new ArenaBattleAttachment
                    {
                        AttachmentId = att.AttachmentId,
                        Url = att.Url,
                        FileName = att.FileName,
                        MimeType = att.MimeType,
                    });

                    // Download image for base64 (needed by Claude, also works for OpenAI)
                    try
                    {
                        using var imgClient = httpClientFactory.CreateClient();
                        var imgBytes = await imgClient.GetByteArrayAsync(att.Url, cts.Token);
                        var base64 = Convert.ToBase64String(imgBytes);
                        llmAttachments.Add(new LLMAttachment
                        {
                            Type = "image",
                            Url = att.Url,
                            MimeType = att.MimeType,
                            Base64Data = base64,
                        });
                    }
                    catch (OperationCanceledException) when (cts.IsCancellationRequested) { break; }
                    catch (Exception imgEx)
                    {
                        _logger.LogWarning(imgEx, "ArenaRunWorker failed to download attachment: {Url}", att.Url);
                        // Fall back to URL-only (works for OpenAI-compatible)
                        llmAttachments.Add(new LLMAttachment
                        {
                            Type = "image",
                            Url = att.Url,
                            MimeType = att.MimeType,
                        });
                    }
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "ArenaRunWorker failed to load attachments for run: {RunId}", runId);
            }
        }

        // Per-slot snapshot accumulators
        var slotTexts = new Dictionary<string, StringBuilder>();
        foreach (var slot in input.Slots)
            slotTexts[slot.SlotId] = new StringBuilder();

        var lastSnapshotAt = DateTime.UtcNow;
        var lastSnapshotSeq = 0L;

        // Process all slots in parallel
        var sem = new SemaphoreSlim(Math.Min(input.Slots.Count, 20), Math.Min(input.Slots.Count, 20));
        var tasks = new List<Task>();
        var successfulSlots = new System.Collections.Concurrent.ConcurrentDictionary<string, bool>();

        foreach (var slot in input.Slots)
        {
            tasks.Add(Task.Run(async () =>
            {
                await sem.WaitAsync(CancellationToken.None);
                try
                {
                    cts.Token.ThrowIfCancellationRequested();
                    successfulSlots[slot.SlotId] = await RunOneSlotAsync(runId, slot, input.Prompt, input.UserId, llmAttachments, db, gateway, ctxAccessor, slotTexts, cts.Token);
                }
                catch (OperationCanceledException) { /* expected on cancel */ }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "ArenaRunWorker slot failed: {RunId}/{SlotId}", runId, slot.SlotId);
                    try
                    {
                        await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
                            new { type = "modelError", slotId = slot.SlotId, errorCode = "LLM_ERROR", errorMessage = ex.Message },
                            ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
                    }
                    catch { /* ignore */ }
                }
                finally
                {
                    sem.Release();
                }
            }, CancellationToken.None));
        }

        try
        {
            await Task.WhenAll(tasks);
        }
        catch { /* individual errors already handled */ }
        finally
        {
            // 正常结束也释放轮询任务，避免结束后仍在读取消标志。
            await cts.CancelAsync();
            await monitor;
        }

        // Write final snapshot with all slot texts
        await WriteFinalSnapshotAsync(runId, slotTexts, input);

        // Final status
        var cancel = await _runStore.IsCancelRequestedAsync(RunKinds.Arena, runId, CancellationToken.None);
        if (cancel)
        {
            meta.CancelRequested = true;
            meta.Status = RunStatuses.Cancelled;
        }
        else
        {
            meta.Status = successfulSlots.Values.Any(x => x) ? RunStatuses.Done : RunStatuses.Error;
            if (meta.Status == RunStatuses.Error)
            {
                meta.ErrorCode = "ARENA_ALL_MODELS_FAILED";
                meta.ErrorMessage = "本次阵容均未完成回答，请查看各成员状态并修复模型配置后重试。";
            }
        }
        meta.EndedAt = DateTime.UtcNow;
        await _runStore.SetRunAsync(RunKinds.Arena, meta, ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);

        // runDone event
        await _runStore.AppendEventAsync(RunKinds.Arena, runId, "run",
            new { type = "runDone", runId, status = meta.Status },
            ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);

        // Save battle to MongoDB for history
        try
        {
            var battle = new ArenaBattle
            {
                UserId = input.UserId,
                Prompt = input.Prompt,
                GroupKey = input.GroupKey,
                Responses = input.Slots.Select(slot =>
                {
                    var text = slotTexts.TryGetValue(slot.SlotId, out var sb) ? sb.ToString() : "";
                    return new ArenaBattleResponse
                    {
                        SlotId = slot.SlotId,
                        Label = slot.Label,
                        PlatformId = slot.PlatformId,
                        ModelId = slot.ModelId,
                        Content = text,
                        Status = successfulSlots.GetValueOrDefault(slot.SlotId) ? "done" : "error",
                    };
                }).ToList(),
                Revealed = false,
                CreatedAt = DateTime.UtcNow,
                Attachments = battleAttachments,
            };
            await db.ArenaBattles.InsertOneAsync(battle, cancellationToken: CancellationToken.None);

            // Store battleId in run meta for frontend retrieval
            meta.InputJson = JsonSerializer.Serialize(new
            {
                prompt = input.Prompt,
                groupKey = input.GroupKey,
                userId = input.UserId,
                slots = input.Slots,
                battleId = battle.Id
            }, JsonOptions);
            await _runStore.SetRunAsync(RunKinds.Arena, meta, ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "ArenaRunWorker failed to save battle: {RunId}", runId);
        }
    }

    private async Task<bool> RunOneSlotAsync(
        string runId,
        ArenaSlotInput slot,
        string prompt,
        string userId,
        List<LLMAttachment> llmAttachments,
        MongoDbContext db,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        ILLMRequestContextAccessor ctxAccessor,
        Dictionary<string, StringBuilder> slotTexts,
        CancellationToken ct)
    {
        // 再读只读目录，处理排队期间的停用/撤权；真正线路仅在 Gateway 发送时解析。
        var references = new BusinessModelReferenceService(gateway);
        var options = await references.GetOptionsAsync(AppCallerRegistry.Desktop.Arena.BattleChat, ModelTypes.Chat, ct);
        var reference = BusinessModelReferenceService.Resolve(options, slot.LogicalModelId, slot.PlatformId, slot.ModelId);
        if (!reference.Success)
        {
            await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
                new { type = "modelError", slotId = slot.SlotId, errorCode = "MODEL_REFERENCE_UNAVAILABLE", errorMessage = reference.Reason },
                ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
            return false;
        }

        // 设置 LLM 请求上下文（确保 AppCallerCode 不为空，日志可追溯）
        using var _ = ctxAccessor.BeginScope(new LlmRequestContext(
            RequestId: Guid.NewGuid().ToString("N"),
            GroupId: null,
            SessionId: null,
            UserId: userId,
            ViewRole: null,
            DocumentChars: null,
            DocumentHash: null,
            SystemPromptRedacted: "[ARENA]",
            RequestType: "reasoning",
            AppCallerCode: "prd-agent.arena.battle::chat",
            ModelResolutionType: ModelResolutionType.LogicalModel));

        ILLMClient client = gateway.CreateClient(
            AppCallerRegistry.Desktop.Arena.BattleChat,
            ModelTypes.Chat,
            maxTokens: 4096,
            temperature: 0.2,
            expectedModel: reference.PublicId);

        // Emit modelStart
        var startedAt = DateTime.UtcNow;
        await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
            new { type = "modelStart", slotId = slot.SlotId },
            ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);

        var messages = new List<LLMMessage>
        {
            new()
            {
                Role = "user",
                Content = prompt,
                Attachments = llmAttachments.Count > 0 ? new List<LLMAttachment>(llmAttachments) : null,
            }
        };
        var sb = slotTexts[slot.SlotId];
        var sawFirstDelta = false;

        try
        {
            await foreach (var chunk in client.StreamGenerateAsync("", messages, false, CancellationToken.None))
            {
                if (ct.IsCancellationRequested) break;

                // thinking / reasoning tokens (DeepSeek, QwQ, etc.)
                if (chunk.Type == "thinking" && !string.IsNullOrEmpty(chunk.Content))
                {
                    if (!sawFirstDelta)
                    {
                        sawFirstDelta = true;
                        var ttftMs = (long)(DateTime.UtcNow - startedAt).TotalMilliseconds;
                        await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
                            new { type = "firstToken", slotId = slot.SlotId, ttftMs },
                            ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
                    }

                    await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
                        new { type = "thinking", slotId = slot.SlotId, content = chunk.Content },
                        ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
                }

                if (chunk.Type == "delta" && !string.IsNullOrEmpty(chunk.Content))
                {
                    if (!sawFirstDelta)
                    {
                        sawFirstDelta = true;
                        var ttftMs = (long)(DateTime.UtcNow - startedAt).TotalMilliseconds;
                        await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
                            new { type = "firstToken", slotId = slot.SlotId, ttftMs },
                            ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
                    }

                    sb.Append(chunk.Content);

                    await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
                        new { type = "delta", slotId = slot.SlotId, content = chunk.Content },
                        ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
                }

                if (chunk.Type == "error")
                {
                    throw new InvalidOperationException(chunk.ErrorMessage ?? "LLM_ERROR");
                }

                if (chunk.Type == "done")
                {
                    continue; // let iterator finish naturally
                }
            }
        }
        catch (OperationCanceledException)
        {
            // cancel requested
            await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
                new { type = "modelError", slotId = slot.SlotId, errorCode = "CANCELLED", errorMessage = "请求已被取消" },
                ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
            return false;
        }
        catch (Exception ex)
        {
            await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
                new { type = "modelError", slotId = slot.SlotId, errorCode = "LLM_ERROR", errorMessage = ex.Message },
                ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
            return false;
        }

        if (string.IsNullOrWhiteSpace(sb.ToString()))
        {
            await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
                new { type = "modelError", slotId = slot.SlotId, errorCode = "EMPTY_RESPONSE", errorMessage = "模型未返回回答，请稍后重试或检查模型线路。" },
                ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
            return false;
        }
        var totalMs = (long)(DateTime.UtcNow - startedAt).TotalMilliseconds;
        var ttftFinal = sawFirstDelta ? (long?)null : totalMs;

        await _runStore.AppendEventAsync(RunKinds.Arena, runId, "model",
            new { type = "modelDone", slotId = slot.SlotId, totalMs, ttftMs = ttftFinal },
            ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
        return true;
    }

    private async Task WriteFinalSnapshotAsync(string runId, Dictionary<string, StringBuilder> slotTexts, ArenaRunInput input)
    {
        try
        {
            var slotSnapshots = input.Slots.Select(s => new
            {
                slotId = s.SlotId,
                label = s.Label,
                labelIndex = s.LabelIndex,
                content = slotTexts.TryGetValue(s.SlotId, out var sb) ? sb.ToString() : ""
            }).ToList();

            var snapshotJson = JsonSerializer.Serialize(new
            {
                type = "arenaSnapshot",
                slots = slotSnapshots,
                prompt = input.Prompt,
                groupKey = input.GroupKey
            }, JsonOptions);

            var meta = await _runStore.GetRunAsync(RunKinds.Arena, runId, CancellationToken.None);
            var seq = meta?.LastSeq ?? 0;

            await _runStore.SetSnapshotAsync(RunKinds.Arena, runId,
                new RunSnapshot { Seq = seq, SnapshotJson = snapshotJson, UpdatedAt = DateTime.UtcNow },
                ttl: TimeSpan.FromHours(24), ct: CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "ArenaRunWorker failed to write snapshot: {RunId}", runId);
        }
    }
}
