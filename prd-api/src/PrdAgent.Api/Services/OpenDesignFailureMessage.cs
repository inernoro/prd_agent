using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>
/// OpenDesign 远端失败时交给用户的那句话，由这里唯一渲染。
///
/// 此前四个 throw 各自拼字符串，于是三处退化成同一句「请在 CDS 会话日志中查看原因后重试」——
/// 而 CDS 的 agent 会话是内存态，失败后随即销毁，用户点进去只会拿到 session_not_found。
/// 更糟的是原因其实就在手上（Error 事件的 message、会话的 LastError），只写进了容器日志。
/// 外因在前、技术细节在后：先说哪一步、因为什么，再说下一步做什么。
/// 远端原文属于技术细节：不进用户读的那句话，挂在异常链里进日志（见 Failure）。
///
/// 凭据安全：两个入参都是 MAP 侧落库前已经过滤过的文本——CDS 事件在
/// <see cref="PrdAgent.Infrastructure.Services.InfraAgentSessions.InfraAgentSessionService"/>
/// 落 Error/Status 事件前走 SanitizeCdsEventPayload，会话 LastError 走 SanitizeCdsErrorMessage。
/// 这里不再重做一遍脱敏，避免同一份判据分裂成两处各自漂移。
/// </summary>
internal sealed record OpenDesignFailureStage
{
    /// <summary>
    /// 阶段是数据不是 switch：构造时就必须同时交出「发生了什么」和「下一步做什么」，
    /// 漏填一个编译不过。新增阶段没有「忘了写下一步」这种写法。
    /// </summary>
    private OpenDesignFailureStage(string happened, string nextStepWithReason)
    {
        Happened = happened;
        NextStepWithReason = nextStepWithReason;
    }

    internal string Happened { get; }

    internal string NextStepWithReason { get; }

    /// <summary>原因追不到时统一的下一步：不编造原因，只给一条真的走得通的路。</summary>
    internal const string NextStepWithoutReason =
        "先重新发起一次；连续失败就请管理员在 CDS 分支面板的容器日志里查这次会话";

    /// <summary>
    /// 远端给了诊断、但原文只进日志时的下一步：用户看不到原文，就不能让他「按上面这条原因处理」。
    /// </summary>
    internal const string NextStepWithDiagnosticInLog =
        "先重新发起一次；连续失败就请管理员按本次任务在服务端日志里查看这条诊断";

    internal static readonly OpenDesignFailureStage Dispatch = new(
        "CDS 没有接下这次远程任务",
        "重新发起一次；仍然接不下就说明 CDS 侧暂时不可用，需要管理员检查 CDS 连接");

    internal static readonly OpenDesignFailureStage RemoteRun = new(
        "远端已经开始执行，但中途报错退出",
        NextStepWithDiagnosticInLog);

    internal static readonly OpenDesignFailureStage RemoteSessionEnded = new(
        "远端会话在交出产物之前就已失败",
        NextStepWithDiagnosticInLog);

    internal static readonly OpenDesignFailureStage StartupFailed = new(
        "远端会话没能进入可用状态",
        NextStepWithDiagnosticInLog);

    /// <summary>只有运行时目录仍然报告 VerificationPending 才能确认节点在自检。</summary>
    internal static readonly OpenDesignFailureStage RuntimeVerifying = new(
        "CDS 执行节点仍在自检，工作区尚未就绪",
        "等节点自检完成后重试。若长时间未就绪，请管理员核对 CDS 节点状态");

    internal static readonly OpenDesignFailureStage StartupAttemptsExhausted = new(
        "工作区仍未能启动，本轮未发送生成请求",
        "稍后再试。若仍无法启动，请管理员按任务编号查看工作区启动记录");

    internal static readonly OpenDesignFailureStage StartupDeadline = new(
        "远端会话在超时前一直没有就绪",
        "重新发起一次；持续超时说明 CDS 侧当前起不出容器，需要管理员检查远程执行器");

    internal static OpenDesignFailureStage Deadline(TimeSpan timeout) => new(
        $"远端在 {(int)timeout.TotalMinutes} 分钟内没有交出产物",
        "缩小设计要求的范围或减少引用的知识篇数后重新发起");
}

