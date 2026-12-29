using System.IO.Compression;
using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class HostedSiteVideoStreamTests
{
    [Theory]
    [InlineData("tmpfs")]
    [InlineData("udev")]
    [InlineData("RAMFS")]
    public void LargeArchive_RejectsMemoryMountEvenWhenItReportsEnoughSpace(string format)
    {
        Assert.Throws<InvalidOperationException>(() =>
            HostedSiteOptimizationService.CheckArchiveSpace(HostedSiteUploadLimits.MaxVideoFileBytes, format, 8L << 30));
        HostedSiteOptimizationService.CheckArchiveSpace(2 << 20, format, 128 << 20);
    }

    [Fact]
    public void LinuxSharedMemory_RejectsLargeArchiveBeforeWriting()
    {
        if (!OperatingSystem.IsLinux() || !File.Exists("/proc/self/mounts") ||
            !File.ReadLines("/proc/self/mounts").Any(line => line.Contains(" /dev/shm tmpfs ", StringComparison.Ordinal))) return;
        var drive = new DriveInfo("/dev/shm");
        Assert.Throws<InvalidOperationException>(() =>
            HostedSiteOptimizationService.CheckArchiveSpace(HostedSiteUploadLimits.MaxVideoFileBytes, drive.DriveFormat, 8L << 30));
    }

    [Fact]
    public void LargeArchive_LeavesDiskHeadroom()
    {
        const long size = HostedSiteUploadLimits.MaxVideoFileBytes;
        HostedSiteOptimizationService.CheckArchiveSpace(size, "ext4", 3L << 30);
        Assert.Throws<InvalidOperationException>(() =>
            HostedSiteOptimizationService.CheckArchiveSpace(size, "ext4", (3L << 30) - 1));
    }

    [Fact]
    public async Task Archive_UsesFormStagingAndReleasesFile()
    {
        var directory = Environment.GetEnvironmentVariable("ASPNETCORE_TEMP") ?? Path.GetTempPath();
        string name;
        await using (var stream = await HostedSiteOptimizationService.BuildMediaArchiveAsync(
                         "screen.mp4", "<video></video>", 3, target => target.WriteAsync(new byte[] { 1, 2, 3 }).AsTask()))
        {
            name = stream.Name;
            Assert.Equal(Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory)), Path.GetDirectoryName(name));
            if (OperatingSystem.IsLinux()) Assert.False(File.Exists(name));
            using var archive = new ZipArchive(stream, ZipArchiveMode.Read, leaveOpen: true);
            Assert.Equal(3, archive.GetEntry("screen.mp4")!.Length);
        }
        Assert.False(File.Exists(name));
    }

    // 仅按名称手工执行。使用独立 Mongo 库和临时磁盘，峰值约 6 GiB，不访问云存储。
    [Fact]
    [Trait("Category", "Manual")]
    public async Task TwoGiBVideo_RoundTripsEveryChunkThroughLocalStorage()
    {
        using var temp = new TempStorage();
        await using var mongo = await RunMongoFixture.CreateAsync("hosting_video_boundary");
        var storage = new LocalAssetStorage(temp.Path);
        var teams = new Mock<ITeamService>();
        teams.Setup(t => t.GetMyTeamIdsAsync(It.IsAny<string>(), It.IsAny<CancellationToken>())).ReturnsAsync([]);
        var sites = new HostedSiteService(mongo.Db, storage, Mock.Of<IShortLinkService>(),
            Mock.Of<ISharePasswordService>(), teams.Object, Mock.Of<ITeamActivityService>(),
            Mock.Of<IUploadProgressService>(), Mock.Of<IAskOpeningQuestionGenerator>(),
            NullLogger<HostedSiteService>.Instance);
        var worker = new HostedSiteOptimizationService(mongo.Db, storage, sites,
            NullLogger<HostedSiteOptimizationService>.Instance);
        const string owner = "test-video-owner";
        const long length = 2L * 1024 * 1024 * 1024;
        var job = await worker.CreateUploadAsync(owner, new() { FileName = "大屏演示.mp4", FileSize = length });
        var data = new byte[job.ChunkSize];
        using var expected = System.Security.Cryptography.IncrementalHash.CreateHash(System.Security.Cryptography.HashAlgorithmName.SHA256);
        for (var i = 0; i < job.TotalChunks; i++)
        {
            BitConverter.TryWriteBytes(data, i);
            data[^1] = (byte)(i % 251);
            expected.AppendData(data);
            await worker.UploadChunkAsync(job.Id, owner, i, data);
        }
        await worker.QueueUploadAsync(job.Id, owner);
        Assert.True(await worker.ProcessNextQueuedAsync());
        var result = await worker.GetUploadStatusAsync(job.Id, owner);
        Assert.Equal("saved", result.Status);
        var site = Assert.IsType<HostedSite>(result.Review?.Site);
        Assert.Equal("video", site.WrappedAssetType);
        var media = Assert.Single(site.Files, f => f.MimeType == "video/mp4");
        Assert.Equal(length, media.Size);
        await using var output = File.OpenRead(Path.Combine(temp.Path, media.CosKey));
        Assert.Equal(expected.GetHashAndReset(), await System.Security.Cryptography.SHA256.HashDataAsync(output));
    }

    private sealed class TempStorage : IDisposable
    {
        private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("hosted-video-boundary-");
        public string Path => _dir.FullName;
        public void Dispose() => _dir.Delete(recursive: true);
    }

    [Fact]
    public async Task NonSeekableTwoGiBStream_ReusesOnePartAndPreservesLongLength()
    {
        const long size = 2L * 1024 * 1024 * 1024;
        using var source = new GeneratedInput(size);
        long total = 0;
        byte[]? first = null;
        var count = 0;
        await StorageUploadParts.WriteAsync(source, size, (part, bytes, _) =>
        {
            Assert.Equal(++count, part);
            first ??= bytes;
            Assert.Same(first, bytes);
            Assert.Equal(StorageUploadParts.PartSize, bytes.Length);
            total += bytes.Length;
            return Task.CompletedTask;
        }, CancellationToken.None);
        Assert.Equal(size, total);
        Assert.Equal(256, count);
        Assert.Null(HostedSiteUploadLimits.ValidateSingleFileSize(total, "movie.MP4"));
        Assert.NotNull(HostedSiteUploadLimits.ValidateSingleFileSize(total + 1, "movie.MP4"));
        Assert.NotNull(HostedSiteUploadLimits.ValidateSingleFileSize(total, "other.pdf"));
    }

    [Theory]
    [InlineData(-1)]
    [InlineData(1)]
    public async Task MismatchedVideo_DoesNotCommitLastPart(int delta)
    {
        const int size = StorageUploadParts.PartSize + 47;
        using var source = new GeneratedInput(size + delta);
        var calls = 0;
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            StorageUploadParts.WriteAsync(source, size,
                (_, _, _) => { calls++; return Task.CompletedTask; }, CancellationToken.None));
        Assert.Equal(1, calls);
    }

    [Fact]
    public async Task UnevenParts_AreByteExactAndKeepStorageMetadata()
    {
        var data = new byte[StorageUploadParts.PartSize + 11];
        using var source = new MemoryStream(data);
        data[0] = 23;
        data[^1] = 42;
        using var saved = new MemoryStream();
        await StorageUploadParts.WriteAsync(source, source.Length,
            (_, bytes, token) => saved.WriteAsync(bytes, token).AsTask(), CancellationToken.None);
        Assert.True(saved.GetBuffer().AsSpan(0, (int)saved.Length).SequenceEqual(data));
        Assert.Equal("video/quicktime", HostedSiteService.GetMimeType(".MOV"));
        Assert.Equal("video/mp4", HostedSiteService.GetMimeType(".m4v"));
    }

    // Model a forward-only source without keeping a two-gigabyte fixture in the test runner.
    private sealed class GeneratedInput(long remaining) : Stream
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            var read = (int)Math.Min(remaining, Math.Min(buffer.Length, 97_312));
            remaining -= read;
            return ValueTask.FromResult(read);
        }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}

