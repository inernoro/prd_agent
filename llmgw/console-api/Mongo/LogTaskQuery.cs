using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Models;

namespace PrdAgent.LlmGw.Mongo;

public static class LogTaskQuery
{
    // AppCallerCode can change between steps. SessionId can span multiple runs.
    private static readonly string[] Scope =
        ["TenantId", "TeamId", "UserId", "SourceSystem", "ClientCode", "Environment", "ServiceKeyId", "RunId"];

    // Resolve the scope from an already authorized row, never from client-supplied tenant/user fields.
    public static async Task<FilterDefinition<BsonDocument>> MembersAsync(
        IMongoCollection<BsonDocument> logs, FilterDefinition<BsonDocument> filter, string anchor, CancellationToken ct)
    {
        var fb = Builders<BsonDocument>.Filter;
        var doc = await logs.Find(filter & fb.Eq("_id", anchor))
            .Project(new BsonDocument(Scope.Select(k => new BsonElement(k, 1))))
            .FirstOrDefaultAsync(ct);
        if (doc is null || doc.AsNullableString("SourceSystem") != "map"
            || string.IsNullOrWhiteSpace(doc.AsNullableString("RunId")))
            return fb.In("_id", Array.Empty<string>());
        return filter & fb.And(Scope.Select(k => fb.Eq(k, doc.GetValue(k, BsonNull.Value))));
    }

    public static async Task<LogsListData> PageAsync(IMongoCollection<BsonDocument> logs,
        FilterDefinition<BsonDocument> filter, int page, int size,
        Func<BsonDocument, LlmLogListItem> map, CancellationToken ct)
    {
        var key = new BsonDocument(Scope.Select(k => new BsonElement(k,
            new BsonDocument("$ifNull", new BsonArray { "$" + k, BsonNull.Value }))));
        var eligible = BsonDocument.Parse("""
            { "$and": [
              { "$eq": ["$SourceSystem", "map"] },
              { "$ne": [{"$trim":{"input":{"$cond":[{"$eq":[{"$type":"$RunId"},"string"]},"$RunId",""]}}}, ""] }
            ] }
            """);
        // Keep the group bounded even for long tasks. Fetch only the current page's
        // representative documents after pagination, never push payloads into an array.
        var group = BsonDocument.Parse("""
            {
              "Anchor":{"$top":{"sortBy":{"StartedAt":1,"_id":1},"output":"$_id"}},
              "Count":{"$sum":1},
              "Start":{"$min":"$StartedAt"},
              "End":{"$max":{"$convert":{"input":"$EndedAt","to":"date","onError":null,"onNull":null}}},
              "Failed":{"$sum":{"$cond":[{"$in":["$Status",["failed","blackhole"]]},1,0]}},
              "Running":{"$sum":{"$cond":[{"$eq":["$Status","running"]},1,0]}},
              "Succeeded":{"$sum":{"$cond":[{"$eq":["$Status","succeeded"]},1,0]}},
              "Tokens":{"$sum":{"$add":["$InputTokens","$OutputTokens"]}},
              "UsageCount":{"$sum":{"$cond":[{"$gt":[{"$add":["$InputTokens","$OutputTokens"]},0]},1,0]}}
            }
            """);
        group["Cost"] = LogCostAggregation.UsdSum();
        group["MissingCost"] = LogCostAggregation.UnpricedCount();
        group["_id"] = new BsonDocument("$cond", new BsonArray { eligible, key, "$_id" });
        var facet = new BsonDocument
        {
            { "total", new BsonArray { new BsonDocument("$count", "n") } },
            { "page", new BsonArray {
                new BsonDocument("$sort", new BsonDocument { { "Start", -1 }, { "Anchor", 1 } }),
                new BsonDocument("$skip", (long)(page - 1) * size),
                new BsonDocument("$limit", size)
            } }
        };
        var result = await logs.Aggregate(new AggregateOptions { AllowDiskUse = true })
            .Match(filter)
            .AppendStage<BsonDocument>(BsonDocument.Parse("""
                {"$addFields":{
                  "EstimatedCostUsd":{"$convert":{"input":"$EstimatedCostUsd","to":"decimal","onError":null,"onNull":null}},
                  "InputTokens":{"$convert":{"input":"$InputTokens","to":"long","onError":0,"onNull":0}},
                  "OutputTokens":{"$convert":{"input":"$OutputTokens","to":"long","onError":0,"onNull":0}}
                }}
                """))
            .AppendStage<BsonDocument>(new BsonDocument("$group", group))
            .AppendStage<BsonDocument>(new BsonDocument("$facet", facet))
            .FirstAsync(ct);
        var rows = result["page"].AsBsonArray.Select(v => v.AsBsonDocument).ToList();
        var data = new LogsListData { Page = page, PageSize = size,
            Total = result["total"].AsBsonArray.FirstOrDefault()?["n"].ToInt64() ?? 0 };
        if (rows.Count == 0) return data;
        var ids = Builders<BsonDocument>.Filter.In("_id", rows.Select(row => row["Anchor"]));
        var docs = (await logs.Find(filter & ids).ToListAsync(ct)).ToDictionary(d => d["_id"]);
        foreach (var row in rows)
        {
            if (!docs.TryGetValue(row["Anchor"], out var doc)) continue;
            var item = map(doc);
            var count = row["Count"].ToInt32();
            if (count > 1)
            {
                var elapsed = row.AsNullableUtcDateTime("End") - row.AsNullableUtcDateTime("Start");
                item.TaskSummary = new LogTaskSummary(count, row["Failed"].ToInt32(),
                    row["Running"].ToInt32(), row["Succeeded"].ToInt32(), row["UsageCount"].ToInt32() > 0 ? row["Tokens"].ToInt64() : null,
                    row.AsNullableDecimal("Cost"), row["MissingCost"].ToInt32(),
                    elapsed?.TotalMilliseconds is >= 0 ? (long)elapsed.Value.TotalMilliseconds : null);
            }
            data.Items.Add(item);
        }
        return data;
    }
}
