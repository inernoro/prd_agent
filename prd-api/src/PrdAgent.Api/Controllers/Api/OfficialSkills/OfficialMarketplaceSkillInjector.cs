using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;
using PrdAgent.Api.Extensions;

namespace PrdAgent.Api.Controllers.Api.OfficialSkills;

/// <summary>
/// 把官方 findmapskills 技能包虚拟注入到海鲜市场列表。
///
/// 为什么虚拟注入、不入库：
/// - 内容随 `.claude/skills/findmapskills/` 走（经打包脚本进 catalog），部署即更新，
///   不用维护 DB 迁移、seeder、上传 COS 的一堆幺蛾子
/// - 官方 ID 固定 `official-findmapskills`；用户上传的 ID 是 32 位 hex，不会撞
/// - Fork 直接重定向到 `/api/official-skills/findmapskills/download`，
///   fork 计数不入数据库（不污染 marketplace_skills 集合）
///
/// 调用方（`MarketplaceSkillsController` + `MarketplaceSkillsOpenApiController`）
/// 在 List 响应前 Prepend()，在 Fork / GetById 入口处用 IsOfficialId() 特判。
/// </summary>
public static class OfficialMarketplaceSkillInjector
{
    /// <summary>官方 findmapskills 在海鲜市场里的虚拟 ID（固定值）</summary>
    public const string OfficialFindMapSkillsId = "official-findmapskills";

    /// <summary>匹配任意官方条目 ID 前缀，未来再有第二个官方技能时复用</summary>
    public const string OfficialIdPrefix = "official-";

    public static bool IsOfficialId(string? id) =>
        !string.IsNullOrEmpty(id) && id.StartsWith(OfficialIdPrefix, StringComparison.Ordinal);

    /// <summary>
    /// 构造一条虚拟 findmapskills DTO（与 ToDto 形状对齐），prepend 到列表首位。
    /// </summary>
    /// <summary>
    /// 从 HttpRequest 解析外部可见 base URL，并构造虚拟 DTO。
    /// 统一走 <see cref="HttpRequestExtensions.ResolveServerUrl"/>，全站同一套优先级规则。
    /// </summary>
    public static object BuildFindMapSkillsDto(Microsoft.AspNetCore.Http.HttpRequest request, IConfiguration config, string currentUserId)
        => BuildFindMapSkillsDto(request.ResolveServerUrl(config), currentUserId);

    public static object BuildFindMapSkillsDto(string baseUrl, string currentUserId)
    {
        var zipUrl = $"{baseUrl.TrimEnd('/')}/api/official-skills/{OfficialSkillTemplates.FindMapSkillsKey}/download";
        return new
        {
            Id = OfficialFindMapSkillsId,
            slug = OfficialSkillTemplates.FindMapSkillsKey,
            Title = "findmapskills · 海鲜市场操作技能",
            version = OfficialSkillTemplates.FindMapSkillsVersion,
            Description = $"官方内置 · v{OfficialSkillTemplates.FindMapSkillsVersion} · AI 装上这一个就能搜索/下载/上传/订阅海鲜市场",
            // 不下发 emoji / dingbat（CLAUDE.md 规则 0）：卡片视觉由前端 SkillGlyph 按 seed 出 SVG
            iconEmoji = string.Empty,
            coverImageUrl = (string?)null,
            previewUrl = (string?)null,
            previewSource = (string?)null,
            previewHostedSiteId = (string?)null,
            tags = new List<string> { "精英", "技能", "开放接口" },
            kind = "skill",
            // 角色必须来自目录，不能写死空表 —— 写死的话用户一点「产品经理 / 开发 / 测试」
            // 任一角色筛选，findmapskills 就整条消失，而它在 skill-bundles.json 里三个角色都挂着。
            roles = OfficialSkillCatalog.Find(OfficialSkillTemplates.FindMapSkillsKey)?.Roles?.ToList()
                    ?? new List<string>(),
            zipUrl,
            zipSizeBytes = 0L,
            originalFileName = $"{OfficialSkillTemplates.FindMapSkillsKey}.zip",
            hasSkillMd = true,
            downloadCount = 0,
            favoriteCount = 0,
            isFavoritedByCurrentUser = false,
            forkCount = 0,
            ownerUserId = "official",
            ownerUserName = "PrdAgent 官方",
            ownerUserAvatar = (string?)null,
            createdAt = OfficialSkillTemplates.FindMapSkillsReleaseDateUtc,
            updatedAt = OfficialSkillTemplates.FindMapSkillsReleaseDateUtc,
        };
    }

