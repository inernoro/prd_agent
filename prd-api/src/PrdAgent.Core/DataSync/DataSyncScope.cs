using System.Linq;
using MongoDB.Bson;

namespace PrdAgent.Core.DataSync;

/// <summary>
/// 跨 MAP 实例数据同步的导出白名单 —— 唯一数据源。
///
/// 为什么是白名单而不是黑名单：黑名单下，日后新增一个装凭据的集合会被**默认导出**，
/// 而且没有任何东西会报错。白名单反过来——新集合不在名单里就同步不到，最坏是漏，
/// 不会是泄。代价是新集合必须来这里登记一次，这个代价由 DataSyncScopeCoverageTests
/// 强制：MongoDbContext 里注册的每一个集合，必须要么在某个分组里，要么在
/// Excluded 里写明不导出的理由，二者缺一 CI 变红。
///
/// RedactFields 在**源站出口处**清空，不是到目标站再删。出口清空才是硬保证：
/// 中间任何一段（网络传输、目标站日志、失败重试的临时文件）都不会碰到密文。
/// 被清空的字段由操作者在目标站手工补填，同步页会列出「待补」清单。
/// </summary>
public sealed record DataSyncCollection(string Name, IReadOnlyList<string> RedactFields)
{
    /// <summary>
    /// 目标站本地的执行历史，同步不许碰。
    ///
    /// 和 RedactFields 是两回事：脱敏是「源站的值不能出门」，这里是「目标站的值不能被替换」。
    /// 典型是一次性迁移标记——它记的是「这台机器上跑过哪些迁移」，把源站那份搬过来会让
    /// 目标站要么跳过它其实还没跑的迁移，要么重跑一个管理员已经手工回退过的迁移。
    ///
    /// 清空也不行：清成空的等于「什么都没跑过」，下次启动全部重跑，破坏力和照搬一样。
    /// 所以做法是两头都躲开——出口处**整个字段删掉**（不留空值，免得被误读成待补），
    /// 覆盖写入时再把目标站原有的那份接回文档上。
    /// </summary>
    public IReadOnlyList<string> PreserveFields { get; init; } = System.Array.Empty<string>();

    /// <summary>
    /// 覆盖写入时要从目标站原文档接回来的字段 = PreserveFields ∪ RedactFields。
    ///
    /// 为什么脱敏字段也要接回来：脱敏说的是「**源站的**值不能出门」，它从来不是
    /// 「把**目标站的**值抹掉」的指令。但覆盖写是整份替换，源站送来的那份在脱敏字段上
    /// 是空的——照原样写下去，目标站自己原本好好的值就被这个空值顶掉了。
    ///
    /// 后果按字段性质分两种，第二种更糟：
    /// - 凭据类（ApiKeyEncrypted / SyncToken …）：目标站本来能用的密钥被清空，
    ///   相关集成静默失效，而管理员看到的「待补清单」还会把它列成本来就该补的。
    /// - 策略类（PasswordLoginDisabled …）：清空等于回到默认值，而默认值往往是**放开**的。
    ///   目标站特意关掉的口令登录会被一次同步悄悄打开，同一批还带着 users 的口令散列。
    ///   这一类是 fail-open，不是 fail-safe。
    ///
    /// 所以判据统一成：**只要这个字段的值不该由源站决定，覆盖时就用目标站自己的那份**。
    /// 出口清空（不让源站的值出门）和入口接回（不让目标站的值被清掉）是同一件事的两头，
    /// 少做任何一头都会静默改变目标站的状态。
    /// </summary>
    public IReadOnlyList<string> FieldsCarriedFromTarget =>
        PreserveFields
            .Concat(RedactFields)
            .Concat(RedactFields.SelectMany(CompanionFieldsOf))
            .Distinct(System.StringComparer.Ordinal)
            .ToArray();

