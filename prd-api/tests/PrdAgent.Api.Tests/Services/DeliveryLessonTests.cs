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
