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

    // 聚合与列表映射仅需结构化计费/任务字段；提前剥离大体积原文、思考、请求体与完整尝试载荷，避免 30 天窗口扫描大 BSON 块。
    public static readonly BsonDocument SummaryPreProjectStage = BsonDocument.Parse("""
        { "$project": {
            "RequestBody": 0,
            "RequestBodyRedacted": 0,
            "ResponseBody": 0,
            "ThinkingText": 0,
            "SystemPromptText": 0,
            "QuestionText": 0,
            "Messages": 0,
            "ToolCalls": 0,
            "RequestHeaders": 0,
            "ResponseHeaders": 0,
            "ImageReferences": 0
        } }
        """);

    public static readonly BsonDocument SummaryWhitelistPreProjectStage = BsonDocument.Parse("""
        { "$project": {
            "_id": 1,
            "Status": 1,
            "DurationMs": 1,
            "InputTokens": 1,
            "OutputTokens": 1,
            "CacheReadInputTokens": 1,
            "CacheCreationInputTokens": 1,
            "CacheCreationCountedInsideInput": 1,
            "TokenUsageSource": 1,
            "ImageSuccessCount": 1,
            "ProviderReportedCost": 1,
            "ProviderCostCurrency": 1,
            "EstimatedCost": 1,
            "EstimatedCostCurrency": 1,
            "EstimatedCostUsd": 1,
            "EstimatedCacheReadCost": 1,
            "CostStatus": 1,
            "CostUnpricedReason": 1,
            "PricePerCall": 1,
            "PriceCurrency": 1,
            "PriceSource": 1,
            "InputPricePerMillion": 1,
            "OutputPricePerMillion": 1,
            "CachedInputPricePerMillion": 1,
            "CacheWritePricePerMillion": 1,
            "ApiBase": 1,
            "Model": 1,
            "Provider": 1,
            "Protocol": 1,
            "RequestType": 1,
            "ExchangeTransformerType": 1,
            "IsStreaming": 1,
            "ServiceTier": 1,
            "IsFallback": 1,
            "GatewayTransport": 1,
            "SourceSystem": 1,
            "IngressProtocol": 1,
            "ModelPolicy": 1,
            "Operation": 1,
            "HttpMethod": 1,
            "Path": 1,
            "IsHealthProbe": 1,
            "ProviderAttempts.ReachedProvider": 1,
            "ProviderAttempts.SpeechBillingResourceId": 1,
            "AnswerText": { "$cond": [
                { "$or": [ { "$eq": ["$RequestType", "tts"] }, { "$eq": ["$RequestType", "asr"] }, { "$ne": ["$IsStreaming", true] } ] },
                "$AnswerText",
                ""
            ] }
        } }
        """);

    // 阶段一分页结构投影：仅读取分组、排序与 token/状态计数所需的极小字段集，完全跳过 AnswerText 与所有计费/正文载荷。
    public static readonly BsonDocument TaskStructurePreProjectStage = BsonDocument.Parse("""
        { "$project": {
            "_id": 1,
            "StartedAt": 1,
            "EndedAt": 1,
            "Status": 1,
            "TenantId": 1,
            "TeamId": 1,
            "UserId": 1,
            "SourceSystem": 1,
            "ClientCode": 1,
            "Environment": 1,
            "ServiceKeyId": 1,
            "RunId": 1,
            "InputTokens": 1,
            "OutputTokens": 1
        } }
        """);

    public static readonly BsonDocument TaskGroupPreProjectStage = BsonDocument.Parse("""
        { "$project": {
            "_id": 1,
            "StartedAt": 1,
            "EndedAt": 1,
            "Status": 1,
            "TenantId": 1,
            "TeamId": 1,
            "UserId": 1,
            "SourceSystem": 1,
            "ClientCode": 1,
            "Environment": 1,
            "ServiceKeyId": 1,
            "RunId": 1,
            "InputTokens": 1,
            "OutputTokens": 1,
            "CacheReadInputTokens": 1,
            "CacheCreationInputTokens": 1,
            "CacheCreationCountedInsideInput": 1,
            "TokenUsageSource": 1,
            "ImageSuccessCount": 1,
            "ProviderReportedCost": 1,
            "ProviderCostCurrency": 1,
            "EstimatedCost": 1,
            "EstimatedCostCurrency": 1,
            "EstimatedCostUsd": 1,
            "EstimatedCacheReadCost": 1,
            "CostStatus": 1,
            "CostUnpricedReason": 1,
            "PricePerCall": 1,
            "PriceCurrency": 1,
            "InputPricePerMillion": 1,
            "OutputPricePerMillion": 1,
            "CachedInputPricePerMillion": 1,
            "CacheWritePricePerMillion": 1,
            "ApiBase": 1,
            "Model": 1,
            "Provider": 1,
            "Protocol": 1,
            "RequestType": 1,
            "ExchangeTransformerType": 1,
            "IsStreaming": 1,
            "ServiceTier": 1,
            "ProviderAttempts.ReachedProvider": 1,
            "ProviderAttempts.SpeechBillingResourceId": 1,
            "AnswerText": { "$cond": [
                { "$or": [ { "$eq": ["$RequestType", "tts"] }, { "$eq": ["$RequestType", "asr"] }, { "$ne": ["$IsStreaming", true] } ] },
                "$AnswerText",
                ""
            ] }
        } }
        """);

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
        // 保留上游回执的原币。估算只认统一投影，不能重新使用已排除的旧金额。
        var normalize = BsonDocument.Parse("""
            {"$addFields":{
              "Actual":{"$convert":{"input":"$ProviderReportedCost","to":"decimal","onError":null,"onNull":null}},
              "Estimate":{"$ifNull":["$DisplaySpend.usd","$DisplaySpend.cny",null]},
              "InputTokens":{"$convert":{"input":"$InputTokens","to":"long","onError":null,"onNull":null}},
              "OutputTokens":{"$convert":{"input":"$OutputTokens","to":"long","onError":null,"onNull":null}}
            }}
            """);
        var recorded = BsonDocument.Parse("""
            {"$addFields":{
              "Amount":{"$ifNull":["$Actual","$Estimate"]},
              "Currency":{"$toUpper":{"$trim":{"input":{"$convert":{
                "input":{"$cond":[{"$ne":["$Actual",null]},
                  "$ProviderCostCurrency",
                  {"$cond":[{"$ne":["$DisplaySpend.usd",null]},"USD",
                    {"$cond":[{"$ne":[{"$ifNull":["$DisplaySpend.cny",null]},null]},"CNY",""]}]}]},
                "to":"string","onError":"","onNull":""
              }}}}},
              "NoUsage":{"$eq":["$DisplaySpend.source","no_usage"]}
            }}
            """);
        var structNormalize = BsonDocument.Parse("""
            {"$addFields":{
              "InputTokens":{"$convert":{"input":"$InputTokens","to":"long","onError":null,"onNull":null}},
              "OutputTokens":{"$convert":{"input":"$OutputTokens","to":"long","onError":null,"onNull":null}}
            }}
            """);
        // 阶段一：仅按极简结构字段在 Mongo 端分组、统计总数并分页，绝不对全时间窗运行重型 GatewaySpend 计价表达式或读取 AnswerText。
        var taskGroup = BsonDocument.Parse("""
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
              "HasOutput":{"$max":{"$ne":["$OutputTokens",null]}}
            }
            """);
        taskGroup["_id"] = new BsonDocument("$cond", new BsonArray { eligible, key, "$_id" });
        taskGroup["IsGrouped"] = new BsonDocument("$max", eligible);
        taskGroup["ScopeKey"] = new BsonDocument("$first", key);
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
            .AppendStage<BsonDocument>(TaskStructurePreProjectStage)
            .AppendStage<BsonDocument>(structNormalize)
            .AppendStage<BsonDocument>(new BsonDocument("$group", taskGroup))
            .AppendStage<BsonDocument>(new BsonDocument("$facet", facet))
            .FirstAsync(ct);
        var rows = result["page"].AsBsonArray.Select(v => v.AsBsonDocument).ToList();
        var data = new LogsListData { Page = page, PageSize = size,
            Total = result["total"].AsBsonArray.FirstOrDefault()?["n"].ToInt64() ?? 0 };
        if (rows.Count == 0) return data;

        // 阶段二：仅对当前页的锚点文档（至多 size 条）与多步任务组（Count > 1）并行补算金额与明细。
        var fb = Builders<BsonDocument>.Filter;
        var ids = fb.In("_id", rows.Select(row => row["Anchor"]));
        var visibleTask = logs.Aggregate()
            .Match(filter & ids)
            .AppendStage<BsonDocument>(SummaryPreProjectStage)
            .WithAmounts()
            .ToListAsync(ct);

        var multiRows = rows.Where(r => r["Count"].ToInt32() > 1 && r["IsGrouped"].ToBoolean()).ToList();
        Task<List<BsonDocument>>? costTask = null;
        if (multiRows.Count > 0)
        {
            var multiScopeFilters = multiRows.Select(r =>
            {
                var scopeDoc = r["ScopeKey"].AsBsonDocument;
                return fb.And(Scope.Select(k => fb.Eq(k, scopeDoc.GetValue(k, BsonNull.Value))));
            });
            var multiFilter = filter & fb.Or(multiScopeFilters);
            var byCurrency = BsonDocument.Parse("""
                {
                  "Cost":{"$sum":"$Amount"},
                  "ProviderCount":{"$sum":{"$cond":[{"$ne":["$Actual",null]},1,0]}},
                  "EstimatedCount":{"$sum":{"$cond":[{"$and":[{"$eq":["$Actual",null]},{"$ne":["$Estimate",null]}]},1,0]}},
                  "NoUsageCount":{"$sum":{"$cond":[{"$and":[{"$eq":["$Amount",null]},"$NoUsage"]},1,0]}}
                }
                """);
            byCurrency["_id"] = new BsonDocument { { "Task", key }, { "Currency", "$Currency" } };
            var regroupCosts = BsonDocument.Parse("""
                {
                  "_id":"$_id.Task",
                  "NoUsageCount":{"$sum":"$NoUsageCount"},
                  "Costs":{"$push":{"Currency":"$_id.Currency","Amount":"$Cost",
                    "ProviderCount":"$ProviderCount","EstimatedCount":"$EstimatedCount"}}
                }
                """);
            costTask = logs.Aggregate(new AggregateOptions { AllowDiskUse = true })
                .Match(multiFilter)
                .AppendStage<BsonDocument>(TaskGroupPreProjectStage)
                .WithAmounts()
                .AppendStage<BsonDocument>(normalize)
                .AppendStage<BsonDocument>(recorded)
                .AppendStage<BsonDocument>(new BsonDocument("$group", byCurrency))
                .AppendStage<BsonDocument>(new BsonDocument("$group", regroupCosts))
                .ToListAsync(ct);
        }

        if (costTask is not null)
            await Task.WhenAll(visibleTask, costTask);
        var visible = await visibleTask;
        var costsByScope = costTask is null
            ? new Dictionary<BsonDocument, BsonDocument>()
            : (await costTask).ToDictionary(c => c["_id"].AsBsonDocument);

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
                var scopeKey = row["ScopeKey"].AsBsonDocument;
                costsByScope.TryGetValue(scopeKey, out var costDoc);
                var costsArray = costDoc?["Costs"].AsBsonArray ?? [];
                var costs = costsArray.Select(v => v.AsBsonDocument)
                    .Where(c => c["ProviderCount"].ToInt32() + c["EstimatedCount"].ToInt32() > 0)
                    .Select(c => new LogTaskCost(c["Currency"].AsString is { Length: > 0 } code ? code : null,
                        c["Amount"].ToDecimal(), c["ProviderCount"].ToInt32(), c["EstimatedCount"].ToInt32()))
                    .OrderBy(c => c.Currency is null).ThenBy(c => c.Currency, StringComparer.Ordinal).ToList();
                var noUsage = costDoc?["NoUsageCount"].ToInt32() ?? 0;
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
