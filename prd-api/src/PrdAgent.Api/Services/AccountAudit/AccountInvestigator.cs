using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.AccountAudit;

public sealed record InvestigationFinding(string Title, string Detail, AccountAuditEvent Evidence);
public sealed record InvestigationReport(string TargetId, string Summary, string Advice, bool CanReview,
    List<InvestigationFinding> Findings, List<string> Limits);

// A bounded read plan. A removal is selected by the stored operation, not by the time
// of a nearby switch. Grant history is evidence about a separate viewing session.
public sealed class AccountInvestigator(IAccountLedger ledger)
{
    public static string? Subject(string? text)
    {
        if (string.IsNullOrWhiteSpace(text) || text.Length > 128 || text.Any(char.IsControl)) return null;
        var name = text.Trim().TrimEnd('?', '？', '。').TrimEnd();
        foreach (var ending in new[] { "怎么不见了", "为什么不见了", "怎么被删了" })
            if (name.EndsWith(ending, StringComparison.Ordinal))
            {
                name = name[..^ending.Length].TrimEnd();
                break;
            }
        return name.Length is > 0 and <= 96 ? name : null;
    }

    public async Task<InvestigationReport?> TraceAsync(string target, string? anchor, string? removal,
        string? revision, string? status, bool pending, CancellationToken ct)
    {
        List<InvestigationFinding> findings = [];
        List<string> limits = [];
        var history = await PagesAsync(new("targetId", target), 4, ct, rows =>
            rows.Any(e => e.Action == AccountChanges.Switch && e.Result == "issued") &&
            (removal != null || rows.Any(e => IsRemoval(e, target))));
        if (history.Next != null || history.Gaps.Length > 0)
            limits.Add("目标历史仅查到部分记录，早期操作须另行翻页。");
        var recent = history.Events.FirstOrDefault(e => IsRemoval(e, target));
        var operation = removal ?? recent?.OperationId;
        var page = anchor != null ? await PagesAsync(new("eventId", anchor), 32, ct,
                rows => rows.Any(e => e.EventId == anchor && !IsRemoval(e, target)))
            : operation != null ? await PagesAsync(new("operationId", operation), 32, ct) : null;
        var removed = page?.Events.FirstOrDefault(e => IsRemoval(e, target) &&
            (anchor != null ? e.EventId == anchor : e.OperationId == operation));
        // An anchor must be proven in the inspected pages. A different event type, target
        // or an exhausted scan rejects the binding. Only transport failures signal an outage.
        if (anchor != null && removed == null) return null;
        if (page?.Next != null) limits.Add("该批次超出本次核对范围，仍有更早的原始记录。");
        var current = removed != null && removal == removed.OperationId && revision == removal;
        var verified = false;
        if (removed != null && page != null)
        {
            var who = removed.Identity;
            findings.Add(new("移除结果", $"发起人 {who.ActorId}，执行身份 {who.EffectiveId}，来源 {who.Source}。目标 {target} 已移除。", removed));
            verified = InspectOperation(page, removed, findings);
            if (!verified) limits.Add("移除名单、上游事件或送达回执未全部核实，不能据此直接恢复。");
            if (removal != null && !current) limits.Add("该记录与当前移除版本不匹配，请核对最新操作。");
        }
        else if (removal != null) limits.Add("未取得当前移除操作的逐项结果，不能确认发起人。");

        var restored = false;
        if (removal == null && revision != null)
        {
            var latest = await ledger.ReadAsync(new("operationId", revision), ct);
            var back = latest.Events.FirstOrDefault(e => e.OperationId == revision && e.TargetId == target &&
                e is { Action: AccountChanges.Restore, Stage: "completion", Result: "restored" });
            if (back != null)
            {
                findings.Add(new("当前版本", $"原 ID 已恢复，执行身份 {back.Identity.EffectiveId}。", back));
                restored = true;
                if (latest.Next != null || latest.Gaps.Length > 0) limits.Add("恢复操作仍有待核实的关联记录。");
            }
        }
        await TraceViewAsync(history, target, findings, limits, ct);
        if (pending) limits.Add("仍有变更等待审计确认。");
        limits.Add("只确认服务端记录的账号身份，无法确定实际点击者。未核验外部系统、异地备份或其他下游。");
        var review = current && verified && !pending && status == nameof(UserStatus.Disabled);
        var summary = status == null ? "原账号资料缺失，无法确认当前状态。"
            : removal != null ? review ? "账号已移除，原 ID 仍保留。" : "账号有移除标记，证据仍需核对。"
            : restored ? "原账号已恢复，当前没有移除标记。"
            : status == nameof(UserStatus.Disabled) ? "账号已停用，未发现当前移除标记。"
            : "账号仍在，未发现当前移除标记。";
        var advice = review ? "核实移除原因和权限后，可单独申请按原 ID 恢复。恢复不会重新启用旧会话。"
            : status == null ? "先核验独立备份和原 ID 的关联，暂勿创建同名账号。"
            : removal != null || pending ? "请先核对未确认的记录和当前版本，暂缓恢复。"
            : "无需执行账号恢复。若仍无法登录，请另查停用状态和登录绑定。";
        return new(target, summary, advice, review, findings, limits);
    }

