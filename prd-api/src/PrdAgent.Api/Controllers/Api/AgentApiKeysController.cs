using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Mcp;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Helpers;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 用户管理自己的 AgentApiKey（海鲜市场开放接口 / Agent 开放入口 M2M 鉴权凭据）。
///
/// 鉴权：管理接口走用户 JWT。调用这些 API 的是"接入 AI" Dialog，不是 AI 本身。
/// 明文 Key 只在 create / regenerate 接口返回一次；后续只存哈希。
///
/// 注：AI 无人值守自助签发曾试过在此挂 AiAccessKey 双方案，但「同请求同时带 JWT + 全局 key」
/// 时 FindFirst(sub) 会选错用户（Bugbot Medium）。已撤回。若需 AI 自助签发，应单独建只接受
/// AiAccessKey 的专用端点（无双身份歧义），见 debt.platform.md「MAP MCP 连接器」。
/// </summary>
[ApiController]
[Route("api/agent-api-keys")]
[Authorize]
public class AgentApiKeysController : ControllerBase
{
    // 只允许从接入台能力目录签发固定 scope。agent.* 另由动态登记表校验。
    private static readonly IReadOnlySet<string> FixedAllowedScopes = McpCapabilityCatalog.AllScopes;

    // 默认 TTL：365 天（符合需求"授权时间尽可能长"）
    private const int DefaultTtlDays = 365;
    // 续期：每次 +365 天
    private const int RenewTtlDays = 365;
    // 用户端允许的最大 TTL：1095 天（3 年）；更长需管理员
    private const int MaxTtlDays = 1095;

    private readonly IAgentApiKeyService _keyService;
    private readonly MongoDbContext _db;
    private readonly IAdminPermissionService _permissions;
    private readonly ILiteraryMcpModelSelectionService _literaryModels;

    public AgentApiKeysController(
        IAgentApiKeyService keyService,
        MongoDbContext db,
        IAdminPermissionService permissions,
        ILiteraryMcpModelSelectionService literaryModels)
    {
        _keyService = keyService;
        _db = db;
        _permissions = permissions;
        _literaryModels = literaryModels;
    }

    /// <summary>
    /// 当前登录用户的有效权限位。签发密钥时用它跟请求的 scope 取交集 ——
    /// 没有这一步，任何人都能自己签一把带 `visual-agent:use` 的密钥，
    /// 绕过管理员分配的权限位（scope 在 AdminPermissionMiddleware 里是直接放行的）。
    /// </summary>
    private Task<IReadOnlyList<string>> OwnedPermissionsAsync(string userId, CancellationToken ct)
    {
        var isRoot = string.Equals(User.FindFirst("isRoot")?.Value, "1", StringComparison.Ordinal);
        return _permissions.GetEffectivePermissionsAsync(userId, isRoot, ct);
    }

    /// <summary>
    /// 判断 scope 字符串是否被允许。两类：
    /// 1. FixedAllowedScopes 硬编码的核心 scope
    /// 2. AgentScopeFormat.Pattern 匹配的 agent.* scope，且该 scope 必须
    ///    已经被某条 AgentOpenEndpoint 登记过（防止用户创建"空头"scope）
    /// </summary>
    private static (bool ok, string? reason) ValidateScope(
        string scope, IReadOnlyList<string> ownedPermissions, IReadOnlyList<McpCapability> catalog)
    {
        // 受权限位把关的 scope：必须是用户自己就有的权限位，不能靠签发密钥凭空长出来。
        //
        // 查的是「签发口径」（IsIssuancePermissionChecked），比鉴权口径宽一档：
        //   - PermissionCheckedScopes：本轮新接的四个，签发查、鉴权也查
        //   - IssuanceOnlyPermissionCheckedScopes：document-store 两个，只在签发时查。
        //     它们等价于 document-store.read/.write 权限位（见 HasScopeGrant），谁能自签就等于
        //     自己长出了文档空间写权限；但存量密钥早就在跑，鉴权时才开始查会把它们当场打死，
        //     所以只收住「从现在起新签的」。
        // 不查整个能力目录：`marketplace.skills:read` 这类历史 scope 在权限目录里没有对应权限位
        //（它的闸门是 [RequireScope] 自己），拿它去查交集会把所有人——包括 root——挡在门外。
        if (McpCapabilityCatalog.IsIssuancePermissionChecked(scope))
        {
            if (!McpCapabilityCatalog.PermissionsAllowScope(ownedPermissions, scope))
            {
                var perm = McpCapabilityCatalog.ToPermission(scope);
                return (false, $"你自己还没有「{McpCapabilityCatalog.DescribePermission(perm)}」权限，不能把 `{scope}` 授权给智能体。请先找管理员开通。");
            }
            return (true, null);
        }
        if (FixedAllowedScopes.Contains(scope)) return (true, null);
        if (!AgentScopeFormat.Pattern.IsMatch(scope))
            return (false, $"scope 格式无效: {scope}（允许 {string.Join(" / ", FixedAllowedScopes)} 或 `agent.{{agent-key}}:{{action}}`）");

        var exists = catalog.Any(cap => cap.Key == scope);
        return exists
            ? (true, null)
            : (false, $"scope `{scope}` 未被任何已登记的 Agent 开放接口引用，无法授予");
    }

