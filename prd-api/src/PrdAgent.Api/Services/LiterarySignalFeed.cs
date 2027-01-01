namespace PrdAgent.Api.Services;

/// <summary>单实例的短期续读窗口。只存已经过白名单筛选的信号，不保存原请求。</summary>
internal sealed class LiterarySignalFeed
{
    private const int Limit = 4096;
    private const long Lifetime = 15 * 60_000;
    private readonly object _gate = new();
    private readonly Queue<LiterarySignals.Signal> _rows = new();
    private readonly string _feedId;
    private readonly string _generation = Guid.NewGuid().ToString("N");
    private readonly TimeProvider _time;
    private TaskCompletionSource? _changed;
    private long _head;
    private long _dropped;

    internal string Reader { get; }
    internal sealed record Page(string FeedId, string Generation, long At, long Floor, long Head, long Dropped,
        LiterarySignals.Signal[] Events);

    internal static LiterarySignalFeed? From(IConfiguration config)
    {
        var reader = config["MAP_PERCEPTION_READER_ID"]?.Trim();
        var id = config["MAP_PERCEPTION_FEED_ID"]?.Trim();
        return !string.IsNullOrEmpty(reader) && reader.Length <= 128 && Guid.TryParseExact(id, "N", out var guid)
            && guid != Guid.Empty ? new(reader, guid.ToString("N"), TimeProvider.System) : null;
    }

    internal LiterarySignalFeed(string reader, string feedId, TimeProvider time) =>
        (Reader, _feedId, _time) = (reader, feedId, time);

    private void Wake()
    {
        _changed?.TrySetResult();
        _changed = null;
    }

    internal void MarkLoss()
    {
        Interlocked.Increment(ref _dropped);
    }

    private void Expire(long now)
    {
        while (_rows.Count > 0 && _rows.Peek().at < now - Lifetime) _rows.Dequeue();
    }

    internal void Append(LiterarySignals.Signal signal)
    {
        lock (_gate)
        {
            Expire(_time.GetUtcNow().ToUnixTimeMilliseconds());
            if (_rows.Count == Limit) _rows.Dequeue();
            _rows.Enqueue(signal);
            _head++;
            Wake();
        }
    }

    internal async Task<Page> ReadAsync(string? generation, long after, TimeSpan wait, CancellationToken ct)
    {
        Task? pending = null;
        lock (_gate)
        {
            if (wait > TimeSpan.Zero && generation == _generation && after == _head)
                pending = (_changed ??= new(TaskCreationOptions.RunContinuationsAsynchronously)).Task;
        }
        if (pending != null)
        {
            try { await pending.WaitAsync(wait, ct); }
            catch (TimeoutException) { /* 返回一次空的健康采样。 */ }
        }
        lock (_gate)
        {
            var now = _time.GetUtcNow().ToUnixTimeMilliseconds();
            Expire(now);
            var floor = _head - _rows.Count;
            var start = generation == _generation && after >= floor && after <= _head ? after : floor;
            var events = start == _head ? [] : _rows.Skip((int)(start - floor)).ToArray();
            return new(_feedId, _generation, now, floor, _head, Interlocked.Read(ref _dropped), events);
        }
    }
}
