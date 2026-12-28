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
    public void Discussion_keeps_suggested_questions_out_of_the_answer_and_its_citations()
    {
        const string raw = """
            价目表发完还有人在问[M1-2]。
            追问：用户在哪一步选不下去？
            追问：基础套餐和协作套餐差在哪？
            追问：怎样验证改写说明有没有用？
            追问：还要不要调整价格？
            """;
        var (text, refs, questions) = Sample().Discussion(raw, []);
        text.ShouldBe("价目表发完还有人在问[1]。");
        refs.Single().Quote.ShouldBe("仍有 58 人接着问");
        questions.ShouldBe(new[] { "用户在哪一步选不下去？", "基础套餐和协作套餐差在哪？", "怎样验证改写说明有没有用？" });
    }

    [Fact]
    public void Discussion_never_turns_an_answer_sentence_into_a_suggestion()
    {
        const string answer = "用户为什么接着问？材料里没有原因。";
        Sample().Discussion(answer, []).FollowUps.ShouldBeEmpty();
        var (text, refs, questions) = Sample().Discussion(answer + "\r\n追问：还得再看一下。\n追问：已问过？\n追问:如何验证?\n追问：如何验证？\n追问：哪里说明了[M2-1]？\n追问：怎么选？如何判断？", ["已问过?"]);
        text.ShouldBe(answer);
        refs.ShouldBeEmpty();
        questions.ShouldBe(new[] { "如何验证?" });
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task Discussion_filters_early_questions_without_expanding_the_model_context()
    {
        await using var fixture = await RunMongoFixture.CreateAsync("emergence_questions");
        var messages = fixture.Db.EmergenceMessages;
        var run = new EmergenceRun { TreeId = "here", Prompt = "如何排队？" };
        var start = DateTime.UtcNow;
        var rows = Enumerable.Range(0, 10).Select(i => new EmergenceMessage
        {
            TreeId = run.TreeId, CreatedAt = start.AddSeconds(i), Text = i == 0 ? "怎么限流?" : $"消息{i}",
            Role = i % 2 == 0 ? EmergenceMessageRole.User : EmergenceMessageRole.Assistant,
        }).ToList();
        var requestId = Guid.NewGuid().ToString("D");
        rows[2].ClientRequestId = requestId;
        rows.Add(new EmergenceMessage { TreeId = "elsewhere", Role = EmergenceMessageRole.User, Text = "怎样验证？" });
        rows.Add(new EmergenceMessage { TreeId = run.TreeId, Role = EmergenceMessageRole.User, Text = run.Prompt, RunId = run.Id, CreatedAt = start.AddSeconds(11) });
        await messages.InsertManyAsync(rows);

        var (history, asked) = await EmergenceRunner.DiscussionHistoryAsync(messages, run, CancellationToken.None);
        history.First().ClientRequestId.ShouldBe(requestId);
        history.Skip(1).ShouldAllBe(m => m.ClientRequestId == null);
        history.Select(m => m.Text).ShouldBe(Enumerable.Range(2, 8).Select(i => $"消息{i}"));
        asked.Count().ShouldBe(6);
        var raw = "分开排队。\n追问：怎么限流？\n追问：如何排队？\n追问：怎样验证？";
        Sample().Discussion(raw, asked).FollowUps.ShouldBe(new[] { "怎样验证？" });
    }

    [Fact]
    public void Discussion_does_not_flash_partial_follow_ups_while_streaming()
    {
        const string suffix = "\n追问：为什么接着问？\n追问：怎么验证？";
        for (var n = 0; n <= suffix.Length; n++)
        {
            var live = Sample().Discussion("还有人追问：怎么选[M1-2]？" + suffix[..n]);
            live.Text.ShouldBe("还有人追问：怎么选[1]？");
            live.FollowUps.ShouldBeEmpty();
        }
    }

    [Fact]
    public void Cite_turns_codes_into_marks_that_open_the_right_paragraph()
    {
        var (text, refs) = Sample().Cite("发完价目表仍有人问[M1-2]，说明书却说可以自己选【M2-2】。");
        text.ShouldBe("发完价目表仍有人问[1]，说明书却说可以自己选[2]。");
        refs.Select(x => (x.MaterialId, x.Paragraph)).ShouldBe(new[] { ("a", 2), ("b", 2) });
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

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void Branch_history_keeps_the_acceptance_roles_and_remaps_only_current_references(bool pickedGoal)
    {
        const string focus = "验收条件由产品负责人和使用部门确认，研发负责技术选型。";
        var original = Material("plan", "员工痛点", focus, "技术选型");
        var denied = Material("private", "已收回权限的资料");
        var sources = EmergenceSources.Plan(new[]
        {
            Material("other", "本系统能力"), Material("plan", "后来加的引言", "员工痛点已更新", focus, "技术选型"),
            denied with { State = EmergenceMaterialState.Denied },
        });
        var roles = EmergenceSources.ToRef(original, 2);
        var origin = new EmergenceNode
        {
            NodeType = EmergenceNodeType.Seed, Title = focus, Refs = new() { roles },
            GoalRef = pickedGoal ? roles : null,
        };
        var selected = new EmergenceNode
        {
            NodeType = EmergenceNodeType.Capability, ParentId = origin.Id, Title = "验收确认人",
            Refs = new()
            {
                roles, EmergenceSources.ToRef(original, 1), EmergenceSources.ToRef(denied, 1),
                EmergenceSources.ToRef(original, 3), roles,
            },
        };

        var history = EmergencePrompts.BranchHistory(new[] { origin, selected }, selected, new EmergenceTree { Focus = focus }, sources);

        history.Select(x => (x.Role, x.Content.ReplaceLineEndings("\n"))).ShouldBe(new[]
        {
            ("user", $"目标：{focus}\n依据：M2-3"),
            ("assistant", "当前选中：验收确认人\n依据：M2-3、M2-4\n"),
        });
        sources.Resolve("M2-3")!.Quote.ShouldBe(focus);
    }

    [Fact]
    public void Branch_without_goal_or_cards_does_not_add_placeholder_history()
    {
        EmergencePrompts.BranchHistory(Array.Empty<EmergenceNode>(), new EmergenceNode(), new EmergenceTree(), Sample())
            .ShouldBeEmpty();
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
        EmergenceSources.Split(text).ShouldBe(new[] { "第一条", "引用", "套餐 | 价格", "基础 | 10", "加粗的话" });
        EmergenceSources.Split("\r\n \r\n").ShouldBeEmpty();
    }

    private const string Article = "# 客服问题整理\n\n131 次问的是同一句\n\n## 还要看一遍说明书的\n58 人接着问该买哪个\n发完价目表仍然选不出";
    private static LoadedMaterial Loaded(string body, string title = "客服问题整理")
    {
        var (paragraphs, headings) = EmergenceSources.Read(body, title);
        return new(new EmergenceMaterial { Id = "a", Title = title }, paragraphs, EmergenceMaterialState.Ok) { Headings = headings };
    }

    [Fact]
    public void Headings_are_shown_but_can_not_be_cited_or_counted()
    {
        var material = Loaded(Article);
        material.Paragraphs.ShouldBe(new[] { "131 次问的是同一句", "58 人接着问该买哪个", "发完价目表仍然选不出" });
        material.Headings.ShouldBe(new[] { new EmergenceHeading(0, "客服问题整理"), new EmergenceHeading(1, "还要看一遍说明书的") });
        var sources = EmergenceSources.Plan(new[] { material });
        sources.UnusedCodes(Array.Empty<EmergenceRef>()).ShouldBe(new[] { "M1-1", "M1-2", "M1-3" }, Case.Sensitive, "标题不是没人用的原文");
        var prompt = sources.ToPrompt();
        prompt.ShouldContain("（标题）还要看一遍说明书的\n[M1-2] 58 人接着问该买哪个".ReplaceLineEndings());
        prompt.ShouldNotContain("（标题）客服问题整理", Case.Sensitive, "材料名已经写过了");
    }

    [Theory]
    [InlineData("客服问题整理\n正文", "客服问题整理.md", 1, "第一行就是文章名")]
    [InlineData("正文\n客服问题整理", "客服问题整理", 2, "只认第一行")]
    [InlineData("小标题\n---\n正文", "x", 1, "下面画线的标题")]
    [InlineData("这是完整的一句话。\n---\n正文", "x", 2, "分隔线上面的正文不是标题")]
    [InlineData("- 一条\n---\n正文", "x", 2, "列表不是标题")]
    [InlineData("```\n# 注释\n```\n正文", "x", 2, "代码里的井号不是标题")]
    [InlineData("#话题 不是标题", "x", 1, "井号后面没有空格")]
    [InlineData("# 只有标题\n## 还是标题", "x", 2, "整篇都是标题，就当普通段落")]
    public void Only_real_headings_are_left_out(string body, string title, int paragraphs, string why) => EmergenceSources.Split(body, title).Count.ShouldBe(paragraphs, why);

    [Fact]
    public void References_stored_when_headings_had_numbers_still_point_at_their_own_words()
    {
        // 以前标题也算一段：第 2 段是 131 次，第 4 段是 58 人，第 1、3 段是标题
        var old = new[] { "客服问题整理", "131 次问的是同一句", "还要看一遍说明书的", "58 人接着问该买哪个", "发完价目表仍然选不出" };
        EmergenceRef Stored(int paragraph) => new() { MaterialId = "a", MaterialTitle = "客服问题整理", Paragraph = paragraph, Quote = old[paragraph - 1], Hash = EmergenceSources.Hash(old[paragraph - 1]) };
        var material = Loaded(Article);
        var loaded = new Dictionary<string, LoadedMaterial> { ["a"] = material };
        var now = EmergenceMaterialService.Redact(Enumerable.Range(1, 5).Select(Stored), loaded);
        now.Select(x => x.Paragraph).ShouldBe(new[] { 0, 1, 0, 2, 3 }, "正文换成现在的段号，标题没有段号");
        now.Select(x => x.Quote).ShouldBe(old, Case.Sensitive, "引用的原话不动");
        // 旧的第 2 段和新的第 2 段不是同一段，不能合成一条
        Stored(2).Key.ShouldNotBe(EmergenceSources.ToRef(material, 2).Key);
        Stored(2).Key.ShouldBe(EmergenceSources.ToRef(material, 1).Key);
        EmergenceSources.UsedParagraphs(material, new[] { Stored(1), Stored(2), Stored(3) }).ShouldBe(new[] { 1 });
        var gone = new EmergenceRef { MaterialId = "a", Paragraph = 2, Quote = "改掉了", Hash = EmergenceSources.Hash("改掉了") };
        EmergenceMaterialService.Redact(new[] { gone }, loaded)[0].ShouldBeSameAs(gone, "认不出来的不猜");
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

    /// <summary>首页那条河没放材料时，流的是前端写着的几句系统能力。目录改了它们不会自己变，从这一头也看住</summary>
    [Fact]
    public void System_sentences_on_the_home_page_are_what_the_model_really_reads()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root != null && !Directory.Exists(Path.Combine(root.FullName, "prd-admin"))) root = root.Parent;
        var code = File.ReadAllText(Path.Combine(root!.FullName, "prd-admin", "src", "pages", "emergence", "workbench", "hero", "lines.ts"));
        var list = code[code.IndexOf("SYSTEM_LINES = [", StringComparison.Ordinal)..]; list = list[..list.IndexOf("];", StringComparison.Ordinal)];
        var lines = System.Text.RegularExpressions.Regex.Matches(list, "'([^']+)'").Select(x => x.Groups[1].Value).ToList();
        lines.Count.ShouldBeGreaterThanOrEqualTo(6);
        lines.ShouldAllBe(x => SystemCapabilities.Paragraphs.Contains(x));
    }
}