public class HostedSiteBinaryStreamTests
{
    private const int Size = StorageUploadParts.PartSize + 1;

    [Theory]
    [InlineData("demo.PDF", true)]
    [InlineData("audio.wav", true)]
    [InlineData("page.html", false)]
    [InlineData("asset.SVG", false)]
    [InlineData("readme.md", false)]
    [InlineData("readme.Markdown", false)]
    [InlineData("data.json", false)]
    public void OnlyLargeBinaryEntriesUseStreaming(string name, bool stream)
    {
        Assert.False(HostedSiteService.IsLargeBinary(name, StorageUploadParts.PartSize));
        Assert.Equal(stream, HostedSiteService.IsLargeBinary(name, Size));
    }

    [Theory]
    [InlineData("guide.pdf", "pdf", false)]
    [InlineData("screen.PNG", "image", true)]
    [InlineData("demo.mp4", "video", false)]
    [InlineData("guide.pdf", "pdf", true)]
    public async Task LegacyUploadAndReplacement_StreamThroughTemporaryZip(string name, string wrapper, bool replace)
    {
        var sites = new Mock<IHostedSiteService>(MockBehavior.Strict);
        string? temporaryPath = null;
        Task<HostedSite> Inspect(Stream stream)
        {
            temporaryPath = Assert.IsType<FileStream>(stream).Name;
            Assert.Equal(0L, stream.Position);
            using var archive = new ZipArchive(stream, ZipArchiveMode.Read, leaveOpen: true);
            Assert.Equal(Size, archive.GetEntry(name)!.Length);
            using var reader = new StreamReader(archive.GetEntry("index.html")!.Open());
            Assert.Contains(name, reader.ReadToEnd());
            return Task.FromResult(new HostedSite());
        }
        if (replace)
            sites.Setup(s => s.ReuploadAsync("site", "owner", It.IsAny<Stream>(), Path.ChangeExtension(name, ".zip"),
                    wrapper, default, null, null, null, null, null))
                .Returns(new InvocationFunc(call => Inspect((Stream)call.Arguments[2])));
        else
            sites.Setup(s => s.CreateFromZipAsync("owner", It.IsAny<Stream>(), "demo", null, null, It.IsAny<List<string>>(),
                    wrapper, default, null, null, null, null))
                .Returns(new InvocationFunc(call => Inspect((Stream)call.Arguments[1])));

        var file = new Mock<IFormFile>(MockBehavior.Strict);
        file.SetupGet(f => f.Length).Returns(Size);
        file.SetupGet(f => f.FileName).Returns(name);
        file.Setup(f => f.CopyToAsync(It.IsAny<Stream>(), It.IsAny<CancellationToken>()))
            .Returns(async (Stream destination, CancellationToken ct) =>
            {
                Assert.False(destination is MemoryStream);
                await WritePayload(destination, ct);
            });
        var api = new WebPagesController(sites.Object, Mock.Of<IHostedSiteOptimizationService>(),
            Mock.Of<IUploadProgressService>(), null!, Mock.Of<ITeamService>(), Mock.Of<IHttpClientFactory>())
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "owner")], "test")),
                },
            },
        };
        var result = replace ? await api.Reupload("site", file.Object)
            : await api.Upload(file.Object, "demo", null, null, null, null);
        Assert.IsType<OkObjectResult>(result);
        Assert.NotNull(temporaryPath);
        Assert.False(File.Exists(temporaryPath));
    }

    [Theory]
    [InlineData("guide.pdf", "application/pdf")]
    [InlineData("track.mp3", "audio/mpeg")]
    [InlineData("clip.mp4", "video/mp4")]
    [InlineData("bundle.bin", "application/octet-stream")]
    public async Task Archive_SkipsBufferingInOptimizerAndWritesThroughStream(string name, string mime)
    {
        var storage = new Mock<IAssetStorage>();
        var service = new HostedSiteService(null!, storage.Object, Mock.Of<IShortLinkService>(),
            Mock.Of<ISharePasswordService>(), Mock.Of<ITeamService>(), Mock.Of<ITeamActivityService>(),
            Mock.Of<IUploadProgressService>(), Mock.Of<IAskOpeningQuestionGenerator>(), NullLogger<HostedSiteService>.Instance);
        var worker = new HostedSiteOptimizationService(null!, storage.Object, service,
            NullLogger<HostedSiteOptimizationService>.Instance);
        await using var source = await HostedSiteOptimizationService.BuildMediaArchiveAsync(
            name, "<html>Uploaded</html>", Size, stream => WritePayload(stream, default));
        var analysis = worker.Analyze(source);
        Assert.False(analysis.Blocked);
        Assert.Contains(analysis.Warnings, warning => warning.Contains("分块保存"));
        storage.Setup(s => s.BuildSiteKey(It.IsAny<string>(), It.IsAny<string>()))
            .Returns((string _, string path) => path);
        // 在对象写入边界停止，不创建数据库记录。若走回 byte[] 通道则此断言失败。
        storage.Setup(s => s.UploadStreamToKeyAsync(name, It.IsAny<Stream>(), Size, mime, default, It.IsAny<string>()))
            .Returns(async (string _, Stream input, long length, string _, CancellationToken ct, string _) =>
            {
                Assert.False(input is MemoryStream);
                var parts = 0;
                await StorageUploadParts.WriteAsync(input, length, (index, bytes, _) =>
                {
                    Assert.Equal(++parts, index);
                    if (index == 2) Assert.Equal((byte)37, Assert.Single(bytes));
                    return Task.CompletedTask;
                }, ct);
                Assert.Equal(2, parts);
                throw new EndOfStreamException("stream verified");
            });
        await Assert.ThrowsAsync<EndOfStreamException>(() =>
            service.CreateFromZipAsync("owner", source, "demo", null, null, null));
        storage.Verify(s => s.UploadToKeyAsync(name, It.IsAny<byte[]>(), It.IsAny<string>(), default, It.IsAny<string>()),
            Times.Never);
    }

    private static async Task WritePayload(Stream destination, CancellationToken ct)
    {
        var block = new byte[64 * 1024];
        for (var i = 0; i < StorageUploadParts.PartSize / block.Length; i++)
            await destination.WriteAsync(block, ct);
        await destination.WriteAsync(new byte[] { 37 }, ct);
    }
}
