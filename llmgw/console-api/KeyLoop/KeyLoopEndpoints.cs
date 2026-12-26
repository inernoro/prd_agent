using System.Text.Json;
using MongoDB.Driver;
using PrdAgent.LlmGw.Models;

namespace PrdAgent.LlmGw.KeyLoop;

/// <summary>
/// 上游密钥闭环（B1–B7、B9）依赖注入注册与 Minimal API 端点映射。
/// </summary>
public static class KeyLoopEndpoints
{
    public static IServiceCollection AddKeyLoop(
        this IServiceCollection services,
        IMongoDatabase gatewayDatabase,
        IMongoDatabase mapDatabase,
        IConfiguration configuration,
        string internalTenantId)
    {
        services.AddSingleton(sp => new UpstreamTestInvoker(
            gatewayDatabase,
            configuration,
            internalTenantId,
            sp.GetRequiredService<ILogger<UpstreamTestInvoker>>()));

        services.AddSingleton(sp => new KeyLoopService(
            gatewayDatabase,
            mapDatabase,
            configuration,
            internalTenantId,
            sp.GetRequiredService<UpstreamTestInvoker>(),
            sp.GetRequiredService<ILogger<KeyLoopService>>()));

        services.AddHostedService<KeyRotationTestWorker>();
        services.AddHostedService<KeyVerificationScheduleWorker>();
        return services;
    }

