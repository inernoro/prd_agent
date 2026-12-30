using System.IO.Compression;
using System.Security.Claims;
using System.Text;
using Markdig;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Filters;
using PrdAgent.Api.Services;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 网页托管与分享 — 用户上传 HTML/ZIP 并托管运行
/// </summary>
[ApiController]
[Route("api/web-pages")]
[Authorize]
[AdminController("web-pages", AdminPermissionCatalog.WebPagesRead, WritePermission = AdminPermissionCatalog.WebPagesWrite)]
public partial class WebPagesController : ControllerBase
{
    private readonly IHostedSiteService _siteService;
    private readonly IHostedSiteOptimizationService _optimizationService;
    private readonly IUploadProgressService _uploadProgress;

    private const long MaxSingleFileSize = HostedSiteUploadLimits.MaxSingleFileBytes;
    // 直接 ZIP 入口与分片入口共用包容量；为 multipart 边界预留请求开销。
    private const long MaxUploadRequestSize = HostedSiteUploadLimits.MaxPackageBytes + 1024 * 1024;
    private const long MaxOptimizationChunkRequestSize = 3L * 1024 * 1024;

    internal static string? ValidateUploadSize(long bytes, string extension)
    {
        if (string.Equals(extension, ".zip", StringComparison.OrdinalIgnoreCase))
            return HostedSiteUploadLimits.IsWithinPackageLimit(bytes) ? null : "ZIP 文件不能超过 5000 MB";
        // 保留旧客户端的请求上限，更大的视频只接受分片上传。
        return HostedSiteUploadLimits.ValidateSingleFileSize(bytes, extension)
               ?? (bytes > MaxSingleFileSize ? "视频超过 500 MB，请在网页托管页面分片上传，单个视频最大 2 GB" : null);
    }

