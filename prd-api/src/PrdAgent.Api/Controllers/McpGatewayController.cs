using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Mcp;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers;

/// <summary>
/// MAP MCP 连接器网关 —— 把 MAP 的开放接口翻译成 MCP（Model Context Protocol）工具，
/// 让 Claude / Codex 等支持 MCP 的客户端把 MAP 当"连接器"接入。
///
/// 传输：Streamable HTTP（单端点 POST /mcp，JSON-RPC 2.0）。
/// 鉴权：复用 sk-ak AgentApiKey（ApiKey 认证方案）。网关只读 scope claim，不自己验密钥。
/// 工具来源：
///   1. 内置工具（McpBuiltinTools）—— 海鲜市场 / 知识库，固定 scope
///   2. 动态工具 —— AgentOpenEndpoint 登记表，agent.* scope
/// tools/call 回环转发当前 Bearer 到真实接口，真实接口的鉴权/权限仍是最终闸门（零业务侵入）。
///
/// 设计文档：doc/design.platform.map-mcp-connector.md
/// </summary>
[ApiController]
[Route("api/mcp")]
[Authorize(AuthenticationSchemes = "ApiKey")]
public class McpGatewayController : ControllerBase
{
    private const string ProtocolVersionDefault = "2025-06-18";
    private const string ServerName = "MAP MCP Connector";
    private const string ServerVersion = "1.0.0";

    private readonly MongoDbContext _db;
    private readonly IHttpClientFactory _httpFactory;
    private readonly IServer _server;
    private readonly ILogger<McpGatewayController> _logger;
    private readonly McpUsageService _usage;
    private readonly McpLoopbackSignal _loopback;

    public McpGatewayController(
        MongoDbContext db,
        IHttpClientFactory httpFactory,
        IServer server,
        ILogger<McpGatewayController> logger,
        McpUsageService usage,
        McpLoopbackSignal loopback)
    {
        _db = db;
        _httpFactory = httpFactory;
        _server = server;
        _logger = logger;
        _usage = usage;
        _loopback = loopback;
    }

    /// <summary>
    /// 一个 JSON-RPC 批量请求里最多几条。
    ///
    /// 取 50：真实客户端的批量是「把几个初始化调用打个包」，个位数到十几条；
    /// 而它要挡的是「一个包里塞几千条」——两者之间差着两个数量级，不必卡得很紧。
    /// </summary>
    internal const int MaxBatchItems = 50;

    /// <summary>MCP 主端点。接收 JSON-RPC（单条或批量），返回 JSON-RPC 响应。</summary>
    [HttpPost]
    public async Task<IActionResult> Handle(CancellationToken ct)
    {
        string raw;
        using (var reader = new StreamReader(Request.Body, Encoding.UTF8))
            raw = await reader.ReadToEndAsync(ct);

        JsonNode? root;
        try { root = JsonNode.Parse(raw); }
        catch { return JsonRpc(RpcError(null, -32700, "Parse error")); }

        if (root is JsonArray arr)
        {
            // 批量条数先收住，再开始逐条派发。
            //
            // 外层那道限流看到的是**一个** HTTP 请求，而这个数组里可以装几千条 tools/call ——
            // 每一条都会走一遍 CheckRateAsync，那里是先查一次 Mongo 拿密钥、再看内存窗口，
            // 于是「这把钥匙这一分钟早就超了」也拦不住前面那几千次数据库往返；
            // 装的若是 ping，则是几千条响应拼成一个巨大的 body。
            // 一个还没超过请求体上限的包，就能把这两样各来一遍。
            //
            // 收在派发之前而不是派发之中：进了循环再判，前面那部分已经打出去了。
            if (arr.Count > MaxBatchItems)
                return JsonRpc(RpcError(null, -32600,
                    $"一次最多 {MaxBatchItems} 条，收到 {arr.Count} 条。请拆成多个请求分批发。"));

            var responses = new JsonArray();
            foreach (var item in arr)
            {
                var r = await HandleOneAsync(item, ct);
                if (r != null) responses.Add(r);
            }
            return responses.Count == 0 ? StatusCode(202) : (IActionResult)JsonRpc(responses);
        }

        var single = await HandleOneAsync(root, ct);
        return single == null ? StatusCode(202) : (IActionResult)JsonRpc(single);
    }

    /// <summary>本网关不提供 GET 服务端推流（v1 工具均为一次性返回）。</summary>
    [HttpGet]
    public IActionResult Get() => StatusCode(405);

    // ======================================================================
    // JSON-RPC 分发
    // ======================================================================

    private async Task<JsonNode?> HandleOneAsync(JsonNode? msg, CancellationToken ct)
    {
        if (msg is not JsonObject obj)
            return RpcError(null, -32600, "Invalid Request");

        // 非抛出式读取 method（客户端可能发 "method": 1 等畸形值，GetValue<string> 会抛 → 500）。
        var method = AsString(obj["method"]);

        // JSON-RPC 2.0：通知 = "id" 成员【缺失】（不是 id:null）。只有缺失才不回响应；
        // 显式 "id": null 仍是请求，须回带 null id 的响应（否则该客户端会一直等）。
        var hasId = obj.TryGetPropertyValue("id", out var idNode);
        if (!hasId) return null;
        var id = idNode;

        if (string.IsNullOrEmpty(method))
            return RpcError(id, -32600, "Invalid Request: method 必须是非空字符串");

        switch (method)
        {
            case "initialize":
                return RpcResult(id, BuildInitializeResult(obj));
            case "ping":
                return RpcResult(id, new JsonObject());
            case "tools/list":
                return RpcResult(id, await BuildToolsListAsync(ct));
            case "tools/call":
                return await HandleToolsCallAsync(id, obj["params"] as JsonObject, ct);
            default:
                return RpcError(id, -32601, $"Method not found: {method}");
        }
    }

