using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.AccountAudit;

// A deployment owns one policy. Never scan or drain another deployment's pending receipt.
public sealed class LoginPolicyChanges(MongoDbContext db, IDeploymentLoginPolicies policies, IAccountLedger ledger)
{
    public const string Action = "login.configure";
    public string Target => "login-" + AuditSessions.Ref(policies.Deployment);

    // Describe configured methods, not provider availability. Never copy labels, notices or secrets.
    private static string State(bool? disabled, LoginPageSettings? page)
    {
        var password = disabled switch { true => "off", false => "on", _ => "inherit" };
        var methods = page?.MethodOrder switch
        {
            null => "inherit",
            [] => "none",
            { Length: <= 4 } list => string.Join(".", list.Select(method => method switch
            {
                DeploymentLoginPolicies.Planet => "enterprise",
                DeploymentLoginPolicies.Cds => "cds",
                MapLoginSettings.Passkey => "passkey",
                MapLoginSettings.Google => "google",
                _ => "unknown"
            })),
            _ => "unknown"
        };
        return $"password.{password}.methods.{methods}";
    }

    public async Task<bool> ApplyAsync(AccountAuditEvent request, LoginPageSettings page, bool disabled,
        CancellationToken ct)
    {
        if (request.Action != Action || request.Stage != "request" || request.TargetId != Target ||
            request.Identity.Source != "map" || request.Identity.ActorId != request.Identity.EffectiveId)
            throw new LedgerUnavailableException();

        var prior = await policies.ReadAsync(ct);
        if (prior.PendingLoginAudit != null) throw new LedgerUnavailableException();
        var before = State(prior.PasswordLoginDisabled, prior.Page);
        var intent = request.Child("intent", "confirmed", Target, before);
        await ledger.AppendAsync(intent, ct);
        var now = DateTimeOffset.FromUnixTimeMilliseconds(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()).UtcDateTime;
        var result = intent.Child("completion", "saved", Target, before, State(disabled, page)) with { At = now };
        bool committed;
        try
        {
            // Bind the before state to the same conditional write as the result. On ambiguous
            // Mongo errors leave the intent open. Never infer failure from a lost response.
            var write = await db.DeploymentLoginPolicies.UpdateOneAsync(
                x => x.Id == policies.Deployment && x.AuditRevision == prior.AuditRevision &&
                    x.UpdatedAt == prior.UpdatedAt && x.PendingLoginAudit == null,
                Builders<DeploymentLoginPolicy>.Update.Set(x => x.Page, page)
                    .Set(x => x.PasswordLoginDisabled, disabled).Set(x => x.UpdatedBy, request.Identity.ActorId)
                    .Set(x => x.UpdatedAt, now).Set(x => x.AuditRevision, request.OperationId)
                    .Set(x => x.PendingLoginAudit, result),
                new UpdateOptions { IsUpsert = prior.UpdatedAt == default && prior.AuditRevision == null }, ct);
            committed = write.MatchedCount == 1 || write.UpsertedId != null;
        }
        catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
        {
            committed = false;
        }
        if (!committed)
        {
            await ledger.AppendAsync(intent.Child("completion", "conflict", Target, before), CancellationToken.None);
            return false;
        }
        await DeliverAsync(result, CancellationToken.None);
        return true;
    }

    public async Task DrainAsync(CancellationToken ct)
    {
        var policy = await policies.ReadAsync(ct);
        if (policy.PendingLoginAudit is not { } pending) return;
        if (pending.OperationId != policy.AuditRevision || pending.Action != Action || pending.TargetId != Target ||
            pending.Stage != "completion" || pending.Result != "saved" || pending.Identity.ActorId != policy.UpdatedBy ||
            pending.After != State(policy.PasswordLoginDisabled, policy.Page))
            throw new InvalidOperationException("Unbound login audit receipt");
        await DeliverAsync(pending, ct);
    }

    private async Task DeliverAsync(AccountAuditEvent receipt, CancellationToken ct)
    {
        // Both senders use the same immutable event ID, including after a process restart.
        await ledger.AppendAsync(receipt, ct);
        await db.DeploymentLoginPolicies.UpdateOneAsync(x => x.Id == policies.Deployment &&
            x.AuditRevision == receipt.OperationId && x.PendingLoginAudit!.EventId == receipt.EventId,
            Builders<DeploymentLoginPolicy>.Update.Unset(x => x.PendingLoginAudit), cancellationToken: ct);
    }
}
