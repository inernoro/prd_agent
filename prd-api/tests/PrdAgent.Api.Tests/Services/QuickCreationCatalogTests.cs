using System.Text;
using System.Text.Json;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class QuickCreationCatalogTests
{
    [Fact]
    public void Default_UsesNoGuideAndDoesNotEmbedTheRetiredCatalog()
    {
        QuickCreationCatalog.VerifyResources();
        Assert.True(QuickCreationCatalog.IsDefault(null));
        Assert.True(QuickCreationCatalog.IsDefault(QuickCreationCatalog.Default.Id));
        var input = new QuickCreationInput
        {
            TemplateId = QuickCreationCatalog.DefaultId, StyleSha256 = QuickCreationCatalog.StyleDigest(null),
        };
        Assert.True(QuickCreationCatalog.CanReuse(input));
        Assert.Null(QuickCreationCatalog.FreezeWorkspaceGuide(input));
        Assert.False(QuickCreationCatalog.IsSelectable("sketchnote"));
        Assert.False(QuickCreationCatalog.IsSelectable("../sketchnote"));
        input.TemplateId = "sketchnote";
        Assert.False(QuickCreationCatalog.CanReuse(input));
    }

    [Fact]
    public void StyleLibrary_UsesTheAuthenticatedOwnersPrimaryKey()
    {
        var args = new RenderArgs<QuickCreationStyleLibrary>(BsonSerializer.LookupSerializer<QuickCreationStyleLibrary>(), BsonSerializer.SerializerRegistry);
        var alice = DesignArtifactsController.OwnedQuickCreationStyleLibrary("alice").Render(args);
        var bob = DesignArtifactsController.OwnedQuickCreationStyleLibrary("bob").Render(args);
        Assert.Equal(new BsonDocument("_id", "alice"), alice);
        Assert.Equal(new BsonDocument("_id", "bob"), bob);
    }

    [Theory]
    [InlineData("")]
    [InlineData("没有标题")]
    [InlineData("# 只有标题")]
    [InlineData("## 次级标题\n正文")]
    [InlineData("# 名称\n\0正文")]
    public void Upload_RejectsInvalidMarkdown(string text) =>
        Assert.Null(QuickCreationCatalog.ParseUpload(Encoding.UTF8.GetBytes(text)));

    [Fact]
    public void Upload_RejectsInvalidUtf8AndOversize()
    {
        Assert.Null(QuickCreationCatalog.ParseUpload([0xff, 0xfe, 0x00]));
        Assert.Null(QuickCreationCatalog.ParseUpload(Encoding.UTF8.GetBytes("# 大文件\n" + new string('x', QuickCreationCatalog.MaxStyleBytes))));
    }

    [Fact]
    public void Upload_FreezesContentInTaskWithoutExposingItInJson()
    {
        var style = Assert.IsType<QuickCreationUserStyle>(QuickCreationCatalog.ParseUpload(
            Encoding.UTF8.GetBytes("\uFEFF# 工程手册\r\n\r\n正文仅采用疏朗两栏。\r\n")));
        var same = QuickCreationCatalog.ParseUpload(Encoding.UTF8.GetBytes("# 工程手册\n正文仅采用疏朗两栏。"));
        var next = QuickCreationCatalog.ParseUpload(Encoding.UTF8.GetBytes("# 工程手册\n下一版采用单栏。"));
        Assert.Equal(style, same);
        Assert.NotEqual(next?.Id, style.Id);
        Assert.Equal("工程手册", QuickCreationCatalog.ToTemplate(style).Name);
        var input = new QuickCreationInput { TemplateId = style.Id, StyleSha256 = style.Sha256, UserStyle = style };
        var workspaceFile = Assert.IsType<DesignWorkspaceFile>(QuickCreationCatalog.FreezeWorkspaceGuide(input.ApproveTrial()));
        Assert.Equal("brief/user-style.md", workspaceFile.Path);
        Assert.Equal(style.Sha256, workspaceFile.Sha256);
        Assert.Equal(style.Markdown, Encoding.UTF8.GetString(Convert.FromBase64String(workspaceFile.ContentBase64)));
        Assert.DoesNotContain("UserStyle", JsonSerializer.Serialize(input));
        var persisted = BsonSerializer.Deserialize<QuickCreationInput>(input.ToBson());
        Assert.Equal(style, persisted.UserStyle);
        Assert.True(QuickCreationCatalog.CanReuse(persisted));
        Assert.DoesNotContain("Markdown", JsonSerializer.Serialize(QuickCreationCatalog.ToTemplate(style)));
        input.UserStyle = style with { Markdown = "other" };
        Assert.False(QuickCreationCatalog.CanReuse(input));
    }
}