    private IActionResult? ValidateManualScopes(List<string> scopes, IReadOnlyList<string> permissions,
        IReadOnlyList<McpCapability> catalog)
    {
        if (scopes.Contains(McpCapabilityCatalog.ScopeDefectManage, StringComparer.OrdinalIgnoreCase)
            && !scopes.Contains(McpCapabilityCatalog.ScopeDefectUse, StringComparer.OrdinalIgnoreCase))
            return BadRequest(ApiResponse<object>.Fail("INVALID_SCOPES", "缺陷管理档需要同时授予缺陷处理权限。"));
        foreach (var scope in scopes)
        {
            var (ok, reason) = ValidateScope(scope, permissions, catalog);
            if (!ok) return BadRequest(ApiResponse<object>.Fail("INVALID_SCOPES", reason!));
        }
        return null;
    }

    /// <summary>列出当前用户的所有 Key + 当前平台支持的 scope（含动态登记的 Agent scope）</summary>
    [HttpGet]
    public async Task<IActionResult> List(CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var keys = await _keyService.ListByOwnerAsync(userId, ct);
        var ownedPermissions = await OwnedPermissionsAsync(userId, ct);
        var endpoints = await McpCapabilityCatalog.RegisteredForAsync(_db, userId, ct);
        var catalog = McpCapabilityCatalog.WithRegistered(endpoints);
        var allowed = catalog.SelectMany(cap => cap.AllScopes()).ToArray();

        return Ok(ApiResponse<object>.Ok(new
        {
            items = keys.Select(k => ToDto(k, ownedPermissions, catalog)),
            allowedScopes = allowed,
            agentEndpoints = endpoints.Select(e => new
            {
                e.AgentKey,
                e.Title,
                scopes = e.RequiredScopes ?? new List<string>(),
            })
        }));
    }

    public class CreateRequest
    {
        public string Name { get; set; } = string.Empty;
        public string? Description { get; set; }
        public List<string>? Scopes { get; set; }
        public int? TtlDays { get; set; }
        public bool IncludePairingCode { get; set; }
        /// <summary>防破坏保护：开启后硬拦截所有删除、撤销分享与不可逆发布/回滚动作。</summary>
        public bool BlockDestructive { get; set; }
        /// <summary>仅只读模式：开启后服务端强制仅放行只读查询（GET/HEAD/OPTIONS）。</summary>
        public bool ReadOnly { get; set; }

        /// <summary>
        /// `auto` = 能力范围跟着主人走，不存清单；其余（含缺省）= 按 Scopes 钉死。
        ///
        /// 缺省必须是 manual：密钥管理页那条老路径不传这个字段，语义一个字都不能变。
        /// </summary>
        public string? ScopeMode { get; set; }
    }

    /// <summary>
    /// 把请求里的 `auto` / `manual` 翻成枚举。**认不出来就说认不出来。**
    ///
    /// 上一版是「不是 auto 就当 manual」，理由是「拼错一个字母也不该悄悄把范围放到最大」——
    /// 那个方向没错，但它把另一半吃掉了：`{"scopeMode":"atuo"}` 会被当成 manual，
    /// 走下面的快照分支把钥匙**永久钉死**，而接口返回 200。调用方以为自己开了自动档，
    /// 实际上关掉了它，还没有任何线索。
    ///
    /// 安全的默认与明确的报错并不冲突：认不出来就 400，既不放宽也不静默。
    /// null（不传）仍走默认 —— 那是「没表达意见」，不是「表达错了」。
    /// </summary>
    private static bool TryParseScopeMode(string? raw, out AgentApiKeyScopeMode mode)
    {
        mode = AgentApiKeyScopeMode.Manual;
        if (string.Equals(raw, "auto", StringComparison.OrdinalIgnoreCase))
        {
            mode = AgentApiKeyScopeMode.Auto;
            return true;
        }
        return string.Equals(raw, "manual", StringComparison.OrdinalIgnoreCase);
    }