/// <summary>
/// 远端回传的原始诊断，挂在给用户那条异常的 InnerException 上：用户读 Message（人话），
/// 排障看日志里的异常链（worker 用 LogError(ex, ...) 记录，内层会一起打出来）。
/// </summary>
internal sealed class OpenDesignRemoteDiagnosticException : Exception
{
    internal OpenDesignRemoteDiagnosticException(
        string? code,
        string diagnostic,
        OpenDesignRemoteFailureDetails? details = null)
        : base(string.IsNullOrWhiteSpace(code) ? diagnostic : $"[{code}] {diagnostic}")
    {
        RemoteCode = code;
        Diagnostic = diagnostic;
        Details = details;
    }

    internal string? RemoteCode { get; }

    internal string Diagnostic { get; }

    internal OpenDesignRemoteFailureDetails? Details { get; }

    internal DesignArtifactRuntimeFailure? ToRuntimeFailure()
    {
        if (string.IsNullOrWhiteSpace(RemoteCode)) return null;
        return new DesignArtifactRuntimeFailure
        {
            Code = RemoteCode,
            IssueCodes = Details?.IssueCodes.ToList() ?? [],
            RepairAttempts = Details?.RepairAttempts,
            RepairBudgetExhausted = Details?.RepairBudgetExhausted,
            BrowserQualityEvidence = Details?.BrowserQualityEvidence,
        };
    }
}

internal sealed record OpenDesignRemoteFailureDetails(
    IReadOnlyList<string> IssueCodes,
    int? RepairAttempts,
    bool? RepairBudgetExhausted,
    DesignArtifactBrowserQualityFailureEvidence? BrowserQualityEvidence = null);

internal static class OpenDesignFailureMessage
{
    /// <summary>
    /// 远端错误码 → 用户读得懂的原因与下一步。这是数据不是 if：一行一类，码取自 CDS
    /// AgentWorkspaceRuntimeError 的有限集合。没登记的码、没有码的自由文本，一律走
    /// <see cref="UnmappedReason"/>——不把远端原文（文件名、端点名、HTTP 细节）摆到用户面前
    ///（PR #1533 评审 4081291421）。原文不丢，挂在异常链里进日志。
    /// </summary>
    private static readonly (string[] Codes, string Reason, string NextStep)[] KnownRemoteCodes =
    [
        ([ResourceCode],
            "生成的网页包含无法随页面一起交付的资源或嵌入内容",
            "请用原稿重试，并要求只使用页面内的绘图或随页面保存的图片"),
        (["design_reference_visual_unavailable"],
            "这张参考网页缺少可量取的首屏",
            "请换一张参考网页后再生成"),
        (["workspace_transfer_origin_mismatch", "partner_origin_required"],
            "当前预览入口与 CDS 授权来源不一致",
            "请管理员在该预览配置专用 CDS 授权，并核对回传地址后重试"),
        (["design_output_quality_rejected", "design_browser_quality_rejected", "design_output_invalid", "design_output_missing",
          "design_output_too_large", "design_output_too_many_files"],
            "生成出来的页面没有通过发布前的校验",
            "已保留最后一版预览；可按原要求重新发起，反复出现就缩小设计要求或减少引用的知识后再试"),
        (["browser_quality_unavailable"],
            "隔离浏览器没有完成最终桌面与移动端检查",
            "最后一版预览仍保留；稍后按原要求重试，持续出现请管理员检查设计执行服务的浏览器状态"),
        (["open_design_run_timeout"],
            "远端设计执行超时",
            "缩小设计要求的范围或减少引用的知识篇数后重新发起"),
        (["workspace_package_invalid", "workspace_package_hash_mismatch", "workspace_transfer_invalid",
          "workspace_transfer_too_large", "workspace_transfer_required", "workspace_copy_failed",
          "workspace_quality_evidence_unsupported",
          "workspace_commit_invalid_response"],
            "远端与 MAP 之间传递任务资料或结果时失败",
            "重新发起一次；连续失败请管理员检查 CDS 与 MAP 之间的连接"),
        (["cds_session_lost"],
            "CDS 执行会话已中断，当前任务无法继续生成",
            "请用原资料重新发起，完成后再核对生成结果"),
        (["workspace_runtime_unavailable", "workspace_container_start_failed", "workspace_container_address_failed",
          "workspace_network_create_failed", "workspace_volume_create_failed", "workspace_egress_unavailable",
          "open_design_not_ready"],
            "CDS 执行节点暂时起不出可用的设计容器",
            "等一两分钟后重新发起；持续出现请管理员检查 CDS 远程执行器"),
        (["open_design_contract_mismatch", "design_instruction_invalid"],
            "远端执行器与本次任务的约定不一致",
            "重新发起一次；仍然失败说明执行器版本与 MAP 不匹配，需要管理员处理"),
    ];

