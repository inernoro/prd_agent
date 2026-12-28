using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.GitHub;

namespace PrdAgent.Api.Services;

/// <summary>只接受从当前账号目录中选中的文档。目录与提交之间有版本变化时必须重新选择。</summary>
internal static class QuickCreationGitHub
{
    // GitHub Contents 接口只为不超过 1 MiB 的文件提供内联正文。
    internal const int MaxFileBytes = 1024 * 1024;
    internal const int MaxEnvelopeBytes = 2 * MaxFileBytes;
    private static readonly UTF8Encoding Utf8 = new(false, true);

    internal static bool ValidLocation(string owner, string repo, string? branch, string? path) =>
        PrUrlParser.IsSafeOwnerRepo(owner, repo) && repo is not ("." or "..")
        && !owner.Any(char.IsControl) && !repo.Any(char.IsControl)
        && !string.IsNullOrWhiteSpace(branch) && !branch.Any(char.IsControl) && branch == branch.Trim()
        && branch.Length <= 1024 && path is { Length: <= 4096 } && !path.Any(char.IsControl)
        && (path.Length == 0 || (!path.Contains('\\') && path.Split('/').All(p => p.Length > 0 && p is not ("." or ".."))));

    internal static bool ValidFile(QuickCreationGitHubSource item) =>
        ValidLocation(item.Owner, item.Repo, item.Branch, item.Path)
        && GitHubUserConnectionService.IsManuscript(item.Path)
        && item.Sha is { Length: 40 } && item.Sha.All(char.IsAsciiHexDigit);

    internal static GitHubException Failure(HttpResponseMessage response) =>
        ((int)response.StatusCode == 429 || response.StatusCode == System.Net.HttpStatusCode.Forbidden && GitHubRateLimit.IsExhausted(response))
            ? GitHubException.RateLimited(GitHubRateLimit.ResetHint(response)) :
        (int)response.StatusCode switch
        {
            401 => GitHubException.TokenExpired(),
            403 => GitHubException.Forbidden(),
            404 => new("GITHUB_DOCUMENT_MISSING", 404, "找不到这份文档或没有读取权限，请核对仓库和分支后重试。"),
            _ => new("GITHUB_DOCUMENT_UNAVAILABLE", 502, "GitHub 暂时没有返回文档，请稍后重试。")
        };

    // 审计留存字段形态和版本匹配结果，不复制正文、私有目录名或地址。
    internal static object Describe(JsonElement root, QuickCreationGitHubSource source)
    {
        object Inspect(string key, string? expected = null)
        {
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty(key, out var value))
                return new { state = "missing" };
            if (value.ValueKind == JsonValueKind.Null) return new { state = "null" };
            if (key == "size" && value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var n))
                return new { kind = "number", size = n, state = n is > 0 and <= MaxFileBytes ? "ok" : "invalid" };
            if (value.ValueKind != JsonValueKind.String || key == "size")
                return new { state = "wrong_type", kind = value.ValueKind.ToString() };
            var text = value.GetString()!;
            return new
            {
                kind = "string", length = text.Length, state = text.Length == 0 ? "empty" :
                    string.IsNullOrWhiteSpace(text) ? "blank" : expected == null || text == expected ? "ok" : "mismatch"
            };
        }
        return new
        {
            type = Inspect("type", "file"), path = Inspect("path", source.Path), sha = Inspect("sha", source.Sha),
            size = Inspect("size"), encoding = Inspect("encoding", "base64"), content = Inspect("content")
        };
    }

    private static GitHubException Invalid() =>
        new("GITHUB_DOCUMENT_INVALID", 422, "没有读到完整的文档，请选择包含文字的 UTF-8 Markdown 或纯文本文件。");

    internal static Attachment FromResponse(QuickCreationGitHubSource source, JsonElement root, string userId)
    {
        if (!ValidFile(source) || root.ValueKind != JsonValueKind.Object) throw Invalid();
        string? Field(string key) => root.TryGetProperty(key, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
        if (Field("type") != "file" || Field("path") != source.Path || root.TryGetProperty("submodule_git_url", out _))
            throw Invalid();
        if (!string.Equals(Field("sha"), source.Sha, StringComparison.OrdinalIgnoreCase))
            throw new GitHubException("GITHUB_DOCUMENT_CHANGED", 409, "这份文档刚刚更新了，请刷新文件列表后重新选择。");
        if (!root.TryGetProperty("size", out var size) || size.ValueKind != JsonValueKind.Number
            || !size.TryGetInt64(out var length) || length <= 0) throw Invalid();
        if (length > MaxFileBytes)
            throw new GitHubException("GITHUB_DOCUMENT_LARGE", 413, "GitHub 未返回大文件的正文，请下载后从「上传稿件」加入。");
        if (Field("encoding") != "base64" || Field("content") is not { Length: > 0 } encoded) throw Invalid();

        string text;
        try
        {
            var bytes = Convert.FromBase64String(encoded);
            if (bytes.Length != length) throw Invalid();
            text = Utf8.GetString(bytes).TrimStart('\uFEFF');
        }
        catch (Exception e) when (e is FormatException or DecoderFallbackException) { throw Invalid(); }
        if (string.IsNullOrWhiteSpace(text) || text.Contains('\0') ||
            text.StartsWith("version https://git-lfs.github.com/spec/", StringComparison.Ordinal)) throw Invalid();

        var plain = source.Path.EndsWith(".txt", StringComparison.OrdinalIgnoreCase);
        var name = Path.GetFileNameWithoutExtension(source.Path);
        name = name.Equals("README", StringComparison.OrdinalIgnoreCase) ? source.Repo : name;
        name = Regex.Replace(name, @"[^\p{L}\p{N}._ -]", " ").Trim(' ', '.');
        if (name.Length == 0) name = "项目文档";
        // 同对话稿件一样，正文只进入当前用户的附件，不给私有仓库另建公开下载地址。
        return new Attachment
        {
            AttachmentId = Guid.NewGuid().ToString("N"), UploaderId = userId, QuickCreationGitHub = source,
            FileName = name[..Math.Min(name.Length, 140)] + (plain ? ".txt" : ".md"),
            MimeType = plain ? "text/plain" : "text/markdown", Size = length,
            Type = AttachmentType.Document, QuickCreationKind = "doc", ExtractedText = text
        };
    }
}