    private static readonly HashSet<string> MarkdownExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".md", ".markdown",
    };

    internal static readonly HashSet<string> ImageExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".ico", ".bmp",
    };

    internal static bool IsWrappedUploadExtension(string ext)
        => HostedSiteUploadLimits.IsVideoFile(ext) || MarkdownExtensions.Contains(ext)
           || ImageExtensions.Contains(ext) || ext == ".pdf";

    internal static string? WrappedUploadType(string ext)
        => ext == ".pdf" ? "pdf" : HostedSiteUploadLimits.IsVideoFile(ext) ? "video"
            : MarkdownExtensions.Contains(ext) ? "markdown" : ImageExtensions.Contains(ext) ? "image" : null;

    private readonly PrdAgent.Infrastructure.Database.MongoDbContext _db;
    private readonly ITeamService _teams;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly PrdAgent.Api.Services.IHostedSitePrivateSourceGate? _privateSources;
    private readonly IConfiguration? _commentAvatarConfiguration;
    private readonly ILogger<WebPagesController>? _logger;

    public WebPagesController(
        IHostedSiteService siteService,
        IHostedSiteOptimizationService optimizationService,
        IUploadProgressService uploadProgress,
        PrdAgent.Infrastructure.Database.MongoDbContext db,
        ITeamService teams,
        IHttpClientFactory httpClientFactory,
        PrdAgent.Api.Services.IHostedSitePrivateSourceGate? privateSources = null,
        PrdAgent.Infrastructure.Services.AssetStorage.IAssetStorage? assetStorage = null,
        IConfiguration? configuration = null,
        ILogger<WebPagesController>? logger = null)
    {
        _siteService = siteService;
        _optimizationService = optimizationService;
        _uploadProgress = uploadProgress;
        _db = db;
        _teams = teams;
        _httpClientFactory = httpClientFactory;
        _logger = logger;
        // 生产由 Program.cs 注册（HostedSitePrivateSourceGateTests 的接线守卫盯着）；只有不涉及发布的单测构造才为 null。
        _privateSources = privateSources;
        _reviewStorage = assetStorage;
        _commentAvatarConfiguration = configuration;
    }

    /// <summary>旧的整包审查入口已停用，避免大文件在 API 内存中形成多份副本。</summary>
    [HttpPost("upload-reviewed")]
    [RequestSizeLimit(1024)]
    public IActionResult UploadReviewed() => StatusCode(
        StatusCodes.Status410Gone,
        ApiResponse<object>.Fail(
            ErrorCodes.INVALID_FORMAT,
            "旧上传入口已停用，请刷新页面后使用分片安全检查"));

    /// <summary>创建 ZIP 或视频分片上传任务。只登记元数据，不创建或覆盖站点。</summary>
    [HttpPost("optimization/uploads")]
    public async Task<IActionResult> CreateOptimizationUpload(
        [FromBody] CreateHostedSiteOptimizationUploadRequest request)
    {
        try
        {
            var session = await _optimizationService.CreateUploadAsync(
                GetUserId(), request, HttpContext.RequestAborted);
            return Ok(ApiResponse<object>.Ok(new HostedSiteOptimizationUploadCreatedResult
            {
                SessionId = session.Id,
                ChunkSize = session.ChunkSize,
                TotalChunks = session.TotalChunks,
                ExpiresAt = session.ExpiresAt,
            }));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>上传一个固定大小的 ZIP 或视频分片。重复提交同一序号会安全覆盖。</summary>
    [HttpPost("optimization/uploads/{sessionId}/chunks/{chunkIndex:int}")]
    [RequestSizeLimit(MaxOptimizationChunkRequestSize)]
    [RequestFormLimits(MultipartBodyLengthLimit = MaxOptimizationChunkRequestSize)]
    public async Task<IActionResult> UploadOptimizationChunk(
        string sessionId,
        int chunkIndex,
        IFormFile chunk)
    {
        if (chunk == null || chunk.Length == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "上传分片为空，请重试"));
        if (chunk.Length > MaxOptimizationChunkRequestSize)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "上传分片过大，请重新开始上传"));

        try
        {
            using var output = new MemoryStream(checked((int)chunk.Length));
            await chunk.CopyToAsync(output, HttpContext.RequestAborted);
            await _optimizationService.UploadChunkAsync(
                sessionId, GetUserId(), chunkIndex, output.ToArray(), HttpContext.RequestAborted);
            return Ok(ApiResponse<object>.Ok(new { uploaded = true, chunkIndex }));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "上传任务不存在或已经过期"));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>确认所有分片已经送达，并把安全检查交给后台任务。</summary>
    [HttpPost("optimization/uploads/{sessionId}/complete")]
    public async Task<IActionResult> CompleteOptimizationUpload(string sessionId)
    {
        try
        {
            await _optimizationService.QueueUploadAsync(
                sessionId, GetUserId(), HttpContext.RequestAborted);
            return Accepted(ApiResponse<object>.Ok(new { queued = true, sessionId }));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "上传任务不存在或已经过期"));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>查询分片上传和后台检查状态。</summary>
    [HttpGet("optimization/uploads/{sessionId}")]
    public async Task<IActionResult> GetOptimizationUploadStatus(string sessionId)
    {
        try
        {
            var result = await _optimizationService.GetUploadStatusAsync(
                sessionId, GetUserId(), HttpContext.RequestAborted);
            return Ok(ApiResponse<object>.Ok(result));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "上传任务不存在或已经过期"));
        }
    }

    /// <summary>检查优化队列积压和持有者租约，退化时返回 503 供监控探测。</summary>
    [HttpGet("optimization/health")]
    public async Task<IActionResult> GetOptimizationQueueHealth()
    {
        var health = await _optimizationService.GetQueueHealthAsync(HttpContext.RequestAborted);
        var response = ApiResponse<object>.Ok(health);
        return health.Healthy
            ? Ok(response)
            : StatusCode(StatusCodes.Status503ServiceUnavailable, response);
    }

    /// <summary>生成私有临时优化版本，供用户确认效果。</summary>
    [HttpPost("optimization/{sessionId}/preview")]
    public async Task<IActionResult> PrepareOptimizationPreview(string sessionId)
    {
        try
        {
            var result = await _optimizationService.PreparePreviewAsync(
                sessionId, GetUserId(), HttpContext.RequestAborted);
            return Ok(ApiResponse<object>.Ok(result));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "优化任务不存在或已经过期"));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>校验短期令牌后，视频直连对象存储，其余文件经沙箱预览。</summary>
    [AllowAnonymous]
    [HttpGet("optimization/{sessionId}/preview-content/{accessToken}/{**filePath}")]
    public async Task<IActionResult> GetOptimizationPreviewFile(
        string sessionId,
        string accessToken,
        string filePath)
    {
        var result = await _optimizationService.GetPreviewFileAsync(
            sessionId, accessToken, filePath, HttpContext.RequestAborted);
        if (result == null) return NotFound();
        Response.Headers.CacheControl = "private, no-store";
        Response.Headers.AccessControlAllowOrigin = "*";
        Response.Headers["X-Content-Type-Options"] = "nosniff";
        Response.Headers["Referrer-Policy"] = "no-referrer";
        if (result.DirectVideoUrl is { } direct)
        {
            // 保留 Range 和请求方法，不经 MVC 的重定向执行器记录带签名的目标地址。
            Response.Headers.Location = direct.OriginalString;
            return StatusCode(StatusCodes.Status307TemporaryRedirect);
        }
        var media = result.MediaOrigin == null ? "" : " " + result.MediaOrigin.GetLeftPart(UriPartial.Authority);
        Response.Headers["Content-Security-Policy"] =
            "sandbox allow-scripts; default-src 'self' data: blob:; "
            + "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; "
            + "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
            + $"font-src 'self' data:; media-src 'self' data: blob:{media}; "
            + "connect-src 'self'; worker-src 'self' blob:; frame-src 'self' data: blob:; "
            + "form-action 'none'; frame-ancestors 'self'; base-uri 'self'; object-src 'none'";
        return File(result.Bytes, result.MimeType);
    }

    /// <summary>用户确认后才保存原文件或已预览的优化版本。</summary>
    [HttpPost("optimization/{sessionId}/confirm")]
    public async Task<IActionResult> ConfirmOptimization(
        string sessionId,
        [FromBody] ConfirmHostedSiteOptimizationRequest request)
    {
        try
        {
            var site = await _optimizationService.ConfirmAsync(
                sessionId, GetUserId(), request.Variant, HttpContext.RequestAborted);
            return Ok(ApiResponse<object>.Ok(site));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "优化任务不存在或已经过期"));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>放弃优化任务并清理私有临时文件。</summary>
    [HttpDelete("optimization/{sessionId}")]
    public async Task<IActionResult> CancelOptimization(string sessionId)
    {
        try
        {
            await _optimizationService.CancelAsync(sessionId, GetUserId(), HttpContext.RequestAborted);
            return Ok(ApiResponse<object>.Ok(new { cancelled = true }));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    private string GetUserId() => this.GetRequiredUserId();

    // JwtService 写入的 display name claim 名为 "displayName"（MapInboundClaims=false，保持原样）。
    // 历史 bug：这里读 "name"/"display_name"/ClaimTypes.Name 都不匹配，恒兜底成 "用户"。
    private string GetDisplayNameFromClaims()
        => User.FindFirst("displayName")?.Value
           ?? User.FindFirst("unique_name")?.Value  // JwtRegisteredClaimNames.UniqueName = username
           ?? User.FindFirst("name")?.Value
           ?? User.FindFirst(ClaimTypes.Name)?.Value
           ?? string.Empty;

    // claim 缺失/为空时回查 DB，最后才退化成 "用户"
    private async Task<string> ResolveDisplayNameAsync(string userId)
    {
        var fromClaim = GetDisplayNameFromClaims();
        if (!string.IsNullOrWhiteSpace(fromClaim)) return fromClaim;
        var user = await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync();
        var name = string.IsNullOrWhiteSpace(user?.DisplayName) ? user?.Username : user!.DisplayName;
        return string.IsNullOrWhiteSpace(name) ? "用户" : name;
    }

    // ─────────────────────────────────────────────
    // 上传 / 创建
    // ─────────────────────────────────────────────

    /// <summary>上传 HTML/ZIP/Markdown/PDF/视频文件，解压或包装后托管</summary>
    [HttpPost("upload")]
    [RequestSizeLimit(MaxUploadRequestSize)]
    [RequestFormLimits(MultipartBodyLengthLimit = HostedSiteUploadLimits.MaxPackageBytes)]
    public async Task<IActionResult> Upload(
        IFormFile file,
        [FromForm] string? title,
        [FromForm] string? description,
        [FromForm] string? folder,
        [FromForm] string? tags,
        [FromForm] string? uploadId,
        [FromForm] string? entryFile = null,
        [FromForm] bool openAsDirectory = false)
    {
        if (file == null || file.Length == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请上传文件"));

        var userId = GetUserId();
        var ext = Path.GetExtension(file.FileName).ToLowerInvariant();
        var sizeError = ValidateUploadSize(file.Length, ext);
        if (sizeError != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, sizeError));
        var wrapOnDisk = IsWrappedUploadExtension(ext) && HostedSiteService.IsLargeBinary(file.FileName, file.Length);
        if (ext == ".zip" || wrapOnDisk)
        {
            try
            {
                await using var zipStream = wrapOnDisk
                    ? await OpenMediaArchiveAsync(file, ext, title)
                    : file.OpenReadStream();
                var zipTags = string.IsNullOrWhiteSpace(tags) ? new List<string>()
                    : tags.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
                var zipTitle = string.IsNullOrWhiteSpace(title) ? Path.GetFileNameWithoutExtension(file.FileName) : title;
                var zipSite = await _siteService.CreateFromZipAsync(userId, zipStream, zipTitle, description, folder, zipTags,
                    wrappedAssetType: WrappedUploadType(ext), uploadId: uploadId,
                    entryFile: wrapOnDisk ? null : openAsDirectory ? string.Empty : entryFile);
                return Ok(ApiResponse<object>.Ok(zipSite));
            }
            catch (InvalidOperationException ex)
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
            }
            finally
            {
                await _uploadProgress.CompleteAsync(uploadId);
            }
        }

        using var ms = new MemoryStream();
        await file.CopyToAsync(ms);
        var fileBytes = ms.ToArray();

        var tagList = string.IsNullOrWhiteSpace(tags)
            ? new List<string>()
            : tags.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();

        try
        {
            HostedSite site;
            if (ext is ".html" or ".htm")
            {
                site = await _siteService.CreateFromHtmlAsync(userId, fileBytes, file.FileName, title, description, folder, tagList);
            }
            else if (IsWrappedUploadExtension(ext))
            {
                // 视频 / PDF / Markdown：现场生成 index.html 壳子 + 原文件，打包成 ZIP 走现有路径
                // 标题留空时用文件名（去扩展名）兜底，避免 ZIP 路径把视频/PDF 全落成"未命名站点"
                // （前端 UploadEditDialog 仅对 .md 自动预填标题；其它媒体类型靠后端兜底）
                var effectiveTitle = string.IsNullOrWhiteSpace(title)
                    ? Path.GetFileNameWithoutExtension(file.FileName)
                    : title!.Trim();
                var zipBytes = BuildWrapperZip(file.FileName, fileBytes, ext, effectiveTitle);
                // 写 marker，下游靠它判定包装站，避免"用户上传的 index.html + report.pdf"被误判
                var assetType = WrappedUploadType(ext);
                site = await _siteService.CreateFromZipAsync(userId, zipBytes, effectiveTitle, description, folder, tagList, assetType, uploadId: uploadId);
            }
            else
            {
                return BadRequest(ApiResponse<object>.Fail(
                    ErrorCodes.INVALID_FORMAT,
                    "支持的文件类型：HTML / ZIP / Markdown / PDF / 视频 / PNG / JPG / GIF / WebP / SVG / AVIF / ICO / BMP"));
            }

            return Ok(ApiResponse<object>.Ok(site));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
        finally
        {
            // 成功和失败都要收尾：不收的话前端那一路轮询会一直转到 TTL 到期，
            // 用户看到的是「解包中」永远不结束——比没有进度还糟
            await _uploadProgress.CompleteAsync(uploadId);
        }
    }

    /// <summary>
    /// 查一次上传解包进度。
    ///
    /// 为什么不是 SSE：上传本身是一次同步 POST，前端在等那个响应，这条只是旁路查询，
    /// 秒级粒度足够，轮询比再拉一条长连接简单得多。
    /// uploadId 由前端生成，跟着上传表单一起发过来；查不到就是还没开始或者已过期。
    /// </summary>
    [HttpGet("upload-progress/{uploadId}")]
    public async Task<IActionResult> GetUploadProgress(string uploadId)
    {
        var snap = await _uploadProgress.GetAsync(uploadId);
        if (snap == null)
            return Ok(ApiResponse<object>.Ok(new { pending = true }));

        return Ok(ApiResponse<object>.Ok(new
        {
            snap.DoneFiles,
            snap.TotalFiles,
            snap.EntryFile,
            snap.CurrentPath,
            snap.CurrentSize,
            snap.Finished,
        }));
    }

    // ─────────────────────────────────────────────
    // 媒体文件 → 网页壳子
    // ─────────────────────────────────────────────

    private Task<FileStream> OpenMediaArchiveAsync(IFormFile file, string ext, string? title)
    {
        var (assetName, html) = BuildWrapperPage(file.FileName, ext, title);
        return HostedSiteOptimizationService.BuildMediaArchiveAsync(assetName, html, file.Length,
            destination => file.CopyToAsync(destination, HttpContext.RequestAborted));
    }

    private static (string Name, string Html) BuildWrapperPage(
        string originalFileName, string ext, string? title, byte[]? markdown = null)
    {
        // 资产文件名做安全清洗，避免路径穿越
        var safeAssetName = HostedSiteMediaPage.SanitizeFileName(originalFileName);
        var displayTitle = string.IsNullOrWhiteSpace(title)
            ? Path.GetFileNameWithoutExtension(originalFileName)
            : title!.Trim();
        var indexHtml = ext switch
        {
            ".pdf" => BuildPdfWrapper(safeAssetName, displayTitle),
            _ when ImageExtensions.Contains(ext) => BuildImageWrapper(safeAssetName, displayTitle),
            _ when HostedSiteUploadLimits.IsVideoFile(ext) => HostedSiteMediaPage.BuildVideoWrapper(safeAssetName, displayTitle),
            _ when MarkdownExtensions.Contains(ext) && markdown != null => BuildMarkdownWrapper(markdown, displayTitle),
            _ => throw new InvalidOperationException($"未识别的包装类型: {ext}"),
        };
        return (safeAssetName, indexHtml);
    }

    /// <summary>包装小文件与需要读取正文的 Markdown，生成入口页面和原始资源。</summary>
    internal static byte[] BuildWrapperZip(string originalFileName, byte[] fileBytes, string ext, string? title)
    {
        var (safeAssetName, indexHtml) = BuildWrapperPage(originalFileName, ext, title, fileBytes);
        using var ms = new MemoryStream();
        using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
        {
            // index.html 入口
            var indexEntry = zip.CreateEntry("index.html", CompressionLevel.Optimal);
            using (var s = indexEntry.Open())
            {
                var bytes = Encoding.UTF8.GetBytes(indexHtml);
                s.Write(bytes, 0, bytes.Length);
            }
            // Markdown 不需要保留原文件（已渲染入 HTML）；视频 / PDF 必须保留
            if (!MarkdownExtensions.Contains(ext))
            {
                var assetEntry = zip.CreateEntry(safeAssetName, CompressionLevel.NoCompression);
                using var s = assetEntry.Open();
                s.Write(fileBytes, 0, fileBytes.Length);
            }
        }
        return ms.ToArray();
    }

    private static string BuildImageWrapper(string assetName, string title)
    {
        var safeTitle = HtmlEscape(title);
        var urlAsset = UrlEncodeFilename(assetName);
        return $$$"""
        <!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
        <meta name="viewport" content="width=device-width,initial-scale=1"><title>{{{safeTitle}}}</title>
        <style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center}
        img{display:block;max-width:100%;max-height:100vh;object-fit:contain}</style></head>
        <body><img src="{{{urlAsset}}}" alt="{{{safeTitle}}}"></body></html>
        """;
    }

    private static string HtmlEscape(string s)
        => System.Net.WebUtility.HtmlEncode(s ?? string.Empty);

    // 资产文件名作 URL 用时必须 percent-encode，否则 `demo#1.pdf` 里的 `#` 会被浏览器
    // 当成 fragment、`?` 当成 query，导致 <iframe src> / <a href> / <source src>
    // 实际请求的是被截断后的路径。EscapeDataString 输出只含 unreserved 字符 (A-Za-z0-9-._~)
    // 或 %XX，本身就是 HTML 属性安全的，不需要再 HtmlEscape。
    private static string UrlEncodeFilename(string s)
        => Uri.EscapeDataString(s ?? string.Empty);

    private static string BuildPdfWrapper(string assetName, string title)
    {
        var safeTitle = HtmlEscape(title);
        var urlAsset = UrlEncodeFilename(assetName);
        // 用 PDF.js 把 PDF 渲染成 <canvas>，而不是 <iframe src="*.pdf"> 内嵌浏览器原生 PDF 阅读器。
        // 移动端 Safari / 微信内置 WebView（iOS WKWebView、Android X5）都不支持在 iframe 里显示 PDF，
        // 导致转发出去的链接在手机 / 微信里打开一片空白——这正是本次要修的问题。canvas 渲染全平台通用。
        // 加载失败时降级为「点此下载 / 在浏览器打开」直链，绝不留白（呼应 CLAUDE.md §6 禁止空白等待）。
        return $$$"""
        <!DOCTYPE html>
        <html lang="zh-CN">
        <head>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0" />
          <title>{{{safeTitle}}}</title>
          <style>
            html,body{margin:0;padding:0;background:#1a1a1f;color:#e8e8ec;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;}
            #bar{position:sticky;top:0;z-index:10;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;background:rgba(20,20,26,0.95);border-bottom:1px solid rgba(255,255,255,0.08);font-size:13px;}
            #bar .t{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#fff;}
            #bar a{color:#7dd3fc;text-decoration:none;white-space:nowrap;flex-shrink:0;}
            #status{padding:48px 24px;text-align:center;color:#9ca3af;font-size:14px;line-height:1.8;}
            #pages{display:flex;flex-direction:column;align-items:center;gap:12px;padding:12px 8px 56px;}
            #pages canvas{max-width:100%;height:auto;background:#fff;border-radius:4px;box-shadow:0 4px 24px rgba(0,0,0,0.5);}
            .spin{display:inline-block;width:22px;height:22px;border:3px solid rgba(255,255,255,0.18);border-top-color:#7dd3fc;border-radius:50%;animation:spin .8s linear infinite;vertical-align:middle;margin-right:8px;}
            @keyframes spin {
              to { transform: rotate(360deg); }
            }
          </style>
        </head>
        <body>
          <div id="bar">
            <span class="t">{{{safeTitle}}}</span>
            <a href="{{{urlAsset}}}" target="_blank" rel="noopener">下载 / 在浏览器打开</a>
          </div>
          <div id="status"><span class="spin"></span>正在加载 PDF…</div>
          <div id="pages"></div>
          <noscript><div id="status">浏览器未启用 JavaScript，<a href="{{{urlAsset}}}" style="color:#7dd3fc;">点此下载 PDF</a>。</div></noscript>
          <script>
          (function(){
            var PDF_URL = "{{{urlAsset}}}";
            var CDN = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/legacy/build/";
            var statusEl = document.getElementById("status");
            var pagesEl = document.getElementById("pages");
            function fail(msg){
              if(!statusEl){ return; }
              statusEl.style.display = "block";
              statusEl.innerHTML = msg + ' <a href="' + PDF_URL + '" target="_blank" rel="noopener" style="color:#7dd3fc;">点此下载或在浏览器打开</a>。';
            }
            function loadScript(src){
              return new Promise(function(resolve, reject){
                var s = document.createElement("script");
                s.src = src; s.onload = resolve; s.onerror = reject;
                document.head.appendChild(s);
              });
            }
            // 闹钟必须罩住**整条初始化链**，不能只罩第一个 script。
            // 只罩第一个的话：pdf.min.js 命中缓存秒回、闹钟被清掉，接着 pdf.worker.min.js 挂起，
            // getDocument 的 promise 就永远悬着，既不 resolve 也不 reject，catch 走不到，
            // 页面照旧永久停在「正在加载 PDF…」——承诺的兜底等于没有。
            // CDN 域名在部分网络里是挂起而不是快速失败，所以 onerror 一个信号靠不住。
            var deadline = new Promise(function(_, reject){
              setTimeout(function(){ reject(new Error("timeout")); }, 20000);
            });
            var ready = loadScript(CDN + "pdf.min.js").then(function(){
              var lib = window.pdfjsLib || window["pdfjs-dist/build/pdf"];
              if(!lib){ throw new Error("pdfjs not loaded"); }
              lib.GlobalWorkerOptions.workerSrc = CDN + "pdf.worker.min.js";
              return lib.getDocument({ url: PDF_URL }).promise;
            });
            // 闹钟只罩到「文档就绪」为止，**不罩逐页渲染**。罩住渲染的话，大 PDF 慢慢画超过
            // 20s 就会在已经画出来的页面上盖一条「加载失败」——那正是 #1356 本来要修的那种谎报。
            Promise.race([ready, deadline]).catch(function(){ fail("PDF 在线预览加载失败。"); });
            ready.then(function(pdf){
              if(statusEl){ statusEl.style.display = "none"; }
              var maxBitmapPixels = 16777216;
              var dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
              var renderOne = function(num){
                return pdf.getPage(num).then(function(page){
                  var base = page.getViewport({ scale: 1 });
                  var availableWidth = Math.max((pagesEl.clientWidth || window.innerWidth || 360) - 16, 320);
                  var cssWidth = Math.floor(Math.min(availableWidth, 1100));
                  var cssScale = cssWidth / base.width;
                  var cssHeight = Math.floor(cssWidth * base.height / base.width);
                  var renderScale = cssScale * dpr;
                  var estimatedPixels = (base.width * renderScale) * (base.height * renderScale);
                  if(estimatedPixels > maxBitmapPixels){
                    renderScale = renderScale * Math.sqrt(maxBitmapPixels / estimatedPixels);
                  }
                  var vp = page.getViewport({ scale: renderScale });
                  var canvas = document.createElement("canvas");
                  var ctx = canvas.getContext("2d", { alpha: false });
                  canvas.width = Math.floor(vp.width);
                  canvas.height = Math.floor(vp.height);
                  canvas.style.width = cssWidth + "px";
                  canvas.style.height = cssHeight + "px";
                  pagesEl.appendChild(canvas);
                  if(ctx){ ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height); }
                  return page.render({ canvasContext: ctx, viewport: vp }).promise;
                });
              };
              var chain = Promise.resolve();
              for(var i = 1; i <= pdf.numPages; i++){
                (function(n){ chain = chain.then(function(){ return renderOne(n); }); })(i);
              }
              return chain;
            }).catch(function(){
              // 渲染阶段自己出错仍要如实告知（此时 race 那条可能早已 resolve）
              fail("PDF 在线预览加载失败。");
            });
          })();
          </script>
        </body>
        </html>
        """;
    }

    private static string BuildMarkdownWrapper(byte[] mdBytes, string title)
    {
        var text = Encoding.UTF8.GetString(mdBytes);
        // .DisableHtml(): Markdig 默认透传原始 HTML 块，用户上传含 <script>alert()</script>
        // 的 .md 会变成网页托管的可执行 XSS。Markdown 被普遍认为是"安全文本"，用户上传
        // 不可信 .md 时不会意识到嵌入脚本能跑。关闭原始 HTML 透传等价于 GitHub README
        // 的渲染策略（白名单/转义）。（Cursor Bugbot PR #598 抓到）
        var pipeline = new MarkdownPipelineBuilder()
            .UseAdvancedExtensions()
            .UseSoftlineBreakAsHardlineBreak()
            .DisableHtml()
            .Build();
        var bodyHtml = Markdown.ToHtml(text, pipeline);
        var safeTitle = HtmlEscape(title);
        var sb = new StringBuilder();
        sb.AppendLine("<!DOCTYPE html>");
        sb.AppendLine("<html lang=\"zh-CN\">");
        sb.AppendLine("<head>");
        sb.AppendLine("  <meta charset=\"UTF-8\" />");
        sb.AppendLine("  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />");
        sb.Append("  <title>").Append(safeTitle).AppendLine("</title>");
        sb.AppendLine("  <style>");
        sb.AppendLine("    :root{color-scheme:light dark;}");
        sb.AppendLine("    body{margin:0;padding:32px 24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;line-height:1.7;color:#1f2328;background:#fff;}");
        sb.AppendLine("    .markdown-body{max-width:780px;margin:0 auto;}");
        sb.AppendLine("    .markdown-body h1,.markdown-body h2,.markdown-body h3{border-bottom:1px solid #eaecef;padding-bottom:0.3em;margin-top:1.8em;}");
        sb.AppendLine("    .markdown-body pre{background:#f6f8fa;padding:16px;border-radius:6px;overflow:auto;}");
        sb.AppendLine("    .markdown-body code{background:rgba(175,184,193,0.2);padding:.2em .4em;border-radius:6px;font-size:85%;}");
        sb.AppendLine("    .markdown-body pre code{background:transparent;padding:0;}");
        sb.AppendLine("    .markdown-body img{max-width:100%;}");
        sb.AppendLine("    .markdown-body blockquote{border-left:4px solid #d0d7de;padding:0 1em;color:#57606a;margin:0;}");
        sb.AppendLine("    .markdown-body table{border-collapse:collapse;}");
        sb.AppendLine("    .markdown-body th,.markdown-body td{border:1px solid #d0d7de;padding:6px 13px;}");
        sb.AppendLine("    @media (prefers-color-scheme: dark){");
        sb.AppendLine("      body{background:#0d1117;color:#e6edf3;}");
        sb.AppendLine("      .markdown-body h1,.markdown-body h2,.markdown-body h3{border-bottom-color:#30363d;}");
        sb.AppendLine("      .markdown-body pre{background:#161b22;}");
        sb.AppendLine("      .markdown-body code{background:rgba(110,118,129,0.4);}");
        sb.AppendLine("      .markdown-body blockquote{border-left-color:#30363d;color:#8b949e;}");
        sb.AppendLine("      .markdown-body th,.markdown-body td{border-color:#30363d;}");
        sb.AppendLine("    }");
        sb.AppendLine("  </style>");
        sb.AppendLine("</head>");
        sb.AppendLine("<body>");
        sb.AppendLine("  <article class=\"markdown-body\">");
        sb.AppendLine(bodyHtml);
        sb.AppendLine("  </article>");
        sb.AppendLine("</body>");
        sb.AppendLine("</html>");
        return sb.ToString();
    }

    /// <summary>从 HTML 内容直接创建站点（供工作流/API 调用）</summary>
    [HttpPost("from-content")]
    public async Task<IActionResult> CreateFromContent([FromBody] CreateFromContentRequest req)
    {
        if (string.IsNullOrWhiteSpace(req.HtmlContent))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "htmlContent 不能为空"));
        var documentType = string.IsNullOrWhiteSpace(req.DocumentType) ? null : req.DocumentType.Trim();
        if (documentType != null && !WritingTemplateRegistry.All.Any(template => template.Type == documentType))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请选择有效的文档类型"));

        var site = await _siteService.CreateFromContentAsync(
            GetUserId(), req.HtmlContent,
            req.Title, req.Description,
            req.SourceType ?? "api", req.SourceRef,
            req.Tags, req.Folder);

        var documentInfo = CollectionDocumentText(req.HtmlContent);
        site.DocumentHeadings = documentInfo.Headings; site.DocumentTextExcerpt = documentInfo.Excerpt;
        site.WritingTemplateId = WritingTemplateRegistry.Find(req.WritingTemplateId ?? "")?.Id;
        site.DocumentType = documentType;
        await _db.HostedSites.UpdateOneAsync(s => s.Id == site.Id && s.OwnerUserId == GetUserId(),
            Builders<HostedSite>.Update.Set(s => s.DocumentHeadings, site.DocumentHeadings)
                .Set(s => s.DocumentTextExcerpt, site.DocumentTextExcerpt).Set(s => s.WritingTemplateId, site.WritingTemplateId)
                .Set(s => s.DocumentType, site.DocumentType));

        return Ok(ApiResponse<object>.Ok(site));
    }

    // ─────────────────────────────────────────────
    // CRUD
    // ─────────────────────────────────────────────


    /// <summary>
    /// 每个站点的独立访客数（卡片上的「N 访客」）。
    ///
    /// 去重键：登录访客用 ViewerUserId，匿名访客退回 IP —— 与访客抽屉同一口径。
    /// 一次聚合把整页站点数完，不按站点逐个查（列表一页最多 200 个站点）。
    /// 站点没有任何访问记录时不出现在返回里，前端据此显示 0 而不是编一个数。
    /// </summary>
    /// <summary>
    /// 每个站点的访问次数、独立访客与最近访问。
    ///
    /// 必须并两个来源：站内访问记在 SiteViewEvents（登录用户直接打开或团队内访问），
    /// 而公开分享链接的访问记在 ShareViewLogs、按分享而不是按站点存。只数前者的话，
    /// 一个只通过分享链接传播的站点在卡片上永远是「0 访客」——那不是「没人看」，
    /// 是我们没去数。两边的身份口径一样（登录用 ViewerUserId，匿名退回 IP），
    /// 所以按同一访客和固定半小时时段合并，避免一次打开在两端被重复计数。
    /// </summary>
    private async Task<Dictionary<string, HostedSiteTraffic>> BuildTrafficAsync(
        IReadOnlyCollection<HostedSite> sites, string viewerUserId, ISet<string> openedSites)
    {
        var buckets = sites.ToDictionary(site => site.Id, site => new HostedSiteTrafficAccumulator(site.OwnerUserId));
        var ids = buckets.Keys.ToList();
        if (ids.Count == 0) return new Dictionary<string, HostedSiteTraffic>();

        // 同一来源先在数据库中合并到访客/半小时时段，跨来源再按同一键合并。
        BsonDocument Group(string target) => new("$group", new BsonDocument
        {
            { "_id", new BsonDocument
                {
                    { "target", "$" + target },
                    { "user", new BsonDocument("$ifNull", new BsonArray { "$ViewerUserId", "" }) },
                    { "ip", new BsonDocument("$cond", new BsonArray
                        {
                            new BsonDocument("$eq", new BsonArray { new BsonDocument("$ifNull", new BsonArray { "$ViewerUserId", "" }), "" }),
                            new BsonDocument("$ifNull", new BsonArray { "$IpAddress", "" }), "",
                        }) },
                    { "window", new BsonDocument("$floor", new BsonDocument("$divide", new BsonArray
                        { new BsonDocument("$toLong", "$ViewedAt"), HostedSiteTrafficAccumulator.WindowMilliseconds })) },
                }
            },
            { "lastViewedAt", new BsonDocument("$max", "$ViewedAt") },
        });
        void Add(string siteId, BsonDocument row, bool provesOpened)
        {
            if (!buckets.TryGetValue(siteId, out var bucket)) return;
            var key = row["_id"].AsBsonDocument;
            var user = key["user"].AsString;
            bucket.Add(user, key["ip"].AsString, row["lastViewedAt"].ToUniversalTime());
            if (provesOpened && user == viewerUserId) openedSites.Add(siteId);
        }

        var sitePipeline = new[]
        {
            new BsonDocument("$match", new BsonDocument("SiteId", new BsonDocument("$in", new BsonArray(ids)))),
            Group("SiteId"),
        };
        using (var cursor = await _db.SiteViewEvents.AggregateAsync<BsonDocument>(sitePipeline))
            while (await cursor.MoveNextAsync())
                foreach (var row in cursor.Current) Add(row["_id"].AsBsonDocument["target"].AsString, row, true);

        // 包含站内便捷链以及已撤销/已过期链接的历史；链接状态不能抹去已发生的访问。
        var fb = Builders<WebPageShareLink>.Filter;
        var shares = await _db.WebPageShareLinks
            .Find(fb.Or(fb.AnyIn(x => x.SiteIds, ids), fb.In(x => x.SiteId, ids)))
            .Project<WebPageShareLink>(Builders<WebPageShareLink>.Projection
                .Include(x => x.Id).Include(x => x.SiteId).Include(x => x.SiteIds)
                .Include(x => x.Purpose).Include(x => x.IsRevoked).Include(x => x.ExpiresAt))
            .ToListAsync();
        var now = DateTime.UtcNow;
        foreach (var share in shares.Where(share => share.Purpose != "visit" && !share.IsRevoked && (share.ExpiresAt == null || share.ExpiresAt > now)))
            foreach (var siteId in share.TargetSiteIds().Distinct())
                if (buckets.TryGetValue(siteId, out var bucket)) bucket.Value.ActiveShareLinks++;
        var shareToSites = shares.ToDictionary(share => share.Id, share => share.TargetSiteIds().Distinct().ToList());
        if (shareToSites.Count > 0)
        {
            var sharePipeline = new[]
            {
                new BsonDocument("$match", new BsonDocument("ShareId", new BsonDocument("$in", new BsonArray(shareToSites.Keys)))),
                Group("ShareId"),
            };
            using var cursor = await _db.ShareViewLogs.AggregateAsync<BsonDocument>(sharePipeline);
            while (await cursor.MoveNextAsync())
                foreach (var row in cursor.Current)
                {
                    var targets = shareToSites[row["_id"].AsBsonDocument["target"].AsString];
                    foreach (var siteId in targets) Add(siteId, row, targets.Count == 1);
                }
        }
        return sites.Select(site => (site.Id, Summary: buckets[site.Id].Build(site.ViewCount)))
            .Where(item => item.Summary != null).ToDictionary(item => item.Id, item => item.Summary!);
    }

    private async Task<Dictionary<string, HostedSiteActivity>> BuildActivityAsync(
        IReadOnlyCollection<HostedSite> sites, ISet<string> openedSites)
    {
        var now = DateTime.UtcNow;
        var result = sites.ToDictionary(site => site.Id, site => new HostedSiteActivity
        {
            IsNew = HostedSiteActivityPolicy.IsNew(site.CreatedAt, openedSites.Contains(site.Id), now),
        });
        if (result.Count == 0) return result;
        var filter = Builders<HostedSiteRevision>.Filter.In(revision => revision.SiteId, result.Keys)
            & Builders<HostedSiteRevision>.Filter.Where(HostedSiteActivityPolicy.PublishedEdit);
        var counts = await _db.HostedSiteRevisions.Aggregate().Match(filter)
            .Group<BsonDocument>(new BsonDocument
            {
                { "_id", "$SiteId" }, { "count", new BsonDocument("$sum", 1) },
            }).ToListAsync(CancellationToken.None);
        foreach (var count in counts)
            if (result.TryGetValue(count["_id"].AsString, out var activity)) activity.EditCount = count["count"].ToInt64();
        return result;
    }

    /// <summary>获取站点列表。scope=team + teamId 时返回该团队共享的站点（含创建者头像昵称），默认返回我的</summary>
    [HttpGet]
    public async Task<IActionResult> List(
        [FromQuery] string? keyword,
        [FromQuery] string? folder,
        [FromQuery] string? tag,
        [FromQuery] string? sourceType,
        [FromQuery] string sort = "newest",
        [FromQuery] int skip = 0,
        [FromQuery] int limit = 50,
        [FromQuery] string? scope = null,
        [FromQuery] string? teamId = null)
    {
        var userId = GetUserId();
        var (items, total) = await _siteService.ListAsync(
            userId, keyword, folder, tag, sourceType, sort, skip, limit, scope, teamId);

        // 三个访问指标共用记录范围；旧 visitors 映射继续供现有消费方使用，旧累计浏览不覆盖。
        var openedSites = new HashSet<string>(StringComparer.Ordinal);
        var traffic = await BuildTrafficAsync(items, userId, openedSites);
        var visitors = traffic.ToDictionary(kv => kv.Key, kv => kv.Value.All.Visitors);
        var activity = await BuildActivityAsync(items, openedSites);
        foreach (var site in items)
            site.CoverImageUrl = (_reviewStorage?.DirectFilms).Resolve(site.Id, site.CoverImageUrl);

        // 团队作用域：附带创建者头像/昵称（卡片左下角展示）+ 我在该团队的网页托管有效角色
        //（owner/editor/viewer），前端据此隐藏 viewer 的编辑/删除/分享入口。即使列表为空也返回角色。
        // teamId 为空 = 跨团队聚合视图（知识库团队空间消费），无单团队角色概念，仅附带 owners。
        if (string.Equals(scope, "team", StringComparison.OrdinalIgnoreCase))
        {
            var owners = items.Count > 0
                ? await BuildUserCardsAsync(items.Select(s => s.OwnerUserId))
                : new Dictionary<string, object>();
            if (!string.IsNullOrWhiteSpace(teamId))
            {
                var myRoles = await _teams.GetMyWebHostingTeamRolesAsync(userId);
                var myWebHostingRole = myRoles.GetValueOrDefault(teamId);
                return Ok(ApiResponse<object>.Ok(new { items, total, owners, myWebHostingRole, visitors, activity, traffic }));
            }
            return Ok(ApiResponse<object>.Ok(new { items, total, owners, visitors, activity, traffic }));
        }

        return Ok(ApiResponse<object>.Ok(new { items, total, visitors, activity, traffic }));
    }

    /// <summary>设置站点分享到的团队（仅 owner 可调）</summary>
    [HttpPatch("{id}/teams")]
    public async Task<IActionResult> SetTeams(string id, [FromBody] SetSiteTeamsRequest req)
    {
        try
        {
            var updated = await _siteService.SetSharedTeamsAsync(id, GetUserId(), req.TeamIds ?? new List<string>());
            if (updated == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在或无权限"));
            return Ok(ApiResponse<object>.Ok(updated));
        }
        catch (UnauthorizedAccessException ex)
        {
            // 请求包含我无编辑权的团队：返回 403，前端据此提示而非误报成功（默认走 ExceptionMiddleware 会变 401）
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, ex.Message));
        }
    }

    // ─────────────────────────────────────────────
    // 团队空间分组（专题 / 日常分类）
    // ─────────────────────────────────────────────

    /// <summary>我在该团队是否具备网页托管编辑权（owner/editor）</summary>
    private async Task<bool> CanEditInTeamAsync(string userId, string teamId)
    {
        var roles = await _teams.GetMyWebHostingTeamRolesAsync(userId);
        return roles.TryGetValue(teamId, out var r)
               && (r == WebHostingRoles.Owner || r == WebHostingRoles.Editor);
    }

    /// <summary>我在该团队的空间级网页托管角色（null = 非成员）</summary>
    private async Task<string?> GetMySpaceRoleAsync(string userId, string teamId)
    {
        var roles = await _teams.GetMyWebHostingTeamRolesAsync(userId);
        return roles.TryGetValue(teamId, out var r) ? r : null;
    }

    /// <summary>我在该团队的角色标签（非成员 = 空列表）</summary>
    private async Task<List<string>> GetMyLabelsAsync(string userId, string teamId)
    {
        var member = await _db.TeamMembers.Find(m => m.TeamId == teamId && m.UserId == userId).FirstOrDefaultAsync();
        return member?.Labels ?? new List<string>();
    }

    /// <summary>解析我对某分组的有效角色（受限分组按授权规则裁剪；null = 不可见）</summary>
    private async Task<string?> ResolveMyGroupRoleAsync(string userId, WebPageGroup group)
    {
        var spaceRole = await GetMySpaceRoleAsync(userId, group.TeamId);
        if (spaceRole == null) return null;
        if (!WebPageGroupAccess.IsRestricted(group)) return spaceRole;
        var labels = await GetMyLabelsAsync(userId, group.TeamId);
        return WebPageGroupAccess.ResolveGroupRole(spaceRole, group, userId, labels);
    }

    /// <summary>列出团队空间的分组（专题 + 日常分类；受限分组仅对授权成员与空间 owner 可见）</summary>
    [HttpGet("groups")]
    public async Task<IActionResult> ListGroups([FromQuery] string teamId)
    {
        var userId = GetUserId();
        if (string.IsNullOrWhiteSpace(teamId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "teamId 不能为空"));
        var spaceRole = await GetMySpaceRoleAsync(userId, teamId);
        if (spaceRole == null)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "你不是该团队成员"));

        var groups = await _db.WebPageGroups.Find(g => g.TeamId == teamId)
            .Sort(Builders<WebPageGroup>.Sort.Ascending(g => g.SortOrder).Ascending(g => g.CreatedAt))
            .ToListAsync();

        var labels = await GetMyLabelsAsync(userId, teamId);
        var visible = new List<object>();
        foreach (var g in groups)
        {
            var myGroupRole = WebPageGroupAccess.ResolveGroupRole(spaceRole, g, userId, labels);
            if (myGroupRole == null) continue; // 受限分组未授权：完全不可见
            visible.Add(new
            {
                g.Id,
                g.TeamId,
                g.Kind,
                g.Name,
                g.SortOrder,
                g.CreatedBy,
                g.Visibility,
                // 授权规则仅回给能管理分组权限的空间 owner（避免向普通成员泄露授权名单）
                AccessRules = spaceRole == WebHostingRoles.Owner ? g.AccessRules : null,
                g.CreatedAt,
                g.UpdatedAt,
                MyGroupRole = myGroupRole,
            });
        }
        return Ok(ApiResponse<object>.Ok(new { groups = visible }));
    }

    /// <summary>
    /// 设置分组的可见性与授权规则（仅空间 owner 可调）。
    /// visibility=inherit 时规则被清空；restricted 时按 rules 授权（user 按成员、label 按角色标签）。
    /// </summary>
    [HttpPut("groups/{groupId}/access")]
    public async Task<IActionResult> UpdateGroupAccess(string groupId, [FromBody] UpdateGroupAccessRequest req)
    {
        var userId = GetUserId();
        var group = await _db.WebPageGroups.Find(g => g.Id == groupId).FirstOrDefaultAsync();
        if (group == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分组不存在"));
        var spaceRole = await GetMySpaceRoleAsync(userId, group.TeamId);
        if (spaceRole != WebHostingRoles.Owner)
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "仅空间所有者可设置分组权限"));

        var visibility = req.Visibility?.Trim().ToLowerInvariant();
        if (visibility != WebPageGroupVisibility.Inherit && visibility != WebPageGroupVisibility.Restricted)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "visibility 必须是 inherit 或 restricted"));

        var rules = new List<WebPageGroupAccessRule>();
        if (visibility == WebPageGroupVisibility.Restricted)
        {
            foreach (var r in req.Rules ?? new List<GroupAccessRuleInput>())
            {
                var subjectType = r.SubjectType?.Trim().ToLowerInvariant();
                var subjectId = r.SubjectId?.Trim();
                var role = r.Role?.Trim().ToLowerInvariant();
                if (subjectType != WebPageGroupSubjectType.User && subjectType != WebPageGroupSubjectType.Label)
                    return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "subjectType 必须是 user 或 label"));
                if (string.IsNullOrWhiteSpace(subjectId))
                    return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "subjectId 不能为空"));
                if (role != WebHostingRoles.Viewer && role != WebHostingRoles.Editor)
                    return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "分组角色只能是 viewer 或 editor"));
                rules.Add(new WebPageGroupAccessRule { SubjectType = subjectType!, SubjectId = subjectId!, Role = role! });
            }
            if (rules.Count > 100)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "授权规则最多 100 条"));
        }

        await _db.WebPageGroups.UpdateOneAsync(
            g => g.Id == groupId,
            Builders<WebPageGroup>.Update
                .Set(g => g.Visibility, visibility!)
                .Set(g => g.AccessRules, rules)
                .Set(g => g.UpdatedAt, DateTime.UtcNow));
        var updated = await _db.WebPageGroups.Find(g => g.Id == groupId).FirstOrDefaultAsync();
        return Ok(ApiResponse<object>.Ok(updated));
    }

    /// <summary>创建团队空间分组（可先建空分组再加内容；需团队内网页托管编辑权）</summary>
    [HttpPost("groups")]
    public async Task<IActionResult> CreateGroup([FromBody] CreateWebPageGroupRequest req)
    {
        var userId = GetUserId();
        var name = req.Name?.Trim();
        if (string.IsNullOrWhiteSpace(req.TeamId) || string.IsNullOrWhiteSpace(name))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "teamId 和 name 不能为空"));
        var kind = req.Kind?.Trim().ToLowerInvariant();
        if (kind != WebPageGroupKind.Topic && kind != WebPageGroupKind.Daily)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "kind 必须是 topic 或 daily"));
        if (!await CanEditInTeamAsync(userId, req.TeamId))
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "你在该团队是只读或非成员角色，无法创建分组"));

        var dup = await _db.WebPageGroups.Find(g => g.TeamId == req.TeamId && g.Kind == kind && g.Name == name)
            .FirstOrDefaultAsync();
        if (dup != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "同类型下已存在同名分组"));

        var group = new WebPageGroup
        {
            TeamId = req.TeamId,
            Kind = kind,
            Name = name,
            SortOrder = req.SortOrder ?? 0,
            CreatedBy = userId,
        };
        await _db.WebPageGroups.InsertOneAsync(group);
        return Ok(ApiResponse<object>.Ok(group));
    }

    /// <summary>重命名/调序团队空间分组（需团队内网页托管编辑权）</summary>
    [HttpPut("groups/{groupId}")]
    public async Task<IActionResult> UpdateGroup(string groupId, [FromBody] UpdateWebPageGroupRequest req)
    {
        var userId = GetUserId();
        var group = await _db.WebPageGroups.Find(g => g.Id == groupId).FirstOrDefaultAsync();
        if (group == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分组不存在"));
        if (!await CanEditInTeamAsync(userId, group.TeamId))
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "你在该团队是只读或非成员角色，无法修改分组"));

        // 受限分组：还需分组级编辑权（空间 editor 未被授权时同样不可改）
        if (WebPageGroupAccess.IsRestricted(group))
        {
            var myGroupRole = await ResolveMyGroupRoleAsync(userId, group);
            if (myGroupRole != WebHostingRoles.Owner && myGroupRole != WebHostingRoles.Editor)
                return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "你在该受限分组没有编辑权"));
        }

        var update = Builders<WebPageGroup>.Update.Set(g => g.UpdatedAt, DateTime.UtcNow);
        var name = req.Name?.Trim();
        if (!string.IsNullOrWhiteSpace(name)) update = update.Set(g => g.Name, name);
        if (req.SortOrder.HasValue) update = update.Set(g => g.SortOrder, req.SortOrder.Value);
        await _db.WebPageGroups.UpdateOneAsync(g => g.Id == groupId, update);
        var updated = await _db.WebPageGroups.Find(g => g.Id == groupId).FirstOrDefaultAsync();
        return Ok(ApiResponse<object>.Ok(updated));
    }

    /// <summary>删除团队空间分组（组内站点的 GroupId 清空回到「未分组」，站点本身不动）</summary>
    [HttpDelete("groups/{groupId}")]
    public async Task<IActionResult> DeleteGroup(string groupId)
    {
        var userId = GetUserId();
        var group = await _db.WebPageGroups.Find(g => g.Id == groupId).FirstOrDefaultAsync();
        if (group == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分组不存在"));
        if (!await CanEditInTeamAsync(userId, group.TeamId))
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "你在该团队是只读或非成员角色，无法删除分组"));
        // 受限分组：还需分组级编辑权
        if (WebPageGroupAccess.IsRestricted(group))
        {
            var myGroupRole = await ResolveMyGroupRoleAsync(userId, group);
            if (myGroupRole != WebHostingRoles.Owner && myGroupRole != WebHostingRoles.Editor)
                return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "你在该受限分组没有编辑权"));
        }

        await _db.HostedSites.UpdateManyAsync(
            s => s.GroupId == groupId,
            Builders<HostedSite>.Update.Set(s => s.GroupId, null));
        await _db.WebPageGroups.DeleteOneAsync(g => g.Id == groupId);
        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    /// <summary>设置站点的团队分组归属（groupId 为空 = 移出分组；需站点创建者或团队编辑权）</summary>
    [HttpPatch("{id}/group")]
    public async Task<IActionResult> SetSiteGroup(string id, [FromBody] SetSiteGroupRequest req)
    {
        var userId = GetUserId();
        var site = await _db.HostedSites.Find(s => s.Id == id).FirstOrDefaultAsync();
        if (site == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));

        string? targetGroupId = null;
        if (!string.IsNullOrWhiteSpace(req.GroupId))
        {
            var group = await _db.WebPageGroups.Find(g => g.Id == req.GroupId).FirstOrDefaultAsync();
            if (group == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分组不存在"));
            // 分组必须属于站点已共享到的团队，防止跨团队挂靠
            if (!(site.SharedTeamIds ?? new List<string>()).Contains(group.TeamId))
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "站点未共享到该分组所属团队"));
            if (site.OwnerUserId != userId && !await CanEditInTeamAsync(userId, group.TeamId))
                return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "你在该团队是只读角色，无法调整分组"));
            // 受限分组：任何人（含站点创建者）往里放内容都需分组级编辑权
            if (WebPageGroupAccess.IsRestricted(group))
            {
                var myGroupRole = await ResolveMyGroupRoleAsync(userId, group);
                if (myGroupRole != WebHostingRoles.Owner && myGroupRole != WebHostingRoles.Editor)
                    return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "你在该受限分组没有编辑权，无法将网页移入"));
            }
            targetGroupId = group.Id;
        }
        else
        {
            // 移出分组：站点创建者，或站点所在任一团队的编辑权
            var allowed = site.OwnerUserId == userId;
            if (!allowed)
            {
                foreach (var tid in site.SharedTeamIds ?? new List<string>())
                {
                    if (await CanEditInTeamAsync(userId, tid)) { allowed = true; break; }
                }
            }
            if (!allowed)
                return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权调整该站点的分组"));
        }

        await _db.HostedSites.UpdateOneAsync(
            s => s.Id == id,
            Builders<HostedSite>.Update.Set(s => s.GroupId, targetGroupId).Set(s => s.UpdatedAt, DateTime.UtcNow));
        site.GroupId = targetGroupId;
        return Ok(ApiResponse<object>.Ok(site));
    }

    /// <summary>把自己的网页物理复制一份进团队空间（副本独立，原件规则不受影响）</summary>
    [HttpPost("{id}/copy-to-team")]
    public async Task<IActionResult> CopyToTeam(string id, [FromBody] CopySiteToTeamRequest req)
    {
        if (string.IsNullOrWhiteSpace(req.TeamId))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "teamId 不能为空"));
        try
        {
            var copy = await _siteService.CopyToTeamAsync(id, GetUserId(), req.TeamId, req.GroupId);
            copy.CoverImageUrl = (_reviewStorage?.DirectFilms).Resolve(copy.Id, copy.CoverImageUrl);
            return Ok(ApiResponse<object>.Ok(copy));
        }
        catch (KeyNotFoundException ex)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, ex.Message));
        }
        catch (UnauthorizedAccessException ex)
        {
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, ex.Message));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>批量加载用户展示卡（userId → 昵称 + 头像文件名），前端据此渲染头像</summary>
    private async Task<Dictionary<string, object>> BuildUserCardsAsync(IEnumerable<string> userIds)
    {
        var ids = userIds.Where(u => !string.IsNullOrWhiteSpace(u)).Distinct().ToList();
        var map = new Dictionary<string, object>();
        if (ids.Count == 0) return map;

        var users = await _db.Users.Find(u => ids.Contains(u.UserId)).ToListAsync();
        foreach (var u in users)
        {
            map[u.UserId] = new
            {
                userId = u.UserId,
                displayName = !string.IsNullOrWhiteSpace(u.DisplayName) ? u.DisplayName : u.Username,
                avatarFileName = u.AvatarFileName,
            };
        }
        return map;
    }

    /// <summary>获取站点详情</summary>
    [HttpGet("{id}")]
    public async Task<IActionResult> Get(string id)
    {
        var site = await _siteService.GetByIdAsync(id, GetUserId());
        if (site == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
        site.CoverImageUrl = (_reviewStorage?.DirectFilms).Resolve(site.Id, site.CoverImageUrl);
        return Ok(ApiResponse<object>.Ok(site));
    }

    [HttpGet("{id}/information-delivery")]
    public async Task<IActionResult> GetInformationDeliveryEntry(string id, CancellationToken ct)
    {
        var site = await _siteService.GetByIdAsync(id, GetUserId());
        var reference = site?.SourceRef?.Split(':');
        if (site?.SourceType != "information-delivery" || reference is not ["delivery", var runId, _]
            || !Guid.TryParseExact(runId, "N", out _))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "找不到成品归档入口"));

        var run = await _db.FindDesignArtifactRunHistoryAsync(item => item.Id == runId && item.Status == RunStatuses.Done
            && item.DeliveryArchive != null && item.DeliveryArchive.Target == "web-hosting"
            && item.DeliveryArchive.ArtifactId == id && item.DeliveryArchive.ResultHash == item.WorkspaceResultSha256, ct);
        if (run?.DeliveryArchive is not { } archive)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "找不到成品归档入口"));
        return Ok(ApiResponse<object>.Ok(new { readerPath = DocumentStoreController.DeliveryReaderPath(archive.StoreId, runId) }));
    }

    /// <summary>读取站点入口 HTML 原文（owner / 共享团队成员可读）。
    /// 服务端代理取回，绕开浏览器跨域限制；供「知识库从网页托管导入」等场景使用。
    /// 仅适用 HTML 入口的站点；包装资产站（pdf/video/markdown）与超大文件拒绝。</summary>
    [HttpGet("{id}/content")]
    public async Task<IActionResult> GetSiteContent(string id, [FromQuery] bool preview = false, [FromQuery] string? relatedFrom = null)
    {
        if (relatedFrom != null)
        {
            Response.Headers.CacheControl = "private, no-store";
            var source = preview ? await _siteService.GetByIdAsync(relatedFrom, GetUserId()) : null;
            var target = source == null ? null : await ResolveManualPreviewAsync(source, id);
            return target == null ? RelatedNotFound() : await FetchSiteHtmlResultAsync(target, preview: true);
        }
        var site = await _siteService.GetByIdAsync(id, GetUserId());
        if (site == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在或无权访问"));
        return await FetchSiteHtmlResultAsync(site, preview);
    }

    /// <summary>
    /// 经分享链接读取站点入口 HTML 原文（匿名可访问，走分享门禁）。
    ///
    /// 为什么必须有这条：托管内容在独立域名（与主站刻意跨域隔离，防止用户上传的 HTML 触达主站登录态），
    /// 该域名不返回 Access-Control-Allow-Origin，浏览器侧 fetch 一律被 CORS 拦掉。预览页要拿原文注入
    /// srcDoc 渲染，只能走服务端同源代理——与 GetSiteContent 同一个取回实现，不另开一套。
    /// </summary>
    [HttpGet("shares/view/{token}/content")]
    [AllowAnonymous]
    public async Task<IActionResult> GetShareSiteContent(string token, [FromQuery] string? siteId, [FromQuery] string? password,
        [FromQuery] string? relatedFrom = null)
    {
        Response.Headers.CacheControl = "private, no-store";
        var viewerUserId = User.Identity?.IsAuthenticated == true ? GetUserId() : null;
        var resolved = await _siteService.ResolveShareSiteAsync(token, relatedFrom ?? siteId, password, viewerUserId);
        if (resolved.Error != null)
            return MapCommentError(resolved.Error, resolved.HttpStatus, resolved.ErrorCode, resolved.RetryAfterSeconds);
        if (resolved.Site == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
        if (relatedFrom != null)
        {
            if (resolved.Share == null || !CanFollowManualLinks(resolved.Share) || relatedFrom != resolved.Site.Id)
                return RelatedNotFound();
            var target = await ResolveManualPreviewAsync(resolved.Site, siteId);
            return target == null ? RelatedNotFound() : await FetchSiteHtmlResultAsync(target, preview: true);
        }
        return await FetchSiteHtmlResultAsync(resolved.Site, preview: true);
    }

    [HttpGet("{id}/annotation-reader")]
    public async Task<IActionResult> GetSiteAnnotationReader(string id, CancellationToken ct)
    {
        var site = await _siteService.GetByIdAsync(id, GetUserId(), ct);
        return site == null ? NotFound() : await AnnotationReaderResultAsync(site, ct);
    }

    [HttpGet("shares/view/{token}/annotation-reader")]
    [AllowAnonymous]
    public async Task<IActionResult> GetShareAnnotationReader(string token, [FromQuery] string? siteId,
        [FromQuery] string? password, CancellationToken ct)
    {
        var viewer = User.Identity?.IsAuthenticated == true ? GetUserId() : null;
        var resolved = await _siteService.ResolveShareSiteAsync(token, siteId, password, viewer);
        if (resolved.Error != null)
            return MapCommentError(resolved.Error, resolved.HttpStatus, resolved.ErrorCode, resolved.RetryAfterSeconds);
        return resolved.Site == null ? NotFound() : await AnnotationReaderResultAsync(resolved.Site, ct);
    }

    private async Task<IActionResult> AnnotationReaderResultAsync(HostedSite site, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(12));
        Response.Headers.CacheControl = "private, no-store";
        try
        {
            var url = await _siteService.GetAnnotationReaderAsync(site, timeout.Token);
            return Ok(ApiResponse<object>.Ok(new { url }));
        }
        catch (Exception error) when (!ct.IsCancellationRequested)
        {
            HttpContext.RequestServices.GetRequiredService<ILogger<WebPagesController>>()
                .LogWarning(error, "站点阅读副本准备未完成，保留原网页 site={SiteId}", site.Id);
            return Ok(ApiResponse<object>.Ok(new { url = (string?)null }));
        }
    }

    /// <summary>
    /// 服务端代理取回站点入口 HTML，绕开浏览器跨域限制。站内路径与分享路径共用，
    /// 保证「什么算可读、多大算超限、失败怎么报」只有一份判定（判据分裂会随时间漂移）。
    /// 仅适用 HTML 入口的站点；包装资产站（pdf/video/markdown）与超大文件拒绝。
    /// </summary>
    /// <summary>
    /// 壳子本身就是完整正文、可以直接当 HTML 读回去的包装类型。
    /// 默认拒绝、这里显式放行：将来新增包装形态时保持今天的行为，
    /// 确认它自包含之后才加进来（default-deny，不靠「忘了排除」来放行）。
    /// </summary>
    private static readonly HashSet<string> SrcDocReadableWrappers =
        new(StringComparer.OrdinalIgnoreCase) { "markdown" };

    private async Task<IActionResult> FetchSiteHtmlResultAsync(HostedSite site, bool preview)
    {
        // 个人与分享入口已各自校验权限。仅双向绑定且归属一致时才允许读取任务的工作区。
        if (IsFilmPreview(site, preview) && HttpContext.RequestServices?.GetService<QuickCreationFilmDelivery>() is { Enabled: true } delivery)
        {
            Response.Headers.CacheControl = "private, no-store";
            var id = site.SourceRef!["code-film:".Length..];
            var scope = DesignArtifactTimingStats.ScopeFilter(DeploymentScope.CurrentDurable)
                & Builders<DesignArtifactRun>.Filter.Where(r => r.Id == id && r.UserId == site.OwnerUserId
                    && r.QuickCreationPublishedSiteId == site.Id && r.Status == RunStatuses.Done
                    && r.QuickCreation != null && r.QuickCreation.BrowserFilm && !r.QuickCreation.Trial);
            var run = await _db.DesignArtifactRuns.Find(scope).FirstOrDefaultAsync(HttpContext.RequestAborted);
            var audio = Request.Query["filmAudio"].ToString();
            var directFilm = run == null ? delivery.AccessSavedSite(site, audio)
                : delivery.Access(run, site.CoverImageUrl, audio, hosted: true);
            if (directFilm == null) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "关联影片不存在或无权查看"));
            return Ok(ApiResponse<object>.Ok(new { siteId = site.Id, title = site.Title, contentType = "text/html", directFilm }));
        }
        // 只拒「壳子里没有正文」的那几类：PDF / 视频壳本身只是一个指向同目录资产的容器，
        // 取回它的 HTML 没有意义，而且它必须以托管域名为文档源才能加载那份资产。
        // Markdown 包装站不同 —— 它的壳子**就是**正文：服务端把 .md 渲染成完整 HTML、
        // 样式内联、没有任何外部引用，恰恰是最适合 srcDoc 的那种页面。
        // 此前一刀切拒绝，导致 MD 站在分享页拿不到原文、只能退回直链 iframe，
        // 而直链正是那条「Chrome 只绘制空白」的路径 —— 用户看到的就是标题栏下面一片白。
        if (!string.IsNullOrEmpty(site.WrappedAssetType) && !SrcDocReadableWrappers.Contains(site.WrappedAssetType))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "该站点是 PDF/视频包装站，不支持以 HTML 读取"));
        if (string.IsNullOrWhiteSpace(site.SiteUrl))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "站点没有可读取的入口文件"));

        try
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
            cts.CancelAfter(TimeSpan.FromSeconds(IsFilmPreview(site, preview) ? 60 : 20));
            if (site.SiteUrl.StartsWith("/local-assets/", StringComparison.Ordinal))
            {
                // LocalAssetStorage 的地址是站内相对路径。按已授权站点清单中的 key 读取，
                // 不拿客户端 Host 拼回环 HTTP，也不从 URL 反解任意磁盘路径。
                var entry = site.Files.FirstOrDefault(file => string.Equals(file.Path, site.EntryFile, StringComparison.OrdinalIgnoreCase));
                var handle = entry == null || _reviewStorage == null ? null
                    : await _reviewStorage.TryOpenReadByKeyAsync(entry.CosKey, cts.Token);
                if (handle == null)
                    return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "站点入口文件不存在或当前存储不支持读取"));
                await using var local = handle.Content;
                return await ReadSiteHtmlStreamAsync(site, local, handle.Length, preview, cts.Token);
            }
            if (!Uri.TryCreate(site.SiteUrl, UriKind.Absolute, out var address)
                || address.Scheme is not ("http" or "https"))
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "站点入口地址无效"));
            var version = site.ContentVersion == default ? site.CreatedAt : site.ContentVersion;
            var url = $"{site.SiteUrl}{(site.SiteUrl.Contains('?') ? "&" : "?")}v={version.Ticks}";
            var http = _httpClientFactory.CreateClient();
            http.Timeout = TimeSpan.FromSeconds(IsFilmPreview(site, preview) ? 60 : 20);
            using var resp = await http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, cts.Token);
            if (!resp.IsSuccessStatusCode)
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, $"站点内容读取失败（HTTP {(int)resp.StatusCode}）"));
            await using var remote = await resp.Content.ReadAsStreamAsync(cts.Token);
            return await ReadSiteHtmlStreamAsync(site, remote, resp.Content.Headers.ContentLength, preview, cts.Token);
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or IOException)
        {
            if (Response.HasStarted) throw;
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "站点内容读取超时或失败，请稍后重试"));
        }
    }

    /// <summary>入口读取上限：覆盖约 12MB 的单文件网页。</summary>
    internal const long SiteHtmlMaxBytes = 16L * 1024 * 1024;

    /// <summary>不需要占用大文件名额的读取量；不超过它的入口与放宽上限前的行为完全一致。</summary>
    internal const long SiteHtmlUngatedBytes = 2L * 1024 * 1024;

    /// <summary>
    /// 超过 2MB 的入口读取在整个进程里同时最多 4 个。
    /// 这条路由拿着公开分享链接就能匿名访问，单次 16MB 读取连同解码要占约 50MB 内存；
    /// 不限并发时，一个客户端在限流允许的并发数内就能把 API 进程的内存撑爆。
    /// </summary>
    internal static readonly SemaphoreSlim LargeSiteHtmlReads = new(4, 4);

    internal static TimeSpan LargeSiteHtmlWait = TimeSpan.FromSeconds(10);

    private static bool IsFilmPreview(HostedSite site, bool preview) =>
        preview && site.SourceType == "quick-creation" && site.IsCodeVideo;

    // 仅成片预览沿用影片包的上限，按实际读取量检查。全进程一次只处理一部影片。
    internal static readonly SemaphoreSlim FilmPreviewReads = new(1, 1);

    private async Task<IActionResult> ReadSiteHtmlStreamAsync(HostedSite site, Stream stream, long? declaredLength,
        bool preview, CancellationToken ct)
    {
        var film = IsFilmPreview(site, preview);
        var limit = film ? DesignArtifactWorkspaceBroker.MaxCodeFilmOutputBytes : SiteHtmlMaxBytes;
        var slots = film ? FilmPreviewReads : LargeSiteHtmlReads;
        IActionResult TooLarge() => BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT,
            film ? $"影片超过 {limit / 1024 / 1024} MB 的播放包上限，请从快速创作查看原片。"
                 : "站点入口文件超过 16MB，不支持读取"));
        if (declaredLength > limit) return TooLarge();
        // 清单 Size、远端 Content-Length 不能代替实际流上限。未知或偏小长度也逐块检查，
        // 绝不先缓冲整个文件；本地 key、远端 HTTP 与分享读取共用这一条判据。
        var holdsLargeSlot = false;
        try
        {
            if (film || declaredLength is > SiteHtmlUngatedBytes)
            {
                if (!await slots.WaitAsync(LargeSiteHtmlWait, ct))
                    return film ? StatusCode(StatusCodes.Status429TooManyRequests,
                        ApiResponse<object>.Fail(ErrorCodes.RATE_LIMITED, "当前打开的影片较多，请稍后重新打开。")) : LargeSiteHtmlBusy();
                holdsLargeSlot = true;
            }
            using var buffered = new MemoryStream(film && declaredLength is > 0 ? (int)declaredLength.Value : 0);
            var chunk = new byte[8192];
            while (true)
            {
                var read = await stream.ReadAsync(chunk, ct);
                if (read <= 0) break;
                if (buffered.Length + read > limit) return TooLarge();
                if (!holdsLargeSlot && buffered.Length + read > SiteHtmlUngatedBytes)
                {
                    // 未声明或少报长度的流读到 2MB 以外，才开始占大文件名额。
                    if (!await slots.WaitAsync(LargeSiteHtmlWait, ct))
                        return LargeSiteHtmlBusy();
                    holdsLargeSlot = true;
                }
                buffered.Write(chunk, 0, read);
            }
            // 直接解码内部缓冲区，不再 ToArray 多复制一整份正文。
            var bytes = buffered.GetBuffer();
            var length = (int)buffered.Length;
            var bom = length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
            if (film) return await WriteCodeFilmAsync(site, bytes.AsMemory(bom, length - bom), ct);
            var html = Encoding.UTF8.GetString(bytes, bom, length - bom);
            if (preview && !holdsLargeSlot)
                html = await WithCourseDirectoryAsync(site, html, ct);
            return Ok(ApiResponse<object>.Ok(new { siteId = site.Id, title = site.Title,
                contentType = "text/html", siteUrl = site.SiteUrl, html }));
        }
        finally
        {
            if (holdsLargeSlot) slots.Release();
        }
    }

    private async Task<IActionResult> WriteCodeFilmAsync(HostedSite site, ReadOnlyMemory<byte> saved, CancellationToken ct)
    {
        var runId = site.SourceRef!["code-film:".Length..];
        var run = await _db.DesignArtifactRuns.Find(row => row.Id == runId && row.QuickCreationPublishedSiteId == site.Id
            && row.UserId == site.OwnerUserId).FirstOrDefaultAsync(ct);
        if (run is { QuickCreationHostedNarrationOverride: true, QuickCreationNarrationMix: not null })
        {
            try
            {
                var narration = HttpContext.RequestServices.GetRequiredService<QuickCreationNarrationService>();
                var broker = HttpContext.RequestServices.GetRequiredService<IDesignArtifactWorkspaceBroker>();
                var bundle = await narration.ReadPlaybackAsync(run, broker, ct);
                saved = QuickCreationBrowserPlayback.BuildHostedHtml(site.Title, bundle);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                HttpContext.RequestServices.GetRequiredService<ILogger<WebPagesController>>()
                    .LogWarning(ex, "网页托管新版配音读取失败，使用原已保存影片 site={SiteId}", site.Id);
            }
        }
        var parts = QuickCreationBrowserPlayback.HostedPreviewParts(saved, site.CoverImageUrl,
            !QuickCreationCatalog.ShowCaptionsByDefault(run?.QuickCreation?.TemplateId), run?.BrowserFilmCover?.Scene > 1,
            Request.Query["filmAudio"].ToString());
        await QuickCreationBrowserPlayback.WriteResponseAsync(Response, site, parts, ct);
        return new EmptyResult();
    }

    private IActionResult LargeSiteHtmlBusy() => StatusCode(StatusCodes.Status429TooManyRequests,
        ApiResponse<object>.Fail(ErrorCodes.RATE_LIMITED, "同时打开的大网页较多，请稍后重试"));

    /// <summary>更新站点元信息</summary>
    [HttpPut("{id}")]
    public async Task<IActionResult> Update(string id, [FromBody] UpdateHostedSiteRequest req)
    {
        if (req.Title == null && req.Description == null && req.Tags == null && req.Folder == null
            && req.CoverImageUrl == null && req.ShowVersionHistory == null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "没有需要更新的字段"));

        var updated = await _siteService.UpdateAsync(
            id, GetUserId(), req.Title, req.Description, req.Tags, req.Folder, req.CoverImageUrl,
            showVersionHistory: req.ShowVersionHistory);

        if (updated == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));

        return Ok(ApiResponse<object>.Ok(updated));
    }

    /// <summary>重新上传站点内容（覆盖原有文件）</summary>
    [HttpPost("{id}/reupload")]
    [RequestSizeLimit(MaxUploadRequestSize)]
    [RequestFormLimits(MultipartBodyLengthLimit = HostedSiteUploadLimits.MaxPackageBytes)]
    public async Task<IActionResult> Reupload(string id, IFormFile file, [FromForm] string? uploadId = null)
    {
        if (file == null || file.Length == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请上传文件"));

        var ext = Path.GetExtension(file.FileName).ToLowerInvariant();
        var sizeError = ValidateUploadSize(file.Length, ext);
        if (sizeError != null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, sizeError));
        var wrapOnDisk = IsWrappedUploadExtension(ext) && HostedSiteService.IsLargeBinary(file.FileName, file.Length);
        if (ext == ".zip" || wrapOnDisk)
        {
            try
            {
                await using var zipStream = wrapOnDisk
                    ? await OpenMediaArchiveAsync(file, ext, title: null)
                    : file.OpenReadStream();
                var zipSite = await _siteService.ReuploadAsync(
                    id, GetUserId(), zipStream, wrapOnDisk ? Path.ChangeExtension(file.FileName, ".zip") : file.FileName,
                    wrappedAssetType: WrappedUploadType(ext), uploadId: uploadId);
                return Ok(ApiResponse<object>.Ok(zipSite));
            }
            catch (KeyNotFoundException)
            {
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
            }
            catch (InvalidOperationException ex)
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
            }
            finally
            {
                await _uploadProgress.CompleteAsync(uploadId);
            }
        }

        using var ms = new MemoryStream();
        await file.CopyToAsync(ms);
        var fileBytes = ms.ToArray();
        var uploadName = file.FileName;

        // 视频 / PDF / Markdown：包装成 ZIP（保持与 Upload 一致的行为）
        string? wrappedAssetType = null;
        if (IsWrappedUploadExtension(ext))
        {
            fileBytes = BuildWrapperZip(file.FileName, fileBytes, ext, title: null);
            uploadName = Path.ChangeExtension(file.FileName, ".zip");
            wrappedAssetType = WrappedUploadType(ext);
        }

        try
        {
            // 显式传 wrappedAssetType，普通 HTML/ZIP 传 null 会清空旧 marker（避免站点
            // 从 PDF 包装改成 HTML 后前端还在渲染 PDF 占位，Codex P2 #612 抓到）
            // uploadId 要一路传到解包那层，否则前端轮询的那个键下面永远没有进度：
            // 换 ZIP 时解包面板会一直停在「等待中」，而服务层其实早就支持这个参数了，
            // 断的只是控制器这一跳（线只建了一半）。
            var updated = await _siteService.ReuploadAsync(
                id, GetUserId(), fileBytes, uploadName, wrappedAssetType, uploadId: uploadId);
            await _uploadProgress.CompleteAsync(uploadId);
            return Ok(ApiResponse<object>.Ok(updated));
        }
        catch (KeyNotFoundException)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>删除站点（含 COS 文件清理）</summary>
    [HttpDelete("{id}")]
    public async Task<IActionResult> Delete(string id)
    {
        try
        {
            var ok = await _siteService.DeleteAsync(id, GetUserId());
            if (!ok) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
            return Ok(ApiResponse<object>.Ok(new { deleted = true, cleanupPending = false }));
        }
        catch (HostedSiteDeletionPendingException ex)
        {
            // 202 也是 2xx，活动流会照 WebPages.Delete 记成「删除了站点」——而这里站点还在，
            // 清理只是排进了队。用过滤器既有的抑制钩子不留痕，等真删掉再说删掉了。
            ActivityLogActionFilter.Suppress(HttpContext);
            return StatusCode(
                StatusCodes.Status202Accepted,
                ApiResponse<object>.Ok(new
                {
                    deleted = false,
                    cleanupPending = true,
                    retryAutomatic = true,
                    attemptCount = ex.AttemptCount,
                }));
        }
    }

    /// <summary>批量删除站点</summary>
    [HttpPost("batch-delete")]
    public async Task<IActionResult> BatchDelete([FromBody] BatchDeleteRequest req)
    {
        if (req.Ids == null || req.Ids.Count == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请提供要删除的 ID 列表"));

        try
        {
            var deletedCount = await _siteService.BatchDeleteAsync(req.Ids, GetUserId());
            return Ok(ApiResponse<object>.Ok(new
            {
                deletedCount,
                cleanupPendingCount = 0,
            }));
        }
        catch (HostedSiteDeletionPendingException ex)
        {
            return StatusCode(
                StatusCodes.Status202Accepted,
                ApiResponse<object>.Ok(new
                {
                    deletedCount = ex.CompletedCount,
                    cleanupPendingCount = ex.PendingCount,
                    retryAutomatic = true,
                }));
        }
    }

    /// <summary>切换站点可见性（public = 出现在 /u/:username 公开页 | private = 仅自己可见）</summary>
    [HttpPatch("{id}/visibility")]
    public async Task<IActionResult> SetVisibility(string id, [FromBody] SetVisibilityRequest req)
    {
        if (string.IsNullOrWhiteSpace(req.Visibility))
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "visibility 不能为空"));

        if (_privateSources != null
            && string.Equals(req.Visibility.Trim(), "public", StringComparison.OrdinalIgnoreCase))
        {
            // 设为公开 = 出现在个人公开页、任何人可见：本页引用了私有资料时，先要作者确认。
            // 已经是公开的站点重复设置不算新的暴露，保持原行为。
            var userId = GetUserId();
            var site = await _siteService.GetByIdAsync(id, userId, CancellationToken.None);
            // 先过与 SetVisibilityAsync 同一道权限门（只有站点创建者能改可见性），再核查、记录确认：
            // GetByIdAsync 对团队 viewer 也放行，不先判的话 viewer 能拿到资料名、还能写下一条永远不会生效的确认。
            // 拒绝口径与下游一致（下游对无权者返回 null → 404），不借拒绝文案说出资料名。
            if (site == null || !_siteService.CanSetVisibility(site, userId))
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
            if (!string.Equals(site.Visibility, "public", StringComparison.OrdinalIgnoreCase))
            {
                var decision = await _privateSources.EnforceForSitesAsync(
                    [site],
                    PrdAgent.Api.Services.HostedSitePrivateSourceActions.SitePublic,
                    userId,
                    req.ConfirmedPrivateSourceFingerprint,
                    CancellationToken.None);
                if (!decision.Allowed)
                    return Conflict(ApiResponse<object>.Fail(decision.ErrorCode, decision.Message));
            }
        }

        try
        {
            var updated = await _siteService.SetVisibilityAsync(id, GetUserId(), req.Visibility);
            if (updated == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在"));
            return Ok(ApiResponse<object>.Ok(updated));
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.HOSTED_SITE_HISTORY_UNAVAILABLE, ex.Message));
        }
        catch (ArgumentException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>
    /// 发出前核查：这些站点当前线上内容引用了哪些私有资料（分享、设为公开前由前端先问一次）。
    /// 只对当前账号能把它发出去的站点返回来源：每个站点都要有建分享的权限（与 CreateShareAsync 同一判据
    /// <see cref="IHostedSiteService.CanCreateShareAsync"/>；设为公开只给站点创建者，是它的子集）。
    /// 有一个不满足就整笔 403、不返回任何资料名——团队 viewer 能看到站点，但不能借这里读到私有文档名和知识库名。
    ///
    /// 必须覆盖全部目标站点、不许截断：强制那道闸按全部站点算指纹，这里少看一个站点，
    /// 前端拿到的指纹就永远对不上，大合集会被卡在「确认已过期」里出不来。
    /// </summary>
    [HttpGet("private-sources")]
    public Task<IActionResult> InspectPrivateSources([FromQuery] List<string>? siteIds)
        => InspectPrivateSourcesCoreAsync(siteIds);

    /// <summary>
    /// 同上，站点清单放在请求体里：大合集的几百个站点 ID 拼进查询串会超过请求行长度上限，前端一律走这条。
    /// </summary>
    [HttpPost("private-sources")]
    public Task<IActionResult> InspectPrivateSourcesByBody([FromBody] InspectPrivateSourcesRequest? req)
        => InspectPrivateSourcesCoreAsync(req?.SiteIds);

    private async Task<IActionResult> InspectPrivateSourcesCoreAsync(List<string>? siteIds)
    {
        var ids = NormalizeSiteIds(siteIds);
        if (ids.Count == 0)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请至少指定一个站点"));
        if (_privateSources == null)
            return Ok(ApiResponse<object>.Ok(PrdAgent.Api.Services.HostedSitePrivateSourceResponses.ToDto(
                PrdAgent.Api.Services.HostedSitePrivateSourceReport.Empty, requiresConfirmation: false)));
        if (!await _siteService.CanCreateShareAsync(ids, GetUserId(), CancellationToken.None))
            return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(
                ErrorCodes.PERMISSION_DENIED, "你对其中部分站点没有分享或公开的权限，无法核查它们引用的资料"));
        var sites = await LoadAccessibleSitesAsync(ids);
        var report = await _privateSources.InspectSitesAsync(sites, CancellationToken.None);
        return Ok(ApiResponse<object>.Ok(PrdAgent.Api.Services.HostedSitePrivateSourceResponses.ToDto(
            report, requiresConfirmation: report.HasPrivateSources)));
    }

    /// <summary>owner-only 只放行创建者与站点协作者；其余档位（登录可见 / 公开）都算对外。</summary>
    private static bool IsBeyondCollaborators(string visibility)
        => visibility.Trim().ToLowerInvariant() is "public" or "logged-in";

    private static List<string> TargetShareSiteIds(string? siteId, List<string>? siteIds)
    {
        var all = new List<string>();
        if (!string.IsNullOrWhiteSpace(siteId)) all.Add(siteId);
        all.AddRange(siteIds ?? new List<string>());
        return NormalizeSiteIds(all);
    }

    private static List<string> NormalizeSiteIds(IEnumerable<string>? siteIds)
        => (siteIds ?? Enumerable.Empty<string>())
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id.Trim())
            .Distinct(StringComparer.Ordinal)
            .ToList();

    private async Task<List<HostedSite>> LoadAccessibleSitesAsync(IReadOnlyList<string> siteIds)
    {
        var sites = new List<HostedSite>();
        foreach (var id in siteIds)
        {
            var site = await _siteService.GetByIdAsync(id, GetUserId(), CancellationToken.None);
            if (site != null) sites.Add(site);
        }
        return sites;
    }

    /// <summary>
    /// 分享类动作的私有资料闸。只核查当前账号能访问的站点：读不到的站点由后续分享服务自己拒绝，
    /// 这里不借拒绝文案把别人站点引用的资料名称说出去。返回 null = 放行。
    ///
    /// 调用前必须先过与下游动作相同的权限门（新建分享：CanCreateShareAsync；放宽链接：链接创建者），
    /// 这里放行时会写确认记录，没权限的人不能走到这一步。
    ///
    /// 覆盖全部目标站点，不设上限：CreateShareAsync 会把 siteIds 里的每一个站点都发布出去，
    /// 这里只要少查一个，私有资料只挂在那一个站点上时就会不经确认生成对外链接（Codex P1）。
    /// </summary>
    private async Task<IActionResult?> EnforcePrivateSourcesForShareAsync(
        IReadOnlyList<string> siteIds,
        string action,
        string? confirmedFingerprint)
    {
        if (_privateSources == null || siteIds.Count == 0) return null;
        var targets = NormalizeSiteIds(siteIds);
        if (targets.Count == 0) return null;
        var sites = await LoadAccessibleSitesAsync(targets);
        if (sites.Count < targets.Count)
        {
            // 有目标站点当前账号已经读不到（被删除，或权限被收回）：它们引用了什么无从核查。
            // 放宽链接的下游只认「链接创建者」、不会再拒这些站点，按部分结果放行就等于这几个站点
            // 不经确认就对外了（Codex P1）。失败闭合；文案不点名具体站点与资料。
            return StatusCode(StatusCodes.Status403Forbidden, ApiResponse<object>.Fail(
                ErrorCodes.PERMISSION_DENIED,
                "这次分享包含你已经无法访问的网页（可能已被删除或权限被收回），无法确认其中是否引用私有资料。请先把这些网页移出分享，或请有权限的人操作"));
        }
        var decision = await _privateSources.EnforceForSitesAsync(
            sites, action, GetUserId(), confirmedFingerprint, CancellationToken.None);
        return decision.Allowed
            ? null
            : Conflict(ApiResponse<object>.Fail(decision.ErrorCode, decision.Message));
    }

    /// <summary>获取用户所有文件夹列表</summary>
    [HttpGet("folders")]
    public async Task<IActionResult> ListFolders()
    {
        var folders = await _siteService.ListFoldersAsync(GetUserId());
        return Ok(ApiResponse<object>.Ok(new { folders }));
    }

    /// <summary>获取用户所有标签列表（含计数）</summary>
    [HttpGet("tags")]
    public async Task<IActionResult> ListTags()
    {
        var tags = await _siteService.ListTagsAsync(GetUserId());
        return Ok(ApiResponse<object>.Ok(new { tags }));
    }

    // ─────────────────────────────────────────────
    // 分享功能
    // ─────────────────────────────────────────────

    /// <summary>创建分享链接</summary>
    [HttpPost("share")]
    public async Task<IActionResult> CreateShare([FromBody] CreateWebPageShareRequest req) => await CreateShareCore(req);

    private async Task<IActionResult> CreateShareCore(CreateWebPageShareRequest req, HostedCollectionSnapshot? snapshot = null)
    {
        try
        {
            // visit 便捷链恒走 force=false（保留服务端去重 + 复用）；
            // 用户主动 share 默认走 forceNew=true（PR 2026-05-28：分享面板每次显式新建），
            // 除非 client 显式传 forceNew=false（少数兼容场景，保留逃生口）
            var isVisit = req.Purpose == "visit";
            var forceNew = !isVisit && (req.ForceNew ?? true);
            var visibility = isVisit ? "public" : (req.Visibility ?? "owner-only");

            // 新建「不止协作者能打开」的分享之前核对私有资料。visit 便捷链不经过这道闸（已知边界：
            // 它是作者自己点「访问 / 扫码」时用的入口，失败时前端本就回退站点原始地址，拦它挡不住任何人）。
            if (req.RevisionId == null && !isVisit && IsBeyondCollaborators(visibility) && _privateSources != null)
            {
                var targetSiteIds = TargetShareSiteIds(req.SiteId, req.SiteIds);
                // 先过与 CreateShareAsync 同一道权限门，再核查、记录确认：GetByIdAsync 对团队 viewer 也放行，
                // 不先判的话 viewer 带着指纹能写下一条确认记录，直到分享服务才被拒。拒绝口径与分享服务一致。
                if (targetSiteIds.Count > 0
                    && !await _siteService.CanCreateShareAsync(targetSiteIds, GetUserId(), CancellationToken.None))
                    throw new UnauthorizedAccessException(PrdAgent.Infrastructure.Services.HostedSiteService.NoSharePermissionMessage);
                var refusal = await EnforcePrivateSourcesForShareAsync(
                    targetSiteIds,
                    PrdAgent.Api.Services.HostedSitePrivateSourceActions.ShareCreate,
                    req.ConfirmedPrivateSourceFingerprint);
                if (refusal != null) return refusal;
            }

            HostedSiteFixedRevision? fixedRevision = null;
            var fixedValidity = TimeSpan.Zero;
            if (req.RevisionId != null)
            {
                var validHours = req.ExpiresInHours ?? (long)req.ExpiresInDays * 24;
                if (isVisit || snapshot != null || req.ShareType == "collection" || req.SiteIds is { Count: > 0 }
                    || string.IsNullOrWhiteSpace(req.SiteId) || string.IsNullOrWhiteSpace(req.RevisionId) || validHours is < 1 or > 8760)
                    throw new ArgumentException("固定版本分享需选择一个站点、版本与有效期");
                fixedValidity = TimeSpan.FromHours(validHours);
                var ct = HttpContext.RequestAborted;
                if (!await _siteService.CanCreateShareAsync([req.SiteId], GetUserId(), ct))
                    throw new UnauthorizedAccessException(HostedSiteService.NoSharePermissionMessage);
                var site = await _siteService.GetByIdAsync(req.SiteId, GetUserId(), ct);
                var revision = await _db.HostedSiteRevisions.Find(row => row.Id == req.RevisionId && row.SiteId == req.SiteId
                    && row.Status == HostedSiteRevisionStatuses.Published).FirstOrDefaultAsync(ct);
                if (site == null || revision == null)
                    return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "已核验的发布版本不存在"));
                var fingerprint = HostedSitePreviewAccessService.ComputePackageFingerprint(revision.VerifiedFiles);
                if (IsBeyondCollaborators(visibility) && _privateSources != null)
                {
                    var decision = await _privateSources.EnforceForRevisionShareAsync(
                        site, revision, GetUserId(), req.ConfirmedPrivateSourceFingerprint, ct);
                    if (!decision.Allowed) return Conflict(ApiResponse<object>.Fail(decision.ErrorCode, decision.Message));
                }
                var hashes = revision.VerifiedFiles.ToDictionary(file => file.Path, file => file.Sha256, StringComparer.Ordinal);
                fixedRevision = new HostedSiteFixedRevision(revision.Id, fingerprint, hashes);
            }

            var share = fixedRevision != null ? await _siteService.CreateFixedRevisionShareAsync(
                GetUserId(), await ResolveDisplayNameAsync(GetUserId()), req.SiteId!, fixedRevision, req.Title,
                req.Description, req.Password, fixedValidity, visibility, HttpContext.RequestAborted)
                : snapshot != null ? await _siteService.CreateCollectionShareAsync(
                GetUserId(), await ResolveDisplayNameAsync(GetUserId()), snapshot, req.Title, req.Description,
                req.Password, req.ExpiresInDays, visibility) : await _siteService.CreateShareAsync(
                GetUserId(), await ResolveDisplayNameAsync(GetUserId()),
                req.SiteId, req.SiteIds, req.ShareType ?? "single",
                req.Title, req.Description,
                req.Password, req.ExpiresInDays,
                purpose: isVisit ? "visit" : "share",
                forceNew: forceNew,
                visibility: visibility,
                // 数字短链按需分配：仅当用户在分享面板主动选「数字短链」时 client 传 true。
                // 默认 false → 只发不可枚举的 /s/wp/{token} 长链，不污染 short_links。
                allocateShortLink: req.AllocateShortLink ?? false,
                // 原样透传（含 null），三态判定归 AskOpeningQuestions.Resolve 一处
                askSuggestedQuestions: req.AskSuggestedQuestions);

            // P1 调整（2026-05-21 用户反馈）：默认 URL 保留分类前缀 /s/wp/{token}
            //   - 分类前缀有语义、利于在分享总管理面板里按类型分类
            //   - 用户只在主动选「超短链」时才用纯数字 /s/{seq}
            //   - 字母统一长链 /s/{token} 仍然可用（ShortLink 全局索引支持），但不主推
            return Ok(ApiResponse<object>.Ok(new
            {
                share.Id,
                share.Token,
                share.ShareType,
                share.AccessLevel,
                share.Password,
                share.ExpiresAt,
                share.ShortSeq,
                share.Visibility,
                revisionId = share.FixedRevision?.RevisionId,
                shareUrl = share.FixedRevision is { } pinned
                    ? $"/s/wp/{share.Token}?revision={Uri.EscapeDataString(pinned.RevisionId)}"
                    : $"/s/wp/{share.Token}",
                // /s/{seq} 与 /s/{token} 都依赖 ShortLink 记录；ShortSeq=0（未注册）时两者都
                // resolve missing，故都置 null，只暴露有效的带前缀长链 shareUrl。
                shortShareUrl = share.ShortSeq > 0 ? $"/s/{share.ShortSeq}" : null,
                unifiedShareUrl = share.ShortSeq > 0 ? $"/s/{share.Token}" : null,
            }));
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.HOSTED_SITE_HISTORY_UNAVAILABLE, ex.Message));
        }
        catch (ArgumentException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
        catch (UnauthorizedAccessException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, ex.Message));
        }
    }

    /// <summary>
    /// 事后为某条已存在的分享生成数字短链 /s/{seq}（用户在分享面板点「生成数字短链」）。
    /// 幂等：已有短链则原样返回。仅创建者可调用。
    /// </summary>
    [HttpPost("shares/{shareId}/short-link")]
    public async Task<IActionResult> EnsureShareShortLink(string shareId)
    {
        try
        {
            var seq = await _siteService.EnsureShortLinkAsync(GetUserId(), shareId);
            return Ok(ApiResponse<object>.Ok(new
            {
                shortSeq = seq,
                shortShareUrl = seq > 0 ? $"/s/{seq}" : null,
                unifiedShareUrl = (string?)null, // 由 client 用已知 token 自行拼 /s/{token}
            }));
        }
        catch (KeyNotFoundException ex)
        {
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, ex.Message));
        }
        catch (UnauthorizedAccessException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, ex.Message));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message));
        }
    }

    /// <summary>
    /// 获取当前用户的分享链接列表（含未过期 + 过期 ≤ 7 天宽限期）。
    ///
    /// includeRevoked=true 时把已撤销的一并返回，供分享管理面板的「已撤销」一层展示。
    /// 默认 false，既有调用方行为不变。
    /// </summary>
    [HttpGet("shares")]
    public async Task<IActionResult> ListShares(
        [FromQuery] bool includeRevoked = false, [FromQuery] string? siteId = null)
    {
        // siteId 是给「这个站点到底有没有活着的链接」这种问法准备的：不带它时列表按时间
        // 取最近 100 条，某个站点的链接落在窗口外就会被判成「没有」，然后再建一条重复的。
        var items = await _siteService.ListSharesAsync(GetUserId(), default, includeRevoked, siteId);
        var now = DateTime.UtcNow;

        // 「指向的站点」这一列要的是标题，而链接上只有 siteId。一次批量查完，
        // 不在 Select 里逐条查（100 条链接就是 100 次往返）。
        var siteIds = items
            .SelectMany(x => x.TargetSiteIds())
            .Distinct()
            .ToList();
        var titleById = await _siteService.GetTitlesByIdsAsync(siteIds);

        var enriched = items.Select(x => new
        {
            x.Id,
            x.Token,
            x.ShortSeq,
            documentCollectionId = x.CollectionSnapshot?.CollectionId,
            x.SiteId,
            x.SiteIds,
            x.ShareType,
            x.Title,
            x.Description,
            x.AccessLevel,
            x.Password,
            x.ExpiresAt,
            x.Visibility,
            x.CreatedAt,
            x.CreatedByName,
            x.ViewCount,
            x.UniqueIpCount,
            x.LastViewedAt,
            x.IsRevoked,
            x.RevokedAt,
            x.RevokedReason,
            isExpired = x.ExpiresAt.HasValue && x.ExpiresAt.Value < now,
            inGracePeriod = x.ExpiresAt.HasValue && x.ExpiresAt.Value < now && x.ExpiresAt.Value > ShareRenewPolicy.GraceCutoff(now),
            // 只数真的续期。RenewalHistory 是「过期时间为什么变了」的审计账，里面还躺着
            // created / reused / reset —— 全量 Count 会让一条从没续过期的链接显示「续期历史 1 次」
            // （创建那条也算进去了），列表上那句话就是假的。
            renewalCount = x.RenewalHistory?.Count(e => e.Action == "renewed") ?? 0,
            // 指向的站点标题；站点已删时该 id 查不到，跳过而不是塞一个占位符
            siteTitles = (x.SiteIds.Count > 0 ? x.SiteIds : (x.SiteId != null ? new List<string> { x.SiteId } : new List<string>()))
                .Where(titleById.ContainsKey)
                .Select(id => titleById[id])
                .ToList(),
        }).ToList();
        return Ok(ApiResponse<object>.Ok(new { items = enriched }));
    }

    /// <summary>列出某个站点的分享访问日志（仅站点 owner 可查）</summary>
    [HttpGet("{siteId}/share-logs")]
    public async Task<IActionResult> ListShareLogsForSite(string siteId, [FromQuery] int limit = 50)
    {
        var logs = await _siteService.ListShareViewLogsForSiteAsync(siteId, GetUserId(), limit);
        return Ok(ApiResponse<object>.Ok(new { items = logs }));
    }

    /// <summary>续期分享链接</summary>
    [HttpPost("shares/{shareId}/renew")]
    public async Task<IActionResult> RenewShare(string shareId, [FromBody] RenewShareRequest req)
    {
        var result = await _siteService.RenewShareAsync(shareId, GetUserId(), req.ExtendDays);
        if (!result.Ok)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, result.Error ?? "续期失败"));
        return Ok(ApiResponse<object>.Ok(new { newExpiresAt = result.NewExpiresAt }));
    }

    /// <summary>
    /// 就地改一条分享链接的设置（分享下拉面板的「谁能打开 / 有效期」两行）。
    ///
    /// 与续期分开：续期是在现有到期日上累加，这里是从现在起重设。面板上选「7 天」
    /// 期待的是「还剩 7 天」，走续期会得到「原来剩的 + 7 天」，两者不能共用一个端点。
    /// </summary>
    [HttpPatch("shares/{shareId}")]
    public async Task<IActionResult> UpdateShareSettings(string shareId, [FromBody] UpdateShareSettingsRequest req)
    {
        // 把一条只有协作者能打开的链接放宽到「登录的人 / 任何人」，等同于新开一次对外分享。
        // 权限门与 UpdateShareSettingsAsync 同一判据：只有链接创建者能改（下面按 CreatedBy 查）；
        // 查不到就不核查、不记录，交给下游按原口径报「分享不存在或无权操作」。
        if (_privateSources != null && req.Visibility != null && IsBeyondCollaborators(req.Visibility))
        {
            var userId = GetUserId();
            var share = await _db.WebPageShareLinks
                .Find(x => x.Id == shareId && x.CreatedBy == userId)
                .FirstOrDefaultAsync(CancellationToken.None);
            if (share != null && !share.IsRevoked
                && string.Equals(share.Visibility, "owner-only", StringComparison.Ordinal))
            {
                var refusal = await EnforcePrivateSourcesForShareAsync(
                    share.TargetSiteIds(),
                    PrdAgent.Api.Services.HostedSitePrivateSourceActions.ShareWiden,
                    req.ConfirmedPrivateSourceFingerprint);
                if (refusal != null) return refusal;
            }
        }

        UpdateShareSettingsResult result;
        try
        {
            result = await _siteService.UpdateShareSettingsAsync(shareId, GetUserId(), req.Visibility, req.ExpiresInDays);
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(ApiResponse<object>.Fail(ErrorCodes.HOSTED_SITE_HISTORY_UNAVAILABLE, ex.Message));
        }
        if (!result.Ok)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, result.Error ?? "修改失败"));
        return Ok(ApiResponse<object>.Ok(new { visibility = result.Visibility, expiresAt = result.ExpiresAt }));
    }

    /// <summary>
    /// 用户分享统计聚合（参考 Cloudflare 简化版）。
    /// 可选 ?siteId=xxx 把统计范围收窄到单个站点（用于站点卡上的「本站点统计」按钮）。
    /// </summary>
    [HttpGet("shares/analytics")]
    public async Task<IActionResult> GetShareAnalytics([FromQuery] int rangeDays = 7, [FromQuery] string? siteId = null)
    {
        var result = await _siteService.GetShareAnalyticsAsync(GetUserId(), rangeDays, siteId);
        return Ok(ApiResponse<object>.Ok(result));
    }

    /// <summary>
    /// 撤销分享链接。
    ///
    /// reason 可选：撤销不可逆，几周后回头看列表时这句话是唯一能想起当初为什么撤的线索。
    /// 不传就没有，列表那一行只显示撤销时间。
    /// </summary>
    [HttpDelete("shares/{shareId}")]
    public async Task<IActionResult> RevokeShare(string shareId, [FromQuery] string? reason = null)
    {
        var ok = await _siteService.RevokeShareAsync(shareId, GetUserId(), reason);
        if (!ok) return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在"));
        return Ok(ApiResponse<object>.Ok(new { revoked = true }));
    }

    /// <summary>公开访问分享链接（无需登录）</summary>
    [HttpGet("shares/view/{token}")]
    [AllowAnonymous]
    public async Task<IActionResult> ViewShare(string token, [FromQuery] string? password)
    {
        // 尝试获取登录用户信息（AllowAnonymous 但可能带 token）
        var viewerUserId = User.Identity?.IsAuthenticated == true ? GetUserId() : null;
        var viewerName = viewerUserId != null ? await ResolveDisplayNameAsync(viewerUserId) : null;
        var ip = HttpContext.GetRealClientIp();
        var ua = Request.Headers.UserAgent.ToString();

        var result = await _siteService.ViewShareAsync(token, password,
            viewerUserId, viewerName, ip, ua);
        if (result == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享链接不存在"));

        if (result.Error != null)
        {
            if (result.HttpStatus == 429)
            {
                if (result.RetryAfterSeconds is { } ra && ra > 0)
                    Response.Headers["Retry-After"] = ra.ToString();
                return StatusCode(429, ApiResponse<object>.Fail("RATE_LIMITED", result.Error));
            }
            return result.HttpStatus switch
            {
                401 => Unauthorized(ApiResponse<object>.Fail(ErrorCodes.UNAUTHORIZED, result.Error)),
                403 => StatusCode(403, ApiResponse<object>.Fail(result.ErrorCode ?? "VISIBILITY_DENIED", result.Error)),
                400 => BadRequest(ApiResponse<object>.Fail("EXPIRED", result.Error)),
                _ => NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, result.Error)),
            };
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            result.DocumentCollectionId,
            result.RevisionId,
            result.CollectionId,
            result.MainSiteId,
            result.CollectionVersion,
            result.CollectionNeedsUpdate,
            result.Title,
            result.Description,
            result.ShareType,
            result.CreatedAt,
            result.CreatedBy,
            result.CreatedByName,
            result.Sites,
            result.Ask,
        }));
    }

    /// <summary>获取分享的观看记录（仅分享所有者可查看）</summary>
    [HttpGet("shares/view-logs")]
    public async Task<IActionResult> ListShareViewLogs([FromQuery] string? shareToken, [FromQuery] int limit = 100)
    {
        var logs = await _siteService.ListShareViewLogsAsync(GetUserId(), shareToken, limit);
        return Ok(ApiResponse<object>.Ok(new { items = logs }));
    }

    /// <summary>保存分享的站点到自己的托管（需登录，去重）</summary>
    [HttpPost("shares/{token}/save")]
    public async Task<IActionResult> SaveSharedSite(string token, [FromQuery] string? password)
    {
        var result = await _siteService.SaveSharedSiteAsync(token, password, GetUserId());

        if (result.Error != null)
        {
            if (result.HttpStatus == 429)
            {
                if (result.RetryAfterSeconds is { } ra && ra > 0)
                    Response.Headers["Retry-After"] = ra.ToString();
                return StatusCode(429, ApiResponse<object>.Fail("RATE_LIMITED", result.Error));
            }
            return result.HttpStatus switch
            {
                401 => Unauthorized(ApiResponse<object>.Fail(ErrorCodes.UNAUTHORIZED, result.Error)),
                400 => BadRequest(ApiResponse<object>.Fail("EXPIRED", result.Error)),
                _ => NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, result.Error)),
            };
        }

        if (result.AlreadySaved)
            return Ok(ApiResponse<object>.Ok(new { alreadySaved = true }));

        return Ok(ApiResponse<object>.Ok(new { saved = true, siteCount = result.Sites.Count }));
    }

    // ─────────────────────────────────────────────
    // 评论
    // ─────────────────────────────────────────────

    /// <summary>公开静态批注脚本，不携带站点数据或身份凭据。</summary>
    [AllowAnonymous]
    [HttpGet("annotation-runtime.js")]
    [ResponseCache(Duration = 300, Location = ResponseCacheLocation.Any)]
    public IActionResult AnnotationRuntime() =>
        Content(HostedSiteAnnotationRuntime.Script, "text/javascript; charset=utf-8");

    /// <summary>切换站点是否允许评论（仅 owner / editor 可调）</summary>
    [HttpPatch("{id}/comments-enabled")]
    public async Task<IActionResult> SetCommentsEnabled(string id, [FromBody] SetCommentsEnabledRequest req)
    {
        var updated = await _siteService.SetCommentsEnabledAsync(id, GetUserId(), req.Enabled);
        if (updated == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在或无权限"));
        return Ok(ApiResponse<object>.Ok(new { id = updated.Id, commentsEnabled = updated.CommentsEnabled }));
    }

    /// <summary>列出某站点的评论（owner / 团队成员视角，需登录）</summary>
    [HttpGet("{siteId}/comments")]
    public async Task<IActionResult> ListSiteComments(string siteId)
    {
        var result = await _siteService.ListCommentsBySiteAsync(siteId, GetUserId());
        if (result == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在或无权访问"));
        foreach (var comment in result.Comments) SetCommentAvatarUrl(comment);
        return Ok(ApiResponse<object>.Ok(result));
    }

    /// <summary>在某站点发表评论（owner / 团队成员视角，需登录）</summary>
    [HttpPost("{siteId}/comments")]
    [Consumes("application/json")]
    public Task<IActionResult> AddSiteComment(string siteId, [FromBody] AddSiteCommentRequest req) =>
        SaveSiteCommentAsync(siteId, req);

    private async Task<IActionResult> SaveSiteCommentAsync(string siteId, AddSiteCommentRequest req, IReadOnlyList<HostedSiteCommentFile>? files = null)
    {
        var result = await _siteService.AddCommentBySiteAsync(
            siteId, GetUserId(), await ResolveDisplayNameAsync(GetUserId()), await GetAvatarFileNameAsync(GetUserId()), req.Content ?? string.Empty, anchor: req.Anchor, parentId: req.ParentId,
            revisionId: req.RevisionId, expectedContentVersion: req.ExpectedContentVersion, clientId: req.ClientId, attachments: files);
        return MapAddCommentResult(result);
    }

    /// <summary>经分享链接列出评论（公开访问，无需登录即可读）</summary>
    [HttpGet("shares/view/{token}/comments")]
    [AllowAnonymous]
    public async Task<IActionResult> ListShareComments(string token, [FromQuery] string? password, [FromQuery] string? siteId = null)
    {
        var viewerUserId = User.Identity?.IsAuthenticated == true ? GetUserId() : null;
        var result = await _siteService.ListCommentsByShareAsync(token, password, viewerUserId, siteId: siteId);
        if (result.Error != null)
            return MapCommentError(result.Error, result.HttpStatus, result.ErrorCode, result.RetryAfterSeconds);
        foreach (var comment in result.Comments) SetCommentAvatarUrl(comment);
        return Ok(ApiResponse<object>.Ok(result));
    }

    /// <summary>经分享链接发表评论（需登录）</summary>
    [HttpPost("shares/view/{token}/comments")]
    [Consumes("application/json")]
    public Task<IActionResult> AddShareComment(string token, [FromQuery] string? password, [FromBody] AddSiteCommentRequest req) =>
        SaveShareCommentAsync(token, password, req);

    private async Task<IActionResult> SaveShareCommentAsync(string token, string? password, AddSiteCommentRequest req, IReadOnlyList<HostedSiteCommentFile>? files = null)
    {
        var userId = GetUserId();
        var ip = HttpContext.GetRealClientIp();
        var result = await _siteService.AddCommentByShareAsync(
            token, password, userId, await ResolveDisplayNameAsync(userId), await GetAvatarFileNameAsync(userId), req.Content ?? string.Empty, ip, anchor: req.Anchor, parentId: req.ParentId,
            revisionId: req.RevisionId, expectedContentVersion: req.ExpectedContentVersion, siteId: req.SiteId, clientId: req.ClientId, attachments: files);
        return MapAddCommentResult(result);
    }

    /// <summary>根讨论作者或站点所有者标记解决／重新打开。</summary>
    [HttpPatch("{siteId}/comments/{commentId}/resolved")]
    public async Task<IActionResult> SetSiteCommentResolved(string siteId, string commentId, [FromBody] SetCommentResolvedRequest req)
    {
        var result = await _siteService.SetCommentResolvedBySiteAsync(siteId, commentId, GetUserId(), req.Resolved);
        return MapAddCommentResult(result);
    }

    /// <summary>分享访问门禁通过后，根讨论作者或站点所有者标记解决／重新打开。</summary>
    [HttpPatch("shares/view/{token}/comments/{commentId}/resolved")]
    public async Task<IActionResult> SetShareCommentResolved(string token, string commentId, [FromQuery] string? password,
        [FromBody] SetCommentResolvedRequest req, [FromQuery] string? siteId = null)
    {
        var result = await _siteService.SetCommentResolvedByShareAsync(token, password, commentId, GetUserId(), req.Resolved, siteId: siteId);
        return MapAddCommentResult(result);
    }

    /// <summary>删除评论（作者本人或站点 owner）</summary>
    [HttpDelete("comments/{commentId}")]
    public async Task<IActionResult> DeleteComment(string commentId)
    {
        var ok = await _siteService.DeleteCommentAsync(commentId, GetUserId());
        if (!ok)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "评论不存在或无权删除"));
        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    private async Task<string?> GetAvatarFileNameAsync(string userId)
    {
        var user = await _db.Users.Find(u => u.UserId == userId).FirstOrDefaultAsync();
        return user?.AvatarFileName;
    }

    private IActionResult MapAddCommentResult(AddCommentResult result)
    {
        if (result.Error != null)
            return MapCommentError(result.Error, result.HttpStatus, result.ErrorCode, result.RetryAfterSeconds);
        if (result.Comment != null) SetCommentAvatarUrl(result.Comment);
        return Ok(ApiResponse<object>.Ok(result.Comment));
    }

    private void SetCommentAvatarUrl(HostedSiteCommentDto comment)
    {
        if (_commentAvatarConfiguration != null && !comment.IsAi && !string.IsNullOrWhiteSpace(comment.AuthorAvatarFileName))
            comment.AuthorAvatarUrl = AvatarUrlBuilder.Build(_commentAvatarConfiguration, comment.AuthorAvatarFileName);
    }

    private IActionResult MapCommentError(string error, int httpStatus, string? errorCode, int? retryAfterSeconds = null)
    {
        // 429 限流：与 ViewShare 一致，回 Retry-After 头 + RATE_LIMITED，让客户端倒计时重试，
        // 不能 fall through 成 404 把"临时限流的受密码保护分享"误报成"不存在"（Codex P2）。
        if (httpStatus == 429)
        {
            if (retryAfterSeconds is { } ra && ra > 0)
                Response.Headers["Retry-After"] = ra.ToString();
            return StatusCode(429, ApiResponse<object>.Fail("RATE_LIMITED", error));
        }
        return httpStatus switch
        {
            401 => Unauthorized(ApiResponse<object>.Fail(ErrorCodes.UNAUTHORIZED, error)),
            403 => StatusCode(403, ApiResponse<object>.Fail(errorCode ?? "FORBIDDEN", error)),
            400 => BadRequest(ApiResponse<object>.Fail(errorCode ?? ErrorCodes.INVALID_FORMAT, error)),
            409 => Conflict(ApiResponse<object>.Fail(errorCode ?? "CONTENT_VERSION_CHANGED", error)),
            _ => NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, error)),
        };
    }
}

