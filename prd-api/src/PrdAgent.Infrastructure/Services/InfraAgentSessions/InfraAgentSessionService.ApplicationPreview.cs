using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using AngleSharp.Dom;
using AngleSharp.Html.Parser;
using Microsoft.Extensions.Logging;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Services.InfraAgentSessions;

public partial class InfraAgentSessionService
{
    // Vite 将源模块替换为带哈希的构建产物，不能按 public 静态文件逐字节核对。
    // 入口只能来自审批快照。只检查固定同源版本地址和构建目录，不请求页面指定的站点。
    internal static bool MatchesRunningApplication(ReadOnlyMemory<byte> version, string commit)
    {
        try
        {
            using var doc = JsonDocument.Parse(version);
            var root = doc.RootElement;
            return root.ValueKind == JsonValueKind.Object && GetString(root, "actualCommit") == commit
                && GetString(root, "expectedCommit") == commit && GetString(root, "commitMatch") == "match";
        }
        catch (JsonException) { return false; }
    }

    internal static string[] ApplicationAssets(string approved, string built)
    {
        var parser = new HtmlParser();
        using var source = parser.ParseDocument(approved);
        using var live = parser.ParseDocument(built);
        if (string.IsNullOrWhiteSpace(source.Title) || source.Title != live.Title
            || source.Body == null || live.Body == null || live.QuerySelector("base,meta[http-equiv=refresh i]") != null
            || source.QuerySelector("script[type=module][src]") == null) return [];

        // 不能把 SPA 兜底首页、旧版封面、骨架，或只复制了入口的未构建源码当成新应用。
        static string Cover(IElement body)
        {
            foreach (var el in body.QuerySelectorAll("script,style,link")) el.Remove();
            return Regex.Replace(body.InnerHtml, @"\s+", " ").Replace("> <", "><").Trim();
        }
        var scripts = live.QuerySelectorAll("script");
        if (scripts.Length != 1 || scripts[0].GetAttribute("type") != "module") return [];
        var script = scripts[0].GetAttribute("src") ?? "";
        if (!Regex.IsMatch(script, @"\A/assets/[a-zA-Z0-9_.-]+\.js\z")) return [];
        var links = live.QuerySelectorAll("link[rel=stylesheet],link[rel=modulepreload]");
        if (links.Length > 7) return [];
        var assets = new List<string> { script };
        foreach (var link in links)
        {
            var path = link.GetAttribute("href") ?? "";
            if (!Regex.IsMatch(path, @"\A/assets/[a-zA-Z0-9_.-]+\.(js|css)\z")
                || (link.GetAttribute("rel") == "stylesheet") != path.EndsWith(".css", StringComparison.Ordinal))
                return [];
            assets.Add(path);
        }
        var expected = Cover(source.Body);
        return expected.Length > 0 && expected == Cover(live.Body) ? assets.Distinct().ToArray() : [];
    }

    // 静态站的 CI 把 public 目录原样发布，版本由镜像构建时写入。返回的版本不能用短哈希。
    internal static bool MatchesPublishedCommit(ReadOnlyMemory<byte> version, string commit)
    {
        try
        {
            using var doc = JsonDocument.Parse(version);
            return doc.RootElement.ValueKind == JsonValueKind.Object && GetString(doc.RootElement, "commit") == commit
                && Regex.IsMatch(commit, @"\A[a-f0-9]{40}\z");
        }
        catch (JsonException) { return false; }
    }

    // 入口必须与已审批原文完全一致。只探测入口声明的同源静态资源，不解析脚本、不跟随外站。
    internal static string[]? PublicPageAssets(string approved, ReadOnlySpan<byte> live)
    {
        if (!live.SequenceEqual(Encoding.UTF8.GetBytes(approved))) return null;
        using var doc = new HtmlParser().ParseDocument(approved);
        if (string.IsNullOrWhiteSpace(doc.Title) || doc.Body == null || !doc.Body.HasChildNodes
            || doc.QuerySelector("base,meta[http-equiv=refresh i]") != null) return null;
        var refs = doc.QuerySelectorAll("script[src],link[rel~=stylesheet i],link[rel~=modulepreload i]");
        if (refs.Length > 8) return null;
        var assets = new List<string>();
        foreach (var el in refs)
        {
            var script = el.LocalName == "script";
            var src = el.GetAttribute(script ? "src" : "href") ?? "";
            if (src.Length > 240 || !Regex.IsMatch(src, @"\A(?:\./|/)?(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(js|css)\z")) return null;
            var css = !script && el.Matches("link[rel~=stylesheet i]");
            if (css != src.EndsWith(".css", StringComparison.Ordinal)) return null;
            assets.Add("/" + src.TrimStart('.', '/'));
        }
        return assets.Distinct().ToArray();
    }

    private const int AssetProbeBytes = 256;

