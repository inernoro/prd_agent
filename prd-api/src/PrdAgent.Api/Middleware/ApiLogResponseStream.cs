using System.Text;
using Microsoft.AspNetCore.Http.Features;

namespace PrdAgent.Api.Middleware;

/// <summary>
/// 普通响应在检查上限内暂存，允许异常处理器替换未发送的内容。
/// 首次越界时按顺序送出暂存区和当前块，之后只计数，绝不解析半段 JSON。
/// </summary>
internal sealed class ApiLogResponseStream(Stream destination, HttpResponse response, int limit) : Stream
{
    private readonly MemoryStream _pending = new();
    // 请求的 Accept 不足以判定流式输出，控制器可能在开始响应后才确定格式。
    private bool _disableBuffering;
    internal bool IsEventStream
    {
        get
        {
            var type = response.ContentType.AsSpan();
            var separator = type.IndexOf(';');
            if (separator >= 0) type = type[..separator];
            return type.Trim().Equals("text/event-stream", StringComparison.OrdinalIgnoreCase);
        }
    }
    internal bool Streaming => _disableBuffering || IsEventStream;
    internal void DisableBuffering() => _disableBuffering = true;
    internal bool HandlerReturned { get; set; }
    internal bool Forwarding { get; private set; }
    internal long Bytes { get; private set; }
    internal string? Text => Forwarding || Bytes == 0
        ? null : Encoding.UTF8.GetString(_pending.GetBuffer(), 0, (int)Bytes);

    internal void DiscardPending()
    {
        if (Forwarding) throw new InvalidOperationException("Response has already been forwarded.");
        _pending.SetLength(0);
        Bytes = 0;
    }

    private bool Buffer(ReadOnlySpan<byte> data)
    {
        if (Forwarding || data.Length > limit - Bytes || Streaming) return false;
        // 限制 MemoryStream 最后一次扩容，避免按两倍增长越过上限。
        var needed = (int)Bytes + data.Length;
        if (needed > _pending.Capacity)
            _pending.Capacity = Math.Min(limit, Math.Max(needed, Math.Max(256, _pending.Capacity * 2)));
        _pending.Write(data);
        Bytes += data.Length;
        return true;
    }

    private ValueTask SendPendingAsync(CancellationToken ct) => _pending.Length == 0
        ? ValueTask.CompletedTask
        : destination.WriteAsync(_pending.GetBuffer().AsMemory(0, (int)_pending.Length), ct);

    internal ValueTask CommitAsync(CancellationToken ct) =>
        Forwarding ? ValueTask.CompletedTask : SendPendingAsync(ct);

    // 同步写入器也可能跨越上限，宿主只允许异步 I/O。仅同步入口等待写完，保留背压与顺序。
    public override void Write(byte[] buffer, int offset, int count) =>
        WriteAsync(buffer, offset, count, response.HttpContext.RequestAborted).GetAwaiter().GetResult();

    public override void Write(ReadOnlySpan<byte> buffer)
    {
        if (Buffer(buffer)) return;
        // Stream 的 Span 适配器租用数组后调用上方的 Write。分块限制临时数组大小。
        while (!buffer.IsEmpty)
        {
            var count = Math.Min(buffer.Length, 16 * 1024);
            base.Write(buffer[..count]);
            buffer = buffer[count..];
        }
    }

    public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
        WriteAsync(buffer.AsMemory(offset, count), ct).AsTask();

    public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (Buffer(buffer.Span)) return;
        if (!Forwarding)
        {
            Forwarding = true;
            await SendPendingAsync(ct).ConfigureAwait(false);
        }
        if (buffer.IsEmpty) return;
        await destination.WriteAsync(buffer, ct).ConfigureAwait(false);
        Bytes += buffer.Length;
    }

    // JSON 写入器也会 Flush。仅流式输出和已经越界的响应在处理器返回前提交。
    public override void Flush() => FlushAsync(response.HttpContext.RequestAborted).GetAwaiter().GetResult();

    public override async Task FlushAsync(CancellationToken ct)
    {
        if (!Forwarding && Streaming) await WriteAsync(ReadOnlyMemory<byte>.Empty, ct).ConfigureAwait(false);
        if (Forwarding) await destination.FlushAsync(ct).ConfigureAwait(false);
    }
    public override bool CanWrite => destination.CanWrite;
    public override bool CanRead => false;
    public override bool CanSeek => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();

    protected override void Dispose(bool disposing)
    {
        if (disposing) _pending.Dispose();
        base.Dispose(disposing);
    }
}

internal sealed class ApiLogBodyFeature(ApiLogResponseStream buffer, IHttpResponseBodyFeature original)
    : StreamResponseBodyFeature(buffer, original)
{
    public override void DisableBuffering()
    {
        buffer.DisableBuffering();
        base.DisableBuffering();
    }
}
