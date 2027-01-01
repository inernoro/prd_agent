using System.Text.Json;
using System.Text.RegularExpressions;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.AccountAudit;

public sealed record AccountPlan(string OperationId, string ParentId, AuditIdentity Identity, string Action,
    string Confirmation, DateTime ExpiresAt, Dictionary<string, string> Snapshots);
public sealed record AccountTarget(string UserId, string DisplayName, string State, string? Blocked);
public sealed record ReviewPlan(string OperationId, string Confirmation, AccountTarget[] Items);
public sealed record ItemReceipt(string UserId, string Result);
public sealed record ChangeReceipt(string OperationId, int RequestedCount, int DeletedCount, ItemReceipt[] Items);

public sealed class AccountChanges(MongoDbContext db, IAccountLedger ledger, ICacheManager cache,
    ISystemRoleCacheService roles, ILogger<AccountChanges> logger)
{
    public const string Remove = "account.remove";
    public const string Restore = "account.restore";
    public const string Switch = "account.switch";
    public static string PlanKey(string id) => DeploymentScope.ScopeDurableIdempotencyKey("account:plan:" + id);
    private static readonly Regex Identifier = new(@"\A[a-zA-Z0-9_-]{1,96}\z", RegexOptions.CultureInvariant);
    public static bool ValidId(string? id) => id != null && Identifier.IsMatch(id);
    public static string State(User user) => user.Removal == null ? $"{user.Status}.{user.Role}" : "removed";
    public static string? Required(string action) => action switch
    {
        Remove => AdminPermissionCatalog.AccountRemove,
        Restore => AdminPermissionCatalog.AccountRestore,
        Switch => AdminPermissionCatalog.AccountSwitch,
        _ => null
    };

    public static bool Allowed(HttpContext http, string action)
    {
        var permission = Required(action);
        return permission != null && (http.User.HasClaim("permissions", AdminPermissionCatalog.Super)
            || (http.User.HasClaim("permissions", permission)
                && http.User.HasClaim("permissions", AdminPermissionCatalog.UsersWrite)
                && (action != Switch || http.User.HasClaim("permissions", AdminPermissionCatalog.LabWrite))));
    }

    private static string RoleKey(User user) => string.IsNullOrWhiteSpace(user.SystemRoleKey)
        ? user.Role == UserRole.ADMIN ? "admin" : "none"
        : user.SystemRoleKey.Trim().ToLowerInvariant();

    private string Access(User user)
    {
        var key = RoleKey(user);
        var rights = roles.GetRoleByKey(key)?.Permissions;
        return AuditSessions.Ref(JsonSerializer.Serialize(new { user.Role, key, user.PermAllow, user.PermDeny, rights }));
    }

    private string Snapshot(User? user) => user == null ? "missing" : AuditSessions.Ref(JsonSerializer.Serialize(
        new { user.UserId, user.Username, user.DisplayName, user.CreatedAt, user.Status, user.UserType, user.Removal,
            user.AccountRevision, user.MiduoSsoSubjectHash, user.MiduoSsoUserIdHash, Access = Access(user) }));

    private string? Blocked(User? user, string actor, string action)
    {
        if (user == null) return "missing";
        if (user.UserId == actor) return "self";
        if (user.PendingAccountAudit != null) return "pending";
        if (user.UserType != UserType.Human || user.UserId == AdminPermissionCatalog.RootUserId ||
            user.Role == UserRole.ADMIN || RoleKey(user) == "admin" ||
            (user.PermAllow ?? []).Concat(roles.GetRoleByKey(RoleKey(user))?.Permissions ?? [])
                .Any(p => p?.Trim() is AdminPermissionCatalog.Super or AdminPermissionCatalog.AuthzManage
                    or AdminPermissionCatalog.AccountRemove or AdminPermissionCatalog.AccountRestore)) return "protected";
        if (action == Restore)
            return user.Removal == null ? "notRemoved" :
                user.Removal.AccessFingerprint != Access(user) ? "changed" : null;
        if (user.Removal != null) return "alreadyRemoved";
        return action == Switch && user.Status != UserStatus.Active ? "disabled" : null;
    }

    public async Task<ReviewPlan?> PrepareAsync(AccountAuditEvent request, string action, string[] ids, CancellationToken ct)
    {
        if (Required(action) == null || ids.Length is < 1 or > 200 || (action != Remove && ids.Length != 1) ||
            !ids.All(ValidId) || ids.Distinct(StringComparer.Ordinal).Count() != ids.Length) return null;
        var users = (await db.Users.Find(u => ids.Contains(u.UserId)).ToListAsync(ct)).ToDictionary(u => u.UserId);
        var items = ids.Select(id =>
        {
            var user = users.GetValueOrDefault(id);
            return new AccountTarget(id, user?.DisplayName ?? "", user == null ? "missing" : State(user),
                Blocked(user, request.Identity.ActorId, action));
        }).ToArray();
        var text = action switch
        {
            Remove => $"移除 {items.Count(i => i.Blocked == null)} 个账号",
            Restore => "恢复账号",
            _ => "切换查看"
        };
        var plan = new AccountPlan(request.OperationId, request.EventId, request.Identity, action, text,
            DateTime.UtcNow.AddMinutes(5), ids.ToDictionary(id => id, id => Snapshot(users.GetValueOrDefault(id))));
        await cache.SetAsync(PlanKey(plan.OperationId), plan, TimeSpan.FromMinutes(5));
        return new ReviewPlan(plan.OperationId, text, items);
    }

    public static bool Matches(AccountPlan? plan, AccountAuditEvent request, string? confirmation, IEnumerable<string> ids)
        => plan != null && request.Identity.Source == "map" && plan.Identity == request.Identity &&
           plan.OperationId == request.OperationId && plan.Action == request.Action &&
           plan.ExpiresAt > DateTime.UtcNow && plan.Confirmation == confirmation &&
           plan.Snapshots.Keys.Order().SequenceEqual(ids.Order());

    public bool CanSwitch(AccountPlan? plan, AccountAuditEvent request, User user, string? confirmation)
        => Matches(plan, request, confirmation, [user.UserId]) && plan!.Snapshots[user.UserId] == Snapshot(user) &&
           Blocked(user, request.Identity.ActorId, Switch) == null;

    public async Task<ChangeReceipt> ApplyAsync(AccountPlan plan, AccountAuditEvent request, CancellationToken ct)
    {
        if (request.Action is not (Remove or Restore) || !Matches(plan, request, plan.Confirmation, plan.Snapshots.Keys))
            throw new InvalidOperationException("Unverified account review");
        var scope = request.Child("scope", "confirmed") with
        {
            Targets = plan.Snapshots.Keys.ToArray(), Permission = Required(request.Action)!
        };
        await ledger.AppendAsync(scope, ct);
        var receipts = new List<ItemReceipt>();
        var stop = false;
        foreach (var (id, expected) in plan.Snapshots)
        {
            if (stop)
            {
                receipts.Add(new(id, "notAttempted"));
                continue;
            }
            try
            {
                var user = await db.Users.Find(u => u.UserId == id).FirstOrDefaultAsync(ct);
                string? reason = user?.AccountRevision == request.OperationId
                    ? user.PendingAccountAudit == null ? "replayed" : "pending"
                    : Snapshot(user) != expected ? "changed" : Blocked(user, request.Identity.ActorId, request.Action);
                var prior = user == null ? "missing" : State(user);
                var intent = scope.Child("intent", "confirmed", id, prior);
                await ledger.AppendAsync(intent, ct);
                if (reason != null || user == null)
                {
                    reason ??= "missing";
                    await ledger.AppendAsync(intent.Child("completion", reason, id, prior, prior), ct);
                    receipts.Add(new(id, reason));
                    continue;
                }
                var removing = request.Action == Remove;
                var status = removing ? UserStatus.Disabled : user.Removal!.PriorStatus;
                var removal = removing ? new AccountRemoval(user.Status, Access(user), request.OperationId) : null;
                var result = removing ? "removed" : "restored";
                // Mongo dates round to milliseconds. Use the persisted representation for
                // both immediate and delayed delivery so identical event IDs are replayable.
                var work = intent.Child("work", "persisted", id, prior, removing ? "removed" : $"{status}.{user.Role}")
                    with { At = DateTimeOffset.FromUnixTimeMilliseconds(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()).UtcDateTime };
                var committed = work.Child("completion", result, id, prior, work.After) with { At = work.At };
                var dispatch = new AccountDispatch(AccountAuditEvent.NewId(), DateTime.UtcNow.AddMinutes(1), work);
                var update = Builders<User>.Update.Set(u => u.Status, status).Set(u => u.Removal, removal)
                    .Set(u => u.AccountRevision, request.OperationId).Set(u => u.SessionValidFrom, DateTime.UtcNow)
                    .Set(u => u.PendingAuditDispatch, dispatch)
                    .Set(u => u.PendingAccountAudit, committed).Set(u => u.PendingAuditScope, DeploymentScope.CurrentDurable);
                var written = await db.Users.WithWriteConcern(WriteConcern.WMajority).UpdateOneAsync(
                    u => u.UserId == id && u.AccountRevision == user.AccountRevision &&
                         u.PendingAccountAudit == null && u.Status == user.Status && u.Role == user.Role &&
                         u.UserType == user.UserType && u.SystemRoleKey == user.SystemRoleKey &&
                         u.PermAllow == user.PermAllow && u.PermDeny == user.PermDeny &&
                         u.Username == user.Username && u.DisplayName == user.DisplayName && u.CreatedAt == user.CreatedAt &&
                         u.MiduoSsoSubjectHash == user.MiduoSsoSubjectHash && u.MiduoSsoUserIdHash == user.MiduoSsoUserIdHash,
                    update, cancellationToken: ct);
                if (written.ModifiedCount != 1)
                {
                    await ledger.AppendAsync(intent.Child("completion", "conflict", id, prior), ct);
                    receipts.Add(new(id, "conflict"));
                    continue;
                }
                try
                {
                    await DeliverAsync(committed, dispatch, CancellationToken.None);
                    receipts.Add(new(id, result));
                }
                catch (Exception ex)
                {
                    logger.LogCritical("Pending account audit {EventId} {Failure}", committed.EventId, ex.GetType().Name);
                    receipts.Add(new(id, "pending"));
                    stop = true;
                }
            }
            catch (Exception ex)
            {
                logger.LogCritical("Account change needs reconciliation {OperationId} {Failure}",
                    request.OperationId, ex.GetType().Name);
                receipts.Add(new(id, "unconfirmed"));
                stop = true;
            }
        }
        var skipped = receipts.Where(i => i.Result == "notAttempted").Select(i => i.UserId).ToArray();
        if (skipped.Length > 0)
        {
            try
            {
                await ledger.AppendAsync(scope.Child("skipped", "notAttempted") with { Targets = skipped },
                    CancellationToken.None);
            }
            catch (LedgerUnavailableException)
            {
                logger.LogCritical("Unconfirmed batch tail {OperationId} {Count}", request.OperationId, skipped.Length);
            }
        }
        return new(request.OperationId, plan.Snapshots.Count, receipts.Count(i => i.Result == "removed"), receipts.ToArray());
    }

    private Task<UpdateResult> TransitionAsync(AccountAuditEvent entry, AccountDispatch? from,
        AccountDispatch? to, CancellationToken ct)
    {
        var f = Builders<User>.Filter;
        var u = Builders<User>.Update;
        // A timed-out owner cannot acknowledge, release or clear another owner's work.
        var filter = f.Eq(x => x.UserId, entry.TargetId) & f.Eq(x => x.AccountRevision, entry.OperationId)
            & f.Eq(x => x.PendingAuditScope, DeploymentScope.CurrentDurable)
            & f.Eq(x => x.PendingAccountAudit!.EventId, entry.EventId) & f.Eq(x => x.PendingAuditDispatch, from);
        var update = to == null
            ? u.Unset(x => x.PendingAccountAudit).Unset(x => x.PendingAuditScope).Unset(x => x.PendingAuditDispatch)
            : u.Set(x => x.PendingAuditDispatch, to);
        return db.Users.WithWriteConcern(WriteConcern.WMajority).UpdateOneAsync(filter, update, cancellationToken: ct);
    }

    private static AccountAuditEvent Marker(AccountAuditEvent parent, string stage, string result) =>
        parent.Child(stage, result) with
        {
            At = DateTimeOffset.FromUnixTimeMilliseconds(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()).UtcDateTime
        };

    // A previously witnessed receipt may be legitimately replayable in the ledger but cannot
    // discharge a different pending item. Check the full server-derived context before claiming.
    private static bool Bound(AccountAuditEvent entry, AccountDispatch? state)
    {
        if (entry.Stage != "completion" || entry.Action is not (Remove or Restore) ||
            entry.Result != (entry.Action == Remove ? "removed" : "restored") ||
            entry.Identity.Source != "map" || entry.Identity.ActorId != entry.Identity.EffectiveId)
            return false;
        if (state?.Work is { } work && (work.Stage != "work" || work.Result != "persisted" ||
            entry.ParentId != work.EventId || work.Before != entry.Before || work.After != entry.After ||
            !SameContext(entry, work))) return false;
        if (state?.Retry is { } retry && (state.Work == null || state.Receipt != null ||
            retry.Stage != "retry" || retry.Result != "resuming" || retry.ParentId != state.Work.EventId ||
            !SameContext(entry, retry))) return false;
        if (state?.Receipt == null) return true;
        var receipt = state.Receipt;
        return receipt.Stage == "delivery" && (receipt.Result is "witnessed" or "redelivered") &&
            receipt.ParentId == entry.EventId && SameContext(entry, receipt);
    }

    private static bool SameContext(AccountAuditEvent entry, AccountAuditEvent linked) =>
        entry.Identity == linked.Identity && entry.OperationId == linked.OperationId &&
        entry.RequestId == linked.RequestId && entry.TargetId == linked.TargetId &&
        entry.Permission == linked.Permission && entry.Action == linked.Action;

    private async Task DeliverAsync(AccountAuditEvent entry, AccountDispatch state, CancellationToken ct, bool worker = false)
    {
        try
        {
            if (state.Receipt == null)
            {
                if (state.Work != null) await ledger.AppendAsync(state.Work, ct);
                if (state.Retry != null)
                {
                    await ledger.AppendAsync(state.Retry, ct);
                    var attempted = state with { Retry = null };
                    if ((await TransitionAsync(entry, state, attempted, ct)).MatchedCount != 1)
                        throw new LedgerUnavailableException();
                    state = attempted;
                }
                await ledger.AppendAsync(entry, ct);
                // AppendAsync accepts only the exact event ID plus a witnessed positive sequence.
                // Persist the receipt ID BEFORE sending it, including when the response itself is lost.
                var confirmed = state with { Receipt = Marker(entry, "delivery", worker ? "redelivered" : "witnessed") };
                if ((await TransitionAsync(entry, state, confirmed, ct)).MatchedCount != 1)
                    throw new LedgerUnavailableException();
                state = confirmed;
            }
            await ledger.AppendAsync(state.Receipt!, ct);
            if ((await TransitionAsync(entry, state, null, ct)).MatchedCount != 1)
                throw new LedgerUnavailableException();
        }
        catch
        {
            await TransitionAsync(entry, state, state with { LeaseUntil = DateTime.UtcNow }, CancellationToken.None);
            throw;
        }
    }

    public async Task<string?> DrainAsync(CancellationToken ct, string? afterUser = null)
    {
        const int batchSize = 50;
        var now = DateTime.UtcNow;
        var f = Builders<User>.Filter;
        var due = f.Where(u => u.PendingAccountAudit != null &&
            u.PendingAuditScope == DeploymentScope.CurrentDurable &&
            (u.PendingAuditDispatch == null || u.PendingAuditDispatch.LeaseUntil <= now));
        // Advance over rejected rows without touching untrusted work. Lease changes must not move the cursor.
        if (afterUser != null) due &= f.Gt(u => u.UserId, afterUser);
        var pending = await db.Users.Find(due).SortBy(u => u.UserId).Limit(batchSize)
            .Project(u => new { u.UserId, u.AccountRevision, u.PendingAccountAudit, u.PendingAuditDispatch }).ToListAsync(ct);
        foreach (var item in pending)
        {
            var e = item.PendingAccountAudit!;
            var old = item.PendingAuditDispatch;
            try
            {
                if (e.TargetId != item.UserId || e.OperationId != item.AccountRevision || !Bound(e, old))
                    throw new InvalidOperationException("Unbound pending delivery");
                var retry = old?.Retry;
                if (old?.Work != null && old.Receipt == null)
                    retry ??= Marker(old.Work, "retry", "resuming");
                var claimed = new AccountDispatch(AccountAuditEvent.NewId(), DateTime.UtcNow.AddMinutes(1),
                    old?.Work, retry, old?.Receipt);
                if ((await TransitionAsync(e, old, claimed, ct)).MatchedCount != 1) continue;
                logger.LogWarning("Resuming account audit {EventId}", e.EventId);
                await DeliverAsync(e, claimed, ct, worker: true);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                logger.LogCritical("Pending delivery {EventId} {Failure}", e.EventId, ex.GetType().Name);
            }
        }
        return pending.Count == batchSize ? pending[^1].UserId : null;
    }
}

public sealed class AccountAuditDelivery(IServiceScopeFactory scopes, IConfiguration configuration,
    ILogger<AccountAuditDelivery> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (string.IsNullOrWhiteSpace(configuration["AccountLedger:Endpoint"]))
        {
            logger.LogWarning("Account ledger not provisioned. Protected operations are blocked");
            return;
        }
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
        string? cursor = null;
        do
        {
            try
            {
                using var scope = scopes.CreateScope();
                cursor = await scope.ServiceProvider.GetRequiredService<AccountChanges>().DrainAsync(stoppingToken, cursor);
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogCritical("Account audit delivery interrupted {Failure}", ex.GetType().Name);
            }
            try
            {
                using var scope = scopes.CreateScope();
                await scope.ServiceProvider.GetRequiredService<LoginPolicyChanges>().DrainAsync(stoppingToken);
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogCritical("Login policy audit delivery interrupted {Failure}", ex.GetType().Name);
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }
}
