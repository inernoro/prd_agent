using System.Text;
using System.Text.Json;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class DeliveryLessonTests
{
    const string Lesson = """
        {"lessonVersion":2,"chapters":[
         {"title":"交班","narration":"交班人通知接班人，接班人须书面确认。","steps":["交班人通知接班人"],"basis":["交接单"],
          "scene":{"kind":"handoff","labels":["交班人","接班人"]},
          "practice":{"question":"接班后怎么确认？","answer":"书面确认。须留下交接记录。","choices":["口头确认","书面确认"],"correct":1}}],
         "openQuestions":[],"appliedCorrections":[]}
        """;

    static ParsedDesignWorkspaceResult Course(string json)
    {
        var bytes = Encoding.UTF8.GetBytes(json);
        return new("", [new(InformationDeliveryTemplates.CoursePath, Convert.ToBase64String(bytes), "", bytes.Length, "application/json")]);
    }

    [Fact]
    public void PublishedLessonCarriesOnlyTheConfirmedDiagramAndExercise()
    {
        var visible = DeliveryCourseContract.ReadableText(InformationDeliveryTemplates.CoursePath,
            Lesson.Replace("\"kind\"", "\"summary\":\"未确认\",\"kind\"").Replace("\"correct\"", "\"script\":\"未确认\",\"correct\""), true);
        Assert.DoesNotContain("未确认", visible);
        Assert.Contains("\"lessonVersion\":2", visible);
        Assert.Contains("\"choices\"", visible);
        Assert.Contains("\"correct\":1", visible);
        Assert.Contains("\"labels\"", visible);
        var old = DeliveryCourseContract.ReadableText(InformationDeliveryTemplates.CoursePath, Lesson.Replace("\"lessonVersion\":2,", ""), true);
        Assert.DoesNotContain("\"scene\"", old);
        Assert.DoesNotContain("\"choices\"", old);
    }

    [Theory]
    [InlineData("\"correct\":1", "\"correct\":0")]
    [InlineData("\"correct\":1", "\"correct\":2")]
    [InlineData("口头确认", "书面确认")]
    [InlineData("交班人通知接班人，", "交班人通知接班人，本题正确答案是书面确认。")]
    [InlineData("交班人通知接班人，", "交班人通知接班人，书面确认。须留下交接记录。")]
    [InlineData("\"handoff\"", "\"clock\"")]
    [InlineData("\"交班人\",\"接班人\"", "\"主管\",\"接班人\"")]
    [InlineData("交班人通知接班人，", "接班后怎么确认？请先想一想。参考答案是，")]
    public void InvalidDecisionCannotBePublished(string find, string replace)
    {
        var problem = InformationDeliveryTemplates.OutlineProblem(Course(Lesson.Replace(find, replace)), NewRun());
        Assert.NotNull(problem);
    }

    [Theory]
    [InlineData("逐项确认后，若有任意一项未获确认，交班人继续负责。", "逐项确认后", "若有任意一项未获确认", "交班人继续负责")]
    [InlineData("若无人确认，交班人继续负责。", "交班人继续负责", "若无人确认", null)]
    [InlineData("所有人未确认时，不允许离开。", "未确认时", "允许离开", null)]
    public void AmbiguousDecisionIsNotAnAction(string line, string condition, string action, string? extra)
    {
        var chapter = Decision(line, condition, action, extra);
        Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Course(chapter), NewRun()));
    }

    [Theory]
    [InlineData("雨停不代表可以返回。", "雨停", "可以返回")]
    [InlineData("编号不同，不能签收。编号相同，核对外观。", "编号不同", "核对外观")]
    [InlineData("未确认且尚未到期时，继续等待。", "尚未到期时", "继续等待")]
    [InlineData("手续齐全，允许离开是错误的。", "手续齐全", "允许离开")]
    [InlineData("询问能否签收，确认后放行？", "询问能否签收", "确认后放行")]
    public void ADecisionMayNotBridgeAnOmissionOrDifferentSentence(string line, string condition, string action)
    {
        var doc = Course(Decision(line, condition, action));
        Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(doc, NewRun()));
        Assert.Equal(line, Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(doc, true)).Narration);
    }

    [Fact]
    public void APracticeHintMustQuoteTheWholeRuleFromThisLesson()
    {
        const string rule = "只有接班人确认后，交班人才能离开。";
        string WithFocus(string focus) => Lesson.Replace("接班人须书面确认。", "接班人须书面确认。" + rule)
            .Replace("\"correct\":1", "\"correct\":1,\"focus\":\"" + focus + "\"");
        foreach (var bad in new[] { "交班人才能离开。", "接班人确认后，交班人才能离开。", "同事同意即可。", "" })
            Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Course(WithFocus(bad)), NewRun()));
        var ok = WithFocus(rule);
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Course(ok), NewRun()));
        var visible = DeliveryCourseContract.ReadableText(InformationDeliveryTemplates.CoursePath, ok, true);
        using var doc = JsonDocument.Parse(visible!);
        Assert.Equal(rule, doc.RootElement.GetProperty("chapters")[0].GetProperty("practice").GetProperty("focus").GetString());
    }

    [Fact]
    public void ParallelChoicesAreNotOrderedStepsAndNewRunsRequireAnExactPracticeFocus()
    {
        var run = NewRun();
        run.DeliveryPracticeFocus = true;
        const string rule = "读者可选择读图文、听音频或看视频。";
        var choices = Lesson.Replace("交班人通知接班人，接班人须书面确认。", rule)
            .Replace("书面确认", "听音频")
            .Replace("\"handoff\"", "\"options\"")
            .Replace("[\"交班人\",\"接班人\"]", "[\"读图文\",\"听音频\",\"看视频\"]");
        Assert.Contains("focus", InformationDeliveryTemplates.OutlineProblem(Course(choices), run));
        var ok = choices.Replace("\"correct\":1", "\"correct\":1,\"focus\":\"" + rule + "\"");
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Course(ok), run));
        var chapter = Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(Course(ok), true));
        Assert.Equal("options", chapter.Scene!.Kind);
        Assert.Equal(rule, chapter.Focus);
        var input = DesignArtifactWorkspaceContract.BuildInputPackage(run, null);
        using var doc = JsonDocument.Parse(Convert.FromBase64String(input.Files.Single(f => f.Path == "brief/task.json").ContentBase64));
        Assert.True(doc.RootElement.GetProperty("input").GetProperty("deliveryCourse").GetProperty("requirePracticeFocus").GetBoolean());
        Assert.Null(Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(Course(Lesson), true)).Focus);
    }

    [Fact]
    public void ANewExerciseCannotRewardAForbiddenActOrAnUnrelatedHint()
    {
        var run = NewRun();
        run.DeliveryPracticeFocus = true;
        const string rule = "如有缺席，讲解员标记缺席者，不能替缺席者签到。";
        string Build(string correct, string reason, string focus) => Lesson
            .Replace("交班人通知接班人，接班人须书面确认。", "交班人通知接班人。" + rule + "迟到者留在室内。")
            .Replace("书面确认。须留下交接记录。", reason)
            .Replace("\"书面确认\"", "\"" + correct + "\"")
            .Replace("\"correct\":1", "\"correct\":1,\"focus\":\"" + focus + "\"");
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Course(Build("标记缺席者", "标记缺席者。不得代签。", rule)), run));
        Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Course(Build("替缺席者签到", "替缺席者签到是错误的。", rule)), run));
        Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Course(Build("替缺席者签到", "替缺席者签到。", rule)), run));
        Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Course(Build("标记缺席者", "标记缺席者。不得代签。", "迟到者留在室内。")), run));
    }

    [Theory]
    [InlineData("领队把名单交给讲解员。", "handoff", "讲解员", "领队")]
    [InlineData("领队从讲解员处收到名单。", "handoff", "领队", "讲解员")]
    [InlineData("有人没到，标记缺席者，不能替缺席者签到。", "options", "标记缺席者", "替缺席者签到")]
    [InlineData("作者打开资料，不能丢弃原文。", "sequence", "打开资料", "丢弃原文")]
    [InlineData("禁止跳过审核、直接归档。", "options", "跳过审核", "直接归档")]
    public void AGraphicMayNotTurnAProhibitionIntoAnOptionOrReverseAHandoff(string line, string kind, string a, string b)
    {
        var sample = Course(Decision(line, a, b).Replace("\"decision\"", "\"" + kind + "\""));
        var run = NewRun();
        run.DeliveryPracticeFocus = true;
        Assert.Contains("分镜", InformationDeliveryTemplates.OutlineProblem(sample, run));
        var saved = Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(sample, true));
        Assert.Equal(line, saved.Narration);
        Assert.Equal("statement", saved.Scene!.Kind);
    }

    [Fact]
    public void ASecondIllustrationMustUseOnlyTheMatchingSpokenSentence()
    {
        const string sentence = "交接有疑问时，请作者补充。";
        const string shot = """{"sentence":2,"kind":"decision","labels":["交接有疑问时","请作者补充"]}""";
        var json = Lesson.Replace("交班人通知接班人，接班人须书面确认。", "交班人通知接班人。" + sentence)
            .Replace("\"practice\":", "\"shots\":[" + shot + "],\"practice\":");
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Course(json), NewRun()));
        foreach (var invalid in new[] { shot.Replace(":2,", ":1,"), shot.Replace(":2,", ":8,"),
            shot.Replace("请作者补充", "交班人通知"), shot + "," + shot, shot.Replace("交接有疑问时", "有疑问时") })
            Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Course(json.Replace(shot, invalid)), NewRun()));
        var ready = Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(Course(json), true));
        var timeline = DeliveryMotion.Storyboard(ready, [("交班人通知接班人。", 3.9), (sentence, 6.2)]);
        Assert.Equal(new[] { "handoff", "decision" }, timeline.Select(b => b.Scene?.Kind));
        Assert.Equal(3.9, timeline[1].At);
        var clean = DeliveryCourseContract.ReadableText(InformationDeliveryTemplates.CoursePath,
            json.Replace(shot, shot.Replace("\"sentence\":2", "\"sentence\":2,\"raw\":\"未核实\"")), true);
        Assert.DoesNotContain("未核实", clean);
        using var doc = JsonDocument.Parse(clean!);
        Assert.Equal(2, doc.RootElement.GetProperty("chapters")[0].GetProperty("shots")[0].GetProperty("sentence").GetInt32());
    }

    [Fact]
    public void AReadersFalseAssumptionIsNeverAnInstructionOrACorrectChoice()
    {
        const string start = "交班人通知接班人。";
        const string first = "精简稿漏了例外时";
        const string second = "读者可能误以为必须填写";
        const string risk = first + "，" + second + "。";
        var run = NewRun();
        run.DeliveryPracticeFocus = true;
        var invalid = Lesson.Replace("交班人通知接班人，接班人须书面确认。", start + risk)
            .Replace("书面确认", "必须填写")
            .Replace("\"correct\":1", "\"correct\":1,\"focus\":\"" + risk + "\"");
        Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Course(invalid), run));
        var saved = Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(Course(Decision(risk, first, second)), true));
        Assert.Equal("risk", saved.Scene!.Kind);
        Assert.Equal(risk, saved.Narration);
        var fixedShot = Lesson.Replace("交班人通知接班人，接班人须书面确认。", start + "作者要保留原文。" + risk)
            .Replace("书面确认", "保留原文")
            .Replace("\"correct\":1", "\"correct\":1,\"focus\":\"作者要保留原文。" + risk + "\"")
            .Replace("\"practice\":", "\"shots\":[{\"sentence\":3,\"kind\":\"decision\",\"labels\":[\"" + first + "\",\"" + second + "\"]}],\"practice\":");
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Course(fixedShot), run));
        var ready = Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(Course(fixedShot), true));
        Assert.Equal("risk", ready.Shots![2].Kind);
    }

    [Fact]
    public void CorrectionsKeepBothClausesAndOnlyTeachTheVerifiedAction()
    {
        const string left = "有人误以为只需口头确认";
        const string right = "其实要书面确认";
        const string rule = left + "，" + right + "。";
        var run = NewRun();
        run.DeliveryPracticeFocus = true;
        var json = Decision(rule, left, right).Replace("\"decision\"", "\"correction\"")
            .Replace("\"correct\":1", "\"correct\":1,\"focus\":\"" + rule + "\"");
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Course(json), run));
        Assert.Equal("correction", Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(Course(json), true)).Scene!.Kind);
        Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Course(json.Replace("\"correct\":1", "\"correct\":0")
            .Replace("书面确认。须", "口头确认。须")), run));
        foreach (var bad in new[] { rule.Replace("误以为", "提到"), rule.Replace("其实", "也许"), rule.Replace("，", "。") })
        {
            var parts = bad.TrimEnd('。').Split('，', '。');
            var other = Decision(bad, parts[0], parts[1]).Replace("\"decision\"", "\"correction\"");
            Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Course(other), NewRun()));
        }
    }

    [Fact]
    public void ARefutedClaimCannotBeAChoiceOrAnAvailableOption()
    {
        var run = NewRun();
        run.DeliveryPracticeFocus = true;
        const string wrong = "必须填写提示词";
        const string risk = wrong + "，这是误解。";
        var invalid = Decision(risk, wrong, "这是误解").Replace("书面确认", wrong)
            .Replace("\"correct\":1", "\"correct\":1,\"focus\":\"" + risk + "\"");
        Assert.Contains("正确选项", InformationDeliveryTemplates.OutlineProblem(Course(invalid), run));
        const string note = "有人误以为可以删除原文，其实必须保留原文。";
        var options = Decision(note, "删除原文", "保留原文").Replace("\"decision\"", "\"options\"")
            .Replace("书面确认", "保留原文")
            .Replace("\"correct\":1", "\"correct\":1,\"focus\":\"" + note + "\"");
        Assert.Contains("分镜", InformationDeliveryTemplates.OutlineProblem(Course(options), run));
    }

    [Fact]
    public void TheMovingEditQuotesOnlyTheCitedItemFromThisSnapshotAndSpokenSentence()
    {
        const string body = "# 使用说明\r\n## 开始\r\n3、填写备注（也可以不填）。\r\n## 收尾\r\n关闭。\r\n";
        var run = NewRun();
        run.UploadedSources = [new() { FileName = "手册.md", Content = body }];
        const string phrase = "也可以不填";
        const string line = "说明漏了例外，作者补回也可以不填。";
        var course = Decision(line, "说明漏了例外", "作者补回也可以不填")
            .Replace("\"decision\"", "\"complete\"").Replace("交接单", "《使用说明》开始，原句「也可以不填」");
        string? Read(string json) => Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(Course(json), true, run)).Scene!.Excerpt;
        Assert.Equal(phrase, Read(course));
        Assert.Null(Read(course.Replace("》开始", "》收尾")));
        Assert.Null(Read(course.Replace("《使用说明》", "《另一份手册》")));
        Assert.Null(Read(course.Replace("原句「也可以不填」", "原句「填写备注」")));
        run.UploadedSources[0].Content = body.Replace(phrase, "一定要填写");
        Assert.Null(Read(course));
        run.UploadedSources[0].Content = body.Replace(phrase, "不允许" + phrase);
        Assert.Null(Read(course));
        run.UploadedSources[0].Content = body;
        Assert.Null(Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(Course(course), true)).Scene!.Excerpt);
        run.UploadedSources.Add(new() { FileName = "副本.md", Content = body });
        Assert.Null(Read(course));
    }

    static string Decision(string line, string condition, string action, string? extra = null) =>
        Lesson.Replace("交班人通知接班人，接班人须书面确认。", line)
            .Replace("\"handoff\"", "\"decision\"")
            .Replace("[\"交班人\",\"接班人\"]", JsonSerializer.Serialize(extra == null
                ? new[] { condition, action } : new[] { condition, action, extra }));

    [Fact]
    public void ADecisionPairsOneCompleteConditionAndActionAndKeepsTheNarrationShort()
    {
        const string line = "若有任意一项未获确认，交班人继续负责。";
        var ok = Decision(line, "若有任意一项未获确认", "交班人继续负责");
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Course(ok), NewRun()));
        foreach (var bad in new[] { line + line, line + new string('甲', 121) })
            Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(
                Course(Decision(bad, "若有任意一项未获确认", "交班人继续负责")), NewRun()));
    }

    static string WithSecondScene(string first, string second, string? value = null, string? test = null)
    {
        var lesson = System.Text.Json.Nodes.JsonNode.Parse(Lesson)!;
        var chapters = lesson["chapters"]!.AsArray();
        chapters[0]!["narration"] = first;
        var next = chapters[0]!.DeepClone();
        next["title"] = "复核";
        next["narration"] = second;
        next["practice"]!["question"] = test ?? "复核时看什么记录？";
        if (value != null)
        {
            next["scene"]!["value"] = value;
            next["scene"]!["kind"] = value.Contains(':') ? "clock" : "split";
        }
        chapters.Add(next);
        return lesson.ToJsonString();
    }

    [Fact]
    public void RepeatedParagraphsAreRepairedAtCreationAndHistoricalLessonsRemainPlayable()
    {
        const string shared = "接班人须逐项确认后才能交接。未全部确认时交班人继续负责。";
        var copy = WithSecondScene("交班人通知接班人。" + shared, "复核这两项。接班人须逐项确认后才能交接！未全部确认时交班人继续负责。");
        Assert.Equal(2, InformationDeliveryTemplates.ReadReadyCourse(Course(copy), true).Count);
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Course(WithSecondScene(
            "交班人通知接班人。" + shared, "接班人须逐项确认后才能交接。交班人向主管请求代班。")), NewRun()));
        Assert.Contains("重复", InformationDeliveryTemplates.OutlineProblem(Course(copy), NewRun()));
    }

    [Theory]
    [InlineData("09:30", "19:30", "09:30 交接时如何确认？")]
    [InlineData("24", "124", "交班人拆分 24 项时怎么确认？")]
    public void NumericScenesNeedOnePracticeOnTheActualValue(string value, string different, string question)
    {
        const string first = "交班人通知接班人。";
        string Build(string prompt) => WithSecondScene(first, $"接班人逐项核对，交班人记录 {value}。", value, prompt);
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Course(Build(question)), NewRun()));
        var old = Course(Build($"交班人遇到 {different} 时如何确认？"));
        Assert.Equal(2, InformationDeliveryTemplates.ReadReadyCourse(old, true).Count);
        Assert.Contains("练习", InformationDeliveryTemplates.OutlineProblem(old, NewRun()));
    }

    static DesignArtifactRun NewRun() => new()
    {
        Id = "tutorial", UserId = "author", Operation = DesignArtifactOperations.Generate, DeliverySessionContainers = true,
        DeliveryTemplateId = "team-tutorial", DeliveryMediaFormats = ["video"], DeliveryInteractiveLesson = true,
        Instruction = InformationDeliveryTemplates.All.First().BuildInstructions(null),
        UploadedSources = [new() { FileName = "交接单.md", Content = "交班人通知接班人，接班人须书面确认。" }],
    };

    [Fact]
    public void AuthoringCheckingRepairAndPlaybackShareOneContract()
    {
        var run = NewRun();
        var input = DesignArtifactWorkspaceContract.BuildInputPackage(run, null);
        using var data = JsonDocument.Parse(Convert.FromBase64String(input.Files.Single(f => f.Path == "brief/task.json").ContentBase64));
        var contract = data.RootElement.GetProperty("input").GetProperty("deliveryCourse");
        Assert.Equal(2, contract.GetProperty("lessonVersion").GetInt32());
        Assert.False(contract.TryGetProperty("spokenPractice", out _));
        Assert.Contains("lessonVersion", DesignArtifactPromptBuilder.BuildRemoteEnvelope(run));
        Assert.Null(InformationDeliveryTemplates.OutlineProblem(Course(Lesson), run));
        Assert.NotNull(InformationDeliveryTemplates.OutlineProblem(Course(Lesson.Replace("\"lessonVersion\":2,", "")), run));
        var chapter = Assert.Single(InformationDeliveryTemplates.ReadReadyCourse(Course(Lesson), true));
        Assert.Equal("handoff", chapter.Scene!.Kind);
        Assert.Equal(["交班人", "接班人"], chapter.Scene.Labels);
        run.DeliveryInteractiveLesson = false;
        Assert.NotEqual(input.BaseRevision, DesignArtifactWorkspaceContract.BuildInputPackage(run, null).BaseRevision);
    }
}
