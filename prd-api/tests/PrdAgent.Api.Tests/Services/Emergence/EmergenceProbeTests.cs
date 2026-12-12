using System.Text.Json.Nodes;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Models;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services.Emergence;

public class EmergenceProbeTests
{
    private static readonly LoadedMaterial Material = new(new EmergenceMaterial { Id = "m", Title = "客服问题" }, new[] { "甲段", "乙段", "丙段" }, EmergenceMaterialState.Ok);
    private static readonly EmergenceSources Sources = EmergenceSources.Plan(new[] { Material });

    // ── 换目标 ──

    [Fact]
    public void Changing_the_goal_lets_go_of_the_paragraph_the_last_goal_came_from()
    {
        var origin = new EmergenceNode { Id = "o", NodeType = EmergenceNodeType.Seed, Title = "原来的目标", Refs = { EmergenceSources.ToRef(Material, 3) } };
        var nodes = new List<EmergenceNode> { origin };
        IEnumerable<int> Used() => EmergenceSources.UsedParagraphs(Material, EmergenceTreeRules.Cited(nodes));

        EmergenceTreeRules.Retarget(origin, "甲段说的事", EmergenceSources.ToRef(Material, 1));
        Used().ShouldBe(new[] { 1, 3 });
        EmergenceTreeRules.Retarget(origin, "乙段说的事", EmergenceSources.ToRef(Material, 2));
        Used().ShouldBe(new[] { 2, 3 }, "换成乙段以后，甲段不再算目标用到");
        EmergenceTreeRules.Retarget(origin, "手写的一句", null);
        Used().ShouldBe(new[] { 3 }, "讨论里攒下的那段不动");
        string.Join(" ", Sources.UnusedCodes(EmergenceTreeRules.Cited(nodes))).ShouldBe("M1-1 M1-2", "用没人用的段落时不会漏掉它们");
    }

    [Fact]
    public void Material_the_goal_came_from_cannot_be_taken_away()
    {
        var origin = new EmergenceNode { Id = "o", NodeType = EmergenceNodeType.Seed };
        var direction = new EmergenceNode { Id = "a", ParentId = "o", Refs = { new EmergenceRef { MaterialId = "别的", Paragraph = 1 } } };
        var nodes = new List<EmergenceNode> { origin, direction };
        EmergenceTreeRules.UserOf(nodes, "m").ShouldBeNull();
        EmergenceTreeRules.Retarget(origin, "甲段说的事", EmergenceSources.ToRef(Material, 1));
        EmergenceTreeRules.UserOf(nodes, "m").ShouldBe("目标");
        EmergenceTreeRules.UserOf(nodes, "别的").ShouldBe("有方向");
        EmergenceTreeRules.Retarget(origin, "手写的一句", null);
        EmergenceTreeRules.UserOf(nodes, "m").ShouldBeNull("换了目标就能拿走");
    }

    [Fact]
    public void What_hardens_the_goal_goes_with_the_whole_tree()
    {
        var nodes = new List<EmergenceNode>
        {
            new() { Id = "o", NodeType = EmergenceNodeType.Seed, Notes = { new EmergenceNote { Text = "先问人数再给答案" } } },
            new() { Id = "a", ParentId = "o" }, new() { Id = "a1", ParentId = "a" },
            // 旧数据里有的方向没有指回原点
            new() { Id = "lost" },
        };
        foreach (var node in nodes.Skip(1))
            EmergenceTreeRules.Carried(nodes, node).Single().From!.Id.ShouldBe("o", node.Id);
        EmergenceTreeRules.Carried(nodes, nodes[0]).Single().From.ShouldBeNull();
    }

    // ── 论点牌 ──

    [Fact]
    public void Built_in_decks_come_from_the_published_standard()
    {
        var all = EmergenceLensService.Standard;
        all.GroupBy(x => x.Deck).ToDictionary(x => x.Key, x => x.Count())
            .ShouldBe(new Dictionary<string, int> { ["关键假设"] = 8, ["核心价值观"] = 12, ["五层防线"] = 5, ["真实场景"] = 60, ["加固六问"] = 6, ["常用推演"] = 3 }, ignoreOrder: true);
        all.Select(x => x.Id).Distinct().Count().ShouldBe(all.Count);
        all.Where(x => x.Deck is not ("加固六问" or "常用推演")).ShouldAllBe(x => x.Source!.StartsWith("《研发质量审查标准》"));
        all.ShouldAllBe(x => !x.Own);
    }

