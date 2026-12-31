using System.Globalization;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.RegularExpressions;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Audits;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Provisioning;

namespace PrdAgent.LlmGw.Pricing;

public sealed record OfficialPriceRule(
    string ModelKey,
    decimal InputPricePerMillion,
    decimal OutputPricePerMillion,
    string Currency,
    string Vendor,
    string SourceLabel,
    string UpdatedAt);

public sealed record CollectorChannelStatusDto(
    string Id,
    string Name,
    string Status,
    bool Available,
    string Summary,
    string? Detail = null,
    int? EntryCount = null,
    string? UpdatedAt = null);

public sealed class CdsRuntimeProviderStatusDto
{
    public bool Configured { get; set; }
    public string? Host { get; set; }
    public string? ProjectId { get; set; }
    public bool Reachable { get; set; }
    public List<CdsRuntimeItemDto> Providers { get; set; } = new();
    public string Summary { get; set; } = string.Empty;
    public string IntegrationHint { get; set; } = string.Empty;
}

public sealed class CdsRuntimeItemDto
{
    public string Id { get; set; } = string.Empty;
    public string? ImplementationStatus { get; set; }
    public bool Selectable { get; set; }
    public string? Reason { get; set; }
}

public sealed class PricingCollectorStatusResponseDto
{
    public int UnpricedModelCount { get; set; }
    public CdsRuntimeProviderStatusDto CdsRuntime { get; set; } = new();
    public List<CollectorChannelStatusDto> Channels { get; set; } = new();
    public List<string> CoveredVendors { get; set; } = new();
    public string CheckedAt { get; set; } = string.Empty;
}

public sealed class AutoPricingProposalDto
{
    public string ModelId { get; set; } = string.Empty;
    public string ModelName { get; set; } = string.Empty;
    public string? DisplayName { get; set; }
    public string? PlatformId { get; set; }
    public string? PlatformName { get; set; }
    public bool IsMapModel { get; set; }
    public decimal InputPricePerMillion { get; set; }
    public decimal OutputPricePerMillion { get; set; }
    public string Currency { get; set; } = "USD";
    public string Source { get; set; } = string.Empty;
    public string SourceLabel { get; set; } = string.Empty;
    public string MatchedKey { get; set; } = string.Empty;
    /// <summary>exact | alias | family_prefix</summary>
    public string MatchKind { get; set; } = "alias";
    public double Confidence { get; set; }
    public string UpdatedAt { get; set; } = string.Empty;
}

public sealed class AutoPricingUnmatchedDto
{
    public string ModelId { get; set; } = string.Empty;
    public string ModelName { get; set; } = string.Empty;
    public string? DisplayName { get; set; }
    public string? PlatformId { get; set; }
    public string? PlatformName { get; set; }
    public string Reason { get; set; } = "未在公开价目与内置官方价目表中命中";
}

public sealed class AutoPricingCollectRequestDto
{
    public bool? PreferOffline { get; set; }
}

public sealed class AutoPricingCollectResponseDto
{
    public int ScannedCount { get; set; }
    public int MatchedCount { get; set; }
    public int UnmatchedCount { get; set; }
    public string ChannelUsed { get; set; } = string.Empty;
    public string OpenRouterStatus { get; set; } = "skipped";
    public int OpenRouterCount { get; set; }
    public bool FallbackUsed { get; set; }
    public string? FallbackReason { get; set; }
    public List<AutoPricingProposalDto> Proposals { get; set; } = new();
    public List<AutoPricingUnmatchedDto> Unmatched { get; set; } = new();
    public string CollectedAt { get; set; } = string.Empty;
}

public sealed class AutoPricingApplyItemDto
{
    public string? ModelId { get; set; }
    public string? ModelName { get; set; }
    public string? PlatformId { get; set; }
    public bool? IsMapModel { get; set; }
    public decimal InputPricePerMillion { get; set; }
    public decimal OutputPricePerMillion { get; set; }
    public string? Currency { get; set; }
    public string? Source { get; set; }
    public string? MatchedKey { get; set; }
}

public sealed class AutoPricingApplyRequestDto
{
    public List<AutoPricingApplyItemDto>? Items { get; set; }
}

public sealed class AutoPricingApplyResultDto
{
    public int UpdatedCount { get; set; }
    public int SkippedCount { get; set; }
    public List<string> UpdatedModelIds { get; set; } = new();
    public string Message { get; set; } = string.Empty;
}

/// <summary>
/// 内置权威官方价目表（含 USD / CNY 币种标识、来源厂商与更新日期）。
/// 长键与精细变体必须排在泛化前缀之前。
/// </summary>
public static class OfficialPricingCatalog
{
    public const string CatalogUpdatedAt = "2026-12";

