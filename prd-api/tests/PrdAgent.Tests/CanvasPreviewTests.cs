using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.VisualAgent;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.Metadata.Profiles.Exif;
using SixLabors.ImageSharp.PixelFormats;
using Xunit;

namespace PrdAgent.Tests;

public sealed class CanvasPreviewTests
{
    [Fact]
    public async Task LargePngKeepsOriginalBytesAndAlpha()
    {
        using var image = new Image<Rgba32>(4032, 1008, new Rgba32(10, 80, 125, 128));
        using var input = new MemoryStream();
        await image.SaveAsPngAsync(input);
        var bytes = input.ToArray();
        var asset = new ImageAsset { Mime = "image/png" };
        var preview = await CanvasPreview.PrepareAsync(asset, bytes, CancellationToken.None);
        Assert.Equal(input.ToArray(), bytes);
        Assert.NotNull(preview);
        Assert.Equal("image/png", preview.Mime);
        using var result = Image.Load<Rgba32>(preview.Bytes);
        Assert.Equal(2560, result.Width);
        Assert.Equal(640, result.Height);
        Assert.Equal(128, result[10, 10].A);
    }

    [Theory]
    [InlineData(1000, 30000)]
    [InlineData(20000, 200)]
    public async Task LongScreenshotUsesFileDimensionsEvenWhenFormSizeIsWrong(int width, int height)
    {
        using var input = new MemoryStream();
        using (var image = new Image<Rgba32>(width, height, new Rgba32(50, 65, 80)))
            await image.SaveAsPngAsync(input);
        Assert.True(input.Length < 8 * 1024 * 1024);
        var asset = new ImageAsset { Mime = "image/png", Width = 1000, Height = 0 };
        var preview = await CanvasPreview.PrepareAsync(asset, input.ToArray(), CancellationToken.None);
        Assert.Equal((width, height), (asset.Width, asset.Height));
        Assert.NotNull(preview);
        var size = Image.Identify(preview.Bytes);
        Assert.Equal(CanvasPreview.MaxEdge, Math.Max(size.Width, size.Height));
        Assert.Equal(width > height, size.Width > size.Height);
    }

    [Fact]
    public async Task SmallPhotoKeepsOrientedSizeWithoutCreatingACopy()
    {
        using var image = new Image<Rgba32>(300, 200);
        image.Metadata.ExifProfile = new ExifProfile();
        image.Metadata.ExifProfile.SetValue(ExifTag.Orientation, (ushort)6);
        using var input = new MemoryStream();
        await image.SaveAsJpegAsync(input);
        var asset = new ImageAsset { Mime = "image/jpeg", Width = 30000, Height = 200 };
        Assert.Null(await CanvasPreview.PrepareAsync(asset, input.ToArray(), CancellationToken.None));
        Assert.Equal((200, 300), (asset.Width, asset.Height));
    }

    [Fact]
    public async Task AnimatedWebpDoesNotGetAStaticPreview()
    {
        using var first = new Image<Rgba32>(3000, 180, new Rgba32(120, 22, 91));
        using var second = new Image<Rgba32>(3000, 180, new Rgba32(20, 90, 250));
        first.Frames.AddFrame(second.Frames.RootFrame);
        using var input = new MemoryStream();
        await first.SaveAsWebpAsync(input);
        var bytes = input.ToArray();
        using var source = Image.Load(bytes);
        Assert.Equal(2, source.Frames.Count);
        Assert.Null(await CanvasPreview.PrepareAsync(new ImageAsset { Mime = "image/webp" }, bytes, CancellationToken.None));
    }

    [Theory]
    [InlineData("image/gif")]
    [InlineData("image/svg+xml")]
    public async Task VectorAndGifSkipRasterization(string mime)
        => Assert.Null(await CanvasPreview.PrepareAsync(new ImageAsset { Mime = mime }, [], CancellationToken.None));
}
