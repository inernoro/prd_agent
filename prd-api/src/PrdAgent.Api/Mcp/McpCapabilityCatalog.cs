using MongoDB.Driver;
using PrdAgent.Core.Helpers;
using PrdAgent.Infrastructure.Database;
using System;
using System.Collections.Generic;
using System.Linq;
using PrdAgent.Api.Controllers;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;

namespace PrdAgent.Api.Mcp;

/// <summary>
/// 一块可以交给外部智能体的能力（接入台上的一张卡）。
///
/// 一块能力 = 一组 scope + 它们对应的后台权限位 + 归属这组 scope 的 MCP 工具。
/// 工具清单不在这里重复维护，由 <see cref="McpCapabilityCatalog.ToolsOf"/> 从
/// <see cref="McpBuiltinTools.All"/> 按 scope 反查得到 —— 两处各写一份必然漂移。
/// </summary>
public sealed class McpCapability
{
    public required string Key { get; init; }
    internal IReadOnlyList<McpToolDef>? RegisteredTools { get; init; }

    /// <summary>接入向导 / 接入台上显示的名字</summary>
    public required string Title { get; init; }

    /// <summary>一句话说清「勾了它，智能体能替我做什么」</summary>
    public required string Summary { get; init; }

    /// <summary>只读 scope；null 表示这块能力没有纯读的档位</summary>
    public string? ReadScope { get; init; }

    /// <summary>写入 scope；null 表示这块能力不提供写入</summary>
    public string? WriteScope { get; init; }

    /// <summary>写入动作是否默认需要用户逐次放行（接入台「等我拍板」）</summary>
    public bool WriteNeedsApproval { get; init; }

    /// <summary>
    /// 持写 scope 能不能顺带用只读工具。
    ///
    /// 这条**必须跟真实闸门一致**，不能按 `{res}:write / {res}:read` 的字面规律推：
    /// 知识库与网页托管的读端点写成 `[RequireScope(read, write)]`，写确实能读；
    /// 海鲜市场的读端点是 `[RequireScope(read)]` 精确匹配，持写 scope 打过去会 403。
    /// 网关这边要是自作主张放行，tools/list 会列出一批调用即 403 的工具。
    /// </summary>
    public bool WriteImpliesRead { get; init; }

    public IEnumerable<string> AllScopes()
    {
        if (!string.IsNullOrEmpty(ReadScope)) yield return ReadScope!;
        if (!string.IsNullOrEmpty(WriteScope)) yield return WriteScope!;
    }
}

/// <summary>
/// 接入台的能力目录 —— 「智能体能被授权做什么」的唯一事实源。
///
/// 三个消费方都读这里，不各自维护清单：
///   1. 签发密钥时的 scope 白名单与用户权限交集校验（AgentApiKeysController）
///   2. 接入向导与接入台面板的能力卡（/api/mcp-console/*）
///   3. MCP 工具可见性（工具的 RequiredScope 必须落在本目录声明的 scope 里）
///
/// scope 与后台权限位的换算沿用 AdminPermissionMiddleware.HasScopeGrant 的口径：
/// scope `a:b` 满足权限 `a.b`，且 `{res}:write` 蕴含 `{res}.read`。
/// </summary>
public static class McpCapabilityCatalog
{
    public const string ScopeDefectUse = DefectAgentController.AgentFixScope;
    public const string ScopeDefectManage = "defect-agent:manage";
    public const string ScopeDefectShare = DefectAgentController.AgentShareScope;
    public const string ScopeOpenApi = OpenApiController.ScopeCall;
    public const string ScopeVisualUse = "visual-agent:use";
    public const string ScopeSpeechRead = "mcp-speech:read";
    public const string ScopeSpeechGenerate = "mcp-speech:generate";
    public const string ScopeLiteraryUse = "literary-agent:use";
    public const string ScopeWebPagesRead = "web-pages:read";
    public const string ScopeWebPagesWrite = "web-pages:write";
    // 旧客户端和持久化记录可能仍返回这个派生标识。
    public const string ScopeWebPagesPublish = "web-pages:publish";
    public const string ScopeMarketplaceRead = "marketplace.skills:read";
    public const string ScopeMarketplaceWrite = "marketplace.skills:write";
    public const string ScopeDocStoreRead = "document-store:read";
    public const string ScopeDocStoreWrite = "document-store:write";

