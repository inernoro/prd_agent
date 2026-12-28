using System.Text.Json;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Configuration;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using Xunit;

namespace PrdAgent.Api.Tests;

public class ProjectLessonTests
{
    private static IConfiguration Config(params (string Field, string? Value)[] edits)
    {
        var fields = new Dictionary<string, string?>
        {
            ["Origin"] = "https://cds.example.org", ["ProjectId"] = "pool", ["CodeProjectId"] = "app",
            ["GitRepository"] = "owner/project", ["GitRef"] = "codex/class",
            ["PreviewUrl"] = "https://lesson.example.org",
            ["Lesson:Title"] = "项目课", ["Lesson:Path"] = "/lesson.html",
            ["Lesson:Version"] = "course:v2", ["Lesson:Answers"] = "1202101"
        };
        foreach (var (field, value) in edits) fields[field] = value;
        return new ConfigurationBuilder().AddInMemoryCollection(
            fields.ToDictionary(p => "InfraConnections:CodeProjects:course:" + p.Key, p => p.Value)).Build();
    }

    private static ProjectLesson Course => ProjectLesson.Published(Config()).Single();

    [Fact]
    public void PublicationRequiresExplicitConfigurationAndLogin()
    {
        Assert.Empty(ProjectLesson.Published(new ConfigurationBuilder().Build()));
        Assert.NotNull(Attribute.GetCustomAttribute(typeof(ProjectLessonsController), typeof(AuthorizeAttribute)));
        Assert.Equal("https://lesson.example.org/lesson.html", Course.EntryUrl);
        Assert.Equal(Course.Scope, ProjectLesson.Published(Config(("Lesson:Title", "新名称"))).Single().Scope);
    }

    [Theory]
    [InlineData("PreviewUrl", "https://example.org@other.example.org")]
    [InlineData("PreviewUrl", "http://lesson.example.org")]
    [InlineData("PreviewUrl", "https://lesson.example.org?q=x")]
    [InlineData("Lesson:Path", "//other.example.org/x.html")]
    [InlineData("Lesson:Path", "/../x.html")]
    [InlineData("Lesson:Version", "")]
    [InlineData("Lesson:Answers", "013")]
    [InlineData("GitRef", "main")]
    [InlineData("CodeProjectId", null)]
    public void RejectIncompleteOrUntrustedSources(string field, string? value) =>
        Assert.Empty(ProjectLesson.Published(Config((field, value))));

    [Theory]
    [InlineData("PreviewUrl", "https://new.example.org")]
    [InlineData("Lesson:Version", "course:v3")]
    [InlineData("Lesson:Answers", "0100201")]
    [InlineData("CodeProjectId", "other-project")]
    [InlineData("GitRepository", "other/repo")]
    [InlineData("GitRef", "codex/other")]
    public void ProgressIsScopedToProjectAndVersion(string field, string value) =>
        Assert.NotEqual(Course.Scope, ProjectLesson.Published(Config((field, value))).Single().Scope);

    private static LessonChange Change(string json) =>
        JsonSerializer.Deserialize<LessonChange>(json, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

    [Theory]
    [InlineData("""{"op":"step","action":"0"}""")]
    [InlineData("""{"op":"step","action":"next"}""")]
    [InlineData("""{"op":"step","action":"retry"}""")]
    [InlineData("""{"op":"step","action":3}""")]
    [InlineData("""{"op":"reset","action":0}""")]
    [InlineData("""{"op":"import","history":[0,1]}""")]
    [InlineData("""{"op":"import","history":["next"]}""")]
    [InlineData("""{"op":"import","history":[1,"next",false]}""")]
    [InlineData("""{"op":"import","history":[]}""")]
    [InlineData("""{"op":"overwrite","history":[2]}""")]
    public void NoConfusedActionsOrInvalidHistory(string json)
    {
        var doc = new ProjectLessonProgress();
        var request = Change(json.Insert(1, $"\"version\":\"course:v2\",\"revision\":\"{doc.Revision}\","));
        Assert.Null(request.Apply(Course, doc));
        Assert.Empty(doc.History);
    }

    [Fact]
    public void RejectClientSuppliedIdentityAndNeverExposeItInProgress()
    {
        Assert.Throws<JsonException>(() => Change("""{"op":"reset","userId":"other"}"""));
        var doc = new ProjectLessonProgress { UserId = "alice", Scope = "private-scope", History = ["0", "next", "1"] };
        var wire = JsonSerializer.Serialize(doc.ForLearner());
        Assert.DoesNotContain("alice", wire);
        Assert.DoesNotContain("private-scope", wire);
        Assert.Contains("""[0,"next",1]""", wire);
    }

    [Fact]
    public void DeviceWithAnotherRevisionCannotImportOrRollBack()
    {
        var doc = new ProjectLessonProgress();
        var import = new LessonChange { Version = Course.Version, Op = "import", Revision = doc.Revision,
            History = JsonSerializer.SerializeToElement(new object[] { 1, "next", 0 }) };
        Assert.Equal(new[] { "1", "next", "0" }, import.Apply(Course, doc));
        Assert.Null(import.Apply(Course, new ProjectLessonProgress()));
        doc.UpdatedAt = DateTime.UtcNow;
        Assert.False(doc.AllowImport);
        Assert.Null(import.Apply(Course, doc));
        var reset = new LessonChange { Version = Course.Version, Op = "reset", Revision = doc.Revision };
        Assert.Empty(reset.Apply(Course, doc)!);
        doc.Revision = Guid.NewGuid().ToString("N");
        Assert.Null(reset.Apply(Course, doc));
    }

    [Fact]
    public void PreservesFeedbackAndRetriesOnlyQuestionsThatWereWrong()
    {
        string[] passed = ["1","next","2","next","0","next","2","next","1","next","0","next","1","next"];
        Assert.True(Course.CanReplay(passed));
        Assert.False(Course.CanReplay([.. passed, "retry"]));
        passed[0] = "2";
        passed[12] = "0";
        Assert.True(Course.CanReplay([.. passed, "retry", "1"]));
        Assert.False(Course.CanReplay([.. passed, "retry", "1", "1"]));
        Assert.True(Course.CanReplay([.. passed, "retry", "1", "next", "2", "next", "retry", "1", "next"]));
        Assert.False(Course.CanReplay([.. passed, "retry", "1", "next", "1", "next", "retry"]));
    }
}
