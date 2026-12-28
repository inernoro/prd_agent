namespace PrdAgent.Api.Mcp;

public static partial class McpBuiltinTools
{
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

    private static McpToolDef ReadPostTool(string scope, string name, string description, string path,
        params McpToolParam[] parameters) => new()
    {
        Name = name, Description = description, RequiredScope = scope, Method = "POST", PathTemplate = path,
        RejectUnknownArguments = true, WritesData = false,
        Params = [.. path.Split('/').Where(s => s.StartsWith('{')).Select(s => new McpToolParam
        {
            Name = s.Trim('{', '}'), In = "path", Required = true,
            Description = "上一步返回的标识",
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

        const string kbOpen = "/api/open/document-store";
        yield return Tool(ScopeDocStoreRead, "map_kb_protocol_info",
            "查询知识库开放协议（MAP-KBP v1）版本、支持的文件类型、分片尺寸上限、当前账号剩余存储配额，以及环境是否具备 RAG 向量语义检索能力。",
            "GET", kbOpen + "/protocol");
        yield return ReadPostTool(ScopeDocStoreRead, "map_kb_search",
            "在本人可读的知识库内执行安全检索，返回可追溯片段与定位链接。mode 支持 literal（默认，标题/摘要/提取正文全文匹配）、semantic（RAG 向量切片语义检索）和 hybrid（混合检索，向量未就绪时自动回退并明示原因）。",
            kbOpen + "/search",
            Required("query", "检索问题或关键词（1-2000 字）"),
            Field("storeId", "可选：限定单个知识库 ID；省略则检索全部可读通用知识库"),
            Field("mode", "literal（默认）/ semantic / hybrid"),
            Field("limit", "返回条数上限 1-50，默认 10", type: "integer"));
        yield return Tool(ScopeDocStoreWrite, "map_kb_index_entry",
            "仅在用户明确要求时，为本人自有知识库中的指定单篇文档建立或刷新 RAG 向量语义检索索引（单篇最多 64 块，不自动扫描全库）。",
            "POST", kbOpen + "/entries/{entryId}/index");
        yield return Tool(ScopeDocStoreWrite, "map_kb_init_upload",
            "初始化知识库多类型/大文件分片流式上传（支持 PDF/Office/数据表/图片/音视频/压缩归档等）。提供 sha256 且命中本人已存资产时直接秒传完成；否则返回 sessionId、分片大小、30 分钟单会话短期 uploadToken 与 chunkUrlTemplate，按分片 PUT 二进制流后再调用 map_kb_complete_upload。",
            "POST", kbOpen + "/stores/{storeId}/uploads",
            Required("fileName", "原始文件名（含扩展名）"),
            Field("contentType", "MIME 类型，可留空按扩展名推断"),
            Field("totalBytes", "文件总字节数（必填，大于 0）", type: "integer", required: true),
            Field("sha256", "可选：整文件 SHA-256 十六进制摘要，用于同户秒传与定稿强校验"),
            Field("preferredChunkBytes", "可选：期望分片字节数（64KB-16MB，默认 8MB）", type: "integer"),
            Field("parentId", "可选：目标文件夹条目 ID"),
            Field("title", "可选：文档标题，默认取文件名"),
            Field("summary", "可选：一句话摘要"),
            Field("tags", "可选：标签数组", type: "array", items: "string"),
            Field("lineageId", "可选：开放协议稳定血缘标识，非空时按血缘幂等绑定节点"),
            Field("sourcePlatform", "可选：来源平台标识，如 local-workspace / mcp"));
        yield return Tool(ScopeDocStoreRead, "map_kb_get_upload_session",
            "查询知识库大文件分片上传会话的进度、已收分片列表与断点续传的下一个分片序号（nextChunkIndex）。",
            "GET", kbOpen + "/uploads/{sessionId}");
        yield return ReadPostTool(ScopeDocStoreWrite, "map_kb_complete_upload",
            "在全部分片上传完成后触发流式合并、整文件 SHA-256 核验与知识库条目落库（写入额度已在 map_kb_init_upload 计入，本步幂等收尾并返回 entryId 与受控下载地址）。",
            kbOpen + "/uploads/{sessionId}/complete");
        yield return ReadPostTool(ScopeDocStoreRead, "map_kb_sync_diff",
            "按知识库开放协议（MAP-KBP v1）批量提交外部平台或本地目录的血缘指纹清单（lineageId、contentSha256、attachmentSha256 等），一次性计算 skip、create、update_meta_or_content、upload_attachment、conflict 及云端独有血缘，免除盲目全量重传。",
            kbOpen + "/stores/{storeId}/sync-diff",
            Field("sourcePlatform", "可选：来源平台标识"),
            Field("nodes", "血缘节点指纹数组，每项含 lineageId、parentLineageId、kind、title、contentSha256、attachmentSha256、fileSize、baseUpdatedAt", type: "array", required: true, items: "object"));
        yield return Tool(ScopeDocStoreWrite, "map_kb_upsert_node",
            "按开放协议稳定血缘（lineageId，允许含路径斜杠）无损创建或更新目录、Markdown 正文或已上传附件节点，支持 expectedUpdatedAt 冲突保护与默认私有的失败关闭外部权限映射（permissionMapping）。",
            "POST", kbOpen + "/stores/{storeId}/nodes",
            Required("lineageId", "稳定血缘标识（1-512 字，如 docs/arch/overview.md）"),
            Field("parentLineageId", "可选：父文件夹血缘标识"),
            Field("kind", "folder / document（默认）/ asset"),
            Required("title", "节点标题"),
            Field("summary", "可选：摘要"),
            Field("content", "可选：Markdown 正文，上限 20 万字"),
            Field("contentType", "可选：MIME 类型"),
            Field("tags", "可选：标签数组", type: "array", items: "string"),
            Field("attachmentId", "可选：已完成分片上传的本人附件 ID"),
            Field("attachmentSha256", "可选：本人已上传资产的 SHA-256 摘要，直接秒传绑定"),
            Field("sourcePlatform", "可选：来源平台标识"),
            Field("expectedUpdatedAt", "可选：上次同步拿到的 updatedAt 版本令牌"),
            Field("permissionMapping", "可选：外部权限映射对象 {visibility, teamIdentifiers, principalEmails, confirmedPublicExposure}，未命中一律失败关闭保持私有", type: "object"));
        yield return Tool(ScopeDocStoreWrite, "map_kb_create_share",
            "为本人知识库（整库或指定单篇 entryId）创建可控分享链接。accessLevel 支持 authenticated（默认安全档，仅登录可见）、team（仅共享团队可见）与 public（匿名公开，须用户明确授权并传 confirmedPublicExposure=true）；支持设置 4-32 位提取码（accessCode）与禁止下载原始文件（allowDownload=false）。",
            "POST", kbOpen + "/stores/{storeId}/shares",
            Field("entryId", "可选：仅分享单篇文档条目 ID；省略则分享整库"),
            Field("title", "可选：自定义分享标题"),
            Field("description", "可选：分享说明"),
            Field("accessLevel", "authenticated（默认）/ team / public"),
            Field("accessCode", "可选：4-32 位提取码（服务端仅存慢哈希）"),
            Field("allowDownload", "是否允许访客下载原始附件，默认 true；设为 false 仅允许在线阅读正文", type: "boolean"),
            Field("expiresInDays", "0 表示永久，1-365 表示有效天数，默认 7", type: "integer"),
            Field("confirmedPublicExposure", "仅当用户明确要求匿名公开（accessLevel=public）时传 true", type: "boolean"));
        yield return Tool(ScopeDocStoreRead, "map_kb_list_shares",
            "列出本人指定知识库的分享链接、访问门槛、是否设提取码、是否允许下载原件、有效期及当前状态。",
            "GET", kbOpen + "/stores/{storeId}/shares");
        yield return Tool(ScopeDocStoreWrite, "map_kb_revoke_share",
            "立即撤销本人创建的知识库分享链接，所有通过该链接的阅读与原始文件下载通道同步失效（不会删除知识库原文档）。",
            "POST", kbOpen + "/shares/{shareId}/revoke");

        const string publish = "/api/open/document-store/publisher/stores/{storeId}";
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