    [Fact]
    public void Sample_has_a_title_and_enough_paragraphs_to_be_a_boundary()
    {
        EmergenceSample.Title.ShouldStartWith("示例");
        EmergenceSample.Content.ShouldNotContain("# " + EmergenceSample.Title, customMessage: "标题只给范围那颗胶囊用，正文里不再重复");
        EmergenceSources.Read(EmergenceSample.Content, EmergenceSample.Title).Paragraphs.Count.ShouldBeGreaterThanOrEqualTo(6);
    }

    [Fact]
    public void Origin_kind_and_direction_side_only_take_known_values()
    {
        (EmergenceDrive.Parse(" Idea "), EmergenceDrive.Parse("目标"), EmergenceDrive.Parse(null)).ShouldBe(("idea", (string?)null, (string?)null), "认不出的当没写，不猜");
        (EmergenceDrive.Label(null), EmergenceDrive.Label("spark")).ShouldBe(("目标", "点子"), "早先的原点没有分类，还叫目标");
        EmergenceStance.All.Select(EmergenceStance.Parse).ShouldBe(new[] { "support", "diverge", "expand" });
        EmergenceStance.Parse("support2").ShouldBeNull();
        var prompt = EmergencePrompts.Launch("材料", 3);
        prompt.ShouldContain("\"drive\"");
        prompt.IndexOf("support（支撑）", StringComparison.Ordinal).ShouldBeLessThan(prompt.IndexOf("expand（扩张）", StringComparison.Ordinal));
    }

    [Fact]
    public void Pins_keep_order_drop_unknown_and_default_to_the_three_playouts()
    {
        var all = EmergenceLensService.Standard;
        EmergenceLensService.DefaultPins.ShouldAllBe(id => all.Any(x => x.Id == id && x.Deck == "常用推演"));
        EmergenceLensService.Pinned(new[] { "A-02", "gone", "resident-attack", "A-02" }, all).ShouldBe(new[] { "A-02", "resident-attack" });
    }

    [Fact]
    public void Same_card_put_in_again_replaces_itself()
    {
        EmergenceLens Card(string title) => new() { Deck = "评分表", Title = title, Ask = "有没有写清楚\n给谁用" };
        EmergenceLens One(EmergenceLens card, string user = "u") => EmergenceLensService.Prepare(new[] { card }, user, DateTime.UtcNow).Single();
        var first = One(Card("给谁用"));
        One(Card("给谁用")).Id.ShouldBe(first.Id);
        One(Card("给谁用"), "别人").Id.ShouldNotBe(first.Id);
        first.Ask.ShouldBe("有没有写清楚 给谁用");
        first.Own.ShouldBeTrue();
        EmergenceLensService.Prepare(new[] { new EmergenceLens { Title = "只有名字" } }, "u", DateTime.UtcNow).ShouldBeEmpty();
    }

    [Fact]
    public void Cards_put_in_together_stay_in_the_order_of_the_file()
    {
        // 慢一点也不能乱：取卡的过程里时间在走
        IEnumerable<EmergenceLens> Slow()
        {
            for (var i = 0; i < 5; i++) { Thread.Sleep(3); yield return new EmergenceLens { Deck = "评分表", Title = $"第 {i} 张", Ask = "有没有写清楚给谁用" }; }
        }
        EmergenceLensService.Prepare(Slow(), "u", DateTime.UtcNow).OrderByDescending(x => x.CreatedAt).ThenBy(x => x.Order).Select(x => x.Title)
            .ShouldBe(Enumerable.Range(0, 5).Select(i => $"第 {i} 张"));
    }

    [Fact]
    public void Says_which_deck_has_the_same_name_as_a_built_in_one()
    {
        var cards = new[] { "评分表", "五层防线" }.Select(deck => new EmergenceLens { Deck = deck, Title = "给谁用", Ask = "有没有写清楚给谁用" });
        EmergenceLensService.BuiltInDeck(EmergenceLensService.Prepare(cards, "u", DateTime.UtcNow)).ShouldBe("五层防线");
    }

    // ── 追问 ──

    private static readonly EmergenceLens Duty = new()
    { Id = "A-08", Code = "A-08", Title = "值守", Deck = "关键假设", Ask = "我们默认有人在", Breaks = "周五晚上发布；唯一懂的人在休假", Fix = "告警发给值班人，10 分钟没人响应就转给下一个人" };

