using System.Security.Claims;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Driver;
using PrdAgent.Api.Authentication;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services;

/// <summary>
/// 可选的文学创作信号出口。业务请求不等待感知服务、额外数据库查询或文件写入。
/// 只有后台核验和短期内存对照需要指纹，交付给感知系统的记录不含内容、指纹或账号。
/// </summary>
public sealed class LiterarySignals : BackgroundService
{
    private readonly string _directory;
    private readonly Func<Expected, CancellationToken, Task<ImageMasterWorkspace?>> _load;
    private readonly ILogger<LiterarySignals> _logger;
    private readonly Channel<Signal> _events = Channel.CreateBounded<Signal>(new BoundedChannelOptions(4096) { SingleReader = true });
    private readonly Channel<Expected> _checks = Channel.CreateBounded<Expected>(new BoundedChannelOptions(256) { SingleReader = true });
    private readonly MemoryCache _pending = new(new MemoryCacheOptions { SizeLimit = 4096 });
    private long _lastWarning;
    private long _directoryPulse, _directoryLoss;
    private const UnixFileMode FileModeBits = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead;

    internal LiterarySignalFeed? Feed { get; }
    internal sealed record Signal(int v, string taskKey, long at, string flow, string source, string stage, string outcome, string reason);
    internal sealed record Expected(Attempt Attempt, int Version, string ContentHash, string? OutputHash);

    public LiterarySignals(IConfiguration configuration, MongoDbContext db, ILogger<LiterarySignals> logger)
        : this(configuration["MAP_PERCEPTION_DIR"] ?? "",
            (expected, ct) =>
            {
                // 排队期间作品可能已移交或成员权限已撤销，核验时重新限定可读范围。
                var (user, id, _) = expected.Attempt.Subject;
                return db.ImageMasterWorkspaces.Find(w => w.Id == id &&
                        (w.OwnerUserId == user || w.MemberUserIds.Contains(user)))
                    .Project<ImageMasterWorkspace>(Builders<ImageMasterWorkspace>.Projection
                        .Include(w => w.ArticleContent).Include(w => w.ArticleContentWithMarkers)
                        .Include(w => w.ArticleWorkflow!.Version))
                    .FirstOrDefaultAsync(ct)!;
            }, logger) => Feed = LiterarySignalFeed.From(configuration);

    internal LiterarySignals(string directory, Func<Expected, CancellationToken, Task<ImageMasterWorkspace?>> load, ILogger<LiterarySignals> logger)
        => (_directory, _load, _logger) = (directory, load, logger);

    internal Attempt? Begin(ClaimsPrincipal user, string userId, ImageMasterWorkspace workspace, bool creation) =>
        workspace.ScenarioType == "article-illustration"
            ? new Attempt(this, (userId, workspace.Id, FederatedConsoleSessionPolicy.IsSynthetic(user)), creation)
            : null;

    internal sealed class Attempt : IDisposable
    {
        private readonly LiterarySignals _signals;
        private readonly string _key = Guid.NewGuid().ToString("N");
        private readonly string _flow;
        internal readonly (string User, string Workspace, bool Probe) Subject;
        private bool _routed, _first, _finishedStream, _finishedWrite;
        private Expected? _draft;

        internal Attempt(LiterarySignals signals, (string User, string Workspace, bool Probe) subject, bool creation)
        {
            _signals = signals;
            Subject = subject;
            _flow = creation ? "creation" : "draft";
            _finishedStream = !creation;
            Emit("request");
        }

        private void Emit(string stage, string outcome = "ok", string reason = "ok")
        {
            var signal = new Signal(1, _key, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), _flow,
                Subject.Probe ? "probe" : "business", stage, outcome, reason);
            if (!_signals._events.Writer.TryWrite(signal))
            {
                _signals.Feed?.MarkLoss();
                _signals.DirectoryLoss();
                _signals.Warn();
            }
        }