    /// <summary>任务台：读自己在做什么 + 往自己队列加一件。与后台权限位 active-tasks.use 同名（scope 的冒号映射成点）。</summary>
    public const string ScopeTasksUse = "active-tasks:use";

    /// <summary>任务台管理档：读全员 + 派活。与后台权限位 active-tasks.manage 同名。</summary>
    public const string ScopeTasksManage = "active-tasks:manage";

    public static readonly IReadOnlyList<McpCapability> All = new List<McpCapability>
    {
        new()
        {
            Key = "speech", Title = "基础语音",
            Summary = "查询当前环境的音色和上游特性，生成语音、保存声音预设；成品可在我的资产中播放下载。",
            ReadScope = ScopeSpeechRead, WriteScope = ScopeSpeechGenerate,
            WriteNeedsApproval = false, WriteImpliesRead = true,
        },
        new()
        {
            Key = "visual",
            Title = "视觉创作",
            Summary = "给一句话就出图，图片进你自己的视觉创作工作区；任务在服务端跑，关掉客户端也不会断。",
            WriteScope = ScopeVisualUse,
            WriteNeedsApproval = false,
        },
        new()
        {
            Key = "literary",
            Title = "文学创作",
            Summary = "开工作区、续写、改稿、按标记配图并归档到文件夹；产出留在你的文学创作空间，不自动公开发布。",
            WriteScope = ScopeLiteraryUse,
            WriteNeedsApproval = true,
        },
        new()
        {
            Key = "knowledge",
            Title = "知识库",
            Summary = "读你的文档空间，也能把整理好的稿子写回去；支持受控发布、图片上传和教程链接管理。",
            ReadScope = ScopeDocStoreRead,
            WriteScope = ScopeDocStoreWrite,
            WriteNeedsApproval = true,
            WriteImpliesRead = true,   // /api/open/document-store 的读端点是 [RequireScope(read, write)]
        },
        new()
        {
            Key = "web",
            Title = "网页托管",
            Summary = "上传、编辑、删除、发布和分享账号有权操作的网页。",
            ReadScope = ScopeWebPagesRead,
            WriteScope = ScopeWebPagesWrite,
            WriteImpliesRead = true,
        },
        new()
        {
            Key = "tasks",
            Title = "任务台",
            Summary = "让智能体读你在做什么、队列里堆着什么，也能把缺陷、PR、告警写成任务排进队尾，或者只给别人提一条建议（提了不进对方队列，由他自己吸取）。管理档还能读全员、派活给人。结案不给智能体——那句「做成了什么样」是人对结果的认领。",
            ReadScope = ScopeTasksUse,
            WriteScope = ScopeTasksManage,
            WriteNeedsApproval = true,
            WriteImpliesRead = true,   // /api/open/tasks 的 mine 端点是 [RequireScope(use, manage)]
        },
        new()
        {
            Key = "defect",
            Title = "缺陷管理",
            Summary = "提交和跟进缺陷，领取修复任务、回写进展和验收报告。管理档还可指派缺陷、创建和更新项目。",
            ReadScope = ScopeDefectUse, // 基础档包含日常处理，和任务台一样并非只读。
            WriteScope = ScopeDefectManage,
        },
        new()
        {
            Key = "defect-share",
            Title = "缺陷分享",
            Summary = "凭有效分享链接读取范围内的缺陷，提交评论、修复报告和处理状态。单独授予时不能领取日常任务。",
            WriteScope = ScopeDefectShare,
        },
        new()
        {
            Key = "market",
            Title = "海鲜市场",
            Summary = "搜索、下载和收藏技能；写入权限还可上传、更新和删除自己的技能包。",
            ReadScope = ScopeMarketplaceRead,
            WriteScope = ScopeMarketplaceWrite,
        },
        new()
        {
            Key = "open-api",
            Title = "开放模型接口",
            Summary = "查询可用模型与配额，按客户端的模型限制调用对话和图片生成，调用会消耗额度。",
            WriteScope = ScopeOpenApi,
        },
    };

