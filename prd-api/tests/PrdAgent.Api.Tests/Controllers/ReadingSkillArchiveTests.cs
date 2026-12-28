using System.IO.Compression;
using System.Net;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Controllers.Api.MarketplaceSkills;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class ReadingSkillArchiveTests
{
    [Fact]
    public void EmptyQuestionRequiresExplicitSkill_AndNeverChangesTypedInstructions()
    {
        var skill = new ReadingSkillRef("market", "a");
        Assert.Empty(ReadingSkills.Question("  ", null));
        Assert.Contains("所选技能", ReadingSkills.Question(" ", skill));
        Assert.Equal("看看", ReadingSkills.Question(" 看看 ", skill));
        Assert.Equal("1", ReadingSkills.Question("1", skill));
    }

    private sealed class ArchiveHandler(byte[] bytes) : HttpMessageHandler
    {
        public Uri? Requested { get; private set; }
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requested = request.RequestUri;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(bytes) });
        }
    }

    [Theory]
    [InlineData("monthly-report/SKILL.md", "monthly-report.zip")]
    [InlineData("SKILL.md", "v2/goal-pipeline-board.zip")]
    public async Task PublishedPackage_ReadsFullGuideFromSameSourceAsPreview(string path, string file)
    {
        using var buffer = new MemoryStream();
        var guide = new string('月', 2400) + "统计完成率";
        using (var zip = new ZipArchive(buffer, ZipArchiveMode.Create, true))
        {
            zip.CreateEntry("__MACOSX/SKILL.md");
            using var writer = new StreamWriter(zip.CreateEntry(path).Open());
            writer.Write(guide);
        }
        var item = new MarketplaceSkill { Id = "a", ZipKey = $"marketplace-skills/a/{file}", ZipSizeBytes = buffer.Length };
        item.ZipUrl = "https://cdn.example.org/public/" + item.ZipKey;
        var handler = new ArchiveHandler(buffer.ToArray());
        var factory = new Mock<IHttpClientFactory>(MockBehavior.Strict);
        factory.Setup(x => x.CreateClient("SafeOutbound")).Returns(() => new HttpClient(handler));
        var zipBytes = await MarketplaceSkillArchive.ReadAsync(item, new Mock<IAssetStorage>(MockBehavior.Strict).Object,
            factory.Object, default);
        Assert.Equal(item.ZipUrl, handler.Requested?.AbsoluteUri);
        Assert.Equal(guide, ReadingSkills.ReadGuide(zipBytes));
    }

    [Fact]
    public async Task LocalPackage_ReadsOnlyValidatedKey_RejectsUnpublishedMismatchedAndOversized()
    {
        var item = new MarketplaceSkill { Id = "b", ZipKey = "marketplace-skills/b/report.zip", ZipUrl = "/asset/report.zip" };
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        storage.Setup(s => s.TryDownloadBytesAsync(item.ZipKey, It.IsAny<CancellationToken>())).ReturnsAsync(new byte[] { 1 });
        var clients = new Mock<IHttpClientFactory>(MockBehavior.Strict);
        Task<byte[]> Read() => MarketplaceSkillArchive.ReadAsync(item, storage.Object, clients.Object, default);
        Assert.Single(await Read());
        item.IsPublic = false;
        await Assert.ThrowsAsync<InvalidDataException>(Read);
        item.IsPublic = true;
        item.ZipSizeBytes = MarketplaceSkillArchive.MaxBytes + 1;
        await Assert.ThrowsAsync<InvalidDataException>(Read);
        item.ZipSizeBytes = 1;
        item.ZipUrl = "https://example.org/marketplace-skills/a/report.zip";
        await Assert.ThrowsAsync<InvalidDataException>(Read);
        item.ZipUrl = "https://user@example.org/" + item.ZipKey;
        await Assert.ThrowsAsync<InvalidDataException>(Read);
        item.ZipKey = "marketplace-skills/b/../report.zip";
        await Assert.ThrowsAsync<InvalidDataException>(Read);
        storage.Verify(s => s.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Once);
    }
}
