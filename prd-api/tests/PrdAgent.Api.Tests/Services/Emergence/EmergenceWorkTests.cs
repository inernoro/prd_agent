using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services.Emergence;

/// <summary>第四段：短片、演示、海报、方案和试一次</summary>
public class EmergenceWorkTests
{
    private static EmergenceRef Quote(string text, int paragraph) => new() { MaterialId = "m", MaterialTitle = "客服问题整理", Paragraph = paragraph, Quote = text };

    private static EmergenceWork Work(string kind) => new()
    {
        Id = "w", Kind = kind, NodeId = "n", Title = "两问选套餐", Description = "先问人数，再指给一个套餐。", Task = "做一张一屏的选择页", Audience = "第一次来看套餐的客户",
        Unknown = "三个人但不审稿的推荐哪个",
        Notes = { new EmergenceNote { Kind = EmergenceNoteKind.Must, Text = "手机上十秒看完" }, new EmergenceNote { Kind = EmergenceNoteKind.Limit, Text = "不改现有页面" } },
        Refs = { Quote("131 次问的是同一句", 1), Quote("58 人接着问该买哪个", 2) },
    };

    // ── 交出去 ──

    [Theory]
    [InlineData(EmergenceWorkKind.Video, "短片", "成片")]
    [InlineData(EmergenceWorkKind.Poster, "竖版海报", "画面")]
    public void Every_outlet_already_knows_what_for_whom_and_the_limits(string kind, string what, string noun)
    {
        var work = Work(kind);
        var request = EmergenceHandoff.Request(work);
        if (kind != EmergenceWorkKind.Poster) request.ShouldContain(work.Title);
        foreach (var part in new[] { what, work.Audience, "要求：手机上十秒看完", "限制：不改现有页面" }) request.ShouldContain(part);
        foreach (var secret in new[] { work.Unknown!, work.Task, "客服问题整理", "第 1 段", "131 次" }) request.ShouldNotContain(secret);
        var sent = EmergenceHandoff.Instruction(work, request);
        sent.ShouldContain($"{noun}不要对这件事下结论");
        EmergenceHandoff.Visible(sent).ShouldBe(request);
        (request.Length + EmergenceHandoff.Guard(work).Length).ShouldBeLessThan(EmergenceHandoff.MaxRequestCharacters);
    }

    [Theory]
    [InlineData(EmergenceWorkKind.Web)]
    [InlineData(EmergenceWorkKind.Video)]
    [InlineData(EmergenceWorkKind.Poster)]
    public void Notes_decide_the_wording_even_when_the_source_says_otherwise(string kind)
    {
        var work = Work(kind);
        work.Notes.Add(new EmergenceNote { Kind = EmergenceNoteKind.Limit, Text = "看不懂审阅，要写成同事帮你看稿提意见" });
        var sent = EmergenceHandoff.Request(work) + (kind == EmergenceWorkKind.Poster ? EmergenceHandoff.PosterFacts(work.Refs) : string.Empty);
        sent.ShouldContain("同事帮你看稿提意见");
        sent.ShouldContain("怎么换的，以它为准");
        sent.ShouldContain("意思和数字不变");
        sent.ShouldNotContain("说法只用", Case.Sensitive, "和要求打架的话不再出现"); sent.ShouldNotContain("只能用这里的数字和说法");
    }

    [Fact]
    public void Decks_are_no_longer_made_but_finished_ones_still_open()
    {
        EmergenceWorkKind.CanMake(EmergenceWorkKind.Deck).ShouldBeFalse();
        EmergenceWorkView At(string kind, string id, string? site) => new(id, "t", "n", kind, "标题", "done", "已做好", null, DateTime.UtcNow) { SiteId = site };
        EmergenceWorkService.Listed(new[] { At(EmergenceWorkKind.Deck, "好的", "s"), At(EmergenceWorkKind.Deck, "没做完", null), At(EmergenceWorkKind.Web, "网页", null) })
            .Select(x => x.Id).ShouldBe(new[] { "好的", "网页" }, "做演示的页面下线了，没做完的接不下去");
    }