    /// <summary>
    /// 判断当前列表筛选条件下要不要把官方条目注入。
    /// 规则：
    ///   - 无 keyword / tag / 只要是列表首屏 → 注入（让用户第一眼看到官方技能）
    ///   - 有 keyword：匹配 title/description 关键字才注入
    ///   - 有 tag：tag 必须在 ["官方","开放接口","findmapskills"] 里才注入
    /// </summary>
    public static bool ShouldInject(string? keyword, string? tag)
    {
        if (!string.IsNullOrWhiteSpace(tag))
        {
            var t = tag.Trim();
            return t.Equals("官方", StringComparison.OrdinalIgnoreCase)
                || t.Equals("开放接口", StringComparison.OrdinalIgnoreCase)
                || t.Equals("findmapskills", StringComparison.OrdinalIgnoreCase);
        }

        if (!string.IsNullOrWhiteSpace(keyword))
        {
            var k = Regex.Escape(keyword.Trim());
            // "findmapskills" / "海鲜" / "官方" / "market" 命中即注入
            var pattern = new Regex(k, RegexOptions.IgnoreCase);
            return pattern.IsMatch("findmapskills 海鲜市场操作技能 官方内置 marketplace AI 开放接口");
        }

        return true; // 无筛选条件 → 永远注入到首位
    }

    /// <summary>
    /// Fork 特判：返回官方技能的下载响应（不 +1 count、不查 DB）。
    /// </summary>
    public static object BuildForkResponse(Microsoft.AspNetCore.Http.HttpRequest request, IConfiguration config, string currentUserId)
        => BuildForkResponse(request.ResolveServerUrl(config), currentUserId, request.PathBase);

    public static object BuildForkResponse(string baseUrl, string currentUserId, PathString pathBase = default)
    {
        var dto = BuildFindMapSkillsDto(baseUrl, currentUserId);
        var zipUrl = $"{baseUrl.TrimEnd('/')}/api/official-skills/{OfficialSkillTemplates.FindMapSkillsKey}/download";
        return new
        {
            downloadUrl = zipUrl,
            projectDownloadUrl = $"{pathBase}/api/official-skills/{OfficialSkillTemplates.FindMapSkillsKey}/download",
            fileName = "findmapskills.zip",
            item = dto,
        };
    }

    // ======================================================================
    // 目录（catalog）驱动的其余官方技能 —— findmapskills 仍走上面的特殊路径
    // ======================================================================

    public static string OfficialIdFor(string key) => OfficialIdPrefix + key;

    /// <summary>从 official-{key} 反解出 catalog key（findmapskills 的虚拟 id 返回其 key）。</summary>
    public static string KeyFromId(string id)
    {
        if (string.IsNullOrEmpty(id) || !id.StartsWith(OfficialIdPrefix, StringComparison.Ordinal))
            return string.Empty;
        var key = id.Substring(OfficialIdPrefix.Length);
        return key == "findmapskills" ? OfficialSkillTemplates.FindMapSkillsKey : key;
    }

    private static object BuildCatalogDto(OfficialSkillCatalog.SkillEntry e, string baseUrl)
    {
        var zipUrl = $"{baseUrl.TrimEnd('/')}/api/official-skills/{e.Key}/download";
        return new
        {
            Id = OfficialIdFor(e.Key),
            slug = e.Key,
            Title = e.Title,
            version = e.Version,
            Description = string.IsNullOrWhiteSpace(e.Version)
                ? e.Description
                : $"官方内置 · v{e.Version} · {e.Description}",
            iconEmoji = string.Empty, // 同上：视觉走 SkillGlyph，不下发字形
            coverImageUrl = (string?)null,
            previewUrl = (string?)null,
            previewSource = (string?)null,
            previewHostedSiteId = (string?)null,
            tags = e.Tags ?? new List<string>(),
            kind = "skill",
            roles = e.Roles ?? new List<string>(),
            zipUrl,
            zipSizeBytes = 0L,
            originalFileName = $"{e.Key}.zip",
            hasSkillMd = true,
            downloadCount = 0,
            favoriteCount = 0,
            isFavoritedByCurrentUser = false,
            forkCount = 0,
            ownerUserId = "official",
            ownerUserName = "PrdAgent 官方",
            ownerUserAvatar = (string?)null,
            // 固定发布日期，绝不能用 DateTime.UtcNow —— 否则 findmapskills AI 的
            // 「sort=new + createdAt>cursor」轮询每次都误报这些为新技能；"最新"排序也会乱
            createdAt = OfficialSkillTemplates.FindMapSkillsReleaseDateUtc,
            updatedAt = OfficialSkillTemplates.FindMapSkillsReleaseDateUtc,
        };
    }