    private static IActionResult BadScopeMode(string? raw)
        => new BadRequestObjectResult(ApiResponse<object>.Fail(
            ErrorCodes.INVALID_FORMAT,
            $"scopeMode 只认 auto 或 manual，收到的是「{raw}」。"));

    /// <summary>
    /// 创建 Key。返回明文 —— 仅此一次，丢了只能重生成。
    /// </summary>
    [HttpPost]
    public async Task<IActionResult> Create([FromBody] CreateRequest req, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        if (string.IsNullOrWhiteSpace(req.Name))
            return BadRequest(ApiResponse<object>.Fail("INVALID_NAME", "Key 名称不能为空"));
        // 名字没有上限的话，它会顺着每一次调用被整个抄进审计行 —— 一把名字几 MB 的密钥
        // 等于给自己配了个放大器。审计那头也截，但源头收住才是根治。
        var nameTooLong = McpInputBounds.Text(req.Name, McpInputBounds.TitleBytes, "name");
        if (nameTooLong != null) return BadRequest(ApiResponse<object>.Fail("INVALID_NAME", nameTooLong));

        var scopeMode = AgentApiKeyScopeMode.Manual;
        if (req.ScopeMode != null && !TryParseScopeMode(req.ScopeMode, out scopeMode))
            return BadScopeMode(req.ScopeMode);
        var scopes = (req.Scopes ?? new List<string>())
            .Where(s => !string.IsNullOrWhiteSpace(s))
            .Select(s => s.Trim())
            .ToList();

        var ownedPermissions = await OwnedPermissionsAsync(userId, ct);
        var catalog = await McpCapabilityCatalog.ForOwnerAsync(_db, userId, ct);

        // 自动模式不收清单，也就没什么可校验的：它每次鉴权现算「主人当前权限 ∩ 平台当前开放」，
        // 而这个交集本身就是签发校验要求的东西 —— 长不出主人没有的权限。
        // 传进来的 scopes 一律忽略，不留一份将来会漂的快照。
        if (scopeMode == AgentApiKeyScopeMode.Auto)
        {
            scopes = new List<string>();
        }
        else
        {
            if (scopes.Count == 0)
                return BadRequest(ApiResponse<object>.Fail("INVALID_SCOPES", "至少选择一个 scope（如 marketplace.skills:read）"));
            if (ValidateManualScopes(scopes, ownedPermissions, catalog) is { } invalid) return invalid;
        }

        var ttl = req.TtlDays is > 0 and <= MaxTtlDays ? req.TtlDays.Value : DefaultTtlDays;
        var pairingLifetime = McpPairingService.Lifetime;
        if (ttl > 0)
        {
            var keyLifetime = TimeSpan.FromDays(ttl);
            if (keyLifetime < pairingLifetime) pairingLifetime = keyLifetime;
        }
        DateTime? pendingPairExpiresAt = req.IncludePairingCode
            ? DateTime.UtcNow.Add(pairingLifetime)
            : null;
        var (entity, plaintext) = await _keyService.CreateAsync(
            userId, req.Name, req.Description, scopes, ttl, ct, scopeMode,
            req.BlockDestructive || req.ReadOnly, pendingPairExpiresAt, req.ReadOnly);

        Response.Headers.CacheControl = "no-store";
        string? pairingCode = null;
        if (req.IncludePairingCode)
        {
            try
            {
                pairingCode = await HttpContext.RequestServices.GetRequiredService<McpPairingService>().IssueAsync(plaintext, pairingLifetime);
            }
            catch (StackExchange.Redis.RedisException)
            {
                // 创建已成功，不能让用户重复签发或丢失手动配置；同时清除待配对自动销毁标记以免误删。
                await _keyService.MarkPairedAsync(entity.Id, ct);
                entity.PendingPairExpiresAt = null;
                HttpContext.RequestServices.GetRequiredService<ILogger<AgentApiKeysController>>()
                    .LogWarning("客户端 {KeyId} 暂时无法生成配对码，仍可手动配置", entity.Id);
            }
        }
        return Ok(ApiResponse<object>.Ok(new { item = ToDto(entity, ownedPermissions, catalog), apiKey = plaintext,
            pairingCode, pairingExpiresAt = pairingCode != null ? entity.PendingPairExpiresAt : null,
            warning = "这是 Key 唯一一次明文显示，请妥善保存。" }));
    }

