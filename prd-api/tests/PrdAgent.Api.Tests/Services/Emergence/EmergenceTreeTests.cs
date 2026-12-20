using System.Reflection;
using System.Security.Claims;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Middleware;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services.Emergence;

public class EmergenceTreeTests
{
    private static readonly EmergenceSources Sources = EmergenceSources.Plan(new[]
    { new LoadedMaterial(new EmergenceMaterial { Id = "a", Title = "客服问题" }, new[] { "一", "二", "三" }, EmergenceMaterialState.Ok) });

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task Replayed_launch_without_response_follows_only_the_accepted_fork()
    {
        await using var fixture = await RunMongoFixture.CreateAsync("emergence_fork");
        var db = fixture.Db;
        var fork = new EmergenceTree { OwnerId = "owner" };
        await db.EmergenceTrees.InsertOneAsync(fork);
        var launch = new EmergenceRun
        {
            TreeId = fork.Id, OwnerId = fork.OwnerId, Kind = EmergenceRunKind.Launch,
            TaskPermitId = Guid.NewGuid().ToString("N"), DeploymentSlug = DeploymentScope.Current,
        };
        await db.EmergenceRuns.InsertOneAsync(launch);
        var result = await ReplayLaunchAsync(db, launch.TaskPermitId, fork.OwnerId);
        result["data"]!["treeId"]!.GetValue<string>().ShouldBe(fork.Id);
        result["data"]!["run"]!["id"]!.GetValue<string>().ShouldBe(launch.Id);
        result["data"]!["run"]!["taskPermitId"].ShouldBeNull();
        (await ReplayLaunchAsync(db, launch.TaskPermitId, "another"))["success"]!.GetValue<bool>().ShouldBeFalse();
        (await ReplayLaunchAsync(db, Guid.NewGuid().ToString("N"), fork.OwnerId))["success"]!.GetValue<bool>().ShouldBeFalse();
        foreach (var unrelated in new[]
        {
            new EmergenceRun { DeploymentSlug = "other-preview", Kind = EmergenceRunKind.Launch },
            new EmergenceRun { DeploymentSlug = DeploymentScope.Current, Kind = EmergenceRunKind.Discuss },
        })
        {
            unrelated.TreeId = fork.Id;
            unrelated.OwnerId = fork.OwnerId;
            unrelated.TaskPermitId = Guid.NewGuid().ToString("N");
            await db.EmergenceRuns.InsertOneAsync(unrelated);
            (await ReplayLaunchAsync(db, unrelated.TaskPermitId, fork.OwnerId))["success"]!.GetValue<bool>().ShouldBeFalse();
        }
        await db.EmergenceTrees.DeleteOneAsync(t => t.Id == fork.Id);
        (await ReplayLaunchAsync(db, launch.TaskPermitId, fork.OwnerId))["success"]!.GetValue<bool>().ShouldBeFalse();
    }