    private static JsonObject Answer(string text, string fix, string? see = "看周末的咨询有没有人答") => new()
    { ["lens"] = "L1", ["title"] = "周末没人答套餐问题", ["text"] = text, ["see"] = see, ["fix"] = fix, ["refs"] = new JsonArray("M1-2", "M9-9") };

    [Fact]
    public void Copying_the_standard_is_not_an_answer()
    {
        EmergenceProbes.Read(Answer("选套餐的客户周末问，客服不在，等到周一已经买错", "周末由两问选择页先给答案，客服周一回看"), Duty, Sources)!
            .Refs.Select(x => x.Paragraph).ShouldBe(new[] { 2 }, "编号由服务端核对");
        EmergenceProbes.Read(Answer("选套餐的客户周末问没人答", "告警发给值班人，10 分钟没人响应就转给下一个人。"), Duty, Sources).ShouldBeNull("办法照抄了标准");
        EmergenceProbes.Read(Answer("周五晚上发布，唯一懂的人在休假", "周末由选择页先给答案"), Duty, Sources).ShouldBeNull("问题照抄了标准");
        EmergenceProbes.Read(Answer("选套餐的客户周末问没人答", "周末由选择页先给答案", see: null), Duty, Sources).ShouldBeNull("少一栏不算");
    }

    [Fact]
    public void Asking_the_same_card_again_is_the_same_result_even_when_it_found_nothing()
    {
        EmergenceProbes.IdOf("n1", "A-08").ShouldBe(EmergenceProbes.IdOf("n1", "A-08"));
        EmergenceProbes.IdOf("n2", "A-08").ShouldNotBe(EmergenceProbes.IdOf("n1", "A-08"));
        var clear = EmergenceProbes.Read(new JsonObject { ["title"] = "选择页不靠人值守", ["text"] = "两问都由页面回答", ["clear"] = true }, Duty, Sources)!;
        (clear.State, clear.Fix).ShouldBe((EmergenceProbeState.Clear, string.Empty));
    }

    [Theory]
    [InlineData("L2", 1)]
    [InlineData("[L3]", 2)]
    [InlineData("L4", null)]
    [InlineData("值守", null)]
    [InlineData(null, null)]
    public void Model_can_only_pick_cards_it_was_given(string? code, int? expected) => EmergenceProbes.LensOf(code, 3).ShouldBe(expected);

    [Fact]
    public void Page_knows_which_card_is_being_asked_before_the_answer_is_written()
    {
        var stream = new EmergenceObjectStream();
        stream.Append("{\"lens\":\"L1");
        stream.Written("lens").ShouldBeNull("还没写完的编号可能是 L1 也可能是 L12");
        stream.Append("2\",\"title\":\"周末");
        stream.Written("lens").ShouldBe("L12");
    }

    [Fact]
    public void A_problem_can_become_its_own_direction()
    {
        var origin = new EmergenceNode { Id = "o", TreeId = "t", NodeType = EmergenceNodeType.Seed };
        var target = new EmergenceNode { Id = "a", TreeId = "t", ParentId = "o", Audience = "第一次来的客户", ValueScore = 5, DifficultyScore = 1, Refs = { EmergenceSources.ToRef(Material, 1) } };
        var probe = new EmergenceProbe { Title = "周末没人答", Text = "客户周末问没人答", Fix = "由选择页先给答案", Lens = Duty };
        var nodes = new List<EmergenceNode> { origin, target };
        var grown = EmergenceTreeRules.FromProbe(nodes, target, probe);
        (grown.ParentId, grown.Title, grown.Task, grown.Audience, grown.Face).ShouldBe(("a", "周末没人答", "由选择页先给答案", "第一次来的客户", (int?)null));
        grown.Refs.Single().Paragraph.ShouldBe(1, "没引新的就沿用它问的那条的依据");
        EmergenceTreeRules.Retarget(origin, "乙段说的事", EmergenceSources.ToRef(Material, 2));
        var fromGoal = EmergenceTreeRules.FromProbe(nodes, origin, probe);
        fromGoal.Face.ShouldBe(1, "从目标长出来的是主方向，有自己的行星");
        fromGoal.Refs.Single().Paragraph.ShouldBe(2, "目标只有定为目标的那一段时，依据就是它");
    }
}
