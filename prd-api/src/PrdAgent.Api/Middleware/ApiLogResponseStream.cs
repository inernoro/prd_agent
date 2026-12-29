using System.Text;

namespace PrdAgent.Api.Middleware;

/// <summary>响应交给原始流。超过检查上限时仅计数，绝不解析或记录半段 JSON。</summary>
internal sealed class ApiLogResponseStream(Stream destination, int limit) : Stream
{
    private readonly MemoryStream _copy = new();
    internal long Bytes { get; private set; }
    internal string? Text => Bytes == 0 || Bytes > limit
        ? null : Encoding.UTF8.GetString(_copy.GetBuffer(), 0, (int)Bytes);

    private void Capture(ReadOnlySpan<byte> data)
    {
        Bytes += data.Length;
        if (Bytes <= limit) _copy.Write(data);
    }

    public override void Write(byte[] buffer, int offset, int count) => Write(buffer.AsSpan(offset, count));

    public override void Write(ReadOnlySpan<byte> buffer)
    {
        destination.Write(buffer);
        Capture(buffer);
    }

    public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
        WriteAsync(buffer.AsMemory(offset, count), ct).AsTask();

    public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default)
    {
        await destination.WriteAsync(buffer, ct);
        Capture(buffer.Span);
    }

    public override void Flush() => destination.Flush();
    public override Task FlushAsync(CancellationToken ct) => destination.FlushAsync(ct);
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
        if (disposing) _copy.Dispose();
        base.Dispose(disposing);
    }
}
