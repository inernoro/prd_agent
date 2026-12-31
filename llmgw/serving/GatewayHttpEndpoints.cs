using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.Services.AssetStorage;
using PrdAgent.Core.LlmGateway;
using PrdAgent.GatewayTransport;

namespace PrdAgent.LlmGatewayHost;

/// <summary>
/// serving 网关的 HTTP 端点装配（SSOT）。
/// 命名空间用 PrdAgent.LlmGatewayHost（非 PrdAgent.LlmGateway）——后者会与
/// PrdAgent.Infrastructure.LlmGateway.LlmGateway 类型的非限定引用在引用方撞车（CS0118）。Program.cs 与集成自测共用同一份端点映射，
/// 避免端点逻辑在测试里复制一份导致漂移。设计见 doc/design.platform.llm-gateway.physical-isolation.md。
/// </summary>
public static class GatewayHttpEndpoints
{
    private const string GatewayRequestIdItemKey = "llmgw.request.id";

    private static readonly JsonSerializerOptions SnakeJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    /// <summary>
    /// 装配 X-Gateway-Key 密钥门 + /gw/v1/* 全部 serving 端点。
    /// </summary>
    /// <param name="app">已 build 的 WebApplication。</param>
    /// <param name="jsonOpts">PascalCase JSON 口径（SSE 手动序列化复用）。</param>
    /// <param name="gatewayApiKey">内部 M2M 共享密钥（X-Gateway-Key）。</param>
    /// <param name="gitCommit">healthz 回显的构建 commit。</param>
    public static void MapGatewayServingEndpoints(
        this WebApplication app,
        JsonSerializerOptions jsonOpts,
        string gatewayApiKey,
        string gitCommit)
    {
        var configuredInternalTenantId = app.Configuration["LlmGateway:InternalTenantId"]?.Trim();
        var internalTenantId = string.IsNullOrWhiteSpace(configuredInternalTenantId)
            ? GatewayTenantDefaults.InternalTenantId
            : configuredInternalTenantId;
        // 服务密钥门（内部 M2M，不走 JWT）：
        // - /gw/v1/* 除 healthz 外必须带 key，readyz 也不能公网匿名读取依赖状态。
        // - 迁移期共享 key 只服务 MAP；新接入方使用 llmgw_service_keys 的 scoped key。
        // - /v1/chat/completions 是给 sidecar / OpenAI-compatible M2M 客户端用的兼容入口，
        //   同样只接受 gateway key；为兼容 OpenAI SDK，允许 Authorization: Bearer <key>。
        app.Use(async (context, next) =>
        {
            // These endpoints have their own trusted CDS issuer/task-capability authentication and physical token admission.
            // They can resolve only an encrypted personal credential; never a platform pool.
            if (context.GetEndpoint()?.Metadata.GetMetadata<CodeReviewUserKeyEndpoint>() is not null) { await next(); return; }
            var path = GatewayTaskRoutePolicy.Normalize(context.Request.Path.Value ?? string.Empty);
            // serving只承载网关数据面。新增已匹配端点默认进密钥/任务门，遗漏业务治理方法也不能发送上游。
            var protectedNewEndpoint = context.GetEndpoint() is not null
                && !GatewayTaskRoutePolicy.IsAnonymousProbe(context.Request.Method, path);
            var protectedGatewayPath = path.StartsWith("/gw/v1", StringComparison.OrdinalIgnoreCase)
                                       && !path.Equals("/gw/v1/healthz", StringComparison.OrdinalIgnoreCase)
                                       // 深度自检同样匿名：CDS 的自定义探针**刻意不携带任何密钥**
                                       // （探测令牌绝不发给外部地址，见 uptime-custom-monitor 的 httpProbe），
                                       // 要鉴权它就永远打不进来。代价是可控的——这个端点只回计数与窗口，
                                       // 不含任何异常文本、路径或堆栈，泄漏面就是「这个网关最近崩没崩过」。
                                       && !path.Equals("/gw/v1/healthz/deep", StringComparison.OrdinalIgnoreCase)
                                       // 脱敏就绪（CDS 容器就绪门控打的就是这条）：同样匿名，同样只因为
                                       // 带密钥就永远打不进来——CDS 的 HTTP 就绪探针是匿名 GET 且把一切
                                       // < 500 当就绪，所以把带密钥门的 readyz 声明成就绪路径，等于让 401
                                       // 冒充「就绪」，依赖状态一次都不会被评估。
                                       // 代价与 healthz/deep 同一口径：这条只用状态码表态（200 / 503），
                                       // 正文只有 status / commit / time，**不含组件名、耗时与摘要**，
                                       // 泄漏面就是「这个网关此刻能不能干活」。要明细仍然只能走 readyz。
                                       && !path.Equals("/gw/v1/healthz/ready", StringComparison.OrdinalIgnoreCase);
            var protectedCompatPath =
                IsOpenAiCompatibleProtectedPath(path)
                || path.Equals("/v1/messages", StringComparison.OrdinalIgnoreCase)
                || path.StartsWith("/v1beta/models/", StringComparison.OrdinalIgnoreCase)
                || path.StartsWith("/gemini/v1beta/models/", StringComparison.OrdinalIgnoreCase);
            if (protectedNewEndpoint || protectedGatewayPath || protectedCompatPath)
            {
                var providedKey = ResolveProvidedGatewayKey(context);
                var authorizer = context.RequestServices.GetService<IGatewayScopedKeyAuthorizer>();
                var authorizationInputs = authorizer != null
                    ? await ResolveScopedAuthorizationInputsAsync(context, path)
                    : new GatewayAuthorizationInputs(
                        ResolveHeader(context, "X-Gateway-Source") ?? "external",
                        ResolveHeader(context, "X-Gateway-App-Caller") ?? string.Empty,
                        ResolveIngressProtocol(path),
                        ResolveRequiredScope(path));
                if (authorizationInputs.ErrorCode is not null)
                {
                    context.Response.StatusCode = StatusCodes.Status403Forbidden;
                    context.Response.ContentType = "application/json";
                    await context.Response.WriteAsync(JsonSerializer.Serialize(new
                    {
                        error = new { code = authorizationInputs.ErrorCode, message = authorizationInputs.ErrorDetail },
                    }, jsonOpts));
                    return;
                }
                var authorization = authorizer == null
                    ? new GatewayKeyAuthorization(
                        HasGatewayKey(context, gatewayApiKey),
                        HasGatewayKey(context, gatewayApiKey),
                        StatusCodes.Status401Unauthorized,
                        "GATEWAY_KEY_INVALID",
                        "gateway key rejected",
                        KeyId: "legacy-map-shared",
                        TenantId: internalTenantId,
                        LegacySharedKey: true,
                        ClientCode: "map-internal",
                        Environment: "production",
                        KeyPrefixSnapshot: "internal",
                        AuthenticatedSourceSystem: "map")
                    : await authorizer.AuthorizeAsync(
                        providedKey ?? string.Empty,
                        gatewayApiKey,
                        authorizationInputs.SourceSystem,
                        authorizationInputs.AppCallerCode,
                        authorizationInputs.IngressProtocol,
                        authorizationInputs.RequiredScope,
                        context.Connection.RemoteIpAddress,
                        context.RequestAborted,
                        authorizationInputs.AllowSingleAppCallerInference,
                        path);
                if (!authorization.Allowed)
                {
                    await WriteRejectedGatewayRequestLogAsync(
                        context,
                        authorization,
                        authorizationInputs,
                        path,
                        context.RequestAborted);
                    context.Response.StatusCode = authorization.StatusCode;
                    context.Response.ContentType = "application/json";
                    await context.Response.WriteAsync(JsonSerializer.Serialize(new
                    {
                        error = new { code = authorization.ErrorCode, message = authorization.Detail },
                    }, jsonOpts));
                    return;
                }
                if (authorizationInputs.AllowSingleAppCallerInference
                    && !string.IsNullOrWhiteSpace(authorization.ResolvedAppCallerCode))
                {
                    authorizationInputs = authorizationInputs with
                    {
                        AppCallerCode = authorization.ResolvedAppCallerCode,
                    };
                }
                context.Items["llmgw.key.authorization"] = authorization;
                authorizationInputs = authorizationInputs with
                {
                    SourceSystem = authorization.AuthenticatedSourceSystem
                        ?? (authorization.LegacySharedKey || authorization.RuntimeGrant is not null ? "map" : "external"),
                };
                context.Items["llmgw.key.authorization.inputs"] = authorizationInputs;

                var readOnly = GatewayTaskRoutePolicy.IsReadOnlyOperation(context.Request.Method, path,
                    (context.GetEndpoint() as Microsoft.AspNetCore.Routing.RouteEndpoint)?.RoutePattern.RawText);
                var paid = GatewayTaskRoutePolicy.IsAdmittedPaidOperation(context.Request.Method, path);
                GatewayTaskAdmissionDecision admission;
                var sidecarValidation = GatewayRuntimeGrantPurposePolicy.IsTaskSidecar(authorization.RuntimeGrant) && paid
                    ? await ValidateTaskSidecarRequestAsync(context, authorization.RuntimeGrant!) : GatewayTaskAdmissionDecision.Allow();
                if (!sidecarValidation.Allowed) admission = sidecarValidation;
                else if (!readOnly && !paid)
                    admission = GatewayTaskAdmissionDecision.Deny("GATEWAY_ROUTE_NOT_ADMITTED", "此操作尚未获准执行，已停止本次调用；请使用已开放的业务入口。");
                else if (paid || context.Request.Headers.ContainsKey(GatewayTaskAdmission.HeaderName) || authorization.RuntimeGrant is not null)
                {
                    var taskAdmission = context.RequestServices.GetService<IGatewayTaskAdmission>();
                    admission = taskAdmission is null
                        ? GatewayTaskAdmissionDecision.Deny("TASK_ADMISSION_UNAVAILABLE", "任务授权服务暂时不可用，已停止本次调用；请稍后重试。", 503)
                        : await taskAdmission.AdmitAsync(context, authorization, authorizationInputs.AppCallerCode, paid, CancellationToken.None);
                }
                else admission = GatewayTaskAdmissionDecision.Allow();
                if (admission.Allowed && paid && GatewayRuntimeGrantPurposePolicy.IsTaskSidecar(authorization.RuntimeGrant))
                {
                    try
                    {
                        var counter = context.RequestServices.GetService<IGatewayRuntimeGrantCallCounter>();
                        // SDK sidecar 使用既有按次票据；金额绑定票据必须在物理发送端解析路由与输出上限。
                        // 此处传真实请求字节，零输出上限会令意外的金额绑定票据安全拒绝。
                        var reserved = counter is null ? null : await counter.TryReserveAsync(authorization.RuntimeGrant!,
                            new GatewayRuntimeGrantCallRequest(TrackGatewayRequestId(context),
                                checked((int)context.Request.Body.Length), 0), CancellationToken.None);
                        if (reserved is null || !reserved.Allowed)
                            admission = GatewayTaskAdmissionDecision.Deny(reserved?.ErrorCode ?? "GATEWAY_RUNTIME_GRANT_ADMISSION_UNAVAILABLE",
                                "当前执行器授权已失效或次数已用尽，已停止调用；请重新发起任务。", reserved?.StatusCode ?? 503);
                    }
                    catch (Exception ex)
                    {
                        context.RequestServices.GetService<ILogger<GatewayTaskAdmission>>()?.LogError(ex, "[GatewayTaskAdmission] executor authorization storage unavailable");
                        admission = GatewayTaskAdmissionDecision.Deny("GATEWAY_RUNTIME_GRANT_ADMISSION_UNAVAILABLE",
                            "执行器授权服务暂时不可用，已停止调用；请稍后重新发起任务。", 503);
                    }
                }
                if (!admission.Allowed)
                {
                    await WriteRejectedGatewayRequestLogAsync(context, authorization, authorizationInputs, path,
                        CancellationToken.None, admission.StatusCode, admission.ErrorCode);
                    context.Response.StatusCode = admission.StatusCode;
                    context.Response.ContentType = "application/json";
                    await context.Response.WriteAsync(JsonSerializer.Serialize(new
                    {
                        error = new { code = admission.ErrorCode, message = admission.Message },
                    }, jsonOpts));
                    return;
                }
                if (admission.Permit is not null)
                    context.Items[GatewayTaskAdmission.HttpContextPermitKey] = admission.Permit;
                if (paid)
                {
                    context.Items[GatewayInvocationAuthority.PaidAdmissionKey] = true;
                    context.Items[GatewayInvocationAuthority.AdmittedCallerKey] = authorizationInputs.AppCallerCode;
                }

                // Quickstart dry-run 必须走真实协议 URL 和 scoped key 鉴权，但在模型解析、预算预占
                // 与上游发送之前结束。成功的 dry-run 仍写入带工作负载身份的租户日志，便于从
                // requestId 直接验收完整接入边界。
                if (IsQuickstartDryRun(context)
                    && await TryHandleQuickstartDryRunAsync(context, authorization, authorizationInputs, path, jsonOpts))
                {
                    return;
                }
            }

            var budgetCoordinator = context.RequestServices.GetService<GatewayBudgetCoordinator>();
            if (budgetCoordinator == null)
            {
                await next();
                return;
            }

            var pipelineThrew = false;
            try
            {
                await next();
            }
            catch
            {
                pipelineThrew = true;
                throw;
            }
            finally
            {
                if (context.Items.TryGetValue(GatewayBudgetCoordinator.HttpContextLeaseKey, out var leaseValue)
                    && leaseValue is GatewayBudgetLease lease)
                {
                    var outcomeUnknown = context.Items.TryGetValue(
                                             GatewayBudgetCoordinator.HttpContextOutcomeUnknownKey,
                                             out var outcomeValue)
                                         && outcomeValue is true;
                    var finalStatusCode = context.Items.TryGetValue(
                                              GatewayBudgetCoordinator.HttpContextFinalStatusCodeKey,
                                              out var finalStatusValue)
                                          && finalStatusValue is int specializedStatusCode
                        ? specializedStatusCode
                        : context.Response.StatusCode;
                    await budgetCoordinator.FinalizeAsync(
                        lease,
                        finalStatusCode,
                        pipelineThrew,
                        outcomeUnknown);
                }
            }
        });

        // 已通过密钥门、但在入口校验或上游阶段失败的请求也必须可按工作负载身份审计。
        // LlmGateway 已落过生命周期日志时不重复写；入口在开始调用前失败时补一条最小记录。
        app.Use(async (context, next) =>
        {
            await next();
            if (context.Response.StatusCode < StatusCodes.Status400BadRequest
                || context.Items["llmgw.key.authorization"] is not GatewayKeyAuthorization authorization
                || context.Items["llmgw.key.authorization.inputs"] is not GatewayAuthorizationInputs inputs
                || context.Items[LlmRequestLogContextItems.LifecycleStarted] is true)
            {
                return;
            }

            await WriteRejectedGatewayRequestLogAsync(
                context,
                authorization,
                inputs,
                context.Request.Path.Value ?? string.Empty,
                CancellationToken.None,
                context.Response.StatusCode,
                context.Items["llmgw.route.failure-code"] as string ?? "GATEWAY_REQUEST_REJECTED");
        });

        app.MapGatewayConsumptionRetries();
        app.MapGet("/gw/v1/healthz", () => Results.Content(JsonSerializer.Serialize(new
        {
            status = "ok",
            commit = gitCommit,
            time = DateTime.UtcNow.ToString("o"),
        }, jsonOpts), "application/json"));

        // 脱敏就绪：与 readyz 判据完全同源（同一个 IGatewayServingReadinessProbe），
        // 区别只在**端出多少**——这里只有一个状态码加三个字段，readyz 才给逐组件明细。
        // 探针自带缓存（LlmGateway:Readiness:CacheSeconds，默认 10 秒）与单飞锁，
        // 所以匿名可达不构成打穿依赖的放大面：一个缓存窗口内最多真探一次。
        app.MapGet("/gw/v1/healthz/ready", async (
            HttpContext http,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services) =>
        {
            var probe = services.GetService<IGatewayServingReadinessProbe>();
            var ready = probe != null && (await probe.CheckAsync(http.RequestAborted)).Ready;
            return Results.Content(
                JsonSerializer.Serialize(new
                {
                    status = ready ? "ready" : "not-ready",
                    commit = gitCommit,
                    time = DateTime.UtcNow.ToString("o"),
                }, jsonOpts),
                "application/json",
                statusCode: ready ? StatusCodes.Status200OK : StatusCodes.Status503ServiceUnavailable);
        });

        // 深度自检：把「最近有没有崩过」端出成 IETF draft-inadarei-api-health-check
        // 的 application/health+json，供 CDS 的 health-json 探针按结构化判据判定
        // （componentId=serving.unhandled-exceptions，断言 observedValue == 0）。
        //
        // 刻意**始终返回 200**：端点自己活着与被监控的东西是否健康，是两件事。
        // 回 503 会让 CDS 先撞上状态码规则，错误信息退化成「HTTP 503 不在期望范围」，
        // 而不是「observedValue=3，期望 eq 0」——后者才排得动障。
        app.MapGet("/gw/v1/healthz/deep", (
            [Microsoft.AspNetCore.Mvc.FromServices] ServingFaultTracker faults) =>
        {
            var count = faults.CountWithinWindow();
            var requests = faults.RequestsWithinWindow();
            var now = DateTime.UtcNow;
            var pass = count == 0;
            return Results.Content(JsonSerializer.Serialize(new
            {
                status = pass ? "pass" : "fail",
                version = "1",
                serviceId = "llmgw-serving",
                description = "LLM Gateway serving 深度自检",
                commit = gitCommit,
                checks = new Dictionary<string, object[]>
                {
                    // check 用 Dictionary 而不是匿名对象：自描述段的键是 `cds:monitor`，
                    // 带冒号，匿名类型的属性名写不出来。键名带冒号是刻意的——
                    // 与 health+json 里「组件:度量」的键同风格，不会与 IETF 草案的保留字相撞。
                    ["serving:unhandled-exceptions"] = new object[]
                    {
                        new Dictionary<string, object?>
                        {
                            ["componentId"] = "serving.unhandled-exceptions",
                            ["componentType"] = "system",
                            ["observedValue"] = count,
                            ["observedUnit"] = "count",
                            ["status"] = pass ? "pass" : "fail",
                            ["time"] = now.ToString("o"),
                            // 只给数与口径，不给异常内容——这个端点是匿名的。
                            ["output"] = pass
                                ? $"最近 {faults.WindowMinutes} 分钟无未处理异常"
                                : $"最近 {faults.WindowMinutes} 分钟出现 {count} 次未处理异常，累计 {faults.TotalSinceStart} 次；详情见容器日志",
                            // 自描述：告诉 CDS 该怎么监控这一条（监控自发现协议）。
                            // 它只说「判什么」——**打哪个地址由 CDS 侧登记的端点决定**，
                            // 在这里写地址一律无效，那是这套协议的安全命门。
                            ["cds:monitor"] = new
                            {
                                name = "网关 serving 近期未处理异常数",
                                field = "observedValue",
                                op = "eq",
                                value = 0,
                                intervalSeconds = 21600,
                                failuresToAlarm = 1,   // 未处理异常不去抖：出现一次就是一次
                                severity = "P0",
                                observeMode = "passive",
                                sampleComponentId = "serving.requests",
                                // 自称生产：跑在分支预览上时 CDS 按地址判成分支预览并压过这句自称，
                                // 所以写 production 不会让临时分支混进负责人的第一屏。
                                environment = "production",
                                // 对外只出业务名与红绿，不出地址、判据、日志——这条可以公开。
                                publicVisible = true,
                                publicName = "AI 网关",
                            },
                        },
                    },
                    // 「零异常」这条判据的分母。窗口里一次真实调用都没有时，
                    // 「零异常」与「全部成功」长得一模一样——判成健康就是假绿。
                    // 探针自己那几条路径不计入（见 ServingFaultTrackingMiddleware.IsProbePath）。
                    ["serving:requests"] = new object[]
                    {
                        new Dictionary<string, object?>
                        {
                            ["componentId"] = "serving.requests",
                            ["componentType"] = "system",
                            ["observedValue"] = requests,
                            ["observedUnit"] = "count",
                            ["status"] = requests > 0 ? "pass" : "warn",
                            ["time"] = now.ToString("o"),
                            ["output"] = requests > 0
                                ? $"最近 {faults.WindowMinutes} 分钟有 {requests} 次真实调用"
                                : $"最近 {faults.WindowMinutes} 分钟没有任何真实调用——上面那条零异常不作数",
                            ["cds:monitor"] = new
                            {
                                name = "网关 serving 近期真实调用数",
                                field = "observedValue",
                                op = "gt",
                                value = 0,
                                intervalSeconds = 21600,
                                failuresToAlarm = 2,   // 一个安静的窗口不值得叫人，连着两个才值得问一句
                                severity = "P2",
                                environment = "production",
                                // 「有没有人在用」是内部判据，对外说它没有意义，不公开。
                                publicVisible = false,
                            },
                        },
                    },
                },
            }, jsonOpts), "application/health+json");
        });

        app.MapGet("/gw/v1/readyz", async (
            HttpContext http,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services) =>
        {
            var probe = services.GetService<IGatewayServingReadinessProbe>();
            if (probe == null)
            {
                return Results.Content(JsonSerializer.Serialize(new
                {
                    status = "not-ready",
                    commit = gitCommit,
                    time = DateTime.UtcNow.ToString("o"),
                    reason = "readiness-probe-not-registered",
                }, jsonOpts), "application/json", statusCode: StatusCodes.Status503ServiceUnavailable);
            }

            var snapshot = await probe.CheckAsync(http.RequestAborted);
            var payload = JsonSerializer.Serialize(new
            {
                status = snapshot.Ready ? "ready" : "not-ready",
                commit = gitCommit,
                time = snapshot.CheckedAt.ToString("o"),
                components = snapshot.Components.Select(x => new
                {
                    name = x.Name,
                    ready = x.Ready,
                    durationMs = x.DurationMs,
                    summary = x.Summary,
                }),
            }, jsonOpts);
            return Results.Content(
                payload,
                "application/json",
                statusCode: snapshot.Ready
                    ? StatusCodes.Status200OK
                    : StatusCodes.Status503ServiceUnavailable);
        });

        // 协议路由 dry-run 自检：不访问上游、不写 appCaller 注册表、不递增限流窗口。
        // 用于维护窗口第一步确认四类入口协议能落到同一套 IR 与路由元数据。
        app.MapGet("/gw/v1/route-self-test", () =>
        {
            var cases = BuildRouteSelfTestCases();
            var passed = cases.Count(x => x.Passed);
            return Results.Json(new RouteSelfTestResponse(
                Status: passed == cases.Count ? "ok" : "failed",
                Mode: "dry-run",
                UpstreamCalled: false,
                Total: cases.Count,
                Passed: passed,
                Cases: cases), jsonOpts);
        });

        // 原生无状态 Responses：只装配既有治理与核心传输，不改旧兼容入口。
        app.MapPost("/gw/v1/responses", async (
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            IServiceProvider services) =>
        {
            var body = await ReadJsonBodyAsync(http.Request, CancellationToken.None);
            var runtimeGrant = GetVerifiedRuntimeGrant(http);
            if (body is not null && runtimeGrant is not null)
                ApplyRuntimeGrantPolicy(body, runtimeGrant);
            if (PrdAgent.Infrastructure.LlmGateway.LlmGateway.ValidateNativeResponsesBody(body) is { } invalid)
            {
                await WriteCompatErrorAsync(http, invalid.ErrorMessage!, "invalid_request_error", invalid.ErrorCode, invalid.StatusCode);
                return;
            }
            var nativeBody = body!;
            var requestId = TrackGatewayRequestId(http);
            var stream = ReadBool(nativeBody, "stream");
            var model = runtimeGrant is null ? ReadString(nativeBody, "model") : runtimeGrant.Model;
            var pool = runtimeGrant is null ? ResolveCompatModelPoolId(http, nativeBody) : runtimeGrant.ModelPoolId;
            // gw-native 是内部路：MAP 侧代理先剥掉运行时自带的 pin，再按自己冻结的快照盖上去。
            // 兼容入口（/v1/*）一律拒绝客户端自带 pin（见 RejectClientSuppliedPinnedTarget），
            // 那条禁令按 gw-native / 兼容两分面划界，不覆盖这一条。
            var (declaredPlatform, declaredPinnedModel) = ReadDeclaredPinnedTarget(http, nativeBody);
            var platform = runtimeGrant is null ? declaredPlatform : runtimeGrant.PinnedPlatformId;
            var pinnedModel = runtimeGrant is null ? declaredPinnedModel : runtimeGrant.PinnedModelId;
            var policy = runtimeGrant is null
                ? ResolveCompatModelPolicy(http, nativeBody, model, platform, pinnedModel)
                : !string.IsNullOrWhiteSpace(pool) ? "pool"
                : !string.IsNullOrWhiteSpace(platform) ? "pinned"
                : "pinned";
            var strict = runtimeGrant?.RequireDeclaredParameters ?? ReadProviderRequireParameters(nativeBody);
            var runId = runtimeGrant?.RunId ?? ResolveCompatRunId(http, nativeBody);
            var allowVersionFallback = runtimeGrant is null && ResolveCompatAllowVersionFallback(http, nativeBody);
            StripGatewayRoutingFields(nativeBody);
            // provider 是本网关的路由信封，不属于原生 OpenAI JSON；未知选项不可悄悄丢弃。
            if (nativeBody["provider"] is JsonObject provider)
            {
                provider.Remove("require_parameters");
                if (provider.Count != 0)
                {
                    await WriteCompatErrorAsync(http, "原生通道不支持该 provider 选项", "invalid_request_error", "NATIVE_PROVIDER_OPTION_UNSUPPORTED", 400);
                    return;
                }
                nativeBody.Remove("provider");
            }
            // 图片属于输入能力，不改变已冻结的业务调用方类型；核心能力门会单独校验视觉支持。
            var requestType = runtimeGrant?.ModelType ?? ModelTypes.Chat;
            if (requestType is not (ModelTypes.Chat or ModelTypes.Code))
            {
                await WriteCompatErrorAsync(http, "设计授权的模型用途无效", "invalid_request_error", "RUNTIME_GRANT_MODEL_TYPE_INVALID", 400);
                return;
            }
            var ingress = new GatewayIngressRequest
            {
                RequestId = requestId,
                SourceSystem = runtimeGrant is null ? ResolveHeader(http, "X-Gateway-Source") ?? "map" : "map",
                IngressProtocol = "gw-native",
                AppCallerCode = runtimeGrant?.AppCallerCode ?? ResolveVerifiedAppCaller(http, string.Empty),
                RequestType = requestType,
                ExpectedModel = policy == "pool" && !string.IsNullOrWhiteSpace(pool) ? pool : model,
                ModelPoolId = pool,
                ModelPolicy = policy,
                PinnedPlatformId = platform,
                PinnedModelId = pinnedModel,
                ParameterPolicy = strict ? "strict-require" : "default-drop",
                RequestBody = nativeBody,
                Context = new GatewayRequestContext
                {
                    RequestId = requestId, RunId = runId,
                    SessionId = ResolveHeader(http, "X-Gateway-Session-Id"),
                    UserId = runtimeGrant?.UserId ?? ResolveHeader(http, "X-Gateway-User-Id"),
                    GatewayTransport = GatewayTransports.Http,
                    AllowVersionFallback = allowVersionFallback,
                },
            };
            if (string.IsNullOrWhiteSpace(ingress.AppCallerCode))
            {
                await WriteCompatErrorAsync(http, "原生通道需要已授权调用方", "invalid_request_error", "APP_CALLER_REQUIRED", 400);
                return;
            }
            var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
            if (await TryWriteGovernanceErrorAsync(http, governance)) return;
            // 既有提示词治理只会生成 Chat messages；有启用策略时明确拒绝，不能绕过或偷偷转换。
            var promptPolicy = await GatewayPromptPolicyApplier.ApplyAsync(services, ingress.ToGatewayRequest(stream), CancellationToken.None);
            if (!promptPolicy.Success || !string.IsNullOrWhiteSpace(promptPolicy.Request.Context?.PromptPolicyId))
            {
                await WriteCompatErrorAsync(http, promptPolicy.ErrorMessage ?? "当前提示词策略未支持原生 Responses", "invalid_request_error",
                    promptPolicy.ErrorCode ?? "NATIVE_RESPONSES_PROMPT_POLICY_UNSUPPORTED", 400);
                return;
            }
            var request = ApplyVerifiedRawRequestContext(http, new GatewayRawRequest
            {
                AppCallerCode = ingress.AppCallerCode, ModelType = requestType,
                EndpointPath = "/v1/responses", RequestBody = nativeBody,
                Context = ingress.Context,
                TimeoutSeconds = 900,
            }, ingress);
            using var scope = OpenContextScope(accessor, request.Context, request.ModelType, request.AppCallerCode);
            await RunWithRequestCancellationAsync(http, services, request.AppCallerCode, requestId, async token =>
            {
                var resolution = await gateway.ResolveModelAsync(request.AppCallerCode, request.ModelType,
                    request.ExpectedModel, request.PinnedPlatformId, request.PinnedModelId, token);
                ApplyFallbackResponseHeaders(http, request.ExpectedModel, resolution);
                Func<GatewayNativeAdmissionContext, CancellationToken, Task<GatewayRawResponse?>>? admit = null;
                IGatewayRuntimeGrantCallCounter? runtimeCounter = null;
                if (runtimeGrant is not null)
                {
                    runtimeCounter = services.GetService<IGatewayRuntimeGrantCallCounter>();
                    admit = async (context, admissionToken) =>
                    {
                        if (runtimeCounter is null)
                            return GatewayRawResponse.Fail(
                                "GATEWAY_RUNTIME_GRANT_ADMISSION_UNAVAILABLE",
                                "运行时授权计数服务不可用",
                                StatusCodes.Status503ServiceUnavailable);
                        var admission = await runtimeCounter.TryReserveAsync(
                            runtimeGrant,
                            new GatewayRuntimeGrantCallRequest(
                                context.RequestId,
                                context.RequestBodyUtf8Bytes,
                                context.EffectiveMaxOutputTokens,
                                context.LogicalModelPublicId,
                                context.Provider,
                                context.Model,
                                context.OfferingId),
                            admissionToken);
                        return admission.Allowed
                            ? null
                            : GatewayRawResponse.Fail(
                                admission.ErrorCode,
                                admission.Detail,
                                admission.StatusCode);
                    };
                }
                var disconnected = false;
                var outcome = await gateway.SendNativeResponsesWithResolutionAsync(request, resolution, async (chunk, _) =>
                {
                    if (disconnected) return;
                    try
                    {
                        if (!http.Response.HasStarted)
                        {
                            http.Response.StatusCode = chunk.StatusCode;
                            http.Response.ContentType = chunk.ContentType;
                            http.Response.Headers.CacheControl = "no-store";
                            http.Response.Headers["X-Accel-Buffering"] = "no";
                        }
                        if (!chunk.Data.IsEmpty)
                        {
                            await http.Response.Body.WriteAsync(chunk.Data, http.RequestAborted);
                            await http.Response.Body.FlushAsync(http.RequestAborted);
                        }
                    }
                    catch (IOException) { disconnected = true; }
                    catch (OperationCanceledException) when (http.RequestAborted.IsCancellationRequested) { disconnected = true; }
                    catch (ObjectDisposedException) { disconnected = true; }
                }, admit, token);
                if (runtimeGrant is not null && runtimeCounter is not null)
                    await runtimeCounter.FinalizeAsync(
                        runtimeGrant,
                        requestId,
                        outcome.TokenUsage,
                        outcome is GatewayResponseRejectedBeforeSend
                            ? GatewayTaskBudgetOutcomes.RejectedBeforeSend
                            : outcome.ErrorCode ?? (outcome.Success ? "succeeded" : "failed"),
                        CancellationToken.None);
                http.Items[GatewayBudgetCoordinator.HttpContextFinalStatusCodeKey] = outcome.StatusCode;
                if (!outcome.Success && outcome.ErrorCode is "NATIVE_RESPONSES_OUTCOME_UNKNOWN" or "NATIVE_RESPONSES_TRANSPORT_FAILED" or "NATIVE_RESPONSES_TIMEOUT" or "GATEWAY_REQUEST_CANCELLED")
                    http.Items[GatewayBudgetCoordinator.HttpContextOutcomeUnknownKey] = true;
                if (!outcome.Success && !disconnected)
                {
                    if (!http.Response.HasStarted)
                        await WriteCompatErrorAsync(http, outcome.ErrorMessage ?? "原生请求失败", "api_error", outcome.ErrorCode, outcome.StatusCode);
                    else if (http.Response.StatusCode is >= 200 and < 300)
                        // 只有「看起来成功」的那种才需要补救。上游非 2xx 是原样透传的，状态码
                        // 自己已经说了实话，把它中断只会让调用方少看到上游的错误体。
                        await TerminateStartedNativeResponseAsync(http, outcome);
                }
            });
        });

        // OpenAI Responses 兼容入口。外部仍按 OpenAI 心智传 input / instructions，
        // 内部统一转成 chat-style GatewayRequest，router、日志、appCaller registry 不分叉。
        // OpenAI 标准的模型清单。对方把 base_url 指过来后，client.models.list() 直接可用。
        //
        // 这一条以前是缺的：四条 POST 兼容入口都有，唯独没有「列一下有哪些模型」，
        // 于是对方能调却列不出可调什么，只能我们口头把模型名告诉他。
        app.MapGet("/v1/models", async (
            HttpContext http,
            [Microsoft.AspNetCore.Mvc.FromServices] LlmGatewayDataContext data,
            CancellationToken ct) =>
        {
            if (CatalogCallerDenied(http, out var catalogCaller))
            {
                return Results.Json(new
                {
                    error = new
                    {
                        code = "APP_CALLER_NOT_AUTHORIZED",
                        message = "X-Gateway-App-Caller 指定的调用方不在这把 key 的授权范围内，"
                            + "列出它的模型等于给出一份调不动的清单。去掉这个请求头按 key 自己的身份列，"
                            + "或换一把授权了这个调用方的 key。",
                    },
                }, jsonOpts, statusCode: 403);
            }
            var catalog = await GatewayModelCatalogEndpoint.BuildAsync(
                data,
                app.Configuration,
                GetVerifiedTenantId(http),
                catalogCaller,
                ct);
            return Results.Content(
                GatewayModelCatalogEndpoint.Serialize(catalog, jsonOpts),
                "application/json; charset=utf-8");
        });

        // 最新模型推荐与强类型请求契约查询（必须在 /v1/models/{**modelId} 捕获路由之前注册）。
        // 与 GET /v1/models 共用同一份授权、能力、名录门与健康判据，支持按用途、分层筛选并返回禁止参数与版本回退指引。
        async Task<IResult> HandleModelRecommendationsAsync(
            HttpContext http,
            string? modelType,
            string? classification,
            bool? includeDeprecated,
            IServiceProvider services,
            CancellationToken ct)
        {
            if (CatalogCallerDenied(http, out var catalogCaller))
            {
                return Results.Json(new
                {
                    error = new
                    {
                        code = "APP_CALLER_NOT_AUTHORIZED",
                        message = "X-Gateway-App-Caller 指定的调用方不在这把 key 的授权范围内，"
                            + "去掉这个请求头按 key 自己的身份查，或换一把授权了这个调用方的 key。",
                    },
                }, jsonOpts, statusCode: 403);
            }
            if (!string.IsNullOrWhiteSpace(classification)
                && GatewayModelCatalogPolicy.NormalizeTier(classification) is null)
            {
                return Results.Json(new
                {
                    error = new
                    {
                        code = "INVALID_CLASSIFICATION",
                        message = "classification 仅支持 builtin_service（系统内置标准服务）或 pinned_model（对外原始型号）。",
                    },
                }, jsonOpts, statusCode: 400);
            }
            var data = services.GetService<LlmGatewayDataContext>();
            if (data is null)
            {
                return Results.Json(new
                {
                    error = new
                    {
                        code = "GATEWAY_CONFIG_UNAVAILABLE",
                        message = "模型目录配置库暂不可用，请稍后重试。",
                    },
                }, jsonOpts, statusCode: 503);
            }
            var recommendations = await GatewayModelCatalogEndpoint.BuildRecommendationsAsync(
                data,
                app.Configuration,
                GetVerifiedTenantId(http),
                catalogCaller,
                modelType,
                classification,
                includeDeprecated == true,
                ct);
            return Results.Content(
                GatewayModelCatalogEndpoint.Serialize(recommendations, jsonOpts),
                "application/json; charset=utf-8");
        }

        app.MapGet(GatewayModelCatalogPolicy.RecommendationsPath, (
            HttpContext http,
            string? modelType,
            string? classification,
            bool? includeDeprecated,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services,
            CancellationToken ct) => HandleModelRecommendationsAsync(http, modelType, classification, includeDeprecated, services, ct));

        app.MapGet(GatewayModelCatalogPolicy.GwRecommendationsPath, (
            HttpContext http,
            string? modelType,
            string? classification,
            bool? includeDeprecated,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services,
            CancellationToken ct) => HandleModelRecommendationsAsync(http, modelType, classification, includeDeprecated, services, ct));

        // 单个模型。OpenAI SDK 的 client.models.retrieve(id) 走这里；
        // 名单外一律 404，这就是白名单那道门在对外接口上的样子。
        //
        // 路由参数是 catch-all（`{**modelId}`）而不是单段：对外模型的 PublicId 明确允许
        // 斜杠（创建端点的字符集里有 `/`，`/v1/models` 也会把 `vendor/model` 这样的标识
        // 列出去）。单段路由接不住它——字面斜杠会被当成另一个路径段直接 404，
        // 于是清单里列得出来的模型有一部分取不回来，而对方没有任何办法看出是为什么。
        app.MapGet("/v1/models/{**modelId}", async (
            HttpContext http,
            string modelId,
            [Microsoft.AspNetCore.Mvc.FromServices] LlmGatewayDataContext data,
            CancellationToken ct) =>
        {
            // 单模型详情读的是同一份清单，所以同一道门也要过：不判的话，越权点名从清单
            // 那条路被拒之后换这条路照样查得到（形状 3：同一个判据两处只有一处有）。
            if (CatalogCallerDenied(http, out var detailCaller))
            {
                return Results.Json(new
                {
                    error = new
                    {
                        code = "APP_CALLER_NOT_AUTHORIZED",
                        message = "X-Gateway-App-Caller 指定的调用方不在这把 key 的授权范围内。"
                            + "去掉这个请求头按 key 自己的身份查，或换一把授权了这个调用方的 key。",
                    },
                }, jsonOpts, statusCode: 403);
            }
            var catalog = await GatewayModelCatalogEndpoint.BuildAsync(
                data,
                app.Configuration,
                GetVerifiedTenantId(http),
                detailCaller,
                ct);
            // 两种写法都要认：字面斜杠由 catch-all 接住，而百分号编码的斜杠不会被
            // Kestrel 当作分段，原样落到这里——两条路都是合法客户端会发出来的。
            var requestedId = modelId.Contains('%') ? Uri.UnescapeDataString(modelId) : modelId;
            var match = catalog["data"]?.AsArray()
                .FirstOrDefault(x => string.Equals(x?["id"]?.GetValue<string>(), requestedId, StringComparison.OrdinalIgnoreCase));
            if (match is null)
            {
                return Results.Content(
                    GatewayModelCatalogEndpoint.Serialize(GatewayModelCatalogEndpoint.BuildNotFound(requestedId), jsonOpts),
                    "application/json; charset=utf-8",
                    statusCode: 404);
            }
            return Results.Content(
                GatewayModelCatalogEndpoint.Serialize(match.DeepClone(), jsonOpts),
                "application/json; charset=utf-8");
        });

        app.MapPost("/v1/responses", async (
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            IServiceProvider services) =>
        {
            var body = await ReadJsonBodyAsync(http.Request, CancellationToken.None);
            if (body == null)
            {
                await WriteCompatErrorAsync(http, "请求体必须是合法 JSON object", "invalid_request_error", "invalid_json", 400);
                return;
            }

            var requestId = TrackGatewayRequestId(http);
            var runId = ResolveCompatRunId(http, body);
            var requestedModel = ReadString(body, "model");
            var modelPoolId = ResolveCompatModelPoolId(http, body);
            // 外部请求不接受自带的 pin（越过白名单授权直取上游）。带了就当场拒，不静默忽略。
            if (RejectClientSuppliedPinnedTarget(http, body) is { } pinRejection)
            {
                await WriteCompatErrorAsync(http, pinRejection, "invalid_request_error", "pinned_target_not_allowed", 400);
                return;
            }
            // pin 已在上面被拒，这里恒为「没有 pin」——不留两个恒 null 的中间变量当死枝。
            var modelPolicy = ResolveCompatModelPolicy(http, body, requestedModel, null, null);
            var allowVersionFallback = ResolveCompatAllowVersionFallback(http, body);
            var stream = ReadBool(body, "stream");
            StripGatewayRoutingFields(body);
            var droppedParameters = FindDroppedParameters(
                body,
                "model", "input", "instructions", "max_output_tokens", "temperature", "top_p",
                "stream", "tools", "tool_choice", "metadata", "reasoning", "logprobs", "top_logprobs", "parallel_tool_calls",
                "provider", "model_policy", "modelPolicy", "model_pool_id", "modelPoolId", "model_fallback", "modelFallback",
                "pinned_platform_id", "pinnedPlatformId", "pinned_model_id", "pinnedModelId");
            var openAiBody = ConvertOpenAiResponsesToChatBody(body);
            var requestType = ContainsOpenAiImageInput(openAiBody) ? ModelTypes.Vision : ModelTypes.Chat;
            var defaultAppCaller = string.Equals(requestType, ModelTypes.Vision, StringComparison.OrdinalIgnoreCase)
                ? AppCallerRegistry.OpenApi.Proxy.Vision
                : AppCallerRegistry.OpenApi.Proxy.Chat;

            var ingress = new GatewayIngressRequest
            {
                RequestId = requestId,
                SourceSystem = ResolveHeader(http, "X-Gateway-Source") ?? "external",
                IngressProtocol = "openai-compatible",
                AppCallerCode = ResolveVerifiedAppCaller(http, defaultAppCaller),
                AppCallerTitle = ResolveHeader(http, "X-OpenRouter-Title") ?? ResolveHeader(http, "X-Gateway-App-Title"),
                RequestType = requestType,
                ModelPolicy = modelPolicy,
                ModelPoolId = modelPoolId,
                ParameterPolicy = ReadProviderRequireParameters(body) ? "strict-require" : "default-drop",
                ExpectedModel = string.IsNullOrWhiteSpace(requestedModel) ? null : requestedModel,
                PinnedPlatformId = null,
                PinnedModelId = null,
                RequestBody = openAiBody,
                DroppedParameters = droppedParameters,
                Context = new GatewayRequestContext
                {
                    RequestId = requestId,
                    RunId = runId,
                    UserId = ResolveHeader(http, "X-Gateway-User-Id"),
                    QuestionText = ExtractQuestionText(openAiBody),
                    GatewayTransport = GatewayTransports.Http,
                    AllowVersionFallback = allowVersionFallback,
                },
            };

            if (await TryRejectStrictDroppedParametersAsync(http, ingress))
                return;

            ingress = ApplyTaskSidecarRouting(http, ingress);
            var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
            if (await TryWriteGovernanceErrorAsync(http, governance)) return;
            var promptPolicy = await GatewayPromptPolicyApplier.ApplyAsync(services, ingress.ToGatewayRequest(stream), CancellationToken.None);
            if (!promptPolicy.Success)
            {
                await WriteCompatErrorAsync(http, promptPolicy.ErrorMessage!, "invalid_request_error", promptPolicy.ErrorCode, 400);
                return;
            }
            var gatewayRequest = promptPolicy.Request;
            using var _ = OpenContextScope(accessor, gatewayRequest.Context, gatewayRequest.ModelType, gatewayRequest.AppCallerCode);
            await RunWithRequestCancellationAsync(http, services, ingress.AppCallerCode, requestId, token => stream
                ? StreamOpenAiResponsesCompatibleAsync(http, gateway, gatewayRequest, requestId, requestedModel, token)
                : SendOpenAiResponsesCompatibleAsync(http, gateway, gatewayRequest, requestId, requestedModel, token));
        });

        // OpenAI Images 兼容入口。JSON 文生图走 raw JSON；图片编辑走 raw multipart。
        app.MapPost("/v1/images/generations", async (
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            IServiceProvider services) =>
        {
            var body = await ReadJsonBodyAsync(http.Request, CancellationToken.None);
            if (body == null)
            {
                await WriteCompatErrorAsync(http, "请求体必须是合法 JSON object", "invalid_request_error", "invalid_json", 400);
                return;
            }

            var requestId = TrackGatewayRequestId(http);
            var runId = ResolveCompatRunId(http, body);
            var requestedModel = ReadString(body, "model");
            var modelPoolId = ResolveCompatModelPoolId(http, body);
            // 外部请求不接受自带的 pin（越过白名单授权直取上游）。带了就当场拒，不静默忽略。
            if (RejectClientSuppliedPinnedTarget(http, body) is { } pinRejection)
            {
                await WriteCompatErrorAsync(http, pinRejection, "invalid_request_error", "pinned_target_not_allowed", 400);
                return;
            }
            // pin 已在上面被拒，这里恒为「没有 pin」——不留两个恒 null 的中间变量当死枝。
            var modelPolicy = ResolveCompatModelPolicy(http, body, requestedModel, null, null);
            var allowVersionFallback = ResolveCompatAllowVersionFallback(http, body);
            body.Remove("model");
            StripGatewayRoutingFields(body);

            var ingress = new GatewayIngressRequest
            {
                RequestId = requestId,
                SourceSystem = ResolveHeader(http, "X-Gateway-Source") ?? "external",
                IngressProtocol = "openai-compatible",
                AppCallerCode = ResolveVerifiedAppCaller(http, AppCallerRegistry.OpenApi.Proxy.Generation),
                AppCallerTitle = ResolveHeader(http, "X-OpenRouter-Title") ?? ResolveHeader(http, "X-Gateway-App-Title"),
                RequestType = ModelTypes.ImageGen,
                ModelPolicy = modelPolicy,
                ModelPoolId = modelPoolId,
                ParameterPolicy = ReadProviderRequireParameters(body) ? "strict-require" : "default-drop",
                ExpectedModel = string.IsNullOrWhiteSpace(requestedModel) ? null : requestedModel,
                PinnedPlatformId = null,
                PinnedModelId = null,
                RequestBody = body,
                DroppedParameters = FindDroppedParameters(
                    body,
                    "prompt", "n", "size", "quality", "style", "response_format", "user",
                    "provider", "model_policy", "modelPolicy", "model_pool_id", "modelPoolId", "model_fallback", "modelFallback",
                    "pinned_platform_id", "pinnedPlatformId", "pinned_model_id", "pinnedModelId"),
                Context = new GatewayRequestContext
                {
                    RequestId = requestId,
                    RunId = runId,
                    UserId = ResolveHeader(http, "X-Gateway-User-Id"),
                    QuestionText = ReadString(body, "prompt"),
                    GatewayTransport = GatewayTransports.Http,
                    AllowVersionFallback = allowVersionFallback,
                },
            };

            if (await TryRejectStrictDroppedParametersAsync(http, ingress))
                return;

            var rawRequest = ToOpenAiImageRawRequest(ingress);
            await ExecuteRawWithIdempotencyAsync(
                http,
                services,
                gateway,
                accessor,
                ingress,
                rawRequest,
                requestId,
                "openai-images-generation");
        });

        app.MapPost("/v1/images/edits", async (
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            IServiceProvider services) =>
        {
            if (!http.Request.HasFormContentType)
            {
                await WriteCompatErrorAsync(http, "请求体必须是 multipart/form-data", "invalid_request_error", "invalid_content_type", 400);
                return;
            }

            var parsed = await ReadOpenAiImageMultipartAsync(http.Request, CancellationToken.None);
            if (!parsed.Success)
            {
                await WriteCompatErrorAsync(http, parsed.ErrorMessage ?? "multipart 请求解析失败", "invalid_request_error", parsed.ErrorCode, parsed.StatusCode);
                return;
            }

            var requestId = TrackGatewayRequestId(http);
            var requestedModel = parsed.Model;
            var multipartFields = parsed.MultipartFields ?? new Dictionary<string, object>(StringComparer.Ordinal);
            var runId = ResolveCompatRunId(http, multipartFields);
            var modelPoolId = ResolveCompatModelPoolId(http, multipartFields);
            // 外部请求不接受自带的 pin（越过白名单授权直取上游）。带了就当场拒，不静默忽略。
            if (RejectClientSuppliedPinnedTarget(http, multipartFields) is { } pinRejection)
            {
                await WriteCompatErrorAsync(http, pinRejection, "invalid_request_error", "pinned_target_not_allowed", 400);
                return;
            }
            // pin 已在上面被拒，这里恒为「没有 pin」——不留两个恒 null 的中间变量当死枝。
            var modelPolicy = ResolveCompatModelPolicy(http, multipartFields, requestedModel, null, null);
            var allowVersionFallback = GetVerifiedRuntimeGrant(http) is null
                && GatewayModelCatalogPolicy.IsAutoFallbackRequested(
                    ResolveHeader(http, GatewayModelCatalogPolicy.FallbackHeaderName));
            var ingress = new GatewayIngressRequest
            {
                RequestId = requestId,
                SourceSystem = ResolveHeader(http, "X-Gateway-Source") ?? "external",
                IngressProtocol = "openai-compatible",
                AppCallerCode = ResolveVerifiedAppCaller(http, AppCallerRegistry.OpenApi.Proxy.Generation),
                AppCallerTitle = ResolveHeader(http, "X-OpenRouter-Title") ?? ResolveHeader(http, "X-Gateway-App-Title"),
                RequestType = ModelTypes.ImageGen,
                ModelPolicy = modelPolicy,
                ModelPoolId = modelPoolId,
                ParameterPolicy = "default-drop",
                ExpectedModel = string.IsNullOrWhiteSpace(requestedModel) ? null : requestedModel,
                PinnedPlatformId = null,
                PinnedModelId = null,
                RequestBody = new JsonObject
                {
                    ["prompt"] = parsed.Prompt,
                },
                DroppedParameters = parsed.DroppedParameters,
                Context = new GatewayRequestContext
                {
                    RequestId = requestId,
                    RunId = runId,
                    UserId = ResolveHeader(http, "X-Gateway-User-Id"),
                    QuestionText = parsed.Prompt,
                    GatewayTransport = GatewayTransports.Http,
                    AllowVersionFallback = allowVersionFallback,
                },
            };

            var rawRequest = ToOpenAiImageRawRequest(
                ingress,
                "/v1/images/edits",
                multipartFields,
                parsed.MultipartFiles);
            await ExecuteRawWithIdempotencyAsync(
                http,
                services,
                gateway,
                accessor,
                ingress,
                rawRequest,
                requestId,
                "openai-images-edit");
        });

        // OpenAI-compatible M2M 入口。用于 claude-sdk-sidecar 的 legacy/openai-compatible
        // 工具循环：sidecar 继续负责多轮 tool calls，模型请求统一穿过 llmgw-serve。
        // 同一份 chat 实现挂两个面。
        // /v1/chat/completions 是对外兼容面：客户端自带的 pin 一律拒（见 RejectClientSuppliedPinnedTarget）。
        // /gw/v1/chat/completions 是内部 gw-native 面：MAP 的设计运行时代理会先剥掉运行时自带的
        // pin，再盖上自己冻结的快照，所以这一面读到的是**服务端**的值，不是客户端的。
        // 两面共用一份实现而不是抄第二份 handler——抄一份，下次只会改到其中一边。
        app.MapPost("/v1/chat/completions", (
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            IServiceProvider services) =>
            HandleOpenAiChatCompletionsAsync(http, gateway, accessor, services, nativeSurface: false));
        app.MapPost("/gw/v1/chat/completions", (
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            IServiceProvider services) =>
            HandleOpenAiChatCompletionsAsync(http, gateway, accessor, services, nativeSurface: true));

        // Claude-compatible 入口：接收 Anthropic Messages 形状，统一转成 GW IR 后进入同一个 router。
        app.MapPost("/v1/messages", async (
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services) =>
        {
            var body = await ReadJsonBodyAsync(http.Request, CancellationToken.None);
            if (body == null)
            {
                await WriteCompatErrorAsync(http, "请求体必须是合法 JSON object", "invalid_request_error", "invalid_json", 400);
                return;
            }

            var requestId = TrackGatewayRequestId(http);
            var runId = ResolveCompatRunId(http, body);
            var requestedModel = ReadString(body, "model");
            var modelPoolId = ResolveCompatModelPoolId(http, body);
            // 外部请求不接受自带的 pin（越过白名单授权直取上游）。带了就当场拒，不静默忽略。
            if (RejectClientSuppliedPinnedTarget(http, body) is { } pinRejection)
            {
                await WriteCompatErrorAsync(http, pinRejection, "invalid_request_error", "pinned_target_not_allowed", 400);
                return;
            }
            // pin 已在上面被拒，这里恒为「没有 pin」——不留两个恒 null 的中间变量当死枝。
            var modelPolicy = ResolveCompatModelPolicy(http, body, requestedModel, null, null);
            var allowVersionFallback = ResolveCompatAllowVersionFallback(http, body);
            var stream = ReadBool(body, "stream");
            StripGatewayRoutingFields(body);
            var droppedParameters = FindDroppedParameters(
                body,
                "model", "system", "messages", "max_tokens", "temperature", "top_p", "top_k",
                "stream", "tools", "tool_choice", "stop_sequences", "model_policy", "modelPolicy", "model_pool_id", "modelPoolId", "model_fallback", "modelFallback",
                "pinned_platform_id", "pinnedPlatformId", "pinned_model_id", "pinnedModelId");
            var openAiBody = ConvertClaudeMessagesToOpenAiBody(body);
            openAiBody.Remove("model");
            var requestType = ContainsOpenAiImageInput(openAiBody) ? ModelTypes.Vision : ModelTypes.Chat;
            var defaultAppCaller = string.Equals(requestType, ModelTypes.Vision, StringComparison.OrdinalIgnoreCase)
                ? AppCallerRegistry.OpenApi.Proxy.Vision
                : AppCallerRegistry.OpenApi.Proxy.Chat;

            var ingress = new GatewayIngressRequest
            {
                RequestId = requestId,
                SourceSystem = ResolveHeader(http, "X-Gateway-Source") ?? "external",
                IngressProtocol = "claude-compatible",
                AppCallerCode = ResolveVerifiedAppCaller(http, defaultAppCaller),
                AppCallerTitle = ResolveHeader(http, "X-Gateway-App-Title"),
                RequestType = requestType,
                ModelPolicy = modelPolicy,
                ModelPoolId = modelPoolId,
                ParameterPolicy = "default-drop",
                ExpectedModel = string.IsNullOrWhiteSpace(requestedModel) ? null : requestedModel,
                PinnedPlatformId = null,
                PinnedModelId = null,
                RequestBody = openAiBody,
                DroppedParameters = droppedParameters,
                Context = new GatewayRequestContext
                {
                    RequestId = requestId,
                    RunId = runId,
                    UserId = ResolveHeader(http, "X-Gateway-User-Id"),
                    QuestionText = ExtractQuestionText(openAiBody),
                    GatewayTransport = GatewayTransports.Http,
                    AllowVersionFallback = allowVersionFallback,
                },
            };

            if (await TryRejectStrictDroppedParametersAsync(http, ingress))
                return;

            ingress = ApplyTaskSidecarRouting(http, ingress);
            var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
            if (await TryWriteGovernanceErrorAsync(http, governance)) return;
            var promptPolicy = await GatewayPromptPolicyApplier.ApplyAsync(services, ingress.ToGatewayRequest(stream), CancellationToken.None);
            if (!promptPolicy.Success)
            {
                await WriteCompatErrorAsync(http, promptPolicy.ErrorMessage!, "invalid_request_error", promptPolicy.ErrorCode, 400);
                return;
            }
            var gatewayRequest = promptPolicy.Request;
            using var _ = OpenContextScope(accessor, gatewayRequest.Context, gatewayRequest.ModelType, gatewayRequest.AppCallerCode);
            await RunWithRequestCancellationAsync(http, services, ingress.AppCallerCode, requestId, token => stream
                ? StreamClaudeCompatibleAsync(http, gateway, gatewayRequest, requestId, requestedModel, token)
                : SendClaudeCompatibleAsync(http, gateway, gatewayRequest, requestId, requestedModel, token));
        });

        // Gemini-compatible 入口：接收 generateContent 形状，统一转成 GW IR 后进入同一个 router。
        app.MapPost("/v1beta/models/{model}:generateContent", (
            string model,
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services)
            => GeminiGenerateContentAsync(model, stream: false, http, gateway, accessor, services));
        app.MapPost("/gemini/v1beta/models/{model}:generateContent", (
            string model,
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services)
            => GeminiGenerateContentAsync(model, stream: false, http, gateway, accessor, services));
        app.MapPost("/v1beta/models/{model}:streamGenerateContent", (
            string model,
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services)
            => GeminiGenerateContentAsync(model, stream: true, http, gateway, accessor, services));
        app.MapPost("/gemini/v1beta/models/{model}:streamGenerateContent", (
            string model,
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services)
            => GeminiGenerateContentAsync(model, stream: true, http, gateway, accessor, services));

        async Task GeminiGenerateContentAsync(
            string model,
            bool stream,
            HttpContext http,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services)
        {
            var body = await ReadJsonBodyAsync(http.Request, CancellationToken.None);
            if (body == null)
            {
                await WriteCompatErrorAsync(http, "请求体必须是合法 JSON object", "INVALID_ARGUMENT", "invalid_json", 400);
                return;
            }

            var requestId = TrackGatewayRequestId(http);
            var runId = ResolveCompatRunId(http, body);
            var requestedModel = NormalizeGeminiRouteModel(model);
            // 路由段是 auto/空时回退读 body 的 model。Gemini 的模型只能写进路由段，而单个
            // 路由段装不下带斜杠的名字（聚合型上游的「厂商/模型」正是这种），客户端除了
            // 放进 body 没有别的地方可放。不接住它，用户选了具体模型却只能按池调度跑，
            // 而界面上写着他选的那个——选 A 给 B。
            if (string.IsNullOrWhiteSpace(requestedModel)
                || string.Equals(requestedModel, "auto", StringComparison.OrdinalIgnoreCase))
            {
                requestedModel = null;
                var bodyModel = ReadString(body, "model");
                if (!string.IsNullOrWhiteSpace(bodyModel)
                    && !string.Equals(bodyModel.Trim(), "auto", StringComparison.OrdinalIgnoreCase))
                {
                    requestedModel = bodyModel.Trim();
                }
            }
            var modelPoolId = ResolveCompatModelPoolId(http, body);
            // 外部请求不接受自带的 pin（越过白名单授权直取上游）。带了就当场拒，不静默忽略。
            if (RejectClientSuppliedPinnedTarget(http, body) is { } pinRejection)
            {
                await WriteCompatErrorAsync(http, pinRejection, "invalid_request_error", "pinned_target_not_allowed", 400);
                return;
            }
            // pin 已在上面被拒，这里恒为「没有 pin」——不留两个恒 null 的中间变量当死枝。
            var modelPolicy = ResolveCompatModelPolicy(http, body, requestedModel, null, null);
            var allowVersionFallback = ResolveCompatAllowVersionFallback(http, body);
            StripGatewayRoutingFields(body);
            var droppedParameters = FindDroppedParameters(
                body,
                // "model"：Gemini 原生把模型放路由段，但带斜杠的名字放不进去，我们接住 body 里那个，
                // 所以它是**被消费的路由字段**，不能再算成被丢弃的参数（严格调用方会因此被拒）。
                "contents", "systemInstruction", "generationConfig", "tools", "toolConfig", "model",
                "model_policy", "modelPolicy", "model_pool_id", "modelPoolId", "model_fallback", "modelFallback",
                "pinned_platform_id", "pinnedPlatformId", "pinned_model_id", "pinnedModelId");
            var openAiBody = ConvertGeminiGenerateContentToOpenAiBody(body);
            var requestType = ContainsOpenAiImageInput(openAiBody) ? ModelTypes.Vision : ModelTypes.Chat;
            var defaultAppCaller = string.Equals(requestType, ModelTypes.Vision, StringComparison.OrdinalIgnoreCase)
                ? AppCallerRegistry.OpenApi.Proxy.Vision
                : AppCallerRegistry.OpenApi.Proxy.Chat;

            var ingress = new GatewayIngressRequest
            {
                RequestId = requestId,
                SourceSystem = ResolveHeader(http, "X-Gateway-Source") ?? "external",
                IngressProtocol = "gemini-compatible",
                AppCallerCode = ResolveVerifiedAppCaller(http, defaultAppCaller),
                AppCallerTitle = ResolveHeader(http, "X-Gateway-App-Title"),
                RequestType = requestType,
                ModelPolicy = modelPolicy,
                ModelPoolId = modelPoolId,
                ParameterPolicy = "default-drop",
                ExpectedModel = requestedModel,
                PinnedPlatformId = null,
                PinnedModelId = null,
                RequestBody = openAiBody,
                DroppedParameters = droppedParameters,
                Context = new GatewayRequestContext
                {
                    RequestId = requestId,
                    RunId = runId,
                    UserId = ResolveHeader(http, "X-Gateway-User-Id"),
                    QuestionText = ExtractQuestionText(openAiBody),
                    GatewayTransport = GatewayTransports.Http,
                    AllowVersionFallback = allowVersionFallback,
                },
            };

            if (await TryRejectStrictDroppedParametersAsync(http, ingress))
                return;

            var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
            if (await TryWriteGovernanceErrorAsync(http, governance)) return;
            var promptPolicy = await GatewayPromptPolicyApplier.ApplyAsync(services, ingress.ToGatewayRequest(stream), CancellationToken.None);
            if (!promptPolicy.Success)
            {
                await WriteCompatErrorAsync(http, promptPolicy.ErrorMessage!, "invalid_request_error", promptPolicy.ErrorCode, 400);
                return;
            }
            var gatewayRequest = promptPolicy.Request;
            using var _ = OpenContextScope(accessor, gatewayRequest.Context, gatewayRequest.ModelType, gatewayRequest.AppCallerCode);
            await RunWithRequestCancellationAsync(http, services, ingress.AppCallerCode, requestId, token => stream
                ? StreamGeminiCompatibleAsync(http, gateway, gatewayRequest, requestId, requestedModel, token)
                : SendGeminiCompatibleAsync(http, gateway, gatewayRequest, requestId, requestedModel, token));
        }

        // 预解析模型调度结果（不发送请求）。
        app.MapPost("/gw/v1/resolve", async (
            HttpContext http,
            ResolveRequestDto body,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services) =>
        {
            var resolveModelPolicy = NormalizeModelPolicy(body.ModelPolicy)
                                     ?? NormalizeModelPolicy(body.Context?.ModelPolicy);
            var resolveModelPoolId = FirstNonEmpty(body.ModelPoolId, body.Context?.ModelPoolId);
            var effectiveExpectedModel = string.Equals(resolveModelPolicy, "pool", StringComparison.OrdinalIgnoreCase)
                                         && !string.IsNullOrWhiteSpace(resolveModelPoolId)
                ? resolveModelPoolId
                : body.ExpectedModel;
            var ingress = new GatewayIngressRequest
            {
                RequestId = TrackGatewayRequestId(http),
                SourceSystem = body.Context?.SourceSystem
                               ?? ResolveHeader(http, "X-Gateway-Source")
                               ?? "map",
                IngressProtocol = "gw-native",
                AppCallerCode = body.AppCallerCode,
                RequestType = body.ModelType,
                ModelPolicy = resolveModelPolicy
                    ?? (!string.IsNullOrWhiteSpace(body.PinnedPlatformId) || !string.IsNullOrWhiteSpace(body.PinnedModelId)
                        ? "pinned"
                        : string.IsNullOrWhiteSpace(body.ExpectedModel) ? "auto" : "pinned"),
                ModelPoolId = resolveModelPoolId,
                ExpectedModel = effectiveExpectedModel,
                PinnedPlatformId = body.PinnedPlatformId,
                PinnedModelId = body.PinnedModelId,
                Context = new GatewayRequestContext
                {
                    TenantId = GetVerifiedTenantId(http),
                    TeamId = GetVerifiedTeamId(http),
                    SourceSystem = body.Context?.SourceSystem
                                   ?? ResolveHeader(http, "X-Gateway-Source")
                                   ?? "map",
                    GatewayTransport = GatewayTransports.Http,
                    AllowVersionFallback = GetVerifiedRuntimeGrant(http) is null
                        && (body.Context?.AllowVersionFallback == true
                            || GatewayModelCatalogPolicy.IsAutoFallbackRequested(ResolveHeader(http, GatewayModelCatalogPolicy.FallbackHeaderName))),
                },
            };
            var resolveAuthorization = http.Items["llmgw.key.authorization"] as GatewayKeyAuthorization;
            if (resolveAuthorization is not null)
                ApplyVerifiedExecutionContext(http, ingress, resolveAuthorization);
            ingress = ApplyTaskSidecarRouting(http, ingress);
            if (!await CanPreviewAppCallerForTeamAsync(services, ingress, CancellationToken.None))
            {
                return Results.Json(new
                {
                    error = new
                    {
                        code = "APP_CALLER_TEAM_OWNERSHIP_DENIED",
                        message = "appCaller 已归属其他团队",
                        appCallerCode = body.AppCallerCode,
                        requestType = body.ModelType,
                    },
                }, jsonOpts, statusCode: StatusCodes.Status403Forbidden);
            }
            using var _ = OpenContextScope(accessor, ingress.Context, body.ModelType, ingress.AppCallerCode);
            if (body.ReadOnlyMetadata && !string.IsNullOrWhiteSpace(body.OfferingId))
                return Results.Json(new { error = new { code = "METADATA_OFFERING_RECOVERY_NOT_ALLOWED" } },
                    jsonOpts, statusCode: StatusCodes.Status400BadRequest);
            // 只读解析不认领执行租约；sidecar 仍只能使用签发许可中的可信路由。
            var metadataOnly = GatewayRuntimeGrantPurposePolicy.IsTaskSidecar(resolveAuthorization?.RuntimeGrant)
                || string.IsNullOrWhiteSpace(body.OfferingId);
            var resolution = metadataOnly
                ? await gateway.ResolveModelMetadataAsync(
                    ingress.AppCallerCode, body.ModelType, ingress.ExpectedModel, ingress.PinnedPlatformId, ingress.PinnedModelId, CancellationToken.None)
                : await gateway.ResolveOfferingAsync(
                    ingress.AppCallerCode, body.ModelType, body.OfferingId!, CancellationToken.None);
            if (metadataOnly)
                http.Response.Headers[PrdAgent.Core.LlmGateway.ILlmGateway.MetadataResolutionPurposeHeader]
                    = PrdAgent.Core.LlmGateway.ILlmGateway.ReadOnlyMetadataPurpose;
            ApplyFallbackResponseHeaders(http, ingress.ExpectedModel, resolution);
            return Results.Json(resolution, jsonOpts);
        });

        async Task<IResult> HandleNativeInvokeAsync(
            HttpContext http,
            GatewayRequest request,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services)
        {
            var ingress = ToIngress(request, "gw-native", "map");
            if (GetVerifiedRuntimeGrant(http) is not null)
            {
                if (ingress.Context is not null) ingress.Context.AllowVersionFallback = false;
            }
            else if (GatewayModelCatalogPolicy.IsAutoFallbackRequested(ResolveHeader(http, GatewayModelCatalogPolicy.FallbackHeaderName)))
            {
                ingress.Context ??= new GatewayRequestContext { RequestId = ingress.RequestId };
                ingress.Context.AllowVersionFallback = true;
            }
            TrackGatewayRequestId(http, ingress.RequestId);
            var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
            var governanceResult = GovernanceResult(http, governance, jsonOpts);
            if (governanceResult is not null) return governanceResult;
            var promptPolicy = await GatewayPromptPolicyApplier.ApplyAsync(services, ApplyIngressRouting(request, ingress, stream: false), CancellationToken.None);
            if (!promptPolicy.Success)
                return Results.Json(GatewayResponse.Fail(promptPolicy.ErrorCode!, promptPolicy.ErrorMessage!, 400), jsonOpts, statusCode: 400);
            var routedRequest = promptPolicy.Request;
            using var _ = OpenContextScope(accessor, routedRequest.Context, routedRequest.ModelType, routedRequest.AppCallerCode);
            GatewayCancellationLease? cancellation = null;
            try
            {
                cancellation = services.GetService<GatewayCancellationRegistry>()?.Register(GetVerifiedTenantId(http), ingress.AppCallerCode, ingress.RequestId);
                var response = await gateway.SendAsync(routedRequest, cancellation?.Token ?? CancellationToken.None);
                ApplyFallbackResponseHeaders(http, routedRequest.ExpectedModel, response.Resolution);
                return GatewayResponseResult(response, jsonOpts);
            }
            catch (InvalidOperationException)
            {
                return Results.Json(GatewayResponse.Fail("GATEWAY_REQUEST_IN_PROGRESS", "相同 requestId 的请求正在执行", 409), jsonOpts, statusCode: 409);
            }
            finally
            {
                cancellation?.Dispose();
            }
        }

        // GW Native 非流式调用入口。/gw/v1/invoke 是目标协议名，/gw/v1/send 保持 MAP 现有客户端兼容。
        app.MapPost("/gw/v1/invoke", HandleNativeInvokeAsync);
        app.MapPost("/gw/v1/send", HandleNativeInvokeAsync);
        app.MapPost("/gw/v1/requests/{requestId}/cancel", (
            string requestId,
            HttpContext http,
            [Microsoft.AspNetCore.Mvc.FromServices] GatewayCancellationRegistry cancellations) =>
        {
            var appCallerCode = ResolveHeader(http, "X-Gateway-App-Caller")?.Trim();
            if (string.IsNullOrWhiteSpace(appCallerCode))
            {
                return Results.Json(new
                {
                    error = new { code = "GATEWAY_REQUEST_CANCEL_INVALID", message = "X-Gateway-App-Caller 为必填" },
                }, jsonOpts, statusCode: 400);
            }
            var cancelled = cancellations.Cancel(GetVerifiedTenantId(http), appCallerCode, requestId);
            return Results.Json(new
            {
                requestId,
                status = cancelled ? "cancelling" : "not-running",
                cancelled,
            }, jsonOpts, statusCode: cancelled ? 202 : 404);
        });
        app.MapGet("/gw/v1/requests/{requestId}/status", async (
            string requestId,
            string operation,
            HttpContext http,
            [Microsoft.AspNetCore.Mvc.FromServices] GatewayRequestExecutionStore executions) =>
        {
            var appCallerCode = ResolveHeader(http, "X-Gateway-App-Caller")?.Trim();
            if (string.IsNullOrWhiteSpace(appCallerCode) || string.IsNullOrWhiteSpace(operation))
            {
                return Results.Json(new
                {
                    error = new { code = "GATEWAY_REQUEST_STATUS_INVALID", message = "X-Gateway-App-Caller 与 operation 均为必填" },
                }, jsonOpts, statusCode: 400);
            }

            var execution = await executions.GetAsync(GetVerifiedTenantId(http), appCallerCode, requestId, operation.Trim(), CancellationToken.None);
            if (execution is null)
            {
                return Results.Json(new
                {
                    requestId,
                    operation,
                    status = "not-found",
                }, jsonOpts, statusCode: 404);
            }

            return Results.Json(new
            {
                requestId,
                operation = execution.Operation,
                status = execution.Status,
                errorCode = execution.ErrorCode,
                response = string.Equals(execution.Status, "completed", StringComparison.Ordinal)
                    ? execution.ResponseJson
                    : null,
                createdAt = execution.CreatedAt,
                updatedAt = execution.UpdatedAt,
            }, jsonOpts);
        });

        // 流式发送（SSE）。server-authority：客户端断开不取消网关任务，向网关传 CancellationToken.None，
        // 仅在写失败时静默 break。
        app.MapPost("/gw/v1/stream", async (
            HttpContext http,
            GatewayRequest request,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services) =>
        {
            var ingress = ToIngress(request, "gw-native", "map");
            if (GetVerifiedRuntimeGrant(http) is not null)
            {
                if (ingress.Context is not null) ingress.Context.AllowVersionFallback = false;
            }
            else if (GatewayModelCatalogPolicy.IsAutoFallbackRequested(ResolveHeader(http, GatewayModelCatalogPolicy.FallbackHeaderName)))
            {
                ingress.Context ??= new GatewayRequestContext { RequestId = ingress.RequestId };
                ingress.Context.AllowVersionFallback = true;
            }
            TrackGatewayRequestId(http, ingress.RequestId);
            var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
            if (await TryWriteGovernanceErrorAsync(http, governance)) return;

            var promptPolicy = await GatewayPromptPolicyApplier.ApplyAsync(services, ApplyIngressRouting(request, ingress, stream: true), CancellationToken.None);
            if (!promptPolicy.Success)
            {
                await WriteCompatErrorAsync(http, promptPolicy.ErrorMessage!, "invalid_request_error", promptPolicy.ErrorCode, 400);
                return;
            }
            var routedRequest = promptPolicy.Request;
            IGatewayRuntimeGrantCallCounter? taskBudget = null;
            GatewayTaskBudgetRequest? taskReservation = null;
            GatewayTaskBudgetPolicy? taskPolicy = null;
            if (!string.IsNullOrWhiteSpace(routedRequest.Context?.TaskBudgetScopeId))
            {
                taskBudget = services.GetService<IGatewayRuntimeGrantCallCounter>();
                var tenantId = routedRequest.Context?.TenantId ?? string.Empty;
                var userId = routedRequest.Context?.UserId ?? string.Empty;
                var runId = routedRequest.Context?.RunId ?? string.Empty;
                taskPolicy = taskBudget is null ? null : await taskBudget.ResolveTaskPolicyAsync(
                    routedRequest.Context!.TaskBudgetScopeId!, tenantId, userId, runId,
                    routedRequest.AppCallerCode, CancellationToken.None);
                if (taskPolicy is null)
                {
                    await WriteCompatErrorAsync(http, "任务额度保护不可用，未发送模型请求",
                        "budget_error", "GATEWAY_TASK_BUDGET_INACTIVE", 409);
                    return;
                }
                routedRequest = ApplyTaskBudgetOutputCap(routedRequest, taskPolicy.MaxOutputTokens);
            }

            http.Response.Headers.ContentType = "text/event-stream";
            http.Response.Headers.CacheControl = "no-cache";
            http.Response.Headers["X-Accel-Buffering"] = "no";

            using var _ = OpenContextScope(accessor, routedRequest.Context, routedRequest.ModelType, routedRequest.AppCallerCode);
            GatewayCancellationLease? cancellation = null;
            GatewayTokenUsage? taskUsage = null;
            var taskOutcome = "unknown";
            try
            {
                cancellation = services.GetService<GatewayCancellationRegistry>()?.Register(GetVerifiedTenantId(http), ingress.AppCallerCode, ingress.RequestId);
                var stream = taskPolicy is null
                    ? gateway.StreamAsync(routedRequest, cancellation?.Token ?? CancellationToken.None)
                    : gateway.StreamWithAdmissionAsync(
                        routedRequest,
                        async (physical, admissionToken) =>
                        {
                            taskReservation = new GatewayTaskBudgetRequest(
                                taskPolicy.ScopeId,
                                routedRequest.Context?.TenantId ?? string.Empty,
                                routedRequest.Context?.UserId ?? string.Empty,
                                routedRequest.Context?.RunId ?? string.Empty,
                                routedRequest.AppCallerCode,
                                $"outline:{routedRequest.Context?.RunId}",
                                physical.RequestId,
                                physical.RequestBodyUtf8Bytes,
                                physical.EffectiveMaxOutputTokens,
                                physical.LogicalModelPublicId,
                                physical.Provider,
                                physical.Model,
                                physical.OfferingId);
                            var admission = await taskBudget!.TryReserveTaskAsync(taskReservation, admissionToken);
                            return admission.Allowed
                                ? null
                                : GatewayStreamChunk.Fail(
                                    "任务剩余额度或物理路由校验未通过，未发送模型请求",
                                    admission.ErrorCode);
                        },
                        cancellation?.Token ?? CancellationToken.None);
                await foreach (var chunk in stream)
                {
                    if (chunk.Type == GatewayChunkType.Start && chunk.Resolution is not null)
                        ApplyFallbackResponseHeaders(http, routedRequest.ExpectedModel, chunk.Resolution);
                    if (chunk.Type == GatewayChunkType.Done)
                    {
                        taskUsage = chunk.TokenUsage;
                        taskOutcome = "succeeded";
                    }
                    else if (chunk.Type == GatewayChunkType.Error)
                    {
                        if (chunk is GatewayStreamRejectedBeforeSend)
                        {
                            taskOutcome = GatewayTaskBudgetOutcomes.RejectedBeforeSend;
                            // SSE 的 HTTP 200 只代表传输建立，不能把已确认未发送的撤权记成月预算消费。
                            http.Items[GatewayBudgetCoordinator.HttpContextFinalStatusCodeKey] = StatusCodes.Status403Forbidden;
                        }
                        else taskOutcome = chunk.ErrorCode ?? "failed";
                    }
                    var data = "data: " + JsonSerializer.Serialize(chunk, jsonOpts) + "\n\n";
                    await http.Response.WriteAsync(data);
                    await http.Response.Body.FlushAsync();
                }
            }
            catch (InvalidOperationException) when (cancellation is null)
            {
                if (!http.Response.HasStarted)
                    await WriteCompatErrorAsync(http, "相同 requestId 的请求正在执行", "conflict_error", "GATEWAY_REQUEST_IN_PROGRESS", 409);
            }
            catch (OperationCanceledException)
            {
                taskOutcome = "cancelled-unknown";
                http.Items[GatewayBudgetCoordinator.HttpContextOutcomeUnknownKey] = true;
                // 只有显式 cancel endpoint 会取消上游；普通客户端断开仍只停止写响应。
            }
            catch (ObjectDisposedException)
            {
                // 响应已释放：静默停止。
            }
            finally
            {
                cancellation?.Dispose();
                if (taskBudget is not null && taskReservation is not null)
                    await taskBudget.FinalizeTaskAsync(
                        taskReservation, taskUsage, taskOutcome, CancellationToken.None);
            }
        });

        // 服务端解析后发原始 HTTP（API Key 解析保留在服务端）。
        app.MapPost("/gw/v1/raw", async (
            HttpContext http,
            GatewayRawRequest request,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services) =>
        {
            var ingress = ToIngress(request, "gw-native", "map");
            TrackGatewayRequestId(http, ingress.RequestId);
            request = ApplyVerifiedRawRequestContext(http, request, ingress);
            var executionStore = services.GetService<GatewayRequestExecutionStore>();
            GatewayExecutionBeginResult? execution = null;
            if (executionStore is not null)
            {
                execution = await executionStore.BeginAsync(
                    GetVerifiedTenantId(http),
                    ingress.AppCallerCode,
                    ingress.RequestId,
                    "raw-submit",
                    GatewayRequestExecutionStore.Fingerprint(request),
                    CancellationToken.None);
                if (execution.State == GatewayExecutionBeginState.Replay)
                {
                    var replay = JsonSerializer.Deserialize<GatewayRawResponse>(execution.ResponseJson!, jsonOpts);
                    ApplyFallbackResponseHeaders(http, request.ExpectedModel ?? replay?.Resolution?.ExpectedModel, replay?.Resolution);
                    return Results.Json(replay, jsonOpts, statusCode: replay?.StatusCode is >= 400 and <= 599 ? replay.StatusCode : 200);
                }
                if (execution.State != GatewayExecutionBeginState.Started)
                {
                    var code = execution.State switch
                    {
                        GatewayExecutionBeginState.Unknown => "GATEWAY_OUTCOME_UNKNOWN",
                        GatewayExecutionBeginState.Conflict => "GATEWAY_IDEMPOTENCY_CONFLICT",
                        GatewayExecutionBeginState.Failed => "GATEWAY_REQUEST_ALREADY_FAILED",
                        GatewayExecutionBeginState.ReplayUnavailable => "GATEWAY_REPLAY_UNAVAILABLE",
                        _ => "GATEWAY_REQUEST_IN_PROGRESS",
                    };
                    return Results.Json(GatewayRawResponse.Fail(code, "相同 requestId 的 raw 请求不能重复提交", 409), jsonOpts, statusCode: 409);
                }
            }

            var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
            var governanceResult = GovernanceResult(http, governance, jsonOpts);
            if (governanceResult is not null)
            {
                if (executionStore is not null && execution is not null)
                    await executionStore.FailAsync(GetVerifiedTenantId(http), execution.ExecutionId, GovernanceErrorCode(governance), CancellationToken.None);
                return governanceResult;
            }

            GatewayCancellationLease? cancellation = null;
            var multipartRequestSucceeded = false;
            var multipartOwnershipEstablished = false;
            var verifiedTenantId = GetVerifiedTenantId(http);
            try
            {
                cancellation = services.GetService<GatewayCancellationRegistry>()?.Register(verifiedTenantId, ingress.AppCallerCode, ingress.RequestId);
                var token = cancellation?.Token ?? CancellationToken.None;
                var authorization = http.Items["llmgw.key.authorization"] as GatewayKeyAuthorization;
                var rehydrated = await RehydrateMultipartFileRefsAsync(
                    request,
                    services.GetService<IAssetStorage>(),
                    services.GetService<LlmGatewayDataContext>(),
                    verifiedTenantId,
                    requireTenantManifest: authorization is { LegacySharedKey: false },
                    token);
                if (!rehydrated.Success)
                {
                    if (executionStore is not null && execution is not null)
                        await executionStore.FailAsync(GetVerifiedTenantId(http), execution.ExecutionId, rehydrated.Error?.ErrorCode ?? "MULTIPART_REHYDRATE_FAILED", CancellationToken.None);
                    return JsonContentResult(rehydrated.Error!, jsonOpts);
                }

                multipartOwnershipEstablished = rehydrated.MultipartRefOwnershipEstablished;
                request = rehydrated.Request ?? request;
                var routedRequest = ApplyIngressRouting(request, ingress);
                var canonicalOnly = routedRequest.CanonicalImageRequest is not null
                    && routedRequest.RequestBody is null && !routedRequest.IsMultipart;
                using var _ = OpenContextScope(accessor, routedRequest.Context, routedRequest.ModelType, routedRequest.AppCallerCode);
                var res = string.IsNullOrWhiteSpace(routedRequest.RequiredOfferingId)
                    ? await gateway.ResolveModelAsync(
                        routedRequest.AppCallerCode,
                        routedRequest.ModelType,
                        routedRequest.ExpectedModel,
                        routedRequest.PinnedPlatformId,
                        routedRequest.PinnedModelId,
                        token)
                    : await gateway.ResolveOfferingAsync(
                        routedRequest.AppCallerCode,
                        routedRequest.ModelType,
                        routedRequest.RequiredOfferingId,
                        token);
                var raw = await gateway.SendRawWithResolutionAsync(routedRequest, res, token);
                ApplyFallbackResponseHeaders(http, routedRequest.ExpectedModel, raw.Resolution ?? res);
                if (!res.Success && !raw.Success)
                    http.Items["llmgw.route.failure-code"] = raw.ErrorCode;
                if (canonicalOnly)
                    raw = PrdAgent.Infrastructure.LlmGateway.ImageGen.GatewayImageResponseNormalizer.Normalize(raw);
                multipartRequestSucceeded = raw.Success;
                if (executionStore is not null && execution is not null)
                {
                    if (raw.Success)
                        await executionStore.CompleteAsync(GetVerifiedTenantId(http), execution.ExecutionId, JsonSerializer.Serialize(raw, jsonOpts), CancellationToken.None);
                    else if (raw.StatusCode >= 500 && res.Success)
                        await executionStore.UnknownAsync(GetVerifiedTenantId(http), execution.ExecutionId, raw.ErrorCode ?? "UPSTREAM_OUTCOME_UNKNOWN", CancellationToken.None);
                    else
                        await executionStore.FailAsync(GetVerifiedTenantId(http), execution.ExecutionId, raw.ErrorCode ?? "RAW_REQUEST_FAILED", CancellationToken.None);
                }
                return JsonContentResult(raw, jsonOpts);
            }
            catch (OperationCanceledException)
            {
                if (executionStore is not null && execution is not null)
                    await executionStore.UnknownAsync(GetVerifiedTenantId(http), execution.ExecutionId, "GATEWAY_REQUEST_CANCELLED_OUTCOME_UNKNOWN", CancellationToken.None);
                http.Items[GatewayBudgetCoordinator.HttpContextOutcomeUnknownKey] = true;
                return Results.Json(GatewayRawResponse.Fail("GATEWAY_REQUEST_CANCELLED", "请求已取消；上游结果状态未知，禁止自动重试", 409), jsonOpts, statusCode: 409);
            }
            catch
            {
                if (executionStore is not null && execution is not null)
                    await executionStore.UnknownAsync(GetVerifiedTenantId(http), execution.ExecutionId, "UPSTREAM_OUTCOME_UNKNOWN", CancellationToken.None);
                throw;
            }
            finally
            {
                cancellation?.Dispose();
                if (multipartOwnershipEstablished)
                {
                    await CleanupMultipartRefsAsync(
                        request,
                        services.GetService<IAssetStorage>(),
                        services.GetService<LlmGatewayDataContext>(),
                        services.GetService<IConfiguration>(),
                        verifiedTenantId,
                        multipartRequestSucceeded);
                }
            }
        });

        // 用户保存的 Infra Agent runtime profile 连通性测试。
        // 该端点只接受内部 M2M 调用（受 X-Gateway-Key 保护），上游 API key 只用于本次测试发送，
        // 不向 MAP 进程暴露任何网关发送细节。
        app.MapPost("/gw/v1/profile-test", async (
            HttpContext http,
            GatewayUpstreamProfileTestRequest request,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services) =>
        {
            var requestId = TrackGatewayRequestId(http, request.RequestId);
            var profileTitle = string.IsNullOrWhiteSpace(request.ProfileName) ? "Runtime profile test" : request.ProfileName.Trim();
            var profileContext = new GatewayRequestContext
            {
                RequestId = requestId,
                UserId = request.UserId,
                SourceSystem = "map",
                IngressProtocol = "gw-native",
                AppCallerTitle = profileTitle,
                ModelPolicy = "pinned",
                ParameterPolicy = "default-drop",
                GatewayTransport = GatewayTransports.Http,
            };
            var profileRequest = new GatewayUpstreamProfileTestRequest
            {
                AppCallerCode = request.AppCallerCode,
                Protocol = request.Protocol,
                BaseUrl = request.BaseUrl,
                Model = request.Model,
                ApiKey = request.ApiKey,
                ProfileId = request.ProfileId,
                ProfileName = request.ProfileName,
                UserId = request.UserId,
                RequestId = requestId,
                Context = profileContext,
                TimeoutSeconds = request.TimeoutSeconds,
            };
            var ingress = new GatewayIngressRequest
            {
                RequestId = requestId,
                SourceSystem = "map",
                IngressProtocol = "gw-native",
                AppCallerCode = profileRequest.AppCallerCode,
                AppCallerTitle = profileTitle,
                RequestType = ModelTypes.Chat,
                ModelPolicy = "pinned",
                ExpectedModel = profileRequest.Model,
                PinnedModelId = profileRequest.Model,
                ParameterPolicy = "default-drop",
                Context = profileContext,
            };
            var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
            var governanceResult = GovernanceResult(http, governance, jsonOpts);
            if (governanceResult is not null) return governanceResult;

            profileRequest = new GatewayUpstreamProfileTestRequest
            {
                AppCallerCode = profileRequest.AppCallerCode, Protocol = profileRequest.Protocol,
                BaseUrl = profileRequest.BaseUrl, Model = profileRequest.Model, ApiKey = profileRequest.ApiKey,
                ProfileId = profileRequest.ProfileId, ProfileName = profileRequest.ProfileName,
                UserId = ingress.Context?.UserId, RequestId = requestId,
                Context = ingress.Context, TimeoutSeconds = profileRequest.TimeoutSeconds,
            };
            GatewayCancellationLease? cancellation = null;
            try
            {
                cancellation = services.GetService<GatewayCancellationRegistry>()?.Register(GetVerifiedTenantId(http), profileRequest.AppCallerCode, requestId);
                var raw = await gateway.TestUpstreamProfileAsync(profileRequest, cancellation?.Token ?? CancellationToken.None);
                return JsonContentResult(raw, jsonOpts);
            }
            catch (InvalidOperationException)
            {
                return Results.Json(GatewayRawResponse.Fail("GATEWAY_REQUEST_IN_PROGRESS", "相同 requestId 的请求正在执行", 409), jsonOpts, statusCode: 409);
            }
            finally
            {
                cancellation?.Dispose();
            }
        });

        // 业务模型目录：技术能力在网关生成，调用方无需读取网关数据库或维护型号适配表。
        app.MapGet("/gw/v1/image-models", async (
            HttpContext http,
            string appCallerCode,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor) =>
        {
            using var scope = OpenContextScope(accessor, new GatewayRequestContext
            {
                TenantId = GetVerifiedTenantId(http),
                TeamId = GetVerifiedTeamId(http),
                GatewayTransport = GatewayTransports.Http,
            }, PrdAgent.Core.Models.ModelTypes.ImageGen, appCallerCode);
            var models = await PrdAgent.Infrastructure.LlmGateway.ImageGen.GatewayImageModelCatalog.ReadAsync(
                gateway, appCallerCode, CancellationToken.None);
            return Results.Json(models, jsonOpts);
        });

        app.MapGet(ModelLifecycleAdvisory.Path, async (
            HttpContext http, string modelType, string? expectedModel,
            ILlmGateway gateway, ILLMRequestContextAccessor accessor) =>
        {
            if (CatalogCallerDenied(http, out var caller) || string.IsNullOrWhiteSpace(caller))
                return Results.Json(new { error = new { code = "APP_CALLER_NOT_AUTHORIZED" } }, jsonOpts, statusCode: 403);
            if (modelType.Length is 0 or > 48 || expectedModel?.Length > 200)
                return Results.BadRequest();
            var context = new GatewayRequestContext
            {
                TenantId = GetVerifiedTenantId(http),
                TeamId = GetVerifiedTeamId(http),
                GatewayTransport = GatewayTransports.Http,
            };
            var ingress = new GatewayIngressRequest
            {
                RequestId = TrackGatewayRequestId(http), IngressProtocol = "gw-native",
                Context = context, AppCallerCode = caller, RequestType = modelType,
            };
            var ct = http.RequestAborted;
            if (!await CanPreviewAppCallerForTeamAsync(http.RequestServices, ingress, ct))
                return Results.Json(new { error = new { code = "APP_CALLER_TEAM_OWNERSHIP_DENIED" } }, jsonOpts, statusCode: 403);
            using var scope = OpenContextScope(accessor, context, modelType, caller);
            return Results.Json(await GatewayModelAdvisory.ReadAsync(gateway, app.Configuration, caller, modelType, expectedModel, ct), jsonOpts);
        });

        // 可用模型池列表。
        app.MapGet("/gw/v1/pools", async (
            HttpContext http,
            string appCallerCode,
            string modelType,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor) =>
        {
            using var _ = OpenContextScope(accessor, new GatewayRequestContext
            {
                TenantId = GetVerifiedTenantId(http),
                TeamId = GetVerifiedTeamId(http),
                GatewayTransport = GatewayTransports.Http,
            }, modelType, appCallerCode);
            var pools = await gateway.GetAvailablePoolsAsync(appCallerCode, modelType, CancellationToken.None);
            return Results.Json(pools, jsonOpts);
        });

        // ILLMClient 流式生成（SSE）。供 MAP 侧 HttpLlmClient（CreateClient 路径）跨进程调用。
        // MAP 侧把当前 LlmRequestContext 经 body.Context 透传过来，本端点据此开作用域，
        // 让 serving 端日志关联（RequestId/SessionId/GroupId/UserId）与用户归属与 send/stream 端点一致。
        // server-authority：客户端断开不取消网关任务，向网关传 CancellationToken.None，仅写失败时静默 break。
        app.MapPost("/gw/v1/client-stream", async (
            HttpContext http,
            ClientStreamRequestDto body,
            PrdAgent.Core.LlmGateway.ILlmGateway gateway,
            ILLMRequestContextAccessor accessor,
            [Microsoft.AspNetCore.Mvc.FromServices] IServiceProvider services) =>
        {
            var requestId = TrackGatewayRequestId(http, body.Context?.RequestId);
            var requestContext = GatewayRequestContext.WithRequestId(body.Context, requestId);
            var ingress = new GatewayIngressRequest
            {
                RequestId = requestId,
                SourceSystem = body.Context?.SourceSystem ?? "map",
                IngressProtocol = body.Context?.IngressProtocol ?? "gw-native",
                AppCallerCode = body.AppCallerCode,
                AppCallerTitle = requestContext.AppCallerTitle,
                RequestType = body.ModelType,
                ModelPolicy = NormalizeModelPolicy(requestContext.ModelPolicy)
                    ?? (!string.IsNullOrWhiteSpace(body.PinnedPlatformId) || !string.IsNullOrWhiteSpace(body.PinnedModelId)
                        ? "pinned"
                        : string.IsNullOrWhiteSpace(body.ExpectedModel) ? "auto" : "pinned"),
                ModelPoolId = requestContext.ModelPoolId,
                ExpectedModel = string.Equals(NormalizeModelPolicy(requestContext.ModelPolicy), "pool", StringComparison.OrdinalIgnoreCase)
                                && !string.IsNullOrWhiteSpace(requestContext.ModelPoolId)
                    ? requestContext.ModelPoolId
                    : body.ExpectedModel,
                PinnedPlatformId = body.PinnedPlatformId,
                PinnedModelId = body.PinnedModelId,
                Context = requestContext,
            };
            var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
            if (await TryWriteGovernanceErrorAsync(http, governance)) return;

            http.Response.Headers.ContentType = "text/event-stream";
            http.Response.Headers.CacheControl = "no-cache";
            http.Response.Headers["X-Accel-Buffering"] = "no";
            using var _ = OpenContextScope(accessor, ingress.Context, body.ModelType, body.AppCallerCode);
            var clientExpectedModel = string.Equals(NormalizeModelPolicy(body.Context?.ModelPolicy), "pool", StringComparison.OrdinalIgnoreCase)
                                      && !string.IsNullOrWhiteSpace(body.Context?.ModelPoolId)
                ? body.Context.ModelPoolId
                : body.ExpectedModel;
            var client = gateway.CreateClient(
                body.AppCallerCode,
                body.ModelType,
                body.MaxTokens,
                body.Temperature,
                body.IncludeThinking,
                clientExpectedModel,
                body.PinnedPlatformId,
                body.PinnedModelId);

            GatewayCancellationLease? cancellation = null;
            try
            {
                cancellation = services.GetService<GatewayCancellationRegistry>()?.Register(GetVerifiedTenantId(http), ingress.AppCallerCode, ingress.RequestId);
                await foreach (var chunk in client.StreamGenerateAsync(
                                   body.SystemPrompt,
                                   body.Messages,
                                   body.EnablePromptCache,
                                   cancellation?.Token ?? CancellationToken.None))
                {
                    var data = "data: " + GatewayClientStreamProtocol.Encode(chunk, jsonOpts) + "\n\n";
                    await http.Response.WriteAsync(data);
                    await http.Response.Body.FlushAsync();
                }
            }
            catch (InvalidOperationException) when (cancellation is null)
            {
                if (!http.Response.HasStarted)
                    await WriteCompatErrorAsync(http, "相同 requestId 的请求正在执行", "conflict_error", "GATEWAY_REQUEST_IN_PROGRESS", 409);
            }
            catch (OperationCanceledException)
            {
                http.Items[GatewayBudgetCoordinator.HttpContextOutcomeUnknownKey] = true;
                // 只有显式 cancel endpoint 会取消上游；普通客户端断开仍只停止写响应。
            }
            catch (ObjectDisposedException)
            {
                // 响应已释放：静默停止。
            }
            finally
            {
                cancellation?.Dispose();
            }
        });
    }