// ─────────────────────────────────────────────
// Request DTOs
// ─────────────────────────────────────────────

public class CreateFromContentRequest
{
    public string? WritingTemplateId { get; set; }
    public string? DocumentType { get; set; }
    public string HtmlContent { get; set; } = string.Empty;
    public string? Title { get; set; }
    public string? Description { get; set; }
    public string? SourceType { get; set; }
    public string? SourceRef { get; set; }
    public List<string>? Tags { get; set; }
    public string? Folder { get; set; }
}

public class UpdateHostedSiteRequest
{
    public string? Title { get; set; }
    public string? Description { get; set; }
    public List<string>? Tags { get; set; }
    public string? Folder { get; set; }
    public string? CoverImageUrl { get; set; }
    public bool? ShowVersionHistory { get; set; }
}

public class BatchDeleteRequest
{
    public List<string> Ids { get; set; } = new();
}

public class SetVisibilityRequest
{
    /// <summary>public | private</summary>
    public string Visibility { get; set; } = "private";

    /// <summary>设为公开且本页引用了私有资料时必填：作者确认过的私有引用指纹（取自 GET private-sources）。</summary>
    public string? ConfirmedPrivateSourceFingerprint { get; set; }
}

public class SetSiteTeamsRequest
{
    /// <summary>站点要分享到的团队 ID 列表（空表示取消所有团队分享）</summary>
    public List<string>? TeamIds { get; set; }
}

