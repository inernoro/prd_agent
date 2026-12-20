namespace PrdAgent.Core.Models;

/// <summary>现场只分享开场时确认的两句文字。源树、个人想法和接手人的新树均保持原有权限。</summary>
public sealed class EmergenceLiveRoom
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string TreeId { get; set; } = "";
    public string NodeId { get; set; } = "";
    public string OwnerId { get; set; } = "";
    public string BuildId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string CdsUrl { get; set; } = "";
    public string Seed { get; set; } = "";
    public string SourceTitle { get; set; } = "";
    public bool HasTeaching { get; set; }
    public bool Closed { get; set; }
    public DateTime? ExpiresAt { get; set; }
    public string? PreviewSlot { get; set; }
    public bool Audience { get; set; }
    public int Arrivals { get; set; }
    public int Dictations { get; set; }
    public long FlightAt { get; set; }
    public long Version { get; set; }
    public long Revision { get; set; }
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
    public List<LiveIdea> Ideas { get; set; } = [];
    public List<LiveGroup> Groups { get; set; } = [];
    public int PublicCount { get; set; }
    public int ClassifiedCount { get; set; }
    public int FailedAttempts { get; set; }
    public string Error { get; set; } = "";
    // 全员场的各批独立领取和续租，Execution 仍用于接手和旧会场。
    public List<LiveExecution> GroupRuns { get; set; } = [];
    public List<List<string>> GroupRetries { get; set; } = [];
    public List<string> DeferredIds { get; set; } = [];
    public DateTime? GroupReadyAt { get; set; }
    // 供应端拒绝并发后，本场保留原批次和许可，等已领取的批次退出，再逐批恢复。
    public DateTime? GroupRetryAfter { get; set; }
    public bool UseShortGroups { get; set; }
    public LiveExecution? Execution { get; set; }
    public bool HasWork { get; set; }
    public bool TakeFirst { get; set; }
    public List<LiveSubmission> Submissions { get; set; } = [];
    public static readonly TimeSpan Lease = TimeSpan.FromMinutes(4);
    public const int BatchSize = 25;
    public const int GroupSlots = 5;
    public const string OtherTopic = "更多灵感";

    private int WaitingCount() => PublicCount - ClassifiedCount - DeferredIds.Count - GroupRuns.Sum(run => run.Inputs.Count);
    private bool NeedsGroups() => Audience ? WaitingCount() > 0 : PublicCount > ClassifiedCount && FailedAttempts < 2;
    // 首批由智能体提炼主题。后续批次携带已锁定的题名并行处理。
    private bool GroupSlotAvailable() => GroupRuns.Count < (Groups.Count == 0 || GroupRetryAfter.HasValue ? 1 : GroupSlots);
    private IEnumerable<LiveTake> Takes() => Ideas.Where(i => i.IsPublic).SelectMany(i => i.Takes);

    public void Changed(bool visible = true)
    {
        Version++;
        if (visible) Revision++;
        UpdatedAt = DateTime.UtcNow;
        TakeFirst = Execution == null && Takes().Any(t => t.State == "queued");
        HasWork = TakeFirst || Execution != null || GroupRuns.Count > 0 || NeedsGroups();
        if (Audience)
        {
            var count = WaitingCount();
            if (count <= 0 || !GroupSlotAvailable()) GroupReadyAt = null;
            else if (GroupRetries.Count > 0 || count >= (UseShortGroups ? 10 : BatchSize)) GroupReadyAt = DateTime.UnixEpoch;
            else GroupReadyAt ??= UpdatedAt.AddSeconds(2);
            if (GroupReadyAt < GroupRetryAfter) GroupReadyAt = GroupRetryAfter;
        }
    }

    public bool Seen(string actor, string key) => Submissions.Any(s => s.Actor == actor && s.Key == key);

    // 一批同时扫码的人共享一次起跳。起跳前给投影端留一个完整轮询周期，之后再来的人单独落地。
    public long Arrive(long now)
    {
        if (Closed) return 0;
        if (FlightAt == 0 || (!Audience && now >= FlightAt + 3300))
        {
            FlightAt = now + 1450;
            Changed();
        }
        return FlightAt;
    }

    public string? Post(string actor, string key, string text, string role, bool isPublic)
    {
        if (Seen(actor, key)) return null;
        if (Closed) return "本场已结束，可以回看已经展示的想法。";
        if (role is not ("build" or "teach") || text.Length is 0 or > 500)
            return "请选择角色，写下 1 到 500 个字的想法。";
        Ideas.Add(new LiveIdea { Actor = actor, Role = role, Text = text, IsPublic = isPublic });
        Submissions.Add(new(actor, key));
        if (isPublic)
        {
            PublicCount++;
            if (!Audience) { FailedAttempts = 0; Error = ""; }
        }
        Changed(isPublic);
        return null;
    }

    public string? React(string actor, string key, string ideaId, string action, string words)
    {
        if (Seen(actor, key)) return null;
        if (Closed) return "本场已结束，可以回看已生成的方向。";
        var idea = Ideas.Find(i => i.Id == ideaId && i.IsPublic);
        if (idea == null) return "当前想法没有展示，请刷新后选择公开的想法。";
        if (actor == idea.Actor && action is "echo" or "take") return "请从其他人公开的想法里选择一条。";
        switch (action)
        {
            case "echo":
                if (idea.Echoes.Contains(actor)) return null;
                idea.Echoes.Add(actor);
                break;
            case "note":
                if (words.Length is 0 or > 500) return "请填写 1 到 500 个字的公开补充。";
                idea.Notes.Add(new(actor, words));
                break;
            case "take":
                if (words.Length > 1000) return "接手要求最多 1000 字，请精简后再试。";
                var earlier = idea.Takes.Find(t => t.Actor == actor);
                if (earlier != null)
                {
                    if (earlier.State != "failed") return null;
                    idea.Takes.Remove(earlier);
                }
                var notes = Audience ? idea.Notes.TakeLast(2) : idea.Notes;
                idea.Takes.Add(new LiveTake { Actor = actor, Words = words, Notes = notes.Select(n => n.Text).ToList() });
                break;
            default: return "无法执行这项操作，请刷新后重试。";
        }
        Submissions.Add(new(actor, key));
        Changed();
        return null;
    }

    /// <summary>每份任务冻结一个公开输入批次。归类期间的新投稿保留到下一轮，私有想法不进模型。</summary>
    public LiveWork? Claim(DateTime now)
    {
        if (!Audience && Execution != null) return null;
        var idea = Execution == null ? Ideas.Find(i => i.IsPublic && i.Takes.Any(t => t.State == "queued")) : null;
        if (idea == null && !NeedsGroups()) return null;
        var take = idea?.Takes.Find(t => t.State == "queued");
        if (take != null) take.State = "running";
        var batch = Audience && idea == null;
        if (batch && (!GroupSlotAvailable() || now < GroupRetryAfter)) return null;
        var retry = batch && GroupRetries.Count > 0;
        var selected = idea != null ? [idea] : batch ? ClaimBatch(retry) : Ideas.Where(i => i.IsPublic).ToList();
        if (selected.Count == 0) return null;
        var run = new LiveExecution
        {
            Step = take == null ? "classify" : "take", TakeId = take?.Id, IsRetry = retry,
            Inputs = selected.Select(i => i.Id).ToList(), Heartbeat = now,
            Phase = take == null ? "正在整理公开想法" : "正在从这条想法继续涌现"
        };
        if (batch) GroupRuns.Add(run);
        else Execution = run;
        Changed();
        return new LiveWork(Id, run.RequestId, run.Step, selected.Select(i => new LiveInput(i.Id, i.Text, i.Role)).ToList(),
            take?.Notes ?? [], take?.Words ?? "");
    }

    private List<LiveIdea> ClaimBatch(bool retry)
    {
        if (retry)
        {
            // 重试保持原批次及其最后一位发言人的许可，不能借用新投稿的次数。
            var ids = GroupRetries[0];
            var byId = Ideas.Where(i => i.IsPublic).ToDictionary(i => i.Id);
            var selected = ids.Select(id => byId[id]).ToList();
            GroupRetries.RemoveAt(0);
            return selected;
        }
        var reserved = Groups.SelectMany(g => g.IdeaIds).ToHashSet();
        reserved.UnionWith(DeferredIds);
        reserved.UnionWith(GroupRuns.SelectMany(r => r.Inputs));
        return Ideas.Where(i => i.IsPublic && !reserved.Contains(i.Id)).Take(UseShortGroups ? 10 : BatchSize).ToList();
    }

    public LiveExecution? Run(string requestId) => Execution?.RequestId == requestId
        ? Execution : GroupRuns.Find(run => run.RequestId == requestId);

    public LiveTake? CurrentTake() => Execution?.TakeId is { } id ? Takes().FirstOrDefault(t => t.Id == id) : null;

    public void Interrupt(string? requestId = null, bool gatewayBusy = false, bool incomplete = false,
        int? retryAfterSeconds = null)
    {
        if (Audience && requestId != null && GroupRuns.Find(r => r.RequestId == requestId) is { } batch)
        {
            GroupRuns.Remove(batch);
            if (gatewayBusy || retryAfterSeconds is > 0)
            {
                // 同一时刻可能有几批被退回，后到的短等待不能覆盖已有的长等待。
                var resume = DateTime.UtcNow.AddSeconds(Math.Max(5, retryAfterSeconds ?? 0));
                // MongoDB 只保存毫秒，向上取整避免重启后提前于窗口边界出队。
                var remainder = resume.Ticks % TimeSpan.TicksPerMillisecond;
                if (remainder != 0) resume = resume.AddTicks(TimeSpan.TicksPerMillisecond - remainder);
                if (GroupRetryAfter == null || GroupRetryAfter < resume) GroupRetryAfter = resume;
            }
            if (gatewayBusy || incomplete) UseShortGroups = true;
            if (batch.IsRetry)
            {
                DeferredIds.AddRange(batch.Inputs);
                Error = $"有 {DeferredIds.Count} 条想法暂未归类，原话已保留，可以继续查看或接手。";
            }
            // 只拆本批原始序号。每条发言仍然最多重试一次，各子批只用本批末位发言人的许可。
            else if (gatewayBusy || incomplete)
            {
                foreach (var ids in batch.Inputs.Chunk(batch.Inputs.Count > 10 ? 9 : 5))
                    GroupRetries.Add(ids.ToList());
            }
            else GroupRetries.Add(batch.Inputs);
            Changed();
            return;
        }
        if (requestId != null && requestId != Execution?.RequestId) return;
        if (Execution == null || Execution.Saving) return;
        if (CurrentTake() is { } take) take.State = "failed";
        else if (Execution.Step == "classify" && Execution.Inputs.Count == PublicCount)
        {
            FailedAttempts++;
            Error = FailedAttempts < 2 ? "整理中断，正在重试。" : "暂时未能整理，已保留原话。下一次公开投稿时重新整理。";
        }
        Execution = null;
        Changed();
    }

    public bool FinishGroups(List<LiveGroup> groups, string? requestId = null)
    {
        var run = requestId == null ? Execution : Run(requestId);
        if (run is not { Step: "classify" } || groups.Count is 0 or > 50 ||
            groups.Any(g => g == null || string.IsNullOrWhiteSpace(g.Title) || g.Title.Length > 80 ||
                g.IdeaIds == null || g.IdeaIds.Count == 0)) return false;
        var ids = groups.SelectMany(g => g.IdeaIds).ToList();
        if (ids.Count != run.Inputs.Count || !run.Inputs.ToHashSet().SetEquals(ids)) return false;
        if (Audience)
        {
            if (!GroupRuns.Contains(run) || Groups.Any(g => g.IdeaIds.Intersect(ids).Any())) return false;
            foreach (var group in groups)
            {
                var topic = Groups.Find(g => g.Title.Equals(group.Title, StringComparison.OrdinalIgnoreCase));
                if (topic == null)
                {
                    var other = Groups.Find(g => g.Title == OtherTopic);
                    // 已显示的主题只追加，不重排。并发返回的新主题超出五个位置时汇到第六枝。
                    if (group.Title == OtherTopic || Groups.Count(g => g.Title != OtherTopic) >= 5)
                    {
                        topic = other ?? new LiveGroup(OtherTopic, []);
                        if (other == null) Groups.Add(topic);
                    }
                    else
                    {
                        topic = new LiveGroup(group.Title, []);
                        Groups.Insert(other == null ? Groups.Count : Groups.Count - 1, topic);
                    }
                }
                topic.IdeaIds.AddRange(group.IdeaIds);
            }
            ClassifiedCount += run.Inputs.Count;
            GroupRuns.Remove(run);
            Changed();
            return true;
        }
        // 旧批确认收到，但不把过时分组写成当前版本。
        if (run.Inputs.Count == PublicCount)
        {
            Groups = groups;
            ClassifiedCount = PublicCount;
            FailedAttempts = 0;
            Error = "";
        }
        Execution = null;
        Changed();
        return true;
    }

    public bool PrepareTree(List<TeachingDirection> directions)
    {
        if (Execution is not { Step: "take", Saving: false } run || CurrentTake() is not { } take ||
            directions.Count != 3 || !EmergenceTeaching.IsPlan(directions)) return false;
        take.Directions = directions;
        take.TreeId = Guid.NewGuid().ToString("N");
        take.NodeIds = Enumerable.Range(0, 4).Select(_ => Guid.NewGuid().ToString("N")).ToList();
        run.Saving = true;
        run.Phase = "正在保存到接手人的涌现";
        run.Heartbeat = DateTime.UtcNow;
        Changed();
        return true;
    }

    public void TreeSaved()
    {
        if (Execution?.Saving != true || CurrentTake() is not { } take) throw new InvalidOperationException();
        take.State = "done";
        Execution = null;
        Changed();
    }

    // 按白名单投影。投屏连房主自己的私有内容、本人标识和接手的树号也不返回。
    public LiveView View(string user, bool stage, string? visitor = null, int? page = null, string? topic = null,
        string? ideaId = null)
    {
        bool Mine(string id) => !stage && (id == user || id == visitor);
        const int pageSize = 25;
        var paged = Audience && !stage;
        HashSet<string>? filter = paged && !string.IsNullOrEmpty(topic)
            ? Groups.Find(g => g.Title == topic)?.IdeaIds.ToHashSet() ?? [] : null;
        var skip = (long)Math.Max(0, page ?? 0) * pageSize;
        var people = new HashSet<string>();
        var visible = new List<LiveIdeaView>();
        var pageNumbers = new List<int>();
        var completed = 0;
        var number = PublicCount;
        var position = 0;
        // 从新到旧计算页码，只为当前页、本人和接手目标构造详情。私有投稿不计入公开编号。
        for (var index = Ideas.Count - 1; index >= 0; index--)
        {
            var idea = Ideas[index];
            var mine = Mine(idea.Actor);
            int? receipt = null;
            if (idea.IsPublic)
            {
                if (Audience) receipt = number--;
                people.Add(idea.Actor);
                foreach (var note in idea.Notes) people.Add(note.Actor);
                var took = false;
                foreach (var take in idea.Takes)
                {
                    if (take.State == "done") completed++;
                    if (Mine(take.Actor)) took = true;
                }
                if (paged)
                {
                    var inTopic = filter == null || filter.Contains(idea.Id);
                    var onPage = inTopic && position >= skip && position < skip + pageSize;
                    if (onPage && receipt is int n) pageNumbers.Add(n);
                    if (inTopic) position++;
                    if (!onPage && !mine && !took && idea.Id != ideaId) continue;
                }
            }
            else if (!mine) continue;
            visible.Add(new LiveIdeaView(idea.Id, idea.Text, idea.Role, mine, idea.IsPublic, idea.Echoes.Count,
                !stage && (idea.Echoes.Contains(user) || (visitor != null && idea.Echoes.Contains(visitor))),
                idea.Notes.Select(n => n.Text).ToList(),
                idea.Takes.Select(t => new LiveTakeView(Mine(t.Actor), t.State,
                    t.State switch
                    {
                        "running" => Execution?.Phase ?? "正在继续涌现", "queued" => "等待智能体接手",
                        "failed" => "未能生成方向，请重新接手。", _ => ""
                    }, Mine(t.Actor) && t.State == "done" ? t.TreeId : null,
                    t.State == "done" && (!Audience || Mine(t.Actor)) ? t.Directions : [])).ToList()) { Number = receipt });
        }
        visible.Reverse();
        var phase = GroupRuns.FirstOrDefault()?.Phase ?? (Execution?.Step == "classify" ? Execution.Phase :
            NeedsGroups() && GroupRetryAfter > DateTime.UtcNow ? "归类暂缓，稍后自动继续。仍可查看原话或接手" :
            GroupRetries.Count > 0 ? "正在重试中断的归类" : NeedsGroups() ? "正在收集公开想法，等待整理" : "");
        return new LiveView(Id, OwnerId == user, stage && OwnerId == user ? TreeId : null, Closed, Seed, SourceTitle,
            HasTeaching, people.Count, Groups, visible, phase, Error, Revision)
        {
            Audience = Audience, Arrivals = Arrivals, PublicCount = PublicCount, PageNumbers = pageNumbers,
            ClassifiedCount = ClassifiedCount, CompletedTakes = completed,
            FlightAt = FlightAt, ServerTime = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            Preview = PreviewSlot != null, ExpiresAt = ExpiresAt
        };
    }
}

