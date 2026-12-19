namespace PrdAgent.Api.Mcp;

public static partial class McpBuiltinTools
{
    private static IEnumerable<McpToolDef> DefectTools()
    {
        const string root = "/api/defect-agent/";
        static McpToolDef Defect(string name, string description, string method, string path, params McpToolParam[] args) =>
            Tool(McpCapabilityCatalog.ScopeDefectUse, "map_defect_" + name, description, method, root + path, args);
        static McpToolDef Manage(string name, string description, string method, string path, params McpToolParam[] args) =>
            Tool(McpCapabilityCatalog.ScopeDefectManage, "map_defect_" + name, description, method, root + path, args);
        static McpToolDef Share(string name, string description, string method, string suffix, params McpToolParam[] args) =>
            Tool(McpCapabilityCatalog.ScopeDefectShare, "map_defect_share_" + name, description, method, root + "share/view/{token}" + suffix, args);

        McpToolParam[] filters = [Query("projectId"), Query("teamId")];
        McpToolParam[] fields = [Field("title"), Field("content"), Field("templateId"), Field("assigneeUserId"),
            Field("severity"), Field("priority"), Field("projectId"), Field("teamId")];
        yield return Defect("list", "按范围查询本人可见的缺陷，返回内部 id 和编号。", "GET", "defects",
            [.. filters, Query("status"), Query("severity"), Query("assigneeId"), Query("folderId"), Query("mine", type: "boolean"),
             Query("filter", "submitted 我提交的，assigned 派给我的，all 两者"), Query("page", type: "integer"), Query("pageSize", type: "integer")]);
        yield return Defect("trash", "查看本人有权恢复的缺陷。", "GET", "defects/trash",
            Query("page", type: "integer"), Query("pageSize", type: "integer"));
        yield return Defect("restore", "从回收站恢复指定缺陷。", "POST", "defects/{id}/restore");
        yield return Defect("get", "用内部 id 查看缺陷、附件和对话。", "GET", "defects/{id}");
        yield return Defect("projects", "查询缺陷项目。", "GET", "projects", Query("keyword"));
        yield return Defect("teams", "获取缺陷团队。", "GET", "teams");
        yield return Defect("users", "查找可选处理人。", "GET", "users");
        yield return Defect("templates", "获取缺陷录入模板。", "GET", "templates");
        yield return Defect("stats", "查询缺陷统计。", "GET", "stats", filters);
        McpToolParam[] interval = [.. filters, Query("from"), Query("to")];
        yield return Defect("stats_overview", "按时间范围查看缺陷概览。", "GET", "stats/overview", interval);
        yield return Defect("stats_trend", "按时间范围查看缺陷趋势。", "GET", "stats/trend", [.. interval, Query("period")]);
        yield return Defect("stats_by_user", "按人员统计缺陷。", "GET", "stats/by-user", interval);
        yield return Defect("default_template", "读取默认缺陷模板。", "GET", "templates/default");
        yield return Defect("folders", "查询缺陷文件夹。", "GET", "folders");
        yield return Defect("move", "移动缺陷，省略 folderId 移回根目录。", "POST", "defects/{id}/move", Field("folderId"));
        yield return Defect("set_severity", "修改缺陷严重程度。", "PATCH", "defects/{id}/severity", Required("severity"));
        yield return Defect("list_shares", "列出自己创建的缺陷分享。", "GET", "shares");
        yield return Defect("create_share", "仅在获得分享授权后，按范围创建有期限的缺陷链接。", "POST", "shares",
            Required("shareScope", "single、selected 或 project"), Field("defectIds", type: "array", items: "string"),
            Field("projectId"), Field("title"), Field("expiresInDays", type: "integer"));
        yield return Defect("list_reports", "查看自己创建的分享对应的修复报告。", "GET", "shares/{shareId}/reports");
        yield return Manage("assign", "管理员指派已提交的缺陷。", "POST", "defects/{id}/assign", Required("assigneeId"));
        yield return Manage("create_project", "管理员创建缺陷项目。", "POST", "projects",
            Required("name"), Required("key"), Field("description"), Field("defaultTemplateId"));
        yield return Manage("update_project", "管理员修改指定缺陷项目的资料。", "PUT", "projects/{id}",
            Field("name"), Field("description"), Field("defaultTemplateId"));
        yield return Defect("create", "创建缺陷草稿，检查后用 map_defect_submit 提交。", "POST", "defects", [.. fields, Field("clientRequestId")]);
        yield return Defect("update", "按内部 id 修改有权编辑的缺陷。", "PUT", "defects/{id}",
            [.. fields, Field("structuredData", type: "object"), Field("changeNote")]);
        yield return Defect("get_upload_info", "获取上传缺陷附件的短期凭证，上传后读回附件。", "GET", "defects/{id}/upload-info");
        yield return Defect("submit", "提交自己的缺陷草稿。", "POST", "defects/{id}/submit");
        yield return Defect("process", "开始处理已指派的缺陷。", "POST", "defects/{id}/process");
        yield return Defect("messages", "读取缺陷消息，支持编号或 id。", "GET", "defects/{id}/conversation", Query("afterSeq", type: "integer"));
        yield return Defect("send_message", "向本人有权处理的缺陷发送消息，自动化运行用 map_defect_comment。", "POST", "defects/{id}/conversation",
            Required("content"), Field("agentName"), Field("attachmentIds", type: "array", items: "string"));
        yield return Defect("resolve", "标记单条缺陷已解决。自动化修复必须使用 map_defect_complete 回写真实提交。", "POST", "defects/{id}/resolve",
            Field("resolution"), Field("agentName"));
        yield return Defect("verify_pass", "仅在报告人明确确认验收通过时提交。", "POST", "defects/{id}/verify-pass");
        yield return Defect("verify_fail", "报告人验收未通过，说明原因。", "POST", "defects/{id}/verify-fail", Required("reason"));
        yield return Defect("reject", "驳回缺陷并记录原因。", "POST", "defects/{id}/reject", Required("reason"));
        yield return Defect("close", "按用户明确要求关闭缺陷。", "POST", "defects/{id}/close");
        yield return Defect("reopen", "重新打开缺陷。", "POST", "defects/{id}/reopen");

        McpToolParam[] run = [Field("projectId"), Field("teamId"), Field("status", "逗号分隔的状态"), Field("triggerType")];
        McpToolParam[] commit = [Required("commitSha"), Field("shortSha"), Field("commitMessage"), Field("commitUrl"),
            Field("repository"), Field("branch"), Field("pullRequestNumber", type: "integer"), Field("pullRequestUrl"),
            Field("previewUrl"), Field("visualReportUrl"), Field("resolution"), Field("agentName")];
        McpToolParam[] failure = [Field("defectId"), Field("failureReason"), Field("failurePhase")];
        yield return Defect("connector", "只读自检缺陷连接、范围及工作流版本，不领取缺陷。", "GET", "agent/connector", [.. filters, Query("status")]);
        yield return Defect("start_next", "新建或恢复运行并领取一条缺陷。保存 run.id，hasNext=false 即结束。", "POST", "agent/workflow/start-next",
            [.. run, Field("runId"), Field("defectId")]);
        yield return Defect("start_run", "单独创建可恢复的运行，通常优先使用 map_defect_start_next。", "POST", "agent/runs", run);
        yield return Defect("get_run", "读取运行进度和结果。", "GET", "agent/runs/{runId}");
        yield return Defect("fail_run", "记录运行失败。", "POST", "agent/runs/{runId}/fail", failure);
        yield return Defect("diagnostics", "查询指定缺陷的生图任务诊断。", "GET", "agent/defects/{defectId}/diagnostics");
        yield return Defect("comment", "按缺陷 id 或编号评论计划或进展。", "POST", "agent/defects/{id}/comments",
            Required("content"), Field("runId"), Field("agentName"));
        yield return Defect("commit_info", "单独补录真实修复提交。", "POST", "agent/defects/{id}/commit-info", [.. commit, Field("runId")]);
        yield return Defect("fix_status", "单独回写修复状态。", "POST", "agent/defects/{id}/fix-status", Field("runId"), Field("resolution"), Field("agentName"));
        yield return Defect("complete", "验证并提交代码后回写修复提交、完成当前缺陷，按返回的下一步继续。", "POST", "agent/workflow/complete",
            [Required("runId"), Required("defectId"), .. commit, Field("completionComment")]);
        yield return Defect("block", "遇到阻塞或不能安全验证时记录原因并停止。", "POST", "agent/workflow/block",
            [Required("runId"), .. failure, Field("comment"), Field("agentName"), Field("stopRun", type: "boolean")]);
        yield return Defect("published_pending", "查询本客户端正式发布后待验收的修复记录。", "GET", "agent/published-pending", Query("limit", type: "integer"));
        yield return Defect("validation_report", "仅在发布后验收并完成报告归档时回写结果，可能通知提交人。", "POST", "agent/resolution-traces/{traceId}/validation-report",
            Field("visualReportId"), Field("visualReportUrl"), Field("knowledgeBaseName"), Field("knowledgeBaseDocId"), Field("knowledgeBaseUrl"),
            Required("verdict", "pass、conditional、fail 或 invalid"), Field("message"), Field("agentName"));

        yield return Share("view", "只读取指定分享范围的缺陷和评论，使用分享链接末段。", "GET", "");
        yield return Share("comments", "在分享范围内批量评论。", "POST", "/comments",
            Field("items", "每项 {defectId, content}", "array", true, "object"), Field("agentName"));
        yield return Share("report", "提交分享范围内的修复报告。", "POST", "/report",
            Field("items", "每项 {defectId, confidenceScore, analysis, fixSuggestion, commitSha?, commitUrl?, previewUrl?, visualReportUrl?}", "array", true, "object"), Field("agentName"));
        yield return Share("fix_status", "更新分享范围内缺陷的修复状态。", "POST", "/fix-status",
            Field("items", "每项 {defectId, resolution, agentName}", "array", true, "object"));
    }
}
