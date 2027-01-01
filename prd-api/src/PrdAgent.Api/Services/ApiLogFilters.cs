using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal static partial class ApiLogQueries
{
    // 只有默认页的两个排除条件能等价地放进分组键。日期、用户、应用等任何额外
    // 条件都必须走原始查询，不能用局部结果填充全局选项。路径只从实际过滤器读取。
    private static BsonArray? DefaultPaths(FilterDefinition<ApiRequestLog> filter, OpenTime cutoff)
    {
        if (!cutoff.ExcludeRunning || cutoff.At == null) return null;
        var match = filter.Render(new RenderArgs<ApiRequestLog>(
            BsonSerializer.LookupSerializer<ApiRequestLog>(), BsonSerializer.SerializerRegistry));
        if (match.ElementCount != 2 ||
            !match.GetValue("Status", BsonNull.Value).Equals(new BsonDocument("$ne", "running")) ||
            match.GetValue("Path", BsonNull.Value) is not BsonDocument { ElementCount: 1 } path ||
            path.GetValue("$nin", BsonNull.Value) is not BsonArray { Count: > 0 } paths ||
            paths.Any(p => !p.IsString || !p.AsString.StartsWith('/'))) return null;
        return paths;
    }

    internal static bool IncludeFilterOptions(BsonDocument group, FilterDefinition<ApiRequestLog> filter, OpenTime cutoff)
    {
        if (DefaultPaths(filter, cutoff) is not { } paths) return false;
        group["_id"] = DefaultVisibility(paths, cutoff);
        group["AppName"] = new BsonDocument("$addToSet", "$AppName");
        group["ClientType"] = new BsonDocument("$addToSet", "$ClientType");
        return true;
    }

    internal static BsonDocument DefaultVisibility(BsonArray paths, OpenTime cutoff, BsonDateTime? before = null,
        bool noRunning = false, bool reverse = false)
    {
        var path = MatchesAny("$Path", paths, reverse);
        var state = new BsonDocument("$cond", new BsonArray { path, BsonNull.Value, VisibleAt(cutoff, before) });
        // 只允许已核对进行中索引的历史前段省去末尾的 Status 字段。首屏仍逐行判断。
        if (before != null && noRunning) return state;
        var running = MatchesAny("$Status", new BsonArray { "running" }, reverse);
        return new BsonDocument("$cond", new BsonArray { running, "running", state });
    }

    private static BsonDocument MatchesAny(string field, BsonArray options, bool reverse)
    {
        // 当前固定项是 ASCII。其他字符不能假定 .NET UTF-16 与 BSON 的排序相同。
        var values = options.Select(p => p.AsString).Order(StringComparer.Ordinal).ToArray();
        BsonDocument Compare(string op, string value) => new(op, new BsonArray { field, value });
        static BsonDocument If(BsonDocument condition, BsonValue yes, BsonValue no) =>
            new("$cond", new BsonArray { condition, yes, no });
        BsonDocument Contains(int start, int end)
        {
            if (end - start == 1) return Compare("$eq", values[start]);
            var mid = (start + end) / 2;
            return If(Compare("$lt", values[mid]), Contains(start, mid), Contains(mid, end));
        }

        // 聚合比较按 BSON 类型顺序，数组大于字符串，必走末支。旧数组仍按任一元素匹配。
        var intersection = new BsonDocument("$ne", new BsonArray
        {
            new BsonDocument("$setIntersection", new BsonArray { field, options }), new BsonArray()
        });
        var array = new BsonDocument("$isArray", field);
        // CDS 的逆序首屏走经典执行器，直接比较比多层分支更省。正向分组保留槽式执行。
        if (reverse)
            return If(array, intersection, values.Length == 1 ? Compare("$eq", values[0])
                : new BsonDocument("$in", new BsonArray { field, options }));
        if (values.Any(v => !System.Text.Ascii.IsValid(v)))
            return If(array, intersection, new BsonDocument("$in", new BsonArray { field, options }));
        var last = If(array, intersection, Compare("$eq", values[^1]));
        return If(Compare("$lt", values[0]), false, values.Length == 1
            ? last : If(Compare("$gt", values[^2]), last, Contains(0, values.Length - 1)));
    }

    // 历史行只累加分组计数，不对每条旧日志执行两个去重器和窗口排名。
    // 保留无候选的组（包括仅出现在排除行中的选项），每组只累加一次总数。
    internal static BsonDocument[] GroupFilterCandidates(BsonDocument direct)
    {
        var fields = direct["$group"];
        var rank = fields["ids"]["$maxN"];
        var candidate = rank["input"]["$cond"];
        return [
            new("$group", new BsonDocument
            {
                { "_id", new BsonDocument { { "visible", fields["_id"] }, { "app", "$AppName" }, { "client", "$ClientType" } } },
                { "total", new BsonDocument("$sum", 1) },
                { "keys", new BsonDocument("$push", new BsonDocument("$cond",
                    new BsonArray { candidate[0], candidate[1], "$$REMOVE" })) }
            }),
            new("$unwind", new BsonDocument
            {
                { "path", "$keys" }, { "preserveNullAndEmptyArrays", true }, { "includeArrayIndex", "i" }
            }),
            new("$group", new BsonDocument
            {
                { "_id", "$_id.visible" },
                { "total", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray
                    { new BsonDocument("$gt", new BsonArray { "$i", 0 }), 0, "$total" })) },
                { "ids", new BsonDocument("$maxN", new BsonDocument { { "n", rank["n"] }, { "input", "$keys" } }) },
                { "AppName", new BsonDocument("$addToSet", "$_id.app") },
                { "ClientType", new BsonDocument("$addToSet", "$_id.client") }
            })
        ];
    }

    // 排序窗口和两组选项不能共用一个返回文档。先在服务端展开，游标每条只传窗口或一个选项。
    internal static BsonDocument FilterRows() => new("$project", new BsonDocument
    {
        { "_id", 0 },
        { "rows", new BsonDocument("$concatArrays", new BsonArray
            {
                new BsonArray { new BsonDocument { { "_id", "$_id" }, { "total", "$total" }, { "ids", OrderedPositions() } } },
                Options("AppName"), Options("ClientType")
            }) }
    });

    private static BsonDocument Options(string field) => new("$map", new BsonDocument
    {
        { "input", "$" + field }, { "in", new BsonDocument { { field, "$$this" }, { "Status", "$_id" } } }
    });

    internal static BsonDocument CollectOptions(IEnumerable<BsonDocument> groups, BsonDocument? prior = null)
    {
        var result = new BsonDocument();
        foreach (var field in new[] { "AppName", "ClientType" })
        {
            var known = prior?.GetValue(field, BsonNull.Value) as BsonArray;
            var values = (known ?? new BsonArray()).Concat(groups.Select(g => g.GetValue(field, BsonNull.Value)))
                .Where(v => v.IsString && !string.IsNullOrWhiteSpace(v.AsString))
                .Select(v => v.AsString.Trim()).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            if (values.Length > 0) result[field] = new BsonArray(values);
        }
        return result;
    }

    private static bool Finished(BsonDocument row) => row.GetValue("Status", BsonNull.Value) switch
    {
        BsonArray statuses => !statuses.Contains("running"),
        var status => status != "running"
    };
}
