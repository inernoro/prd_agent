namespace PrdAgent.Infrastructure.Services.AssetStorage;

/// <summary>ZIP 条目不能回退。一次只保留一个分片，确认长度一致后才允许提交对象。</summary>
internal static class StorageUploadParts
{
    internal const int PartSize = 8 * 1024 * 1024;

    internal static async Task WriteAsync(Stream source, long length,
        Func<int, byte[], CancellationToken, Task> writePart, CancellationToken ct)
    {
        const string mismatch = "视频长度与文件信息不一致，请检查原文件并重新上传";
        if (length <= 0) throw new InvalidOperationException(mismatch);
        var buffer = new byte[(int)Math.Min(PartSize, length)];
        for (var number = 1; length > 0; number++)
        {
            ct.ThrowIfCancellationRequested();
            if (length < buffer.Length) buffer = new byte[(int)length];
            var count = await source.ReadAtLeastAsync(buffer, buffer.Length, throwOnEndOfStream: false, cancellationToken: ct);
            if (count != buffer.Length) throw new InvalidOperationException(mismatch);
            length -= count;
            if (length == 0 && await source.ReadAsync(new byte[1], ct) != 0)
                throw new InvalidOperationException(mismatch);
            await writePart(number, buffer, ct);
        }
    }
}
