using System.IO.Compression;
using System.Text;
using System.Text.Json;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class ReadingConversationTests
{
    [Fact]
    public void StreamSeparatesQuestionsAtEverySplitWithoutLosingMarkdown()
    {
        const string body = "结论 < 50\n\n[引用:2]\n";
        const string raw = body + "<<<FOLLOW_UPS>>>[\"50 的范围是什么？\",\"50 的范围是什么？\",\"如何计算 50？\"]";
        for (var i = 0; i <= raw.Length; i++)
        {
            var stream = new ReadingAnswerStream(true);
            Assert.Equal(body, stream.Push(raw[..i]) + stream.Push(raw[i..]) + stream.Remaining);
            Assert.Equal(new[] { "50 的范围是什么？", "如何计算 50？" }, stream.Questions());
        }
        var plain = new ReadingAnswerStream(false);
        Assert.Equal(raw, plain.Push(raw));
        Assert.Empty(plain.Questions());
    }

    [Fact]
    public void PreviouslyDisplayedTopicsStayBoundedAndSeparateFromQuestionsAndEvidence()
    {
        const string prior = "恢复到 5% 的条件是什么？";
        const string question = "哪些情况下要止损？";
        string?[] items = [null, "", "   ", new string('a', 101), "第一行\n第二行", prior, prior, "B的问题", "C的问题", "D的问题", "E的问题", "F的问题", "G的问题"];
        var seen = ReadingAnswerStream.Seen(items);
        Assert.Equal(6, seen.Length);
        Assert.Equal(prior, seen[0]);
        Assert.Equal("F的问题", seen[^1]);
        using var web = JsonDocument.Parse(WebPageAskPrompt.BuildUserMessage(
            new HostedSite { Title = "市集" }, new WebPageAskEvidence("核对新交易。"), question, seenFollowUps: seen));
        Assert.Equal(question, web.RootElement.GetProperty("question").GetString());
        Assert.Equal(prior, web.RootElement.GetProperty("seenFollowUps")[0].GetString());
        Assert.DoesNotContain(prior, web.RootElement.GetProperty("sources").ToString());
        var parts = ReadingAnswerStream.WithSeen(question, items).Split("\n\n");
        Assert.Equal(2, parts.Length);
        using var context = JsonDocument.Parse(parts[0]);
        Assert.Equal(prior, context.RootElement.GetProperty("seenFollowUps")[0].GetString());
        Assert.Equal(question, parts[1]);
        Assert.Equal(question, ReadingAnswerStream.WithSeen(question, null));
    }

    [Fact]
    public void NoMoreSupportedQuestionsDoesNotCreateFillersOrChangeTheAnswer()
    {
        const string answer = "本期通过率为 73%。";
        var stream = new ReadingAnswerStream(true);
        Assert.Equal(answer, stream.Push(answer + "<<<FOLLOW_UPS>>>[]") + stream.Remaining);
        Assert.Empty(stream.Questions());
        var one = new ReadingAnswerStream(true);
        Assert.Equal(answer, one.Push(answer + "<<<FOLLOW_UPS>>>[\"上期通过率是多少？\"]") + one.Remaining);
        Assert.Equal(new[] { "上期通过率是多少？" }, one.Questions());
    }

    [Fact]
    public void MissingOrMalformedQuestionsLeaveAnswerIntact()
    {
        var partial = new ReadingAnswerStream(true);
        Assert.Equal("示例<<", partial.Push("示例<<") + partial.Remaining);
        var stream = new ReadingAnswerStream(true);
        Assert.Equal("正文", stream.Push("正文<<<FOLLOW_UPS>>>[123]"));
        Assert.Empty(stream.Questions());
    }

    [Fact]
    public void OnlyGuideFromArchiveIsReadAndLargeEntriesAreBounded()
    {
        static byte[] Package(string content)
        {
            using var bytes = new MemoryStream();
            using (var zip = new ZipArchive(bytes, ZipArchiveMode.Create, true))
            {
                zip.CreateEntry("demo/run.sh");
                using var file = zip.CreateEntry("demo/SKILL.md").Open();
                file.Write(Encoding.UTF8.GetBytes(content));
            }
            return bytes.ToArray();
        }
        Assert.Equal("提取条件", ReadingSkills.ReadGuide(Package("提取条件")));
        Assert.Null(ReadingSkills.ReadGuide(Package(new string('a', 300000))));
    }

    [Fact]
    public void TextChangeSplicesOnlySecondOccurrenceAndEncodesHtml()
    {
        const string html = "<!doctype html><html><head><title>同名</title><style>p{}</style></head><body>\r\n" +
            "<p data-x='A>B'>测试 &amp; 1</p><!--同名--><script>let x=1</script><template>同名</template>" +
            "<span>  测试 &amp; 1 </span>\r\n尾部</body></html>";
        var list = SiteTextChanges.Read(html);
        Assert.Equal(new[] { "测试 & 1", "测试 & 1", "尾部" }, list.Select(f => f.Text));
        var change = new SiteTextChange(DateTime.UtcNow, list[1].Offset, list[1].Text, "<b> & 2", null);
        var after = SiteTextChanges.Replace(html, change);
        Assert.Equal(html.Replace("<span>  测试 &amp; 1 ", "<span>  &lt;b&gt; &amp; 2 "), after);
        Assert.Throws<InvalidOperationException>(() => SiteTextChanges.Replace(after, change));
        Assert.Throws<InvalidOperationException>(() => SiteTextChanges.Replace(html, change with { Offset = 1 }));
    }

    [Fact]
    public void DocumentRange_VerifiesUntouchedText_AndPreservesRepeatedLine()
    {
        const string original = "原文 37\r\n原文 37\r\n末行";
        const string changed = "原文 37\r\n原文 555\r\n末行";
        var offset = original.LastIndexOf("37", StringComparison.Ordinal);
        var range = new DocumentChangeRange(offset, 2, 3, false);
        Assert.Equal(new TextChangeDetail(7, 1, "原文 37\r", "原文 555\r", false), range.Resolve(original, changed));
        Assert.Null(range.Resolve(original, changed + "意外改动"));
        Assert.Null(range.Resolve(original, changed.Replace("37", "55")));
        Assert.Null((range with { Offset = int.MaxValue }).Resolve(original, changed));
        Assert.Null((range with { Offset = -1 }).Resolve(original, changed));
        var undo = new DocumentChangeRange(offset, 3, 2, true);
        Assert.True(undo.Resolve(changed, original)?.Undo);
    }

    [Fact]
    public void RestoreFragment_PreservesLaterEditsAndOriginalEntities_RejectsAmbiguity()
    {
        const string original = "<p>旧</p><p>37 &#38; 人</p>";
        var previous = new HostedSiteRevision { Html = original };
        var target = new HostedSiteRevision { Html = "<p>旧</p><p>55 人</p>",
            TextChange = new TextChangeDetail(original.IndexOf("37", StringComparison.Ordinal), 1, "37 & 人", "55 人", false) };
        var result = SiteTextChanges.RestoreFragment("<p>其他改动</p><p>55 人</p>", target, previous, out var detail);
        Assert.Equal("<p>其他改动</p><p>37 &#38; 人</p>", result);
        Assert.True(detail.Undo);
        Assert.Equal("55 人", detail.Before);
        Assert.Equal("37 & 人", detail.After);
        foreach (var changed in new[] { "<p>旧</p><p>60 人</p>", "<p>55 人</p><p>55 人</p>", "<p>旧</p><h1>55 人</h1>" })
            Assert.Throws<InvalidOperationException>(() => SiteTextChanges.RestoreFragment(changed, target, previous, out _));
    }
}
