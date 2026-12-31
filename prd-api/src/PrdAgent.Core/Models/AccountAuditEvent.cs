namespace PrdAgent.Core.Models;

// Only structured facts. Never serialize users, request bodies, auth headers or exceptions.
public sealed record AuditIdentity(
    string ActorId, string EffectiveId, string Source, string SessionRef,
    string? ParentSessionRef = null, string? GrantId = null, string? GrantOperationId = null);

public sealed record AccountAuditEvent(
    string EventId, string OperationId, string? ParentId, string RequestId, DateTime At,
    AuditIdentity Identity, string Action, string Stage, string Result, string Permission,
    string? TargetId = null, string? Before = null, string? After = null, string[]? Targets = null)
{
    public static string NewId() => Guid.NewGuid().ToString("N");

    public AccountAuditEvent Child(string stage, string result, string? target = null,
        string? before = null, string? after = null) => this with
    {
        EventId = NewId(), ParentId = EventId, Stage = stage, Result = result,
        TargetId = target ?? TargetId, Targets = null, Before = before, After = after, At = DateTime.UtcNow
    };
}

// The pending fact and the account change are written in ONE Mongo update. The ledger
// is authoritative. Clearing an acknowledged delivery never deletes ledger entries.
public sealed record AccountRemoval(UserStatus PriorStatus, string AccessFingerprint, string OperationId);

// Only the server writes this state. The pending business result never changes on retry.
// Legacy pending results have no Work event and retain their original parent.
public sealed record AccountDispatch(string Claim, DateTime LeaseUntil, AccountAuditEvent? Work,
    AccountAuditEvent? Retry = null, AccountAuditEvent? Receipt = null);
