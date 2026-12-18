using Microsoft.Extensions.DependencyInjection;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>
/// MAP 把 OpenDesign 任务交给谁执行（design.platform.design-runtime.md 第七节第 2、3 阶段）。
/// 运行时 id 始终是 open-design，界面不变；变的只是这一条传输面。
/// </summary>
public enum OpenDesignTransport
{
    /// <summary>按 map-design-executor-v1 直接调用独立部署的设计执行服务（design-opendesign）。</summary>
    Service,

    /// <summary>旧路径：经 CDS Remote Agent 会话起容器执行，保留一个版本作回退。</summary>
    CdsSession,
}

/// <summary>
/// 传输面的解析结果。<see cref="Problem"/> 非空表示运维显式要了 service、但地址或密钥缺失 / 不合法：
/// 这时不静默退回 cds-session（判据与接线纪律 形状 10），而是让能力探针与执行器把原因说出来。
/// </summary>
public sealed record OpenDesignTransportResolution(
    OpenDesignTransport Transport,
    Uri? BaseUrl,
    string? ApiKey,
    string? Problem)
{
    public string LogName => Transport == OpenDesignTransport.Service ? "service" : "cds-session";
}

/// <summary>
/// 传输面开关的唯一判定源。配置键：
/// <list type="bullet">
/// <item><c>DesignRuntime:OpenDesign:Transport</c> = <c>service</c> | <c>cds-session</c>（不填 = 自动）</item>
/// <item><c>DesignRuntime:OpenDesign:BaseUrl</c> / <c>DesignRuntime:OpenDesign:ApiKey</c>（cds-compose.yml 已注入）</item>
/// </list>
/// 自动时：地址与密钥都配好就走 service，否则走 cds-session——没有部署执行服务的环境行为与今天完全一样。
/// 显式写的值永远优先；显式 service 而缺地址 / 密钥时不退回旧路径，把缺什么如实报出来。
/// </summary>
public static class OpenDesignTransportResolver
{
    public const string TransportKey = "DesignRuntime:OpenDesign:Transport";
    public const string BaseUrlKey = "DesignRuntime:OpenDesign:BaseUrl";
    public const string ApiKeyKey = "DesignRuntime:OpenDesign:ApiKey";
    public const string CodeFilmSlotsKey = "DesignRuntime:OpenDesign:CodeFilmSlots";
    public const string CodeFilmMinimumSlotsKey = "DesignRuntime:OpenDesign:CodeFilmMinimumSlots";
    internal const int MaximumCodeFilmSlots = 30;

    internal static int CodeFilmMinimumSlots(IConfiguration? configuration)
    {
        var raw = Normalize(configuration?[CodeFilmMinimumSlotsKey]);
        if (raw == null) return 2;
        if (int.TryParse(raw, out var count) && count is >= 1 and <= MaximumCodeFilmSlots)
            return count;
        throw new InvalidOperationException("代码视频启动槽数目标须在 1 至 30 之间");
    }

    public static IReadOnlyList<Uri> CodeFilmSlots(IConfiguration configuration)
    {
        var raw = Normalize(configuration[CodeFilmSlotsKey]);
        if (raw == null) return [];
        var regularDesign = Resolve(configuration).BaseUrl;
        var slots = new List<Uri>();
        foreach (var entry in raw.Split(',', StringSplitOptions.TrimEntries))
        {
            if (!Uri.TryCreate(entry, UriKind.Absolute, out var uri)
                || uri.Scheme is not ("http" or "https")
                || uri.UserInfo.Length != 0 || uri.Query.Length != 0 || uri.Fragment.Length != 0
                || uri.AbsolutePath != "/" || slots.Contains(uri) || uri == regularDesign)
                throw new InvalidOperationException("代码视频执行槽配置须使用不同的 HTTP 服务地址");
            slots.Add(uri);
        }
        if (slots.Count > MaximumCodeFilmSlots)
            throw new InvalidOperationException("代码视频执行槽配置最多支持 30 项");
        return slots;
    }

    public const string DeliveryReplicasKey = "DesignRuntime:OpenDesign:DeliveryReplicas";

