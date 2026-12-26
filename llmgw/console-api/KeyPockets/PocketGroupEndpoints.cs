using System.Text.Json;
using MongoDB.Driver;
using PrdAgent.LlmGw.Alerts;
using PrdAgent.LlmGw.KeyLoop;
using PrdAgent.LlmGw.Models;

namespace PrdAgent.LlmGw.KeyPockets;

public sealed class PocketRefillWorker(
    PocketGroupService service,
    ILogger<PocketRefillWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(20), stoppingToken);
        }
        catch (OperationCanceledException)
        {
            return;
        }

        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(60));
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await service.ProbeDueRefillsOnceAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "[PocketRefillWorker] 定时检查财务充值回血口袋异常");
            }

            try
            {
                if (!await timer.WaitForNextTickAsync(stoppingToken))
                    break;
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }
}

public static class PocketGroupEndpoints
{
    public static IServiceCollection AddPocketGroups(
        this IServiceCollection services,
        IMongoDatabase gatewayDatabase,
        IMongoDatabase mapDatabase,
        IConfiguration configuration,
        string internalTenantId)
    {
        services.AddSingleton(sp => new PocketGroupService(
            gatewayDatabase,
            mapDatabase,
            configuration,
            internalTenantId,
            sp.GetRequiredService<UpstreamTestInvoker>(),
            sp.GetRequiredService<BarkAlertConsoleService>(),
            sp.GetRequiredService<ILogger<PocketGroupService>>()));
        services.AddHostedService<PocketRefillWorker>();
        return services;
    }

    public static void MapPocketGroupEndpoints(this WebApplication app, JsonSerializerOptions jsonOptions)
    {
        async Task<IResult> ExecuteAsync<T>(Func<Task<T>> action, int okStatus = 200)
        {
            try
            {
                var data = await action();
                return Results.Json(ApiEnvelope<T>.Ok(data), jsonOptions, statusCode: okStatus);
            }
            catch (KeyLoopException ex)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail(ex.Code, ex.Message),
                    jsonOptions,
                    statusCode: ex.Status);
            }
        }

        static async Task<T?> ReadJsonAsync<T>(HttpContext http, JsonSerializerOptions jsonOptions) where T : class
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
                throw new KeyLoopException("INVALID_JSON", "请求体 JSON 格式不正确。", 400);
            }
        }

        app.MapGet("/gw/pocket-groups", (HttpContext http, string? platformId, PocketGroupService service) =>
                ExecuteAsync(() => service.ListAsync(http, platformId, http.RequestAborted)))
            .RequireAuthorization("LogsRead");

        app.MapPost("/gw/pocket-groups", (HttpContext http, PocketGroupService service) =>
                ExecuteAsync(async () =>
                {
                    var body = await ReadJsonAsync<UpsertPocketGroupRequestDto>(http, jsonOptions);
                    return await service.CreateAsync(http, body, http.RequestAborted);
                }, okStatus: 201))
            .RequireAuthorization("ConfigWrite");

        app.MapPut("/gw/pocket-groups/{id}", (HttpContext http, string id, PocketGroupService service) =>
                ExecuteAsync(async () =>
                {
                    var body = await ReadJsonAsync<UpsertPocketGroupRequestDto>(http, jsonOptions);
                    return await service.UpdateAsync(http, id, body, http.RequestAborted);
                }))
            .RequireAuthorization("ConfigWrite");

        app.MapPost("/gw/pocket-groups/{id}/pockets/{slot:int}/recover", (HttpContext http, string id, int slot, PocketGroupService service) =>
                ExecuteAsync(() => service.RecoverSlotNowAsync(http, id, slot, http.RequestAborted)))
            .RequireAuthorization("ConfigWrite");

        app.MapDelete("/gw/pocket-groups/{id}", (HttpContext http, string id, PocketGroupService service) =>
                ExecuteAsync(() => service.DeleteAsync(http, id, http.RequestAborted)))
            .RequireAuthorization("ConfigWrite");
    }
}
