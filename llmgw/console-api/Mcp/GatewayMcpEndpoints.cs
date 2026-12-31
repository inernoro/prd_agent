using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Audits;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Governance;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Pricing;

namespace PrdAgent.LlmGw.Mcp;

public sealed record McpToolDefinition(
    string Name,
    string Title,
    string Category,
    string RiskLevel,
    string Description,
    string RequiredPermission,
    bool AllowTeamServiceKey,
    object InputSchema,
    string[] GuideSteps);

public sealed record McpCallerIdentity(
    string TenantId,
    string? UserId,
    string Username,
    string Role,
    IReadOnlyList<string> TeamIds,
    bool IsServiceKey,
    string? ServiceKeyId,
    IReadOnlyList<string> KeyScopes,
    string? ExternalUserId = null)
{
    public string ActorKey => $"{TenantId}|{UserId ?? Username}|{ServiceKeyId ?? "jwt"}";
    public bool HasPermission(string permission)
    {
        if (IsServiceKey)
        {
            var wildcard = KeyScopes.Contains("*", StringComparer.OrdinalIgnoreCase);
            var fullMcp = KeyScopes.Contains("mcp", StringComparer.OrdinalIgnoreCase);
            var readMcp = KeyScopes.Contains("mcp:read", StringComparer.OrdinalIgnoreCase);
            var writeMcp = KeyScopes.Contains("mcp:write", StringComparer.OrdinalIgnoreCase);

            return permission switch
            {
                LlmGwPermissions.UsageRead or LlmGwPermissions.LogsRead =>
                    wildcard || fullMcp || readMcp || writeMcp
                    || KeyScopes.Contains("route:read", StringComparer.OrdinalIgnoreCase)
                    || KeyScopes.Contains("readiness:read", StringComparer.OrdinalIgnoreCase)
                    || KeyScopes.Contains("request:read", StringComparer.OrdinalIgnoreCase),
                LlmGwPermissions.ServiceKeyWrite => wildcard || writeMcp,
                _ => false,
            };
        }

        return LlmGwPermissions.Allows(Role, permission);
    }

    public bool IsPlatformAdmin => !IsServiceKey && Role is LlmGwTenantRoles.Owner or LlmGwTenantRoles.Admin;
}

public sealed class McpExecuteRequestDto
{
    public string? ToolName { get; set; }
    public JsonElement? Arguments { get; set; }
    public string? ConfirmationToken { get; set; }
}

public sealed class McpInterceptionResultDto
{
    public string Status { get; set; } = "interception_required";
    public string RiskLevel { get; set; } = "high_risk";
    public string ToolName { get; set; } = string.Empty;
    public string ImpactSummary { get; set; } = string.Empty;
    public List<string> AffectedTargets { get; set; } = new();
    public string RollbackHint { get; set; } = string.Empty;
    public string ConfirmationToken { get; set; } = string.Empty;
    public string ExpiresAt { get; set; } = string.Empty;
}

public sealed class McpExecutionResponseDto
{
    public string Status { get; set; } = "ok";
    public string ToolName { get; set; } = string.Empty;
    public string RiskLevel { get; set; } = "read";
    public string Summary { get; set; } = string.Empty;
    public object? Data { get; set; }
    public McpInterceptionResultDto? Interception { get; set; }
    public string? ErrorCode { get; set; }
    public string? ErrorMessage { get; set; }
}

/// <summary>
/// 高风险操作一次性二次确认令牌（HMAC-SHA256 签名 + 绑定 actor + tool + 参数哈希 + 5 分钟 TTL + 防重放）。
/// </summary>
public sealed class McpConfirmationTokenService
{
    private readonly byte[] _secret;
    private readonly ConcurrentDictionary<string, DateTime> _consumedNonces = new(StringComparer.Ordinal);
    private readonly TimeSpan _ttl = TimeSpan.FromMinutes(5);

    public McpConfirmationTokenService(string? configuredSecret = null)
    {
        var raw = string.IsNullOrWhiteSpace(configuredSecret)
            ? Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
            : $"llmgw-mcp-confirm-v1:{configuredSecret.Trim()}";
        _secret = SHA256.HashData(Encoding.UTF8.GetBytes(raw));
    }

    public (string Token, DateTime ExpiresAtUtc) Issue(string actorKey, string toolName, JsonElement? arguments, DateTime? nowUtc = null)
    {
        var now = (nowUtc ?? DateTime.UtcNow).ToUniversalTime();
        var expiresAt = now.Add(_ttl);
        var expUnix = new DateTimeOffset(expiresAt).ToUnixTimeSeconds();
        var nonce = Guid.NewGuid().ToString("N");
        var argsHash = ComputeCanonicalArgsHash(arguments);
        var payload = $"{actorKey}|{toolName}|{argsHash}|{nonce}|{expUnix}";
        var sig = ComputeHmacHex(payload);
        var token = $"mct1.{expUnix}.{nonce}.{sig}";
        return (token, expiresAt);
    }

    public (bool Valid, string? Reason) ValidateAndConsume(
        string? token,
        string actorKey,
        string toolName,
        JsonElement? arguments,
        DateTime? nowUtc = null)
    {
        if (string.IsNullOrWhiteSpace(token))
            return (false, "缺少高风险操作确认令牌 confirmationToken");

        var parts = token.Split('.');
        if (parts.Length != 4 || parts[0] != "mct1")
            return (false, "确认令牌格式无效");

        if (!long.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out var expUnix))
            return (false, "确认令牌过期时间无效");

        var now = (nowUtc ?? DateTime.UtcNow).ToUniversalTime();
        CleanupExpired(now);

        if (DateTimeOffset.FromUnixTimeSeconds(expUnix).UtcDateTime < now)
            return (false, "确认令牌已过期（超过 5 分钟），请重新发起以获取新确认卡");

        var nonce = parts[2];
        var providedSig = parts[3];
        var argsHash = ComputeCanonicalArgsHash(arguments);
        var expectedPayload = $"{actorKey}|{toolName}|{argsHash}|{nonce}|{expUnix}";
        var expectedSig = ComputeHmacHex(expectedPayload);

        if (!CryptographicOperations.FixedTimeEquals(
                Encoding.UTF8.GetBytes(expectedSig),
                Encoding.UTF8.GetBytes(providedSig)))
        {
            return (false, "确认令牌与当前用户、工具或参数不匹配，已拒绝执行");
        }

        // 单次消费防重放
        var expiresUtc = DateTimeOffset.FromUnixTimeSeconds(expUnix).UtcDateTime;
        if (!_consumedNonces.TryAdd(nonce, expiresUtc))
            return (false, "该确认令牌已被使用，请勿重放");

        return (true, null);
    }

    public static string ComputeCanonicalArgsHash(JsonElement? args)
    {
        var canonical = args.HasValue && args.Value.ValueKind != JsonValueKind.Undefined && args.Value.ValueKind != JsonValueKind.Null
            ? CanonicalizeElement(args.Value)
            : "{}";
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(canonical));
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    private string ComputeHmacHex(string data)
    {
        using var hmac = new HMACSHA256(_secret);
        var mac = hmac.ComputeHash(Encoding.UTF8.GetBytes(data));
        return Convert.ToHexString(mac).ToLowerInvariant();
    }

    private void CleanupExpired(DateTime nowUtc)
    {
        foreach (var kv in _consumedNonces)
        {
            if (kv.Value < nowUtc)
                _consumedNonces.TryRemove(kv.Key, out _);
        }
    }

    private static string CanonicalizeElement(JsonElement element)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
                var props = element.EnumerateObject()
                    .OrderBy(p => p.Name, StringComparer.Ordinal)
                    .Select(p => $"{JsonSerializer.Serialize(p.Name)}:{CanonicalizeElement(p.Value)}");
                return "{" + string.Join(',', props) + "}";
            case JsonValueKind.Array:
                var items = element.EnumerateArray().Select(CanonicalizeElement);
                return "[" + string.Join(',', items) + "]";
            case JsonValueKind.String:
                return JsonSerializer.Serialize(element.GetString());
            case JsonValueKind.Number:
            case JsonValueKind.True:
            case JsonValueKind.False:
            case JsonValueKind.Null:
                return element.GetRawText();
            default:
                return "null";
        }
    }
}

