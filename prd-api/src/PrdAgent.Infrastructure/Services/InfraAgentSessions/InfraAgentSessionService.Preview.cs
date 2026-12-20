using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using ProjectScope = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.ProjectScope;

namespace PrdAgent.Infrastructure.Services.InfraAgentSessions;

public partial class InfraAgentSessionService
{
    private readonly ISafeOutboundHttpHandlerFactory? _previewHandlers;

    // 只允许从原会话的已审批快照取页面。调用方不能指定站点、路径、文件内容或分支。
    internal static ProjectApprovedPage CheckedPage(InfraAgentSession s, string commit)
    {
        if (s.ClientApp != "map-cloud-app" || !ProjectScope.IsProject(s.ConnectionId) || s.IsArchived
            || s.ManualTakeoverEnabled || string.IsNullOrEmpty(s.CdsSessionId))
            throw ProjectAccessDenied();
        if (commit != s.ProjectCommit || !Regex.IsMatch(commit ?? "", @"\A[a-f0-9]{40}\z")
            || s.ProjectApprovedPages is not { Length: > 0 } pages
            || ProjectPagePath(pages.Select(p => p.Path)) is not { } path || path != s.ProjectPreviewPath)
            throw DraftConflict("提交或预览页面已变化，请刷新原对话查看最新版本。");
        var page = pages.Single(p => p.Path == "prd-admin/public/" + path
            || IsApplicationPage(p.Path) && p.Path == "prd-admin/" + path);
        if (string.IsNullOrWhiteSpace(page.PreviewHtml) || Encoding.UTF8.GetByteCount(page.PreviewHtml) > 262144)
            throw DraftConflict("没有可核对的页面，请在分支预览中查看这次提交。");
        return page;
    }

    internal static HttpRequestMessage PreviewRequest(string url, int approvedBytes)
    {
        // 请求完整的原始字节，避免 CDN 给普通 HTML 加入统计脚本。末端多取一字节以识别旧版长页面。
        var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.CacheControl = new CacheControlHeaderValue { NoCache = true, NoTransform = true };
        request.Headers.Add("Sec-Fetch-Dest", "empty");
        request.Headers.AcceptEncoding.ParseAdd("identity");
        request.Headers.Range = new RangeHeaderValue(0, approvedBytes);
        return request;
    }

    internal sealed record PreviewEvidence(bool Matched, int Bytes, string Digest, bool Truncated);

    internal static async Task<PreviewEvidence> ComparePreviewAsync(HttpResponseMessage response, byte[] approved, CancellationToken ct)
    {
        // 公共地址可能以 200 返回上一版的首页或等待页。再读一个字节，排除前缀相同的超长页面。
        await using var body = await response.Content.ReadAsStreamAsync(ct);
        var sample = new byte[approved.Length + 1];
        var count = await body.ReadAtLeastAsync(sample, sample.Length, throwOnEndOfStream: false, cancellationToken: ct);
        var match = CompleteHtml(response, count)
            && sample.AsSpan(0, count).SequenceEqual(approved);
        return new(match, count, Convert.ToHexString(SHA256.HashData(sample.AsSpan(0, count))), count == sample.Length);
    }

    // 部分源站忽略 Range，另一些即使返回整个入口也用 206。只有覆盖全文件才可解析。
    internal static bool CompleteHtml(HttpResponseMessage response, int bytesRead)
    {
        var headers = response.Content.Headers;
        if (!string.Equals(headers.ContentType?.MediaType, "text/html", StringComparison.OrdinalIgnoreCase)
            || headers.ContentLength is long length && length != bytesRead) return false;
        return response.StatusCode switch
        {
            HttpStatusCode.OK => !headers.Contains("Content-Range"),
            HttpStatusCode.PartialContent => headers.ContentRange is { From: 0 } range && range.To == bytesRead - 1
                && range.Length == bytesRead && range.Unit.Equals("bytes", StringComparison.OrdinalIgnoreCase),
            _ => false
        };
    }

    public async Task<ProjectPreviewStatus> CheckProjectPreviewAsync(string userId, string id, string commit, CancellationToken ct)
    {
        var s = await FindOwnedSessionAsync(userId, id, ct) ?? throw ProjectAccessDenied();
        var page = CheckedPage(s, commit);
        await GetActiveConnectionAsync(s, ct);
        var origin = SecureOrigin(_configuration![ProjectConfig(s) + "PreviewUrl"]);
        var url = ProjectPreview(origin, s.ProjectPreviewPath);
        if (url == origin.AbsoluteUri || _previewHandlers == null) throw ProjectAccessDenied();
        if (IsApplicationPage(page.Path))
            return await CheckApplicationPreviewAsync(s, origin, url, page, commit, ct);

        var approved = Encoding.UTF8.GetBytes(page.PreviewHtml);
        const int timeoutSeconds = 7;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        var start = DateTime.UtcNow;
        int? status = null;
        string? type = null, upstreamId = null;
        long? length = null, rangeFrom = null, rangeTo = null, rangeTotal = null;
        PreviewEvidence? evidence = null;
        var result = "unavailable";
        try
        {
            // 使用全新的无凭据请求和禁跟随重定向的公共地址处理器。读取资源原文，避免 CDS 注入导航浮条。
            using var client = new HttpClient(_previewHandlers.CreateHandler());
            using var request = PreviewRequest(url, approved.Length);
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            status = (int)response.StatusCode;
            type = response.Content.Headers.ContentType?.MediaType;
            length = response.Content.Headers.ContentLength;
            var range = response.Content.Headers.ContentRange;
            rangeFrom = range?.From;
            rangeTo = range?.To;
            rangeTotal = range?.Length;
            if (response.Headers.TryGetValues("X-Request-Id", out var ids)
                && ids.FirstOrDefault() is { } value && Regex.IsMatch(value, @"\A[\w.-]{1,100}\z")) upstreamId = value;
            evidence = await ComparePreviewAsync(response, approved, timeout.Token);
            result = evidence.Matched ? "matched" : status is 200 or 206 or 404 ? "not_serving_page" : "unavailable";
            return new(commit, evidence.Matched ? url : null, result == "unavailable");
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            result = "timeout";
            return new(commit, null, true);
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or InvalidOperationException)
        {
            result = ex.GetType().Name;
            return new(commit, null, true);
        }
        finally
        {
            await DocumentOperation(s, "cds/page", start, status, "", ct.IsCancellationRequested ? "cancelled" : result, upstreamId,
                new { method = "GET", host = origin.Host, page = Hash(page.Path), commit, timeoutSeconds, trace = System.Diagnostics.Activity.Current?.TraceId.ToString(),
                    approvedHash = Hash(page.PreviewHtml), limit = approved.Length + 1, type, length, rangeFrom, rangeTo, rangeTotal, evidence });
        }
    }
}