    /// <summary>
    /// 判一个脱敏字段该不该从目标站接回来。
    ///
    /// 这个判据我改了三轮才对，把弯路记在这里省得下一个人再走一遍：
    ///
    /// 1. 「脱敏 ∪ 保留」全部接回 —— **太宽**。脱敏是可以被授权豁免的：源站管理员勾了
    ///    「连登录凭据一起搬」，送来的是真散列，照样接回等于把授权页刚承诺的事取消掉。
    /// 2. 「脱敏 ∩ 源站这页报了清空」才接回 —— **太窄**。源站那份本来就是空的时候，
    ///    脱敏器没有东西可清，也就不会把它记进 clearedFields；于是目标站一份能用的
    ///    凭据被这个空值顶掉，而且因为没进 clearedFields，待补清单也不会提醒。
    /// 3. 现在这条：**看送来的值本身是不是空的**。空就接回，非空就让它落地。
    ///
    /// 第三条对的原因是它不依赖源站的自报——无论对方是脱敏了、本来就没配、还是
    /// 版本旧了根本不报 clearedFields，只要送来的是空的，就绝不拿它去顶目标站的值。
    /// 而真送了值就说明那是被批准搬运的，照收。
    ///
    /// 已知边界：源站管理员**故意**清空一个凭据、并希望目标站也跟着清空，这条路走不通
    /// （会被判成「别拿空的顶掉」）。取这个方向是因为两种误判的代价不对等：少清一次
    /// 顶多是目标站留着一个旧凭据，多清一次是把一个正在用的集成静默打哑。
    /// </summary>
    /// <summary>
    /// 跟着某个脱敏字段一起接回的「陪嫁字段」。
    ///
    /// 目前只有一对：接回目标站原有的 <c>PasswordHash</c> 时，必须连同它的
    /// <c>MustResetPassword</c> 一起接回。源站在不带凭据同步时会给每个导出用户打上
    /// 「必须重设密码」——那个标志是对**散列被清空**这件事的说明。可覆盖写这一侧
    /// 已经把目标站原有的可用散列接回来了，标志却还留着源站那份 true，于是一批
    /// 密码明明还能用的人下次登录被推进首登重设流程，而他们根本没有需要重设的理由。
    ///
    /// 两个字段描述的是同一件事的两面，必须同进同出。
    /// </summary>
    public static IReadOnlyList<string> CompanionFieldsOf(string field) =>
        string.Equals(field, "PasswordHash", System.StringComparison.Ordinal)
            ? new[] { "MustResetPassword" }
            : System.Array.Empty<string>();

    public static bool ShouldCarryRedactedValue(BsonValue? incoming) =>
        incoming is null
        || incoming.IsBsonNull
        || (incoming.IsString && incoming.AsString.Length == 0);

    /// <summary>
    /// 覆盖写时要从目标站查回来的字段集合（投影用的超集）。
    /// 具体某一条要不要真的接回，逐字段走 <see cref="ShouldCarryRedactedValue"/>。
    /// </summary>
}

public sealed record DataSyncGroup(string Key, string Label, IReadOnlyList<DataSyncCollection> Collections);

