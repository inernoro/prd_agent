using System.Text;
using System.Text.Json.Nodes;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>跑不下去时给用户看的一句话。内部细节只进日志</summary>
public sealed class EmergenceRunException(string message) : Exception(message);

/// <summary>
/// 跑一次生成：读材料，问模型，写完一条落一条。
/// 页面开不开着都照样跑；只有用户点「停下」才停，已经落位的留着。
/// </summary>
public sealed class EmergenceRunner(
    MongoDbContext db,
    EmergenceMaterialService materials,
    EmergenceLensService lenses,
    ILlmGateway gateway,
    ILLMRequestContextAccessor llmContext,
    ILogger<EmergenceRunner> logger)
{
    private const int LiveIntervalMs = 300;

    public async Task ExecuteAsync(EmergenceRun run, CancellationToken stopping)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(stopping);
        using var watchStop = new CancellationTokenSource();
        var watch = WatchAsync();
        var status = RunStatuses.Done;
        string? notice = null;
        try
        {
            notice = await RunAsync(run, stop.Token);
        }
        catch (Exception ex)
        {
            status = RunStatuses.Error;
            notice = ex is EmergenceRunException known ? known.Message
                : stopping.IsCancellationRequested ? EmergenceRunStore.Interrupted
                : "这次没有写完，已经落位的都在。可以再点一次。";
            if (ex is not EmergenceRunException && !stop.IsCancellationRequested && await StillMineAsync())
                logger.LogError(ex, "[emergence] run failed run={RunId} kind={Kind}", run.Id, run.Kind);
        }
        finally
        {
            watchStop.Cancel();
            await watch;
        }
        // 用户点了「停下」，收尾已经做过，平台也不再让这里写
        if (await StillMineAsync()) await EmergenceRunStore.FinishAsync(db, run, status, notice);

        async Task<bool> StillMineAsync() =>
            await db.EmergenceRuns.Find(x => x.Id == run.Id).FirstOrDefaultAsync(CancellationToken.None) is { } current && EmergenceRunStore.IsActive(current);

        async Task WatchAsync()
        {
            try
            {
                while (true)
                {
                    await Task.Delay(800, watchStop.Token);
                    if (!await StillMineAsync()) { stop.Cancel(); return; }
                    await db.EmergenceRuns.UpdateOneAsync(x => x.Id == run.Id,
                        Builders<EmergenceRun>.Update.Set(x => x.HeartbeatAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);
                }
            }
            catch (OperationCanceledException) { }
            catch (TaskExecutionAdmissionException) { stop.Cancel(); }
            catch (Exception ex) { logger.LogWarning(ex, "[emergence] watch stopped run={RunId}", run.Id); }
        }
    }

    private async Task<string?> RunAsync(EmergenceRun run, CancellationToken ct)
    {
        var tree = await db.EmergenceTrees.Find(x => x.Id == run.TreeId).FirstOrDefaultAsync(CancellationToken.None)
            ?? throw new EmergenceRunException("这次涌现已经被删除了。");
        var loaded = await materials.LoadAsync(tree, run.OwnerId, includeRemoved: false, CancellationToken.None);
        var sources = EmergenceSources.Plan(loaded);
        if (sources.Items.Count == 0)
            throw new EmergenceRunException(loaded.Count == 0
                ? "范围里还没有材料。上传或选一份资料，或打开「本系统」再试。"
                : "圈定的材料现在都读不到。换一份材料，或者确认你还有权限查看它们。");
        await SetAsync(run, x => x.Set(r => r.Phase, EmergenceRunPhase.Think));
        return run.Kind switch
        {
            EmergenceRunKind.Discuss => await DiscussAsync(run, tree, sources, ct),
            EmergenceRunKind.Launch => await LaunchAsync(run, tree, sources, ct),
            EmergenceRunKind.Probe => await ProbeAsync(run, tree, sources, ct),
            _ => await GrowAsync(run, tree, sources, ct),
        };
    }

    // ── 讨论 ──

    internal static async Task<(List<EmergenceMessage> History, IEnumerable<string> Asked)> DiscussionHistoryAsync(
        IMongoCollection<EmergenceMessage> collection, EmergenceRun run, CancellationToken ct)
    {
        const int contextSize = 8;
        var history = await collection.Find(x => x.TreeId == run.TreeId && x.RunId != run.Id)
            .SortByDescending(x => x.CreatedAt).Limit(contextSize).ToListAsync(ct);
        history.Reverse();
        // 模型只看最近八条消息。长讨论去重时另取本次讨论的用户问题，不加载旧回答和引用。
        IEnumerable<string> asked = history.Count < contextSize
            ? history.Where(m => m.Role == EmergenceMessageRole.User).Select(m => m.Text)
            : await collection.Find(m => m.TreeId == run.TreeId && m.Role == EmergenceMessageRole.User && m.RunId != run.Id)
                .Project(m => m.Text).ToListAsync(ct);
        return (history, asked.Append(run.Prompt!));
    }

    private async Task<string?> DiscussAsync(EmergenceRun run, EmergenceTree tree, EmergenceSources sources, CancellationToken ct)
    {
        var (history, asked) = await DiscussionHistoryAsync(db.EmergenceMessages, run, ct);
        var messages = new JsonArray { Message("system", EmergencePrompts.Discuss(sources.ToPrompt())) };
        foreach (var item in history)
            messages.Add(Message(item.Role, item.Role == EmergenceMessageRole.Assistant ? RestoreCodes(item, sources) : item.Text));
        messages.Add(Message("user", run.Prompt!));

        var raw = new StringBuilder();
        await StreamAsync(run, tree, messages, AppCallerRegistry.EmergenceExplorer.Explore.Chat,
            chunk => { raw.Append(chunk); return Task.CompletedTask; }, () => new Live(Text: sources.Discussion(raw.ToString()).Text), ct);
        var (text, refs, followUps) = sources.Discussion(raw.ToString(), asked);
        if (text.Length == 0) throw new EmergenceRunException("模型没有给出回答，问题还在，可以再问一次。");
        await db.EmergenceMessages.InsertOneAsync(new EmergenceMessage
        {
            TreeId = tree.Id, OwnerId = run.OwnerId, Role = EmergenceMessageRole.Assistant, Text = text, Refs = refs, FollowUps = followUps, RunId = run.Id,
        }, cancellationToken: CancellationToken.None);
        return null;
    }

    /// <summary>上一轮的角标换回编号，模型接着引用时不会和这一轮的编号混</summary>
    private static string RestoreCodes(EmergenceMessage message, EmergenceSources sources)
    {
        var text = message.Text;
        for (var i = 0; i < message.Refs.Count; i++)
            text = text.Replace($"[{i + 1}]", sources.CodeOf(message.Refs[i]) is { } code ? $"[{code}]" : string.Empty, StringComparison.Ordinal);
        return text;
    }

    // ── 涌现出原点和方向 ──

    private async Task<string?> LaunchAsync(EmergenceRun run, EmergenceTree tree, EmergenceSources sources, CancellationToken ct)
    {
        var nodes = await NodesAsync(tree.Id);
        var origin = EmergenceTreeRules.Origin(nodes);
        var placed = false;
        var questions = (await db.EmergenceMessages.Find(x => x.TreeId == tree.Id && x.Role == EmergenceMessageRole.User)
            .SortBy(x => x.CreatedAt).ToListAsync(CancellationToken.None)).TakeLast(6).Select(x => x.Text).ToList();
        var picked = run.Picked.Select(sources.CodeOf).OfType<string>().ToList();
        var pickedRefs = sources.ResolveAll(picked);

        await WriteObjectsAsync(run, tree,
            count => EmergencePrompts.Launch(sources.ToPrompt(), count),
            count => EmergencePrompts.LaunchRequest(tree, picked, questions, count),
            AppCallerRegistry.EmergenceExplorer.Explore.Chat, TakeAsync, Landed, ct);

        var landed = Landed().Count;
        if (landed == 0)
        {
            // 只落了一个原点不算涌现成功，收走，别留一棵空树
            if (origin?.RunId == run.Id)
            {
                await db.EmergenceNodes.DeleteOneAsync(x => x.Id == origin.Id, CancellationToken.None);
                await db.EmergenceTrees.UpdateOneAsync(x => x.Id == tree.Id, Builders<EmergenceTree>.Update.Inc(x => x.NodeCount, -1), cancellationToken: CancellationToken.None);
            }
            throw new EmergenceRunException("这次没有长出有依据的方向。材料和讨论都在，可以再涌现一次，或者先多问几句。");
        }
        return landed < EmergenceTreeRules.LaunchDirections
            ? $"材料里只撑得起 {landed} 个有依据的方向。想要更多，可以再放进几份材料。" : null;

        List<EmergenceNode> Landed() => nodes.Where(x => x.RunId == run.Id && x.NodeType != EmergenceNodeType.Seed).ToList();

        async Task TakeAsync(JsonObject item)
        {
            if (EmergenceTreeRules.IsOrigin(item))
            {
                if (!placed) await PutOriginAsync(EmergenceTreeRules.Text(item, "title", 60)!, sources.ResolveAll(EmergenceTreeRules.Strings(item, "refs")), EmergenceDrive.Parse(EmergenceTreeRules.Text(item, "drive", 10)), OriginGoals.Read(item));
                return;
            }
            if (Landed().Count >= run.Expected || EmergenceTreeRules.ReadDirection(item, sources) is not { } direction) return;
            // 模型漏写原点时，用目标或最后问的那句顶上，不让方向没有来处
            if (!placed) await PutOriginAsync(questions.LastOrDefault() ?? direction.Title, direction.Refs, null, OriginGoals.None);
            direction.Stance = EmergenceStance.Parse(EmergenceTreeRules.Text(item, "stance", 10));
            direction.ParentId = origin!.Id;
            direction.ParentIds = new List<string> { origin.Id };
            direction.Face = Landed().Count;
            await LandAsync(run, tree, direction, nodes);
        }

        async Task PutOriginAsync(string title, List<EmergenceRef> refs, string? drive, OriginGoals goals)
        {
            placed = true;
            // 用户说了要做什么，太阳就是它；没说，就是从材料里看出来的那句话
            title = string.IsNullOrWhiteSpace(tree.GenerationFocus) ? EmergencePrompts.Clip(title, 60) : EmergenceTreeRules.OriginTitle(tree.GenerationFocus);
            if (refs.Count == 0) refs = pickedRefs.Take(3).ToList();
            if (origin == null)
            {
                origin = new EmergenceNode
                {
                    TreeId = tree.Id, Title = title, Drive = drive, NodeType = EmergenceNodeType.Seed, Refs = refs, RunId = run.Id, Asked = goals.Asked, Stated = goals.Stated, Gap = goals.Gap,
                    GroundingType = EmergenceGroundingType.Document, GroundingContent = string.Join("\n", refs.Select(x => x.Quote)),
                    ValueScore = 5, DifficultyScore = 1, Status = EmergenceNodeStatus.Done,
                };
                await db.EmergenceNodes.InsertOneAsync(origin, cancellationToken: CancellationToken.None);
                nodes.Add(origin);
                await db.EmergenceTrees.UpdateOneAsync(x => x.Id == tree.Id, Builders<EmergenceTree>.Update.Inc(x => x.NodeCount, 1), cancellationToken: CancellationToken.None);
            }
            else
            {
                // 旧入口先建好种子、还没长出方向的树，接着用那个种子
                EmergenceTreeRules.Retarget(origin, title, null); origin.Refs = refs;
                // 用户自己定过分类的不覆盖
                origin.Drive ??= drive;
                await db.EmergenceNodes.UpdateOneAsync(x => x.Id == origin.Id,
                    Builders<EmergenceNode>.Update.Set(x => x.Title, title).Set(x => x.Refs, refs).Set(x => x.GoalRef, null).Set(x => x.Drive, origin.Drive)
                        .Set(x => x.Asked, goals.Asked).Set(x => x.Stated, goals.Stated).Set(x => x.Gap, goals.Gap), cancellationToken: CancellationToken.None);
                origin.Asked = goals.Asked; origin.Stated = goals.Stated; origin.Gap = goals.Gap;
            }
            await db.EmergenceTrees.UpdateOneAsync(x => x.Id == tree.Id,
                Builders<EmergenceTree>.Update.Set(x => x.Title, title).Set(x => x.FedCount, pickedRefs.Count), cancellationToken: CancellationToken.None);
            await SetAsync(run, x => x.Set(r => r.Phase, EmergenceRunPhase.Origin));
        }
    }

    // ── 往下想、再长一个、接起来、放开了想 ──

    private sealed record GrowPlan(string Job, string Ask, string Caller, Action<JsonObject, EmergenceNode> Place, IReadOnlySet<string>? Only = null, Func<EmergenceNode, string?>? Repeats = null,
        IReadOnlyList<(string Role, string Content)>? History = null);

    private async Task<string?> GrowAsync(EmergenceRun run, EmergenceTree tree, EmergenceSources sources, CancellationToken ct)
    {
        var nodes = await NodesAsync(tree.Id);
        var plan = run.Kind switch
        {
            EmergenceRunKind.Explore => await ExploreAsync(run, tree, nodes, sources),
            EmergenceRunKind.Root => Root(run, nodes, sources),
            EmergenceRunKind.Combine => Combine(run, nodes),
            _ => Dream(run, nodes),
        };
        // 继续探索和手动追问共用分支历史。只有整棵树上的操作才需要其他方向的标题。
        var inBranch = plan.History != null;
        var exists = inBranch ? string.Empty
            : $"已经有的，不要重复：{string.Join("、", nodes.Where(x => x.NodeType != EmergenceNodeType.Seed).TakeLast(40).Select(x => x.Title))}\n";
        var goal = !inBranch && EmergenceTreeRules.Origin(nodes) is { } origin
            ? $"{EmergenceDrive.Label(origin.Drive)}：{EmergenceTreeRules.CurrentGoal(origin, tree.GenerationFocus)}\n" : string.Empty;
        var repeated = new List<(string Title, string Match)>();
        await WriteObjectsAsync(run, tree, _ => EmergencePrompts.Grow(sources.ToPrompt(), plan.Job, inBranch),
            count => inBranch ? $"卡片数：{count}\n{plan.Ask}" : $"{goal}{plan.Ask}\n{exists}{RetryNote()}写出 {count} 条。", plan.Caller,
            async item =>
            {
                if (Landed().Count >= run.Expected || EmergenceTreeRules.ReadDirection(item, sources, plan.Only, inBranch) is not { } node) return;
                if (plan.Repeats?.Invoke(node) is { } same) { repeated.Add((node.Title, same)); return; }
                plan.Place(item, node);
                await LandAsync(run, tree, node, nodes);
            }, Landed, ct, plan.History);
        if (Landed().Count == 0 && repeated.Count > 0) throw new EmergenceRunException("这次想出来的和已经有的是一回事，没有留下。再点一次，或者先多接几个方向。");
        if (Landed().Count == 0) throw new EmergenceRunException("这次没有写出有依据的内容，原来的都在，可以再点一次。");
        return null;

        List<EmergenceNode> Landed() => nodes.Where(x => x.RunId == run.Id).ToList();

        string RetryNote() => string.Concat(repeated.Select(x => $"刚才写的不能用：「{x.Title}」说的还是{x.Match}。换一件完全不同的。\n"));
    }

    private async Task<GrowPlan> ExploreAsync(EmergenceRun run, EmergenceTree tree, List<EmergenceNode> nodes, EmergenceSources sources)
    {
        var parent = nodes.FirstOrDefault(x => x.Id == run.NodeId) ?? throw new EmergenceRunException("要往下想的那一条已经不在了。");
        // 被继续往下想的，就是主方向
        if (parent.NodeType == EmergenceNodeType.Capability && !parent.Main && EmergenceTreeRules.Roots(nodes).All(x => x.Id != parent.Id))
        {
            var face = parent.Face ?? EmergenceTreeRules.NextFace(nodes);
            parent.Main = true; parent.Face = face;
            await db.EmergenceNodes.UpdateOneAsync(x => x.Id == parent.Id,
                Builders<EmergenceNode>.Update.Set(x => x.Main, true).Set(x => x.Face, face), cancellationToken: CancellationToken.None);
        }
        var wish = Wish(run);
        var ask = EmergencePrompts.BranchQuestion(parent, wish, run.PromptKind, NotesOf(nodes, parent));
        return new(EmergencePrompts.AnswerInBranch, ask,
            AppCallerRegistry.EmergenceExplorer.Explore.Chat,
            (item, node) => { node.ParentId = parent.Id; node.ParentIds = new List<string> { parent.Id }; node.Wish = wish; node.WishKind = wish == null ? null : run.PromptKind; node.Role = EmergenceRole.Parse(EmergenceTreeRules.Text(item, "role", 10)); },
            History: EmergencePrompts.BranchHistory(nodes, parent, tree, sources));
    }

    private static GrowPlan Root(EmergenceRun run, List<EmergenceNode> nodes, EmergenceSources sources)
    {
        var origin = EmergenceTreeRules.Origin(nodes) ?? throw new EmergenceRunException("这棵树还没有原点，先涌现一次。");
        var wish = Wish(run);
        // 没说想要什么，就是「用没人用的段落」：新方向的依据只能是那几段
        var left = wish == null ? sources.UnusedCodes(EmergenceTreeRules.Cited(nodes)) : new List<string>();
        if (wish == null && left.Count == 0) throw new EmergenceRunException("读到的每一段都已经有方向用了。说一句想要什么，或者放进新材料。");
        return new("你在帮用户从材料里再找一个和现有方向都不一样的入手处。",
            (wish == null ? $"只从这些还没人用过的段落出发，refs 只能写它们：{string.Join("、", left)}\n" : $"我想要的：{wish}\n") + Notes(nodes, origin),
            AppCallerRegistry.EmergenceExplorer.Explore.Chat,
            (_, node) =>
            {
                node.ParentId = origin.Id; node.ParentIds = new List<string> { origin.Id }; node.Wish = wish;
                node.Face = EmergenceTreeRules.NextFace(nodes);
            }, wish == null ? sources.ResolveAll(left).Select(x => x.Key).ToHashSet() : null);
    }

    private static GrowPlan Combine(EmergenceRun run, List<EmergenceNode> nodes)
    {
        if (run.NodeIds.Count > 0) return Bundle(run, nodes);
        var pairs = EmergenceTreeRules.OpenPairs(nodes).Take(run.Expected).ToList();
        if (pairs.Count == 0) throw new EmergenceRunException("相邻的方向都已经接起来了。");
        var taken = new HashSet<int>();
        return new("你在帮用户把两个方向接成一件新的事：一个的结果正好给另一个用，合起来能做到单独做不到的。不是把两件事并排放。"
                + "每对只写一条，对象里多写一个 \"pair\"，值是第几对。unknown 写这件事要先成立什么。",
            string.Join("\n", pairs.Select((x, i) => $"第 {i + 1} 对\n{EmergencePrompts.Describe(x.A, "甲")}{EmergencePrompts.Describe(x.B, "乙")}{Notes(nodes, x.A, x.B)}")),
            AppCallerRegistry.EmergenceExplorer.Emerge.Chat,
            (item, node) =>
            {
                var asked = int.TryParse(EmergenceTreeRules.Text(item, "pair", 8)?.Trim('第', '对', ' '), out var n) ? n - 1 : -1;
                var at = asked >= 0 && asked < pairs.Count && !taken.Contains(asked) ? asked : Enumerable.Range(0, pairs.Count).First(i => !taken.Contains(i));
                taken.Add(at);
                node.ParentId = pairs[at].A.Id; node.ParentIds = new List<string> { pairs[at].A.Id, pairs[at].B.Id };
                Assume(node, EmergenceNodeType.Combination, 2);
            });
    }

    /// <summary>用户从袋子里挑的几条，接成一件</summary>
    private static GrowPlan Bundle(EmergenceRun run, List<EmergenceNode> nodes)
    {
        var chosen = run.NodeIds.Select(id => nodes.FirstOrDefault(x => x.Id == id)).OfType<EmergenceNode>().ToList();
        if (chosen.Count < 2) throw new EmergenceRunException("挑的几条有的已经不在了，回到袋子里再挑一次。");
        var names = "甲乙丙丁戊己";
        return new("你在帮用户把他挑出来的几个好想法接成一件新的事：一个的结果正好给另一个用，合起来能做到单独做不到的。不是把几件事并排放。只写一条。unknown 写这件事要先成立什么。",
            string.Concat(chosen.Select((x, i) => EmergencePrompts.Describe(x, names[i].ToString()))) + Notes(nodes, chosen.ToArray()),
            AppCallerRegistry.EmergenceExplorer.Emerge.Chat,
            (_, node) =>
            {
                node.ParentId = chosen[0].Id; node.ParentIds = chosen.Select(x => x.Id).ToList();
                Assume(node, EmergenceNodeType.Combination, 2);
            });
    }

    private static GrowPlan Dream(EmergenceRun run, List<EmergenceNode> nodes)
    {
        var wish = Wish(run);
        var combos = nodes.Where(x => x.NodeType == EmergenceNodeType.Combination).ToList();
        var from = combos.Count > 0 ? combos : EmergenceTreeRules.Roots(nodes);
        if (from.Count == 0) throw new EmergenceRunException("先涌现出几个方向，再放开了想。");
        var notes = NotesOf(nodes, from.ToArray());
        return new(EmergencePrompts.DreamJob, EmergencePrompts.DreamRequest(from.Take(6).ToList(), notes, wish),
            AppCallerRegistry.EmergenceExplorer.Emerge.Chat,
            (_, node) =>
            {
                node.ParentId = from[0].Id; node.ParentIds = from.Select(x => x.Id).ToList(); node.Wish = wish;
                Assume(node, EmergenceNodeType.Fantasy, 3);
            }, Repeats: node => EmergenceTreeRules.SameAs(node, nodes, notes));
    }

    private static void Assume(EmergenceNode node, string type, int dimension)
    {
        node.NodeType = type; node.Dimension = dimension;
        if (node.Unknown != null) node.BridgeAssumptions = new List<string> { node.Unknown };
    }

    private static string Notes(IReadOnlyCollection<EmergenceNode> nodes, params EmergenceNode[] from) => EmergencePrompts.Carried(NotesOf(nodes, from));

    private static List<EmergenceNote> NotesOf(IReadOnlyCollection<EmergenceNode> nodes, params EmergenceNode[] from) =>
        from.SelectMany(x => EmergenceTreeRules.Carried(nodes, x)).Select(x => x.Note).DistinctBy(x => x.Text).ToList();

    private static string? Wish(EmergenceRun run) => string.IsNullOrWhiteSpace(run.Prompt) ? null : run.Prompt.Trim();

    // ── 用论点追问 ──

    private async Task<string?> ProbeAsync(EmergenceRun run, EmergenceTree tree, EmergenceSources sources, CancellationToken ct)
    {
        var nodes = await NodesAsync(tree.Id);
        var target = nodes.FirstOrDefault(x => x.Id == run.NodeId) ?? throw new EmergenceRunException("要追问的那一条已经不在了。");
        var before = await db.EmergenceProbes.Find(x => x.NodeId == target.Id).ToListAsync(CancellationToken.None);
        var asked = before.Select(x => x.Lens.Id).ToHashSet();
        var all = await lenses.ListAsync(run.OwnerId);
        var cards = all.Where(x => !asked.Contains(x.Id) && (run.LensId != null ? x.Id == run.LensId : x.Deck == run.Deck)).ToList();
        if (cards.Count == 0) throw new EmergenceRunException("这张论点已经不在了，换一张再问。");
        var one = run.LensId != null;
        var landed = new List<EmergenceProbe>();
        var origin = EmergenceTreeRules.Origin(nodes);
        var currentGoal = EmergenceTreeRules.CurrentGoal(origin, tree.GenerationFocus);
        var goal = origin != null && origin.Id != target.Id ? $"{EmergenceDrive.Label(origin.Drive)}：{currentGoal}\n" : string.Empty;
        var targetText = target.NodeType == EmergenceNodeType.Seed
            ? EmergencePrompts.Describe(target, "要追问的目标", goal: currentGoal)
            : EmergencePrompts.Describe(target, "要追问的方向");

        // 一副里挑得出几张就是几张，不凑数；一张都没写成，再问一次
        for (var round = 0; round < 2 && landed.Count == 0; round++)
        {
            var quotes = EmergenceTreeRules.Cited(new[] { target }).Select(x => $"- {x.Quote}\n").ToList();
            var ask = goal + targetText + Notes(nodes, target)
                + (quotes.Count > 0 ? $"它依据的原文：\n{string.Concat(quotes)}" : string.Empty)
                + (before.Count > 0 ? $"已经问出来的，不要重复：{string.Join("、", before.Select(x => x.Title))}\n" : string.Empty)
                + (round > 0 ? "上一次写的不能用：要么照抄了牌上的原话，要么少写了几栏。重新写，说这个方向自己的事。" : "开始追问。");
            var reader = new EmergenceObjectStream();
            await StreamAsync(run, tree, new JsonArray { Message("system", EmergencePrompts.Probe(sources.ToPrompt(), EmergenceProbes.Cards(cards), one)), Message("user", ask) },
                AppCallerRegistry.EmergenceExplorer.Explore.Chat,
                async chunk => { foreach (var item in reader.Append(chunk)) await TakeAsync(item); },
                () => new Live(Title: reader.Written("title"), Asking: one ? cards[0].Title
                    : EmergenceProbes.LensOf(reader.Written("lens"), cards.Count) is { } at ? cards[at].Title : null), ct);
        }
        if (landed.Count == 0)
            throw new EmergenceRunException(one ? $"「{cards[0].Title}」这次没有问出针对它的内容。过一会儿再问一次，或者换一张。"
                : $"「{run.Deck}」这副里没有挑出和它对得上的。拖其中一张单独问，或者换一副。");
        return null;

        async Task TakeAsync(JsonObject item)
        {
            if (landed.Count >= run.Expected) return;
            var at = one ? 0 : EmergenceProbes.LensOf(EmergenceTreeRules.Text(item, "lens", 12), cards.Count);
            if (at is not { } index || landed.Any(x => x.Lens.Id == cards[index].Id) || EmergenceProbes.Read(item, cards[index], sources) is not { } probe) return;
            probe.Id = EmergenceProbes.IdOf(target.Id, cards[index].Id);
            probe.TreeId = tree.Id; probe.NodeId = target.Id; probe.OwnerId = run.OwnerId;
            // 已经停下的不再落新的，和长方向时一样先核对执行权
            await SetAsync(run, x => x.Set(r => r.Asking, cards[index].Title));
            await db.EmergenceProbes.ReplaceOneAsync(x => x.Id == probe.Id, probe, new ReplaceOptions { IsUpsert = true }, CancellationToken.None);
            landed.Add(probe);
            await SetAsync(run, x => x.Inc(r => r.Landed, 1).Set(r => r.Phase, EmergenceRunPhase.Spread).Set(r => r.Asking, null).Set(r => r.DraftTitle, null));
        }
    }

    // ── 共用 ──

    /// <summary>写对象，少了就补要一次。模型一次没写够、或者写了没依据的，多半再问一句就有</summary>
    private async Task WriteObjectsAsync(EmergenceRun run, EmergenceTree tree, Func<int, string> system, Func<int, string> ask,
        string caller, Func<JsonObject, Task> take, Func<List<EmergenceNode>> landed, CancellationToken ct,
        IReadOnlyList<(string Role, string Content)>? history = null)
    {
        for (var round = 0; round < 2; round++)
        {
            var missing = run.Expected - landed().Count;
            if (missing <= 0) return;
            var request = ask(missing);
            if (round > 0)
            {
                var have = string.Join("、", landed().Select(x => x.Title));
                request += history != null ? $"\n本轮已保存的卡片：{(have.Length == 0 ? "无" : have)}。"
                    : $"\n上一次没写够。已经有了：{(have.Length == 0 ? "无" : have)}。再写 {missing} 条不一样的，每条的 refs 都要用材料里真实出现的编号。";
            }
            var reader = new EmergenceObjectStream();
            var messages = new JsonArray { Message("system", system(missing)) };
            if (history != null)
                foreach (var (role, content) in history) messages.Add(Message(role, content));
            messages.Add(Message("user", request));
            await StreamAsync(run, tree, messages, caller,
                async chunk => { foreach (var item in reader.Append(chunk)) await take(item); },
                () => { var (title, description) = reader.Draft(); return new Live(Title: title, Description: description); }, ct);
        }
    }

    private async Task LandAsync(EmergenceRun run, EmergenceTree tree, EmergenceNode node, List<EmergenceNode> nodes)
    {
        // 已经停下的不再落新的。平台在这一步核对执行权，停下以后会直接抛出
        await SetAsync(run, x => x.Set(r => r.DraftTitle, node.Title));
        node.TreeId = tree.Id; node.RunId = run.Id;
        await db.EmergenceNodes.InsertOneAsync(node, cancellationToken: CancellationToken.None);
        nodes.Add(node);
        await db.EmergenceTrees.UpdateOneAsync(x => x.Id == tree.Id,
            Builders<EmergenceTree>.Update.Inc(x => x.NodeCount, 1).Set(x => x.UpdatedAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);
        await SetAsync(run, x => x.Inc(r => r.Landed, 1).Set(r => r.Phase, EmergenceRunPhase.Spread).Set(r => r.DraftTitle, null).Set(r => r.DraftDescription, null));
    }

    private Task<List<EmergenceNode>> NodesAsync(string treeId) =>
        db.EmergenceNodes.Find(x => x.TreeId == treeId).SortBy(x => x.CreatedAt).ToListAsync(CancellationToken.None);

    private Task SetAsync(EmergenceRun run, Func<UpdateDefinitionBuilder<EmergenceRun>, UpdateDefinition<EmergenceRun>> change) =>
        db.EmergenceRuns.UpdateOneAsync(x => x.Id == run.Id,
            change(Builders<EmergenceRun>.Update).Inc(x => x.Revision, 1).Set(x => x.HeartbeatAt, DateTime.UtcNow), cancellationToken: CancellationToken.None);

    private sealed record Live(string? Text = null, string? Title = null, string? Description = null, string? Asking = null);

    internal static GatewayRequest BuildRequest(EmergenceRun run, JsonArray messages, string caller) => new()
    {
        AppCallerCode = caller, ModelType = ModelTypes.Chat, Stream = true, IncludeThinking = true, TimeoutSeconds = 240,
        // Astra 仅接受默认温度，涌现不覆盖模型的采样设置。
        RequestBody = new JsonObject { ["messages"] = messages },
        Context = new GatewayRequestContext { UserId = run.OwnerId, RunId = run.Id, QuestionText = run.Prompt },
    };

    private async Task StreamAsync(EmergenceRun run, EmergenceTree tree, JsonArray messages, string caller,
        Func<string, Task> onText, Func<Live> live, CancellationToken ct)
    {
        using var _ = llmContext.BeginScope(new LlmRequestContext(
            RequestId: Guid.NewGuid().ToString("N"), GroupId: null, SessionId: tree.Id, UserId: run.OwnerId, ViewRole: null,
            DocumentChars: null, DocumentHash: null, SystemPromptRedacted: $"[emergence:{run.Kind}]", RequestType: "chat",
            AppCallerCode: caller, RunId: run.Id));
        var request = BuildRequest(run, messages, caller);
        var thinking = new StringBuilder();
        var savedAt = 0L;
        Live? saved = null;
        var savedThinking = 0;
        await foreach (var chunk in gateway.StreamAsync(request, ct))
        {
            ct.ThrowIfCancellationRequested();
            switch (chunk.Type)
            {
                case GatewayChunkType.Start when chunk.Resolution?.ActualModel is { } model:
                    await SetAsync(run, x => x.Set(r => r.ResolvedModel, model).Set(r => r.ResolvedPlatform, chunk.Resolution.ActualPlatformName));
                    break;
                case GatewayChunkType.Thinking when !string.IsNullOrEmpty(chunk.Content): thinking.Append(chunk.Content); break;
                case GatewayChunkType.Text when !string.IsNullOrEmpty(chunk.Content): await onText(chunk.Content); break;
                case GatewayChunkType.Error:
                    logger.LogWarning("[emergence] gateway error run={RunId} kind={Kind} error={Error}", run.Id, run.Kind, chunk.Error);
                    throw new EmergenceRunException("模型这次没有接上，已经落位的都在。过一会儿再点一次。");
            }
            var now = Environment.TickCount64;
            if (now - savedAt < LiveIntervalMs) continue;
            savedAt = now;
            var current = live();
            if (current == saved && thinking.Length == savedThinking) continue;
            saved = current; savedThinking = thinking.Length;
            await SetAsync(run, x => x.Set(r => r.LiveText, current.Text ?? string.Empty)
                .Set(r => r.Asking, current.Asking).Set(r => r.DraftTitle, current.Title).Set(r => r.DraftDescription, current.Description)
                .Set(r => r.ThinkingTail, Tail(thinking)));
        }

        static string? Tail(StringBuilder text) => text.Length == 0 ? null
            : text.ToString(Math.Max(0, text.Length - 160), Math.Min(160, text.Length)).Replace('\n', ' ').Trim();
    }

    private static JsonObject Message(string role, string content) => new() { ["role"] = role, ["content"] = content };
}
