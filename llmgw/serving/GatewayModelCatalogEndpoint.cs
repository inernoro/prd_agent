using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.LlmGateway;

namespace PrdAgent.LlmGatewayHost;

/// <summary>
/// OpenAI 标准的模型清单：<c>GET /v1/models</c>。
///
/// 在这之前对外是别扭的：POST 那四条兼容入口（chat/completions、responses、
/// images/generations、messages）都有，唯独没有「列一下有哪些模型」。于是对方能调，
/// 却列不出可调什么——只能我们口头把模型名告诉他，抄错一个字就是 404。
///
/// 三条口径：
///   1. 回的是**这把 key 能用的**白名单，不是全部。租户、团队、appCaller 都从已验证的
///      授权上下文取，绝不读请求自报的字段。
///   2. 价格按线路逐条给，不折算成一个统一价：同一个模型走官网和走中转单价不同，
///      取平均或取最低都会让对方算出来的账和实际对不上。
///   3. 缺价照常发布，pricing 写 null。为了对不上一个价就让模型不可用，代价比那笔账大。
/// </summary>
public static class GatewayModelCatalogEndpoint
{
    /// <summary>
    /// 这个调用方在**这个用途上**现在还能不能调。判据本体是
    /// <c>GatewayAppCallerPolicy.AllowsTraffic</c>，与运行时那道治理闸同一份，
    /// 这里只负责「按用途挑出该问哪一行」。
    ///
    /// 逐条按用途判，不是把所有记录压成一个布尔：记录按 (租户, 调用方码, 请求类型) 存，
    /// 一个码在 chat 上是 active、在 generation 上被停用完全正常。压成
    /// 「有没有任何一行还允许」的话，清单会把两个用途的模型一起发出去，而运行时查的是
    /// 精确那一行，调停用那个用途的模型立刻回 APP_CALLER_DISABLED（第 68 轮 review）。
    ///
    /// 与运行时逐条对齐：找不到对应那一行时状态归一成 discovered、放行——新接入的调用方
    /// 第一次列清单不该是空的，而运行时对同一种输入也是放行的。
    ///
    /// 抽成纯函数是为了能被直接断言：写成端点里的一句内联条件，守卫只能去扫源码里有没有
    /// 提到那个函数名——而把条件改成恒真它照样绿（形状 4：不会红的证据比没有证据更糟）。
    /// </summary>
    public static bool CallerMayListModelType(
        IReadOnlyCollection<GatewayAppCallerRecord> records,
        string? modelType)
    {
        var wanted = GatewayAppCallerIdentity.NormalizePart(modelType ?? string.Empty);
        var match = records.FirstOrDefault(x =>
            string.Equals(
                GatewayAppCallerIdentity.NormalizePart(x.RequestType ?? string.Empty),
                wanted,
                StringComparison.OrdinalIgnoreCase));
        return GatewayAppCallerPolicy.AllowsTraffic(match?.Status);
    }

    /// <summary>OpenAI 的 model 对象要求 created 是秒级时间戳。</summary>
    private static long ToUnixSeconds(DateTime value)
        => new DateTimeOffset(DateTime.SpecifyKind(value, DateTimeKind.Utc)).ToUnixTimeSeconds();

    public static async Task<JsonObject> BuildAsync(
        LlmGatewayDataContext data,
        IConfiguration config,
        string tenantId,
        string? appCallerCode,
        CancellationToken ct)
    {
        var db = data.Context.Database;

        /*
          这把 key 的 appCaller 在每个用途上还接不接流量——先取出来，下面逐条模型判。

          key 的鉴权只验到「这把 key 属于这个团队」；「这个调用方此刻允不允许调用」是另一道门，
          在运行时的 CheckAppCallerGovernanceAsync 里（GatewayAppCallerPolicy.AllowsTraffic）。
          清单端点此前没过这道门：调用方被停用或归档之后，`/v1/models` 照样把它授权范围内的
          模型全列出来，而对方照着清单调一次立刻拿到 APP_CALLER_DISABLED——清单说能调、
          运行时说不能，两处各自为真（形状 3：判据分裂；第 67 轮 review）。

          记录按 (租户, 调用方码, 请求类型) 存，所以这里只取这个码名下的全部行，
          「该问哪一行」交给 CallerMayListModelType 按模型用途挑。第 67 轮那一版把它们压成了
          「有没有任何一行还允许」的一个布尔——那在「chat 还活着、generation 已停用」这种
          再正常不过的配置下会把两个用途的模型一起发出去（第 68 轮 review，形状 1：
          判据比它该管的范围窄，两种输入被压成一种）。
        */
        var callerRecords = new List<GatewayAppCallerRecord>();
        if (appCallerCode is { Length: > 0 })
        {
            callerRecords = await db.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers")
                .Find(Builders<GatewayAppCallerRecord>.Filter.And(
                        Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.TenantId, tenantId),
                        Builders<GatewayAppCallerRecord>.Filter.Eq(
                            x => x.AppCallerCode, GatewayAppCallerIdentity.NormalizePart(appCallerCode))),
                    new FindOptions { Collation = GatewayAppCallerIdentity.Collation })
                .ToListAsync(ct);
        }