public static class DataSyncScope
{
    /// <summary>可导出的分组。同意页按分组勾选，默认全选。</summary>
    public static readonly IReadOnlyList<DataSyncGroup> Groups = new[]
    {
        new DataSyncGroup("users", "账号与组织", new[]
        {
            new DataSyncCollection("default_nav_config", System.Array.Empty<string>()),
            new DataSyncCollection("groupmembers", System.Array.Empty<string>()),
            new DataSyncCollection("groups", new[] { "InviteCode" }),
            new DataSyncCollection("home_recent_opens", System.Array.Empty<string>()),
            new DataSyncCollection("report_team_members", System.Array.Empty<string>()),
            new DataSyncCollection("report_teams", System.Array.Empty<string>()),
            new DataSyncCollection("system_roles", System.Array.Empty<string>()),
            new DataSyncCollection("team_members", System.Array.Empty<string>()),
            new DataSyncCollection("teams", new[] { "InviteCode" }),
            new DataSyncCollection("user_collections", System.Array.Empty<string>()),
            new DataSyncCollection("user_preferences", System.Array.Empty<string>()),
            new DataSyncCollection("user_report_template_preferences", System.Array.Empty<string>()),
            new DataSyncCollection("users", new[] { "PasswordHash", "NotificationIdentityProtected" })
            {
                // 主身份和备用身份必须成组保留，不能把来源站手机号接到本站星球 ID。
                PreserveFields = new[]
                {
                    "MiduoSsoSubjectType", "MiduoSsoSubjectHash", "MiduoSsoSubjectMasked",
                    "MiduoSsoDisplayNameSnapshot", "MiduoSsoBoundAt", "MiduoSsoUserIdHash",
                    "EmergencyPasswordIdentity", "EmergencyPasswordUntil",
                    "EmergencyPasswordUses", "EmergencyPasswordGeneration", "EmergencyPasswordHistory"
                },
            },
        }),
        new DataSyncGroup("llm-config", "平台与模型配置", new[]
        {
            new DataSyncCollection("admin_prompt_overrides", System.Array.Empty<string>()),
            new DataSyncCollection("appsettings", new[] { "MiduoSsoAppSecret", "ConsoleSsoClientSecret", "DataSyncProviderEnabled", "DataSyncAllowedConsumerOrigins", "ConsoleSsoAllowedRedirectOrigins", "MiduoSsoRedirectUri", "PasswordLoginDisabled" })
            {
                // 这台机器自己的账，不是配置：
                // - CompletedOneTimeMigrations：权限一次性迁移的执行历史。
                // - MapInstanceId：本实例的稳定标识，配对协议靠它认「你是哪台」。
                //   它必须**保留**而不是清空——清成空的下次启动会重新生成一个新 ID，
                //   而已经配好对的邻居仍然按旧 ID 找本站，X-Peer-Node 认不出来，配对断掉。
                //   「源站的值不能出门」由 StripTargetLocal 删字段保证，与清空同样有效。
                PreserveFields = new[]
                {
                    "CompletedOneTimeMigrations", "MapInstanceId",
                    // 以下是目标站自己的策略，不由源站决定，所以放进「永远接回」而不是
                    // 只靠脱敏。只靠脱敏的话，判据要看源站报没报清空——而这几项一旦被
                    // 顶掉，后果是目标站的安全姿态被静默改变，其中口令登录开关是
                    // fail-open（清空即回到「放开」）。这类事不能取决于源站说了什么。
                    "PasswordLoginDisabled",
                    "DataSyncProviderEnabled",
                    "DataSyncAllowedConsumerOrigins",
                    // SSO 配置必须**整组**留在目标站，不能只留密钥和回调、
                    // 而让开关与客户端标识跟着源站走。混着来会拼出一份两边都不成立的
                    // 配置：目标站留着自己的 secret 和白名单，却收到源站的 clientId
                    // ——本来能用的登录当场坏掉；反过来源站开着的开关会把目标站一份
                    // 半拼半凑的配置直接点亮。这一组的每个字段都只描述「本站怎么接 SSO」，
                    // 没有一个是该跨站搬运的内容。
                    "MiduoSsoEnabled",
                    "MiduoSsoBaseUrl",
                    "MiduoSsoAppCode",
                    "MiduoSsoAppSecret",
                    "MiduoSsoRedirectUri",
                    "MiduoSsoLabel",
                    "MiduoSsoSubjectType",
                    "ConsoleSsoProviderEnabled",
                    "ConsoleSsoClientId",
                    "ConsoleSsoClientSecret",
                    "ConsoleSsoAllowedRedirectOrigins",
                },
            },
            new DataSyncCollection("arena_groups", System.Array.Empty<string>()),
            new DataSyncCollection("arena_slots", System.Array.Empty<string>()),
            new DataSyncCollection("image_gen_size_caps", System.Array.Empty<string>()),
            new DataSyncCollection("llm_app_callers", System.Array.Empty<string>()),
            new DataSyncCollection("llmconfigs", new[] { "ApiKeyEncrypted" }),
            new DataSyncCollection("llmmodels", new[] { "ApiKeyEncrypted" }),
            new DataSyncCollection("llmplatforms", new[] { "ApiKeyEncrypted" }),
            new DataSyncCollection("model_groups", System.Array.Empty<string>()),
            new DataSyncCollection("model_lab_groups", System.Array.Empty<string>()),
            new DataSyncCollection("model_lab_model_sets", System.Array.Empty<string>()),
            new DataSyncCollection("model_scheduler_config", System.Array.Empty<string>()),
            // 机器人配置属于本站；连同启停标志整体保留，避免跨站导入意外投递。
            new DataSyncCollection("product_agent_settings", new[] { "ClaimWebhook", "ScheduledNotificationDebugWebhook", "ScheduledNotificationGroups" }),
            new DataSyncCollection("reference_image_configs", System.Array.Empty<string>()),
            new DataSyncCollection("routing_rules", System.Array.Empty<string>()),
            new DataSyncCollection("shortcut_templates", System.Array.Empty<string>()),
            new DataSyncCollection("systemprompts", System.Array.Empty<string>()),
            new DataSyncCollection("watermark_configs", System.Array.Empty<string>()),
            new DataSyncCollection("watermark_font_assets", System.Array.Empty<string>()),
        }),
        new DataSyncGroup("defect", "缺陷管理", new[]
        {
            new DataSyncCollection("defect_fix_reports", new[] { "ShareToken" }),
            new DataSyncCollection("defect_folders", System.Array.Empty<string>()),
            new DataSyncCollection("defect_messages", System.Array.Empty<string>()),
            new DataSyncCollection("defect_projects", System.Array.Empty<string>()),
            new DataSyncCollection("defect_reports", System.Array.Empty<string>()),
            new DataSyncCollection("defect_resolution_traces", new[] { "ShareToken" }),
            new DataSyncCollection("defect_templates", System.Array.Empty<string>()),
            new DataSyncCollection("defect_webhook_configs", new[] { "WebhookUrl" }),
        }),
        new DataSyncGroup("knowledge", "知识库与文档", new[]
        {
            new DataSyncCollection("document_entries", System.Array.Empty<string>()),
            new DataSyncCollection("document_entry_versions", System.Array.Empty<string>()),
            new DataSyncCollection("document_inline_comments", System.Array.Empty<string>()),
            new DataSyncCollection("document_store_conversations", System.Array.Empty<string>()),
            new DataSyncCollection("document_store_favorites", System.Array.Empty<string>()),
            new DataSyncCollection("document_store_likes", System.Array.Empty<string>()),
            new DataSyncCollection("document_store_sync_links", new[] { "RemoteToken" }),
            new DataSyncCollection("document_stores", new[] { "SyncToken", "TrashLeaseToken", "TrashLeaseUntil" }),
            new DataSyncCollection("documents", System.Array.Empty<string>()),
            new DataSyncCollection("knowledge_base_drafts", System.Array.Empty<string>()),
            new DataSyncCollection("prdcomments", System.Array.Empty<string>()),
        }),
        new DataSyncGroup("report", "周报与团队", new[]
        {
            new DataSyncCollection("report_comments", System.Array.Empty<string>()),
            new DataSyncCollection("report_commits", System.Array.Empty<string>()),
            new DataSyncCollection("report_data_sources", new[] { "EncryptedAccessToken" }),
            new DataSyncCollection("report_likes", System.Array.Empty<string>()),
            new DataSyncCollection("report_monthly_reports", System.Array.Empty<string>()),
            new DataSyncCollection("report_personal_sources", new[] { "EncryptedToken" }),
            new DataSyncCollection("report_team_summaries", System.Array.Empty<string>()),
            new DataSyncCollection("report_templates", System.Array.Empty<string>()),
            new DataSyncCollection("report_webhook_configs", new[] { "WebhookUrl" }),
            new DataSyncCollection("report_weekly_reports", System.Array.Empty<string>()),
        }),
        new DataSyncGroup("pm", "项目管理", new[]
        {
            new DataSyncCollection("active_task_entries", System.Array.Empty<string>()),
            new DataSyncCollection("active_task_suggestions", System.Array.Empty<string>()),
            new DataSyncCollection("pm_briefings", new[] { "ShareToken" }),
            new DataSyncCollection("pm_decisions", System.Array.Empty<string>()),
            new DataSyncCollection("pm_goal_checkins", System.Array.Empty<string>()),
            new DataSyncCollection("pm_goal_cycles", System.Array.Empty<string>()),
            new DataSyncCollection("pm_goals", System.Array.Empty<string>()),
            new DataSyncCollection("pm_knowledge_files", System.Array.Empty<string>()),
            new DataSyncCollection("pm_meetings", System.Array.Empty<string>()),
            new DataSyncCollection("pm_milestones", System.Array.Empty<string>()),
            new DataSyncCollection("pm_projects", System.Array.Empty<string>()),
            new DataSyncCollection("pm_reward_configs", System.Array.Empty<string>()),
            new DataSyncCollection("pm_risks", System.Array.Empty<string>()),
            new DataSyncCollection("pm_tasks", System.Array.Empty<string>()),
            new DataSyncCollection("pm_weekly_reports", System.Array.Empty<string>()),
        }),
        new DataSyncGroup("product", "产品与需求", new[]
        {
            new DataSyncCollection("contentgaps", System.Array.Empty<string>()),
            new DataSyncCollection("feature_versions", System.Array.Empty<string>()),
            new DataSyncCollection("features", System.Array.Empty<string>()),
            new DataSyncCollection("product_categories", System.Array.Empty<string>()),
            new DataSyncCollection("product_desc_templates", System.Array.Empty<string>()),
            new DataSyncCollection("product_form_templates", System.Array.Empty<string>()),
            new DataSyncCollection("product_grade_options", System.Array.Empty<string>()),
            new DataSyncCollection("product_initiations", new[] { "ClaimNotification" }),
            new DataSyncCollection("product_item_summaries", System.Array.Empty<string>()),
            new DataSyncCollection("product_releases", new[] { "ClaimNotification" }),
            new DataSyncCollection("product_rules", System.Array.Empty<string>()),
            new DataSyncCollection("product_structure_nodes", System.Array.Empty<string>()),
            new DataSyncCollection("product_terms", System.Array.Empty<string>()),
            new DataSyncCollection("product_version_workflow_snapshots", System.Array.Empty<string>()),
            new DataSyncCollection("product_versions", System.Array.Empty<string>()),
            new DataSyncCollection("product_workflow_definitions", System.Array.Empty<string>()),
            new DataSyncCollection("products", System.Array.Empty<string>()),
            new DataSyncCollection("requirement_types", System.Array.Empty<string>()),
            new DataSyncCollection("requirements", System.Array.Empty<string>()),
            new DataSyncCollection("version_upgrade_requests", System.Array.Empty<string>()),
        }),
        new DataSyncGroup("review", "评审与投稿", new[]
        {
            new DataSyncCollection("arena_battles", System.Array.Empty<string>()),
            new DataSyncCollection("pr_review_items", System.Array.Empty<string>()),
            new DataSyncCollection("review_appeals", System.Array.Empty<string>()),
            new DataSyncCollection("review_dimension_configs", System.Array.Empty<string>()),
            new DataSyncCollection("review_results", System.Array.Empty<string>()),
            new DataSyncCollection("review_submissions", System.Array.Empty<string>()),
            new DataSyncCollection("review_webhook_configs", new[] { "WebhookUrl" }),
            new DataSyncCollection("submission_likes", System.Array.Empty<string>()),
            new DataSyncCollection("submissions", System.Array.Empty<string>()),
            new DataSyncCollection("version_registration_sequences", System.Array.Empty<string>()),
            new DataSyncCollection("version_registration_snapshots", System.Array.Empty<string>()),
            new DataSyncCollection("version_registrations", System.Array.Empty<string>()),
            new DataSyncCollection("version_registry_applications", System.Array.Empty<string>()),
            new DataSyncCollection("version_registry_systems", System.Array.Empty<string>()),
        }),
        new DataSyncGroup("creation", "创作与素材", new[]
        {
            new DataSyncCollection("asset_registry", System.Array.Empty<string>()),
            new DataSyncCollection("attachments", System.Array.Empty<string>()),
            new DataSyncCollection("desktop_asset_skins", System.Array.Empty<string>()),
            new DataSyncCollection("desktop_assets", System.Array.Empty<string>()),
            new DataSyncCollection("homepage_assets", System.Array.Empty<string>()),
            new DataSyncCollection("image_assets", System.Array.Empty<string>()),
            new DataSyncCollection("image_master_canvases", System.Array.Empty<string>()),
            new DataSyncCollection("image_master_workspaces", System.Array.Empty<string>()),
            new DataSyncCollection("literary_agent_configs", System.Array.Empty<string>()),
            new DataSyncCollection("literary_prompts", System.Array.Empty<string>()),
            new DataSyncCollection("transcript_templates", System.Array.Empty<string>()),
            new DataSyncCollection("transcript_workspaces", System.Array.Empty<string>()),
            new DataSyncCollection("video_projects", System.Array.Empty<string>()),
        }),
        new DataSyncGroup("hosting", "网页托管", new[]
        {
            // 网页生成设置（风格预设、三段提示词、默认执行器）：团队级配置，没有任何凭据字段。
            new DataSyncCollection("design_generation_settings", System.Array.Empty<string>()),
            new DataSyncCollection("hosted_site_comments", new[] { "ShareToken" }),
            // HostedSite 上没有任何令牌字段——分享令牌在 web_page_share_links，那个集合整个不导出。
            // 这里原本登记了一个并不存在的 "Token"，是一次空转的脱敏，由「登记的脱敏字段必须真实存在」查出。
            new DataSyncCollection("hosted_sites", System.Array.Empty<string>()),
            new DataSyncCollection("hosted_site_revisions", System.Array.Empty<string>()),
            // 「我的风格」：用户自己的风格说明与色块，没有凭据字段；归属人随文档一起走。
            new DataSyncCollection("personal_design_styles", System.Array.Empty<string>()),
            new DataSyncCollection("project_route_plans", System.Array.Empty<string>()),
            new DataSyncCollection("project_route_site_specs", System.Array.Empty<string>()),
            new DataSyncCollection("web_folders", System.Array.Empty<string>()),
            new DataSyncCollection("web_page_groups", System.Array.Empty<string>()),
            new DataSyncCollection("hosted_document_groups", System.Array.Empty<string>()),
            // 内容组织可迁移；实际分享凭证仍在被排除的 web_page_share_links 中。
            new DataSyncCollection("hosted_collections", System.Array.Empty<string>()),
        }),
        new DataSyncGroup("channel", "渠道与邮件", new[]
        {
            new DataSyncCollection("channel_identity_mappings", System.Array.Empty<string>()),
            new DataSyncCollection("channel_settings", new[] { "ImapPassword", "SmtpPassword" }),
            new DataSyncCollection("channel_trace_cases", System.Array.Empty<string>()),
            new DataSyncCollection("channel_trace_checklists", System.Array.Empty<string>()),
            new DataSyncCollection("channel_trace_knowledge", System.Array.Empty<string>()),
            new DataSyncCollection("channel_whitelist", System.Array.Empty<string>()),
            new DataSyncCollection("email_classifications", System.Array.Empty<string>()),
            new DataSyncCollection("email_templates", System.Array.Empty<string>()),
            new DataSyncCollection("email_workflows", System.Array.Empty<string>()),
        }),
        new DataSyncGroup("tutorial", "教程与引导", new[]
        {
            // 藏书阁的个人进度：已读书目、一句话心得、结业考成绩。
            // 归到可导出而不是排除，是因为它是**用户自己的学习痕迹**，换实例该跟着人走；
            // 里面没有凭据，也不是派生数据（重新跑一次生不出别人读过哪些书）。
            new DataSyncCollection("bookshelf_progress", System.Array.Empty<string>()),
            new DataSyncCollection("daily_tips", System.Array.Empty<string>()),
            new DataSyncCollection("tutorial_email_assets", System.Array.Empty<string>()),
            new DataSyncCollection("tutorial_email_enrollments", System.Array.Empty<string>()),
            new DataSyncCollection("tutorial_email_sequences", System.Array.Empty<string>()),
            new DataSyncCollection("tutorial_email_templates", System.Array.Empty<string>()),
            new DataSyncCollection("tutorial_link_graphs", System.Array.Empty<string>()),
        }),
        new DataSyncGroup("misc", "其他业务", new[]
        {
            new DataSyncCollection("ai_news_enrichments", System.Array.Empty<string>()),
            new DataSyncCollection("ccas_equipment_assets", System.Array.Empty<string>()),
            new DataSyncCollection("ccas_flow_diagrams", System.Array.Empty<string>()),
            new DataSyncCollection("customer_follow_ups", System.Array.Empty<string>()),
            new DataSyncCollection("customers", System.Array.Empty<string>()),
            new DataSyncCollection("emergence_lens_pins", System.Array.Empty<string>()),
            new DataSyncCollection("emergence_lenses", System.Array.Empty<string>()),
            new DataSyncCollection("emergence_materials", System.Array.Empty<string>()),
            new DataSyncCollection("emergence_messages", System.Array.Empty<string>()),
            new DataSyncCollection("emergence_nodes", System.Array.Empty<string>()),
            new DataSyncCollection("emergence_probes", System.Array.Empty<string>()),
            new DataSyncCollection("emergence_trees", System.Array.Empty<string>()),
            new DataSyncCollection("emergence_works", System.Array.Empty<string>()),
            new DataSyncCollection("marketing_consult_reports", new[] { "ShareToken" }),
            new DataSyncCollection("marketplace_skill_picks", System.Array.Empty<string>()),
            new DataSyncCollection("marketplace_skills", System.Array.Empty<string>()),
            new DataSyncCollection("messages", System.Array.Empty<string>()),
            new DataSyncCollection("reprocess_agents", System.Array.Empty<string>()),
            new DataSyncCollection("skills", System.Array.Empty<string>()),
            new DataSyncCollection("task_nodes", System.Array.Empty<string>()),
            new DataSyncCollection("task_trees", System.Array.Empty<string>()),
            new DataSyncCollection("todo_items", System.Array.Empty<string>()),
            new DataSyncCollection("toolbox_items", System.Array.Empty<string>()),
            new DataSyncCollection("workspaces", System.Array.Empty<string>()),
        }),
    };

