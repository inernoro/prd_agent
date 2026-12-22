using System.Net;
using PrdAgent.Core.Models;

namespace PrdAgent.Infrastructure.Services;

/// <summary>直接上传与分片上传共用的媒体文件名和视频页面。</summary>
public static class HostedSiteMediaPage
{
    public static string SanitizeFileName(string raw)
    {
        var name = Path.GetFileName(raw.Replace('\\', '/'));
        var invalid = Path.GetInvalidFileNameChars();
        var cleaned = new string(name.Select(c => invalid.Contains(c) ? '_' : c).ToArray());
        // ZIP 发布会忽略隐藏文件、连续点号和盘符路径，避免保存一个找不到视频的空页面。
        if (HostedSiteUploadLimits.IsVideoFile(cleaned)
            && (cleaned.StartsWith('.') || cleaned.Contains("..") || cleaned.Contains(':')))
            return "video" + Path.GetExtension(cleaned);
        return string.IsNullOrWhiteSpace(cleaned) ? "asset" : cleaned;
    }

    public static string BuildVideoWrapper(string assetName, string title)
    {
        var mime = HostedSiteUploadLimits.VideoMimeType(assetName)
                   ?? throw new InvalidOperationException("文件格式不支持视频播放，请选择 MP4 或 WebM 等视频文件");
        var urlAsset = Uri.EscapeDataString(assetName);
        return $$"""
            <!DOCTYPE html>
            <html lang="zh-CN">
            <head>
              <meta charset="UTF-8" />
              <meta name="viewport" content="width=device-width, initial-scale=1.0" />
              <title>{{WebUtility.HtmlEncode(title)}}</title>
              <style>
                html,body{margin:0;padding:0;height:100%;background:#0b0b10;color:#e8e8ec;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}
                .wrap{display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box;}
                video{max-width:100%;max-height:90vh;border-radius:12px;box-shadow:0 12px 48px rgba(0,0,0,0.5);}
              </style>
            </head>
            <body>
              <div class="wrap">
                <video controls preload="metadata" playsinline>
                  <source src="{{urlAsset}}" type="{{mime}}" />
                  您的浏览器不支持视频播放，<a href="{{urlAsset}}" style="color:#7dd3fc;">点此下载</a>
                </video>
              </div>
            </body>
            </html>
            """;
    }
}
