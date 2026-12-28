namespace PrdAgent.LlmGw.LogicalModels;

/// <summary>
/// 「调用全貌」面板的推演判据——**镜像**，权威定义在
/// <c>prd-api/src/PrdAgent.Core/LlmGateway/GatewayRouteSelection.cs</c>（运行时 ModelResolver 直接调它）。
///
/// 本项目按既定架构不引用 PrdAgent.*（剥离失败不波及主站，镜像构建上下文也只有
/// llmgw/console-api），所以这里保留一份。镜像不是「再写一遍判据」——两边由
/// <c>prd-api/tests/PrdAgent.Tests/GatewayCallTraceMirrorTests.cs</c> 拿**同一组输入**
/// 喂进去逐条对照结果，任何一侧改了排序、改了跳过条件、改了文案而另一侧没跟上，CI 立刻变红。
/// 对照的是行为不是源码：扫源码只能证明字面量还在，证明不了两边算出同一个答案。
///
/// 为什么值得这么麻烦：面板的价值全部建立在「它说会落到谁，实际就落到谁」上。
/// 一旦两份判据漂了，面板给的就是一份看着很确定的假话——比不给还糟。
/// </summary>
public static class CallTracePlanner
{
    /// <summary>熔断态的数值。与 GatewayRouteSelection.HealthUnavailable 相同。</summary>
    public const int HealthUnavailable = 2;

    /// <summary>与 GatewayRouteSelection.SkipDisabled 逐字相同。</summary>
    public const string SkipDisabled = "这条线路被停用了";

    /// <summary>与 GatewayRouteSelection.SkipQuarantined 逐字相同。</summary>
    public const string SkipQuarantined = "连续失败太多，已被摘掉";

    /// <summary>与 GatewayRouteSelection.SkipTargetDisabled 逐字相同。</summary>
    public const string SkipTargetDisabled = "上游那个模型被停用了";

    public const string StrategyPriority = "priority";
    public const string StrategyWeighted = "weighted";
    public const string StrategyRoundRobin = "round_robin";
    public const string StrategyLeastLatency = "least_latency";

    public static bool IsSupportedStrategy(string? routingStrategy)
        => NormalizeStrategy(routingStrategy) is not null;

    public static string? NormalizeStrategy(string? routingStrategy)
    {
        var raw = routingStrategy?.Trim().ToLowerInvariant();
        return raw switch
        {
            StrategyPriority => StrategyPriority,
            StrategyWeighted => StrategyWeighted,
            StrategyRoundRobin or "round-robin" or "roundrobin" => StrategyRoundRobin,
            StrategyLeastLatency or "least-latency" or "leastlatency" or "latency" => StrategyLeastLatency,
            _ => null,
        };
    }

    /// <param name="Id">线路标识，排序最后一级 tie-break。</param>
    /// <param name="Priority">顺位，小的先。</param>
    /// <param name="Weight">权重；存在正数权重时 0 表示池内宕机兜底位。</param>
    /// <param name="HealthStatus">0 健康 / 1 降级 / 2 熔断。</param>
    /// <param name="Enabled">线路自己有没有被停用。</param>
    /// <param name="TargetUsable">它指向的上游模型与所属上游都还启用着吗。</param>
    /// <param name="AvgLatencyMs">可选的近期平均响应耗时（毫秒），供最低延迟优先策略排序。</param>
    public readonly record struct RouteCandidate(
        string Id,
        int Priority,
        int Weight,
        int HealthStatus,
        bool Enabled,
        bool TargetUsable = true,
        long? AvgLatencyMs = null);

    /// <summary>这条线路为什么不参与；null 表示参与。停用排在熔断前面。</summary>
    public static string? SkipReason(in RouteCandidate candidate)
    {
        if (!candidate.Enabled) return SkipDisabled;
        if (!candidate.TargetUsable) return SkipTargetDisabled;
        if (candidate.HealthStatus == HealthUnavailable) return SkipQuarantined;
        return null;
    }

    /// <summary>参与排队的那些线路。</summary>
    public static List<RouteCandidate> Eligible(IReadOnlyList<RouteCandidate> all)
        => all.Where(x => SkipReason(x) is null).ToList();