    private static async Task<JsonNode> ReplayLaunchAsync(MongoDbContext db, string permitId, string actor)
    {
        var config = new ConfigurationBuilder().Build();
        using var services = new ServiceCollection().AddSingleton<IConfiguration>(config).AddSingleton(db).BuildServiceProvider();
        var http = new DefaultHttpContext { RequestServices = services };
        var action = new ControllerActionDescriptor
        {
            ControllerTypeInfo = typeof(EmergenceController).GetTypeInfo(), ActionName = nameof(EmergenceController.CreateRun),
            MethodInfo = typeof(EmergenceController).GetMethod(nameof(EmergenceController.CreateRun))!,
        };
        http.SetEndpoint(new Endpoint(_ => Task.CompletedTask, new EndpointMetadataCollection(action), action.ActionName));
        http.User = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim(ClaimTypes.NameIdentifier, actor) }, "test"));
        http.Request.Method = "POST";
        http.Request.Path = "/api/emergence/trees/original/runs";
        http.Request.ContentType = "application/json";
        http.Request.Headers["Idempotency-Key"] = "same-draft";
        http.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes("""{"kind":"launch","focus":"𠮷田。"}"""));
        http.Response.Body = new MemoryStream();
        var coordinator = new Mock<ITaskExecutionCoordinator>(MockBehavior.Strict);
        coordinator.Setup(c => c.RegisterAsync(It.IsAny<GatewayTaskPermitRecord>(), true, It.IsAny<CancellationToken>()))
            .ReturnsAsync((GatewayTaskPermitRecord permit, bool _, CancellationToken _) =>
            {
                permit.Id = permitId;
                return new TaskExecutionAdmission(permit, true, null);
            });
        var data = new LlmGatewayDataContext(Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
            ?? "mongodb://127.0.0.1:27017", db.Database.DatabaseNamespace.DatabaseName);
        var admission = new TaskAdmissionService(data, config, executions: coordinator.Object);
        await new TaskAdmissionMiddleware(_ => throw new InvalidOperationException("重复提交不得进入生成入口")).InvokeAsync(http, admission);
        http.Response.Headers["Idempotency-Replayed"].ToString().ShouldBe("true");
        var json = JsonNode.Parse(((MemoryStream)http.Response.Body).ToArray())!;
        http.Response.StatusCode.ShouldBe(json["success"]!.GetValue<bool>() ? 200 : 409);
        return json;
    }

    [Theory]
    [InlineData(40)]
    [InlineData(60)]
    [InlineData(200)]
    public void Clipped_text_can_round_trip_through_bson_when_a_character_straddles_the_limit(int limit)
    {
        var prefix = new string('方', limit - 1);
        var tree = new EmergenceTree { Focus = EmergencePrompts.Clip(prefix + "𠮷田。", limit) };
        var saved = BsonSerializer.Deserialize<EmergenceTree>(tree.ToBson());
        saved.Focus.ShouldBe(prefix + "…");
    }

    private static EmergenceTree StartAndReload(string? input, string kind = EmergenceRunKind.Launch, EmergenceTree? tree = null)
    {
        var run = new EmergenceRun { Kind = kind };
        var requestId = Guid.NewGuid().ToString("D");
        var update = EmergenceRunStore.StartUpdate(run, input, requestId);
        var args = new RenderArgs<EmergenceTree>(BsonSerializer.LookupSerializer<EmergenceTree>(), BsonSerializer.SerializerRegistry);
        var stored = (tree ?? new EmergenceTree()).ToBsonDocument();
        stored.Merge(update.Render(args)["$set"].AsBsonDocument, overwriteExistingElements: true);
        var loaded = BsonSerializer.Deserialize<EmergenceTree>(stored);
        loaded.ActiveRunId.ShouldBe(run.Id);
        loaded.ActiveRunReservedAt.ShouldBe(loaded.UpdatedAt);
        if (kind == EmergenceRunKind.Launch) loaded.LaunchRequestId.ShouldBe(requestId);
        return loaded;
    }

    [Fact]
    public void Editing_a_tree_does_not_extend_an_interrupted_start()
    {
        var tree = StartAndReload("写四项方案首页");
        var reserved = tree.UpdatedAt;
        EmergenceRunStore.HoldsSlot(tree, null, reserved.AddSeconds(1)).ShouldBeTrue();
        tree.UpdatedAt = reserved.AddMinutes(4);
        EmergenceRunStore.HoldsSlot(tree, null, reserved.AddMinutes(5)).ShouldBeTrue();
        var later = reserved.AddMinutes(5).AddSeconds(1);
        EmergenceRunStore.HoldsSlot(tree, null, later).ShouldBeFalse();
        var running = new EmergenceRun { Id = tree.ActiveRunId!, Status = RunStatuses.Running, HeartbeatAt = later };
        EmergenceRunStore.HoldsSlot(tree, running, later).ShouldBeTrue();
        running.Status = RunStatuses.Done;
        EmergenceRunStore.HoldsSlot(tree, running, reserved.AddSeconds(2)).ShouldBeFalse();
        tree.ActiveRunReservedAt = null;
        EmergenceRunStore.HoldsSlot(tree, null, later).ShouldBeFalse();
    }

    [Fact]
    public void Same_preview_does_not_merge_two_inputs_or_expose_their_tails()
    {
        var prefix = new string('方', 199);
        var first = StartAndReload(prefix + "𠮷田。");
        var later = StartAndReload(prefix + "𠮷田。再看一次，统一四项写法。");
        first.Focus.ShouldBe(prefix + "…");
        later.Focus.ShouldBe(first.Focus);
        first.GenerationFocus.ShouldBe(prefix + "𠮷田。");
        later.GenerationFocus.ShouldBe(prefix + "𠮷田。再看一次，统一四项写法。");
        EmergencePrompts.LaunchRequest(first, [], [], 3).ShouldNotBe(EmergencePrompts.LaunchRequest(later, [], [], 3));
        var dto = System.Text.Json.JsonSerializer.SerializeToNode(later)!.AsObject();
        dto[nameof(EmergenceTree.Focus)]!.GetValue<string>().ShouldBe(first.Focus);
        dto.ContainsKey(nameof(EmergenceTree.OriginalFocus)).ShouldBeFalse();
        dto.ContainsKey(nameof(EmergenceTree.GenerationFocus)).ShouldBeFalse();
        dto.ContainsKey(nameof(EmergenceTree.LaunchRequestId)).ShouldBeFalse();
        dto.ContainsKey(nameof(EmergenceTree.ActiveRunReservedAt)).ShouldBeFalse();
        var after = StartAndReload("不能覆盖目标", EmergenceRunKind.Explore, later);
        after.GenerationFocus.ShouldBe(later.GenerationFocus);
        after.LaunchRequestId.ShouldBe(later.LaunchRequestId);
    }

    [Fact]
    public void Missing_input_preserves_old_goals_and_empty_input_clears_them()
    {
        var legacy = BsonSerializer.Deserialize<EmergenceTree>(new BsonDocument("Focus", "旧目标"));
        StartAndReload(null, tree: legacy).GenerationFocus.ShouldBe("旧目标");
        var current = StartAndReload("新目标");
        StartAndReload(null, tree: current).GenerationFocus.ShouldBe("新目标");
        var blank = StartAndReload("", tree: current);
        blank.Focus.ShouldBeEmpty();
        blank.GenerationFocus.ShouldBeEmpty();
        EmergencePrompts.LaunchRequest(blank, [], [], 3).ShouldNotContain("我要做的事");
    }

    [Fact]
    public void Launch_and_every_branch_turn_receive_the_exact_same_original_once()
    {
        var goal = "  写四项方案首页，怎么写？\n".PadRight(199, '方') + "𠮷田。\n" + new string('案', 1800) + "结尾𠮷田。\n  ";
        var saved = StartAndReload(goal);
        saved.GenerationFocus.ShouldBe(goal);
        saved.Focus.ShouldNotBe(goal);
        var root = Node("s", EmergenceNodeType.Seed);
        root.Title = EmergencePrompts.Clip(goal.Trim(), 60);
        var first = Node("a", EmergenceNodeType.Capability, "s");
        var next = Node("b", EmergenceNodeType.Capability, "a");
        next.RunId = "continue";
        var answer = Node("c", EmergenceNodeType.Capability, "b");
        answer.Wish = "怎么写？";
        answer.RunId = "ask";
        var nodes = new[] { root, first, next, answer };
        foreach (var count in new[] { 3, 1 })
        {
            var launch = EmergencePrompts.LaunchRequest(saved, Array.Empty<string>(), Array.Empty<string>(), count);
            launch.ShouldStartWith($"我要做的事：{goal}{Environment.NewLine}");
            launch.Split(goal).Length.ShouldBe(2);
        }
        foreach (var selected in new[] { first, next, answer })
        {
            var history = EmergencePrompts.BranchHistory(nodes, selected, saved, Sources);
            history.First().ShouldBe(("user", $"目标：{goal}"));
            history.Count(x => x.Content.Contains(goal)).ShouldBe(1);
        }
        EmergencePrompts.BranchHistory(nodes, answer, saved, Sources).Where(x => x.Role == "user")
            .Select(x => x.Content).ShouldBe(new[] { $"目标：{goal}", "操作：继续探索", "追问：怎么写？" });
        EmergencePrompts.Describe(root, "要追问的目标", goal: EmergenceTreeRules.CurrentGoal(root, saved.GenerationFocus))
            .ShouldBe($"要追问的目标：{goal}{Environment.NewLine}");
        EmergenceTreeRules.Retarget(root, "换成另一个目标", null);
        EmergencePrompts.BranchHistory(nodes, answer, saved, Sources).First().Content.ShouldBe("目标：换成另一个目标");
    }

    [Fact]
    public void Clipping_preserves_complete_characters_and_the_existing_utf16_budget()
    {
        var full = new string('方', 198) + "𠮷";
        EmergencePrompts.Clip(full, 200).ShouldBe(full);
        EmergencePrompts.Clip(full + "田", 200).ShouldBe(full + "…");
        EmergencePrompts.Clip("𠮷田，甲", 4).ShouldBe("𠮷田，…");
        EmergencePrompts.Clip("𠮷田", 1).ShouldBe("…");
        EmergencePrompts.Clip("𠮷田", 0).ShouldBe("…");
    }

    // ── 一边写一边落位 ──

    [Fact]
    public void Objects_come_out_as_soon_as_they_close()
    {
        var stream = new EmergenceObjectStream();
        stream.Append("```json\n{\"type\":\"origin\",\"title\":\"原").ShouldBeEmpty();
        stream.Draft().Title.ShouldBe("原");
        stream.Append("点\",\"refs\":[\"M1-1\"]}\n{\"ti").Single()["title"]!.ToString().ShouldBe("原点");
        stream.Append("tle\":\"方向 {一}\",\"description\":\"带\\\"引号\\\"和 } 括号").ShouldBeEmpty();
        stream.Draft().ShouldBe(("方向 {一}", "带\"引号\"和 } 括号"));
        stream.Append("\"}").Single()["title"]!.ToString().ShouldBe("方向 {一}");
        stream.Draft().ShouldBe((null, null));
    }

    [Theory]
    [InlineData("[{\"title\":\"甲\"},{\"title\":\"乙\"}]")]
    [InlineData("好的，\"这是结果：\n{\"title\":\"甲\"}\n{\"title\":\"乙\"}")]
    [InlineData("{\"directions\":[{\"title\":\"甲\",},{\"title\":\"乙\"}]}")]
    public void Any_wrapping_gives_the_same_objects(string text)
    {
        var stream = new EmergenceObjectStream();
        text.SelectMany(c => stream.Append(c.ToString())).Select(x => x["title"]!.ToString()).ShouldBe(new[] { "甲", "乙" });
    }

    // ── 方向必须有依据 ──

    [Fact]
    public void Direction_without_a_real_reference_is_not_a_direction()
    {
        EmergenceTreeRules.ReadDirection(Json("{\"title\":\"凭空\",\"refs\":[\"M1-9\"]}"), Sources).ShouldBeNull();
        EmergenceTreeRules.ReadDirection(Json("{\"title\":\"没写\"}"), Sources).ShouldBeNull();
        var node = EmergenceTreeRules.ReadDirection(Json("{\"title\":\"两问选套餐\",\"description\":\"先问再推荐\",\"audience\":\"客户\",\"refs\":[\"M1-2\",\"M7-1\",\"[M1-3]\"],\"valueScore\":\"9\",\"difficultyScore\":2.4}"), Sources)!;
        node.Refs.Select(x => x.Paragraph).ShouldBe(new[] { 2, 3 });
        node.Task.ShouldBe("先问再推荐", "没写做什么时用说明顶上");
        (node.ValueScore, node.DifficultyScore).ShouldBe((5, 2));
        node.GroundingContent.ShouldBe("二\n三", "旧的导出和展示仍能读到依据");
    }

    [Fact]
    public void Explore_answers_the_current_question_and_preserves_other_requirements()
    {
        var legacy = new EmergenceNote { Kind = EmergenceNoteKind.Must, Text = "怎么写?" };
        var limit = new EmergenceNote { Kind = EmergenceNoteKind.Limit, Text = "一页内写完" };
        var selected = new EmergenceNode { Title = "用四张卡片介绍方案" };
        var question = EmergencePrompts.BranchQuestion(selected, "怎么写？", null, new[] { legacy, limit });

        question.ShouldEndWith("针对卡片：用四张卡片介绍方案\n本轮追问：怎么写？");
        question.ShouldContain("限制：一页内写完");
        question.ShouldNotContain("要求：怎么写?");
        legacy.Text.ShouldBe("怎么写?");
        EmergencePrompts.BranchQuestion(selected, "怎么写？", EmergenceNoteKind.Must, new[] { legacy })
            .ShouldContain("要求：怎么写?");
    }

    [Fact]
    public void Continue_and_follow_up_share_the_goal_and_preserve_the_selection_within_each_round()
    {
        var seed = Node("s", EmergenceNodeType.Seed);
        var goal = new string('文', 60) + "只写四项方案首页";
        seed.Title = EmergencePrompts.Clip(goal, 60);
        var root = Node("a", EmergenceNodeType.Capability, "s");
        root.Title = "四张卡片";
        var draft = Node("d", EmergenceNodeType.Capability, "a");
        draft.Title = "简洁版";
        draft.Wish = "怎么写？";
        draft.RunId = "ask";
        var first = Node("one", EmergenceNodeType.Capability, "d");
        var second = Node("two", EmergenceNodeType.Capability, "d");
        first.Title = "极简首页";
        second.Title = "引导式首页";
        first.RunId = second.RunId = "continue";
        var other = Node("other", EmergenceNodeType.Capability, "d");
        other.RunId = "another";
        other.Title = "另外一次探索";

        EmergencePrompts.BranchQuestion(draft, null, null, Array.Empty<EmergenceNote>())
            .ShouldBe("针对卡片：简洁版\n本轮操作：继续探索");
        var history = EmergencePrompts.BranchHistory(new[] { seed, root, draft, first, other, second }, first, new EmergenceTree { Focus = goal }, Sources);
        history.Where(x => x.Role == "user").Select(x => x.Content)
            .ShouldBe(new[] { $"目标：{goal}", "追问：怎么写？", "操作：继续探索" });
        history.Last().Content.ReplaceLineEndings("\n").ShouldBe("当前选中：极简首页\n同轮结果：引导式首页\n");
        EmergencePrompts.BranchQuestion(first, "怎么写？", null, Array.Empty<EmergenceNote>())
            .ShouldBe("针对卡片：极简首页\n本轮追问：怎么写？");
    }

    [Fact]
    public void Retargeting_uses_the_current_goal_and_only_a_still_readable_source()
    {
        var seed = Node("s", EmergenceNodeType.Seed);
        var child = Node("a", EmergenceNodeType.Capability, "s");
        var nodes = new[] { seed, child };
        EmergenceTreeRules.Retarget(seed, "新目标", Sources.Resolve("M1-2"));
        EmergencePrompts.BranchHistory(nodes, child, new EmergenceTree { Focus = "旧目标" }, Sources).First().Content.ShouldBe("目标：新目标\n依据：M1-2");
        var changed = EmergenceSources.Plan(Array.Empty<LoadedMaterial>());
        EmergencePrompts.BranchHistory(nodes, child, new EmergenceTree { Focus = "旧目标" }, changed).First().Content.ShouldBe("目标：新目标");
    }

    [Fact]
    public void Repeated_question_follows_only_the_selected_branch_and_replays_its_whole_answer_in_order()
    {
        const string goal = "写四项方案首页，怎么写？";
        var seed = Node("s", EmergenceNodeType.Seed);
        seed.Title = goal;
        var root = Node("a", EmergenceNodeType.Capability, "s");
        root.Title = "统一四项方案的写法";
        root.Description = "让读者一眼看懂每项方案解决什么问题";
        root.RunId = "launch";
        var other = Node("b", EmergenceNodeType.Capability, "s");
        other.RunId = "launch";
        other.Title = "其他方向";
        var first = Answer("四项方案统一用五栏", "a", "one");
        first.Task = "第五栏写操作按钮";
        var second = Answer("用项目管理示范五栏写法", "a", "one");
        var nodes = new[] { seed, root, other, Answer("同题另一次回答", "a", "old"),
            first, Answer("其他分支", "b", "one"), second, Answer("未选路径的下一级", second.Id, "two") };

        var history = EmergencePrompts.BranchHistory(nodes, first, new EmergenceTree { Focus = goal }, Sources);
        history.Select(x => x.Role).ShouldBe(new[] { "user", "assistant", "user", "assistant" });
        history[0].Content.ShouldBe($"目标：{goal}");
        history[1].Content.ShouldContain(root.Description);
        history[1].Content.ShouldNotContain(other.Title);
        history[2].Content.ShouldBe("追问：怎么写？");
        var cards = history[3].Content;
        cards.ShouldContain($"当前选中：{first.Title}");
        cards.ShouldContain(first.Task);
        cards.ShouldContain($"同轮结果：{second.Title}");
        cards.ShouldNotContain("其他分支");
        cards.ShouldNotContain("同题另一次回答");
        cards.ShouldNotContain("未选路径");
        var reverseChoice = EmergencePrompts.BranchHistory(nodes, second, new EmergenceTree { Focus = goal }, Sources).Last().Content;
        reverseChoice.ShouldContain($"同轮结果：{first.Title}");
        reverseChoice.ShouldContain($"当前选中：{second.Title}");
        reverseChoice.IndexOf(first.Title, StringComparison.Ordinal).ShouldBeLessThan(reverseChoice.IndexOf(second.Title, StringComparison.Ordinal));
        var system = EmergencePrompts.Grow("真实材料", EmergencePrompts.AnswerInBranch, answering: true);
        system.ShouldContain("真实材料");
        system.ShouldContain("refs");
        system.ShouldNotContain("怎么写");
        system.ShouldNotContain("提纲");
        system.ShouldNotContain("模板");

        static EmergenceNode Answer(string title, string parent, string run) => new()
        {
            Title = title, ParentId = parent, RunId = run, Wish = "怎么写？"
        };
    }

    [Theory]
    [InlineData(EmergenceDrive.Idea, "想法")]
    [InlineData(EmergenceDrive.Spark, "点子")]
    public void Origin_and_creation_inputs_keep_their_intent_in_a_follow_up(string drive, string label)
    {
        var seed = Node("s", EmergenceNodeType.Seed);
        seed.Title = "给首页换一种写法";
        seed.Drive = drive;
        var root = Node("a", EmergenceNodeType.Capability, "s");
        root.Wish = "从用户场景出发";
        var dream = Node("d", EmergenceNodeType.Fantasy, "a");
        var other = Node("o", EmergenceNodeType.Fantasy, "a");
        dream.Wish = other.Wish = "试试互动演示";
        dream.RunId = other.RunId = "dream";
        other.Title = "未选的设想";

        var history = EmergencePrompts.BranchHistory(new[] { seed, root, dream, other }, dream, new EmergenceTree(), Sources);
        history.Where(x => x.Role == "user").Select(x => x.Content).ShouldBe(
            new[] { $"{label}：给首页换一种写法", "新增方向：从用户场景出发", "放开了想：试试互动演示" });
        history.Last().Content.ShouldNotContain(other.Title);
    }

    [Fact]
    public void Merged_paths_keep_shared_history_once_and_never_group_legacy_answers_by_question_alone()
    {
        var shared = Node("s", EmergenceNodeType.Capability, "missing", "merged");
        var left = Node("l", EmergenceNodeType.Capability, "s");
        left.ParentIds.Clear();
        left.Wish = "怎么写？";
        var right = Node("r", EmergenceNodeType.Capability, "s");
        var other = Node("no", EmergenceNodeType.Capability, "s");
        other.Wish = left.Wish;
        var merged = Node("merged", EmergenceNodeType.Combination, "l", "r");
        var nodes = new[] { shared, left, right, other, merged };
        foreach (var n in nodes) n.Title = n.Id;
        var history = EmergencePrompts.BranchHistory(nodes, merged, new EmergenceTree(), Sources);
        history.Where(x => x.Role == "assistant").Select(x => x.Content.Trim()).ShouldBe(
            new[] { "选中方向：s", "选中方向：l", "选中方向：r", "当前选中：merged" });
    }

    [Fact]
    public void Complete_follow_up_answers_survive_storage_and_the_next_question()
    {
        const string finalSection = "第四项：明确本版不做什么。";
        var completeAnswer = new string('文', EmergencePrompts.BranchAnswerTextLimit - finalSection.Length) + finalSection;
        var item = new JsonObject
        {
            ["title"] = "方案提纲", ["description"] = completeAnswer, ["task"] = completeAnswer, ["refs"] = new JsonArray("M1-1"),
        };

        var answer = EmergenceTreeRules.ReadDirection(item, Sources, answering: true)!;
        answer.Description.ShouldBe(completeAnswer);
        answer.Task.ShouldBe(completeAnswer);
        EmergencePrompts.BranchHistory(new[] { answer }, answer, new EmergenceTree(), Sources).Single().Content.ShouldContain(finalSection);
        EmergenceTreeRules.ReadDirection(item, Sources)!.Description.ShouldNotContain(finalSection);

        item["task"] = completeAnswer + "尾";
        EmergenceTreeRules.ReadDirection(item, Sources, answering: true).ShouldBeNull();
        item["task"] = completeAnswer;
        item["description"] = completeAnswer + "尾";
        EmergenceTreeRules.ReadDirection(item, Sources, answering: true).ShouldBeNull();
    }

    // ── 老数据 ──

    [Fact]
    public void Old_tree_keeps_its_shape()
    {
        var seed = Node("s", EmergenceNodeType.Seed);
        var a = Node("a", EmergenceNodeType.Capability, "s"); var b = Node("b", EmergenceNodeType.Capability, "s"); var c = Node("c", EmergenceNodeType.Capability, "s");
        var kid = Node("k", EmergenceNodeType.Capability, "a");
        var combo = Node("x", EmergenceNodeType.Combination, "a", "b");
        var all = new List<EmergenceNode> { seed, a, b, c, kid, combo };
        EmergenceTreeRules.Origin(all).ShouldBe(seed);
        EmergenceTreeRules.Roots(all).ShouldBe(new[] { a, b, c });
        EmergenceTreeRules.OpenPairs(all).ShouldBe(new[] { (b, c) });
        EmergenceTreeRules.HasDirections(new[] { seed }).ShouldBeFalse("只有种子的旧树还能接着涌现");
        EmergenceTreeRules.Roots(new[] { a, Node("free", EmergenceNodeType.Capability) }).Select(x => x.Id).ShouldBe(new[] { "free" });
    }

    [Fact]
    public void Faces_are_not_shared_until_they_run_out_and_lilac_stays_free()
    {
        var nodes = new List<EmergenceNode>();
        for (var i = 0; i < 7; i++) nodes.Add(new EmergenceNode { Face = EmergenceTreeRules.NextFace(nodes) });
        nodes.Select(x => x.Face!.Value).ShouldBe(new[] { 0, 1, 2, 4, 5, 6, 7 });
        EmergenceTreeRules.NextFace(nodes).ShouldNotBe(3);
    }

    // ── 交代不进正文 ──

    private static EmergenceWork Work(bool withRefs = true) => new()
    {
        Title = "两问选套餐", Description = "先问两个问题再推荐", Task = "做一页两问选套餐", Audience = "正在比较套餐的客户", Unknown = "能不能同时编辑没有写",
        Refs = withRefs ? new() { EmergenceSources.ToRef(Sources.Items[0].Source, 2), EmergenceSources.ToRef(Sources.Items[0].Source, 3) } : new(),
        LegacyGrounding = withRefs ? null : "源自种子文档",
    };

    [Fact]
    public void Brief_goes_into_the_request_and_material_is_only_quotes()
    {
        var work = Work();
        var material = EmergenceHandoff.Material(work, work.Refs);
        material.Content.ShouldBe("二\n\n三");
        foreach (var secret in new[] { work.Task, work.Audience, work.Unknown!, "客服问题", "第 2 段" })
            material.Content.ShouldNotContain(secret);

        var request = EmergenceHandoff.Request(work);
        request.ShouldContain(work.Task); request.ShouldContain("给正在比较套餐的客户看。");
        request.ShouldNotContain(work.Unknown!, Case.Sensitive, "还不知道的事不放进用户看得到、会被复述的要求里");
        var instruction = EmergenceHandoff.Instruction(work, request + "\n标题要大");
        instruction.ShouldContain(work.Unknown!);
        EmergenceHandoff.Visible(instruction).ShouldBe(request + "\n标题要大", "用户看到的仍是自己写的要求");
        EmergenceHandoff.Instruction(work, instruction).ShouldBe(instruction, "重试时不会越加越长");
    }

    [Fact]
    public void Material_carries_the_whole_cited_article_not_just_the_quotes()
    {
        var work = Work();
        var loaded = new[] { Sources.Items[0].Source };
        EmergenceHandoff.Material(work, work.Refs, loaded).Content.ShouldBe("一\n\n二\n\n三", "放得下就整篇带上，只带两句做出来的页面只有几行");

        var system = loaded[0] with { Material = new EmergenceMaterial { Id = "a", Title = "客服问题", Kind = EmergenceMaterialKind.System } };
        EmergenceHandoff.Body(work.Refs, new[] { system }).ShouldBe("二\n\n三", "系统能力是菜单清单，只带引用");
        var denied = new LoadedMaterial(new EmergenceMaterial { Id = "a" }, Array.Empty<string>(), EmergenceMaterialState.Denied);
        EmergenceHandoff.Body(work.Refs, new[] { denied }).ShouldBe("二\n\n三");

        var paragraphs = Enumerable.Range(1, 40).Select(i => $"第{i}段" + new string('字', 1000)).ToArray();
        var big = new LoadedMaterial(new EmergenceMaterial { Id = "b", Title = "长文" }, paragraphs, EmergenceMaterialState.Ok);
        var body = EmergenceHandoff.Body(new[] { EmergenceSources.ToRef(big, 20) }, new[] { big });
        body.ShouldStartWith("第17段");
        body.ShouldEndWith(paragraphs[22]);
        body.ShouldNotContain("第16段");
        body.ShouldNotContain("第24段");

        var two = EmergenceHandoff.Body(new[] { EmergenceSources.ToRef(big, 5), EmergenceSources.ToRef(big, 30) }, new[] { big });
        two.ShouldContain("\n\n……\n\n第27段", customMessage: "中间省掉的地方写省略号");
        two.Length.ShouldBeLessThanOrEqualTo(EmergenceHandoff.MaterialCharacters);
    }

    [Fact]
    public void Handed_off_material_stops_before_a_split_character_without_adding_an_ellipsis()
    {
        var prefix = new string('文', EmergenceHandoff.MaterialCharacters - 1);
        var refs = new[] { new EmergenceRef { MaterialId = "m", Quote = prefix + "𠮷田" } };
        var body = EmergenceHandoff.Body(refs, Array.Empty<LoadedMaterial>());
        body.Length.ShouldBe(prefix.Length);
        body.ShouldBe(prefix);
    }

    [Fact]
    public void Entry_body_has_no_brief_and_old_grounding_is_named_as_such()
    {
        var work = Work();
        var body = EmergenceHandoff.EntryBody(work);
        body.ShouldStartWith($"# {work.Title}");
        body.ShouldContain("> 二");
        foreach (var secret in new[] { work.Task, work.Audience, work.Unknown!, "客服问题" }) body.ShouldNotContain(secret);
        EmergenceHandoff.EntryBody(Work(withRefs: false)).ShouldContain("来自方向说明，不是逐段核对过的原文");
    }

    [Fact]
    public void Same_direction_and_kind_is_one_work()
    {
        EmergenceHandoff.WorkId("n1", "web").ShouldBe(EmergenceHandoff.WorkId("n1", "web"));
        new[] { EmergenceHandoff.WorkId("n1", "web"), EmergenceHandoff.WorkId("n1", "knowledge"), EmergenceHandoff.WorkId("n2", "web") }.Distinct().Count().ShouldBe(3);
    }

    [Fact]
    public void Web_state_is_read_from_its_run()
    {
        EmergenceWorkService.WebState(null, 0, false, false).State.ShouldBe("draft");
        EmergenceWorkService.WebState(RunStatuses.Running, 40, false, false).ShouldBe(("running", "生成中 40%"));
        EmergenceWorkService.WebState(RunStatuses.Done, 100, true, true).State.ShouldBe("done");
        EmergenceWorkService.WebState(RunStatuses.Done, 100, true, false).State.ShouldBe("gone", "网页被删了不能还说做好了");
        EmergenceWorkService.WebState(RunStatuses.Error, 60, false, false).State.ShouldBe("failed");
    }

    // ── 权限 ──

    [Fact]
    public void Quotes_disappear_with_the_permission()
    {
        var refs = new[] { new EmergenceRef { MaterialId = "a", Paragraph = 1, MaterialTitle = "甲", Quote = "原文甲" }, new EmergenceRef { MaterialId = "gone", Paragraph = 1, MaterialTitle = "乙", Quote = "原文乙" } };
        var denied = new LoadedMaterial(new EmergenceMaterial { Id = "a", Title = "甲", StoreName = "内部库", StoreId = "s", EntryId = "e" }, Array.Empty<string>(), EmergenceMaterialState.Denied);
        (denied.Title, denied.StoreName, denied.StoreId, denied.EntryId).ShouldBe(("没有权限的材料", null, null, null), "看不到正文的，名字和所在的库也不给看");
        EmergenceMaterialService.Redact(refs, new Dictionary<string, LoadedMaterial> { ["a"] = denied })
            .ShouldAllBe(x => x.Quote == "" && x.Hash == "" && x.MaterialTitle == "没有权限的材料");
        EmergenceMaterialService.Redact(refs.Take(1), new Dictionary<string, LoadedMaterial> { ["a"] = denied with { State = EmergenceMaterialState.Empty } })
            .Single().Quote.ShouldBe("原文甲", "文章被清空不等于没权限");
    }

    // ── 一直带着的话、升降、没人用的段落 ──

    [Fact]
    public void Requirements_and_limits_flow_down_once()
    {
        EmergenceNote Say(string kind, string text) => new() { Kind = kind, Text = text };
        var nodes = new List<EmergenceNode>
        {
            new() { Id = "o", NodeType = EmergenceNodeType.Seed, Title = "目标" },
            new() { Id = "a", ParentId = "o", ParentIds = { "o" }, Title = "甲", Notes = { Say("must", "第一次来的人也看得懂"), Say("limit", "不改现有页面") } },
            new() { Id = "b", ParentId = "o", ParentIds = { "o" }, Title = "乙", Notes = { Say("limit", "不超过一屏") } },
            new() { Id = "a1", ParentId = "a", ParentIds = { "a" }, Title = "甲一", Notes = { Say("must", "第一次来的人也看得懂") } },
            new() { Id = "c", ParentId = "a", ParentIds = { "a", "b" }, NodeType = EmergenceNodeType.Combination, Title = "合" },
        };
        EmergenceTreeRules.Carried(nodes, nodes[3]).Select(x => (x.Note.Text, x.From?.Id))
            .ShouldBe(new[] { ("第一次来的人也看得懂", (string?)null), ("不改现有页面", "a") }, "自己说过的不再算成继承来的");
        EmergenceTreeRules.Carried(nodes, nodes[4]).Select(x => x.Note.Text)
            .ShouldBe(new[] { "第一次来的人也看得懂", "不改现有页面", "不超过一屏" }, "组合两边的都带着");
        // 互相指着的坏数据不会转圈
        nodes[1].ParentId = "a1";
        EmergenceTreeRules.Carried(nodes, nodes[3]).Count.ShouldBe(2);
    }

    [Fact]
    public void Only_broken_down_directions_move()
    {
        var nodes = new List<EmergenceNode>
        {
            new() { Id = "o", NodeType = EmergenceNodeType.Seed }, new() { Id = "a", ParentId = "o" }, new() { Id = "a1", ParentId = "a" },
            new() { Id = "c", ParentId = "a", NodeType = EmergenceNodeType.Combination },
        };
        nodes.Select(x => EmergenceTreeRules.CanMove(nodes, x)).ShouldBe(new[] { false, false, true, false });
        EmergenceTreeRules.NextFace(nodes).ShouldBe(1, "旧树第一排没存过行星，第一颗算它的");
        EmergenceTreeRules.HasKids(nodes, "a").ShouldBeTrue();
        EmergenceTreeRules.HasKids(nodes, "a1").ShouldBeFalse();
    }

    [Fact]
    public void Leftover_paragraphs_are_the_only_grounds_for_a_leftover_direction()
    {
        var material = new LoadedMaterial(new EmergenceMaterial { Id = "m", Title = "材料" }, new[] { "一", "二", "三" }, EmergenceMaterialState.Ok);
        var sources = EmergenceSources.Plan(new[] { material });
        var cited = new[] { EmergenceSources.ToRef(material, 2) };
        sources.UnusedCodes(cited).ShouldBe(new[] { "M1-1", "M1-3" });
        EmergenceSources.UsedParagraphs(material, cited).ShouldBe(new[] { 2 });
        // 原文前面插了一段，引用过的还认得出来
        var moved = material with { Paragraphs = new[] { "新", "一", "二", "三" } };
        EmergenceSources.Plan(new[] { moved }).UnusedCodes(cited).ShouldBe(new[] { "M1-1", "M1-2", "M1-4" });

        var only = sources.ResolveAll(sources.UnusedCodes(cited)).Select(x => x.Key).ToHashSet();
        JsonObject Item(params string[] refs) => new() { ["title"] = "补上漏掉的", ["refs"] = new JsonArray(refs.Select(x => (JsonNode)x).ToArray()) };
        EmergenceTreeRules.ReadDirection(Item("M1-2"), sources, only).ShouldBeNull("只引了用过的段落，不算");
        EmergenceTreeRules.ReadDirection(Item("M1-2", "M1-3"), sources, only)!.Refs.Select(x => x.Paragraph).ShouldBe(new[] { 3 });
    }

    [Fact]
    public void Notes_go_into_the_request_but_never_into_the_entry()
    {
        var work = Work();
        work.Notes.Add(new EmergenceNote { Kind = EmergenceNoteKind.Must, Text = "手机上十秒看完" });
        work.Notes.Add(new EmergenceNote { Kind = EmergenceNoteKind.Limit, Text = "不改现有页面" });
        EmergenceHandoff.Request(work).ShouldContain("要求：手机上十秒看完\n限制：不改现有页面");
        EmergenceHandoff.EntryBody(work).ShouldNotContain("手机上十秒看完");
        EmergenceHandoff.Material(work, work.Refs).Content.ShouldNotContain("不改现有页面");
        work.Notes.AddRange(Enumerable.Range(0, 40).Select(i => new EmergenceNote { Text = i + new string('长', 190) }));
        var request = EmergenceHandoff.Request(work);
        request.Length.ShouldBeLessThan(EmergenceHandoff.MaxRequestCharacters);
        request.ShouldContain("条写不下");
    }

    // ── 任务不会卡死 ──

    [Fact]
    public void Silent_run_is_closed_and_estimate_needs_history()
    {
        var now = DateTime.UtcNow;
        EmergenceRunStore.IsAbandoned(new EmergenceRun { Status = RunStatuses.Running, HeartbeatAt = now.AddSeconds(-90) }, now).ShouldBeTrue();
        EmergenceRunStore.IsAbandoned(new EmergenceRun { Status = RunStatuses.Running, HeartbeatAt = now.AddSeconds(-10), CreatedAt = now.AddHours(-1) }, now).ShouldBeFalse();
        EmergenceRunStore.IsAbandoned(new EmergenceRun { Status = RunStatuses.Done, HeartbeatAt = now.AddDays(-1) }, now).ShouldBeFalse();
        EmergenceRun Took(int s) => new() { StartedAt = now, EndedAt = now.AddSeconds(s) };
        EmergenceRunStore.MedianSeconds(new[] { Took(10), Took(30) }).ShouldBeNull();
        EmergenceRunStore.MedianSeconds(new[] { Took(10), Took(300), Took(30) }).ShouldBe(30);
    }

    [Fact]
    public void System_capabilities_are_readable_sentences()
    {
        SystemCapabilities.Paragraphs.Count.ShouldBeGreaterThan(10);
        SystemCapabilities.Paragraphs.ShouldContain(x => x.StartsWith("知识库：", StringComparison.Ordinal));
        SystemCapabilities.Paragraphs.ShouldAllBe(x => !x.Contains("/api/") && !x.Contains('`'));
    }

    private static JsonObject Json(string text) => (JsonObject)JsonNode.Parse(text)!;
    private static EmergenceNode Node(string id, string type, params string[] parents) =>
        new() { Id = id, NodeType = type, ParentId = parents.FirstOrDefault(), ParentIds = parents.ToList() };

    // ── 提示词和放开了想 ──

    [Fact]
    public void Every_way_of_growing_shares_one_rule_for_readers_and_tasks()
    {
        foreach (var prompt in new[] { EmergencePrompts.Launch("材料", 3), EmergencePrompts.Grow("材料", "往下想"), EmergencePrompts.Grow("材料", EmergencePrompts.DreamJob) })
        {
            prompt.ShouldContain("做好以后看到它、用到它的人");
            prompt.ShouldContain("不写做它的人");
            prompt.ShouldContain("task 只写做成什么样");
            prompt.ShouldContain("找谁试、怎么验证");
        }
    }

    private static readonly EmergenceNote Rule = new() { Text = "每次更新套餐或快捷回复，都用对应套餐实测一遍再发布" };
    private static EmergenceNode Dreamed(string title, string description) => new() { Title = title, Description = description, Task = string.Empty };

    [Fact]
    public void Dream_that_only_renames_a_rule_or_a_direction_is_not_kept()
    {
        var had = new[] { new EmergenceNode { Id = "a", NodeType = EmergenceNodeType.Combination, Title = "两问选套餐", Description = "先问几个人用、要不要审稿，再指给他一个套餐" } };
        EmergenceTreeRules.SameAs(Dreamed("改稿实测发布门槛", "每次更新套餐或快捷回复，都用对应套餐实测，通过了才能发布。"), had, new[] { Rule })!.ShouldContain("要守的");
        EmergenceTreeRules.SameAs(Dreamed("开口就知道", "顾客先说几个人用、要不要审稿，马上指给他一个套餐。"), had, new[] { Rule })!.ShouldContain("两问选套餐");
        EmergenceTreeRules.SameAs(Dreamed("套餐会自己长大", "团队第三个人第一次点开稿子，页面右下角冒出一张小票，写着从今天起换成哪个套餐、这个月多付几块钱。"), had, new[] { Rule }).ShouldBeNull();
        EmergenceTreeRules.SameAs(Dreamed("随便", "手机上十秒看完的一张小票"), had, new[] { new EmergenceNote { Text = "手机上看完" } }).ShouldBeNull("太短的要求不拿来判断");
    }

    [Fact]
    public void Dream_starts_from_directions_and_keeps_rules_as_a_floor()
    {
        var ask = EmergencePrompts.DreamRequest(new[] { new EmergenceNode { Title = "两问选套餐", Description = "先问人数", Task = "做一张选购卡", Unknown = "三个人推荐哪个", Audience = "顾客" } }, new[] { Rule });
        ask.IndexOf("底线", StringComparison.Ordinal).ShouldBeGreaterThan(ask.IndexOf("两问选套餐", StringComparison.Ordinal));
        ask.ShouldContain("它们不是要写的内容");
        ask.ShouldNotContain("做一张选购卡"); ask.ShouldNotContain("三个人推荐哪个");
        EmergencePrompts.DreamRequest(Array.Empty<EmergenceNode>(), Array.Empty<EmergenceNote>()).ShouldNotContain("底线");
    }

    [Fact]
    public void Dream_follows_where_the_user_wants_to_go_and_stays_open_when_silent()
    {
        var from = new[] { new EmergenceNode { Title = "两问选套餐", Description = "先问人数" } };
        var steered = EmergencePrompts.DreamRequest(from, new[] { Rule }, "门店里的大屏");
        steered.ShouldContain("我想往这边放开：门店里的大屏");
        steered.IndexOf("门店里的大屏", StringComparison.Ordinal).ShouldBeGreaterThan(steered.IndexOf("底线", StringComparison.Ordinal), customMessage: "方向放在最后，紧挨着要写的那一条");
        EmergencePrompts.DreamRequest(from, new[] { Rule }).ShouldNotContain("我想往这边放开", customMessage: "不写就照旧自己去想");
    }
}
