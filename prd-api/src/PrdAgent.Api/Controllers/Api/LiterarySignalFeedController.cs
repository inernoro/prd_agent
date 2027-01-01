using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Attributes;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>仅向指定日志读取身份返回当前 MAP 进程的脱敏文学创作信号。没有共享卷时使用。</summary>
[ApiController]
[Route("api/logs/literary-signals")]
[Authorize(AuthenticationSchemes = JwtBearerDefaults.AuthenticationScheme)]
[AdminController("logs", AdminPermissionCatalog.LogsRead)]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class LiterarySignalFeedController(LiterarySignals? signals = null) : ControllerBase
{
    [HttpGet]
    public async Task<IActionResult> Read([FromQuery] string? generation = null, [FromQuery] long after = 0,
        [FromQuery] int wait = 0, CancellationToken ct = default)
    {
        var feed = signals?.Feed;
        if (feed == null) return NotFound();
        if (!string.Equals(this.GetRequiredUserId(), feed.Reader, StringComparison.Ordinal)) return Forbid();
        if (wait is < 0 or > 8 || after < 0 || (generation == null ? after != 0 : !Guid.TryParseExact(generation, "N", out _)))
            return BadRequest(ApiResponse<object>.Fail("INVALID_CURSOR", "请核对采集位置和等待时间。"));
        // 宿主可能已构造单例，却因后台任务未获准而没有启动。空的健康页会掩盖整条链路漏采。
        var publisher = signals?.ExecuteTask;
        if (publisher == null || publisher.IsCompleted) return Unavailable();
        var page = await feed.ReadAsync(generation, after, TimeSpan.FromSeconds(wait), ct);
        return publisher.IsCompleted ? Unavailable() : Ok(ApiResponse<object>.Ok(page));
    }

    private ObjectResult Unavailable() => StatusCode(StatusCodes.Status503ServiceUnavailable,
        ApiResponse<object>.Fail("LITERARY_SIGNALS_UNAVAILABLE", "文学创作采集服务未运行，请检查后台任务准入和启动状态。"));
}
