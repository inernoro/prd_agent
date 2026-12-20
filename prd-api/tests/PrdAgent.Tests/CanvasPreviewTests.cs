using PrdAgent.Infrastructure.Services.VisualAgent;
using SixLabors.ImageSharp;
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
        var preview = await CanvasPreview.CreateAsync(bytes, "image/png", CancellationToken.None);
        Assert.Equal(input.ToArray(), bytes);
        Assert.NotNull(preview);
        Assert.Equal("image/png", preview.Mime);
        using var result = Image.Load<Rgba32>(preview.Bytes);
        Assert.Equal(2560, result.Width);
        Assert.Equal(640, result.Height);
        Assert.Equal(128, result[10, 10].A);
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
        Assert.Null(await CanvasPreview.CreateAsync(bytes, "image/webp", CancellationToken.None));
    }

    [Theory]
    [InlineData("image/gif")]
    [InlineData("image/svg+xml")]
    public async Task VectorAndGifSkipRasterization(string mime)
        => Assert.Null(await CanvasPreview.CreateAsync([], mime, CancellationToken.None));
}
