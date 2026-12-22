using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Costs;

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
        Func<BsonDocument, LlmLogListItem> map, CancellationToken ct,
        Func<IReadOnlyList<BsonDocument>, Task>? fillCallerNames = null)
    {
        var key = new BsonDocument(Scope.Select(k => new BsonElement(k,
            new BsonDocument("$ifNull", new BsonArray { "$" + k, BsonNull.Value }))));
        var eligible = BsonDocument.Parse("""
            { "$and": [
              { "$eq": ["$SourceSystem", "map"] },
              { "$ne": [{"$trim":{"input":{"$cond":[{"$eq":[{"$type":"$RunId"},"string"]},"$RunId",""]}}}, ""] }
            ] }
            """);
        // Mirror recordedCostAmount on each request. EstimatedCostUsd is a separate
        // budget metric, not the amount displayed on a request or a task.
        var normalize = BsonDocument.Parse("""
            {"$addFields":{
              "Actual":{"$convert":{"input":"$ProviderReportedCost","to":"decimal","onError":null,"onNull":null}},
              "Estimate":{"$ifNull":["$DisplaySpend.usd",{"$convert":{"input":"$EstimatedCost","to":"decimal","onError":null,"onNull":null}}]},
              "InputTokens":{"$convert":{"input":"$InputTokens","to":"long","onError":null,"onNull":null}},
              "OutputTokens":{"$convert":{"input":"$OutputTokens","to":"long","onError":null,"onNull":null}}
            }}
            """);
        var recorded = BsonDocument.Parse("""
            {"$addFields":{
              "Amount":{"$ifNull":["$Actual","$Estimate"]},
              "Currency":{"$toUpper":{"$trim":{"input":{"$convert":{
                "input":{"$cond":[{"$ne":["$Actual",null]},
                  {"$cond":[{"$eq":[{"$ifNull":["$ProviderCostCurrency",""]},""]},"USD","$ProviderCostCurrency"]},
                  {"$cond":[{"$ne":["$DisplaySpend.usd",null]},"USD","$EstimatedCostCurrency"]}]},
                "to":"string","onError":"","onNull":""
              }}}}},
              "NoUsage":{"$or":[
                {"$eq":["$CostStatus","no_usage"]},
                {"$and":[
                  {"$not":[{"$in":["$CostStatus",["priced","unpriced","stale_currency"]]}]},
                  {"$lte":["$InputTokens",0]},{"$lte":["$OutputTokens",0]},
                  {"$lte":[{"$ifNull":["$ImageSuccessCount",0]},0]}
                ]}
              ]}
            }}
            """);
        // First reduce each currency within its authorized task, then regroup before
        // pagination. Never collect an unbounded array of request IDs or payloads.
        var byCurrency = BsonDocument.Parse("""
            {
              "Anchor":{"$top":{"sortBy":{"StartedAt":1,"_id":1},"output":"$_id"}},
              "Count":{"$sum":1},
              "Start":{"$min":"$StartedAt"},
              "End":{"$max":{"$convert":{"input":"$EndedAt","to":"date","onError":null,"onNull":null}}},
              "Failed":{"$sum":{"$cond":[{"$in":["$Status",["failed","blackhole"]]},1,0]}},
              "Running":{"$sum":{"$cond":[{"$eq":["$Status","running"]},1,0]}},
              "Succeeded":{"$sum":{"$cond":[{"$eq":["$Status","succeeded"]},1,0]}},
              "Input":{"$sum":"$InputTokens"},
              "Output":{"$sum":"$OutputTokens"},
              "HasInput":{"$max":{"$ne":["$InputTokens",null]}},
              "HasOutput":{"$max":{"$ne":["$OutputTokens",null]}},
              "Cost":{"$sum":"$Amount"},
              "ProviderCount":{"$sum":{"$cond":[{"$ne":["$Actual",null]},1,0]}},
              "EstimatedCount":{"$sum":{"$cond":[{"$and":[{"$eq":["$Actual",null]},{"$ne":["$Estimate",null]}]},1,0]}},
              "NoUsageCount":{"$sum":{"$cond":[{"$and":[{"$eq":["$Amount",null]},"$NoUsage"]},1,0]}}
            }
            """);
        byCurrency["_id"] = new BsonDocument
        {
            { "Task", new BsonDocument("$cond", new BsonArray { eligible, key, "$_id" }) },
            { "Currency", "$Currency" }
        };
        var group = BsonDocument.Parse("""
            {
              "_id":"$_id.Task",
              "Anchor":{"$top":{"sortBy":{"Start":1,"Anchor":1},"output":"$Anchor"}},
              "Start":{"$min":"$Start"},
              "End":{"$max":"$End"},
              "HasInput":{"$max":"$HasInput"},
              "HasOutput":{"$max":"$HasOutput"},
              "Costs":{"$push":{"Currency":"$_id.Currency","Amount":"$Cost",
                "ProviderCount":"$ProviderCount","EstimatedCount":"$EstimatedCount"}}
            }
            """);
        foreach (var field in new[] { "Count", "Failed", "Running", "Succeeded", "Input", "Output", "NoUsageCount" })
            group[field] = new BsonDocument("$sum", "$" + field);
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
            .Match(filter).WithAmounts()
            .AppendStage<BsonDocument>(normalize)
            .AppendStage<BsonDocument>(recorded)
            .AppendStage<BsonDocument>(new BsonDocument("$group", byCurrency))
            .AppendStage<BsonDocument>(new BsonDocument("$group", group))
            .AppendStage<BsonDocument>(new BsonDocument("$facet", facet))
            .FirstAsync(ct);
        var rows = result["page"].AsBsonArray.Select(v => v.AsBsonDocument).ToList();
        var data = new LogsListData { Page = page, PageSize = size,
            Total = result["total"].AsBsonArray.FirstOrDefault()?["n"].ToInt64() ?? 0 };
        if (rows.Count == 0) return data;
        var ids = Builders<BsonDocument>.Filter.In("_id", rows.Select(row => row["Anchor"]));
        var visible = await logs.Aggregate().Match(filter & ids).WithAmounts().ToListAsync(ct);
        if (fillCallerNames is not null) await fillCallerNames(visible);
        var docs = visible.ToDictionary(d => d["_id"]);
        foreach (var row in rows)
        {
            if (!docs.TryGetValue(row["Anchor"], out var doc)) continue;
            var item = map(doc);
            var count = row["Count"].ToInt32();
            if (count > 1)
            {
                var elapsed = row.AsNullableUtcDateTime("End") - row.AsNullableUtcDateTime("Start");
                var costs = row["Costs"].AsBsonArray.Select(v => v.AsBsonDocument)
                    .Where(c => c["ProviderCount"].ToInt32() + c["EstimatedCount"].ToInt32() > 0)
                    .Select(c => new LogTaskCost(c["Currency"].AsString is { Length: > 0 } code ? code : null,
                        c["Amount"].ToDecimal(), c["ProviderCount"].ToInt32(), c["EstimatedCount"].ToInt32()))
                    .OrderBy(c => c.Currency is null).ThenBy(c => c.Currency, StringComparer.Ordinal).ToList();
                var noUsage = row["NoUsageCount"].ToInt32();
                var missing = count - noUsage - costs.Sum(c => c.ProviderCount + c.EstimatedCount);
                long? input = row["HasInput"].AsBoolean ? row["Input"].ToInt64() : null;
                long? output = row["HasOutput"].AsBoolean ? row["Output"].ToInt64() : null;
                var tokens = input.GetValueOrDefault() + output.GetValueOrDefault();
                item.TaskSummary = new LogTaskSummary(count, row["Failed"].ToInt32(),
                    row["Running"].ToInt32(), row["Succeeded"].ToInt32(), tokens > 0 ? tokens : null,
                    costs.FirstOrDefault(c => c.Currency == "USD")?.Amount, missing,
                    elapsed?.TotalMilliseconds is >= 0 ? (long)elapsed.Value.TotalMilliseconds : null,
                    costs, noUsage, input, output);
            }
            data.Items.Add(item);
        }
        return data;
    }
}
