using System.Security.Cryptography;
using System.Text;

namespace PrdAgent.Infrastructure.Database;

/// <summary>Only the CDS pairing follows the preview origin. Accounts and business data keep their usual database.</summary>
public sealed class CdsPreviewBinding
{
    private CdsPreviewBinding(string branch, string origin, string cdsOrigin)
    {
        Origin = origin;
        CdsOrigin = cdsOrigin;
        var digest = SHA256.HashData(Encoding.UTF8.GetBytes($"cds-preview\n{branch}\n{origin}\n{cdsOrigin}"));
        MapId = IdPrefix + Convert.ToHexString(digest.AsSpan(0, 16)).ToLowerInvariant();
    }

    internal const string IdPrefix = "map-preview-";
    internal string WorkspaceName => "MAP OpenDesign " + MapId[IdPrefix.Length..];
    private static readonly HashSet<string> WorkspaceScopes =
        new(["shared-service:deploy", "instance:read", "deployment:stream"], StringComparer.Ordinal);
    public string Origin { get; }
    public string CdsOrigin { get; }
    public string MapId { get; }

    public static CdsPreviewBinding? Resolve(string? cdsUrl, string? durableScope, string? previewUrl, string? callbackUrl)
    {
        if (string.IsNullOrWhiteSpace(cdsUrl)) return null;
        if (ParseOrigin(cdsUrl) is not { } cdsOrigin || string.IsNullOrWhiteSpace(durableScope) || ParseOrigin(previewUrl) is not { } origin
            || ParseOrigin(callbackUrl) != origin)
            throw new InvalidOperationException("预览工作区配对需要稳定的 CDS 分支标识，且预览和工作区回调必须指向同一 HTTPS 站点。");
        return new CdsPreviewBinding(durableScope, origin, cdsOrigin);
    }

    public bool AllowsPairing(string? cdsUrl, IReadOnlyCollection<string>? scopes) =>
        ParseOrigin(cdsUrl) == CdsOrigin && scopes?.Count == WorkspaceScopes.Count && WorkspaceScopes.SetEquals(scopes);

    private static string? ParseOrigin(string? url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps
        && uri.AbsolutePath == "/" && uri.UserInfo.Length == 0 && uri.Query.Length == 0 && uri.Fragment.Length == 0
            ? uri.GetLeftPart(UriPartial.Authority)
            : null;
}
