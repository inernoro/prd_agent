using System.IO.Compression;
using System.Text;
using PrdAgent.Api.Controllers.Api;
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
}