    private JsonObject BuildInitializeResult(JsonObject request)
    {
        // 仅实现一个协议版本：始终回我方支持的版本，不回声客户端任意版本（符合 MCP 协商语义，
        // 版本不一致时由客户端决定是否继续），避免谎称支持任意 revision。
        return new JsonObject
        {
            ["protocolVersion"] = ProtocolVersionDefault,
            ["capabilities"] = new JsonObject { ["tools"] = new JsonObject() },
            ["instructions"] = "使用 MAP 技能，先以 tools/list 核对当前授权。操作说明见同实例 /api/official-skills/map-agent/SKILL.md。写入和动态工具须提供 clientRequestId，每次操作使用新值，重试复用。仅在用户明确授权后进行发布、删除和通知。",
            ["serverInfo"] = new JsonObject { ["name"] = ServerName, ["version"] = ServerVersion },
        };
    }

    // ======================================================================
    // tools/list
    // ======================================================================

    private async Task<JsonObject> BuildToolsListAsync(CancellationToken ct)
    {
        var scopes = OwnedScopes();
        var boundUserId = User.FindFirst("boundUserId")?.Value;
        var blockDestructive = IsBlockDestructive();
        var readOnly = IsReadOnly();
        var tools = new JsonArray();

        // 内置工具：持有对应固定 scope（含写隐含读）才可见；开启仅只读或防破坏保护时同步过滤受限工具
        foreach (var t in McpBuiltinTools.All)
        {
            if (readOnly && McpDestructiveActions.IsBlockedUnderReadOnly(t.Method, t.PathTemplate))
                continue;
            if (blockDestructive && McpDestructiveActions.IsBlockedUnderNoDelete(t.Method, t.PathTemplate))
                continue;
            if (ScopeSatisfies(scopes, t.RequiredScope))
                tools.Add(BuiltinToolToJson(t));
        }

        // 动态工具：AgentOpenEndpoint 登记表，scope 交集 + 反向白名单过滤
        var endpoints = await _db.AgentOpenEndpoints.Find(e => e.IsActive).ToListAsync(ct);
        foreach (var e in endpoints)
        {
            if (!DynamicToolVisible(e, scopes, boundUserId, blockDestructive, readOnly)) continue;
            tools.Add(DynamicToolToJson(e));
        }

        return new JsonObject { ["tools"] = tools };
    }

    /// <summary>
    /// 这条登记的开放接口，对持这组 scope 的密钥可不可见。
    ///
    /// 判据只此一处：接入台的「这把钥匙能看到什么」自检要跟 tools/list 报同一份清单，
    /// 各写一份必然漂 —— 自检说 0 个工具、实际连上去有一堆，或者反过来。
    /// </summary>
    internal static bool DynamicToolVisible(
        AgentOpenEndpoint e,
        HashSet<string> scopes,
        string? boundUserId,
        bool blockDestructive = false,
        bool readOnly = false)
    {
        if (!e.IsActive) return false;
        // 通用登记接口与托管内置工具采用不同的注册路径。
        if (IsDestructiveEndpoint(e)) return false;
        if (readOnly && McpDestructiveActions.IsBlockedUnderReadOnly(e.HttpMethod, e.Path)) return false;
        if (blockDestructive && McpDestructiveActions.IsBlockedUnderNoDelete(e.HttpMethod, e.Path)) return false;
        var reqScopes = e.RequiredScopes ?? new List<string>();
        if (!reqScopes.Any(scopes.Contains)) return false;
        if (e.AllowedCallerUserIds is { Count: > 0 } wl && (boundUserId == null || !wl.Contains(boundUserId)))
            return false;
        return true;
    }

    /// <summary>动态登记接口在工具列举和调用时使用同一个方法与路径判据。</summary>
    internal static bool IsDestructiveEndpoint(AgentOpenEndpoint e)
        => McpDestructiveActions.IsDestructiveRequest(e.HttpMethod, e.Path);

    internal static JsonObject BuiltinToolToJson(McpToolDef t)
    {
        var props = new JsonObject();
        var required = new JsonArray();
        foreach (var p in t.Params)
        {
            var ps = new JsonObject { ["type"] = p.Type, ["description"] = p.Description };
            // 数组参数必须带 items：不少客户端（OpenAI 系）遇到没有 items 的 array schema 会整张工具表拒收。
            if (p.Type == "array")
                ps["items"] = p.ItemsType == null ? new JsonObject() : new JsonObject { ["type"] = p.ItemsType };
            if (p.EnumValues is { Length: > 0 })
            {
                var ea = new JsonArray();
                foreach (var v in p.EnumValues) ea.Add(v);
                ps["enum"] = ea;
            }
            props[p.Name] = ps;
            if (p.Required) required.Add(p.Name);
        }
        // 准入层已读取此标识；未声明领域参数的工具也须向客户端公开入口。
        // 写入还需通过任务准入，普通 MCP 客户端未必能加自定义头或分配 UUID 型 RPC id。
        if (!props.ContainsKey("clientRequestId"))
            props["clientRequestId"] = new JsonObject
            {
                ["type"] = "string",
                ["maxLength"] = 256,
                ["description"] = "本次逻辑操作的稳定标识；每次新操作使用新值，重试保持标识和原始请求不变。也可由客户端通过 Idempotency-Key 请求头提供。",
            };
        if (!HttpMethods.IsGet(t.Method) && !required.Any(field => field?.GetValue<string>() == "clientRequestId"))
            required.Add("clientRequestId");
        var schema = new JsonObject { ["type"] = "object", ["properties"] = props };
        if (t.RejectUnknownArguments) schema["additionalProperties"] = false;
        if (required.Count > 0) schema["required"] = required;
        return new JsonObject
        {
            ["name"] = t.Name,
            ["description"] = t.Description,
            ["inputSchema"] = schema,
        };
    }

