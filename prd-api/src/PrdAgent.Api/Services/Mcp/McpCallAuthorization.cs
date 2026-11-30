using PrdAgent.Api.Mcp;
using PrdAgent.Core.Models;
namespace PrdAgent.Api.Services.Mcp;

public static class McpCallAuthorization
{
    private const string LegacyDenialPrefix = "权限不足：此工具需要 scope ";
    private const string LegacyDenialSuffix = "，当前密钥未授权。";

    public static string? RequestedScope(McpCallLog log)
    {
        if (log.RequestedScope is { } recorded) return recorded;
        if (log.Status == "denied" && log.ErrorMessage is { } message
            && message.StartsWith(LegacyDenialPrefix, StringComparison.Ordinal)
            && message.EndsWith(LegacyDenialSuffix, StringComparison.Ordinal))
        {
            var scope = message[LegacyDenialPrefix.Length..^LegacyDenialSuffix.Length];
            if (McpCapabilityCatalog.AllScopes.Contains(scope) || scope == McpCapabilityCatalog.ScopeWebPagesPublish)
                return scope;
        }
        return McpBuiltinTools.All.FirstOrDefault(tool => tool.Name == log.ToolName)?.RequiredScope;
    }

    public static bool WasScopeDenied(McpCallLog log, string? scope) =>
        log.Status == "denied" && scope != null && (log.ScopeDenied
            || (log.RequestedScope == null && log.ErrorMessage == LegacyDenialPrefix + scope + LegacyDenialSuffix));

    public static string? RequiredScope(McpCallLog log, AgentApiKey? key, IReadOnlyList<string> permissions, DateTime now)
    {
        if (log.Status != "denied" || key == null || key.Id != log.KeyId || key.OwnerUserId != log.OwnerUserId
            || key.ScopeMode != AgentApiKeyScopeMode.Manual || !AgentApiKey.IsUsableAt(key, now, out _)) return null;
        var tool = McpBuiltinTools.All.FirstOrDefault(tool => tool.Name == log.ToolName);
        if (tool == null) return null;
        var scope = tool.RequiredScope;
        if (RequestedScope(log) != scope || !WasScopeDenied(log, scope)
            || !McpCapabilityCatalog.AllScopes.Contains(scope)) return null;
        if (McpCapabilityCatalog.IsIssuancePermissionChecked(scope)
            && !McpCapabilityCatalog.PermissionsAllowScope(permissions, scope)) return null;
        var effective = McpCapabilityCatalog.EffectiveScopesFor(key.ScopeMode, key.Scopes, permissions)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        return McpCapabilityCatalog.ScopeSatisfies(effective, scope)
            ? null
            : McpCapabilityCatalog.NormalizeScope(scope, permissions);
    }
}
