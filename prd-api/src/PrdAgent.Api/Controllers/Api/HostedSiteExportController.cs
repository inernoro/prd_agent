using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Extensions;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 网页托管：下载单文件离线 HTML（站内资源全部内嵌，外部绝对地址原样保留）。
///
/// 两个入口、两道门，**门都不是这里新写的**：
/// - 站内（工作台）：与编辑站点同一道门——GetByIdAsync 只放行 owner / 共享团队成员，
///   再叠 CanEditSiteAsync（viewer 读得到站点但不能导出整份源码）。
/// - 分享链接：完全复用 ResolveShareSiteAsync（撤销 / 过期 / 可见性 / 密码 + 限流），
///   与分享页取正文是同一条判定源。另要求登录，与分享页「下载源文件」按钮的门槛一致。
/// </summary>
[ApiController]
[Route("api/web-pages")]
[Authorize]
[AdminController("web-pages", AdminPermissionCatalog.WebPagesRead, WritePermission = AdminPermissionCatalog.WebPagesWrite)]
public sealed class HostedSiteExportController : ControllerBase
{
    public const string MissingCountHeader = "X-Offline-Export-Missing-Count";
    public const string MissingHeader = "X-Offline-Export-Missing";
    public const string InlinedCountHeader = "X-Offline-Export-Inlined-Count";
    public const string ExternalCountHeader = "X-Offline-Export-External-Count";
    public const string ExternalHeader = "X-Offline-Export-External";
    private const int MaxMissingInHeader = 20;
    /** 单条编码后最多多少字符、整个头最多多少字符：超长的引用会把响应头撑爆，代理直接拒掉整个下载。 */
    private const int MaxHeaderEntryChars = 200;
    private const int MaxHeaderTotalChars = 4000;

    private readonly IHostedSiteService _sites;
    private readonly IHostedSiteOfflineExportService _exporter;

    public HostedSiteExportController(IHostedSiteService sites, IHostedSiteOfflineExportService exporter)
    {
        _sites = sites;
        _exporter = exporter;
    }