public class CreateWebPageGroupRequest
{
    public string? TeamId { get; set; }

    /// <summary>topic = 专题 | daily = 日常分类</summary>
    public string? Kind { get; set; }

    public string? Name { get; set; }
    public int? SortOrder { get; set; }
}

public class UpdateWebPageGroupRequest
{
    public string? Name { get; set; }
    public int? SortOrder { get; set; }
}

public class UpdateGroupAccessRequest
{
    /// <summary>inherit | restricted</summary>
    public string? Visibility { get; set; }

    /// <summary>visibility=restricted 时的授权规则；inherit 时忽略</summary>
    public List<GroupAccessRuleInput>? Rules { get; set; }
}

public class GroupAccessRuleInput
{
    /// <summary>user | label</summary>
    public string? SubjectType { get; set; }

    /// <summary>user 时为成员 UserId；label 时为角色标签文本</summary>
    public string? SubjectId { get; set; }

    /// <summary>viewer | editor</summary>
    public string? Role { get; set; }
}

public class SetSiteGroupRequest
{
    /// <summary>目标分组 ID（空 = 移出分组）</summary>
    public string? GroupId { get; set; }
}

public class CopySiteToTeamRequest
{
    public string? TeamId { get; set; }

    /// <summary>副本直接归入的分组 ID（可选）</summary>
    public string? GroupId { get; set; }
}