    public class UpdateRequest
    {
        public string? Name { get; set; }
        public string? Description { get; set; }
        public List<string>? Scopes { get; set; }
        /// <summary>接入台逐能力更新：仅替换指定能力，其他存储授权保持不变。</summary>
        public Dictionary<string, string>? McpCapabilityAccess { get; set; }
        public bool? IsActive { get; set; }

        // 接入台（MCP）配额上限。null = 不改；配额触顶时的提示就是指这里，
        // 光有提示没有入口等于告诉用户一条走不通的路。
        public int? McpDailyImageQuota { get; set; }
        public int? McpDailyWriteQuota { get; set; }
        public int? McpRateLimitPerMin { get; set; }

        /// <summary>follow-user-panel 或 fixed；null 表示本次不改。</summary>
        public string? McpLiteraryImageModelMode { get; set; }

        /// <summary>固定模式使用的逻辑模型 PublicId。</summary>
        public string? McpLiteraryImageModelPublicId { get; set; }

        /// <summary>
        /// 显式切换能力范围模式。null = 不显式切，但**存了 scopes 就自动钉成 manual**
        /// （存清单那一刻就是「动过高级设置」那一刻）。
        /// </summary>
        public string? ScopeMode { get; set; }

        /// <summary>防破坏保护开关；null = 不改。</summary>
        public bool? BlockDestructive { get; set; }

        /// <summary>仅只读模式开关；null = 不改。</summary>
        public bool? ReadOnly { get; set; }
    }

    /// <summary>
    /// 这次 PATCH 最终会把这把钥匙落到哪一档。
    ///
    /// 关键在于「手动」有**两扇门**：显式写 <c>scopeMode: "manual"</c>，
    /// 和只带一个 <c>scopes</c> 字段（服务层据此推断 —— 存了清单那一刻就是动过高级设置那一刻）。
    /// 判据只认前一扇门的话，后一扇门上的所有保护都不生效。
    /// </summary>
    internal static AgentApiKeyScopeMode ResultingScopeMode(
        AgentApiKeyScopeMode current,
        AgentApiKeyScopeMode? explicitMode,
        bool scopesSupplied)
        => explicitMode ?? (scopesSupplied ? AgentApiKeyScopeMode.Manual : current);

    /// <summary>
    /// 要不要把当前有效清单快照下来。
    ///
    /// 成立条件：这把钥匙现在是自动档、这次请求会把它变成手动档、而给出的清单是空的
    /// （没给，或者给了一个空数组 / 全是空白项）。三者齐了才快照。
    ///
    /// 「给的清单是不是空的」要认空数组，不能只认 null —— <c>&#123;"scopeMode":"manual"&#125;</c> 与
    /// <c>&#123;"scopeMode":"manual","scopes":[]&#125;</c> 是同一个意思；
    /// 而「会不会变成手动」要认两扇门，不能只认显式那扇 —— <c>&#123;"scopes":[]&#125;</c>
    /// 不带 scopeMode 时同样会把自动档钥匙钉成手动，上一版这条路径直接落到校验分支，
    /// 零个 scope「全部校验通过」，空清单原样入库，接口返回 200 而钥匙失去全部工具。
    /// 两次都是同一个形状：以为设成 A 其实是 B，而且没有任何线索。
    /// </summary>
    internal static bool NeedsScopeSnapshot(
        AgentApiKeyScopeMode current,
        AgentApiKeyScopeMode? explicitMode,
        IReadOnlyList<string>? scopes)
    {
        if (explicitMode == AgentApiKeyScopeMode.Auto) return false;
        if (current != AgentApiKeyScopeMode.Auto) return false;
        if (ResultingScopeMode(current, explicitMode, scopes != null) != AgentApiKeyScopeMode.Manual)
            return false;
        return scopes == null || scopes.All(string.IsNullOrWhiteSpace);
    }

