using System.Text.Json.Serialization;
using PrdAgent.Core.Interfaces;

namespace PrdAgent.Core.Models;

/// <summary>
/// 指到某份材料的某一段（从 1 数），并冻结当时的原文。
/// 编号由服务端给，模型只能引用；原文之后被改，仍看得到当时引用的是什么。
/// </summary>
public class EmergenceRef
{
    public string MaterialId { get; set; } = string.Empty;
    public int Paragraph { get; set; }
    public string MaterialTitle { get; set; } = string.Empty;
    /// <summary>引用那一刻的段落原文</summary>
    public string Quote { get; set; } = string.Empty;
    /// <summary>段落原文的指纹，用来发现原文后来改过</summary>
    public string Hash { get; set; } = string.Empty;

    /// <summary>同一段的认法。按原文的指纹，不按段号：切段的办法变过，旧段号会和现在别的段撞上</summary>
    [JsonIgnore]
    public string Key => $"{MaterialId}:{(Hash.Length > 0 ? Hash : Paragraph)}";
}

/// <summary>用户补的一句话。要求和限制留在方向上，往下拆的继承，做成作品时写进交代；创意只用一次，不留下</summary>
public class EmergenceNote
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string Kind { get; set; } = EmergenceNoteKind.Must;
    public string Text { get; set; } = string.Empty;
}

public static class EmergenceNoteKind
{
    public const string Must = "must";
    public const string Limit = "limit";
    public const string Idea = "idea";

    public static bool IsKnown(string? kind) => kind is Must or Limit or Idea;
    /// <summary>会留在方向上的</summary>
    public static bool IsKept(string? kind) => kind is Must or Limit;
    public static string Label(string? kind) => kind switch { Must => "要求", Limit => "限制", Idea => "创意", _ => "补一句" };
}

