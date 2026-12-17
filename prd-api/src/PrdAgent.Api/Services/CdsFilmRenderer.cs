using System.Net;
using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace PrdAgent.Api.Services;

// MAP 持有队列和存储。专用容器主动连入，每次只领取一个渲染请求，没有按用户、路径或 URL 取件的接口。
public sealed class CdsFilmRenderer(IConfiguration config, ILogger<CdsFilmRenderer> logger, TimeProvider? clock = null)
{
    private const int Block = 128 * 1024;
    private const int MaxVideo = 384 * 1024 * 1024;
    private readonly string _key = config["FilmRenderer:Key"]?.Trim() ?? "";
    public bool Enabled { get; } = config.GetValue<bool>("FilmRenderer:Enabled");
    private Session? _session;
    // 单次任务完成后容器会重新连入。排队时间不能当成连续离线时间。
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private long _offlineSince = (clock ?? TimeProvider.System).GetTimestamp();
    internal bool OfflineFor(TimeSpan duration) =>
        !Connected && _clock.GetElapsedTime(Interlocked.Read(ref _offlineSince)) >= duration && !Connected;

    public bool Connected => Volatile.Read(ref _session) != null;
    public bool Ready => Volatile.Read(ref _session)?.Next.Task.IsCompleted == false;