    internal static bool TryApplyMcpCapabilityAccess(
        AgentApiKey key, IReadOnlyList<string> permissions, IReadOnlyDictionary<string, string> changes,
        out List<string> scopes, out string? error, IReadOnlyList<McpCapability>? catalog = null)
    {
        // 自动转手动快照当前能力；手动档从存储清单出发，不能用有效权限投影覆盖它。
        scopes = key.ScopeMode == AgentApiKeyScopeMode.Auto
            ? McpCapabilityCatalog.AutoScopesFor(permissions, catalog).ToList()
            : key.Scopes.ToList();
        error = null;
        foreach (var (capability, requestedLevel) in changes)
        {
            var cap = (catalog ?? McpCapabilityCatalog.All).FirstOrDefault(item => item.Key == capability);
            var level = capability == "web" && requestedLevel == "read"
                && McpCapabilityCatalog.PermissionsAllowScope(permissions, McpCapabilityCatalog.ScopeWebPagesWrite)
                ? "write" : requestedLevel;
            if (cap == null || level is not ("none" or "read" or "write")
                || (level == "read" && cap.ReadScope == null) || (level == "write" && cap.WriteScope == null))
            {
                error = "无效的能力或授权档位。";
                return false;
            }
            var added = new List<string>();
            if (level != "none" && cap.ReadScope != null) added.Add(cap.ReadScope);
            if (level == "write" && cap.WriteScope != null) added.Add(cap.WriteScope);
            if (added.Any(scope => McpCapabilityCatalog.IsIssuancePermissionChecked(scope)
                && !McpCapabilityCatalog.PermissionsAllowScope(permissions, scope)))
            {
                error = "当前账号无权授予所选能力。";
                return false;
            }
            var replaced = cap.AllScopes().ToHashSet(StringComparer.OrdinalIgnoreCase);
            scopes.RemoveAll(replaced.Contains);
            scopes.AddRange(added);
        }
        return true;
    }

    // 手动档只编辑内置能力时不依赖动态登记表，未编辑的授权保留原样。
    private static bool NeedsRegisteredCatalog(AgentApiKey key, UpdateRequest req, AgentApiKeyScopeMode? requested)
        => key.ScopeMode == AgentApiKeyScopeMode.Auto || requested == AgentApiKeyScopeMode.Auto
            || req.McpCapabilityAccess?.Keys.Any(AgentScopeFormat.IsValid) == true
            || req.Scopes?.Any(scope => AgentScopeFormat.IsValid(scope?.Trim() ?? "")) == true;

