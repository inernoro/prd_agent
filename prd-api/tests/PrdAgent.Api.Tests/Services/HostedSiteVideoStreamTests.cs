using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class HostedSiteVideoStreamTests
{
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
