using System.Diagnostics;
using System.Text;
using PrdAgent.Core.Services;

namespace PrdAgent.Api.Services.Speech;

/// <summary>将已授权读取的原始语音 PCM 封装为可探测、可合成的本地 WAV。</summary>
public static class SpeechAudioMedia
{
    // 编码音频不能直接拼字节（尤其是 WAV 头和 MP3 时长索引）。用容器重封装避免二次有损编码。
    internal static async Task<byte[]> JoinAsync(IReadOnlyList<byte[]> parts, string format)
    {
        if (parts.Count == 1) return parts[0];
        if (format == "pcm") return parts.SelectMany(part => part).ToArray();
        var output = format switch
        {
            "ogg_opus" or "opus" => "ogg",
            "aac" => "adts",
            "wav" or "flac" or "mp3" => format,
            _ => throw new SpeechException("FORMAT_UNSUPPORTED", "该格式不支持多段拼接。"),
        };
        var folder = Directory.CreateTempSubdirectory("map-speech-");
        try
        {
            var files = new List<string>();
            for (var i = 0; i < parts.Count; i++)
            {
                var name = $"part-{i}.audio";
                await File.WriteAllBytesAsync(Path.Combine(folder.FullName, name), parts[i]);
                files.Add($"file '{name}'");
            }
            await File.WriteAllLinesAsync(Path.Combine(folder.FullName, "list.txt"), files);
            // FLAC 帧带有段内编号。直接复制会使每段回到零点，播放器读到的时长和跳转位置错误。
            var codec = format == "flac" ? "flac" : "copy";
            var info = new ProcessStartInfo("ffmpeg")
            {
                WorkingDirectory = folder.FullName, UseShellExecute = false, RedirectStandardError = true,
                ArgumentList = { "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-f", "concat", "-safe", "1",
                    "-i", "list.txt", "-map", "0:a:0", "-c:a", codec, "-f", output, "combined.audio" },
            };
            using var process = Process.Start(info) ?? throw new InvalidOperationException();
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(45));
            var errors = process.StandardError.ReadToEndAsync();
            try { await process.WaitForExitAsync(deadline.Token); }
            catch (OperationCanceledException) { process.Kill(entireProcessTree: true); await process.WaitForExitAsync(); throw; }
            var file = new FileInfo(Path.Combine(folder.FullName, "combined.audio"));
            if (process.ExitCode != 0 || !string.IsNullOrWhiteSpace(await errors) || !file.Exists
                || file.Length is <= 0 or > SpeechCapabilityPolicy.MaxAudioBytes)
                throw new InvalidDataException();
            return await File.ReadAllBytesAsync(file.FullName);
        }
        catch (Exception ex) when (ex is IOException or InvalidDataException or OperationCanceledException or System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            throw new SpeechException("SPEECH_JOIN_FAILED", "分段语音已生成，但音频合并失败。请联系管理员核查，系统未重复生成。", 503);
        }
        finally { folder.Delete(recursive: true); }
    }

    public static byte[] WrapPcm16(byte[] pcm, int sampleRate, int channels)
    {
        if (sampleRate is < 8000 or > 48000 || channels is < 1 or > 2)
            throw new ArgumentOutOfRangeException(nameof(sampleRate));
        var blockAlign = channels * 2;
        if (pcm.Length == 0 || pcm.Length > SpeechCapabilityPolicy.MaxAudioBytes || pcm.Length % blockAlign != 0)
            throw new SpeechException("AUDIO_FORMAT_INVALID", "PCM 语音数据不完整，请更换已完成的语音结果。", 400);
        using var stream = new MemoryStream(pcm.Length + 44);
        using var writer = new BinaryWriter(stream, Encoding.ASCII, leaveOpen: true);
        writer.Write(Encoding.ASCII.GetBytes("RIFF"));writer.Write(36 + pcm.Length);
        writer.Write(Encoding.ASCII.GetBytes("WAVEfmt "));writer.Write(16);
        writer.Write((short)1);writer.Write((short)channels);writer.Write(sampleRate);
        writer.Write(sampleRate * blockAlign);writer.Write((short)blockAlign);writer.Write((short)16);
        writer.Write(Encoding.ASCII.GetBytes("data"));writer.Write(pcm.Length);writer.Write(pcm);
        return stream.ToArray();
    }
}