        internal void Observe(LLMStreamChunk chunk)
        {
            if (!_routed && (chunk.Type is "start" or "done") && !string.IsNullOrWhiteSpace(chunk.Model))
            {
                _routed = true;
                Emit("route");
            }
            if (!_first && chunk.Type == "delta" && !string.IsNullOrEmpty(chunk.Content))
            {
                _first = true;
                Emit("firstToken");
            }
        }

        internal void StreamFailed(bool empty = false)
        {
            Emit("stream", "fail", empty ? "empty" : "model_error");
            _finishedStream = _finishedWrite = true;
        }

        internal void StreamEnded(bool completed, bool usedFallback, bool disconnected, bool empty)
        {
            _finishedStream = true;
            if (usedFallback) Emit("stream", "unknown", "fallback");
            else if (!completed) Emit("stream", "fail", "interrupted");
            else if (empty || !_first) Emit("stream", "fail", "empty");
            else if (disconnected) Emit("stream", "unknown", "interrupted");
            else Emit("stream");
        }

        internal void NotSaved(bool conflict)
        {
            _finishedWrite = true;
            Emit("save", "unknown", conflict ? "conflict" : "missing");
        }

        internal void Saved(int version, string content, string? output = null)
        {
            if (_finishedWrite) return;
            _finishedWrite = true;
            Emit("save");
            var expected = new Expected(this, version, LiteraryWorkspaceHash.Sha256Hex(content),
                output == null ? null : LiteraryWorkspaceHash.Sha256Hex(output));
            _signals.Remember(expected);
            // 草稿 PUT 已有一次写后回读，标记生成需由后台独立回读。永不在 SSE 路径等待。
            if (_flow == "draft") _draft = expected;
            else if (!_signals._checks.Writer.TryWrite(expected))
            {
                Emit("verify", "unknown", "read_error");
                _signals.Warn();
            }
        }

        internal void VerifiedDraft(ImageMasterWorkspace? current)
        {
            if (_draft == null) return;
            Check(_draft, current, false);
            _draft = null;
        }

        internal void Check(Expected expected, ImageMasterWorkspace? current, bool refresh)
        {
            var stage = refresh ? "readback" : "verify";
            // 之后的独立编辑不属于本次故障；身份或作品不同也不能用来证明成功。
            if (current == null || current.Id != Subject.Workspace)
            {
                Emit(stage, "unknown", "missing");
                return;
            }
            var version = current.ArticleWorkflow?.Version ?? 0;
            if (version > expected.Version) Emit(stage, "unknown", "superseded");
            else if (version < expected.Version) Emit(stage, "fail", "version_mismatch");
            else if (LiteraryWorkspaceHash.Sha256Hex(current.ArticleContent) != expected.ContentHash)
                Emit(stage, "fail", "content_mismatch");
            else if (expected.OutputHash != null && (current.ArticleContentWithMarkers == null ||
                    LiteraryWorkspaceHash.Sha256Hex(current.ArticleContentWithMarkers) != expected.OutputHash))
                Emit(stage, "fail", "output_mismatch");
            else Emit(stage);
        }

        internal void NoRead() => Emit("verify", "unknown", "read_error");