    public static readonly IReadOnlyList<OfficialPriceRule> Rules =
    [
        // OpenAI (USD)
        new("gpt-6.3-astra", 8.00m, 40.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-6.2-sol", 2.00m, 10.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-6.1-sol", 2.00m, 10.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5.6-sol", 5.00m, 30.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5.4-nano", 0.08m, 0.50m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5.4-mini", 0.30m, 2.20m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5.4", 1.50m, 10.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5.3-codex", 1.75m, 14.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5.2-pro", 21.00m, 168.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5.2", 1.75m, 14.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5.1-codex-mini", 0.25m, 2.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5.1-codex", 1.25m, 10.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5.1", 1.25m, 10.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-5-pro", 15.00m, 120.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-5-nano", 0.05m, 0.40m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-5-mini", 0.25m, 2.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-5", 1.25m, 10.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-4.1-nano", 0.10m, 0.40m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-4.1-mini", 0.40m, 1.60m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-4.1", 2.00m, 8.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-4o-mini-tts", 0.60m, 12.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-4o-mini-transcribe", 1.25m, 5.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-4o-transcribe", 2.50m, 10.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-4o-mini-audio", 0.15m, 0.60m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-4o-audio", 2.50m, 10.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-4o-mini", 0.15m, 0.60m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-4o", 2.50m, 10.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("o4-mini", 1.10m, 4.40m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("o3-pro", 20.00m, 80.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("o3-mini", 1.10m, 4.40m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("o3", 2.00m, 8.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("o1-pro", 150.00m, 600.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("o1-mini", 1.10m, 4.40m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("o1", 15.00m, 60.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("tts-1-hd", 30.00m, 0.00m, "USD", "OpenAI", "OpenAI 官方价目表（估算折算）", "2026-11"),
        new("tts-1", 15.00m, 0.00m, "USD", "OpenAI", "OpenAI 官方价目表（估算折算）", "2026-11"),
        new("whisper-1", 6.00m, 0.00m, "USD", "OpenAI", "OpenAI 官方价目表（估算折算）", "2026-11"),
        new("text-embedding-3-large", 0.13m, 0.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("text-embedding-3-small", 0.02m, 0.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("text-embedding-ada-002", 0.10m, 0.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),
        new("gpt-image-2.6", 8.00m, 30.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-image-2.5", 8.00m, 30.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-image-1.5", 5.00m, 10.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-image-1-mini", 2.00m, 8.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-12"),
        new("gpt-image-1", 10.00m, 40.00m, "USD", "OpenAI", "OpenAI 官方价目表", "2026-11"),

        // Anthropic Claude (USD)
        new("claude-opus-4.5", 5.00m, 25.00m, "USD", "Anthropic", "Anthropic 官方价目表", "2026-12"),
        new("claude-opus-4.1", 15.00m, 75.00m, "USD", "Anthropic", "Anthropic 官方价目表", "2026-11"),
        new("claude-opus-4", 15.00m, 75.00m, "USD", "Anthropic", "Anthropic 官方价目表", "2026-11"),
        new("claude-sonnet-4.5", 3.00m, 15.00m, "USD", "Anthropic", "Anthropic 官方价目表", "2026-12"),
        new("claude-sonnet-4", 3.00m, 15.00m, "USD", "Anthropic", "Anthropic 官方价目表", "2026-11"),
        new("claude-haiku-4.5", 1.00m, 5.00m, "USD", "Anthropic", "Anthropic 官方价目表", "2026-12"),
        new("claude-haiku-4", 1.00m, 5.00m, "USD", "Anthropic", "Anthropic 官方价目表", "2026-11"),
        new("claude-3-7-sonnet", 3.00m, 15.00m, "USD", "Anthropic", "Anthropic 官方价目表", "2026-11"),
        new("claude-3-5-sonnet", 3.00m, 15.00m, "USD", "Anthropic", "Anthropic 官方价目表", "2026-11"),
        new("claude-3-5-haiku", 0.80m, 4.00m, "USD", "Anthropic", "Anthropic 官方价目表", "2026-11"),

        // Google Gemini (USD)
        new("gemini-2.5-pro", 1.25m, 10.00m, "USD", "Google", "Google Gemini 官方价目表", "2026-11"),
        new("gemini-2.5-flash-lite", 0.10m, 0.40m, "USD", "Google", "Google Gemini 官方价目表", "2026-11"),
        new("gemini-2.5-flash", 0.30m, 2.50m, "USD", "Google", "Google Gemini 官方价目表", "2026-11"),
        new("gemini-2.0-flash-lite", 0.075m, 0.30m, "USD", "Google", "Google Gemini 官方价目表", "2026-11"),
        new("gemini-2.0-flash", 0.10m, 0.40m, "USD", "Google", "Google Gemini 官方价目表", "2026-11"),
        new("gemini-2.0-pro", 1.25m, 5.00m, "USD", "Google", "Google Gemini 官方价目表", "2026-11"),

        // DeepSeek (USD)
        new("deepseek-v4.1-flash", 0.30m, 1.20m, "USD", "DeepSeek", "DeepSeek 官方价目表", "2026-12"),
        new("deepseek-v4-pro", 1.32m, 3.96m, "USD", "DeepSeek", "DeepSeek 官方价目表", "2026-12"),
        new("deepseek-reasoner", 0.55m, 2.19m, "USD", "DeepSeek", "DeepSeek 官方价目表", "2026-11"),
        new("deepseek-r1", 0.55m, 2.19m, "USD", "DeepSeek", "DeepSeek 官方价目表", "2026-11"),
        new("deepseek-v3.2", 0.28m, 0.42m, "USD", "DeepSeek", "DeepSeek 官方价目表", "2026-12"),
        new("deepseek-v3", 0.27m, 1.10m, "USD", "DeepSeek", "DeepSeek 官方价目表", "2026-11"),
        new("deepseek-chat", 0.27m, 1.10m, "USD", "DeepSeek", "DeepSeek 官方价目表", "2026-11"),

        // 火山方舟 / 豆包 / Seedance / ASR / TTS (CNY)
        new("doubao-seed-2.0-pro", 3.20m, 16.00m, "CNY", "火山方舟豆包", "火山方舟官方价目表", "2026-12"),
        new("doubao-seed-2.0-code", 3.20m, 16.00m, "CNY", "火山方舟豆包", "火山方舟官方价目表", "2026-12"),
        new("doubao-seed-2.0-lite", 0.60m, 3.60m, "CNY", "火山方舟豆包", "火山方舟官方价目表", "2026-12"),
        new("doubao-seed-2.0-mini", 0.20m, 2.00m, "CNY", "火山方舟豆包", "火山方舟官方价目表", "2026-12"),
        new("doubao-seed-1.6-flash", 0.15m, 1.50m, "CNY", "火山方舟豆包", "火山方舟官方价目表", "2026-11"),
        new("doubao-seed-1.6", 0.80m, 8.00m, "CNY", "火山方舟豆包", "火山方舟官方价目表", "2026-11"),
        new("doubao-1.5-vision-pro", 3.00m, 9.00m, "CNY", "火山方舟豆包", "火山方舟官方价目表", "2026-11"),
        new("doubao-1.5-pro", 0.80m, 2.00m, "CNY", "火山方舟豆包", "火山方舟官方价目表", "2026-11"),
        new("doubao-1.5-lite", 0.30m, 0.60m, "CNY", "火山方舟豆包", "火山方舟官方价目表", "2026-11"),
        new("doubao-seedance", 10.00m, 46.00m, "CNY", "火山方舟豆包", "火山方舟 Seedance 官方参考价", "2026-12"),
        new("doubao-seed-tts", 6.00m, 12.00m, "CNY", "火山方舟豆包", "火山方舟语音合成官方参考价", "2026-12"),
        new("doubao-tts", 6.00m, 12.00m, "CNY", "火山方舟豆包", "火山方舟语音合成官方参考价", "2026-12"),
        new("doubao-asr", 4.50m, 0.00m, "CNY", "火山方舟豆包", "火山方舟语音识别官方参考价", "2026-12"),

        // 智谱 GLM (CNY)
        new("glm-4.5-flash", 0.00m, 0.00m, "CNY", "智谱 GLM", "智谱开放平台官方价目表", "2026-11"),
        new("glm-4.5-air", 0.80m, 2.00m, "CNY", "智谱 GLM", "智谱开放平台官方价目表", "2026-11"),
        new("glm-4.5", 2.00m, 8.00m, "CNY", "智谱 GLM", "智谱开放平台官方价目表", "2026-11"),
        new("glm-4-plus", 5.00m, 5.00m, "CNY", "智谱 GLM", "智谱开放平台官方价目表", "2026-11"),
        new("glm-4-air", 0.50m, 0.50m, "CNY", "智谱 GLM", "智谱开放平台官方价目表", "2026-11"),
        new("glm-4-flash", 0.10m, 0.10m, "CNY", "智谱 GLM", "智谱开放平台官方价目表", "2026-11"),
        new("glm-z1-air", 0.50m, 0.50m, "CNY", "智谱 GLM", "智谱开放平台官方价目表", "2026-11"),

        // 通义千问 / 阿里云百炼 (CNY)
        new("qwen3-max", 2.50m, 10.00m, "CNY", "通义千问", "阿里云百炼官方价目表", "2026-12"),
        new("qwen3-coder-plus", 4.00m, 16.00m, "CNY", "通义千问", "阿里云百炼官方价目表", "2026-12"),
        new("qwen3-plus", 0.80m, 2.00m, "CNY", "通义千问", "阿里云百炼官方价目表", "2026-12"),
        new("qwen3-flash", 0.15m, 1.50m, "CNY", "通义千问", "阿里云百炼官方价目表", "2026-12"),
        new("qwen-vl-max", 1.60m, 4.00m, "CNY", "通义千问", "阿里云百炼官方价目表", "2026-11"),
        new("qwen-vl-plus", 0.80m, 2.00m, "CNY", "通义千问", "阿里云百炼官方价目表", "2026-11"),
        new("qwen-max", 2.40m, 9.60m, "CNY", "通义千问", "阿里云百炼官方价目表", "2026-11"),
        new("qwen-plus", 0.80m, 2.00m, "CNY", "通义千问", "阿里云百炼官方价目表", "2026-11"),
        new("qwen-turbo", 0.30m, 0.60m, "CNY", "通义千问", "阿里云百炼官方价目表", "2026-11"),
        new("qwen-long", 0.50m, 2.00m, "CNY", "通义千问", "阿里云百炼官方价目表", "2026-11"),

        // Moonshot / Kimi (CNY)
        new("kimi-k2", 4.00m, 16.00m, "CNY", "Moonshot", "Moonshot 官方价目表", "2026-12"),
        new("moonshot-v1-128k", 60.00m, 60.00m, "CNY", "Moonshot", "Moonshot 官方价目表", "2026-11"),
        new("moonshot-v1-32k", 24.00m, 24.00m, "CNY", "Moonshot", "Moonshot 官方价目表", "2026-11"),
        new("moonshot-v1-8k", 12.00m, 12.00m, "CNY", "Moonshot", "Moonshot 官方价目表", "2026-11"),
    ];

    public static IReadOnlyList<string> Vendors { get; } = Rules
        .Select(r => r.Vendor)
        .Distinct(StringComparer.Ordinal)
        .ToList();
}

public sealed record PriceMatchResult(
    decimal InputPricePerMillion,
    decimal OutputPricePerMillion,
    string Currency,
    string Source,
    string SourceLabel,
    string MatchedKey,
    string MatchKind,
    double Confidence,
    string UpdatedAt);

public sealed record OpenRouterPriceEntry(
    string ModelId,
    decimal InputUsdPerMillion,
    decimal OutputUsdPerMillion);

public static class AutoPricingMatcher
{
    private static readonly Regex TrailingDateSnapshot = new(
        @"-(?:20\d{2}-\d{2}-\d{2}|20\d{6}|2[456]\d{4}|latest|preview|exp)$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex VersionDotRegex = new(
        @"(?<=\d)\.(?=\d)",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex VariantColonSuffix = new(
        @":(free|extended|thinking|exacto|nitro|online)$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    public static string StripProviderPrefix(string raw)
    {
        var clean = raw.Trim().ToLowerInvariant();
        var slash = clean.LastIndexOf('/');
        if (slash >= 0 && slash < clean.Length - 1)
            clean = clean[(slash + 1)..];
        return VariantColonSuffix.Replace(clean, string.Empty);
    }

    public static string NormalizeAlias(string raw)
    {
        var stripped = StripProviderPrefix(raw);
        stripped = stripped.Replace('_', '-');
        var prev = stripped;
        for (var i = 0; i < 3; i++)
        {
            var next = TrailingDateSnapshot.Replace(prev, string.Empty);
            if (next == prev) break;
            prev = next;
        }
        return VersionDotRegex.Replace(prev, "-");
    }

    public static PriceMatchResult? Match(
        string? rawModelName,
        IReadOnlyDictionary<string, OpenRouterPriceEntry>? openRouterByRaw = null,
        IReadOnlyDictionary<string, OpenRouterPriceEntry>? openRouterByAlias = null)
    {
        if (string.IsNullOrWhiteSpace(rawModelName)) return null;

        var rawLower = rawModelName.Trim().ToLowerInvariant();
        var stripped = StripProviderPrefix(rawLower);
        var alias = NormalizeAlias(rawLower);
        var builtinByExact = new Dictionary<string, OfficialPriceRule>(StringComparer.Ordinal);
        var builtinByAlias = new Dictionary<string, OfficialPriceRule>(StringComparer.Ordinal);
        foreach (var r in OfficialPricingCatalog.Rules)
        {
            builtinByExact.TryAdd(StripProviderPrefix(r.ModelKey), r);
            builtinByAlias.TryAdd(NormalizeAlias(r.ModelKey), r);
        }

        // 1. OpenRouter 实时价目精确匹配（完整 id 或剥离厂商前缀后精确命中）
        if (openRouterByRaw is not null)
        {
            if (openRouterByRaw.TryGetValue(rawLower, out var orExact))
            {
                return new PriceMatchResult(
                    orExact.InputUsdPerMillion,
                    orExact.OutputUsdPerMillion,
                    "USD",
                    "openrouter_public_catalog",
                    "OpenRouter 公开价目（实时）",
                    orExact.ModelId,
                    "exact",
                    1.0,
                    DateTime.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture));
            }
            if (openRouterByRaw.TryGetValue(stripped, out var orStripped))
            {
                return new PriceMatchResult(
                    orStripped.InputUsdPerMillion,
                    orStripped.OutputUsdPerMillion,
                    "USD",
                    "openrouter_public_catalog",
                    "OpenRouter 公开价目（实时）",
                    orStripped.ModelId,
                    "alias",
                    0.94,
                    DateTime.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture));
            }
        }

        // 2. 内置官方价目精确匹配（避免 OpenRouter 代理加价覆盖国内模型原币 CNY 官方价）
        if (builtinByExact.TryGetValue(stripped, out var bExact))
        {
            return new PriceMatchResult(
                bExact.InputPricePerMillion,
                bExact.OutputPricePerMillion,
                bExact.Currency,
                $"official_builtin:{bExact.Vendor}",
                bExact.SourceLabel,
                bExact.ModelKey,
                "exact",
                1.0,
                bExact.UpdatedAt);
        }

        // 3. 内置官方价目规范化别名匹配（如 gpt-5.4-nano-2026-03-17 -> gpt-5.4-nano）
        if (builtinByAlias.TryGetValue(alias, out var bAlias))
        {
            return new PriceMatchResult(
                bAlias.InputPricePerMillion,
                bAlias.OutputPricePerMillion,
                bAlias.Currency,
                $"official_builtin:{bAlias.Vendor}",
                bAlias.SourceLabel,
                bAlias.ModelKey,
                "alias",
                0.91,
                bAlias.UpdatedAt);
        }

        // 4. OpenRouter 规范化别名匹配
        if (openRouterByAlias is not null && openRouterByAlias.TryGetValue(alias, out var orAlias))
        {
            return new PriceMatchResult(
                orAlias.InputUsdPerMillion,
                orAlias.OutputUsdPerMillion,
                "USD",
                "openrouter_public_catalog",
                "OpenRouter 公开价目（别名）",
                orAlias.ModelId,
                "alias",
                0.86,
                DateTime.UtcNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture));
        }

        // 5. 内置官方价目边界安全前缀匹配（例如 doubao-seed-2-0-pro-250415 -> doubao-seed-2.0-pro）
        OfficialPriceRule? bestRule = null;
        var bestLen = 0;
        foreach (var rule in OfficialPricingCatalog.Rules)
        {
            var ruleAlias = NormalizeAlias(rule.ModelKey);
            if (ruleAlias.Length <= bestLen) continue;
            if (alias.StartsWith(ruleAlias, StringComparison.Ordinal)
                && (alias.Length == ruleAlias.Length || alias[ruleAlias.Length] is '-' or '.' or '_'))
            {
                bestRule = rule;
                bestLen = ruleAlias.Length;
            }
        }

        if (bestRule is not null)
        {
            return new PriceMatchResult(
                bestRule.InputPricePerMillion,
                bestRule.OutputPricePerMillion,
                bestRule.Currency,
                $"official_builtin:{bestRule.Vendor}",
                bestRule.SourceLabel,
                bestRule.ModelKey,
                "family_prefix",
                0.76,
                bestRule.UpdatedAt);
        }

        return null;
    }

    public static (Dictionary<string, OpenRouterPriceEntry> ByRaw, Dictionary<string, OpenRouterPriceEntry> ByAlias)
        ParseOpenRouterCatalogJson(string json)
    {
        var byRaw = new Dictionary<string, OpenRouterPriceEntry>(StringComparer.OrdinalIgnoreCase);
        var byAlias = new Dictionary<string, OpenRouterPriceEntry>(StringComparer.OrdinalIgnoreCase);

        using var doc = JsonDocument.Parse(json);
        if (!doc.RootElement.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Array)
            return (byRaw, byAlias);

        foreach (var item in data.EnumerateArray())
        {
            if (!item.TryGetProperty("id", out var idEl) || idEl.ValueKind != JsonValueKind.String)
                continue;
            var modelId = idEl.GetString()?.Trim();
            if (string.IsNullOrWhiteSpace(modelId)) continue;
            if (!item.TryGetProperty("pricing", out var pricing) || pricing.ValueKind != JsonValueKind.Object)
                continue;

            var promptUsd = ParsePerTokenToPerMillion(pricing, "prompt");
            var completionUsd = ParsePerTokenToPerMillion(pricing, "completion");
            if (promptUsd is null || completionUsd is null) continue;
            if (promptUsd < 0 || completionUsd < 0) continue;

            var entry = new OpenRouterPriceEntry(modelId, promptUsd.Value, completionUsd.Value);
            var rawLower = modelId.ToLowerInvariant();
            byRaw.TryAdd(rawLower, entry);
            byRaw.TryAdd(StripProviderPrefix(rawLower), entry);
            byAlias.TryAdd(NormalizeAlias(rawLower), entry);
        }

        return (byRaw, byAlias);
    }

    private static decimal? ParsePerTokenToPerMillion(JsonElement pricing, string field)
    {
        if (!pricing.TryGetProperty(field, out var el)) return null;
        string? raw = el.ValueKind switch
        {
            JsonValueKind.String => el.GetString(),
            JsonValueKind.Number => el.GetRawText(),
            _ => null,
        };
        if (string.IsNullOrWhiteSpace(raw)) return null;
        if (!decimal.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var perToken))
            return null;
        if (perToken < 0) return null;
        return Math.Round(perToken * 1_000_000m, 6, MidpointRounding.AwayFromZero);
    }
}

/// <summary>
/// 自动采集补价引擎 + CDS 云端 Codex/Agent 运行时探测端点。
/// </summary>
public static class AutoPricingCollectorEndpoints
{
    private static readonly HttpClient SharedHttp = new() { Timeout = TimeSpan.FromSeconds(5) };
    private static readonly SemaphoreSlim CacheLock = new(1, 1);
    private static (DateTime FetchedAtUtc, Dictionary<string, OpenRouterPriceEntry> ByRaw, Dictionary<string, OpenRouterPriceEntry> ByAlias)? _openRouterCache;

    public static void MapAutoPricingCollectorEndpoints(
        this WebApplication app,
        IMongoDatabase gatewayDatabase,
        IMongoDatabase mapDatabase,
        IConfiguration config,
        JsonSerializerOptions jsonOptions,
        string internalTenantId)
    {
        app.MapGet("/gw/models/pricing/collector-status", async (HttpContext http) =>
        {
            var access = TenantAccess.GetRequired(http);
            var result = await BuildCollectorStatusAsync(
                gatewayDatabase, mapDatabase, config, access.TenantId, internalTenantId, http.RequestAborted);
            return Results.Json(ApiEnvelope<PricingCollectorStatusResponseDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("UsageRead");

        app.MapPost("/gw/models/pricing/auto-collect", async (HttpContext http) =>
        {
            var access = TenantAccess.GetRequired(http);
            var req = await ReadJsonAsync<AutoPricingCollectRequestDto>(http, jsonOptions);
            var result = await CollectMissingPricingAsync(
                gatewayDatabase, mapDatabase, access.TenantId, internalTenantId,
                preferOffline: req?.PreferOffline ?? false, http.RequestAborted);
            return Results.Json(ApiEnvelope<AutoPricingCollectResponseDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("ConfigWrite");

        app.MapPost("/gw/models/pricing/auto-apply", async (HttpContext http) =>
        {
            var access = TenantAccess.GetRequired(http);
            var req = await ReadJsonAsync<AutoPricingApplyRequestDto>(http, jsonOptions);
            if (req?.Items is null || req.Items.Count == 0)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_INPUT", "请至少勾选一条需要应用的补价提案。"),
                    jsonOptions,
                    statusCode: 400);
            }
            if (req.Items.Count > 300)
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("TOO_MANY_ITEMS", "单次最多批量应用 300 条补价提案。"),
                    jsonOptions,
                    statusCode: 400);
            }

            var result = await ApplyProposalsAsync(
                gatewayDatabase, mapDatabase, access.TenantId, internalTenantId,
                access.UserId, access.Username,
                http.Connection.RemoteIpAddress?.ToString(),
                http.Request.Headers.UserAgent.ToString(),
                req.Items, http.RequestAborted);
            return Results.Json(ApiEnvelope<AutoPricingApplyResultDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("ConfigWrite");
    }

    public static async Task<PricingCollectorStatusResponseDto> BuildCollectorStatusAsync(
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        IConfiguration config,
        string tenantId,
        string internalTenantId,
        CancellationToken ct)
    {
        var unpricedModels = await LoadUnpricedModelsAsync(gatewayDb, mapDb, tenantId, internalTenantId, ct);
        var cdsStatus = await ProbeCdsRuntimeProvidersAsync(config, ct);
        var (orOk, orCount, orUpdatedAt, orNote) = await ProbeOpenRouterStatusAsync(ct);

        var channels = new List<CollectorChannelStatusDto>
        {
            new(
                Id: "cds_codex_agent",
                Name: "CDS 云端 Codex / Agent 调度",
                Status: cdsStatus.Reachable && cdsStatus.Providers.Any(p => p.Selectable) ? "ready" : "unavailable",
                Available: cdsStatus.Reachable && cdsStatus.Providers.Any(p => p.Selectable),
                Summary: cdsStatus.Summary,
                Detail: cdsStatus.IntegrationHint,
                EntryCount: cdsStatus.Providers.Count,
                UpdatedAt: DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture)),
            new(
                Id: "openrouter_public_catalog",
                Name: "OpenRouter 公开价目源（免密钥）",
                Status: orOk ? "ready" : "degraded",
                Available: orOk,
                Summary: orOk
                    ? $"在线可用，已缓存 {orCount} 个公开模型实时单价（USD）"
                    : $"当前不可达，已优雅降级至内置官方价目表（{orNote}）",
                Detail: "接口地址：https://openrouter.ai/api/v1/models（仅拉取公开价目，不发送任何密钥或业务内容）",
                EntryCount: orCount,
                UpdatedAt: orUpdatedAt),
            new(
                Id: "official_builtin",
                Name: "内置权威官方价目表",
                Status: "ready",
                Available: true,
                Summary: $"本地常驻可用，收录 {OfficialPricingCatalog.Rules.Count} 条规则，覆盖 {OfficialPricingCatalog.Vendors.Count} 家主流厂商",
                Detail: "每条规则携带币种（USD / CNY）、厂商来源与更新日期；支持快照日期与别名规范化匹配。",
                EntryCount: OfficialPricingCatalog.Rules.Count,
                UpdatedAt: OfficialPricingCatalog.CatalogUpdatedAt),
        };

        return new PricingCollectorStatusResponseDto
        {
            UnpricedModelCount = unpricedModels.Count,
            CdsRuntime = cdsStatus,
            Channels = channels,
            CoveredVendors = OfficialPricingCatalog.Vendors.ToList(),
            CheckedAt = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
        };
    }

    public static async Task<AutoPricingCollectResponseDto> CollectMissingPricingAsync(
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        string tenantId,
        string internalTenantId,
        bool preferOffline,
        CancellationToken ct)
    {
        var unpriced = await LoadUnpricedModelsAsync(gatewayDb, mapDb, tenantId, internalTenantId, ct);

        Dictionary<string, OpenRouterPriceEntry>? orByRaw = null;
        Dictionary<string, OpenRouterPriceEntry>? orByAlias = null;
        var orStatus = "skipped";
        var orCount = 0;
        var fallbackUsed = false;
        string? fallbackReason = null;

        if (!preferOffline)
        {
            var fetched = await FetchOpenRouterCatalogAsync(ct);
            if (fetched.Ok)
            {
                orByRaw = fetched.ByRaw;
                orByAlias = fetched.ByAlias;
                orStatus = "ready";
                orCount = fetched.ByRaw.Count;
            }
            else
            {
                orStatus = "offline";
                fallbackUsed = true;
                fallbackReason = fetched.Error;
            }
        }
        else
        {
            fallbackUsed = true;
            fallbackReason = "已指定离线模式，直接使用内置权威官方价目表";
        }

        var proposals = new List<AutoPricingProposalDto>();
        var unmatched = new List<AutoPricingUnmatchedDto>();

        foreach (var item in unpriced)
        {
            var match = AutoPricingMatcher.Match(item.ModelName, orByRaw, orByAlias)
                        ?? AutoPricingMatcher.Match(item.DisplayName, orByRaw, orByAlias);
            if (match is null)
            {
                unmatched.Add(new AutoPricingUnmatchedDto
                {
                    ModelId = item.Id,
                    ModelName = item.ModelName,
                    DisplayName = item.DisplayName,
                    PlatformId = item.PlatformId,
                    PlatformName = item.PlatformName,
                    Reason = "未在 OpenRouter 公开价目或内置官方价目表中命中，需人工填写单价",
                });
                continue;
            }

            proposals.Add(new AutoPricingProposalDto
            {
                ModelId = item.Id,
                ModelName = item.ModelName,
                DisplayName = item.DisplayName,
                PlatformId = item.PlatformId,
                PlatformName = item.PlatformName,
                IsMapModel = item.IsMapModel,
                InputPricePerMillion = match.InputPricePerMillion,
                OutputPricePerMillion = match.OutputPricePerMillion,
                Currency = match.Currency,
                Source = match.Source,
                SourceLabel = match.SourceLabel,
                MatchedKey = match.MatchedKey,
                MatchKind = match.MatchKind,
                Confidence = match.Confidence,
                UpdatedAt = match.UpdatedAt,
            });
        }

        proposals.Sort((a, b) =>
        {
            var c = b.Confidence.CompareTo(a.Confidence);
            if (c != 0) return c;
            return string.CompareOrdinal(a.ModelName, b.ModelName);
        });

        var usedOpenRouter = proposals.Any(p => p.Source == "openrouter_public_catalog");
        var channelUsed = usedOpenRouter
            ? "openrouter_public_catalog+official_builtin"
            : "official_builtin";

        return new AutoPricingCollectResponseDto
        {
            ScannedCount = unpriced.Count,
            MatchedCount = proposals.Count,
            UnmatchedCount = unmatched.Count,
            ChannelUsed = channelUsed,
            OpenRouterStatus = orStatus,
            OpenRouterCount = orCount,
            FallbackUsed = fallbackUsed,
            FallbackReason = fallbackReason,
            Proposals = proposals,
            Unmatched = unmatched,
            CollectedAt = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
        };
    }

    public static async Task<AutoPricingApplyResultDto> ApplyProposalsAsync(
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        string tenantId,
        string internalTenantId,
        string? actorUserId,
        string? actorUsername,
        string? remoteIp,
        string? userAgent,
        List<AutoPricingApplyItemDto> items,
        CancellationToken ct)
    {
        var isInternal = string.Equals(tenantId, internalTenantId, StringComparison.Ordinal);
        var gwModelsCol = gatewayDb.GetCollection<BsonDocument>("llmgw_models");
        var mapModelsCol = mapDb.GetCollection<BsonDocument>("llmmodels");
        var auditsCol = gatewayDb.GetCollection<BsonDocument>("llmgw_operation_audits");
        var fb = Builders<BsonDocument>.Filter;
        var now = AuditHashChain.NormalizeToMillisecondUtc(DateTime.UtcNow);

        var updatedIds = new List<string>();
        var skipped = 0;

        foreach (var item in items)
        {
            if (item.InputPricePerMillion < 0 || item.OutputPricePerMillion < 0
                || item.InputPricePerMillion > 100_000m || item.OutputPricePerMillion > 100_000m)
            {
                skipped++;
                continue;
            }

            var currency = PricingPolicy.NormalizeCurrency(item.Currency) ?? "USD";
            var modelId = item.ModelId?.Trim();
            BsonDocument? targetDoc = null;
            var targetIsMap = false;

            if (!string.IsNullOrWhiteSpace(modelId))
            {
                targetDoc = await gwModelsCol.Find(fb.And(fb.Eq("TenantId", tenantId), fb.Eq("_id", modelId)))
                    .FirstOrDefaultAsync(ct);
                if (targetDoc is null && isInternal)
                {
                    targetDoc = await mapModelsCol.Find(fb.Eq("_id", modelId)).FirstOrDefaultAsync(ct);
                    if (targetDoc is not null) targetIsMap = true;
                }
            }
            else if (!string.IsNullOrWhiteSpace(item.ModelName))
            {
                var nameFilter = !string.IsNullOrWhiteSpace(item.PlatformId)
                    ? fb.And(fb.Eq("TenantId", tenantId), fb.Eq("PlatformId", item.PlatformId.Trim()), fb.Eq("ModelName", item.ModelName.Trim()))
                    : fb.And(fb.Eq("TenantId", tenantId), fb.Eq("ModelName", item.ModelName.Trim()));
                var matches = await gwModelsCol.Find(nameFilter).Limit(2).ToListAsync(ct);
                if (matches.Count == 1) targetDoc = matches[0];
            }

            if (targetDoc is null)
            {
                skipped++;
                continue;
            }

            if (PricingPolicy.HasAnyPrice(
                targetDoc.AsNullableDecimal("InputPricePerMillion"),
                targetDoc.AsNullableDecimal("OutputPricePerMillion"),
                targetDoc.AsNullableDecimal("PricePerCall")))
            {
                skipped++;
                continue;
            }

            var targetId = targetDoc.GetStringOrEmpty("_id");
            var priceSource = string.Equals(item.Source, "openrouter_public_catalog", StringComparison.OrdinalIgnoreCase)
                ? PricingPolicy.SourceUpstream
                : PricingPolicy.SourceAdmin;

            var upd = Builders<BsonDocument>.Update
                .Set("InputPricePerMillion", new BsonDecimal128(item.InputPricePerMillion))
                .Set("OutputPricePerMillion", new BsonDecimal128(item.OutputPricePerMillion))
                .Set("PriceCurrency", currency)
                .Set("PriceSource", priceSource)
                .Set("PriceDetailSource", item.Source ?? "official_builtin")
                .Set("PriceMatchedKey", item.MatchedKey ?? item.ModelName ?? targetId)
                .Set("PriceObservedAt", now)
                .Set("PriceUpdatedBy", actorUsername ?? "system")
                .Set("UpdatedAt", now);

            if (targetIsMap)
            {
                await mapModelsCol.UpdateOneAsync(fb.Eq("_id", targetId), upd, cancellationToken: ct);
            }
            else
            {
                await gwModelsCol.UpdateOneAsync(fb.And(fb.Eq("TenantId", tenantId), fb.Eq("_id", targetId)), upd, cancellationToken: ct);
            }

            updatedIds.Add(targetId);
        }

        await AuditHashChain.WriteChainedAuditAsync(
            auditsCol,
            tenantId,
            teamId: null,
            action: "pricing.auto_apply",
            targetType: "llmgw_models",
            targetId: tenantId,
            targetName: "自动采集批量补价",
            actorUserId: actorUserId,
            actorUsername: actorUsername,
            success: updatedIds.Count > 0 || skipped == 0,
            reason: $"应用 {updatedIds.Count} 条，跳过 {skipped} 条",
            changes: new BsonDocument
            {
                { "updatedCount", updatedIds.Count },
                { "skippedCount", skipped },
                { "updatedModelIds", new BsonArray(updatedIds.Take(100)) },
            },
            remoteIp: remoteIp,
            userAgent: userAgent,
            ct: ct);

        return new AutoPricingApplyResultDto
        {
            UpdatedCount = updatedIds.Count,
            SkippedCount = skipped,
            UpdatedModelIds = updatedIds,
            Message = updatedIds.Count > 0
                ? $"已应用 {updatedIds.Count} 个模型的采集单价（跳过 {skipped} 个已有单价或不可匹配项），已写入不可篡改审计链。"
                : $"未写入任何新单价（跳过 {skipped} 个已有单价或无效项）。",
        };
    }

    private sealed record UnpricedModelRow(
        string Id,
        string ModelName,
        string? DisplayName,
        string? PlatformId,
        string? PlatformName,
        bool IsMapModel);

    private static async Task<List<UnpricedModelRow>> LoadUnpricedModelsAsync(
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        string tenantId,
        string internalTenantId,
        CancellationToken ct)
    {
        var isInternal = string.Equals(tenantId, internalTenantId, StringComparison.Ordinal);
        var fb = Builders<BsonDocument>.Filter;
        var gwModels = await gatewayDb.GetCollection<BsonDocument>("llmgw_models")
            .Find(fb.Eq("TenantId", tenantId))
            .ToListAsync(ct);
        var mapModels = isInternal
            ? await mapDb.GetCollection<BsonDocument>("llmmodels").Find(fb.Empty).ToListAsync(ct)
            : new List<BsonDocument>();

        var gwPlatforms = await gatewayDb.GetCollection<BsonDocument>("llmgw_platforms")
            .Find(fb.Eq("TenantId", tenantId))
            .Project(Builders<BsonDocument>.Projection.Include("_id").Include("Name"))
            .ToListAsync(ct);
        var mapPlatforms = isInternal
            ? await mapDb.GetCollection<BsonDocument>("llmplatforms")
                .Find(fb.Empty)
                .Project(Builders<BsonDocument>.Projection.Include("_id").Include("Name"))
                .ToListAsync(ct)
            : new List<BsonDocument>();

        var platformNames = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var p in mapPlatforms.Concat(gwPlatforms))
        {
            var pid = p.GetStringOrEmpty("_id");
            var pname = p.AsNullableString("Name")?.Trim();
            if (pid.Length > 0 && !string.IsNullOrWhiteSpace(pname))
                platformNames[pid] = pname;
        }

        var seenIds = new HashSet<string>(StringComparer.Ordinal);
        var rows = new List<UnpricedModelRow>();

        void AddIfUnpriced(BsonDocument doc, bool isMap)
        {
            var id = doc.GetStringOrEmpty("_id");
            if (id.Length == 0 || !seenIds.Add(id)) return;
            if (PricingPolicy.HasAnyPrice(
                doc.AsNullableDecimal("InputPricePerMillion"),
                doc.AsNullableDecimal("OutputPricePerMillion"),
                doc.AsNullableDecimal("PricePerCall")))
                return;

            var modelName = doc.AsNullableString("ModelName")?.Trim()
                            ?? doc.AsNullableString("Name")?.Trim()
                            ?? id;
            var pid = doc.AsNullableString("PlatformId")?.Trim();
            rows.Add(new UnpricedModelRow(
                id,
                modelName,
                doc.AsNullableString("Name")?.Trim(),
                pid,
                !string.IsNullOrWhiteSpace(pid) ? platformNames.GetValueOrDefault(pid) : null,
                isMap));
        }

        foreach (var m in gwModels) AddIfUnpriced(m, false);
        foreach (var m in mapModels) AddIfUnpriced(m, true);
        return rows;
    }

    private static async Task<CdsRuntimeProviderStatusDto> ProbeCdsRuntimeProvidersAsync(
        IConfiguration config,
        CancellationToken ct)
    {
        var rawHost = config["CDS_CONTROL_PLANE_URL"]
            ?? Environment.GetEnvironmentVariable("CDS_CONTROL_PLANE_URL")
            ?? config["CDS_PUBLIC_URL"]
            ?? Environment.GetEnvironmentVariable("CDS_PUBLIC_URL")
            ?? config["CDS_HOST"]
            ?? Environment.GetEnvironmentVariable("CDS_HOST");
        var projectId = (config["CDS_PROJECT_ID"] ?? Environment.GetEnvironmentVariable("CDS_PROJECT_ID") ?? "prd-agent").Trim();
        if (string.IsNullOrWhiteSpace(rawHost))
        {
            return new CdsRuntimeProviderStatusDto
            {
                Configured = false,
                ProjectId = projectId,
                Reachable = false,
                Summary = "当前节点未配置 CDS 控制面地址，暂未探测云端 Codex / Agent 容器运行时；已改用内置公开价目与官方价目表。",
                IntegrationHint = "CDS 的 Codex CLI 云端运行时现阶段仍处于规划态（planned），可直接点击下方「扫描未定价模型」通过 OpenRouter 公开价目源与内置官方价目表立即补价。",
            };
        }

        var trimmedHost = rawHost.Trim();
        if (!Uri.TryCreate(trimmedHost.TrimEnd('/') + "/", UriKind.Absolute, out var baseUri)
            || (baseUri.Scheme != Uri.UriSchemeHttp && baseUri.Scheme != Uri.UriSchemeHttps))
        {
            return new CdsRuntimeProviderStatusDto
            {
                Configured = false,
                Host = trimmedHost,
                ProjectId = projectId,
                Reachable = false,
                Summary = "当前环境注入的 CDS_HOST 为容器内网桥接主机，未配置外部控制面 URL（且 CDS Codex 运行时现阶段为 planned 规划中）；已自动切换至公开价目与内置官方价目表。",
                IntegrationHint = "如需在容器内直接探测 CDS 控制面，可配置完整 https:// 地址到 CDS_CONTROL_PLANE_URL；不影响当前直接执行自动补价。",
            };
        }

        var endpoint = new Uri(baseUri, $"api/projects/{Uri.EscapeDataString(projectId)}/agent-runtime-providers");
        try
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(3));
            using var req = new HttpRequestMessage(HttpMethod.Get, endpoint);
            var key = config["AI_ACCESS_KEY"] ?? Environment.GetEnvironmentVariable("AI_ACCESS_KEY");
            if (!string.IsNullOrWhiteSpace(key))
                req.Headers.Add("X-AI-Access-Key", key.Trim());

            using var resp = await SharedHttp.SendAsync(req, timeoutCts.Token);
            if (!resp.IsSuccessStatusCode)
            {
                return new CdsRuntimeProviderStatusDto
                {
                    Configured = true,
                    Host = baseUri.GetLeftPart(UriPartial.Authority),
                    ProjectId = projectId,
                    Reachable = false,
                    Summary = $"CDS 运行时探测返回 HTTP {(int)resp.StatusCode}，已安全回退至公开价目源与内置官方价目表。",
                    IntegrationHint = "若该接口需要管理鉴权，请检查 AI_ACCESS_KEY 或待 CDS 开放只读探测权限。",
                };
            }

            var text = await resp.Content.ReadAsStringAsync(timeoutCts.Token);
            var providers = ParseCdsProviders(text);
            var anySelectable = providers.Any(p => p.Selectable);
            var codex = providers.FirstOrDefault(p => p.Id.Contains("codex", StringComparison.OrdinalIgnoreCase));
            var summary = anySelectable
                ? $"已探测到 {providers.Count(p => p.Selectable)} 个可选云端运行时。"
                : codex is not null
                    ? $"CDS 已连通：codex 当前状态为 {codex.ImplementationStatus ?? "planned"}（暂不可选：{codex.Reason ?? "运行时容器未接入"}），已改用免密钥公开价目源。"
                    : "CDS 已连通，当前节点暂无可选择的 Codex / Claude SDK 运行时容器，已改用公开价目源。";

            return new CdsRuntimeProviderStatusDto
            {
                Configured = true,
                Host = baseUri.GetLeftPart(UriPartial.Authority),
                ProjectId = projectId,
                Reachable = true,
                Providers = providers,
                Summary = summary,
                IntegrationHint = anySelectable
                    ? "可结合 CDS 定时任务定期触发 POST /gw/models/pricing/auto-collect 生成待审核补价提案。"
                    : "无需等待云端 Codex 上线：本抽屉已内置 OpenRouter 公开实时价目与多厂商官方价目表，可立即完成补价。",
            };
        }
        catch (Exception ex)
        {
            return new CdsRuntimeProviderStatusDto
            {
                Configured = true,
                Host = baseUri.GetLeftPart(UriPartial.Authority),
                ProjectId = projectId,
                Reachable = false,
                Summary = $"CDS 运行时探测超时或不可达（{ex.GetType().Name}），已回退至公开价目源。",
                IntegrationHint = "请确认 CDS_HOST 网络连通性；不影响使用内置官方价目表与 OpenRouter 公开价目。",
            };
        }
    }

    private static List<CdsRuntimeItemDto> ParseCdsProviders(string json)
    {
        var list = new List<CdsRuntimeItemDto>();
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            var arrayEl = root;
            if (root.ValueKind == JsonValueKind.Object)
            {
                if (root.TryGetProperty("items", out var pItems) && pItems.ValueKind == JsonValueKind.Array)
                    arrayEl = pItems;
                else if (root.TryGetProperty("providers", out var p1) && p1.ValueKind == JsonValueKind.Array)
                    arrayEl = p1;
                else if (root.TryGetProperty("data", out var dataEl))
                {
                    if (dataEl.ValueKind == JsonValueKind.Array) arrayEl = dataEl;
                    else if (dataEl.ValueKind == JsonValueKind.Object && dataEl.TryGetProperty("items", out var p2i) && p2i.ValueKind == JsonValueKind.Array)
                        arrayEl = p2i;
                    else if (dataEl.ValueKind == JsonValueKind.Object && dataEl.TryGetProperty("providers", out var p2) && p2.ValueKind == JsonValueKind.Array)
                        arrayEl = p2;
                    else return list;
                }
                else return list;
            }
            if (arrayEl.ValueKind != JsonValueKind.Array) return list;

            foreach (var item in arrayEl.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object) continue;
                var id = item.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String
                    ? idEl.GetString() ?? ""
                    : item.TryGetProperty("provider", out var prEl) && prEl.ValueKind == JsonValueKind.String
                        ? prEl.GetString() ?? ""
                        : "";
                if (id.Length == 0) continue;
                var impl = item.TryGetProperty("implementationStatus", out var implEl) && implEl.ValueKind == JsonValueKind.String
                    ? implEl.GetString()
                    : null;
                var selectable = item.TryGetProperty("selectable", out var selEl) && selEl.ValueKind == JsonValueKind.True;
                var reason = item.TryGetProperty("reason", out var rEl) && rEl.ValueKind == JsonValueKind.String
                    ? rEl.GetString()
                    : item.TryGetProperty("unavailableReason", out var urEl) && urEl.ValueKind == JsonValueKind.String
                        ? urEl.GetString()
                        : null;
                list.Add(new CdsRuntimeItemDto
                {
                    Id = id,
                    ImplementationStatus = impl,
                    Selectable = selectable,
                    Reason = reason,
                });
            }
        }
        catch
        {
            // 格式不匹配时返回空集合，绝不伪造可用状态
        }
        return list;
    }

    private static async Task<(bool Ok, int Count, string? UpdatedAt, string? Note)> ProbeOpenRouterStatusAsync(CancellationToken ct)
    {
        if (_openRouterCache is { } cached && (DateTime.UtcNow - cached.FetchedAtUtc).TotalMinutes < 10)
        {
            return (true, cached.ByRaw.Count, cached.FetchedAtUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture), null);
        }

        var fetched = await FetchOpenRouterCatalogAsync(ct);
        return fetched.Ok
            ? (true, fetched.ByRaw.Count, DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture), null)
            : (false, 0, null, fetched.Error);
    }

    private static async Task<(bool Ok, Dictionary<string, OpenRouterPriceEntry> ByRaw, Dictionary<string, OpenRouterPriceEntry> ByAlias, string? Error)>
        FetchOpenRouterCatalogAsync(CancellationToken ct)
    {
        if (_openRouterCache is { } cached && (DateTime.UtcNow - cached.FetchedAtUtc).TotalMinutes < 10)
        {
            return (true, cached.ByRaw, cached.ByAlias, null);
        }

        await CacheLock.WaitAsync(ct);
        try
        {
            if (_openRouterCache is { } recheck && (DateTime.UtcNow - recheck.FetchedAtUtc).TotalMinutes < 10)
                return (true, recheck.ByRaw, recheck.ByAlias, null);

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(4));
            using var req = new HttpRequestMessage(HttpMethod.Get, "https://openrouter.ai/api/v1/models");
            req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
            using var resp = await SharedHttp.SendAsync(req, timeoutCts.Token);
            if (!resp.IsSuccessStatusCode)
            {
                return (false, new Dictionary<string, OpenRouterPriceEntry>(), new Dictionary<string, OpenRouterPriceEntry>(), $"HTTP {(int)resp.StatusCode}");
            }
            var body = await resp.Content.ReadAsStringAsync(timeoutCts.Token);
            var (byRaw, byAlias) = AutoPricingMatcher.ParseOpenRouterCatalogJson(body);
            _openRouterCache = (DateTime.UtcNow, byRaw, byAlias);
            return (true, byRaw, byAlias, null);
        }
        catch (Exception ex)
        {
            return (false, new Dictionary<string, OpenRouterPriceEntry>(), new Dictionary<string, OpenRouterPriceEntry>(), ex.GetType().Name);
        }
        finally
        {
            CacheLock.Release();
        }
    }

    private static async Task<T?> ReadJsonAsync<T>(HttpContext http, JsonSerializerOptions options)
    {
        if (http.Request.ContentLength is 0) return default;
        using var reader = new StreamReader(http.Request.Body, leaveOpen: true);
        var raw = await reader.ReadToEndAsync(http.RequestAborted);
        if (string.IsNullOrWhiteSpace(raw)) return default;
        try { return JsonSerializer.Deserialize<T>(raw, options); }
        catch { return default; }
    }
}
