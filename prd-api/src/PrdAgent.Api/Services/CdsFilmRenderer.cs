using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MongoDB.Driver;
using PrdAgent.Api.Services.Streaming;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;

namespace PrdAgent.Api.Services;

internal sealed record FilmRenderResult(int Status, string? Reference = null, int Size = 0, string? Sha256 = null,
    string? Stage = null, int? Frame = null);

// MAP 只调度、签发精确的临时读写授权、核对对象元数据。反向连接永不传输影片。
public sealed class CdsFilmRenderer(IConfiguration config, ILogger<CdsFilmRenderer> logger,
    IAssetStorage storage, QuickCreationFilmDelivery delivery, TimeProvider? clock = null, MongoDbContext? db = null)
{
    private readonly string _key = config["FilmRenderer:Key"]?.Trim() ?? "";
    private readonly bool _requested = config.GetValue<bool>("FilmRenderer:Enabled");
    private readonly RegistryAssetStorage? _registry = storage as RegistryAssetStorage;
    private readonly IFilmRenderStorage? _cos = storage.DirectFilms as IFilmRenderStorage;
    public bool Pairing => _key.Length >= 32 && _cos != null;
    // 由各实例共享的部署配置决定走哪条队列。启用后即使重启或配对尚未完成也不回落到同机取帧。
    public bool Enabled => _requested;
    public bool Dispatching => Enabled && Connected;
    private Session? _session;
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private long _offlineSince = (clock ?? TimeProvider.System).GetTimestamp();
    internal bool OfflineFor(TimeSpan duration) =>
        !Connected && _clock.GetElapsedTime(Interlocked.Read(ref _offlineSince)) >= duration && !Connected;

    public bool Connected => Volatile.Read(ref _session)?.Verified == true;
    public bool Ready => Volatile.Read(ref _session) is { Verified: true, Next.Task.IsCompleted: false };

    private sealed class Session
    {
        public volatile bool Verified;
        public TaskCompletionSource<Job> Next { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    // coverScene = null 导出，0 自动取封面，正数选幕。版本从已鉴权任务计算，不接受上报的来源或路径。
    private sealed record Job(string Run, string Owner, string Version, string? SiteId, string? Poster, int? Selected, int? CoverScene, CancellationToken Cancellation)
    {
        public string Trace { get; } = Guid.NewGuid().ToString("N");
        public TaskCompletionSource<FilmRenderResult> Done { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    internal async Task<FilmRenderResult> RenderAsync(DesignArtifactRun run, string? selectedCover, int? coverScene, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var session = Volatile.Read(ref _session);
        if (!Enabled || session is not { Verified: true } || session.Next.Task.IsCompleted)
            return new(409, Stage: "busy");
        if (coverScene != null && !Guid.TryParseExact(run.QuickCreationPublishedSiteId, "N", out _))
            return new(422, Stage: "site_missing");
        var state = delivery.Schedule(run);
        if (state != "ready") return new(state == "failed" ? 503 : 409, Stage: "source_" + state);
        var job = new Job(run.Id, run.UserId, QuickCreationFilmDelivery.Version(run), run.QuickCreationPublishedSiteId,
            selectedCover?.StartsWith(FilmPosters.Prefix, StringComparison.Ordinal) == true ? selectedCover : null,
            run.BrowserFilmCover?.Scene, coverScene, ct);
        if (!session.Next.TrySetResult(job)) return new(409, Stage: "busy");
        return await job.Done.Task;
    }

    private async Task RecordAsync(Job job, FilmStorageReceipt receipt)
    {
        if (db == null) return;
        await FilmStorageAudit.TryRecordAsync(receipt, logger, async token =>
        {
            var update = await db.DesignArtifactRuns.UpdateOneAsync(run => run.Id == job.Run && run.UserId == job.Owner,
                Builders<DesignArtifactRun>.Update.PushEach(r => r.BrowserFilmStorageReceipts, new[] { receipt }, slice: -32),
                cancellationToken: token);
            if (update.MatchedCount != 1) throw new IOException("存储回执未关联到任务");
        });
    }

    private Task ProbeReceiptAsync(FilmStorageReceipt receipt) => db == null
        ? Task.CompletedTask : FilmStorageAudit.SaveAsync(db.ApiRequestLogs, receipt, logger);

    private async Task VerifyAsync(FilmWrite write, Job? job, CancellationToken ct, string? probeTrace = null)
    {
        var start = _clock.GetTimestamp();
        var head = await _cos!.InspectWriteAsync(write, ct);
        var row = JsonSerializer.SerializeToElement(new
        {
            resource = job == null ? "probe" : job.CoverScene == null ? "mp4" : "cover",
            status = head.Status, requestId = head.RequestId, code = head.Code, reason = head.Reason,
            bytes = head.Bytes, type = head.Type, outcome = head.Outcome, elapsed = (int)_clock.GetElapsedTime(start).TotalMilliseconds,
        });
        var receipt = FilmStorageAudit.ReadReceipt(row, job?.Trace ?? probeTrace!, job?.Version ?? "control") with { Method = "HEAD" };
        if (job != null) await RecordAsync(job, receipt);
        else await ProbeReceiptAsync(receipt);
        ct.ThrowIfCancellationRequested();
        if (!head.Verified) throw new InvalidDataException("对象存储核验未通过");
    }

    private static Task SendControlAsync(WebSocket socket, object value, CancellationToken ct)
    {
        var data = JsonSerializer.SerializeToUtf8Bytes(value, QuickCreationBrowserPlayback.CompactJsonOptions);
        return socket.SendAsync(data.AsMemory(), WebSocketMessageType.Text, true, ct).AsTask();
    }

    private async Task ProbeAsync(WebSocket socket, byte[] nonce, CancellationToken ct)
    {
        // 两端用同一次挑战派生固定长度的自检对象，验证实际 PUT、GET、HEAD 和清理能力。
        var body = SHA256.HashData(nonce);
        var sha = Convert.ToHexString(SHA256.HashData(body)).ToLowerInvariant();
        var probe = _cos!.GrantWrite(FilmOutput.Probe, null, body.Length, sha, Convert.ToHexString(MD5.HashData(body)).ToLowerInvariant());
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(TimeSpan.FromSeconds(30));
        try
        {
            await SendControlAsync(socket, new { kind = "probe", write = probe, read = _cos.SignProbe(probe) }, limit.Token);
            var buffer = new byte[2048];
            var verified = false;
            foreach (var method in new[] { "PUT", "GET", "done" })
            {
                var reply = await socket.ReceiveAsync(buffer.AsMemory(), limit.Token);
                if (reply.MessageType != WebSocketMessageType.Text || !reply.EndOfMessage) break;
                if (method == "done")
                {
                    verified = Encoding.UTF8.GetString(buffer, 0, reply.Count) == "verified:" + sha;
                    break;
                }
                using var message = JsonDocument.Parse(buffer.AsMemory(0, reply.Count));
                var row = message.RootElement;
                var receipt = FilmStorageAudit.ReadReceipt(row, sha, "control") with { Method = method };
                if (receipt.Resource != "probe" || row.GetProperty("method").GetString() != method) break;
                await ProbeReceiptAsync(receipt);
                if (receipt.Status != 200 || receipt.Outcome != "complete") break;
            }
            if (!verified) throw new IOException("渲染器读写自检未通过");
            await VerifyAsync(probe, null, limit.Token, sha);
        }
        finally
        {
            using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await _cos.RemoveProbeAsync(probe, cleanup.Token);
        }
    }

    public Task AcceptAsync(HttpContext context) => AcceptAsync(context, new ReleaseSubscription());

    internal async Task AcceptAsync(HttpContext context, ReleaseSubscription subscription)
    {
        if (!Pairing || !context.WebSockets.IsWebSocketRequest || context.Request.Headers.ContainsKey("Origin"))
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
            await ProbeAsync(socket, nonce, ct);
            await SendControlAsync(socket, new { kind = "ready" }, ct);
            session.Verified = true;

            var buffer = new byte[4096];
            var incoming = socket.ReceiveAsync(buffer.AsMemory(), ct).AsTask();
            // 空闲时让渲染器按现有协议重连。交接和派单竞争同一个 Next，
            // 一旦派单成功，必须等该任务的上传和回执全部完成。
            var activity = Task.WhenAny(incoming, session.Next.Task);
            while (!activity.IsCompleted)
            {
                if (subscription.ShouldReconnect && session.Next.TrySetCanceled())
                {
                    logger.LogInformation("发布交接，通知空闲影片处理器重新连接");
                    return;
                }
                await Task.WhenAny(activity, Task.Delay(TimeSpan.FromSeconds(1), ct));
                ct.ThrowIfCancellationRequested();
            }
            if (await activity == incoming && session.Next.TrySetCanceled())
            {
                await incoming;
                return;
            }
            job = await session.Next.Task;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct, job.Cancellation);
            timeout.CancelAfter(TimeSpan.FromSeconds(75));
            var token = timeout.Token;
            var video = job.CoverScene == null;
            var selected = video && job.Selected > 1;
            var poster = selected ? _cos.Resolve(job.SiteId, job.Poster) : null;
            await SendControlAsync(socket, new
            {
                kind = "render", coverScene = job.CoverScene, selectedScene = selected ? job.Selected : null,
                scenes = _cos!.SignPart(job.Version, FilmPart.Scenes),
                audio = video ? _cos.SignPart(job.Version, FilmPart.Aac) : null, poster,
                shell = QuickCreationBrowserPlayback.CaptureShell(selected ? QuickCreationBrowserPlayback.PosterMarker : null, selected)
            }, token);
            FilmWrite? write = null;
            var receipts = new HashSet<string>();
            int size = 0;
            string? sha = null;
            for (;;)
            {
                var reply = await incoming.WaitAsync(token);
                if (reply.MessageType != WebSocketMessageType.Text || !reply.EndOfMessage || reply.Count > 4096)
                    throw new IOException("渲染连接已关闭或返回格式错误");
                using var message = JsonDocument.Parse(buffer.AsMemory(0, reply.Count));
                var root = message.RootElement;
                timeout.CancelAfter(TimeSpan.FromSeconds(75));
                var kind = root.GetProperty("kind").GetString();
                if (kind == "failed")
                {
                    var stage = root.GetProperty("stage").GetString() switch
                    {
                        "read" or "write" or "scene" or "initialize" or "renderer_ready" or "capture_frame" or "encode_frame"
                            or "finish_encoder" or "verify_tracks" => root.GetProperty("stage").GetString(),
                        _ => "worker_stopped",
                    };
                    job.Done.TrySetResult(new(422, Stage: stage,
                        Frame: root.TryGetProperty("frame", out var frame) && frame.TryGetInt32(out var n) && n is >= 0 and <= 16560 ? n : null));
                    return;
                }
                if (kind == "receipt")
                {
                    var receipt = FilmStorageAudit.ReadReceipt(root, job.Trace, job.Version);
                    if (receipt.Resource is "probe" or "copy") throw new InvalidDataException("任务存储回执类型错误");
                    if (!receipts.Add(receipt.Resource)) throw new InvalidDataException("重复的存储回执");
                    await RecordAsync(job, receipt);
                }
                else if (kind == "upload" && write == null)
                {
                    // 渲染可能长达 45 分钟，只在输出就绪后签发短期 PUT。
                    size = root.GetProperty("size").GetInt32();
                    sha = root.GetProperty("sha256").GetString() ?? "";
                    write = _cos.GrantWrite(video ? FilmOutput.Video : FilmOutput.Cover, job.SiteId, size, sha,
                        root.GetProperty("md5").GetString() ?? "");
                    await SendControlAsync(socket, new { kind = "write", write }, token);
                }
                else if (kind == "stored" && write != null)
                {
                    try
                    {
                        await VerifyAsync(write, job, token);
                        if (_registry != null) await _registry.RecordFilmWriteAsync(write, size);
                        token.ThrowIfCancellationRequested();
                    }
                    catch (Exception e) when (!token.IsCancellationRequested)
                    {
                        logger.LogWarning("影片存储核验失败 version={Version} type={Type}", job.Version[..12], e.GetType().Name);
                        job.Done.TrySetResult(new(502, Stage: "storage_verify"));
                        return;
                    }
                    job.Done.TrySetResult(new(200, write.Reference, size, sha));
                    return;
                }
                else if (kind != "progress") throw new InvalidDataException("意外的渲染状态");
                incoming = socket.ReceiveAsync(buffer.AsMemory(), token).AsTask();
            }
        }
        catch (Exception error)
        {
            if (ReferenceEquals(Volatile.Read(ref _session), session))
                logger.LogWarning("影片处理连接中断 phase={Phase} type={Type}", job == null ? "pair" : "render", error.GetType().Name);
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
}
