using System.Text.Json;
using MongoDB.Driver;
using PrdAgent.LlmGw.KeyLoop;
using PrdAgent.LlmGw.Models;

namespace PrdAgent.LlmGw.Alerts;

public static class BarkAlertEndpoints
{
    public static IServiceCollection AddBarkAlerts(
        this IServiceCollection services,
        IMongoDatabase gatewayDatabase,
        IConfiguration configuration)
    {
        services.AddHttpClient("BarkConsolePush")
            .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
            {
                AllowAutoRedirect = false,
                ConnectTimeout = TimeSpan.FromSeconds(5),
            });

        services.AddSingleton(sp => new BarkAlertConsoleService(
            gatewayDatabase,
            configuration,
            sp.GetRequiredService<IHttpClientFactory>(),
            sp.GetRequiredService<ILogger<BarkAlertConsoleService>>()));
        return services;
    }

    public static void MapBarkAlertEndpoints(this WebApplication app, JsonSerializerOptions jsonOptions)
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

        app.MapGet("/gw/bark-alerts", (HttpContext http, BarkAlertConsoleService service) =>
                ExecuteAsync(() => service.GetSettingsAsync(http, http.RequestAborted)))
            .RequireAuthorization("ConfigWrite");

        app.MapPut("/gw/bark-alerts", (HttpContext http, BarkAlertConsoleService service) =>
                ExecuteAsync(async () =>
                {
                    var body = await ReadJsonAsync<SaveBarkAlertSettingsRequestDto>(http, jsonOptions);
                    return await service.SaveSettingsAsync(http, body, http.RequestAborted);
                }))
            .RequireAuthorization("ConfigWrite");

        app.MapPost("/gw/bark-alerts/test", (HttpContext http, BarkAlertConsoleService service) =>
                ExecuteAsync(async () =>
                {
                    var body = await ReadJsonAsync<TestBarkAlertRequestDto>(http, jsonOptions);
                    return await service.SendTestPushAsync(http, body, http.RequestAborted);
                }))
            .RequireAuthorization("ConfigWrite");
    }
}