    public static void MapKeyLoopEndpoints(this WebApplication app, JsonSerializerOptions jsonOptions)
    {
        async Task<IResult> ExecuteAsync<T>(Func<Task<T>> action)
        {
            try
            {
                var data = await action();
                return Results.Json(ApiEnvelope<T>.Ok(data), jsonOptions);
            }
            catch (KeyLoopException ex)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail(ex.Code, ex.Message),
                    jsonOptions,
                    statusCode: ex.Status);
            }
        }

        static async Task<T?> ReadOptionalJsonAsync<T>(HttpContext http, JsonSerializerOptions jsonOptions) where T : class
        {
            if (http.Request.ContentLength is 0)
                return null;

            using var reader = new StreamReader(http.Request.Body, leaveOpen: true);
            var raw = await reader.ReadToEndAsync(http.RequestAborted);
            if (string.IsNullOrWhiteSpace(raw))
                return null;

            try
            {
                return JsonSerializer.Deserialize<T>(raw, jsonOptions);
            }
            catch (JsonException)
            {
                throw new KeyLoopException("INVALID_JSON", "请求体 JSON 格式不正确，请检查参数后重试。", 400);
            }
        }

        // ── B1 + B6 + B7 + B9 只读概览与型号变更审计 ──
        app.MapGet("/gw/key-loop/providers", (HttpContext http, KeyLoopService service) =>
                ExecuteAsync(() => service.GetProviderKeyOverviewAsync(http, http.RequestAborted)))
            .RequireAuthorization("LogsRead");

        app.MapPost("/gw/key-loop/providers/verify", (HttpContext http, KeyLoopService service) =>
                ExecuteAsync(async () =>
                {
                    var body = await ReadOptionalJsonAsync<VerifyProvidersRequestDto>(http, jsonOptions);
                    return await service.VerifyProvidersNowAsync(http, body, http.RequestAborted);
                }))
            .RequireAuthorization("ConfigWrite");

        app.MapGet("/gw/key-loop/models", (HttpContext http, KeyLoopService service) =>
                ExecuteAsync(() => service.GetModelKeyUsageAsync(http, http.RequestAborted)))
            .RequireAuthorization("LogsRead");

        app.MapGet("/gw/key-loop/exchanges", (HttpContext http, KeyLoopService service) =>
                ExecuteAsync(() => service.GetExchangeKeyOverviewAsync(http, http.RequestAborted)))
            .RequireAuthorization("LogsRead");

        app.MapGet("/gw/key-loop/models/{id}/changes", (HttpContext http, string id, KeyLoopService service) =>
                ExecuteAsync(() => service.GetModelChangesAsync(http, id, http.RequestAborted)))
            .RequireAuthorization("LogsRead");

        // ── 第三方响应脱敏证据查询（external-response-audit 契约） ──
        app.MapGet("/gw/key-loop/evidence", (
                HttpContext http,
                string? correlationId,
                string? requestId,
                int? limit,
                KeyLoopService service) =>
                ExecuteAsync(() => service.GetEvidenceAsync(http, correlationId, requestId, limit, http.RequestAborted)))
            .RequireAuthorization("ConfigWrite");

        // ── B2 保存前四步验证（只验证不保存） ──
        app.MapPost("/gw/platforms/{id}/api-key/check", (HttpContext http, string id, KeyLoopService service) =>
                ExecuteAsync(async () =>
                {
                    var body = await ReadOptionalJsonAsync<KeyCheckRequestDto>(http, jsonOptions);
                    return await service.CheckApiKeyAsync(http, "platform", id, body, http.RequestAborted);
                }))
            .RequireAuthorization("ConfigWrite");

        app.MapPost("/gw/models/{id}/api-key/check", (HttpContext http, string id, KeyLoopService service) =>
                ExecuteAsync(async () =>
                {
                    var body = await ReadOptionalJsonAsync<KeyCheckRequestDto>(http, jsonOptions);
                    return await service.CheckApiKeyAsync(http, "model", id, body, http.RequestAborted);
                }))
            .RequireAuthorization("ConfigWrite");

        app.MapPost("/gw/exchanges/{id}/api-key/check", (HttpContext http, string id, KeyLoopService service) =>
                ExecuteAsync(async () =>
                {
                    var body = await ReadOptionalJsonAsync<KeyCheckRequestDto>(http, jsonOptions);
                    return await service.CheckApiKeyAsync(http, "exchange", id, body, http.RequestAborted);
                }))
            .RequireAuthorization("ConfigWrite");

        // ── B3 替换后自动测试任务与手动触发 ──
        app.MapGet("/gw/key-rotation-tests/{id}", (HttpContext http, string id, KeyLoopService service) =>
                ExecuteAsync(() => service.GetRotationTestAsync(http, id, http.RequestAborted)))
            .RequireAuthorization("ConfigWrite");

        app.MapGet("/gw/key-rotation-tests", (
                HttpContext http,
                string? targetType,
                string? targetId,
                int? limit,
                KeyLoopService service) =>
                ExecuteAsync(() => service.ListRotationTestsAsync(http, targetType, targetId, limit, http.RequestAborted)))
            .RequireAuthorization("ConfigWrite");

        app.MapPost("/gw/key-rotation-tests", (HttpContext http, KeyLoopService service) =>
                ExecuteAsync(async () =>
                {
                    var body = await ReadOptionalJsonAsync<StartRotationTestRequestDto>(http, jsonOptions);
                    return await service.StartManualRotationTestAsync(http, body, http.RequestAborted);
                }))
            .RequireAuthorization("ConfigWrite");

        // ── B5 型号测试（SSE 实时流式输出 + 30 天测试历史 + 定时探测开关） ──
        app.MapGet("/gw/models/{id}/tests", (HttpContext http, string id, KeyLoopService service) =>
                ExecuteAsync(() => service.GetModelTestsAsync(http, id, http.RequestAborted)))
            .RequireAuthorization("LogsRead");

        app.MapPut("/gw/models/{id}/probe", (HttpContext http, string id, KeyLoopService service) =>
                ExecuteAsync(async () =>
                {
                    var body = await ReadOptionalJsonAsync<UpdateModelProbeRequestDto>(http, jsonOptions);
                    return await service.SetModelProbeAsync(http, id, body, http.RequestAborted);
                }))
            .RequireAuthorization("ConfigWrite");

        app.MapPost("/gw/models/{id}/tests", async (HttpContext http, string id, KeyLoopService service) =>
            {
                ModelTestRequestDto? body;
                try
                {
                    body = await ReadOptionalJsonAsync<ModelTestRequestDto>(http, jsonOptions);
                }
                catch (KeyLoopException ex)
                {
                    http.Response.StatusCode = ex.Status;
                    await http.Response.WriteAsJsonAsync(ApiEnvelope<object>.Fail(ex.Code, ex.Message), jsonOptions, http.RequestAborted);
                    return;
                }

                await service.RunModelTestSseAsync(http, id, body, jsonOptions);
            })
            .RequireAuthorization("ConfigWrite");
    }
}