    /// <summary>
    /// 角色套装 DTO。形状与技能 DTO 对齐（前端卡片不用分叉渲染），
    /// 靠 `kind = "bundle"` + `includes` 区分：套装下载的是一整包，不是单个技能。
    /// </summary>
    private static object BuildBundleDto(OfficialSkillCatalog.BundleEntry b, string baseUrl)
    {
        var zipUrl = $"{baseUrl.TrimEnd('/')}/api/official-skills/{b.Key}/download";
        var expanded = OfficialSkillCatalog.ExpandWithRequires(b.Includes, out _);
        return new
        {
            Id = OfficialIdFor(b.Key),
            slug = b.Key,
            Title = b.Title,
            version = b.Version,
            Description = string.IsNullOrWhiteSpace(b.Version)
                ? b.Description
                : $"官方套装 · v{b.Version} · {b.Description}",
            iconEmoji = string.Empty, // 同上：视觉走 SkillGlyph，不下发字形
            coverImageUrl = (string?)null,
            previewUrl = (string?)null,
            previewSource = (string?)null,
            previewHostedSiteId = (string?)null,
            tags = b.Tags ?? new List<string>(),
            kind = "bundle",
            roles = b.Roles ?? new List<string>(),
            includes = expanded.Select(e => e.Key).ToList(),
            skillCount = expanded.Count,
            firstStep = b.FirstStep,
            zipUrl,
            zipSizeBytes = 0L,
            originalFileName = $"{b.Key}.zip",
            hasSkillMd = true,
            downloadCount = 0,
            favoriteCount = 0,
            isFavoritedByCurrentUser = false,
            forkCount = 0,
            ownerUserId = "official",
            ownerUserName = "PrdAgent 官方",
            ownerUserAvatar = (string?)null,
            createdAt = OfficialSkillTemplates.FindMapSkillsReleaseDateUtc,
            updatedAt = OfficialSkillTemplates.FindMapSkillsReleaseDateUtc,
        };
    }

    private static bool CatalogMatches(OfficialSkillCatalog.SkillEntry e, string? keyword, string? tag, bool includeWhenUnfiltered)
        => Matches(e.Title, e.Description, e.Tags, keyword, tag, includeWhenUnfiltered);

    private static bool BundleMatches(OfficialSkillCatalog.BundleEntry b, string? keyword, string? tag, bool includeWhenUnfiltered)
        => Matches(b.Title, b.Description, b.Tags, keyword, tag, includeWhenUnfiltered);

    private static bool Matches(string? title, string? description, List<string>? tags, string? keyword, string? tag, bool includeWhenUnfiltered)
    {
        var tagList = tags ?? new List<string>();
        if (!string.IsNullOrWhiteSpace(tag))
            return tagList.Any(t => string.Equals(t, tag.Trim(), StringComparison.OrdinalIgnoreCase));
        if (!string.IsNullOrWhiteSpace(keyword))
        {
            var k = keyword.Trim();
            return (title ?? "").Contains(k, StringComparison.OrdinalIgnoreCase)
                || (description ?? "").Contains(k, StringComparison.OrdinalIgnoreCase)
                || tagList.Any(t => t.Contains(k, StringComparison.OrdinalIgnoreCase));
        }
        // 无 keyword/tag：Web 浏览全展示；Open API（AI）不注入，避免每次列表/轮询被官方淹没
        return includeWhenUnfiltered;
    }