    private static JsonObject DynamicToolToJson(AgentOpenEndpoint e)
    {
        var desc = string.IsNullOrWhiteSpace(e.Description) ? e.Title : $"{e.Title} — {e.Description}";
        var schema = InferSchema(e.RequestExampleJson);
        AddPathParamsAsRequired(schema, e.Path);
        // 动态接口同样经过任务准入，GET 也需要稳定的逻辑请求标识。
        if (schema["properties"] is not JsonObject props) schema["properties"] = props = new JsonObject();
        props["clientRequestId"] ??= new JsonObject { ["type"] = "string", ["maxLength"] = 256,
            ["description"] = "每次操作使用新标识，同一次重试保持不变。" };
        if (schema["required"] is not JsonArray required) schema["required"] = required = new JsonArray();
        if (!required.Any(field => field?.GetValue<string>() == "clientRequestId")) required.Add("clientRequestId");
        return new JsonObject
        {
            ["name"] = DynamicToolName(e),
            ["description"] = desc,
            ["inputSchema"] = schema,
        };
    }

    /// <summary>把 Path 里的 {param} 占位补进 inputSchema 的 properties + required；
    /// 否则 MCP 客户端不知道要传该值，路径替换后残留 {param} 致下游 404。</summary>
    private static void AddPathParamsAsRequired(JsonObject schema, string path)
    {
        if (string.IsNullOrEmpty(path)) return;
        if (schema["properties"] is not JsonObject props)
        {
            props = new JsonObject();
            schema["properties"] = props;
        }
        if (schema["required"] is not JsonArray required)
        {
            required = new JsonArray();
            schema["required"] = required;
        }
        foreach (Match m in Regex.Matches(path, @"\{([^}/]+)\}"))
        {
            var name = m.Groups[1].Value;
            if (!props.ContainsKey(name))
                props[name] = new JsonObject { ["type"] = "string", ["description"] = $"路径参数 {name}" };
            if (!required.Any(x => x is not null && x.GetValue<string>() == name))
                required.Add(name);
        }
    }

    // ======================================================================
    // tools/call
    // ======================================================================

