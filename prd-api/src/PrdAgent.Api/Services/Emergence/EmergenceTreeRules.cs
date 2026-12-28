using System.Text.Json.Nodes;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>树上的几条规矩，不碰数据库，方便逐条核对</summary>
public static class EmergenceTreeRules
{
    public const int LaunchDirections = 3;
    /// <summary>丁香紫（3）留给设想</summary>
    private static readonly int[] Faces = { 0, 1, 2, 4, 5, 6, 7 };

    public static EmergenceNode? Origin(IEnumerable<EmergenceNode> nodes) =>
        nodes.FirstOrDefault(x => x.NodeType == EmergenceNodeType.Seed);

    public static string OriginTitle(string focus) => EmergencePrompts.Clip(focus.Trim(), 60);

    /// <summary>原点还是提交时的标题就用全文。用户另定目标或改选材料后，沿用新目标。</summary>
    public static string? CurrentGoal(EmergenceNode? origin, string? focus) =>
        origin?.GoalRef == null && !string.IsNullOrWhiteSpace(focus) && (origin == null || origin.Title == OriginTitle(focus))
            ? focus : origin?.Title;

    /// <summary>方向和目标一共用到了哪些原文</summary>
    public static List<EmergenceRef> Cited(IEnumerable<EmergenceNode> nodes) =>
        nodes.SelectMany(x => x.GoalRef == null ? x.Refs : x.Refs.Append(x.GoalRef)).ToList();

    /// <summary>谁在用这份材料，说给用户听。没人用才能移除；目标取自哪一段也算在用</summary>
    public static string? UserOf(IReadOnlyCollection<EmergenceNode> nodes, string materialId)
    {
        bool Uses(EmergenceNode node) => Cited(new[] { node }).Any(x => x.MaterialId == materialId);
        return nodes.Any(x => x.NodeType != EmergenceNodeType.Seed && Uses(x)) ? "有方向" : nodes.Any(Uses) ? "目标" : null;
    }

    /// <summary>换目标。上一次带进来的那一段跟着撤掉，讨论里攒下的依据不动</summary>
    public static void Retarget(EmergenceNode origin, string goal, EmergenceRef? from)
    {
        origin.Title = goal;
        origin.GoalRef = from;
    }

    public static bool HasDirections(IEnumerable<EmergenceNode> nodes) => nodes.Any(x => x.NodeType != EmergenceNodeType.Seed);

    /// <summary>原点下面的第一排。旧数据里没有种子的，没有父节点的就是第一排</summary>
    public static List<EmergenceNode> Roots(IReadOnlyCollection<EmergenceNode> nodes)
    {
        var origin = Origin(nodes)?.Id;
        return nodes.Where(x => x.NodeType == EmergenceNodeType.Capability && (x.ParentId == null || x.ParentId == origin)).ToList();
    }

    /// <summary>
    /// 下一颗没人用的行星。旧树的第一排没存过行星，页面按先后给它们，这里也把那几颗算作有人用，
    /// 不然后来的会占掉第一颗，原来的跟着变色。
    /// </summary>
    public static int NextFace(IReadOnlyCollection<EmergenceNode> nodes)
    {
        var used = nodes.Where(x => x.Face != null).Select(x => x.Face!.Value).ToHashSet();
        foreach (var _ in Roots(nodes).Where(x => x.Face == null)) used.Add(Free(used));
        return Free(used);

        static int Free(HashSet<int> used) => Faces.FirstOrDefault(x => !used.Contains(x), Faces[used.Count % Faces.Length]);
    }

    /// <summary>相邻、还没接起来过的方向，两两一对</summary>
    public static List<(EmergenceNode A, EmergenceNode B)> OpenPairs(IReadOnlyCollection<EmergenceNode> nodes)
    {
        var roots = Roots(nodes);
        var joined = nodes.Where(x => x.NodeType == EmergenceNodeType.Combination).Select(x => x.ParentIds).ToList();
        return roots.Zip(roots.Skip(1)).Where(pair => !joined.Any(x => x.Contains(pair.First.Id) && x.Contains(pair.Second.Id))).ToList();
    }

    public const int MaxNotes = 12;

    public sealed record CarriedNote(EmergenceNote Note, EmergenceNode? From);