        var logicalModels = db.GetCollection<GatewayLogicalModel>("llmgw_logical_models");
        var offerings = db.GetCollection<GatewayModelOffering>("llmgw_model_offerings");
        var physicalModels = db.GetCollection<BsonDocument>("llmgw_models");

        var lf = Builders<GatewayLogicalModel>.Filter;
        var logicals = await logicalModels
            .Find(lf.And(lf.Eq(x => x.TenantId, tenantId), lf.Eq(x => x.Enabled, true)))
            .ToListAsync(ct);

        // 两道门都要过：授权名单 + 场景能力。
        //
        // 授权范围为空 = 当前租户全部 appCaller 可用；非空就必须点名命中这把 key 的 appCaller。
        // 请求没带 appCaller 时只回不限授权的那部分——宁可少列，不可把受限模型透给不该看的人。
        //
        // 只查授权名单是不够的：一个 image-layering 这样的**动作能力**模型授权名单是空的，
        // 于是它对普通生图调用方也「可见」，而运行时 SupportsAppCallerScenario 会拒掉同一个
        // 调用方——清单里列出来、一调就失败（capability-is-not-model：那种能力需要特定输入、
        // 不吃提示词，它是动作不是模型）。判据本体在 GatewayCapabilityContract，
        // 那份契约的注释自己就写着「serving 也要引用它，禁止任何调用方另写一套」——
        // 这里补上引用，而不是在这里再判一次（形状 3：判据分裂成两份各自漂移）。
        var visible = logicals
            .Where(x => x.AllowedAppCallerCodes.Count == 0
                || (appCallerCode is { Length: > 0 }
                    && x.AllowedAppCallerCodes.Contains(appCallerCode, StringComparer.OrdinalIgnoreCase)))
            .Where(x => appCallerCode is not { Length: > 0 }
                || GatewayCapabilityContract.SupportsAppCallerScenario(
                    x.Capabilities, x.AllowedAppCallerCodes, appCallerCode))
            // 第三道门：这个调用方在这个模型的用途上此刻还接不接流量。
            // 逐条按用途判，不是一刀清空——同一个码在 chat 上 active、在 generation 上停用是常态。
            .Where(x => appCallerCode is not { Length: > 0 }
                || CallerMayListModelType(callerRecords, x.ModelType))
            .OrderBy(x => x.DisplayOrder)
            .ThenBy(x => x.PublicId, StringComparer.Ordinal)
            .ToList();
        if (visible.Count == 0)
            return new JsonObject { ["object"] = "list", ["data"] = new JsonArray() };

        var logicalIds = visible.Select(x => x.Id).ToList();
        var of = Builders<GatewayModelOffering>.Filter;

        // 可用判据必须与运行时解析对齐，不能只看 Enabled。
        //
        // 这个端点的契约是「列出来的都能调」——它自己的注释就写着「列出来就是让对方白调一次」，
        // 但判据此前只过滤 Enabled：熔断掉的线路（HealthStatus=Unavailable）、指向已停用或
        // 已删除的物理模型 / 平台 / 兑换所的线路，全都被当成可用发布出去。对方照着清单调一次，
        // 立刻拿到失败——而我们这边看不出任何异常（predicate-and-wiring-discipline 形状 1：
        // 判据比它该管的范围窄）。
        //
        // 运行时那一侧的判据在 ModelResolver：候选线路 Ne(HealthStatus, Unavailable)，
        // 且目标模型与平台都必须 Enabled，兑换所同理。这里逐条对齐。
        //
        // 但「不可用」不等于「这次调不通」：运行时在挑常规队列之前会先试着认领一条已摘掉、
        // 且过了冷却（或被人工点过恢复）的线路做半开试探。把这一档一并排除掉会形成死锁——
        // 一个只剩这种线路的模型从清单里消失，靠清单发现模型的客户端就永远不会发出那次请求，
        // 而那次请求正是唯一能触发试探、让它回来的东西；**连管理员点过手动恢复都救不回来**
        // （第 80 轮 review）。
        //
        // 所以查询不再在库里排除不可用，改为取回来后按共享判据在内存里过一遍。
        // 这么写是刻意的：半开资格与运行时认领用的是**同一个纯函数**，不存在「Mongo 过滤器
        // 与纯函数各写一份然后漂移」的余地（形状 3）。多取回来的那几条是熔断线路，量很小。
        var nowUtc = DateTime.UtcNow;
        var halfOpenCutoff = nowUtc.AddSeconds(-GatewayCircuitBreakerPolicy.ResolveHalfOpenAfterSeconds(
            config.GetValue<int?>(GatewayCircuitBreakerPolicy.HalfOpenAfterSecondsKey)));
        var routes = (await offerings
            .Find(of.And(
                of.Eq(x => x.TenantId, tenantId),
                of.In(x => x.LogicalModelId, logicalIds),
                of.Eq(x => x.Enabled, true)))
            .ToListAsync(ct))
            .Where(x => x.HealthStatus != ModelHealthStatus.Unavailable
                || GatewayCircuitBreakerPolicy.IsHalfOpenEligible(
                    x.HealthStatus, x.HalfOpenLeaseUntil, x.ManualRecoveryAt, x.LastFailedAt,
                    nowUtc, halfOpenCutoff))
            .ToList();