    private async Task<JsonObject> HandleToolsCallAsync(JsonNode? id, JsonObject? prms, CancellationToken ct)
    {
        var name = AsString(prms?["name"]);
        var args = prms?["arguments"] as JsonObject ?? new JsonObject();
        if (string.IsNullOrWhiteSpace(name))
            return RpcError(id, -32602, "Missing tool name");
        // 认出工具之前先截。下面认不出来的那条路会照样写一行审计，而这个名字同时进 ToolName
        // 和拒绝语 —— 原样带着，拿合法密钥刷几 MB 的工具名就能按每分钟的速率把审计集合撑爆，
        // 大到超过 Mongo 单文档上限时那行还插不进去，且写审计包了 try，连失败都没有声音。
        name = McpInputBounds.ToolNameForAudit(name!);

        var scopes = OwnedScopes();
        var boundUserId = User.FindFirst("boundUserId")?.Value;
        var blockDestructive = IsBlockDestructive();
        var readOnly = IsReadOnly();
        var startedAt = DateTime.UtcNow;

        // 每一次工具调用都记一笔：接入台「刚刚发生了什么」要能回答「谁、用什么、做了什么、产出在哪」。
        // 被挡下来的（scope 不足 / 配额触顶）同样记，否则用户只会看到智能体那边一句语焉不详的失败。
        var log = new McpCallLog
        {
            OwnerUserId = boundUserId ?? string.Empty,
            KeyId = User.FindFirst("agentApiKeyId")?.Value ?? User.FindFirst("appId")?.Value ?? string.Empty,
            // 密钥名也是调用方给的、也没有上限，而它**每一次调用**都被整个抄进这一行 ——
            // 工具名那条至少还得先想个名字刷，这条是建一把名字几 MB 的密钥，此后每笔调用自动放大。
            KeyName = McpInputBounds.ForAudit(User.FindFirst("appName")?.Value, McpInputBounds.KeyNameChars) ?? string.Empty,
            ToolName = name!,
            ArgumentsPreview = McpUsageService.SummarizeArguments(args, name),
            CreatedAt = startedAt,
        };

        // 速率闸排在**工具解析之前**。被拒的调用同样要计次：工具名不存在、scope 不足、
        // 不在白名单，这几条路径都在认出工具之前就返回了，却每次都要查一遍登记表、写一行审计记录。
        // 闸门排在后面的话，拿着合法密钥刷不存在的工具名就能绕过它，把审计集合刷爆。
        var rate = await _usage.CheckRateAsync(log.KeyId, ct);
        if (!rate.Allowed)
        {
            // 超限的每一次都写一行审计，等于限流没能保护它本来要保护的那张表 ——
            // 被挡住的洪水照样一条一条落库。所以一分钟内只落**第一条**：
            // 用户仍看得到「这把密钥被限流了」，后续同一分钟的重复不再堆进去。
            if (rate.SuppressLog) return ToolError(id, rate.Reason!);
            return await DeniedAsync(id, log, rate.Reason!, ct, rate);
        }

        // 内置工具
        var bt = McpBuiltinTools.All.FirstOrDefault(t => t.Name == name);
        if (bt != null)
        {
            log.RequestedScope = bt.RequiredScope;
            log.Capability = McpCapabilityCatalog.ByScope(bt.RequiredScope)?.Key;
            log.IsWrite = McpUsageService.IsWriteTool(bt);
            log.ImageCount = bt.Name == "map_literary_generate_image" ? ReadLiteraryImageCount(args)
                : McpUsageService.IsImageTool(bt) ? ReadRequestedImageCount(args) : 0;

            if (readOnly && McpDestructiveActions.IsBlockedUnderReadOnly(bt.Method, bt.PathTemplate))
            {
                return await DeniedAsync(id, log,
                    "当前客户端为仅只读模式，已拦截写入或修改操作。如需写入，请在智能体接入台调整权限。", ct);
            }

            if (blockDestructive && McpDestructiveActions.IsBlockedUnderNoDelete(bt.Method, bt.PathTemplate))
            {
                return await DeniedAsync(id, log,
                    "当前客户端已开启防破坏保护（禁删除），已拦截此删除、撤销或公开覆盖操作。如需放行，请在智能体接入台调整权限。", ct);
            }

            if (!ScopeSatisfies(scopes, bt.RequiredScope))
            {
                log.ScopeDenied = true;
                return await DeniedAsync(id, log, $"权限不足：此工具需要 scope {bt.RequiredScope}，当前密钥未授权。", ct);
            }

            // 闸门放行时会为日额度原子占坑；下面任何一条没真跑成的路径都要把坑退回去，
            // 否则一次参数写错就白扣一张图的额度。
            var verdict = await _usage.CheckAsync(log.KeyId, log.ImageCount, log.IsWrite, ct);
            if (!verdict.Allowed)
                return await DeniedAsync(id, log, verdict.Reason!, ct, verdict);

            var (path, body, err) = BuildBuiltinRequest(bt, args);
            if (err != null)
            {
                await ReleaseReservationAsync(log.KeyId, verdict, ct);
                return await DeniedAsync(id, log, err, ct);
            }

            var (status, respBody) = await LoopbackAsync(bt.Method, path, body, ct);
            await RecordFinishedAsync(log, status, respBody, startedAt, verdict,
                McpUsageService.ProducesArtifacts(bt), ct);
            return ToolCallResult(id, status, respBody);
        }

        // 动态工具
        var endpoints = await _db.AgentOpenEndpoints.Find(e => e.IsActive).ToListAsync(ct);
        var match = endpoints.FirstOrDefault(e => DynamicToolName(e) == name);
        if (match == null)
            return await DeniedAsync(id, log, $"工具不存在或不可用: {name}", ct);

        // 能不能调，跟能不能看见走同一个判据（DynamicToolVisible）——两处各写一份的老毛病是
        // 「列表里看不见、直接按名字调却打得通」。拒绝语仍分开给，用户得知道是权限不够、
        // 不在白名单、还是这类动作压根不开放。
        if (IsDestructiveEndpoint(match))
            return await DeniedAsync(id, log,
                "这个登记接口不开放该操作，请使用 MAP 对应页面或内置工具。", ct);
        if (readOnly && McpDestructiveActions.IsBlockedUnderReadOnly(match.HttpMethod, match.Path))
            return await DeniedAsync(id, log,
                "当前客户端为仅只读模式，已拦截写入或修改操作。", ct);
        if (blockDestructive && McpDestructiveActions.IsBlockedUnderNoDelete(match.HttpMethod, match.Path))
            return await DeniedAsync(id, log,
                "当前客户端已开启防破坏保护（禁删除），已拦截此删除、撤销或公开覆盖操作。", ct);
        var ms = match.RequiredScopes ?? new List<string>();
        if (!ms.Any(scopes.Contains))
            return await DeniedAsync(id, log, "权限不足：当前密钥未授权此工具所需 scope。", ct);
        if (match.AllowedCallerUserIds is { Count: > 0 } wl &&
            (boundUserId == null || !wl.Contains(boundUserId)))
            return await DeniedAsync(id, log, "调用方不在此接口的白名单内。", ct);
        if (!DynamicToolVisible(match, scopes, boundUserId, blockDestructive, readOnly))
            return await DeniedAsync(id, log, $"工具不存在或不可用: {name}", ct);

        var isGetDyn = string.Equals(match.HttpMethod, "GET", StringComparison.OrdinalIgnoreCase);
        log.IsWrite = !isGetDyn;

        // 动态工具没有能力归属，但**写入照样算写入**：闸门读的就是上面记进日志的那个 IsWrite。
        // 早先这里传 null 让闸门整个跳过日额度，等于给登记表接口开了一道无上限的后门。
        var dynVerdict = await _usage.CheckAsync(log.KeyId, 0, log.IsWrite, ct);
        if (!dynVerdict.Allowed)
            return await DeniedAsync(id, log, dynVerdict.Reason!, ct, dynVerdict);

        // 先替换 Path 中的 {param} 占位（取自 arguments），已用于路径的键不再进 query/body
        var consumed = new HashSet<string>(StringComparer.Ordinal);
        if (InferSchema(match.RequestExampleJson)["properties"]?["clientRequestId"] == null)
            consumed.Add("clientRequestId");
        var dynPath = SubstitutePathParams(match.Path, args, consumed);
        var pathAndQuery = isGetDyn ? AppendQuery(dynPath, args, consumed) : dynPath;
        JsonNode? dynBody = isGetDyn ? null : BodyExcluding(args, consumed);
        var (st, rb) = await LoopbackAsync(match.HttpMethod, pathAndQuery, dynBody, ct);
        await RecordFinishedAsync(log, st, rb, startedAt, dynVerdict, !isGetDyn, ct);
        return ToolCallResult(id, st, rb);
    }

    /// <summary>把闸门占的日额度退回去（调用没真的跑成时）。</summary>
    private Task ReleaseReservationAsync(string keyId, McpQuotaVerdict verdict, CancellationToken ct)
        => verdict.ReservedKind == null
            ? Task.CompletedTask
            // 按占坑那天退，不按现在是哪天 —— 跨过 UTC 午夜的调用会退错日子
            : _usage.ReleaseAsync(keyId, verdict.ReservedKind, verdict.ReservedAmount, verdict.ReservedDay, ct);

