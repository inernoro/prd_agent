using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Services.InfraConnections;

public partial class InfraConnectionService
{
    // 独立集合，系统配对的去重、自愈、健康巡检和共享路由均看不到项目凭据。
    private IMongoCollection<InfraConnection> ProjectConnections =>
        _db.Database.GetCollection<InfraConnection>("infra_code_project_connections");

    internal sealed record ProjectScope(string Prefix, string Id, string ProfileId)
    {
        public const string Legacy = "InfraConnections:DedicatedPool:";
        public static bool IsProject(string? id) => id?.StartsWith("project-", StringComparison.Ordinal) == true;

        // 所有权限边界都参与配对标识。管理员换仓库、分支、模型或站点后旧会话不能继承新权限。
        internal static IEnumerable<ProjectScope> ForUser(IConfiguration? config, string? userId)
        {
            if (config == null || string.IsNullOrWhiteSpace(userId)) yield break;
            foreach (var section in config.GetSection("InfraConnections:CodeProjects").GetChildren())
            {
                if (section["DeveloperUserId"] != userId) continue;
                string?[] fields = [section.Key, userId, section["CodeProjectId"], section["Origin"],
                    section["Name"], section["ProjectId"], section["GitRepository"], section["GitRef"],
                    section["WorkerUrl"], section["PreviewUrl"], section["RuntimeProfileId"]];
                if (fields.Any(string.IsNullOrWhiteSpace)
                    || !section["GitRef"]!.StartsWith("codex/", StringComparison.Ordinal)
                    || !IsOrigin(section["WorkerUrl"]) || !IsOrigin(section["PreviewUrl"]) || !IsOrigin(section["Origin"]))
                    continue;
                var hash = SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(fields));
                yield return new(section.Path + ":", "project-" + Convert.ToHexString(hash).ToLowerInvariant(), section["RuntimeProfileId"]!);
            }
        }

        private static bool IsOrigin(string? value) => Uri.TryCreate(value, UriKind.Absolute, out var uri)
            && uri.Scheme == Uri.UriSchemeHttps && uri.UserInfo.Length == 0
            && value.TrimEnd('/') == uri.GetLeftPart(UriPartial.Authority);

