using System.Text.Json;

namespace PrdAgent.Api.Services;

/// <summary>仅由文学信号的单写入线程调用。残行可能来自上一次进程，损失标记也必须跨重启。</summary>
internal static class LiterarySignalJournal
{
    private const string LossMarker = "literary.incomplete";

    internal static long LastLoss(string directory)
    {
        var marker = new FileInfo(Path.Combine(directory, LossMarker));
        if (marker.LinkTarget != null || Directory.Exists(marker.FullName))
            throw new IOException("采集缺口标记必须为普通文件。");
        return marker.Exists ? new DateTimeOffset(marker.LastWriteTimeUtc).ToUnixTimeMilliseconds() : 0;
    }

    private static void MarkLoss(string directory)
    {
        // 仅留时间，不复制可能含有原始内容的坏行。先持久化标记，再截断残行。
        var temp = Path.Combine(directory, $".literary-loss-{Guid.NewGuid():N}.tmp");
        try
        {
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
            if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            using (var marker = new FileStream(temp, options))
            {
                marker.WriteByte(1);
                marker.Flush(true);
            }
            File.Move(temp, Path.Combine(directory, LossMarker), true);
        }
        finally { File.Delete(temp); }
    }

    internal static bool PrepareTail(FileStream journal, string directory)
    {
        // 正常路径只检查最后一个字节。调用方随后从文件末尾追加。
        if (journal.Length == 0) return false;
        journal.Seek(-1, SeekOrigin.End);
        if (journal.ReadByte() == '\n') return false;
        if (journal.Length > 1024 * 1024) throw new IOException("无法安全检查超出轮换上限的日志尾行。");
        var bytes = new byte[checked((int)journal.Length)];
        journal.Position = 0;
        journal.ReadExactly(bytes);
        var start = Array.LastIndexOf(bytes, (byte)'\n') + 1;
        try
        {
            using var tail = JsonDocument.Parse(bytes.AsMemory(start));
            if (tail.RootElement.ValueKind == JsonValueKind.Object)
            {
                // 内容完整，进程只来不及写行尾。保留这一条信号。
                journal.WriteByte((byte)'\n');
                journal.Flush(true);
                return false;
            }
        }
        catch (JsonException) { /* 不记录坏行或包含其内容的解析错误。 */ }

        MarkLoss(directory);
        journal.SetLength(start);
        journal.Position = start;
        journal.Flush(true);
        return true;
    }
}
