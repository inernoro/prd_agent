using PrdAgent.Core.Security;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.LLM;

namespace PrdAgent.Infrastructure.LlmGateway;

public partial class LlmGateway
{
    /// <summary>非流式原生响应「先校验再交付」的缓冲上界；超过就如实失败，不悄悄退回裸转发。</summary>
    private const int MaxBufferedNativeResponseBytes = 32 * 1024 * 1024;

    internal static bool SupportsNativeResponsesRoute(bool isExchange, string? protocol, string? platformType, string? endpointPath)
        => !isExchange
            && NormalizeAdapterKey(string.IsNullOrWhiteSpace(protocol) ? platformType : protocol) == "openai"
            && (string.IsNullOrWhiteSpace(endpointPath) || endpointPath.TrimEnd('/') == "/v1/responses");

    private static HttpRequestMessage CreateNativeResponsesMessage(
        string endpoint, JsonObject body, ModelResolutionResult resolved)
    {
        var message = new HttpRequestMessage(HttpMethod.Post, endpoint)
        {
            Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json"),
        };
        SetAuthHeader(message, GetDefaultAuthSchemeForResolution(resolved) ?? "Bearer", resolved.ApiKey!);
        ApplyRequiredProviderHeaders(message, resolved);
        return message;
    }

    public async Task<GatewayRawResponse> SendNativeResponsesWithResolutionAsync(
        GatewayRawRequest request,
        GatewayModelResolution resolution,
        Func<GatewayNativeResponseChunk, CancellationToken, Task> write,
        Func<GatewayNativeAdmissionContext, CancellationToken, Task<GatewayRawResponse?>>? admit = null,
        CancellationToken ct = default)
    {
        if (!TryValidateAppCaller(request.AppCallerCode, request.ModelType, out var callerError))
            return GatewayRawResponse.Fail(InvalidAppCallerErrorCode, callerError, 400);
        if (!resolution.Success || string.IsNullOrWhiteSpace(resolution.ActualModel)
            || string.IsNullOrWhiteSpace(resolution.ApiKey) || !Uri.TryCreate(resolution.ApiUrl, UriKind.Absolute, out _))
            return GatewayRawResponse.Fail("MODEL_NOT_FOUND", resolution.ErrorMessage ?? "指定模型不可用", 404);
        if (ValidateNativeResponsesBody(request.RequestBody) is { } bodyError) return bodyError;
        if (!string.Equals(request.HttpMethod, "POST", StringComparison.Ordinal)
            || request.EndpointPath != "/v1/responses" || request.IsMultipart || request.ExtraHeaders is { Count: > 0 })
            return GatewayRawResponse.Fail("NATIVE_RESPONSES_REQUEST_INVALID", "原生 Responses 请求形态不受支持", 400);
        if (!SupportsNativeResponsesRoute(resolution.IsExchange, resolution.Protocol, resolution.PlatformType, resolution.OfferingEndpointPath))
            return GatewayRawResponse.Fail("NATIVE_RESPONSES_PROTOCOL_UNSUPPORTED", "指定上游未提供原生 Responses 协议", 400);
        // PinnedModelId 支持登记记录 Id 或模型名；由唯一一次 resolver 校验，不能与物理模型名再次比较。
        if ((!string.IsNullOrWhiteSpace(request.PinnedPlatformId) && request.PinnedPlatformId != resolution.ActualPlatformId)
            || (!string.IsNullOrWhiteSpace(request.RequiredLogicalModelPublicId)
                && !GatewayLogicalModelIdentity.Accepts(request.RequiredLogicalModelPublicId, resolution.LogicalModelPublicId, resolution.AcceptedModelAliases)))
            return GatewayRawResponse.Fail("NATIVE_RESPONSES_TARGET_MISMATCH", "指定模型与解析结果不一致", 409);

        var resolved = RestoreRawResolution(resolution);
        var body = request.RequestBody!.DeepClone().AsObject();
        body["model"] = resolution.ActualModel;
        if (TryBuildRawCapabilityFailure(request, resolved, body, out var capabilityError)) return capabilityError!;
        // Raw 通道原来用于图像等接口；原生 Responses 还必须遵守工具和推理能力门。
        var strict = IsStrictParameterPolicy(request.Context);
        if (RequestHasTools(body) && CapabilityRejected(resolved.SupportsFunctionCalling, strict))
            return GatewayRawResponse.Fail("FUNCTION_CALLING_UNVERIFIED", "指定模型的工具调用能力不可用或未经确认", 400);
        if (body["reasoning"] is not null && CapabilityRejected(resolved.SupportsThinking, strict))
            return GatewayRawResponse.Fail("THINKING_UNVERIFIED", "指定模型的推理能力不可用或未经确认", 400);
        // 只沿用登记的模型技术上限，使用 Responses 自己的字段；不新增执行器消费上限。
        if (resolution.MaxTokens is > 0)
        {
            if (body["max_output_tokens"] is null)
                body["max_output_tokens"] = resolution.MaxTokens.Value;
            else if (TryReadInt(body["max_output_tokens"]!, out var requested) && requested > resolution.MaxTokens.Value)
                body["max_output_tokens"] = resolution.MaxTokens.Value;
        }
        var endpoint = BuildEndpointFromPath(resolution.ApiUrl!, "/v1/responses");
        using var message = CreateNativeResponsesMessage(endpoint, body, resolved);
        ApplyOpenRouterAttribution(message, resolution.ApiUrl, request.AppCallerCode);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(request.TimeoutSeconds));
        var started = DateTime.UtcNow;
        var transport = request.Context?.GatewayTransport ?? GatewayTransports.Http;
        var attempts = BuildProviderAttempts(resolution, transport);
        var logId = await StartRawLogAsync(request, resolution, endpoint, body.ToJsonString(), started, CancellationToken.None);
        GatewayProviderConcurrencyLease? lease = null;
        var outcome = GatewayRawResponse.Fail("NATIVE_RESPONSES_OUTCOME_UNKNOWN", "上游响应未完整结束", 502);
        var auditBody = "{}";
        NativeResponsesAuditObserver? observer = null;
        Dictionary<string, string>? responseHeaders = null;
        var reachedProvider = false;
        try
        {
            var admission = await AcquireProviderConcurrencyAsync(request.Context?.TenantId, resolved, request.TimeoutSeconds, deadline.Token);
            if (!admission.Allowed)
            {
                outcome = GatewayRawResponse.Fail(admission.ErrorCode, ProviderAdmissionMessage(admission.ErrorCode), 429);
                return outcome;
            }
            lease = admission.Lease;
            // 运行时授权次数在全部本地校验和供应商并发/速率准入通过后才扣减，
            // 但仍严格早于任何上游发送。瞬时 429 和所有本地拒绝都不消耗任务额度。
            var effectiveMaxOutputTokens = body["max_output_tokens"] is { } maxOutputNode
                                           && TryReadInt(maxOutputNode, out var maxOutput)
                                           && maxOutput > 0
                ? maxOutput
                : 0;
            var finalBody = body.ToJsonString();
            if (admit is not null && await admit(
                    new GatewayNativeAdmissionContext(
                        request.Context?.RequestId ?? string.Empty,
                        Encoding.UTF8.GetByteCount(finalBody),
                        effectiveMaxOutputTokens,
                        resolution.LogicalModelPublicId ?? string.Empty,
                        resolution.ActualPlatformName ?? resolution.ActualPlatformId ?? string.Empty,
                        resolution.ActualModel ?? string.Empty,
                        resolution.OfferingId, resolution.Protocol ?? resolution.PlatformType),
                    deadline.Token) is { } admissionError)
            {
                outcome = admissionError;
                return outcome;
            }
            _invocationAuthority?.AssertAuthorized(request.AppCallerCode, request.Context);
            using var outboundClients = new UpstreamProxyClientScope(_httpClientFactory, IsExternalTenant(request.Context?.TenantId));
            var client = outboundClients.Get(resolved, 0);
            // 本次 deadline 管理完整请求；不使用 HttpClient 的默认 100 秒截断原生长流。
            if (_invocationAuthority is not null) await _invocationAuthority.AssertCurrentAsync(request.AppCallerCode, request.Context, deadline.Token);
            MarkLastSendAttemptReachedProvider(attempts);
            reachedProvider = true;
            using var response = await client.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
            var status = (int)response.StatusCode;
            var contentType = response.Content.Headers.ContentType?.ToString() ?? "application/json";
            responseHeaders = LlmCostEvidence.BuildSafeResponseHeaders(response, contentType);
            var wantsStream = body["stream"] is JsonValue streamValue && streamValue.TryGetValue<bool>(out var streaming) && streaming;
            var isStream = contentType.StartsWith("text/event-stream", StringComparison.OrdinalIgnoreCase);
            observer = new NativeResponsesAuditObserver(isStream);
            // 非流式成功响应先读完再交付（Codex P1，2026-09-15）：上游 200 却缺终态
            // response.completed、或内容类型与请求的 stream 不符时，以前是**先把 body 转发出去**
            // 再判定失败，此时 Response.HasStarted 已为真，合成的 502 被吞掉，调用方看到的是一次
            // 干净的 200 加一段残缺输出，只有内部账目知道它失败了（判据与接线纪律 形状 10：
            // 静默降级，把可诊断的失败变成不可诊断的）。先缓冲就还没写过响应头，端点得以如实发 502。
            // 流式收不回已发的 200，改由端点在流尾可观测地终止（写 error 事件并中断连接）。
            var buffered = !wantsStream && response.IsSuccessStatusCode ? new MemoryStream() : null;
            if (buffered == null) await write(new(status, contentType, ReadOnlyMemory<byte>.Empty), deadline.Token);
            await using var stream = await response.Content.ReadAsStreamAsync(deadline.Token);
            var buffer = new byte[16 * 1024];
            var first = true;
            var overflowed = false;
            while (true)
            {
                var count = await stream.ReadAsync(buffer, deadline.Token);
                if (count == 0) break;
                if (first) { first = false; if (logId != null) _logWriter?.MarkFirstByte(logId, DateTime.UtcNow); }
                if (buffered != null)
                {
                    // 缓冲要有上界，否则「先校验再交付」自己就成了内存洞。
                    if (buffered.Length + count > MaxBufferedNativeResponseBytes) { overflowed = true; break; }
                    buffered.Write(buffer, 0, count);
                }
                else
                {
                    // 原始字节先交付；旁路观测不得改变事件、ID、分片及多轮内容。
                    await write(new(status, contentType, buffer.AsMemory(0, count)), deadline.Token);
                    observer.Append(buffer.AsSpan(0, count));
                }
            }
            if (overflowed)
            {
                outcome = GatewayRawResponse.Fail(
                    "NATIVE_RESPONSES_BODY_TOO_LARGE",
                    "上游非流式响应超出可校验上限，请改用流式",
                    502);
                return outcome;
            }
            // 缓冲路径直接按手里这份完整 body 判定，不走观测器的逐字累积：
            // 那一层有自己的 4 MiB 字符上限，而缓冲接受到 32 MiB——两个上限不一致时，
            // 中间那一档「在承诺范围内的合法响应」会因为观测器溢出而被判成 Completed=false，
            // 于是一次成功的调用被退成 502 OUTCOME_UNKNOWN（形状 6：判据读的不是真正生效的那份值）。
            if (buffered != null) observer.ObserveBufferedBody(buffered.GetBuffer().AsSpan(0, (int)buffered.Length));
            else observer.Complete();
            auditBody = observer.AuditBody;
            var successful = response.IsSuccessStatusCode && observer.Completed && wantsStream == isStream;
            var usage = ToGatewayTokenUsage(RawGatewayUsageParser.Parse(auditBody));
            // 缓冲路径只在校验通过后交付；不通过就一个字节都不发，让调用方发结构化错误。
            if (buffered != null && successful)
            {
                await write(new(status, contentType, ReadOnlyMemory<byte>.Empty), deadline.Token);
                await write(new(status, contentType, buffered.ToArray()), deadline.Token);
            }
            // 仅从网关已提取的终态 error 分类。保留原生响应和 HTTP 状态，内部尝试记录
            // 不再把明确的额度拒绝压成通用错误，否则 403 会误进永久隔离。
            var billing = response.IsSuccessStatusCode ? null : GatewayBillingFailure.Classify(status, auditBody);
            outcome = new GatewayRawResponse
            {
                Success = successful,
                StatusCode = successful ? status : response.IsSuccessStatusCode ? 502 : status,
                ErrorCode = successful ? null : response.IsSuccessStatusCode ? "NATIVE_RESPONSES_OUTCOME_UNKNOWN"
                    : billing?.Code ?? "NATIVE_RESPONSES_UPSTREAM_FAILED",
                ErrorMessage = successful ? null : billing?.UserMessage ?? "上游未返回完整成功结果，请检查本次任务记录",
                Resolution = resolution,
                TokenUsage = usage,
                LogId = logId,
                DurationMs = (long)(DateTime.UtcNow - started).TotalMilliseconds,
            };
            return outcome;
        }
        catch (TaskExecutionAdmissionException task)
        {
            // 只有本进程已确认尚未发出请求的拒绝，才允许结算方释放金额预占。
            outcome = !reachedProvider
                ? new GatewayResponseRejectedBeforeSend
                {
                    Success = false, ErrorCode = task.Code, ErrorMessage = task.Message, StatusCode = task.StatusCode,
                }
                : GatewayRawResponse.Fail(task.Code, task.Message, task.StatusCode);
            return outcome;
        }
        catch (OperationCanceledException)
        {
            outcome = GatewayRawResponse.Fail(ct.IsCancellationRequested ? "GATEWAY_REQUEST_CANCELLED" : "NATIVE_RESPONSES_TIMEOUT",
                "请求已取消或超过执行时限", ct.IsCancellationRequested ? 409 : 504);
            return outcome;
        }
        catch (Exception)
        {
            // 不把可能含上游凭据或底层地址的异常文本返回给调用方。
            outcome = GatewayRawResponse.Fail("NATIVE_RESPONSES_TRANSPORT_FAILED", "上游传输中断，请检查本次任务记录", 502);
            return outcome;
        }
        finally
        {
            if (observer is not null) auditBody = observer.AuditBody;
            var duration = (long)(DateTime.UtcNow - started).TotalMilliseconds;
            CompleteLastSendAttempt(attempts, outcome.StatusCode, duration, outcome.ErrorCode,
                billing: GatewayBillingFailure.FromCode(outcome.ErrorCode));
            await FinishRawLogAsync(logId, outcome.StatusCode, auditBody, duration, resolved, request, transport,
                CancellationToken.None, attempts, responseHeaders);
            if (lease is not null) await lease.DisposeAsync();
            if (reachedProvider && HasTrackedHealthRoute(resolved))
            {
                try
                {
                    if (outcome.Success) await _modelResolver.RecordSuccessAsync(resolved, CancellationToken.None);
                    else if (!ct.IsCancellationRequested)
                        await RecordRawProviderFailureAsync(resolved, outcome.StatusCode,
                            auditBody == "{}" ? outcome.ErrorCode : auditBody, request, CancellationToken.None);
                }
                catch { /* 健康投影失败不能改变已返回的原生结果或审计结算。 */ }
            }
        }
    }

    private static GatewayTokenUsage? ToGatewayTokenUsage(RawGatewayUsage usage)
        => usage.InputTokens is not null
           || usage.OutputTokens is not null
           || usage.ReasoningTokens is not null
           || usage.CacheReadInputTokens is not null
           || usage.CacheCreationInputTokens is not null
            ? new GatewayTokenUsage
            {
                InputTokens = usage.InputTokens,
                OutputTokens = usage.OutputTokens,
                ReasoningTokens = usage.ReasoningTokens,
                CacheReadInputTokens = usage.CacheReadInputTokens,
                CacheCreationInputTokens = usage.CacheCreationInputTokens,
                CacheCreationCountedInsideInput = usage.CacheCreationCountedInsideInput,
                Source = "response_body",
            }
            : null;

    public static GatewayRawResponse? ValidateNativeResponsesBody(JsonObject? body)
    {
        if (body is null || body["store"] is not JsonValue store || !store.TryGetValue<bool>(out var stored) || stored
            || body["previous_response_id"] is not null || body["conversation"] is not null
            || HasStoredResponseItemReference(body["input"]))
            return GatewayRawResponse.Fail("NATIVE_RESPONSES_STATELESS_REQUIRED", "请使用 store:false 和完整输入历史，不支持服务器上下文引用", 400);
        if (body["input"] is not (JsonArray or JsonValue)
            || (body["input"] is JsonValue input && !input.TryGetValue<string>(out _)))
            return GatewayRawResponse.Fail("NATIVE_RESPONSES_INPUT_REQUIRED", "原生 Responses 请求需要完整输入历史", 400);
        if (body["stream"] is not null && (body["stream"] is not JsonValue stream || !stream.TryGetValue<bool>(out _)))
            return GatewayRawResponse.Fail("NATIVE_RESPONSES_STREAM_INVALID", "stream 必须是布尔值", 400);
        return null;
    }

    private static bool HasStoredResponseItemReference(JsonNode? node)
        => node is JsonObject obj
            ? (obj["type"] is JsonValue type && type.TryGetValue<string>(out var name) && name == "item_reference")
                || obj.Any(x => HasStoredResponseItemReference(x.Value))
            : node is JsonArray array && array.Any(HasStoredResponseItemReference);

    // 只用于既有日志/费用结算的旁路观察，不生成、修改或重放任何协议事件。
    private sealed class NativeResponsesAuditObserver(bool streaming)
    {
        private const int MaxAuditEventChars = 4 * 1024 * 1024;
        private readonly Decoder _decoder = Encoding.UTF8.GetDecoder();
        private readonly StringBuilder _line = new();
        private readonly StringBuilder _data = new();
        private bool _overflow;
        public bool Completed { get; private set; }
        public string AuditBody { get; private set; } = "{}";

        public void Append(ReadOnlySpan<byte> bytes)
        {
            var chars = new char[Encoding.UTF8.GetMaxCharCount(bytes.Length)];
            var count = _decoder.GetChars(bytes, chars, false);
            for (var i = 0; i < count; i++)
            {
                var c = chars[i];
                if (streaming && c == '\n') { ConsumeLine(); continue; }
                if (_line.Length < MaxAuditEventChars) _line.Append(c);
                else _overflow = true;
            }
        }

        /// <summary>非流式缓冲路径：整份 body 都在手里，直接解析，不受逐字累积的字符上限约束。</summary>
        public void ObserveBufferedBody(ReadOnlySpan<byte> body) =>
            Observe(Encoding.UTF8.GetString(body), false);

        public void Complete()
        {
            if (streaming) { ConsumeLine(); ConsumeEvent(); }
            else if (!_overflow) Observe(_line.ToString(), false);
        }

        private void ConsumeLine()
        {
            var line = _line.ToString().TrimEnd('\r');
            _line.Clear();
            if (line.Length == 0) { ConsumeEvent(); return; }
            if (!line.StartsWith("data:", StringComparison.Ordinal)) return;
            if (_data.Length + line.Length > MaxAuditEventChars) { _overflow = true; return; }
            if (_data.Length > 0) _data.Append('\n');
            _data.Append(line.AsSpan(5).TrimStart(' '));
        }

        private void ConsumeEvent()
        {
            if (!_overflow && _data.Length > 0) Observe(_data.ToString(), true);
            _data.Clear();
            _overflow = false;
        }

        private void Observe(string json, bool isEvent)
        {
            try
            {
                if (JsonNode.Parse(json) is not JsonObject root) return;
                var type = root["type"]?.GetValue<string>();
                if (isEvent && type is not ("response.completed" or "response.failed" or "response.incomplete" or "error")) return;
                var response = isEvent ? root["response"] as JsonObject : root;
                Completed = response?["status"]?.GetValue<string>() == "completed" && (!isEvent || type == "response.completed");
                AuditBody = new JsonObject
                {
                    ["_gateway_audit"] = "native-responses-terminal-usage",
                    ["id"] = response?["id"]?.DeepClone(),
                    ["model"] = response?["model"]?.DeepClone(),
                    ["status"] = response?["status"]?.DeepClone(),
                    ["usage"] = response?["usage"]?.DeepClone(),
                    ["service_tier"] = response?["service_tier"]?.DeepClone(),
                    ["error"] = response?["error"]?.DeepClone() ?? root["error"]?.DeepClone(),
                }.ToJsonString();
            }
            catch (JsonException) { }
            catch (InvalidOperationException) { }
        }
    }
}

/// <summary>仅由物理发送实现产生的事实：已明确拒绝，且本次没有上游发送。线上错误码保持原值。</summary>
public sealed class GatewayResponseRejectedBeforeSend : GatewayRawResponse { }

/// <summary>跨全部候选确认没有发送的流式拒绝；不能从错误文本或供应商响应推断。</summary>
public sealed class GatewayStreamRejectedBeforeSend : GatewayStreamChunk { }

public sealed class GatewaySendRejectedBeforeSend : GatewayResponse { }