        public void Dispose()
        {
            if (!_finishedStream) StreamFailed();
            else if (!_finishedWrite) Emit("save", "fail", "write_error");
            else if (_draft != null) NoRead();
        }
    }

    private void Remember(Expected expected)
    {
        var subject = expected.Attempt.Subject;
        lock (_pending)
        {
            // 同一版本的重复草稿写入不能掩盖配图生成后的首次回读。
            if (_pending.TryGetValue<Expected>(subject, out var other) && other != null &&
                (other.Version > expected.Version || (other.Version == expected.Version &&
                    other.OutputHash != null && expected.OutputHash == null))) return;
            _pending.Set(subject, expected, new MemoryCacheEntryOptions
            {
                Size = 1, AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(30)
            });
        }
    }

    // 在读取之前取得对照，防止读取期间的并发写入被当成这次读到的旧版本。
    internal Expected? BeforeRead(ClaimsPrincipal user, string userId, string id) =>
        _pending.Get<Expected>((userId, id, FederatedConsoleSessionPolicy.IsSynthetic(user)));

    internal void ReadBack(Expected? expected, ImageMasterWorkspace current)
    {
        if (expected == null || current.Id != expected.Attempt.Subject.Workspace) return;
        var subject = expected.Attempt.Subject;
        lock (_pending)
        {
            if (!ReferenceEquals(_pending.Get<Expected>(subject), expected)) return;
            _pending.Remove(subject);
        }
        expected.Attempt.Check(expected, current, true);
    }

    protected override Task ExecuteAsync(CancellationToken stoppingToken) =>
        Task.WhenAll(VerifyAsync(stoppingToken), PublishAsync(stoppingToken));

    private async Task VerifyAsync(CancellationToken ct)
    {
        try
        {
            await foreach (var expected in _checks.Reader.ReadAllAsync(ct))
            {
                try
                {
                    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
                    timeout.CancelAfter(TimeSpan.FromSeconds(3));
                    var snapshot = await _load(expected, timeout.Token);
                    expected.Attempt.Check(expected, snapshot, false);
                }
                catch (Exception)
                {
                    expected.Attempt.NoRead();
                    Warn();
                }
            }
        }
        finally { _events.Writer.TryComplete(); }
    }

    private async Task PublishAsync(CancellationToken ct)
    {
        var reader = _events.Reader;
        if (string.IsNullOrWhiteSpace(_directory))
        {
            await foreach (var signal in reader.ReadAllAsync(ct)) Feed?.Append(signal);
            return;
        }

        // One writer for rotation, append and idle checks. StartAsync never waits for the mount.
        await Task.Yield();
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(15));
        Pulse();
        var tick = timer.WaitForNextTickAsync(ct).AsTask();
        var ready = reader.WaitToReadAsync(ct).AsTask();
        while (true)
        {
            await Task.WhenAny(ready, tick);
            if (tick.IsCompleted)
            {
                if (!await tick) break;
                Pulse();
                tick = timer.WaitForNextTickAsync(ct).AsTask();
            }
            if (!ready.IsCompleted) continue;
            if (!await ready) break;
            for (var n = 0; n < 128 && reader.TryRead(out var signal); n++)
            {
                Feed?.Append(signal);
                try { Append(JsonSerializer.SerializeToUtf8Bytes(signal)); }
                catch (Exception)
                {
                    // Report the first failure immediately, but do not stall the independent HTTP feed.
                    DirectoryLoss();
                    if (Interlocked.Read(ref _directoryPulse) > 0) Pulse();
                    Warn();
                }
            }
            ready = reader.WaitToReadAsync(ct).AsTask();
        }
    }

    private static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private void DirectoryLoss() => Interlocked.Exchange(ref _directoryLoss, NowMs());
    private bool ClearOfLoss(long now) => now - Interlocked.Read(ref _directoryLoss) > 300_000;

    internal bool DirectoryHealthy(long now) =>
        ExecuteTask is { IsCompleted: false } && ClearOfLoss(now)
        && now - Interlocked.Read(ref _directoryPulse) is >= -5000 and <= 45_000;

    private void Pulse()
    {
        // An old readable journal does not prove that the writer can still append.
        var temp = Path.Combine(_directory, $".literary-{Guid.NewGuid():N}.tmp");
        try
        {
            ValidateDirectory();
            try
            {
                var previous = LiterarySignalJournal.LastLoss(_directory);
                if (previous > NowMs() + 5_000) throw new IOException("采集缺口时间异常。");
                var loss = Interlocked.Read(ref _directoryLoss);
                if (previous > loss) Interlocked.CompareExchange(ref _directoryLoss, previous, loss);
                var archive = new FileInfo(Path.Combine(_directory, "literary.jsonl.1"));
                if (archive.LinkTarget != null) throw new IOException("轮换文件不可为链接。");
                if (archive.Exists)
                {
                    using var old = new FileStream(archive.FullName, FileMode.Open, FileAccess.ReadWrite, FileShare.Read);
                    CheckTail(old);
                }
                using var journal = OpenJournal(0);
            }
            catch (Exception) { DirectoryLoss(); Warn(); }
            var at = NowMs();
            var ok = ClearOfLoss(at);
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
            if (!OperatingSystem.IsWindows()) options.UnixCreateMode = FileModeBits;
            try
            {
                using (var stream = new FileStream(temp, options))
                {
                    if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(stream.SafeFileHandle, FileModeBits);
                    JsonSerializer.Serialize(stream, new { v = 1, at, ok });
                    stream.Flush(true);
                }
                File.Move(temp, Path.Combine(_directory, "literary.publisher.json"), true);
                Interlocked.Exchange(ref _directoryPulse, ok ? at : 0);
            }
            finally { File.Delete(temp); }
        }
        catch (Exception)
        {
            // If even the marker cannot be updated, the reader expires it within 45 seconds.
            DirectoryLoss();
            Interlocked.Exchange(ref _directoryPulse, 0);
            Warn();
        }
    }

    private void Warn()
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var last = Interlocked.Read(ref _lastWarning);
        if (now - last >= 60 && Interlocked.CompareExchange(ref _lastWarning, now, last) == last)
            _logger.LogWarning("文学创作感知采样不完整，请核查写后回读、采集队列和专用挂载目录。");
    }

    private void ValidateDirectory()
    {
        if (!Path.IsPathFullyQualified(_directory) || !Directory.Exists(_directory)
            || new DirectoryInfo(_directory).LinkTarget != null
            || (!OperatingSystem.IsWindows() && (File.GetUnixFileMode(_directory) &
                (UnixFileMode.GroupWrite | UnixFileMode.OtherWrite)) != 0))
            throw new IOException("请使用独立且只允许宿主写入的绝对目录。");
    }

    private void CheckTail(FileStream journal)
    {
        if (!LiterarySignalJournal.PrepareTail(journal, _directory)) return;
        DirectoryLoss();
        Warn();
    }

    private FileStream OpenJournal(int bytes)
    {
        var file = new FileInfo(Path.Combine(_directory, "literary.jsonl"));
        if (file.LinkTarget != null) throw new IOException("信号文件不可为链接。");
        var options = new FileStreamOptions { Mode = FileMode.OpenOrCreate, Access = FileAccess.ReadWrite, Share = FileShare.Read };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = FileModeBits;
        var writer = new FileStream(file.FullName, options);
        try
        {
            CheckTail(writer);
            if (bytes > 0 && writer.Length + bytes > 1024 * 1024)
            {
                writer.Dispose();
                File.Move(file.FullName, file.FullName + ".1", true);
                options.Mode = FileMode.CreateNew;
                writer = new FileStream(file.FullName, options);
            }
            if (!OperatingSystem.IsWindows() && File.GetUnixFileMode(writer.SafeFileHandle) != FileModeBits)
                File.SetUnixFileMode(writer.SafeFileHandle, FileModeBits);
            return writer;
        }
        catch { writer.Dispose(); throw; }
    }

    internal void Append(byte[] json)
    {
        ValidateDirectory();
        using (var writer = OpenJournal(json.Length + 1))
        {
            writer.Write(json);
            writer.WriteByte((byte)'\n');
        }
        if (Interlocked.Read(ref _directoryPulse) > 0 && !ClearOfLoss(NowMs())) Pulse();
    }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        _checks.Writer.TryComplete();
        if (ExecuteTask != null)
        {
            // 即使采集盘离线也不阻挡宿主重启。
            using var grace = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            grace.CancelAfter(TimeSpan.FromSeconds(3));
            try { await ExecuteTask.WaitAsync(grace.Token); }
            catch (OperationCanceledException) when (grace.IsCancellationRequested) { }
        }
        await base.StopAsync(cancellationToken);
    }

    public override void Dispose()
    {
        _pending.Dispose();
        base.Dispose();
    }
}