    /// <summary>
    /// 明确不导出的集合 -> 理由。理由原样展示在同意页的「不会带走」一栏，
    /// 让批准的人看得见边界，而不是只看见一个勾选列表。
    /// </summary>
    public static readonly IReadOnlyDictionary<string, string> Excluded = new Dictionary<string, string>
    {
        ["document_ask_profiles"] = "个人提问记忆和关闭记录仅属于本站当前账号，不随共享知识库同步或导出。",
        ["product_permission_configurations"] = "产品管理权限覆盖快照：绑定本站账号及权限边界，跨实例复制会意外覆盖目标站授权；由目标站MAP管理员单独导入确认",
        ["product_scheduled_notifications"] = "包含本站加密的企微 Webhook 与任务执行状态，跨实例复制可能重复发送通知",
        ["account_data_transfers"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["active_task_absorb_preferences"] = "个人偏好（吸取建议时上次引用了哪几个知识库）：那几个知识库 Id 在目标站根本不存在，复制过去只会让人对着一堆空引用发愣",
        ["active_task_debts"] = "仓库派生数据：正文来自 doc/debt.*.md，目标站自己跑一次同步脚本就有，不需要搬。而且它的 Key 是业务唯一索引、_id 是随机 GUID —— 两个站各自同步过同一份台账时 Key 相同 _id 不同，同步引擎只按 _id 对账、撞业务唯一索引会中止整轮（见 DataSyncApply.IsIdCollision 的注释），搬它等于让跨实例同步在第一条共享债务上失败。归属与状态本就是各站自己的事实（设计上的 SSOT 划分），复制过去只会制造两本账",
        ["active_task_board_settings"] = "本站自己的对外开放开关（匿名看板开不开、给到哪一档粒度、卡住多久升级）。这是每个站点自己该做的决定，复制过去等于替目标站把匿名看板打开了",
        ["activity_logs"] = "日志与埋点：量大且只对源站有意义",
        ["admin_idempotency"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["admin_notifications"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["admin_push_delivery_logs"] = "日志与埋点：量大且只对源站有意义",
        ["admin_push_profiles"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["admin_push_subscriptions"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["agent_api_keys"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["agent_open_endpoints"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["apirequestlogs"] = "日志与埋点：量大且只对源站有意义",
        ["behavior_events"] = "日志与埋点：量大且只对源站有意义",
        ["behavior_insight_states"] = "日志与埋点：量大且只对源站有意义",
        ["book_digests"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["changelog_report_sources"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["changelog_snapshots"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["channel_request_logs"] = "日志与埋点：量大且只对源站有意义",
        ["channel_tasks"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["channel_trace_diagnose_sessions"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["channel_trace_diffs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["chat_agent_events"] = "日志与埋点：量大且只对源站有意义",
        ["chat_agent_messages"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["chat_agent_sessions"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["console_sso_tickets"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["map_login_bindings"] = "MAP 通行密钥和 Google 绑定仅对本站有效，不随用户资料跨实例迁移",
        ["cds_sso_sessions"] = "CDS 委托登录凭据，绑定本部署的站点、签发方和本地会话",
        ["cds_sso_account_bindings"] = "CDS 登录账号绑定仅在当前站点和签发方范围有效，不随跨实例数据同步",
        ["defect_automation_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["design_artifact_runs"] = "运行时会话与审计投影：绑定当前实例的租约、工作区和执行器事实，跨实例复制会制造不可恢复的在途任务",
        ["design_artifact_runs_v2"] = "部署范围内的设计任务：绑定项目、分支、revision 与执行租约，不能跨实例复制",
        ["quick_creation_briefs"] = "部署范围内的私人创作简报：绑定上传者、来源资料及在途对话，不能跨实例复制",
        ["data_sync_grants"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["data_sync_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["defect_share_links"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["desktop_asset_keys"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["document_asset_cleanup_tasks"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["document_embeddings"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["direct_video_job_ownerships"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权——这张表存的是「谁有权看这个视频任务」（OwnerAdminId + JobId + OfferingId，留 7 天），而查状态/取内容的接口只要匹配到一行就放行。和 users 一起搬过去之后，接同一个视频上游的目标站就能拿这些 JobId 读到源站的视频",
        ["document_recording_upload_chunks"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["document_recording_upload_sessions"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["document_store_agent_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["document_store_share_links"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["document_store_view_events"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["document_sync_logs"] = "日志与埋点：量大且只对源站有意义",
        ["external_authorizations"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["github_user_connections"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["group_message_counters"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["hosted_site_deletion_tasks"] = "运行时清理任务：只对源站对象与删除围栏有效，跨实例复制可能误删目标站内容",
        ["reader_questions"] = "作者个人试问，包含私有提问和站内资源引用，不跨实例导出",
        ["hosted_site_ask_messages"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["hosted_site_ask_sessions"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["hosted_site_optimization_sessions"] = "运行时上传与预览会话：包含私有源包引用且会自动过期，跨实例没有意义",
        ["image_gen_run_events"] = "日志与埋点：量大且只对源站有意义",
        ["image_gen_run_items"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["emergence_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["image_gen_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["image_master_messages"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["image_master_sessions"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["inbox_items"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["infra_agent_events"] = "日志与埋点：量大且只对源站有意义",
        ["infra_agent_hook_profiles"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["infra_agent_messages"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["infra_agent_runtime_profiles"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["infra_agent_sessions"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["infra_preview_connections"] = "预览工作区临时授权只属于该预览，严禁跨站点复制凭据",
        ["infra_preview_agent_sessions"] = "预览工作区会话与清理租约只对原站点有效",
        ["infra_connections"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["invitecodes"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["llmrequestlogs"] = "日志与埋点：量大且只对源站有意义",
        ["marketplace_fork_logs"] = "日志与埋点：量大且只对源站有意义",
        ["marketplace_skill_project_usages"] = "项目身份只同意在登记实例展示，使用统计保留在本实例",
        ["marketplace_skill_share_links"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["mcp_call_logs"] = "日志与埋点：智能体经 MCP 调用平台能力的流水，量大且只对源站有意义",
        ["mcp_usage_counters"] = "运行时会话/缓存/派生数据：接入台按日的配额计数，跨实例没有意义，新的一天自然重置",
        ["speech_settings"] = "当前环境的语音能力配置：绑定本网关模型池、Offering与音色资源，跨实例复制会误用目标站上游与额度策略",
        ["speech_presets"] = "用户声音预设：绑定源站环境、能力配置版本与上游音色，目标站须先重新映射并校验资源，不能直接同步",
        ["speech_runs"] = "语音任务与私有音频资产关联：包含源站部署租约、上游执行事实与存储键，跨实例复制无法恢复且可能误认资产归属",
        ["speech_quota_ledgers"] = "源站运行时额度账本：关联当前环境、用户、能力和任务预占释放状态，不能跨实例复制或覆盖目标站额度",
        ["mentions"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["model_exchanges"] = "日志与埋点：量大且只对源站有意义",
        ["model_lab_experiments"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["model_lab_run_items"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["model_lab_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["model_leaderboard_snapshots"] = "外站公开数据的本地缓存：arena.ai 榜单每天重抓一次，搬过去的当天就会被目标站自己的同步覆盖，且带着源站抓取时间会让人误以为是目标站抓的",
        ["model_test_stubs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["open_api_request_logs"] = "日志与埋点：量大且只对源站有意义",
        ["openplatformapps"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["openplatformrequestlogs"] = "日志与埋点：量大且只对源站有意义",
        ["peer_nodes"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["peer_pairing_codes"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["peer_sync_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["pm_audit_logs"] = "日志与埋点：量大且只对源站有意义",
        ["pm_task_activities"] = "日志与埋点：量大且只对源站有意义",
        ["pm_task_work_logs"] = "日志与埋点：量大且只对源站有意义",
        ["product_item_activities"] = "日志与埋点：量大且只对源站有意义",
        ["product_announcement_syncs"] = "本站公告任务队列、租约与月度水位：跨站搬运会抢占或跳过目标站任务，必须由目标站自行初始化",
        ["product_announcements"] = "指定公开站点的公告缓存：可重新增量抓取，不跨站搬运成功水位",
        ["product_workday_calendars"] = "公开法定日历缓存：由目标站按年度验证与刷新，不作为版本业务主数据导出",
        ["profile_avatar_object_cleanup_tasks"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["registered_apps"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["report_daily_logs"] = "日志与埋点：量大且只对源站有意义",
        ["report_share_links"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["report_view_events"] = "日志与埋点：量大且只对源站有意义",
        ["requirement_assessment_items"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["requirement_assessment_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["sessions"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["share_links"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["share_view_logs"] = "日志与埋点：量大且只对源站有意义",
        ["short_link_counters"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["short_links"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["short_video_material_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["site_view_events"] = "日志与埋点：量大且只对源站有意义",
        ["team_activity_logs"] = "日志与埋点：量大且只对源站有意义",
        ["toolbox_messages"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["toolbox_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["toolbox_sessions"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["toolbox_share_links"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["transcript_items"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["transcript_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["upload_artifacts"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["video_export_tasks"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["video_gen_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["video_to_doc_runs"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["web_page_share_links"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["webhook_delivery_logs"] = "日志与埋点：量大且只对源站有意义",
        ["weekly_posters"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["workflow_chat_messages"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["workflow_executions"] = "运行时会话/缓存/派生数据：跨实例没有意义，重新跑一次即可",
        ["workflow_secrets"] = "凭据/票据/分享令牌：跨实例复制等于复制访问权",
        ["deployment_markers"] = "本站自己的运行状态（哪些一次性动作已经做过）。搬过去会把目标站已消费的一次性动作重新武装、或反过来把该做的那次吞掉",
        ["user_shortcuts"] = "TokenHash 上有唯一索引，而脱敏是把它清成同一个空串——多条捷径只有第一条插得进去，其余撞唯一索引被计成「跳过」，整条同步还报成功。何况清掉散列之后这条捷径永远认证不了，搬过去只是一行死数据",
        ["automation_rules"] = "凭据藏在嵌套结构里：webhook 地址与签名密钥在 Actions[] 每个动作上，不在顶层。同 workflows，整个集合不导出",
        ["workflows"] = "凭据藏在嵌套结构里：变量表 Variables[] 里 IsSecret=true 的那些，值就在 DefaultValue 上；触发器还带一份 VariableOverrides。本功能的脱敏只认顶层字段名，认不到它们，所以整个集合不导出",
        ["workflow_schedules"] = "凭据藏在嵌套结构里：VariableOverrides 是运行时变量覆盖，哪些键是密钥要回查所属 workflow 的变量表才知道。同上，整个集合不导出",
    };

    private static readonly Dictionary<string, DataSyncCollection> ByNameIndex =
        Groups.SelectMany(g => g.Collections).ToDictionary(c => c.Name, StringComparer.Ordinal);

    private static readonly Dictionary<string, string> GroupOfIndex =
        Groups.SelectMany(g => g.Collections.Select(c => (c.Name, g.Key)))
              .ToDictionary(x => x.Name, x => x.Key, StringComparer.Ordinal);

    public static IReadOnlyCollection<string> AllExportableCollections => ByNameIndex.Keys;

    /// <summary>集合是否可导出。名字不在白名单里一律 false——包括拼错的名字。</summary>
    public static bool TryResolve(string? collection, out DataSyncCollection resolved)
    {
        resolved = default!;
        if (string.IsNullOrWhiteSpace(collection)) return false;
        return ByNameIndex.TryGetValue(collection!, out resolved!);
    }

    public static string? GroupOf(string collection) =>
        GroupOfIndex.TryGetValue(collection, out var g) ? g : null;

    /// <summary>
    /// 「连登录口令一起给」这个批准条件下，唯一被放行的字段。整条链路上只有这一处
    /// 主动少脱敏，所以它必须只有一个定义点。
    /// </summary>
    public const string CredentialCarryCollection = "users";
    public const string CredentialCarryField = "PasswordHash";

    /// <summary>
    /// 把批准条件落到具体集合上，算出**真正会被清空**的字段。
    ///
    /// 为什么必须是一个函数：清单端点要告诉目标站「这些字段会被清空」，导出端点要照着
    /// 清。两边各算一次的结果是——导出按批准条件放行了 PasswordHash，清单还在照原样
    /// 说它已被清空，目标站管理员于是对着一份与事实相反的对照表点了确认
    /// （predicate-and-wiring-discipline 形状 3：判据分裂后各自漂移）。
    /// </summary>
    public static DataSyncCollection ApplyGrant(DataSyncCollection collection, bool includeCredentials)
    {
        if (!includeCredentials) return collection;
        if (!string.Equals(collection.Name, CredentialCarryCollection, StringComparison.Ordinal)) return collection;
        return collection with
        {
            RedactFields = collection.RedactFields
                .Where(f => !string.Equals(f, CredentialCarryField, StringComparison.Ordinal))
                .ToList(),
        };
    }

    /// <summary>
    /// 把请求方勾选的分组展开成集合清单。不认识的分组 key 直接忽略而不是报错：
    /// 授权是人点出来的，一个过期的 key 不该让整次同步失败；而且忽略**只会缩小
    /// 范围**——展开只从 Groups 取，无从扩大。
    /// </summary>
    public static IReadOnlyList<DataSyncCollection> Expand(IEnumerable<string>? groupKeys)
    {
        var wanted = new HashSet<string>(groupKeys ?? Array.Empty<string>(), StringComparer.Ordinal);
        return Groups.Where(g => wanted.Contains(g.Key))
                     .SelectMany(g => g.Collections)
                     .ToList();
    }
}