/// <summary>
/// 一次涌现圈定的一份材料。知识库文章只记身份，正文每次重新读、重新核对权限；
/// 上传的文本没有别的出处，正文存在这里。
/// </summary>
public class EmergenceMaterial
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string TreeId { get; set; } = string.Empty;
    public string OwnerId { get; set; } = string.Empty;
    public string Kind { get; set; } = EmergenceMaterialKind.Document;
    public string Title { get; set; } = string.Empty;
    public string? StoreId { get; set; }
    public string? StoreName { get; set; }
    public string? EntryId { get; set; }
    /// <summary>只有上传的文本才有</summary>
    [JsonIgnore]
    public string? Body { get; set; }
    /// <summary>圈定的先后。材料颜色和编号都按它排，移除前面的不影响后面的编号身份（身份是 Id）</summary>
    public int Order { get; set; }
    /// <summary>移出范围但讨论里引用过：不再读给模型，旧引用仍能核对权限、点开原文</summary>
    public DateTime? RemovedAt { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

public static class EmergenceMaterialKind
{
    public const string Document = "document";
    public const string Upload = "upload";
    /// <summary>系统能力：不落库，由 InjectSystemCapabilities 决定在不在范围里</summary>
    public const string System = "system";
    /// <summary>旧涌现树的种子全文：不落库，从 SeedContent 读</summary>
    public const string Seed = "seed";

    public const string SystemId = "system";
    public const string SeedId = "seed";
}

/// <summary>讨论里的一条。回答里的 [1] 对应 Refs 的第 1 条</summary>
public class EmergenceMessage
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string TreeId { get; set; } = string.Empty;
    public string OwnerId { get; set; } = string.Empty;
    public string Role { get; set; } = EmergenceMessageRole.User;
    public string Text { get; set; } = string.Empty;
    public List<EmergenceRef> Refs { get; set; } = new();
    public string? RunId { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

public static class EmergenceMessageRole
{
    public const string User = "user";
    public const string Assistant = "assistant";
}

/// <summary>一次生成。在服务端跑，离开页面不中断，回来按同一个 Id 接着看</summary>
public class EmergenceRun : ITaskAuthorizedRun
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string TreeId { get; set; } = string.Empty;
    public string OwnerId { get; set; } = string.Empty;
    public string Kind { get; set; } = EmergenceRunKind.Discuss;
    public string Status { get; set; } = RunStatuses.Queued;

    /// <summary>read / think / origin / spread</summary>
    public string Phase { get; set; } = EmergenceRunPhase.Read;

    // ── 输入，创建时冻结 ──
    /// <summary>提问原文，或用户说的一句话</summary>
    public string? Prompt { get; set; }
    /// <summary>这句话是要求、限制还是创意</summary>
    public string? PromptKind { get; set; }
    /// <summary>往下想的那个节点</summary>
    public string? NodeId { get; set; }
    /// <summary>追问时用的是哪一张论点</summary>
    public string? LensId { get; set; }

    /// <summary>追问时用的是哪一整副</summary>
    public string? Deck { get; set; }

    /// <summary>从「好想法」袋子里挑出来、要接成一件的那几条。空的就是按相邻两两接</summary>
    public List<string> NodeIds { get; set; } = new();

    /// <summary>用户在选择台上留下的原文</summary>
    public List<EmergenceRef> Picked { get; set; } = new();

    // ── 过程，给页面看 ──
    /// <summary>回答写到哪了（讨论），编号已换成 [n]</summary>
    public string LiveText { get; set; } = string.Empty;
    /// <summary>正在写的这一条的标题和说明，还没写完</summary>
    public string? DraftTitle { get; set; }
    public string? DraftDescription { get; set; }
    /// <summary>追问时，正在用的那张论点叫什么。还在挑的时候是空</summary>
    public string? Asking { get; set; }

    /// <summary>模型思考的最后一小段</summary>
    public string? ThinkingTail { get; set; }
    /// <summary>这次打算长几条，已经落了几条</summary>
    public int Expected { get; set; }
    public int Landed { get; set; }
    /// <summary>这次实际用的模型和平台，网关告诉我们的，只用来显示</summary>
    public string? ResolvedModel { get; set; }
    public string? ResolvedPlatform { get; set; }
    /// <summary>同类生成最近的用时中位数。没有记录就是空，不猜</summary>
    public int? EstimateSeconds { get; set; }
    /// <summary>每改一次加一，页面据此知道有没有新东西</summary>
    public long Revision { get; set; }

    // ── 结果 ──
    /// <summary>给用户看的一句话：失败原因和怎么办，或完成但有缺口</summary>
    public string? Notice { get; set; }

    [JsonIgnore]
    public string? TaskPermitId { get; set; }
    /// <summary>只有同一次部署的执行器能领，见 DeploymentScope</summary>
    [JsonIgnore]
    public string? DeploymentSlug { get; set; }
    [JsonIgnore]
    public DateTime HeartbeatAt { get; set; } = DateTime.UtcNow;

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? StartedAt { get; set; }
    public DateTime? EndedAt { get; set; }
}

public static class EmergenceRunKind
{
    /// <summary>围绕材料提问</summary>
    public const string Discuss = "discuss";
    /// <summary>涌现出原点和三个方向</summary>
    public const string Launch = "launch";
    /// <summary>对一条继续往下想</summary>
    public const string Explore = "explore";
    /// <summary>再长一个主方向</summary>
    public const string Root = "root";
    /// <summary>把相邻的方向接起来</summary>
    public const string Combine = "combine";
    /// <summary>放开了想</summary>
    public const string Dream = "dream";
    /// <summary>用论点追问一条方向或目标</summary>
    public const string Probe = "probe";

    public static readonly string[] All = { Discuss, Launch, Explore, Root, Combine, Dream, Probe };
}

public static class EmergenceRunPhase
{
    public const string Read = "read";
    public const string Think = "think";
    public const string Origin = "origin";
    public const string Spread = "spread";
}

/// <summary>
/// 论点：一张牌问一件事。内置的来自公开的标准，不落库；用户自己放进来的跟着人走，换一棵树还在。
/// </summary>
public class EmergenceLens
{
    public string Id { get; set; } = string.Empty;

    [JsonIgnore]
    public string OwnerId { get; set; } = string.Empty;

    /// <summary>哪一副牌</summary>
    public string Deck { get; set; } = string.Empty;

    /// <summary>牌里的小组</summary>
    public string? Part { get; set; }

    public string? Code { get; set; }
    public string Title { get; set; } = string.Empty;
    public string Ask { get; set; } = string.Empty;

    /// <summary>标准或表格里写明的：什么时候不成立、怎么验、靠什么兜住</summary>
    public string? Breaks { get; set; }
    public string? See { get; set; }
    public string? Fix { get; set; }

    public bool Severe { get; set; }
    public string? Source { get; set; }

    /// <summary>用户自己改过的推演类别。没改过是 null，按牌面自动归类</summary>
    [JsonIgnore]
    public List<string>? ChosenKinds { get; set; }

    /// <summary>这张牌属于哪几类推演，第一类决定卡片上播哪种动效。见 <see cref="EmergenceLensKinds"/></summary>
    [MongoDB.Bson.Serialization.Attributes.BsonIgnore]
    public List<string> Kinds => ChosenKinds is { Count: > 0 } ? ChosenKinds : EmergenceLensKinds.Classify(this);

    /// <summary>类别是自动归的，用户还没确认过</summary>
    [MongoDB.Bson.Serialization.Attributes.BsonIgnore]
    public bool KindsGuessed => ChosenKinds is not { Count: > 0 };

    /// <summary>自己放进来的，可以去掉</summary>
    public bool Own => OwnerId.Length > 0;

    [JsonIgnore]
    public int Order { get; set; }

    [JsonIgnore]
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// 一个人置顶的论点，按置顶的先后排。Id 就是这个人的 Id，一人一份；没有这份时用内置的默认几张。
/// </summary>
public class EmergenceLensPins
{
    public string Id { get; set; } = string.Empty;
    public List<string> LensIds { get; set; } = new();
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// 一次追问的结果。同一张论点对同一条方向只有一份：Id 由两者算出来，再问一次就是打开它，不重复调用模型。
/// </summary>
public class EmergenceProbe
{
    public string Id { get; set; } = string.Empty;
    public string TreeId { get; set; } = string.Empty;

    /// <summary>问的是哪一条。问目标时是原点</summary>
    public string NodeId { get; set; } = string.Empty;

    [JsonIgnore]
    public string OwnerId { get; set; } = string.Empty;

    /// <summary>问的时候那张牌的样子</summary>
    public EmergenceLens Lens { get; set; } = new();

    /// <summary>会出什么问题</summary>
    public string Title { get; set; } = string.Empty;
    public string Text { get; set; } = string.Empty;

    /// <summary>怎么看出来</summary>
    public string See { get; set; } = string.Empty;

    /// <summary>怎么加固。点了加固就成为一条要求；之后去掉那条要求，这里仍看得到当时的办法</summary>
    public string Fix { get; set; } = string.Empty;

    [JsonIgnore]
    public List<EmergenceRef> Refs { get; set; } = new();

    public string State { get; set; } = EmergenceProbeState.Open;
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

public static class EmergenceProbeState
{
    public const string Open = "open";
    /// <summary>加固过，办法成了要求</summary>
    public const string Firm = "firm";
    /// <summary>单独长成了一条方向</summary>
    public const string Grown = "grown";
    /// <summary>用户说不算问题。再问一次时重新打开</summary>
    public const string Dropped = "dropped";
    /// <summary>问过，没有问出问题</summary>
    public const string Clear = "clear";
}

/// <summary>
/// 从一条方向做出来的一件作品。这里只存交接的内容和它指向谁，
/// 做到哪一步直接读各自的任务，不另存一份状态。
/// 同一条方向的同一种作品只有一件：Id 由两者算出来，连点两次也只会建一件。
/// </summary>
public class EmergenceWork
{
    public string Id { get; set; } = string.Empty;
    public string TreeId { get; set; } = string.Empty;
    public string NodeId { get; set; } = string.Empty;
    public string OwnerId { get; set; } = string.Empty;
    public string Kind { get; set; } = EmergenceWorkKind.Web;

    // ── 交接内容，交出去那一刻冻结 ──
    public string Title { get; set; } = string.Empty;
    public string Description { get; set; } = string.Empty;
    /// <summary>做什么。只给下一个智能体看</summary>
    public string Task { get; set; } = string.Empty;
    /// <summary>给谁看。只给下一个智能体看</summary>
    public string Audience { get; set; } = string.Empty;
    /// <summary>还不知道什么。只给下一个智能体看</summary>
    public string? Unknown { get; set; }
    /// <summary>一直带着的要求和限制，含从上面继承来的。只给下一个智能体看</summary>
    public List<EmergenceNote> Notes { get; set; } = new();
    /// <summary>可以写进作品的原文</summary>
    public List<EmergenceRef> Refs { get; set; } = new();
    /// <summary>旧方向没有逐段依据，只有一段模型写的说明</summary>
    public string? LegacyGrounding { get; set; }

    // ── 指向谁 ──
    /// <summary>知识条目</summary>
    public string? EntryId { get; set; }
    public string? StoreId { get; set; }
    /// <summary>海报画在哪张画布上</summary>
    public string? WorkspaceId { get; set; }

    // ── 试一次 ──
    /// <summary>要试的几件事和结果。写过任何一件以后就不再跟着方向变</summary>
    public List<EmergenceTrialRow> Rows { get; set; } = new();
    /// <summary>什么时候写回方向的。写回以后不再改</summary>
    public DateTime? SettledAt { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

public static class EmergenceWorkKind
{
    public const string Knowledge = "knowledge";
    public const string Web = "web";
    /// <summary>短片，快速创作来做</summary>
    public const string Video = "video";
    /// <summary>演示。做它的页面已经下线，只认以前做好的，不再新做</summary>
    public const string Deck = "deck";
    /// <summary>海报，视觉创作来做</summary>
    public const string Poster = "poster";
    /// <summary>方案，送产品评审</summary>
    public const string Plan = "plan";
    /// <summary>找人试一次，结果写回方向</summary>
    public const string Trial = "trial";

    /// <summary>现在能做的几种</summary>
    public static bool CanMake(string? kind) => kind is Knowledge or Web or Video or Poster or Plan or Trial;
}

/// <summary>要找人试的一件事</summary>
public class EmergenceTrialRow
{
    public string Id { get; set; } = string.Empty;
    /// <summary>靠不住的是什么</summary>
    public string Ask { get; set; } = string.Empty;
    /// <summary>怎么试</summary>
    public string How { get; set; } = string.Empty;
    /// <summary>从哪来：要先弄清、哪个论点、给谁看</summary>
    public string From { get; set; } = string.Empty;
    /// <summary>没问题、有问题，没试是空</summary>
    public bool? Held { get; set; }
    /// <summary>一句话：试出来怎样，或者弄清的答案是什么。写回以后成为限制或要求</summary>
    public string? Finding { get; set; }

    /// <summary>结果里要带上这句话：有问题的，和要先弄清而弄清了的</summary>
    [JsonIgnore]
    public bool NeedsFinding => Held == false || (Held == true && Id == UnknownId);
    public const string UnknownId = "unknown";
    /// <summary>写了并且用得上的那句话</summary>
    [JsonIgnore]
    public string? Found => NeedsFinding && !string.IsNullOrWhiteSpace(Finding) ? Finding.Trim() : null;
    /// <summary>还没写完：没选结果，或者该写的一句没写</summary>
    [JsonIgnore]
    public bool Open => Held == null || (NeedsFinding && Found == null);
}