        // 目标可用性：物理模型与它的平台都得在且启用。
        var targetIds = routes.Where(x => x.TargetKind == "model").Select(x => x.TargetId).Distinct(StringComparer.Ordinal).ToList();
        var bf = Builders<BsonDocument>.Filter;
        var enabledModels = targetIds.Count == 0
            ? new List<BsonDocument>()
            : await physicalModels
                .Find(bf.And(
                    bf.Eq("TenantId", tenantId),
                    bf.In("_id", targetIds),
                    bf.Eq("Enabled", true)))
                .ToListAsync(ct);
        var platformIds = enabledModels
            .Select(x => x.GetValue("PlatformId", BsonNull.Value))
            .Where(x => x.IsString)
            .Select(x => x.AsString)
            .Distinct(StringComparer.Ordinal)
            .ToList();
        var platformDocs = platformIds.Count == 0
            ? new List<BsonDocument>()
            : await db.GetCollection<BsonDocument>("llmgw_platforms")
                .Find(bf.And(
                    bf.Eq("TenantId", tenantId),
                    bf.In("_id", platformIds),
                    bf.Eq("Enabled", true)))
                .ToListAsync(ct);
        var platformNameById = platformDocs
            .Where(x => x.GetValue("_id", BsonNull.Value).IsString)
            .ToDictionary(
                x => x.GetValue("_id", BsonNull.Value).AsString,
                x => x.GetValue("Name", BsonNull.Value) is { IsString: true } n ? n.AsString : x.GetValue("_id", BsonNull.Value).AsString,
                StringComparer.Ordinal);
        var platformTypeById = platformDocs
            .Where(x => x.GetValue("_id", BsonNull.Value).IsString)
            .ToDictionary(
                x => x.GetValue("_id", BsonNull.Value).AsString,
                x => x.GetValue("PlatformType", BsonNull.Value) is { IsString: true } t ? t.AsString : string.Empty,
                StringComparer.Ordinal);
        var enabledPlatformIds = platformNameById.Keys.ToHashSet(StringComparer.Ordinal);
        /*
          名录门是运行时的第二道闸，这里也得过一遍。

          它拦的是「绕过控制台进来的模型」——直接写库、历史遗留、别的写入方。那种模型
          启用着、平台也启用着，上面的可用判据一条都拦不住它，于是被当成可调的发布出去；
          而真调用时 ApplyCatalogGateAsync 回 MODEL_NOT_IN_CATALOG。对方照着清单调一次
          必然失败，这正是这个端点的注释说要避免的事（「列出来就是让对方白调一次」）。

          「要不要拦」与运行时同源：配置没降到 observe，且控制台那几条补标记迁移都跑完了。
          降档或迁移没跑完时运行时只记录不拦，这里也就不能少列——否则又走到另一边去了。
        */
        var catalogGateEnforces = await GatewayCatalogGate.EnforcesAsync(config, db, ct);

        // 目标文档要在、要启用、它的平台也要启用。名录门**不在这里判**——
        // 这道门要判的是这条线路实际会打出去的那个模型名，而不是目标文档自己的名字，
        // 见下面 PhysicalRouteUsable。
        var priceByModelId = enabledModels
            .Where(x => x.GetValue("PlatformId", BsonNull.Value) is { IsString: true } pid
                && enabledPlatformIds.Contains(pid.AsString))
            .ToDictionary(x => x.GetValue("_id", BsonNull.Value).AsString, x => x, StringComparer.Ordinal);

        /*
          线路可以用 UpstreamModelId 覆盖上游模型名，而运行时的名录门判的就是覆盖之后那个名字。

          只判目标文档自己的名字会出现：目标模型在名录里、覆盖成的那个不在，清单照样列出来，
          而真调用回 MODEL_NOT_IN_CATALOG。所以先把每条线路实际会打出去的名字算出来，
          再按名字 + Provider 去库里找同名文档（与运行时同一套取值：两个名字字段都认，
          且不要求 Enabled——判的是「这个名字在这个 Provider 下有没有被放行」，不是它开没开）。
        */
        string EffectiveUpstreamName(GatewayModelOffering route)
            => route.UpstreamModelId is { Length: > 0 } overridden
                ? overridden.Trim()
                : priceByModelId.TryGetValue(route.TargetId, out var target)
                  && target.GetValue("ModelName", BsonNull.Value) is { IsString: true } name
                    ? name.AsString
                    : string.Empty;