    /// <summary>被闸门挡下：记一条 denied，再把原因原样回给智能体（它会转述给用户）。</summary>
    private async Task<JsonObject> DeniedAsync(JsonNode? id, McpCallLog log, string reason, CancellationToken ct, McpQuotaVerdict? limit = null)
    {
        log.LimitKind = limit?.LimitKind;
        log.DeniedLimit = limit?.DeniedLimit;
        log.Status = "denied";
        log.ErrorMessage = reason;
        log.DurationMs = (int)(DateTime.UtcNow - log.CreatedAt).TotalMilliseconds;
        await _usage.LogAsync(log, ct);
        return ToolError(id, reason);
    }

    /// <summary>
    /// 调用完成：记成败、耗时，认产物，并把不该算数的配额退回去。
    ///
    /// 两种要退：调用没跑成（非 2xx），以及幂等命中 —— 后者下游只是把已存在的东西原样回来，
    /// 没有新的副作用，再扣一次额度等于惩罚「响应丢了所以重试」这件本来就正常的事。
    /// </summary>
    /// <summary>
    /// 认不出结构的响应体，能进日志的只有这两样：一段有界的开头，和整体的指纹。
    ///
    /// 上一版把整个 <c>respBody</c> 原样打进日志，而紧挨着的那段注释自己就写明了
    /// 「这种响应往往是代理页或框架错误页」—— 那类页面里装着用户内容、带签名的地址、
    /// 请求细节，偶尔还有凭据；一个几 MB 的错误页还会连着放大日志存储。
    /// 排障真正需要的是「长什么样、是不是同一种」，前者取开头 512 字节够了，
    /// 后者靠指纹比对：同一个哈希反复出现就是同一个故障，不需要留全文。
    /// 要看全文的人自己那一侧就拿得到真实响应。
    /// </summary>
    private static string BoundedBodyHead(string? body)
    {
        if (string.IsNullOrEmpty(body)) return "(空)";
        var head = body.Length > 512 ? body[..512] + "…" : body;
        // 开头这 512 字节里同样可能带凭据（错误页会把请求头回显出来），先按行内标志擦一遍。
        return CredentialLike.Replace(head, "***");
    }