    [Fact]
    public void Cover_prefers_posters_and_pages_over_films()
    {
        EmergenceWorkView At(string kind, int minute, string? image = null, bool page = false) => new(kind + minute, "t", "n", kind, "标题", "done", "已做好", null, new DateTime(2026, 12, 4, 10, minute, 0))
        { ImageUrl = image, Page = page ? new EmergencePage("s", "https://x.test", "index.html", null, "multi-file", false) : null };
        var film = At(EmergenceWorkKind.Video, 50, "film.jpg"); var web = At(EmergenceWorkKind.Web, 10, page: true); var deck = At(EmergenceWorkKind.Deck, 20, "deck.jpg"); var poster = At(EmergenceWorkKind.Poster, 5, "a.png");
        EmergenceWorkService.CoverFor(new[] { film, web, deck, poster })!.Id.ShouldBe(poster.Id);
        EmergenceWorkService.CoverFor(new[] { film, deck, web })!.Id.ShouldBe(web.Id, "网页没有封面图，用页面本身，也比短片先");
        EmergenceWorkService.CoverFor(new[] { film, deck })!.Id.ShouldBe(deck.Id);
        EmergenceWorkService.CoverFor(new[] { film, At(EmergenceWorkKind.Knowledge, 59) })!.Id.ShouldBe(film.Id);
        EmergenceWorkService.CoverFor(new[] { poster, At(EmergenceWorkKind.Poster, 8, "b.png") })!.ImageUrl.ShouldBe("b.png", "同一种用最近做的");
        EmergenceWorkService.CoverFor(new[] { At(EmergenceWorkKind.Knowledge, 1) }).ShouldBeNull();
    }

    [Fact]
    public void Poster_headline_is_written_for_the_reader_not_copied_from_the_direction()
    {
        var request = EmergenceHandoff.Request(Work(EmergenceWorkKind.Poster));
        request.ShouldNotContain("两问选套餐", Case.Sensitive, "方向名是自己人的说法");
        request.ShouldContain("读者看得懂的话，8 到 14 个字");
    }

    [Fact]
    public void Readers_in_the_unsettled_case_are_told_to_ask_first()
    {
        foreach (var kind in new[] { EmergenceWorkKind.Web, EmergenceWorkKind.Video })
        {
            var guard = EmergenceHandoff.Guard(Work(kind));
            guard.ShouldContain("先问一下再决定"); guard.ShouldContain("不要留空");
        }
        EmergenceHandoff.Guard(Work(EmergenceWorkKind.Poster)).ShouldNotContain("先问一下", Case.Sensitive, "海报上不写标题和事实以外的字");
        var settled = Work(EmergenceWorkKind.Web); settled.Unknown = null;
        EmergenceHandoff.Guard(settled).ShouldNotContain("先问一下", Case.Sensitive, "都弄清了就不提");
    }

    [Fact]
    public void Poster_facts_are_quotes_without_their_source()
    {
        var facts = EmergenceHandoff.PosterFacts(Work(EmergenceWorkKind.Poster).Refs);
        facts.ShouldContain("- 131 次问的是同一句");
        foreach (var secret in new[] { "客服问题整理", "第 1 段", "做一张一屏的选择页" }) facts.ShouldNotContain(secret);
        EmergenceHandoff.PosterFacts(Array.Empty<EmergenceRef>()).ShouldBeEmpty();
    }

    // ── 方案 ──

    private static EmergenceProbe Probe(string id, string state, DateTime? at = null) => new()
    {
        Id = id, NodeId = "n", State = state, Title = $"问题{id}", Text = "周末没人答", See = "翻上个月周末的咨询", Fix = "页面先给答案",
        Lens = new EmergenceLens { Title = "值守" }, CreatedAt = at ?? DateTime.UnixEpoch,
    };

    private static EmergenceHandoff.PlanHead Head(ReviewPlanHead? filled = null, int version = 1) => new(filled ?? new(), "小林", version, new DateTime(2026, 12, 4));
    private static string PlanOf(EmergenceWork work, EmergenceWork? trial = null, EmergenceHandoff.PlanHead? head = null, string? goal = "客户自己选不出", EmergenceRef[]? goalRefs = null, params EmergenceProbe[] probes) =>
        EmergenceHandoff.PlanBody(work, goal, work.Refs, probes, trial, Array.Empty<EmergenceHandoff.PlanCheck>(), head ?? Head(), goalRefs);