    internal static bool IsBuiltAsset(string path, HttpResponseMessage response, ReadOnlySpan<byte> prefix)
    {
        var type = response.Content.Headers.ContentType?.MediaType?.ToLowerInvariant();
        var range = response.Content.Headers.ContentRange;
        var sample = Encoding.UTF8.GetString(prefix).TrimStart('\uFEFF').TrimStart();
        return (response.StatusCode == HttpStatusCode.OK && !response.Content.Headers.Contains("Content-Range")
            || response.StatusCode == HttpStatusCode.PartialContent && range is { Unit: "bytes", From: 0, Length: > 0 }
                && range.To == prefix.Length - 1 && prefix.Length == Math.Min(range.Length.Value, AssetProbeBytes))
            && (path.EndsWith(".css", StringComparison.Ordinal) ? type == "text/css"
                : type is "application/javascript" or "text/javascript")
            && sample.Length != 0 && !sample.StartsWith('<');
    }

    private async Task<ProjectPreviewStatus> CheckApplicationPreviewAsync(InfraAgentSession s, Uri origin,
        string url, ProjectApprovedPage page, string commit, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(12));
        using var handler = _previewHandlers!.CreateHandler();
        if (handler is SocketsHttpHandler sockets) sockets.UseCookies = false;
        using var client = new HttpClient(handler, disposeHandler: false);
        var traces = new System.Collections.Concurrent.ConcurrentQueue<object>();
        var started = DateTime.UtcNow;
        var outcome = "waiting";
        var unavailable = 0;

        async Task<byte[]?> Read(Uri uri, string kind, int limit, bool asset = false)
        {
            var start = DateTime.UtcNow;
            int? status = null;
            string? type = null, id = null, digest = null;
            var count = 0;
            var ok = false;
            try
            {
                using var request = PreviewRequest(uri.AbsoluteUri, limit - 1);
                // HTML 与静态作品共用原始字节读取方式，避免中间节点改写页面。
                if (kind == "version") request.Headers.Range = null;
                using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
                status = (int)response.StatusCode;
                type = response.Content.Headers.ContentType?.MediaType;
                if (response.Headers.TryGetValues("X-CDS-Request-Id", out var ids)
                    && ids.FirstOrDefault() is { } value && Regex.IsMatch(value, @"\A[\w.-]{1,100}\z")) id = value;
                await using var body = await response.Content.ReadAsStreamAsync(timeout.Token);
                var bytes = new byte[asset ? limit : limit + 1];
                count = await body.ReadAtLeastAsync(bytes, bytes.Length, false, timeout.Token);
                digest = Convert.ToHexString(SHA256.HashData(bytes.AsSpan(0, count)));
                if (status is not (200 or 206 or 404)) Interlocked.Exchange(ref unavailable, 1);
                ok = count > 0 && count <= limit && (kind switch
                {
                    "asset" => IsBuiltAsset(uri.AbsolutePath, response, bytes.AsSpan(0, count)),
                    "entry" => CompleteHtml(response, count),
                    "version" => status == 200 && !response.Content.Headers.Contains("Content-Range")
                        && string.Equals(type, "application/json", StringComparison.OrdinalIgnoreCase),
                    _ => false
                });
                return ok ? bytes[..count] : null;
            }
            finally
            {
                traces.Enqueue(new { kind, path = Hash(uri.AbsolutePath), start, durationMs = (DateTime.UtcNow - start).TotalMilliseconds,
                    status, type, id, count, limit, digest, ok });
            }
        }

        try
        {
            var isStatic = page.Path.StartsWith("public/", StringComparison.Ordinal);
            var version = await Read(new Uri(origin, isStatic ? "/version.json" : "/api/version"), "version", 8192);
            if (version == null || !(isStatic ? MatchesPublishedCommit(version, commit) : MatchesRunningApplication(version, commit)))
            {
                outcome = "waiting_for_commit";
                return new(commit, null, unavailable != 0, "version");
            }
            var html = await Read(new Uri(url), "entry", 327680);
            var assets = html == null ? null : isStatic
                ? PublicPageAssets(page.PreviewHtml, html)
                : ApplicationAssets(page.PreviewHtml, Encoding.UTF8.GetString(html));
            if (assets == null || (!isStatic && assets.Length == 0))
            {
                outcome = "waiting_for_entry";
                return new(commit, null, unavailable != 0, "entry");
            }
            var probes = await Task.WhenAll(assets.Select(path => Read(new Uri(origin, path), "asset", AssetProbeBytes, true)));
            var ready = probes.All(bytes => bytes != null);
            outcome = ready ? "matched" : "waiting_for_assets";
            return new(commit, ready ? url : null, unavailable != 0, ready ? null : "assets");
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            outcome = "timeout";
            return new(commit, null, true);
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or InvalidOperationException)
        {
            outcome = ex.GetType().Name;
            return new(commit, null, true);
        }
        finally
        {
            if (outcome is "waiting_for_entry" or "waiting_for_assets")
                _logger.LogInformation("Project preview check {Stage} commit={Commit} probes={Probes}",
                    outcome, commit, JsonSerializer.Serialize(traces.ToArray()));
            await DocumentOperation(s, "cds/application", started, null, "", ct.IsCancellationRequested ? "cancelled" : outcome,
                dispatch: new { method = "GET", host = origin.Host, commit, approvedHash = Hash(page.PreviewHtml),
                    trace = System.Diagnostics.Activity.Current?.TraceId.ToString(), probes = traces.ToArray() });
        }
    }
}
