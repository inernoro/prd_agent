using PrdAgent.Core.Diagnostics;

namespace PrdAgent.Api.Middleware;

/// <summary>
/// MAP 后端进程的未处理异常与真实请求计数。
///
/// 计数口径在 <see cref="ProcessFaultTracker"/>（PrdAgent.Core），与 llmgw serving
/// 共用同一份——两个进程物理隔离是刻意的，但「怎么数」只该有一份判据。
/// 对 CDS 本机探活单列完成摘要，绝不把探活当成客户成功访问。
/// </summary>
public sealed class ApiFaultTracker : ProcessFaultTracker
{
    private readonly RollingMinuteCounter _polls;
    private readonly RollingMinuteCounter _literary;
    private readonly RollingMinuteCounter _literaryServerErrors;
    private readonly Func<DateTime> _now;
    private readonly object _logLock = new();
    private PollCompletion? _lastPoll;
    private sealed record PollCompletion(DateTime At, int Status, long ElapsedMs);

    public ApiFaultTracker(int windowMinutes = DefaultWindowMinutes, Func<DateTime>? now = null)
        : base(windowMinutes, now)
    {
        _now = now ?? (() => DateTime.UtcNow);
        _polls = new RollingMinuteCounter(windowMinutes, _now);
        _literary = new RollingMinuteCounter(windowMinutes, _now);
        _literaryServerErrors = new RollingMinuteCounter(windowMinutes, _now);
    }

    internal void RecordSummary(HttpRequest request, int status, long elapsedMs)
    {
        if (request.Path.StartsWithSegments("/api/literary-agent")
            || request.Path.StartsWithSegments("/api/open/literary")
            || (HttpMethods.IsPost(request.Method)
                && request.Path.StartsWithSegments("/api/visual-agent/image-master/workspaces", out var suffix)
                && suffix.Value?.Trim('/').Split('/') is [{ Length: > 0 }, "article", "generate-markers"]))
        {
            // 只统计这些路由的 HTTP 完成数，不能据此断言生成、保存或客户端体验成功。
            lock (_logLock)
            {
                _literary.Record();
                if (status >= 500) _literaryServerErrors.Record();
            }
        }
        if (!ApiFaultTrackingMiddleware.IsCdsPoll(request)) return;
        lock (_logLock)
        {
            _polls.Record();
            _lastPoll = new PollCompletion(_now(), status, elapsedMs);
        }
    }

    public sealed record LiteraryLog(long Count, long ServerErrors);

    public LiteraryLog ReadLiteraryLog()
    {
        lock (_logLock)
            return new LiteraryLog(_literary.CountWithinWindow(), _literaryServerErrors.CountWithinWindow());
    }

    public PollLog ReadPollLog()
    {
        lock (_logLock)
        {
            var count = _polls.CountWithinWindow();
            var last = count == 0 ? null : _lastPoll;
            return new PollLog(WindowMinutes, count, last?.At, last?.Status, last?.ElapsedMs);
        }
    }

    // 固定字段的聚合日志。不可放入请求标识、地址、路径、用户信息或正文。
    public sealed record PollLog(int WindowMinutes, long Count, DateTime? LastAt, int? Status, long? ElapsedMs);
}

/// <summary>
/// 把穿透整个管道的异常记进 <see cref="ApiFaultTracker"/>，然后**原样抛回去**。
///
/// 只记不吞：吞掉会改变现有的错误响应行为，那是另一件事，不该由一个观测组件顺手做。
/// 位置必须在管道最外层——被内层组件处理掉的异常不会走到这里，
/// 而 2026-09-09 那次事故的异常正是一路穿透到 Kestrel 才被记录的。
/// </summary>
public sealed class ApiFaultTrackingMiddleware
{
    private readonly RequestDelegate _next;
    private readonly ApiFaultTracker _tracker;

    public ApiFaultTrackingMiddleware(RequestDelegate next, ApiFaultTracker tracker)
    {
        _next = next;
        _tracker = tracker;
    }

    /// <summary>
    /// 探针与静态资源不算「真实调用」。
    ///
    /// 少了这条排除，6 小时窗口里永远有那么几次探针请求，
    /// 「零真实调用」这个最要紧的信号就永远出不来——被动监控又变回一条恒绿的假判据。
    /// </summary>
    public static bool IsProbePath(PathString path)
    {
        if (!path.HasValue) return false;
        // /api/v1、/api/visual-agent 等是业务路由，不能被 /api/v 的前缀吞掉。
        return path.StartsWithSegments("/health")
            || path.StartsWithSegments("/healthz")
            || path.StartsWithSegments("/api/health")
            || path.StartsWithSegments("/api/healthz")
            || path.StartsWithSegments("/metrics")
            || path == "/api/v" || path == "/api/v/"
            || path == "/api/version" || path == "/api/version/";
    }

    // 与 CDS uptime-monitor 的本机根路径请求逐项核对。公开分类头不能作为身份或权限依据。
    internal static bool IsCdsPoll(HttpRequest request) =>
        HttpMethods.IsGet(request.Method) && request.Path == "/" && !request.PathBase.HasValue
        && !request.QueryString.HasValue && request.Host.Host == "127.0.0.1"
        && request.Headers.UserAgent.ToString() == "cds-uptime-monitor"
        && request.Headers["x-cds-poll"].ToString() == "true";

    public async Task InvokeAsync(HttpContext context)
    {
        if (!IsCdsPoll(context.Request) && !IsProbePath(context.Request.Path) && !HttpMethods.IsOptions(context.Request.Method))
            _tracker.RecordRequest();
        try
        {
            await _next(context);
        }
        catch (Exception)
        {
            _tracker.Record();
            throw;
        }
    }
}