    [Fact]
    public void Plan_head_fills_what_is_known_and_says_the_rest_is_open()
    {
        var plan = PlanOf(Work(EmergenceWorkKind.Plan));
        foreach (var row in new[] { "| 文档名称 | 两问选套餐 |", "| 版本 | V1（2026-12-04） |", "| 作者 | 小林 |", "| 产品线/模块 | 待定 |", "| 迭代类型 | 待定 |", "| 审批人 | 待定 |", "**功能归属**：待定" }) plan.ShouldContain(row);
        plan = PlanOf(Work(EmergenceWorkKind.Plan), head: Head(new() { Product = "官网|套餐页", Iteration = "优化", Approver = " 老王 \n", Place = "价目表" }, 3));
        foreach (var row in new[] { "| 版本 | V3（", "| 产品线/模块 | 官网\\|套餐页 |", "| 迭代类型 | 优化 |", "| 审批人 | 老王 |", "**功能归属**：价目表" }) plan.ShouldContain(row);
        plan.ShouldNotContain("待定");
    }

    [Fact]
    public void Plan_purposes_are_three_lines_already_said_somewhere()
    {
        string[] Purposes(string plan) => plan.ReplaceLineEndings("\n").Split("## 项目目的\n\n")[1].Split("\n\n")[0].Split('\n');
        var work = Work(EmergenceWorkKind.Plan);
        Purposes(PlanOf(work, probes: Probe("甲", EmergenceProbeState.Open))).ShouldBe(new[] { "1. 解决的问题：客户自己选不出", "2. 帮到的人：第一次来看套餐的客户。先问人数，再指给一个套餐。", "3. 做的时候要避开：问题甲" });
        Purposes(PlanOf(work))[2].ShouldBe("3. 要先定下来：三个人但不审稿的推荐哪个");
        work.Unknown = null; work.Audience = string.Empty;
        Purposes(PlanOf(work, goalRefs: new[] { work.Refs[0] })).ShouldBe(new[] { "1. 解决的问题：客户自己选不出", "2. 现在的问题：131 次问的是同一句" });
        Purposes(PlanOf(work)).ShouldBe(new[] { "1. 解决的问题：客户自己选不出" }, Case.Sensitive, "目标不是从它来的，不算说明问题");
        // 走查里取到过的那一句：目标也引了它，可它只是产品介绍
        work.Audience = "还没选定套餐的买家"; work.Refs.Clear(); work.Refs.Add(Quote("基础套餐：供个人使用，包含内容整理和草稿导出。", 1));
        Purposes(PlanOf(work, goalRefs: new[] { work.Refs[0] })).Length.ShouldBe(2, "说不出问题的原文不拿来凑第三句");
    }

    [Fact]
    public void Plan_says_what_the_trial_found_once()
    {
        var work = Work(EmergenceWorkKind.Plan);
        PlanOf(work).ReplaceLineEndings("\n").ShouldContain("## 找人试过的结果\n\n还没试。");
        PlanOf(work, new EmergenceWork { Rows = { new() { Ask = "看得懂", Held = false, Finding = "没写回" } } }).ShouldContain("还没试。");
        var trial = new EmergenceWork { SettledAt = DateTime.UtcNow, Rows =
        {
            new() { Id = EmergenceTrialRow.UnknownId, Ask = "三个人推荐哪个", How = "去问能拍板的人", Held = true, Finding = "不审稿就买基础套餐" },
            new() { Id = "p", Ask = "按钮找得到", How = "找 5 位试用", Held = false, Finding = "两位没看到按钮" }, new() { Id = "read", Ask = "看得懂", How = "请他们复述", Held = true },
        } };
        work.Notes.AddRange(EmergenceTrials.NotesOf(trial));
        var plan = PlanOf(work, trial);
        plan.ShouldContain("- 弄清了，照这个做：不审稿就买基础套餐"); plan.ShouldContain("- 有问题，要避开：两位没看到按钮");
        foreach (var once in new[] { "不审稿就买基础套餐", "两位没看到按钮" }) plan.Split(once).Length.ShouldBe(2, $"「{once}」只写一遍");
        foreach (var how in new[] { "去问能拍板的人", "找 5 位试用", "请他们复述" }) plan.ShouldNotContain(how);
        plan.ShouldContain("- 要求：手机上十秒看完", Case.Sensitive, "别的要求还在");
        // 加上「试出来怎样」以前写回的：问句只写一遍
        var old = new EmergenceWork { SettledAt = DateTime.UtcNow, Rows = { new() { Ask = "多人共用怎么买", How = "问三位", Held = false } } };
        work.Notes.Add(new EmergenceNote { Kind = EmergenceNoteKind.Limit, Text = "试过有问题，要避开：多人共用怎么买" });
        PlanOf(work, old).Split("多人共用怎么买").Length.ShouldBe(2);
        PlanOf(work, new EmergenceWork { SettledAt = DateTime.UtcNow, Rows = { new() { Ask = "看得懂", Held = true } } }).ShouldContain("没有留下观察记录");
    }

