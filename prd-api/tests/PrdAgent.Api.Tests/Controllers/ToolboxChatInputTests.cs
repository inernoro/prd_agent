using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class ToolboxChatInputTests
{
    private static readonly Attachment Doc = new()
    {
        UploaderId = "user", AttachmentId = "file", FileName = "稿件.md", ExtractedText = "名额为37"
    };
    private static readonly Attachment Image = new()
    {
        UploaderId = "user", AttachmentId = "image", MimeType = "image/png", StorageKey = "abc", Url = "old"
    };

    private static ToolboxChatInput? Prepare(DirectChatRequest request, params Attachment[] files) =>
        ToolboxChatInput.Build("系统", ToolboxChatInput.Question(request), request, "user", files,
            key => "https://example.test/" + key);

    [Fact]
    public void AttachmentOnlyKeepsTextAndStructuredImageWithCurrentAddress()
    {
        var input = Prepare(new DirectChatRequest { AttachmentIds = ["image", "file", "file"] }, Doc, Image)!;
        Assert.True(input.HasImages);
        var content = input.Messages[1]!["content"]!.AsArray();
        Assert.Equal(2, content.Count);
        var text = content[0]!["text"]!.GetValue<string>();
        Assert.StartsWith(ToolboxChatInput.FileQuestion, text);
        Assert.Equal(2, text.Split("名额为37").Length);
        Assert.Equal("https://example.test/abc", content[1]!["image_url"]!["url"]!.GetValue<string>());
    }

    [Fact]
    public void FollowUpUsesReadablePriorSourcesWithoutRepeatingThem()
    {
        var request = new DirectChatRequest
        {
            Message = "还可以增加吗？",
            History =
            [
                new() { Content = "有多少名额", AttachmentIds = ["image", "file", "past"] },
                new() { Role = "assistant", Content = "37" },
            ],
            AttachmentIds = ["file"]
        };
        var input = Prepare(request, Doc, Image)!;
        Assert.True(input.HasImages);
        Assert.Equal(4, input.Messages.Count);
        Assert.Equal(2, input.Messages[1]!["content"]!.AsArray().Count);
        Assert.Equal("37", input.Messages[2]!["content"]!.GetValue<string>());
        Assert.Contains("还可以增加吗？", input.Messages[3]!["content"]!.GetValue<string>());
        Assert.Contains("名额为37", input.Messages[3]!["content"]!.GetValue<string>());
    }

    [Fact]
    public void CurrentUnreadableFilesCannotBecomeSilentTextOnlyAnswers()
    {
        var request = new DirectChatRequest { Message = "分析所有资料", AttachmentIds = ["file", "other"] };
        Assert.Null(Prepare(request, Doc));
        Assert.Null(Prepare(request, Doc, new Attachment { AttachmentId = "other", UploaderId = "user" }));
        Assert.Null(Prepare(request, Doc, new Attachment { AttachmentId = "other", UploaderId = "someone", ExtractedText = "内容" }));
    }

    [Fact]
    public void TextQuestionsAndHistoryLimitsAreUnchanged()
    {
        var request = new DirectChatRequest
        {
            Message = "   继续   ",
            History = Enumerable.Range(1, 21).Select(i => new ChatHistoryMessage
                { Content = i.ToString(), AttachmentIds = i == 1 ? ["image"] : [] }).ToList()
        };
        Assert.Empty(ToolboxChatInput.Ids(request));
        var input = Prepare(request)!;
        Assert.False(input.HasImages);
        Assert.Equal(22, input.Messages.Count);
        Assert.Equal("2", input.Messages[1]!["content"]!.GetValue<string>());
        Assert.Equal("继续", input.Messages[21]!["content"]!.GetValue<string>());
    }
}
