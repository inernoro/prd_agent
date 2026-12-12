namespace PrdAgent.Core.Models;

/// <summary>
/// 每日小贴士 / 定制化引导卡片。
///
/// 由管理员在「系统设置 → 小技巧管理」维护，或由系统（如缺陷修复钩子）自动生成。
/// 登录后首页副标题位轮播 text 类、右上角抽屉展示 card/spotlight 类。
/// </summary>
public class DailyTip
{
    /// <summary>主键</summary>
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    /// <summary>
    /// 展示类型：
    /// - text: 副标题位文字轮播（仅需 Title + ActionUrl）
    /// - card: 右上角图文卡片
    /// - spotlight: 图文卡片 + 跳转落地后高亮目标 DOM (TargetSelector)
    /// </summary>
    public string Kind { get; set; } = "text";

    /// <summary>标题（必填）</summary>
    public string Title { get; set; } = string.Empty;

    /// <summary>正文（支持 markdown，card/spotlight 使用）</summary>
    public string? Body { get; set; }

    /// <summary>封面图 URL（card/spotlight 使用）</summary>
    public string? CoverImageUrl { get; set; }

    /// <summary>点击跳转的站内路由（必填，保证 tip 都可关联跳转）</summary>
    public string ActionUrl { get; set; } = "/";

    /// <summary>CTA 按钮文案，默认「去看看」</summary>
    public string CtaText { get; set; } = "去看看";

    /// <summary>
    /// Spotlight 专用：落地页上目标元素的选择器，
    /// 例如 "[data-tour-id=toolbox-entry]"，前端找到后加 pulse 光圈。
    /// </summary>
    public string? TargetSelector { get; set; }

    /// <summary>
    /// 可选：跳转后自动执行的动作（Scroll/Expand/Prefill/AutoClick/Steps），
    /// 由前端 SpotlightOverlay 在 DOM 就绪后按序执行，真正"替用户做一步"。
    /// 为空时仅画脉冲光圈（等价于旧行为）。
    /// </summary>
    public DailyTipAutoAction? AutoAction { get; set; }

    /// <summary>
    /// 定向推送对象：
    /// - null = 所有登录用户可见
    /// - 非空 = 仅该用户可见（用于缺陷修复等个性化场景，置顶显示）
    /// </summary>
    public string? TargetUserId { get; set; }

    /// <summary>定向角色列表（空=不限），仅在 TargetUserId 为 null 时生效</summary>
    public List<string>? TargetRoles { get; set; }

    /// <summary>
    /// 来源类型：
    /// - manual: 管理员后台创建
    /// - defect-fix: 缺陷修复自动生成
    /// - release-note: 版本发布自动生成（预留）
    /// </summary>
    public string SourceType { get; set; } = "manual";

    /// <summary>来源实体 ID（如 DefectReport.Id），便于溯源去重</summary>
    public string? SourceId { get; set; }

    /// <summary>显示顺序，越小越靠前</summary>
    public int DisplayOrder { get; set; } = 0;

    /// <summary>
    /// 内容版本号。当管理员显著调整 tip 内容(标题/步骤/锚点)时 +1,
    /// 已点「我已学会」的用户会因 (SourceId, Version) 不再匹配而再次看到。
    /// 默认 1;新建 tip 不需手填。
    /// </summary>
    public int Version { get; set; } = 1;

    /// <summary>
    /// 分层:
    /// - basic(默认): 基础操作教程 — 用户完成一次后永不再弹(即使 Version 升级)。
    ///   实现:MarkLearned 时写入 UserLearnedTip.Version = int.MaxValue (哨兵)，
    ///   FilterLearned 的 learnedVer >= t.Version 永远成立。
    /// - advanced: 增量/新功能通知 — 用户完成当前 Version 后,管理员升 Version 时再次弹出
    ///   (层叠推进)。MarkLearned 时写入 UserLearnedTip.Version = 当前 Version,
    ///   Version 升级后该用户的 learned 记录失效。
    /// </summary>
    public string Tier { get; set; } = "basic";

    /// <summary>
    /// 教程难度:beginner(初) / intermediate(中) / advanced(高)。决定完成后获得的经验值权重
    /// (初 10 / 中 20 / 高 40)。为空时由步数自动推断(≤4 步=初, 5-8 步=中, ≥9 步=高),
    /// 个别页面难度偏高可在此显式上调(用户 2026-06-04:「部分页面难度过高可以增加」)。
    /// </summary>
    public string? Difficulty { get; set; }

    /// <summary>是否启用</summary>
    public bool IsActive { get; set; } = true;

    /// <summary>发布窗口起（空=立即生效）</summary>
    public DateTime? StartAt { get; set; }

    /// <summary>发布窗口止（空=不过期）</summary>
    public DateTime? EndAt { get; set; }

    /// <summary>快捷教程开始参与新技巧推荐的时间，推荐结束后仍可手动查看。</summary>
    public DateTime? RecommendFrom { get; set; }

