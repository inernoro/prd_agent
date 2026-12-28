using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api;

[ApiController]
[Authorize]
[Route("api/project-lessons")]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class ProjectLessonsController(IConfiguration config, ProjectLessonStore store,
    ILogger<ProjectLessonsController> logger) : ControllerBase
{
    [HttpGet]
    public IActionResult List()
    {
        var items = ProjectLesson.Published(config).Select(x => new { x.Id, x.Title, x.EntryUrl, x.Version });
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    [HttpGet("{lessonId}/progress")]
    public Task<IActionResult> Read(string lessonId, [FromQuery] string version) =>
        Progress(lessonId, version, null);

    [HttpPut("{lessonId}/progress")]
    [RequestSizeLimit(65536)]
    public Task<IActionResult> Save(string lessonId, [FromBody] LessonChange change) =>
        Progress(lessonId, change.Version, change);

    private async Task<IActionResult> Progress(string lessonId, string? version, LessonChange? change)
    {
        var userId = this.GetRequiredUserId();
        var lesson = ProjectLesson.Published(config).SingleOrDefault(x => x.Id == lessonId);
        if (lesson == null) return NotFound(ApiResponse<object>.Fail("LESSON_UNAVAILABLE",
            "课程已下线或尚未开放，请回到课程列表。"));
        if (version != lesson.Version) return Conflict(ApiResponse<object>.Fail("LESSON_VERSION",
            "课程已更新，请重新打开后继续。"));

        try
        {
            var current = await store.ReadAsync(lesson.Scope, userId);
            if (change == null) return Ok(ApiResponse<object>.Ok(current.ForLearner()));

            if (change.Revision != current.Revision) return Stale();
            var history = change.Apply(lesson, current);
            if (history == null) return BadRequest(ApiResponse<object>.Fail("LESSON_INVALID_ACTION",
                "本次操作与课程进度不符，请刷新进度后再试。"));

            var saved = await store.TrySaveAsync(lesson.Scope, userId, current.Revision, history);
            if (saved == null) return Stale();
            return Ok(ApiResponse<object>.Ok(saved.ForLearner()));
        }
        catch (Exception ex) when (ex is MongoException or TimeoutException)
        {
            logger.LogWarning("课程 {LessonId} 同步未确认，原因 {Reason}，跟踪号 {Trace}",
                lessonId, ex.GetType().Name, HttpContext.TraceIdentifier);
            return StatusCode(503, ApiResponse<object>.Fail("LESSON_STORAGE_UNAVAILABLE",
                "暂时无法确认学习进度，请稍后刷新进度。", traceId: HttpContext.TraceIdentifier));
        }
    }

    private ConflictObjectResult Stale() => Conflict(ApiResponse<object>.Fail("LESSON_STALE",
        "其他设备已更新进度，本次操作未保存，请刷新进度。"));
}