    /// <summary>
    /// 排成这次真实的发送顺序；队首就是会落到的那一条。
    /// 权重旋转只在最健康的那一档里做——跨档旋转会把降级线路旋到队首，抵消健康排序。
    /// 这是权威判据 GatewayRouteSelection.Queue 的镜像，逐字对齐，行为对照测试钉着不许漂。
    /// </summary>
    public static List<RouteCandidate> Queue(IReadOnlyList<RouteCandidate> all, bool weighted, uint seed)
    {
        var ordered = Eligible(all)
            .OrderBy(x => HealthTier(x))
            .ThenBy(x => x.Priority)
            .ThenBy(x => x.Id, StringComparer.Ordinal)
            .ToList();
        if (!weighted || ordered.Count < 2) return ordered;

        var bestTier = HealthTier(ordered[0]);
        var tierCount = ordered.Count(x => HealthTier(x) == bestTier);
        if (tierCount < 2) return ordered;

        var head = ordered.Take(tierCount).ToList();
        var hasExplicitZeroStandby = head.Any(x => x.Weight > 0) && head.Any(x => x.Weight == 0);
        if (hasExplicitZeroStandby)
        {
            var activeHead = head.Where(x => x.Weight != 0).ToList();
            var zeroStandby = head.Where(x => x.Weight == 0).ToList();
            if (activeHead.Count < 2)
                return activeHead.Concat(zeroStandby).Concat(ordered.Skip(tierCount)).ToList();
            var activeTotal = activeHead.Sum(x => Math.Max(1, x.Weight));
            var activeCursor = (int)(seed % (uint)activeTotal);
            var activeFirst = 0;
            for (var i = 0; i < activeHead.Count; i++)
            {
                activeCursor -= Math.Max(1, activeHead[i].Weight);
                if (activeCursor < 0) { activeFirst = i; break; }
            }
            return activeHead.Skip(activeFirst)
                .Concat(activeHead.Take(activeFirst))
                .Concat(zeroStandby)
                .Concat(ordered.Skip(tierCount))
                .ToList();
        }

        var totalWeight = head.Sum(x => Math.Max(1, x.Weight));
        var cursor = (int)(seed % (uint)totalWeight);
        var firstIndex = 0;
        for (var i = 0; i < head.Count; i++)
        {
            cursor -= Math.Max(1, head[i].Weight);
            if (cursor < 0)
            {
                firstIndex = i;
                break;
            }
        }
        return head.Skip(firstIndex)
            .Concat(head.Take(firstIndex))
            .Concat(ordered.Skip(tierCount))
            .ToList();
    }

    public static List<RouteCandidate> QueueByStrategy(IReadOnlyList<RouteCandidate> all, string? routingStrategy, uint seed)
    {
        var strategy = NormalizeStrategy(routingStrategy) ?? StrategyPriority;
        if (strategy == StrategyWeighted)
            return Queue(all, weighted: true, seed);

        if (strategy == StrategyLeastLatency)
        {
            return Eligible(all)
                .OrderBy(x => HealthTier(x))
                .ThenBy(x => x.AvgLatencyMs is > 0 ? x.AvgLatencyMs.Value : long.MaxValue)
                .ThenBy(x => x.Priority)
                .ThenBy(x => x.Id, StringComparer.Ordinal)
                .ToList();
        }

        var ordered = Eligible(all)
            .OrderBy(x => HealthTier(x))
            .ThenBy(x => x.Priority)
            .ThenBy(x => x.Id, StringComparer.Ordinal)
            .ToList();
        if (strategy != StrategyRoundRobin || ordered.Count < 2)
            return ordered;

        var bestTier = HealthTier(ordered[0]);
        var tierCount = ordered.Count(x => HealthTier(x) == bestTier);
        if (tierCount < 2) return ordered;

        var head = ordered.Take(tierCount).ToList();
        var startIndex = (int)(seed % (uint)head.Count);
        return head.Skip(startIndex)
            .Concat(head.Take(startIndex))
            .Concat(ordered.Skip(tierCount))
            .ToList();
    }

    /// <summary>健康档：0 = 健康，1 = 降级。Unavailable 已被 Eligible 挡在外面。</summary>
    private static int HealthTier(RouteCandidate candidate) => candidate.HealthStatus == 0 ? 0 : 1;

    /// <summary>
    /// 按权重分配时每条被排到队首的概率（百分比，一位小数）。
    /// 范围与 Queue 的旋转范围必须一致：只有最健康那一档参与分配。
    /// </summary>
    public static IReadOnlyList<(string Id, double Percent)> WeightShare(IReadOnlyList<RouteCandidate> all)
    {
        var eligible = Eligible(all);
        if (eligible.Count == 0) return [];
        var bestTier = eligible.Min(HealthTier);
        var share = eligible.Where(x => HealthTier(x) == bestTier).ToList();
        if (share.Any(x => x.Weight > 0) && share.Any(x => x.Weight == 0))
            share = share.Where(x => x.Weight != 0).ToList();
        var total = share.Sum(x => Math.Max(1, x.Weight));
        if (total <= 0) return [];
        return share
            .Select(x => (x.Id, Percent: Math.Round(Math.Max(1, x.Weight) * 100.0 / total, 1)))
            .ToList();
    }