    [HttpPatch("{id}")]
    public async Task<IActionResult> Update(string id, [FromBody] UpdateRequest req, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var key = await _keyService.GetByIdAsync(id, ct);
        if (key == null || key.OwnerUserId != userId)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "Key 不存在或无权访问"));

        // 长期额度与临时放行使用同一身份边界，避免自动化凭据通过通用编辑接口调高上限。
        if ((req.McpDailyWriteQuota.HasValue || req.McpDailyImageQuota.HasValue || req.McpRateLimitPerMin.HasValue)
            && !McpReliefPolicy.IsOwnerSession(key, User, userId))
            return Forbid();

        // 切回自动：清单作废（服务层会一并清空），也就没有 scope 要校验。
        // 顺序在 scope 校验之前 —— 否则「既传 scopeMode=auto 又带着一串旧 scope」的请求
        // 会拿一份马上要被丢掉的清单去撞校验，报一个用户根本无从理解的错。
        var ownedPermissions = await OwnedPermissionsAsync(userId, ct);
        AgentApiKeyScopeMode? explicitScopeMode = null;
        if (req.ScopeMode != null)
        {
            if (!TryParseScopeMode(req.ScopeMode, out var parsedMode))
                return BadScopeMode(req.ScopeMode);
            explicitScopeMode = parsedMode;
        }
        if (req.McpCapabilityAccess != null && (req.Scopes != null || explicitScopeMode == AgentApiKeyScopeMode.Auto))
            return BadRequest(ApiResponse<object>.Fail("INVALID_SCOPES", "逐能力更新不能与完整授权清单或自动模式同时提交。"));

        var needsRegistered = NeedsRegisteredCatalog(key, req, explicitScopeMode);
        var catalog = needsRegistered ? await McpCapabilityCatalog.ForOwnerAsync(_db, userId, ct) : McpCapabilityCatalog.All;
        if (req.McpCapabilityAccess != null)
        {
            if (!TryApplyMcpCapabilityAccess(key, ownedPermissions, req.McpCapabilityAccess, out var scopes, out var error, catalog))
                return BadRequest(ApiResponse<object>.Fail("INVALID_SCOPES", error!));
            req.Scopes = scopes;
            explicitScopeMode = AgentApiKeyScopeMode.Manual;
        }
        else if (explicitScopeMode == AgentApiKeyScopeMode.Auto)
        {
            req.Scopes = null;
        }
        else if (NeedsScopeSnapshot(key.ScopeMode, explicitScopeMode, req.Scopes))
        {
            // 自动转手动且未指定清单时，保存当前实际授权快照。
            req.Scopes = McpCapabilityCatalog
                .EffectiveScopesFor(key.ScopeMode, key.Scopes, ownedPermissions, catalog)
                .ToList();
        }
        else if (req.Scopes != null)
        {
            var scopes = req.Scopes.Where(s => !string.IsNullOrWhiteSpace(s)).Select(s => s.Trim()).ToList();
            if (ValidateManualScopes(scopes, ownedPermissions, catalog) is { } invalid) return invalid;
            req.Scopes = scopes;
        }

        // 配额上限：给出的值必须落在合理区间，避免「调成 0 把自己锁死」或「调成天文数字等于没有闸门」。
        // 校验排在写库之前，且配额与元数据**合成同一次 Mongo 写**：
        // 分两次写的话，第二次失败会留下「接口报错了、但名字已经改了」的半截状态，
        // 用户照报错重试，状态和提示对不上。要么整笔生效，要么整笔不生效。
        var nameTooLong = McpInputBounds.Text(req.Name, McpInputBounds.TitleBytes, "name");
        if (nameTooLong != null) return BadRequest(ApiResponse<object>.Fail("INVALID_NAME", nameTooLong));

        if (req.McpDailyImageQuota is < 1 or > 500)
            return BadRequest(ApiResponse<object>.Fail("INVALID_QUOTA", "每日生图上限需在 1-500 之间"));
        if (req.McpDailyWriteQuota is < 1 or > 2000)
            return BadRequest(ApiResponse<object>.Fail("INVALID_QUOTA", "每日写入上限需在 1-2000 之间"));
        if (req.McpRateLimitPerMin is < 1 or > 600)
            return BadRequest(ApiResponse<object>.Fail("INVALID_QUOTA", "每分钟调用上限需在 1-600 之间"));

        AgentApiKeyLiteraryImageModelPatch? literaryImageModelPatch = null;
        if (req.McpLiteraryImageModelMode != null)
        {
            McpLiteraryImageModelMode mode;
            if (string.Equals(req.McpLiteraryImageModelMode, "follow-user-panel", StringComparison.OrdinalIgnoreCase))
            {
                mode = McpLiteraryImageModelMode.FollowUserPanel;
            }
            else if (string.Equals(req.McpLiteraryImageModelMode, "fixed", StringComparison.OrdinalIgnoreCase))
            {
                mode = McpLiteraryImageModelMode.Fixed;
            }
            else
            {
                return BadRequest(ApiResponse<object>.Fail("INVALID_MODEL_MODE",
                    "文学配图模型模式只认 follow-user-panel 或 fixed。"));
            }

            var publicId = req.McpLiteraryImageModelPublicId?.Trim();
            if (mode == McpLiteraryImageModelMode.Fixed)
            {
                var validation = await _literaryModels.ValidateFixedModelAsync(publicId ?? string.Empty, ct);
                if (!validation.Success)
                    return Conflict(ApiResponse<object>.Fail(validation.ErrorCode ?? "MODEL_UNAVAILABLE",
                        validation.ErrorMessage ?? "固定模型当前不可用。"));
            }
            literaryImageModelPatch = new AgentApiKeyLiteraryImageModelPatch(mode, publicId);
        }
        else if (req.McpLiteraryImageModelPublicId != null)
        {
            return BadRequest(ApiResponse<object>.Fail("INVALID_MODEL_MODE",
                "更新固定模型时必须同时传 mcpLiteraryImageModelMode=fixed。"));
        }

        // 从「管理」修改基础额度、补授权也要可追溯。沿用元数据原子更新，不把临时值写入基础额度。
        var now = DateTime.UtcNow;
        var events = new List<McpReliefEvent>();
        void RecordLimit(string kind, int? value)
        {
            var normal = McpReliefPolicy.Limit(key, kind, now).Base;
            if (!value.HasValue || value.Value == normal) return;
            var stamp = McpReliefPolicy.Stamp(key, User, now, "settings", kind);
            stamp.Before = normal;
            stamp.After = value;
            events.Add(stamp);
        }
        RecordLimit(McpUsageService.KindWrite, req.McpDailyWriteQuota);
        RecordLimit(McpUsageService.KindImage, req.McpDailyImageQuota);
        RecordLimit(McpReliefPolicy.Rate, req.McpRateLimitPerMin);
        if (explicitScopeMode.HasValue && explicitScopeMode != key.ScopeMode)
            events.Add(McpReliefPolicy.Stamp(key, User, now,
                explicitScopeMode == AgentApiKeyScopeMode.Auto ? "auto" : "manual", "permission"));
        if (req.Scopes != null)
        {
            var before = McpCapabilityCatalog.EffectiveScopesForKey(key, ownedPermissions, now, catalog);
            foreach (var added in req.Scopes.Select(s => s.Trim()).Except(before, StringComparer.OrdinalIgnoreCase))
            {
                var stamp = McpReliefPolicy.Stamp(key, User, now, "authorize", "permission");
                stamp.Scope = McpInputBounds.ForAudit(added, 160);
                events.Add(stamp);
            }
        }
        var effectiveReadOnly = req.ReadOnly ?? key.ReadOnly;
        var resolvedBlockDestructive = effectiveReadOnly ? true : req.BlockDestructive;
        if (resolvedBlockDestructive.HasValue && resolvedBlockDestructive.Value != key.BlockDestructive)
            events.Add(McpReliefPolicy.Stamp(key, User, now,
                resolvedBlockDestructive.Value ? "block-destructive-on" : "block-destructive-off", "permission"));
        if (req.ReadOnly.HasValue && req.ReadOnly.Value != key.ReadOnly)
            events.Add(McpReliefPolicy.Stamp(key, User, now,
                req.ReadOnly.Value ? "read-only-on" : "read-only-off", "permission"));
        if (key.McpRelief?.VoiceGrants?.Count > 0 && (req.IsActive == false ||
            (req.Scopes != null && !McpCapabilityCatalog.ScopeSatisfies(req.Scopes, McpCapabilityCatalog.ScopeSpeechGenerate))))
            events.Add(McpReliefPolicy.Stamp(key, User, now, "voice-disabled", "permission"));
        var patch = new AgentApiKeyQuotaPatch(req.McpDailyImageQuota, req.McpDailyWriteQuota, req.McpRateLimitPerMin)
        {
            ExpectedReliefRevision = key.McpRelief?.Revision,
            UpdatedLedger = events.Count == 0 ? null : McpReliefPolicy.Append(key, now, events.ToArray())
        };
        if (!await _keyService.UpdateMetadataAsync(id, req.Name, req.Description, req.Scopes, req.IsActive,
                ct, patch, explicitScopeMode, literaryImageModelPatch, null, resolvedBlockDestructive, req.ReadOnly))
            return Conflict(ApiResponse<object>.Fail("KEY_CHANGED", "客户端设置已变化，请刷新后重试。"));

        var reloaded = await _keyService.GetByIdAsync(id, ct);
        return Ok(ApiResponse<object>.Ok(new { item = reloaded == null ? null : ToDto(reloaded, ownedPermissions, catalog) }));
    }

    public class RenewRequest
    {
        public int? TtlDays { get; set; }
    }

    /// <summary>续期 —— 默认 +365 天，基于 max(当前时间, 原过期时间) 累加</summary>
    [HttpPost("{id}/renew")]
    public async Task<IActionResult> Renew(string id, [FromBody] RenewRequest? req, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var key = await _keyService.GetByIdAsync(id, ct);
        if (key == null || key.OwnerUserId != userId)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "Key 不存在或无权访问"));

        var ownedPermissions = await OwnedPermissionsAsync(userId, ct);
        var catalog = await McpCapabilityCatalog.ForOwnerAsync(_db, userId, ct);
        var ttl = req?.TtlDays is > 0 and <= MaxTtlDays ? req.TtlDays!.Value : RenewTtlDays;
        await _keyService.RenewAsync(id, ttl, ct);
        var reloaded = await _keyService.GetByIdAsync(id, ct);
        return Ok(ApiResponse<object>.Ok(new { item = reloaded == null ? null : ToDto(reloaded, ownedPermissions, catalog) }));
    }

    /// <summary>撤销（立即失效，不可恢复）</summary>
    [HttpPost("{id}/revoke")]
    public async Task<IActionResult> Revoke(string id, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var key = await _keyService.GetByIdAsync(id, ct);
        if (key == null || key.OwnerUserId != userId)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "Key 不存在或无权访问"));

        var ownedPermissions = await OwnedPermissionsAsync(userId, ct);
        var catalog = await McpCapabilityCatalog.ForOwnerAsync(_db, userId, ct);
        await _keyService.RevokeAsync(id, ct);
        var reloaded = await _keyService.GetByIdAsync(id, ct);
        return Ok(ApiResponse<object>.Ok(new { item = reloaded == null ? null : ToDto(reloaded, ownedPermissions, catalog) }));
    }

    [HttpDelete("{id}")]
    public async Task<IActionResult> Delete(string id, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var key = await _keyService.GetByIdAsync(id, ct);
        if (key == null || key.OwnerUserId != userId)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.DOCUMENT_NOT_FOUND, "Key 不存在或无权访问"));

        await _keyService.DeleteAsync(id, ct);
        return Ok(ApiResponse<object>.Ok(new { deleted = true }));
    }

    // ======================================================================
    // Helpers
    // ======================================================================

    /// <summary>
    /// 列表/详情行。<paramref name="ownedPermissions"/> 是密钥主人此刻的权限位 ——
    /// 必须传，因为 `scopes` 这一列要显示「它此刻真拿得到什么」，不是库里存了什么：
    ///   - 自动档的钥匙存的是**空清单**，照着存的显示就是「零个能力」，而它什么都调得动；
    ///   - 手动档的钥匙里，权限被回收的那几个 scope 鉴权时就被剥掉了，显示出来是假的。
    /// 判据与鉴权同一个函数（McpCapabilityCatalog.EffectiveScopesFor），不在这里另写一份。
    /// </summary>
    private static object ToDto(AgentApiKey k, IReadOnlyList<string> ownedPermissions, IReadOnlyList<McpCapability> catalog)
    {
        var now = DateTime.UtcNow;
        int? daysLeft = k.ExpiresAt.HasValue ? (int)Math.Ceiling((k.ExpiresAt.Value - now).TotalDays) : null;
        string status;
        if (k.RevokedAt.HasValue) status = "revoked";
        else if (!k.IsActive) status = "disabled";
        else if (k.ExpiresAt.HasValue && k.ExpiresAt.Value < now)
            // 能不能用走 AgentApiKey.IsUsableAt（与鉴权同一处判据），这里只负责把它翻成标签
            status = AgentApiKey.IsUsableAt(k, now, out _) ? "grace" : "expired";
        else if (daysLeft is <= 30) status = "expiring-soon";
        else status = "active";

        var scopes = McpCapabilityCatalog.EffectiveScopesForKey(k, ownedPermissions, now, catalog);
        return new
        {
            k.Id,
            k.Name,
            k.Description,
            keyPrefix = k.KeyPrefix,
            // 用不了的钥匙一个 scope 都不该报（鉴权会拒掉它、授权自检也回 toolCount=0）。
            // 「能不能用」这层判断收在 EffectiveScopesForKey 里，不在这里各写一遍 ——
            // 这件事已经在两处投影上各漏过一次。
            scopes,
            scopeMode = k.ScopeMode == AgentApiKeyScopeMode.Auto ? "auto" : "manual",
            blockDestructive = k.BlockDestructive,
            readOnly = k.ReadOnly,
            pendingPairExpiresAt = k.PendingPairExpiresAt,
            webPublicExposureAllowed = scopes
                .Contains(McpCapabilityCatalog.ScopeWebPagesWrite, StringComparer.OrdinalIgnoreCase),
            mcpLiteraryImageModelMode = k.McpLiteraryImageModelMode == McpLiteraryImageModelMode.Fixed
                ? "fixed"
                : "follow-user-panel",
            mcpLiteraryImageModelPublicId = k.McpLiteraryImageModelPublicId,
            k.IsActive,
            k.CreatedAt,
            expiresAt = k.ExpiresAt,
            lastRenewedAt = k.LastRenewedAt,
            lastUsedAt = k.LastUsedAt,
            revokedAt = k.RevokedAt,
            totalRequests = k.TotalRequests,
            gracePeriodDays = k.GracePeriodDays,
            daysLeft,
            status
        };
    }
}
