using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;
using Xunit.Abstractions;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Wordprocessing;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Bson.Serialization.Attributes;
using PrdAgent.Infrastructure.Services.DocumentStore;

namespace PrdAgent.Api.Tests.Services;

[Trait("Category", TestCategories.Integration)]
public sealed class DesignKnowledgeOriginalWorkspaceTests
{
    private readonly ITestOutputHelper _output;
    public DesignKnowledgeOriginalWorkspaceTests(ITestOutputHelper output) => _output = output;

    [Fact]
    public async Task LocalDelivery_KnowledgePickerAndSnapshotUseManualHeadingWithoutRenamingEntry()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        await f.Db.DocumentEntries.UpdateOneAsync(e => e.Id == f.Entry.Id,
            Builders<DocumentEntry>.Update.Set(e => e.Title, "新建文档").Set(e => e.Summary, "# 归档审核规则\n\n## 分工"));
        var result = Assert.IsType<OkObjectResult>(await f.DocumentController("owner").ListEntries(f.Store.Id, all: true, excludeFolders: true));
        Assert.Equal("归档审核规则", JsonSerializer.SerializeToElement(result.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("data").GetProperty("items")[0].GetProperty("title").GetString());
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", await f.ReferencesAsync(), default);
        Assert.Equal("归档审核规则", Assert.Single(frozen.KnowledgeReferences).Title);
        Assert.Equal("新建文档", (await f.Db.DocumentEntries.Find(e => e.Id == f.Entry.Id).SingleAsync()).Title);
    }