        var effectiveNames = routes
            .Where(x => !string.Equals(x.TargetKind, "exchange", StringComparison.OrdinalIgnoreCase))
            .Select(EffectiveUpstreamName)
            .Where(x => x.Length > 0)
            .Distinct(StringComparer.Ordinal)
            .ToList();
        var namedPhysicalDocs = catalogGateEnforces && effectiveNames.Count > 0
            ? await physicalModels
                // 预取的同名谓词走共享那一份：自己拼 In 在大小写不一致时查空，
                // 空批会被 PhysicalRoutePasses 判成「管不着」放行，而运行时单查判拦。
                .Find(bf.And(
                    bf.Eq("TenantId", tenantId),
                    GatewayCatalogGate.SameNameBatchFilter(effectiveNames)))
                .ToListAsync(ct)
            : [];

        bool PhysicalRouteUsable(GatewayModelOffering route)
        {
            if (!priceByModelId.TryGetValue(route.TargetId, out var target)) return false;
            var platformId = target.GetValue("PlatformId", BsonNull.Value) is { IsString: true } p ? p.AsString : string.Empty;
            var effective = EffectiveUpstreamName(route);
            // 挑同名文档这一步也走共享那一份：自己拼 "{平台}::{名字}" 的键，
            // 大小写与库里存的不一致时就查不到，判成「管不着」放行，而运行时按归一化字段
            // 查得到、判拦——同一条线路两个结论。
            var sameName = GatewayCatalogGate.SelectSameNameDocs(namedPhysicalDocs, effective, platformId);
            return GatewayCatalogGate.PhysicalRoutePasses(effective, sameName, catalogGateEnforces);
        }

        /*
          兑换所目标：兑换所要在且启用，**而且它真的声明过这条线路要打的那个别名**。

          只判兑换所文档 _id 是不够的。线路打给上游的是哪一个别名由 UpstreamModelId 决定
          （没写就回落到兑换所主别名），管理员把一条别名从兑换所里摘掉之后，兑换所照样启用着，
          而运行时的 JudgeExchangeModelAsync 会按名录门把这条别名判死。清单于是列出一个
          「选中即失败」的模型——正是这个端点的注释说要避免的事（形状 3：同一个判据在两处
          各写各的，一处说可调、另一处必拒）。判据取自 GatewayCatalogGate，与运行时同一份。
        */
        var exchangeIds = routes.Where(x => x.TargetKind == "exchange").Select(x => x.TargetId).Distinct(StringComparer.Ordinal).ToList();
        var enabledExchanges = exchangeIds.Count == 0
            ? new List<ModelExchange>()
            : await db.GetCollection<ModelExchange>("llmgw_model_exchanges")
                .Find(Builders<ModelExchange>.Filter.And(
                    Builders<ModelExchange>.Filter.Eq("TenantId", tenantId),
                    Builders<ModelExchange>.Filter.In(x => x.Id, exchangeIds),
                    Builders<ModelExchange>.Filter.Eq(x => x.Enabled, true)))
                .ToListAsync(ct);
        var enabledExchangeById = enabledExchanges
            .Where(x => !string.IsNullOrWhiteSpace(x.Id))
            .ToDictionary(x => x.Id, StringComparer.Ordinal);

        bool ExchangeRouteUsable(GatewayModelOffering route)
            => enabledExchangeById.TryGetValue(route.TargetId, out var exchange)
                && GatewayCatalogGate.ExchangeRoutePasses(exchange, route.UpstreamModelId, catalogGateEnforces);

        var routesByLogical = routes
            .Where(route => string.Equals(route.TargetKind, "exchange", StringComparison.OrdinalIgnoreCase)
                ? ExchangeRouteUsable(route)
                : PhysicalRouteUsable(route))
            .GroupBy(x => x.LogicalModelId, StringComparer.Ordinal)
            .ToDictionary(x => x.Key, x => x.OrderBy(r => r.Priority).ToList(), StringComparer.Ordinal);

