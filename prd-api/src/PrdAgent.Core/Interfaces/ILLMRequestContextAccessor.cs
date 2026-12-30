using PrdAgent.Core.Models;

namespace PrdAgent.Core.Interfaces;

public record LlmRequestContext(
    string RequestId,
    string? GroupId,
    string? SessionId,
    string? UserId,
    string? ViewRole,
    int? DocumentChars,
    string? DocumentHash,
    string? SystemPromptRedacted,
    string? RequestType = null,
    string? AppCallerCode = null,
    string? PlatformId = null,
    string? PlatformName = null,
    /// <summary>模型解析类型（0=直连单模型, 1=默认模型池, 2=专属模型池）</summary>
    ModelResolutionType? ModelResolutionType = null,
    string? ModelGroupId = null,
    string? ModelGroupName = null,
    /// <summary>
    /// 网关传输路径观测标记（S2）：http / direct / admin-probe。
    /// 仅真实直连路径需要显式设置 direct；网关路径由各自的日志构建点权威标注，不依赖此字段。
    /// </summary>
    string? GatewayTransport = null,
    /// <summary>
    /// 内部健康探针标记：探针必须走真实网关链路，但日志和发布 gate 需要把它与用户流量区分开。
    /// </summary>
    bool? IsHealthProbe = null,
    /// <summary>
    /// MAP 业务运行 ID。用于把 GW 请求日志反查到 chat/image/video/asr 等业务 run。
    /// </summary>
    string? RunId = null,
    /// <summary>由服务端会话或 service key 解析，禁止相信请求自报值。</summary>
    string? TenantId = null,
    string? TeamId = null,
    string? ServiceKeyId = null,
    string? ClientCode = null,
    string? Environment = null,
    string? ServiceKeyPrefix = null,
    /// <summary>
    /// 业务 Run 已持久化的逻辑模型公开标识。只要 <see cref="ModelResolutionType"/> 为
    /// <c>LogicalModel</c>，执行层就必须使用该稳定身份进入独立 Gateway，禁止重新猜测或退回旧模型池。
    /// </summary>
    string? LogicalModelPublicId = null,
    /// <summary>一次用户动作或异步任务的稳定关联 ID。</summary>
    string? LogicalRequestId = null,
    /// <summary>供应商异步任务 ID。</summary>
    string? ProviderTaskId = null,
    /// <summary>
    /// 本次生图显式指定的水印配置 id（来自已校验归属的业务 run）。null = 沿用账号给应用绑定的那套；
    /// <see cref="WatermarkSelection.None"/> = 明确不打水印。
    /// </summary>
    string? WatermarkConfigId = null,
    string? TaskPermitId = null,
    string? ExecutionOrigin = null,
    string? TriggerCredentialId = null,
    string? TriggerActorUserId = null,
    string? SourceDeployment = null,
    string? SourceTask = null,
    string? SourceSystem = null,
    string? TaskLeaseRunId = null,
    string? TaskLeaseOwnerHash = null,
    long? TaskLeaseFence = null,
    /// <summary>调用方显式授权在点名模型已退场/无可用线路时，仅在同 ModelType 内自动回退到推荐/默认模型。</summary>
    bool AllowVersionFallback = false,
    /// <summary>运行时签发许可（如 task-sidecar runtime grant）强制禁止一切版本回退（含管理员配置的继任回退与 auto 回退）。</summary>
    bool ForbidVersionFallback = false);

public interface ILLMRequestContextAccessor
{
    LlmRequestContext? Current { get; }
    IDisposable BeginScope(LlmRequestContext context);
}
