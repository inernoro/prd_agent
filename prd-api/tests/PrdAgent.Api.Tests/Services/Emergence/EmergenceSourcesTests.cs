using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Models;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services.Emergence;

/// <summary>依据的编号由服务端给，也由服务端核对：模型写错、写漏、编出来的编号都不能变成一条点得开的引用</summary>
public class EmergenceSourcesTests
{
    private static LoadedMaterial Material(string id, params string[] paragraphs) =>
        new(new EmergenceMaterial { Id = id, Title = $"材料{id}" }, paragraphs, EmergenceMaterialState.Ok);

    private static EmergenceSources Sample() => EmergenceSources.Plan(new[]
    {
        Material("a", "第一段", "仍有 58 人接着问", "第三段"), Material("b", "基础套餐", "协作套餐"),
    });

    [Fact]
    public void Cite_turns_codes_into_marks_that_open_the_right_paragraph()
    {
        var (text, refs) = Sample().Cite("发完价目表仍有人问[M1-2]，说明书却说可以自己选【M2-2】。");
        text.ShouldBe("发完价目表仍有人问[1]，说明书却说可以自己选[2]。");
        refs.Select(x => x.Key).ShouldBe(new[] { "a:2", "b:2" });
        refs[0].Quote.ShouldBe("仍有 58 人接着问");
    }

    [Theory]
    [InlineData("M1-9", "段号超出")]
    [InlineData("M3-1", "没有这份材料")]
    [InlineData("M1-0", "从 1 数")]
    [InlineData("a:2", "不是编号")]
    [InlineData("", "空")]
    public void Invented_codes_resolve_to_nothing(string code, string why) => Sample().Resolve(code).ShouldBeNull(why);

    [Fact]
    public void Invented_codes_leave_no_mark_in_the_answer()
    {
        var (text, refs) = Sample().Cite("这句是编的[M9-9]，这句是真的（M1-1、M9-1）。");
        text.ShouldBe("这句是编的，这句是真的[1]。");
        refs.Count.ShouldBe(1);
    }

    [Fact]
    public void Same_paragraph_keeps_one_mark()
    {
        var (text, refs) = Sample().Cite("甲[M1-1]。乙[M1-1][M2-1]。");
        text.ShouldBe("甲[1]。乙[1][2]。");
        refs.Count.ShouldBe(2);
    }

    [Theory]
    [InlineData("说到一半[M1")]
    [InlineData("说到一半[M1-")]
    [InlineData("说到一半[")]
    public void Half_written_code_is_hidden_while_streaming(string raw) => Sample().Cite(raw).Text.ShouldBe("说到一半");

    [Fact]
    public void Long_material_says_where_reading_stopped_and_rejects_unread_paragraphs()
    {
        var sources = EmergenceSources.Plan(new[] { Material("a", Enumerable.Range(0, 50).Select(i => new string('字', 100)).ToArray()) }, budget: 1000);
        sources.Items[0].ReadCount.ShouldBe(10);
        sources.ToPrompt().ShouldContain("共 50 段，这次只给了前 10 段");
        sources.Resolve("M1-10").ShouldNotBeNull();
        sources.Resolve("M1-11").ShouldBeNull("没读到的段落不能引用");
    }

    [Fact]
    public void One_huge_material_does_not_push_out_the_others()
    {
        var sources = EmergenceSources.Plan(new[]
        {
            Material("big", Enumerable.Range(0, 100).Select(_ => new string('大', 100)).ToArray()),
            Material("small", "小一", "小二"), Material("mid", Enumerable.Range(0, 10).Select(_ => new string('中', 100)).ToArray()),
        }, budget: 3000);
        sources.Items[1].ReadCount.ShouldBe(2);
        sources.Items[2].ReadCount.ShouldBe(10);
        sources.Items[0].ReadCount.ShouldBeGreaterThan(15, "别人用不完的份额要让出来");
        sources.Characters.ShouldBeLessThanOrEqualTo(3000);
    }

    [Fact]
    public void Unreadable_materials_get_no_number()
    {
        var denied = new LoadedMaterial(new EmergenceMaterial { Id = "x" }, Array.Empty<string>(), EmergenceMaterialState.Denied);
        var sources = EmergenceSources.Plan(new[] { denied, Material("b", "看得到的") });
        sources.Resolve("M1-1")!.MaterialId.ShouldBe("b");
        sources.Resolve("M2-1").ShouldBeNull();
    }

    [Fact]
    public void Reference_follows_its_paragraph_and_notices_edits()
    {
        var reference = EmergenceSources.ToRef(Material("a", "一", "二"), 2);
        EmergenceSources.Locate(new[] { "一", "二" }, reference).ShouldBe(2);
        EmergenceSources.Locate(new[] { "新加的", "一", "二" }, reference).ShouldBe(3, "前面插了一段，还是那一段");
        EmergenceSources.Locate(new[] { "一", "二改过" }, reference).ShouldBeNull("原文改了，不能指着别的段说是它");
    }

    [Fact]
    public void Split_drops_layout_and_keeps_words()
    {
        var text = "---\ntitle: 说明\n---\n# 标题\n\n- 第一条\n> 引用\n---\n```js\n| 套餐 | 价格 |\n|---|---|\n| 基础 | 10 |\n![图](a.png)\n**加粗**的话";
        EmergenceSources.Split(text).ShouldBe(new[] { "标题", "第一条", "引用", "套餐 | 价格", "基础 | 10", "加粗的话" });
        EmergenceSources.Split("\r\n \r\n").ShouldBeEmpty();
    }

    [Fact]
    public void One_line_article_is_cut_into_paragraphs_worth_pointing_at()
    {
        var line = string.Concat(Enumerable.Range(0, 60).Select(i => $"这是第{i}句话，说的是一件具体的事情。"));
        var parts = EmergenceSources.Split(line);
        parts.Count.ShouldBeGreaterThan(2);
        parts.ShouldAllBe(x => x.Length <= 700);
        string.Concat(parts).ShouldBe(line);
        EmergenceSources.Split(new string('长', 3000)).ShouldAllBe(x => x.Length <= 700);
    }
}