    private sealed class Session
    {
        public TaskCompletionSource<Job> Next { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private sealed record Job(byte[] Bundle, string? Cover, double[]? Times, CancellationToken Cancellation)
    {
        public TaskCompletionSource<HttpResponseMessage> Done { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    internal async Task<HttpResponseMessage> RenderAsync(byte[] bundle, string? selectedCover, double[]? times, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var session = Volatile.Read(ref _session);
        var job = new Job(bundle, selectedCover, times, ct);
        if (session == null || !session.Next.TrySetResult(job))
            return Error(HttpStatusCode.Conflict, times == null ? "export_busy" : "cover_busy");
        return await job.Done.Task;
    }

    private static HttpResponseMessage Error(HttpStatusCode status, string code, string? stage = null, int? frame = null)
        => new(status) { Content = JsonContent.Create(new { error = new { code, details = new { stage, frame } } }) };

    public async Task AcceptAsync(HttpContext context)
    {
        if (!Enabled || _key.Length < 32 || !context.WebSockets.IsWebSocketRequest || context.Request.Headers.ContainsKey("Origin"))
        {
            context.Response.StatusCode = 404;
            return;
        }
        using var socket = await context.WebSockets.AcceptWebSocketAsync();
        var ct = context.RequestAborted;
        var session = new Session();
        Job? job = null;
        try
        {
            // 只对单次随机挑战签名，配对密钥不进入 URL、HTTP 日志、任务子进程或存储。
            var nonce = RandomNumberGenerator.GetBytes(32);
            using (var auth = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                auth.CancelAfter(TimeSpan.FromSeconds(8));
                await socket.SendAsync(nonce.AsMemory(), WebSocketMessageType.Binary, true, auth.Token);
                var proof = new byte[64];
                var reply = await socket.ReceiveAsync(proof.AsMemory(), auth.Token);
                if (reply.MessageType != WebSocketMessageType.Binary || !reply.EndOfMessage || reply.Count != 32 ||
                    !CryptographicOperations.FixedTimeEquals(proof.AsSpan(0, reply.Count), HMACSHA256.HashData(Encoding.UTF8.GetBytes(_key), nonce)))
                    return;
            }
            if (Interlocked.CompareExchange(ref _session, session, null) != null) return;
            await socket.SendAsync("ready"u8.ToArray().AsMemory(), WebSocketMessageType.Text, true, ct);
            var buffer = new byte[Block];
            var incoming = socket.ReceiveAsync(buffer.AsMemory(), ct).AsTask();
            // 断连和派单并发时，只允许一个取得空闲槽，另一端必须收到明确终态。
            if (await Task.WhenAny(incoming, session.Next.Task) == incoming && session.Next.TrySetCanceled())
            {
                await incoming;
                return;
            }
            job = await session.Next.Task;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct, job.Cancellation);
            timeout.CancelAfter(TimeSpan.FromSeconds(75));
            var token = timeout.Token;
            var meta = JsonSerializer.SerializeToUtf8Bytes(new
            {
                bytes = job.Bundle.Length, coverTimes = job.Times,
                shell = QuickCreationBrowserPlayback.CaptureShell(job.Cover, job.Times == null)
            }, QuickCreationBrowserPlayback.CompactJsonOptions);
            await socket.SendAsync(meta.AsMemory(), WebSocketMessageType.Text, true, token);
            for (int i = 0; i < job.Bundle.Length; i += Block)
                await socket.SendAsync(job.Bundle.AsMemory(i, Math.Min(Block, job.Bundle.Length - i)),
                    WebSocketMessageType.Binary, true, token);
            for (;;)
            {
                var reply = await incoming.WaitAsync(token);
                if (reply.MessageType != WebSocketMessageType.Text || !reply.EndOfMessage || reply.Count > 4096)
                    throw new IOException("渲染连接已关闭或返回格式错误");
                using var message = JsonDocument.Parse(buffer.AsMemory(0, reply.Count));
                var root = message.RootElement;
                timeout.CancelAfter(TimeSpan.FromSeconds(75));
                if (root.TryGetProperty("progress", out _))
                {
                    incoming = socket.ReceiveAsync(buffer.AsMemory(), token).AsTask();
                    continue;
                }
                if (!root.GetProperty("ok").GetBoolean())
                {
                    job.Done.TrySetResult(Error(HttpStatusCode.UnprocessableEntity, job.Times == null ? "export_failed" : "cover_failed",
                        root.TryGetProperty("stage", out var stage) ? stage.GetString() : null,
                        root.TryGetProperty("frame", out var frame) ? frame.GetInt32() : null));
                    return;
                }
                job.Done.TrySetResult(await ReceiveFileAsync(socket, buffer, root.GetProperty("size").GetInt32(),
                    root.GetProperty("sha256").GetString(), job.Times == null, timeout));
                return;
            }
        }
        catch (Exception error)
        {
            if (job != null) logger.LogWarning("CDS 影片处理连接中断 type={Type}", error.GetType().Name);
        }
        finally
        {
            if (ReferenceEquals(Volatile.Read(ref _session), session))
            {
                Interlocked.Exchange(ref _offlineSince, _clock.GetTimestamp());
                Interlocked.CompareExchange(ref _session, null, session);
            }
            session.Next.TrySetCanceled();
            if (session.Next.Task.IsCompletedSuccessfully)
            {
                var assigned = session.Next.Task.Result;
                if (assigned.Cancellation.IsCancellationRequested)
                    assigned.Done.TrySetCanceled(assigned.Cancellation);
                else
                    assigned.Done.TrySetException(new IOException("CDS 影片处理连接中断"));
            }
            if (socket.State is WebSocketState.Open or WebSocketState.CloseReceived)
            {
                using var close = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                try { await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", close.Token); }
                catch (Exception) { socket.Abort(); }
            }
        }
    }

    private static async Task<HttpResponseMessage> ReceiveFileAsync(WebSocket socket, byte[] buffer, int size,
        string? digest, bool video, CancellationTokenSource timeout)
    {
        if (size < 24 || size > (video ? MaxVideo : 96 * 1024)) throw new InvalidDataException();
        var ct = timeout.Token;
        Stream stream = video ? new FileStream(Path.Combine(Path.GetTempPath(), Path.GetRandomFileName()),
            FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, Block, FileOptions.DeleteOnClose | FileOptions.Asynchronous)
            : new MemoryStream(size);
        try
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            while (stream.Position < size)
            {
                var next = await socket.ReceiveAsync(buffer.AsMemory(), ct);
                if (next.MessageType != WebSocketMessageType.Binary || next.Count <= 0 || next.Count > size - stream.Position)
                    throw new InvalidDataException();
                hash.AppendData(buffer, 0, next.Count);
                await stream.WriteAsync(buffer.AsMemory(0, next.Count), ct);
                timeout.CancelAfter(TimeSpan.FromSeconds(75));
            }
            if (!string.Equals(Convert.ToHexString(hash.GetHashAndReset()), digest, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("CDS 影片校验失败");
            stream.Position = 0;
            var content = new StreamContent(stream);
            content.Headers.ContentLength = size;
            content.Headers.ContentType = new MediaTypeHeaderValue(video ? "video/mp4" : "image/webp");
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = content };
        }
        catch
        {
            await stream.DisposeAsync();
            throw;
        }
    }
}