    /// <summary>站内下载离线 HTML（owner / 团队编辑者）。</summary>
    [HttpGet("{id}/export/offline-html")]
    public async Task<IActionResult> ExportOwnedSite(string id, [FromQuery] bool allowSourceZip = false)
    {
        var userId = this.GetRequiredUserId();
        var site = await _sites.GetByIdAsync(id, userId, CancellationToken.None);
        // 不存在与无权说同一句话：不借错误文案告诉外人「这个 id 的站点存在」。
        if (site == null || !await _sites.CanEditSiteAsync(site, userId, CancellationToken.None))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "网页不存在，或你没有编辑这个网页的权限，请返回列表刷新后重试。"));
        return await ExportAsync(site, allowSourceZip);
    }

    /// <summary>经分享链接下载离线 HTML（需登录；分享门禁与分享页正文完全同源）。</summary>
    [HttpGet("shares/view/{token}/export/offline-html")]
    public async Task<IActionResult> ExportSharedSite(string token, [FromQuery] string? siteId, [FromQuery] string? password,
        [FromQuery] bool allowSourceZip = false)
    {
        var userId = this.GetRequiredUserId();
        var resolved = await _sites.ResolveShareSiteAsync(token, siteId, password, userId, CancellationToken.None);
        if (resolved.Error != null)
            return MapShareGateError(resolved);
        if (resolved.Site == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "分享里的网页已经不存在了，请联系分享者重新分享。"));
        // ZIP 包含未在入口直接引用的站点文件，分享可读不等于能导出完整目录。
        return await ExportAsync(resolved.Site, allowSourceZip, userId);
    }

    private async Task<IActionResult> ExportAsync(HostedSite site, bool allowSourceZip, string? shareViewerId = null)
    {
        // 打包与客户端连接解耦：用户中途关页不该让一次已经读了一半存储的打包半途而废（server-authority）。
        var result = await _exporter.ExportAsync(site, CancellationToken.None);
        if (allowSourceZip && result.Failure == HostedSiteOfflineExportFailure.TooLarge
            && (shareViewerId == null || await _sites.CanEditSiteAsync(site, shareViewerId, HttpContext.RequestAborted)))
        {
            result = await _exporter.ExportSourceZipAsync(site, HttpContext.RequestAborted);
        }
        if (!result.Succeeded)
        {
            var failure = result.Failure!.Value;
            var body = ApiResponse<object>.Fail(FailureCode(failure), result.Message ?? "离线打包没有完成，请稍后重试。");
            return failure switch
            {
                HostedSiteOfflineExportFailure.TooLarge or HostedSiteOfflineExportFailure.SourceZipTooLarge =>
                    StatusCode(StatusCodes.Status413PayloadTooLarge, body),
                HostedSiteOfflineExportFailure.EntryMissing => NotFound(body),
                HostedSiteOfflineExportFailure.EntryUnreadable or HostedSiteOfflineExportFailure.SourceZipUnavailable =>
                    StatusCode(StatusCodes.Status503ServiceUnavailable, body),
                _ => BadRequest(body),
            };
        }

        // 只允许下载，不能把用户上传的内容作为主站页面渲染。
        Response.Headers["Content-Security-Policy"] = "sandbox";
        Response.Headers["X-Content-Type-Options"] = "nosniff";
        Response.Headers["Cache-Control"] = "no-store";
        if (result.SourceZip is { } zip)
            return File(zip, "application/zip", result.FileName);

        Response.Headers[MissingCountHeader] = result.Missing.Count.ToString();
        Response.Headers[InlinedCountHeader] = result.InlinedCount.ToString();
        if (result.Missing.Count > 0)
        {
            // 头只能装 ASCII：路径逐条百分号编码，「原因:路径」用逗号连起来，只带前 20 条。
            Response.Headers[MissingHeader] = BoundedHeaderList(result.Missing
                .Take(MaxMissingInHeader)
                .Select(m => m.Reason + ":" + EscapeBounded(m.Reference, MaxHeaderEntryChars - m.Reason.ToString().Length - 1)));
        }
        // 仍依赖外部网络的地址：总数 + 涉及的主机（与缺失头同一上限、同样逐条百分号编码）。
        // 前端据此决定能不能说「断网也能打开」。
        Response.Headers[ExternalCountHeader] = result.ExternalCount.ToString();
        if (result.ExternalHosts.Count > 0)
        {
            Response.Headers[ExternalHeader] = BoundedHeaderList(result.ExternalHosts
                .Take(MaxMissingInHeader)
                .Select(host => EscapeBounded(host, MaxHeaderEntryChars)));
        }
        return File(result.Html, "text/html; charset=utf-8", result.FileName);
    }

    /// <summary>失败枚举 → 对外错误码的唯一映射。前端按码出文案，不去猜句子。</summary>
    public static string FailureCode(HostedSiteOfflineExportFailure failure) => failure switch
    {
        HostedSiteOfflineExportFailure.WrappedAsset => "OFFLINE_EXPORT_WRAPPED_ASSET",
        HostedSiteOfflineExportFailure.EntryNotHtml => "OFFLINE_EXPORT_ENTRY_NOT_HTML",
        HostedSiteOfflineExportFailure.EntryMissing => "OFFLINE_EXPORT_ENTRY_MISSING",
        HostedSiteOfflineExportFailure.EntryUnreadable => "OFFLINE_EXPORT_ENTRY_UNREADABLE",
        HostedSiteOfflineExportFailure.TooLarge => "OFFLINE_EXPORT_TOO_LARGE",
        HostedSiteOfflineExportFailure.SourceZipTooLarge => "OFFLINE_EXPORT_ZIP_TOO_LARGE",
        HostedSiteOfflineExportFailure.SourceZipUnavailable => "OFFLINE_EXPORT_ZIP_UNAVAILABLE",
        HostedSiteOfflineExportFailure.ContentSecurityPolicyMeta => "OFFLINE_EXPORT_CSP_META",
        HostedSiteOfflineExportFailure.ContentSecurityPolicyLinkedCode => "OFFLINE_EXPORT_CSP_LINKED_CODE",
        _ => "OFFLINE_EXPORT_FAILED",
    };

    /// <summary>
    /// 分享门禁错误 → HTTP。与 WebPagesController.MapCommentError 的唯一差别是 401：
    /// 这里的 401 是「分享密码不对」，不是登录失效。原样回 401 会被前端下载器当成会话过期，
    /// 刷新令牌、再失败就直接把用户登出——所以改成 403 + SHARE_PASSWORD_REQUIRED。
    /// </summary>
    private IActionResult MapShareGateError(ShareSiteResolveResult resolved)
    {
        var message = resolved.Error ?? "分享链接不可用";
        switch (resolved.HttpStatus)
        {
            case 429:
                if (resolved.RetryAfterSeconds is { } ra && ra > 0)
                    Response.Headers["Retry-After"] = ra.ToString();
                return StatusCode(429, ApiResponse<object>.Fail("RATE_LIMITED", message));
            case 401:
                return StatusCode(403, ApiResponse<object>.Fail("SHARE_PASSWORD_REQUIRED", message));
            case 403:
                return StatusCode(403, ApiResponse<object>.Fail(resolved.ErrorCode ?? "VISIBILITY_DENIED", message));
            case 400:
                return BadRequest(ApiResponse<object>.Fail("SHARE_EXPIRED", message));
            default:
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, message));
        }
    }

    /// <summary>
    /// 逗号拼接、逐条截到 <see cref="MaxHeaderEntryChars"/>、总长不超过 <see cref="MaxHeaderTotalChars"/>。
    /// 截断只影响诊断头，计数头（*-Count）始终是全量。截断落在 %XX 中间时退回到它之前，避免半个转义。
    /// </summary>
    public static string BoundedHeaderList(IEnumerable<string> entries)
    {
        var parts = new List<string>();
        var total = 0;
        foreach (var raw in entries)
        {
            var entry = raw.Length <= MaxHeaderEntryChars ? raw : TrimEscaped(raw, MaxHeaderEntryChars);
            var cost = entry.Length + (parts.Count > 0 ? 1 : 0);
            if (total + cost > MaxHeaderTotalChars) break;
            parts.Add(entry);
            total += cost;
        }
        return string.Join(",", parts);
    }

    /// <summary>
    /// 先按字符（文本元素）截原文、再逐个百分号编码，保证编码后不超过 <paramref name="maxEncoded"/>，
    /// 且截断永远落在完整字符上——在编码串上截会切开多字节 UTF-8，前端 decodeURIComponent 直接抛错、整条诊断丢失。
    /// </summary>
    public static string EscapeBounded(string raw, int maxEncoded)
    {
        var sb = new System.Text.StringBuilder();
        var elements = System.Globalization.StringInfo.GetTextElementEnumerator(raw ?? string.Empty);
        while (elements.MoveNext())
        {
            var encoded = Uri.EscapeDataString((string)elements.Current);
            if (sb.Length + encoded.Length > Math.Max(0, maxEncoded)) break;
            sb.Append(encoded);
        }
        return sb.ToString();
    }

    private static string TrimEscaped(string value, int max)
    {
        var cut = max;
        var percent = value.LastIndexOf('%', cut - 1, Math.Min(cut, 3));
        if (percent >= 0 && percent > cut - 3) cut = percent;
        return value[..cut];
    }
}
