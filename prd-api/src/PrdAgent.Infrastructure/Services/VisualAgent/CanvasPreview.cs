using PrdAgent.Core.Models;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.Formats;
using SixLabors.ImageSharp.Formats.Jpeg;
using SixLabors.ImageSharp.Formats.Png;
using SixLabors.ImageSharp.Metadata.Profiles.Exif;
using SixLabors.ImageSharp.PixelFormats;
using SixLabors.ImageSharp.Processing;

namespace PrdAgent.Infrastructure.Services.VisualAgent;

/// <summary>只生成展示副本，原件始终由资产存储直接保存。限制同时解码的位图数量。</summary>
public static class CanvasPreview
{
    public const int MaxEdge = 2560;
    public const int MaxPixels = 64 * 1024 * 1024;
    private static readonly SemaphoreSlim Slots = new(2);

    public sealed record Copy(byte[] Bytes, string Mime);

    /// <summary>用文件头校正画板上的原件尺寸。只有确实需要显示副本时才解码像素。</summary>
    public static async Task<Copy?> PrepareAsync(ImageAsset asset, byte[] bytes, CancellationToken ct)
    {
        var mime = asset.Mime;
        if (mime is not ("image/jpeg" or "image/png" or "image/webp")) return null;
        await Slots.WaitAsync(ct);
        try
        {
            var options = new DecoderOptions { MaxFrames = 2, TargetSize = new Size(MaxEdge, MaxEdge) };
            var info = Image.Identify(options, bytes);
            // EXIF 方向 5–8 会交换两轴，和浏览器及下方 AutoOrient 的显示方向保持一致。
            var swap = info.Metadata.ExifProfile?.TryGetValue(ExifTag.Orientation, out var orientation) == true
                && orientation.Value is >= 5 and <= 8;
            (asset.Width, asset.Height) = swap ? (info.Height, info.Width) : (info.Width, info.Height);
            if (Math.Max(info.Width, info.Height) <= MaxEdge && bytes.Length <= 8 * 1024 * 1024)
                return null;
            if ((long)info.Width * info.Height > MaxPixels || info.FrameMetadataCollection.Count > 1)
                return null;

            // 读取两帧即可识别动图，即使解码器在 Identify 阶段只报告了第一帧。
            using var image = Image.Load<Rgba32>(options, bytes);
            if (image.Frames.Count > 1) return null;
            image.Mutate(x => x.AutoOrient());
            if (Math.Max(image.Width, image.Height) > MaxEdge)
                image.Mutate(x => x.Resize(new ResizeOptions { Mode = ResizeMode.Max, Size = new Size(MaxEdge, MaxEdge) }));

            // JPEG 直接快速编码。优先给透明素材和小体积的文字稿保留无损 PNG。
            var png = mime != "image/jpeg" && (bytes.Length < 1024 * 1024 || HasTransparency(image));
            using var output = new MemoryStream();
            if (png)
            {
                await image.SaveAsync(output, new PngEncoder
                {
                    CompressionLevel = PngCompressionLevel.BestSpeed,
                    FilterMethod = PngFilterMethod.None,
                    SkipMetadata = true,
                }, ct);
            }
            else
            {
                await image.SaveAsync(output, new JpegEncoder { Quality = 85, SkipMetadata = true }, ct);
            }

            // 小尺寸图不需要为更大的显示文件再付出流量开销。
            if (Math.Max(info.Width, info.Height) <= MaxEdge && output.Length >= bytes.Length) return null;
            return new Copy(output.ToArray(), png ? "image/png" : "image/jpeg");
        }
        finally
        {
            Slots.Release();
        }
    }

    private static bool HasTransparency(Image<Rgba32> image)
    {
        var transparent = false;
        image.ProcessPixelRows(rows =>
        {
            for (var y = 0; y < rows.Height; y++)
            {
                foreach (var pixel in rows.GetRowSpan(y))
                {
                    if (pixel.A == 255) continue;
                    transparent = true;
                    return;
                }
            }
        });
        return transparent;
    }
}