    /// <summary>
    /// 均匀轮询时最健康那一档每条线路被选为队首的占比（百分比，一位小数）。
    /// </summary>
    public static IReadOnlyList<(string Id, double Percent)> RoundRobinShare(IReadOnlyList<RouteCandidate> all)
    {
        var ordered = Eligible(all)
            .OrderBy(x => HealthTier(x))
            .ThenBy(x => x.Priority)
            .ThenBy(x => x.Id, StringComparer.Ordinal)
            .ToList();
        if (ordered.Count == 0) return [];
        var bestTier = HealthTier(ordered[0]);
        var head = ordered.Where(x => HealthTier(x) == bestTier).ToList();
        if (head.Count == 0) return [];
        var pct = Math.Round(100.0 / head.Count, 1);
        return head.Select(x => (x.Id, Percent: pct)).ToList();
    }

    /// <summary>是不是按权重分配。</summary>
    public static bool IsWeighted(string? routingStrategy)
        => string.Equals(routingStrategy, "weighted", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// 熔断后要冷却多久才允许半开试探。镜像 GatewayCircuitBreakerPolicy.DefaultHalfOpenAfterSeconds。
    /// </summary>
    public const int HalfOpenAfterSecondsDefault = 120;

    /// <summary>
    /// 这条已被摘掉的线路，下一条请求有没有可能先拿它去做半开试探。
    /// </summary>
    public static bool IsHalfOpenProbeCandidate(
        int healthStatus,
        bool enabled,
        DateTime? halfOpenLeaseUntil,
        DateTime? manualRecoveryAt,
        DateTime? lastFailedAt,
        DateTime nowUtc,
        int cooldownSeconds = HalfOpenAfterSecondsDefault)
    {
        if (!enabled) return false;
        if (healthStatus != 2) return false;
        if (halfOpenLeaseUntil.HasValue && halfOpenLeaseUntil > nowUtc) return false;
        var cutoff = nowUtc.AddSeconds(-cooldownSeconds);
        return (manualRecoveryAt.HasValue && manualRecoveryAt <= nowUtc)
               || !lastFailedAt.HasValue
               || lastFailedAt <= cutoff;
    }

    public static string Conclusion(
        IReadOnlyList<RouteCandidate> all,
        bool weighted,
        Func<string, string> describeRoute,
        IReadOnlyList<string>? halfOpenProbeLabels = null)
        => ConclusionByStrategy(all, weighted ? StrategyWeighted : StrategyPriority, describeRoute, halfOpenProbeLabels);

    public static string ConclusionByStrategy(
        IReadOnlyList<RouteCandidate> all,
        string? routingStrategy,
        Func<string, string> describeRoute,
        IReadOnlyList<string>? halfOpenProbeLabels = null)
    {
        var strategy = NormalizeStrategy(routingStrategy) ?? StrategyPriority;
        // 半开那一句排在最前面：运行时也是先试探再走常规队列，顺序说反了等于换了一个答案。
        var probePrefix = halfOpenProbeLabels is { Count: > 0 }
            ? $"有 {halfOpenProbeLabels.Count} 条已摘掉的线路过了冷却期"
              + $"（{string.Join("、", halfOpenProbeLabels)}），下一条请求**可能**先拿其中一条做半开试探；"
              + "试探失败才轮到下面这条队列。"
            : string.Empty;
        if (all.Count == 0) return probePrefix + "这个模型下面还没有线路，现在调它一定失败。";
        var eligible = Eligible(all);
        if (eligible.Count == 0)
        {
            var reasons = new (string Reason, int Count)[]
            {
                (SkipDisabled, all.Count(x => SkipReason(x) == SkipDisabled)),
                (SkipTargetDisabled, all.Count(x => SkipReason(x) == SkipTargetDisabled)),
                (SkipQuarantined, all.Count(x => SkipReason(x) == SkipQuarantined)),
            };
            var described = reasons
                .Where(x => x.Count > 0)
                .Select(x => x.Reason switch
                {
                    SkipDisabled => $"{x.Count} 条被停用",
                    SkipTargetDisabled => $"{x.Count} 条的上游模型被停用",
                    _ => $"{x.Count} 条已被摘掉",
                })
                .ToList();
            var why = described.Count > 0 ? string.Join("、", described) : $"{all.Count} 条都用不了";
            return probePrefix + $"现在调它会失败：{all.Count} 条线路里{why}。";
        }

        var weighted = strategy == StrategyWeighted;
        var weightShare = WeightShare(all).OrderByDescending(x => x.Percent).ToList();
        if (weighted && weightShare.Count > 1)
        {
            var share = weightShare.Select(x => $"{describeRoute(x.Id)} {x.Percent}%");
            var standby = eligible.Count - weightShare.Count;
            var standbyNote = standby > 0
                ? $"；另有 {standby} 条健康档更低的线路或 0% 兜底位不参与分流，只在这几条都失败后才顶上"
                : string.Empty;
            return probePrefix + $"现在发一个请求，按权重分到 {weightShare.Count} 条线路：{string.Join("、", share)}{standbyNote}。";
        }
        if (strategy == StrategyRoundRobin)
        {
            var rrShare = RoundRobinShare(all);
            if (rrShare.Count > 1)
            {
                var share = rrShare.Select(x => $"{describeRoute(x.Id)} {x.Percent}%");
                var standby = eligible.Count - rrShare.Count;
                var standbyNote = standby > 0
                    ? $"；另有 {standby} 条健康档更低的线路不参与常规轮询，只在这几条都失败后才顶上"
                    : string.Empty;
                return probePrefix + $"现在发一个请求，按均匀轮询分到 {rrShare.Count} 条线路：{string.Join("、", share)}{standbyNote}。";
            }
        }

        var head = QueueByStrategy(all, strategy, 0)[0];
        var rest = eligible.Count - 1;
        var tail = rest > 0 ? $"，它失败了再往下换，还有 {rest} 条后备" : "，它是唯一一条，失败就没有后备了";
        var latencyHint = strategy == StrategyLeastLatency && head.AvgLatencyMs is > 0
            ? $"（近期平均延迟 {head.AvgLatencyMs.Value} ms 最低）"
            : string.Empty;
        return probePrefix + $"现在发一个请求，会落到 {describeRoute(head.Id)}{latencyHint}{tail}。";
    }

    /// <summary>
    /// 一个调用方在这一刻还认不认「对外模型」这张目录。
    /// 与 GatewayRouteSelection.CallerReach 逐项相同（含顺序，行为对照按值比）。
    ///
    /// 2026-09-16 随权威侧一起从三档收到两档：模型池退场后运行时不再看 AllowedModelPoolIds，
    /// 只要放行就认这张目录。详见权威侧那段注释里的实证。
    /// </summary>
    public enum CallerReach
    {
        /// <summary>认对外模型目录：点名走目录，不点名落到认领它的模型、否则该用途的默认。</summary>
        UsesModelCatalog,

        /// <summary>这个调用方当前不放行，请求根本发不出去，谈不上落到谁。</summary>
        TrafficRejected,
    }

    /// <param name="AppCallerCode">调用方代码。</param>
    /// <param name="TrafficAllowed">这个调用方当前放不放行。</param>
    public readonly record struct CallerBinding(
        string AppCallerCode,
        bool TrafficAllowed);

    /// <summary>
    /// 调用方状态放行与否，与 GatewayAppCallerPolicy.AllowsTraffic 逐字相同。
    ///
    /// 镜像这一份的理由和上面那张名单一样：console-api 不引用 PrdAgent.*。
    /// 行为对照测试拿一组真实出现过的状态串逐个比两侧答案。
    /// </summary>
    public static readonly IReadOnlySet<string> TrafficAllowedStatuses =
        new HashSet<string>(StringComparer.Ordinal) { "discovered", "configured", "active" };

    /// <summary>状态串归一：空白按 discovered 算，其余去空格转小写。</summary>
    public static string NormalizeStatus(string? status)
        => string.IsNullOrWhiteSpace(status) ? "discovered" : status.Trim().ToLowerInvariant();

    /// <summary>这个状态放不放行流量。</summary>
    public static bool AllowsTraffic(string? status) => TrafficAllowedStatuses.Contains(NormalizeStatus(status));

    /// <summary>这个调用方还认不认对外模型目录。</summary>
    public static CallerReach Reach(in CallerBinding caller)
        => caller.TrafficAllowed ? CallerReach.UsesModelCatalog : CallerReach.TrafficRejected;

    /// <summary>
    /// 「不点名时这个调用方会不会落到这个模型」——面板那格里每一行调用方的结论。
    ///
    /// 模型这一侧的条件（是不是该用途的默认、启用了没、有没有一条能接的线路）与调用方这一侧
    /// 的条件（认不认对外模型目录）缺一不可。此前面板只判前者，于是那句话没有主语。
    /// </summary>
    public static string UnnamedVerdict(CallerReach reach, bool modelServesUnnamed)
        => reach switch
        {
            CallerReach.TrafficRejected => "这个调用方当前不放行，请求发不出去",
            _ when modelServesUnnamed => "不点名会落到这个模型",
            _ => "不点名不会落到这个模型（这个用途的默认不是它）",
        };
}