    [Fact]
    public void Plan_version_goes_up_only_after_a_review_that_ran()
    {
        EmergenceHandoff.NextVersion(null).ShouldBe(1);
        EmergenceHandoff.NextVersion(new() { Status = ReviewStatuses.Done }).ShouldBe(2, "加上版本以前送的算第一版");
        EmergenceHandoff.NextVersion(new() { Status = ReviewStatuses.Done, EmergenceVersion = 2 }).ShouldBe(3);
        EmergenceHandoff.NextVersion(new() { Status = ReviewStatuses.Error, EmergenceVersion = 2 }).ShouldBe(2, "中途出错的没评成");
    }

    [Fact]
    public void Plan_puts_together_what_is_there_and_ticks_nothing_for_the_user()
    {
        var trial = new EmergenceWork { SettledAt = DateTime.UtcNow, Rows = { new() { Ask = "客户看得懂", How = "找 5 位试用", Held = false, Finding = "三位都点了最贵的" } } };
        var work = Work(EmergenceWorkKind.Plan);
        var plan = EmergenceHandoff.PlanBody(work, "客户自己选不出", work.Refs,
            new[] { Probe("甲", EmergenceProbeState.Open), Probe("乙", EmergenceProbeState.Firm), Probe("丙", EmergenceProbeState.Dropped), Probe("丁", EmergenceProbeState.Clear) }, trial,
            new[] { new EmergenceHandoff.PlanCheck("安全", "权限控制", "yes"), new("安全", "用户注销", "no"), new("数据", "旧数据", "gap"), new("业务", "短信费", null) }, Head());
        foreach (var part in new[] { "客户自己选不出", "> 131 次问的是同一句", work.Task, work.Audience, "- 限制：不改现有页面", "问题甲", "打算这样补：页面先给答案", "已经补上：页面先给答案", "- 有问题，要避开：三位都点了最贵的", work.Unknown! })
            plan.ShouldContain(part);
        foreach (var gone in new[] { "找 5 位试用", "问题丙", "问题丁", "客服问题整理", "第 1 段" }) plan.ShouldNotContain(gone);
        plan.ShouldContain("| 权限控制 | [√]是 [ ]否 | [√]是 [ ]否 |");
        plan.ShouldContain("| 用户注销 | [ ]是 [√]否 | [ ]是 [ ]否 |");
        plan.ShouldContain("| 旧数据 | [√]是 [ ]否 | [ ]是 [√]否 |");
        plan.ShouldContain("| 短信费 | [ ]是 [ ]否 | [ ]是 [ ]否 |", Case.Sensitive, "没勾的照实留空");
    }

    [Fact]
    public void Plan_without_probes_or_trial_has_no_empty_sections()
    {
        var work = Work(EmergenceWorkKind.Plan);
        work.Notes.Clear(); work.Unknown = null;
        var plan = EmergenceHandoff.PlanBody(work, null, work.Refs, Array.Empty<EmergenceProbe>(), new EmergenceWork { Rows = { new() { Ask = "还没试完", Held = true } } }, Array.Empty<EmergenceHandoff.PlanCheck>(), Head());
        foreach (var title in new[] { "要解决的问题", "一直要守的", "想过会出什么问题", "还不确定的", "检查清单" }) plan.ShouldNotContain(title);
    }

    // ── 状态读各自的任务 ──

    private static DesignArtifactRun Run(string id, string status, int minute, bool trial = false) => new()
    { Id = id, Status = status, CreatedAt = DateTime.UnixEpoch.AddMinutes(minute), QuickCreation = new QuickCreationInput { Trial = trial } };

    [Fact]
    public void A_failed_second_version_does_not_hide_the_finished_first_one()
    {
        EmergenceWorkService.Latest(new[] { Run("好的", RunStatuses.Done, 1), Run("没改成", RunStatuses.Error, 2) }).Id.ShouldBe("好的");
        EmergenceWorkService.Latest(new[] { Run("好的", RunStatuses.Done, 1), Run("正在改", RunStatuses.Running, 2) }).Id.ShouldBe("正在改");
        EmergenceWorkService.Latest(new[] { Run("失败", RunStatuses.Error, 1), Run("重试", RunStatuses.Queued, 2) }).Id.ShouldBe("重试");
        EmergenceWorkService.Latest(new[] { Run("试看", RunStatuses.Done, 1, trial: true), Run("续做失败", RunStatuses.Error, 2) }).Id.ShouldBe("续做失败", "试看不是成片，续做没成要说出来");
    }