    /// <summary>整体指纹：只用来判「是不是同一种故障」，不可逆、不含内容。</summary>
    private static string BodyDigest(string? body)
    {
        if (string.IsNullOrEmpty(body)) return "-";
        var bytes = System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(body));
        return Convert.ToHexString(bytes, 0, 8).ToLowerInvariant();
    }

    /// <summary>形如 `Authorization: Bearer xxx` / `api_key=xxx` / `sk-xxxx` 的片段，进日志前擦掉。</summary>
    private static readonly System.Text.RegularExpressions.Regex CredentialLike = new(
        @"(?i)(bearer\s+[A-Za-z0-9._\-]+|sk-[A-Za-z0-9._\-]{6,}|(api[_\-]?key|password|secret|token)\s*[=:]\s*""?[^""\s,&}]+)",
        System.Text.RegularExpressions.RegexOptions.Compiled);

    private async Task RecordFinishedAsync(
        McpCallLog log, int status, string respBody, DateTime startedAt, McpQuotaVerdict verdict,
        bool producesArtifacts, CancellationToken ct)
    {
        log.HttpStatus = status;
        log.Status = status is >= 200 and < 300 ? "success" : "error";
        log.DurationMs = (int)(DateTime.UtcNow - startedAt).TotalMilliseconds;

        if (log.Status == "error")
        {
            await ReleaseReservationAsync(log.KeyId, verdict, ct);
            log.ErrorMessage = McpArtifactExtractor.ExtractErrorMessage(respBody);
            // 原始响应体只留在服务端日志里。面板上那条 ErrorMessage 是给普通用户看的，
            // 而认不出结构的响应往往是代理页或框架错误页，带着内部主机名与调用栈。
            if (log.ErrorMessage == McpArtifactExtractor.UnrecognizedFailure)
                _logger.LogWarning(
                    "[mcp] 回环失败且响应体认不出结构 tool={Tool} status={Status} bodyBytes={Bytes} bodyHash={Hash} bodyHead={Head}",
                    log.ToolName, status,
                    System.Text.Encoding.UTF8.GetByteCount(respBody ?? string.Empty),
                    BodyDigest(respBody), BoundedBodyHead(respBody));
        }
        else if (McpArtifactExtractor.IsDeduplicated(respBody))
        {
            await ReleaseReservationAsync(log.KeyId, verdict, ct);
            log.Deduplicated = true;
            // 分类不抹：这次要干的确实是写入 / 出图，记录该照实写。抹成「只读动作·0 张图」，
            // 接入台的调用记录就跟它实际干的事不符了（那一行的文案直接读 IsWrite / ImageCount）。
            // 「没产生新副作用、额度已退回」这件事由 Deduplicated 单独表达 —— 日额度的账本是
            // McpUsageCounter，从来不从这两个字段里加，所以不抹也不会重复计数。
            ApplyArtifact(log, McpArtifactExtractor.Extract(log.ToolName, producesArtifacts, respBody));
        }
        else
        {
            // 批量生图里有的是重放、有的没排上：只为真正新入队的那几张扣额度，其余按占坑那天退回
            var unqueued = McpUsageService.UnqueuedImages(verdict, McpArtifactExtractor.QueuedImages(respBody));
            if (unqueued > 0)
                await _usage.ReleaseAsync(log.KeyId, verdict.ReservedKind!, unqueued, verdict.ReservedDay, ct);
            ApplyArtifact(log, McpArtifactExtractor.Extract(log.ToolName, producesArtifacts, respBody));
        }
        await _usage.LogAsync(log, ct);
    }

    /// <summary>
    /// 把产物字段写进审计行 —— 唯一一处，且一律先截。
    ///
    /// 这三个值来自**下游的响应体**：登记的动态写入接口想回多长的 id / url / title 就回多长，
    /// 而它们每一次调用都被整个抄进这一行。够大的一条会顶破 Mongo 单文档上限，而写审计包了 try，
    /// 于是一次**已经扣过额度的成功调用**从审计里凭空消失；不到上限的也在白占存储与面板宽度。
    ///
    /// 原来去重与正常两条分支各抄一遍同样的四行赋值 —— 那是判据分裂的现成温床：
    /// 截了一处、漏了另一处，谁也看不出来。收敛成一处，两条分支都从这儿走。
    /// </summary>
    internal static void ApplyArtifact(McpCallLog log, McpArtifactExtractor.Artifact artifact)
    {
        // Kind 是我方枚举（不是调用方给的），原样留着。
        log.ArtifactKind = artifact.Kind;
        log.ArtifactId = McpInputBounds.ForAudit(artifact.Id, McpInputBounds.ArtifactIdChars);
        log.ArtifactUrl = McpInputBounds.ForAudit(artifact.Url, McpInputBounds.ArtifactUrlChars);
        log.ArtifactTitle = McpInputBounds.ForAudit(artifact.Title, McpInputBounds.ArtifactTitleChars);
        log.ArtifactStatus = McpInputBounds.ForAudit(artifact.Status, 32);
    }

    /// <summary>
    /// 生图工具的张数（用于日额度预判）；缺省 1。
    ///
    /// clamp 不在这里自己写一遍：收敛区间归 VisualOpenApiController.ResolveImageCount 管，
    /// 它才是真正决定「这次到底出几张」的那处。两边各 clamp 一遍的话，哪天上限从 4 改成 8，
    /// 闸门还按 4 占坑，扣的额度和实际出图数就对不上了。
    /// </summary>
    internal static int ReadRequestedImageCount(JsonObject args)
    {
        int? requested = null;
        if (args.TryGetPropertyValue("count", out var node) && node is JsonValue v)
        {
            if (v.TryGetValue<int>(out var i)) requested = i;
            else if (v.TryGetValue<double>(out var d)) requested = (int)d;
        }
        return PrdAgent.Api.Controllers.Api.VisualOpenApiController.ResolveImageCount(
            new PrdAgent.Api.Controllers.Api.VisualOpenApiController.GenerateImageRequest { Count = requested });
    }

    /// <summary>文学配图这次要占几格：批量按 markerIndexes 去重后的个数，与控制器同一个口径。</summary>
    internal static int ReadLiteraryImageCount(JsonObject args)
    {
        var indexes = new List<int>();
        if (args.TryGetPropertyValue("markerIndexes", out var node) && node is JsonArray arr)
        {
            foreach (var item in arr)
            {
                if (item is JsonValue v && v.TryGetValue<int>(out var i)) indexes.Add(i);
                else if (item is JsonValue dv && dv.TryGetValue<double>(out var d)) indexes.Add((int)d);
            }
        }
        return PrdAgent.Api.Controllers.Api.LiteraryImageOpenApiController.RequestedImageCount(null, indexes);
    }

    internal static (string path, JsonNode? body, string? err) BuildBuiltinRequest(McpToolDef t, JsonObject args)
    {
        if (t.RejectUnknownArguments && args.Any(kv => kv.Key != "clientRequestId" && !t.Params.Any(p => p.Name == kv.Key)))
            return (t.PathTemplate, null, "包含当前工具不支持的参数，请查询能力与工具定义后重试。");
        var path = t.PathTemplate;
        var query = new List<string>();
        JsonObject? body = t.Params.Any(p => p.In == "body") ? new JsonObject() : null;

        foreach (var p in t.Params)
        {
            var has = args.TryGetPropertyValue(p.Name, out var val) && val != null;
            if (!has)
            {
                if (p.Required) return (string.Empty, null, $"缺少必填参数: {p.Name}");
                continue;
            }

            switch (p.In)
            {
                case "path":
                    var segment = JsonValToString(val!);
                    if (string.IsNullOrWhiteSpace(segment) || segment is "." or ".." || segment.IndexOfAny(['/', '\\']) >= 0)
                        return (string.Empty, null, $"请提供单个有效标识: {p.Name}");
                    path = path.Replace("{" + p.Name + "}", Uri.EscapeDataString(segment));
                    break;
                case "query":
                    query.Add($"{Uri.EscapeDataString(p.Name)}={Uri.EscapeDataString(JsonValToString(val!))}");
                    break;
                case "body":
                    (body ??= new JsonObject())[p.Name] = val!.DeepClone();
                    break;
            }
        }

        if (query.Count > 0)
            path += (path.Contains('?') ? "&" : "?") + string.Join("&", query);
        return (path, body, null);
    }

    /// <summary>回环 HTTP 到自身真实接口，转发当前请求的 Authorization（同一把 sk-ak）。</summary>
    private async Task<(int status, string body)> LoopbackAsync(string method, string pathAndQuery, JsonNode? body, CancellationToken ct)
    {
        var baseUrl = ResolveLoopbackBase();
        if (string.IsNullOrEmpty(baseUrl))
            return (502, "{\"error\":\"无法解析本地回环地址，已拒绝转发（不回落入站 Host）\"}");
        var client = _httpFactory.CreateClient("McpLoopback");
        using var req = new HttpRequestMessage(new HttpMethod(method), baseUrl + pathAndQuery);

        // 自证「这一跳是网关的续跳」：下游的用量闸门与全局限流据此不再重复计一次。
        // 用进程内随机令牌而不是「对端是不是 127.0.0.1」，见 McpLoopbackSignal 的说明。
        _loopback.AttachTaskContinuation(req);

        var auth = Request.Headers["Authorization"].ToString();
        if (!string.IsNullOrWhiteSpace(auth))
            req.Headers.TryAddWithoutValidation("Authorization", auth);
        // ApiKeyAuthenticationHandler 也接受 X-AI-Access-Key 作为 fallback 鉴权头，一并转发，
        // 否则用该头鉴权的客户端 tools/call 回环会丢凭据 → 下游 401。
        var aiKey = Request.Headers["X-AI-Access-Key"].ToString();
        if (!string.IsNullOrWhiteSpace(aiKey))
            req.Headers.TryAddWithoutValidation("X-AI-Access-Key", aiKey);

        // 下游要拼公网绝对 URL（海鲜市场的下载地址、分享链…），否则结果里会出现 localhost。
        // 但外部主机信息一律**由我们自己算**，绝不转发调用方填的那几个头：
        // nginx 既不覆盖 X-Forwarded-Host 也不覆盖 X-Client-Base-Url，而 ResolveServerUrl
        // 把 X-Client-Base-Url 排在第一优先级 —— 转发它等于让调用方决定下游拼出来的地址，
        // 而那些地址会写进调用记录、日后被密钥主人从接入台点开。
        //（本仓库另一处早有同样的判断：DataSyncConsumerController 明确写着「刻意不收
        // X-Client-Base-Url」。上一轮我只堵了 X-Forwarded-Host 那一个实例，没堵这一类。）
        // ResolveExternalBaseUrl 取的是 nginx 覆盖过的 proto + 被 nginx 清洗的 Request.Host。
        var trustedBase = Request.ResolveExternalBaseUrl();
        req.Headers.TryAddWithoutValidation("X-Client-Base-Url", trustedBase);
        if (Uri.TryCreate(trustedBase, UriKind.Absolute, out var trustedUri))
        {
            req.Headers.TryAddWithoutValidation("X-Forwarded-Host",
                trustedUri.IsDefaultPort ? trustedUri.Host : $"{trustedUri.Host}:{trustedUri.Port}");
            req.Headers.TryAddWithoutValidation("X-Forwarded-Proto", trustedUri.Scheme);
        }

        if (body != null && !string.Equals(method, "GET", StringComparison.OrdinalIgnoreCase))
            req.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");

        try
        {
            // server-authority.md：下游可能是长任务（如周报 / agent 生成），不得因 MCP 客户端瞬断或
            // 超时而取消服务端工作（MCP Streamable HTTP 把断开视为非取消）。用 CancellationToken.None，
            // 由 McpLoopback 的 120s 超时兜底，避免无界悬挂。
            using var resp = await client.SendAsync(req, CancellationToken.None);
            var text = await resp.Content.ReadAsStringAsync(CancellationToken.None);
            return ((int)resp.StatusCode, text);
        }
        catch (Exception ex)
        {
            _logger.LogWarning("[MCP] 回环调用失败 {Method} {ErrorType}", method, ex.GetType().Name);
            // 只回一句稳定的说明：异常原文里带着回环主机名、端口、传输层细节，那是部署形态，
            // 不该顺着 MCP 响应流到外部客户端手里。真正的原因上一行已经进服务端日志了。
            var errBody = new JsonObject
            {
                ["error"] = "内部转发没能完成（超时或连接被拒），请稍后重试；具体原因见服务端日志。",
            }.ToJsonString();
            return (502, errBody);
        }
    }

    /// <summary>解析自身 Kestrel 本地监听地址（127.0.0.1:port），绕过反向代理与网络策略。</summary>
    private string? ResolveLoopbackBase()
    {
        // 候选来源：Kestrel 实际监听地址 + ASPNETCORE_URLS 环境变量。优先 http，避免对自身做 TLS 主机名校验。
        var candidates = new List<string>();
        var feat = _server.Features.Get<IServerAddressesFeature>();
        if (feat?.Addresses != null) candidates.AddRange(feat.Addresses);
        var envUrls = Environment.GetEnvironmentVariable("ASPNETCORE_URLS");
        if (!string.IsNullOrWhiteSpace(envUrls))
            candidates.AddRange(envUrls.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));

        var addr = candidates.FirstOrDefault(a => a.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
                   ?? candidates.FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(addr))
        {
            addr = addr.Replace("://0.0.0.0", "://127.0.0.1")
                       .Replace("://[::]", "://127.0.0.1")
                       .Replace("://+", "://127.0.0.1")
                       .Replace("://*", "://127.0.0.1");
            return addr.TrimEnd('/');
        }
        // 失败关闭：解析不到本地监听地址时返回 null，绝不回落入站 Host。
        // 否则被伪造的 Host 头会把转发的 sk-ak（且本 client 关了证书校验）发到攻击者主机。
        return null;
    }

    // ======================================================================
    // Helpers
    // ======================================================================

    private HashSet<string> OwnedScopes() =>
        User.FindAll("scope").Select(c => c.Value).ToHashSet(StringComparer.OrdinalIgnoreCase);

    private bool IsBlockDestructive() =>
        User.HasClaim(Authentication.ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1");

    private bool IsReadOnly() =>
        User.HasClaim(Authentication.ApiKeyAuthenticationHandler.ReadOnlyClaim, "1");

    /// <summary>非抛出式把 JsonNode 读成 string；非字符串 / 缺失返回 null（防畸形 JSON-RPC 字段抛 500）。</summary>
    internal static string? AsString(JsonNode? n) =>
        n is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    /// <summary>
    /// scope 满足判断。判据只此一处，落在 McpCapabilityCatalog：`{res}:write` 隐含 `{res}:read`，
    /// 让只持有写 scope 的密钥也能用同一块能力的只读工具（与 REST 行为一致）。
    /// 早先这里写死了 document-store 一对，新增 web-pages 读写档时就会漏 —— 判据别按资源名硬编码。
    /// </summary>
    internal static bool ScopeSatisfies(HashSet<string> owned, string required)
        => McpCapabilityCatalog.ScopeSatisfies(owned, required);

    internal static string DynamicToolName(AgentOpenEndpoint e)
    {
        var action = "call";
        var first = (e.RequiredScopes ?? new List<string>()).FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(first))
        {
            var idx = first.IndexOf(':');
            if (idx >= 0 && idx < first.Length - 1) action = first[(idx + 1)..];
        }
        // 末尾带【完整】endpoint id（Guid N，32 hex）作后缀，id 全局唯一 ⇒ 工具名必唯一
        // （6 位前缀理论上仍可能撞）；tools/list 与 tools/call 都走本函数，命名天然一致。
        var suffix = "__" + e.Id;
        var basePart = $"{e.AgentKey}__{action}";
        var maxBase = Math.Max(0, 64 - suffix.Length);
        if (basePart.Length > maxBase) basePart = basePart[..maxBase];
        return Regex.Replace(basePart + suffix, "[^a-zA-Z0-9_-]", "_");
    }

    internal static JsonObject InferSchema(string? exampleJson)
    {
        var schema = new JsonObject { ["type"] = "object" };
        if (!string.IsNullOrWhiteSpace(exampleJson))
        {
            try
            {
                if (JsonNode.Parse(exampleJson) is JsonObject o)
                {
                    var props = new JsonObject();
                    foreach (var kv in o)
                        props[kv.Key] = new JsonObject { ["type"] = JsonTypeOf(kv.Value) };
                    schema["properties"] = props;
                }
            }
            catch { /* 示例非法就退回宽松 schema */ }
        }
        schema["additionalProperties"] = true;
        return schema;
    }

    private static string JsonTypeOf(JsonNode? n)
    {
        if (n is JsonArray) return "array";
        if (n is JsonObject) return "object";
        if (n is JsonValue v)
        {
            if (v.TryGetValue<bool>(out _)) return "boolean";
            if (v.TryGetValue<long>(out _) || v.TryGetValue<double>(out _)) return "number";
        }
        return "string";
    }

    private static string JsonValToString(JsonNode n)
    {
        if (n is JsonValue v)
        {
            if (v.TryGetValue<string>(out var s)) return s;
            if (v.TryGetValue<bool>(out var b)) return b ? "true" : "false";
            if (v.TryGetValue<long>(out var l)) return l.ToString(CultureInfo.InvariantCulture);
            if (v.TryGetValue<double>(out var d)) return d.ToString(CultureInfo.InvariantCulture);
        }
        return n.ToJsonString();
    }

    private static string AppendQuery(string path, JsonObject args, HashSet<string>? skip = null)
    {
        var q = new List<string>();
        foreach (var kv in args)
        {
            if (kv.Value == null) continue;
            if (skip != null && skip.Contains(kv.Key)) continue;
            q.Add($"{Uri.EscapeDataString(kv.Key)}={Uri.EscapeDataString(JsonValToString(kv.Value))}");
        }
        if (q.Count == 0) return path;
        return path + (path.Contains('?') ? "&" : "?") + string.Join("&", q);
    }

    /// <summary>替换 Path 模板里的 {param} 占位为 arguments 对应值（URL 编码）；记录已消费的键。未提供的占位原样保留（让其 404 暴露问题）。</summary>
    internal static string SubstitutePathParams(string path, JsonObject args, HashSet<string> consumed)
    {
        return Regex.Replace(path, @"\{([^}/]+)\}", m =>
        {
            var key = m.Groups[1].Value;
            if (args.TryGetPropertyValue(key, out var v) && v != null)
            {
                consumed.Add(key);
                return Uri.EscapeDataString(JsonValToString(v));
            }
            return m.Value;
        });
    }

    /// <summary>构造请求体：排除已用于路径替换的键。无消费键时直接返回原 args。</summary>
    private static JsonNode? BodyExcluding(JsonObject args, HashSet<string> consumed)
    {
        if (consumed.Count == 0) return args;
        var body = new JsonObject();
        foreach (var kv in args)
            if (!consumed.Contains(kv.Key) && kv.Value != null)
                body[kv.Key] = kv.Value.DeepClone();
        return body;
    }

    // ── JSON-RPC 信封 ──

    private static JsonObject RpcResult(JsonNode? id, JsonNode result) => new()
    {
        ["jsonrpc"] = "2.0",
        ["id"] = id?.DeepClone(),
        ["result"] = result,
    };

    private static JsonObject RpcError(JsonNode? id, int code, string message) => new()
    {
        ["jsonrpc"] = "2.0",
        ["id"] = id?.DeepClone(),
        ["error"] = new JsonObject { ["code"] = code, ["message"] = message },
    };

    /// <summary>工具执行类错误走 result.isError（MCP 约定），让模型可读到并自我纠错。</summary>
    private static JsonObject ToolError(JsonNode? id, string message) => RpcResult(id, new JsonObject
    {
        ["content"] = new JsonArray { new JsonObject { ["type"] = "text", ["text"] = message } },
        ["isError"] = true,
    });

    private static JsonObject ToolCallResult(JsonNode? id, int status, string body)
    {
        var isError = status is < 200 or >= 300;
        return RpcResult(id, new JsonObject
        {
            ["content"] = new JsonArray { new JsonObject { ["type"] = "text", ["text"] = body } },
            ["isError"] = isError,
        });
    }

    private ContentResult JsonRpc(JsonNode node) => new()
    {
        Content = node.ToJsonString(),
        ContentType = "application/json",
        StatusCode = 200,
    };
}