public sealed class LiveIdea
{
    public string? TaskPermitId { get; set; }
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string Actor { get; set; } = "";
    public string Text { get; set; } = "";
    public string Role { get; set; } = "";
    public bool IsPublic { get; set; }
    public List<string> Echoes { get; set; } = [];
    public List<LiveNote> Notes { get; set; } = [];
    public List<LiveTake> Takes { get; set; } = [];
}

public sealed class LiveTake
{
    public string? TaskPermitId { get; set; }
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string Actor { get; set; } = "";
    public string Words { get; set; } = "";
    public List<string> Notes { get; set; } = [];
    public string State { get; set; } = "queued";
    public string? TreeId { get; set; }
    public List<string> NodeIds { get; set; } = [];
    public List<TeachingDirection> Directions { get; set; } = [];
}

public sealed class LiveExecution
{
    public string RequestId { get; set; } = Guid.NewGuid().ToString("N");
    public string Step { get; set; } = "";
    public string? TakeId { get; set; }
    public List<string> Inputs { get; set; } = [];
    public string Phase { get; set; } = "";
    public DateTime Heartbeat { get; set; }
    public bool Saving { get; set; }
    public bool IsRetry { get; set; }
}

public sealed record LiveSubmission(string Actor, string Key);
public sealed record LiveNote(string Actor, string Text);
public sealed record LiveGroup(string Title, List<string> IdeaIds);
public sealed record LiveInput(string Id, string Text, string Role);
public sealed record LiveWork(string Id, string RequestId, string Step, List<LiveInput> Ideas, List<string> Notes, string Words);
public sealed record LiveTakeView(bool Mine, string State, string Phase, string? TreeId, List<TeachingDirection> Directions);
public sealed record LiveIdeaView(string Id, string Text, string Role, bool Mine, bool IsPublic, int Echoes, bool Echoed,
    List<string> Notes, List<LiveTakeView> Takes)
{
    public int? Number { get; init; }
}
public sealed record LiveView(string Id, bool Owner, string? TreeId, bool Closed, string Seed, string SourceTitle,
    bool HasTeaching, int People, List<LiveGroup> Groups, List<LiveIdeaView> Ideas, string Phase, string? Error, long Revision)
{
    public long FlightAt { get; init; }
    public bool Audience { get; init; }
    public int Arrivals { get; init; }
    public int PublicCount { get; init; }
    public int ClassifiedCount { get; init; }
    public int CompletedTakes { get; init; }
    public List<int> PageNumbers { get; init; } = [];
    public long ServerTime { get; init; }
    public bool Preview { get; init; }
    public DateTime? ExpiresAt { get; init; }
}