public class InspectPrivateSourcesRequest
{
    /// <summary>要核查的站点；覆盖全部，不截断。</summary>
    public List<string>? SiteIds { get; set; }
}

public class CreateWebPageShareRequest
{
    public string? SiteId { get; set; }
    public string? RevisionId { get; set; }
    public int? ExpiresInHours { get; set; }
    public List<string>? SiteIds { get; set; }
    public string? ShareType { get; set; }
    public string? Title { get; set; }
    public string? Description { get; set; }
    public string? Password { get; set; }
    public int ExpiresInDays { get; set; }
    /// <summary>用途：visit = 站点访问便捷链（公开永久、独立池）；其余/缺省 = 用户分享</summary>
    public string? Purpose { get; set; }

    /// <summary>
    /// 是否强制新建（绕过服务端复用）。默认 true（分享面板每次显式新建）；
    /// 调用方明确传 false 才走旧版复用逻辑。
    /// </summary>
    public bool? ForceNew { get; set; }

    /// <summary>访问可见性：owner-only（默认） / logged-in / public</summary>
    public string? Visibility { get; set; }

    /// <summary>对外分享（logged-in / public）且引用了私有资料时必填：作者确认过的私有引用指纹。</summary>
    public string? ConfirmedPrivateSourceFingerprint { get; set; }

