namespace PrdAgent.Core.Models;

/// <summary>
/// 涌现节点 — 涌现树上的每一个探索点。
///
/// 反向自洽原则：
/// - 每个节点必须有"根"（GroundingContent），没有根的节点是幻觉
/// - 一维节点：根 = 系统内已有能力的代码/文档证据
/// - 二维节点：根 = 多个已知节点 + 可控假设条件（BridgeAssumptions）
/// - 三维节点：根 = 多个已知节点 + 幻想桥梁 + 标注的未知数
/// - 任何节点都要能顺着 ParentIds → GroundingContent 回溯到文档来源
/// </summary>
public class EmergenceNode
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    /// <summary>所属涌现树</summary>
    public string TreeId { get; set; } = string.Empty;

    /// <summary>直接父节点（探索时单父节点）</summary>
    public string? ParentId { get; set; }

    /// <summary>涌现时可有多个父节点（组合来源）</summary>
    public List<string> ParentIds { get; set; } = new();

    // ── 节点内容 ──

    public string Title { get; set; } = string.Empty;
    public string Description { get; set; } = string.Empty;

    /// <summary>AI 生成的技术方案/实现思路</summary>
    public string? TechPlan { get; set; }

    // ── 反向自洽锚定 ──

    /// <summary>节点的现实锚点 — 支撑此节点存在的文档/代码/能力证据</summary>
    public string GroundingContent { get; set; } = string.Empty;

    /// <summary>锚点来源类型：code / document / api / capability / user_input</summary>
    public string GroundingType { get; set; } = EmergenceGroundingType.Capability;

    /// <summary>锚点来源引用（文件路径/文档 ID/API 路由）</summary>
    public string? GroundingRef { get; set; }

    /// <summary>
    /// 桥梁假设条件 — 二维/三维节点的可控未知数。
    /// 例如："假设已有 embedding 服务"、"假设用户量 > 1000"。
    /// 一维节点此字段为空（无需假设，直接基于现实）。
    /// </summary>
    public List<string> BridgeAssumptions { get; set; } = new();

    /// <summary>
    /// 缺失能力清单 — 实现此功能需要但系统目前不具备的能力。
    /// 每条包含缺什么 + 建议的借用方式。
    /// 空列表 = 完全基于已有能力可实现。
    /// </summary>
    public List<string> MissingCapabilities { get; set; } = new();

    // ── 维度与类型 ──

    /// <summary>维度：1=系统内（蓝）, 2=跨系统（紫）, 3=幻想（金）</summary>
    public int Dimension { get; set; } = 1;

    /// <summary>节点类型：seed / capability / combination / fantasy</summary>
    public string NodeType { get; set; } = EmergenceNodeType.Capability;

    // ── 评估与状态 ──

    /// <summary>价值评分 1-5</summary>
    public int ValueScore { get; set; }

    /// <summary>难度评分 1-5</summary>
    public int DifficultyScore { get; set; }

    /// <summary>状态：idea / planned / building / done</summary>
    public string Status { get; set; } = EmergenceNodeStatus.Idea;

    // ── 可视化 ──

    public double PositionX { get; set; }
    public double PositionY { get; set; }

    public List<string> Tags { get; set; } = new();
    public Dictionary<string, string> Metadata { get; set; } = new();

    // ── 涌现工作台（旧节点这几项为空）──

    /// <summary>逐段依据。编号由服务端核对过，点开就是那一段</summary>
    public List<EmergenceRef> Refs { get; set; } = new();

    /// <summary>
    /// 原点专用：目标取自哪一段原文。和讨论里攒下的依据分开存，换了目标就跟着换，不会留下一段没人认领的依据
    /// </summary>
    public EmergenceRef? GoalRef { get; set; }

    /// <summary>做什么：交给下一步的任务，用户可以改</summary>
    public string? Task { get; set; }

    /// <summary>给谁看，用户可以改</summary>
    public string? Audience { get; set; }

    /// <summary>材料没写到、要先弄清的事。组合和设想里是「要先成立什么」</summary>
    public string? Unknown { get; set; }

    /// <summary>升为主方向：有自己的一列</summary>
    public bool Main { get; set; }

    /// <summary>主方向自己的行星</summary>
    public int? Face { get; set; }

    /// <summary>让它长出来的那句话</summary>
    public string? Wish { get; set; }

    /// <summary>那句话是要求、限制还是创意。早先长出来的没有</summary>
    public string? WishKind { get; set; }

    /// <summary>原点专用：用户想要什么，从他说的要做的事和问过的问题里提炼。早先长出来的没有</summary>
    public string? Asked { get; set; }

    /// <summary>原点专用：材料里本来写明的目标或问题</summary>
    public string? Stated { get; set; }

    /// <summary>原点专用：上面两句没对上的地方，写成一个要拍板的问题。对得上就没有</summary>
    public string? Gap { get; set; }

    /// <summary>原点是哪一种：目标、想法还是点子。见 <see cref="EmergenceDrive"/>，早先长出来的没有</summary>
    public string? Drive { get; set; }

    /// <summary>直接涌现的方向从哪一边入手：支撑、发散还是扩张。见 <see cref="EmergenceStance"/>，模型没写或别的方式长出来的没有</summary>
    public string? Stance { get; set; }

    /// <summary>往下拆出来的这一条在回答上一级的哪个问题：拆步骤、补证据还是找反例。见 <see cref="EmergenceRole"/>，早先长出来的没有</summary>
    public string? Role { get; set; }

    /// <summary>用户收进「好想法」袋子里的</summary>
    public bool Kept { get; set; }

    /// <summary>自己带着的要求和限制。继承来的不存在这里，沿着上级现算</summary>
    public List<EmergenceNote> Notes { get; set; } = new();

    /// <summary>哪一次生成写的</summary>
    public string? RunId { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>节点类型常量</summary>
public static class EmergenceNodeType
{
    public const string Seed = "seed";
    public const string Capability = "capability";
    public const string Combination = "combination";
    public const string Fantasy = "fantasy";
}

/// <summary>原点是哪一种，决定方向往哪儿长：目标要达成、想法要做成、点子要想清楚</summary>
public static class EmergenceDrive
{
    public const string Goal = "goal";
    public const string Idea = "idea";
    public const string Spark = "spark";
    public static readonly IReadOnlyList<string> All = new[] { Goal, Idea, Spark };

    public static string Label(string? drive) => drive switch { Idea => "想法", Spark => "点子", _ => "目标" };

    /// <summary>认不出的一律当没写，不猜</summary>
    public static string? Parse(string? value) => All.FirstOrDefault(x => string.Equals(x, value?.Trim(), StringComparison.OrdinalIgnoreCase));
}

/// <summary>直接涌现的几个方向，像人讨论时那样分三边：顺着做、换个角度、往外推</summary>
public static class EmergenceStance
{
    public const string Support = "support";
    public const string Diverge = "diverge";
    public const string Expand = "expand";
    public static readonly IReadOnlyList<string> All = new[] { Support, Diverge, Expand };

    public static string? Parse(string? value) => All.FirstOrDefault(x => string.Equals(x, value?.Trim(), StringComparison.OrdinalIgnoreCase));
}

/// <summary>
/// 往下拆的每一条回答上一级的一个问题。取自《金字塔原理》的「怎么做到」与图尔敏论证模型的依据、反驳：
/// 拆步骤回答怎么做到，补证据回答凭什么成立，找反例回答什么时候不成立
/// </summary>
public static class EmergenceRole
{
    public const string Step = "step";
    public const string Evidence = "evidence";
    public const string Counter = "counter";
    public static readonly IReadOnlyList<string> All = new[] { Step, Evidence, Counter };

    public static string? Parse(string? value) => All.FirstOrDefault(x => string.Equals(x, value?.Trim(), StringComparison.OrdinalIgnoreCase));
}

/// <summary>节点状态常量</summary>
public static class EmergenceNodeStatus
{
    public const string Idea = "idea";
    public const string Planned = "planned";
    public const string Building = "building";
    public const string Done = "done";
}

/// <summary>锚点来源类型常量</summary>
public static class EmergenceGroundingType
{
    public const string Code = "code";
    public const string Document = "document";
    public const string Api = "api";
    public const string Capability = "capability";
    public const string UserInput = "user_input";
}
