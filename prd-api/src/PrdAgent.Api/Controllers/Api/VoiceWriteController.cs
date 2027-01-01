using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Mcp;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

[ApiController]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class VoiceWriteController(MongoDbContext db, IAgentApiKeyService keys,
    IAdminPermissionService permissions) : ControllerBase
{
    [JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
    public sealed record GrantRequest(string? Revision, string? DeviceCode, string? RevokeId);

    [HttpPost("api/mcp-console/keys/{id}/voice-write")]
    [Authorize(AuthenticationSchemes = "Bearer")]
    [RequestSizeLimit(1024)]
    public async Task<IActionResult> Manage(string id, [FromBody] GrantRequest request, CancellationToken ct)
    {
        var owner = this.GetRequiredUserId();
        var key = await keys.GetByIdAsync(id, ct);
        if (key == null || !McpReliefPolicy.CanManage(key, User, owner, DateTime.UtcNow))
            return NotFound(ApiResponse<object>.Fail("KEY_UNAVAILABLE", "客户端不可用。"));
        if (key.McpRelief?.Revision != request.Revision) return Changed();
        var scopes = request.DeviceCode != null ? await Scopes(key, ct) : Array.Empty<string>();
        var now = DateTime.UtcNow;
        var ledger = (request.DeviceCode, request.RevokeId) switch
        {
            ({ } code, null) => VoiceWriteDelegation.Register(key, User, owner, scopes, code, now),
            (null, { } grantId) => VoiceWriteDelegation.Revoke(key, User, owner, grantId, now),
            _ => null
        };
        if (ledger == null)
            return BadRequest(ApiResponse<object>.Fail("GRANT_INVALID", "请核对设备公钥和授权状态。仅支持可配音且每日写入为 200 次的客户端。"));
        if (!await Save(key, ledger, ct)) return Changed();
        key.McpRelief = ledger;
        return Ok(ApiResponse<object>.Ok(new { voiceGrant = VoiceWriteDelegation.Summary(key, now) }));
    }

    [HttpPost(VoiceWriteAuthenticationHandler.Route)]
    [Authorize(AuthenticationSchemes = VoiceWriteAuthenticationHandler.SchemeName)]
    [RequestSizeLimit(0)]
    public async Task<IActionResult> Execute(CancellationToken ct)
    {
        if (HttpContext.Features.Get<VerifiedVoiceWrite>() is not { } verified) return Unauthorized();
        var (key, command) = verified;
        var scopes = await Scopes(key, ct);
        var now = DateTime.UtcNow;
        if (!command.Fresh(now) || !VoiceWriteDelegation.Eligible(key, scopes, now)
            || VoiceWriteDelegation.Current(key, now)?.Id != command.GrantId)
            return Unauthorized();
        if (command.Action == "boost")
        {
            var ledger = VoiceWriteDelegation.Boost(key, command, scopes, now);
            if (ledger == null || !await Save(key, ledger, ct)) return Changed();
            key.McpRelief = ledger;
        }
        var state = McpReliefPolicy.Limit(key, McpUsageService.KindWrite, now);
        return Ok(ApiResponse<object>.Ok(new
        {
            baseLimit = state.Base, state.Current, state.ExpiresAt, key.McpRelief!.Revision,
            dayUtc = now.ToString("yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture)
        }));
    }

    private async Task<IReadOnlyList<string>> Scopes(AgentApiKey key, CancellationToken ct)
    {
        var owner = key.OwnerUserId;
        var root = owner == AdminPermissionCatalog.RootUserId;
        if (!root && !await db.Users.Find(u => u.UserId == owner && u.Status == UserStatus.Active).AnyAsync(ct))
            return Array.Empty<string>();
        var owned = await permissions.GetEffectivePermissionsAsync(owner, root, ct);
        return McpCapabilityCatalog.EffectiveScopesForKey(key, owned, DateTime.UtcNow, McpCapabilityCatalog.All);
    }

    internal static FilterDefinition<AgentApiKey> Unchanged(AgentApiKey key)
    {
        var f = Builders<AgentApiKey>.Filter;
        return McpConsoleController.UnchangedKey(key)
            & (key.ReadOnly ? f.Eq(k => k.ReadOnly, true) : f.Ne(k => k.ReadOnly, true))
            & (key.ScopeMode == AgentApiKeyScopeMode.Auto ? f.Eq(k => k.ScopeMode, AgentApiKeyScopeMode.Auto)
                : f.Ne(k => k.ScopeMode, AgentApiKeyScopeMode.Auto))
            & f.Eq(k => k.Scopes, key.Scopes)
            & f.Eq(k => k.PendingPairExpiresAt, key.PendingPairExpiresAt);
    }

    private async Task<bool> Save(AgentApiKey key, McpReliefLedger ledger, CancellationToken ct)
    {
        var result = await db.AgentApiKeys.UpdateOneAsync(Unchanged(key),
            Builders<AgentApiKey>.Update.Set(k => k.McpRelief, ledger), cancellationToken: ct);
        return result.MatchedCount == 1;
    }

    private ConflictObjectResult Changed() =>
        Conflict(ApiResponse<object>.Fail("KEY_CHANGED", "客户端设置或额度已变化，请刷新后核对。"));
}
