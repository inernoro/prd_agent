using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    // 只有默认页的两个排除条件能等价地放进分组键。日期、用户、应用等任何额外
    // 条件都必须走原始查询，不能用局部结果填充全局选项。路径只从实际过滤器读取。
    internal static bool IncludeFilterOptions(BsonDocument group, FilterDefinition<ApiRequestLog> filter, OpenTime cutoff)
    {
        if (!cutoff.ExcludeRunning || cutoff.At == null) return false;
        var match = filter.Render(new RenderArgs<ApiRequestLog>(
            BsonSerializer.LookupSerializer<ApiRequestLog>(), BsonSerializer.SerializerRegistry));
        if (match.ElementCount != 2 ||
            !match.GetValue("Status", BsonNull.Value).Equals(new BsonDocument("$ne", "running")) ||
            match.GetValue("Path", BsonNull.Value) is not BsonDocument { ElementCount: 1 } path ||
            path.GetValue("$nin", BsonNull.Value) is not BsonArray { Count: > 0 } paths ||
            paths.Any(p => !p.IsString || !p.AsString.StartsWith('/'))) return false;

        // CDS MongoDB 8.0 的表达式 $in 会让分组退出槽式执行。按有序路径折半，叶子仍做完整等值判断。
        var values = paths.Select(p => p.AsString).Order(StringComparer.Ordinal).ToArray();
        BsonDocument Contains(int start, int end)
        {
            if (end - start == 1) return new("$eq", new BsonArray { "$Path", values[start] });
            var mid = (start + end) / 2;
            return new("$cond", new BsonArray
            {
                new BsonDocument("$lt", new BsonArray { "$Path", values[mid] }),
                Contains(start, mid), Contains(mid, end)
            });
        }
        // 查询谓词会匹配数组里的任意元素。旧格式在同一次读取中取交集，不把整组再读一遍。
        static BsonDocument Matches(string field, BsonArray options, BsonDocument scalar) =>
            new("$cond", new BsonArray
            {
                new BsonDocument("$isArray", field),
                new BsonDocument("$ne", new BsonArray
                {
                    new BsonDocument("$setIntersection", new BsonArray { field, options }), new BsonArray()
                }),
                scalar
            });
        var excluded = new BsonDocument("$or", new BsonArray
        {
            Matches("$Status", new BsonArray { "running" }, new BsonDocument("$eq", new BsonArray { "$Status", "running" })),
            Matches("$Path", paths, Contains(0, values.Length))
        });
        group["_id"] = new BsonDocument("$cond", new BsonArray { excluded, BsonNull.Value, VisibleAt(cutoff) });
        group["AppName"] = new BsonDocument("$addToSet", "$AppName");
        group["ClientType"] = new BsonDocument("$addToSet", "$ClientType");
        return true;
    }

    internal static BsonDocument CollectOptions(List<BsonDocument> groups)
    {
        var result = new BsonDocument();
        foreach (var field in new[] { "AppName", "ClientType" })
        {
            var values = groups.SelectMany(g => g[field].AsBsonArray)
                .Where(v => v.IsString && !string.IsNullOrWhiteSpace(v.AsString))
                .Select(v => v.AsString.Trim()).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            if (values.Length > 0) result[field] = new BsonArray(values);
            foreach (var g in groups) g.Remove(field);
        }
        return result;
    }
}
