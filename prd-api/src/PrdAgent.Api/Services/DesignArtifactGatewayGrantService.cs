using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Security;
using System.Security.Cryptography;
using System.Reflection;
using System.Text;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Diagnostics;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Security;

namespace PrdAgent.Api.Services;

public sealed record DesignArtifactGatewayGrant(
    string Id,
    string BaseUrl,
    string ApiKey,
    string Model,
    string AppCallerCode,
    DateTime ExpiresAt);

public sealed record DesignArtifactGatewayGrantUsage(
    int CallCount,
    string? Model,
    string? Platform);

public interface IDesignArtifactGatewayGrantService
{
    Task<DesignArtifactGatewayGrant> IssueAsync(DesignArtifactRun run, DateTime expiresAt, CancellationToken ct);
    Task<DesignArtifactGatewayGrantUsage> ObserveAsync(string grantId, DesignArtifactRun run, CancellationToken ct);
    Task RevokeAsync(string grantId, CancellationToken ct);
}

/// <summary>
/// 为 OpenDesign 的单次任务签发短期 LLMGW 凭据。明文只返回给当前执行调用栈；Mongo 只保存哈希，
/// 网关再从记录恢复 run、user、appCaller 和冻结模型策略，设计容器拿到 key 也不能扩大权限。
/// </summary>
public sealed class DesignArtifactGatewayGrantService : IDesignArtifactGatewayGrantService
{
    private const int MaxCallsPerRun = 256;
    private readonly LlmGatewayDataContext _gateway;
    private readonly MongoDbContext _map;
    private readonly IConfiguration _configuration;
    private readonly IHostEnvironment _environment;
    private readonly ITaskExecutionAuthorizer _taskAuthorizer;

    public DesignArtifactGatewayGrantService(
        LlmGatewayDataContext gateway,
        MongoDbContext map,
        IConfiguration configuration,
        IHostEnvironment environment,
        ITaskExecutionAuthorizer taskAuthorizer)
    {
        _gateway = gateway;
        _map = map;
        _configuration = configuration;
        _environment = environment;
        _taskAuthorizer = taskAuthorizer;
    }

    public async Task<DesignArtifactGatewayGrant> IssueAsync(
        DesignArtifactRun run,
        DateTime expiresAt,
        CancellationToken ct)
    {
        var baseUrl = (_configuration["LlmGateway:ServeBaseUrl"] ?? string.Empty).Trim().TrimEnd('/');
        if (!Uri.TryCreate(baseUrl, UriKind.Absolute, out var parsed)
            || parsed.Scheme is not ("http" or "https"))
            throw new InvalidOperationException("设计模型网关地址未配置，无法启动 OpenDesign 任务");

        var selection = DesignArtifactModelSelection.ForRun(run, _configuration);
        var model = selection.ForDirectGatewayClient();
        if (string.IsNullOrWhiteSpace(model))
            throw new InvalidOperationException("当前设计任务没有冻结可用的逻辑模型，无法启动 OpenDesign 任务");

        var policy = selection.Policy;
        var caller = CallerFor(run);
        if (string.IsNullOrWhiteSpace(run.TaskPermitId))
            throw new TaskExecutionAdmissionException("TASK_EXECUTION_NOT_ADMITTED",
                "本次设计任务没有获得执行许可，已停止模型调用；请重新明确提交操作。");
        using var taskExecutionScope = TaskExecutionContext.Enter(TaskExecutionContext.ForRun(run.TaskPermitId, run.Id));
        if (caller == AppCallerRegistry.Admin.WebHosting.QuickCreationGenerate
            && TaskExecutionContext.Current?.Lease is { } currentLease)
            await UpgradeQueuedCallerAsync(_gateway.Database, _configuration, run, currentLease, ct);
        using var admissionRequest = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl}/gw/v1/responses");
        await _taskAuthorizer.AuthorizeOutboundAsync(admissionRequest, caller, new GatewayRequestContext
        {
            RunId = run.Id,
            SessionId = run.Id,
            UserId = run.UserId,
        }, ct);