    // A batch may span 200 accounts. Follow the receiver's descending sequence cursor.
    // It marks multi-page operations partial: gathering the rows cannot certify them.
    private async Task<AuditPage> PagesAsync(AuditQuery query, int budget, CancellationToken ct,
        Func<List<AccountAuditEvent>, bool>? enough = null)
    {
        var first = await ledger.ReadAsync(query, ct);
        if (first.Next == null) return first;
        var rows = first.Events.ToList();
        var gaps = first.Gaps.ToHashSet();
        if (query.Field != "targetId") gaps.Add("partial");
        var next = first.Next;
        while (next is int cursor && --budget > 0 && enough?.Invoke(rows) != true)
        {
            var older = await ledger.ReadAsync(query with { Cursor = cursor }, ct);
            if (older.Head < first.Head || older.Next >= cursor || older.Events.Length == 0)
            {
                gaps.Add("partial");
                break;
            }
            rows.AddRange(older.Events);
            gaps.UnionWith(older.Gaps);
            next = older.Next;
        }
        return new(rows.ToArray(), first.Head, next, gaps.ToArray());
    }

    private static bool IsRemoval(AccountAuditEvent e, string target) =>
        e.TargetId == target && e is { Action: AccountChanges.Remove, Stage: "completion", Result: "removed" };

    internal static bool InspectOperation(AuditPage page, AccountAuditEvent result, List<InvestigationFinding> findings)
    {
        var events = page.Events;
        bool Same(AccountAuditEvent e) => e.OperationId == result.OperationId && e.RequestId == result.RequestId &&
            e.Action == result.Action && e.Identity == result.Identity && e.Permission == result.Permission;
        AccountAuditEvent? Parent(AccountAuditEvent? child, string stage) =>
            child == null ? null : events.FirstOrDefault(e => Same(e) && e.EventId == child.ParentId && e.Stage == stage);
        var work = Parent(result, "work");
        var intent = Parent(work, "intent");
        var scope = Parent(intent, "scope");
        var request = Parent(scope, "request");
        if (work?.Result != "persisted" || work.TargetId != result.TargetId ||
            intent?.Result != "confirmed" || intent.TargetId != result.TargetId ||
            scope?.Result != "confirmed" || scope.Targets == null || result.TargetId == null ||
            !scope.Targets.Contains(result.TargetId) || request == null ||
            result.Identity.Source != "map" || result.Identity.ActorId != result.Identity.EffectiveId) return false;
        var completed = events.Where(e => Same(e) && e.Stage == "completion" && e.Result == "removed")
            .Select(e => e.TargetId).Distinct().Count();
        findings.Add(new("确认范围", $"名单共 {scope.Targets.Length} 个账号，本页查到 {completed} 个已移除。", scope));
        var retries = events.Count(e => Same(e) && e.ParentId == work.EventId && e.Stage == "retry");
        findings.Add(new("后台工作", $"账号变更与待送事件一同保存，查到后台接手 {retries} 次。", work));
        var delivery = events.FirstOrDefault(e => Same(e) && e.TargetId == result.TargetId && e.ParentId == result.EventId &&
            e.Stage == "delivery" && e.Result is "witnessed" or "redelivered");
        if (delivery == null) return false;
        findings.Add(new("送达结果", "账本与见证均已确认该条移除结果。", delivery));
        return page.Next == null && page.Gaps.Length == 0 &&
            events.Any(e => Same(e) && e.Stage == "response" && e.ParentId == request.EventId && e.Result == "accepted");
    }

    private async Task TraceViewAsync(AuditPage history, string target, List<InvestigationFinding> findings,
        List<string> limits, CancellationToken ct)
    {
        var issued = history.Events.FirstOrDefault(e => e.TargetId == target &&
            e is { Action: AccountChanges.Switch, Stage: "completion", Result: "issued" });
        if (issued == null) return;
        var who = issued.Identity;
        if (who.GrantId == null || who.Source != AuditSessions.View || who.EffectiveId != target ||
            who.GrantOperationId != issued.OperationId || who.GrantId != issued.ParentId)
        {
            limits.Add("查看授权缺少有效关联，未推定操作者。");
            return;
        }
        var grant = await ledger.ReadAsync(new("operationId", issued.OperationId), ct);
        if (grant.Next != null || grant.Gaps.Length > 0 || !grant.Events.Any(e =>
            e.EventId == who.GrantId && e.OperationId == issued.OperationId && e.Action == AccountChanges.Switch &&
            e.Stage == "intent" && e.TargetId == target && e.Identity.Source == "map" &&
            e.Identity.ActorId == who.ActorId && e.Identity.SessionRef == who.ParentSessionRef))
        {
            limits.Add("查看来源尚未核实，未归因。");
            return;
        }
        var view = await ledger.ReadAsync(new("grantId", who.GrantId), ct);
        if (view.Next != null || view.Gaps.Length > 0) limits.Add("该次查看会话只核对了部分事件。");
        findings.Add(new("另一次身份切换", $"{who.ActorId} 切换查看 {target}。只列最近一次可见授权，不推断它导致了移除。", issued));
        foreach (var e in view.Events.Reverse().Where(e => e.Identity == who && e.Stage == "response"))
        {
            if (!view.Events.Any(r => r.EventId == e.ParentId && r.Stage == "request" && r.Action == e.Action &&
                r.Identity == who && r.OperationId == e.OperationId && r.RequestId == e.RequestId)) continue;
            if (e is { Action: AccountChanges.Remove, Result: "denied" })
                findings.Add(new("查看期间拒绝移除", "该身份的移除请求被拒绝。未记录请求名单，不能推断拟移除对象。", e));
            if (e is { Action: "account.exit", Result: "accepted" })
                findings.Add(new("退出查看", "已确认该查看会话的退出请求被受理。", e));
        }
    }
}