        // 先统计可用公开标识与同用途默认，便于准确标注同用途回退目标（只指向当前 key 真正可用的模型）。
        var usableLogicals = visible
            .Where(logical => routesByLogical.TryGetValue(logical.Id, out var r) && r.Count > 0)
            .ToList();
        var usablePublicIdByType = usableLogicals
            .GroupBy(x => x.ModelType, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(
                g => g.Key,
                g => g.Select(x => x.PublicId).ToHashSet(StringComparer.OrdinalIgnoreCase),
                StringComparer.OrdinalIgnoreCase);
        var defaultByType = usableLogicals
            .Where(x => x.IsDefaultForType && !x.Deprecated)
            .GroupBy(x => x.ModelType, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(
                g => g.Key,
                g => g.OrderBy(x => x.DisplayOrder).ThenBy(x => x.PublicId, StringComparer.Ordinal).First().PublicId,
                StringComparer.OrdinalIgnoreCase);
        // 复用 serving 侧唯一排他认领选择器（与 ModelResolver.TryResolveDefaultLogicalModelAsync 同序）：
        // 在全量启用模型上先选出该调用方不点名会命中的模型，认领坏掉时绝不回落到其他模型。
        var usableById = usableLogicals.ToDictionary(x => x.Id, StringComparer.Ordinal);
        var unnamedCatcherByType = logicals
            .GroupBy(x => x.ModelType, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(
                g => g.Key,
                g => GatewayServingReadinessProbe.SelectUnnamedCatcher(g, appCallerCode ?? string.Empty)?.Id,
                StringComparer.OrdinalIgnoreCase);
        var callerAutoFallbackPublicIdByType = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (mType, catcherId) in unnamedCatcherByType)
        {
            if (catcherId is not null
                && usableById.TryGetValue(catcherId, out var catcher)
                && !catcher.Deprecated)
            {
                callerAutoFallbackPublicIdByType[mType] = catcher.PublicId;
            }
        }

        var data_ = new JsonArray();
        foreach (var logical in visible)
        {
            if (!routesByLogical.TryGetValue(logical.Id, out var logicalRoutes) || logicalRoutes.Count == 0)
                continue;
            // 复用运行时共享判据 GatewayRouteSelection.QueueByStrategy 选出代表性主线（健康档优先、含 AvgLatencyMs 与策略语义）。
            var orderedRoutes = OrderRoutesByStrategy(logical.RoutingStrategy, logicalRoutes);
            var primaryRoute = orderedRoutes[0];
            string? mappedUpstreamModel = null;
            string? primaryProviderName = null;
            string? primaryProtocol = primaryRoute.Protocol;
            string? primaryExchangeTransformer = null;
            string? primaryPlatformType = null;
            if (string.Equals(primaryRoute.TargetKind, "exchange", StringComparison.OrdinalIgnoreCase)
                && enabledExchangeById.TryGetValue(primaryRoute.TargetId, out var primaryExchange))
            {
                primaryProviderName = primaryExchange.Name;
                primaryExchangeTransformer = primaryExchange.TransformerType;
                mappedUpstreamModel = !string.IsNullOrWhiteSpace(primaryRoute.UpstreamModelId)
                    ? primaryRoute.UpstreamModelId.Trim()
                    : primaryExchange.ModelAlias;
            }
            else if (priceByModelId.TryGetValue(primaryRoute.TargetId, out var primaryModel))
            {
                var pid = primaryModel.GetValue("PlatformId", BsonNull.Value) is { IsString: true } p ? p.AsString : string.Empty;
                primaryProviderName = platformNameById.TryGetValue(pid, out var pName) ? pName : null;
                primaryPlatformType = platformTypeById.TryGetValue(pid, out var pType) ? pType : null;
                primaryProtocol ??= primaryModel.GetValue("Protocol", BsonNull.Value) is { IsString: true } pr ? pr.AsString : null;
                mappedUpstreamModel = !string.IsNullOrWhiteSpace(primaryRoute.UpstreamModelId)
                    ? primaryRoute.UpstreamModelId.Trim()
                    : primaryModel.GetValue("ModelName", BsonNull.Value) is { IsString: true } mn ? mn.AsString : null;
            }

            var classification = GatewayModelCatalogPolicy.ClassifyTier(
                logical.CatalogTier,
                logical.PublicId,
                logical.IdentityKind,
                logical.IsDefaultForType,
                mappedUpstreamModel);
            var versionTag = GatewayModelCatalogPolicy.ExtractVersionTag(mappedUpstreamModel, logical.PublicId, classification);
            var lifecycle = GatewayModelCatalogPolicy.ComputeLifecycle(
                logical.Enabled,
                logicalRoutes.Count > 0,
                logical.Deprecated,
                logical.IsDefaultForType || logical.RecommendedRank is > 0 and <= 3);
            var isDefaultForCaller = unnamedCatcherByType.TryGetValue(logical.ModelType, out var catcherId)
                && string.Equals(catcherId, logical.Id, StringComparison.Ordinal);
            var requestContract = GatewayModelCatalogPolicy.BuildRequestContract(
                logical.ModelType,
                logical.Capabilities,
                primaryProtocol,
                primaryExchangeTransformer,
                publicId: logical.PublicId,
                isDefaultForType: isDefaultForCaller,
                primaryTargetKind: primaryRoute.TargetKind,
                primaryUpstreamModel: mappedUpstreamModel,
                primaryPlatformType: primaryPlatformType);

            // fallback_target 只报管理员显式配置且当前可用的同用途继任目标，与运行时无条件继任回退严格一致；
            // auto_fallback_target 必须取调用方实际的不点名承接模型（先排他认领，无认领才看用途默认），
            // 与运行时 ModelResolver.TryResolveDefaultLogicalModelAsync 完全对齐；
            // 对不支持版本回退的异构原生/专职契约（SupportsAutoFallback=false，如 ASR/视频生成/图层拆分），两端统一输出 null。
            string? configuredFallback = null;
            if (requestContract.SupportsAutoFallback
                && !string.IsNullOrWhiteSpace(logical.FallbackTargetPublicId)
                && usablePublicIdByType.TryGetValue(logical.ModelType, out var sameTypeIds)
                && sameTypeIds.Contains(logical.FallbackTargetPublicId.Trim())
                && !string.Equals(logical.FallbackTargetPublicId.Trim(), logical.PublicId, StringComparison.OrdinalIgnoreCase))
            {
                configuredFallback = logical.FallbackTargetPublicId.Trim();
            }

            string? autoFallbackTarget = configuredFallback;
            if (requestContract.SupportsAutoFallback
                && autoFallbackTarget is null
                && callerAutoFallbackPublicIdByType.TryGetValue(logical.ModelType, out var callerDefault)
                && !string.Equals(callerDefault, logical.PublicId, StringComparison.OrdinalIgnoreCase))
            {
                autoFallbackTarget = callerDefault;
            }

            var entry = new JsonObject
            {
                ["id"] = logical.PublicId,
                ["name"] = logical.Name,
                ["object"] = "model",
                ["created"] = ToUnixSeconds(logical.CreatedAt),
                ["owned_by"] = "llm-gateway",
            };

            var pricedRoutes = new JsonArray();
            foreach (var route in logicalRoutes)
            {
                if (route.TargetKind != "model" || !priceByModelId.TryGetValue(route.TargetId, out var model)) continue;
                // 只有**显式**声明 USD 的才报价。
                //
                // 判据原先写成「是字符串且不是 USD 才跳过」——缺币种、null、或存成非字符串的
                // 那几种全都落进了「报价」这一支，而整个 pricing 段的 label 是写死的 "USD"。
                // 那些数字实际可能是人民币（记账侧的存量归一就把缺币种当 CNY），
                // 对方拿去算账差一个数量级（形状 1：判据比它该管的范围窄，「缺失」这种输入
                // 让它给出了相反答案）。宁可这条线路不报价——缺价是看得见的，报错价不是。
                var currency = model.GetValue("PriceCurrency", BsonNull.Value);
                if (!currency.IsString || !string.Equals(currency.AsString.Trim(), "USD", StringComparison.OrdinalIgnoreCase)) continue;

                var prompt = ReadDecimal(model, "InputPricePerMillion");
                var completion = ReadDecimal(model, "OutputPricePerMillion");
                var cached = ReadDecimal(model, "CachedInputPricePerMillion");
                var cacheWrite = ReadDecimal(model, "CacheWritePricePerMillion");
                var perCall = ReadDecimal(model, "PricePerCall");
                // 报价要么**配齐**，要么不报。
                //
                // 只配了一半（比如只有输入单价）时，计价那一侧对一次正常调用判的是 unpriced——
                // 整笔算不出钱。而清单若把那半边报出去，对方会把缺的那一维当成免费，
                // 照它估出来的账系统性偏低，而这个端点的契约写着「算不出就给 null」。
                // 判据与计价侧同源：有按次价就够（那时 token 价一分不叠），否则输入与输出都要有。
                if (perCall is null && (prompt is null || completion is null)) continue;

                // via 是给对方看「这条线路走的是哪个上游模型」，必须是人和机器都能用的名字。
                // 不许回落到 TargetId——那是我们的内部 Mongo id，对外既没有意义，也不该泄露。
                // 取值顺序：线路自己覆盖的上游模型名 > 物理模型登记的名字 > 不给这个字段。
                var via = route.UpstreamModelId is { Length: > 0 } overridden
                    ? overridden
                    : model.GetValue("ModelName", BsonNull.Value) is { IsString: true } registered
                        ? registered.AsString
                        : null;
                var routeNode = new JsonObject
                {
                    ["unit"] = perCall is not null ? "per_call" : "per_million_tokens",
                };
                if (via is { Length: > 0 }) routeNode["via"] = via;
                if (perCall is not null)
                {
                    // 按次计费时只报按次价。
                    //
                    // 计价那一侧（GatewayCostCalculator）在有按次价时**完全不看** token 单价，
                    // 这里若把两套价一起报出去，对方读到的是「两种都收」——他按这份清单估出来的
                    // 费用比实际高，而清单与账单说的是两件事。报价要和收费同一个口径，
                    // 不同口径的两份数字必然有一份是假的（形状 3：同一个判据分裂成两份）。
                    routeNode["call"] = perCall.Value.ToString("0.####");
                }
                else
                {
                    if (prompt is not null) routeNode["prompt"] = prompt.Value.ToString("0.####");
                    if (completion is not null) routeNode["completion"] = completion.Value.ToString("0.####");
                    // 两档缓存价报的是**实际会收的那个数**，不是「配了才报」。
                    //
                    // 计价那一侧的口径是 `缓存价 ?? 输入全价`：没配缓存价不等于缓存免费，
                    // 只等于「不知道」，于是按输入全价收。清单若只在显式配过时才报，
                    // 一个没配缓存价的模型对外看起来是「缓存不收费」，而每一个缓存 token
                    // 都在按提示词价计费——报价与收费又变成两件事（形状 3：同一个判据
                    // 在两处各写各的）。回落那一档同样报出来，两边说的才是同一个数。
                    var effectiveCacheRead = cached ?? prompt;
                    var effectiveCacheWrite = cacheWrite ?? prompt;
                    if (effectiveCacheRead is not null) routeNode["cached_prompt"] = effectiveCacheRead.Value.ToString("0.####");
                    if (effectiveCacheWrite is not null) routeNode["cache_write"] = effectiveCacheWrite.Value.ToString("0.####");
                }
                var source = model.GetValue("PriceSource", BsonNull.Value);
                if (source.IsString) routeNode["source"] = source.AsString;
                var observedAt = model.GetValue("PriceObservedAt", BsonNull.Value);
                if (observedAt.IsValidDateTime) routeNode["observed_at"] = observedAt.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ");
                pricedRoutes.Add(routeNode);
            }

            /*
              扩展字段，OpenAI SDK 遇到不认识的键直接忽略，兼容性不受影响。
              一条线路都算不出价时写 null 而不是省略：省略读起来像「免费」，null 是「算不出」。

              只有一部分线路算得出价时，光给那一部分是在说半句话：兑换所线路、以及价格缺失或
              配了一半的物理线路都不会出现在这份 routes 里，而加权轮转与故障转移照样会挑中它们。
              对方照这份报价估出来的数，在那些线路上根本不成立，却没有任何地方告诉他这件事
              （第 56 轮 review）。所以补一个 covers_all_routes：这份报价盖没盖住全部可用线路。
              用布尔而不是「给两个数让他自己比」——要读者自己算的结论等于没给结论。
            */
            entry["pricing"] = pricedRoutes.Count == 0
                ? null
                : new JsonObject
                {
                    ["currency"] = "USD",
                    ["routes"] = pricedRoutes,
                    ["covers_all_routes"] = pricedRoutes.Count == logicalRoutes.Count,
                };
            entry["capabilities"] = new JsonArray(logical.Capabilities.Select(x => (JsonNode)x!).ToArray());
            entry["model_type"] = logical.ModelType;
            entry["routing_strategy"] = string.IsNullOrWhiteSpace(logical.RoutingStrategy) ? "priority" : logical.RoutingStrategy.Trim().ToLowerInvariant();
            entry["classification"] = classification;
            entry["mapped_upstream_model"] = mappedUpstreamModel;
            entry["provider"] = primaryProviderName;
            entry["version"] = versionTag;
            entry["lifecycle"] = lifecycle;
            entry["deprecated"] = logical.Deprecated;
            entry["recommended_rank"] = logical.RecommendedRank;
            entry["is_default_for_type"] = logical.IsDefaultForType;
            entry["is_default_for_caller"] = isDefaultForCaller;
            entry["fallback_target"] = configuredFallback;
            entry["auto_fallback_target"] = autoFallbackTarget;
            entry["auto_fallback_header"] = GatewayModelCatalogPolicy.FallbackHeaderName + ": " + GatewayModelCatalogPolicy.FallbackHeaderAutoValue;
            entry["request_contract"] = SerializeContract(requestContract);

            data_.Add(entry);
        }

        return new JsonObject { ["object"] = "list", ["data"] = data_ };
    }

    /// <summary>
    /// 最新模型推荐与强类型请求契约查询：<c>GET /v1/models/recommendations</c>。
    /// 与 <c>GET /v1/models</c> 共用完全一致的租户/调用方/能力/名录门/健康过滤，绝不泄露越权或不可用模型。
    /// </summary>
    public static async Task<JsonObject> BuildRecommendationsAsync(
        LlmGatewayDataContext data,
        IConfiguration config,
        string tenantId,
        string? appCallerCode,
        string? modelType,
        string? classification,
        bool includeDeprecated,
        CancellationToken ct)
    {
        var catalog = await BuildAsync(data, config, tenantId, appCallerCode, ct);
        return ProjectRecommendations(catalog, modelType, classification, includeDeprecated);
    }

    /// <summary>纯投影逻辑：把已授权目录筛成排序后的推荐清单与各用途默认映射，供单测直接断言。</summary>
    public static JsonObject ProjectRecommendations(
        JsonObject catalog,
        string? modelType = null,
        string? classification = null,
        bool includeDeprecated = false)
    {
        var wantedType = modelType?.Trim();
        var wantedTier = GatewayModelCatalogPolicy.NormalizeTier(classification);
        var source = catalog["data"]?.AsArray() ?? new JsonArray();

        var recommendedDefaults = new JsonObject();
        var candidates = new List<JsonObject>();

        foreach (var node in source)
        {
            if (node is not JsonObject item) continue;
            var itemType = item["model_type"]?.GetValue<string>() ?? string.Empty;
            var isDeprecated = item["deprecated"]?.GetValue<bool>() == true;
            var isDefault = item["is_default_for_caller"]?.GetValue<bool>()
                ?? (item["is_default_for_type"]?.GetValue<bool>() == true);
            var id = item["id"]?.GetValue<string>() ?? string.Empty;

            if (isDefault && !isDeprecated && itemType.Length > 0 && id.Length > 0 && !recommendedDefaults.ContainsKey(itemType))
                recommendedDefaults[itemType] = id;

            if (!string.IsNullOrWhiteSpace(wantedType)
                && !string.Equals(itemType, wantedType, StringComparison.OrdinalIgnoreCase))
                continue;

            var itemTier = item["classification"]?.GetValue<string>() ?? GatewayModelCatalogPolicy.PinnedModel;
            if (wantedTier is not null && !string.Equals(itemTier, wantedTier, StringComparison.OrdinalIgnoreCase))
                continue;

            if (!includeDeprecated && isDeprecated)
                continue;

            candidates.Add(item);
        }

        var ordered = candidates
            .OrderBy(item => item["deprecated"]?.GetValue<bool>() == true ? 1 : 0)
            .ThenBy(item => item["recommended_rank"] is JsonValue rankVal && rankVal.TryGetValue<int>(out var rank) && rank > 0 ? rank : int.MaxValue)
            .ThenByDescending(item => (item["is_default_for_caller"]?.GetValue<bool>()
                ?? (item["is_default_for_type"]?.GetValue<bool>() == true)) ? 1 : 0)
            .ThenBy(item => item["id"]?.GetValue<string>() ?? string.Empty, StringComparer.Ordinal)
            .ToList();

        var dataArray = new JsonArray();
        foreach (var item in ordered)
        {
            var clone = (JsonObject)item.DeepClone();
            clone["object"] = "model_recommendation";
            dataArray.Add(clone);
        }

        return new JsonObject
        {
            ["object"] = "list",
            ["api_version"] = GatewayModelCatalogPolicy.RecommendationsApiVersion,
            ["auto_fallback_header"] = GatewayModelCatalogPolicy.FallbackHeaderName + ": " + GatewayModelCatalogPolicy.FallbackHeaderAutoValue,
            ["filters"] = new JsonObject
            {
                ["model_type"] = string.IsNullOrWhiteSpace(wantedType) ? null : wantedType.ToLowerInvariant(),
                ["classification"] = wantedTier,
                ["include_deprecated"] = includeDeprecated,
            },
            ["recommended_defaults"] = recommendedDefaults,
            ["data"] = dataArray,
        };
    }

    public static JsonObject SerializeContract(GatewayModelRequestContract contract) => new()
    {
        ["model_type"] = contract.ModelType,
        ["preferred_endpoint"] = contract.PreferredEndpoint,
        ["allowed_endpoints"] = new JsonArray(contract.AllowedEndpoints.Select(x => (JsonNode)x!).ToArray()),
        ["protocol"] = contract.Protocol,
        ["content_type"] = contract.ContentType,
        ["response_mode"] = contract.ResponseMode,
        ["required_parameters"] = new JsonArray(contract.RequiredParameters.Select(x => (JsonNode)x!).ToArray()),
        ["supported_parameters"] = new JsonArray(contract.SupportedParameters.Select(x => (JsonNode)x!).ToArray()),
        ["forbidden_parameters"] = new JsonArray(contract.ForbiddenParameters.Select(x => (JsonNode)x!).ToArray()),
        ["supports_auto_fallback"] = contract.SupportsAutoFallback,
        ["fallback_header"] = contract.FallbackHeader,
    };

    private static List<GatewayModelOffering> OrderRoutesByStrategy(
        string? routingStrategy,
        List<GatewayModelOffering> routes)
    {
        var byId = routes.ToDictionary(x => x.Id, StringComparer.Ordinal);
        var candidates = routes
            .Select(r => new GatewayRouteSelection.RouteCandidate(
                r.Id,
                r.Priority,
                r.Weight,
                (int)r.HealthStatus,
                r.Enabled,
                TargetUsable: true,
                AvgLatencyMs: r.AvgLatencyMs))
            .ToList();
        var queued = GatewayRouteSelection.QueueByStrategy(candidates, routingStrategy, seed: 0);
        if (queued.Count == 0)
        {
            return routes
                .OrderBy(r => r.Priority)
                .ThenBy(r => r.Id, StringComparer.Ordinal)
                .ToList();
        }

        var ordered = queued.Select(x => byId[x.Id]).ToList();
        var seen = queued.Select(x => x.Id).ToHashSet(StringComparer.Ordinal);
        foreach (var rest in routes
            .Where(r => !seen.Contains(r.Id))
            .OrderBy(r => r.Priority)
            .ThenBy(r => r.Id, StringComparer.Ordinal))
        {
            ordered.Add(rest);
        }
        return ordered;
    }

    private static decimal? ReadDecimal(BsonDocument doc, string field)
    {
        if (!doc.TryGetValue(field, out var value) || value.IsBsonNull) return null;
        try { return value.ToDecimal(); }
        catch { return null; }
    }

    public static JsonObject BuildNotFound(string modelId) => new()
    {
        ["error"] = new JsonObject
        {
            ["message"] = $"模型 {modelId} 不在这把密钥可用的白名单里",
            ["type"] = "invalid_request_error",
            ["param"] = "model",
            ["code"] = "model_not_found",
        },
    };

    public static string Serialize(JsonNode node, JsonSerializerOptions options)
        => node.ToJsonString(new JsonSerializerOptions(options) { PropertyNamingPolicy = null });
}