    // 仅允许同一分支内的独立执行服务或 CDS 复制集成员。地址只能从管理员配置的主服务派生。
    internal static IReadOnlyList<Uri> DeliveryReplicas(IConfiguration configuration)
    {
        var raw = Normalize(configuration[DeliveryReplicasKey]);
        if (raw == null) return [];
        var primary = Resolve(configuration);
        if (primary.Transport != OpenDesignTransport.Service) return [];
        if (primary.Problem != null || primary.BaseUrl is not { } address || address.UserInfo.Length != 0
            || address.Query.Length != 0 || address.Fragment.Length != 0 || address.AbsolutePath != "/"
            || address.HostNameType != UriHostNameType.Dns || address.Host.Contains('.')
            || address.IsLoopback || address.Host.Contains("--res-", StringComparison.Ordinal)
            || System.Text.RegularExpressions.Regex.IsMatch(address.Host, @"-worker-[0-9]+\z"))
            throw new InvalidOperationException("信息传递副本须从分支内的 OpenDesign 原服务名派生");
        var occupied = CodeFilmSlots(configuration);
        var replicas = new List<Uri>();
        foreach (var member in raw.Split(',', StringSplitOptions.TrimEntries))
        {
            // worker-N 是常规分支私有服务，res-N 是 CDS 管理的复制集别名。保留各自的绑定，
            // 不能因某个实例暂时不可达就让已接单的工作区切换目标。
            var separator = member.StartsWith("worker-", StringComparison.Ordinal) ? "-" : "--";
            if (!System.Text.RegularExpressions.Regex.IsMatch(member, @"\A(?:res|worker)-[1-9][0-9]{0,5}\z")
                || address.Host.Length + separator.Length + member.Length > 63)
                throw new InvalidOperationException("请填写分支执行服务编号 worker-1 或 CDS 复制集成员编号 res-1");
            var endpoint = new UriBuilder(address) { Host = $"{address.Host}{separator}{member}" }.Uri;
            if (replicas.Contains(endpoint) || occupied.Contains(endpoint) || replicas.Count >= 3)
                throw new InvalidOperationException("最多启用三个不同的信息传递副本，不能与代码视频共用");
            replicas.Add(endpoint);
        }
        return replicas;
    }

    internal static bool IsServiceDelivery(DesignArtifactRun run) =>
        run.DeliveryTemplateId != null && !run.DeliverySessionContainers && run.ArtifactType == DesignArtifactTypes.WebPage;

    internal static OpenDesignTransportResolution ResolveForDelivery(IConfiguration configuration, DesignArtifactRun run)
    {
        var primary = Resolve(configuration);
        if (run.DeliveryServiceSlot == null || !IsServiceDelivery(run)) return primary;
        if (primary.BaseUrl?.AbsoluteUri == run.DeliveryServiceSlot) return primary;
        var endpoint = DeliveryReplicas(configuration).SingleOrDefault(uri => uri.AbsoluteUri == run.DeliveryServiceSlot);
        return endpoint == null
            ? primary with { Problem = "原信息传递副本已下线，本任务不会自动转交给其他工作区" }
            : primary with { BaseUrl = endpoint };
    }

    internal static string QueueForRun(DesignArtifactRun run, IReadOnlyList<Uri> slots, bool separateDelivery = false)
    {
        // 已绑定的请求及已提交的结果由主队列恢复，不能交给任意副本重发。
        if (separateDelivery && IsServiceDelivery(run) && run.DeliveryServiceSlot == null
            && run.WorkspaceResultAssetKey == null) return RunKinds.InformationDelivery;
        if (run.ArtifactType == DesignArtifactTypes.CodeFilm
            && run.CodeFilmRuntimeSlot is { } boundSlot && slots.Any(slot => slot.AbsoluteUri == boundSlot))
            return RunKinds.CodeFilmSlotQueue(boundSlot);
        return RunKinds.DesignArtifactQueue(run.ArtifactType);
    }

    public static OpenDesignTransportResolution ResolveForCodeFilmSlot(IConfiguration configuration, string? slot)
    {
        var transport = Resolve(configuration);
        if (slot == null) return transport;
        var endpoint = CodeFilmSlots(configuration).SingleOrDefault(uri => uri.AbsoluteUri == slot);
        return endpoint == null
            ? transport with { Problem = "代码视频原执行槽当前未配置" }
            : transport with { BaseUrl = endpoint };
    }

    public static OpenDesignTransportResolution Resolve(IConfiguration configuration)
    {
        var rawTransport = configuration[TransportKey]?.Trim();
        var rawBaseUrl = Normalize(configuration[BaseUrlKey]);
        var apiKey = Normalize(configuration[ApiKeyKey]);
        Uri? baseUrl = null;
        string? baseUrlProblem = null;
        if (rawBaseUrl != null)
        {
            if (Uri.TryCreate(rawBaseUrl.TrimEnd('/'), UriKind.Absolute, out var parsed)
                && parsed.Scheme is "http" or "https")
                baseUrl = parsed;
            else
                baseUrlProblem = $"{BaseUrlKey} 的值不是 http(s) 绝对地址";
        }

        if (string.Equals(rawTransport, "cds-session", StringComparison.OrdinalIgnoreCase))
            return new(OpenDesignTransport.CdsSession, baseUrl, apiKey, null);

        var explicitService = string.Equals(rawTransport, "service", StringComparison.OrdinalIgnoreCase);
        if (!string.IsNullOrEmpty(rawTransport) && !explicitService)
        {
            return new(OpenDesignTransport.Service, baseUrl, apiKey,
                $"部署配置里 {TransportKey} 写的是「{rawTransport}」，MAP 只认 service 或 cds-session，于是 OpenDesign 暂不可用：" +
                $"需要处理：把它改成 service（直连设计执行服务）或 cds-session（退回经 CDS 会话的旧路径），或者删掉它让 MAP 按地址与密钥自动选择");
        }

        if (!explicitService)
        {
            // 自动：两项都齐才走新路径；缺任一项说明这套环境没部署执行服务，照旧走 CDS 会话。
            return baseUrl != null && apiKey != null
                ? new(OpenDesignTransport.Service, baseUrl, apiKey, null)
                : new(OpenDesignTransport.CdsSession, baseUrl, apiKey, null);
        }

        var missing = new List<string>();
        if (baseUrl == null) missing.Add(baseUrlProblem ?? $"{BaseUrlKey} 没有配置");
        if (apiKey == null) missing.Add($"{ApiKeyKey} 没有配置");
        return missing.Count == 0
            ? new(OpenDesignTransport.Service, baseUrl, apiKey, null)
            : new(OpenDesignTransport.Service, baseUrl, apiKey,
                $"部署配置指定 OpenDesign 直连设计执行服务，但{string.Join("、", missing)}，于是 OpenDesign 暂不可用：" +
                $"需要处理：在部署配置里补齐设计执行服务的地址与密钥（DESIGN_RUNTIME_API_KEY），或把 {TransportKey} 设为 cds-session 退回旧路径");
    }