    /// <summary>
    /// 构造官方条目 DTO（findmapskills 在前，其余目录技能随后），用于 List prepend。
    /// keyword/tag 筛选。<paramref name="includeCatalogWhenUnfiltered"/>：
    ///   Web 传 true（无搜索词也全展示官方推荐）；
    ///   Open API 传 false（无搜索词时目录技能不注入，只有 keyword/tag 命中才出现，
    ///   防止 AI 每次 list/分页/轮询都被 15 个官方占满 budget、翻不到社区技能）。
    /// findmapskills 始终按 ShouldInject 注入（它是 AI 的 bootstrap 入口）。
    /// </summary>
    public static List<object> BuildAllDtos(Microsoft.AspNetCore.Http.HttpRequest request, IConfiguration config, string currentUserId, string? keyword, string? tag, bool includeCatalogWhenUnfiltered)
    {
        var baseUrl = request.ResolveServerUrl(config);
        var list = new List<object>();
        if (ShouldInject(keyword, tag))
            list.Add(BuildFindMapSkillsDto(baseUrl, currentUserId));
        // 套装排在散装技能之前：让用户先看到「一条命令装齐」，而不是从二十张卡里自己挑
        foreach (var b in OfficialSkillCatalog.AllBundles)
        {
            if (BundleMatches(b, keyword, tag, includeCatalogWhenUnfiltered))
                list.Add(BuildBundleDto(b, baseUrl));
        }
        foreach (var e in OfficialSkillCatalog.All)
        {
            // findmapskills 上面已按特判注入（它有专属的标题/描述/图标），
            // catalog 里那条要跳过，否则市场列表会出现两条同名条目。
            if (e.Key == OfficialSkillTemplates.FindMapSkillsKey) continue;
            if (CatalogMatches(e, keyword, tag, includeCatalogWhenUnfiltered))
                list.Add(BuildCatalogDto(e, baseUrl));
        }
        return list;
    }

    /// <summary>按 official-{key} 解析单个官方 DTO；找不到返回 null。</summary>
    public static object? BuildDtoById(string id, Microsoft.AspNetCore.Http.HttpRequest request, IConfiguration config, string currentUserId)
    {
        var key = KeyFromId(id);
        if (string.IsNullOrEmpty(key)) return null;
        var baseUrl = request.ResolveServerUrl(config);
        if (key == OfficialSkillTemplates.FindMapSkillsKey)
            return BuildFindMapSkillsDto(baseUrl, currentUserId);
        var bundle = OfficialSkillCatalog.FindBundle(key);
        if (bundle != null) return BuildBundleDto(bundle, baseUrl);
        var entry = OfficialSkillCatalog.Find(key);
        return entry == null ? null : BuildCatalogDto(entry, baseUrl);
    }

    /// <summary>按 official-{key} 构造 fork 下载响应；找不到返回 null。</summary>
    public static object? BuildForkResponseById(string id, Microsoft.AspNetCore.Http.HttpRequest request, IConfiguration config, string currentUserId)
    {
        var key = KeyFromId(id);
        if (string.IsNullOrEmpty(key)) return null;
        var baseUrl = request.ResolveServerUrl(config);
        if (key == OfficialSkillTemplates.FindMapSkillsKey)
            return BuildForkResponse(baseUrl, currentUserId, request.PathBase);
        var bundle = OfficialSkillCatalog.FindBundle(key);
        if (bundle != null)
        {
            return new
            {
                downloadUrl = $"{baseUrl.TrimEnd('/')}/api/official-skills/{bundle.Key}/download",
                projectDownloadUrl = $"{request.PathBase}/api/official-skills/{bundle.Key}/download",
                fileName = $"{bundle.Key}.zip",
                item = BuildBundleDto(bundle, baseUrl),
            };
        }
        var entry = OfficialSkillCatalog.Find(key);
        if (entry == null) return null;
        var zipUrl = $"{baseUrl.TrimEnd('/')}/api/official-skills/{entry.Key}/download";
        return new
        {
            downloadUrl = zipUrl,
            projectDownloadUrl = $"{request.PathBase}/api/official-skills/{entry.Key}/download",
            fileName = $"{entry.Key}.zip",
            item = BuildCatalogDto(entry, baseUrl),
        };
    }
}