    /// <summary>创建人 UserId</summary>
    public string CreatedBy { get; set; } = string.Empty;

    /// <summary>创建时间</summary>
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    /// <summary>更新时间</summary>
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;

    /// <summary>
    /// 定向推送投递记录(奥卡姆剃刀:直接内嵌,不开新集合)。
    /// 非空时该 tip 仅对 Deliveries 中 Status != "dismissed" 且 ViewCount < MaxViews 的用户可见,
    /// 其他用户(包括 TargetUserId)不受影响——Deliveries 为高优先级定向通道。
    /// 空集合表示没有推送过,走 TargetUserId / 全局可见逻辑。
    /// </summary>
    public List<DailyTipDelivery> Deliveries { get; set; } = new();
}

/// <summary>
/// 小贴士的自动引导动作。SpotlightOverlay 按以下顺序执行：
///   1) Scroll 到 TargetSelector（block：默认 center）
///   2) Expand（若指定）尝试点击"折叠按钮/header"展开区域
///   3) Prefill：在输入框 / textarea 里填入示例值（用原生 setter 触发 React onChange）
///   4) 脉冲光圈 + Steps 多步引导（若有 Steps，渲染"下一步/完成"控件）
///   5) AutoClick：延迟 AutoClickDelayMs 后自动点击目标
/// 每一项都是可选，全部空 = 仅画光圈。
/// </summary>
public class DailyTipAutoAction
{
    /// <summary>滚动模式：center / top / none，默认 center</summary>
    public string? Scroll { get; set; }

    /// <summary>要展开的折叠区域 selector（点击一次以触发展开）。</summary>
    public string? Expand { get; set; }

    /// <summary>预填充动作：目标 input/textarea selector + 值</summary>
    public DailyTipPrefill? Prefill { get; set; }

    /// <summary>自动点击的 selector（如"开始生成"按钮）。</summary>
    public string? AutoClick { get; set; }

    /// <summary>AutoClick 之前的延迟（毫秒），默认 1200，给用户看清光圈的机会。</summary>
    public int? AutoClickDelayMs { get; set; }

    /// <summary>多步 Tour：渲染"下一步"按钮依次高亮 Steps。非空时覆盖单一高亮行为。</summary>
    public List<DailyTipTourStep>? Steps { get; set; }
}

public class DailyTipPrefill
{
    public string Selector { get; set; } = string.Empty;
    public string Value { get; set; } = string.Empty;
}

public class DailyTipTourStep
{
    public string Selector { get; set; } = string.Empty;
    public string Title { get; set; } = string.Empty;
    public string? Body { get; set; }

    /// <summary>
    /// 切到这一步时先导航到某个 URL(可选)。用于跨页面的多步 Tour —— 例如
    /// 大全套演示走遍多个 Agent 入口,每步在不同路由下的元素。
    /// 为空时保持当前路由;非空时 SpotlightOverlay 调 useNavigate 切过去后
    /// 再 poll 找 selector。
    /// </summary>
    public string? NavigateTo { get; set; }
}

/// <summary>
/// 单个用户的投递状态记录。内嵌在 DailyTip.Deliveries 列表中。
/// </summary>
public class DailyTipDelivery
{
    /// <summary>被推送用户 UserId</summary>
    public string UserId { get; set; } = string.Empty;

    /// <summary>
    /// 状态:pending(已推送,待查看) / seen(已看到) / clicked(点过 CTA) / dismissed(用户关闭)。
    /// </summary>
    public string Status { get; set; } = "pending";

    /// <summary>被看到次数(首次加载 + 每次出现计数)</summary>
    public int ViewCount { get; set; } = 0;

    /// <summary>最多展示次数(达到后自动不再可见),-1 = 无限</summary>
    public int MaxViews { get; set; } = 3;

    /// <summary>推送时间</summary>
    public DateTime PushedAt { get; set; } = DateTime.UtcNow;

    /// <summary>最后被看到时间</summary>
    public DateTime? LastSeenAt { get; set; }

    /// <summary>点击 CTA 时间</summary>
    public DateTime? ClickedAt { get; set; }

    /// <summary>用户主动关闭时间</summary>
    public DateTime? DismissedAt { get; set; }
}

/// <summary>
/// 用户已学会的小贴士记录(内嵌在 User.LearnedTips 中)。
/// 按 (SourceId, Version) 联合判定 — Version 升级时让用户重新看到提示。
/// </summary>
public class UserLearnedTip
{
    /// <summary>对应 DailyTip.SourceId(seed/manual 都有);用 SourceId 而非 Id,
    /// 这样 seed 重建后 Id 变化也能稳定匹配。</summary>
    public string SourceId { get; set; } = string.Empty;

    /// <summary>用户学会时该 tip 的 Version 号。tip.Version 升级后此记录失效。</summary>
    public int Version { get; set; } = 1;

    /// <summary>学会时间</summary>
    public DateTime LearnedAt { get; set; } = DateTime.UtcNow;
}
