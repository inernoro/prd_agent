using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class QuickCreationTitleTests
{
    [Theory]
    [InlineData("# 让架构决策可追溯\n\n第一幕", "让架构决策可追溯")]
    [InlineData("---\ntags: [培训]\n---\n\n# 新人入职课 ##\n\n正文", "新人入职课")]
    [InlineData("项目复盘\n========\n\n正文", "项目复盘")]
    [InlineData("这是一段正文。\n\n# 第一节", "快速创作视频 · 水彩笔刷")]
    [InlineData("```md\n# 代码里的标题\n```", "快速创作视频 · 水彩笔刷")]
    public void PastedFilePlaceholdersDoNotBecomeWorkTitles(string text, string expected)
    {
        var source = new Attachment { FileName = "粘贴的正文.md", ExtractedText = text };
        Assert.Equal(expected, DesignArtifactsController.ResolveQuickCreationTitle(
            source, "快速创作视频 · 水彩笔刷", "粘贴的正文", null));
    }

    [Fact]
    public void UsesExplicitAndUploadedTitles()
    {
        var paste = new Attachment { FileName = "粘贴的正文.md", ExtractedText = "# 稿件标题" };
        var upload = new Attachment { FileName = "现有文档名称.md", ExtractedText = "# 稿内说明" };
        Assert.Equal("我选的片名", DesignArtifactsController.ResolveQuickCreationTitle(paste, "备用标题", "我选的片名"));
        Assert.Equal("现有文档名称", DesignArtifactsController.ResolveQuickCreationTitle(upload, "备用标题"));
    }
}
