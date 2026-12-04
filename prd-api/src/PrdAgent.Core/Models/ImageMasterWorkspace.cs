using System.Text.Json.Serialization;
using PrdAgent.Core.Attributes;

namespace PrdAgent.Core.Models;

/// <summary>
/// 视觉创作 Workspace（用于"视觉创作 Agent"项目列表）。
/// - workspaceId 是该业务域稳定主键，用于替代易漂移的 sessionId。
/// - 支持最小共享：owner 或 member 可访问。
/// </summary>
[AppOwnership(AppNames.VisualAgent, AppNames.VisualAgentDisplay, IsPrimary = true)]
public class ImageMasterWorkspace
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    /// <summary>创建者（OWNER，ADMIN userId）</summary>
    public string OwnerUserId { get; set; } = string.Empty;

    public string Title { get; set; } = "未命名";

    /// <summary>共享成员（ADMIN userId 列表）</summary>
    public List<string> MemberUserIds { get; set; } = new();

    /// <summary>列表封面（可选）：引用 ImageAsset.Id</summary>
    public string? CoverAssetId { get; set; }

    /// <summary>
    /// 列表封面拼贴（可选）：引用 ImageAsset.Id 列表（最多建议 6 张；前端可取前 4 张拼贴）。
    /// - 不会因编辑实时变化而变化（避免无意义刷新）
    /// - 仅在显式 refresh 时更新
    /// </summary>
    public List<string> CoverAssetIds { get; set; } = new();

    /// <summary>画布指纹（payloadJson 的稳定 hash；用于判断“画布是否真的变化”）</summary>
    public string? CanvasHash { get; set; }

    /// <summary>资产集合指纹（发生上传/删除等变化时刷新；无需扫描全量资产）</summary>
    public string? AssetsHash { get; set; }

    /// <summary>
    /// 内容指纹（CanvasHash + AssetsHash 的组合 hash）
    /// - 编辑只更新该值，不直接篡改封面
    /// </summary>
    public string? ContentHash { get; set; }

    /// <summary>封面指纹：该封面拼贴对应的 ContentHash（用于判断封面是否过期）</summary>
    public string? CoverHash { get; set; }

    public DateTime? CoverUpdatedAt { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;

    public DateTime? LastOpenedAt { get; set; }

    /// <summary>
    /// 视口偏好（按 ADMIN userId 存储）：用于保存"缩放比例/画布视角"等 UI 状态。
    /// - 注意：这是用户 UI 偏好，不应影响 workspace 的 UpdatedAt（避免列表排序抖动）。
    /// - 该字段不应直接下发给前端（会泄露共享成员的 UI 偏好）；由接口按当前登录用户挑选并返回。
    /// </summary>
    [JsonIgnore]
    public Dictionary<string, ImageMasterViewport> ViewportByUserId { get; set; } = new();

    /// <summary>场景类型：image-gen(原图片生成) | article-illustration(文章配图) | other(其他)</summary>
    public string ScenarioType { get; set; } = "image-gen";

    /// <summary>文章配图场景专用：用户选择的系统提示词 ID（持久化，刷新后可恢复）</summary>
    public string? SelectedPromptId { get; set; }

    /// <summary>文章配图场景专用：原始文章内容(Markdown)</summary>
    public string? ArticleContent { get; set; }

    /// <summary>文章配图场景专用：LLM 生成的带配图标记的文章内容</summary>
    public string? ArticleContentWithMarkers { get; set; }

    /// <summary>
    /// 文章配图场景专用：服务端工作流状态（前后端一致性的唯一来源）
    /// </summary>
    public ArticleIllustrationWorkflow? ArticleWorkflow { get; set; }

    /// <summary>
    /// 文章配图场景专用：工作流历史快照（仅用于 debug/审计，不下发给前端）
    /// </summary>
    [JsonIgnore]
    public List<ArticleIllustrationWorkflow> ArticleWorkflowHistory { get; set; } = new();

    /// <summary>文件夹名称（用于分组显示，相同名称的 workspace 归为一组）</summary>
    public string? FolderName { get; set; }

    /// <summary>风格统一提示词：若设置，生图时自动拼接到用户 prompt 后面，确保 workspace 内风格一致</summary>
    public string? StylePrompt { get; set; }

    /// <summary>是否公开到作品广场（文学创作投稿 = 公开 workspace）</summary>
    public bool IsPublic { get; set; }

    /// <summary>
    /// 禁止生成完成后自动投稿。MCP 创建的工作区默认开启，避免网页端的全局自动投稿偏好
    /// 越过工作区的私有意图；用户仍可在界面中明确点击“投稿当前”进行公开。
    /// </summary>
    public bool SuppressAutoSubmit { get; set; }

    /// <summary>
    /// 开放接口建稿时请求载荷的指纹（标题 / 正文 / 带标记正文 / 文件夹）。
    /// 同一个 clientRequestId 带着不同内容再来时据此回冲突，而不是悄悄把旧文章当成新建结果返回。
    /// 网页建的工作区与存量数据为 null，不参与比对。
    /// </summary>
    public string? CreateRequestFingerprint { get; set; }

    /// <summary>
    /// 这篇文章上次**明确指定**过的配图风格 / 水印 / 尺寸（智能体经开放接口传入时记下）。
    /// 之后生图不再传时沿用它，而不是退回账号默认：用户说「重画一张」，预期当然是原来那套。
    /// 从没指定过为 null，此时用账号默认。
    /// </summary>
    public LiteraryIllustrationPrefs? IllustrationPrefs { get; set; }

    /// <summary>首次公开时间</summary>
    public DateTime? PublishedAt { get; set; }

    /// <summary>从涌现的一条方向带来的海报。复制出来的画布不带它</summary>
    [MongoDB.Bson.Serialization.Attributes.BsonIgnoreIfNull]
    public string? EmergenceWorkId { get; set; }
}

/// <summary>一篇文学文章记住的配图选择。值与生图接口的参数同形：风格 / 水印存配置 ID（或 none），尺寸存宽x高。</summary>
public class LiteraryIllustrationPrefs
{
    public string? StyleId { get; set; }
    public string? WatermarkId { get; set; }
    public string? Size { get; set; }
    public string? SizeAspectRatio { get; set; }
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}