    /// <summary>
    /// 空白与没被部署平台替换掉的 <c>${VAR}</c> 占位符都算「没配」：
    /// 把占位符原样当密钥发出去只会换来一次看不懂的 401。
    /// </summary>
    private static string? Normalize(string? value)
    {
        var trimmed = value?.Trim();
        if (string.IsNullOrEmpty(trimmed)) return null;
        if (trimmed.StartsWith("${", StringComparison.Ordinal) && trimmed.EndsWith('}')) return null;
        return trimmed;
    }
}

public static class OpenDesignTransportServiceCollectionExtensions
{
    public const string ServiceHttpClientName = "OpenDesignService";

    /// <summary>
    /// 两个执行器都注册成具体类型，但只有开关选中的那一个以 open-design 的
    /// <see cref="IDesignArtifactExecutor"/> / <see cref="IDesignArtifactProviderProbe"/> 身份出现：
    /// worker 与能力目录都按运行时 id 取「那一个」，同时出现两个会让选谁取决于注册顺序。
    /// </summary>
    public static IServiceCollection AddOpenDesignExecutors(this IServiceCollection services)
    {
        services.AddHttpClient(ServiceHttpClientName, client =>
        {
            // SSE 事件流是长连接；每个请求自己带超时，这里不设全局上限。
            client.Timeout = Timeout.InfiniteTimeSpan;
        });
        services.AddScoped<OpenDesignRemoteArtifactExecutor>();
        services.AddScoped<OpenDesignServiceArtifactExecutor>();
        services.AddScoped<IDesignArtifactExecutor>(Select);
        services.AddScoped<IDesignArtifactProviderProbe>(Select);
        return services;
    }

    internal static OpenDesignSelectedExecutor Select(IServiceProvider services)
    {
        var resolution = OpenDesignTransportResolver.Resolve(services.GetRequiredService<IConfiguration>());
        return resolution.Transport == OpenDesignTransport.Service
            ? new OpenDesignSelectedExecutor(services.GetRequiredService<OpenDesignServiceArtifactExecutor>())
            : new OpenDesignSelectedExecutor(services.GetRequiredService<OpenDesignRemoteArtifactExecutor>());
    }
}

/// <summary>
/// DI 工厂只能返回一个类型；这个薄壳让同一次选择同时充当执行器与探针，调用原样转给选中的那一个。
/// </summary>
internal sealed class OpenDesignSelectedExecutor : IDesignArtifactExecutor, IDesignArtifactProviderProbe
{
    private readonly IDesignArtifactExecutor _executor;
    private readonly IDesignArtifactProviderProbe _probe;

    internal OpenDesignSelectedExecutor(OpenDesignServiceArtifactExecutor selected)
    {
        _executor = selected;
        _probe = selected;
        Selected = selected;
    }

    internal OpenDesignSelectedExecutor(OpenDesignRemoteArtifactExecutor selected)
    {
        _executor = selected;
        _probe = selected;
        Selected = selected;
    }

    /// <summary>实际选中的执行器（测试与诊断用）。</summary>
    internal object Selected { get; }

    public string Runtime => _executor.Runtime;

    public bool Supports(string artifactType, string operation) => _executor.Supports(artifactType, operation);

    public IAsyncEnumerable<DesignArtifactExecutorChunk> ExecuteAsync(
        DesignArtifactRun run,
        string? currentHtml,
        CancellationToken ct) => _executor.ExecuteAsync(run, currentHtml, ct);

    public Task<DesignArtifactProviderProbeResult> ProbeAsync(string userId, CancellationToken ct) =>
        _probe.ProbeAsync(userId, ct);
}