    /// <summary>
    /// 视频任务对同一个码有更准确的说法时，先查这张表。design_output_invalid 在视频里指某一幕的动画代码
    /// 没过打包检查（执行器已经自动让智能体重写过）；续跑会丢掉没过检查的那一幕、保留其余画面和配音。
    /// 具体是哪一幕、违反哪条限制，留在远端原文里进日志。
    /// </summary>
    private static readonly (string[] Codes, string Reason, string NextStep)[] KnownCodeFilmRemoteCodes =
    [
        (["design_output_invalid"],
            "有一幕的动画代码没有通过打包检查，自动重写后仍未通过",
            "点「重新排队，从这里继续」，没通过的那一幕会重新生成，已完成的画面和配音保留"),
    ];

    /// <summary>远端给了诊断、但不在上表里：说清有原因、原因在哪，不把原文端给用户。</summary>
    internal const string UnmappedReason = "远端回传了一条技术诊断（原文已记入服务端日志）";

    /// <summary>
    /// 构造交给用户的那条异常：Message 是人话，远端原文放进 InnerException。
    /// 有远端原因的抛点一律走这里，不再自己 new InvalidOperationException(Describe(...))。
    /// </summary>
    internal const string ResourceCode = "design_output_not_self_contained";
    internal const string WorkspaceBusyCode = "workspace_execution_busy";
    internal const string WorkspaceBusyMessage = "工作区繁忙，未交付完整网页。请稍后用原资料重试。";
    internal static bool IsWorkspaceBusy(string? code, string? message) =>
        code == "agent_workspace_runtime_failed" && message?.Trim() == "任务执行繁忙，请稍后重试。";
    internal const string GatewayResponseCode = "design_gateway_response_failed";
    internal const string GatewayResponseMessage = "生成服务连接上游时没有收到有效响应。请稍后重试，若再次失败，请将任务链接交给管理员排查。";
    internal const string NoRouteCode = "design_model_route_unavailable";
    internal const string NoRouteMessage = "当前生成模型没有可用的上游服务。请联系管理员检查模型线路，恢复后可用原稿重试。";

    // 远端执行器有时仅转交网关的诊断文本。单独的 404 或 502 不能证明线路耗尽。
    private static bool NoRoute(string? code, string? diagnostic) =>
        code is NoRouteCode or "offering_unresolvable" or "model_pool_all_unavailable"
        || ((code is null or "open_design_run_failed" or "open_design_execution_failed")
            && diagnostic?.Contains("逻辑模型没有可用上游 Offering", StringComparison.OrdinalIgnoreCase) == true);

    // 只认执行器明确报告的网关响应，不能由稿件中的数字、通用失败或网关状态推断额度用尽。
    private static bool GatewayResponseFailed(string? code, string? diagnostic) =>
        code == GatewayResponseCode
        || (code is "open_design_run_failed" or "open_design_execution_failed"
            && (diagnostic?.Contains("unexpected status 502 Bad Gateway", StringComparison.OrdinalIgnoreCase) == true
                || diagnostic?.Contains("unexpected status 402 Payment Required", StringComparison.OrdinalIgnoreCase) == true));

    internal static string? GatewayCode(string? code, string? diagnostic) =>
        NoRoute(code, diagnostic) ? NoRouteCode : GatewayResponseFailed(code, diagnostic) ? GatewayResponseCode : null;

