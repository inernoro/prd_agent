using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services;

public interface IDeploymentLoginPolicies
{
    Task<DeploymentLoginPolicy> ReadAsync(CancellationToken ct);
    Task SaveAsync(LoginPageSettings page, bool passwordDisabled, string actor, CancellationToken ct);
    string Deployment { get; }
}

public sealed class DeploymentLoginPolicies(MongoDbContext db, IConfiguration config) : IDeploymentLoginPolicies
{
    public const string Planet = "miduo-planet";
    public const string Cds = "cds";

    // 只用平台注入的稳定标识。CDS 预览即使与正式站共库，也不能选取正式站的策略。
    public string Deployment { get; } = Scope(config, DeploymentScope.CurrentDurable);
    internal static string Scope(IConfiguration configuration, string? preview)
        => preview is null ? "map:" + InstanceIdentity.Get(configuration) : "cds:" + preview;

    public async Task<DeploymentLoginPolicy> ReadAsync(CancellationToken ct)
        => await db.DeploymentLoginPolicies.Find(x => x.Id == Deployment).FirstOrDefaultAsync(ct)
            ?? new DeploymentLoginPolicy { Id = Deployment };

    public Task SaveAsync(LoginPageSettings page, bool passwordDisabled, string actor, CancellationToken ct)
        => db.DeploymentLoginPolicies.UpdateOneAsync(x => x.Id == Deployment,
            Builders<DeploymentLoginPolicy>.Update
                .Set(x => x.Page, page)
                .Set(x => x.PasswordLoginDisabled, passwordDisabled)
                .Set(x => x.UpdatedBy, actor)
                .Set(x => x.UpdatedAt, DateTime.UtcNow),
            new UpdateOptions { IsUpsert = true }, ct);

    private static bool Known(string id) => id is Planet or Cds or MapLoginSettings.Google or MapLoginSettings.Passkey;

    public static string? Validate(LoginPageSettings page, bool passwordDisabled)
    {
        if (page.Title is null || page.Title.Length > 48 || page.Notice is null || page.Notice.Length > 200)
            return "请将标题控制在 48 个字以内，提示控制在 200 个字以内。";
        if (page.MethodLabels is null || page.MethodLabels.Any(kv =>
                !Known(kv.Key) || string.IsNullOrWhiteSpace(kv.Value) || kv.Value.Length > 20 || kv.Value.Any(char.IsControl)))
            return "请使用有效的登录方式，入口名称最多 20 个字。";
        if (page.MethodOrder is not { Length: <= 4 } order || order.Any(m => !Known(m))
            || order.Distinct(StringComparer.Ordinal).Count() != order.Length)
            return "登录方式无效或重复，请重新选择。";
        // Only password and enterprise sign-in can issue a fresh MapLoginProof.
        if (passwordDisabled && !order.Contains(Planet))
            return "请保留企业登录或常规密码登录，以便用户重新验证身份并管理绑定。";
        return null;
    }
}