        public static ProjectScope? Find(IConfiguration? config, string id, string? userId) =>
            IsProject(id) ? ForUser(config, userId).FirstOrDefault(p => p.Id == id) : null;
    }

    private InfraConnectionPublicView ProjectView(InfraConnection item, ProjectScope scope) =>
        ToPublicView(item) with { CodeRuntimeProfileId = scope.ProfileId };

    public bool HasProjectConfiguration(string userId) =>
        !string.IsNullOrWhiteSpace(userId) && _configuration.GetSection("InfraConnections:CodeProjects")
            .GetChildren().Any(s => s["DeveloperUserId"] == userId);

    public async Task<IReadOnlyList<InfraConnectionPublicView>> ListCodeProjectsAsync(string userId, CancellationToken ct)
    {
        var scopes = ProjectScope.ForUser(_configuration, userId).ToDictionary(x => x.Id);
        if (scopes.Count == 0) return [];
        var ids = scopes.Keys.ToArray();
        var rows = await ProjectConnections.Find(x => ids.Contains(x.Id) && x.CreatedByUserId == userId
            && x.Status == "active" && x.LongTokenExpiresAt > DateTime.UtcNow).ToListAsync(ct);
        return rows.Where(c => CodeProject.Resolve(_configuration, c) != null)
            .Select(c => ProjectView(c, scopes[c.Id])).ToList();
    }

    public async Task<InfraConnection?> FindCodeProjectAsync(string id, string userId, CancellationToken ct)
    {
        if (ProjectScope.Find(_configuration, id, userId) == null) return null;
        var c = await ProjectConnections.Find(x => x.Id == id && x.CreatedByUserId == userId
            && x.Status == "active" && x.LongTokenExpiresAt > DateTime.UtcNow).FirstOrDefaultAsync(ct);
        return c != null && CodeProject.Resolve(_configuration, c) != null ? c : null;
    }

    private sealed record PoolGrant(string Branch, string Profile, string Key);
    private sealed record Credentials(string Cds, string Worker, PoolGrant? Deployment = null);

    private Credentials? ReadCredentials(InfraConnection connection)
    {
        if (ProjectScope.Find(_configuration, connection.Id, connection.CreatedByUserId) == null) return null;
        try
        {
            return JsonSerializer.Deserialize<Credentials>(
                _protector.CreateProtector(connection.Id).Unprotect(connection.LongTokenEncrypted));
        }
        catch (CryptographicException) { return null; }
        catch (JsonException) { return null; }
    }

    public string? ReadProjectToken(InfraConnection connection, bool worker)
    {
        var pair = ReadCredentials(connection);
        return worker ? pair?.Worker : pair?.Cds;
    }

    // 配对标识绑定了账号、站点、项目和仓库。再绑定具体容器服务，切换部署目标时不能沿用授权。
    public string? ReadPoolGrant(InfraConnection connection)
    {
        var prefix = ProjectScope.Find(_configuration, connection.Id, connection.CreatedByUserId)?.Prefix;
        if (prefix == null || connection.ProjectId != _configuration[prefix + "ProjectId"]) return null;
        var grant = ReadCredentials(connection)?.Deployment;
        return grant != null && grant.Branch == _configuration[prefix + "PoolBranchId"]
            && grant.Profile == _configuration[prefix + "PoolProfileId"] ? grant.Key : null;
    }

    internal string? ProtectPoolGrant(InfraConnection connection, string? key)
    {
        var prefix = ProjectScope.Find(_configuration, connection.Id, connection.CreatedByUserId)?.Prefix;
        if (prefix == null || connection.ProjectId != _configuration[prefix + "ProjectId"]
            || ReadCredentials(connection) is not { } pair) return null;
        var branch = _configuration[prefix + "PoolBranchId"];
        var profile = _configuration[prefix + "PoolProfileId"];
        if (key != null && (string.IsNullOrEmpty(branch) || string.IsNullOrEmpty(profile))) return null;
        var grant = key == null ? null : new PoolGrant(branch!, profile!, key);
        return _protector.CreateProtector(connection.Id)
            .Protect(JsonSerializer.Serialize(pair with { Deployment = grant }));
    }

    public async Task<bool> SetPoolGrantAsync(InfraConnection connection, string? key, CancellationToken ct)
    {
        if (ProtectPoolGrant(connection, key) is not { } encrypted) return false;
        // 原配对或授权已经变化时拒绝覆盖，撤销仅删除部署权限，保留对话和工作区配对。
        var result = await ProjectConnections.UpdateOneAsync(c => c.Id == connection.Id
            && c.CreatedByUserId == connection.CreatedByUserId && c.ProjectId == connection.ProjectId
            && c.Status == "active" && c.LongTokenExpiresAt > DateTime.UtcNow
            && c.LongTokenEncrypted == connection.LongTokenEncrypted,
            Builders<InfraConnection>.Update.Set(c => c.LongTokenEncrypted, encrypted)
                .Set(c => c.UpdatedAt, DateTime.UtcNow), cancellationToken: ct);
        return result.MatchedCount == 1;
    }

    public async Task<InfraConnectionPublicView> PairCodeProjectAsync(string key, string userId, string clipboard,
        string workerToken, CancellationToken ct)
    {
        var scope = ProjectScope.ForUser(_configuration, userId)
            .SingleOrDefault(x => x.Prefix == $"InfraConnections:CodeProjects:{key}:")
            ?? throw new InfraConnectionException("project_forbidden", "请使用已授权的账号和项目配对。", 403);
        var endpoint = _configuration[scope.Prefix + "Origin"]!.TrimEnd('/');
        var pool = PoolBinding.Resolve(_configuration, endpoint, scope.Prefix);
        var payload = ParseClipboard(clipboard.Trim());
        if (payload.CdsBaseUrl?.TrimEnd('/') != endpoint || string.IsNullOrWhiteSpace(payload.PairingToken)
            || string.IsNullOrWhiteSpace(payload.CdsId) || payload.ExpiresAt <= DateTime.UtcNow
            || string.IsNullOrWhiteSpace(workerToken) || workerToken.Length < 32)
            throw new InfraConnectionException("project_pair_invalid", "配对信息不完整、已过期或站点不匹配，请重新配对。");
        if (await _db.InfraConnections.Find(x => x.ProjectId == pool.ExpectedId && x.PartnerBaseUrl == endpoint).AnyAsync(ct)
            || await ProjectConnections.Find(x => x.Id == scope.Id).AnyAsync(ct))
            throw new InfraConnectionException("project_pair_conflict", "此连接已配对或运行池已用于共享服务，请核对专用池。", 409);

        var item = new InfraConnection
        {
            Id = scope.Id, Partner = "cds", PartnerBaseUrl = endpoint, PartnerId = payload.CdsId,
            PartnerName = pool.DisplayName, ProjectId = pool.ExpectedId!, CreatedByUserId = userId,
            CreatedAt = DateTime.UtcNow, UpdatedAt = DateTime.UtcNow, Status = "active"
        };
        if (CodeProject.Resolve(_configuration, item) == null)
            throw new InfraConnectionException("project_invalid", "请先配置有效的开发项目和分支。", 409);
        var accepted = await CallCdsAcceptAsync(payload, scope.Id, ResolveMapBaseUrl(), "MAP", ct, pool);
        if (accepted.WorkspaceOnly || string.IsNullOrWhiteSpace(accepted.CdsLongToken))
            throw new InfraConnectionException("project_pair_invalid", "此授权无法使用编程服务，请重新配对。", 409);
        item.LongTokenEncrypted = _protector.CreateProtector(item.Id)
            .Protect(JsonSerializer.Serialize(new Credentials(accepted.CdsLongToken, workerToken)));
        item.LongTokenExpiresAt = accepted.CdsLongTokenExpiresAt ?? LifetimeLongTokenExpiresAt;
        item.InstanceDiscoveryUrl = accepted.InstanceDiscoveryUrl ?? string.Empty;
        item.Scopes = payload.Scopes ?? [];
        try { await ProjectConnections.InsertOneAsync(item, cancellationToken: ct); }
        catch (MongoWriteException ex) when (ex.WriteError.Category == ServerErrorCategory.DuplicateKey)
        {
            throw new InfraConnectionException("project_pair_conflict", "项目已配对，请刷新项目列表。", 409);
        }
        return ProjectView(item, scope);
    }
}