    /// <summary>
    /// 本条分享链接自选的开场问题（分享面板里从站点题库勾选 / 手写）。
    ///
    /// 三态必须原样传达到服务层，**不要**在这里把 null 兜成空数组：
    ///   不传（null）= 沿用站点题库；传 []= 这条链接不显示开场问题；传非空 = 只显示这几条。
    /// </summary>
    public List<string>? AskSuggestedQuestions { get; set; }

    /// <summary>
    /// 是否分配数字短链 /s/{seq}。默认 false：用户意图里没有短链就不强制生成，
    /// 只发不可枚举的 /s/wp/{token} 长链。仅当用户在分享面板主动选「数字短链」时传 true。
    /// </summary>
    public bool? AllocateShortLink { get; set; }
}

public class RenewShareRequest
{
    /// <summary>续期天数（1-365）</summary>
    public int ExtendDays { get; set; } = 30;
}

public class UpdateShareSettingsRequest
{
    /// <summary>可见性：owner-only / logged-in / public。null = 不改这一项</summary>
    public string? Visibility { get; set; }

    /// <summary>
    /// 从现在起的有效天数（0 = 永久，上限 365）。null = 不改这一项。
    /// 注意 0 与 null 是两回事：0 是「改成永久」，null 是「别动它」——用不可空 int 接
    /// 就会把「没传」读成「改成永久」，一次误传把限期链接变永久。
    /// </summary>
    public int? ExpiresInDays { get; set; }

    /// <summary>从 owner-only 放宽到对外档位且引用了私有资料时必填：作者确认过的私有引用指纹。</summary>
    public string? ConfirmedPrivateSourceFingerprint { get; set; }
}

public class SetCommentsEnabledRequest
{
    /// <summary>true = 允许评论 | false = 关闭评论</summary>
    public bool Enabled { get; set; }
}

public class SetCommentResolvedRequest
{
    public bool Resolved { get; set; }
}

public class AddSiteCommentRequest
{
    public string? ClientId { get; set; }
    public string? SiteId { get; set; }
    public string? RevisionId { get; set; }
    public string? ExpectedContentVersion { get; set; }
    public HostedSiteCommentAnchor? Anchor { get; set; }
    public string? ParentId { get; set; }
    /// <summary>评论正文（1-2000 字）</summary>
    public string? Content { get; set; }
}
