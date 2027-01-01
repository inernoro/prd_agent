namespace PrdAgent.Api.Mcp;

public static partial class McpBuiltinTools
{
    private const string PublisherStoreRoute = "/api/open/document-store/publisher/stores/{storeId}";
    internal const string PublisherRetireNodeRoute = PublisherStoreRoute + "/nodes/{sourceId}/retire";

    // 只声明受控操作。路径参数从模板推导，查询和写入参数按接口白名单传递。
    private static McpToolParam Query(string name, string description = "", string type = "string", bool required = false) =>
        new() { Name = name, In = "query", Type = type, Description = description, Required = required };

    private static McpToolParam Field(string name, string description = "", string type = "string", bool required = false, string? items = null) =>
        new() { Name = name, In = "body", Type = type, Description = description, Required = required, ItemsType = items };

    private static McpToolParam Required(string name, string description = "") => Field(name, description, required: true);

    private static McpToolDef Tool(string scope, string name, string description, string method, string path,
        params McpToolParam[] parameters) => new()
    {
        Name = name, Description = description, RequiredScope = scope, Method = method, PathTemplate = path,
        RejectUnknownArguments = true,
        Params = [.. path.Split('/').Where(s => s.StartsWith('{')).Select(s => new McpToolParam
        {
            Name = s.Trim('{', '}'), In = "path", Required = true,
            Description = s == "{token}" ? "当前环境分享链接末段的分享码，不是登录凭据" : "上一步返回的标识",
        }), .. parameters],
    };

    private static IEnumerable<McpToolDef> ExternalTools()
    {
        const string market = "/api/open/marketplace/skills";
        const string marketWrite = McpCapabilityCatalog.ScopeMarketplaceWrite;
        yield return Tool(ScopeMarketplaceRead, "map_market_list_tags", "列出公开技能标签与数量。", "GET", market + "/tags");
        yield return Tool(ScopeMarketplaceRead, "map_market_favorite", "收藏技能。", "POST", market + "/{id}/favorite");
        yield return Tool(ScopeMarketplaceRead, "map_market_unfavorite", "取消收藏技能。", "POST", market + "/{id}/unfavorite");
        yield return Tool(marketWrite, "map_market_get_upload_info", "获取发布技能 ZIP 的短期上传凭证。上传会公开技能，同 slug 默认更新，先确认发布范围。", "GET", market + "/upload-info");
        yield return Tool(marketWrite, "map_market_delete_skill", "仅在用户明确要求时删除本人发布的技能包，不可撤销。", "DELETE", market + "/{id}");

        const string publish = PublisherStoreRoute;
        const string graph = publish + "/tutorial-link-graph";
        yield return Tool(ScopeDocStoreWrite, "map_kb_get_image_upload_info", "获取本人知识库受控发布图片的短期上传凭证。", "GET", publish + "/image-upload-info");
        yield return Tool(ScopeDocStoreWrite, "map_kb_publisher_snapshot", "读取指定发布者的节点快照与并发校验值。", "GET", publish + "/snapshot",
            Query("publisher", required: true));
        yield return Tool(ScopeDocStoreWrite, "map_kb_publisher_put_node", "按发布者和来源标识创建或更新受管节点。更新前先取快照，冲突时重读。", "PUT", publish + "/nodes/{sourceId}",
            Required("publisher"), Required("runId"), Required("kind", "document 或 folder"), Required("title"), Field("summary"),
            Field("parentSourceId"), Required("sourcePath"), Required("sourceSha256"), Required("manifestSha256"), Required("sourceRevision"),
            Field("lastAppliedSha256"), Field("expectedUpdatedAt", "更新时原样传回快照中的 updatedAt"), Field("contentType"),
            Field("content"), Field("tags", type: "array", items: "string"), Field("category"), Field("sortOrder", type: "number"), Field("metadata", type: "object"));
        yield return Tool(ScopeDocStoreWrite, "map_kb_publisher_delete_node", "明确确认删除后，使用快照中的校验值删除指定受管节点。", "DELETE", publish + "/nodes/{sourceId}",
            Query("publisher", required: true), Query("runId", required: true), Query("expectedUpdatedAt", required: true),
            Query("expectedSha256", required: true), Query("expectedMetadataSha256", required: true));
        yield return Tool(ScopeDocStoreWrite, "map_kb_publisher_retire_node", "仅在用户明确确认退役删除后，按最新发布快照校验并删除指定受管节点。发生冲突时停止并重新核对。", "POST", PublisherRetireNodeRoute,
            Required("publisher"), Required("runId"), Required("expectedUpdatedAt", "快照中的 updatedAt"),
            Required("expectedSha256", "快照中的 contentSha256"), Required("expectedMetadataSha256"),
            Required("expectedLastAppliedSha256", "上次发布的正文校验值"));
        yield return Tool(ScopeDocStoreWrite, "map_kb_publisher_set_primary", "设置受管知识库的主文档。", "PUT", publish + "/primary",
            Required("publisher"), Required("sourceId"), Required("expectedStoreUpdatedAt"));
        yield return Tool(ScopeDocStoreWrite, "map_kb_get_link_graph", "读取教程链接图和版本。", "GET", graph, Query("publisher", required: true));
        yield return Tool(ScopeDocStoreWrite, "map_kb_save_link_graph", "保存教程链接图草稿。", "PUT", graph + "/draft",
            Required("publisher"), Field("expectedDraftSha256"), Field("graph", "沿用已读取的图结构", "object", true));
        yield return Tool(ScopeDocStoreWrite, "map_kb_publish_link_graph", "确认后发布指定版本的教程链接图。", "POST", graph + "/publish",
            Required("publisher"), Required("expectedDraftSha256"), Field("expectedPublishedSha256"));
        yield return Tool(ScopeDocStoreWrite, "map_kb_rollback_link_graph", "按版本回滚教程链接图。", "POST", graph + "/rollback",
            Required("publisher"), Required("versionId"), Required("expectedPublishedSha256"));

        const string models = McpCapabilityCatalog.ScopeOpenApi;
        yield return Tool(models, "map_open_api_models", "列出当前客户端可调用的模型。", "GET", "/api/v1/models");
        yield return Tool(models, "map_open_api_usage", "查询当前客户端的模型绑定、配额、用量和有效期。", "GET", "/api/v1/key");
        yield return Tool(models, "map_open_api_chat", "通过 MAP 开放接口请求非流式对话，按模型额度计费。", "POST", "/api/open/models/chat",
            Field("messages", "OpenAI 格式的 role、content 消息列表", "array", true, "object"),
            Field("model"), Field("temperature", type: "number"), Field("max_tokens", type: "integer"), Field("response_format", type: "object"));
        yield return Tool(models, "map_open_api_generate_image", "通过 MAP 开放接口生成一张图片，按模型额度计费。", "POST", "/api/open/models/image",
            Required("prompt"), Field("model"), Field("size"), Field("quality"), Field("response_format"));
    }
}