    [Fact]
    public void States_are_read_from_each_agents_own_record()
    {
        EmergenceWorkService.MadeState(RunStatuses.Done, 100, true).State.ShouldBe("review", "试看要等用户确认");
        EmergenceWorkService.MadeState(RunStatuses.Done, 100, false).State.ShouldBe("done");
        EmergenceWorkService.MadeState(null, 0, false).State.ShouldBe("draft");
        EmergenceWorkService.PosterState(true, true, true, ImageGenRunStatus.Running, true).State.ShouldBe("running");
        EmergenceWorkService.PosterState(true, false, true, ImageGenRunStatus.Failed, true).State.ShouldBe("done", "后来一张没画成，画好的还在");
        EmergenceWorkService.PosterState(true, false, false, ImageGenRunStatus.Completed, true).State.ShouldBe("gone", "画好的图被删了");
        EmergenceWorkService.PosterState(false, false, false, null, false).State.ShouldBe("gone");
        EmergenceWorkService.PosterState(true, false, false, ImageGenRunStatus.Failed, false).State.ShouldBe("failed");
        EmergenceWorkService.PlanState(ReviewStatuses.Done, 86, true).ShouldBe(("done", "评审通过，86 分"));
        EmergenceWorkService.PlanState(ReviewStatuses.Done, 64, false).ShouldBe(("review", "评审没通过，64 分"), "没通过还要改了再送，不能显示成做好了");
        EmergenceWorkService.PlanState(ReviewStatuses.Error, null, null).State.ShouldBe("failed");
        EmergenceWorkService.PlanState(null, null, null).State.ShouldBe("draft");
    }

    [Fact]
    public void Poster_facts_are_skipped_only_when_redrawing_its_own_image()
    {
        var drawn = new[] { new ImageAsset { Sha256 = "AA", OriginalSha256 = "bb", Url = "https://x/shown.png", OriginalUrl = "https://x/raw.png" } };
        EmergenceWorkService.ContinuesDrawing(new[] { "aa" }, drawn).ShouldBeTrue();
        EmergenceWorkService.ContinuesDrawing(new[] { "用户传的", "bb" }, drawn).ShouldBeTrue("拿着画好的图，再配一张参考");
        EmergenceWorkService.ContinuesDrawing(new[] { null, "", "https://x/raw.png" }, drawn).ShouldBeTrue();
        EmergenceWorkService.ContinuesDrawing(new[] { "品牌图" }, drawn).ShouldBeFalse("用户自己传的图里没有这些事实");
        EmergenceWorkService.ContinuesDrawing(new[] { "品牌图", "", null }, Array.Empty<ImageAsset>()).ShouldBeFalse("第一次画就放了一张品牌图");
    }

    // ── 试一次 ──

    private static readonly EmergenceNode Node = new() { Id = "n", Title = "两问选套餐", Audience = "第一次来看套餐的客户", Unknown = "三个人但不审稿的推荐哪个" };

    [Fact]
    public void Trial_lists_the_weak_spots_with_unsettled_ones_first()
    {
        var rows = EmergenceTrials.Rows(Node, new[] { Probe("固", EmergenceProbeState.Firm), Probe("开", EmergenceProbeState.Open, DateTime.UnixEpoch.AddDays(1)), Probe("清", EmergenceProbeState.Clear), Probe("长", EmergenceProbeState.Grown) });
        rows.Select(x => x.Ask).ShouldBe(new[] { Node.Unknown, "问题开", "问题固", "第一次来看套餐的客户用得明白" });
        rows.ShouldAllBe(x => x.How.Length > 0 && x.From.Length > 0 && x.Held == null);
        EmergenceTrials.Rows(Node, Enumerable.Range(0, 9).Select(i => Probe(i.ToString(), EmergenceProbeState.Open))).Count.ShouldBe(EmergenceTrials.MaxRows);
        EmergenceTrials.Rows(new EmergenceNode { Id = "旧" }, Array.Empty<EmergenceProbe>()).Single().Ask.ShouldBe("第一次看到它的人用得明白");
    }