        var keyBytes = RandomNumberGenerator.GetBytes(32);
        var plainKey = "gwrg_" + Convert.ToBase64String(keyBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(plainKey))).ToLowerInvariant();
        var id = Guid.NewGuid().ToString("N");
        var now = DateTime.UtcNow;
        var record = new GatewayRuntimeGrantRecord
        {
            Id = id,
            TenantId = _configuration["LlmGateway:InternalTenantId"]?.Trim() is { Length: > 0 } tenantId
                ? tenantId
                : GatewayTenantDefaults.InternalTenantId,
            // 运行日志里只允许出现哈希前缀，绝不保存或展示明文 key 的任何片段。
            KeyPrefix = hash[..12],
            KeyHash = hash,
            RunId = run.Id,
            TaskPermitId = run.TaskPermitId,
            TaskLeaseRunId = TaskExecutionContext.Current!.Lease!.RunId,
            TaskLeaseOwnerHash = PrdAgent.Infrastructure.Security.TaskExecutionCoordinator.OwnerHash(TaskExecutionContext.Current.Lease.OwnerToken),
            TaskLeaseFence = TaskExecutionContext.Current.Lease.Fence,
            UserId = run.UserId,
            AppCallerCode = caller,
            ModelType = run.WorkflowSource == null ? null : WorkflowWebpageDesignService.RouteFor(run.WorkflowSource.NodeType).ModelType,
            Environment = NormalizeEnvironment(_environment.EnvironmentName),
            Model = model,
            ModelPoolId = selection.ModelPoolId,
            PinnedPlatformId = policy?.PinnedPlatformId,
            PinnedModelId = policy?.PinnedModelId,
            Temperature = policy?.Temperature,
            TopP = policy?.TopP,
            ReasoningMode = policy?.ReasoningMode,
            ReasoningEffort = policy?.ReasoningEffort,
            OutputTokenMode = policy?.OutputTokenMode,
            RequireDeclaredParameters = policy?.RequireDeclaredParameters == true,
            MaxCalls = MaxCallsPerRun,
            ExpiresAt = expiresAt,
            CreatedAt = now,
        };
        await _gateway.Database.GetCollection<GatewayRuntimeGrantRecord>("llmgw_runtime_grants")
            .InsertOneAsync(record, cancellationToken: ct);
        return new(id, $"{baseUrl}/gw/v1", plainKey, model, caller, expiresAt);
    }

    public async Task<DesignArtifactGatewayGrantUsage> ObserveAsync(
        string grantId,
        DesignArtifactRun run,
        CancellationToken ct)
    {
        var grant = await _gateway.Database.GetCollection<GatewayRuntimeGrantRecord>("llmgw_runtime_grants")
            .Find(x => x.Id == grantId && x.RunId == run.Id && x.UserId == run.UserId)
            .FirstOrDefaultAsync(ct);
        var callCount = Math.Max(0, grant?.CallCount ?? 0);
        if (callCount > 0)
        {
            await _map.DesignArtifactRuns.UpdateOneAsync(
                item => item.DeploymentSlug == DeploymentScope.Current && item.Id == run.Id,
                Builders<DesignArtifactRun>.Update.Max(item => item.RuntimeModelCallCount, callCount),
                cancellationToken: ct);
        }

        var caller = CallerFor(run);
        var latest = await _gateway.LlmRequestLogs
            .Find(item => item.ServiceKeyId == grantId
                          && item.RunId == run.Id
                          && item.UserId == run.UserId
                          && item.SourceSystem == "map"
                          && item.AppCallerCode == caller
                          && item.Model != "")
            .SortByDescending(item => item.StartedAt)
            .FirstOrDefaultAsync(ct);
        return new DesignArtifactGatewayGrantUsage(
            callCount,
            latest?.Model,
            latest?.PlatformName ?? latest?.Provider);
    }

    public Task RevokeAsync(string grantId, CancellationToken ct) =>
        _gateway.Database.GetCollection<GatewayRuntimeGrantRecord>("llmgw_runtime_grants")
            .DeleteOneAsync(x => x.Id == grantId, ct);

    // 仅在领取旧任务后把原许可中的普通生成入口换成专线。保留同一许可、
    // 有效期、已消费次数及旁白权限。带独立金额合同的许可不能改写。
    internal static async Task UpgradeQueuedCallerAsync(IMongoDatabase database, IConfiguration configuration,
        DesignArtifactRun run, TaskExecutionLeaseProof lease, CancellationToken ct)
    {
        if (run.TaskPermitId != lease.PermitId || run.Id != lease.RunId || run.QuickCreation == null
            || run.Operation != DesignArtifactOperations.Generate || run.WorkflowSource != null) return;
        var tenant = configuration["LlmGateway:InternalTenantId"]?.Trim() is { Length: > 0 } id
            ? id : GatewayTenantDefaults.InternalTenantId;
        const string controller = "PrdAgent.Api.Controllers.Api.DesignArtifactsController.";
        string[] tasks = [controller + "CreateQuickCreationRun", controller + "RetryQuickCreationRun",
            controller + "ApproveQuickCreationTrial", controller + "ReviseQuickCreationFilm"];
        var f = Builders<GatewayTaskPermitRecord>.Filter;
        var now = DateTime.UtcNow;
        var owner = TaskExecutionCoordinator.OwnerHash(lease.OwnerToken);
        var filter = f.Eq(x => x.Id, lease.PermitId)
            & f.Eq(x => x.TenantId, tenant) & f.Eq(x => x.SourceDeployment, TaskPermitDeployment.Resolve(configuration))
            & f.Eq(x => x.ActorUserId, run.UserId) & f.In(x => x.SourceTask, tasks)
            & f.Eq(x => x.BudgetScopeId, null) & f.Eq(x => x.RevokedAt, null) & f.Gt(x => x.ExpiresAt, now)
            & f.AnyEq(x => x.BoundRunIds, run.Id)
            & f.ElemMatch(x => x.Executions, x => x.RunId == run.Id && x.State == TaskExecutionLeaseStates.Running
                && x.Fence == lease.Fence && x.OwnerHash == owner && x.LeaseUntil > now)
            & f.Eq(x => x.AllowedAppCallerCodes,
                new List<string> { AppCallerRegistry.Admin.WebHosting.GenerateHtml, AppCallerRegistry.McpSpeech.Synthesize });
        await database.GetCollection<GatewayTaskPermitRecord>(GatewayTaskPermitRecord.CollectionName)
            .UpdateOneAsync(filter, Builders<GatewayTaskPermitRecord>.Update.Set(x => x.AllowedAppCallerCodes,
                new List<string> { AppCallerRegistry.Admin.WebHosting.QuickCreationGenerate, AppCallerRegistry.McpSpeech.Synthesize }),
                cancellationToken: ct);
    }

    internal static string CallerFor(DesignArtifactRun run)
    {
        if (run.WorkflowSource != null && run.SourceSurface != DesignArtifactSourceSurfaces.Workflow)
            throw new InvalidOperationException("工作流来源与设计任务类型不一致，未发送模型请求");
        if (run.SourceSurface == DesignArtifactSourceSurfaces.Workflow)
        {
            if (run.WorkflowSource == null || run.ArtifactType != DesignArtifactTypes.WebPage
                || run.Operation != DesignArtifactOperations.Generate)
                throw new InvalidOperationException("工作流设计来源身份不完整，未发送模型请求");
            return WorkflowWebpageDesignService.RouteFor(run.WorkflowSource.NodeType).Caller;
        }
        if (run.QuickCreation != null && run.Operation == DesignArtifactOperations.Generate)
            return AppCallerRegistry.Admin.WebHosting.QuickCreationGenerate;
        return run.Operation == DesignArtifactOperations.Edit
            ? AppCallerRegistry.Admin.WebHosting.EditHtml
            : AppCallerRegistry.Admin.WebHosting.GenerateHtml;
    }

    private static string NormalizeEnvironment(string value) => value.Trim().ToLowerInvariant() switch
    {
        "development" => "development",
        "test" or "testing" => "test",
        "staging" => "staging",
        _ => "production",
    };
}
