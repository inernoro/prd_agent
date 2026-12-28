using PrdAgent.Core.Attributes;

namespace PrdAgent.Core.Models;

/// <summary>
/// 模型能力标记（用于分类/过滤/手动覆盖）
/// </summary>
public class LLMModelCapability
{
    /// <summary>能力类型：vision/embedding/rerank/function_calling/web_search/reasoning/free</summary>
    public string Type { get; set; } = string.Empty;

    /// <summary>来源：llm/user/system</summary>
    public string Source { get; set; } = string.Empty;

    /// <summary>该能力是否启用/命中</summary>
    public bool Value { get; set; }

    /// <summary>是否为用户手动选择（用于覆盖默认判断）</summary>
    public bool? IsUserSelected { get; set; }

    /// <summary>置信度（0-1，可选）</summary>
    public double? Confidence { get; set; }

    /// <summary>更新时间</summary>
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// LLM模型实体
/// </summary>
[AppOwnership(AppNames.Llm, AppNames.LlmDisplay, IsPrimary = true)]
public class LLMModel
{
    /// <summary>模型ID（通过 IIdGenerator 生成）</summary>
    public string Id { get; set; } = string.Empty;
    
    /// <summary>模型显示名称 (如: GPT-5.6 Sol)</summary>
    public string Name { get; set; } = string.Empty;
    
    /// <summary>模型ID/实际调用名 (如: gpt-5.6-sol)</summary>
    public string ModelName { get; set; } = string.Empty;
    
    /// <summary>API地址 (可继承自平台)</summary>
    public string? ApiUrl { get; set; }

    /// <summary>
    /// 调用协议 (可选，下沉到模型级)
    /// - null 表示沿用平台 PlatformType（向后兼容，存量数据均为 null）
    /// - 解析优先级：池条目 Protocol > 模型 Protocol > 平台 PlatformType
    /// </summary>
    public string? Protocol { get; set; }
    
    /// <summary>API密钥 (可继承自平台，加密存储)</summary>
    public string? ApiKeyEncrypted { get; set; }

    /// <summary>绑定的上游额度口袋组 ID（为空时优先用模型专属密钥，否则用所属上游的默认口袋组或平台密钥）。</summary>
    public string? PocketGroupId { get; set; }
    
    /// <summary>关联的平台ID (可选)</summary>
    public string? PlatformId { get; set; }
    
    /// <summary>分组名称 (用于界面分类展示)</summary>
    public string? Group { get; set; }
    
    /// <summary>超时时间毫秒 (默认360000=6分钟)</summary>
    public int Timeout { get; set; } = 360000;
    
    /// <summary>最大重试次数</summary>
    public int MaxRetries { get; set; } = 3;
    
    /// <summary>模型级最大并发数</summary>
    public int MaxConcurrency { get; set; } = 5;

    /// <summary>
    /// 最大输出 Token 数（透传到大模型请求的 max_tokens/MaxTokens）
    /// - null 表示使用服务端默认值（当前为 4096）
    /// </summary>
    public int? MaxTokens { get; set; }
    
    /// <summary>是否启用</summary>
    public bool Enabled { get; set; } = true;
    
    /// <summary>优先级 (数值越小越靠前)</summary>
    public int Priority { get; set; } = 100;
    
    /// <summary>是否为主模型 (全局唯一)</summary>
    public bool IsMain { get; set; } = false;

    /// <summary>是否为意图模型 (全局唯一)</summary>
    public bool IsIntent { get; set; } = false;

    /// <summary>是否为图片识别模型 (全局唯一)</summary>
    public bool IsVision { get; set; } = false;

    /// <summary>是否为图片生成模型 (全局唯一)</summary>
    public bool IsImageGen { get; set; } = false;

    /// <summary>
    /// 模型能力（用于分类/过滤；可被用户覆盖）
    /// - source=llm：来自自动分类
    /// - source=user：来自人工覆盖
    /// </summary>
    public List<LLMModelCapability>? Capabilities { get; set; }

    /// <summary>
    /// 是否启用 Prompt Cache（模型级开关）
    /// - Claude: 启用后使用 anthropic prompt-caching（cache_control + beta header），可返回 cache read/create token 统计
    /// - OpenAI/兼容: 启用表示允许平台自动缓存；关闭时会注入最小 cache-bust 标记以避免命中缓存
    /// </summary>
    public bool? EnablePromptCache { get; set; } = true;
    
    /// <summary>备注</summary>
    public string? Remark { get; set; }
    
    /// <summary>调用次数</summary>
    public long CallCount { get; set; } = 0;
    
    /// <summary>总耗时(毫秒)</summary>
    public long TotalDuration { get; set; } = 0;
    
    /// <summary>成功次数</summary>
    public long SuccessCount { get; set; } = 0;
    
    /// <summary>失败次数</summary>
    public long FailCount { get; set; } = 0;

    // ---- 价格 ----
    //
    // 控制台的模型价格抽屉写的就是 llmgw_models 这几个字段（弱类型 BsonDocument 写入）。
    // 这里补上强类型的对应属性：不补的话读方看不见它们——价格写进去了、读出来是空，
    // 而且不报错（predicate-and-wiring-discipline 形状 2：写读两侧字段没对齐，链路只建一半）。
    //
    // 池退场之前这不成问题：价格挂在池成员上，解析走池成员那条路。改走对外模型线路之后
    // 价格的唯一载体就是这里，读不到就等于每次调用都没有单价——账单、成本统计、预算
    // 全部按「没配价」处理，而日志里一个字都不会说。
    //
    // 字段名与 ModelGroupItem 上那套逐字一致（同一份数据搬了个家），改名会让存量文档读空。

    /// <summary>输入单价（每百万 token）。null 代表没配，不代表免费。</summary>
    public decimal? InputPricePerMillion { get; set; }

    /// <summary>输出单价（每百万 token）。</summary>
    public decimal? OutputPricePerMillion { get; set; }

    /// <summary>缓存命中的输入单价。null 时这部分按 <see cref="InputPricePerMillion"/> 全价算。</summary>
    public decimal? CachedInputPricePerMillion { get; set; }

    /// <summary>缓存写入单价。</summary>
    public decimal? CacheWritePricePerMillion { get; set; }

    /// <summary>按次计价的单价（生图等按张/次计费的模型用它）。</summary>
    public decimal? PricePerCall { get; set; }

    /// <summary>价格币种。缺失时记账侧会判为币种过期，不许靠默认值糊过去。</summary>
    public string? PriceCurrency { get; set; }

    /// <summary>价格来源：人工填的还是从上游抓的。</summary>
    public string? PriceSource { get; set; }

    /// <summary>这个价格是什么时候看到的。</summary>
    public DateTime? PriceObservedAt { get; set; }

    
    /// <summary>创建时间</summary>
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    
    /// <summary>更新时间</summary>
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}
