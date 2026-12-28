using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static class QuickCreationBrowserPlayback
{
    internal static readonly JsonSerializerOptions CompactJsonOptions = new(JsonSerializerDefaults.Web)
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    internal static byte[] Validate(DesignWorkspaceFile file, QuickCreationMedia metadata, string? aspect = null)
    {
        var bytes = Convert.FromBase64String(file.ContentBase64);
        if (bytes.Length != file.Size || !string.Equals(Convert.ToHexString(SHA256.HashData(bytes)), file.Sha256, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("影片播放包校验失败");
        try
        {
            using var document = JsonDocument.Parse(bytes);
            var root = document.RootElement;
            var duration = root.GetProperty("durationSec").GetDouble();
            var (width, height) = QuickCreationAspect.Dimensions(aspect);
            if (root.GetProperty("version").GetInt32() != 1 || root.GetProperty("width").GetInt32() != width
                || root.GetProperty("height").GetInt32() != height || root.GetProperty("fps").GetInt32() != 24
                || !double.IsFinite(duration) || duration <= 0 || Math.Abs(duration - metadata.DurationSec) > 0.05
                || metadata.HasSubtitleFreePreview || metadata.CaptionsBurnedIn || metadata.Captions.Count == 0)
                throw new InvalidOperationException("影片播放包时间轴与音轨摘要不一致");
            if (root.TryGetProperty("captionSource", out var source)
                && (source.ValueKind != JsonValueKind.String || source.GetString() is not ("embedded" or "overlay")))
                throw new InvalidOperationException("影片播放包的字幕来源不正确");
            var aac = root.GetProperty("aac").GetBytesFromBase64();
            var opus = root.GetProperty("opus").GetBytesFromBase64();
            if (aac.Length < 32 || !aac.AsSpan(4, 4).SequenceEqual("ftyp"u8)
                || opus.Length < 32 || !opus.AsSpan(0, 4).SequenceEqual(new byte[] { 0x1a, 0x45, 0xdf, 0xa3 }))
                throw new InvalidOperationException("影片播放包缺少 AAC 或 Opus 音轨");
            var scenes = root.GetProperty("scenes");
            if (scenes.GetArrayLength() is < 2 or > 40) throw new InvalidOperationException("影片播放包缺少画面");
            var timeline = 0.0;
            foreach (var scene in scenes.EnumerateArray())
            {
                var seconds = scene.GetProperty("durationSec").GetDouble();
                if (!double.IsFinite(seconds) || seconds <= 0 || scene.GetProperty("code").GetBytesFromBase64().Length == 0)
                    throw new InvalidOperationException("影片的分幕时间轴不正确");
                timeline += seconds;
            }
            if (Math.Abs(timeline - duration) > 0.1)
                throw new InvalidOperationException("分幕总时长与音轨不匹配");
            return bytes;
        }
        catch (Exception error) when (error is JsonException or FormatException or KeyNotFoundException)
        {
            throw new InvalidOperationException("影片播放包格式不正确", error);
        }
    }

    private static string FrameData(JsonElement root)
    {
        var fields = new Dictionary<string, JsonElement>();
        foreach (var field in root.EnumerateObject())
        {
            if (field.NameEquals("aac") || field.NameEquals("opus")) continue;
            fields[field.Name] = field.Value;
        }
        return JsonSerializer.Serialize(fields, CompactJsonOptions);
    }

    internal static string RenderSandbox(byte[] bundle, string? cover = null, bool captureOnly = false,
        bool useSelectedCover = false, bool suppressCaptionOverlay = false)
    {
        using var document = JsonDocument.Parse(bundle);
        // JSON is inert inside the HTML script element. Escape each less-than sign to
        // prevent supplied captions from ending the element or inserting markup.
        // 截图只按时间取画面。MP4 由编码器单独合入 AAC，渲染进程无需加载两套完整音轨。
        var json = captureOnly ? FrameData(document.RootElement)
            : JsonSerializer.Serialize(document.RootElement, CompactJsonOptions);
        var data = json
            .Replace("<", "\\u003c", StringComparison.Ordinal);
        return PlayerShell(cover, captureOnly, useSelectedCover, suppressCaptionOverlay)
            .Replace("__MAP_FILM_DATA__", data, StringComparison.Ordinal);
    }

    internal const string PosterMarker = "data:image/webp;base64,__MAP_FILM_POSTER__";
    internal static string CaptureShell(string? cover, bool useSelectedCover) => PlayerShell(cover, true, useSelectedCover, false);

    internal static string DirectShell(string? cover, bool selected, bool suppressCaptions)
        => PlayerShell(cover, false, selected, suppressCaptions);

    private static string PlayerShell(string? cover, bool captureOnly, bool useSelectedCover, bool suppressCaptionOverlay)
    {
        var coverAttribute = cover?.StartsWith("data:image/webp;base64,", StringComparison.Ordinal) == true
            ? $"src=\"{HtmlEncoder.Default.Encode(cover)}\"" : "hidden";
        return Sandbox.Replace("__MAP_FILM_COVER__", coverAttribute, StringComparison.Ordinal)
            .Replace("__MAP_CAPTURE_ONLY__", captureOnly ? "true" : "false", StringComparison.Ordinal)
            .Replace("__MAP_USE_SELECTED_COVER__", useSelectedCover ? "true" : "false", StringComparison.Ordinal)
            .Replace("__MAP_SUPPRESS_CAPTION_OVERLAY__", suppressCaptionOverlay ? "true" : "false", StringComparison.Ordinal);
    }

    internal static string RenderScenePreview(byte[] source, string? aspect = null)
    {
        var (width, height) = QuickCreationAspect.Dimensions(aspect);
        return ScenePreview.Replace("__MAP_WIDTH__", width.ToString(System.Globalization.CultureInfo.InvariantCulture), StringComparison.Ordinal)
            .Replace("__MAP_HEIGHT__", height.ToString(System.Globalization.CultureInfo.InvariantCulture), StringComparison.Ordinal)
            .Replace("__MAP_SCENE__", Convert.ToBase64String(source), StringComparison.Ordinal);
    }

    private const string ScenePreview = """
        <!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'">
        <style>html,body{margin:0;background:#18191b;color:#fff}canvas{display:block;width:100%;height:auto}p{position:absolute;inset:auto .5em .5em;margin:0;font:13px system-ui}</style></head>
        <body><canvas width="__MAP_WIDTH__" height="__MAP_HEIGHT__" aria-label="当前生成画面"></canvas><p role="status"></p>
        <script type="module">
        const bytes=Uint8Array.from(atob('__MAP_SCENE__'),character=>character.charCodeAt(0));
        const url=URL.createObjectURL(new Blob([bytes],{type:'text/javascript'}));
        const canvas=document.querySelector('canvas');
        try {
          const scene=await import(url);
          await scene.prepare(canvas);
          await scene.renderFrame(canvas,3);
          canvas.dataset.ready='true';
        } catch { document.querySelector('p').textContent='画面预览暂不可用'; }
        finally { URL.revokeObjectURL(url); }
        </script></body></html>
        """;

    private const string HostedPlayerFramePrefix = "<iframe title=\"影片\" sandbox=\"allow-scripts\" srcdoc=\"";
    private const string HostedPlayerDataPrefix = "<script type=\"application/json\" id=\"film\">";

    // 保存页中的 srcdoc 已经完成 HTML 转义。仅替换外壳，直接引用原来的数据段。
    // 避免大成片重复做 UTF-16 解码、JSON 解析、双音轨序列化和整页 HTML 编码。
    internal static ReadOnlyMemory<byte>[] HostedPreviewParts(ReadOnlyMemory<byte> html,
        string? cover, bool suppressCaptionOverlay, bool useSelectedCover, string? filmAudio = null)
    {
        var prefix = Encoding.UTF8.GetBytes(HostedPlayerFramePrefix);
        var frame = html.Span.IndexOf(prefix);
        if (frame < 0) return [html];
        var start = frame + prefix.Length;
        var end = html.Span[start..].IndexOf((byte)'"');
        if (end < 0) return [html];
        var player = html.Slice(start, end);
        var marker = Encoding.UTF8.GetBytes(HtmlEncoder.Default.Encode(HostedPlayerDataPrefix));
        var tag = player.Span.IndexOf(marker);
        if (tag < 0) return [html];
        var data = player[(tag + marker.Length)..];
        var length = data.Span.IndexOf("&lt;/script&gt;"u8);
        if (length <= 0) return [html];
        data = data[..length];
        if (!data.Span.StartsWith("{"u8) || !data.Span.EndsWith("}"u8)
            || data.Span.IndexOf("&quot;version&quot;:1,"u8) < 0 && !data.Span.EndsWith("&quot;version&quot;:1}"u8)
            || data.Span.Contains((byte)'<') || data.Span.IndexOf("&lt;"u8) >= 0
            || data.Span.IndexOf("&quot;scenes&quot;:["u8) < 0 || data.Span.IndexOf("&quot;aac&quot;:"u8) < 0
            || data.Span.IndexOf("&quot;opus&quot;:"u8) < 0) return [html];

        // 模板和数据分开编码。保留原有外层页面与沙箱，正文不参与模板替换。
        var shell = PlayerShell(cover, false, useSelectedCover, suppressCaptionOverlay);
        const string slot = "__MAP_FILM_DATA__";
        var split = shell.IndexOf(slot, StringComparison.Ordinal);
        var first = Encoding.UTF8.GetBytes(HtmlEncoder.Default.Encode(shell[..split]));
        var last = Encoding.UTF8.GetBytes(HtmlEncoder.Default.Encode(shell[(split + slot.Length)..]));
        // 只有播放器主动声明可用编码才裁掉另一条音轨。源文件、下载、导出和旧客户端均保留双轨。
        // 在转义后的字节上切片，不解析整片或重新分配大型字符串。不认识的旧格式原样保留。
        if (filmAudio is "aac" or "opus"
            && TryAudioRange(data.Span, "&quot;aac&quot;:&quot;"u8, out var aac)
            && TryAudioRange(data.Span, "&quot;opus&quot;:&quot;"u8, out var opus))
        {
            var omit = filmAudio == "aac" ? opus : aac;
            // 只对识别出的成片沙箱开放委托。外层只有用户主动点播才传递播放权限和一次播放指令。
            var inner = Encoding.UTF8.GetBytes(HostedPlayerFramePrefix.Replace(" srcdoc=", " allow=\"autoplay *\" srcdoc=", StringComparison.Ordinal));
            return [html[..frame], inner, first, data[..omit.Start], data[omit.End..], last, html[(start + end)..]];
        }
        return [html[..start], first, data, last, html[(start + end)..]];
    }

    private static bool TryAudioRange(ReadOnlySpan<byte> data, ReadOnlySpan<byte> key, out Range value)
    {
        value = default;
        var index = data.IndexOf(key);
        if (index < 1 || data[index - 1] != '{' && data[index - 1] != ',') return false;
        var start = index + key.Length;
        var length = data[start..].IndexOf("&quot;"u8);
        if (length < 1) return false;
        var end = start + length;
        var tail = data[(end + "&quot;"u8.Length)..];
        if (tail.IsEmpty || tail[0] != ',' && tail[0] != '}' || tail.IndexOf(key) >= 0) return false;
        value = start..end;
        return true;
    }

    // 仍返回标准 data.html。整页交给 JSON 序列化器会再申请数倍于音轨的连续缓冲区。
    internal static async Task WriteResponseAsync(HttpResponse response, HostedSite site,
        IReadOnlyList<ReadOnlyMemory<byte>> parts, CancellationToken ct)
    {
        response.ContentType = "application/json; charset=utf-8";
        response.Headers.CacheControl = "private, no-store";
        var output = response.BodyWriter;
        using (var writer = new Utf8JsonWriter(output))
        {
            writer.WriteStartObject();
            writer.WriteBoolean("success", true);
            writer.WriteStartObject("data");
            writer.WriteString("siteId", site.Id);
            writer.WriteString("title", site.Title);
            writer.WriteString("contentType", "text/html");
            writer.WriteString("siteUrl", site.SiteUrl);
            writer.WritePropertyName("html");
            writer.Flush();
        }
        await output.WriteAsync("\""u8.ToArray(), ct);
        // 独立 application/json 响应，避免将海量 &amp; 等实体再次扩成 Unicode 转义。
        var encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping;
        foreach (var part in parts)
        {
            var bytes = part;
            while (!bytes.IsEmpty)
            {
                ct.ThrowIfCancellationRequested();
                var status = encoder.EncodeUtf8(bytes.Span, output.GetSpan(32 * 1024),
                    out var consumed, out var written);
                if (consumed == 0 || status is not (System.Buffers.OperationStatus.Done or System.Buffers.OperationStatus.DestinationTooSmall))
                    throw new InvalidDataException("成片入口编码异常");
                output.Advance(written);
                bytes = bytes[consumed..];
                var flushed = await output.FlushAsync(ct);
                if (flushed.IsCanceled || flushed.IsCompleted) return;
            }
        }
        await output.WriteAsync("\"},\"error\":null}"u8.ToArray(), ct);
    }

    internal static byte[] BuildHostedHtml(string title, byte[] bundle)
    {
        // 编码后的 HTML 只保留一份。避免 24 MB 的播放包在字符串替换时生成多个双字节副本。
        var shell = PlayerShell(null, false, false, false).Split("__MAP_FILM_DATA__", StringSplitOptions.None);
        var before = Encoding.UTF8.GetBytes("<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
            + $"<title>{HtmlEncoder.Default.Encode(title)}</title><style>html,body,iframe{{margin:0;width:100%;height:100%;border:0;background:#131416}}</style></head>"
            + $"<body>{HostedPlayerFramePrefix}{HtmlEncoder.Default.Encode(shell[0])}");
        var after = Encoding.UTF8.GetBytes(HtmlEncoder.Default.Encode(shell[1]) + "\" allowfullscreen></iframe></body></html>");
        return Compose(before, bundle, after, hosted: true);
    }

    internal static byte[] PlaybackHtml(byte[] bundle, string? cover, bool selected, string? filmAudio = null)
    {
        var shell = PlayerShell(cover, false, selected, false).Split("__MAP_FILM_DATA__", StringSplitOptions.None);
        return Compose(Encoding.UTF8.GetBytes(shell[0]), bundle, Encoding.UTF8.GetBytes(shell[1]), hosted: false, filmAudio);
    }

    private static byte[] Compose(byte[] prefix, byte[] bundle, byte[] suffix, bool hosted, string? filmAudio = null)
    {
        // 只压缩 JSON 字符串之外的空白，原始 Base64 片段不转成 UTF-16。
        var data = new byte[bundle.Length];
        var reader = new Utf8JsonReader(bundle);
        var length = 0;
        // 只在两条顶层音轨都有数据且浏览器明确选定编码时，省去另一条的内容。
        // 在临时缓冲区定位，不解码音频，也不改动原包、嵌套场景或托管快照。
        var singleAudio = !hosted && filmAudio is "aac" or "opus";
        Range? aac = null, opus = null;
        string? track = null;
        while (reader.Read())
        {
            var start = checked((int)reader.TokenStartIndex);
            if (reader.TokenType != JsonTokenType.EndArray && reader.TokenType != JsonTokenType.EndObject &&
                length > 0 && data[length - 1] is not ((byte)'{' or (byte)'[' or (byte)':'))
                data[length++] = (byte)',';
            int count = reader.TokenType == JsonTokenType.PropertyName
                ? checked(reader.ValueSpan.Length + 2) : checked((int)reader.BytesConsumed - start);
            if (singleAudio && reader.CurrentDepth == 1)
            {
                if (reader.TokenType == JsonTokenType.PropertyName)
                {
                    track = reader.ValueTextEquals("aac"u8) ? "aac" : reader.ValueTextEquals("opus"u8) ? "opus" : null;
                }
                else if (track != null)
                {
                    if (reader.TokenType != JsonTokenType.String || count <= 2) singleAudio = false;
                    else if (track == "aac" && aac == null) aac = (length + 1)..(length + count - 1);
                    else if (track == "opus" && opus == null) opus = (length + 1)..(length + count - 1);
                    else singleAudio = false;
                    track = null;
                }
            }
            bundle.AsSpan(start, count).CopyTo(data.AsSpan(length));
            length += count;
            if (reader.TokenType == JsonTokenType.PropertyName) data[length++] = (byte)':';
        }
        if (singleAudio && aac.HasValue && opus.HasValue)
        {
            var omit = filmAudio == "aac" ? opus.Value : aac.Value;
            data.AsSpan(omit.End.Value, length - omit.End.Value).CopyTo(data.AsSpan(omit.Start.Value));
            length -= omit.End.Value - omit.Start.Value;
        }
        var escaped = new byte[checked(length + data.AsSpan(0, length).Count((byte)'<') * 5)];
        int pos = 0;
        foreach (var value in data.AsSpan(0, length))
        {
            if (value == '<') { "\\u003c"u8.CopyTo(escaped.AsSpan(pos)); pos += 6; }
            else escaped[pos++] = value;
        }
        var size = hosted ? EncodeHosted(escaped, null, 0) : pos;
        var html = new byte[checked(prefix.Length + size + suffix.Length)];
        prefix.CopyTo(html, 0);
        if (hosted) EncodeHosted(escaped, html, prefix.Length);
        else escaped.CopyTo(html, prefix.Length);
        suffix.CopyTo(html, prefix.Length + size);
        return html;
    }

    private static int EncodeHosted(ReadOnlySpan<byte> source, byte[]? output, int offset)
    {
        Span<byte> scratch = stackalloc byte[4096];
        var total = 0;
        while (!source.IsEmpty)
        {
            var status = HtmlEncoder.Default.EncodeUtf8(source, output == null ? scratch : output.AsSpan(offset + total),
                out var consumed, out var written);
            if (consumed == 0 || status is not (System.Buffers.OperationStatus.Done or System.Buffers.OperationStatus.DestinationTooSmall))
                throw new InvalidDataException("影片编码异常");
            source = source[consumed..];
            total = checked(total + written);
        }
        return total;
    }

    private const string Sandbox = """
        <!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'">
        <meta name="viewport" content="width=device-width, initial-scale=1"><title>影片播放器</title>
        <style>
        html{color-scheme:dark;background:transparent;color:#fff}
        body{font:14px system-ui;margin:0}
        main{height:100dvh;margin:auto;display:grid;grid-template-rows:minmax(0,1fr) auto;place-items:center}
        figure{width:min(100%,calc(100dvh * 16 / 9));aspect-ratio:16/9;min-height:0;margin:0;position:relative;isolation:isolate;background:transparent}
        figure.portrait{width:min(100%,calc(100dvh * 9 / 16));aspect-ratio:9/16}
        figure:fullscreen,figure.portrait:fullscreen{width:100%;height:100%;max-height:none}
        /* 手机竖屏让横片居中。只改播放器周围的留白，不缩放画布或改变导出尺寸。 */
        @media(max-width:767px) and (orientation:portrait){
          main:not(.capture){background:#faf9f6;color:#20261f}
          main:not(.capture) figure{color:#fff}
          main:not(.capture) #play-film{width:46px;height:46px}
          main:not(.capture) #play-film svg{width:20px;height:20px}
          main:not(.capture) #cover-duration{right:.75rem;bottom:.75rem;font-size:12px}
        }
        @media(max-width:767px) and (orientation:portrait) and (prefers-color-scheme:dark){
          main:not(.capture){background:#141418;color:#f7f7fb}
        }
        canvas,#film-cover{display:block;width:100%;height:100%;object-fit:contain}
        #film-cover{position:absolute;inset:0;pointer-events:none}
        [hidden]{display:none!important}
        figcaption{position:absolute;bottom:12%;left:8%;right:8%;text-align:center;white-space:pre-line;pointer-events:none}
        figure:not(.controls-below):has(.controls:not([hidden])) figcaption{bottom:max(12%,4.5rem)}
        figcaption span{background:#171819e6;padding:.3em .65em;border-radius:.4em}
        button{background:transparent;border:0;color:inherit;cursor:pointer;border-radius:6px}
        button:focus-visible,input:focus-visible{outline:2px solid #fff;outline-offset:1px}
        #play-film{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);display:grid;place-items:center;width:56px;height:56px;border:1px solid #ffffff70;border-radius:50%;background:#131416eb}
        #play-film svg{width:24px;height:24px}
        #cover-duration{position:absolute;pointer-events:none;right:1rem;bottom:1rem;padding:.3rem .6rem;border-radius:6px;background:#131416eb}
        .controls{position:absolute;inset:auto 0 0;padding:.5rem .85rem .25rem;background:linear-gradient(transparent,#131416ed);transition:opacity .16s}
        .playing:not(.controls-below):not(:hover):not(:has(:focus-visible)) .controls{opacity:0;pointer-events:none}
        @media(hover:none){.playing .controls{opacity:1!important;pointer-events:auto!important}}
        .controls input{display:block;width:100%;margin:.25rem 0;accent-color:#fff}
        .control-row{display:flex;align-items:center;gap:.45rem;min-height:44px}
        .control-row button{min-height:44px;min-width:36px;padding:0 .25rem}
        @media(max-width:360px){.control-row{gap:.15rem;font-size:12px}.control-row button{min-width:32px}}
        @media(max-width:320px){.controls{padding-inline:.25rem}#elapsed{display:none}.control-row{justify-content:space-between}}
        @media(max-width:240px){
          #cover-duration,#previous-scene,#next-scene{display:none}
          main:not(.capture) #play-film{width:44px;height:44px}
          .controls{padding:0 .15rem}
          .controls input{margin:0}
          .control-row button{min-width:0;flex:1;padding:0}
        }
        @media(max-width:155px){#caption-toggle{display:none}}
        .control-row button:disabled{opacity:.4;cursor:default}
        .control-row button:hover,.control-row button[aria-pressed="true"]{background:#ffffff24}
        #elapsed{margin-right:auto;font-variant-numeric:tabular-nums}
        /* 仅为分配了独立控制区的项目播放器留位。封面、画布和字幕固定在同一格，全屏仍在 figure 内。 */
        main:has(figure.controls-below){background:transparent}
        figure.controls-below{
          width:100%;height:100%;aspect-ratio:auto;display:grid;
          grid-template: minmax(0,1fr) 84px / minmax(0,1fr);
        }
        .controls-below :is(canvas,#film-cover,figcaption,#play-film,#cover-duration){grid-area:1/1/2/2}
        .controls-below canvas{min-width:0;min-height:0}
        figure.controls-below figcaption{bottom:8%;line-height:1.5;font-size:clamp(12px,3.5vw,16px)}
        .controls-below .controls{
          grid-area:2/1;position:relative;inset:auto;padding:0 8px 4px;
          background:Canvas;color:CanvasText;
        }
        .controls-below .controls input{height:36px;margin:0}
        .controls-below .control-row button{min-width:44px}
        @media(max-width:440px){
          .controls-below .controls input{width:calc(100% - 96px)}
          .controls-below #elapsed{position:absolute;top:0;right:8px;line-height:36px;font-size:12px}
          .controls-below .control-row{gap:0}
          .controls-below .control-row button{flex:1;min-width:0;padding:0;font-size:13px;white-space:nowrap}
        }
        #status{margin:0}
        #status:not(:empty){padding:0 .6rem .55rem}
        </style></head>
        <body><main><figure tabindex="0" aria-label="播放画面" aria-keyshortcuts="Space">
        <canvas aria-label="影片画面"></canvas><img id="film-cover" alt="影片封面" __MAP_FILM_COVER__>
        <figcaption><span hidden></span></figcaption>
        <button id="play-film" type="button" aria-label="播放"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4v16l14-8z"></path></svg></button>
        <span id="cover-duration"></span>
        <div class="controls" hidden>
          <input type="range" aria-label="播放进度" min="0" step="0.05" value="0">
          <div class="control-row">
            <button id="previous-scene" type="button" aria-label="上一幕">|◀</button>
            <button id="playback-toggle" type="button" aria-label="播放">▶</button>
            <button id="next-scene" type="button" aria-label="下一幕">▶|</button>
            <span id="elapsed"></span>
            <button id="caption-toggle" type="button" aria-pressed="true">字幕</button>
            <button id="mute-toggle" type="button" aria-label="静音" aria-pressed="false">声音</button>
            <button id="fullscreen-toggle" type="button">全屏</button>
          </div>
        </div><audio preload="metadata" aria-label="影片播放"></audio></figure>
        <p id="status" role="status"></p></main><script type="application/json" id="film">__MAP_FILM_DATA__</script>
        <script type="module">
        const film=JSON.parse(document.querySelector('#film').textContent);
        const captureOnly=__MAP_CAPTURE_ONLY__;
        if(captureOnly)document.querySelector('main').classList.add('capture');
        const useSelectedCover=__MAP_USE_SELECTED_COVER__;
        const canvas=document.querySelector('canvas'); canvas.width=film.width; canvas.height=film.height;
        const audio=document.querySelector('audio');
        const status=document.querySelector('#status');
        const caption=document.querySelector('figcaption span');
        const toggle=document.querySelector('#caption-toggle');
        const play=document.querySelector('#play-film');
        const picture=document.querySelector('figure');
        picture.classList.toggle('portrait',film.height>film.width);
        if(!captureOnly && window.name==='map-film-controls-below')picture.classList.add('controls-below');
        const cover=document.querySelector('#film-cover');
        const coverDuration=document.querySelector('#cover-duration');
        const controls=document.querySelector('.controls');
        const playback=document.querySelector('#playback-toggle');
        const previous=document.querySelector('#previous-scene');
        const next=document.querySelector('#next-scene');
        const seek=controls.querySelector('input');
        const elapsed=document.querySelector('#elapsed');
        const mute=document.querySelector('#mute-toggle');
        const fullscreen=document.querySelector('#fullscreen-toggle');
        if(!document.fullscreenEnabled)fullscreen.hidden=true;
        cover.addEventListener('error',()=>{cover.removeAttribute('src');cover.hidden=true;paint();});
        const selectedCoverReady=useSelectedCover&&cover.hasAttribute('src')
          ?cover.decode().then(()=>true,()=>false):Promise.resolve(false);
        if(!captureOnly){
          const aac=film.aac&&(!film.opus||audio.canPlayType('audio/mp4; codecs="mp4a.40.2"'));
          audio.src=aac?'data:audio/mp4;base64,'+film.aac:'data:audio/webm;base64,'+film.opus;
        }
        const captionSource=film.captionSource ?? (__MAP_SUPPRESS_CAPTION_OVERLAY__ || film.defaultCaptions===false ? 'embedded' : 'overlay');
        const canShowCaptions=captionSource==='overlay' && !!film.captions?.length;
        let showCaptions=canShowCaptions, raf=0, rendering=false, asked=captureOnly, started=false, needsPaint=false, activeScene=-1;
        toggle.hidden=!canShowCaptions;
        toggle.setAttribute('aria-pressed',String(showCaptions));
        let previewFrame=Promise.resolve();
        const duration=film.durationSec;
        const clock=value=>{const s=Math.max(0,Math.floor(value));return Math.floor(s/60)+':'+String(s%60).padStart(2,'0');};
        seek.max=String(duration);
        const durationLabel=clock(Math.round(duration));
        coverDuration.textContent=durationLabel;
        const modules=new Map();
        const end=film.scenes.map((s,i)=>i===0?s.durationSec:0);
        for(let i=1;i<end.length;i++)end[i]=end[i-1]+film.scenes[i].durationSec;
        const sceneAt=time=>{const index=end.findIndex(value=>time<value);return index<0?end.length-1:index;};
        const stillOffset=i=>Math.min(1.5,film.scenes[i].durationSec*0.6);
        let pausedScene=-1;
        async function getScene(i){
          if(!modules.has(i)){
            const code=Uint8Array.from(atob(film.scenes[i].code),v=>v.charCodeAt(0));
            const url=URL.createObjectURL(new Blob([code],{type:'text/javascript'}));
            try{const module=await import(url);if(typeof module.prepare!=='function'||typeof module.renderFrame!=='function')throw Error('缺少画面模块接口');modules.set(i,module);}finally{URL.revokeObjectURL(url);}
          }
          return modules.get(i);
        }
        function sourceTime(i,local){
          // 换配音的映射指向补过静音的原音轨。只有第一幕的绘图模块使用补静音之前的时钟。
          const t=originalAudioTime(i,local);
          const pad=film.introPaddingSec;
          return i===0&&Number.isFinite(pad)&&pad>0&&pad<=film.openingHoldSeconds?Math.max(0,t-pad):t;
        }
        function originalAudioTime(i,local){
          const anchors=film.scenes[i].timeMap;
          if(!anchors?.length)return local;
          const j=anchors.findIndex(anchor=>anchor.at>local);
          if(j<0)return anchors.at(-1).source;
          if(j===0)return anchors[0].source;
          const a=anchors[j-1],b=anchors[j];
          return a.source+(b.source-a.source)*(local-a.at)/(b.at-a.at);
        }
        const cueAt=t=>film.captions.find(item=>item.fromSec<=t&&t<item.toSec);
        async function renderScene(module,i,local){
          try{await module.renderFrame(canvas,sourceTime(i,local));return;}
          catch(error){
            // 个别动画在笔画交界处抛错。只允许同一幕、同一句内的邻帧补画，
            // 绝不移动音轨、字幕和导出时间戳，连续坏帧仍须报告失败。
            const start=i?end[i-1]:0;
            const cue=cueAt(start+local);
            for(const step of [-1,1,-2,2]){
              const nearby=local+step/24;
              if(nearby<0||start+nearby>=end[i]||cueAt(start+nearby)!==cue
                ||(i===0&&start+nearby<(film.openingHoldSeconds??0)))continue;
              // 出错的脚本可能遗留 clip、变换和未配对的 save，不能叠在半帧上。
              canvas.width=canvas.width;
              try{await module.renderFrame(canvas,sourceTime(i,nearby));}
              catch{continue;}
              canvas.dataset.recoveredFrames=String(1+Number(canvas.dataset.recoveredFrames||0));
              return;
            }
            throw error;
          }
        }
        async function draw(time,subtitles,stillScene=-1){
          const t=Math.max(0,Math.min(time,duration));const i=sceneAt(t);
          const module=await getScene(i);
          if(activeScene!==i){await module.prepare(canvas);activeScene=i;}
          // 暂停换幕时避开转场白帧。只替换画布预览，配音、字幕、进度和导出仍用原时间。
          const local=i===stillScene?stillOffset(i):t-(i?end[i-1]:0);
          const opening=i===0&&t<(film.openingHoldSeconds??0);
          if(opening&&await selectedCoverReady)canvas.getContext('2d').drawImage(cover,0,0,canvas.width,canvas.height);
          else if(opening)await module.renderFrame(canvas,0);
          else await renderScene(module,i,local);
          const cue=subtitles?cueAt(t):null;
          caption.hidden=!cue;caption.textContent=cue?.text??'';
        }
        async function paint(){
          if(asked)return;
          if(rendering){needsPaint=true;return;}
          rendering=true;
          try{
            if(started||cover.hidden){
              previewFrame=draw(started?audio.currentTime:film.openingCover?0:stillOffset(0),started&&showCaptions,pausedScene);
              await previewFrame;
            }
          }catch{status.textContent='这一幕暂时无法显示';audio.pause();}
          finally{
            rendering=false;
            if(!asked&&(needsPaint||!audio.paused)){needsPaint=false;cancelAnimationFrame(raf);raf=requestAnimationFrame(paint);}
          }
        }
        async function togglePlayback(){
          if(asked)return;
          if(!audio.paused){audio.pause();return;}
          try{status.textContent='';if(audio.ended)audio.currentTime=0;await audio.play();}
          catch{if(!audio.error)status.textContent='暂时无法播放，请再试一次';}
        }
        const playFromPicture=()=>{picture.focus({preventScroll:true});void togglePlayback();};
        play.onclick=playFromPicture;
        canvas.onclick=playFromPicture;
        playback.onclick=()=>void togglePlayback();
        document.addEventListener('keydown',event=>{
          if(event.code!=='Space'||event.defaultPrevented||event.repeat||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey
            ||event.target.closest?.('button,input,textarea,select,audio,[contenteditable]'))return;
          event.preventDefault();void togglePlayback();
        });
        function updateControls(){
          play.hidden=asked||started;
          cover.hidden=asked||started||!cover.hasAttribute('src');
          coverDuration.hidden=asked||started;
          controls.hidden=asked||!started;
          picture.classList.toggle('playing',!audio.paused);
          const current=sceneAt(audio.currentTime);
          previous.disabled=current===0;
          next.disabled=current===end.length-1;
          playback.textContent=audio.paused?'▶':'❚❚';
          playback.setAttribute('aria-label',audio.ended?'重播':audio.paused?'播放':'暂停');
          seek.value=String(audio.currentTime);
          seek.setAttribute('aria-valuetext',clock(audio.currentTime));
          elapsed.textContent=(audio.ended?durationLabel:clock(audio.currentTime))+' / '+durationLabel;
        }
        audio.addEventListener('play',()=>{pausedScene=-1;started=true;updateControls();cancelAnimationFrame(raf);paint();});
        audio.addEventListener('pause',()=>{updateControls();cancelAnimationFrame(raf);});
        audio.addEventListener('ended',updateControls);
        audio.addEventListener('timeupdate',updateControls);
        audio.addEventListener('seeked',()=>{updateControls();paint();});
        audio.addEventListener('error',()=>{status.textContent='配音暂时无法播放';});
        seek.oninput=()=>{pausedScene=-1;audio.currentTime=Number(seek.value);};
        // 音频时钟会截去小数微秒。跳到幕内最多 1 毫秒，防止暂停时仍停在前一幕。
        function seekScene(index){
          if(index<0||index>=end.length)return;
          pausedScene=audio.paused&&index>0?index:-1;
          const start=index===0?0:end[index-1];
          audio.currentTime=index===0?0:start+Math.min(0.001,(end[index]-start)/2);
        }
        previous.onclick=()=>seekScene(sceneAt(audio.currentTime)-1);
        next.onclick=()=>seekScene(sceneAt(audio.currentTime)+1);
        if(canShowCaptions)toggle.onclick=()=>{showCaptions=!showCaptions;toggle.setAttribute('aria-pressed',String(showCaptions));paint();};
        mute.onclick=()=>{
          audio.muted=!audio.muted;
          mute.setAttribute('aria-pressed',String(audio.muted));
          mute.setAttribute('aria-label',audio.muted?'取消静音':'静音');
        };
        fullscreen.onclick=()=>{void (document.fullscreenElement?document.exitFullscreen():picture.requestFullscreen()).catch(()=>{});};
        let frames=Promise.resolve();
        window.addEventListener('message',event=>{
          const req=event.data;
          // 创作页直接嵌入，托管页多一层站点窗口。仅接受对应窗口的一次点播，不转发其他消息。
          if(req?.type==='map-film-play'&&((window.name==='map-quick-film'||window.name==='map-film-controls-below')
            ?event.source===parent&&parent!==window
            :event.source===parent.parent&&parent!==parent.parent)){
            if(!asked&&!started&&audio.paused)void togglePlayback();
            return;
          }
          if(event.source!==parent||!req||req.type!=='map-film-frame'||typeof req.id!=='string'||!Number.isFinite(req.time))return;
          const reply=(msg,transfer=[])=>parent.postMessage({id:req.id,...msg},'*',transfer);
          asked=true;audio.pause();cancelAnimationFrame(raf);updateControls();
          frames=frames.then(async()=>{
            try{await previewFrame.catch(()=>{});await draw(req.time,false);const bitmap=await createImageBitmap(canvas);const caption=canShowCaptions?film.captions.find(item=>item.fromSec<=req.time&&req.time<item.toSec)?.text??'':'';reply({type:'map-film-bitmap',bitmap,caption},[bitmap]);}
            catch{reply({type:'map-film-frame-error'});}
          });
        });
        window.parent.postMessage({type:'map-film-ready'},'*');
        updateControls();paint();
        </script></body></html>
        """;
}
