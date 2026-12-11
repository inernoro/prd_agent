using System.Text.Json.Nodes;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Models;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services.Emergence;

public class EmergenceLensKindsTests
{
    [Fact]
    public void Every_built_in_card_falls_in_a_known_kind()
    {
        EmergenceLensService.Standard.ShouldNotBeEmpty();
        foreach (var lens in EmergenceLensService.Standard)
        {
            lens.Kinds.ShouldNotBeEmpty($"{lens.Deck} · {lens.Title} 没有类别");
            lens.Kinds.ShouldAllBe(x => EmergenceLensKinds.All.Contains(x));
        }
    }

    [Fact]
    public void The_three_resident_probes_each_play_their_own_kind()
    {
        string KindOf(string id) => EmergenceLensService.Standard.Single(x => x.Id == id).Kinds[0];
        KindOf("resident-collapse").ShouldBe(EmergenceLensKinds.Break);
        KindOf("resident-playout").ShouldBe(EmergenceLensKinds.Push);
        KindOf("resident-attack").ShouldBe(EmergenceLensKinds.Attack);
    }

    [Fact]
    public void Built_in_decks_span_all_five_kinds()
    {
        EmergenceLensService.Standard.SelectMany(x => x.Kinds).Distinct().OrderBy(x => x)
            .ShouldBe(EmergenceLensKinds.All.OrderBy(x => x), "五类每一类都要有内置的牌，不然那种动效永远播不出来");
    }

    [Theory]
    [InlineData("先假设监控是好的", "如果监控本身坏了呢", EmergenceLensKinds.Break)]
    [InlineData("按分钟往下走", "从告警响起开始，谁在做什么", EmergenceLensKinds.Push)]
    [InlineData("绕开修复", "如果有人故意绕开这次的修复，从哪里绕", EmergenceLensKinds.Attack)]
    [InlineData("现场封存", "复盘前先把现场封存，日志和配置不许动", EmergenceLensKinds.Guard)]
    [InlineData("能复核", "结论必须能被第三个人照着复核一遍", EmergenceLensKinds.Weigh)]
    [InlineData("随便一句", "今天天气不错", EmergenceLensKinds.Weigh)]
    public void Own_cards_are_sorted_by_what_they_say(string title, string ask, string kind)
    {
        new EmergenceLens { Id = "x", Deck = "我们的复盘守则", Title = title, Ask = ask }.Kinds[0].ShouldBe(kind);
    }

    [Fact]
    public void A_card_can_belong_to_several_kinds_in_the_order_it_says_them()
    {
        var lens = new EmergenceLens { Id = "x", Deck = "我的", Title = "绕开", Ask = "有人故意绕开修复，监控能不能发现" };
        lens.Kinds.ShouldBe(new[] { EmergenceLensKinds.Attack, EmergenceLensKinds.Guard });
        lens.KindsGuessed.ShouldBeTrue();
    }

    [Fact]
    public void What_the_user_picked_wins_and_unknown_kinds_are_dropped()
    {
        var lens = new EmergenceLens { Id = "x", Deck = "我的", Title = "绕开", Ask = "有人故意绕开修复", ChosenKinds = EmergenceLensKinds.Valid(new[] { "WEIGH", "nope", "weigh", "push" }) };
        lens.Kinds.ShouldBe(new[] { EmergenceLensKinds.Weigh, EmergenceLensKinds.Push });
        lens.KindsGuessed.ShouldBeFalse();
        EmergenceLensKinds.Valid(new[] { "nope" }).ShouldBeNull();
    }

    [Fact]
    public void A_gap_is_only_kept_when_both_sides_are_there()
    {
        var both = OriginGoals.Read(new JsonObject { ["asked"] = "想追责到人", ["stated"] = "个人疏忽不算根因", ["gap"] = "先追人还是先修流程？" });
        both.Gap.ShouldBe("先追人还是先修流程？");
        var oneSide = OriginGoals.Read(new JsonObject { ["asked"] = "想追责到人", ["gap"] = "编出来的矛盾" });
        oneSide.Gap.ShouldBeNull("材料没写目标时，没有矛盾可言");
        oneSide.Asked.ShouldBe("想追责到人");
    }
}
