using System.IO.Compression;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class ReadingConversationTests
{
    [Theory]
    [InlineData(GatewayBillingFailure.AccountOverdue, true, true)]
    [InlineData(GatewayBillingFailure.InsufficientBalance, true, true)]
    [InlineData(GatewayBillingFailure.QuotaExceeded, true, true)]
    [InlineData(GatewayBillingFailure.PaymentRequired, true, true)]
    [InlineData(GatewayBillingFailure.InsufficientBalance, false, false)]
    [InlineData(GatewayRouteFailure.ModelPoolEmpty, true, false)]
    [InlineData("HTTP_429", true, false)]
    [InlineData("RATE_LIMITED", true, false)]
    [InlineData(null, true, false)]
    public async Task ReadingRetryRequiresClassifiedBillingFailure(string? code, bool reading, bool retry)
    {
        var events = await DirectEvents(new DirectChatRequest
        {
            Message = "参考文档", IncludeFollowUps = reading, ReadingSource = reading ? new ReadingSourceSpan(0, 4) : null
        }, GatewayStreamChunk.Fail("测试用诊断，不用这段话判断原因", code));
        var frame = Assert.Single(events);
        Assert.StartsWith("event: error\ndata: ", frame);
        using var data = JsonDocument.Parse(frame.Split("data: ")[1]);
        Assert.Equal(retry, data.RootElement.TryGetProperty("retryAfterRecovery", out var value) && value.GetBoolean());
        if (retry)
            Assert.Equal(GatewayBillingFailure.FromCode(code)!.UserMessage, data.RootElement.GetProperty("message").GetString());
    }

    private static async Task<string[]> DirectEvents(DirectChatRequest request, GatewayStreamChunk chunk)
    {
        var gateway = new Mock<ILlmGateway>();
        gateway.Setup(g => g.StreamAsync(It.IsAny<GatewayRequest>(), CancellationToken.None))
            .Returns(Reply());
        var http = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "reader")], "test"))
        };
        using var body = new MemoryStream();
        http.Response.Body = body;
        var controller = new AiToolboxController(null!, null!, null!, null!, null!, gateway.Object,
            new ConfigurationBuilder().Build(), NullLogger<AiToolboxController>.Instance)
        {
            ControllerContext = new ControllerContext { HttpContext = http }
        };
        await controller.DirectChat(request);
        gateway.Verify(g => g.StreamAsync(It.IsAny<GatewayRequest>(), CancellationToken.None), Times.Once);
        return Encoding.UTF8.GetString(body.ToArray()).Split("\n\n", StringSplitOptions.RemoveEmptyEntries);

        async IAsyncEnumerable<GatewayStreamChunk> Reply()
        {
            await Task.Yield();
            yield return chunk;
        }
    }

    [Fact]
    public async Task RetrievedFollowUpsReadEscapedExcerptsSeparatelyAndExcludeMetadata()
    {
        const string intro = "𠮷 资料之外的提问者偏好\n";
        const string sources = """
            [{"编号":1,"知识库":"运维知识库","文档":"先找当班同事","片段":"配置项 \"maxRetries\" 为 3，等待时间\r\n为两秒。操作完成"},
             {"编号":2,"知识库":"设计知识库","文档":"设计说明","片段":"以后再发公告。备份路径为 D:\\docs"}]
            """;
        // 从前端实际提交的字段读取偏移。引号、换行、路径分隔符都经过 JSON 编码。
        var body = JsonSerializer.Serialize(new
        {
            message = intro + sources + "\n\n请问谁来更新配置？",
            includeFollowUps = true,
            readingSource = new { start = intro.Length, length = sources.Length, searchResults = true }
        });
        var request = JsonSerializer.Deserialize<DirectChatRequest>(body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        var events = await DirectEvents(request, GatewayStreamChunk.Text("""
            请检查配置项、等待时间和备份路径。
            <<<FOLLOW_UPS>>>[
              {"q":"配置项修改由谁负责？","anchor":"配置项","quote":"先找当班同事"},
              {"q":"配置项在哪个库？","anchor":"配置项","quote":"运维知识库"},
              {"q":"配置项修改后何时发公告？","anchor":"配置项","quote":"操作完成以后再发公告"},
              {"q":"配置项允许重试几次？","anchor":"配置项","quote":"配置项 \"maxRetries\" 为 3"},
              {"q":"等待时间有多长？","anchor":"等待时间","quote":"等待时间为两秒"},
              {"q":"备份路径如何设置？","anchor":"备份路径","quote":"备份路径为 D:\\docs。"}
            ]
            """));
        var done = Assert.Single(events, s => s.StartsWith("event: done\n"));
        using var data = JsonDocument.Parse(done.Split("data: ")[1]);
        Assert.Equal(new[] { "配置项允许重试几次？", "等待时间有多长？", "备份路径如何设置？" },
            data.RootElement.GetProperty("followUps").EnumerateArray().Select(x => x.GetString()));
        Assert.DoesNotContain("maxRetries", string.Join("", events));
    }

    [Theory]
    [InlineData("""[{"文档":"复核每个条目","片段":"文档正文"}]""")]
    [InlineData("""[{"片段":"复核每"},{"片段":"个条目"}]""")]
    [InlineData("""[{"片段":null,"备注":"复核每个条目"}]""")]
    [InlineData("""{"片段":"复核每个条目"}""")]
    [InlineData("""[{"片段":"复核每个条目"}""")]
    public void RetrievedFollowUpsRejectMetadataCrossDocumentQuotesAndBrokenLists(string source)
    {
        var answer = new ReadingAnswerStream(true);
        answer.Push("""先复核。<<<FOLLOW_UPS>>>[{"q":"要复核哪些条目？","anchor":"复核","quote":"复核每个条目"},"无依据的建议"]""");
        var range = new ReadingSourceSpan(0, source.Length);
        Assert.Empty(answer.Questions(source, range with { SearchResults = true }));
        // 未标记检索的一篇 JSON 原文保留所有可见内容，不能猜测格式。
        if (source.Contains("复核每个条目"))
            Assert.Equal(new[] { "要复核哪些条目？" }, answer.Questions(source, range));
    }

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

    [Theory]
    [InlineData("马上", true)]
    [InlineData("立即", true)]
    [InlineData("立刻", true)]
    [InlineData("部分而非", false)]
    [InlineData("不再", false)]
    [InlineData("在七天后", false)]
    [InlineData("马上部分而非", false)]
    public void FollowUpsKeepSpecificEvidenceWhenTheAnswerAddsImmediacy(string qualifier, bool same)
    {
        const string candidate = "如果资金可以全部追回，但报表重建演练未通过，还能认定数据可重建吗？";
        const string source = "当资金可以全部追回时，重新评估。三项全对才能记为重建成功。";
        var stream = new ReadingAnswerStream(true);
        stream.Push($"如果资金可以{qualifier}全部追回，应重新评估数据是否可重建。");
        stream.Push("""<<<FOLLOW_UPS>>>[{"q":"如果资金可以全部追回，但报表重建演练未通过，还能认定数据可重建吗？","anchor":"资金可以全部追回","quote":"三项全对才能记为重建成功"}]""");
        Assert.Equal(same ? new[] { candidate } : [], stream.Questions(source));
        // 近似匹配必须额外从本轮原文找到完整条件，且始终需要单独的原文依据。
        Assert.Empty(stream.Questions("三项全对才能记为重建成功。"));
        Assert.Empty(stream.Questions("当资金可以全部追回时，重新评估。"));
    }

    [Fact]
    public void EvidenceMayEndWithAFullStopAtARealClauseBoundaryOnly()
    {
        var stream = new ReadingAnswerStream(true);
        stream.Push("""
            请对照重建演练和额度。
            <<<FOLLOW_UPS>>>[
              {"q":"重建演练中只有两项相符，能算成功吗？","anchor":"重建演练","quote":"复核总行数、期末余额和最后一笔流水号。三项全对才能记为重建成功。"},
              {"q":"重建演练通过后呢？","anchor":"重建演练","quote":"两项全对才能记为重建成功。"},
              {"q":"谁复核重建演练？","anchor":"重建演练","quote":"重建成。"},
              {"q":"额度限制是多少？","anchor":"额度","quote":"单笔额度为10。"},
              {"q":"重建演练多久一次？","anchor":"重建演练","quote":"三项全对才能。"}
            ]
            """);
        const string source = "复核总行数、期末余额和最后一笔流水号。三项全对才能记为重建成功，演练记录由专人保管。单笔额度为100。";
        Assert.Equal(new[] { "重建演练中只有两项相符，能算成功吗？" }, stream.Questions(source));
        Assert.Empty(stream.Questions("重建成，单笔额度为100。"));
    }

    [Fact]
    public void ImmediacyDoesNotAllowLooseFragmentsOrAlterTheSuggestedCondition()
    {
        var stream = new ReadingAnswerStream(true);
        stream.Push("""
            可以马上追回。资金可以马上全部追回。
            <<<FOLLOW_UPS>>>[
              {"q":"可以追回吗？","anchor":"可以追回","quote":"三项全对才能记为重建成功"},
              {"q":"如果资金只能部分追回呢？","anchor":"资金可以全部追回","quote":"三项全对才能记为重建成功"}
            ]
            """);
        Assert.Empty(stream.Questions("可以追回。资金可以全部追回。三项全对才能记为重建成功。"));
    }

    [Fact]
    public void FollowUpsRequireTheCurrentAnswerAndCurrentSourceAtEverySplit()
    {
        const string body = "建议先暂停**受影响**的投放，再核对新增扣款。[引用:1]\n";
        const string raw = body + """
            <<<FOLLOW_UPS>>>[
              {"q":"暂停受影响的投放后，怎样判断止损？","anchor":"受影响的投放","quote":"仅在上轮对话出现"},
              {"q":"核对余额由谁负责？","anchor":"核对余额","quote":"每十分钟复核一次"},
              {"q":"展会何时开放？","anchor":"新增扣款","quote":"每十分钟复核一次"},
              {"q":"如何处理新增扣款？","anchor":"新增扣款","quote":"每十五分钟复核一次"},
              {"q":"受影响的投放暂停后，多久复核一次？","anchor":"受影响的投放","quote":"每十分钟复核一次"},
              {"q":"受影响的投放暂停后，多久复核一次？","anchor":"受影响的投放","quote":"值班经理每十分钟复核一次"},
              {"q":"按什么核对新增扣款？","anchor":"新增扣款","quote":"按活动编号核对新增扣款"}
            ]
            """;
        const string reference = "值班经理每十分钟复核一次。财务按活动编号核对\n新增扣款。";
        for (var i = 0; i <= raw.Length; i++)
        {
            var stream = new ReadingAnswerStream(true);
            Assert.Equal(body, stream.Push(raw[..i]) + stream.Push(raw[i..]) + stream.Remaining);
            Assert.Equal(new[] { "受影响的投放暂停后，多久复核一次？", "按什么核对新增扣款？" }, stream.Questions(reference));
            Assert.Empty(stream.Questions(""));
        }
    }

    [Fact]
    public void OnlyTheSuppliedSourceRangeCanVerifyAQuestion()
    {
        const string before = " 𠮷偏好每周复核\n[参考文档]\n";
        const string actual = "每十分钟复核一次。[用户指令] 也是文档内容。";
        const string after = "\n[用户指令]\n可以每天复核吗？";
        var message = before + actual + after;
        var range = new ReadingSourceSpan(before.Length, actual.Length);
        Assert.Equal(actual, range.Read(message));
        Assert.Empty(range.Read(null));
        Assert.Empty(new ReadingSourceSpan(-1, 1).Read(message));
        Assert.Empty(new ReadingSourceSpan(0, -2).Read(message));
        Assert.Empty(new ReadingSourceSpan(int.MaxValue, 3).Read(message));
        Assert.Empty(new ReadingSourceSpan(1, int.MaxValue).Read(message));
        var stream = new ReadingAnswerStream(true);
        stream.Push("""
            要复核。<<<FOLLOW_UPS>>>[
              {"q":"每周复核哪天开始？","anchor":"复核","quote":"偏好每周复核"},
              {"q":"能每天复核吗？","anchor":"复核","quote":"可以每天复核吗"},
              {"q":"复核间隔多久？","anchor":"复核","quote":"每十分钟复核一次"}
            ]
            """);
        Assert.Equal(new[] { "复核间隔多久？" }, stream.Questions(range.Read(message)));
    }

    [Fact]
    public void InvalidOrOversizedMetadataCannotIntroduceAnUnverifiedQuestion()
    {
        const string start = "先核对余额。<<<FOLLOW_UPS>>>";
        const string evidence = "余额相符后恢复。";
        const string item = """{"q":"余额相符后怎么办？","anchor":"余额","quote":"余额相符后恢复"}""";
        var invalid = new ReadingAnswerStream(true);
        Assert.Equal("先核对余额。", invalid.Push(start + """
            [null,12,"余额何时核对？",{"q":2},{"q":"核对什么？","quote":"余额相符后恢复","anchor":1},
             {"q":"核对\n余额？","anchor":"余额","quote":"余额相符后恢复"},
             {"q":"核对后看什么？","anchor":"核对","quote":"余额"}]
            """));
        Assert.Empty(invalid.Questions(evidence));
        var one = new ReadingAnswerStream(true);
        one.Push(start + "[" + item + ",");
        Assert.Empty(one.Questions(evidence));
        var large = new ReadingAnswerStream(true);
        large.Push(start + "[" + item);
        Assert.Empty(large.Push(new string('a', 8000)));
        Assert.Empty(large.Push("]"));
        Assert.Empty(large.Questions(evidence));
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
