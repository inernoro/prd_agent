using System.IO.Compression;
using System.Net;
using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Moq;
using PrdAgent.Api.Tests.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models.Toolbox;
using PrdAgent.Core.Security;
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

    [Theory]
    [InlineData("reader", null, true, true)]
    [InlineData("reader", null, false, false)]
    [InlineData("reader", "agent-apikey", true, false)]
    [InlineData("reader", "apikey", true, false)]
    [InlineData("author", null, true, false)]
    public async Task PersonalSkill_OnlySignedInReaderMayResolveMissingPermissions(
        string requestedUser, string? authType, bool access, bool allowed)
    {
        var identity = new ClaimsIdentity([new Claim("sub", "reader"), new Claim("clientType", "admin"),
            new Claim("sessionKey", "reading-test")], "Bearer");
        if (authType != null) identity.AddClaim(new Claim("authType", authType));
        var permissions = new List<string> { AdminPermissionCatalog.DocumentStoreRead };
        if (access) permissions.Add(AdminPermissionCatalog.Access);
        var rights = new Mock<IAdminPermissionService>(MockBehavior.Strict);
        if (authType == null && requestedUser == "reader")
            rights.Setup(x => x.GetEffectivePermissionsAsync("reader", false, It.IsAny<CancellationToken>()))
                .ReturnsAsync(permissions);
        using var services = new ServiceCollection().AddSingleton(rights.Object).BuildServiceProvider();
        var http = new DefaultHttpContext { User = new ClaimsPrincipal(identity), RequestServices = services };

        Assert.Equal(allowed, await ReadingSkills.CanUseLocalSkillAsync(http, requestedUser, AdminPermissionCatalog.DocumentStoreRead));
        Assert.False(await ReadingSkills.CanUseLocalSkillAsync(http, requestedUser, AdminPermissionCatalog.AiToolboxUse));
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task PersonalSkills_UseReaderPermissionsWithoutInjectedClaims_AndKeepOwnership()
    {
        await using var fixture = await RunMongoFixture.CreateAsync("reading_skill");
        var db = fixture.Db;
        const string reader = "reader";
        var own = new ReprocessAgent { Key = "summary", OwnerUserId = reader, SystemPrompt = "列出交付" };
        var other = new ReprocessAgent { Key = "private", OwnerUserId = "other", SystemPrompt = "私有" };
        var builtin = new ReprocessAgent { Key = "system", Visibility = ReprocessAgentVisibility.System, SystemPrompt = "总结" };
        await db.ReprocessAgents.InsertManyAsync([own, other, builtin]);
        var tool = new ToolboxItem { Id = "tool", CreatedByUserId = reader, SystemPrompt = "列风险" };
        await db.ToolboxItems.InsertOneAsync(tool);
        var rights = new Mock<IAdminPermissionService>(MockBehavior.Strict);
        rights.Setup(x => x.GetEffectivePermissionsAsync(reader, false, It.IsAny<CancellationToken>()))
            .ReturnsAsync([AdminPermissionCatalog.Access, AdminPermissionCatalog.DocumentStoreRead, AdminPermissionCatalog.AiToolboxUse]);
        using var services = new ServiceCollection().AddSingleton(rights.Object).BuildServiceProvider();
        var identity = new ClaimsIdentity([new Claim("sub", reader), new Claim("clientType", "admin"),
            new Claim("sessionKey", "reading-test")], "Bearer");
        var http = new DefaultHttpContext { User = new ClaimsPrincipal(identity), RequestServices = services };
        Task<string?> Read(string id, string kind = "quick") =>
            ReadingSkills.ResolveAsync(db, http, reader, new ReadingSkillRef(kind, id));

        Assert.Equal(own.SystemPrompt, await Read(own.Id));
        Assert.Equal(builtin.SystemPrompt, await Read(builtin.Id));
        Assert.Equal(tool.SystemPrompt, await Read(tool.Id, "toolbox"));
        Assert.Null(await Read(other.Id));
        Assert.Null(await ReadingSkills.ResolveAsync(db, http, null, new ReadingSkillRef("quick", own.Id)));

        // 有权限快照时必须遵从本次请求，不能拿账号的完整权限补齐。
        identity.AddClaim(new Claim("permissions", AdminPermissionCatalog.Access));
        Assert.Null(await Read(own.Id));
        identity.AddClaim(new Claim("permissions", AdminPermissionCatalog.DocumentStoreRead));
        Assert.Equal(own.SystemPrompt, await Read(own.Id));
        Assert.Null(await Read(tool.Id, "toolbox"));
        rights.Verify(x => x.GetEffectivePermissionsAsync(reader, false, It.IsAny<CancellationToken>()), Times.Exactly(4));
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
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        storage.Setup(s => s.BuildUrlForKey(item.ZipKey)).Returns("/local-assets/" + item.ZipKey);
        var zipBytes = await MarketplaceSkillArchive.ReadAsync(item, storage.Object, factory.Object, default,
            "published", _ => Task.CompletedTask);
        Assert.Equal(item.ZipUrl, handler.Requested?.AbsoluteUri);
        Assert.Equal(guide, ReadingSkills.ReadGuide(zipBytes));
    }

    [Fact]
    public async Task LocalPackage_ReadsOnlyValidatedKey_RejectsUnpublishedMismatchedAndOversized()
    {
        var item = new MarketplaceSkill { Id = "b", ZipKey = "marketplace-skills/b/report.zip", ZipUrl = "/asset/report.zip" };
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        using var stream = new MemoryStream();
        using (var zip = new ZipArchive(stream, ZipArchiveMode.Create, true)) zip.CreateEntry("SKILL.md");
        storage.Setup(s => s.TryDownloadBytesAsync(item.ZipKey, It.IsAny<CancellationToken>())).ReturnsAsync(stream.ToArray());
        var clients = new Mock<IHttpClientFactory>(MockBehavior.Strict);
        Task<byte[]> Read() => MarketplaceSkillArchive.ReadAsync(item, storage.Object, clients.Object, default,
            "local", _ => Task.CompletedTask);
        Assert.Equal(stream.ToArray(), await Read());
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