    /// <summary>本目录声明过的全部 scope（签发密钥的白名单来源）。</summary>
    // 开放接口登记表与网关共用可见性条件。只把当前账号可使用的动态 scope 纳入自动授权。
    internal static async Task<IReadOnlyList<AgentOpenEndpoint>> RegisteredForAsync(
        MongoDbContext db, string ownerId, CancellationToken ct)
    {
        var endpoints = await db.AgentOpenEndpoints.Find(e => e.IsActive).ToListAsync(ct);
        return endpoints.Where(e => McpGatewayController.DynamicToolVisible(e,
            (e.RequiredScopes ?? []).Where(AgentScopeFormat.IsValid).ToHashSet(StringComparer.OrdinalIgnoreCase), ownerId)).ToList();
    }

    internal static async Task<IReadOnlyList<McpCapability>> ForOwnerAsync(
        MongoDbContext db, string ownerId, CancellationToken ct)
        => WithRegistered(await RegisteredForAsync(db, ownerId, ct));

    internal static IReadOnlyList<McpCapability> WithRegistered(IEnumerable<AgentOpenEndpoint> endpoints)
    {
        var result = All.ToList();
        foreach (var group in endpoints.SelectMany(e => (e.RequiredScopes ?? []).Where(AgentScopeFormat.IsValid)
                     .Distinct().Select(scope => (Scope: scope, Endpoint: e))).GroupBy(x => x.Scope).OrderBy(g => g.Key))
        {
            var tools = group.Select(item => new McpToolDef
            {
                Name = McpGatewayController.DynamicToolName(item.Endpoint),
                Description = string.IsNullOrWhiteSpace(item.Endpoint.Description) ? item.Endpoint.Title : item.Endpoint.Description,
                PathTemplate = item.Endpoint.Path, Method = item.Endpoint.HttpMethod, RequiredScope = group.Key,
            }).ToList();
            var writes = tools.Any(t => !HttpMethods.IsGet(t.Method));
            result.Add(new McpCapability
            {
                Key = group.Key, Title = group.First().Endpoint.Title, Summary = group.Key,
                ReadScope = writes ? null : group.Key, WriteScope = writes ? group.Key : null, RegisteredTools = tools,
            });
        }
        return result;
    }

    public static readonly IReadOnlySet<string> AllScopes =
        All.SelectMany(c => c.AllScopes()).ToHashSet(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// 要按「密钥主人当前还有没有这个权限位」把关的 scope —— 签发时取交集、鉴权时再核一遍，两处同一份名单。
    ///
    /// 只覆盖本轮新接进来的四个 scope，两条理由缺一不可：
    ///   1. 存量兼容：marketplace / document-store 的密钥早就在跑，它们签发时从来没过权限交集，
    ///      纳进来会让已经在用的接入突然签不出、也调不动。
    ///   2. 判据得站得住：这四个 scope 对应的权限位（visual-agent.use / literary-agent.use /
    ///      web-pages.read / web-pages.write）在权限目录里真实存在，而 `marketplace.skills:read`
    ///      压根没有对应的权限位 —— 海鲜市场开放接口的闸门是 `[RequireScope]` 自己，不走后台权限位。
    ///      拿一个不存在的权限位去要求用户，等于谁都签不出来（连 root 都不行）。
    ///
    /// 换句话说：这个集合 = 「既受后台权限位管、又没有存量包袱」的那部分。
    /// 往里加 scope 前先确认权限目录里真有对应的 key，否则 McpCapabilityCatalogTests 会红。
    /// </summary>
    public static readonly IReadOnlySet<string> PermissionCheckedScopes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ScopeVisualUse, ScopeLiteraryUse, ScopeWebPagesRead, ScopeWebPagesWrite,
        ScopeTasksUse, ScopeTasksManage, ScopeDefectUse, ScopeDefectManage,
        ScopeSpeechRead, ScopeSpeechGenerate,
    };

