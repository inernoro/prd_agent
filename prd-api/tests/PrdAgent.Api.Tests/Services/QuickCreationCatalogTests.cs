using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class QuickCreationCatalogTests
{
    [Fact]
    public void Lesson_UsesSeparateDirectionWithoutMutatingTheDefaultGuide()
    {
        var template = QuickCreationCatalog.Find("sketchnote")!;
        var lesson = QuickCreationCatalog.FreezeWebDirection(template, true);
        var ordinary = QuickCreationCatalog.FreezeWebDirection(template);
        Assert.NotEqual(ordinary.PromptFingerprint, lesson.PromptFingerprint);
        Assert.Equal(template.GuideSha256, ordinary.PromptFingerprint);
        Assert.DoesNotContain("data-lesson-action", ordinary.GeneratePrompt);
        Assert.Contains("data-lesson-action", lesson.GeneratePrompt);
        Assert.Contains("系统字体", lesson.GeneratePrompt);
        Assert.Contains("data-lesson-result", lesson.GeneratePrompt);
    }

    [Fact]
    public void Lesson_BindsTheServerCopyAndRejectsMixedOrIncompleteReferences()
    {
        var source = new Attachment { AttachmentId = "a", QuickCreationKind = "kb", ExtractedText = "教材正文" };
        var entry = new LessonEntryRequest("a", "s", "e");
        var reference = Assert.Single(DesignArtifactsController.ResolveLessonReferences([entry], [source])!);
        Assert.Equal("e", reference.EntryId);
        Assert.Equal("s", reference.StoreId);
        Assert.Equal(QuickCreationCatalog.Hash("教材正文"u8.ToArray()), reference.ContentHash);
        Assert.Null(DesignArtifactsController.ResolveLessonReferences([], []));
        Assert.Null(DesignArtifactsController.ResolveLessonReferences([entry with { AttachmentId = "b" }], [source]));
        Assert.Null(DesignArtifactsController.ResolveLessonReferences([entry, entry], [source, source]));
        source.QuickCreationKind = "doc";
        Assert.Null(DesignArtifactsController.ResolveLessonReferences([entry], [source]));
    }

    [Fact]
    public void FixedV6Catalog_PreservesEveryOriginalGuideAndOnlyAllowsRegisteredIds()
    {
        var catalog = QuickCreationCatalog.Get();
        Assert.Equal(15, catalog.Categories.Count);
        Assert.Equal(99, catalog.Items.Count);
        Assert.NotNull(QuickCreationCatalog.Find("sketchnote"));
        Assert.Null(QuickCreationCatalog.Find("../sketchnote"));
        var categories = catalog.Categories.Select(item => item.Id).ToHashSet();
        foreach (var template in catalog.Items)
        {
            Assert.Contains(template.CategoryId, categories);
            var bytes = QuickCreationCatalog.ReadGuide(template);
            Assert.Equal(template.GuideSha256, QuickCreationCatalog.Hash(bytes));
            Assert.Equal($"styles/{template.Id}/STYLE.md", template.PromptRef);
            var direction = QuickCreationCatalog.FreezeWebDirection(template);
            Assert.Contains(template.PromptRef, direction.GeneratePrompt);
            Assert.False(string.IsNullOrWhiteSpace(direction.DesignSystemId));
            var workspaceFile = QuickCreationCatalog.FreezeWorkspaceGuide(new QuickCreationInput
            {
                TemplateId = template.Id, StyleSha256 = template.GuideSha256,
            });
            Assert.Equal(bytes, Convert.FromBase64String(workspaceFile.ContentBase64));
        }
    }
}