    internal static InvalidOperationException Failure(
        OpenDesignFailureStage stage,
        string? remoteReason,
        string? remoteCode = null,
        OpenDesignRemoteFailureDetails? details = null,
        bool codeFilm = false)
    {
        var diagnostic = string.IsNullOrWhiteSpace(remoteReason) ? null : remoteReason.Trim();
        // 工作区把几种容量限制都折成了通用运行错误。只解释固定回执，不猜测槽位，也不自动重发已执行的模型请求。
        if (!codeFilm && IsWorkspaceBusy(remoteCode, diagnostic))
            return new InvalidOperationException(WorkspaceBusyMessage,
                new OpenDesignRemoteDiagnosticException(WorkspaceBusyCode, diagnostic!, details));
        // 旧工作区只在 message 区分数量语境。只映射完整的固定值，不回显上游明文、数量或文件名。
        if (!codeFilm && remoteCode == "design_output_quality_rejected"
            && diagnostic == "index.html contains a measured claim with unresolved source context")
        {
            const string issue = "measured_claim_context_unresolved";
            var info = details ?? new OpenDesignRemoteFailureDetails([], null, null);
            info = info with { IssueCodes = info.IssueCodes.Prepend(issue).Distinct(StringComparer.Ordinal).Take(16).ToArray() };
            return new InvalidOperationException(
                "网页中的数量和适用条件未能与原文或作者裁定对应。请保留原资料和已有补答重试。",
                new OpenDesignRemoteDiagnosticException(remoteCode, diagnostic, info));
        }
        if (remoteCode == "workspace_commit_failed" && DeliveryCourseRejection.Explain(diagnostic) is { } problem)
        {
            const string code = "design_output_invalid";
            return new InvalidOperationException(problem + "本次未归档，请用原资料和已提交的补答重试。",
                new OpenDesignRemoteDiagnosticException(code, diagnostic!,
                    new OpenDesignRemoteFailureDetails([diagnostic!], null, null)));
        }
        remoteCode = GatewayCode(remoteCode, diagnostic) ?? remoteCode;
        var structuredDiagnostic = diagnostic != null
                                   || !string.IsNullOrWhiteSpace(remoteCode)
                                   || details != null
            ? new OpenDesignRemoteDiagnosticException(
                remoteCode?.Trim(),
                diagnostic ?? "remote failure without diagnostic text",
                details)
            : null;
        return new InvalidOperationException(
            Describe(stage, remoteReason, remoteCode, codeFilm),
            structuredDiagnostic);
    }

    internal static string Describe(OpenDesignFailureStage stage, string? remoteReason, string? remoteCode = null, bool codeFilm = false)
    {
        var failure = codeFilm ? "视频生成失败" : "网页生成失败";
        if (NoRoute(remoteCode, remoteReason)) return failure + "。" + NoRouteMessage;
        if (GatewayResponseFailed(remoteCode, remoteReason)) return failure + "。" + GatewayResponseMessage;
        if (!HasReason(remoteReason))
            return $"{failure}：{stage.Happened}，而且远端没有回传原因。下一步：{OpenDesignFailureStage.NextStepWithoutReason}。";

        var code = remoteCode?.Trim();
        foreach (var (codes, reason, nextStep) in codeFilm ? KnownCodeFilmRemoteCodes.Concat(KnownRemoteCodes) : KnownRemoteCodes)
        {
            if (code != null && codes.Contains(code, StringComparer.Ordinal))
                return $"{failure}：{stage.Happened}——{reason}。下一步：{nextStep}。";
        }
        return $"{failure}：{stage.Happened}——{UnmappedReason}。下一步：{stage.NextStepWithReason}。";
    }

    private static bool HasReason(string? remoteReason)
    {
        if (string.IsNullOrWhiteSpace(remoteReason)) return false;
        // 远端偶尔只回传一个占位词，它和「没回传」是同一件事，不该被渲染成一条像模像样的原因。
        return !string.Equals(remoteReason.Trim(), "unknown", StringComparison.OrdinalIgnoreCase);
    }
}