    [Fact]
    public async Task LocalDelivery_CheckingForMoreCorrectionsDoesNotAcknowledgeARejectedDraft()
    {
        await using var f = await Fixture.CreateAsync();
        var run = await f.NewRunAsync([]);
        await f.Db.DesignArtifactRuns.UpdateOneAsync(x => x.Id == run.Id, Builders<DesignArtifactRun>.Update
            .Set(x => x.DeliveryTemplateId, "team-tutorial").Set(x => x.DeliveryCorrectionRevision, 1));
        var broker = new Mock<IDesignArtifactWorkspaceBroker>();
        broker.Setup(b => b.ValidateDeliveryFeedbackAsync(run.Id, "ticket", It.IsAny<CancellationToken>())).ReturnsAsync("worker");
        var api = new DesignArtifactRuntimeController(broker.Object, Mock.Of<IHttpClientFactory>(), new ConfigurationBuilder().Build(),
            NullLogger<DesignArtifactRuntimeController>.Instance, db: f.Db);
        async Task<DesignArtifactRun> Check(bool peek)
        {
            var http = new DefaultHttpContext();
            http.Request.Headers.Authorization = "Bearer ticket";
            http.Request.Body = new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(new { appliedRevision = 1, close = false, peek }));
            api.ControllerContext = new ControllerContext { HttpContext = http };
            Assert.IsType<OkObjectResult>(await api.SyncDeliveryCorrections(run.Id, default));
            return await f.Db.DesignArtifactRuns.Find(x => x.Id == run.Id).SingleAsync();
        }
        var pending = await Check(true);
        Assert.Equal(0, pending.DeliveryAppliedRevision);
        Assert.Null(pending.DeliveryCorrectionsClosedAt);
        Assert.Equal(1, (await Check(false)).DeliveryAppliedRevision);
    }

    [Fact]
    public async Task LocalDelivery_ArchiveOriginalSurvivesOnlyWithUnchangedBindingAndPermission()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", await f.ReferencesAsync(), default);
        var authority = await f.Resolver.CaptureArchiveAuthorityAsync("owner", frozen.KnowledgeReferences, frozen.Originals, default);
        var stamp = DateTime.UtcNow;
        var binding = MongoDB.Bson.Serialization.BsonSerializer.Deserialize<DesignKnowledgeOriginalSnapshot>(frozen.Originals.ToBson());
        f.Storage.Setup(x => x.TryDownloadBytesAsync(f.Attachment.StorageKey!, It.IsAny<CancellationToken>())).ReturnsAsync((byte[]?)null);
        Task Read(string user) => f.Resolver.RequireArchiveReadAccessAsync(user, frozen.KnowledgeReferences, binding, authority, stamp, default);
        await Read("owner");
        Assert.DoesNotContain(Convert.ToBase64String(f.UploadBytes), System.Text.Json.JsonSerializer.Serialize(binding));
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => Read("outsider"));
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Resolver.ReadWorkspaceOriginalsAsync("owner", frozen.KnowledgeReferences, binding, default));
        var replaced = f.UploadBytes.ToArray();
        replaced[0] ^= 1;
        f.Storage.Setup(x => x.TryDownloadBytesAsync(f.Attachment.StorageKey!, It.IsAny<CancellationToken>())).ReturnsAsync(replaced);
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => Read("owner"));
        f.Storage.Setup(x => x.TryDownloadBytesAsync(f.Attachment.StorageKey!, It.IsAny<CancellationToken>())).ReturnsAsync((byte[]?)null);
        await f.Db.Attachments.UpdateOneAsync(a => a.AttachmentId == f.Attachment.AttachmentId,
            Builders<Attachment>.Update.Set(a => a.StorageKey, "changed.txt"));
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => Read("owner"));
    }

    [Fact]
    public async Task NewWorkspace_AfterLocalRestart_VerifiesExactTextAgainstOriginalAddressAndFreezesIt()
    {
        await using var f = await Fixture.CreateAsync();
        f.UploadBytes = Encoding.UTF8.GetBytes("# 归档审核规则\r\n\r\n审核人逐包确认。\n");
        await f.UploadAsync(fileName: "归档审核规则.md", mime: "text/markdown");
        await f.Local.DeleteByKeyAsync(f.Attachment.StorageKey!, default);
        var sources = await f.ReferencesAsync();
        var resolved = await f.Resolver.ResolveWorkspaceForRunAsync("owner", sources, default);
        var bound = MongoDB.Bson.Serialization.BsonSerializer.Deserialize<DesignKnowledgeOriginalSnapshot>(resolved.Originals.ToBson());
        var files = await f.Resolver.ReadWorkspaceOriginalsAsync("owner", resolved.KnowledgeReferences, bound, default);
        var file = Assert.Single(files);
        Assert.Equal(f.UploadBytes, Convert.FromBase64String(file.ContentBase64));
        Assert.Equal(Hash(f.UploadBytes), file.Sha256);
        Assert.Null(await f.Local.TryDownloadBytesAsync(f.Attachment.StorageKey!, default));
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() =>
            f.Resolver.ReadWorkspaceOriginalsAsync("outsider", resolved.KnowledgeReferences, bound, default));
        await f.Db.Attachments.UpdateOneAsync(a => a.AttachmentId == f.Attachment.AttachmentId,
            Builders<Attachment>.Update.Set(a => a.ExtractedText, f.Attachment.ExtractedText!.Replace("确认", "拒绝")));
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() =>
            f.Resolver.ReadWorkspaceOriginalsAsync("owner", resolved.KnowledgeReferences, bound, default));
    }

    [Theory]
    [InlineData("changed")]
    [InlineData("missing")]
    [InlineData("untrusted")]
    [InlineData("remote")]
    [InlineData("denied")]
    public async Task NewWorkspace_MissingLocalOriginal_NeverSubstitutesUnverifiedText(string reason)
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        var refs = await f.ReferencesAsync();
        if (reason == "remote") f.Storage.As<IAssetStorageRuntimeInfo>().SetupGet(m => m.ProviderName).Returns("cos");
        if (reason == "untrusted") f.Attachment.StorageKey = "_it/stable-smoke-document/" + Hash(f.UploadBytes) + ".txt";
        if (reason == "missing") f.Attachment.ExtractedText = null;
        if (reason == "changed") f.Attachment.ExtractedText = new string('x', f.UploadBytes.Length);
        await f.Db.Attachments.ReplaceOneAsync(a => a.AttachmentId == f.Attachment.AttachmentId, f.Attachment);
        var download = f.Storage.Setup(x => x.TryDownloadBytesAsync(f.Attachment.StorageKey!, It.IsAny<CancellationToken>()));
        if (reason == "denied") download.ThrowsAsync(new UnauthorizedAccessException());
        else download.ReturnsAsync((byte[]?)null);
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() =>
            f.Resolver.ResolveWorkspaceForRunAsync("owner", refs, default));
    }

    [Fact]
    public async Task OrdinaryUpload_FrozenKnowledge_PrepareContainsOriginalBytesAndNoStorageKey()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        _output.WriteLine("synthetic-original kind=txt sha256={0} bytes={1}", Hash(f.UploadBytes), f.UploadBytes.Length);
        Assert.False(string.IsNullOrWhiteSpace(f.Attachment.StorageKey));
        var refs = await f.ReferencesAsync();
        var snapshot = await f.Resolver.ResolveWorkspaceForRunAsync("owner", refs, default);
        var run = await f.NewRunAsync(snapshot.KnowledgeReferences, snapshot.Originals);
        await f.Broker().PrepareAsync(run, null, default);
        var package = await f.PackageAsync(run);
        Assert.Equal(3, package.Files.Count);
        var original = Assert.Single(package.Files, x => x.Path.EndsWith("/source.txt", StringComparison.Ordinal));
        Assert.Equal(f.UploadBytes, Convert.FromBase64String(original.ContentBase64));
        Assert.Equal(Hash(f.UploadBytes), original.Sha256);
        var publicSnapshot = JsonSerializer.Serialize(run.KnowledgeReferences, DesignArtifactWorkspaceContract.JsonOptions);
        Assert.DoesNotContain(f.Attachment.StorageKey!, publicSnapshot);
        var task = Encoding.UTF8.GetString(Convert.FromBase64String(package.Files[0].ContentBase64));
        Assert.DoesNotContain(f.Attachment.StorageKey!, task);
        Assert.Contains(original.Sha256, task);
        Assert.DoesNotContain(f.Attachment.StorageKey!, JsonSerializer.Serialize(run));
    }

    [Fact]
    public async Task OrdinaryDocxUpload_RoundTripsRawBinaryAndBsonWithoutBreakingOldRunReader()
    {
        await using var f = await Fixture.CreateAsync();
        f.UploadBytes = Docx();
        Assert.Contains(f.UploadBytes, b => b > 127);
        await f.UploadAsync(fileName: "source.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        _output.WriteLine("synthetic-original kind=docx sha256={0} bytes={1}", Hash(f.UploadBytes), f.UploadBytes.Length);
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", await f.ReferencesAsync(), default);
        var run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        run = await f.Db.DesignArtifactRuns.Find(x => x.Id == run.Id).SingleAsync();
        Assert.Equal(f.Attachment.StorageKey, run.KnowledgeOriginals!.References[0].File!.StorageKey);
        var document = run.ToBsonDocument();
        var old = BsonSerializer.Deserialize<LegacyRunShape>(document);
        Assert.Equal(run.KnowledgeReferences[0].ContentHash, old.KnowledgeReferences[0].ContentHash);
        // A rolling deployment must not rely on the reader's global ignore-extra-fields
        // convention. Verify the actual frozen source still uses only the legacy fields.
        var fields = typeof(LegacyKnowledgeShape).GetProperties().Select(p => p.Name).ToHashSet();
        Assert.All(document["KnowledgeReferences"].AsBsonArray[0].AsBsonDocument.Names, name => Assert.Contains(name, fields));
        await f.Broker().PrepareAsync(run, null, default);
        var original = Assert.Single((await f.PackageAsync(run)).Files, x => x.Path.EndsWith("/source.docx", StringComparison.Ordinal));
        Assert.Equal(f.UploadBytes, Convert.FromBase64String(original.ContentBase64));
    }

    [Theory]
    [InlineData("bytes")]
    [InlineData("missing")]
    [InlineData("key")]
    [InlineData("mime")]
    [InlineData("name")]
    [InlineData("size")]
    [InlineData("binding")]
    [InlineData("permission")]
    public async Task Prepare_RejectsChangedOriginalOrPermissionBeforeInputIsPersisted(string change)
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", await f.ReferencesAsync(), default);
        var run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        switch (change)
        {
            case "bytes":
                var changed = f.UploadBytes.ToArray(); changed[0] ^= 1;
                f.Storage.Setup(x => x.TryDownloadBytesAsync(f.Attachment.StorageKey!, It.IsAny<CancellationToken>())).ReturnsAsync(changed); break;
            case "missing": f.Storage.Setup(x => x.TryDownloadBytesAsync(f.Attachment.StorageKey!, It.IsAny<CancellationToken>())).ReturnsAsync((byte[]?)null); break;
            case "key": f.Attachment.StorageKey = "prd-agent/doc/replaced.txt"; break;
            case "mime": f.Attachment.MimeType = "application/octet-stream"; break;
            case "name": f.Attachment.FileName = "different.txt"; break;
            case "size": f.Attachment.Size++; break;
            case "binding":
                await f.Db.DocumentEntries.UpdateOneAsync(x => x.Id == f.Entry.Id, Builders<DocumentEntry>.Update.Set(x => x.AttachmentId, null)); break;
            case "permission":
                await f.Db.DocumentStores.UpdateOneAsync(x => x.Id == f.Store.Id, Builders<DocumentStore>.Update.Set(x => x.OwnerId, "other")); break;
        }
        if (change is "key" or "mime" or "name" or "size")
            await f.Db.Attachments.ReplaceOneAsync(x => x.AttachmentId == f.Attachment.AttachmentId, f.Attachment);
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Broker().PrepareAsync(run, null, default));
        await f.AssertUnpreparedAsync(run);
    }

    [Fact]
    public async Task Prepare_RejectsPermissionRevokedDuringOriginalRead()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", await f.ReferencesAsync(), default);
        var run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        f.BeforeRead = async _ => await f.Db.DocumentStores.UpdateOneAsync(x => x.Id == f.Store.Id, Builders<DocumentStore>.Update.Set(x => x.OwnerId, "other"));
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Broker().PrepareAsync(run, null, default));
        await f.AssertUnpreparedAsync(run);
    }

    [Fact]
    public async Task LegacyRun_DoesNotBackfillOriginals_AndTextResolutionNeedsNoBinaryStorage()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        await f.Db.Attachments.UpdateOneAsync(x => x.AttachmentId == f.Attachment.AttachmentId,
            Builders<Attachment>.Update.Set(x => x.StorageKey, null).Set(x => x.Url, "https://untrusted.example/private-source"));
        var refs = await f.ReferencesAsync();
        var legacy = await f.Resolver.ResolveForRunAsync("owner", refs, default);
        Assert.Empty(f.Reads);
        var run = await f.NewRunAsync(legacy);
        await f.Broker().PrepareAsync(run, null, default);
        Assert.Equal(2, (await f.PackageAsync(run)).Files.Count);
        Assert.Null(run.KnowledgeOriginals);
        Assert.Empty(f.Reads);
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Resolver.ResolveWorkspaceForRunAsync("owner", refs, default));
        Assert.Empty(f.Reads); // A URL is not a trusted object key.
    }

    [Fact]
    public async Task DocumentOnly_IsExplicitlyFrozenWithoutOriginal_ThenAttachmentInsertionIsRejected()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        await f.Db.DocumentEntries.UpdateOneAsync(x => x.Id == f.Entry.Id, Builders<DocumentEntry>.Update.Set(x => x.AttachmentId, null));
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", await f.ReferencesAsync(), default);
        Assert.Null(Assert.Single(frozen.Originals.References).File);
        Assert.Empty(f.Reads);
        var run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        await f.Broker().PrepareAsync(run, null, default);
        Assert.Equal(2, (await f.PackageAsync(run)).Files.Count);
        run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        await f.Db.DocumentEntries.UpdateOneAsync(x => x.Id == f.Entry.Id, Builders<DocumentEntry>.Update.Set(x => x.AttachmentId, f.Attachment.AttachmentId));
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Broker().PrepareAsync(run, null, default));
        await f.AssertUnpreparedAsync(run);
    }

    /// <summary>
    /// 录音条目：附件是音频（远超工作区上限），正文是写回同一条目的转录稿。
    /// 「用会议录音生成网页」必须拿转录稿当来源，而不是把音频当原件冻结后整条失败。
    /// </summary>
    [Fact]
    public async Task RecordingEntry_TranscriptIsSource_AudioPayloadIsNotFrozenAsOriginal()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        var audioBytes = new byte[checked((int)DesignArtifactWorkspaceBroker.MaxInputBytes * 2)];
        var stored = await f.Local.SaveAsync(audioBytes, "audio/webm", default);
        var audio = new Attachment
        {
            UploaderId = "owner", FileName = "meeting.webm", MimeType = "audio/webm",
            Size = audioBytes.LongLength, Url = stored.Url, StorageKey = stored.Key, Type = AttachmentType.Document,
        };
        await f.Db.Attachments.InsertOneAsync(audio);
        await f.Db.DocumentEntries.UpdateOneAsync(x => x.Id == f.Entry.Id,
            Builders<DocumentEntry>.Update.Set(x => x.AttachmentId, audio.AttachmentId).Set(x => x.ContentType, "audio/webm"));

        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", await f.ReferencesAsync(), default);

        var source = Assert.Single(frozen.KnowledgeReferences);
        Assert.Equal(Encoding.UTF8.GetString(f.UploadBytes), source.Content);
        Assert.Null(Assert.Single(frozen.Originals.References).File);
        Assert.Empty(f.Reads);
        var run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        await f.Broker().PrepareAsync(run, null, default);
        Assert.Equal(2, (await f.PackageAsync(run)).Files.Count);
        Assert.Empty(f.Reads);

        // 冻结后把音频换成一份可当原件的文本附件：仍按「原件变化」拒绝，例外只放行音视频载荷。
        run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        await f.Db.DocumentEntries.UpdateOneAsync(x => x.Id == f.Entry.Id,
            Builders<DocumentEntry>.Update.Set(x => x.AttachmentId, f.Attachment.AttachmentId));
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Broker().PrepareAsync(run, null, default));
        await f.AssertUnpreparedAsync(run);
    }

    [Fact]
    public async Task OversizedBinary_DoesNotRestrictTextOnlyCallers_ButCannotCreateWorkspaceSnapshot()
    {
        await using var f = await Fixture.CreateAsync();
        f.UploadBytes = Docx(checked((int)DesignArtifactWorkspaceBroker.MaxInputBytes + 4096));
        Assert.True(f.UploadBytes.Length > DesignArtifactWorkspaceBroker.MaxInputBytes);
        await f.UploadAsync(fileName: "source.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        var refs = await f.ReferencesAsync();
        Assert.Single(await f.Resolver.ResolveForRunAsync("owner", refs, default));
        Assert.Empty(f.Reads);
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Resolver.ResolveWorkspaceForRunAsync("owner", refs, default));
        Assert.Empty(f.Reads);
    }

    [Fact]
    public async Task ReadablePublicKnowledge_CanFreezeOriginal_ButCannotGrantUploadPermission()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        await f.Db.DocumentStores.UpdateOneAsync(x => x.Id == f.Store.Id, Builders<DocumentStore>.Update.Set(x => x.IsPublic, true));
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("reader", await f.ReferencesAsync(), default);
        Assert.NotNull(frozen.Originals.References[0].File);
        Assert.IsType<NotFoundObjectResult>(await f.UploadResultAsync("reader"));
    }

    [Fact]
    public async Task OriginalContentHash_ParticipatesInBaseRevisionEvenWhenTextIsUnchanged()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        var refs = await f.ReferencesAsync();
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", refs, default);
        var run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        var files = await f.Resolver.ReadWorkspaceOriginalsAsync("owner", frozen.KnowledgeReferences, frozen.Originals, default);
        var first = DesignArtifactWorkspaceContract.BuildInputPackage(run, null, originalFiles: files).BaseRevision;
        var changed = f.UploadBytes.ToArray(); changed[0] ^= 1;
        f.Storage.Setup(x => x.TryDownloadBytesAsync(f.Attachment.StorageKey!, It.IsAny<CancellationToken>())).ReturnsAsync(changed);
        var next = await f.Resolver.ResolveWorkspaceForRunAsync("owner", refs, default);
        Assert.Equal(frozen.KnowledgeReferences[0].ContentHash, next.KnowledgeReferences[0].ContentHash);
        files = await f.Resolver.ReadWorkspaceOriginalsAsync("owner", next.KnowledgeReferences, next.Originals, default);
        Assert.NotEqual(first, DesignArtifactWorkspaceContract.BuildInputPackage(run, null, originalFiles: files).BaseRevision);
    }

    [Fact]
    public async Task WorkspaceOriginals_MissingReaderFailsClosed_WithoutPreparingInput()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", await f.ReferencesAsync(), default);
        var run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.Broker(includeResolver: false).PrepareAsync(run, null, default));
        await f.AssertUnpreparedAsync(run);
    }

    private static byte[] Docx(int binaryBytes = 0)
    {
        using var stream = new MemoryStream();
        using (var document = WordprocessingDocument.Create(stream, DocumentFormat.OpenXml.WordprocessingDocumentType.Document))
        {
            var main = document.AddMainDocumentPart();
            main.Document = new Document(new Body(new Paragraph(new DocumentFormat.OpenXml.Wordprocessing.Run(new Text("Synthetic document with original binary bytes.")))));
            if (binaryBytes > 0)
            {
                var image = main.AddImagePart(ImagePartType.Png);
                using var content = new MemoryStream(RandomNumberGenerator.GetBytes(binaryBytes));
                image.FeedData(content); // Unreferenced binary part does not enlarge extracted prose.
            }
            main.Document.Save();
        }
        return stream.ToArray();
    }

    [Theory]
    [InlineData(false, DesignArtifactRuntimes.OpenDesign, false)]
    [InlineData(true, DesignArtifactRuntimes.OpenDesign, false)]
    [InlineData(false, DesignArtifactRuntimes.MapGateway, false)]
    [InlineData(true, DesignArtifactRuntimes.MapGateway, false)]
    [InlineData(false, DesignArtifactRuntimes.OpenDesign, true)]
    [InlineData(true, DesignArtifactRuntimes.OpenDesign, true)]
    [InlineData(false, DesignArtifactRuntimes.MapGateway, true)]
    [InlineData(true, DesignArtifactRuntimes.MapGateway, true)]
    public async Task CreationEntryPoints_AlwaysFreezeForOpenDesignEvenForLegacyRuntime_BeforeQueueing_AndRejectMissingKey(bool edit, string runtime, bool missingKey)
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        if (missingKey) await f.Db.Attachments.UpdateOneAsync(x => x.AttachmentId == f.Attachment.AttachmentId, Builders<Attachment>.Update.Set(x => x.StorageKey, null));
        var refs = await f.ReferencesAsync();
        var provider = new Mock<IDesignArtifactProviderCatalog>(MockBehavior.Strict);
        provider.Setup(x => x.FindAsync("owner", DesignArtifactRuntimes.OpenDesign, CancellationToken.None)).ReturnsAsync(new DesignArtifactProviderCapability(
            DesignArtifactRuntimes.OpenDesign, "OpenDesign", DesignArtifactAdapterKinds.RemoteAgent,
            DesignArtifactExecutionOwners.CdsRemoteAgent, DesignArtifactIsolationModes.SessionContainer,
            [DesignArtifactTypes.WebPage], [DesignArtifactOperations.Edit, DesignArtifactOperations.Generate], [DesignArtifactSourceSurfaces.WebHosting],
            Configured: true, Healthy: true, Enabled: true, Reason: null, ConnectionId: "test-connection"));
        var queue = new Mock<IRunQueue>(MockBehavior.Strict);
        queue.Setup(x => x.EnqueueAsync(RunKinds.DesignArtifact, It.IsAny<string>(), CancellationToken.None))
            .Returns(async (string kind, string id, CancellationToken ct) =>
            {
                var persisted = await f.Db.DesignArtifactRuns.Find(x => x.Id == id).SingleAsync(ct);
                Assert.NotNull(persisted.KnowledgeOriginals);
                if (persisted.KnowledgeOriginals != null)
                    Assert.Equal(f.Attachment.StorageKey, Assert.Single(persisted.KnowledgeOriginals.References).File!.StorageKey);
            });
        var context = new ControllerContext { HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "owner")], "test")) } };
        IActionResult result;
        if (edit)
        {
            const string html = "<!doctype html><html><body>safe</body></html>";
            var sites = new Mock<IHostedSiteService>(MockBehavior.Strict);
            sites.Setup(x => x.GetEditableEntryHtmlAsync("site", "owner", CancellationToken.None)).ReturnsAsync(new HostedSiteEditableEntry(
                new HostedSite { Id = "site", OwnerUserId = "owner", EntryFile = "index.html", Files = [new() { Path = "index.html", CosKey = "site/index.html", MimeType = "text/html", Size = Encoding.UTF8.GetByteCount(html) }] }, html, DateTime.UtcNow));
            var controller = new HostedSiteEditsController(sites.Object, Mock.Of<IHostedSiteRevisionService>(), Mock.Of<IRunEventStore>(), queue.Object,
                f.Db, NullLogger<HostedSiteEditsController>.Instance, provider.Object, f.Resolver, null!, null!, new ConfigurationBuilder().Build()) { ControllerContext = context };
            result = await controller.CreateRun("site", new CreateHostedSiteEditRunRequest { Runtime = runtime, Instruction = "Use the synthetic source", KnowledgeReferences = [new() { EntryId = f.Entry.Id, StoreId = f.Store.Id, ContentHash = refs[0].ExpectedContentHash }] });
        }
        else
        {
            var controller = new DesignArtifactsController(f.Db, Mock.Of<IRunEventStore>(), queue.Object, provider.Object, f.Resolver, null!, null!, new ConfigurationBuilder().Build(), Mock.Of<IHostedSiteService>()) { ControllerContext = context };
            result = await controller.CreateRun(new CreateDesignArtifactRunRequest { ArtifactType = DesignArtifactTypes.WebPage, Runtime = runtime, Instruction = "Use the synthetic source", KnowledgeReferences = [new() { EntryId = f.Entry.Id, StoreId = f.Store.Id, ContentHash = refs[0].ExpectedContentHash }] });
        }
        if (missingKey)
        {
            var rejected = Assert.IsType<BadRequestObjectResult>(result);
            Assert.Contains("可信存储引用", JsonSerializer.Serialize(rejected.Value, new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));
            Assert.Equal(0, await f.Db.DesignArtifactRuns.CountDocumentsAsync(_ => true));
            queue.Verify(x => x.EnqueueAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
        }
        else
        {
            var accepted = Assert.IsType<AcceptedResult>(result);
            Assert.DoesNotContain(f.Attachment.StorageKey!, JsonSerializer.Serialize(accepted.Value));
            var persisted = await f.Db.DesignArtifactRuns.Find(_ => true).SingleAsync();
            Assert.NotNull(persisted.KnowledgeOriginals);
            queue.Verify(x => x.EnqueueAsync(RunKinds.DesignArtifact, persisted.Id, CancellationToken.None), Times.Once);
        }
        if (!missingKey) Assert.NotEmpty(f.Reads);
    }

    [Fact]
    public async Task StorageFailureIsSafeAndCancellationIsNotRewritten_BeforePreparePersistence()
    {
        await using var f = await Fixture.CreateAsync();
        await f.UploadAsync();
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", await f.ReferencesAsync(), default);
        var run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        f.Storage.Setup(x => x.TryDownloadBytesAsync(f.Attachment.StorageKey!, It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InvalidOperationException("private-storage-diagnostic " + f.Attachment.StorageKey));
        var failure = await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Broker().PrepareAsync(run, null, default));
        Assert.DoesNotContain("private-storage-diagnostic", failure.Message);
        Assert.DoesNotContain(f.Attachment.StorageKey!, failure.Message);
        await f.AssertUnpreparedAsync(run);
        f.Storage.Setup(x => x.TryDownloadBytesAsync(f.Attachment.StorageKey!, It.IsAny<CancellationToken>())).ThrowsAsync(new OperationCanceledException());
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => f.Broker().PrepareAsync(run, null, default));
        await f.AssertUnpreparedAsync(run);
    }

    [BsonIgnoreExtraElements]
    private sealed class LegacyRunShape
    {
        public List<LegacyKnowledgeShape> KnowledgeReferences { get; set; } = [];
    }
    private sealed class LegacyKnowledgeShape
    {
        public string EntryId { get; set; } = "";
        public string? StoreId { get; set; }
        public string? StoreName { get; set; }
        public string Title { get; set; } = "";
        public string Content { get; set; } = "";
        public string ContentHash { get; set; } = "";
    }

    private static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    [Fact]
    public async Task OriginalAuthorization_CopiedKnownTextMustNotRestoreRevokedBinaryAccess()
    {
        await using var f = await Fixture.CreateAsync();
        f.UploadBytes = Docx(1024);
        await f.UploadAsync(fileName: "source.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        var knownText = f.Attachment.ExtractedText!;
        var readerStore = new DocumentStore { OwnerId = "reader", Name = "Reader workspace" };
        await f.Db.DocumentStores.InsertOneAsync(readerStore);
        await f.Db.DocumentStores.UpdateOneAsync(x => x.Id == f.Store.Id, Builders<DocumentStore>.Update.Set(x => x.IsPublic, true));
        var controller = f.DocumentController("reader");
        Assert.IsType<OkObjectResult>(await controller.AddEntry(readerStore.Id, new AddDocumentEntryRequest
        { Title = "Known text remount", AttachmentId = f.Attachment.AttachmentId }));
        var copy = await f.Db.DocumentEntries.Find(x => x.StoreId == readerStore.Id).SingleAsync();
        Assert.IsType<OkObjectResult>(await controller.UpdateEntryContent(copy.Id, new UpdateEntryContentRequest { Content = knownText }));
        copy = await f.Db.DocumentEntries.Find(x => x.Id == copy.Id).SingleAsync();
        Assert.Equal(f.Attachment.AttachmentId, copy.AttachmentId);
        Assert.Equal(knownText.Trim(), copy.ContentIndex);
        var visible = Assert.Single(await f.Resolver.ResolveAsync("reader", [new(copy.Id, readerStore.Id)], default));
        IReadOnlyList<DesignKnowledgeReferenceIdentity> refs = [new(copy.Id, readerStore.Id, visible.ContentHash)];
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("reader", refs, default);
        Assert.NotNull(Assert.Single(frozen.Originals.References).File); // Still-public original may authorize the binary.
        await f.Db.DocumentStores.UpdateOneAsync(x => x.Id == f.Store.Id, Builders<DocumentStore>.Update.Set(x => x.IsPublic, false));
        Assert.Single(await f.Resolver.ResolveForRunAsync("reader", refs, default)); // Existing copied text remains readable.
        f.Reads.Clear();
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Resolver.ResolveWorkspaceForRunAsync("reader", refs, default));
        Assert.Empty(f.Reads);
        var run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        run.UserId = "reader";
        await f.Db.DesignArtifactRuns.ReplaceOneAsync(x => x.Id == run.Id, run);
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Broker().PrepareAsync(run, null, default));
        Assert.Empty(f.Reads);
        await f.AssertUnpreparedAsync(run);
    }

    [Theory]
    [InlineData("revised", false)]
    [InlineData("", false)]
    [InlineData("longer", true)]
    public async Task PublishedDelivery_UsesFrozenSourceAfterEdit_AndStillRequiresSourceAccess(string updatedContent, bool newArchive)
    {
        await using var f = await Fixture.CreateAsync();
        const string original = "执行人逐包提交，审核人逐包核对确认。";
        var source = new ParsedPrd { Id = Guid.NewGuid().ToString("N"), RawContent = original, Title = "归档规则" };
        var entry = new DocumentEntry { StoreId = f.Store.Id, DocumentId = source.Id, Title = source.Title, CreatedBy = "owner" };
        await f.Db.Documents.InsertOneAsync(source);
        await f.Db.DocumentEntries.InsertOneAsync(entry);
        var versions = new DocumentVersionService(f.Db);
        await versions.SnapshotAsync(entry.Id, f.Store.Id, original, DocumentVersionSource.Edit, "owner", null);
        await f.Db.DocumentStores.UpdateOneAsync(x => x.Id == f.Store.Id,
            Builders<DocumentStore>.Update.Set(x => x.SharedTeamIds, new List<string> { "source-team" }));
        f.Teams.Setup(x => x.GetMyTeamIdsAsync("reader", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new List<string> { "source-team", "publication-team" });
        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("owner", [new(entry.Id, f.Store.Id, Hash(Encoding.UTF8.GetBytes(original)))], default);
        var publication = new DocumentStore { Name = "Published course", OwnerId = "owner", SharedTeamIds = ["publication-team"] };
        var archiveEntry = new DocumentEntry { StoreId = publication.Id, Title = "Confirmed course", CreatedBy = "owner" };
        await f.Db.DocumentStores.InsertOneAsync(publication);
        await f.Db.DocumentEntries.InsertOneAsync(archiveEntry);

        var run = await f.NewRunAsync(frozen.KnowledgeReferences, frozen.Originals);
        run.DeliveryTemplateId = "team-tutorial";
        run.DeliveryCorrectionRevision = 1;
        run.DeliveryAppliedRevision = 1;
        run.DeliveryCorrections = [new("author-1", 1, "审核人逐包确认", DateTime.UtcNow)];
        run.DeliveryCorrectionsClosedAt = DateTime.UtcNow;
        run.Status = RunStatuses.Done;
        run.WorkspaceResultSha256 = Hash(Encoding.UTF8.GetBytes("confirmed-package"));
        if (!newArchive)
            run.DeliveryArchive = new InformationDeliveryArchive
            {
                StoreId = publication.Id, ArtifactId = archiveEntry.Id, Target = "knowledge-base", ResultHash = run.WorkspaceResultSha256,
                ConfirmedAt = DateTime.UtcNow
            };
        var protection = new EphemeralDataProtectionProvider();
        var audio = Encoding.UTF8.GetBytes("signed audio fixture");
        var protectedAudio = protection.CreateProtector("information-delivery-media", run.Id, run.WorkspaceResultSha256).Protect(audio);
        f.Storage.Setup(x => x.TryDownloadBytesAsync("archived-source-test-audio", It.IsAny<CancellationToken>())).ReturnsAsync(protectedAudio);
        run.DeliveryMediaFiles = [new() { Format = "audio", ObjectKey = "archived-source-test-audio", Sha256 = Hash(audio) }];
        await f.Db.DesignArtifactRuns.ReplaceOneAsync(x => x.Id == run.Id, run);

        var html = newArchive ? "<title>审核人归档指南</title><h1>审核人逐包确认</h1>"
            : (updatedContent == "revised" ? "<title>作者裁定 AUTHOR-1</title>" : "") + "<h1>审核人逐包确认</h1>";
        var course = Encoding.UTF8.GetBytes("""
            {"chapters":[{"title":"审核","narration":"核对后确认","steps":["逐包确认"],"basis":["作者裁定 1"],
              "practice":{"question":"谁来确认？","answer":"审核人"}}],"openQuestions":[]}
            """);
        var package = new ParsedDesignWorkspaceResult(html,
            [new(InformationDeliveryTemplates.CoursePath, Convert.ToBase64String(course), Hash(course), course.Length, "application/json")]);
        var broker = new Mock<IDesignArtifactWorkspaceBroker>(MockBehavior.Strict);
        broker.Setup(x => x.ReadDeliveryResultAsync(It.Is<DesignArtifactRun>(r => r.Id == run.Id && r.WorkspaceResultSha256 == run.WorkspaceResultSha256)))
            .ReturnsAsync(package);
        if (newArchive)
        {
            var author = f.DocumentController("owner");
            Assert.IsType<OkObjectResult>(await author.ArchiveInformationDelivery(publication.Id, run.Id,
                new("knowledge-base", run.WorkspaceResultSha256, true, false), broker.Object, f.Resolver, Mock.Of<IHostedSiteService>(), default));
            var saved = await f.Db.DesignArtifactRuns.Find(x => x.Id == run.Id).SingleAsync();
            Assert.Equal(new DesignKnowledgeArchiveAuthority(entry.Id, f.Store.Id, frozen.KnowledgeReferences[0].ContentHash),
                Assert.Single(saved.DeliveryArchiveSourceAuthority!));
            // The normal version history is bounded, so archived authority must not depend on its retention.
            await f.Db.DocumentEntryVersions.DeleteManyAsync(version => version.EntryId == entry.Id);
            updatedContent = new string('文', DesignKnowledgeSnapshotResolver.MaxTotalContentCharacters + 1);
        }
        var reader = f.DocumentController("reader");

        async Task<JsonElement> ReadAsync()
        {
            var result = Assert.IsType<OkObjectResult>(await reader.ReadInformationDeliveryArchive(
                publication.Id, run.Id, broker.Object, f.Resolver, default));
            return JsonSerializer.SerializeToElement(result.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("data");
        }

        var before = await ReadAsync();
        var edit = new ParsedPrd { Id = Guid.NewGuid().ToString("N"), RawContent = updatedContent, Title = source.Title };
        await f.Db.Documents.InsertOneAsync(edit);
        await f.Db.DocumentEntries.UpdateOneAsync(x => x.Id == entry.Id, Builders<DocumentEntry>.Update.Set(x => x.DocumentId, edit.Id));
        await versions.SnapshotAsync(entry.Id, f.Store.Id, updatedContent, DocumentVersionSource.Edit, "owner", null);
        var after = await ReadAsync();
        Assert.Equal(before.GetRawText(), after.GetRawText());
        Assert.Equal(run.WorkspaceResultSha256, after.GetProperty("resultHash").GetString());
        Assert.Equal(html, after.GetProperty("html").GetString());
        Assert.Equal(newArchive ? "审核人归档指南" : "审核人逐包确认", after.GetProperty("title").GetString());
        var originalSource = Assert.Single(after.GetProperty("sources").EnumerateArray());
        Assert.Equal(original, originalSource.GetProperty("content").GetString());
        Assert.Equal(frozen.KnowledgeReferences[0].ContentHash, originalSource.GetProperty("contentHash").GetString());
        var played = Assert.IsType<FileContentResult>(await reader.ReadInformationDeliveryMedia(
            publication.Id, run.Id, "audio", f.Resolver, protection, default));
        Assert.Equal(audio, played.FileContents);
        if (newArchive)
        {
            var author = f.DocumentController("owner");
            Assert.IsType<OkObjectResult>(await author.ArchiveInformationDelivery(publication.Id, run.Id,
                new("knowledge-base", run.WorkspaceResultSha256, true, false), broker.Object, f.Resolver, Mock.Of<IHostedSiteService>(), default));
            Assert.Equal(before.GetRawText(), (await ReadAsync()).GetRawText());
        }

        await f.Db.DocumentStores.UpdateOneAsync(x => x.Id == f.Store.Id,
            Builders<DocumentStore>.Update.Set(x => x.SharedTeamIds, new List<string>()));
        Assert.IsType<NotFoundObjectResult>(await reader.ReadInformationDeliveryArchive(publication.Id, run.Id, broker.Object, f.Resolver, default));
        Assert.IsType<NotFoundObjectResult>(await reader.ReadInformationDeliveryMedia(
            publication.Id, run.Id, "audio", f.Resolver, protection, default));
        await f.Db.DocumentStores.UpdateOneAsync(x => x.Id == f.Store.Id,
            Builders<DocumentStore>.Update.Set(x => x.SharedTeamIds, new List<string> { "source-team" }));
        await f.Db.DocumentEntries.UpdateOneAsync(x => x.Id == entry.Id, Builders<DocumentEntry>.Update.Set(x => x.StoreId, publication.Id));
        Assert.IsType<NotFoundObjectResult>(await reader.ReadInformationDeliveryArchive(publication.Id, run.Id, broker.Object, f.Resolver, default));
    }

    [Fact]
    public async Task PublishedAlias_CannotUseAVersionAddedLaterToReplaceRevokedSourceAccess()
    {
        await using var f = await Fixture.CreateAsync();
        const string content = "根来源中的完整操作规则";
        var document = new ParsedPrd { Id = Guid.NewGuid().ToString("N"), RawContent = content, Title = "根来源" };
        var original = new DocumentEntry { StoreId = f.Store.Id, DocumentId = document.Id, Title = document.Title, CreatedBy = "owner" };
        var aliasStore = new DocumentStore { Name = "Alias store", OwnerId = "reader" };
        var alias = new DocumentEntry { StoreId = aliasStore.Id, DocumentId = document.Id, Title = "引用入口", CreatedBy = "reader" };
        await f.Db.Documents.InsertOneAsync(document);
        await f.Db.DocumentStores.InsertOneAsync(aliasStore);
        await f.Db.DocumentEntries.InsertManyAsync([original, alias]);
        var versions = new DocumentVersionService(f.Db);
        await versions.SnapshotAsync(original.Id, f.Store.Id, content, DocumentVersionSource.Edit, "owner", null);
        await f.Db.DocumentStores.UpdateOneAsync(x => x.Id == f.Store.Id, Builders<DocumentStore>.Update.Set(x => x.IsPublic, true));

        var frozen = await f.Resolver.ResolveWorkspaceForRunAsync("reader",
            [new(alias.Id, aliasStore.Id, Hash(Encoding.UTF8.GetBytes(content)))], default);
        var authority = await f.Resolver.CaptureArchiveAuthorityAsync("reader", frozen.KnowledgeReferences, frozen.Originals, default);
        Assert.Empty(authority);
        var confirmedAt = DateTime.UtcNow;
        await f.Resolver.RequireArchiveReadAccessAsync("reader", frozen.KnowledgeReferences, frozen.Originals, authority, confirmedAt, default);

        await f.Db.DocumentStores.UpdateOneAsync(x => x.Id == f.Store.Id, Builders<DocumentStore>.Update.Set(x => x.IsPublic, false));
        await f.Db.DocumentEntryVersions.InsertOneAsync(new DocumentEntryVersion
        {
            EntryId = alias.Id, StoreId = aliasStore.Id, Content = content, ContentHash = frozen.KnowledgeReferences[0].ContentHash,
            CreatedAt = confirmedAt.AddMinutes(1), CreatedBy = "reader"
        });
        await Assert.ThrowsAsync<DesignKnowledgeSnapshotException>(() => f.Resolver.RequireArchiveReadAccessAsync(
            "reader", frozen.KnowledgeReferences, frozen.Originals, authority, confirmedAt, default));
    }

    private sealed class Fixture : IAsyncDisposable
    {
        private readonly string _database = "knowledge_original_" + Guid.NewGuid().ToString("N");
        private readonly string _root = Path.Combine(Path.GetTempPath(), "knowledge-original-" + Guid.NewGuid().ToString("N"));
        private readonly MongoClient _client;
        internal MongoDbContext Db { get; }
        internal LocalAssetStorage Local { get; }
        internal Mock<IAssetStorage> Storage { get; } = new(MockBehavior.Strict);
        internal DesignKnowledgeSnapshotResolver Resolver { get; }
        internal Mock<ITeamService> Teams { get; } = new();
        internal Mock<IAdminPermissionService> Permissions { get; } = new();
        internal DocumentStore Store { get; } = new() { Id = Guid.NewGuid().ToString("N"), OwnerId = "owner", Name = "Synthetic files" };
        internal DocumentEntry Entry = null!;
        internal Attachment Attachment = null!;
        internal byte[] UploadBytes = Encoding.UTF8.GetBytes("Synthetic original document content.");
        internal List<string> Reads { get; } = [];
        internal Func<string, Task>? BeforeRead;

        private Fixture(string connection)
        {
            _client = new MongoClient(connection);
            Db = new MongoDbContext(connection, _database);
            Local = new LocalAssetStorage(_root);
            Storage.As<IAssetStorageRuntimeInfo>().SetupGet(m => m.ProviderName).Returns("local");
            Storage.Setup(s => s.SaveAsync(It.IsAny<byte[]>(), It.IsAny<string>(), It.IsAny<CancellationToken>(), It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<string?>()))
                .Returns((byte[] bytes, string mime, CancellationToken ct, string? domain, string? type, string? name, string? ext) => Local.SaveAsync(bytes, mime, ct, domain, type, name, ext));
            Storage.Setup(s => s.TryBuildContentAddressedKey(It.IsAny<byte[]>(), It.IsAny<string>(), It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<string?>()))
                .Returns((byte[] bytes, string mime, string? domain, string? type, string? name, string? ext) => Local.TryBuildContentAddressedKey(bytes, mime, domain, type, name, ext));
            Storage.Setup(s => s.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
                .Returns(async (string key, CancellationToken ct) => { Reads.Add(key); if (BeforeRead != null) await BeforeRead(key); return await Local.TryDownloadBytesAsync(key, ct); });
            Teams.Setup(t => t.GetMyTeamIdsAsync(It.IsAny<string>(), It.IsAny<CancellationToken>())).ReturnsAsync(new List<string>());
            Permissions.Setup(p => p.GetEffectivePermissionsAsync(It.IsAny<string>(), It.IsAny<bool>(), It.IsAny<CancellationToken>())).ReturnsAsync(new List<string>());
            Resolver = ActivatorUtilities.CreateInstance<DesignKnowledgeSnapshotResolver>(new ServiceCollection()
                .AddSingleton(Storage.Object).BuildServiceProvider(), Db, Teams.Object, Permissions.Object);
        }

        internal static async Task<Fixture> CreateAsync()
        {
            var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                ?? throw new InvalidOperationException("Explicit isolated MONGODB_TEST_CONNECTION required");
            var f = new Fixture(connection);
            await f.Db.DocumentStores.InsertOneAsync(f.Store);
            return f;
        }

        internal async Task UploadAsync(string user = "owner", string fileName = "source.txt", string mime = "text/plain")
        {
            Assert.IsType<OkObjectResult>(await UploadResultAsync(user, fileName, mime));
            Entry = await Db.DocumentEntries.Find(e => e.StoreId == Store.Id).SingleAsync();
            Attachment = await Db.Attachments.Find(a => a.AttachmentId == Entry.AttachmentId).SingleAsync();
        }

        internal DocumentStoreController DocumentController(string user)
        {
            var documents = new Mock<IDocumentService>();
            documents.Setup(d => d.ParseAsync(It.IsAny<string>())).ReturnsAsync((string content) => new ParsedPrd { Id = Guid.NewGuid().ToString("N"), RawContent = content });
            documents.Setup(d => d.SaveAsync(It.IsAny<ParsedPrd>())).Returns(async (ParsedPrd document) => { await Db.Documents.InsertOneAsync(document); return document; });
            var mentions = new MentionService(Db);
            var versions = new DocumentVersionService(Db);
            return new DocumentStoreController(Db, Storage.Object,
                new FileContentExtractor(NullLogger<FileContentExtractor>.Instance), documents.Object,
                Mock.Of<IRunEventStore>(), null!, null!, Teams.Object, Mock.Of<ITeamActivityService>(), mentions, versions,
                Permissions.Object, null!, null!, null!, null!, new ConfigurationBuilder().Build(),
                new DocumentStoreAssetNormalizer(Storage.Object, NullLogger<DocumentStoreAssetNormalizer>.Instance), null!,
                new DocumentAssetCleanupService(Db, Storage.Object, NullLogger<DocumentAssetCleanupService>.Instance),
                new EntryContentWriteService(Db, documents.Object, mentions, versions, NullLogger<EntryContentWriteService>.Instance),
                // 本用例不走 GitHub 连接，按本调用点对未使用依赖的既有写法传 null!
                null!, NullLogger<DocumentStoreController>.Instance)
            {
                ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext
                { User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", user)], "test")) } },
            };
        }

        internal async Task<IActionResult> UploadResultAsync(string user, string fileName = "source.txt", string mime = "text/plain")
        {
            using var stream = new MemoryStream(UploadBytes);
            var file = new FormFile(stream, 0, UploadBytes.Length, "file", fileName)
            { Headers = new HeaderDictionary(), ContentType = mime };
            return await DocumentController(user).UploadFile(Store.Id, file);
        }

        internal async Task<IReadOnlyList<DesignKnowledgeReferenceIdentity>> ReferencesAsync()
        {
            var source = Assert.Single(await Resolver.ResolveAsync("owner", [new(Entry.Id, Store.Id)], default));
            return [new(Entry.Id, Store.Id, source.ContentHash)];
        }
        internal async Task<DesignArtifactRun> NewRunAsync(IReadOnlyList<DesignKnowledgeSnapshot> snapshots, DesignKnowledgeOriginalSnapshot? originals = null)
        {
            var run = new DesignArtifactRun { UserId = "owner", Runtime = DesignArtifactRuntimes.OpenDesign,
                Operation = DesignArtifactOperations.Generate, Status = RunStatuses.Running, LeaseOwnerId = "worker", LeaseExpiresAt = DateTime.UtcNow.AddMinutes(5),
                KnowledgeReferences = snapshots.ToList(), KnowledgeOriginals = originals };
            await Db.DesignArtifactRuns.InsertOneAsync(run);
            return run;
        }
        internal DesignArtifactWorkspaceBroker Broker(bool includeResolver = true)
        {
            var grants = new Mock<IDesignArtifactGatewayGrantService>(MockBehavior.Strict);
            grants.Setup(service => service.IssueAsync(It.IsAny<DesignArtifactRun>(), It.IsAny<DateTime>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync((DesignArtifactRun run, DateTime expiresAt, CancellationToken _) => new DesignArtifactGatewayGrant(
                    $"synthetic-grant-{run.Id}", "https://gateway.example.test/gw/v1", "synthetic-test-grant",
                    "default-chat-curated", AppCallerRegistry.Admin.WebHosting.GenerateHtml, expiresAt));
            var services = new ServiceCollection().AddSingleton(grants.Object);
            if (includeResolver) services.AddSingleton<IDesignKnowledgeSnapshotResolver>(Resolver);
            return ActivatorUtilities.CreateInstance<DesignArtifactWorkspaceBroker>(
                services.BuildServiceProvider(), Db, Storage.Object, new EphemeralDataProtectionProvider(),
                new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["DesignArtifactRuntime:PublicBaseUrl"] = "https://map.example.test" }).Build());
        }
        internal async Task<DesignWorkspacePackage> PackageAsync(DesignArtifactRun run) => JsonSerializer.Deserialize<DesignWorkspacePackage>(
            (await Local.TryDownloadBytesAsync(run.WorkspaceInputAssetKey!, default))!, DesignArtifactWorkspaceContract.JsonOptions)!;
        internal async Task AssertUnpreparedAsync(DesignArtifactRun run)
        {
            var persisted = await Db.DesignArtifactRuns.Find(x => x.Id == run.Id).SingleAsync();
            Assert.Null(persisted.WorkspaceInputAssetKey);
            Assert.Null(persisted.WorkspaceInputSha256);
        }
        public async ValueTask DisposeAsync()
        {
            await _client.DropDatabaseAsync(_database);
            Directory.Delete(_root, recursive: true);
        }
    }
}
