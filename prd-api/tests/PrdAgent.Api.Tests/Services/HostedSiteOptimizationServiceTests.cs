using Moq;
using System.IO.Compression;
using System.Text;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class HostedSiteOptimizationServiceTests
{
    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [Trait("Category", "Integration")]
    public async Task QueuedUpload_PreservesWorkerCompatibilityAndResumesWithTheSelectedEntry(bool legacy, bool video)
    {
        await using var mongo = await RunMongoFixture.CreateAsync("hosting_upload_queue");
        using var zip = new MemoryStream();
        using (var archive = new ZipArchive(zip, ZipArchiveMode.Create, leaveOpen: true))
        {
            AddTextEntry(archive, "report.md", "# Report");
            AddTextEntry(archive, "data/manifest.json", "{}");
        }
        var bytes = video ? new byte[] { 1, 2, 3 } : zip.ToArray();
        var storage = new Mock<IAssetStorage>();
        storage.Setup(x => x.BuildSiteKey(It.IsAny<string>(), It.IsAny<string>()))
            .Returns((string id, string path) => $"web-hosting/sites/{id}/{path}");
        var hostedSites = new Mock<IHostedSiteService>();
        const string owner = "upload-owner";
        var site = new HostedSite { EntryFile = video ? "index.html" : legacy ? "map-directory.html" : "map-file.html" };
        int? entryIndex = legacy || video ? null : 1;
        var service = new HostedSiteOptimizationService(mongo.Db, storage.Object, hostedSites.Object,
            NullLogger<HostedSiteOptimizationService>.Instance);
        var upload = await service.CreateUploadAsync(owner, new CreateHostedSiteOptimizationUploadRequest
        {
            FileName = video ? "reports.mp4" : "reports.zip", FileSize = bytes.Length, EntryIndex = entryIndex,
        });
        hostedSites.Setup(x => x.CreateFromZipAsync(owner, It.IsAny<Stream>(), "reports", null, null,
                It.IsAny<List<string>>(), video ? "video" : null, CancellationToken.None, null, upload.Id, null, entryIndex))
            .ReturnsAsync(site);
        hostedSites.Setup(x => x.GetByIdAsync(site.Id, owner, CancellationToken.None)).ReturnsAsync(site);

        await service.UploadChunkAsync(upload.Id, owner, 0, bytes);
        if (video) await service.UploadChunkAsync(upload.Id, owner, 0, bytes);
        await service.QueueUploadAsync(upload.Id, owner);
        await service.QueueUploadAsync(upload.Id, owner);
        (await service.GetUploadStatusAsync(upload.Id, owner)).Status.ShouldBe("queued");

        var sessions = mongo.Db.HostedSiteOptimizationSessions;
        var now = DateTime.UtcNow;
        if (video)
            (await sessions.Find(x => x.Id == upload.Id).SingleAsync()).Status.ShouldBe(HostedSiteOptimizationStatuses.VideoQueued);
        var analyzingStatus = video ? HostedSiteOptimizationStatuses.VideoAnalyzing
            : legacy ? "analyzing" : HostedSiteOptimizationStatuses.ZipEntryAnalyzing;
        var legacyClaim = Builders<HostedSiteOptimizationSession>.Filter.Where(x =>
            x.Status == "queued" || (x.Status == "analyzing" && (x.LeaseExpiresAt == null || x.LeaseExpiresAt < now)));
        (await sessions.CountDocumentsAsync(legacyClaim)).ShouldBe(0L);
        await sessions.UpdateOneAsync(x => x.Id == upload.Id, Builders<HostedSiteOptimizationSession>.Update
            .Set(x => x.Status, analyzingStatus)
            .Set(x => x.LeaseOwner, "expired-worker")
            .Set(x => x.LeaseExpiresAt, now.AddMinutes(-5)));
        (await service.GetUploadStatusAsync(upload.Id, owner)).Status.ShouldBe("analyzing");
        (await sessions.CountDocumentsAsync(legacyClaim)).ShouldBe(legacy ? 1L : 0L);
        storage.Setup(x => x.TryDownloadBytesAsync(It.IsAny<string>(), CancellationToken.None))
            .Returns(async () =>
            {
                var active = await sessions.Find(x => x.Id == upload.Id).SingleAsync();
                active.Status.ShouldBe(analyzingStatus);
                active.LeaseOwner.ShouldNotBe("expired-worker");
                (await sessions.CountDocumentsAsync(legacyClaim)).ShouldBe(0L);
                return bytes;
            });

        (await service.ProcessNextQueuedAsync()).ShouldBeTrue();
        var result = await service.GetUploadStatusAsync(upload.Id, owner);
        result.Status.ShouldBe("saved");
        result.Review?.Site?.EntryFile.ShouldBe(site.EntryFile);
    }

    [Fact]
    public void Analyze_ArchiveWithoutHtml_CanBePublishedAsDirectory()
    {
        using var zip = new MemoryStream();
        using (var archive = new ZipArchive(zip, ZipArchiveMode.Create, leaveOpen: true))
        {
            AddTextEntry(archive, "bundle/report.md", "# Report");
            AddTextEntry(archive, "bundle/data/results.json", "{}");
        }

        var analysis = CreateService().Analyze(zip);
        analysis.Blocked.ShouldBeFalse();
        analysis.Recommended.ShouldBeFalse();
    }

    [Fact]
    public void DirectoryPage_UsesRelativeLinksAndEscapesNames()
    {
        var html = HostedSiteService.RenderZipDirectory(["data/报告 #1.json", "<report>.md"]);
        html.ShouldContain("href=\"./data/%E6%8A%A5%E5%91%8A%20%231.json\"");
        html.ShouldContain("href=\"./%3Creport%3E.md\">&lt;report&gt;.md</a>");
        html.ShouldContain("<h2>data/</h2>");
    }

    [Fact]
    public void SelectedZipFile_UsesRelativeDownloadAndDisplaysTextAsText()
    {
        var html = HostedSiteService.RenderZipAssetEntry("data/报告 #1.json", "application/json", "<script>example</script>", truncated: true);

        html.ShouldContain("href=\"./data/%E6%8A%A5%E5%91%8A%20%231.json\" download");
        html.ShouldContain("<h1>报告 #1.json</h1>");
        html.ShouldContain("<pre>&lt;script&gt;example&lt;/script&gt;</pre>");
        html.ShouldContain("仅显示文件开头");
        html.ShouldNotContain("<script>example</script>");
        html.ShouldContain("map-hosted-zip-original-download");
    }

    [Theory]
    [InlineData(0, false)]
    [InlineData(1, true)]
    [InlineData(2, false)]
    [InlineData(3, false)]
    [InlineData(-1, false)]
    public void ManualHomepage_UsesCentralDirectoryPositionAndChecksEligibility(int index, bool accepted)
    {
        var storage = new Mock<IAssetStorage>();
        storage.Setup(x => x.BuildSiteKey(It.IsAny<string>(), It.IsAny<string>()))
            .Returns((string siteId, string path) => $"web-hosting/sites/{siteId}/{path}");
        var service = new HostedSiteService(null!, storage.Object, null!, null!, null!, null!, null!, null!,
            NullLogger<HostedSiteService>.Instance);
        using var zip = new MemoryStream();
        using (var archive = new ZipArchive(zip, ZipArchiveMode.Create, leaveOpen: true))
        {
            archive.CreateEntry("bundle/");
            AddTextEntry(archive, "bundle\\data\\清单.json", "{}");
            AddTextEntry(archive, "bundle/run.sh", "sample");
        }

        var error = service.ValidateZip("00000000000000000000000000000000", zip, index);

        error.ShouldBe(accepted ? null : "选定的首页不在可发布文件中，请重新选择首页或使用文件目录");
    }

    [Theory]
    [InlineData(600L * 1024 * 1024, false, "index.html", true)]
    [InlineData(5000L * 1024 * 1024, false, "index.html", true)]
    [InlineData(5000L * 1024 * 1024 + 1, false, "index.html", false)]
    [InlineData(500L * 1024 * 1024 + 1, true, "index.html", false)]
    [InlineData(500L * 1024 * 1024 + 1, true, "demo.mp4.bin", false)]
    [InlineData(2_147_483_648L, true, "assets/demo.MP4", true)]
    [InlineData(2_147_483_649L, true, "assets/demo.MP4", false)]
    public void PublicationPlan_UsesTheSamePackageAndEntryLimits(long bytes, bool singleEntry, string firstName, bool accepted)
    {
        var storage = new Mock<IAssetStorage>();
        storage.Setup(x => x.BuildSiteKey(It.IsAny<string>(), It.IsAny<string>()))
            .Returns((string siteId, string path) => $"web-hosting/sites/{siteId}/{path}");
        var service = new HostedSiteService(null!, storage.Object, null!, null!, null!, null!, null!, null!,
            NullLogger<HostedSiteService>.Instance);
        using var zip = CreateMetadataOnlyZip64(bytes, singleEntry, firstName);

        (service.ValidateZip("00000000000000000000000000000000", zip) == null).ShouldBe(accepted);
    }

    [Fact]
    public async Task Extract_RejectsEntryBodyLargerThanDeclaredLength()
    {
        using var input = new MemoryStream(new byte[17]);
        await Should.ThrowAsync<InvalidOperationException>(() => HostedSiteService.ReadZipEntryAsync(input, 16));
    }

    [Fact]
    public async Task Extract_PreservesExactEntryBytes()
    {
        var bytes = Encoding.UTF8.GetBytes("<main>ready</main>");
        using var input = new MemoryStream(bytes);
        (await HostedSiteService.ReadZipEntryAsync(input, bytes.Length)).ShouldBe(bytes);
    }

    [Theory]
    [InlineData(600L * 1024 * 1024)]
    [InlineData(5000L * 1024 * 1024)]
    public void Analyze_Zip64AboveOldLimit_UsesLongCapacityAndKeepsOptimizationBudget(long bytes)
    {
        using var zip = CreateMetadataOnlyZip64(bytes);

        var result = CreateService().Analyze(zip);

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeFalse();
        result.OriginalUncompressedBytes.ShouldBe(bytes);
        result.Warnings.ShouldContain(x => x.Contains("200 MB"));
        PrdAgent.Core.Models.HostedSiteUploadLimits.ValidateExtractedSize(bytes).ShouldBeNull();
    }

    [Fact]
    public void Analyze_Zip64OverCapacity_IsRejectedBeforeReadingEntryBody()
    {
        var bytes = PrdAgent.Core.Models.HostedSiteUploadLimits.MaxPackageBytes + 1;
        using var zip = CreateMetadataOnlyZip64(bytes);

        var result = CreateService().Analyze(zip);

        result.Blocked.ShouldBeTrue();
        result.Error.ShouldNotBeNull().ShouldContain("5000 MB");
        PrdAgent.Core.Models.HostedSiteUploadLimits.ValidateExtractedSize(bytes).ShouldNotBeNull();
    }

    [Theory]
    [InlineData(600L * 1024 * 1024, true)]
    [InlineData(5000L * 1024 * 1024, true)]
    [InlineData(5000L * 1024 * 1024 + 1, false)]
    public void UploadCapacity_MatchesExtractedCapacityWithoutAllocatingLargeBuffers(long bytes, bool accepted)
    {
        PrdAgent.Core.Models.HostedSiteUploadLimits.IsWithinPackageLimit(bytes).ShouldBe(accepted);
        (PrdAgent.Core.Models.HostedSiteUploadLimits.ValidateExtractedSize(bytes) == null).ShouldBe(accepted);
    }

    // 只创建 ZIP64 目录元数据。Analyze 必须按 long 检查容量，并在 200MB 预算处返回，
    // 不能读取这个没有真实正文的条目，更不能为声称的 5GB 分配内存。
    private static MemoryStream CreateMetadataOnlyZip64(long size, bool singleEntry = false, string firstName = "index.html")
    {
        var stream = new MemoryStream();
        using var writer = new BinaryWriter(stream, Encoding.UTF8, leaveOpen: true);
        var count = 0;
        while (size > 0)
        {
            var length = singleEntry ? size : Math.Min(size, 500L * 1024 * 1024);
            var name = Encoding.UTF8.GetBytes(count == 0 ? firstName : $"assets/{count}.bin");
            writer.Write(0x02014b50u);
            writer.Write((ushort)45); writer.Write((ushort)45);
            writer.Write((ushort)0); writer.Write((ushort)0);
            writer.Write((ushort)0); writer.Write((ushort)0);
            writer.Write(0u); writer.Write(0u); writer.Write(uint.MaxValue);
            writer.Write((ushort)name.Length); writer.Write((ushort)12);
            writer.Write((ushort)0); writer.Write((ushort)0); writer.Write((ushort)0);
            writer.Write(0u); writer.Write(0u); writer.Write(name);
            writer.Write((ushort)1); writer.Write((ushort)8); writer.Write(length);
            size -= length;
            count++;
        }
        var centralSize = (uint)stream.Length;
        writer.Write(0x06054b50u);
        writer.Write((ushort)0); writer.Write((ushort)0);
        writer.Write((ushort)count); writer.Write((ushort)count);
        writer.Write(centralSize); writer.Write(0u); writer.Write((ushort)0);
        stream.Position = 0;
        return stream;
    }

    [Fact]
    public void Analyze_SingleEntryAbove500Mb_IsRejectedBeforeReadingEntryBody()
    {
        using var zip = CreateMetadataOnlyZip64(500L * 1024 * 1024 + 1, singleEntry: true);

        var result = CreateService().Analyze(zip);

        result.Blocked.ShouldBeTrue();
        result.Error.ShouldNotBeNull().ShouldContain("单个文件不能超过 500 MB");
    }

    [Theory]
    [InlineData(".MP4", "video/mp4")]
    [InlineData(".m4v", "video/mp4")]
    [InlineData(".mov", "video/quicktime")]
    [InlineData(".WebM", "video/webm")]
    [InlineData(".ogv", "video/ogg")]
    [InlineData(".ogg", "video/ogg")]
    public void VideoUpload_UsesLongSizesAndDoesNotOptimizeTheBody(string extension, string mime)
    {
        const long limit = 2_147_483_648L;
        var request = new CreateHostedSiteOptimizationUploadRequest { FileName = "demo" + extension, FileSize = limit };
        var session = HostedSiteOptimizationService.CreateUploadSession("owner", request);
        session.SourceFileSize.ShouldBe(limit);
        session.TotalChunks.ShouldBe(1024);
        HostedSiteUploadLimits.VideoMimeType(extension).ShouldBe(mime);
        PrdAgent.Api.Controllers.Api.WebPagesController.ValidateUploadSize(limit, extension)
            .ShouldNotBeNull().ShouldContain("分片上传");
        request.FileSize++;
        Should.Throw<InvalidOperationException>(() => HostedSiteOptimizationService.CreateUploadSession("owner", request))
            .Message.ShouldContain("2 GB");

        using var zip = CreateMetadataOnlyZip64(limit, singleEntry: true, firstName: "assets/" + request.FileName);
        var result = CreateService().Analyze(zip);
        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeFalse();
        result.OriginalUncompressedBytes.ShouldBe(limit);
        using var tooLarge = CreateMetadataOnlyZip64(limit + 1, singleEntry: true, firstName: request.FileName);
        CreateService().Analyze(tooLarge).Error.ShouldNotBeNull().ShouldContain("2 GB");
    }

    [Theory]
    [InlineData("a.mp4.bin", 524_288_001L)]
    [InlineData("a.htm", 100L)]
    [InlineData("a.mp4", 0L)]
    [InlineData("a.zip", 5_242_880_001L)]
    public void ChunkUpload_RejectsUnsupportedOrInvalidInput(string name, long size)
    {
        var request = new CreateHostedSiteOptimizationUploadRequest { FileName = name, FileSize = size };
        Should.Throw<InvalidOperationException>(() => HostedSiteOptimizationService.CreateUploadSession("owner", request));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("replace-me")]
    public async Task VideoChunks_PublishOneSeekableWrapperAndKeepRecoveryMarker(string? target)
    {
        var first = new byte[2 * 1024 * 1024];
        first[0] = 17;
        byte[] last = [3, 2, 1];
        var session = HostedSiteOptimizationService.CreateUploadSession("owner", new()
        {
            FileName = @"C:\fakepath\demo #1.MP4", FileSize = first.Length + last.Length,
            Title = target == null ? "Demo <&>" : null,
            TargetSiteId = target, EntryFile = "", EntryIndex = 1,
        });
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        storage.Setup(x => x.BuildSiteKey(session.TemporaryStorageId, It.IsAny<string>()))
            .Returns((string _, string path) => path);
        storage.Setup(x => x.TryDownloadBytesAsync("__chunks/000000.part", CancellationToken.None)).ReturnsAsync(first);
        storage.Setup(x => x.TryDownloadBytesAsync("__chunks/000001.part", CancellationToken.None)).ReturnsAsync(last);
        var sites = new Mock<IHostedSiteService>(MockBehavior.Strict);
        var service = new HostedSiteOptimizationService(null!, storage.Object, sites.Object,
            NullLogger<HostedSiteOptimizationService>.Instance);

        await using var source = await service.DownloadChunksAsync(session);
        using (var zip = new ZipArchive(source, ZipArchiveMode.Read, leaveOpen: true))
        {
            using var page = new StreamReader(zip.GetEntry("index.html")!.Open());
            var html = await page.ReadToEndAsync();
            html.ShouldContain(target == null ? "Demo &lt;&amp;&gt;" : "<title>demo #1</title>");
            html.ShouldContain("src=\"demo%20%231.MP4\" type=\"video/mp4\"");
            html.ShouldContain("preload=\"metadata\" playsinline");
            var video = zip.GetEntry("demo #1.MP4")!;
            video.CompressedLength.ShouldBe(session.SourceFileSize);
            using var body = video.Open();
            var restored = new byte[first.Length];
            await body.ReadExactlyAsync(restored);
            restored.SequenceEqual(first).ShouldBeTrue();
            var tail = new byte[last.Length];
            await body.ReadExactlyAsync(tail);
            tail.ShouldBe(last);
            body.ReadByte().ShouldBe(-1);
        }

        var site = new HostedSite { Id = target ?? "new-site" };
        if (target == null)
            sites.Setup(x => x.CreateFromZipAsync("owner", source, session.Title, null, null,
                session.Tags, "video", CancellationToken.None, null, session.Id, null, null)).ReturnsAsync(site);
        else
            sites.Setup(x => x.ReuploadAsync(target, "owner", source, "demo #1.zip",
                "video", CancellationToken.None, null, session.Id, null, null, null)).ReturnsAsync(site);
        (await service.SaveUploadedSiteAsync(session, source)).ShouldBeSameAs(site);
        source.Position.ShouldBe(0);
        sites.VerifyAll();
    }

    [Theory]
    [InlineData(null)]
    [InlineData(2)]
    [InlineData(4)]
    public async Task VideoChunks_MissingOrTruncatedDataCannotBePublished(int? received)
    {
        var session = HostedSiteOptimizationService.CreateUploadSession("owner", new() { FileName = "clip.mp4", FileSize = 3 });
        var storage = new Mock<IAssetStorage>();
        storage.Setup(x => x.TryDownloadBytesAsync(It.IsAny<string>(), CancellationToken.None))
            .ReturnsAsync(received.HasValue ? new byte[received.Value] : null);
        var service = new HostedSiteOptimizationService(null!, storage.Object, null!,
            NullLogger<HostedSiteOptimizationService>.Instance);
        var error = await Should.ThrowAsync<InvalidOperationException>(() => service.DownloadChunksAsync(session));
        error.Message.ShouldContain("重新选择文件");
    }

    [Theory]
    [InlineData(".zip", 600L * 1024 * 1024, true)]
    [InlineData(".zip", 5000L * 1024 * 1024, true)]
    [InlineData(".zip", 5000L * 1024 * 1024 + 1, false)]
    [InlineData(".mp4", 500L * 1024 * 1024, true)]
    [InlineData(".mp4", 500L * 1024 * 1024 + 1, false)]
    public void DirectUpload_UsesPackageAndSingleFileBoundaries(string extension, long bytes, bool accepted)
    {
        (PrdAgent.Api.Controllers.Api.WebPagesController.ValidateUploadSize(bytes, extension) == null)
            .ShouldBe(accepted);
    }

    [Theory]
    [InlineData("web-hosting/sites/0123456789abcdef0123456789abcdef/__chunks/000000.part", null, true)]
    [InlineData("data/web-hosting/sites/0123456789abcdef0123456789abcdef/__source/source.zip", "data", true)]
    [InlineData("data/web-hosting/sites/0123456789abcdef0123456789abcdef/__preview/assets/app.js", "data", true)]
    [InlineData("data/web-hosting/sites/0123456789abcdef0123456789abcdef/index.html", "data", false)]
    [InlineData("data/web-hosting/sites/not-a-session/__source/source.zip", "data", false)]
    [InlineData("data/web-hosting/sites/0123456789abcdef0123456789abcdef/__chunks/all.part", "data", false)]
    [InlineData("data/web-hosting/sites/0123456789abcdef0123456789abcdef/__preview/../index.html", "data", false)]
    public void TemporaryDeletePolicy_AllowsOnlyOptimizerOwnedObjectShapes(
        string key,
        string? prefix,
        bool expected)
    {
        AssetStorageDeletePolicy.IsHostedSiteOptimizationTemporaryKey(key, prefix).ShouldBe(expected);
    }

    [Fact]
    public void PreviewProxy_UsesSeparateStorageScopeAndConstantTimeTokenGate()
    {
        var session = new PrdAgent.Core.Models.HostedSiteOptimizationSession
        {
            Id = "11111111111111111111111111111111",
            TemporaryStorageId = "22222222222222222222222222222222",
            PreviewAccessToken = new string('a', 64),
        };

        var url = HostedSiteOptimizationService.BuildPreviewProxyUrl(session, "assets/app.js");

        url.ShouldContain(session.Id);
        url.ShouldContain(session.PreviewAccessToken);
        url.ShouldNotContain(session.TemporaryStorageId);
        HostedSiteOptimizationService.StorageScope(session).ShouldBe(session.TemporaryStorageId);
        HostedSiteOptimizationService.SecretEquals(session.PreviewAccessToken, new string('a', 64)).ShouldBeTrue();
        HostedSiteOptimizationService.SecretEquals(session.PreviewAccessToken, new string('b', 64)).ShouldBeFalse();
    }

    [Fact]
    public void Analyze_CleanRuntimePackage_DoesNotInterruptUpload()
    {
        var zip = CreateZip(new Dictionary<string, string>
        {
            ["index.html"] = "<html><script src=\"./app.js\"></script></html>",
            ["app.js"] = "document.body.dataset.ready = 'true';",
        });

        var result = CreateService().Analyze(zip);

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeFalse();
        result.OriginalFiles.ShouldBe(2);
    }

    [Fact]
    public void Analyze_FirstHtmlFallback_RemainsHostableWithoutIndexName()
    {
        var result = CreateService().Analyze(CreateZip(new Dictionary<string, string>
        {
            ["slides.html"] = "<main>slides</main>",
        }));

        result.Blocked.ShouldBeFalse();
        result.OriginalFiles.ShouldBe(1);
    }

    [Fact]
    public void Analyze_CleanPackageAboveOptimizationTarget_RemainsHostable()
    {
        var files = new Dictionary<string, string> { ["index.html"] = "<main>ready</main>" };
        for (var index = 0; index < 5000; index++)
            files[$"assets/{index:D4}.txt"] = "x";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeFalse();
        result.OriginalFiles.ShouldBe(5001);
    }

    [Fact]
    public void Analyze_LargeNodeModulesTree_RecommendsConservativeOptimization()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<html><script src=\"https://unpkg.com/demo@1.0.0/dist/demo.js\"></script></html>",
            ["node_modules/demo/dist/demo.js"] = "window.demo = true;",
            ["node_modules/demo/LICENSE"] = "sample license",
        };
        for (var index = 0; index < 150; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.NodeModulesFiles.ShouldBe(152);
        result.LocalizedDependencies.ShouldBe(1);
        result.OptimizedFiles.ShouldBe(3);
    }

    [Fact]
    public void Analyze_NodeModulesLargerThanRuntimeScanBudget_PrunesBeforeBudgetCheck()
    {
        var result = CreateService().Analyze(CreateNodeModulesHeavyZip());

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.NodeModulesFiles.ShouldBe(105);
        result.OriginalFiles.ShouldBe(107);
        result.OptimizedFiles.ShouldBe(2);
    }

    [Fact]
    public void Analyze_StaticRuntimeFetchIntoNodeModules_RestoresRequiredDependency()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<html><script src=\"./app.js\"></script></html>",
            ["app.js"] = "fetch('./node_modules/pkg/data.json').then(response => response.json());",
            ["node_modules/pkg/data.json"] = "{\"ready\":true}",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.OptimizedFiles.ShouldBe(3);
    }

    [Fact]
    public void Analyze_ImportMapTargetsIntoNodeModules_RestoresRequiredDependencies()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = """
                <script type="importmap">
                {"imports":{"pkg":"./node_modules/pkg/index.js"},"scopes":{"./feature/":{"scoped":"./node_modules/scoped/index.js"}}}
                </script>
                <script type="module">import 'pkg'; import 'scoped';</script>
                """,
            ["node_modules/pkg/index.js"] = "export const ready = true;",
            ["node_modules/scoped/index.js"] = "export const scoped = true;",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.OptimizedFiles.ShouldBe(3);
    }

    [Fact]
    public void Analyze_UnquotedHtmlResourceAttribute_RestoresRequiredDependency()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<script src=./node_modules/pkg/app.js></script><img srcset=./node_modules/pkg/a.png><main style=background:url(./node_modules/pkg/bg.png)></main>",
            ["node_modules/pkg/app.js"] = "document.body.dataset.ready = 'true';",
            ["node_modules/pkg/a.png"] = "image",
            ["node_modules/pkg/bg.png"] = "background",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.OptimizedFiles.ShouldBe(4);
    }

    [Fact]
    public void Analyze_UnquotedHtmlBaseHref_ResolvesDependencyFromEffectiveBase()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<base href=./assets/><script src=app.js></script>",
            ["assets/app.js"] = "document.body.dataset.ready = 'true';",
        };

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.OriginalFiles.ShouldBe(2);
    }

    [Fact]
    public void Analyze_RestoredDependencyWithComputedLoader_PreservesDependencyTree()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<script src=\"./node_modules/pkg/runtime.js\"></script>",
            ["node_modules/pkg/runtime.js"] = "const path = './asset.json'; fetch(path);",
            ["node_modules/pkg/asset.json"] = "{\"ready\":true}",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeFalse();
        result.OptimizedFiles.ShouldBe(result.OriginalFiles);
        result.Warnings.ShouldContain(x => x.Contains("依赖脚本", StringComparison.Ordinal));
    }

    [Fact]
    public void Analyze_ServiceWorkerRegistrationIntoNodeModules_RestoresRequiredDependency()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<html><script src=\"./app.js\"></script></html>",
            ["app.js"] = "navigator.serviceWorker.register('./node_modules/pkg/sw.js');",
            ["node_modules/pkg/sw.js"] = "self.addEventListener('fetch', () => {});",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.OptimizedFiles.ShouldBe(3);
    }

    [Fact]
    public void Analyze_ComputedRuntimeLoader_PreservesPotentialDependencies()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<html><script src=\"./app.js\"></script></html>",
            ["app.js"] = "const path = './node_modules/pkg/data.json'; fetch(path);",
            ["node_modules/pkg/data.json"] = "{\"ready\":true}",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeFalse();
        result.OptimizedFiles.ShouldBe(result.OriginalFiles);
        result.Warnings.ShouldContain(x => x.Contains("保留所有潜在依赖", StringComparison.Ordinal));
    }

    [Fact]
    public void Analyze_ComputedImportAndRequire_PreservePotentialDependencies()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<html><script src=\"./app.js\"></script></html>",
            ["app.js"] = "const first = './node_modules/pkg/a.js'; import(first); const second = './node_modules/pkg/b.js'; require(second);",
            ["node_modules/pkg/a.js"] = "export default true;",
            ["node_modules/pkg/b.js"] = "module.exports = true;",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeFalse();
        result.OptimizedFiles.ShouldBe(result.OriginalFiles);
        result.Warnings.ShouldContain(x => x.Contains("保留所有潜在依赖", StringComparison.Ordinal));
    }

    [Fact]
    public void Analyze_InlineRuntimeFetch_RestoresRequiredDependency()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<script>fetch('./node_modules/pkg/data.json')</script>",
            ["node_modules/pkg/data.json"] = "{\"ready\":true}",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.OptimizedFiles.ShouldBe(2);
    }

    [Fact]
    public void Analyze_NonUtf8RuntimeText_PreservesOriginalBytesAndDependencies()
    {
        var files = new Dictionary<string, byte[]>
        {
            ["index.html"] = new byte[] { 0xff, 0xfe, 0x3c, 0x68, 0x31, 0x3e },
            ["node_modules/pkg/data.json"] = Encoding.UTF8.GetBytes("{}"),
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = Encoding.UTF8.GetBytes("export default true;");

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeFalse();
        result.OptimizedFiles.ShouldBe(result.OriginalFiles);
        result.Warnings.ShouldContain(x => x.Contains("保留所有潜在依赖", StringComparison.Ordinal));
    }

    [Fact]
    public void Analyze_NonUtf8Stylesheet_PreservesPotentialDependencies()
    {
        var files = new Dictionary<string, byte[]>
        {
            ["index.html"] = Encoding.UTF8.GetBytes("<link rel=\"stylesheet\" href=\"./styles.css\">") ,
            ["styles.css"] = new byte[] { 0x80, 0x81, 0x82 },
            ["node_modules/pkg/font.woff"] = new byte[] { 0x01, 0x02 },
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = Encoding.UTF8.GetBytes("export default true;");

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeFalse();
        result.OptimizedFiles.ShouldBe(result.OriginalFiles);
        result.Warnings.ShouldContain(x => x.Contains("保留所有潜在依赖", StringComparison.Ordinal));
    }

    [Fact]
    public void Analyze_InlineStyleAndSrcSet_RestoreRequiredDependencies()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<main style=\"background:url('./node_modules/pkg/bg.png')\"><img srcset=\"./node_modules/pkg/a.png 1x, ./node_modules/pkg/b.png 2x\"></main>",
            ["node_modules/pkg/bg.png"] = "background",
            ["node_modules/pkg/a.png"] = "one",
            ["node_modules/pkg/b.png"] = "two",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.OptimizedFiles.ShouldBe(4);
    }

    [Fact]
    public void Analyze_CssImportUrlWrapper_RestoresActualStylesheet()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<link rel=\"stylesheet\" href=\"./styles/app.css\">",
            ["styles/app.css"] = "@import url(\"./theme.css\");",
            ["styles/theme.css"] = "body { color: black; }",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.OptimizedFiles.ShouldBe(3);
    }

    [Fact]
    public void Analyze_MultipleResourceAttributes_RestoreEveryDependency()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<video src=\"./node_modules/pkg/movie.mp4\" poster=\"./node_modules/pkg/poster.jpg\"></video>",
            ["node_modules/pkg/movie.mp4"] = "movie",
            ["node_modules/pkg/poster.jpg"] = "poster",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.OptimizedFiles.ShouldBe(3);
    }

    [Fact]
    public void Analyze_LocalNavigation_RestoresLinkedPageAndItsDependencies()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<a href=\"./tests/help.html\">help</a>",
            ["tests/help.html"] = "<script src=\"./help.js\"></script>",
            ["tests/help.js"] = "document.body.dataset.ready = 'true';",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.OptimizedFiles.ShouldBe(3);
    }

    [Fact]
    public void Analyze_CommentedResource_DoesNotBlockOnStaleDependency()
    {
        var result = CreateService().Analyze(CreateZip(new Dictionary<string, string>
        {
            ["index.html"] = "<!-- <script src=\"./old.js\"></script> --><main>ready</main>",
        }));

        result.Blocked.ShouldBeFalse();
        result.OriginalFiles.ShouldBe(1);
    }

    [Fact]
    public void Analyze_NonFileUriSchemes_DoNotBecomeMissingLocalDependencies()
    {
        var result = CreateService().Analyze(CreateZip(new Dictionary<string, string>
        {
            ["index.html"] = "<iframe src=\"about:blank\"></iframe><img src=\"blob:preview\">",
        }));

        result.Blocked.ShouldBeFalse();
        result.OriginalFiles.ShouldBe(1);
    }

    [Fact]
    public void Analyze_SvgUse_RestoresSpriteDependency()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<svg><use href=\"./node_modules/pkg/icons.svg#check\"></use></svg>",
            ["node_modules/pkg/icons.svg"] = "<svg><symbol id=\"check\"></symbol></svg>",
        };
        for (var index = 0; index < 120; index++)
            files[$"node_modules/unused-{index}/index.js"] = "export default true;";

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeTrue();
        result.OptimizedFiles.ShouldBe(2);
    }

    [Fact]
    public void Analyze_HtmlBaseHref_ResolvesDependenciesFromEffectiveBase()
    {
        var files = new Dictionary<string, string>
        {
            ["index.html"] = "<base href=\"/assets/\"><script src=\"app.js\"></script>",
            ["assets/app.js"] = "document.body.dataset.ready = 'true';",
        };

        var result = CreateService().Analyze(CreateZip(files));

        result.Blocked.ShouldBeFalse();
        result.OriginalFiles.ShouldBe(2);
    }

    [Fact]
    public void Analyze_UnsafeArchivePath_BlocksBeforeAnySave()
    {
        var result = CreateService().Analyze(CreateZip(new Dictionary<string, string>
        {
            ["index.html"] = "<html></html>",
            ["../secret.txt"] = "secret",
        }));

        result.Blocked.ShouldBeTrue();
        (result.Error ?? string.Empty).ShouldContain("不安全路径");
    }

    [Fact]
    public void Analyze_MissingRuntimeAsset_PublishesAsIsAndNamesTheFile()
    {
        var result = CreateService().Analyze(CreateZip(new Dictionary<string, string>
        {
            ["index.html"] = "<html><link rel=\"stylesheet\" href=\"./missing.css\"></html>",
        }));

        result.Blocked.ShouldBeFalse();
        result.Recommended.ShouldBeFalse();
        result.Warnings.ShouldContain(x => x.Contains("missing.css"));
    }

    // 2026-12-04 用户上传 hero-fx.zip 被拒：脚本里的模板字符串被当成了缺失的文件。
    [Theory]
    [InlineData("<script>const t=`<img src=${GA(A,t)}>`;</script>")]
    [InlineData("<script type=\"module\">el.innerHTML='<img src=\"'+url+'.png\"><link href=\"theme.css\">'</script>")]
    [InlineData("<script>const css=`<div style=\"background:url(${bg})\">`;</script>")]
    public void Analyze_MarkupInsideScriptStrings_IsNotAMissingFile(string script)
    {
        var result = CreateService().Analyze(CreateZip(new Dictionary<string, string>
        {
            ["hero-fx.html"] = $"<html><body>{script}</body></html>",
        }));

        result.Blocked.ShouldBeFalse();
        result.Warnings.ShouldNotContain(x => x.Contains("包里没有的文件"));
    }

    [Fact]
    public void Analyze_MissingExternalScriptFile_IsStillReported()
    {
        var result = CreateService().Analyze(CreateZip(new Dictionary<string, string>
        {
            ["index.html"] = "<html><script src=\"./app.js\"></script></html>",
        }));

        result.Warnings.ShouldContain(x => x.Contains("app.js"));
    }

    [Theory]
    [InlineData("text/html", "pages/index.html", "<img src=\"/assets/logo.png\">", "<img src=\"../assets/logo.png\">")]
    [InlineData("text/css", "styles/app.css", "body{background:url('/assets/bg.png')}", "body{background:url('../assets/bg.png')}")]
    [InlineData("application/javascript", "scripts/app.js", "fetch('/assets/data.json')", "fetch('../assets/data.json')")]
    public void RewriteRootReferencesForArtifact_PersistsPreviewResolutionInSavedPackage(
        string mimeType,
        string ownerPath,
        string input,
        string expected)
    {
        var rewritten = HostedSiteOptimizationService.RewriteRootReferencesForArtifact(
            Encoding.UTF8.GetBytes(input), mimeType, ownerPath);

        Encoding.UTF8.GetString(rewritten).ShouldBe(expected);
    }

    [Fact]
    public void RewriteRootReferencesForPreview_CoversRuntimeLoaders()
    {
        const string input = "import('/module.js');require('/legacy.js');fetch('/data.json');new Worker('/worker.js');navigator.serviceWorker.register('/service-worker.js');importScripts('/shared.js')";

        var rewritten = HostedSiteOptimizationService.RewriteRootReferencesForPreview(
            Encoding.UTF8.GetBytes(input), "application/javascript", "/preview/", "scripts/app.js");

        var text = Encoding.UTF8.GetString(rewritten);
        foreach (var path in new[] { "module.js", "legacy.js", "data.json", "worker.js", "service-worker.js", "shared.js" })
            text.ShouldContain($"'/preview/{path}'");
    }

    [Fact]
    public void RewriteRootReferencesForPreview_RewritesLocalBaseToTokenProxy()
    {
        const string input = "<base href=\"/assets/\"><script src=\"app.js\"></script>";

        var rewritten = HostedSiteOptimizationService.RewriteRootReferencesForPreview(
            Encoding.UTF8.GetBytes(input), "text/html", "/preview/", "pages/index.html");

        Encoding.UTF8.GetString(rewritten)
            .ShouldBe("<base href=\"/preview/assets/\"><script src=\"app.js\"></script>");

        var controller = File.ReadAllText(LocateRepoFile(
            "prd-api/src/PrdAgent.Api/Controllers/Api/WebPagesController.cs"));
        controller.ShouldContain("base-uri 'self'");
        controller.ShouldNotContain("base-uri 'none'");
    }

    [Fact]
    public void RewriteRootReferences_CoversSrcSetAndEmbeddedCss()
    {
        const string input = "<pre>href=/api/items</pre><script>const sample = 'href=/api/items';</script><script src=/assets/app.js></script><img srcset=\"/assets/a.png 1x, /assets/b.png 2x\" style=\"background:url('/assets/bg.png')\"><style>.hero{mask:url('/assets/mask.svg')}</style>";

        var artifact = Encoding.UTF8.GetString(
            HostedSiteOptimizationService.RewriteRootReferencesForArtifact(
                Encoding.UTF8.GetBytes(input), "text/html", "pages/index.html"));
        artifact.ShouldContain("srcset=\"../assets/a.png 1x, ../assets/b.png 2x\"");
        artifact.ShouldContain("src=../assets/app.js");
        artifact.ShouldContain("<pre>href=/api/items</pre>");
        artifact.ShouldContain("const sample = 'href=/api/items'");
        artifact.ShouldContain("url('../assets/bg.png')");
        artifact.ShouldContain("url('../assets/mask.svg')");

        var preview = Encoding.UTF8.GetString(
            HostedSiteOptimizationService.RewriteRootReferencesForPreview(
                Encoding.UTF8.GetBytes(input), "text/html", "/preview/", "pages/index.html"));
        preview.ShouldContain("srcset=\"/preview/assets/a.png 1x, /preview/assets/b.png 2x\"");
        preview.ShouldContain("src=/preview/assets/app.js");
        preview.ShouldContain("<pre>href=/api/items</pre>");
        preview.ShouldContain("const sample = 'href=/api/items'");
        preview.ShouldContain("url('/preview/assets/bg.png')");
        preview.ShouldContain("url('/preview/assets/mask.svg')");
    }

    [Fact]
    public void OptimizationSessionIndexes_PreserveCleanupLedgerUntilWorkerDeletesIt()
    {
        var catalog = File.ReadAllText(LocateRepoFile("scripts/mongodb-indexes.js"));
        var context = File.ReadAllText(LocateRepoFile(
            "prd-api/src/PrdAgent.Infrastructure/Database/MongoDbContext.cs"));
        var optimizer = File.ReadAllText(LocateRepoFile(
            "prd-api/src/PrdAgent.Infrastructure/Services/HostedSiteOptimizationService.cs"));

        catalog.ShouldContain("idx_hosted_site_optimization_owner_expiry");
        catalog.ShouldContain("idx_hosted_site_optimization_status_updated");
        catalog.ShouldContain("idx_hosted_site_optimization_expiry");
        catalog.ShouldContain("collection.dropIndex(index.name)");
        catalog.ShouldNotContain("ttl_hosted_site_optimization_expiry");
        catalog.ShouldNotContain("expireAfterSeconds: 86400");
        context.ShouldNotContain("ttl_hosted_site_optimization_expiry");
        context.ShouldNotContain("idx_hosted_site_optimization_owner_expiry");
        context.ShouldNotContain("idx_hosted_site_optimization_status_updated");
        context.ShouldNotContain("idx_hosted_site_optimization_expiry");
        optimizer.ShouldContain("Sort.Ascending(x => x.UpdatedAt)");
        optimizer.ShouldNotContain("Sort.Ascending(x => x.CreatedAt)");
    }

    [Fact]
    public void ReuploadRecovery_PersistsAndUsesOptimizationSessionMarker()
    {
        var optimizer = File.ReadAllText(LocateRepoFile(
            "prd-api/src/PrdAgent.Infrastructure/Services/HostedSiteOptimizationService.cs"));
        var hostedSites = File.ReadAllText(LocateRepoFile(
            "prd-api/src/PrdAgent.Infrastructure/Services/HostedSiteService.cs"));

        optimizer.ShouldContain("reuploadRef: session.Id");
        optimizer.ShouldContain("x.LastReuploadRef == session.Id");
        hostedSites.ShouldContain(".Set(x => x.LastReuploadRef, normalizedReuploadRef)");
    }

    [Fact]
    public void BackgroundCleanup_UsesIndependentElapsedTimeLoopAndDrainsBatches()
    {
        var source = File.ReadAllText(LocateRepoFile(
            "prd-api/src/PrdAgent.Api/Services/HostedSiteOptimizationCleanupService.cs"));

        source.ShouldContain("Task.WhenAll(");
        source.ShouldContain("CleanupInterval = TimeSpan.FromMinutes(10)");
        source.ShouldContain("total += result.Deleted;");
        source.ShouldContain("if (result.Selected < 20) break;");
        source.ShouldNotContain("CleanupEveryTicks");
    }

    [Theory]
    [InlineData(0, 0, 0, true)]
    [InlineData(101, 0, 0, false)]
    [InlineData(1, 16, 0, false)]
    [InlineData(0, 0, 1, false)]
    public void QueueHealth_FailsForBacklogStallOrExpiredHolder(
        int queuedCount,
        int oldestMinutes,
        int expiredHolderCount,
        bool expected)
    {
        var oldestAge = oldestMinutes == 0 ? (TimeSpan?)null : TimeSpan.FromMinutes(oldestMinutes);

        HostedSiteOptimizationService.IsQueueHealthy(
            queuedCount, oldestAge, expiredHolderCount).ShouldBe(expected);
    }

    [Fact]
    public void QueueWorker_HasProbeWatchdogAndStandingRegressionHooks()
    {
        var worker = File.ReadAllText(LocateRepoFile(
            "prd-api/src/PrdAgent.Api/Services/HostedSiteOptimizationCleanupService.cs"));
        var controller = File.ReadAllText(LocateRepoFile(
            "prd-api/src/PrdAgent.Api/Controllers/Api/WebPagesController.cs"));

        worker.ShouldContain("WatchQueueHealthAsync");
        worker.ShouldContain("LogError(");
        controller.ShouldContain("optimization/health");
        controller.ShouldContain("Status503ServiceUnavailable");
    }

    [Fact]
    public void LargeUploadAndCancellation_AvoidDuplicateArchiveAndRetainCleanupLedger()
    {
        var source = File.ReadAllText(LocateRepoFile(
            "prd-api/src/PrdAgent.Infrastructure/Services/HostedSiteOptimizationService.cs"));

        source.ShouldContain("await using var sourceStream = await DownloadChunksAsync(session)");
        source.ShouldContain("FileOptions.Asynchronous | FileOptions.DeleteOnClose");
        source.ShouldNotContain("new byte[checked((int)session.SourceFileSize)]");
        source.ShouldNotContain("var sourceBytes = source.ToArray()");
        source.ShouldContain("var cleanupAfter = DateTime.UtcNow.Add(WorkerLeaseLifetime)");
        source.ShouldContain("current == null || current.Status == HostedSiteOptimizationStatuses.CleanupPending");
        source.ShouldContain("await TryDeleteAsync(key)");
        source.ShouldContain("session.ExpiresAt = cleanupAfter");
        source.ShouldContain("session.Status = HostedSiteOptimizationStatuses.Saved");
        source.ShouldContain("Previewing,\n                            HostedSiteOptimizationStatuses.Saving");
        source.ShouldContain(".Push(x => x.PreviewFiles, pendingFile)");
        source.ShouldContain("HostedSiteService.GetMimeType(Path.GetExtension(path))");
        source.IndexOf("var recoveryClaim =", StringComparison.Ordinal).ShouldBeLessThan(
            source.IndexOf("CleanupPreviewFilesAsync(recoveryClaim.PreviewFiles)", StringComparison.Ordinal));
        source.ShouldContain("PersistSavedCompletionAsync");
        source.ShouldContain("sourceRef: session.Id");
        source.IndexOf("var claimed = await _db.HostedSiteOptimizationSessions.FindOneAndUpdateAsync(", StringComparison.Ordinal)
            .ShouldBeLessThan(source.IndexOf("CleanupSessionFilesAsync(claimed)", StringComparison.Ordinal));
        source.ShouldContain("x.LeaseOwner == cleanupOwner");
        source.ShouldContain("CleanupRetryDelay = TimeSpan.FromMinutes(10)");
        source.ShouldContain(".Set(x => x.ExpiresAt, cleanupNow.Add(CleanupRetryDelay))");

        var recommendedBranch = source[source.IndexOf("if (analysis.Recommended)", StringComparison.Ordinal)..];
        recommendedBranch.IndexOf(".Set(x => x.SourceObjectKey", StringComparison.Ordinal).ShouldBeLessThan(
            recommendedBranch.IndexOf("await _storage.UploadToKeyAsync(", StringComparison.Ordinal));

        var healthQuery = source[
            source.IndexOf("public async Task<HostedSiteOptimizationQueueHealth>", StringComparison.Ordinal)..
            source.IndexOf("internal static bool IsQueueHealthy", StringComparison.Ordinal)];
        healthQuery.ShouldContain("HostedSiteOptimizationStatuses.Previewing");
        healthQuery.ShouldContain(".SortBy(x => x.UpdatedAt)");
        healthQuery.ShouldContain("queued.FirstOrDefault()?.UpdatedAt");
        healthQuery.ShouldNotContain("queued.FirstOrDefault()?.CreatedAt");

        var hostedSiteSource = File.ReadAllText(LocateRepoFile(
            "prd-api/src/PrdAgent.Infrastructure/Services/HostedSiteService.cs"));
        hostedSiteSource.ShouldContain("SourceRef = sourceRef?.Trim()");
    }

    private static HostedSiteOptimizationService CreateService()
        => new(null!, null!, null!, NullLogger<HostedSiteOptimizationService>.Instance);

    private static string LocateRepoFile(string relativePath)
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory != null)
        {
            var candidate = Path.Combine(directory.FullName, relativePath);
            if (File.Exists(candidate)) return candidate;
            directory = directory.Parent;
        }
        throw new FileNotFoundException($"仓库文件不存在: {relativePath}");
    }

    private static byte[] CreateZip(IReadOnlyDictionary<string, string> files)
        => CreateZip(files.ToDictionary(x => x.Key, x => Encoding.UTF8.GetBytes(x.Value)));

    private static byte[] CreateZip(IReadOnlyDictionary<string, byte[]> files)
    {
        using var output = new MemoryStream();
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var (path, content) in files)
            {
                var entry = archive.CreateEntry(path, CompressionLevel.Fastest);
                using var stream = entry.Open();
                stream.Write(content, 0, content.Length);
            }
        }
        return output.ToArray();
    }

    private static byte[] CreateNodeModulesHeavyZip()
    {
        using var output = new MemoryStream();
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
        {
            AddTextEntry(archive, "index.html", "<html><script src=\"./app.js\"></script></html>");
            AddTextEntry(archive, "app.js", "document.body.dataset.ready = 'true';");

            var dependencyPayload = new string('x', 350 * 1024);
            for (var index = 0; index < 105; index++)
                AddTextEntry(archive, $"node_modules/unused-{index}/index.js", dependencyPayload);
        }
        return output.ToArray();
    }

    private static void AddTextEntry(ZipArchive archive, string path, string content)
    {
        var entry = archive.CreateEntry(path, CompressionLevel.Fastest);
        using var stream = entry.Open();
        var bytes = Encoding.UTF8.GetBytes(content);
        stream.Write(bytes, 0, bytes.Length);
    }
}
