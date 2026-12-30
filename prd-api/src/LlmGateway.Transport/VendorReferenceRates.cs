using MongoDB.Bson;

namespace PrdAgent.GatewayTransport;

/// <summary>
/// 主流厂商公开参考价（仅在请求记录缺少上游回报金额与请求时价格快照时用于只读补估，
/// 不修改原始凭证、不混算币种、不覆盖人工配置价或协商价）。
///
/// 价格核对日期：2026-12-30
/// - 火山方舟 / 豆包大模型（CNY / 百万 Token，含 [0,32K] / (32K,128K] / (128K,256K] 阶梯）：
///   https://www.volcengine.com/docs/82379/1544106
/// - OpenAI Standard（USD / 百万 Token）：https://developers.openai.com/api/docs/pricing
/// - DeepSeek API（USD / 百万 Token，按标准高峰刊例价保守估算）：https://api-docs.deepseek.com/quick_start/pricing
/// - Anthropic Claude（USD / 百万 Token）：https://www.anthropic.com/pricing
/// - Google Gemini（USD / 百万 Token）：https://ai.google.dev/gemini-api/docs/pricing
/// - 阿里云百炼 / 通义千问（CNY / 百万 Token）：https://help.aliyun.com/zh/model-studio/getting-started/models
/// </summary>
internal static class VendorReferenceRates
{
    public const string AsOf = "2026-12-30";

    private const string VolcHostRegex = @"^https://[a-z0-9.-]+\.volces\.com(:443)?(/|$)";
    private const string OpenAiHostRegex = @"^https://api\.openai\.com(:443)?(/|$)";
    private const string DeepSeekHostRegex = @"^https://api\.deepseek\.com(:443)?(/|$)";
    private const string AnthropicHostRegex = @"^https://api\.anthropic\.com(:443)?(/|$)";
    private const string GoogleHostRegex = @"^https://generativelanguage\.googleapis\.com(:443)?(/|$)";
    private const string DashScopeHostRegex = @"^https://dashscope\.aliyuncs\.com(:443)?(/|$)";

    private sealed record Rate(
        string ModelRegex,
        string Currency,
        string Vendor,
        string HostRegex,
        decimal Input,
        decimal Cached,
        decimal Output,
        decimal? CacheWrite = null,
        decimal? Tier32kIn = null,
        decimal? Tier32kCached = null,
        decimal? Tier32kOut = null,
        decimal? Tier128kIn = null,
        decimal? Tier128kCached = null,
        decimal? Tier128kOut = null);

