using PrdAgent.Api.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public class DocumentSearchTests
{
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
