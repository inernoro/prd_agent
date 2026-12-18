using System.Security.Cryptography;
using System.Text;

namespace PrdAgent.Infrastructure.Database;

/// <summary>Only the CDS pairing follows the preview origin. Accounts and business data keep their usual database.</summary>
public sealed class CdsPreviewBinding
{
    private CdsPreviewBinding(string branch, string origin, string cdsOrigin, string advertisedOrigin)
    {
        Origin = origin;
        CdsOrigin = cdsOrigin;
        _advertisedOrigin = advertisedOrigin;
        var digest = SHA256.HashData(Encoding.UTF8.GetBytes($"cds-preview\n{branch}\n{origin}\n{cdsOrigin}"));
        MapId = IdPrefix + Convert.ToHexString(digest.AsSpan(0, 16)).ToLowerInvariant();
    }

    internal const string IdPrefix = "map-preview-";
    internal string WorkspaceName => "MAP OpenDesign " + MapId[IdPrefix.Length..];
    private static readonly HashSet<string> WorkspaceScopes =
        new(["shared-service:deploy", "instance:read", "deployment:stream"], StringComparer.Ordinal);
    private readonly string _advertisedOrigin;
    public string Origin { get; }
    public string CdsOrigin { get; }
    public string MapId { get; }

    public static CdsPreviewBinding? Resolve(string? cdsUrl, string? durableScope, string? previewUrl, string? callbackUrl,
        string? advertisedUrl = null)
    {
        if (string.IsNullOrWhiteSpace(cdsUrl) && string.IsNullOrWhiteSpace(advertisedUrl)) return null;
        if (ParseOrigin(cdsUrl) is not { } cdsOrigin || string.IsNullOrWhiteSpace(durableScope) || ParseOrigin(previewUrl) is not { } origin
            || ParseOrigin(callbackUrl) != origin)
            throw new InvalidOperationException("预览工作区配对需要稳定的 CDS 分支标识，且预览和工作区回调必须指向同一 HTTPS 站点。");
        var advertisedOrigin = string.IsNullOrWhiteSpace(advertisedUrl) ? cdsOrigin : ParseOrigin(advertisedUrl);
        if (advertisedOrigin == null || advertisedOrigin == origin || cdsOrigin == origin)
            throw new InvalidOperationException("预览工作区需要有效的 CDS HTTPS 站点，不能指向 MAP 自身。");
        return new CdsPreviewBinding(durableScope, origin, cdsOrigin, advertisedOrigin);
    }

    // A CDS may advertise its dashboard address. Only the configured transport can receive requests.
    public string? PairingEndpoint(string? cdsUrl, IReadOnlyCollection<string>? scopes)
    {
        var advertised = ParseOrigin(cdsUrl);
        if (advertised != CdsOrigin && advertised != _advertisedOrigin) return null;
        return scopes?.Count == WorkspaceScopes.Count && WorkspaceScopes.SetEquals(scopes) ? CdsOrigin : null;
    }

    private static string? ParseOrigin(string? url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps
        && uri.AbsolutePath == "/" && uri.UserInfo.Length == 0 && uri.Query.Length == 0 && uri.Fragment.Length == 0
            ? uri.GetLeftPart(UriPartial.Authority)
            : null;
}
