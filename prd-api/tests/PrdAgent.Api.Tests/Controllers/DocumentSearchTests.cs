using PrdAgent.Api.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public class DocumentSearchTests
{
    [Theory]
    [InlineData("那还有其他文档提到了报名吗？", true, false)]
    [InlineData("这几篇之外，能查到报名地点吗？", true, false)]
    [InlineData("再找两份关于报名的资料。", true, false)]
    [InlineData("还有哪些资料提及报名？", true, false)]
    [InlineData("有没有另外两篇文档提到报名？", true, false)]
    [InlineData("这些文件以外还能找到报名信息吗？", true, false)]
    [InlineData("那接驳车呢？", false, false)]
    [InlineData("这几篇还有其他安排吗？", false, true)]
    [InlineData("第 2 篇还提到了别的活动吗？", false, true)]
    public void DistinguishesNewSourcesFromOtherDetails(string question, bool outside, bool limited)
    {
        Assert.Equal(outside, DocumentSearch.RequestsOtherSources(question));
        Assert.Equal(limited, DocumentSearch.RefersOnlyToPrevious(question));
    }

    [Theory]
    [InlineData("那还有其他文档提到了报名吗？")]
    [InlineData("其他资料提到报名吗？")]
    [InlineData("还有哪些文章提到了报名？")]
    [InlineData("这几篇以外，另外两份资料提及报名了吗？")]
    public void SourceInstructionsAreNotKeywords(string question)
    {
        Assert.Equal(["报名"], DocumentSearch.Terms(question, true));
        Assert.Equal([question], DocumentSearch.Terms(question, false));
    }

    [Fact]
    public void SpecificMatchDoesNotFillPromptWithLooseMatches()
    {
        var hits = new List<DocumentSearch.Hit>
        {
            new("a", "one", "ZX7301 报名", "", 165, DateTime.UnixEpoch),
            new("b", "two", "ZX7301 日程", "", 72, DateTime.UnixEpoch),
            new("c", "one", "孤立的时间词", "", 8, DateTime.UnixEpoch)
        };
        Assert.Equal(new[] { "a", "b" }, DocumentSearch.Focused(hits, new HashSet<string>()).Select(x => x.EntryId));
        Assert.Equal(3, DocumentSearch.Focused(hits, new HashSet<string> { "c" }).Count);
    }

    [Fact]
    public void ExactSearchPreservesLiteralTermsAndQuestionKeepsTheSubject()
    {
        Assert.Equal(new[] { "A+[B]" }, DocumentSearch.Terms(" A+[B] ", false));
        Assert.Contains("青竹市集", DocumentSearch.Terms("青竹市集怎么报名？", true));
        Assert.False(DocumentSearch.IsContinuation("明日云图怎么看？"));
        Assert.True(DocumentSearch.IsContinuation("上面哪一篇提到了截止日期？"));
    }
}