    /// <summary>一条方向带着的话：自己的，加上沿着上级继承来的。同一句话只算一次，离自己近的优先</summary>
    public static List<CarriedNote> Carried(IReadOnlyCollection<EmergenceNode> nodes, EmergenceNode node)
    {
        var byId = nodes.ToDictionary(x => x.Id);
        var said = new HashSet<string>(StringComparer.Ordinal);
        var seen = new HashSet<string> { node.Id };
        var result = new List<CarriedNote>();
        for (var level = new List<EmergenceNode> { node }; level.Count > 0;)
        {
            foreach (var at in level)
                result.AddRange(at.Notes.Where(x => said.Add(x.Text)).Select(x => new CarriedNote(x, at.Id == node.Id ? null : at)));
            level = level.SelectMany(ParentIdsOf).Distinct().Where(seen.Add).Select(x => byId.GetValueOrDefault(x)).OfType<EmergenceNode>().ToList();
        }
        // 加固过目标的，整棵树都带着。旧数据里有的方向没有指回原点，也要带上
        if (Origin(nodes) is { } origin && origin.Id != node.Id)
            result.AddRange(origin.Notes.Where(x => said.Add(x.Text)).Select(x => new CarriedNote(x, origin)));
        return result;
    }

    private static IEnumerable<string> ParentIdsOf(EmergenceNode node) =>
        node.ParentId == null ? node.ParentIds : node.ParentIds.Append(node.ParentId);

    /// <summary>只沿选中节点回溯。合流的路径共享祖先，按落卡顺序还原，原点单独作为目标。</summary>
    public static HashSet<string> BranchIds(IReadOnlyCollection<EmergenceNode> nodes, EmergenceNode selected)
    {
        var byId = nodes.ToDictionary(x => x.Id);
        var branch = new HashSet<string>();
        var pending = new Stack<EmergenceNode>();
        pending.Push(selected);
        while (pending.TryPop(out var node))
        {
            if (node.NodeType == EmergenceNodeType.Seed || !branch.Add(node.Id)) continue;
            foreach (var id in ParentIdsOf(node))
                if (byId.TryGetValue(id, out var parent)) pending.Push(parent);
        }
        return branch;
    }

    /// <summary>追问出来的问题单独做一条。内容就是问出来的那些，不再问一次模型</summary>
    public static EmergenceNode FromProbe(IReadOnlyCollection<EmergenceNode> nodes, EmergenceNode target, EmergenceProbe probe)
    {
        var refs = probe.Refs.Count > 0 ? probe.Refs : Cited(new[] { target }).DistinctBy(x => x.Key).Take(2).ToList();
        var goal = target.NodeType == EmergenceNodeType.Seed;
        return new EmergenceNode
        {
            TreeId = target.TreeId, ParentId = target.Id, ParentIds = new List<string> { target.Id },
            Title = EmergencePrompts.Clip(probe.Title, 40), Description = probe.Text, Task = probe.Fix, Audience = target.Audience, Refs = refs,
            GroundingType = EmergenceGroundingType.Document, GroundingContent = refs.Count > 0 ? string.Join("\n", refs.Select(x => x.Quote)) : target.GroundingContent,
            ValueScore = goal ? 4 : target.ValueScore, DifficultyScore = goal ? 2 : target.DifficultyScore, Tags = new List<string> { probe.Lens.Title },
            Face = goal ? NextFace(nodes) : null,
        };
    }

    /// <summary>
    /// 放开了想，却把已有的要求、限制或方向换个标题写了一遍：说的是哪一条。真的是新的就是空。
    /// 看原来那句话有多少字词出现在新写的里面，只提到一部分不算。
    /// </summary>
    public static string? SameAs(EmergenceNode node, IEnumerable<EmergenceNode> nodes, IEnumerable<EmergenceNote> notes)
    {
        var said = Pairs($"{node.Title}。{node.Description}。{node.Task}");
        if (notes.FirstOrDefault(x => Covered(x.Text, said)) is { } note) return $"要守的「{EmergencePrompts.Clip(note.Text, 30)}」";
        // 说的是不是同一件事看说明，只借了名字不算
        return nodes.FirstOrDefault(x => x.NodeType != EmergenceNodeType.Seed && Covered(x.Description, said)) is { } had ? $"已经有的「{had.Title}」" : null;

        static bool Covered(string text, HashSet<string> said)
        {
            var pairs = Pairs(text);
            // 太短的话碰巧重合的多，不拿来判断
            return pairs.Count >= 10 && pairs.Count(said.Contains) >= pairs.Count * 0.6;
        }

        static HashSet<string> Pairs(string? text)
        {
            var kept = new string((text ?? string.Empty).Where(char.IsLetterOrDigit).ToArray());
            return Enumerable.Range(0, Math.Max(0, kept.Length - 1)).Select(i => kept.Substring(i, 2)).ToHashSet(StringComparer.OrdinalIgnoreCase);
        }
    }