/// <summary>
/// LLMGW 全量 MCP 工具目录与权限筛选真源（共 19 个工具）。
/// </summary>
public static class McpToolRegistry
{
    public static readonly IReadOnlyList<McpToolDefinition> AllTools =
    [
        // 总览观测
        new("gw_get_overview", "查看网关总览指标", "总览观测", "read",
            "读取近 24h / 7d / 30d 的请求总量、成功率、估算费用（USD / CNY 分列）与未定价调用数。",
            LlmGwPermissions.UsageRead, true,
            Schema(new { range = Prop("string", "时间窗口：24h、7d 或 30d，默认 24h") }),
            ["选择时间窗口（24h / 7d / 30d）", "核对成功率、异常数与分币种费用", "若发现未定价或费用突增，联动自动补价或日志排障"]),
        new("gw_check_failover_readiness", "巡检防中断就绪度", "总览观测", "read",
            "检查所有公开模型与上游供应方是否具备备用线路或备用密钥，标记单点故障风险。",
            LlmGwPermissions.UsageRead, true,
            Schema(new { onlyRisky = Prop("boolean", "是否仅返回存在单点风险的模型") }),
            ["扫描全部启用公开模型的可用线路数", "标出仅 1 条线路或仅 1 个上游密钥的高风险项", "按建议去补充备用线路"]),

        // 路由与模型
        new("gw_list_platforms", "列出上游供应方", "路由与模型", "read",
            "查看当前租户可用的上游供应方列表、启停状态、密钥配置状态与下挂模型数量。",
            LlmGwPermissions.LogsRead, true,
            Schema(new { enabledOnly = Prop("boolean", "仅看已启用供应方") }),
            ["核对上游启停与密钥就绪状态", "发现缺密钥或停用项后定位到具体供应方"]),
        new("gw_list_models", "查询物理模型清单", "路由与模型", "read",
            "查询上游物理模型清单，支持按平台筛选、关键词检索或仅看未定价模型。",
            LlmGwPermissions.LogsRead, true,
            Schema(new { platformId = Prop("string", "平台 ID"), onlyUnpriced = Prop("boolean", "仅返回未配置单价的模型"), search = Prop("string", "模型名关键词"), limit = Prop("integer", "返回条数上限（默认 50，最大 200）") }),
            ["可筛选 onlyUnpriced=true 盘点缺价模型", "结合自动补价工具生成待审核单价提案"]),
        new("gw_list_logical_models", "查询公开模型与路由", "路由与模型", "read",
            "列出公开模型（逻辑模型）及其绑定线路数量、默认模型标记。",
            LlmGwPermissions.LogsRead, true,
            Schema(new { modelType = Prop("string", "chat / vision / generation / audio") }),
            ["查看当前各类型默认模型", "切换默认模型前先核对备选公开模型 ID"]),
        new("gw_collect_missing_pricing", "自动采集未定价提案", "路由与模型", "read",
            "扫描全部未定价模型，优先拉取 OpenRouter 公开价目并结合内置官方价目表（含 USD / CNY）生成待审核补价提案。",
            LlmGwPermissions.UsageRead, false,
            Schema(new { preferOffline = Prop("boolean", "仅使用内置官方价目表（默认 false）") }),
            ["只读扫描全部未定价模型", "检查每条提案的币种、来源与置信度", "确认后调用 gw_apply_pricing_batch 批量应用"]),
        new("gw_apply_pricing_batch", "批量应用补价提案", "路由与模型", "safe_write",
            "将已审核的补价提案批量写入 llmgw_models（保护已有单价不被覆写），全程写入不可篡改审计链。",
            LlmGwPermissions.ConfigWrite, false,
            Schema(new { items = new { type = "array", description = "补价提案数组（modelId, inputPricePerMillion, outputPricePerMillion, currency, source）" } }, ["items"]),
            ["先执行 gw_collect_missing_pricing 获取提案", "确认币种与单价无误后提交应用", "回查审计链确认写入成功"]),
        new("gw_switch_default_model", "切换类型默认公开模型", "路由与模型", "high_risk",
            "切换指定模型类型（chat / vision / generation / audio）的默认公开模型，将影响所有走默认路由的在线流量。",
            LlmGwPermissions.ConfigWrite, false,
            Schema(new { modelType = Prop("string", "chat / vision / generation / audio"), targetLogicalModelId = Prop("string", "目标公开模型 ID 或 PublicId") }, ["modelType", "targetLogicalModelId"]),
            ["先用 gw_list_logical_models 确认目标模型已就绪且含可用线路", "触发高风险拦截卡后核对影响范围与回滚提示", "确认后执行并检查在线日志"]),
        new("gw_delete_or_unbind_entity", "停用、解绑或删除实体", "路由与模型", "high_risk",
            "高危操作：对公开模型、线路绑定、调用方或上游供应方执行停用、解绑或删除。",
            LlmGwPermissions.ConfigWrite, false,
            Schema(new { entityType = Prop("string", "offering | logical_model | app_caller | platform"), entityId = Prop("string", "实体 ID"), mode = Prop("string", "disable | unbind | delete，默认 disable") }, ["entityType", "entityId"]),
            ["优先使用 disable/unbind 而非硬删除", "在拦截卡中核对受影响实体与回滚方法", "仅在二次确认后执行"]),

        // 密钥与接入
        new("gw_list_app_callers", "查询业务调用方", "密钥与接入", "read",
            "列出调用方代码（appCallerCode）、所属团队、月预算及状态（团队成员仅见本团队范围）。",
            LlmGwPermissions.LogsRead, true,
            Schema(new { search = Prop("string", "关键词"), limit = Prop("integer", "返回条数上限") }),
            ["按团队确认调用方归属", "签发密钥前确认准确的 appCallerCode"]),
        new("gw_list_service_keys", "查询接入密钥清单", "密钥与接入", "read",
            "列出权限范围内的 Service Keys（不含明文与哈希），含前缀、归属团队、速率限制与状态。",
            LlmGwPermissions.UsageRead, true,
            Schema(new { teamId = Prop("string", "按团队筛选"), onlyEnabled = Prop("boolean", "仅看启用中") }),
            ["排查风险或过期密钥", "团队成员仅可见本团队/本人密钥"]),
        new("gw_create_service_key", "签发限额接入密钥", "密钥与接入", "safe_write",
            "为指定团队创建非通配、带明确用途与速率限制的 Service Key（可选开启 team mcp 权限），明文仅返回一次。",
            LlmGwPermissions.ServiceKeyWrite, false,
            Schema(new { name = Prop("string", "密钥名称"), teamId = Prop("string", "归属团队 ID"), appCallerCode = Prop("string", "绑定的 appCallerCode"), rateLimitPerMinute = Prop("integer", "每分钟上限（默认 60）"), allowMcp = Prop("boolean", "是否授予团队 MCP 权限"), expiresInDays = Prop("integer", "有效天数（默认 90）") }, ["name", "teamId"]),
            ["指定归属团队与限额参数", "确认不授予通配权限", "签发后立即复制唯一明文"]),
        new("gw_revoke_service_key", "安全撤销接入密钥", "密钥与接入", "high_risk",
            "高危操作：立即禁用指定 Service Key，使用该密钥的客户端或 Agent 会即刻收到 401。",
            LlmGwPermissions.ServiceKeyWrite, false,
            Schema(new { keyId = Prop("string", "待撤销的 Service Key ID"), reason = Prop("string", "撤销原因") }, ["keyId"]),
            ["先用 gw_list_service_keys 核对目标前缀与近期调用", "确认影响范围后二次确认执行", "必要时先签发新密钥切换流量"]),

        // 治理与预算
        new("gw_get_platform_governance", "查看平台级治理全景", "治理与预算", "read",
            "平台管理员专用：读取租户硬限制、供应方额度与口袋健康、全平台 Service Keys 风险统计。",
            LlmGwPermissions.ConfigWrite, false,
            Schema(new { }),
            ["核查高风险密钥与超预算项", "定位单点供应方风险"]),
        new("gw_get_team_governance", "查看团队预算与审批", "治理与预算", "read",
            "查看团队月度预算上限、30 天消耗、名下密钥数及待审批的团队密钥申请队列。",
            LlmGwPermissions.UsageRead, true,
            Schema(new { }),
            ["核对各团队预算利用率", "定位待审批的密钥申请"]),
        new("gw_update_platform_limits", "调整平台总硬限制", "治理与预算", "high_risk",
            "高危操作：修改租户总月预算（USD）、单请求预占上限或每分钟总请求上限，可能直接拦截全站流量。",
            LlmGwPermissions.ConfigWrite, false,
            Schema(new { monthlyBudgetUsd = Prop("number", "租户总月预算 USD（留空不限）"), budgetReservationUsd = Prop("number", "单请求预占 USD（设月预算时必填）"), rateLimitPerMinute = Prop("integer", "租户每分钟总请求数（留空不限）") }),
            ["先核对当前月消耗避免设为低于已用金额", "在拦截卡核对新旧限额对比", "二次确认后生效并写审计链"]),

        // 审计与排障
        new("gw_query_logs", "检索近期请求日志", "审计与排障", "read",
            "检索 llmrequestlogs 最近调用记录，支持按状态、模型、调用方、requestId 与时间窗口筛选。",
            LlmGwPermissions.LogsRead, true,
            Schema(new { status = Prop("string", "succeeded | failed"), model = Prop("string", "模型名关键词"), appCallerCode = Prop("string", "调用方代码"), requestId = Prop("string", "精确 requestId"), hours = Prop("integer", "最近小时数（默认 24）"), limit = Prop("integer", "条数上限（默认 20，最大 50）") }),
            ["排查费用突增或错误率上升时先按 failed 或模型检索", "记录代表性 requestId 用于深潜"]),
        new("gw_query_user_audit_timeline", "查询成员全链路审计轨迹", "审计与排障", "read",
            "聚合指定成员在时间段内的登录认证、配置/密钥/MCP 审计与名下 API 流量汇总。",
            LlmGwPermissions.AuditRead, false,
            Schema(new { actor = Prop("string", "用户名（默认当前用户）"), hours = Prop("integer", "最近小时数（默认 168，最大 2160）"), category = Prop("string", "all | auth | config | key | mcp | traffic") }),
            ["指定成员用户名与回溯时长", "查看从登录到配置变更再到 API 调用的完整链路"]),
        new("gw_verify_audit_chain", "校验不可篡改哈希链", "审计与排障", "read",
            "实时重算租户 SHA-256 追加式审计哈希链的摘要与前置哈希衔接，检测任何篡改或删行。",
            LlmGwPermissions.AuditRead, false,
            Schema(new { limit = Prop("integer", "校验尾部条数（默认 500，最大 5000）") }),
            ["核对 verified 是否为 true", "若发现异常立刻查看 tamperedIds 列表"]),
    ];

