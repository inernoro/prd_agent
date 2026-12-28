using System.Diagnostics;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Diagnostics;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.GitHub;

namespace PrdAgent.Api.Controllers.Api;

public sealed partial class DesignArtifactsController
{
    [HttpPost("/api/quick-creation/attachments/github")]
    public async Task<IActionResult> AddQuickCreationGitHub(
        [FromBody] QuickCreationGitHubSource file, [FromServices] GitHubUserConnectionService connections, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        if (!QuickCreationGitHub.ValidFile(file)) return QuickCreationError("请在仓库中重新选择 Markdown 或纯文本文件。");
        var userId = this.GetRequiredUserId();
        try
        {
            var token = await connections.ResolveTokenAsync(userId, ct);
            var item = await ReadGitHubManuscriptAsync(connections, token, file, userId, ct);
            await _db.Attachments.InsertOneAsync(item, cancellationToken: ct);
            return Ok(ApiResponse<object>.Ok(ToQuickAttachment(item)));
        }
        catch (GitHubException ex)
        {
            // GitHub 的凭据过期与 MAP 本身的登录无关。
            var reconnect = ex.Code is GitHubErrorCodes.GITHUB_NOT_CONNECTED or GitHubErrorCodes.GITHUB_TOKEN_EXPIRED;
            return StatusCode(reconnect ? 412 : ex.HttpStatus, ApiResponse<object>.Fail(ex.Code,
                reconnect ? "请重新连接 GitHub 后再选择文档。" : ex.Message));
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return StatusCode(504, ApiResponse<object>.Fail("GITHUB_DOCUMENT_TIMEOUT", "读取仓库文档超时，请稍后重试。"));
        }
        catch (Exception error) when (error is HttpRequestException or IOException or JsonException)
        {
            return StatusCode(502, ApiResponse<object>.Fail("GITHUB_DOCUMENT_UNAVAILABLE", "暂时无法读取这份文档，请刷新文件列表后重试。"));
        }
    }

    private async Task<Attachment> ReadGitHubManuscriptAsync(GitHubUserConnectionService connections, string token, QuickCreationGitHubSource file, string userId, CancellationToken ct)
    {
        var url = GitHubUserConnectionService.ContentsPath(file.Owner, file.Repo, file.Path, file.Branch);
        var log = new ApiRequestLog
        {
            Id = Guid.NewGuid().ToString("N"), UserId = userId, StartedAt = DateTime.UtcNow,
            RequestId = HttpContext.Items["RequestId"]?.ToString() ?? HttpContext.TraceIdentifier,
            TargetHost = "api.github.com", Path = "/repos/{owner}/{repo}/contents/{file}", Method = "GET", Protocol = "https",
            AppId = "quick-creation", AppName = "快速创作", Direction = "outbound", ClientType = "server",
            RequestBody = JsonSerializer.Serialize(new
            {
                operation = "github.document", sourceHash = QuickCreationCatalog.Hash(Encoding.UTF8.GetBytes(url)),
                version = file.Sha, limit = QuickCreationGitHub.MaxEnvelopeBytes, timeoutMs = GitHubUserConnectionService.ManuscriptTimeout.TotalMilliseconds,
                build = BuildIdentity.ParseBakedCommit(typeof(DesignArtifactsController).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion)
            })
        };
        var timer = Stopwatch.StartNew();
        string? upstreamId = null, digest = null;
        object? summary = null;
        try
        {
            using var response = await connections.ReadManuscriptAsync(token, file, QuickCreationGitHub.MaxEnvelopeBytes, ct);
            log.StatusCode = (int)response.StatusCode;
            if (response.Headers.TryGetValues("X-GitHub-Request-Id", out var values)
                && values.FirstOrDefault() is { Length: <= 96 } id && id.All(c => char.IsAsciiHexDigit(c) || c == ':'))
                upstreamId = id;
            var bytes = await response.Content.ReadAsByteArrayAsync(ct);
            log.ResponseBodyBytes = bytes.Length;
            digest = QuickCreationCatalog.Hash(bytes);
            if (!response.IsSuccessStatusCode) throw QuickCreationGitHub.Failure(response);
            using var doc = JsonDocument.Parse(bytes);
            summary = QuickCreationGitHub.Describe(doc.RootElement, file);
            var item = QuickCreationGitHub.FromResponse(file, doc.RootElement, userId);
            log.Status = "completed";
            return item;
        }
        catch (Exception error)
        {
            log.Status = error is OperationCanceledException && !ct.IsCancellationRequested ? "timeout" : "failed";
            log.ErrorCode = error is GitHubException ex ? ex.Code : error.GetType().Name;
            throw;
        }
        finally
        {
            log.EndedAt = DateTime.UtcNow;
            log.DurationMs = timer.ElapsedMilliseconds;
            log.ResponseBody = JsonSerializer.Serialize(new
            {
                upstreamId, responseReceived = log.StatusCode != 0, digest, summary,
                reason = log.ErrorCode, outcome = log.Status, omission = "private-repository-content"
            });
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            await _db.ApiRequestLogs.InsertOneAsync(log, cancellationToken: deadline.Token);
        }
    }
}