    /// <summary>
    /// 只在**签发**时按权限位把关的 scope —— 鉴权时不查，存量密钥照常能用。
    ///
    /// 为什么要有第二个集合，而不是把它们并进 <see cref="PermissionCheckedScopes"/>：
    /// `document-store:read` / `:write` 有真实权限位，但这类密钥早就在跑，鉴权时开始查交集
    /// 会让已经在用的接入当场调不动。而签发是「从现在起新发的」，没有存量包袱。
    ///
    /// 为什么非查不可：`AdminPermissionMiddleware.HasScopeGrant` 认这两个 scope 等价于
    /// `document-store.read/.write` 权限位。也就是说，谁能给自己签一把带 `document-store:write`
    /// 的密钥，谁就拿到了文档空间的写权限——哪怕后台从没给过他这个权限位。这道口子早于本次改动
    /// 就存在（走原始密钥接口就能签），但接入台把它变成了一次点击，所以这里必须收住。
    /// </summary>
    public static readonly IReadOnlySet<string> IssuanceOnlyPermissionCheckedScopes =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ScopeDocStoreRead, ScopeDocStoreWrite, ScopeDefectShare, ScopeOpenApi };

    /// <summary>签发一把带这个 scope 的密钥时，要不要先看密钥主人自己有没有对应权限位。</summary>
    public static bool IsIssuancePermissionChecked(string scope) =>
        PermissionCheckedScopes.Contains(scope) || IssuanceOnlyPermissionCheckedScopes.Contains(scope);

    internal static string NormalizeScope(string scope, IReadOnlyCollection<string> ownedPermissions) =>
        string.Equals(scope, ScopeWebPagesRead, StringComparison.OrdinalIgnoreCase)
        && PermissionsAllowScope(ownedPermissions, ScopeWebPagesWrite) ? ScopeWebPagesWrite : scope;

    /// <summary>
    /// 自动模式的密钥此刻拿得到哪些 scope —— 平台开放的全部可授予 scope 里，主人当前权限允许的那些。
    ///
    /// 这里用的是**签发口径**（<see cref="IsIssuancePermissionChecked"/>），不是鉴权口径
    /// （<see cref="PermissionCheckedScopes"/>）。两者的差别只在 document-store 那两个 scope：
    /// 鉴权时不查它们，是为了不打死早就在跑的存量密钥。而自动模式是本次新增的，没有存量 ——
    /// 对它按签发口径查，才不会出现「后台没给他文档空间写权限，自动模式却替他签进去了」。
    ///
    /// 顺序跟着 <see cref="All"/> 的声明走，不用 <see cref="AllScopes"/> 那个集合：
    /// 集合的枚举顺序不作保证，而这份清单会原样进审计与接入台展示，顺序抖动会让人以为权限变了。
    /// </summary>
    public static IReadOnlyList<string> AutoScopesFor(IReadOnlyCollection<string> ownedPermissions,
        IReadOnlyList<McpCapability>? catalog = null) =>
        (catalog ?? All).SelectMany(c => c.AllScopes())
           .Where(s => !IsIssuancePermissionChecked(s) || PermissionsAllowScope(ownedPermissions, s))
           .Select(s => NormalizeScope(s, ownedPermissions))
           .Distinct(StringComparer.OrdinalIgnoreCase)
           .ToList();

    /// <summary>
    /// 这把钥匙此刻实际拿得到哪些 scope —— **唯一判据**，鉴权、接入台面板、授权自检、
    /// 密钥管理页四处都必须走这一个函数。
    ///
    /// 自动档：不读存的清单（存的是空），现算「主人当前权限 ∩ 平台当前开放能力」。
    /// 手动档：读存的那份，再按**鉴权口径**（<see cref="PermissionCheckedScopes"/>）过一遍 ——
    /// 权限被管理员回收后，密钥还在外面跑，那几个 scope 得当场失效；document-store 那两个
    /// 不在这道闸里，是为了不打死早就在跑的存量密钥（差别见 IssuanceOnlyPermissionCheckedScopes）。
    ///
    /// 这件事早先在三个地方各写了一遍，而它们必须回答同一个问题。抄第二份的那一刻，
    /// 就是下一次「面板说已授权、智能体每个请求都被拒」的起点（判据分裂的老形状）。
    /// </summary>
    public static IReadOnlyList<string> EffectiveScopesFor(
        AgentApiKeyScopeMode mode,
        IEnumerable<string>? storedScopes,
        IReadOnlyCollection<string> ownedPermissions,
        IReadOnlyList<McpCapability>? catalog = null)
        => mode == AgentApiKeyScopeMode.Auto
            ? AutoScopesFor(ownedPermissions, catalog)
            : (storedScopes ?? Enumerable.Empty<string>())
                .Where(s => !string.IsNullOrWhiteSpace(s))
                .Where(s => !string.Equals(s, ScopeWebPagesPublish, StringComparison.OrdinalIgnoreCase))
                .Select(s => NormalizeScope(s, ownedPermissions))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Where(s => !PermissionCheckedScopes.Contains(s) || PermissionsAllowScope(ownedPermissions, s))
                .ToList();

    /// <summary>
    /// 「这把钥匙此刻真拿得到什么」—— 展示面唯一入口。
    ///
    /// 比 <see cref="EffectiveScopesFor"/> 多一层：钥匙本身还能不能用。
    /// 自动档现算的是主人**当前**的权限，这个动作不看钥匙的死活；于是一把已作废 /
    /// 已停用 / 过了宽限期的钥匙会被算出满满一串 scope，而鉴权会把它整个拒掉，
    /// 授权自检也回 toolCount=0 —— 同一个对象在几个视图里说几种话。
    ///
    /// 之所以单独成一个函数而不是在每个投影里各写一遍 `IsUsableAt ? ... : 空`：
    /// 这件事已经在两处投影上各漏过一次（密钥管理页的 ToDto、接入台的 clients）。
    /// 判据分成几处放着，就一定会补了这处、漏了那处。
    /// </summary>
    public static IReadOnlyList<string> EffectiveScopesForKey(
        AgentApiKey key,
        IReadOnlyCollection<string> ownedPermissions,
        DateTime nowUtc, IReadOnlyList<McpCapability>? catalog = null)
    {
        if (!AgentApiKey.IsUsableAt(key, nowUtc, out _)) return Array.Empty<string>();
        return EffectiveScopesFor(key.ScopeMode, key.Scopes, ownedPermissions, catalog);
    }

    public static McpCapability? ByScope(string scope) =>
        All.FirstOrDefault(c => c.AllScopes().Contains(scope, StringComparer.OrdinalIgnoreCase));

    /// <summary>归属某块能力的内置工具（按 scope 反查，不另维护清单）。</summary>
    public static IReadOnlyList<McpToolDef> ToolsOf(McpCapability capability)
    {
        if (capability.RegisteredTools != null) return capability.RegisteredTools;
        var scopes = capability.AllScopes().ToHashSet(StringComparer.OrdinalIgnoreCase);
        return McpBuiltinTools.All.Where(t => scopes.Contains(t.RequiredScope)).ToList();
    }

    /// <summary>
    /// scope 换算成后台权限位：`a:b` → `a.b`。与 AdminPermissionMiddleware.HasScopeGrant 同口径。
    /// </summary>
    public static string ToPermission(string scope) => scope.ToLowerInvariant() switch
    {
        ScopeDefectShare => AdminPermissionCatalog.DefectAgentUse,
        ScopeOpenApi => AdminPermissionCatalog.Access,
        _ => scope.Replace(':', '.'),
    };

    /// <summary>
    /// 持有 <paramref name="ownedPermissions"/> 的用户，能不能被授予 <paramref name="scope"/>。
    /// 写蕴含读：持 `{res}.write` 的人可以拿 `{res}:read` scope。
    /// </summary>
    public static bool PermissionsAllowScope(IReadOnlyCollection<string> ownedPermissions, string scope)
    {
        if (string.Equals(scope, ScopeDefectManage, StringComparison.OrdinalIgnoreCase)
            && !PermissionsAllowScope(ownedPermissions, ScopeDefectUse)) return false;
        var required = ToPermission(scope);
        // super 是全站通配（AdminPermissionMiddleware 就是这么认的）。不认它的话，
        // 持 super 的管理员界面上用得了这些功能、却签不出对应的密钥，接入台还把能力显示成灰的。
        foreach (var owned in ownedPermissions)
            if (string.Equals(owned, AdminPermissionCatalog.Super, StringComparison.OrdinalIgnoreCase))
                return true;

        // access 是所有功能权限的前置闸（AdminPermissionMiddleware：除 root/super 外，
        // 没有 access 则一切功能权限一律不算数）。这里原来只比对应的那条功能权限，于是
        // 「管理员把 access 收走、角色里那条 visual-agent.use 还留着」的人，界面上进不去，
        // 却照样签得出密钥、也照样能拿旧密钥打那些**要花钱**的开放接口 ——
        // 同一个判据在两条路上不一致，而这条路绕过的恰好是收权限那次操作的本意。
        var hasAccess = ownedPermissions.Any(p =>
            string.Equals(p, AdminPermissionCatalog.Access, StringComparison.OrdinalIgnoreCase));
        if (!hasAccess) return false;

        foreach (var owned in ownedPermissions)
        {
            if (string.Equals(owned, required, StringComparison.OrdinalIgnoreCase)) return true;
            if (owned.EndsWith(".write", StringComparison.OrdinalIgnoreCase)
                && required.EndsWith(".read", StringComparison.OrdinalIgnoreCase)
                && string.Equals(owned[..^6], required[..^5], StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    /// <summary>
    /// 持有 <paramref name="owned"/> 这些 scope 的密钥，能不能用要求 <paramref name="required"/> 的工具。
    /// 精确匹配优先；写蕴含读**按能力声明**，不按命名规律（见 McpCapability.WriteImpliesRead）。
    /// </summary>
    public static bool ScopeSatisfies(IReadOnlyCollection<string> owned, string required)
    {
        foreach (var s in owned)
            if (string.Equals(s, required, StringComparison.OrdinalIgnoreCase))
                return true;

        // 写蕴含读只在那块能力的真实闸门也蕴含时才成立（见 McpCapability.WriteImpliesRead）。
        // 早先这里按 `:write` / `:read` 的字面规律一刀切，等于替海鲜市场做了它并不认的决定 ——
        // tools/list 会列出一批调用即 403 的工具。判据要认真实闸门，不认命名规律。
        var cap = All.FirstOrDefault(c =>
            !string.IsNullOrEmpty(c.ReadScope) && string.Equals(c.ReadScope, required, StringComparison.OrdinalIgnoreCase));
        if (cap is { WriteImpliesRead: true } && !string.IsNullOrEmpty(cap.WriteScope)
            && owned.Any(o => string.Equals(o, cap.WriteScope, StringComparison.OrdinalIgnoreCase)))
            return true;

        return false;
    }

    /// <summary>权限位对应的中文名（拒绝签发时告诉用户缺的是哪一项，而不是甩一个 key）。</summary>
    public static string DescribePermission(string permission) =>
        AdminPermissionCatalog.All.FirstOrDefault(p => string.Equals(p.Key, permission, StringComparison.OrdinalIgnoreCase))?.Name
        ?? permission;
}
