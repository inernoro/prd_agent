using System.Diagnostics;
using System.Text;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    // 仅反序列化游标的两个投影字段。原始 ID 类型参与排序和回读。
    internal sealed class KeyRow
    {
        public BsonValue Id { get; set; } = BsonNull.Value;
        public BsonValue? StartedAt { get; set; }
    }

    // 常见的 32 位小写十六进制字符串压为 Guid。其它字符串与旧 ObjectId 保持 BSON 原样。
    internal readonly record struct Position(Guid Packed, long Millis, BsonValue? Original) : IComparable<Position>
    {
        public static Position From(KeyRow row)
        {
            var time = row.StartedAt is BsonDateTime dt ? dt.MillisecondsSinceEpoch : long.MinValue;
            if (row.Id is BsonString { Value: { Length: 32 } text } &&
                !text.AsSpan().ContainsAnyInRange('A', 'F') && Guid.TryParseExact(text, "N", out var packed))
                return new(packed, time, null);
            return new(default, time, row.Id);
        }

        public BsonValue Id => Original ?? new BsonString(Packed.ToString("N"));
        public long? Time => Millis == long.MinValue ? null : Millis;
        public int Bytes => 32 + (Original is BsonString s ? 64 + s.Value.Length * 2 : Original == null ? 0 : 48);

        public int CompareTo(Position other)
        {
            var time = other.Millis.CompareTo(Millis);
            if (time != 0) return time;
            if (Original == null && other.Original == null) return other.Packed.CompareTo(Packed);
            var left = Id;
            var right = other.Id;
            if (left is not BsonString a || right is not BsonString b) return right.CompareTo(left);
            // 与 MongoDB 默认的 UTF-8 字节顺序一致。UTF-16 顺序在补充平面与 BMP 之间会不同。
            if (Ascii.IsValid(a.Value) && Ascii.IsValid(b.Value)) return string.CompareOrdinal(b.Value, a.Value);
            return Encoding.UTF8.GetBytes(b.Value).AsSpan().SequenceCompareTo(Encoding.UTF8.GetBytes(a.Value));
        }
    }

    // 一次读完匹配的轻量键。超出预算时只裁剪排名尾部，计数仍然覆盖完整结果。
    // 保留一个额外的边界键，只有用户实际读到内存窗口末端才续查。
    internal sealed class KeyWindow(int pageSize, long budget = 36L * 1024 * 1024)
    {
        private readonly List<Position> _keys = [];
        private long _bytes;
        private Position? _cutoff;
        public long Count { get; private set; }

        public void Add(KeyRow row)
        {
            Count++;
            var key = Position.From(row);
            if (_cutoff is { } cutoff && key.CompareTo(cutoff) > 0) return;
            // 大列表按预算封顶，避免 List 在跨过 1048576 条时直接倍增到 64 MiB。
            if (_keys.Count == _keys.Capacity && _keys.Capacity >= 1048576)
                _keys.Capacity += 131072;
            _keys.Add(key);
            _bytes += key.Bytes;
            if (_bytes > budget + budget / 4) Trim();
        }

        private void Trim()
        {
            _keys.Sort();
            if (_bytes <= budget && _cutoff == null) return;
            var keep = _keys.Count;
            while (_bytes > budget && keep > pageSize + 1) _bytes -= _keys[--keep].Bytes;
            while ((keep - 1) % pageSize != 0) _bytes -= _keys[--keep].Bytes;
            _keys.RemoveRange(keep, _keys.Count - keep);
            _cutoff = _keys[^1];
        }

        public (IReadOnlyList<Position> Keys, long Bytes) Finish()
        {
            Trim();
            for (var i = 1; i < _keys.Count; i++)
                if (_keys[i] == _keys[i - 1]) throw new HistoryExpiredException();
            // 普通窗口直接交出已排序的列表。超预算裁剪后释放空余槽位。
            if (_cutoff != null) return (_keys.ToArray(), _bytes);
            return (_keys, _bytes + (_keys.Capacity - _keys.Count) * 32L);
        }
    }

    private static async Task<KeyWindow> ReadKeysAsync(IMongoCollection<ApiRequestLog> logs,
        FilterDefinition<ApiRequestLog> filter, int size, bool targeted, long started, CancellationToken ct)
    {
        var options = new FindOptions<ApiRequestLog, KeyRow>
        {
            Projection = new BsonDocument { { "_id", 1 }, { "StartedAt", 1 } },
            BatchSize = 8192,
            MaxTime = HistoryStageLimit(Stopwatch.GetElapsedTime(started), targeted ? TimeLimit : RequestLimit)
        };
        using var cursor = await logs.FindAsync(filter, options, ct);
        var window = new KeyWindow(size);
        while (await cursor.MoveNextAsync(ct))
        {
            ct.ThrowIfCancellationRequested();
            foreach (var row in cursor.Current) window.Add(row);
        }
        return window;
    }
}