    private static bool HasGatewayKey(HttpContext context, string gatewayApiKey)
    {
        var provided = ResolveProvidedGatewayKey(context);
        if (string.Equals(provided, gatewayApiKey, StringComparison.Ordinal))
            return true;
        return false;
    }

    private static string? ResolveProvidedGatewayKey(HttpContext context)
    {
        var provided = context.Request.Headers["X-Gateway-Key"].FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(provided)) return provided.Trim();
        var auth = context.Request.Headers.Authorization.FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(auth) && auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            return auth["Bearer ".Length..].Trim();
        // 官方 Anthropic SDK 通过标准头携带同一网关凭据；仍由下游核验密钥和有限父任务。
        var path = GatewayTaskRoutePolicy.Normalize(context.Request.Path.Value ?? string.Empty);
        return path.Equals("/v1/messages", StringComparison.OrdinalIgnoreCase)
            ? context.Request.Headers["x-api-key"].FirstOrDefault()?.Trim()
            : null;
    }

    private static bool IsQuickstartDryRun(HttpContext context)
        => string.Equals(
            context.Request.Headers["X-Gateway-Dry-Run"].FirstOrDefault()?.Trim(),
            "quickstart",
            StringComparison.OrdinalIgnoreCase);

    private static async Task<bool> TryHandleQuickstartDryRunAsync(
        HttpContext http,
        GatewayKeyAuthorization authorization,
        GatewayAuthorizationInputs inputs,
        string path,
        JsonSerializerOptions jsonOpts)
    {
        if (http.Request.Method != HttpMethods.Post || !IsQuickstartDryRunPath(path))
            return false;

        var body = await ReadJsonBodyAsync(http.Request, CancellationToken.None);
        if (body is null)
        {
            await WriteQuickstartDryRunErrorAsync(http, authorization, inputs, path, "INVALID_JSON", "请求体必须是合法 JSON object", 400, jsonOpts);
            return true;
        }

        var requestType = ResolveQuickstartDryRunRequestType(path, body);
        if (requestType is null)
        {
            await WriteQuickstartDryRunErrorAsync(http, authorization, inputs, path, "INVALID_DRY_RUN_BODY", "请求体不符合所选协议的非流式 chat 或 vision 形状", 400, jsonOpts);
            return true;
        }

        var data = http.RequestServices.GetService<LlmGatewayDataContext>();
        if (data is null)
        {
            await WriteQuickstartDryRunResponseAsync(http, "QUICKSTART_LOG_STORE_UNAVAILABLE", "Gateway 日志存储不可用", 503, jsonOpts);
            return true;
        }

        var callerFilter = Builders<GatewayAppCallerRecord>.Filter.And(
            Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.TenantId, authorization.TenantId),
            Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.AppCallerCode, inputs.AppCallerCode.Trim()),
            Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.RequestType, requestType));
        var callers = data.Database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers");
        GatewayAppCallerRecord? caller;
        try
        {
            caller = await callers.Find(callerFilter, new FindOptions { Collation = GatewayAppCallerIdentity.Collation })
                .FirstOrDefaultAsync(CancellationToken.None);
        }
        catch (Exception ex)
        {
            http.RequestServices.GetService<ILoggerFactory>()?
                .CreateLogger("GatewayQuickstartDryRun")
                .LogWarning(ex, "读取 Quickstart appCaller 失败。RequestId={RequestId}", TrackGatewayRequestId(http));
            await WriteQuickstartDryRunResponseAsync(http, "QUICKSTART_GOVERNANCE_UNAVAILABLE", "appCaller 治理存储不可用", 503, jsonOpts);
            return true;
        }

        if (caller is null)
        {
            await WriteQuickstartDryRunErrorAsync(http, authorization, inputs, path, "APP_CALLER_NOT_FOUND", "请先在 Quickstart 创建 appCaller", 404, jsonOpts);
            return true;
        }
        if (!string.IsNullOrWhiteSpace(authorization.TeamId)
            && !string.Equals(caller.TeamId, authorization.TeamId, StringComparison.Ordinal))
        {
            await WriteQuickstartDryRunErrorAsync(http, authorization, inputs, path, "APP_CALLER_TEAM_MISMATCH", "service key 与 appCaller 不属于同一团队", 403, jsonOpts);
            return true;
        }
        if (!GatewayAppCallerPolicy.AllowsTraffic(caller.Status))
        {
            await WriteQuickstartDryRunErrorAsync(http, authorization, inputs, path, "APP_CALLER_DISABLED", "appCaller 当前状态不允许调用", 403, jsonOpts);
            return true;
        }

        var requestId = TrackGatewayRequestId(http);
        var now = DateTime.UtcNow;
        try
        {
            await data.Database.GetCollection<BsonDocument>("llmrequestlogs").InsertOneAsync(
                new BsonDocument
                {
                    { "_id", Guid.NewGuid().ToString() },
                    { "TenantId", authorization.TenantId },
                    { "TeamId", string.IsNullOrWhiteSpace(authorization.TeamId) ? BsonNull.Value : authorization.TeamId },
                    { "ServiceKeyId", authorization.KeyId },
                    { "ClientCode", string.IsNullOrWhiteSpace(authorization.ClientCode) ? BsonNull.Value : authorization.ClientCode },
                    { "Environment", string.IsNullOrWhiteSpace(authorization.Environment) ? BsonNull.Value : authorization.Environment },
                    { "ServiceKeyPrefix", string.IsNullOrWhiteSpace(authorization.KeyPrefixSnapshot) ? BsonNull.Value : authorization.KeyPrefixSnapshot },
                    { "RequestId", requestId },
                    { "RequestType", requestType },
                    { "AppCallerCode", inputs.AppCallerCode },
                    { "AppCallerTitle", string.IsNullOrWhiteSpace(caller.Title) ? BsonNull.Value : caller.Title },
                    { "SourceSystem", inputs.SourceSystem },
                    { "IngressProtocol", inputs.IngressProtocol },
                    { "Provider", "gateway-dry-run" },
                    { "Model", "not-called" },
                    { "Path", path },
                    { "HttpMethod", http.Request.Method },
                    { "GatewayTransport", GatewayTransports.Http },
                    { "ModelPolicy", "auto" },
                    { "ParameterPolicy", "default-drop" },
                    { "ResolutionReason", "quickstart-dry-run-no-upstream" },
                    { "RequestBodyRedacted", "{\"dryRun\":true,\"upstreamCalled\":false}" },
                    { "Status", "succeeded" },
                    { "StatusCode", 200 },
                    { "StartedAt", now },
                    { "EndedAt", now },
                    { "DurationMs", 0L },
                },
                cancellationToken: CancellationToken.None);
            http.Items[LlmRequestLogContextItems.LifecycleStarted] = true;
        }
        catch (Exception ex)
        {
            http.RequestServices.GetService<ILoggerFactory>()?
                .CreateLogger("GatewayQuickstartDryRun")
                .LogWarning(ex, "写入 Quickstart dry-run 日志失败。RequestId={RequestId}", requestId);
            await WriteQuickstartDryRunResponseAsync(http, "QUICKSTART_LOG_WRITE_FAILED", "dry-run 未能写入可审计日志，请稍后重试", 503, jsonOpts, requestId);
            return true;
        }

        // 请求日志是验收权威；appCaller 的观察计数只是派生统计。日志成功后再尽力更新统计，
        // 避免日志存储失败时先递增 TotalSeen，制造“有调用但查不到请求记录”的漂移。
        try
        {
            var observedProtocol = NormalizeIngressProtocol(inputs.IngressProtocol);
            await callers.UpdateOneAsync(
                callerFilter,
                Builders<GatewayAppCallerRecord>.Update
                    .Set(x => x.IngressProtocol, observedProtocol)
                    .AddToSet(x => x.ObservedIngressProtocols, observedProtocol)
                    .Set(x => x.LastObservedRequestId, requestId)
                    .Set(x => x.LastObservedModelPolicy, "auto")
                    .Set(x => x.LastObservedParameterPolicy, "default-drop")
                    .Set(x => x.LastSeenAt, now)
                    .Set(x => x.UpdatedAt, now)
                    .Inc(x => x.TotalSeen, 1),
                cancellationToken: CancellationToken.None);
        }
        catch (Exception ex)
        {
            http.RequestServices.GetService<ILoggerFactory>()?
                .CreateLogger("GatewayQuickstartDryRun")
                .LogWarning(ex, "Quickstart 日志已写入，但更新 appCaller 观察统计失败。RequestId={RequestId}", requestId);
        }

        http.Response.Headers["X-Request-Id"] = requestId;
        http.Response.Headers["X-Gateway-Upstream-Called"] = "false";
        http.Response.StatusCode = StatusCodes.Status200OK;
        http.Response.ContentType = IsQuickstartDryRunSsePath(path)
            ? "text/event-stream"
            : "application/json";
        await http.Response.WriteAsync(BuildQuickstartDryRunSuccess(path, requestId, jsonOpts));
        return true;
    }

    private static bool IsQuickstartDryRunPath(string path)
        => path.Equals("/gw/v1/invoke", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/send", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/stream", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/client-stream", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/v1/chat/completions", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/v1/messages", StringComparison.OrdinalIgnoreCase)
           || path.StartsWith("/v1beta/models/", StringComparison.OrdinalIgnoreCase)
              && path.EndsWith(":generateContent", StringComparison.OrdinalIgnoreCase);

    private static bool IsQuickstartDryRunSsePath(string path)
        => path.Equals("/gw/v1/stream", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/client-stream", StringComparison.OrdinalIgnoreCase);

    private static string? ResolveQuickstartDryRunRequestType(string path, JsonObject body)
    {
        if (path.Equals("/gw/v1/invoke", StringComparison.OrdinalIgnoreCase)
            || path.Equals("/gw/v1/send", StringComparison.OrdinalIgnoreCase)
            || path.Equals("/gw/v1/stream", StringComparison.OrdinalIgnoreCase))
        {
            var requestType = ReadString(body, "ModelType") ?? ReadString(body, "modelType");
            return requestType is "chat" or "vision" && (body["RequestBody"] ?? body["requestBody"]) is JsonObject
                ? requestType
                : null;
        }
        if (path.Equals("/gw/v1/client-stream", StringComparison.OrdinalIgnoreCase))
        {
            var requestType = ReadString(body, "ModelType") ?? ReadString(body, "modelType");
            return requestType is "chat" or "vision" && (body["Messages"] ?? body["messages"]) is JsonArray
                ? requestType
                : null;
        }
        if (path.Equals("/v1/chat/completions", StringComparison.OrdinalIgnoreCase))
            return body["messages"] is JsonArray && !ReadBool(body, "stream")
                ? ContainsOpenAiImageInput(body) ? ModelTypes.Vision : ModelTypes.Chat
                : null;
        if (path.Equals("/v1/messages", StringComparison.OrdinalIgnoreCase))
        {
            if (body["messages"] is not JsonArray || ReadBool(body, "stream")) return null;
            return ContainsOpenAiImageInput(ConvertClaudeMessagesToOpenAiBody(body)) ? ModelTypes.Vision : ModelTypes.Chat;
        }
        if (path.StartsWith("/v1beta/models/", StringComparison.OrdinalIgnoreCase)
            && path.EndsWith(":generateContent", StringComparison.OrdinalIgnoreCase))
        {
            if (body["contents"] is not JsonArray) return null;
            return ContainsOpenAiImageInput(ConvertGeminiGenerateContentToOpenAiBody(body)) ? ModelTypes.Vision : ModelTypes.Chat;
        }
        return null;
    }

    private static async Task WriteQuickstartDryRunErrorAsync(
        HttpContext http,
        GatewayKeyAuthorization authorization,
        GatewayAuthorizationInputs inputs,
        string path,
        string code,
        string message,
        int statusCode,
        JsonSerializerOptions jsonOpts)
    {
        await WriteRejectedGatewayRequestLogAsync(http, authorization, inputs, path, CancellationToken.None, statusCode, code);
        await WriteQuickstartDryRunResponseAsync(http, code, message, statusCode, jsonOpts);
    }

    private static async Task WriteQuickstartDryRunResponseAsync(
        HttpContext http,
        string code,
        string message,
        int statusCode,
        JsonSerializerOptions jsonOpts,
        string? requestId = null)
    {
        requestId ??= TrackGatewayRequestId(http);
        http.Response.Headers["X-Request-Id"] = requestId;
        http.Response.Headers["X-Gateway-Upstream-Called"] = "false";
        http.Response.StatusCode = statusCode;
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
            error = new { code, message },
            gateway = new { requestId, dryRun = true, upstreamCalled = false },
        }, jsonOpts));
    }

    private static string BuildQuickstartDryRunSuccess(string path, string requestId, JsonSerializerOptions jsonOpts)
    {
        var gateway = new { requestId, dryRun = true, upstreamCalled = false };
        if (IsQuickstartDryRunSsePath(path))
        {
            var content = JsonSerializer.Serialize(new
            {
                Type = "content",
                Content = "Gateway dry-run passed",
                Resolution = new { ActualModel = "dry-run" },
                UpstreamCalled = false,
            }, jsonOpts);
            var done = JsonSerializer.Serialize(new
            {
                Type = "done",
                Content = "",
                FinishReason = "stop",
                Resolution = new { ActualModel = "dry-run" },
                UpstreamCalled = false,
            }, jsonOpts);
            return $"data: {content}\n\ndata: {done}\n\n";
        }
        if (path.Equals("/v1/chat/completions", StringComparison.OrdinalIgnoreCase))
        {
            return JsonSerializer.Serialize(new
            {
                id = requestId,
                @object = "chat.completion",
                created = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
                model = "dry-run",
                choices = new[] { new { index = 0, message = new { role = "assistant", content = "Gateway dry-run passed" }, finish_reason = "stop" } },
                usage = new { prompt_tokens = 0, completion_tokens = 0, total_tokens = 0 },
                gateway,
            }, SnakeJson);
        }
        if (path.Equals("/v1/messages", StringComparison.OrdinalIgnoreCase))
        {
            return JsonSerializer.Serialize(new
            {
                id = requestId,
                type = "message",
                role = "assistant",
                model = "dry-run",
                content = new[] { new { type = "text", text = "Gateway dry-run passed" } },
                stop_reason = "end_turn",
                usage = new { input_tokens = 0, output_tokens = 0 },
                gateway,
            }, SnakeJson);
        }
        if (path.StartsWith("/v1beta/models/", StringComparison.OrdinalIgnoreCase))
        {
            return JsonSerializer.Serialize(new
            {
                candidates = new[] { new { content = new { role = "model", parts = new[] { new { text = "Gateway dry-run passed" } } }, finishReason = "STOP" } },
                usageMetadata = new { promptTokenCount = 0, candidatesTokenCount = 0, totalTokenCount = 0 },
                gateway,
            }, jsonOpts);
        }
        return JsonSerializer.Serialize(new
        {
            success = true,
            requestId,
            mode = "dry-run",
            upstreamCalled = false,
            content = "Gateway dry-run passed",
            resolution = new { actualModel = "dry-run" },
        }, jsonOpts);
    }

    private static string GetVerifiedTenantId(HttpContext context)
        => context.Items["llmgw.key.authorization"] is GatewayKeyAuthorization { TenantId.Length: > 0 } authorization
            ? authorization.TenantId
            : throw new UnauthorizedAccessException("verified tenant context is unavailable");

    private static string? GetVerifiedTeamId(HttpContext context)
        => context.Items["llmgw.key.authorization"] is GatewayKeyAuthorization authorization
            ? authorization.TeamId
            : null;

    private static GatewayRuntimeGrantRecord? GetVerifiedRuntimeGrant(HttpContext context)
        => context.Items["llmgw.key.authorization"] is GatewayKeyAuthorization authorization
            ? authorization.RuntimeGrant
            : null;

    private static async Task<GatewayTaskAdmissionDecision> ValidateTaskSidecarRequestAsync(HttpContext http, GatewayRuntimeGrantRecord grant)
    {
        http.Request.EnableBuffering();
        JsonObject? body;
        try { body = await ReadJsonBodyAsync(http.Request, CancellationToken.None); }
        finally { http.Request.Body.Position = 0; }
        var expectedPolicy = string.IsNullOrWhiteSpace(grant.ModelPoolId) ? "pinned" : "pool";
        var declaredPolicy = FirstNonEmpty(ResolveHeader(http, "X-Gateway-Model-Policy"),
            body is null ? null : ReadString(body, "model_policy"), body is null ? null : ReadString(body, "modelPolicy"));
        var declaredPool = body is null ? null : ResolveCompatModelPoolId(http, body, useRuntimePolicy: false);
        if (body is null || string.IsNullOrWhiteSpace(grant.Model) || ReadString(body, "model") != grant.Model
            || declaredPolicy is not null && declaredPolicy != expectedPolicy
            || declaredPool is not null && declaredPool != grant.ModelPoolId
            || HasClientVersionFallbackOptIn(http, body)
            || body is not null && RejectClientSuppliedPinnedTarget(http, body) is not null)
            return GatewayTaskAdmissionDecision.Deny("GATEWAY_RUNTIME_GRANT_MODEL_DENIED",
                "当前任务的模型选择超出已批准范围，已停止调用；请回到任务入口重新选择后发起。");
        return GatewayTaskAdmissionDecision.Allow();
    }

    private static GatewayIngressRequest ApplyTaskSidecarRouting(HttpContext http, GatewayIngressRequest ingress)
    {
        var grant = GetVerifiedRuntimeGrant(http);
        if (!GatewayRuntimeGrantPurposePolicy.IsTaskSidecar(grant)) return ingress;
        // 运行时签发许可锁定已批准的模型与供给，禁止任何版本回退（含管理员配置的继任回退与 auto 回退）。
        if (ingress.Context is not null)
        {
            ingress.Context.AllowVersionFallback = false;
            ingress.Context.ForbidVersionFallback = true;
        }
        return new GatewayIngressRequest
        {
            RequestId = ingress.RequestId, SourceSystem = "map", IngressProtocol = ingress.IngressProtocol,
            AppCallerCode = grant!.AppCallerCode, AppCallerTitle = ingress.AppCallerTitle, RequestType = ingress.RequestType,
            ModelPolicy = string.IsNullOrWhiteSpace(grant.ModelPoolId) ? "pinned" : "pool", ModelPoolId = grant.ModelPoolId,
            ExpectedModel = grant.ModelPoolId ?? grant.Model, PinnedPlatformId = grant.PinnedPlatformId, PinnedModelId = grant.PinnedModelId,
            ParameterPolicy = grant.RequireDeclaredParameters ? "strict-require" : ingress.ParameterPolicy,
            RequestBody = ingress.RequestBody, DroppedParameters = ingress.DroppedParameters, Context = ingress.Context,
        };
    }

    private static void ApplyRuntimeGrantPolicy(JsonObject body, GatewayRuntimeGrantRecord grant)
    {
        var requestedReasoning = body["reasoning"] is JsonObject reasoning
            ? reasoning.DeepClone().AsObject()
            : new JsonObject();
        body.Remove("model");
        StripGatewayRoutingFields(body);
        if (body["provider"] is JsonObject provider)
        {
            provider.Clear();
            if (grant.RequireDeclaredParameters) provider["require_parameters"] = true;
            else body.Remove("provider");
        }
        else if (grant.RequireDeclaredParameters)
        {
            body["provider"] = new JsonObject { ["require_parameters"] = true };
        }

        if (grant.ReasoningMode is not null)
            foreach (var field in new[] { "reasoning", "reasoning_effort", "reasoningEffort", "thinking", "include_reasoning" })
                body.Remove(field);
        if (grant.OutputTokenMode == "omit")
            foreach (var field in new[] { "max_tokens", "max_completion_tokens", "max_output_tokens" }) body.Remove(field);
        if (grant.BudgetMaxOutputTokens is > 0)
        {
            var requested = body["max_output_tokens"] is { } maxOutput
                            && int.TryParse(maxOutput.ToString(), out var parsed)
                            && parsed > 0
                ? parsed
                : grant.BudgetMaxOutputTokens.Value;
            body["max_output_tokens"] = Math.Min(requested, grant.BudgetMaxOutputTokens.Value);
        }
        if (grant.Temperature is { } temperature) body["temperature"] = temperature;
        if (grant.TopP is { } topP) { body.Remove("topP"); body["top_p"] = topP; }
        if (grant.ReasoningMode == "effort")
        {
            requestedReasoning["effort"] = grant.ReasoningEffort;
            body["reasoning"] = requestedReasoning;
        }

        if (!string.IsNullOrWhiteSpace(grant.ModelPoolId))
        {
            body["model_pool_id"] = grant.ModelPoolId;
            body["model_policy"] = "pool";
        }
        else
        {
            body["model"] = grant.Model;
        }
        if (!string.IsNullOrWhiteSpace(grant.PinnedPlatformId))
        {
            body["pinned_platform_id"] = grant.PinnedPlatformId;
            body["pinned_model_id"] = grant.PinnedModelId;
        }
    }

    private static GatewayRequest ApplyTaskBudgetOutputCap(GatewayRequest request, int hardCap)
    {
        var body = request.GetEffectiveRequestBody().DeepClone().AsObject();
        var requested = new[] { "max_tokens", "max_completion_tokens", "max_output_tokens" }
            .Select(name => body[name] is { } node && int.TryParse(node.ToString(), out var value) && value > 0
                ? value
                : int.MaxValue)
            .Min();
        foreach (var name in new[] { "max_completion_tokens", "max_output_tokens" }) body.Remove(name);
        body["max_tokens"] = Math.Min(requested, hardCap);
        return new GatewayRequest
        {
            AppCallerCode = request.AppCallerCode,
            ModelType = request.ModelType,
            ExpectedModel = request.ExpectedModel,
            PinnedPlatformId = request.PinnedPlatformId,
            PinnedModelId = request.PinnedModelId,
            RequestBody = body,
            Stream = request.Stream,
            EnablePromptCache = request.EnablePromptCache,
            TimeoutSeconds = request.TimeoutSeconds,
            IncludeThinking = request.IncludeThinking,
            ForwardAvailableThinking = request.ForwardAvailableThinking,
            Context = request.Context,
        };
    }

    private static GatewayAuthorizationInputs GetVerifiedAuthorizationInputs(HttpContext context)
        => context.Items["llmgw.key.authorization.inputs"] is GatewayAuthorizationInputs inputs
            ? inputs
            : throw new UnauthorizedAccessException("verified gateway authorization inputs are unavailable");

    /// <summary>
    /// 清单端点要用的调用方：请求头显式点名了一个**这把 key 不能调**的调用方时，直接拒。
    ///
    /// 鉴权那一层对只读探针刻意不匹配调用方（预检本来就该放行），于是不判的话，一把
    /// route:read 的 key 点名任意调用方都能拿到它的清单，而随后那次 POST 会被拒——
    /// 清单说能调、运行时说不能，正是这个端点反复在修的那件事（第 72 轮 review）。
    ///
    /// 只拒**显式点名且明确越权**的那一种：请求头没带调用方时照旧走 key 自己的身份，
    /// 不在这里改那条路的行为（那一档另有台账：多调用方 key 的无头清单只按一个调用方出，
    /// 见 https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.llm-gateway.md 的 2026-09-17-models-list-uses-one-caller）。
    /// </summary>
    private static bool CatalogCallerDenied(HttpContext context, out string? appCallerCode)
    {
        appCallerCode = null;
        var header = ResolveHeader(context, "X-Gateway-App-Caller");
        var authorized = context.Items["llmgw.key.authorization"] is GatewayKeyAuthorization authorization
            ? authorization.AuthorizedAppCallerCodes
            : null;
        if (RequestedCallerOutsideKeyScope(header, authorized)) return true;
        var resolved = ResolveVerifiedAppCaller(context, string.Empty);
        appCallerCode = resolved.Length > 0 ? resolved : null;
        return false;
    }

    /// <summary>
    /// 判断本体抽成纯函数，好让守卫直接断言行为：写成端点里的一句内联条件，守卫只能去扫
    /// 「有没有提到那个函数名」，而把条件改成恒假它照样绿（第 67 轮踩过一次，形状 4）。
    ///
    /// 只在**显式点名且这把 key 明确授权过一个不含它的集合**时判越权：
    ///   · 没带请求头 → 不判（走 key 自己的身份）；
    ///   · 授权集合为空 = 不限调用方 → 不判。
    /// </summary>
    public static bool RequestedCallerOutsideKeyScope(
        string? requestedCaller,
        IReadOnlyList<string>? authorizedCallers)
    {
        var requested = (requestedCaller ?? string.Empty).Trim();
        if (requested.Length == 0) return false;
        if (authorizedCallers is not { Count: > 0 }) return false;
        // 覆盖与否走鉴权那一份判据，不在这里逐字比：通配 key（AppCallerCodes = ["*"]）
        // 会被逐字比判成越权，而同一把 key 的调用路径是放行的——清单说不能调、运行时说能调，
        // 方向反过来的同一种谎（第 73 轮 review）。
        return !GatewayScopedKeyAuthorizer.ListCoversValue(authorizedCallers, requested);
    }

    private static string ResolveVerifiedAppCaller(HttpContext context, string fallback)
    {
        var header = ResolveHeader(context, "X-Gateway-App-Caller");
        if (!string.IsNullOrWhiteSpace(header)) return header;
        return context.Items["llmgw.key.authorization.inputs"] is GatewayAuthorizationInputs { AppCallerCode.Length: > 0 } inputs
            ? inputs.AppCallerCode
            : fallback;
    }

    private static string ResolveIngressProtocol(string path)
    {
        if (path.Equals(GatewayConsumptionRetries.Path, StringComparison.OrdinalIgnoreCase))
            return "openai-compatible";
        if (path.StartsWith("/v1beta/", StringComparison.OrdinalIgnoreCase)
            || path.StartsWith("/gemini/v1beta/", StringComparison.OrdinalIgnoreCase))
            return "gemini-compatible";
        if (path.Equals("/v1/messages", StringComparison.OrdinalIgnoreCase))
            return "claude-compatible";
        if (path.StartsWith("/v1/", StringComparison.OrdinalIgnoreCase))
            return "openai-compatible";
        return "gw-native";
    }

    private static string ResolveRequiredScope(string path)
    {
        if (path.Equals(GatewayConsumptionRetries.Path, StringComparison.OrdinalIgnoreCase))
            return GatewayConsumptionRetries.ControlScope;
        if (path.Equals("/gw/v1/readyz", StringComparison.OrdinalIgnoreCase)) return GatewayLegacyProbeScopes.Readiness;
        if (path.Equals("/gw/v1/route-self-test", StringComparison.OrdinalIgnoreCase))
            return GatewayLegacyProbeScopes.Route;
        if (path.Equals("/gw/v1/profile-test", StringComparison.OrdinalIgnoreCase)) return "profile:test";
        // requestId 是用户输入，可能恰好叫 resolve/raw/pools。请求控制路由必须先按
        // 固定形状匹配，不能让 path 子串把 cancel/status 错分到其它 scope。
        if (IsGatewayRequestControlPath(path, "cancel")) return "request:cancel";
        if (IsGatewayRequestControlPath(path, "status")) return "request:read";
        // 取一个模型的详情也是**读**，而且它的 id 是用户可控的、允许带斜杠
        // （名录里确实有 `vendor/model` 这种公开名）。所以必须排在下面那些按子串判的规则**之前**：
        // 排在后面的话，一个叫 `vendor/raw-model` 或 `vendor/images/foo` 的合法模型，
        // 取详情时会被子串判成 raw:invoke——一把只有 route:read 的发现型 key 列得出它、
        // 却取不到它的详情。这与上面 requestId 那条是同一个道理：用户输入不许参与子串匹配。
        if (path.Equals("/v1/models", StringComparison.OrdinalIgnoreCase)
            || path.StartsWith("/v1/models/", StringComparison.OrdinalIgnoreCase)
            || path.Equals(GatewayModelCatalogPolicy.GwRecommendationsPath, StringComparison.OrdinalIgnoreCase)) return "route:read";
        if (path.Contains("/raw", StringComparison.OrdinalIgnoreCase)
            || path.Contains("/images/", StringComparison.OrdinalIgnoreCase)) return "raw:invoke";
        if (path.Equals("/gw/v1/stream", StringComparison.OrdinalIgnoreCase)
            || path.Equals("/gw/v1/asr/live", StringComparison.OrdinalIgnoreCase)
            || path.Equals("/gw/v1/client-stream", StringComparison.OrdinalIgnoreCase)
            || path.Contains(":streamGenerateContent", StringComparison.OrdinalIgnoreCase)) return "stream:invoke";
        if (path.Contains("/resolve", StringComparison.OrdinalIgnoreCase)
            || path.Contains("/pools", StringComparison.OrdinalIgnoreCase)
            || path.Equals("/gw/v1/image-models", StringComparison.OrdinalIgnoreCase)
            || path.Equals(ModelLifecycleAdvisory.Path, StringComparison.OrdinalIgnoreCase)
            ) return "route:read";
        return "invoke";
    }

    private static bool IsGatewayRequestControlPath(string path, string action)
    {
        var segments = path.Split('/', StringSplitOptions.RemoveEmptyEntries);
        return segments.Length == 5
               && segments[0].Equals("gw", StringComparison.OrdinalIgnoreCase)
               && segments[1].Equals("v1", StringComparison.OrdinalIgnoreCase)
               && segments[2].Equals("requests", StringComparison.OrdinalIgnoreCase)
               && !string.IsNullOrWhiteSpace(segments[3])
               && segments[4].Equals(action, StringComparison.OrdinalIgnoreCase);
    }

    private static async Task<GatewayAuthorizationInputs> ResolveScopedAuthorizationInputsAsync(
        HttpContext context,
        string path)
    {
        var headerSource = ResolveHeader(context, "X-Gateway-Source");
        var headerAppCaller = ResolveHeader(context, "X-Gateway-App-Caller");
        var ingressProtocol = ResolveIngressProtocol(path);
        var sourceSystem = headerSource ?? "external";
        var appCallerCode = headerAppCaller ?? string.Empty;
        var allowSingleAppCallerInference = !string.Equals(ingressProtocol, "gw-native", StringComparison.Ordinal)
                                            && string.IsNullOrWhiteSpace(headerAppCaller);
        var requiredScope = ResolveRequiredScope(path);

        if (!string.Equals(ingressProtocol, "gw-native", StringComparison.Ordinal)
            && string.IsNullOrWhiteSpace(appCallerCode))
            appCallerCode = ResolveCompatibleDefaultAppCaller(path, null);

        if ((path.Equals("/gw/v1/pools", StringComparison.OrdinalIgnoreCase)
             || path.Equals("/gw/v1/image-models", StringComparison.OrdinalIgnoreCase))
            && context.Request.Query.TryGetValue("appCallerCode", out var queryCaller)
            && !string.IsNullOrWhiteSpace(queryCaller.FirstOrDefault()))
        {
            appCallerCode = queryCaller.First()!.Trim();
        }

        if (!ShouldInspectAuthorizationBody(path))
            return new(sourceSystem, appCallerCode, ingressProtocol, requiredScope, AllowSingleAppCallerInference: allowSingleAppCallerInference);

        context.Request.EnableBuffering();
        try
        {
            using var body = await JsonDocument.ParseAsync(context.Request.Body, cancellationToken: context.RequestAborted);
            if (body.RootElement.ValueKind != JsonValueKind.Object)
                return new(sourceSystem, appCallerCode, ingressProtocol, requiredScope, AllowSingleAppCallerInference: allowSingleAppCallerInference);

            var root = body.RootElement;
            if (ReadJsonBool(root, "stream") && string.Equals(requiredScope, "invoke", StringComparison.Ordinal))
                requiredScope = "stream:invoke";

            if (!string.Equals(ingressProtocol, "gw-native", StringComparison.Ordinal)
                && string.IsNullOrWhiteSpace(headerAppCaller)
                && JsonNode.Parse(root.GetRawText()) is JsonObject compatibleBody)
            {
                appCallerCode = ResolveCompatibleDefaultAppCaller(path, compatibleBody);
            }

            if (string.Equals(ingressProtocol, "gw-native", StringComparison.Ordinal))
            {
                var bodyAppCaller = ReadJsonString(root, "AppCallerCode");
                if (!string.IsNullOrWhiteSpace(bodyAppCaller))
                {
                    if (!string.IsNullOrWhiteSpace(headerAppCaller)
                        && !string.Equals(headerAppCaller, bodyAppCaller, StringComparison.OrdinalIgnoreCase))
                    {
                        return new(sourceSystem, bodyAppCaller, ingressProtocol, requiredScope,
                            "GATEWAY_APP_CALLER_MISMATCH",
                            "X-Gateway-App-Caller 与请求体 AppCallerCode 不一致");
                    }
                    appCallerCode = bodyAppCaller;
                }

                var handlerForcesMap = path.Equals("/gw/v1/profile-test", StringComparison.OrdinalIgnoreCase);
                var bodySource = handlerForcesMap
                    ? "map"
                    : FirstNonEmpty(
                        ReadNestedJsonString(root, "Context", "SourceSystem"),
                        path.Equals("/gw/v1/resolve", StringComparison.OrdinalIgnoreCase) ? headerSource : null,
                        "map")!;
                if (!string.IsNullOrWhiteSpace(headerSource)
                    && !string.Equals(headerSource, bodySource, StringComparison.OrdinalIgnoreCase))
                {
                    return new(bodySource, appCallerCode, ingressProtocol, requiredScope,
                        "GATEWAY_SOURCE_SYSTEM_MISMATCH",
                        "X-Gateway-Source 与请求实际 SourceSystem 不一致");
                }
                sourceSystem = bodySource;
            }
        }
        catch (JsonException)
        {
            // 端点自身会返回 invalid_json；鉴权仍按 header/path 执行且不会触达上游。
        }
        finally
        {
            context.Request.Body.Position = 0;
        }

        return new(sourceSystem, appCallerCode, ingressProtocol, requiredScope, AllowSingleAppCallerInference: allowSingleAppCallerInference);
    }

    private static bool ShouldInspectAuthorizationBody(string path)
        => path.Equals("/gw/v1/invoke", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/responses", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/chat/completions", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/send", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/resolve", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/raw", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/profile-test", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/stream", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/gw/v1/client-stream", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/v1/chat/completions", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/v1/responses", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/v1/messages", StringComparison.OrdinalIgnoreCase)
           || path.Contains(":generateContent", StringComparison.OrdinalIgnoreCase)
           || path.Contains(":streamGenerateContent", StringComparison.OrdinalIgnoreCase);

    private static string ResolveCompatibleDefaultAppCaller(string path, JsonObject? body)
    {
        if (path.Equals("/v1/chat/completions", StringComparison.OrdinalIgnoreCase))
            return AppCallerRegistry.PageAgent.Generate;
        if (path.Equals("/v1/images/generations", StringComparison.OrdinalIgnoreCase)
            || path.Equals("/v1/images/edits", StringComparison.OrdinalIgnoreCase))
            return AppCallerRegistry.OpenApi.Proxy.Generation;

        JsonObject? normalized = null;
        if (body is not null)
        {
            if (path.Equals("/v1/responses", StringComparison.OrdinalIgnoreCase))
                normalized = ConvertOpenAiResponsesToChatBody(body);
            else if (path.Equals("/v1/messages", StringComparison.OrdinalIgnoreCase))
                normalized = ConvertClaudeMessagesToOpenAiBody(body);
            else if (path.StartsWith("/v1beta/models/", StringComparison.OrdinalIgnoreCase)
                     || path.StartsWith("/gemini/v1beta/models/", StringComparison.OrdinalIgnoreCase))
                normalized = ConvertGeminiGenerateContentToOpenAiBody(body);
        }

        return normalized is not null && ContainsOpenAiImageInput(normalized)
            ? AppCallerRegistry.OpenApi.Proxy.Vision
            : AppCallerRegistry.OpenApi.Proxy.Chat;
    }

    private static string? ReadJsonString(JsonElement element, string propertyName)
        => TryGetJsonProperty(element, propertyName, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()?.Trim()
            : null;

    private static bool ReadJsonBool(JsonElement element, string propertyName)
        => TryGetJsonProperty(element, propertyName, out var value)
           && value.ValueKind is JsonValueKind.True;

    private static string? ReadNestedJsonString(JsonElement element, string objectName, string propertyName)
        => TryGetJsonProperty(element, objectName, out var nested) && nested.ValueKind == JsonValueKind.Object
            ? ReadJsonString(nested, propertyName)
            : null;

    private static bool TryGetJsonProperty(JsonElement element, string propertyName, out JsonElement value)
    {
        foreach (var property in element.EnumerateObject())
        {
            if (!string.Equals(property.Name, propertyName, StringComparison.OrdinalIgnoreCase)) continue;
            value = property.Value;
            return true;
        }
        value = default;
        return false;
    }

    private static bool IsOpenAiCompatibleProtectedPath(string path)
        => path.Equals("/v1/chat/completions", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/v1/responses", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/v1/images/generations", StringComparison.OrdinalIgnoreCase)
           || path.Equals("/v1/images/edits", StringComparison.OrdinalIgnoreCase)
           // 列清单同样要凭 key：白名单本身就是「谁能用哪些模型」，匿名可读等于把授权面白送。
           || path.Equals("/v1/models", StringComparison.OrdinalIgnoreCase)
           || path.StartsWith("/v1/models/", StringComparison.OrdinalIgnoreCase);

    private static async Task<JsonObject?> ReadJsonBodyAsync(HttpRequest request, CancellationToken ct)
    {
        try
        {
            var body = await JsonNode.ParseAsync(request.Body, cancellationToken: ct);
            return body as JsonObject;
        }
        catch
        {
            return null;
        }
    }

    private static string? ResolveHeader(HttpContext http, string name)
    {
        var value = http.Request.Headers[name].FirstOrDefault();
        return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
    }

    private static string TrackGatewayRequestId(HttpContext http, string? preferred = null)
    {
        var normalizedPreferred = NormalizeOptionalTraceId(preferred);
        if (normalizedPreferred is not null)
        {
            http.Items[GatewayRequestIdItemKey] = normalizedPreferred;
            return normalizedPreferred;
        }

        if (http.Items[GatewayRequestIdItemKey] is string { Length: > 0 } tracked)
            return tracked;

        var requestId = NormalizeOptionalTraceId(ResolveHeader(http, "X-Request-Id"))
                        ?? Guid.NewGuid().ToString("N");
        http.Items[GatewayRequestIdItemKey] = requestId;
        return requestId;
    }

    private static string? ReadString(JsonObject body, string key)
        => body.TryGetPropertyValue(key, out var node) && node is JsonValue value && value.TryGetValue<string>(out var s)
            ? s
            : null;

    private static bool ReadBool(JsonObject body, string key)
        => body.TryGetPropertyValue(key, out var node) && node is JsonValue value && value.TryGetValue<bool>(out var b) && b;

    private static string? ExtractQuestionText(JsonObject body)
    {
        if (body.TryGetPropertyValue("messages", out var messagesNode) && messagesNode is JsonArray messages)
        {
            for (var i = messages.Count - 1; i >= 0; i--)
            {
                if (messages[i] is not JsonObject message) continue;
                if (!string.Equals(ReadString(message, "role"), "user", StringComparison.OrdinalIgnoreCase)) continue;
                var content = message["content"];
                if (content is JsonValue v && v.TryGetValue<string>(out var s)) return s;
                if (content is JsonArray arr) return arr.ToJsonString();
            }
        }
        return null;
    }

    private static bool ReadProviderRequireParameters(JsonObject body)
    {
        return body.TryGetPropertyValue("provider", out var providerNode)
            && providerNode is JsonObject provider
            && ReadBool(provider, "require_parameters");
    }

    private static string ResolveCompatModelPolicy(
        HttpContext http,
        JsonObject body,
        string? requestedModel,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null)
    {
        var grant = GetVerifiedRuntimeGrant(http);
        if (GatewayRuntimeGrantPurposePolicy.IsTaskSidecar(grant))
            return string.IsNullOrWhiteSpace(grant!.ModelPoolId) ? "pinned" : "pool";
        var explicitPolicy = NormalizeModelPolicy(ResolveHeader(http, "X-Gateway-Model-Policy"))
                             ?? NormalizeModelPolicy(ReadString(body, "model_policy"))
                             ?? NormalizeModelPolicy(ReadString(body, "modelPolicy"));
        if (explicitPolicy is not null)
            return explicitPolicy;

        if (body.TryGetPropertyValue("provider", out var providerNode) && providerNode is JsonObject provider)
        {
            explicitPolicy = NormalizeModelPolicy(ReadString(provider, "model_policy"))
                             ?? NormalizeModelPolicy(ReadString(provider, "modelPolicy"));
            if (explicitPolicy is not null)
                return explicitPolicy;
        }

        if (!string.IsNullOrWhiteSpace(pinnedPlatformId) || !string.IsNullOrWhiteSpace(pinnedModelId))
            return "pinned";

        return string.IsNullOrWhiteSpace(requestedModel) ? "auto" : "pinned";
    }

    private static string ResolveCompatModelPolicy(
        HttpContext http,
        Dictionary<string, object> fields,
        string? requestedModel,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null)
    {
        var explicitPolicy = NormalizeModelPolicy(ResolveHeader(http, "X-Gateway-Model-Policy"))
                             ?? NormalizeModelPolicy(ReadFieldString(fields, "model_policy"))
                             ?? NormalizeModelPolicy(ReadFieldString(fields, "modelPolicy"));
        if (explicitPolicy is not null)
            return explicitPolicy;

        if (!string.IsNullOrWhiteSpace(pinnedPlatformId) || !string.IsNullOrWhiteSpace(pinnedModelId))
            return "pinned";

        return string.IsNullOrWhiteSpace(requestedModel) ? "auto" : "pinned";
    }

    private static string? ResolveCompatModelPoolId(HttpContext http, JsonObject body, bool useRuntimePolicy = true)
    {
        if (useRuntimePolicy && GatewayRuntimeGrantPurposePolicy.IsTaskSidecar(GetVerifiedRuntimeGrant(http)))
            return GetVerifiedRuntimeGrant(http)!.ModelPoolId;
        var explicitPoolId = FirstNonEmpty(
            ResolveHeader(http, "X-Gateway-Model-Pool-Id"),
            ReadString(body, "model_pool_id"),
            ReadString(body, "modelPoolId"));
        if (!string.IsNullOrWhiteSpace(explicitPoolId))
            return explicitPoolId;

        if (body.TryGetPropertyValue("provider", out var providerNode) && providerNode is JsonObject provider)
        {
            return FirstNonEmpty(
                ReadString(provider, "model_pool_id"),
                ReadString(provider, "modelPoolId"));
        }

        return null;
    }

    private static string? ResolveCompatModelPoolId(HttpContext http, Dictionary<string, object> fields)
    {
        return FirstNonEmpty(
            ResolveHeader(http, "X-Gateway-Model-Pool-Id"),
            ReadFieldString(fields, "model_pool_id"),
            ReadFieldString(fields, "modelPoolId"));
    }

    private static string? ResolveCompatRunId(HttpContext http, JsonObject body)
    {
        var runId = FirstNonEmpty(
            ResolveHeader(http, "X-Gateway-Run-Id"),
            ResolveHeader(http, "X-Run-Id"),
            ReadString(body, "run_id"),
            ReadString(body, "runId"));
        if (!string.IsNullOrWhiteSpace(runId))
            return runId;

        if (body.TryGetPropertyValue("metadata", out var metadataNode) && metadataNode is JsonObject metadata)
        {
            runId = FirstNonEmpty(ReadString(metadata, "run_id"), ReadString(metadata, "runId"));
            if (!string.IsNullOrWhiteSpace(runId))
                return runId;
        }

        if (body.TryGetPropertyValue("provider", out var providerNode) && providerNode is JsonObject provider)
        {
            return FirstNonEmpty(ReadString(provider, "run_id"), ReadString(provider, "runId"));
        }

        return null;
    }

    private static string? ResolveCompatRunId(HttpContext http, Dictionary<string, object> fields)
    {
        return FirstNonEmpty(
            ResolveHeader(http, "X-Gateway-Run-Id"),
            ResolveHeader(http, "X-Run-Id"),
            ReadFieldString(fields, "run_id"),
            ReadFieldString(fields, "runId"));
    }

    /// <summary>
    /// 兼容入口一律不接受客户端自带的「钉住某个上游」字段。
    ///
    /// 这两个字段是**内部调度**语义：它绕过对外模型目录，直接按平台 id + 模型 id 取上游。
    /// 池退场之前，池成员检查恰好是它的调用方边界——pin 指到的成员必须在这个 appCaller
    /// 获准的池里。池删掉之后那道边界跟着没了，而 TryResolvePinnedModelAsync 只验
    /// 「平台与模型在本租户启用」：于是一把绑定某个 appCaller 的服务密钥，只要知道
    /// 内部 id，就能调本租户任何启用的物理模型——越过了它自己的授权名单。
    ///
    /// 外部的正确接口是点名一个对外模型的 PublicId，那条路有完整的白名单授权
    /// （AllowedAppCallerCodes + 场景能力）。可调的清单就是 GET /v1/models 返回的那些。
    ///
    /// 返回非 null = 请求带了这些字段，调用方必须当场拒绝。
    /// **不静默忽略**：忽略会让对方以为自己钉住了某个上游，实际走的是另一条路——
    /// 和 appCaller 页那个池控件一模一样的病（一次成功的调用是个静默的空操作）。
    ///
    /// 内部那条路（/gw/v1/*，IngressProtocol=gw-native）不受影响：它的 pin 由 MAP 侧
    /// 带着已验证的 appCaller 传进来，不是外部可写的字段。
    /// </summary>

    /// <summary>
    /// OpenAI chat 形状的统一实现，挂在两个面上（见两处 MapPost 注册）。
    ///
    /// <paramref name="nativeSurface"/> 是这两个面**唯一**的分叉点：
    /// 兼容面（/v1/*）拒绝客户端自带的 pin，gw-native 面（/gw/v1/*）按内部调度语义读它。
    /// 其余一切逐字相同——不复制第二份 handler，是因为复制出来的那份下次不会被一起改。
    /// </summary>
    private static async Task HandleOpenAiChatCompletionsAsync(
        HttpContext http,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        ILLMRequestContextAccessor accessor,
        IServiceProvider services,
        bool nativeSurface)
    {
            var requestId = TrackGatewayRequestId(http);
            var appCallerCode = ResolveVerifiedAppCaller(http, AppCallerRegistry.PageAgent.Generate);
            var userId = ResolveHeader(http, "X-Gateway-User-Id");

            // 已经通过 Key 鉴权的内部输出合同；缺省保留旧行为，不推断模型内部推理。
            var includeThinking = true;
            if (http.Request.Headers.TryGetValue("X-Gateway-Include-Thinking", out var thinkingHeader))
            {
                if (thinkingHeader.Count != 1 || thinkingHeader[0] is not ("true" or "false"))
                {
                    await WriteCompatErrorAsync(http, "思考输出选项无效，请检查请求设置",
                        "invalid_request_error", "invalid_include_thinking", 400);
                    return;
                }
                includeThinking = thinkingHeader[0] == "true";
            }

            var body = await ReadJsonBodyAsync(http.Request, CancellationToken.None);
            if (body == null)
            {
                http.Response.StatusCode = StatusCodes.Status400BadRequest;
                http.Response.ContentType = "application/json";
                await http.Response.WriteAsync(JsonSerializer.Serialize(new
                {
                    error = new { message = "请求体必须是合法 JSON object", type = "invalid_request_error", code = "invalid_json" }
                }, SnakeJson));
                return;
            }

            var requestedModel = ReadString(body, "model");
            var runId = ResolveCompatRunId(http, body);
            var modelPoolId = ResolveCompatModelPoolId(http, body);
            // 两个面在这里分叉，也只在这里分叉。
            string? surfacePinPlatform = null;
            string? surfacePinModel = null;
            if (nativeSurface)
            {
                // gw-native：调用方是 MAP 自己的设计运行时代理，pin 来自它冻结的快照。
                (surfacePinPlatform, surfacePinModel) = ReadDeclaredPinnedTarget(http, body);
            }
            else if (RejectClientSuppliedPinnedTarget(http, body) is { } pinRejection)
            {
                // 兼容面：外部请求不接受自带的 pin（越过白名单授权直取上游）。当场拒，不静默忽略。
                await WriteCompatErrorAsync(http, pinRejection, "invalid_request_error", "pinned_target_not_allowed", 400);
                return;
            }
            var modelPolicy = ResolveCompatModelPolicy(http, body, requestedModel, surfacePinPlatform, surfacePinModel);
            var allowVersionFallback = ResolveCompatAllowVersionFallback(http, body);
            var stream = ReadBool(body, "stream");
            body.Remove("model");
            StripGatewayRoutingFields(body);
            var droppedParameters = FindDroppedParameters(
                body,
                "messages", "max_tokens", "max_completion_tokens", "n", "temperature", "top_p", "reasoning_effort", "stream",
                "tools", "tool_choice", "response_format", "metadata", "reasoning", "logprobs", "top_logprobs", "parallel_tool_calls",
                "provider", "model_policy", "modelPolicy", "model_pool_id", "modelPoolId", "model_fallback", "modelFallback",
                "pinned_platform_id", "pinnedPlatformId", "pinned_model_id", "pinnedModelId");

            var ingress = new GatewayIngressRequest
            {
                RequestId = requestId,
                SourceSystem = ResolveHeader(http, "X-Gateway-Source") ?? (nativeSurface ? "map" : "external"),
                IngressProtocol = nativeSurface ? "gw-native" : "openai-compatible",
                AppCallerCode = appCallerCode,
                AppCallerTitle = ResolveHeader(http, "X-OpenRouter-Title") ?? ResolveHeader(http, "X-Gateway-App-Title"),
                RequestType = ModelTypes.Chat,
                ModelPolicy = modelPolicy,
                ModelPoolId = modelPoolId,
                ParameterPolicy = ReadProviderRequireParameters(body) ? "strict-require" : "default-drop",
                ExpectedModel = string.IsNullOrWhiteSpace(requestedModel) ? null : requestedModel,
                PinnedPlatformId = surfacePinPlatform,
                PinnedModelId = surfacePinModel,
                RequestBody = body,
                DroppedParameters = droppedParameters,
                Context = new GatewayRequestContext
                {
                    RequestId = requestId,
                    RunId = runId,
                    UserId = userId,
                    QuestionText = ExtractQuestionText(body),
                    GatewayTransport = GatewayTransports.Http,
                    AllowVersionFallback = allowVersionFallback,
                }
            };

            if (await TryRejectStrictDroppedParametersAsync(http, ingress))
                return;

            ingress = ApplyTaskSidecarRouting(http, ingress);
            var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
            if (await TryWriteGovernanceErrorAsync(http, governance)) return;
            var promptPolicy = await GatewayPromptPolicyApplier.ApplyAsync(services, ingress.ToGatewayRequest(stream, includeThinking: includeThinking), CancellationToken.None);
            if (!promptPolicy.Success)
            {
                await WriteCompatErrorAsync(http, promptPolicy.ErrorMessage!, "invalid_request_error", promptPolicy.ErrorCode, 400);
                return;
            }
            var gatewayRequest = promptPolicy.Request;
            using var _ = OpenContextScope(accessor, gatewayRequest.Context, gatewayRequest.ModelType, gatewayRequest.AppCallerCode);
            await RunWithRequestCancellationAsync(http, services, ingress.AppCallerCode, requestId, token => stream
                ? StreamOpenAiCompatibleAsync(http, gateway, gatewayRequest, requestId, requestedModel, token)
                : SendOpenAiCompatibleAsync(http, gateway, gatewayRequest, requestId, requestedModel, token));
    }

    /// <summary>
    /// 读出请求里声明的 pin 目标。**读出来不等于可以用**：兼容入口（/v1/*）读它是为了当场
    /// 拒绝（见 <see cref="RejectClientSuppliedPinnedTarget(HttpContext, JsonObject)"/>），
    /// 只有 gw-native（/gw/v1/*）那条内部路才真的按它路由。两边共用这一份别名清单——
    /// 拆成两份的话，下次加一个别名必然只改得到其中一边，而漏掉的那边不会红。
    /// </summary>
    private static (string? PinnedPlatformId, string? PinnedModelId) ReadDeclaredPinnedTarget(
        HttpContext http,
        JsonObject body)
    {
        var pinnedPlatformId = FirstNonEmpty(
            ResolveHeader(http, "X-Gateway-Pinned-Platform-Id"),
            ReadString(body, "pinned_platform_id"),
            ReadString(body, "pinnedPlatformId"));
        var pinnedModelId = FirstNonEmpty(
            ResolveHeader(http, "X-Gateway-Pinned-Model-Id"),
            ReadString(body, "pinned_model_id"),
            ReadString(body, "pinnedModelId"));

        if (body.TryGetPropertyValue("provider", out var providerNode) && providerNode is JsonObject provider)
        {
            pinnedPlatformId = FirstNonEmpty(
                pinnedPlatformId,
                ReadString(provider, "pinned_platform_id"),
                ReadString(provider, "pinnedPlatformId"));
            pinnedModelId = FirstNonEmpty(
                pinnedModelId,
                ReadString(provider, "pinned_model_id"),
                ReadString(provider, "pinnedModelId"));
        }

        return (pinnedPlatformId, pinnedModelId);
    }

    /// <summary>兼容入口用：读出客户端自带的 pin，带了就给一句拒绝理由，没带返回 null。</summary>
    private static string? RejectClientSuppliedPinnedTarget(
        HttpContext http,
        JsonObject body)
    {
        var (pinnedPlatformId, pinnedModelId) = ReadDeclaredPinnedTarget(http, body);
        return DescribeRejectedPin(pinnedPlatformId, pinnedModelId);
    }

    /// <inheritdoc cref="RejectClientSuppliedPinnedTarget(HttpContext, JsonObject)"/>
    private static string? RejectClientSuppliedPinnedTarget(
        HttpContext http,
        Dictionary<string, object> fields)
        => DescribeRejectedPin(
            FirstNonEmpty(
                ResolveHeader(http, "X-Gateway-Pinned-Platform-Id"),
                ReadFieldString(fields, "pinned_platform_id"),
                ReadFieldString(fields, "pinnedPlatformId")),
            FirstNonEmpty(
                ResolveHeader(http, "X-Gateway-Pinned-Model-Id"),
                ReadFieldString(fields, "pinned_model_id"),
                ReadFieldString(fields, "pinnedModelId")));

    private static string? DescribeRejectedPin(string? pinnedPlatformId, string? pinnedModelId)
        => string.IsNullOrWhiteSpace(pinnedPlatformId) && string.IsNullOrWhiteSpace(pinnedModelId)
            ? null
            : "pinned_platform_id / pinned_model_id 是内部调度字段，外部请求不接受："
              + "它们绕过白名单授权直接按内部 id 取上游。请在 model 里点名一个对外模型标识，"
              + "可调的清单见 GET /v1/models。";

    private static string? FirstNonEmpty(params string?[] values)
        => values.Select(v => v?.Trim()).FirstOrDefault(v => !string.IsNullOrWhiteSpace(v));

    private static string? ReadFieldString(Dictionary<string, object> fields, string key)
        => fields.TryGetValue(key, out var value) ? value?.ToString() : null;

    private static string? NormalizeModelPolicy(string? value)
    {
        var normalized = value?.Trim().ToLowerInvariant();
        return normalized is "auto" or "pool" or "pinned" ? normalized : null;
    }

    private static string NormalizeIngressProtocol(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return "unknown";
        var normalized = value.Trim().ToLowerInvariant().Replace('_', '-');
        return normalized switch
        {
            "native" or "gw" or "gateway-native" => "gw-native",
            "openai" or "openai-compatible" or "openai-chat" => "openai-compatible",
            "claude" or "anthropic" or "anthropic-compatible" => "claude-compatible",
            "gemini" or "google" or "google-compatible" => "gemini-compatible",
            _ => normalized,
        };
    }

    private static async Task<bool> TryRejectStrictDroppedParametersAsync(HttpContext http, GatewayIngressRequest ingress)
    {
        if (!string.Equals(ingress.ParameterPolicy, "strict-require", StringComparison.OrdinalIgnoreCase)
            || ingress.DroppedParameters.Count == 0)
        {
            return false;
        }

        await WriteCompatErrorAsync(
            http,
            $"strict-require 不允许入口适配器丢弃参数: {string.Join(", ", ingress.DroppedParameters)}",
            "invalid_request_error",
            "dropped_parameters",
            StatusCodes.Status400BadRequest);
        return true;
    }

    private static List<RouteSelfTestCaseResult> BuildRouteSelfTestCases()
    {
        var nativeRequest = new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.LlmGatewaySelfTest.Route.NativeChat,
            ModelType = ModelTypes.Chat,
            ExpectedModel = "ignored-native-model",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "route self-test" },
                },
            },
            Context = new GatewayRequestContext
            {
                RequestId = "route-self-test-native",
                SourceSystem = "map",
                ModelPolicy = "pool",
                ModelPoolId = "self-test-native-chat-pool",
                ParameterPolicy = "strict-require",
                DroppedParameters = new List<string>(),
                GatewayTransport = GatewayTransports.Http,
            },
        };
        var nativeIngress = ToIngress(nativeRequest, "gw-native", "map");
        var nativeRouted = ApplyIngressRouting(nativeRequest, nativeIngress, stream: false);

        var openAiIngress = new GatewayIngressRequest
        {
            RequestId = "route-self-test-openai",
            SourceSystem = "external",
            IngressProtocol = "openai-compatible",
            AppCallerCode = AppCallerRegistry.LlmGatewaySelfTest.Route.OpenAiChat,
            AppCallerTitle = "Route self-test OpenAI",
            RequestType = ModelTypes.Chat,
            ModelPolicy = "auto",
            ParameterPolicy = "default-drop",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "route self-test" },
                },
                ["logprobs"] = true,
            },
            DroppedParameters = new List<string>(),
        };
        var openAiRequest = openAiIngress.ToGatewayRequest(stream: false);

        var claudeIngress = new GatewayIngressRequest
        {
            RequestId = "route-self-test-claude",
            SourceSystem = "external",
            IngressProtocol = "claude-compatible",
            AppCallerCode = AppCallerRegistry.LlmGatewaySelfTest.Route.ClaudeChat,
            AppCallerTitle = "Route self-test Claude",
            RequestType = ModelTypes.Chat,
            ModelPolicy = "pinned",
            ParameterPolicy = "default-drop",
            PinnedPlatformId = "self-test-anthropic-platform",
            PinnedModelId = "claude-3-7-sonnet-latest",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "route self-test" },
                },
            },
            DroppedParameters = new List<string> { "metadata" },
        };
        var claudeRequest = claudeIngress.ToGatewayRequest(stream: false);

        var geminiIngress = new GatewayIngressRequest
        {
            RequestId = "route-self-test-gemini",
            SourceSystem = "external",
            IngressProtocol = "gemini-compatible",
            AppCallerCode = AppCallerRegistry.LlmGatewaySelfTest.Route.GeminiChat,
            AppCallerTitle = "Route self-test Gemini",
            RequestType = ModelTypes.Chat,
            ModelPolicy = "pool",
            ModelPoolId = "self-test-gemini-chat-pool",
            ParameterPolicy = "default-drop",
            ExpectedModel = "gemini-2.5-pro",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "route self-test" },
                },
            },
            DroppedParameters = new List<string>(),
        };
        var geminiRequest = geminiIngress.ToGatewayRequest(stream: false);

        return new List<RouteSelfTestCaseResult>
        {
            SnapshotRouteSelfTestCase("gw-native pool", nativeRouted, "gw-native", "map", "pool", "self-test-native-chat-pool", "strict-require"),
            SnapshotRouteSelfTestCase("openai-compatible auto", openAiRequest, "openai-compatible", "external", "auto", null, "default-drop"),
            SnapshotRouteSelfTestCase("claude-compatible pinned", claudeRequest, "claude-compatible", "external", "pinned", null, "default-drop"),
            SnapshotRouteSelfTestCase("gemini-compatible pool", geminiRequest, "gemini-compatible", "external", "pool", "self-test-gemini-chat-pool", "default-drop"),
        };
    }

    private static RouteSelfTestCaseResult SnapshotRouteSelfTestCase(
        string name,
        GatewayRequest request,
        string expectedIngressProtocol,
        string expectedSourceSystem,
        string expectedModelPolicy,
        string? expectedModelPoolId,
        string expectedParameterPolicy)
    {
        var context = request.Context;
        var assertions = new List<RouteSelfTestAssertion>
        {
            AssertSelfTest("context_present", context is not null),
            AssertSelfTest("source_system", string.Equals(context?.SourceSystem, expectedSourceSystem, StringComparison.Ordinal)),
            AssertSelfTest("ingress_protocol", string.Equals(context?.IngressProtocol, expectedIngressProtocol, StringComparison.Ordinal)),
            AssertSelfTest("app_caller_code", !string.IsNullOrWhiteSpace(request.AppCallerCode)),
            AssertSelfTest("request_type", !string.IsNullOrWhiteSpace(request.ModelType)),
            AssertSelfTest("model_policy", string.Equals(context?.ModelPolicy, expectedModelPolicy, StringComparison.Ordinal)),
            AssertSelfTest("model_pool_id", string.Equals(context?.ModelPoolId, expectedModelPoolId, StringComparison.Ordinal)),
            AssertSelfTest("parameter_policy", string.Equals(context?.ParameterPolicy, expectedParameterPolicy, StringComparison.Ordinal)),
            AssertSelfTest("request_body_present", request.RequestBody is not null),
        };

        if (string.Equals(expectedModelPolicy, "pool", StringComparison.Ordinal))
            assertions.Add(AssertSelfTest("pool_expected_model", string.Equals(request.ExpectedModel, expectedModelPoolId, StringComparison.Ordinal)));

        if (string.Equals(expectedModelPolicy, "pinned", StringComparison.Ordinal))
            assertions.Add(AssertSelfTest("pinned_target", !string.IsNullOrWhiteSpace(request.PinnedPlatformId) && !string.IsNullOrWhiteSpace(request.PinnedModelId)));

        return new RouteSelfTestCaseResult(
            Name: name,
            Passed: assertions.All(x => x.Passed),
            SourceSystem: context?.SourceSystem,
            IngressProtocol: context?.IngressProtocol,
            AppCallerCode: request.AppCallerCode,
            RequestType: request.ModelType,
            ModelPolicy: context?.ModelPolicy,
            ModelPoolId: context?.ModelPoolId,
            ExpectedModel: request.ExpectedModel,
            PinnedPlatformId: request.PinnedPlatformId,
            PinnedModelId: request.PinnedModelId,
            ParameterPolicy: context?.ParameterPolicy,
            DroppedParameters: context?.DroppedParameters ?? new List<string>(),
            Assertions: assertions);
    }

    private static RouteSelfTestAssertion AssertSelfTest(string name, bool passed)
        => new(name, passed);

    private static List<string> FindDroppedParameters(JsonObject body, params string[] supported)
    {
        var supportedSet = supported.ToHashSet(StringComparer.Ordinal);
        return body
            .Select(kv => kv.Key)
            .Where(k => !supportedSet.Contains(k))
            .OrderBy(k => k, StringComparer.Ordinal)
            .ToList();
    }

    private static void StripGatewayRoutingFields(JsonObject body)
    {
        foreach (var key in GatewayRoutingFieldNames)
        {
            body.Remove(key);
        }

        if (body["provider"] is JsonObject provider)
        {
            foreach (var key in GatewayRoutingFieldNames)
            {
                provider.Remove(key);
            }
        }
    }

    private static bool HasClientVersionFallbackOptIn(HttpContext http, JsonObject? body)
    {
        if (GatewayModelCatalogPolicy.IsAutoFallbackRequested(ResolveHeader(http, GatewayModelCatalogPolicy.FallbackHeaderName)))
            return true;
        if (body is not null)
        {
            if (GatewayModelCatalogPolicy.IsAutoFallbackRequested(ReadString(body, "model_fallback"))
                || GatewayModelCatalogPolicy.IsAutoFallbackRequested(ReadString(body, "modelFallback")))
                return true;
        }
        return false;
    }

    private static bool ResolveCompatAllowVersionFallback(HttpContext http, JsonObject? body)
        => GetVerifiedRuntimeGrant(http) is null && HasClientVersionFallbackOptIn(http, body);

    private static string SanitizeAsciiHeaderValue(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
        var trimmed = raw.Trim();
        var sb = new System.Text.StringBuilder(trimmed.Length);
        foreach (var rune in trimmed.EnumerateRunes())
        {
            if (rune.Value is >= 0x20 and <= 0x7E)
                sb.Append((char)rune.Value);
            else if (!System.Text.Rune.IsControl(rune))
                sb.Append(Uri.EscapeDataString(rune.ToString()));
        }
        return sb.ToString();
    }

    private static void ApplyFallbackResponseHeaders(
        HttpContext http,
        string? requestedModel,
        GatewayModelResolution? resolution)
    {
        if (resolution is null || !resolution.IsFallback || http.Response.HasStarted)
            return;
        http.Response.Headers[GatewayModelCatalogPolicy.FallbackAppliedHeader] = "true";
        var req = SanitizeAsciiHeaderValue(!string.IsNullOrWhiteSpace(requestedModel) ? requestedModel : resolution.ExpectedModel);
        if (req.Length > 0)
            http.Response.Headers[GatewayModelCatalogPolicy.RequestedModelHeader] = req;
        var actual = SanitizeAsciiHeaderValue(!string.IsNullOrWhiteSpace(resolution.LogicalModelPublicId)
            ? resolution.LogicalModelPublicId
            : resolution.ActualModel);
        if (actual.Length > 0)
            http.Response.Headers[GatewayModelCatalogPolicy.ActualModelHeader] = actual;
        var reason = SanitizeAsciiHeaderValue(resolution.FallbackReason);
        if (reason.Length > 0)
            http.Response.Headers[GatewayModelCatalogPolicy.FallbackReasonHeader] = reason;
    }

    private static readonly string[] GatewayRoutingFieldNames =
    [
        "model_policy",
        "modelPolicy",
        "model_pool_id",
        "modelPoolId",
        "model_fallback",
        "modelFallback",
        "pinned_platform_id",
        "pinnedPlatformId",
        "pinned_model_id",
        "pinnedModelId",
        "run_id",
        "runId",
    ];

    /// <summary>
    /// 为 WebSocket 等专用传输复用 HTTP 网关的 appCaller 治理入口。
    /// 专用端点只负责协议收发，租户、团队、限流和预算仍由同一套治理逻辑裁决。
    /// 返回 null 表示拒绝响应已经写入，调用方不得再接受 WebSocket 或访问上游。
    /// </summary>
    internal static async Task<GatewaySpecializedAdmission?> AdmitSpecializedRequestAsync(
        HttpContext http,
        string defaultAppCaller,
        string requestType,
        string ingressProtocol,
        CancellationToken ct)
    {
        var requestId = TrackGatewayRequestId(http);
        var appCallerCode = ResolveVerifiedAppCaller(http, defaultAppCaller);
        var ingress = new GatewayIngressRequest
        {
            RequestId = requestId,
            SourceSystem = ResolveHeader(http, "X-Gateway-Source") ?? "external",
            IngressProtocol = ingressProtocol,
            AppCallerCode = appCallerCode,
            AppCallerTitle = ResolveHeader(http, "X-Gateway-App-Title"),
            RequestType = requestType,
            ModelPolicy = "auto",
            ParameterPolicy = "default-drop",
            Context = new GatewayRequestContext
            {
                RequestId = requestId,
                UserId = ResolveHeader(http, "X-Gateway-User-Id"),
                GatewayTransport = GatewayTransports.Http,
            },
        };
        var governance = await RecordAndCheckAppCallerGovernanceAsync(
            http,
            http.RequestServices,
            ingress,
            ct);
        if (await TryWriteGovernanceErrorAsync(http, governance))
            return null;

        var authorization = http.Items["llmgw.key.authorization"] as GatewayKeyAuthorization;
        if (authorization is null || string.IsNullOrWhiteSpace(authorization.TenantId))
        {
            await WriteCompatErrorAsync(
                http,
                "实时转写缺少可验证的租户上下文",
                "permission_error",
                "TENANT_CONTEXT_UNAVAILABLE",
                StatusCodes.Status503ServiceUnavailable);
            return null;
        }

        return new GatewaySpecializedAdmission(requestId, ingress, authorization);
    }

    private static async Task<AppCallerGovernanceDecision> RecordAndCheckAppCallerGovernanceAsync(
        HttpContext http,
        IServiceProvider services,
        GatewayIngressRequest ingress,
        CancellationToken ct)
    {
        var authorization = http.Items["llmgw.key.authorization"] as GatewayKeyAuthorization;
        if (authorization is null || string.IsNullOrWhiteSpace(authorization.TenantId))
            return AppCallerGovernanceDecision.RejectTenantUnavailable(ingress.AppCallerCode, ingress.RequestType);
        ingress.Context ??= new GatewayRequestContext { RequestId = ingress.RequestId };
        ingress.Context.TenantId = authorization.TenantId;
        ingress.Context.TeamId = authorization.TeamId;
        ingress.Context.ServiceKeyId = authorization.KeyId;
        ingress.Context.ClientCode = authorization.ClientCode;
        ingress.Context.Environment = authorization.Environment;
        ingress.Context.ServiceKeyPrefix = authorization.KeyPrefixSnapshot;
        ApplyVerifiedExecutionContext(http, ingress, authorization);
        if (!await RecordDiscoveredAppCallerAsync(services, ingress, ct))
        {
            var ownershipStatus = AppCallerStatusDecision.Reject(
                ingress.AppCallerCode,
                ingress.RequestType,
                "team-ownership-denied");
            var denied = new AppCallerGovernanceDecision(
                ownershipStatus,
                TenantRateLimitDecision.Allow(authorization.TenantId),
                AppCallerRateLimitDecision.Allow(ingress.AppCallerCode, ingress.RequestType),
                AppCallerBudgetDecision.Allow(ingress.AppCallerCode, ingress.RequestType, 0, 0, hasCostEvidence: false));
            ApplyGovernanceResponseMetadata(http, denied);
            return denied;
        }
        var inputs = http.Items["llmgw.key.authorization.inputs"] as GatewayAuthorizationInputs;
        var identity = GatewayMinimumRequestIdentity.Resolve(http, authorization,
            inputs?.SourceSystem ?? string.Empty, inputs?.IngressProtocol ?? string.Empty);
        if (identity.Automatic && GatewayConsumptionRetries.ReadRunId(http, authorization, inputs?.IngressProtocol) is { } retryRunId)
            identity = identity with { RetryRunId = retryRunId, RetryServiceKeyId = authorization.KeyId };
        var decision = await CheckAppCallerGovernanceAsync(services, authorization.TenantId, ingress.AppCallerCode, ingress.RequestType, ingress.RequestId, ct, identity);
        ApplyGovernanceResponseMetadata(http, decision);
        return decision;
    }

    private static void ApplyVerifiedExecutionContext(HttpContext http, GatewayIngressRequest ingress, GatewayKeyAuthorization authorization)
    {
        var source = ingress.Context!;
        var permit = http.Items[GatewayTaskAdmission.HttpContextPermitKey] as GatewayTaskPermitRecord;
        ingress.SourceSystem = authorization.AuthenticatedSourceSystem
            ?? (authorization.LegacySharedKey || authorization.RuntimeGrant is not null ? "map" : "external");
        // 用户归属与诊断头均不决定任务来源。只有服务端许可可以证明interactive。
        ingress.Context = new GatewayRequestContext
        {
            TenantId = source.TenantId,
            TeamId = source.TeamId,
            ServiceKeyId = source.ServiceKeyId,
            ClientCode = source.ClientCode,
            Environment = source.Environment,
            ServiceKeyPrefix = source.ServiceKeyPrefix,
            RequestId = source.RequestId,
            SessionId = source.SessionId,
            LogicalRequestId = source.LogicalRequestId,
            ProviderTaskId = source.ProviderTaskId,
            GroupId = source.GroupId,
            ViewRole = source.ViewRole,
            DocumentChars = source.DocumentChars,
            DocumentHash = source.DocumentHash,
            QuestionText = source.QuestionText,
            SystemPromptChars = source.SystemPromptChars,
            SystemPromptText = source.SystemPromptText,
            PromptPolicyId = source.PromptPolicyId,
            PromptPolicyVersion = source.PromptPolicyVersion,
            PromptPolicyHash = source.PromptPolicyHash,
            ImageReferences = source.ImageReferences,
            GatewayTransport = source.GatewayTransport,
            IngressProtocol = source.IngressProtocol,
            AppCallerTitle = source.AppCallerTitle,
            ModelPolicy = source.ModelPolicy,
            ModelPoolId = source.ModelPoolId,
            ParameterPolicy = source.ParameterPolicy,
            DroppedParameters = source.DroppedParameters,
            TaskPermitId = permit?.Id,
            TaskLeaseRunId = (http.Items[GatewayTaskAdmission.HttpContextLeaseKey] as GatewayTaskLeaseFact)?.RunId,
            TaskLeaseOwnerHash = (http.Items[GatewayTaskAdmission.HttpContextLeaseKey] as GatewayTaskLeaseFact)?.OwnerHash,
            TaskLeaseFence = (http.Items[GatewayTaskAdmission.HttpContextLeaseKey] as GatewayTaskLeaseFact)?.Fence,
            TriggerActorUserId = permit?.ActorUserId,
            ExecutionOrigin = permit?.Origin ?? TaskExecutionOrigins.Agent,
            TriggerCredentialId = permit?.TriggerCredentialId ?? authorization.KeyId,
            SourceDeployment = permit?.SourceDeployment,
            SourceTask = permit?.SourceTask ?? "service:" + authorization.KeyId,
            SourceSystem = ingress.SourceSystem,
            UserId = http.Items[GatewayTaskAdmission.HttpContextSubjectKey] as string,
            RunId = authorization.RuntimeGrant?.RunId ?? source.RunId ?? http.Items[GatewayTaskAdmission.HttpContextRunIdKey] as string,
            IsHealthProbe = false,
            AllowVersionFallback = authorization.RuntimeGrant is not null ? false : source.AllowVersionFallback,
            ForbidVersionFallback = authorization.RuntimeGrant is not null || source.ForbidVersionFallback == true,
        };
    }

    private static async Task<AppCallerGovernanceDecision> CheckAppCallerGovernanceAsync(
        IServiceProvider services,
        string tenantId,
        string appCallerCode,
        string requestType,
        string requestId,
        CancellationToken ct,
        GatewayMinimumRequestIdentity? identity = null)
    {
        if (string.IsNullOrWhiteSpace(appCallerCode) || string.IsNullOrWhiteSpace(requestType))
            return AppCallerGovernanceDecision.Allow(appCallerCode, requestType);

        var gatewayData = services.GetService<LlmGatewayDataContext>();
        if (gatewayData == null)
            return AppCallerGovernanceDecision.Allow(appCallerCode, requestType);

        identity ??= GatewayMinimumRequestIdentity.General;
        var safety = services.GetService<GatewayMinimumProtectionCoordinator>()
                     ?? new GatewayMinimumProtectionCoordinator(gatewayData,
                         services.GetRequiredService<Microsoft.Extensions.Configuration.IConfiguration>(),
                         Microsoft.Extensions.Logging.Abstractions.NullLogger<GatewayMinimumProtectionCoordinator>.Instance);

        GatewayAppCallerRecord? caller = null;
        GatewayTenantGovernanceRecord? tenantGovernance = null;
        GatewayTemporaryQuotaReservation? temporaryQuota = null;
        try
        {
            tenantGovernance = await gatewayData.Database.GetCollection<GatewayTenantGovernanceRecord>("llmgw_tenants")
                .Find(x => x.Id == tenantId)
                .FirstOrDefaultAsync(ct);
            var callers = gatewayData.Database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers");
            var normalizedAppCallerCode = GatewayAppCallerIdentity.NormalizePart(appCallerCode);
            var normalizedRequestType = GatewayAppCallerIdentity.NormalizePart(requestType);
            caller = await callers.Find(Builders<GatewayAppCallerRecord>.Filter.And(
                    Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.TenantId, tenantId),
                    Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.AppCallerCode, normalizedAppCallerCode),
                    Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.RequestType, normalizedRequestType)),
                    new FindOptions { Collation = GatewayAppCallerIdentity.Collation })
                .FirstOrDefaultAsync(ct);
            if (!string.IsNullOrWhiteSpace(caller?.TeamId))
            {
                var teamIsActive = await gatewayData.Database.GetCollection<BsonDocument>("llmgw_teams")
                    .CountDocumentsAsync(Builders<BsonDocument>.Filter.And(
                        Builders<BsonDocument>.Filter.Eq("_id", caller.TeamId),
                        Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                        Builders<BsonDocument>.Filter.Eq("Status", "active")), cancellationToken: ct) == 1;
                if (!teamIsActive)
                {
                    var teamStatus = AppCallerStatusDecision.Reject(appCallerCode, requestType, "team-disabled");
                    return new AppCallerGovernanceDecision(
                        teamStatus,
                        TenantRateLimitDecision.Allow(tenantId),
                        AppCallerRateLimitDecision.Allow(appCallerCode, requestType),
                        AppCallerBudgetDecision.Allow(appCallerCode, requestType, 0, 0, hasCostEvidence: false));
                }
            }
            var status = CheckAppCallerStatus(appCallerCode, requestType, caller?.Status);
            if (status.Rejected)
                return new AppCallerGovernanceDecision(
                    status,
                    TenantRateLimitDecision.Allow(tenantId),
                    AppCallerRateLimitDecision.Allow(appCallerCode, requestType),
                    AppCallerBudgetDecision.Allow(appCallerCode, requestType, 0, 0, hasCostEvidence: false));

            var minimum = await safety.CheckBeforeOtherGovernanceAsync(tenantId, appCallerCode, requestType, caller?.TeamId,
                requestId, identity, tenantGovernance?.RateLimitPerMinute, caller?.RateLimitPerMinute, ct);
            temporaryQuota = minimum.TemporaryQuota;
            if (minimum.Rejected)
                return new AppCallerGovernanceDecision(status, TenantRateLimitDecision.Allow(tenantId),
                    AppCallerRateLimitDecision.Allow(appCallerCode, requestType),
                    AppCallerBudgetDecision.Allow(appCallerCode, requestType, 0, 0, hasCostEvidence: false), minimum);

            var budget = await ReserveMonthlyBudgetsAsync(services, tenantId, caller, appCallerCode, requestType, requestId, ct);
            if (budget.Rejected)
                return new AppCallerGovernanceDecision(
                    status,
                    TenantRateLimitDecision.Allow(tenantId),
                    AppCallerRateLimitDecision.Allow(appCallerCode, requestType),
                    budget);

            var tenantRateLimit = await CheckTenantRateLimitAsync(gatewayData, tenantId, tenantGovernance?.RateLimitPerMinute ?? 0);
            if (tenantRateLimit.Rejected && await safety.HasRateReliefAsync(tenantId, "tenant", normalizedAppCallerCode, ct))
                tenantRateLimit = tenantRateLimit with { Rejected = false };
            else
                await safety.ObserveAsync(tenantId, "$tenant", "$aggregate", null, requestId, identity.SourceDeployment,
                    "tenant", "general", 60, tenantRateLimit.WindowStart, tenantRateLimit.Count, tenantRateLimit.LimitPerMinute, ct);
            if (tenantRateLimit.Rejected)
                return new AppCallerGovernanceDecision(
                    status,
                    tenantRateLimit,
                    AppCallerRateLimitDecision.Allow(appCallerCode, requestType, caller?.RateLimitPerMinute ?? 0),
                    budget);

            async Task<AppCallerGovernanceDecision> CompleteAdmissionAsync(AppCallerRateLimitDecision rateLimit)
            {
                if (rateLimit.Rejected)
                    return new(status, tenantRateLimit, rateLimit, budget);

                temporaryQuota = null; // CompleteTemporaryQuotaAsync 接手占用并负责释放。
                var quotaRejection = await safety.CompleteTemporaryQuotaAsync(
                    minimum, tenantId, appCallerCode, requestType, caller?.TeamId, requestId, identity, ct);
                return new(status, tenantRateLimit, rateLimit, budget, quotaRejection);
            }

            var limit = caller?.RateLimitPerMinute ?? 0;
            if (limit <= 0)
                return await CompleteAdmissionAsync(AppCallerRateLimitDecision.Allow(appCallerCode, requestType));

            var now = DateTime.UtcNow;
            var windowStart = new DateTime(now.Year, now.Month, now.Day, now.Hour, now.Minute, 0, DateTimeKind.Utc);
            var windows = gatewayData.Database.GetCollection<BsonDocument>("llmgw_app_caller_rate_windows");
            var windowId = "appcaller-rate:" + Sha256Hex(JsonSerializer.SerializeToUtf8Bytes(new
            {
                tenantId,
                appCallerCode = normalizedAppCallerCode,
                requestType = normalizedRequestType,
                windowStart = windowStart.Ticks,
            }));
            var windowFilter = Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("AppCallerCode", normalizedAppCallerCode),
                Builders<BsonDocument>.Filter.Eq("RequestType", normalizedRequestType),
                Builders<BsonDocument>.Filter.Eq("WindowStart", windowStart));
            var windowUpdate = Builders<BsonDocument>.Update
                    .SetOnInsert("_id", windowId)
                    .SetOnInsert("TenantId", tenantId)
                    .SetOnInsert("AppCallerCode", normalizedAppCallerCode)
                    .SetOnInsert("RequestType", normalizedRequestType)
                    .SetOnInsert("WindowStart", windowStart)
                    .Set("ExpiresAt", windowStart.AddMinutes(10))
                    .Inc("Count", 1);
            BsonDocument updated;
            try
            {
                updated = await windows.FindOneAndUpdateAsync(
                    windowFilter,
                    windowUpdate,
                    new FindOneAndUpdateOptions<BsonDocument>
                    {
                        IsUpsert = true,
                        ReturnDocument = ReturnDocument.After,
                    },
                    ct);
            }
            catch (MongoException ex) when (IsDuplicateKeyError(ex))
            {
                // 同一分钟第一批请求会同时看到“窗口不存在”。确定性 _id 只允许一条窗口，
                // 竞争者在插入冲突后改为非 upsert 原子递增，不能放大为多个独立限流窗口。
                updated = await windows.FindOneAndUpdateAsync(
                    windowFilter,
                    windowUpdate,
                    new FindOneAndUpdateOptions<BsonDocument>
                    {
                        IsUpsert = false,
                        ReturnDocument = ReturnDocument.After,
                    },
                    ct) ?? throw new InvalidOperationException("appCaller rate window disappeared after duplicate upsert");
            }
            var count = ReadBsonLong(updated, "Count") ?? 0;
            var rateLimit = count > limit
                ? AppCallerRateLimitDecision.Reject(appCallerCode, requestType, limit, count, windowStart)
                : AppCallerRateLimitDecision.Allow(appCallerCode, requestType, limit, count, windowStart);
            if (rateLimit.Rejected && await safety.HasRateReliefAsync(tenantId, "app-caller", normalizedAppCallerCode, ct))
                rateLimit = rateLimit with { Rejected = false };
            else
                await safety.ObserveAsync(tenantId, normalizedAppCallerCode, normalizedRequestType, caller?.TeamId,
                    requestId, identity.SourceDeployment, "app-caller", "general", 60, windowStart, count, limit, ct);
            return await CompleteAdmissionAsync(rateLimit);
        }
        catch
        {
            // 无法读取租户治理配置时不能判断是否存在硬限制，因此统一 fail-closed；
            // 否则数据库故障会把已配置的租户总预算或总速率变成无限窗口。
            return AppCallerGovernanceDecision.RejectTenantGovernanceUnavailable(tenantId, appCallerCode, requestType);
        }
        finally
        {
            if (temporaryQuota is not null)
                await safety.ReleaseTemporaryQuotaAsync(temporaryQuota);
        }
    }

    private static async Task<TenantRateLimitDecision> CheckTenantRateLimitAsync(
        LlmGatewayDataContext gatewayData,
        string tenantId,
        int limit)
    {
        if (limit <= 0) return TenantRateLimitDecision.Allow(tenantId);

        var now = DateTime.UtcNow;
        var windowStart = new DateTime(now.Year, now.Month, now.Day, now.Hour, now.Minute, 0, DateTimeKind.Utc);
        var windows = gatewayData.Database.GetCollection<GatewayTenantRateWindowRecord>("llmgw_tenant_rate_windows");
        var filter = Builders<GatewayTenantRateWindowRecord>.Filter.And(
            Builders<GatewayTenantRateWindowRecord>.Filter.Eq(x => x.TenantId, tenantId),
            Builders<GatewayTenantRateWindowRecord>.Filter.Eq(x => x.WindowStart, windowStart));
        var update = Builders<GatewayTenantRateWindowRecord>.Update
            .SetOnInsert(x => x.Id, $"tenant-rate:{tenantId}:{windowStart.Ticks}")
            .SetOnInsert(x => x.TenantId, tenantId)
            .SetOnInsert(x => x.WindowStart, windowStart)
            .Set(x => x.ExpiresAt, windowStart.AddMinutes(10))
            .Inc(x => x.Count, 1);
        GatewayTenantRateWindowRecord updated;
        try
        {
            updated = await windows.FindOneAndUpdateAsync(
                filter,
                update,
                new FindOneAndUpdateOptions<GatewayTenantRateWindowRecord>
                {
                    IsUpsert = true,
                    ReturnDocument = ReturnDocument.After,
                },
                CancellationToken.None);
        }
        catch (MongoException ex) when (IsDuplicateKeyError(ex))
        {
            updated = await windows.FindOneAndUpdateAsync(
                filter,
                update,
                new FindOneAndUpdateOptions<GatewayTenantRateWindowRecord>
                {
                    IsUpsert = false,
                    ReturnDocument = ReturnDocument.After,
                },
                CancellationToken.None) ?? throw new InvalidOperationException("tenant rate window disappeared after duplicate upsert");
        }

        return updated.Count > limit
            ? TenantRateLimitDecision.Reject(tenantId, limit, updated.Count, windowStart)
            : TenantRateLimitDecision.Allow(tenantId, limit, updated.Count, windowStart);
    }

    private static AppCallerStatusDecision CheckAppCallerStatus(string appCallerCode, string requestType, string? status)
    {
        var normalized = GatewayAppCallerPolicy.NormalizeStatus(status);
        return GatewayAppCallerPolicy.AllowsTraffic(normalized)
            ? AppCallerStatusDecision.Allow(appCallerCode, requestType, normalized)
            : AppCallerStatusDecision.Reject(appCallerCode, requestType, normalized);
    }

    private static async Task<AppCallerBudgetDecision> ReserveMonthlyBudgetsAsync(
        IServiceProvider services,
        string tenantId,
        GatewayAppCallerRecord? caller,
        string appCallerCode,
        string requestType,
        string requestId,
        CancellationToken ct)
    {
        var coordinator = services.GetService<GatewayBudgetCoordinator>();
        if (coordinator == null)
            return caller?.MonthlyBudgetUsd is > 0
                ? AppCallerBudgetDecision.Reject(appCallerCode, requestType, caller.MonthlyBudgetUsd.Value, 0, DateTime.UtcNow, "APP_CALLER_BUDGET_GOVERNANCE_UNAVAILABLE")
                : AppCallerBudgetDecision.Allow(appCallerCode, requestType, 0, 0, hasCostEvidence: false);

        var admission = await coordinator.ReserveAsync(tenantId, caller, requestId, ct);
        if (!admission.Allowed)
            return AppCallerBudgetDecision.Reject(appCallerCode, requestType, admission.BudgetUsd, admission.ReservedAndSpentUsd, DateTime.UtcNow, admission.ErrorCode, admission.Scope);
        if (admission.Lease is not null
            && services.GetService<Microsoft.AspNetCore.Http.IHttpContextAccessor>()?.HttpContext is { } http)
        {
            http.Items[GatewayBudgetCoordinator.HttpContextLeaseKey] = admission.Lease;
        }
        return AppCallerBudgetDecision.Allow(appCallerCode, requestType, admission.BudgetUsd, admission.ReservedAndSpentUsd, hasCostEvidence: admission.Lease is not null, scope: admission.Scope);
    }

    private static long? ReadBsonLong(BsonDocument? doc, string field)
    {
        if (doc == null || !doc.TryGetValue(field, out var value) || value.IsBsonNull) return null;
        return value.BsonType switch
        {
            BsonType.Int32 => value.AsInt32,
            BsonType.Int64 => value.AsInt64,
            BsonType.Double => (long)value.AsDouble,
            BsonType.Decimal128 => (long)(decimal)value.AsDecimal128,
            BsonType.String when long.TryParse(value.AsString, out var parsed) => parsed,
            _ => null,
        };
    }

    private static async Task WriteRateLimitErrorAsync(HttpContext http, AppCallerRateLimitDecision decision)
    {
        ApplyRateLimitHeaders(http, decision);
        await WriteCompatErrorAsync(
            http,
            $"appCaller {decision.AppCallerCode} 超过每分钟限流 {decision.LimitPerMinute}",
            "rate_limit_error",
            "APP_CALLER_RATE_LIMITED",
            StatusCodes.Status429TooManyRequests);
    }

    private static async Task WriteTenantRateLimitErrorAsync(HttpContext http, TenantRateLimitDecision decision)
    {
        await WriteCompatErrorAsync(
            http,
            $"租户总请求数超过每分钟限流 {decision.LimitPerMinute}",
            "rate_limit_error",
            "TENANT_RATE_LIMITED",
            StatusCodes.Status429TooManyRequests);
    }

    private static async Task WriteStatusErrorAsync(HttpContext http, AppCallerStatusDecision decision)
    {
        await WriteCompatErrorAsync(
            http,
            $"appCaller {decision.AppCallerCode} 当前状态为 {decision.Status}，已禁止调用",
            "permission_error",
            "APP_CALLER_DISABLED",
            StatusCodes.Status403Forbidden);
    }

    private static async Task<bool> TryWriteGovernanceErrorAsync(HttpContext http, AppCallerGovernanceDecision decision)
    {
        if (decision.Status.Rejected)
        {
            await WriteStatusErrorAsync(http, decision.Status);
            return true;
        }
        if (decision.MinimumProtection is { Rejected: true } minimum)
        {
            GatewayMinimumProtectionCoordinator.ApplyHeaders(http, minimum);
            await WriteCompatErrorAsync(http, minimum.Message, "rate_limit_error", minimum.ErrorCode, StatusCodes.Status429TooManyRequests);
            return true;
        }
        if (decision.Budget.Rejected)
        {
            await WriteBudgetErrorAsync(http, decision.Budget);
            return true;
        }
        if (decision.TenantRateLimit.Rejected)
        {
            await WriteTenantRateLimitErrorAsync(http, decision.TenantRateLimit);
            return true;
        }
        if (decision.RateLimit.Rejected)
        {
            await WriteRateLimitErrorAsync(http, decision.RateLimit);
            return true;
        }
        return false;
    }

    private static IResult? GovernanceResult(
        HttpContext http,
        AppCallerGovernanceDecision decision,
        JsonSerializerOptions jsonOpts)
    {
        if (decision.Status.Rejected) return StatusResult(decision.Status, jsonOpts);
        if (decision.MinimumProtection is { Rejected: true } minimum)
        {
            GatewayMinimumProtectionCoordinator.ApplyHeaders(http, minimum);
            return Results.Json(new
            {
                error = new { code = minimum.ErrorCode, message = minimum.Message, minimum.Scope, minimum.Origin,
                    minimum.WindowSeconds, minimum.WindowStart, minimum.Count, minimum.Limit },
            }, jsonOpts, statusCode: StatusCodes.Status429TooManyRequests);
        }
        if (decision.Budget.Rejected) return BudgetResult(decision.Budget, jsonOpts);
        if (decision.TenantRateLimit.Rejected) return TenantRateLimitResult(http, decision.TenantRateLimit, jsonOpts);
        if (decision.RateLimit.Rejected) return RateLimitResult(http, decision.RateLimit, jsonOpts);
        return null;
    }

    private static string GovernanceErrorCode(AppCallerGovernanceDecision decision)
    {
        if (decision.Status.Rejected) return "APP_CALLER_DISABLED";
        if (decision.MinimumProtection is { Rejected: true } minimum) return minimum.ErrorCode;
        if (decision.Budget.Rejected) return decision.Budget.ErrorCode;
        if (decision.TenantRateLimit.Rejected) return "TENANT_RATE_LIMITED";
        if (decision.RateLimit.Rejected) return "APP_CALLER_RATE_LIMITED";
        return "APP_CALLER_GOVERNANCE_REJECTED";
    }

    private static IResult StatusResult(AppCallerStatusDecision decision, JsonSerializerOptions jsonOpts)
        => Results.Json(new
        {
            error = new
            {
                code = "APP_CALLER_DISABLED",
                message = $"appCaller {decision.AppCallerCode} 当前状态为 {decision.Status}，已禁止调用",
                appCallerCode = decision.AppCallerCode,
                requestType = decision.RequestType,
                status = decision.Status,
            },
        }, jsonOpts, statusCode: StatusCodes.Status403Forbidden);

    private static IResult RateLimitResult(
        HttpContext http,
        AppCallerRateLimitDecision decision,
        JsonSerializerOptions jsonOpts)
    {
        ApplyRateLimitHeaders(http, decision);
        return Results.Json(new
        {
            error = new
            {
                code = "APP_CALLER_RATE_LIMITED",
                message = $"appCaller {decision.AppCallerCode} 超过每分钟限流 {decision.LimitPerMinute}",
                appCallerCode = decision.AppCallerCode,
                requestType = decision.RequestType,
                limitPerMinute = decision.LimitPerMinute,
                count = decision.Count,
                windowStart = decision.WindowStart,
            },
        }, jsonOpts, statusCode: StatusCodes.Status429TooManyRequests);
    }

    private static IResult TenantRateLimitResult(
        HttpContext http,
        TenantRateLimitDecision decision,
        JsonSerializerOptions jsonOpts)
    {
        ApplyRetryAfterHeader(http, decision.WindowStart);
        return Results.Json(new
        {
            error = new
            {
                code = "TENANT_RATE_LIMITED",
                message = $"租户总请求数超过每分钟限流 {decision.LimitPerMinute}",
                tenantId = decision.TenantId,
                limitPerMinute = decision.LimitPerMinute,
                count = decision.Count,
                windowStart = decision.WindowStart,
            },
        }, jsonOpts, statusCode: StatusCodes.Status429TooManyRequests);
    }

    private static async Task WriteBudgetErrorAsync(HttpContext http, AppCallerBudgetDecision decision)
    {
        var statusCode = BudgetErrorStatusCode(decision);
        await WriteCompatErrorAsync(
            http,
            BudgetErrorMessage(decision),
            "rate_limit_error",
            decision.ErrorCode,
            statusCode);
    }

    private static IResult BudgetResult(AppCallerBudgetDecision decision, JsonSerializerOptions jsonOpts)
        => Results.Json(new
        {
            error = new
            {
                code = decision.ErrorCode,
                message = BudgetErrorMessage(decision),
                scope = decision.Scope,
                appCallerCode = decision.AppCallerCode,
                requestType = decision.RequestType,
                monthlyBudgetUsd = decision.MonthlyBudgetUsd,
                monthSpendUsd = decision.MonthSpendUsd,
                monthStart = decision.MonthStart,
                hasCostEvidence = decision.HasCostEvidence,
            },
        }, jsonOpts, statusCode: BudgetErrorStatusCode(decision));

    private static int BudgetErrorStatusCode(AppCallerBudgetDecision decision)
        => decision.ErrorCode.EndsWith("_UNAVAILABLE", StringComparison.Ordinal)
            ? StatusCodes.Status503ServiceUnavailable
            : StatusCodes.Status429TooManyRequests;

    private static string BudgetErrorMessage(AppCallerBudgetDecision decision)
        => decision.ErrorCode switch
        {
            "APP_CALLER_BUDGET_RESERVATION_UNCONFIGURED" => $"appCaller {decision.AppCallerCode} 已配置月预算但未配置单次原子预占额",
            "APP_CALLER_BUDGET_GOVERNANCE_UNAVAILABLE" => $"appCaller {decision.AppCallerCode} 的预算治理存储不可用，已 fail-closed",
            "TENANT_BUDGET_RESERVATION_UNCONFIGURED" => "租户已配置总月预算但未配置单次原子预占额",
            "TENANT_BUDGET_RESERVATION_EXCEEDS_MONTHLY" => "租户单次预算预占不能超过总月预算",
            "TENANT_BUDGET_GOVERNANCE_UNAVAILABLE" => "租户总预算治理存储不可用，已 fail-closed",
            "TENANT_GOVERNANCE_UNAVAILABLE" => "租户总预算或总速率治理存储不可用，已 fail-closed",
            "TENANT_MONTHLY_BUDGET_EXCEEDED" => $"租户已达到总月预算 ${decision.MonthlyBudgetUsd:F2}",
            "GATEWAY_REQUEST_IN_PROGRESS" => $"requestId 对应请求正在执行，禁止重复扣费",
            "GATEWAY_REQUEST_ALREADY_SETTLED" => $"requestId 对应请求已经结算，禁止重复扣费",
            _ => $"appCaller {decision.AppCallerCode} 已达到月预算 ${decision.MonthlyBudgetUsd:F2}",
        };

    private static void ApplyRateLimitHeaders(HttpContext http, AppCallerRateLimitDecision decision)
    {
        ApplyRetryAfterHeader(http, decision.WindowStart);
    }

    private static void ApplyGovernanceResponseMetadata(HttpContext http, AppCallerGovernanceDecision decision)
    {
        // Both compatible and native endpoints reach the rejected-request audit
        // middleware before a provider lifecycle exists. Keep the original cause.
        if (decision.Status.Rejected || decision.MinimumProtection is { Rejected: true }
            || decision.Budget.Rejected || decision.TenantRateLimit.Rejected || decision.RateLimit.Rejected)
            http.Items["llmgw.route.failure-code"] = GovernanceErrorCode(decision);
        if (decision.MinimumProtection is { Rejected: true } minimum)
            GatewayMinimumProtectionCoordinator.ApplyHeaders(http, minimum);
        ApplyScopedRateLimitHeaders(
            http,
            "Tenant",
            decision.TenantRateLimit.LimitPerMinute,
            decision.TenantRateLimit.Count,
            decision.TenantRateLimit.WindowStart);
        ApplyScopedRateLimitHeaders(
            http,
            "AppCaller",
            decision.RateLimit.LimitPerMinute,
            decision.RateLimit.Count,
            decision.RateLimit.WindowStart);
        if (decision.TenantRateLimit.Rejected)
        {
            ApplyStandardRateLimitHeaders(http, decision.TenantRateLimit.LimitPerMinute, decision.TenantRateLimit.Count, decision.TenantRateLimit.WindowStart);
            ApplyRetryAfterHeader(http, decision.TenantRateLimit.WindowStart);
        }
        else if (decision.RateLimit.Rejected)
        {
            ApplyStandardRateLimitHeaders(http, decision.RateLimit.LimitPerMinute, decision.RateLimit.Count, decision.RateLimit.WindowStart);
            ApplyRetryAfterHeader(http, decision.RateLimit.WindowStart);
        }
    }

    private static void ApplyScopedRateLimitHeaders(HttpContext http, string scope, int limit, long count, DateTime windowStart)
    {
        if (limit <= 0) return;
        var reset = new DateTimeOffset(windowStart.AddMinutes(1)).ToUnixTimeSeconds().ToString(System.Globalization.CultureInfo.InvariantCulture);
        http.Response.Headers[$"X-LLMGW-{scope}-RateLimit-Limit"] = limit.ToString(System.Globalization.CultureInfo.InvariantCulture);
        http.Response.Headers[$"X-LLMGW-{scope}-RateLimit-Remaining"] = Math.Max(0, limit - count).ToString(System.Globalization.CultureInfo.InvariantCulture);
        http.Response.Headers[$"X-LLMGW-{scope}-RateLimit-Reset"] = reset;
    }

    private static void ApplyStandardRateLimitHeaders(HttpContext http, int limit, long count, DateTime windowStart)
    {
        var reset = new DateTimeOffset(windowStart.AddMinutes(1)).ToUnixTimeSeconds().ToString(System.Globalization.CultureInfo.InvariantCulture);
        http.Response.Headers["X-RateLimit-Limit"] = limit.ToString(System.Globalization.CultureInfo.InvariantCulture);
        http.Response.Headers["X-RateLimit-Remaining"] = Math.Max(0, limit - count).ToString(System.Globalization.CultureInfo.InvariantCulture);
        http.Response.Headers["X-RateLimit-Reset"] = reset;
    }

    private static void ApplyRetryAfterHeader(HttpContext http, DateTime windowStart)
    {
        var retryAfter = Math.Max(1, (int)Math.Ceiling((windowStart.AddMinutes(1) - DateTime.UtcNow).TotalSeconds));
        http.Response.Headers.RetryAfter = retryAfter.ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    private static JsonObject ConvertClaudeMessagesToOpenAiBody(JsonObject claudeBody)
    {
        var result = new JsonObject();
        var messages = new JsonArray();

        if (claudeBody.TryGetPropertyValue("system", out var systemNode) && systemNode is not null)
        {
            messages.Add(new JsonObject
            {
                ["role"] = "system",
                ["content"] = systemNode.DeepClone(),
            });
        }

        if (claudeBody.TryGetPropertyValue("messages", out var messagesNode) && messagesNode is JsonArray claudeMessages)
        {
            foreach (var message in claudeMessages)
            {
                if (message is not JsonObject obj) continue;
                var converted = new JsonObject
                {
                    ["role"] = (obj["role"] ?? "user").DeepClone(),
                };
                if (obj.TryGetPropertyValue("content", out var contentNode) && contentNode is JsonArray blocks)
                {
                    var ordinary = new JsonArray();
                    var calls = new JsonArray();
                    var hasResults = false;
                    foreach (var block in blocks)
                    {
                        if (block is JsonObject native && ReadString(native, "type") == "tool_use")
                        {
                            calls.Add(new JsonObject
                            {
                                ["id"] = native["id"]?.DeepClone(),
                                ["type"] = "function",
                                ["function"] = new JsonObject
                                {
                                    ["name"] = native["name"]?.DeepClone(),
                                    ["arguments"] = native["input"]?.ToJsonString() ?? "{}",
                                },
                            });
                        }
                        else if (block is JsonObject resultBlock && ReadString(resultBlock, "type") == "tool_result")
                        {
                            hasResults = true;
                            messages.Add(new JsonObject
                            {
                                ["role"] = "tool",
                                ["tool_call_id"] = resultBlock["tool_use_id"]?.DeepClone(),
                                ["content"] = resultBlock["content"] is { } resultContent
                                    ? ConvertClaudeContentToOpenAiContent(resultContent) : JsonValue.Create(string.Empty),
                            });
                        }
                        else ordinary.Add(block?.DeepClone());
                    }
                    if (hasResults && ordinary.Count == 0 && calls.Count == 0) continue;
                    converted["content"] = ordinary.Count == 0 && calls.Count > 0
                        ? null : ConvertClaudeContentToOpenAiContent(ordinary);
                    if (calls.Count > 0) converted["tool_calls"] = calls;
                }
                else if (contentNode is not null)
                    converted["content"] = ConvertClaudeContentToOpenAiContent(contentNode);
                foreach (var (key, value) in obj)
                {
                    if (string.Equals(key, "role", StringComparison.Ordinal)
                        || string.Equals(key, "content", StringComparison.Ordinal))
                    {
                        continue;
                    }
                    converted[key] = value?.DeepClone();
                }
                messages.Add(converted);
            }
        }

        result["messages"] = messages;
        CopyJsonField(claudeBody, result, "max_tokens");
        CopyJsonField(claudeBody, result, "temperature");
        CopyJsonField(claudeBody, result, "top_p");
        CopyJsonField(claudeBody, result, "top_k");
        CopyJsonField(claudeBody, result, "stream");
        if (claudeBody["tools"] is JsonArray tools)
        {
            // 入站先转成网关既有的 OpenAI 规范，最终供应商协议仍由模型 Adapter 处理。
            var declarations = new JsonArray();
            foreach (var tool in tools)
            {
                if (tool is JsonObject nativeTool && nativeTool["input_schema"] is JsonObject schema
                    && ReadString(nativeTool, "name") is { Length: > 0 } name)
                {
                    var function = new JsonObject { ["name"] = name, ["parameters"] = schema.DeepClone() };
                    CopyJsonField(nativeTool, function, "description");
                    declarations.Add(new JsonObject { ["type"] = "function", ["function"] = function });
                }
                else declarations.Add(tool?.DeepClone());
            }
            result["tools"] = declarations;
        }
        if (claudeBody["tool_choice"] is JsonObject nativeChoice)
        {
            result["tool_choice"] = ReadString(nativeChoice, "type") switch
            {
                "tool" when ReadString(nativeChoice, "name") is { Length: > 0 } toolName
                    => new JsonObject { ["type"] = "function", ["function"] = new JsonObject { ["name"] = toolName } },
                "any" => JsonValue.Create("required"),
                "auto" => JsonValue.Create("auto"),
                "none" => JsonValue.Create("none"),
                _ => nativeChoice.DeepClone(),
            };
        }
        else CopyJsonField(claudeBody, result, "tool_choice");
        if (claudeBody.TryGetPropertyValue("stop_sequences", out var stop) && stop is not null)
            result["stop"] = stop.DeepClone();

        return result;
    }

    private static JsonNode ConvertClaudeContentToOpenAiContent(JsonNode content)
    {
        if (content is not JsonArray parts)
            return content.DeepClone();

        var openAiParts = new JsonArray();
        foreach (var part in parts)
        {
            if (part is not JsonObject partObj)
            {
                openAiParts.Add(part?.DeepClone());
                continue;
            }
            openAiParts.Add(ConvertClaudeContentPart(partObj));
        }

        return openAiParts;
    }

    private static JsonNode ConvertClaudeContentPart(JsonObject part)
    {
        var type = ReadString(part, "type");
        if (string.Equals(type, "text", StringComparison.OrdinalIgnoreCase))
        {
            return new JsonObject
            {
                ["type"] = "text",
                ["text"] = part.TryGetPropertyValue("text", out var text) && text is not null
                    ? text.DeepClone()
                    : string.Empty,
            };
        }

        if (string.Equals(type, "image", StringComparison.OrdinalIgnoreCase)
            && part.TryGetPropertyValue("source", out var sourceNode)
            && sourceNode is JsonObject source)
        {
            var sourceType = ReadString(source, "type");
            var mediaType = ReadString(source, "media_type") ?? ReadString(source, "mediaType") ?? "application/octet-stream";
            var data = ReadString(source, "data");
            var url = ReadString(source, "url");
            var imageUrl = string.Equals(sourceType, "base64", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrWhiteSpace(data)
                ? $"data:{mediaType};base64,{data}"
                : url;
            if (!string.IsNullOrWhiteSpace(imageUrl))
            {
                return new JsonObject
                {
                    ["type"] = "image_url",
                    ["image_url"] = new JsonObject
                    {
                        ["url"] = imageUrl,
                    },
                };
            }
        }

        return part.DeepClone();
    }

    private static JsonObject ConvertGeminiGenerateContentToOpenAiBody(JsonObject geminiBody)
    {
        var result = new JsonObject();
        var messages = new JsonArray();

        if (geminiBody.TryGetPropertyValue("systemInstruction", out var systemNode) && systemNode is JsonObject systemObj)
        {
            messages.Add(new JsonObject
            {
                ["role"] = "system",
                ["content"] = ExtractGeminiPartsContent(systemObj),
            });
        }

        if (geminiBody.TryGetPropertyValue("contents", out var contentsNode) && contentsNode is JsonArray contents)
        {
            foreach (var item in contents)
            {
                if (item is not JsonObject content) continue;
                var role = string.Equals(ReadString(content, "role"), "model", StringComparison.OrdinalIgnoreCase)
                    ? "assistant"
                    : "user";
                if (HasGeminiRegularParts(content))
                {
                    messages.Add(new JsonObject
                    {
                        ["role"] = role,
                        ["content"] = ExtractGeminiPartsContent(content),
                    });
                }

                var toolCalls = ExtractGeminiFunctionCalls(content);
                if (toolCalls.Count > 0)
                {
                    messages.Add(new JsonObject
                    {
                        ["role"] = "assistant",
                        ["content"] = null,
                        ["tool_calls"] = toolCalls,
                    });
                }

                foreach (var toolResult in ExtractGeminiFunctionResponseMessages(content))
                    messages.Add(toolResult);
            }
        }

        result["messages"] = messages;
        if (geminiBody.TryGetPropertyValue("generationConfig", out var configNode) && configNode is JsonObject config)
        {
            CopyJsonField(config, result, "temperature");
            if (config.TryGetPropertyValue("topP", out var topP) && topP is not null)
                result["top_p"] = topP.DeepClone();
            if (config.TryGetPropertyValue("topK", out var topK) && topK is not null)
                result["top_k"] = topK.DeepClone();
            if (config.TryGetPropertyValue("maxOutputTokens", out var maxTokens) && maxTokens is not null)
                result["max_tokens"] = maxTokens.DeepClone();
            if (config.TryGetPropertyValue("stopSequences", out var stop) && stop is not null)
                result["stop"] = stop.DeepClone();
        }

        if (geminiBody.TryGetPropertyValue("tools", out var toolsNode) && toolsNode is JsonArray geminiTools)
        {
            var openAiTools = ConvertGeminiToolsToOpenAiTools(geminiTools);
            if (openAiTools.Count > 0)
                result["tools"] = openAiTools;
        }

        if (geminiBody.TryGetPropertyValue("toolConfig", out var toolConfigNode) && toolConfigNode is JsonObject toolConfig)
        {
            var toolChoice = ConvertGeminiToolConfigToOpenAiToolChoice(toolConfig);
            if (toolChoice is not null)
                result["tool_choice"] = toolChoice;
        }

        return result;
    }

    private static JsonArray ConvertGeminiToolsToOpenAiTools(JsonArray geminiTools)
    {
        var result = new JsonArray();
        foreach (var toolNode in geminiTools)
        {
            if (toolNode is not JsonObject tool) continue;
            var declarations = tool["functionDeclarations"] as JsonArray
                               ?? tool["function_declarations"] as JsonArray;
            if (declarations is null) continue;

            foreach (var declarationNode in declarations)
            {
                if (declarationNode is not JsonObject declaration) continue;
                var name = ReadString(declaration, "name");
                if (string.IsNullOrWhiteSpace(name)) continue;

                var function = new JsonObject
                {
                    ["name"] = name,
                };
                if (declaration.TryGetPropertyValue("description", out var description) && description is not null)
                    function["description"] = description.DeepClone();
                if (declaration.TryGetPropertyValue("parameters", out var parameters) && parameters is not null)
                    function["parameters"] = parameters.DeepClone();

                result.Add(new JsonObject
                {
                    ["type"] = "function",
                    ["function"] = function,
                });
            }
        }

        return result;
    }

    private static JsonNode? ConvertGeminiToolConfigToOpenAiToolChoice(JsonObject toolConfig)
    {
        var functionCallingConfig = toolConfig["functionCallingConfig"] as JsonObject
                                    ?? toolConfig["function_calling_config"] as JsonObject;
        if (functionCallingConfig is null) return null;

        var mode = ReadString(functionCallingConfig, "mode");
        if (string.Equals(mode, "NONE", StringComparison.OrdinalIgnoreCase))
            return "none";
        if (string.Equals(mode, "AUTO", StringComparison.OrdinalIgnoreCase))
            return "auto";

        if (string.Equals(mode, "ANY", StringComparison.OrdinalIgnoreCase)
            && functionCallingConfig.TryGetPropertyValue("allowedFunctionNames", out var allowed)
            && allowed is JsonArray { Count: > 0 } names
            && names[0] is JsonValue firstName
            && firstName.TryGetValue<string>(out var name)
            && !string.IsNullOrWhiteSpace(name))
        {
            return new JsonObject
            {
                ["type"] = "function",
                ["function"] = new JsonObject
                {
                    ["name"] = name,
                },
            };
        }

        return null;
    }

    private static JsonObject ConvertOpenAiResponsesToChatBody(JsonObject responsesBody)
    {
        var result = new JsonObject();
        var messages = new JsonArray();

        if (responsesBody.TryGetPropertyValue("instructions", out var instructions) && instructions is not null)
        {
            messages.Add(new JsonObject
            {
                ["role"] = "system",
                ["content"] = NormalizeResponsesInputContent(instructions),
            });
        }

        if (responsesBody.TryGetPropertyValue("input", out var input) && input is not null)
        {
            if (input is JsonValue)
            {
                messages.Add(new JsonObject
                {
                    ["role"] = "user",
                    ["content"] = NormalizeResponsesInputContent(input),
                });
            }
            else if (input is JsonArray items)
            {
                foreach (var item in items)
                {
                    if (item is JsonObject obj && obj.TryGetPropertyValue("role", out var roleNode) && roleNode is not null)
                    {
                        var content = obj.TryGetPropertyValue("content", out var contentNode) && contentNode is not null
                            ? NormalizeResponsesInputContent(contentNode)
                            : obj.DeepClone();
                        messages.Add(new JsonObject
                        {
                            ["role"] = roleNode.DeepClone(),
                            ["content"] = content,
                        });
                    }
                    else if (item is not null)
                    {
                        messages.Add(new JsonObject
                        {
                            ["role"] = "user",
                            ["content"] = NormalizeResponsesInputContent(item),
                        });
                    }
                }
            }
            else
            {
                messages.Add(new JsonObject
                {
                    ["role"] = "user",
                    ["content"] = NormalizeResponsesInputContent(input),
                });
            }
        }

        if (messages.Count == 0)
        {
            messages.Add(new JsonObject
            {
                ["role"] = "user",
                ["content"] = string.Empty,
            });
        }

        result["messages"] = messages;
        CopyJsonField(responsesBody, result, "temperature");
        CopyJsonField(responsesBody, result, "top_p");
        CopyJsonField(responsesBody, result, "stream");
        CopyJsonField(responsesBody, result, "tools");
        CopyJsonField(responsesBody, result, "tool_choice");
        CopyJsonField(responsesBody, result, "logprobs");
        CopyJsonField(responsesBody, result, "top_logprobs");
        CopyJsonField(responsesBody, result, "parallel_tool_calls");
        if (responsesBody.TryGetPropertyValue("max_output_tokens", out var maxOutputTokens) && maxOutputTokens is not null)
            result["max_tokens"] = maxOutputTokens.DeepClone();
        if (responsesBody.TryGetPropertyValue("reasoning", out var reasoning) && reasoning is not null)
            result["reasoning"] = reasoning.DeepClone();

        return result;
    }

    private static JsonNode NormalizeResponsesInputContent(JsonNode node)
    {
        if (node is JsonValue value && value.TryGetValue<string>(out var s))
            return s;

        if (node is JsonArray array)
        {
            var content = new JsonArray();
            foreach (var item in array)
            {
                if (item is JsonObject partObj)
                    content.Add(ConvertResponsesContentPart(partObj));
                else if (item is not null)
                    content.Add(item.DeepClone());
            }
            return content;
        }

        if (node is JsonObject contentObj)
            return ConvertResponsesContentPart(contentObj);

        return node.DeepClone();
    }

    private static JsonNode ConvertResponsesContentPart(JsonObject part)
    {
        var type = ReadString(part, "type");
        if (string.Equals(type, "input_text", StringComparison.OrdinalIgnoreCase))
        {
            return new JsonObject
            {
                ["type"] = "text",
                ["text"] = part.TryGetPropertyValue("text", out var text) && text is not null
                    ? text.DeepClone()
                    : string.Empty,
            };
        }

        if (string.Equals(type, "input_image", StringComparison.OrdinalIgnoreCase))
        {
            var imageUrl = part.TryGetPropertyValue("image_url", out var url) && url is not null
                ? url.DeepClone()
                : part.TryGetPropertyValue("file_id", out var fileId) && fileId is not null
                    ? fileId.DeepClone()
                    : string.Empty;
            var imageUrlObject = new JsonObject
            {
                ["url"] = imageUrl,
            };
            if (part.TryGetPropertyValue("detail", out var detail) && detail is not null)
                imageUrlObject["detail"] = detail.DeepClone();
            return new JsonObject
            {
                ["type"] = "image_url",
                ["image_url"] = imageUrlObject,
            };
        }

        return part.DeepClone();
    }

    private static bool ContainsOpenAiImageInput(JsonNode? node)
    {
        if (node is null) return false;
        if (node is JsonObject obj)
        {
            if (string.Equals(ReadString(obj, "type"), "image_url", StringComparison.OrdinalIgnoreCase))
                return true;
            foreach (var (_, value) in obj)
            {
                if (ContainsOpenAiImageInput(value)) return true;
            }
            return false;
        }

        if (node is JsonArray array)
        {
            foreach (var item in array)
            {
                if (ContainsOpenAiImageInput(item)) return true;
            }
        }

        return false;
    }

    private static bool HasGeminiRegularParts(JsonObject content)
    {
        if (!content.TryGetPropertyValue("parts", out var partsNode) || partsNode is not JsonArray parts)
            return false;

        foreach (var part in parts)
        {
            if (part is not JsonObject obj) continue;
            if (obj.TryGetPropertyValue("text", out var text) && text is not null) return true;
            if (obj["inlineData"] is JsonObject || obj["inline_data"] is JsonObject) return true;
            if (IsGeminiImageFileData(obj)) return true;
        }

        return false;
    }

    private static JsonNode ExtractGeminiPartsContent(JsonObject content)
    {
        if (!content.TryGetPropertyValue("parts", out var partsNode) || partsNode is not JsonArray parts)
            return string.Empty;

        var openAiParts = new JsonArray();
        foreach (var part in parts)
        {
            if (part is not JsonObject obj) continue;
            if (obj.TryGetPropertyValue("text", out var text) && text is not null)
            {
                openAiParts.Add(new JsonObject
                {
                    ["type"] = "text",
                    ["text"] = text.DeepClone(),
                });
                continue;
            }

            var inline = obj["inlineData"] as JsonObject ?? obj["inline_data"] as JsonObject;
            if (inline != null)
            {
                var mimeType = ReadString(inline, "mimeType") ?? ReadString(inline, "mime_type") ?? "application/octet-stream";
                var data = ReadString(inline, "data") ?? string.Empty;
                openAiParts.Add(new JsonObject
                {
                    ["type"] = "image_url",
                    ["image_url"] = new JsonObject
                    {
                        ["url"] = $"data:{mimeType};base64,{data}",
                    },
                });
                continue;
            }

            var fileData = obj["fileData"] as JsonObject ?? obj["file_data"] as JsonObject;
            if (fileData != null)
            {
                var mimeType = ReadString(fileData, "mimeType") ?? ReadString(fileData, "mime_type") ?? "application/octet-stream";
                var fileUri = ReadString(fileData, "fileUri") ?? ReadString(fileData, "file_uri");
                if (mimeType.StartsWith("image/", StringComparison.OrdinalIgnoreCase)
                    && !string.IsNullOrWhiteSpace(fileUri))
                {
                    openAiParts.Add(new JsonObject
                    {
                        ["type"] = "image_url",
                        ["image_url"] = new JsonObject
                        {
                            ["url"] = fileUri,
                        },
                    });
                }
            }
        }

        if (openAiParts.Count == 1
            && openAiParts[0] is JsonObject only
            && string.Equals(ReadString(only, "type"), "text", StringComparison.OrdinalIgnoreCase)
            && only.TryGetPropertyValue("text", out var singleText)
            && singleText is not null)
        {
            return singleText.DeepClone();
        }

        return openAiParts;
    }

    private static bool IsGeminiImageFileData(JsonObject part)
    {
        var fileData = part["fileData"] as JsonObject ?? part["file_data"] as JsonObject;
        if (fileData == null)
            return false;
        var mimeType = ReadString(fileData, "mimeType") ?? ReadString(fileData, "mime_type");
        var fileUri = ReadString(fileData, "fileUri") ?? ReadString(fileData, "file_uri");
        return !string.IsNullOrWhiteSpace(fileUri)
               && !string.IsNullOrWhiteSpace(mimeType)
               && mimeType.StartsWith("image/", StringComparison.OrdinalIgnoreCase);
    }

    private static JsonArray ExtractGeminiFunctionCalls(JsonObject content)
    {
        var result = new JsonArray();
        if (!content.TryGetPropertyValue("parts", out var partsNode) || partsNode is not JsonArray parts)
            return result;

        foreach (var part in parts)
        {
            if (part is not JsonObject obj) continue;
            var functionCall = obj["functionCall"] as JsonObject ?? obj["function_call"] as JsonObject;
            if (functionCall is null) continue;

            var name = ReadString(functionCall, "name");
            if (string.IsNullOrWhiteSpace(name)) continue;
            var args = functionCall.TryGetPropertyValue("args", out var argsNode) && argsNode is not null
                ? argsNode
                : functionCall.TryGetPropertyValue("arguments", out var argumentsNode) && argumentsNode is not null
                    ? argumentsNode
                    : new JsonObject();

            result.Add(new JsonObject
            {
                ["id"] = BuildGeminiToolCallId(name),
                ["type"] = "function",
                ["function"] = new JsonObject
                {
                    ["name"] = name,
                    ["arguments"] = SerializeJsonNode(args),
                },
            });
        }

        return result;
    }

    private static IEnumerable<JsonObject> ExtractGeminiFunctionResponseMessages(JsonObject content)
    {
        if (!content.TryGetPropertyValue("parts", out var partsNode) || partsNode is not JsonArray parts)
            yield break;

        foreach (var part in parts)
        {
            if (part is not JsonObject obj) continue;
            var functionResponse = obj["functionResponse"] as JsonObject ?? obj["function_response"] as JsonObject;
            if (functionResponse is null) continue;

            var name = ReadString(functionResponse, "name");
            if (string.IsNullOrWhiteSpace(name)) continue;
            var response = functionResponse.TryGetPropertyValue("response", out var responseNode) && responseNode is not null
                ? responseNode
                : new JsonObject();

            yield return new JsonObject
            {
                ["role"] = "tool",
                ["tool_call_id"] = BuildGeminiToolCallId(name),
                ["name"] = name,
                ["content"] = SerializeJsonNode(response),
            };
        }
    }

    private static string BuildGeminiToolCallId(string name)
        => $"gemini-call-{name}";

    private static string SerializeJsonNode(JsonNode node)
        => node.ToJsonString();

    private static void CopyJsonField(JsonObject source, JsonObject target, string field)
    {
        if (source.TryGetPropertyValue(field, out var node) && node is not null)
            target[field] = node.DeepClone();
    }

    private static string? NormalizeGeminiRouteModel(string? model)
    {
        if (string.IsNullOrWhiteSpace(model)) return null;
        var trimmed = model.Trim();
        return trimmed.StartsWith("models/", StringComparison.OrdinalIgnoreCase)
            ? trimmed["models/".Length..]
            : trimmed;
    }

    /// <summary>
    /// 已经发出 200 之后才判定失败时的可观测终止（Codex P1，2026-09-15）。流式响应收不回状态码，
    /// 若就此干净收尾，调用方读到的是一段完整成功的流——内部账目记了失败，外部一无所知
    /// （判据与接线纪律 形状 10）。这里先补一个 error 事件说清原因，再中断连接：分块传输下
    /// 正常 EOF 与被截断在客户端看来一样，只有中断能让对方确定地读到一次传输失败。
    /// </summary>
    private static async Task TerminateStartedNativeResponseAsync(HttpContext http, GatewayRawResponse outcome)
    {
        try
        {
            if ((http.Response.ContentType ?? string.Empty).StartsWith("text/event-stream", StringComparison.OrdinalIgnoreCase))
            {
                var payload = JsonSerializer.Serialize(new
                {
                    type = "error",
                    error = new
                    {
                        type = "api_error",
                        code = outcome.ErrorCode,
                        message = outcome.ErrorMessage ?? "上游未返回完整成功结果",
                    },
                }, SnakeJson);
                await http.Response.WriteAsync($"event: error\ndata: {payload}\n\n", http.RequestAborted);
                await http.Response.Body.FlushAsync(http.RequestAborted);
            }
        }
        catch (IOException) { }
        catch (OperationCanceledException) { }
        catch (ObjectDisposedException) { }
        http.Abort();
    }

    private static async Task WriteCompatErrorAsync(
        HttpContext http,
        string message,
        string type,
        string? code,
        int statusCode)
    {
        http.Response.StatusCode = statusCode;
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
            error = new { message, type, code }
        }, SnakeJson));
    }

    private static async Task RunWithRequestCancellationAsync(
        HttpContext http,
        IServiceProvider services,
        string appCallerCode,
        string requestId,
        Func<CancellationToken, Task> action)
    {
        GatewayCancellationLease? lease = null;
        try
        {
            lease = services.GetService<GatewayCancellationRegistry>()?.Register(GetVerifiedTenantId(http), appCallerCode, requestId);
            await action(lease?.Token ?? CancellationToken.None);
        }
        catch (InvalidOperationException) when (lease is null)
        {
            if (!http.Response.HasStarted)
            {
                await WriteCompatErrorAsync(
                    http,
                    "相同 requestId 的请求正在执行",
                    "conflict_error",
                    "GATEWAY_REQUEST_IN_PROGRESS",
                    StatusCodes.Status409Conflict);
            }
        }
        catch (OperationCanceledException)
        {
            http.Items[GatewayBudgetCoordinator.HttpContextOutcomeUnknownKey] = true;
            if (!http.Response.HasStarted)
            {
                await WriteCompatErrorAsync(
                    http,
                    "请求已由显式 cancel 终止",
                    "cancelled_error",
                    "GATEWAY_REQUEST_CANCELLED",
                    StatusCodes.Status409Conflict);
            }
        }
        finally
        {
            lease?.Dispose();
        }
    }

    private static async Task ExecuteRawWithIdempotencyAsync(
        HttpContext http,
        IServiceProvider services,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        ILLMRequestContextAccessor accessor,
        GatewayIngressRequest ingress,
        GatewayRawRequest request,
        string requestId,
        string operation)
    {
        request = ApplyVerifiedRawRequestContext(http, request, ingress);
        var store = services.GetService<GatewayRequestExecutionStore>();
        GatewayExecutionBeginResult? execution = null;
        if (store is not null)
        {
            execution = await store.BeginAsync(
                GetVerifiedTenantId(http),
                request.AppCallerCode,
                requestId,
                operation,
                GatewayRequestExecutionStore.Fingerprint(request),
                CancellationToken.None);
            if (execution.State == GatewayExecutionBeginState.Replay)
            {
                var replay = JsonSerializer.Deserialize<GatewayRawResponse>(execution.ResponseJson!, JsonSerializerOptions.Default)
                             ?? GatewayRawResponse.Fail("GATEWAY_REPLAY_INVALID", "已保存的幂等响应无法反序列化", 500);
                ApplyFallbackResponseHeaders(http, request.ExpectedModel ?? replay.Resolution?.ExpectedModel, replay.Resolution);
                await WriteOpenAiRawCompatAsync(http, replay);
                return;
            }
            if (execution.State != GatewayExecutionBeginState.Started)
            {
                var code = execution.State switch
                {
                    GatewayExecutionBeginState.Unknown => "GATEWAY_OUTCOME_UNKNOWN",
                    GatewayExecutionBeginState.Conflict => "GATEWAY_IDEMPOTENCY_CONFLICT",
                    GatewayExecutionBeginState.Failed => "GATEWAY_REQUEST_ALREADY_FAILED",
                    GatewayExecutionBeginState.ReplayUnavailable => "GATEWAY_REPLAY_UNAVAILABLE",
                    _ => "GATEWAY_REQUEST_IN_PROGRESS",
                };
                await WriteOpenAiRawCompatAsync(http, GatewayRawResponse.Fail(code, "相同 requestId 的 raw 请求不能重复提交", 409));
                return;
            }
        }

        var governance = await RecordAndCheckAppCallerGovernanceAsync(http, services, ingress, CancellationToken.None);
        if (await TryWriteGovernanceErrorAsync(http, governance))
        {
            if (store is not null && execution is not null)
                await store.FailAsync(GetVerifiedTenantId(http), execution.ExecutionId, GovernanceErrorCode(governance), CancellationToken.None);
            return;
        }

        request = ApplyIngressRouting(request, ingress);
        using var _ = OpenContextScope(accessor, request.Context, request.ModelType, request.AppCallerCode);

        await RunWithRequestCancellationAsync(http, services, ingress.AppCallerCode, requestId, async ct =>
        {
            try
            {
                var resolution = await gateway.ResolveModelAsync(
                    request.AppCallerCode,
                    request.ModelType,
                    request.ExpectedModel,
                    request.PinnedPlatformId,
                    request.PinnedModelId,
                    ct);
                ApplyFallbackResponseHeaders(http, request.ExpectedModel, resolution);
                var raw = await gateway.SendRawWithResolutionAsync(request, resolution, ct);
                if (!resolution.Success && !raw.Success)
                    http.Items["llmgw.route.failure-code"] = raw.ErrorCode;
                if (store is not null && execution is not null)
                {
                    if (raw.Success)
                        await store.CompleteAsync(GetVerifiedTenantId(http), execution.ExecutionId, JsonSerializer.Serialize(raw), CancellationToken.None);
                    else if (raw.StatusCode >= 500 && resolution.Success)
                        await store.UnknownAsync(GetVerifiedTenantId(http), execution.ExecutionId, raw.ErrorCode ?? "UPSTREAM_OUTCOME_UNKNOWN", CancellationToken.None);
                    else
                        await store.FailAsync(GetVerifiedTenantId(http), execution.ExecutionId, raw.ErrorCode ?? "RAW_REQUEST_FAILED", CancellationToken.None);
                }
                await WriteOpenAiRawCompatAsync(http, raw);
            }
            catch (OperationCanceledException)
            {
                if (store is not null && execution is not null)
                    await store.UnknownAsync(GetVerifiedTenantId(http), execution.ExecutionId, "GATEWAY_REQUEST_CANCELLED_OUTCOME_UNKNOWN", CancellationToken.None);
                throw;
            }
            catch
            {
                if (store is not null && execution is not null)
                    await store.UnknownAsync(GetVerifiedTenantId(http), execution.ExecutionId, "UPSTREAM_OUTCOME_UNKNOWN", CancellationToken.None);
                throw;
            }
        });
    }

    private static async Task SendOpenAiCompatibleAsync(
        HttpContext http,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        GatewayRequest request,
        string requestId,
        string? requestedModel,
        CancellationToken ct)
    {
        var response = await gateway.SendAsync(request, ct);
        ApplyFallbackResponseHeaders(http, requestedModel, response.Resolution);
        var model = response.Resolution?.ActualModel ?? requestedModel ?? "auto";
        if (!response.Success)
        {
            http.Response.StatusCode = response.StatusCode > 0 ? response.StatusCode : StatusCodes.Status502BadGateway;
            http.Response.ContentType = "application/json";
            await http.Response.WriteAsync(JsonSerializer.Serialize(new
            {
                error = new { message = response.ErrorMessage ?? "上游模型调用失败", type = "api_error", code = response.ErrorCode }
            }, SnakeJson));
            return;
        }

        var usage = new
        {
            promptTokens = response.TokenUsage?.InputTokens ?? 0,
            completionTokens = response.TokenUsage?.OutputTokens ?? 0,
            totalTokens = (response.TokenUsage?.InputTokens ?? 0) + (response.TokenUsage?.OutputTokens ?? 0),
        };
        var created = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var logprobs = response.Extensions is not null
            && response.Extensions.TryGetValue("logprobs", out var logprobsNode)
            ? logprobsNode
            : null;
        http.Response.ContentType = "application/json";
        if (response.ToolCalls is { Count: > 0 })
        {
            var toolCompletion = new
            {
                id = $"chatcmpl-{requestId}",
                @object = "chat.completion",
                created,
                model,
                choices = new[] { new { index = 0, message = new { role = "assistant", content = (string?)null, toolCalls = response.ToolCalls }, logprobs, finishReason = "tool_calls" } },
                usage,
            };
            await http.Response.WriteAsync(JsonSerializer.Serialize(toolCompletion, SnakeJson));
            return;
        }

        var textCompletion = new
        {
            id = $"chatcmpl-{requestId}",
            @object = "chat.completion",
            created,
            model,
            choices = new[] { new { index = 0, message = new { role = "assistant", content = response.Content ?? string.Empty, toolCalls = (JsonArray?)null }, logprobs, finishReason = "stop" } },
            usage,
        };
        await http.Response.WriteAsync(JsonSerializer.Serialize(textCompletion, SnakeJson));
    }

    private static async Task StreamOpenAiCompatibleAsync(
        HttpContext http,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        GatewayRequest request,
        string requestId,
        string? requestedModel,
        CancellationToken ct)
    {
        http.Response.Headers.ContentType = "text/event-stream";
        http.Response.Headers.CacheControl = "no-cache";
        http.Response.Headers["X-Accel-Buffering"] = "no";

        var created = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var model = requestedModel ?? "auto";
        var sentRole = false;
        var doneSent = false;

        async Task WriteSseAsync(object data)
        {
            await http.Response.WriteAsync("data: " + JsonSerializer.Serialize(data, SnakeJson) + "\n\n");
            await http.Response.Body.FlushAsync();
        }

        async Task SendDoneAsync()
        {
            if (doneSent) return;
            doneSent = true;
            await http.Response.WriteAsync("data: [DONE]\n\n");
            await http.Response.Body.FlushAsync();
        }

        try
        {
            await foreach (var chunk in gateway.StreamAsync(request, ct))
            {
                if (chunk.Type == GatewayChunkType.Start && chunk.Resolution != null)
                {
                    ApplyFallbackResponseHeaders(http, requestedModel, chunk.Resolution);
                    model = chunk.Resolution.ActualModel ?? model;
                }
                else if (chunk.Type == GatewayChunkType.Text && !string.IsNullOrEmpty(chunk.Content))
                {
                    if (!sentRole)
                    {
                        await WriteSseAsync(BuildOpenAiChunk(requestId, created, model, new { role = "assistant" }, null));
                        sentRole = true;
                    }
                    await WriteSseAsync(BuildOpenAiChunk(requestId, created, model, new { content = chunk.Content }, null));
                }
                else if (chunk.Type == GatewayChunkType.Thinking && !string.IsNullOrEmpty(chunk.Content))
                {
                    await WriteSseAsync(BuildOpenAiChunk(requestId, created, model, new { reasoning = chunk.Content, reasoningContent = chunk.Content }, null));
                }
                else if (chunk.Type == GatewayChunkType.ToolCall && chunk.ToolCallDelta != null)
                {
                    if (!sentRole)
                    {
                        await WriteSseAsync(BuildOpenAiChunk(requestId, created, model, new { role = "assistant" }, null));
                        sentRole = true;
                    }
                    await WriteSseAsync(BuildOpenAiChunk(requestId, created, model, new { toolCalls = chunk.ToolCallDelta }, null));
                }
                else if (chunk.Type == GatewayChunkType.Error)
                {
                    await WriteSseAsync(new
                    {
                        id = $"chatcmpl-{requestId}",
                        @object = "chat.completion.chunk",
                        created,
                        model,
                        choices = new[] { new { index = 0, delta = new { }, finishReason = "error" } },
                        error = new { message = chunk.Error ?? "上游模型调用失败", type = "api_error", code = "upstream_error" },
                    });
                    await SendDoneAsync();
                    return;
                }
                else if (chunk.Type == GatewayChunkType.Done)
                {
                    var promptTokens = chunk.TokenUsage?.InputTokens ?? 0;
                    var completionTokens = chunk.TokenUsage?.OutputTokens ?? 0;
                    await WriteSseAsync(new
                    {
                        id = $"chatcmpl-{requestId}",
                        @object = "chat.completion.chunk",
                        created,
                        model,
                        choices = new[] { new { index = 0, delta = new { }, finishReason = chunk.FinishReason switch
                        {
                            "end_turn" or "stop_sequence" => "stop",
                            "max_tokens" => "length",
                            "tool_use" => "tool_calls",
                            null => "stop",
                            var reason => reason,
                        } } },
                        usage = new { promptTokens, completionTokens, totalTokens = promptTokens + completionTokens },
                    });
                    await SendDoneAsync();
                }
            }

            await SendDoneAsync();
        }
        catch (OperationCanceledException)
        {
            // 客户端断开或写中断：保持 server-authority，不向网关传递取消。
        }
        catch (ObjectDisposedException)
        {
            // 响应已释放：静默停止。
        }
    }

    private static object BuildOpenAiChunk(string requestId, long created, string model, object delta, string? finishReason)
        => new
        {
            id = $"chatcmpl-{requestId}",
            @object = "chat.completion.chunk",
            created,
            model,
            choices = new[] { new { index = 0, delta, finishReason } },
        };

    private static async Task SendOpenAiResponsesCompatibleAsync(
        HttpContext http,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        GatewayRequest request,
        string requestId,
        string? requestedModel,
        CancellationToken ct)
    {
        var response = await gateway.SendAsync(request, ct);
        ApplyFallbackResponseHeaders(http, requestedModel, response.Resolution);
        var model = response.Resolution?.ActualModel ?? requestedModel ?? "auto";
        if (!response.Success)
        {
            await WriteCompatErrorAsync(
                http,
                response.ErrorMessage ?? "上游模型调用失败",
                "api_error",
                response.ErrorCode,
                response.StatusCode > 0 ? response.StatusCode : StatusCodes.Status502BadGateway);
            return;
        }

        var inputTokens = response.TokenUsage?.InputTokens ?? 0;
        var outputTokens = response.TokenUsage?.OutputTokens ?? 0;
        var created = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var content = response.Content ?? string.Empty;
        var output = BuildOpenAiResponsesOutput(requestId, content, response.ToolCalls);
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
            id = $"resp-{requestId}",
            @object = "response",
            createdAt = created,
            status = "completed",
            model,
            output,
            outputText = content,
            usage = new
            {
                inputTokens,
                outputTokens,
                totalTokens = inputTokens + outputTokens,
            },
        }, SnakeJson));
    }

    private static JsonArray BuildOpenAiResponsesOutput(string requestId, string content, JsonArray? toolCalls)
    {
        var output = new JsonArray();
        if (!string.IsNullOrEmpty(content) || toolCalls is not { Count: > 0 })
        {
            output.Add(new JsonObject
            {
                ["id"] = $"msg-{requestId}",
                ["type"] = "message",
                ["status"] = "completed",
                ["role"] = "assistant",
                ["content"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["type"] = "output_text",
                        ["text"] = content,
                    },
                },
            });
        }

        if (toolCalls is { Count: > 0 })
        {
            for (var i = 0; i < toolCalls.Count; i++)
            {
                if (toolCalls[i] is JsonObject toolCall)
                    output.Add(ConvertOpenAiToolCallToResponsesFunctionCall(toolCall, requestId, i));
            }
        }

        return output;
    }

    private static JsonObject ConvertOpenAiToolCallToResponsesFunctionCall(JsonObject toolCall, string requestId, int index)
    {
        var function = toolCall["function"] as JsonObject;
        return new JsonObject
        {
            ["id"] = ReadString(toolCall, "id") ?? $"fc-{requestId}-{index}",
            ["type"] = "function_call",
            ["status"] = "completed",
            ["call_id"] = ReadString(toolCall, "id") ?? $"call-{requestId}-{index}",
            ["name"] = function is null ? null : ReadString(function, "name"),
            ["arguments"] = function is null ? "{}" : ReadString(function, "arguments") ?? "{}",
        };
    }

    private static IEnumerable<ResponsesStreamEvent> BuildOpenAiResponsesToolCallStreamEvents(string requestId, JsonArray toolCallDelta)
    {
        for (var i = 0; i < toolCallDelta.Count; i++)
        {
            if (toolCallDelta[i] is not JsonObject toolCall) continue;

            var index = ReadInt(toolCall, "index") ?? i;
            var function = toolCall["function"] as JsonObject;
            var id = ReadString(toolCall, "id") ?? $"fc-{requestId}-{index}";
            var name = function is null ? null : ReadString(function, "name");
            var arguments = function is null ? string.Empty : ReadString(function, "arguments") ?? string.Empty;

            if (!string.IsNullOrWhiteSpace(name))
            {
                yield return new ResponsesStreamEvent("response.output_item.added", new JsonObject
                {
                    ["type"] = "response.output_item.added",
                    ["output_index"] = index,
                    ["item"] = new JsonObject
                    {
                        ["id"] = id,
                        ["type"] = "function_call",
                        ["status"] = "in_progress",
                        ["call_id"] = id,
                        ["name"] = name,
                        ["arguments"] = string.Empty,
                    },
                });
            }

            if (!string.IsNullOrEmpty(arguments))
            {
                yield return new ResponsesStreamEvent("response.function_call_arguments.delta", new JsonObject
                {
                    ["type"] = "response.function_call_arguments.delta",
                    ["item_id"] = id,
                    ["output_index"] = index,
                    ["delta"] = arguments,
                });

                yield return new ResponsesStreamEvent("response.function_call_arguments.done", new JsonObject
                {
                    ["type"] = "response.function_call_arguments.done",
                    ["item_id"] = id,
                    ["output_index"] = index,
                    ["arguments"] = arguments,
                });

                yield return new ResponsesStreamEvent("response.output_item.done", new JsonObject
                {
                    ["type"] = "response.output_item.done",
                    ["output_index"] = index,
                    ["item"] = new JsonObject
                    {
                        ["id"] = id,
                        ["type"] = "function_call",
                        ["status"] = "completed",
                        ["call_id"] = id,
                        ["name"] = name,
                        ["arguments"] = arguments,
                    },
                });
            }
        }
    }

    private static int? ReadInt(JsonObject body, string key)
    {
        if (!body.TryGetPropertyValue(key, out var node) || node is not JsonValue value)
            return null;
        if (value.TryGetValue<int>(out var i)) return i;
        if (value.TryGetValue<long>(out var l)) return l is >= int.MinValue and <= int.MaxValue ? (int)l : null;
        return null;
    }

    private sealed record ResponsesStreamEvent(string Name, JsonObject Data);

    private static async Task StreamOpenAiResponsesCompatibleAsync(
        HttpContext http,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        GatewayRequest request,
        string requestId,
        string? requestedModel,
        CancellationToken ct)
    {
        http.Response.Headers.ContentType = "text/event-stream";
        http.Response.Headers.CacheControl = "no-cache";
        http.Response.Headers["X-Accel-Buffering"] = "no";

        var model = requestedModel ?? "auto";
        var started = false;

        async Task WriteEventAsync(string name, object data)
        {
            await http.Response.WriteAsync($"event: {name}\n");
            await http.Response.WriteAsync("data: " + JsonSerializer.Serialize(data, SnakeJson) + "\n\n");
            await http.Response.Body.FlushAsync();
        }

        try
        {
            await foreach (var chunk in gateway.StreamAsync(request, ct))
            {
                if (chunk.Type == GatewayChunkType.Start && chunk.Resolution != null)
                {
                    // 必须在首次 WriteEventAsync 刷出响应头之前设置回退响应头并更新 model。
                    ApplyFallbackResponseHeaders(http, requestedModel, chunk.Resolution);
                    model = chunk.Resolution.ActualModel ?? model;
                }

                if (!started)
                {
                    started = true;
                    await WriteEventAsync("response.created", new
                    {
                        type = "response.created",
                        response = new { id = $"resp-{requestId}", @object = "response", status = "in_progress", model },
                    });
                }

                if (chunk.Type == GatewayChunkType.Start)
                {
                    continue;
                }
                else if ((chunk.Type == GatewayChunkType.Text || chunk.Type == GatewayChunkType.Thinking)
                         && !string.IsNullOrEmpty(chunk.Content))
                {
                    await WriteEventAsync("response.output_text.delta", new
                    {
                        type = "response.output_text.delta",
                        itemId = $"msg-{requestId}",
                        outputIndex = 0,
                        contentIndex = 0,
                        delta = chunk.Content,
                    });
                }
                else if (chunk.Type == GatewayChunkType.ToolCall && chunk.ToolCallDelta != null)
                {
                    foreach (var toolEvent in BuildOpenAiResponsesToolCallStreamEvents(requestId, chunk.ToolCallDelta))
                    {
                        await WriteEventAsync(toolEvent.Name, toolEvent.Data);
                    }
                }
                else if (chunk.Type == GatewayChunkType.Error)
                {
                    await WriteEventAsync("response.failed", new
                    {
                        type = "response.failed",
                        response = new { id = $"resp-{requestId}", status = "failed" },
                        error = new { message = chunk.Error ?? "上游模型调用失败", type = "api_error", code = "upstream_error" },
                    });
                    return;
                }
                else if (chunk.Type == GatewayChunkType.Done)
                {
                    var inputTokens = chunk.TokenUsage?.InputTokens ?? 0;
                    var outputTokens = chunk.TokenUsage?.OutputTokens ?? 0;
                    await WriteEventAsync("response.completed", new
                    {
                        type = "response.completed",
                        response = new
                        {
                            id = $"resp-{requestId}",
                            @object = "response",
                            status = "completed",
                            model,
                            usage = new { inputTokens, outputTokens, totalTokens = inputTokens + outputTokens },
                        },
                    });
                    await http.Response.WriteAsync("data: [DONE]\n\n");
                    await http.Response.Body.FlushAsync();
                    return;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // 客户端断开或写中断：保持 server-authority，不向网关传递取消。
        }
        catch (ObjectDisposedException)
        {
            // 响应已释放：静默停止。
        }
    }

    private static GatewayRawRequest ToOpenAiImageRawRequest(
        GatewayIngressRequest ingress,
        string endpointPath = "/v1/images/generations",
        Dictionary<string, object>? multipartFields = null,
        Dictionary<string, (string FileName, byte[] Content, string MimeType)>? multipartFiles = null)
        => new()
        {
            AppCallerCode = ingress.AppCallerCode,
            ModelType = ingress.RequestType,
            EndpointPath = endpointPath,
            ExpectedModel = string.Equals(ingress.ModelPolicy, "pool", StringComparison.OrdinalIgnoreCase)
                            && !string.IsNullOrWhiteSpace(ingress.ModelPoolId)
                ? ingress.ModelPoolId
                : ingress.ExpectedModel,
            PinnedPlatformId = ingress.PinnedPlatformId,
            PinnedModelId = ingress.PinnedModelId,
            RequestBody = ingress.RequestBody,
            IsMultipart = multipartFiles is { Count: > 0 },
            MultipartFields = multipartFields,
            MultipartFiles = multipartFiles,
            TimeoutSeconds = 600,
            Context = new GatewayRequestContext
            {
                TenantId = ingress.Context?.TenantId,
                TeamId = ingress.Context?.TeamId,
                ServiceKeyId = ingress.Context?.ServiceKeyId,
                ClientCode = ingress.Context?.ClientCode,
                Environment = ingress.Context?.Environment,
                ServiceKeyPrefix = ingress.Context?.ServiceKeyPrefix,
                TaskPermitId = ingress.Context?.TaskPermitId,
                TaskLeaseRunId = ingress.Context?.TaskLeaseRunId,
                TaskLeaseOwnerHash = ingress.Context?.TaskLeaseOwnerHash,
                TaskLeaseFence = ingress.Context?.TaskLeaseFence,
                TriggerActorUserId = ingress.Context?.TriggerActorUserId,
                ExecutionOrigin = ingress.Context?.ExecutionOrigin,
                TriggerCredentialId = ingress.Context?.TriggerCredentialId,
                SourceDeployment = ingress.Context?.SourceDeployment,
                SourceTask = ingress.Context?.SourceTask,
                RequestId = ingress.Context?.RequestId ?? ingress.RequestId,
                SessionId = ingress.Context?.SessionId,
                RunId = ingress.Context?.RunId,
                GroupId = ingress.Context?.GroupId,
                UserId = ingress.Context?.UserId,
                QuestionText = ingress.Context?.QuestionText,
                GatewayTransport = ingress.Context?.GatewayTransport,
                SourceSystem = ingress.SourceSystem,
                IngressProtocol = ingress.IngressProtocol,
                AppCallerTitle = ingress.AppCallerTitle,
                ModelPolicy = ingress.ModelPolicy,
                ModelPoolId = ingress.ModelPoolId,
                AllowVersionFallback = ingress.Context?.AllowVersionFallback,
                ForbidVersionFallback = ingress.Context?.ForbidVersionFallback,
                ParameterPolicy = ingress.ParameterPolicy,
                DroppedParameters = ingress.DroppedParameters,
            },
        };

    private static async Task<OpenAiImageMultipartParseResult> ReadOpenAiImageMultipartAsync(
        HttpRequest request,
        CancellationToken ct)
    {
        IFormCollection form;
        try
        {
            form = await request.ReadFormAsync(ct);
        }
        catch
        {
            return OpenAiImageMultipartParseResult.Fail("invalid_multipart", "multipart/form-data 解析失败", 400);
        }

        var fields = new Dictionary<string, object>(StringComparer.Ordinal);
        foreach (var key in form.Keys)
        {
            if (string.Equals(key, "model", StringComparison.OrdinalIgnoreCase)) continue;
            var values = form[key];
            fields[key] = values.Count <= 1
                ? values.ToString()
                : values.ToArray();
        }

        var files = new Dictionary<string, (string FileName, byte[] Content, string MimeType)>(StringComparer.Ordinal);
        var fileIndexByName = new Dictionary<string, int>(StringComparer.Ordinal);
        var imageFileCount = form.Files.Count(f => IsOpenAiImageEditImageField(f.Name));
        var imageFileIndex = 0;
        foreach (var file in form.Files)
        {
            if (file.Length <= 0) continue;

            await using var stream = file.OpenReadStream();
            using var ms = new MemoryStream();
            await stream.CopyToAsync(ms, ct);

            var rawFieldName = string.IsNullOrWhiteSpace(file.Name) ? "file" : file.Name;
            var fieldName = rawFieldName;
            if (IsOpenAiImageEditImageField(rawFieldName))
            {
                fieldName = imageFileCount > 1 || IsOpenAiImageEditArrayField(rawFieldName)
                    ? $"image[{imageFileIndex++}]"
                    : "image";
            }
            else if (files.ContainsKey(fieldName))
            {
                var next = fileIndexByName.TryGetValue(fieldName, out var current) ? current + 1 : 1;
                fileIndexByName[fieldName] = next;
                fieldName = $"{fieldName}[{next}]";
            }
            else
            {
                fileIndexByName[fieldName] = 0;
            }

            files[fieldName] = (
                string.IsNullOrWhiteSpace(file.FileName) ? $"{fieldName}.bin" : Path.GetFileName(file.FileName),
                ms.ToArray(),
                string.IsNullOrWhiteSpace(file.ContentType) ? "application/octet-stream" : file.ContentType);
        }

        if (files.Count == 0)
        {
            return OpenAiImageMultipartParseResult.Fail("missing_image", "图片编辑请求必须包含 image 文件", 400);
        }

        var supported = new HashSet<string>(StringComparer.Ordinal)
        {
            "model",
            "image",
            "mask",
            "prompt",
            "n",
            "size",
            "response_format",
            "user",
            "provider",
            "run_id",
            "runId",
        };
        var dropped = form.Keys
            .Concat(form.Files.Select(f => f.Name))
            .Where(k => !supported.Contains(k) && !IsOpenAiImageEditImageField(k))
            .Distinct(StringComparer.Ordinal)
            .OrderBy(k => k, StringComparer.Ordinal)
            .ToList();

        return OpenAiImageMultipartParseResult.Ok(
            form["model"].FirstOrDefault(),
            form["prompt"].FirstOrDefault(),
            fields,
            files,
            dropped);
    }

    private sealed record OpenAiImageMultipartParseResult(
        bool Success,
        string? Model,
        string? Prompt,
        Dictionary<string, object>? MultipartFields,
        Dictionary<string, (string FileName, byte[] Content, string MimeType)>? MultipartFiles,
        List<string> DroppedParameters,
        string? ErrorCode,
        string? ErrorMessage,
        int StatusCode)
    {
        public static OpenAiImageMultipartParseResult Ok(
            string? model,
            string? prompt,
            Dictionary<string, object> fields,
            Dictionary<string, (string FileName, byte[] Content, string MimeType)> files,
            List<string> droppedParameters)
            => new(true, model, prompt, fields, files, droppedParameters, null, null, 200);

        public static OpenAiImageMultipartParseResult Fail(string code, string message, int statusCode)
            => new(false, null, null, null, null, new List<string>(), code, message, statusCode);
    }

    private static bool IsOpenAiImageEditImageField(string? fieldName)
    {
        if (string.IsNullOrWhiteSpace(fieldName))
            return false;
        return string.Equals(fieldName, "image", StringComparison.Ordinal)
               || IsOpenAiImageEditArrayField(fieldName);
    }

    private static bool IsOpenAiImageEditArrayField(string fieldName)
        => string.Equals(fieldName, "image[]", StringComparison.Ordinal)
           || (fieldName.StartsWith("image[", StringComparison.Ordinal)
               && fieldName.EndsWith("]", StringComparison.Ordinal));

    private static async Task WriteOpenAiRawCompatAsync(HttpContext http, GatewayRawResponse raw)
    {
        http.Response.StatusCode = raw.StatusCode > 0 ? raw.StatusCode : (raw.Success ? StatusCodes.Status200OK : StatusCodes.Status502BadGateway);
        if (!raw.Success)
        {
            http.Response.ContentType = "application/json";
            await http.Response.WriteAsync(JsonSerializer.Serialize(new
            {
                error = new
                {
                    message = raw.ErrorMessage ?? "上游模型调用失败",
                    type = "api_error",
                    code = raw.ErrorCode,
                },
            }, SnakeJson));
            return;
        }

        if (raw.BinaryContent is { Length: > 0 })
        {
            http.Response.ContentType = string.IsNullOrWhiteSpace(raw.ContentType) ? "application/octet-stream" : raw.ContentType;
            await http.Response.Body.WriteAsync(raw.BinaryContent);
            return;
        }

        http.Response.ContentType = string.IsNullOrWhiteSpace(raw.ContentType) ? "application/json" : raw.ContentType;
        await http.Response.WriteAsync(raw.Content ?? string.Empty);
    }

    private static async Task SendClaudeCompatibleAsync(
        HttpContext http,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        GatewayRequest request,
        string requestId,
        string? requestedModel,
        CancellationToken ct)
    {
        var response = await gateway.SendAsync(request, ct);
        ApplyFallbackResponseHeaders(http, requestedModel, response.Resolution);
        var model = response.Resolution?.ActualModel ?? requestedModel ?? "auto";
        if (!response.Success)
        {
            await WriteCompatErrorAsync(
                http,
                response.ErrorMessage ?? "上游模型调用失败",
                "api_error",
                response.ErrorCode,
                response.StatusCode > 0 ? response.StatusCode : StatusCodes.Status502BadGateway);
            return;
        }

        var usage = new
        {
            inputTokens = response.TokenUsage?.InputTokens ?? 0,
            outputTokens = response.TokenUsage?.OutputTokens ?? 0,
        };
        var content = BuildClaudeContent(response.Content ?? string.Empty, response.ToolCalls);
        http.Response.ContentType = "application/json";
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
            id = $"msg-{requestId}",
            type = "message",
            role = "assistant",
            model,
            content,
            stopReason = response.ToolCalls is { Count: > 0 } ? "tool_use" : "end_turn",
            usage,
        }, SnakeJson));
    }

    private static JsonArray BuildClaudeContent(string text, JsonArray? toolCalls)
    {
        var content = new JsonArray();
        if (!string.IsNullOrEmpty(text) || toolCalls is not { Count: > 0 })
        {
            content.Add(new JsonObject
            {
                ["type"] = "text",
                ["text"] = text,
            });
        }

        if (toolCalls is { Count: > 0 })
        {
            foreach (var node in toolCalls)
            {
                if (node is JsonObject toolCall)
                    content.Add(ConvertOpenAiToolCallToClaudeToolUse(toolCall));
            }
        }

        return content;
    }

    private static JsonObject ConvertOpenAiToolCallToClaudeToolUse(JsonObject toolCall)
    {
        var function = toolCall["function"] as JsonObject;
        var arguments = function is null ? "{}" : ReadString(function, "arguments") ?? "{}";
        return new JsonObject
        {
            ["type"] = "tool_use",
            ["id"] = ReadString(toolCall, "id") ?? Guid.NewGuid().ToString("N"),
            ["name"] = function is null ? null : ReadString(function, "name"),
            ["input"] = ParseJsonObjectOrString(arguments),
        };
    }

    private static JsonNode ParseJsonObjectOrString(string value)
    {
        if (string.IsNullOrWhiteSpace(value)) return new JsonObject();
        try
        {
            return JsonNode.Parse(value) ?? value;
        }
        catch
        {
            return value;
        }
    }

    // OpenAI tool arguments are fragments, not independently complete calls. Keep request-local
    // state until Done, then emit serial Claude blocks so an SDK never seals partial JSON.
    private sealed class ClaudeToolUseStreamBuffer
    {
        private sealed class Tool
        {
            public StringBuilder Id { get; } = new();
            public StringBuilder Name { get; } = new();
            public StringBuilder Arguments { get; } = new();
        }

        private readonly SortedDictionary<int, Tool> _tools = new();

        public void Append(JsonArray deltas)
        {
            for (var i = 0; i < deltas.Count; i++)
            {
                if (deltas[i] is not JsonObject delta) continue;
                var rawIndex = ReadInt(delta, "index") ?? i;
                if (!_tools.TryGetValue(rawIndex, out var tool))
                    _tools.Add(rawIndex, tool = new Tool());
                tool.Id.Append(ReadString(delta, "id"));
                if (delta["function"] is not JsonObject function) continue;
                tool.Name.Append(ReadString(function, "name"));
                tool.Arguments.Append(ReadString(function, "arguments"));
            }
        }

        public IEnumerable<ClaudeStreamEvent> Complete()
        {
            // Text owns index 0. Allocate unique sequential Claude indices independently of
            // upstream indices (including parallel OpenAI tools 0 and 1).
            var index = 1;
            foreach (var tool in _tools.Values)
            {
                yield return new ClaudeStreamEvent("content_block_start", new JsonObject
                {
                    ["type"] = "content_block_start", ["index"] = index,
                    ["content_block"] = new JsonObject
                    {
                        ["type"] = "tool_use", ["id"] = tool.Id.ToString(),
                        ["name"] = tool.Name.ToString(), ["input"] = new JsonObject(),
                    },
                });
                if (tool.Arguments.Length > 0)
                    yield return new ClaudeStreamEvent("content_block_delta", new JsonObject
                    {
                        ["type"] = "content_block_delta", ["index"] = index,
                        ["delta"] = new JsonObject
                        {
                            ["type"] = "input_json_delta", ["partial_json"] = tool.Arguments.ToString(),
                        },
                    });
                yield return new ClaudeStreamEvent("content_block_stop", new JsonObject
                {
                    ["type"] = "content_block_stop", ["index"] = index,
                });
                index++;
            }
        }
    }

    private static string ClaudeStopReason(string? finishReason) => finishReason switch
    {
        "tool_calls" or "function_call" => "tool_use",
        "length" => "max_tokens",
        "stop" or null => "end_turn",
        _ => finishReason,
    };

    private sealed record ClaudeStreamEvent(string Name, JsonObject Data);

    private static async Task StreamClaudeCompatibleAsync(
        HttpContext http,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        GatewayRequest request,
        string requestId,
        string? requestedModel,
        CancellationToken ct)
    {
        http.Response.Headers.ContentType = "text/event-stream";
        http.Response.Headers.CacheControl = "no-cache";
        http.Response.Headers["X-Accel-Buffering"] = "no";

        var model = requestedModel ?? "auto";
        var started = false;
        var tools = new ClaudeToolUseStreamBuffer();

        async Task WriteEventAsync(string name, object data)
        {
            await http.Response.WriteAsync($"event: {name}\n");
            await http.Response.WriteAsync("data: " + JsonSerializer.Serialize(data, SnakeJson) + "\n\n");
            await http.Response.Body.FlushAsync();
        }

        try
        {
            await foreach (var chunk in gateway.StreamAsync(request, ct))
            {
                if (chunk.Type == GatewayChunkType.Start && chunk.Resolution != null)
                {
                    // 必须在首次 WriteEventAsync 刷出响应头之前设置回退响应头，并让 message_start 携带实际模型名。
                    ApplyFallbackResponseHeaders(http, requestedModel, chunk.Resolution);
                    model = chunk.Resolution.ActualModel ?? model;
                }

                if (!started)
                {
                    started = true;
                    await WriteEventAsync("message_start", new
                    {
                        type = "message_start",
                        message = new { id = $"msg-{requestId}", type = "message", role = "assistant", model, content = Array.Empty<object>() },
                    });
                    await WriteEventAsync("content_block_start", new
                    {
                        type = "content_block_start",
                        index = 0,
                        contentBlock = new { type = "text", text = string.Empty },
                    });
                }

                if (chunk.Type == GatewayChunkType.Start)
                {
                    continue;
                }
                else if ((chunk.Type == GatewayChunkType.Text || chunk.Type == GatewayChunkType.Thinking)
                         && !string.IsNullOrEmpty(chunk.Content))
                {
                    await WriteEventAsync("content_block_delta", new
                    {
                        type = "content_block_delta",
                        index = 0,
                        delta = new { type = "text_delta", text = chunk.Content },
                    });
                }
                else if (chunk.Type == GatewayChunkType.ToolCall && chunk.ToolCallDelta != null)
                {
                    tools.Append(chunk.ToolCallDelta);
                }
                else if (chunk.Type == GatewayChunkType.Error)
                {
                    await WriteEventAsync("error", new { type = "error", error = new { type = "api_error", message = chunk.Error ?? "上游模型调用失败" } });
                    return;
                }
                else if (chunk.Type == GatewayChunkType.Done)
                {
                    await WriteEventAsync("content_block_stop", new { type = "content_block_stop", index = 0 });
                    foreach (var toolEvent in tools.Complete())
                        await WriteEventAsync(toolEvent.Name, toolEvent.Data);
                    await WriteEventAsync("message_delta", new
                    {
                        type = "message_delta",
                        delta = new { stopReason = ClaudeStopReason(chunk.FinishReason) },
                        usage = new { outputTokens = chunk.TokenUsage?.OutputTokens ?? 0 },
                    });
                    await WriteEventAsync("message_stop", new { type = "message_stop" });
                    return;
                }
            }

            if (started)
            {
                await WriteEventAsync("content_block_stop", new { type = "content_block_stop", index = 0 });
                await WriteEventAsync("message_stop", new { type = "message_stop" });
            }
        }
        catch (OperationCanceledException)
        {
            // 客户端断开或写中断：保持 server-authority，不向网关传递取消。
        }
        catch (ObjectDisposedException)
        {
            // 响应已释放：静默停止。
        }
    }

    private static async Task SendGeminiCompatibleAsync(
        HttpContext http,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        GatewayRequest request,
        string requestId,
        string? requestedModel,
        CancellationToken ct)
    {
        var response = await gateway.SendAsync(request, ct);
        ApplyFallbackResponseHeaders(http, requestedModel, response.Resolution);
        var model = response.Resolution?.ActualModel ?? requestedModel ?? "auto";
        if (!response.Success)
        {
            await WriteCompatErrorAsync(
                http,
                response.ErrorMessage ?? "上游模型调用失败",
                "api_error",
                response.ErrorCode,
                response.StatusCode > 0 ? response.StatusCode : StatusCodes.Status502BadGateway);
            return;
        }

        http.Response.ContentType = "application/json";
        var parts = BuildGeminiParts(response.Content ?? string.Empty, response.ToolCalls);
        await http.Response.WriteAsync(JsonSerializer.Serialize(new
        {
            responseId = requestId,
            modelVersion = model,
            candidates = new[]
            {
                new
                {
                    content = new { role = "model", parts },
                    finishReason = response.ToolCalls is { Count: > 0 } ? "FUNCTION_CALL" : "STOP",
                    index = 0,
                }
            },
            usageMetadata = new
            {
                promptTokenCount = response.TokenUsage?.InputTokens ?? 0,
                candidatesTokenCount = response.TokenUsage?.OutputTokens ?? 0,
                totalTokenCount = (response.TokenUsage?.InputTokens ?? 0) + (response.TokenUsage?.OutputTokens ?? 0),
            },
        }));
    }

    private static async Task StreamGeminiCompatibleAsync(
        HttpContext http,
        PrdAgent.Core.LlmGateway.ILlmGateway gateway,
        GatewayRequest request,
        string requestId,
        string? requestedModel,
        CancellationToken ct)
    {
        http.Response.Headers.ContentType = "text/event-stream";
        http.Response.Headers.CacheControl = "no-cache";
        http.Response.Headers["X-Accel-Buffering"] = "no";

        var model = requestedModel ?? "auto";
        // Gemini functionCall requires a complete arguments object. OpenAI/Claude
        // tool deltas may split JSON at any byte; buffer by call index until Done.
        var toolCalls = new SortedDictionary<int, JsonObject>();

        async Task WriteDataAsync(JsonObject data)
        {
            await http.Response.WriteAsync("data: " + data.ToJsonString() + "\n\n");
            await http.Response.Body.FlushAsync();
        }

        try
        {
            await foreach (var chunk in gateway.StreamAsync(request, ct))
            {
                if (chunk.Type == GatewayChunkType.Start && chunk.Resolution != null)
                {
                    ApplyFallbackResponseHeaders(http, requestedModel, chunk.Resolution);
                    model = chunk.Resolution.ActualModel ?? model;
                }
                else if ((chunk.Type == GatewayChunkType.Text || chunk.Type == GatewayChunkType.Thinking)
                         && !string.IsNullOrEmpty(chunk.Content))
                {
                    await WriteDataAsync(BuildGeminiResponseObject(
                        requestId,
                        model,
                        new JsonArray { new JsonObject { ["text"] = chunk.Content } },
                        null,
                        null));
                }
                else if (chunk.Type == GatewayChunkType.ToolCall && chunk.ToolCallDelta != null)
                {
                    foreach (var node in chunk.ToolCallDelta)
                    {
                        if (node is not JsonObject delta) continue;
                        var index = delta["index"]?.GetValue<int>() ?? 0;
                        if (!toolCalls.TryGetValue(index, out var call))
                        {
                            call = new JsonObject { ["function"] = new JsonObject { ["name"] = "", ["arguments"] = "" } };
                            toolCalls[index] = call;
                        }
                        var function = call["function"]!.AsObject();
                        if (delta["function"] is JsonObject fragment)
                        {
                            foreach (var key in new[] { "name", "arguments" })
                                if (fragment[key] is JsonValue value && value.TryGetValue<string>(out var text))
                                    function[key] = (function[key]?.GetValue<string>() ?? "") + text;
                        }
                    }
                }
                else if (chunk.Type == GatewayChunkType.Error)
                {
                    await WriteDataAsync(new JsonObject
                    {
                        ["error"] = new JsonObject
                        {
                            ["code"] = 502,
                            ["message"] = chunk.Error ?? "上游模型调用失败",
                            ["status"] = "UPSTREAM_ERROR",
                        },
                    });
                    return;
                }
                else if (chunk.Type == GatewayChunkType.Done)
                {
                    await WriteDataAsync(BuildGeminiResponseObject(
                        requestId,
                        model,
                        toolCalls.Count > 0
                            ? BuildGeminiParts(string.Empty, new JsonArray(toolCalls.Values.Select(c => (JsonNode)c).ToArray()))
                            : new JsonArray(),
                        toolCalls.Count > 0 ? "FUNCTION_CALL" : "STOP",
                        chunk.TokenUsage));
                    return;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // 客户端断开或写中断：保持 server-authority，不向网关传递取消。
        }
        catch (ObjectDisposedException)
        {
            // 响应已释放：静默停止。
        }
    }

    private static JsonObject BuildGeminiResponseObject(
        string requestId,
        string model,
        JsonArray parts,
        string? finishReason,
        GatewayTokenUsage? tokenUsage)
    {
        var candidate = new JsonObject
        {
            ["content"] = new JsonObject
            {
                ["role"] = "model",
                ["parts"] = parts,
            },
            ["index"] = 0,
        };
        if (!string.IsNullOrWhiteSpace(finishReason))
            candidate["finishReason"] = finishReason;

        var response = new JsonObject
        {
            ["responseId"] = requestId,
            ["modelVersion"] = model,
            ["candidates"] = new JsonArray { candidate },
        };

        if (tokenUsage is not null)
        {
            var promptTokens = tokenUsage.InputTokens;
            var candidatesTokens = tokenUsage.OutputTokens;
            response["usageMetadata"] = new JsonObject
            {
                ["promptTokenCount"] = promptTokens,
                ["candidatesTokenCount"] = candidatesTokens,
                ["totalTokenCount"] = promptTokens + candidatesTokens,
            };
        }

        return response;
    }

    private static JsonArray BuildGeminiParts(string text, JsonArray? toolCalls)
    {
        var parts = new JsonArray();
        if (!string.IsNullOrEmpty(text) || toolCalls is not { Count: > 0 })
        {
            parts.Add(new JsonObject
            {
                ["text"] = text,
            });
        }

        if (toolCalls is { Count: > 0 })
        {
            foreach (var node in toolCalls)
            {
                if (node is JsonObject toolCall)
                    parts.Add(ConvertOpenAiToolCallToGeminiFunctionCall(toolCall));
            }
        }

        return parts;
    }

    private static JsonObject ConvertOpenAiToolCallToGeminiFunctionCall(JsonObject toolCall)
    {
        var function = toolCall["function"] as JsonObject;
        var arguments = function is null ? "{}" : ReadString(function, "arguments") ?? "{}";
        return new JsonObject
        {
            ["functionCall"] = new JsonObject
            {
                ["name"] = function is null ? null : ReadString(function, "name"),
                ["args"] = ParseJsonObjectOrString(arguments),
            },
        };
    }

    // 把 GatewayRequestContext 转成 LlmRequestContext 并打开作用域。
    // LlmRequestContext 必填位置参数：RequestId / GroupId / SessionId / UserId / ViewRole /
    //   DocumentChars / DocumentHash / SystemPromptRedacted，随后是可选 RequestType / AppCallerCode。
    internal static IDisposable OpenContextScope(
        ILLMRequestContextAccessor accessor,
        GatewayRequestContext? ctx,
        string requestType,
        string appCallerCode)
    {
        return accessor.BeginScope(new LlmRequestContext(
            RequestId: ctx?.RequestId ?? Guid.NewGuid().ToString("N"),
            GroupId: ctx?.GroupId,
            SessionId: ctx?.SessionId,
            RunId: ctx?.RunId,
            UserId: ctx?.UserId,
            ViewRole: ctx?.ViewRole,
            DocumentChars: ctx?.DocumentChars,
            DocumentHash: ctx?.DocumentHash,
            SystemPromptRedacted: null,
            RequestType: requestType,
            AppCallerCode: appCallerCode,
            // S2：MAP 侧 http 模式已把传输标记随 body.Context 过线，透传进作用域，
            // 供 serving 端直连客户端（若有）读取；网关日志由 LlmGateway 直接读 request.Context 标注。
            GatewayTransport: ctx?.GatewayTransport,
            IsHealthProbe: ctx?.IsHealthProbe,
            TenantId: ctx?.TenantId,
            TeamId: ctx?.TeamId,
            ServiceKeyId: ctx?.ServiceKeyId,
            ClientCode: ctx?.ClientCode,
            Environment: ctx?.Environment,
            ServiceKeyPrefix: ctx?.ServiceKeyPrefix,
            LogicalRequestId: ctx?.LogicalRequestId,
            ProviderTaskId: ctx?.ProviderTaskId,
            TaskPermitId: ctx?.TaskPermitId,
            TaskLeaseRunId: ctx?.TaskLeaseRunId,
            TaskLeaseOwnerHash: ctx?.TaskLeaseOwnerHash,
            TaskLeaseFence: ctx?.TaskLeaseFence,
            ExecutionOrigin: ctx?.ExecutionOrigin,
            TriggerCredentialId: ctx?.TriggerCredentialId,
            SourceDeployment: ctx?.SourceDeployment,
            SourceTask: ctx?.SourceTask,
            TriggerActorUserId: ctx?.TriggerActorUserId,
            SourceSystem: ctx?.SourceSystem,
            AllowVersionFallback: ctx?.AllowVersionFallback == true,
            ForbidVersionFallback: ctx?.ForbidVersionFallback == true));
    }

    private static GatewayIngressRequest ToIngress(GatewayRequest request, string ingressProtocol, string sourceSystem)
    {
        var explicitModelPolicy = NormalizeModelPolicy(request.Context?.ModelPolicy);
        return new GatewayIngressRequest
        {
            RequestId = request.Context?.RequestId ?? Guid.NewGuid().ToString("N"),
            SourceSystem = request.Context?.SourceSystem ?? sourceSystem,
            IngressProtocol = request.Context?.IngressProtocol ?? ingressProtocol,
            AppCallerCode = request.AppCallerCode,
            AppCallerTitle = request.Context?.AppCallerTitle,
            RequestType = request.ModelType,
            ModelPolicy = explicitModelPolicy
                ?? (!string.IsNullOrWhiteSpace(request.PinnedPlatformId) || !string.IsNullOrWhiteSpace(request.PinnedModelId)
                ? "pinned"
                : string.IsNullOrWhiteSpace(request.GetEffectiveExpectedModel()) ? "auto" : "pinned"),
            ModelPoolId = request.Context?.ModelPoolId,
            ParameterPolicy = request.Context?.ParameterPolicy ?? "default-drop",
            ExpectedModel = string.Equals(explicitModelPolicy, "pool", StringComparison.OrdinalIgnoreCase)
                            && !string.IsNullOrWhiteSpace(request.Context?.ModelPoolId)
                ? request.Context.ModelPoolId
                : request.GetEffectiveExpectedModel(),
            PinnedPlatformId = request.PinnedPlatformId,
            PinnedModelId = request.PinnedModelId,
            RequestBody = request.GetEffectiveRequestBody(),
            DroppedParameters = request.Context?.DroppedParameters ?? new List<string>(),
            Context = request.Context,
        };
    }

    private static GatewayRequest ApplyIngressRouting(GatewayRequest request, GatewayIngressRequest ingress, bool stream)
    {
        var source = request.Context;
        return new GatewayRequest
        {
            AppCallerCode = request.AppCallerCode,
            ModelType = request.ModelType,
            ExpectedModel = ingress.ExpectedModel,
            PinnedPlatformId = ingress.PinnedPlatformId,
            PinnedModelId = ingress.PinnedModelId,
            RequestBody = request.RequestBody,
            RequestBodyRaw = request.RequestBodyRaw,
            Stream = stream,
            EnablePromptCache = request.EnablePromptCache,
            TimeoutSeconds = request.TimeoutSeconds,
            IncludeThinking = request.IncludeThinking,
            ForwardAvailableThinking = request.ForwardAvailableThinking,
            Context = new GatewayRequestContext
            {
                TenantId = ingress.Context?.TenantId,
                TeamId = ingress.Context?.TeamId,
                ServiceKeyId = ingress.Context?.ServiceKeyId,
                ClientCode = ingress.Context?.ClientCode,
                Environment = ingress.Context?.Environment,
                ServiceKeyPrefix = ingress.Context?.ServiceKeyPrefix,
                TaskPermitId = ingress.Context?.TaskPermitId,
                TaskLeaseRunId = ingress.Context?.TaskLeaseRunId,
                TaskLeaseOwnerHash = ingress.Context?.TaskLeaseOwnerHash,
                TaskLeaseFence = ingress.Context?.TaskLeaseFence,
                TriggerActorUserId = ingress.Context?.TriggerActorUserId,
                ExecutionOrigin = ingress.Context?.ExecutionOrigin,
                TriggerCredentialId = ingress.Context?.TriggerCredentialId,
                SourceDeployment = ingress.Context?.SourceDeployment,
                SourceTask = ingress.Context?.SourceTask,
                RequestId = source?.RequestId ?? ingress.RequestId,
                SessionId = source?.SessionId,
                RunId = ingress.Context?.RunId,
                LogicalRequestId = source?.LogicalRequestId,
                ProviderTaskId = source?.ProviderTaskId,
                GroupId = source?.GroupId,
                UserId = ingress.Context?.UserId,
                TaskBudgetScopeId = source?.TaskBudgetScopeId,
                ViewRole = source?.ViewRole,
                DocumentChars = source?.DocumentChars,
                DocumentHash = source?.DocumentHash,
                QuestionText = source?.QuestionText,
                SystemPromptChars = source?.SystemPromptChars,
                SystemPromptText = source?.SystemPromptText,
                PromptPolicyId = source?.PromptPolicyId,
                PromptPolicyVersion = source?.PromptPolicyVersion,
                PromptPolicyHash = source?.PromptPolicyHash,
                ImageReferences = source?.ImageReferences,
                GatewayTransport = GatewayTransports.Http,
                SourceSystem = ingress.SourceSystem,
                IngressProtocol = ingress.IngressProtocol,
                AppCallerTitle = ingress.AppCallerTitle,
                ModelPolicy = ingress.ModelPolicy,
                ModelPoolId = ingress.ModelPoolId,
                AllowVersionFallback = ingress.Context?.AllowVersionFallback,
                ForbidVersionFallback = ingress.Context?.ForbidVersionFallback,
                ParameterPolicy = ingress.ParameterPolicy,
                DroppedParameters = ingress.DroppedParameters,
                IsHealthProbe = ingress.Context?.IsHealthProbe,
            },
        };
    }

    private static GatewayRawRequest ApplyIngressRouting(GatewayRawRequest request, GatewayIngressRequest ingress)
    {
        var source = request.Context;
        return new GatewayRawRequest
        {
            CanonicalImageRequest = request.CanonicalImageRequest,
            RequiredLogicalModelPublicId = request.RequiredLogicalModelPublicId,
            RequiredOfferingId = request.RequiredOfferingId,
            AppCallerCode = request.AppCallerCode,
            ModelType = request.ModelType,
            EndpointPath = request.EndpointPath,
            ExpectedModel = ingress.ExpectedModel,
            PinnedPlatformId = ingress.PinnedPlatformId,
            PinnedModelId = ingress.PinnedModelId,
            RequestBody = request.RequestBody,
            IsMultipart = request.IsMultipart,
            MultipartFields = request.MultipartFields,
            MultipartFiles = request.MultipartFiles,
            MultipartFileRefs = request.MultipartFileRefs,
            HttpMethod = request.HttpMethod,
            ExtraHeaders = request.ExtraHeaders,
            TimeoutSeconds = request.TimeoutSeconds,
            ExpectBinaryResponse = request.ExpectBinaryResponse,
            Context = new GatewayRequestContext
            {
                TenantId = ingress.Context?.TenantId,
                TeamId = ingress.Context?.TeamId,
                ServiceKeyId = ingress.Context?.ServiceKeyId,
                ClientCode = ingress.Context?.ClientCode,
                Environment = ingress.Context?.Environment,
                ServiceKeyPrefix = ingress.Context?.ServiceKeyPrefix,
                TaskPermitId = ingress.Context?.TaskPermitId,
                TaskLeaseRunId = ingress.Context?.TaskLeaseRunId,
                TaskLeaseOwnerHash = ingress.Context?.TaskLeaseOwnerHash,
                TaskLeaseFence = ingress.Context?.TaskLeaseFence,
                TriggerActorUserId = ingress.Context?.TriggerActorUserId,
                ExecutionOrigin = ingress.Context?.ExecutionOrigin,
                TriggerCredentialId = ingress.Context?.TriggerCredentialId,
                SourceDeployment = ingress.Context?.SourceDeployment,
                SourceTask = ingress.Context?.SourceTask,
                RequestId = source?.RequestId ?? ingress.RequestId,
                SessionId = source?.SessionId,
                RunId = ingress.Context?.RunId,
                LogicalRequestId = source?.LogicalRequestId,
                ProviderTaskId = source?.ProviderTaskId,
                GroupId = source?.GroupId,
                UserId = ingress.Context?.UserId,
                TaskBudgetScopeId = source?.TaskBudgetScopeId,
                ViewRole = source?.ViewRole,
                DocumentChars = source?.DocumentChars,
                DocumentHash = source?.DocumentHash,
                QuestionText = source?.QuestionText,
                SystemPromptChars = source?.SystemPromptChars,
                SystemPromptText = source?.SystemPromptText,
                ImageReferences = source?.ImageReferences,
                GatewayTransport = GatewayTransports.Http,
                SourceSystem = ingress.SourceSystem,
                IngressProtocol = ingress.IngressProtocol,
                AppCallerTitle = ingress.AppCallerTitle,
                ModelPolicy = ingress.ModelPolicy,
                ModelPoolId = ingress.ModelPoolId,
                AllowVersionFallback = ingress.Context?.AllowVersionFallback,
                ForbidVersionFallback = ingress.Context?.ForbidVersionFallback,
                ParameterPolicy = ingress.ParameterPolicy,
                DroppedParameters = ingress.DroppedParameters,
                IsHealthProbe = ingress.Context?.IsHealthProbe,
            },
        };
    }

    private static GatewayRawRequest ApplyVerifiedRawRequestContext(
        HttpContext http,
        GatewayRawRequest request,
        GatewayIngressRequest ingress)
    {
        ingress.Context ??= new GatewayRequestContext { RequestId = ingress.RequestId };
        ingress.Context.TenantId = GetVerifiedTenantId(http);
        ingress.Context.TeamId = GetVerifiedTeamId(http);
        if (GetVerifiedRuntimeGrant(http) is not null)
        {
            ingress.Context.AllowVersionFallback = false;
            ingress.Context.ForbidVersionFallback = true;
        }
        else if (GatewayModelCatalogPolicy.IsAutoFallbackRequested(ResolveHeader(http, GatewayModelCatalogPolicy.FallbackHeaderName)))
            ingress.Context.AllowVersionFallback = true;
        return ApplyIngressRouting(request, ingress);
    }

    private static GatewayIngressRequest ToIngress(GatewayRawRequest request, string ingressProtocol, string sourceSystem)
    {
        var explicitModelPolicy = NormalizeModelPolicy(request.Context?.ModelPolicy);
        return new GatewayIngressRequest
        {
            RequestId = request.Context?.RequestId ?? Guid.NewGuid().ToString("N"),
            SourceSystem = request.Context?.SourceSystem ?? sourceSystem,
            IngressProtocol = request.Context?.IngressProtocol ?? ingressProtocol,
            AppCallerCode = request.AppCallerCode,
            AppCallerTitle = request.Context?.AppCallerTitle,
            RequestType = request.ModelType,
            ModelPolicy = explicitModelPolicy
                ?? (!string.IsNullOrWhiteSpace(request.PinnedPlatformId) || !string.IsNullOrWhiteSpace(request.PinnedModelId)
                ? "pinned"
                : string.IsNullOrWhiteSpace(request.ExpectedModel) ? "auto" : "pinned"),
            ModelPoolId = request.Context?.ModelPoolId,
            ParameterPolicy = request.Context?.ParameterPolicy ?? "default-drop",
            ExpectedModel = string.Equals(explicitModelPolicy, "pool", StringComparison.OrdinalIgnoreCase)
                            && !string.IsNullOrWhiteSpace(request.Context?.ModelPoolId)
                ? request.Context.ModelPoolId
                : request.ExpectedModel,
            PinnedPlatformId = request.PinnedPlatformId,
            PinnedModelId = request.PinnedModelId,
            RequestBody = request.RequestBody ?? new JsonObject(),
            DroppedParameters = request.Context?.DroppedParameters ?? new List<string>(),
            Context = request.Context,
        };
    }

    private static async Task<bool> RecordDiscoveredAppCallerAsync(
        IServiceProvider services,
        GatewayIngressRequest ingress,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(ingress.AppCallerCode) || string.IsNullOrWhiteSpace(ingress.RequestType))
            return true;

        var gatewayData = services.GetService<LlmGatewayDataContext>();
        if (gatewayData == null)
            return true;

        var collection = gatewayData.Database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers");
        var appCallerCode = GatewayAppCallerIdentity.NormalizePart(ingress.AppCallerCode);
        var requestType = GatewayAppCallerIdentity.NormalizePart(ingress.RequestType);
        var now = DateTime.UtcNow;
        var modelPolicy = string.IsNullOrWhiteSpace(ingress.ModelPolicy) ? "auto" : ingress.ModelPolicy.Trim().ToLowerInvariant();
        var modelPoolId = string.IsNullOrWhiteSpace(ingress.ModelPoolId) ? null : ingress.ModelPoolId.Trim();
        var parameterPolicy = string.IsNullOrWhiteSpace(ingress.ParameterPolicy) ? "default-drop" : ingress.ParameterPolicy.Trim().ToLowerInvariant();
        var ingressProtocol = NormalizeIngressProtocol(ingress.IngressProtocol);
        var requestId = NormalizeOptionalTraceId(ingress.Context?.RequestId) ?? NormalizeOptionalTraceId(ingress.RequestId);
        var sessionId = NormalizeOptionalTraceId(ingress.Context?.SessionId);
        var runId = NormalizeOptionalTraceId(ingress.Context?.RunId);
        var tenantId = ingress.Context?.TenantId;
        if (string.IsNullOrWhiteSpace(tenantId)) return false;
        var identityFilter = Builders<GatewayAppCallerRecord>.Filter.And(
            Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.TenantId, tenantId),
            Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.AppCallerCode, appCallerCode),
            Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.RequestType, requestType));
        var requestedTeamId = ingress.Context?.TeamId;
        var writeFilter = string.IsNullOrWhiteSpace(requestedTeamId)
            ? identityFilter
            : Builders<GatewayAppCallerRecord>.Filter.And(
                identityFilter,
                Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.TeamId, requestedTeamId));
        var updates = new List<UpdateDefinition<GatewayAppCallerRecord>>
        {
            Builders<GatewayAppCallerRecord>.Update
            .SetOnInsert(x => x.Id, Guid.NewGuid().ToString("N"))
            .SetOnInsert(x => x.TenantId, tenantId)
            .SetOnInsert(x => x.TeamId, ingress.Context?.TeamId)
            .SetOnInsert(x => x.AppCallerCode, appCallerCode)
            .SetOnInsert(x => x.RequestType, requestType)
            .SetOnInsert(x => x.Status, "discovered")
            .SetOnInsert(x => x.ModelPolicy, modelPolicy)
            .SetOnInsert(x => x.ParameterPolicy, parameterPolicy)
            .SetOnInsert(x => x.FirstSeenAt, now)
            .SetOnInsert(x => x.CreatedAt, now)
            .Set(x => x.SourceSystem, string.IsNullOrWhiteSpace(ingress.SourceSystem) ? "external" : ingress.SourceSystem)
            .Set(x => x.IngressProtocol, ingressProtocol)
            .AddToSet(x => x.ObservedIngressProtocols, ingressProtocol)
            .Set(x => x.LastObservedModelPolicy, modelPolicy)
            .Set(x => x.LastObservedModelPoolId, modelPoolId)
            .Set(x => x.LastObservedParameterPolicy, parameterPolicy)
            .Set(x => x.LastObservedRequestId, requestId)
            .Set(x => x.LastObservedSessionId, sessionId)
            .Set(x => x.LastObservedRunId, runId)
            .Set(x => x.LastSeenAt, now)
            .Set(x => x.UpdatedAt, now)
            .Inc(x => x.TotalSeen, 1)
            .AddToSet(x => x.ObservedModelPolicies, modelPolicy)
            .AddToSet(x => x.ObservedParameterPolicies, parameterPolicy)
        };
        var reportedTitle = ingress.AppCallerTitle?.Trim();
        // 无标题的观测只在新建记录时填入编号，保留已经登记的名称。
        updates.Add(!string.IsNullOrEmpty(reportedTitle)
            && !string.Equals(reportedTitle, appCallerCode, StringComparison.OrdinalIgnoreCase)
            ? Builders<GatewayAppCallerRecord>.Update.Set(x => x.Title, reportedTitle)
            : Builders<GatewayAppCallerRecord>.Update.SetOnInsert(x => x.Title, appCallerCode));
        if (modelPoolId is not null)
        {
            updates.Add(Builders<GatewayAppCallerRecord>.Update.SetOnInsert(x => x.ModelPoolId, modelPoolId));
            updates.Add(Builders<GatewayAppCallerRecord>.Update.AddToSet(x => x.ObservedModelPoolIds, modelPoolId));
        }
        var update = Builders<GatewayAppCallerRecord>.Update.Combine(updates);

        try
        {
            await collection.UpdateOneAsync(writeFilter, update, new UpdateOptions
            {
                IsUpsert = true,
                Collation = GatewayAppCallerIdentity.Collation,
            }, ct);
        }
        catch
        {
            if (string.IsNullOrWhiteSpace(requestedTeamId))
                return true;
        }

        if (string.IsNullOrWhiteSpace(requestedTeamId))
            return true;

        GatewayAppCallerRecord? claimed;
        try
        {
            claimed = await collection.Find(identityFilter, new FindOptions { Collation = GatewayAppCallerIdentity.Collation })
                .FirstOrDefaultAsync(ct);
        }
        catch
        {
            return false;
        }
        if (claimed is not null && string.Equals(claimed.TeamId, requestedTeamId, StringComparison.Ordinal))
            return true;

        try
        {
            await gatewayData.Database.GetCollection<BsonDocument>("llmgw_operation_audits").InsertOneAsync(
                new BsonDocument
                {
                    { "_id", Guid.NewGuid().ToString("N") },
                    { "TenantId", tenantId },
                    { "TeamId", requestedTeamId },
                    { "Action", "app_caller.team_ownership_denied" },
                    { "TargetType", "llmgw_app_caller" },
                    { "TargetId", claimed?.Id ?? string.Empty },
                    { "TargetName", appCallerCode },
                    { "Success", false },
                    { "Reason", "team-ownership-mismatch" },
                    { "Changes", new BsonDocument
                        {
                            { "requestedTeamId", requestedTeamId },
                            { "ownerTeamId", string.IsNullOrWhiteSpace(claimed?.TeamId) ? BsonNull.Value : claimed.TeamId },
                            { "requestType", requestType },
                        }
                    },
                    { "CreatedAt", DateTime.UtcNow },
                }, cancellationToken: ct);
        }
        catch
        {
            // 拒绝结果保持 fail-closed；审计存储异常不能放行跨团队请求。
        }
        return false;
    }

    private static async Task<bool> CanPreviewAppCallerForTeamAsync(
        IServiceProvider services,
        GatewayIngressRequest ingress,
        CancellationToken ct)
    {
        var requestedTeamId = ingress.Context?.TeamId;
        if (string.IsNullOrWhiteSpace(requestedTeamId)
            || string.IsNullOrWhiteSpace(ingress.AppCallerCode)
            || string.IsNullOrWhiteSpace(ingress.RequestType))
        {
            return true;
        }

        var gatewayData = services.GetService<LlmGatewayDataContext>();
        if (gatewayData is null) return true;
        var tenantId = ingress.Context?.TenantId;
        if (string.IsNullOrWhiteSpace(tenantId)) return false;

        var identityFilter = Builders<GatewayAppCallerRecord>.Filter.And(
            Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.TenantId, tenantId),
            Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.AppCallerCode, GatewayAppCallerIdentity.NormalizePart(ingress.AppCallerCode)),
            Builders<GatewayAppCallerRecord>.Filter.Eq(x => x.RequestType, GatewayAppCallerIdentity.NormalizePart(ingress.RequestType)));
        try
        {
            var registered = await gatewayData.Database
                .GetCollection<GatewayAppCallerRecord>("llmgw_app_callers")
                .Find(identityFilter, new FindOptions { Collation = GatewayAppCallerIdentity.Collation })
                .FirstOrDefaultAsync(ct);
            return registered is null || string.Equals(registered.TeamId, requestedTeamId, StringComparison.Ordinal);
        }
        catch
        {
            // 团队范围无法被权威存储证明时保持 fail-closed，避免 route:read 泄漏其他团队的路由元数据。
            return false;
        }
    }

    private static string? NormalizeOptionalTraceId(string? value)
    {
        var trimmed = value?.Trim();
        return string.IsNullOrWhiteSpace(trimmed) ? null : trimmed;
    }

    private static IResult GatewayResponseResult(GatewayResponse value, JsonSerializerOptions jsonOpts)
        => Results.Json(value, jsonOpts, statusCode: NormalizeGatewayStatusCode(value.Success, value.StatusCode));

    private static IResult JsonContentResult(GatewayRawResponse value, JsonSerializerOptions jsonOpts)
        => Results.Content(
            JsonSerializer.Serialize(value, jsonOpts),
            "application/json",
            statusCode: NormalizeGatewayStatusCode(value.Success, value.StatusCode));

    private static int NormalizeGatewayStatusCode(bool success, int statusCode)
        => statusCode is >= 200 and <= 599
            ? statusCode
            : success ? StatusCodes.Status200OK : StatusCodes.Status500InternalServerError;

    private static async Task<RehydrateResult> RehydrateMultipartFileRefsAsync(
        GatewayRawRequest request,
        IAssetStorage? storage,
        LlmGatewayDataContext? data,
        string tenantId,
        bool requireTenantManifest,
        CancellationToken ct)
    {
        if (!request.IsMultipart
            || request.MultipartFileRefs is not { Count: > 0 }
            || request.MultipartFiles is { Count: > 0 })
        {
            return RehydrateResult.Ok(request, multipartRefOwnershipEstablished: false);
        }

        if (storage == null)
        {
            return RehydrateResult.Fail(
                "MULTIPART_STORAGE_UNAVAILABLE",
                "serving 未注册 IAssetStorage，无法按 MultipartFileRefs rehydrate 文件。");
        }

        var manifests = data?.Database.GetCollection<GatewayMultipartObjectRecord>("llmgw_multipart_objects");
        if (requireTenantManifest && manifests is null)
        {
            return RehydrateResult.Fail(
                "MULTIPART_MANIFEST_UNAVAILABLE",
                "serving 未注册 multipart manifest 数据源，拒绝处理 tenant-scoped 文件引用。",
                503);
        }

        var files = new Dictionary<string, (string FileName, byte[] Content, string MimeType)>(StringComparer.Ordinal);
        foreach (var (fieldName, fileRef) in request.MultipartFileRefs)
        {
            if (string.IsNullOrWhiteSpace(fileRef.RefKey))
            {
                return RehydrateResult.Fail("MULTIPART_REF_INVALID", $"multipart 字段 {fieldName} 缺少 RefKey。", 400);
            }

            GatewayMultipartObjectRecord? manifest = null;
            if (manifests is not null)
            {
                manifest = await manifests.Find(x =>
                        x.TenantId == tenantId
                        && x.RefKey == fileRef.RefKey
                        && x.Status != "deleted"
                        && x.ExpiresAt > DateTime.UtcNow)
                    .FirstOrDefaultAsync(ct);
                if (manifest is null)
                {
                    return RehydrateResult.Fail(
                        "MULTIPART_REF_NOT_FOUND",
                        $"multipart 字段 {fieldName} 引用的对象不存在。",
                        404);
                }
            }

            var bytes = await storage.TryDownloadBytesAsync(fileRef.RefKey, ct);
            if (bytes == null)
            {
                return RehydrateResult.Fail("MULTIPART_REF_NOT_FOUND", $"multipart 字段 {fieldName} 引用的对象不存在。", 404);
            }

            if (fileRef.SizeBytes > 0 && bytes.LongLength != fileRef.SizeBytes)
            {
                return RehydrateResult.Fail(
                    "MULTIPART_REF_SIZE_MISMATCH",
                    $"multipart 字段 {fieldName} 文件大小不一致：ref={fileRef.SizeBytes}, actual={bytes.LongLength}。",
                    400);
            }

            var actualSha = Sha256Hex(bytes);
            if (manifest is not null
                && ((manifest.SizeBytes > 0 && bytes.LongLength != manifest.SizeBytes)
                    || (!string.IsNullOrWhiteSpace(manifest.Sha256)
                        && !string.Equals(actualSha, manifest.Sha256, StringComparison.OrdinalIgnoreCase))))
            {
                return RehydrateResult.Fail(
                    "MULTIPART_MANIFEST_MISMATCH",
                    $"multipart 字段 {fieldName} 与 tenant manifest 不一致。",
                    400);
            }
            if (!string.IsNullOrWhiteSpace(fileRef.Sha256)
                && !string.Equals(actualSha, fileRef.Sha256, StringComparison.OrdinalIgnoreCase))
            {
                return RehydrateResult.Fail(
                    "MULTIPART_REF_HASH_MISMATCH",
                    $"multipart 字段 {fieldName} 文件 hash 不一致。",
                    400);
            }

            var fileName = string.IsNullOrWhiteSpace(fileRef.FileName)
                ? $"{fieldName}.bin"
                : Path.GetFileName(fileRef.FileName);
            var mime = string.IsNullOrWhiteSpace(fileRef.MimeType)
                ? "application/octet-stream"
                : fileRef.MimeType;
            files[fieldName] = (fileName, bytes, mime);
        }

        var hydrated = new GatewayRawRequest
        {
            CanonicalImageRequest = request.CanonicalImageRequest,
            RequiredLogicalModelPublicId = request.RequiredLogicalModelPublicId,
            RequiredOfferingId = request.RequiredOfferingId,
            AppCallerCode = request.AppCallerCode,
            ModelType = request.ModelType,
            EndpointPath = request.EndpointPath,
            ExpectedModel = request.ExpectedModel,
            PinnedPlatformId = request.PinnedPlatformId,
            PinnedModelId = request.PinnedModelId,
            RequestBody = request.RequestBody,
            IsMultipart = request.IsMultipart,
            MultipartFields = request.MultipartFields,
            MultipartFiles = files,
            MultipartFileRefs = request.MultipartFileRefs,
            HttpMethod = request.HttpMethod,
            ExtraHeaders = request.ExtraHeaders,
            TimeoutSeconds = request.TimeoutSeconds,
            ExpectBinaryResponse = request.ExpectBinaryResponse,
            Context = request.Context,
        };

        return RehydrateResult.Ok(hydrated, multipartRefOwnershipEstablished: manifests is not null);
    }

    private static async Task CleanupMultipartRefsAsync(
        GatewayRawRequest request,
        IAssetStorage? storage,
        LlmGatewayDataContext? data,
        IConfiguration? configuration,
        string tenantId,
        bool requestSucceeded)
    {
        if (storage == null || request.MultipartFileRefs is not { Count: > 0 }) return;
        var manifests = data?.Database.GetCollection<GatewayMultipartObjectRecord>("llmgw_multipart_objects");
        if (string.IsNullOrWhiteSpace(tenantId)) return;
        foreach (var fileRef in request.MultipartFileRefs.Values)
        {
            if (string.IsNullOrWhiteSpace(fileRef.RefKey)) continue;
            try
            {
                await storage.DeleteByKeyAsync(fileRef.RefKey, CancellationToken.None);
                if (manifests is not null)
                {
                    await manifests.UpdateOneAsync(
                        x => x.TenantId == tenantId && x.RefKey == fileRef.RefKey,
                        Builders<GatewayMultipartObjectRecord>.Update
                            .Set(x => x.Status, "deleted")
                            .Set(x => x.DeletedAt, DateTime.UtcNow)
                            .Set(x => x.UpdatedAt, DateTime.UtcNow),
                        cancellationToken: CancellationToken.None);
                }
            }
            catch (Exception ex)
            {
                if (manifests is not null)
                {
                    var retentionHours = requestSucceeded
                        ? Math.Max(1, configuration?.GetValue("LlmGateway:Retention:SuccessfulMultipartHours", 24) ?? 24)
                        : Math.Max(1, configuration?.GetValue("LlmGateway:Retention:FailedMultipartHours", 72) ?? 72);
                    await manifests.UpdateOneAsync(
                        x => x.TenantId == tenantId && x.RefKey == fileRef.RefKey,
                        Builders<GatewayMultipartObjectRecord>.Update
                            .Set(x => x.Status, "cleanup-pending")
                            .Set(x => x.Detail, ex.GetType().Name)
                            .Set(x => x.UpdatedAt, DateTime.UtcNow)
                            .Set(x => x.ExpiresAt, DateTime.UtcNow.AddHours(retentionHours)),
                        cancellationToken: CancellationToken.None);
                }
            }
        }
    }

    private static string Sha256Hex(byte[] bytes)
    {
        using var sha = SHA256.Create();
        return Convert.ToHexString(sha.ComputeHash(bytes)).ToLowerInvariant();
    }

    private static bool IsDuplicateKeyError(MongoException ex)
        => ex is MongoWriteException { WriteError.Category: ServerErrorCategory.DuplicateKey }
           || ex is MongoCommandException { Code: 11000 or 11001 or 12582 };

    private static async Task WriteRejectedGatewayRequestLogAsync(
        HttpContext http,
        GatewayKeyAuthorization authorization,
        GatewayAuthorizationInputs inputs,
        string path,
        CancellationToken ct,
        int? statusCode = null,
        string? errorCode = null)
    {
        if (string.IsNullOrWhiteSpace(authorization.TenantId)
            || string.IsNullOrWhiteSpace(authorization.KeyId))
        {
            return;
        }

        var data = http.RequestServices.GetService<LlmGatewayDataContext>();
        if (data is null) return;
        var now = DateTime.UtcNow;
        var requestId = TrackGatewayRequestId(http);
        var taskPermit = http.Items[GatewayTaskAdmission.HttpContextPermitKey] as GatewayTaskPermitRecord;
        try
        {
            var logs = data.Database.GetCollection<BsonDocument>("llmrequestlogs");
            await logs.InsertOneAsync(
                new BsonDocument
                {
                    { "_id", Guid.NewGuid().ToString() },
                    { "TenantId", authorization.TenantId },
                    { "TeamId", string.IsNullOrWhiteSpace(authorization.TeamId) ? BsonNull.Value : authorization.TeamId },
                    { "ServiceKeyId", authorization.KeyId },
                    { "ClientCode", string.IsNullOrWhiteSpace(authorization.ClientCode) ? BsonNull.Value : authorization.ClientCode },
                    { "Environment", string.IsNullOrWhiteSpace(authorization.Environment) ? BsonNull.Value : authorization.Environment },
                    { "ServiceKeyPrefix", string.IsNullOrWhiteSpace(authorization.KeyPrefixSnapshot) ? BsonNull.Value : authorization.KeyPrefixSnapshot },
                    { "RequestId", requestId },
                    { "TaskPermitId", taskPermit?.Id is { } permitId ? permitId : BsonNull.Value },
                    { "ExecutionOrigin", taskPermit?.Origin ?? TaskExecutionOrigins.Agent },
                    { "TriggerCredentialId", taskPermit?.TriggerCredentialId ?? authorization.KeyId },
                    { "SourceDeployment", taskPermit?.SourceDeployment is { } deployment ? deployment : BsonNull.Value },
                    { "SourceTask", taskPermit?.SourceTask ?? "service:" + authorization.KeyId },
                    { "TriggerActorUserId", taskPermit?.ActorUserId is { } actor ? actor : BsonNull.Value },
                    { "UserId", http.Items[GatewayTaskAdmission.HttpContextSubjectKey] is string subject ? subject : BsonNull.Value },
                    { "AppCallerCode", inputs.AppCallerCode },
                    { "SourceSystem", inputs.SourceSystem },
                    { "IngressProtocol", inputs.IngressProtocol },
                    { "Provider", "gateway-auth" },
                    { "Model", string.Empty },
                    { "Path", path },
                    { "HttpMethod", http.Request.Method },
                    { "RequestBodyRedacted", "{}" },
                    { "Status", "failed" },
                    { "StatusCode", statusCode ?? authorization.StatusCode },
                    { "Error", errorCode ?? authorization.ErrorCode },
                    { "StartedAt", now },
                    { "EndedAt", now },
                    { "DurationMs", 0L },
                },
                cancellationToken: ct);
        }
        catch (Exception ex)
        {
            http.RequestServices.GetService<ILoggerFactory>()?
                .CreateLogger("GatewayRejectedRequestLog")
                .LogWarning(ex, "写入已识别 service key 的拒绝请求日志失败。RequestId={RequestId}", requestId);
        }
    }

    private sealed record RehydrateResult(
        bool Success,
        GatewayRawRequest? Request,
        GatewayRawResponse? Error,
        bool MultipartRefOwnershipEstablished)
    {
        public static RehydrateResult Ok(GatewayRawRequest request, bool multipartRefOwnershipEstablished)
            => new(true, request, null, multipartRefOwnershipEstablished);

        public static RehydrateResult Fail(string code, string message, int statusCode = 500)
            => new(false, null, GatewayRawResponse.Fail(code, message, statusCode), false);
    }

    private sealed record GatewayAuthorizationInputs(
        string SourceSystem,
        string AppCallerCode,
        string IngressProtocol,
        string RequiredScope,
        string? ErrorCode = null,
        string? ErrorDetail = null,
        bool AllowSingleAppCallerInference = false);

    private sealed record AppCallerStatusDecision(
        bool Rejected,
        string AppCallerCode,
        string RequestType,
        string Status)
    {
        public static AppCallerStatusDecision Allow(string appCallerCode, string requestType, string status)
            => new(false, appCallerCode, requestType, status);

        public static AppCallerStatusDecision Reject(string appCallerCode, string requestType, string status)
            => new(true, appCallerCode, requestType, status);
    }

    private sealed record AppCallerRateLimitDecision(
        bool Rejected,
        string AppCallerCode,
        string RequestType,
        int LimitPerMinute,
        long Count,
        DateTime WindowStart)
    {
        public static AppCallerRateLimitDecision Allow(
            string appCallerCode,
            string requestType,
            int limitPerMinute = 0,
            long count = 0,
            DateTime? windowStart = null)
            => new(false, appCallerCode, requestType, limitPerMinute, count, windowStart ?? DateTime.UtcNow);

        public static AppCallerRateLimitDecision Reject(
            string appCallerCode,
            string requestType,
            int limitPerMinute,
            long count,
            DateTime windowStart)
            => new(true, appCallerCode, requestType, limitPerMinute, count, windowStart);
    }

    private sealed record TenantRateLimitDecision(
        bool Rejected,
        string TenantId,
        int LimitPerMinute,
        long Count,
        DateTime WindowStart)
    {
        public static TenantRateLimitDecision Allow(
            string tenantId,
            int limitPerMinute = 0,
            long count = 0,
            DateTime? windowStart = null)
            => new(false, tenantId, limitPerMinute, count, windowStart ?? DateTime.UtcNow);

        public static TenantRateLimitDecision Reject(
            string tenantId,
            int limitPerMinute,
            long count,
            DateTime windowStart)
            => new(true, tenantId, limitPerMinute, count, windowStart);
    }

    private sealed record AppCallerBudgetDecision(
        bool Rejected,
        string AppCallerCode,
        string RequestType,
        decimal MonthlyBudgetUsd,
        decimal MonthSpendUsd,
        bool HasCostEvidence,
        DateTime MonthStart,
        string ErrorCode,
        string Scope)
    {
        public static AppCallerBudgetDecision Allow(
            string appCallerCode,
            string requestType,
            decimal monthlyBudgetUsd,
            decimal monthSpendUsd,
            bool hasCostEvidence,
            DateTime? monthStart = null,
            string scope = "app-caller")
            => new(false, appCallerCode, requestType, monthlyBudgetUsd, monthSpendUsd, hasCostEvidence, monthStart ?? DateTime.UtcNow, string.Empty, scope);

        public static AppCallerBudgetDecision Reject(
            string appCallerCode,
            string requestType,
            decimal monthlyBudgetUsd,
            decimal monthSpendUsd,
            DateTime monthStart,
            string errorCode = "APP_CALLER_MONTHLY_BUDGET_EXCEEDED",
            string scope = "app-caller")
            => new(true, appCallerCode, requestType, monthlyBudgetUsd, monthSpendUsd, true, monthStart, errorCode, scope);
    }

    private sealed record AppCallerGovernanceDecision(
        AppCallerStatusDecision Status,
        TenantRateLimitDecision TenantRateLimit,
        AppCallerRateLimitDecision RateLimit,
        AppCallerBudgetDecision Budget,
        GatewayMinimumProtectionDecision? MinimumProtection = null)
    {
        public static AppCallerGovernanceDecision Allow(string appCallerCode, string requestType)
            => new(
                AppCallerStatusDecision.Allow(appCallerCode, requestType, "discovered"),
                TenantRateLimitDecision.Allow(string.Empty),
                AppCallerRateLimitDecision.Allow(appCallerCode, requestType),
                AppCallerBudgetDecision.Allow(appCallerCode, requestType, 0, 0, hasCostEvidence: false));

        public static AppCallerGovernanceDecision RejectTenantUnavailable(string appCallerCode, string requestType)
            => new(
                AppCallerStatusDecision.Allow(appCallerCode, requestType, "unknown"),
                TenantRateLimitDecision.Allow(string.Empty),
                AppCallerRateLimitDecision.Allow(appCallerCode, requestType),
                AppCallerBudgetDecision.Reject(appCallerCode, requestType, 0, 0, DateTime.UtcNow, "TENANT_CONTEXT_UNAVAILABLE"));

        public static AppCallerGovernanceDecision RejectTenantGovernanceUnavailable(string tenantId, string appCallerCode, string requestType)
            => new(
                AppCallerStatusDecision.Allow(appCallerCode, requestType, "unknown"),
                TenantRateLimitDecision.Allow(tenantId),
                AppCallerRateLimitDecision.Allow(appCallerCode, requestType),
                AppCallerBudgetDecision.Reject(appCallerCode, requestType, 0, 0, DateTime.UtcNow, "TENANT_GOVERNANCE_UNAVAILABLE", "tenant"));
    }
}