    private static readonly Rate[] Rates =
    [
        // ── 火山方舟 / 豆包大模型 2.0（CNY / 百万 Token，严格按输入长度分段） ──
        new(@"^(?:(?:volcengine|bytedance|ark)/)?doubao-seed-2-0-(?:pro|code)(?:-[0-9]{6,8})?$",
            "CNY", "火山方舟", VolcHostRegex,
            3.20m, 0.64m, 16.00m,
            Tier32kIn: 4.80m, Tier32kCached: 0.96m, Tier32kOut: 24.00m,
            Tier128kIn: 9.60m, Tier128kCached: 1.92m, Tier128kOut: 48.00m),
        new(@"^(?:(?:volcengine|bytedance|ark)/)?doubao-seed-2-0-lite(?:-[0-9]{6,8})?$",
            "CNY", "火山方舟", VolcHostRegex,
            0.60m, 0.12m, 3.60m,
            Tier32kIn: 0.90m, Tier32kCached: 0.18m, Tier32kOut: 5.40m,
            Tier128kIn: 1.80m, Tier128kCached: 0.36m, Tier128kOut: 10.80m),
        new(@"^(?:(?:volcengine|bytedance|ark)/)?doubao-seed-2-0-mini(?:-[0-9]{6,8})?$",
            "CNY", "火山方舟", VolcHostRegex,
            0.20m, 0.04m, 2.00m,
            Tier32kIn: 0.40m, Tier32kCached: 0.08m, Tier32kOut: 4.00m,
            Tier128kIn: 0.80m, Tier128kCached: 0.16m, Tier128kOut: 8.00m),

        // ── 火山方舟 / 豆包大模型 1.6 与 1.5（CNY / 百万 Token） ──
        new(@"^(?:(?:volcengine|bytedance|ark)/)?doubao-seed-1-6-flash(?:-[0-9]{6,8})?$",
            "CNY", "火山方舟", VolcHostRegex,
            0.15m, 0.03m, 1.50m),
        new(@"^(?:(?:volcengine|bytedance|ark)/)?doubao-seed-1-6(?:-(?:thinking|vision))?(?:-[0-9]{6,8})?$",
            "CNY", "火山方舟", VolcHostRegex,
            0.80m, 0.16m, 8.00m,
            Tier32kIn: 1.20m, Tier32kCached: 0.24m, Tier32kOut: 16.00m,
            Tier128kIn: 2.40m, Tier128kCached: 0.48m, Tier128kOut: 24.00m),
        new(@"^(?:(?:volcengine|bytedance|ark)/)?doubao-1-5-vision-pro(?:-32k)?(?:-[0-9]{6,8})?$",
            "CNY", "火山方舟", VolcHostRegex,
            3.00m, 0.60m, 9.00m),
        new(@"^(?:(?:volcengine|bytedance|ark)/)?doubao-1-5-pro-256k(?:-[0-9]{6,8})?$",
            "CNY", "火山方舟", VolcHostRegex,
            5.00m, 1.00m, 9.00m),
        new(@"^(?:(?:volcengine|bytedance|ark)/)?doubao-1-5-pro(?:-32k)?(?:-[0-9]{6,8})?$",
            "CNY", "火山方舟", VolcHostRegex,
            0.80m, 0.16m, 2.00m),
        new(@"^(?:(?:volcengine|bytedance|ark)/)?doubao-1-5-lite(?:-32k)?(?:-[0-9]{6,8})?$",
            "CNY", "火山方舟", VolcHostRegex,
            0.30m, 0.06m, 0.60m),

        // ── OpenAI 补充型号（USD / 百万 Token，覆盖嵌入、GPT-5/4.1/4o/o3/o4） ──
        new(@"^(?:openai/)?gpt-5-nano(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 0.05m, 0.005m, 0.40m),
        new(@"^(?:openai/)?gpt-5-mini(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 0.25m, 0.025m, 2.00m),
        new(@"^(?:openai/)?gpt-5(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 1.25m, 0.125m, 10.00m),
        new(@"^(?:openai/)?gpt-4\.1-nano(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 0.10m, 0.025m, 0.40m),
        new(@"^(?:openai/)?gpt-4\.1-mini(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 0.40m, 0.10m, 1.60m),
        new(@"^(?:openai/)?gpt-4\.1(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 2.00m, 0.50m, 8.00m),
        new(@"^(?:openai/)?gpt-4o-mini-tts(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 0.60m, 0.60m, 12.00m),
        new(@"^(?:openai/)?gpt-4o-mini(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 0.15m, 0.075m, 0.60m),
        new(@"^(?:openai/)?gpt-4o(?:-[0-9]{4}-[0-9]{2}-[0-9]{2}|-latest)?$",
            "USD", "OpenAI", OpenAiHostRegex, 2.50m, 1.25m, 10.00m),
        new(@"^(?:openai/)?o4-mini(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 1.10m, 0.275m, 4.40m),
        new(@"^(?:openai/)?o3-mini(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 1.10m, 0.55m, 4.40m),
        new(@"^(?:openai/)?o3(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 2.00m, 0.50m, 8.00m),
        new(@"^(?:openai/)?o1-mini(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 1.10m, 0.55m, 4.40m),
        new(@"^(?:openai/)?o1(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?$",
            "USD", "OpenAI", OpenAiHostRegex, 15.00m, 7.50m, 60.00m),
        new(@"^(?:openai/)?text-embedding-3-large$",
            "USD", "OpenAI", OpenAiHostRegex, 0.13m, 0.13m, 0m),
        new(@"^(?:openai/)?text-embedding-3-small$",
            "USD", "OpenAI", OpenAiHostRegex, 0.02m, 0.02m, 0m),
        new(@"^(?:openai/)?text-embedding-ada-002$",
            "USD", "OpenAI", OpenAiHostRegex, 0.10m, 0.10m, 0m),

        // ── DeepSeek（USD / 百万 Token，按高峰标准价估算） ──
        new(@"^(?:deepseek/)?deepseek-v4\.1-flash(?:-[0-9]{4,8})?$",
            "USD", "DeepSeek", DeepSeekHostRegex, 0.30m, 0.006m, 1.20m),
        new(@"^(?:deepseek/)?deepseek-flash(?:-[0-9]{4,8})?$",
            "USD", "DeepSeek", DeepSeekHostRegex, 0.30m, 0.006m, 1.20m),
        new(@"^(?:deepseek/)?deepseek-v4-pro(?:-[0-9]{4,8})?$",
            "USD", "DeepSeek", DeepSeekHostRegex, 1.32m, 0.044m, 3.96m),
        new(@"^(?:deepseek/)?deepseek-(?:reasoner|r1)(?:-[0-9]{4,8})?$",
            "USD", "DeepSeek", DeepSeekHostRegex, 0.55m, 0.14m, 2.19m),
        new(@"^(?:deepseek/)?deepseek-(?:chat|v3)(?:-[0-9]{4,8})?$",
            "USD", "DeepSeek", DeepSeekHostRegex, 0.27m, 0.07m, 1.10m),

        // ── Anthropic Claude（USD / 百万 Token，含官方 5 分钟缓存写入 1.25x 刊例价） ──
        new(@"^(?:anthropic/)?claude-opus-4(?:[.-][0-9]+)?(?:-[0-9]{8})?$",
            "USD", "Anthropic", AnthropicHostRegex, 15.00m, 1.50m, 75.00m, CacheWrite: 18.75m),
        new(@"^(?:anthropic/)?claude-sonnet-4(?:[.-][0-9]+)?(?:-[0-9]{8})?$",
            "USD", "Anthropic", AnthropicHostRegex, 3.00m, 0.30m, 15.00m, CacheWrite: 3.75m),
        new(@"^(?:anthropic/)?claude-haiku-4(?:[.-][0-9]+)?(?:-[0-9]{8})?$",
            "USD", "Anthropic", AnthropicHostRegex, 1.00m, 0.10m, 5.00m, CacheWrite: 1.25m),
        new(@"^(?:anthropic/)?claude-3[.-]7-sonnet(?:-[0-9]{8}|-latest)?$",
            "USD", "Anthropic", AnthropicHostRegex, 3.00m, 0.30m, 15.00m, CacheWrite: 3.75m),
        new(@"^(?:anthropic/)?claude-3[.-]5-sonnet(?:-[0-9]{8}|-latest)?$",
            "USD", "Anthropic", AnthropicHostRegex, 3.00m, 0.30m, 15.00m, CacheWrite: 3.75m),
        new(@"^(?:anthropic/)?claude-3[.-]5-haiku(?:-[0-9]{8}|-latest)?$",
            "USD", "Anthropic", AnthropicHostRegex, 0.80m, 0.08m, 4.00m, CacheWrite: 1.00m),

        // ── Google Gemini（USD / 百万 Token） ──
        new(@"^(?:google/)?gemini-2\.5-pro(?:-[a-z0-9-]+)?$",
            "USD", "Google", GoogleHostRegex, 1.25m, 0.31m, 10.00m),
        new(@"^(?:google/)?gemini-2\.5-flash-lite(?:-[a-z0-9-]+)?$",
            "USD", "Google", GoogleHostRegex, 0.10m, 0.025m, 0.40m),
        new(@"^(?:google/)?gemini-2\.5-flash(?:-[a-z0-9-]+)?$",
            "USD", "Google", GoogleHostRegex, 0.30m, 0.075m, 2.50m),
        new(@"^(?:google/)?gemini-2\.0-flash(?:-[a-z0-9-]+)?$",
            "USD", "Google", GoogleHostRegex, 0.10m, 0.025m, 0.40m),

        // ── 阿里云百炼 / 通义千问（CNY / 百万 Token） ──
        new(@"^(?:qwen/)?qwen-vl-max(?:-[0-9-]+|-latest)?$",
            "CNY", "阿里云百炼", DashScopeHostRegex, 1.60m, 0.32m, 4.00m),
        new(@"^(?:qwen/)?qwen-vl-plus(?:-[0-9-]+|-latest)?$",
            "CNY", "阿里云百炼", DashScopeHostRegex, 0.80m, 0.16m, 2.00m),
        new(@"^(?:qwen/)?qwen-max(?:-[0-9-]+|-latest)?$",
            "CNY", "阿里云百炼", DashScopeHostRegex, 2.40m, 0.48m, 9.60m),
        new(@"^(?:qwen/)?qwen-plus(?:-[0-9-]+|-latest)?$",
            "CNY", "阿里云百炼", DashScopeHostRegex, 0.80m, 0.16m, 2.00m),
        new(@"^(?:qwen/)?qwen-turbo(?:-[0-9-]+|-latest)?$",
            "CNY", "阿里云百炼", DashScopeHostRegex, 0.30m, 0.06m, 0.60m),
    ];

    public static BsonDocument Lookup()
    {
        var modelExpr = BsonDocument.Parse("""
            { "$toLower": { "$trim": { "input": { "$convert": { "input": "$Model", "to": "string", "onError": "", "onNull": "" } } } } }
            """);

        var branches = new BsonArray(Rates.Select(r => new BsonDocument
        {
            {
                "case", new BsonDocument("$regexMatch", new BsonDocument
                {
                    { "input", "$$m" },
                    { "regex", r.ModelRegex }
                })
            },
            {
                "then", new BsonDocument
                {
                    { "currency", r.Currency },
                    { "vendor", r.Vendor },
                    { "hostRegex", r.HostRegex },
                    { "input", r.Input },
                    { "cached", r.Cached },
                    { "write", r.CacheWrite.HasValue ? new BsonDecimal128(r.CacheWrite.Value) : BsonNull.Value },
                    { "output", r.Output },
                    { "t32In", r.Tier32kIn.HasValue ? new BsonDecimal128(r.Tier32kIn.Value) : BsonNull.Value },
                    { "t32Cached", r.Tier32kCached.HasValue ? new BsonDecimal128(r.Tier32kCached.Value) : BsonNull.Value },
                    { "t32Out", r.Tier32kOut.HasValue ? new BsonDecimal128(r.Tier32kOut.Value) : BsonNull.Value },
                    { "t128In", r.Tier128kIn.HasValue ? new BsonDecimal128(r.Tier128kIn.Value) : BsonNull.Value },
                    { "t128Cached", r.Tier128kCached.HasValue ? new BsonDecimal128(r.Tier128kCached.Value) : BsonNull.Value },
                    { "t128Out", r.Tier128kOut.HasValue ? new BsonDecimal128(r.Tier128kOut.Value) : BsonNull.Value },
                }
            }
        }));

        return new BsonDocument("$let", new BsonDocument
        {
            { "vars", new BsonDocument("m", modelExpr) },
            {
                "in", new BsonDocument("$switch", new BsonDocument
                {
                    { "branches", branches },
                    { "default", BsonNull.Value }
                })
            }
        });
    }
}
