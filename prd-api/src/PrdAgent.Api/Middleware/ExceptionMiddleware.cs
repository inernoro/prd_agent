using System.Net;
using System.Text.Json;
using PrdAgent.Api.Json;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Middleware;

/// <summary>
/// 全局异常处理中间件
/// </summary>
public class ExceptionMiddleware
{
    private readonly RequestDelegate _next;
    private readonly ILogger<ExceptionMiddleware> _logger;

    private readonly ApiFaultTracker? _faults;

    public ExceptionMiddleware(RequestDelegate next, ILogger<ExceptionMiddleware> logger, ApiFaultTracker? faults = null)
    {
        _next = next;
        _logger = logger;
        _faults = faults;
    }

    public async Task InvokeAsync(HttpContext context)
    {
        try
        {
            await _next(context);
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
        {
            // 请求被客户端中断 / 连接被取消（常见于 SSE 断开、页面切换、服务重启时的 in-flight 请求）
            // 这不是服务端错误：不打 Error，避免噪音；也不强行写响应（通常客户端已断开）
            _logger.LogInformation("Request canceled: {Method} {Path}", context.Request.Method,
                HostedSitePreviewLogPolicy.Project(context.Request.Path.Value ?? "", null).Path);
            return;
        }
        catch (TaskCanceledException) when (context.RequestAborted.IsCancellationRequested)
        {
            _logger.LogInformation("Request canceled: {Method} {Path}", context.Request.Method,
                HostedSitePreviewLogPolicy.Project(context.Request.Path.Value ?? "", null).Path);
            return;
        }
        catch (Exception ex)
        {
            var preview = HostedSitePreviewLogPolicy.Project(context.Request.Path.Value ?? "", null);
            if (preview.Sensitive)
                _logger.LogError("Preview request failed: {Method} {Path} {ExceptionType}",
                    context.Request.Method, preview.Path, ex.GetType().Name);
            else
                _logger.LogError(ex, "Unhandled exception occurred");
            // 仅保护已经正常返回且确有输出的业务结果。清理异常仍进入现有故障探针。
            if (context.Response.Body is ApiLogResponseStream { HandlerReturned: true, Bytes: > 0 })
            {
                _faults?.Record();
                return;
            }
            // 已发送的响应无法改写。让服务器中止传输，避免给半段业务结果追加错误 JSON。
            if (context.Response.HasStarted || context.Response.Body is ApiLogResponseStream { Forwarding: true })
                throw;
            if (context.Response.Body is ApiLogResponseStream pending)
            {
                pending.DiscardPending();
                context.Response.ContentLength = null;
                context.Response.Headers.Remove("Content-Encoding");
            }
            await HandleExceptionAsync(context, ex);
        }
    }

    private static async Task HandleExceptionAsync(HttpContext context, Exception exception)
    {
        context.Response.ContentType = "application/json";
        
        var (statusCode, errorCode, message) = exception switch
        {
            PrdAgent.Core.Security.TaskExecutionAdmissionException admission =>
                ((HttpStatusCode)admission.StatusCode, admission.Code, admission.Message),
            ArgumentException => (HttpStatusCode.BadRequest, ErrorCodes.INVALID_FORMAT, exception.Message),
            UnauthorizedAccessException => (HttpStatusCode.Unauthorized, ErrorCodes.UNAUTHORIZED, "未授权的访问"),
            KeyNotFoundException => (HttpStatusCode.NotFound, ErrorCodes.SESSION_NOT_FOUND, "资源不存在"),
            InvalidOperationException => (HttpStatusCode.BadRequest, ErrorCodes.INTERNAL_ERROR, exception.Message),
            _ => (HttpStatusCode.InternalServerError, ErrorCodes.INTERNAL_ERROR, "服务器内部错误")
        };

        if (HostedSitePreviewLogPolicy.Project(context.Request.Path.Value ?? "", null).Sensitive)
            message = "预览暂时无法打开，请返回作品页面重新打开预览";

        context.Response.StatusCode = (int)statusCode;

        var response = ApiResponse<object>.Fail(errorCode, message);
        var json = JsonSerializer.Serialize(response, AppJsonContext.Default.ApiResponseObject);

        await context.Response.WriteAsync(json);
    }
}

/// <summary>
/// 扩展方法
/// </summary>
public static class ExceptionMiddlewareExtensions
{
    public static IApplicationBuilder UseExceptionMiddleware(this IApplicationBuilder builder)
    {
        return builder.UseMiddleware<ExceptionMiddleware>();
    }
}