    [Fact]
    public void Half_done_trial_is_kept_and_only_failures_become_limits()
    {
        var work = new EmergenceWork { Kind = EmergenceWorkKind.Trial, Rows = EmergenceTrials.Rows(Node, new[] { Probe("甲", EmergenceProbeState.Open) }) };
        EmergenceTrials.Started(work).ShouldBeFalse();
        EmergenceTrials.StateOf(work).Label.ShouldBe("3 件事等你去试");
        work.Rows[0].Held = false;
        EmergenceTrials.StateOf(work).Label.ShouldBe("还有 3 件没写结果", "有问题却没写试出来怎样，不算写完");
        work.Rows[0].Finding = "  ";
        work.Rows[0].Open.ShouldBeTrue("空格不算写了");
        work.Rows[0].Finding = "两个人也会去买\n协作套餐";
        EmergenceTrials.Started(work).ShouldBeTrue("写过一件，要试的事就不再跟着方向变");
        EmergenceTrials.StateOf(work).ShouldBe(("draft", "还有 2 件没写结果"));
        work.Rows[1].Held = true; work.Rows[2].Held = true;
        EmergenceTrials.NotesOf(work).Select(x => (x.Kind, x.Text)).ShouldBe(new[] { (EmergenceNoteKind.Limit, "两个人也会去买 协作套餐") }, "限制就是写下的那句话，不是问句");
        work.Rows[0].Held = true;
        EmergenceTrials.NotesOf(work).Single().Kind.ShouldBe(EmergenceNoteKind.Must, "要先弄清的弄清了，答案是一条要求");
        work.Rows[0].Finding = null;
        work.Rows[0].Open.ShouldBeTrue("弄清了要写下答案是什么");
        work.Rows[1].Open.ShouldBeFalse("别的没问题就不用写");
        work.Rows[1].Finding = "点错时留下的";
        EmergenceTrials.NotesOf(work).ShouldBeEmpty();
        work.Rows[0].Held = false; work.Rows[0].Finding = "两个人也会去买协作套餐";
        work.SettledAt = DateTime.UtcNow;
        EmergenceTrials.StateOf(work).ShouldBe(("done", "试过，1 件有问题"));
    }

    [Fact]
    public void What_was_tried_is_no_longer_unknown_until_the_direction_changes()
    {
        var trial = new EmergenceWork { Rows = { new() { Ask = Node.Unknown!, Held = true } } };
        EmergenceTrials.StillUnknown(Node, trial).ShouldBe(Node.Unknown, "没写回以前还是不知道");
        trial.SettledAt = DateTime.UtcNow;
        EmergenceTrials.StillUnknown(Node, trial).ShouldBeNull();
        EmergenceTrials.StillUnknown(new EmergenceNode { Unknown = "换了一件事" }, trial).ShouldBe("换了一件事");
    }

    [Fact]
    public void Next_work_carries_what_the_trial_found()
    {
        var limit = new EmergenceNote { Kind = EmergenceNoteKind.Limit, Text = "试过有问题，要避开：只看一句话" };
        var trial = new EmergenceWork { SettledAt = DateTime.UtcNow, Rows = { new() { Ask = Node.Unknown!, Held = false } } };
        var web = EmergenceWorkService.Freeze(new EmergenceWork { Kind = EmergenceWorkKind.Web }, new(Node, "目标", new() { limit }, new(), trial));
        web.Notes.ShouldContain(limit);
        web.Unknown.ShouldBeNull();
        web.Rows.ShouldBeEmpty();
    }

    [Fact]
    public void Page_thumbnail_carries_what_the_hosting_list_needs()
    {
        var site = new HostedSite { Id = "s", SiteUrl = "https://x.test/a/index.html", EntryFile = "index.html", Files = { new HostedSiteFile { Path = "index.html", Size = 10 } } };
        EmergenceWorkService.PageOf(site).ShouldBe(new EmergencePage("s", "https://x.test/a/index.html", "index.html", null, HostedSiteContentShapes.SelfContainedHtml, false));
        site.Files.Add(new HostedSiteFile { Path = "app.js", Size = 10 });
        EmergenceWorkService.PageOf(site)!.ContentShape.ShouldBe(HostedSiteContentShapes.MultiFile, "带着别的文件的走直链");
        site.SiteUrl = string.Empty;
        EmergenceWorkService.PageOf(site).ShouldBeNull("打不开的不放，退回按种类分的底色和图标");
    }
}
