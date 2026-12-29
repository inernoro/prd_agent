using System.Text;

namespace PrdAgent.Api.Middleware;

/// <summary>
/// 普通响应在检查上限内暂存，允许异常处理器替换未发送的内容。
/// 首次越界时按顺序送出暂存区和当前块，之后只计数，绝不解析半段 JSON。
/// </summary>
internal sealed class ApiLogResponseStream(Stream destination, int limit) : Stream
{
    private readonly MemoryStream _pending = new();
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
        if (Forwarding || data.Length > limit - Bytes) return false;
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

    public override void Write(byte[] buffer, int offset, int count) => Write(buffer.AsSpan(offset, count));

    public override void Write(ReadOnlySpan<byte> buffer)
    {
        if (Buffer(buffer)) return;
        if (!Forwarding)
        {
            Forwarding = true;
            if (_pending.Length > 0) destination.Write(_pending.GetBuffer(), 0, (int)_pending.Length);
        }
        destination.Write(buffer);
        Bytes += buffer.Length;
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
            await SendPendingAsync(ct);
        }
        await destination.WriteAsync(buffer, ct);
        Bytes += buffer.Length;
    }

    // JSON 写入器也会 Flush。尚未越界时必须保留改写机会，流式端点在外层跳过本包装。
    public override void Flush() { if (Forwarding) destination.Flush(); }
    public override Task FlushAsync(CancellationToken ct) => Forwarding ? destination.FlushAsync(ct) : Task.CompletedTask;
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