    /// <summary>可以手动升降的：往下拆出来的。原点下面那一排本来就是主方向，组合和设想有自己的位置</summary>
    public static bool CanMove(IReadOnlyCollection<EmergenceNode> nodes, EmergenceNode node) =>
        node.NodeType == EmergenceNodeType.Capability && Roots(nodes).All(x => x.Id != node.Id);

    public static bool HasKids(IEnumerable<EmergenceNode> nodes, string id) => nodes.Any(x => x.ParentId == id && x.NodeType == EmergenceNodeType.Capability);

    /// <summary>模型写的一个方向。没有一条依据是真的，就不算。only 限定这次只能用哪几段</summary>
    public static EmergenceNode? ReadDirection(JsonObject item, EmergenceSources sources, IReadOnlySet<string>? only = null,
        bool answering = false)
    {
        var title = Text(item, "title", 40);
        var refs = sources.ResolveAll(Strings(item, "refs"));
        if (only != null) refs = refs.Where(x => only.Contains(x.Key)).ToList();
        if (title == null || refs.Count == 0 || IsOrigin(item)) return null;
        var description = Text(item, "description", answering ? EmergencePrompts.BranchAnswerTextLimit : 300) ?? string.Empty;
        var task = Text(item, "task", answering ? EmergencePrompts.BranchAnswerTextLimit : 400) ?? description;
        // 超长的追问答案走现有补写流程，避免存入正文缺半截的卡片。
        if (answering && Math.Max(description.Length, task.Length) > EmergencePrompts.BranchAnswerTextLimit) return null;
        return new EmergenceNode
        {
            Title = title,
            Description = description,
            Task = task,
            Audience = Text(item, "audience", 100),
            Unknown = Text(item, "unknown", 300),
            Refs = refs,
            GroundingType = EmergenceGroundingType.Document,
            GroundingContent = string.Join("\n", refs.Select(x => x.Quote)),
            GroundingRef = string.Join("；", refs.Select(x => $"《{x.MaterialTitle}》第 {x.Paragraph} 段")),
            ValueScore = Score(item, "valueScore"),
            DifficultyScore = Score(item, "difficultyScore"),
            Tags = Strings(item, "tags").Take(3).Select(x => EmergencePrompts.Clip(x, 12)).ToList(),
        };
    }

    public static bool IsOrigin(JsonObject item) => Text(item, "type", 20) == "origin";

    public static string? Text(JsonObject item, string name, int max)
    {
        if (item[name] is not JsonValue value) return null;
        var text = (value.TryGetValue<string>(out var raw) ? raw : value.ToString()).Trim();
        return text.Length == 0 ? null : EmergencePrompts.Clip(text, max);
    }

    public static List<string> Strings(JsonObject item, string name) => item[name] switch
    {
        JsonArray list => list.OfType<JsonValue>().Select(x => x.ToString().Trim()).Where(x => x.Length > 0).ToList(),
        JsonValue one => one.ToString().Split(new[] { ',', '，', '、' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList(),
        _ => new List<string>(),
    };

    private static int Score(JsonObject item, string name) =>
        item[name] is JsonValue value && double.TryParse(value.ToString(), out var score) ? Math.Clamp((int)Math.Round(score), 1, 5) : 3;
}

/// <summary>原点上的三句：用户想要的、材料里写的、两者没对上的地方。缺一句时不写矛盾，免得凭空编一个</summary>
public sealed record OriginGoals(string? Asked, string? Stated, string? Gap)
{
    public const int MaxLength = 80;

    public static readonly OriginGoals None = new(null, null, null);

    public static OriginGoals Read(System.Text.Json.Nodes.JsonObject item)
    {
        var asked = EmergenceTreeRules.Text(item, "asked", MaxLength);
        var stated = EmergenceTreeRules.Text(item, "stated", MaxLength);
        var gap = asked != null && stated != null ? EmergenceTreeRules.Text(item, "gap", MaxLength) : null;
        return new(asked, stated, gap);
    }
}