    public static List<McpToolDefinition> FilterForCaller(McpCallerIdentity caller)
    {
        return AllTools
            .Where(t => caller.HasPermission(t.RequiredPermission) && (!caller.IsServiceKey || t.AllowTeamServiceKey))
            .ToList();
    }

    public static McpToolDefinition? FindByName(string? name)
        => string.IsNullOrWhiteSpace(name)
            ? null
            : AllTools.FirstOrDefault(t => string.Equals(t.Name, name.Trim(), StringComparison.OrdinalIgnoreCase));

    private static object Prop(string type, string description) => new { type, description };

    private static object Schema(object properties, string[]? required = null)
        => required is { Length: > 0 }
            ? new { type = "object", properties, required }
            : new { type = "object", properties };
}

/// <summary>
/// LLMGW 全量 MCP 服务端点：
/// - GET /gw/mcp/tools：按登录身份/密钥权限动态返回可用工具目录
/// - POST /gw/mcp/execute：控制台工作台直接调用（含强制高风险二次确认拦截）
/// - POST /gw/mcp：标准 JSON-RPC 2.0（initialize / tools/list / tools/call），支持 JWT 或团队 Service Key 直连
/// </summary>
public static class GatewayMcpEndpoints
{
    public static void MapGatewayMcpEndpoints(
        this WebApplication app,
        IMongoDatabase gatewayDatabase,
        IMongoDatabase mapDatabase,
        IConfiguration config,
        JsonSerializerOptions jsonOptions,
        string internalTenantId)
    {
        var tokenService = new McpConfirmationTokenService(config["LlmGwJwt:Secret"]);

        app.MapGet("/gw/mcp/tools", (HttpContext http) =>
        {
            var access = TenantAccess.GetRequired(http);
            var caller = FromTenantAccess(access);
            var tools = McpToolRegistry.FilterForCaller(caller).Select(t => new
            {
                t.Name,
                t.Title,
                t.Category,
                t.RiskLevel,
                t.Description,
                t.InputSchema,
                t.GuideSteps,
            }).ToList();

            return Results.Json(ApiEnvelope<object>.Ok(new
            {
                role = caller.Role,
                total = tools.Count,
                highRiskCount = tools.Count(t => t.RiskLevel == "high_risk"),
                tools,
            }), jsonOptions);
        }).RequireAuthorization("UsageRead");

        app.MapPost("/gw/mcp/execute", async (HttpContext http) =>
        {
            var access = TenantAccess.GetRequired(http);
            var caller = FromTenantAccess(access);
            var req = await ReadJsonAsync<McpExecuteRequestDto>(http, jsonOptions);
            if (req is null || string.IsNullOrWhiteSpace(req.ToolName))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("INVALID_INPUT", "toolName 不能为空。"),
                    jsonOptions,
                    statusCode: 400);
            }

            var exec = await ExecuteToolAsync(
                gatewayDatabase, mapDatabase, internalTenantId, tokenService,
                caller, req.ToolName, req.Arguments, req.ConfirmationToken,
                http.Connection.RemoteIpAddress?.ToString(),
                http.Request.Headers.UserAgent.ToString(),
                http.RequestAborted);

            return Results.Json(ApiEnvelope<McpExecutionResponseDto>.Ok(exec), jsonOptions);
        }).RequireAuthorization("UsageRead");

        // 标准 JSON-RPC 2.0 MCP 端点：支持控制台 JWT 或 Service Key 直连
        app.MapPost("/gw/mcp", async (HttpContext http) =>
        {
            var caller = await AuthenticateMcpCallerAsync(http, gatewayDatabase, http.RequestAborted);
            if (caller is null)
            {
                return Results.Json(new
                {
                    jsonrpc = "2.0",
                    id = (object?)null,
                    error = new { code = -32001, message = "未认证或密钥缺少 mcp 权限范围。请使用控制台 JWT 或包含 mcp scope 的 Service Key。" },
                }, jsonOptions, statusCode: 401);
            }

            JsonDocument? bodyDoc;
            try
            {
                bodyDoc = await JsonDocument.ParseAsync(http.Request.Body, cancellationToken: http.RequestAborted);
            }
            catch
            {
                return Results.Json(new
                {
                    jsonrpc = "2.0",
                    id = (object?)null,
                    error = new { code = -32700, message = "Parse error: invalid JSON" },
                }, jsonOptions, statusCode: 400);
            }

            using (bodyDoc)
            {
                var root = bodyDoc.RootElement;
                object? rpcId = root.TryGetProperty("id", out var idEl)
                    ? idEl.ValueKind switch
                    {
                        JsonValueKind.Number => idEl.TryGetInt64(out var l) ? l : idEl.GetDouble(),
                        JsonValueKind.String => idEl.GetString(),
                        _ => null,
                    }
                    : null;

                var method = root.TryGetProperty("method", out var mEl) && mEl.ValueKind == JsonValueKind.String
                    ? mEl.GetString()
                    : null;
                JsonElement? @params = root.TryGetProperty("params", out var pEl) ? pEl : null;

                switch (method)
                {
                    case "initialize":
                        return Results.Json(new
                        {
                            jsonrpc = "2.0",
                            id = rpcId,
                            result = new
                            {
                                protocolVersion = "2025-03-26",
                                capabilities = new { tools = new { listChanged = false } },
                                serverInfo = new { name = "llmgw-mcp", version = "1.0.0" },
                            },
                        }, jsonOptions);

                    case "notifications/initialized":
                        return Results.NoContent();

                    case "ping":
                        return Results.Json(new { jsonrpc = "2.0", id = rpcId, result = new { } }, jsonOptions);

                    case "tools/list":
                    {
                        var available = McpToolRegistry.FilterForCaller(caller).Select(t => new
                        {
                            name = t.Name,
                            description = $"[{t.RiskLevel}] {t.Title}：{t.Description}",
                            inputSchema = t.InputSchema,
                            _meta = new
                            {
                                title = t.Title,
                                category = t.Category,
                                riskLevel = t.RiskLevel,
                                guideSteps = t.GuideSteps,
                            },
                        }).ToList();

                        return Results.Json(new
                        {
                            jsonrpc = "2.0",
                            id = rpcId,
                            result = new { tools = available },
                        }, jsonOptions);
                    }

                    case "tools/call":
                    {
                        var toolName = @params.HasValue && @params.Value.TryGetProperty("name", out var tnEl)
                            ? tnEl.GetString()
                            : null;
                        JsonElement? toolArgs = null;
                        string? confirmToken = null;
                        if (@params.HasValue && @params.Value.TryGetProperty("arguments", out var taEl))
                        {
                            toolArgs = taEl;
                            if (taEl.ValueKind == JsonValueKind.Object && taEl.TryGetProperty("confirmationToken", out var ctEl) && ctEl.ValueKind == JsonValueKind.String)
                            {
                                confirmToken = ctEl.GetString();
                                // 从参与哈希的参数对象中剥离 confirmationToken，确保与首次拦截时一致
                                var node = JsonNode.Parse(taEl.GetRawText())?.AsObject();
                                node?.Remove("confirmationToken");
                                if (node is not null)
                                    toolArgs = JsonSerializer.Deserialize<JsonElement>(node.ToJsonString());
                            }
                        }

                        var exec = await ExecuteToolAsync(
                            gatewayDatabase, mapDatabase, internalTenantId, tokenService,
                            caller, toolName, toolArgs, confirmToken,
                            http.Connection.RemoteIpAddress?.ToString(),
                            http.Request.Headers.UserAgent.ToString(),
                            http.RequestAborted);

                        object structured = exec.Status == "interception_required" && exec.Interception is not null
                            ? exec.Interception
                            : exec;

                        return Results.Json(new
                        {
                            jsonrpc = "2.0",
                            id = rpcId,
                            result = new
                            {
                                isError = exec.Status == "error",
                                content = new[]
                                {
                                    new
                                    {
                                        type = "text",
                                        text = JsonSerializer.Serialize(structured, jsonOptions),
                                    },
                                },
                                structuredContent = structured,
                            },
                        }, jsonOptions);
                    }

                    default:
                        return Results.Json(new
                        {
                            jsonrpc = "2.0",
                            id = rpcId,
                            error = new { code = -32601, message = $"Method not found: {method ?? "(null)"}" },
                        }, jsonOptions);
                }
            }
        }).AllowAnonymous();
    }

    public static async Task<McpExecutionResponseDto> ExecuteToolAsync(
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        string internalTenantId,
        McpConfirmationTokenService tokenService,
        McpCallerIdentity caller,
        string? rawToolName,
        JsonElement? args,
        string? confirmationToken,
        string? remoteIp,
        string? userAgent,
        CancellationToken ct)
    {
        var tool = McpToolRegistry.FindByName(rawToolName);
        if (tool is null)
        {
            return new McpExecutionResponseDto
            {
                Status = "error",
                ToolName = rawToolName ?? string.Empty,
                ErrorCode = "TOOL_NOT_FOUND",
                ErrorMessage = $"未找到 MCP 工具：{rawToolName}",
            };
        }

        if (!caller.HasPermission(tool.RequiredPermission) || (caller.IsServiceKey && !tool.AllowTeamServiceKey))
        {
            return new McpExecutionResponseDto
            {
                Status = "error",
                ToolName = tool.Name,
                RiskLevel = tool.RiskLevel,
                ErrorCode = "FORBIDDEN",
                ErrorMessage = $"当前身份或密钥无权调用工具 {tool.Name}（需要权限：{tool.RequiredPermission}）。",
            };
        }

        // 强制高风险拦截机制：服务端绝对拦截，必须带有效且绑定 actor+tool+参数哈希 的一次性 confirmationToken
        if (tool.RiskLevel == "high_risk")
        {
            var (valid, rejectReason) = tokenService.ValidateAndConsume(
                confirmationToken, caller.ActorKey, tool.Name, args);

            if (!valid)
            {
                var (newToken, expiresAt) = tokenService.Issue(caller.ActorKey, tool.Name, args);
                var interception = BuildInterceptionCard(tool, args, newToken, expiresAt);

                await AuditHashChain.WriteChainedAuditAsync(
                    gatewayDb.GetCollection<BsonDocument>("llmgw_operation_audits"),
                    caller.TenantId,
                    caller.TeamIds.Count == 1 ? caller.TeamIds[0] : null,
                    "mcp.high_risk.intercepted",
                    "mcp_tool",
                    tool.Name,
                    tool.Title,
                    caller.UserId,
                    caller.Username,
                    success: true,
                    reason: rejectReason ?? "首次调用触发强制高风险拦截，等待用户二次确认",
                    changes: new BsonDocument
                    {
                        { "toolName", tool.Name },
                        { "affectedTargets", new BsonArray(interception.AffectedTargets) },
                        { "isServiceKey", caller.IsServiceKey },
                    },
                    remoteIp: remoteIp,
                    userAgent: userAgent,
                    ct: ct);

                return new McpExecutionResponseDto
                {
                    Status = "interception_required",
                    ToolName = tool.Name,
                    RiskLevel = tool.RiskLevel,
                    Summary = $"已拦截高风险工具「{tool.Title}」，请确认影响范围后二次提交。",
                    Interception = interception,
                };
            }
        }

        try
        {
            var (summary, data) = await DispatchToolAsync(
                gatewayDb, mapDb, internalTenantId, caller, tool, args, remoteIp, userAgent, ct);

            if (tool.RiskLevel != "read")
            {
                await AuditHashChain.WriteChainedAuditAsync(
                    gatewayDb.GetCollection<BsonDocument>("llmgw_operation_audits"),
                    caller.TenantId,
                    caller.TeamIds.Count == 1 ? caller.TeamIds[0] : null,
                    "mcp.tool.execute",
                    "mcp_tool",
                    tool.Name,
                    tool.Title,
                    caller.UserId,
                    caller.Username,
                    success: true,
                    reason: summary,
                    changes: new BsonDocument
                    {
                        { "toolName", tool.Name },
                        { "riskLevel", tool.RiskLevel },
                        { "confirmedHighRisk", tool.RiskLevel == "high_risk" },
                        { "isServiceKey", caller.IsServiceKey },
                    },
                    remoteIp: remoteIp,
                    userAgent: userAgent,
                    ct: ct);
            }

            return new McpExecutionResponseDto
            {
                Status = "ok",
                ToolName = tool.Name,
                RiskLevel = tool.RiskLevel,
                Summary = summary,
                Data = data,
            };
        }
        catch (Exception ex)
        {
            if (tool.RiskLevel != "read")
            {
                await AuditHashChain.WriteChainedAuditAsync(
                    gatewayDb.GetCollection<BsonDocument>("llmgw_operation_audits"),
                    caller.TenantId,
                    caller.TeamIds.Count == 1 ? caller.TeamIds[0] : null,
                    "mcp.tool.execute",
                    "mcp_tool",
                    tool.Name,
                    tool.Title,
                    caller.UserId,
                    caller.Username,
                    success: false,
                    reason: ex.Message,
                    changes: new BsonDocument { { "toolName", tool.Name }, { "riskLevel", tool.RiskLevel } },
                    remoteIp: remoteIp,
                    userAgent: userAgent,
                    ct: ct);
            }

            return new McpExecutionResponseDto
            {
                Status = "error",
                ToolName = tool.Name,
                RiskLevel = tool.RiskLevel,
                ErrorCode = "TOOL_EXECUTION_FAILED",
                ErrorMessage = ex.Message,
            };
        }
    }

    private static McpInterceptionResultDto BuildInterceptionCard(
        McpToolDefinition tool,
        JsonElement? args,
        string token,
        DateTime expiresAtUtc)
    {
        var targets = new List<string>();
        string impact;
        string rollback;

        switch (tool.Name)
        {
            case "gw_switch_default_model":
            {
                var modelType = GetStr(args, "modelType") ?? "chat";
                var targetModel = GetStr(args, "targetLogicalModelId") ?? "(未指定)";
                targets.Add($"模型类型：{modelType}");
                targets.Add($"新默认公开模型：{targetModel}");
                impact = $"将切换 {modelType} 类型的默认公开模型为 {targetModel}，随后所有未显式指定模型的线上请求都会路由至该模型。";
                rollback = "可再次调用本工具或前往「公开模型」页面将默认标记切回原模型。";
                break;
            }
            case "gw_revoke_service_key":
            {
                var keyId = GetStr(args, "keyId") ?? "(未指定)";
                targets.Add($"Service Key ID：{keyId}");
                impact = $"将立即停用密钥 {keyId}，所有使用该密钥的业务客户端或 Agent 会立刻收到 401 鉴权拒绝。";
                rollback = "密钥撤销不可恢复明文；若误操作需重新签发新密钥并更新客户端配置。";
                break;
            }
            case "gw_update_platform_limits":
            {
                var budget = GetDecimal(args, "monthlyBudgetUsd");
                var reserve = GetDecimal(args, "budgetReservationUsd");
                var rpm = GetInt(args, "rateLimitPerMinute");
                targets.Add($"租户总月预算：{(budget.HasValue ? $"${budget.Value}" : "不限制")}");
                targets.Add($"单请求预占：{(reserve.HasValue ? $"${reserve.Value}" : "不限制")}");
                targets.Add($"每分钟总请求上限：{(rpm.HasValue ? $"{rpm.Value} RPM" : "不限制")}");
                impact = "租户级硬限制立即对全平台所有团队、密钥与调用方生效；若预算低于当前已用额度，在线请求会被立即拒绝。";
                rollback = "可随时在「预算与用量」或再次调用本工具调高或清空限制。";
                break;
            }
            default:
            {
                var entityType = GetStr(args, "entityType") ?? "entity";
                var entityId = GetStr(args, "entityId") ?? "(未指定)";
                var mode = GetStr(args, "mode") ?? "disable";
                targets.Add($"对象类型：{entityType}");
                targets.Add($"对象 ID：{entityId}");
                targets.Add($"操作模式：{mode}");
                impact = $"将对 {entityType}（{entityId}）执行 {mode} 操作，可能中断依赖它的线路或调用方流量。";
                rollback = mode == "delete"
                    ? "物理删除不可直接撤回，建议先改为 disable 模式；如已删除需按审计快照重建。"
                    : "可在对应管理页面重新启用或重新绑定该对象。";
                break;
            }
        }

        return new McpInterceptionResultDto
        {
            Status = "interception_required",
            RiskLevel = "high_risk",
            ToolName = tool.Name,
            ImpactSummary = impact,
            AffectedTargets = targets,
            RollbackHint = rollback,
            ConfirmationToken = token,
            ExpiresAt = expiresAtUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
        };
    }

    private static async Task<(string Summary, object Data)> DispatchToolAsync(
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        string internalTenantId,
        McpCallerIdentity caller,
        McpToolDefinition tool,
        JsonElement? args,
        string? remoteIp,
        string? userAgent,
        CancellationToken ct)
    {
        var isInternal = string.Equals(caller.TenantId, internalTenantId, StringComparison.Ordinal);
        var fb = Builders<BsonDocument>.Filter;
        var nowUtc = DateTime.UtcNow;

        switch (tool.Name)
        {
            case "gw_get_overview":
            {
                var range = (GetStr(args, "range") ?? "24h").ToLowerInvariant();
                var hours = range == "30d" ? 720 : range == "7d" ? 168 : 24;
                var fromUtc = nowUtc.AddHours(-hours);
                var filter = BuildScopedLogFilter(caller, fromUtc, nowUtc);
                var agg = await gatewayDb.GetCollection<BsonDocument>("llmrequestlogs")
                    .Aggregate(new AggregateOptions { AllowDiskUse = true })
                    .Match(filter)
                    .Group(new BsonDocument
                    {
                        { "_id", 1 },
                        { "Total", new BsonDocument("$sum", 1) },
                        { "Succeeded", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$Status", "succeeded" }), 1, 0 })) },
                        { "Failed", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$Status", "failed" }), 1, 0 })) },
                        { "Tokens", new BsonDocument("$sum", new BsonDocument("$add", new BsonArray { new BsonDocument("$ifNull", new BsonArray { "$InputTokens", 0 }), new BsonDocument("$ifNull", new BsonArray { "$OutputTokens", 0 }) })) },
                        { "CostUsd", new BsonDocument("$sum", new BsonDocument("$ifNull", new BsonArray { "$EstimatedCostUsd", 0 })) },
                        { "CostCny", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$EstimatedCostCurrency", "CNY" }), new BsonDocument("$ifNull", new BsonArray { "$EstimatedCost", 0 }), 0 })) },
                        { "Unpriced", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray { new BsonDocument("$eq", new BsonArray { "$CostStatus", "unpriced" }), 1, 0 })) },
                    })
                    .FirstOrDefaultAsync(ct);

                var total = agg?.AsNullableLong("Total") ?? 0;
                var ok = agg?.AsNullableLong("Succeeded") ?? 0;
                var failed = agg?.AsNullableLong("Failed") ?? 0;
                var usd = Math.Round(agg?.AsNullableDecimal("CostUsd") ?? 0m, 4);
                var cny = Math.Round(agg?.AsNullableDecimal("CostCny") ?? 0m, 4);
                var unpriced = agg?.AsNullableLong("Unpriced") ?? 0;
                var rate = total > 0 ? Math.Round(ok * 100.0 / total, 1) : 100.0;

                return ($"近 {range} 共 {total} 次请求，成功率 {rate}%，估算 ${usd} / ¥{cny}，未定价 {unpriced} 次。", new
                {
                    range,
                    totalRequests = total,
                    succeeded = ok,
                    failed,
                    successRatePercent = rate,
                    totalTokens = agg?.AsNullableLong("Tokens") ?? 0,
                    estimatedCostUsd = usd,
                    estimatedCostCny = cny,
                    unpricedRequests = unpriced,
                });
            }

            case "gw_list_platforms":
            {
                var enabledOnly = GetBool(args, "enabledOnly") ?? false;
                var gwPlats = await gatewayDb.GetCollection<BsonDocument>("llmgw_platforms")
                    .Find(fb.Eq("TenantId", caller.TenantId)).ToListAsync(ct);
                var mapPlats = isInternal
                    ? await mapDb.GetCollection<BsonDocument>("llmplatforms").Find(fb.Empty).ToListAsync(ct)
                    : new List<BsonDocument>();
                var gwIds = gwPlats.Select(p => p.GetStringOrEmpty("_id")).ToHashSet(StringComparer.Ordinal);
                var items = gwPlats.Concat(mapPlats.Where(p => !gwIds.Contains(p.GetStringOrEmpty("_id"))))
                    .Where(p => !enabledOnly || (p.AsNullableBool("Enabled") ?? true))
                    .Select(p => new
                    {
                        id = p.GetStringOrEmpty("_id"),
                        name = p.AsNullableString("Name") ?? p.GetStringOrEmpty("_id"),
                        platformType = p.AsNullableString("PlatformType") ?? "openai",
                        enabled = p.AsNullableBool("Enabled") ?? true,
                        hasKey = !string.IsNullOrWhiteSpace(p.AsNullableString("ApiKeyEncrypted")),
                    })
                    .OrderBy(p => p.name, StringComparer.OrdinalIgnoreCase)
                    .ToList();
                return ($"共读取 {items.Count} 个上游供应方。", new { total = items.Count, items });
            }

            case "gw_list_models":
            {
                var platformId = GetStr(args, "platformId");
                var onlyUnpriced = GetBool(args, "onlyUnpriced") ?? false;
                var search = GetStr(args, "search");
                var limit = Math.Clamp(GetInt(args, "limit") ?? 50, 1, 200);

                var gwModels = await gatewayDb.GetCollection<BsonDocument>("llmgw_models")
                    .Find(fb.Eq("TenantId", caller.TenantId)).ToListAsync(ct);
                var mapModels = isInternal
                    ? await mapDb.GetCollection<BsonDocument>("llmmodels").Find(fb.Empty).ToListAsync(ct)
                    : new List<BsonDocument>();
                var gwIds = gwModels.Select(m => m.GetStringOrEmpty("_id")).ToHashSet(StringComparer.Ordinal);
                var all = gwModels.Concat(mapModels.Where(m => !gwIds.Contains(m.GetStringOrEmpty("_id"))));

                var filtered = all.Where(m =>
                {
                    if (!string.IsNullOrWhiteSpace(platformId) && !string.Equals(m.AsNullableString("PlatformId"), platformId, StringComparison.Ordinal))
                        return false;
                    var mName = m.AsNullableString("ModelName") ?? m.AsNullableString("Name") ?? "";
                    if (!string.IsNullOrWhiteSpace(search) && !mName.Contains(search, StringComparison.OrdinalIgnoreCase))
                        return false;
                    if (onlyUnpriced)
                    {
                        var hasAny = m.AsNullableDecimal("InputPricePerMillion").HasValue
                                     || m.AsNullableDecimal("OutputPricePerMillion").HasValue
                                     || m.AsNullableDecimal("PricePerCall").HasValue;
                        if (hasAny) return false;
                    }
                    return true;
                }).Take(limit).Select(m => new
                {
                    id = m.GetStringOrEmpty("_id"),
                    modelName = m.AsNullableString("ModelName") ?? m.AsNullableString("Name") ?? "",
                    displayName = m.AsNullableString("Name"),
                    platformId = m.AsNullableString("PlatformId"),
                    enabled = m.AsNullableBool("Enabled") ?? true,
                    inputPricePerMillion = m.AsNullableDecimal("InputPricePerMillion"),
                    outputPricePerMillion = m.AsNullableDecimal("OutputPricePerMillion"),
                    priceCurrency = m.AsNullableString("PriceCurrency"),
                }).ToList();

                return ($"命中 {filtered.Count} 个模型。", new { count = filtered.Count, items = filtered });
            }

            case "gw_list_logical_models":
            {
                var modelType = GetStr(args, "modelType")?.ToLowerInvariant();
                var docs = await gatewayDb.GetCollection<BsonDocument>("llmgw_logical_models")
                    .Find(fb.Eq("TenantId", caller.TenantId)).ToListAsync(ct);
                var offerings = await gatewayDb.GetCollection<BsonDocument>("llmgw_model_offerings")
                    .Find(fb.Eq("TenantId", caller.TenantId))
                    .Project(Builders<BsonDocument>.Projection.Include("LogicalModelId").Include("Enabled"))
                    .ToListAsync(ct);
                var routeCounts = offerings
                    .Where(o => o.AsNullableBool("Enabled") ?? true)
                    .GroupBy(o => o.AsNullableString("LogicalModelId") ?? "", StringComparer.Ordinal)
                    .ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);

                var items = docs
                    .Where(d => string.IsNullOrWhiteSpace(modelType) || string.Equals(d.AsNullableString("ModelType"), modelType, StringComparison.OrdinalIgnoreCase))
                    .Select(d =>
                    {
                        var id = d.GetStringOrEmpty("_id");
                        return new
                        {
                            id,
                            publicId = d.AsNullableString("PublicId") ?? id,
                            displayName = d.AsNullableString("DisplayName") ?? d.AsNullableString("Name") ?? id,
                            modelType = d.AsNullableString("ModelType") ?? "chat",
                            enabled = d.AsNullableBool("Enabled") ?? true,
                            isDefaultForType = d.AsNullableBool("IsDefaultForType") ?? false,
                            activeRouteCount = routeCounts.GetValueOrDefault(id),
                        };
                    }).ToList();

                return ($"共读取 {items.Count} 个公开模型。", new { total = items.Count, items });
            }

            case "gw_list_app_callers":
            {
                var search = GetStr(args, "search");
                var limit = Math.Clamp(GetInt(args, "limit") ?? 50, 1, 200);
                var filter = caller.IsPlatformAdmin
                    ? fb.Eq("TenantId", caller.TenantId)
                    : fb.And(fb.Eq("TenantId", caller.TenantId), fb.In("TeamId", caller.TeamIds));
                var docs = await gatewayDb.GetCollection<BsonDocument>("llmgw_app_callers").Find(filter).Limit(limit).ToListAsync(ct);
                var items = docs
                    .Where(d => string.IsNullOrWhiteSpace(search)
                                || (d.AsNullableString("AppCallerCode")?.Contains(search, StringComparison.OrdinalIgnoreCase) ?? false))
                    .Select(d => new
                    {
                        id = d.GetStringOrEmpty("_id"),
                        appCallerCode = d.AsNullableString("AppCallerCode") ?? "",
                        title = d.AsNullableString("Title"),
                        teamId = d.AsNullableString("TeamId"),
                        status = d.AsNullableString("Status") ?? "active",
                        monthlyBudgetUsd = d.AsNullableDecimal("MonthlyBudgetUsd"),
                    }).ToList();

                return ($"共读取 {items.Count} 个业务调用方。", new { total = items.Count, items });
            }

            case "gw_list_service_keys":
            {
                var teamIdFilter = GetStr(args, "teamId");
                var onlyEnabled = GetBool(args, "onlyEnabled") ?? false;
                var filters = new List<FilterDefinition<BsonDocument>> { fb.Eq("TenantId", caller.TenantId) };
                if (!caller.IsPlatformAdmin)
                {
                    if (caller.TeamIds.Count > 0)
                        filters.Add(fb.Or(fb.In("TeamId", caller.TeamIds), fb.Eq("CreatedByUserId", caller.UserId ?? "")));
                    else
                        filters.Add(fb.Eq("CreatedByUserId", caller.UserId ?? ""));
                }
                if (!string.IsNullOrWhiteSpace(teamIdFilter))
                    filters.Add(fb.Eq("TeamId", teamIdFilter));
                if (onlyEnabled)
                    filters.Add(fb.Eq("Enabled", true));

                var docs = await gatewayDb.GetCollection<BsonDocument>("llmgw_service_keys")
                    .Find(fb.And(filters))
                    .Sort(Builders<BsonDocument>.Sort.Descending("CreatedAt"))
                    .Limit(200)
                    .ToListAsync(ct);

                var items = docs.Select(k => new
                {
                    id = k.GetStringOrEmpty("_id"),
                    name = k.AsNullableString("Name") ?? "",
                    keyPrefix = k.AsNullableString("KeyPrefix") ?? "gwk_",
                    teamId = k.AsNullableString("TeamId"),
                    enabled = k.AsNullableBool("Enabled") ?? false,
                    scopes = k.AsStringList("Scopes"),
                    rateLimitPerMinute = k.AsNullableInt("RateLimitPerMinute"),
                    lastUsedAt = k.AsNullableUtcDateTime("LastUsedAt").ToIso(),
                    expiresAt = k.AsNullableUtcDateTime("ExpiresAt").ToIso(),
                }).ToList();

                return ($"共读取 {items.Count} 把接入密钥（已隐藏明文与哈希）。", new { total = items.Count, items });
            }

            case "gw_query_logs":
            {
                var hours = Math.Clamp(GetInt(args, "hours") ?? 24, 1, 720);
                var limit = Math.Clamp(GetInt(args, "limit") ?? 20, 1, 50);
                var status = GetStr(args, "status");
                var model = GetStr(args, "model");
                var appCallerCode = GetStr(args, "appCallerCode");
                var requestId = GetStr(args, "requestId");

                var filter = BuildScopedLogFilter(caller, nowUtc.AddHours(-hours), nowUtc);
                if (!string.IsNullOrWhiteSpace(status)) filter &= fb.Eq("Status", status);
                if (!string.IsNullOrWhiteSpace(model)) filter &= fb.Regex("Model", new BsonRegularExpression(System.Text.RegularExpressions.Regex.Escape(model), "i"));
                if (!string.IsNullOrWhiteSpace(appCallerCode)) filter &= fb.Eq("AppCallerCode", appCallerCode);
                if (!string.IsNullOrWhiteSpace(requestId)) filter &= fb.Eq("RequestId", requestId);

                var docs = await gatewayDb.GetCollection<BsonDocument>("llmrequestlogs")
                    .Find(filter)
                    .Sort(Builders<BsonDocument>.Sort.Descending("StartedAt"))
                    .Limit(limit)
                    .ToListAsync(ct);

                var items = docs.Select(d => new
                {
                    requestId = d.AsNullableString("RequestId") ?? d.GetStringOrEmpty("_id"),
                    status = d.AsNullableString("Status"),
                    model = d.AsNullableString("Model"),
                    platformName = d.AsNullableString("PlatformName"),
                    appCallerCode = d.AsNullableString("AppCallerCode"),
                    durationMs = d.AsNullableLong("DurationMs"),
                    estimatedCostUsd = d.AsNullableDecimal("EstimatedCostUsd"),
                    error = d.AsNullableString("Error"),
                    startedAt = d.AsNullableUtcDateTime("StartedAt").ToIso(),
                }).ToList();

                return ($"查询到 {items.Count} 条最近请求记录。", new { count = items.Count, items });
            }

            case "gw_collect_missing_pricing":
            {
                var preferOffline = GetBool(args, "preferOffline") ?? false;
                var result = await AutoPricingCollectorEndpoints.CollectMissingPricingAsync(
                    gatewayDb, mapDb, caller.TenantId, internalTenantId, preferOffline, ct);
                return ($"扫描 {result.ScannedCount} 个未定价模型，命中 {result.MatchedCount} 条补价提案（未命中 {result.UnmatchedCount} 条）。", result);
            }

            case "gw_check_failover_readiness":
            {
                var onlyRisky = GetBool(args, "onlyRisky") ?? false;
                var logicals = await gatewayDb.GetCollection<BsonDocument>("llmgw_logical_models")
                    .Find(fb.And(fb.Eq("TenantId", caller.TenantId), fb.Ne("Enabled", false))).ToListAsync(ct);
                var offerings = await gatewayDb.GetCollection<BsonDocument>("llmgw_model_offerings")
                    .Find(fb.And(fb.Eq("TenantId", caller.TenantId), fb.Ne("Enabled", false))).ToListAsync(ct);

                var checks = logicals.Select(l =>
                {
                    var id = l.GetStringOrEmpty("_id");
                    var routes = offerings.Where(o => string.Equals(o.AsNullableString("LogicalModelId"), id, StringComparison.Ordinal)).ToList();
                    var risk = routes.Count switch
                    {
                        0 => "unbound",
                        1 => "single_point",
                        _ => "ready",
                    };
                    return new
                    {
                        logicalModelId = id,
                        publicId = l.AsNullableString("PublicId") ?? id,
                        modelType = l.AsNullableString("ModelType") ?? "chat",
                        activeRouteCount = routes.Count,
                        status = risk,
                        advice = risk switch
                        {
                            "unbound" => "当前无可用线路，建议立即绑定主备模型",
                            "single_point" => "仅有 1 条线路，建议补充备用上游防止单点中断",
                            _ => "已配置多线路容灾",
                        },
                    };
                }).Where(c => !onlyRisky || c.status != "ready").ToList();

                var riskyCount = checks.Count(c => c.status != "ready");
                return ($"共检查 {logicals.Count} 个公开模型，发现 {riskyCount} 个单点/未绑定风险项。", new { total = logicals.Count, riskyCount, items = checks });
            }

            case "gw_get_platform_governance":
            {
                var gov = await SplitGovernanceEndpoints.BuildPlatformGovernanceAsync(
                    gatewayDb, mapDb, caller.TenantId, internalTenantId, ct);
                return ($"平台共 {gov.TotalKeys} 把密钥（活跃 {gov.ActiveKeys}，高风险 {gov.HighRiskKeys}），30 天估算 ${gov.TenantLimits.SpentUsd30d}。", gov);
            }

            case "gw_get_team_governance":
            {
                var gov = await SplitGovernanceEndpoints.BuildTeamGovernanceAsync(
                    gatewayDb, caller.TenantId, caller.IsPlatformAdmin ? null : caller.TeamIds, ct);
                return ($"共 {gov.Teams.Count} 个可见团队，{gov.PendingRequestCount} 条待审批密钥申请。", gov);
            }

            case "gw_query_user_audit_timeline":
            {
                var actor = GetStr(args, "actor") ?? caller.Username;
                var hours = Math.Clamp(GetInt(args, "hours") ?? 168, 1, 2160);
                var category = (GetStr(args, "category") ?? "all").ToLowerInvariant();
                var timeline = await TamperEvidentAuditEndpoints.BuildUserTimelineAsync(
                    gatewayDb, caller.TenantId, actor, nowUtc.AddHours(-hours), nowUtc, category, ct);
                return ($"成员 {actor} 近 {hours} 小时共 {timeline.Summary.TotalEvents} 条轨迹（登录 {timeline.Summary.AuthCount}、配置 {timeline.Summary.ConfigCount}、密钥 {timeline.Summary.KeyCount}、MCP {timeline.Summary.McpCount}、流量桶 {timeline.Summary.TrafficBuckets}）。", timeline);
            }

            case "gw_verify_audit_chain":
            {
                var limit = Math.Clamp(GetInt(args, "limit") ?? 500, 1, 5000);
                var result = await TamperEvidentAuditEndpoints.BuildIntegrityAsync(
                    gatewayDb, caller.TenantId, limit, ct);
                return (result.Verified
                    ? $"审计哈希链完整：已校验 {result.CheckedCount} 条上链记录，最新序号 #{result.LatestSequence}。"
                    : $"告警：审计哈希链发现 {result.TamperedIds.Count} 处异常！", result);
            }

            case "gw_create_service_key":
            {
                var name = GetStr(args, "name")?.Trim();
                var teamId = GetStr(args, "teamId")?.Trim();
                if (string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(teamId))
                    throw new InvalidOperationException("name 与 teamId 为必填项。");
                if (!caller.IsPlatformAdmin && !caller.TeamIds.Contains(teamId, StringComparer.Ordinal))
                    throw new InvalidOperationException("无权为非本人所属团队签发密钥。");

                var appCaller = GetStr(args, "appCallerCode")?.Trim() ?? "team.default::chat";
                if (appCaller.Contains('*', StringComparison.Ordinal))
                    throw new InvalidOperationException("安全策略禁止通过 MCP 签发通配权限密钥。");
                var rpm = Math.Clamp(GetInt(args, "rateLimitPerMinute") ?? 60, 1, 100_000);
                var allowMcp = GetBool(args, "allowMcp") ?? false;
                var expiresDays = Math.Clamp(GetInt(args, "expiresInDays") ?? 90, 1, 365);

                var scopes = allowMcp
                    ? new[] { "invoke", "stream:invoke", "route:read", "readiness:read", "mcp" }
                    : new[] { "invoke", "stream:invoke", "route:read" };

                var secretBytes = RandomNumberGenerator.GetBytes(32);
                var plainKey = "gwk_" + Convert.ToBase64String(secretBytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
                var keyPrefix = plainKey[..Math.Min(plainKey.Length, 12)];
                var keyHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(plainKey))).ToLowerInvariant();
                var id = Guid.NewGuid().ToString("N");
                var now = AuditHashChain.NormalizeToMillisecondUtc(DateTime.UtcNow);

                await gatewayDb.GetCollection<BsonDocument>("llmgw_service_keys").InsertOneAsync(new BsonDocument
                {
                    { "_id", id },
                    { "TenantId", caller.TenantId },
                    { "TeamId", teamId },
                    { "Name", name },
                    { "KeyPrefix", keyPrefix },
                    { "KeyHash", keyHash },
                    { "CreatedByUserId", caller.UserId ?? "" },
                    { "CreatedByUsername", caller.Username },
                    { "Enabled", true },
                    { "SourceSystem", "external" },
                    { "ClientCode", "mcp-issued" },
                    { "Environment", "production" },
                    { "Purpose", "external-platform" },
                    { "AppCallerCodes", new BsonArray(new[] { appCaller }) },
                    { "IngressProtocols", new BsonArray(new[] { "openai-compatible", "gw-native" }) },
                    { "Scopes", new BsonArray(scopes) },
                    { "AllowedCidrs", new BsonArray() },
                    { "RateLimitPerMinute", rpm },
                    { "RotationState", "active" },
                    { "IssuanceState", "issued" },
                    { "ExpiresAt", now.AddDays(expiresDays) },
                    { "CreatedAt", now },
                    { "UpdatedAt", now },
                }, cancellationToken: ct);

                await gatewayDb.GetCollection<BsonDocument>("llmgw_service_key_directory").InsertOneAsync(new BsonDocument
                {
                    { "_id", id },
                    { "KeyHash", keyHash },
                    { "TenantId", caller.TenantId },
                    { "ServiceKeyId", id },
                    { "CreatedAt", now },
                }, cancellationToken: ct);

                return ($"已签发限额密钥 {name}（前缀 {keyPrefix}，限流 {rpm} RPM），明文仅展示一次。", new
                {
                    id,
                    name,
                    keyPrefix,
                    teamId,
                    rateLimitPerMinute = rpm,
                    scopes,
                    plainKeyOnce = plainKey,
                    expiresAt = now.AddDays(expiresDays).ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
                });
            }

            case "gw_apply_pricing_batch":
            {
                if (!args.HasValue || !args.Value.TryGetProperty("items", out var itemsEl) || itemsEl.ValueKind != JsonValueKind.Array)
                    throw new InvalidOperationException("items 必须是补价提案数组。");
                var parsed = JsonSerializer.Deserialize<List<AutoPricingApplyItemDto>>(
                    itemsEl.GetRawText(),
                    new JsonSerializerOptions { PropertyNameCaseInsensitive = true }) ?? new();
                var result = await AutoPricingCollectorEndpoints.ApplyProposalsAsync(
                    gatewayDb, mapDb, caller.TenantId, internalTenantId,
                    caller.UserId, caller.Username, remoteIp, userAgent, parsed, ct);
                return (result.Message, result);
            }

            case "gw_switch_default_model":
            {
                var modelType = GetStr(args, "modelType")?.Trim().ToLowerInvariant();
                var target = GetStr(args, "targetLogicalModelId")?.Trim();
                if (string.IsNullOrWhiteSpace(modelType) || string.IsNullOrWhiteSpace(target))
                    throw new InvalidOperationException("modelType 与 targetLogicalModelId 为必填项。");

                var col = gatewayDb.GetCollection<BsonDocument>("llmgw_logical_models");
                var targetDoc = await col.Find(fb.And(
                    fb.Eq("TenantId", caller.TenantId),
                    fb.Or(fb.Eq("_id", target), fb.Eq("PublicId", target)))).FirstOrDefaultAsync(ct);
                if (targetDoc is null)
                    throw new InvalidOperationException($"未找到公开模型：{target}");

                var targetId = targetDoc.GetStringOrEmpty("_id");
                await col.UpdateManyAsync(
                    fb.And(fb.Eq("TenantId", caller.TenantId), fb.Eq("ModelType", modelType)),
                    Builders<BsonDocument>.Update.Set("IsDefaultForType", false).Set("UpdatedAt", nowUtc),
                    cancellationToken: ct);
                await col.UpdateOneAsync(
                    fb.And(fb.Eq("TenantId", caller.TenantId), fb.Eq("_id", targetId)),
                    Builders<BsonDocument>.Update.Set("IsDefaultForType", true).Set("UpdatedAt", nowUtc),
                    cancellationToken: ct);

                return ($"已将 {modelType} 默认公开模型切换为 {targetDoc.AsNullableString("PublicId") ?? targetId}。", new
                {
                    modelType,
                    newDefaultId = targetId,
                    publicId = targetDoc.AsNullableString("PublicId") ?? targetId,
                });
            }

            case "gw_revoke_service_key":
            {
                var keyId = GetStr(args, "keyId")?.Trim();
                if (string.IsNullOrWhiteSpace(keyId))
                    throw new InvalidOperationException("keyId 不能为空。");
                var col = gatewayDb.GetCollection<BsonDocument>("llmgw_service_keys");
                var filter = fb.And(fb.Eq("TenantId", caller.TenantId), fb.Eq("_id", keyId));
                if (!caller.IsPlatformAdmin)
                    filter &= fb.In("TeamId", caller.TeamIds);
                var upd = await col.UpdateOneAsync(
                    filter,
                    Builders<BsonDocument>.Update
                        .Set("Enabled", false)
                        .Set("RotationState", "revoked")
                        .Set("RevokedAt", nowUtc)
                        .Set("RevokedByUsername", caller.Username)
                        .Set("UpdatedAt", nowUtc),
                    cancellationToken: ct);
                if (upd.MatchedCount == 0)
                    throw new InvalidOperationException("未找到该密钥或无权撤销。");
                return ($"已安全撤销密钥 {keyId}。", new { keyId, enabled = false, rotationState = "revoked" });
            }

            case "gw_update_platform_limits":
            {
                var monthly = GetDecimal(args, "monthlyBudgetUsd");
                var reserve = GetDecimal(args, "budgetReservationUsd");
                var rpm = GetInt(args, "rateLimitPerMinute");
                if (monthly.HasValue != reserve.HasValue)
                    throw new InvalidOperationException("设置月预算时必须同时提供 budgetReservationUsd。");
                if (monthly is < 0 || reserve is < 0 || rpm is < 1)
                    throw new InvalidOperationException("预算/预占不能为负，RPM 须为正整数。");

                var tenantsCol = gatewayDb.GetCollection<LlmGwTenant>("llmgw_tenants");
                await tenantsCol.UpdateOneAsync(
                    t => t.Id == caller.TenantId,
                    Builders<LlmGwTenant>.Update
                        .Set(t => t.MonthlyBudgetUsd, monthly)
                        .Set(t => t.BudgetReservationUsd, reserve)
                        .Set(t => t.RateLimitPerMinute, rpm)
                        .Set(t => t.UpdatedAt, nowUtc),
                    cancellationToken: ct);

                return ("已更新租户级总硬限制。", new
                {
                    monthlyBudgetUsd = monthly,
                    budgetReservationUsd = reserve,
                    rateLimitPerMinute = rpm,
                });
            }

            case "gw_delete_or_unbind_entity":
            {
                var entityType = (GetStr(args, "entityType") ?? "").Trim().ToLowerInvariant();
                var entityId = GetStr(args, "entityId")?.Trim();
                var mode = (GetStr(args, "mode") ?? "disable").Trim().ToLowerInvariant();
                if (string.IsNullOrWhiteSpace(entityId))
                    throw new InvalidOperationException("entityId 不能为空。");

                var collectionName = entityType switch
                {
                    "offering" => "llmgw_model_offerings",
                    "logical_model" => "llmgw_logical_models",
                    "app_caller" => "llmgw_app_callers",
                    "platform" => "llmgw_platforms",
                    _ => throw new InvalidOperationException($"不支持的 entityType：{entityType}"),
                };

                var col = gatewayDb.GetCollection<BsonDocument>(collectionName);
                var filter = fb.And(fb.Eq("TenantId", caller.TenantId), fb.Eq("_id", entityId));
                if (mode == "delete")
                {
                    var del = await col.DeleteOneAsync(filter, ct);
                    if (del.DeletedCount == 0) throw new InvalidOperationException("未找到目标实体。");
                    return ($"已删除 {entityType}（{entityId}）。", new { entityType, entityId, mode, deleted = true });
                }

                var update = entityType == "app_caller"
                    ? Builders<BsonDocument>.Update.Set("Status", "disabled").Set("UpdatedAt", nowUtc)
                    : Builders<BsonDocument>.Update.Set("Enabled", false).Set("UpdatedAt", nowUtc);
                var res = await col.UpdateOneAsync(filter, update, cancellationToken: ct);
                if (res.MatchedCount == 0) throw new InvalidOperationException("未找到目标实体。");
                return ($"已执行 {mode}：{entityType}（{entityId}）。", new { entityType, entityId, mode, updated = true });
            }

            default:
                throw new InvalidOperationException($"未实现工具处理器：{tool.Name}");
        }
    }

    private static FilterDefinition<BsonDocument> BuildScopedLogFilter(McpCallerIdentity caller, DateTime fromUtc, DateTime toUtc)
    {
        var fb = Builders<BsonDocument>.Filter;
        var baseFilter = fb.And(
            fb.Eq("TenantId", caller.TenantId),
            fb.Gte("StartedAt", fromUtc),
            fb.Lte("StartedAt", toUtc));
        if (caller.IsPlatformAdmin) return baseFilter;

        var scopes = new List<FilterDefinition<BsonDocument>>();
        if (caller.TeamIds.Count > 0) scopes.Add(fb.In("TeamId", caller.TeamIds));
        if (!string.IsNullOrWhiteSpace(caller.ServiceKeyId)) scopes.Add(fb.Eq("ServiceKeyId", caller.ServiceKeyId));
        if (!string.IsNullOrWhiteSpace(caller.UserId)) scopes.Add(fb.Eq("UserId", caller.UserId));
        if (!string.IsNullOrWhiteSpace(caller.ExternalUserId)) scopes.Add(fb.Eq("UserId", caller.ExternalUserId));
        return scopes.Count == 0 ? baseFilter & fb.Eq("_id", "__none__") : baseFilter & fb.Or(scopes);
    }

    private static McpCallerIdentity FromTenantAccess(TenantAccessContext access)
        => new(
            access.TenantId,
            access.UserId,
            access.Username,
            access.Role,
            access.TeamIds,
            IsServiceKey: false,
            ServiceKeyId: null,
            KeyScopes: Array.Empty<string>(),
            ExternalUserId: access.ExternalUserId);

    private static async Task<McpCallerIdentity?> AuthenticateMcpCallerAsync(
        HttpContext http,
        IMongoDatabase gatewayDb,
        CancellationToken ct)
    {
        // 路径 1：控制台已鉴权 JWT（手动解析 TenantAccess，因为 AllowAnonymous 跳过了租户中间件）
        if (http.User.Identity?.IsAuthenticated == true
            && !http.User.HasClaim(c => c.Type == "mcp" && c.Value == "1"))
        {
            var access = await TenantAccess.ResolveAsync(
                http,
                gatewayDb.GetCollection<LlmGwUser>("llmgw_console_users"),
                gatewayDb.GetCollection<LlmGwMembership>("llmgw_memberships"),
                gatewayDb.GetCollection<LlmGwTenant>("llmgw_tenants"),
                gatewayDb.GetCollection<LlmGwTeam>("llmgw_teams"),
                ct);
            if (access is not null)
                return FromTenantAccess(access);
        }

        // 路径 2：Service Key（Bearer gwk_... 或 X-Gateway-Key）
        var authHeader = http.Request.Headers.Authorization.ToString();
        string? rawKey = null;
        if (authHeader.StartsWith("Bearer gwk_", StringComparison.OrdinalIgnoreCase))
            rawKey = authHeader["Bearer ".Length..].Trim();
        else if (http.Request.Headers.TryGetValue("X-Gateway-Key", out var xKey))
            rawKey = xKey.ToString().Trim();

        if (string.IsNullOrWhiteSpace(rawKey) || !rawKey.StartsWith("gwk_", StringComparison.Ordinal))
            return null;

        var keyHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(rawKey))).ToLowerInvariant();
        var fb = Builders<BsonDocument>.Filter;
        var keyDoc = await gatewayDb.GetCollection<BsonDocument>("llmgw_service_keys")
            .Find(fb.And(fb.Eq("KeyHash", keyHash), fb.Eq("Enabled", true)))
            .FirstOrDefaultAsync(ct);

        if (keyDoc is null) return null;
        var issuanceState = keyDoc.AsNullableString("IssuanceState");
        if (!string.IsNullOrWhiteSpace(issuanceState) && !string.Equals(issuanceState, "issued", StringComparison.Ordinal))
            return null;
        var expiresAt = keyDoc.AsNullableUtcDateTime("ExpiresAt");
        if (expiresAt.HasValue && expiresAt.Value <= DateTime.UtcNow)
            return null;

        var scopes = keyDoc.AsStringList("Scopes");
        var hasMcpScope = scopes.Any(s => s is "mcp" or "mcp:read" or "mcp:write" or "*" or "route:read" or "readiness:read" or "request:read");
        if (!hasMcpScope) return null;

        var teamId = keyDoc.AsNullableString("TeamId");
        var teamIds = string.IsNullOrWhiteSpace(teamId) ? new List<string>() : new List<string> { teamId };

        return new McpCallerIdentity(
            TenantId: keyDoc.GetStringOrEmpty("TenantId"),
            UserId: keyDoc.AsNullableString("CreatedByUserId"),
            Username: $"key:{keyDoc.AsNullableString("KeyPrefix") ?? keyDoc.GetStringOrEmpty("_id")}",
            Role: LlmGwTenantRoles.Developer,
            TeamIds: teamIds,
            IsServiceKey: true,
            ServiceKeyId: keyDoc.GetStringOrEmpty("_id"),
            KeyScopes: scopes);
    }

    private static string? GetStr(JsonElement? args, string key)
        => args.HasValue && args.Value.ValueKind == JsonValueKind.Object
           && args.Value.TryGetProperty(key, out var el) && el.ValueKind == JsonValueKind.String
            ? el.GetString()
            : null;

    private static bool? GetBool(JsonElement? args, string key)
        => args.HasValue && args.Value.ValueKind == JsonValueKind.Object
           && args.Value.TryGetProperty(key, out var el)
           && (el.ValueKind == JsonValueKind.True || el.ValueKind == JsonValueKind.False)
            ? el.GetBoolean()
            : null;

    private static int? GetInt(JsonElement? args, string key)
    {
        if (!args.HasValue || args.Value.ValueKind != JsonValueKind.Object
            || !args.Value.TryGetProperty(key, out var el))
            return null;
        if (el.ValueKind == JsonValueKind.Number && el.TryGetInt32(out var i)) return i;
        if (el.ValueKind == JsonValueKind.String && int.TryParse(el.GetString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)) return parsed;
        return null;
    }

    private static decimal? GetDecimal(JsonElement? args, string key)
    {
        if (!args.HasValue || args.Value.ValueKind != JsonValueKind.Object
            || !args.Value.TryGetProperty(key, out var el))
            return null;
        if (el.ValueKind == JsonValueKind.Number && el.TryGetDecimal(out var d)) return d;
        if (el.ValueKind == JsonValueKind.String && decimal.TryParse(el.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed)) return parsed;
        return null;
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
