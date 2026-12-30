using MongoDB.Bson;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    // 在服务端一次统计并排序。按 32 字节/常规键，每批约 1 MiB，默认每页 30 条可覆盖 1,000 页。
    // 额外一条在跨批时作为包含端点。只转存键，不在 API 重新排序，也不保留整个聚合响应。
    internal static int WindowSize(int size) => 30_000 / size * size;

    internal readonly record struct Position(Guid Packed, long Millis, BsonValue? Original)
    {
        public static Position From(BsonValue id, BsonValue time)
        {
            var ms = time is BsonDateTime dt ? dt.MillisecondsSinceEpoch : long.MinValue;
            if (id is BsonString { Value: { Length: 32 } text } &&
                !text.AsSpan().ContainsAnyInRange('A', 'F') && Guid.TryParseExact(text, "N", out var packed))
                return new(packed, ms, null);
            return new(default, ms, id);
        }

        public BsonValue Id => Original ?? new BsonString(Packed.ToString("N"));
        public long? Time => Millis == long.MinValue ? null : Millis;
        public long Bytes => 32L + (Original is BsonString s ? 64L + s.Value.Length * 2L : Original == null ? 0 : 48);
    }

    internal static (Position[] Keys, long Count, long Bytes) ReadWindow(BsonDocument? ranked, int take)
    {
        if (ranked == null) return ([], 0, 0);
        var count = ranked["total"].ToInt64();
        var rows = ranked["ids"].AsBsonArray;
        if (rows.Count != Math.Min(count, take)) throw new HistoryExpiredException();

        var keys = new Position[rows.Count];
        var seen = new HashSet<BsonValue>(rows.Count);
        long bytes = 0;
        for (var i = 0; i < rows.Count; i++)
        {
            if (rows[i] is not BsonArray { Count: 2 } pair || !seen.Add(pair[0]))
                throw new HistoryExpiredException();
            keys[i] = Position.From(pair[0], pair[1]);
            bytes += keys[i].Bytes;
        }
        return (keys, count, bytes);
    }
}