internal sealed record GatewaySpecializedAdmission(
    string RequestId,
    GatewayIngressRequest Ingress,
    GatewayKeyAuthorization Authorization);

public sealed record RouteSelfTestResponse(
    string Status,
    string Mode,
    bool UpstreamCalled,
    int Total,
    int Passed,
    IReadOnlyList<RouteSelfTestCaseResult> Cases);

public sealed record RouteSelfTestCaseResult(
    string Name,
    bool Passed,
    string? SourceSystem,
    string? IngressProtocol,
    string AppCallerCode,
    string RequestType,
    string? ModelPolicy,
    string? ModelPoolId,
    string? ExpectedModel,
    string? PinnedPlatformId,
    string? PinnedModelId,
    string? ParameterPolicy,
    IReadOnlyList<string> DroppedParameters,
    IReadOnlyList<RouteSelfTestAssertion> Assertions);

public sealed record RouteSelfTestAssertion(string Name, bool Passed);

// /gw/v1/resolve 的请求体 DTO（PascalCase）。
public sealed record ResolveRequestDto(
    string AppCallerCode,
    string ModelType,
    string? ExpectedModel,
    string? PinnedPlatformId,
    string? PinnedModelId,
    string? ModelPolicy = null,
    string? ModelPoolId = null,
    GatewayRequestContext? Context = null,
    string? OfferingId = null,
    bool ReadOnlyMetadata = false);

// /gw/v1/client-stream 的请求体 DTO（PascalCase）。Messages 用 Core 的 LLMMessage，
// 与 MAP 侧 HttpLlmClient 序列化口径一致。
public sealed record ClientStreamRequestDto(
    string AppCallerCode,
    string ModelType,
    int MaxTokens,
    double Temperature,
    bool IncludeThinking,
    string? ExpectedModel,
    string? PinnedPlatformId,
    string? PinnedModelId,
    string SystemPrompt,
    List<PrdAgent.Core.Interfaces.LLMMessage> Messages,
    bool EnablePromptCache,
    GatewayRequestContext? Context = null);
