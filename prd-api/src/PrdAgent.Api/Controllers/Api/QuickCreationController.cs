using System.Text;
using System.Text.Json;
using Markdig.Syntax;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Caching.Memory;
using MongoDB.Driver;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.Formats;

namespace PrdAgent.Api.Controllers.Api;

public sealed partial class DesignArtifactsController
{
    internal static string? DescribeQuickCreationFailure(string? code)
        => code switch
        {
            "task_request_invalid" => "平台提交的任务未通过执行服务校验，生成还没开始。请联系管理员核对生成设置，处理后可用原稿重试。",
            "design_model_context_invalid" => "上游模型无法读取上一轮的加密上下文。请用原稿重新生成，若再次出现，请联系管理员检查模型线路。",
            OpenDesignFailureMessage.ResourceCode => "网页未通过交付检查。生成的页面包含不支持的资源引用或嵌入内容，原稿已保存。可用原稿重试，并使用随页面保存的图片。",
            "open_design_execution_failed" => "设计服务未能交付完整作品，原稿已保存。请用原稿重试，若再次失败，请将任务链接交给管理员。",
            OpenDesignFailureMessage.NoRouteCode => OpenDesignFailureMessage.NoRouteMessage,
            OpenDesignFailureMessage.GatewayResponseCode => OpenDesignFailureMessage.GatewayResponseMessage,
            "open_design_run_failed" => "生成服务中途停止，暂未查明原因。可用原稿重试，若再次失败，请将任务链接交给管理员排查。",
            _ => GatewayBillingFailure.FromCode(code)?.UserMessage,
        };

    // 执行器最后一次重试可能只收到熔断后的“无线路”。只查同一用户、任务和用途的最后一次
    // 物理调用。成功记录、普通模型输出和非结构化报错都不能作为上游失败的证据。
    internal static string? NativeFailureCode(string? status, int? httpStatus, string? audit)
    {
        if (status != "failed" || string.IsNullOrWhiteSpace(audit)) return null;
        try
        {
            using var doc = JsonDocument.Parse(audit);
            if (doc.RootElement.ValueKind != JsonValueKind.Object
                || !doc.RootElement.TryGetProperty("_gateway_audit", out var tag)
                || !tag.ValueEquals("native-responses-terminal-usage")
                || !doc.RootElement.TryGetProperty("error", out var error)
                || error.ValueKind != JsonValueKind.Object) return null;
            if (httpStatus == 400 && error.TryGetProperty("code", out var code)
                && code.ValueKind == JsonValueKind.String && code.ValueEquals("invalid_encrypted_content"))
                return "design_model_context_invalid";
            return GatewayBillingFailure.Classify(httpStatus, audit)?.Code;
        }
        catch (JsonException) { return null; }
        catch (InvalidOperationException) { return null; }
    }

    internal static bool NeedsQuickProviderFailure(DesignArtifactRun run) =>
        run.QuickCreation != null && run.Status == RunStatuses.Error
        && (run.RuntimeFailure?.Code ?? run.LifecycleFailureCode) is
            (OpenDesignFailureMessage.NoRouteCode or OpenDesignFailureMessage.GatewayResponseCode or "open_design_run_failed"
                or "design_output_missing" or "open_design_execution_failed");

    private async Task<string?> LastDesignProviderCodeAsync(DesignArtifactRun run, CancellationToken ct)
    {
        if (!NeedsQuickProviderFailure(run)) return null;
        try
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromSeconds(2));
            var caller = DesignArtifactGatewayGrantService.CallerFor(run);
            var row = await _gatewayDb.LlmRequestLogs
                .Find(x => x.RunId == run.Id && x.UserId == run.UserId && x.AppCallerCode == caller
                    && x.SourceSystem == "map" && x.Model != "")
                .SortByDescending(x => x.StartedAt)
                .Project(x => new { x.Status, x.StatusCode, x.AnswerText })
                .FirstOrDefaultAsync(deadline.Token);
            return NativeFailureCode(row?.Status, row?.StatusCode, row?.AnswerText);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested
            && ex is MongoException or TimeoutException or OperationCanceledException)
        {
            _logger?.LogWarning("生成失败原因暂不可读 run={RunId}", run.Id);
            return null;
        }
    }

    [HttpGet("/api/quick-creation/preferences")]
    public async Task<IActionResult> GetQuickCreationPreferences(CancellationToken ct) =>
        Ok(ApiResponse<object>.Ok(new { aspect = await ReadQuickCreationAspectAsync(this.GetRequiredUserId(), ct) }));

    [HttpPut("/api/quick-creation/preferences")]
    public async Task<IActionResult> SetQuickCreationPreferences([FromBody] QuickCreationPreferenceRequest request, CancellationToken ct)
    {
        if (!QuickCreationAspect.IsValid(request.Aspect))
            return QuickCreationError("请选择横屏或竖屏");
        var userId = this.GetRequiredUserId();
        await _db.UserPreferences.UpdateOneAsync(row => row.UserId == userId,
            Builders<UserPreferences>.Update.Set(row => row.QuickCreationVideoAspect, request.Aspect).Set(row => row.UpdatedAt, DateTime.UtcNow),
            new UpdateOptions { IsUpsert = true }, ct);
        return Ok(ApiResponse<object>.Ok(new { aspect = request.Aspect }));
    }

    private async Task<string> ReadQuickCreationAspectAsync(string userId, CancellationToken ct) =>
        await _db.UserPreferences.Find(row => row.UserId == userId).Project(row => row.QuickCreationVideoAspect)
            .FirstOrDefaultAsync(ct) == QuickCreationAspect.Portrait ? QuickCreationAspect.Portrait : QuickCreationAspect.Landscape;

    private const string PastedManuscriptTitle = "粘贴的正文";
    private const string QuickCreationSampleName = "需求评审的三个习惯.md";
    private const string QuickCreationSample = """
        刚加入团队的同学，第一次参加需求评审时常常不知道该看什么。这份说明只讲三个习惯，养成之后，评审会快很多。

        习惯一：先读目标
        打开需求，先找「这次要解决谁的什么问题」。如果一句话说不清，先别讨论方案，请提出人补一句目标。

        习惯二：再画边界
        写清楚这次不做什么。边界没写的需求，评审时最容易越聊越大。

        习惯三：最后对验收
        问一句：怎样算真的做完？能被别人照着检查的标准，才算验收标准。

        ## 带着三个问题来开会

        需求评审的目的，是让参与者在投入开发前看见同一件事。产品、设计、工程和测试各自掌握不同的信息，大家不必追求对每个细节都有同样的意见。只要目标、边界、验收方式能被复述，意见相左的地方也能被找出来。会议结束时，每个人应知道下一步要验证什么，由谁负责，哪些事情这次先放下。

        会前先用十分钟独自读材料。把没看懂的地方标出来，写成一句能回答的问题。与其在文档上留一句「这里不清楚」，不如问「新同事第一次打开这个页面，需要完成什么动作」。如果答案已经写在另一段材料里，直接把两处连起来。先消化已经有的信息，会上就能把时间留给真正需要决定的事。

        ### 把目标读成一句话

        「做一个新的编辑页」指的是产物，「让写周报的同事把上周条目复制过来再编辑」才说清了使用情境。可以用自己的话复述：谁遇到了什么问题，做成以后，他能怎样判断这件事变好了。请需求提出者核对这句复述。工程同事可以据此判断哪里必需，设计同事可以判断用户先看到哪一步，测试同事可以据此选出最重要的一条路径。

        做出复述以后，再问一次这是一个普遍发生的问题，还是只有少数人偶尔碰到。介绍已有数据时说明范围，分清「我们观察到」和「我们推测」。如果没人能立刻验证，可以先把猜测记下来并标明怎么验证。不要用未经验证的数字当结论，也不用因为缺一项数据就让所有可准备的工作停下来。把可逆的决定先做掉，把决定成本高的选项留给证据。

        ### 先在纸上画出边界

        在同一张纸上写两个小列，左边写「本次要做」，右边写「本次先放下」。一项跨到右边时，说明是依赖没准备好、价值不明确，还是它属于不同用户。比如第一次只让用户复制自己能访问的条目，那么团队权限调整、历史版本合并、批量导入都可以安排到有证据的下一次。这样说清楚之后，大家仍然可以记录这些想法，开会时也知道该先讨论哪一步。

        新需求出现时，先判断它会不会改变目标。如果没有改变，问它是主路径上的必需条件，还是可以晚些完善的体验。把具体例子摆出来想一遍。用户复制后发现来源没有权限，他需要看到清楚的提示。用户没有历史条目时，仍应能从空白开始。用户网络中断时，已经写下但还没有提交的内容如何保留。这些边界如果等到交付才讨论，常会让较小的需求反复变大。

        ### 写下别人也能执行的检查

        验收条目要有一个明确的起点、一个动作和一个看得见的结果。比如，使用一个有历史条目的账号登录，选择复制上周周报，把两段内容改掉并保存。刷新以后，打开本周周报能看到修改后的两段，打开上周周报仍能看到原文。这样就能同时检查复制是否成功、保存是否持久、来源内容是否受到影响。

        接着补最容易失败的情况。挑一个没有历史条目的账号，一个不具备来源权限的账号，再用不稳定网络保存一次。分别记录界面怎么告诉用户、用户能否理解下一步、已经完成的工作有没有丢失。避免只截一张成功页后凭印象判定通过。给每一条检查留一份证据，链接到真实版本，未来复现时就能沿同样的路径看一遍。

        开发、设计与测试对同一个条目说出不同预期时，先让提出需求的人确定业务结果。有时需要补规则，有时只要把用词改得更明确。改完以后，请没有参与讨论的同事照着做。对方如果需要临时问「应该点哪儿」，就把缺的路径补到验收条目里。能在自己的账号和材料中独立完成，才算这一条能用来签收。

        ### 结束前花一分钟复述

        主持人逐条读出这次确定的目标、本次不做的事，以及交付时最重要的几项检查。仍有争议的问题写上处理人、需要的证据和回看日期。把会议结论和需求原稿放在同一个位置，方便下次查回。之后有新信息，先更新这份记录，再邀请需要的人一起看。新同事接手时，沿着「先读目标、再画边界、最后对验收」走一遍，就能理解为什么做，以及怎样知道自己做对了。

        还有一种情况需要提前约定：尝试失败时，团队用什么办法退回来。比如上线前发现复制权限混乱，可以先隐藏入口，保留用户已经保存的周报，然后用一份隔离数据复测。把恢复后的检查也写进清单。评审材料不一定长，能让接手的人判断问题、还原现场、验证结果，就达到了目的。请保存修改记录，下次评审前回看这份记录。
        """;

    private static bool QuickCreationAcceptanceBranch() => DeploymentScope.Current != null
        && Environment.GetEnvironmentVariable("VITE_GIT_BRANCH") == "codex/dsn-1400e277-v6";

    private bool BrowserFilmEnabled() => _configuration.GetValue<bool?>("DesignRuntime:QuickCreation:BrowserFilmEnabled")
        ?? QuickCreationAcceptanceBranch();

    private string QuickCreationModel() =>
        DesignArtifactModelSelection.QuickCreationModelFor(_configuration["DesignRuntime:QuickCreation:Model"]);

    internal static DesignArtifactLlmRequestPolicy? PolicyForNewAttempt(DesignArtifactLlmRequestPolicy? source,
        bool quickCreation = false)
    {
        if (source?.Model is not { } original) return source;
        var next = quickCreation ? DesignArtifactModelSelection.QuickCreationModelFor(original)
            : DesignArtifactModelSelection.CurrentDesignModel(original);
        if (next == original || next == null) return source;
        if (source.ModelPoolId != null || source.PinnedModelId != null || source.PinnedPlatformId != null)
            throw new DesignArtifactModelUnavailableException();
        return source.WithModel(next);
    }

    private bool QuickCreationEnabled() => _configuration.GetValue<bool>("DesignRuntime:QuickCreation:Enabled")
        || QuickCreationAcceptanceBranch();

    [HttpGet("/api/quick-creation/templates")]
    public IActionResult GetQuickCreationTemplates()
    {
        if (!QuickCreationEnabled()) return NotFound();
        var catalog = QuickCreationCatalog.Get();
        return Ok(ApiResponse<object>.Ok(new
        {
            items = catalog.Items.Select(item => new
            {
                item.Id, item.Name, item.NameEn, item.CategoryId, item.PosterUrl, item.Film, item.Line,
                item.DurationSec, item.PromptRef, item.NeedsImageTool,
            }),
            catalog.Categories,
            catalog.Source, browserFilm = BrowserFilmEnabled(),
        }));
    }

    [HttpPost("/api/quick-creation/attachments")]
    [RequestSizeLimit(6 * 1024 * 1024)]
    public async Task<IActionResult> UploadQuickCreationAttachment(
        [FromForm] IFormFile file, [FromServices] IAssetStorage storage, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var name = Path.GetFileName(file.FileName);
        var mime = Path.GetExtension(name).ToLowerInvariant() switch
        {
            ".md" or ".markdown" => "text/markdown",
            ".txt" => "text/plain",
            ".png" => "image/png",
            ".jpeg" or ".jpg" => "image/jpeg",
            ".webp" => "image/webp",
            _ => null,
        };
        if (mime == null) return QuickCreationError("支持 Markdown、TXT、PNG、JPEG 和 WebP，请改选文件");
        if (file.Length > DesignRunInputAttachments.MaxReferenceImageBytes)
            return QuickCreationError("单个附件不能超过 5 MB，请压缩或拆分后再试");
        await using var input = new MemoryStream();
        await file.CopyToAsync(input, ct);
        var bytes = input.ToArray();
        var isImage = mime.StartsWith("image/", StringComparison.Ordinal);
        if (isImage && GetQuickCreationImageError(mime, bytes) is { } imageError)
            return QuickCreationError(imageError);
        string? content = null;
        string? issue = null;
        if (!isImage)
        {
            try
            {
                content = DecodeQuickCreationText(bytes);
                issue = GetQuickCreationTextError(content);
            }
            catch (DecoderFallbackException)
            {
                issue = "无法按 UTF-8 读取文件，请重新保存为 UTF-8 或移除";
            }
        }
        return await SaveQuickCreationAttachmentAsync(name, mime, isImage ? "image" : "doc",
            content, issue, bytes, storage, ct);
    }

    [HttpPost("/api/quick-creation/attachments/text")]
    public async Task<IActionResult> AddQuickCreationText(
        [FromBody] QuickCreationTextRequest request, [FromServices] IAssetStorage storage, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var content = request.Text ?? string.Empty;
        var error = GetQuickCreationTextError(content);
        if (error != null) return QuickCreationError(error);
        var name = TrimOptional(request.Name, 160);
        if (name == null || IsPastedManuscriptTitle(Path.GetFileNameWithoutExtension(name)))
        {
            var title = ReadPastedManuscriptTitle(content);
            // The attachment filename also participates in safe workspace paths.
            var safeName = title == null ? null : string.Concat(title.Select(c =>
                char.IsControl(c) || "<>:\"/\\|?*".Contains(c) ? ' ' : c)).Trim(' ', '.');
            name = (string.IsNullOrWhiteSpace(safeName) ? PastedManuscriptTitle : safeName) + ".md";
        }
        QuickCreationProject? project = null;
        if (request.Project is { } page)
        {
            if (!Guid.TryParseExact(page.SessionId, "N", out _)) return QuickCreationError("请重新打开项目页面后再取稿。");
            try
            {
                var sessions = HttpContext.RequestServices.GetRequiredService<IInfraAgentSessionService>();
                var draft = await sessions.ProjectDraftAsync(this.GetRequiredUserId(), page.SessionId, null, ct);
                project = ResolveQuickProject(page, draft);
            }
            catch (InfraAgentSessionException)
            {
                return QuickCreationError("暂时无法核对项目版本。请保留视频稿，等工作区就绪后重试。");
            }
            if (project == null) return QuickCreationError("未能匹配当前项目页面。请刷新项目后重新取稿。");
        }
        return await SaveQuickCreationAttachmentAsync(name, "text/markdown", "doc", content, null,
            Encoding.UTF8.GetBytes(content), storage, ct, project);
    }

    [HttpPost("/api/quick-creation/attachments/knowledge")]
    public async Task<IActionResult> AddQuickCreationKnowledge(
        [FromBody] DesignKnowledgeReferenceRequest request, [FromServices] IAssetStorage storage, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        if (request.EntryId == "sample-review-habits" && string.IsNullOrWhiteSpace(request.StoreId))
            return await SaveQuickCreationAttachmentAsync(QuickCreationSampleName, "text/markdown", "doc",
                QuickCreationSample, null, Encoding.UTF8.GetBytes(QuickCreationSample), storage, ct);
        if (string.IsNullOrWhiteSpace(request.EntryId) || string.IsNullOrWhiteSpace(request.StoreId))
            return QuickCreationError("请从知识库选择要加入的稿件");
        try
        {
            var rows = await _knowledgeSnapshots.ResolveAsync(this.GetRequiredUserId(),
                [new DesignKnowledgeReferenceIdentity(request.EntryId, request.StoreId, request.ContentHash)], ct);
            var source = rows.Single();
            var issue = GetQuickCreationTextError(source.Content);
            if (issue != null) return QuickCreationError(issue);
            return await SaveQuickCreationAttachmentAsync(TrimOptional(source.Title, 160) ?? "知识库稿件",
                "text/markdown", "kb", source.Content, null, Encoding.UTF8.GetBytes(source.Content), storage, ct);
        }
        catch (DesignKnowledgeSnapshotException ex)
        {
            return KnowledgeReferenceFailure(ex);
        }
    }

    [HttpPost("/api/quick-creation/attachments/{attachmentId}/read")]
    public async Task<IActionResult> RetryQuickCreationAttachment(
        string attachmentId, [FromServices] IAssetStorage storage, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var userId = this.GetRequiredUserId();
        var filter = Builders<Attachment>.Filter.Where(row => row.AttachmentId == attachmentId
            && row.UploaderId == userId && row.QuickCreationKind != null);
        var attachment = await _db.Attachments.Find(filter).FirstOrDefaultAsync(ct);
        if (attachment == null) return NotFound();
        if (attachment.QuickCreationReadError == null)
            return Ok(ApiResponse<object>.Ok(ToQuickAttachment(attachment)));
        if (attachment.StorageKey is not { Length: > 0 } key)
            return QuickCreationError("原文件不可读取，请重新上传");
        var bytes = await storage.TryDownloadBytesAsync(key, ct);
        if (bytes == null) return QuickCreationError("原文件暂时没有读到，可以稍后重试或重新上传");
        try
        {
            var content = DecodeQuickCreationText(bytes);
            attachment.QuickCreationReadError = GetQuickCreationTextError(content);
            attachment.ExtractedText = attachment.QuickCreationReadError == null ? content : null;
            await _db.Attachments.UpdateOneAsync(filter, Builders<Attachment>.Update
                .Set(row => row.ExtractedText, attachment.ExtractedText)
                .Set(row => row.QuickCreationReadError, attachment.QuickCreationReadError), cancellationToken: ct);
        }
        catch (DecoderFallbackException)
        {
            return QuickCreationError("文件仍无法读取，请另存为 UTF-8 后重新上传");
        }
        return Ok(ApiResponse<object>.Ok(ToQuickAttachment(attachment)));
    }

    [HttpGet("/api/quick-creation/attachments/{attachmentId}/image")]
    public async Task<IActionResult> ReadQuickCreationAttachmentImage(
        string attachmentId, [FromServices] IAssetStorage storage, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var userId = this.GetRequiredUserId();
        var attachment = await _db.Attachments.Find(row => row.AttachmentId == attachmentId
            && row.UploaderId == userId && row.QuickCreationKind == "image" && row.QuickCreationReadError == null)
            .FirstOrDefaultAsync(ct);
        if (attachment?.StorageKey is not { Length: > 0 } key
            || attachment.MimeType is not ("image/png" or "image/jpeg" or "image/webp")) return NotFound();
        var bytes = await storage.TryDownloadBytesAsync(key, ct);
        if (bytes == null || bytes.LongLength != attachment.Size || !ValidQuickCreationImage(attachment.MimeType, bytes))
            return NotFound();
        Response.Headers.CacheControl = "private, no-store";
        return File(bytes, attachment.MimeType);
    }

    [HttpPost("/api/quick-creation/estimate")]
    public async Task<IActionResult> EstimateQuickCreation([FromBody] QuickCreationEstimateRequest request, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        if (request.Kind != "video" || !QuickCreationDuration.TryRead(request.Duration, out var duration))
            return QuickCreationError("请选择有效的成片时长");
        var ids = request.AttachmentIds?.Distinct(StringComparer.Ordinal).ToList() ?? [];
        if (ids.Any(id => !Guid.TryParseExact(id, "N", out _))) return QuickCreationError("有资料无法识别，请重新添加");
        var userId = this.GetRequiredUserId();
        var rows = ids.Count == 0 ? new List<Attachment>() : await _db.Attachments.Find(row => row.UploaderId == userId
            && ids.Contains(row.AttachmentId) && row.QuickCreationKind != null && row.QuickCreationReadError == null).ToListAsync(ct);
        if (rows.Count != ids.Count) return QuickCreationError("有资料没有读到，请检查后再估算");
        var chars = QuickCreationDuration.CountCharacters(rows.Where(row => row.QuickCreationKind != "image").Select(row => row.ExtractedText));
        return Ok(ApiResponse<object>.Ok(QuickCreationDuration.Estimate(chars, duration)));
    }

    [HttpPost("/api/quick-creation/runs")]
    public async Task<IActionResult> CreateQuickCreationRun([FromBody] QuickCreationRunRequest request, CancellationToken ct,
        [FromServices] IAdminPermissionService permissionService, [FromQuery] string? filmComparison = null,
        [FromServices] QuickCreationNarrationService? narration = null)
    {
        if (!QuickCreationEnabled()) return NotFound();
        if (request.Kind is not ("video" or "web")) return QuickCreationError("请选择网页或视频");
        if (request.LessonEntries != null && (request.Kind != "web" || request.BriefId != null
            || request.Source != null || request.EmergenceWorkId != null || request.DestinationTeamId != null))
            return QuickCreationError("交互课只用于个人网页，请从知识库选择教材后再生成");
        if (!QuickCreationDuration.TryRead(request.Duration, out var durationChoice))
            return QuickCreationError("请选择有效的成片时长");
        if (filmComparison != null)
        {
            if (!FederatedConsoleSessionPolicy.CanUseMap(HttpContext)) return Forbid();
            // The quick-creation route sits outside this controller’s admin route prefix.
            var permissions = await permissionService.GetEffectivePermissionsAsync(
                this.GetRequiredUserId(), User.HasClaim("isRoot", "1"), ct);
            if (!LlmGatewayConsoleAccessPolicy.HasPermission(permissions)) return Forbid();
            if (filmComparison is not ("charter-default" or "native-default" or "native-high" or "legacy-high")
                || request.Kind != "video" || durationChoice != 60 || request.Trial != false
                || request.BriefId != null || !string.IsNullOrWhiteSpace(request.Ask))
                return QuickCreationError("视频对照需要 60 秒完整生成和同一份原稿");
        }
        if (QuickCreationCatalog.Find(request.TemplateId) is not { } template)
            return QuickCreationError("这个风格不在当前目录，请重新选择");
        var ids = request.AttachmentIds?.Distinct(StringComparer.Ordinal).ToList() ?? [];
        if (ids.Any(id => string.IsNullOrWhiteSpace(id) || id.Length > 80))
            return QuickCreationError("有资料无法识别，请重新添加");
        var userId = this.GetRequiredUserId();
        // 从涌现的一条方向带来的短片：同一件只做一支，已经在做或做好了就回到它
        var workId = TrimOptional(request.EmergenceWorkId, 64);
        EmergenceWork? emergence = null;
        EmergenceUpstream? upstream = null;
        var carried = new List<string>();
        await using var emergenceLease = workId == null ? null : await VideoAssetMutationLease.AcquireAsync(_db, $"quick-creation-emergence:{workId}", ct);
        if (workId != null)
        {
            if (_emergenceWorks == null) return Conflict(ApiResponse<object>.Fail("EMERGENCE_UNAVAILABLE", "暂时接不住从涌现带来的内容，请稍后再试"));
            if (request.Kind != "video" || request.BriefId != null || request.Source != null || filmComparison != null)
                return QuickCreationError("从涌现带来的内容只能直接做成一支短片");
            DesignUploadedSource quotes;
            try { (emergence, quotes) = await _emergenceWorks.PrepareAsync(workId, userId, EmergenceWorkKind.Video); }
            catch (EmergenceWorkException ex) { return QuickCreationError(ex.Message); }
            if (await _emergenceWorks.CurrentRunAsync(emergence.Id) is { } making && making.Id != request.ReviseRunId
                && await FindOwnedQuickRunAsync(making.Id, ct) is { } currentFilm)
                return Accepted(ApiResponse<object>.Ok(await ToQuickRunAsync(currentFilm, ct)));
            carried.Add(await SaveQuickCreationTextAsync(userId, $"emergence/{workId}", "带入的原文", quotes.Content, "doc", ct));
            upstream = await _emergenceWorks.UpstreamAsync(emergence);
        }
        if (request.BriefId != null && (!Guid.TryParseExact(request.BriefId, "N", out _)
            || request.BriefRevision is null or < 1 || request.BriefMode is not ("confirm" or "skip")))
            return QuickCreationError("请确认当前创作简报");
        await using var briefLease = request.BriefId == null ? null
            : await VideoAssetMutationLease.AcquireAsync(_db, $"quick-creation-brief:{userId}:{request.BriefId}", ct);
        QuickCreationBrief? brief = null;
        if (request.BriefId != null)
        {
            brief = await _db.QuickCreationBriefs.Find(OwnedBrief(request.BriefId)).FirstOrDefaultAsync(ct);
            if (brief == null) return NotFound();
            var existing = await _db.DesignArtifactRuns.Find(QuickCreationScope()
                & Builders<DesignArtifactRun>.Filter.Where(row => row.UserId == userId && row.QuickCreation != null
                    && row.RetryOfRunId == null && row.QuickCreation.BriefId == request.BriefId
                    && row.QuickCreation.BriefRevision == request.BriefRevision)).FirstOrDefaultAsync(ct);
            if (existing != null) return Accepted(ApiResponse<object>.Ok(await ToQuickRunAsync(existing, ct)));
            if (brief.Revision != request.BriefRevision || !BriefReady(brief) || brief.Kind != request.Kind
                || (request.Duration.HasValue && durationChoice != brief.DurationChoiceSec)
                || (brief.PendingTurnId != null && brief.PendingUntil > DateTime.UtcNow)
                || brief.StyleId != template.Id || !brief.AttachmentIds.SequenceEqual(ids)
                || (request.BriefMode == "confirm" && (brief.Kind != "video" || brief.Script.Count == 0)))
                return BriefConflict();
            if (brief.SourceTitle == null)
                ids.Add(await SaveBriefManuscriptAsync(brief, ct));
        }
        if (request.Source is { } requestedSource
            && (requestedSource.Kind is not ("site" or "kb-entry") || requestedSource.Id is not { Length: > 0 and <= 128 }
                || requestedSource.StoreId is { Length: > 128 }))
            return QuickCreationError("请选择要生成视频的网页或知识库文档");
        QuickCreationSource? source = null;
        await using var sourceLease = request.Source == null ? null : await VideoAssetMutationLease.AcquireAsync(_db,
            $"quick-creation-source:{userId}:{request.Source.Kind}:{request.Source.StoreId}:{request.Source.Id}", ct);
        if (request.Source != null)
        {
            if (request.Kind != "video" || !BrowserFilmEnabled() || request.BriefId != null || ids.Count != 0 || filmComparison != null)
                return QuickCreationError("请从原网页或知识库单独生成视频");
            string text;
            try { (source, text) = await ReadQuickCreationSourceAsync(request.Source, userId, ct); }
            catch (DesignKnowledgeSnapshotException error) { return KnowledgeReferenceFailure(error); }
            catch (KeyNotFoundException) { return NotFound(); }
            catch (InvalidOperationException error) { return QuickCreationError(error.Message); }
            var bytes = Encoding.UTF8.GetBytes(text);
            var digest = QuickCreationCatalog.Hash(bytes);
            if (request.Source.ContentHash != digest)
                return Conflict(ApiResponse<object>.Fail("SOURCE_CHANGED", "来源正文已更新，请重新打开生成视频确认"));
            var sourceId = source.Id;
            var sourceKind = source.Kind;
            var sourceStore = source.StoreId;
            var active = await _db.DesignArtifactRuns.Find(QuickCreationScope() & Builders<DesignArtifactRun>.Filter.Where(row =>
                row.UserId == userId && row.QuickCreation!.Source != null && row.QuickCreation.Source.Id == sourceId
                && row.QuickCreation.Source.Kind == sourceKind && row.QuickCreation.Source.StoreId == sourceStore
                && (row.Status == RunStatuses.Queued || row.Status == RunStatuses.Running || row.Status == RunStatuses.Committing
                    || (row.Status == RunStatuses.Done && row.QuickCreation.Trial))))
                .SortByDescending(row => row.CreatedAt).FirstOrDefaultAsync(ct);
            if (active != null)
            {
                var hasContinuation = active.QuickCreation!.Trial && active.Status == RunStatuses.Done
                    && await _db.DesignArtifactRuns.Find(QuickCreationScope() & Builders<DesignArtifactRun>.Filter.Where(row =>
                        row.UserId == userId && row.ResumeFilmFromRunId == active.Id)).AnyAsync(ct);
                if (!hasContinuation) return Accepted(ApiResponse<object>.Ok(await ToQuickRunAsync(active, ct)));
            }
            ids.Add(await SaveQuickCreationSourceAsync(userId, source, text, ct));
        }
        // 同一条方向已经做好网页：短片照着那一版讲，做好以后关联回它
        HostedSiteEditableEntry? page = null;
        if (upstream != null)
        {
            try
            {
                (source, var text) = await ReadQuickCreationSourceAsync(new QuickCreationSourceRequest("site", upstream.SiteId), userId, ct);
                page = await _sites.GetRevisionEntryHtmlAsync(upstream.SiteId, userId, ct);
                carried.Add(await SaveQuickCreationSourceAsync(userId, source, text, ct));
            }
            catch (KeyNotFoundException) { return QuickCreationError("上一步的网页刚刚被删除，刷新后再开始"); }
            catch (InvalidOperationException error) { return QuickCreationError(error.Message); }
        }
        ids = carried.Concat(ids).Distinct(StringComparer.Ordinal).ToList();
        if (ids.Count == 0) return QuickCreationError("请放入至少一份可用稿件，或先完成创作简报");
        var rows = await _db.Attachments.Find(item => ids.Contains(item.AttachmentId) && item.UploaderId == userId
                && item.QuickCreationKind != null).ToListAsync(ct);
        if (rows.Count != ids.Count || rows.Any(row => row.QuickCreationReadError != null))
            return QuickCreationError("有资料没有读到，请在资料管理中检查后再生成");
        // 只信任服务器保存的选稿快照。CreateRunCoreAsync 再按当前用户检查权限和版本，
        // 正文走原生知识引用通道，附件仅供任务回看，不向工作区重复发送。
        List<DesignKnowledgeReferenceRequest>? lessonReferences = null;
        if (request.LessonEntries is { } entries)
        {
            lessonReferences = ResolveLessonReferences(entries, rows);
            if (lessonReferences == null)
                return QuickCreationError("教材与所选知识不一致，请从知识库重新选择后生成");
        }
        var projects = rows.Select(row => row.QuickCreationProject).OfType<QuickCreationProject>().Distinct().ToArray();
        if (projects.Length > 1) return QuickCreationError("稿件来自不同的项目页面或版本。请只保留其中一个版本再生成。");
        var byId = rows.ToDictionary(row => row.AttachmentId);
        var sourceIds = ids.Where(id => byId[id].QuickCreationKind != "image").ToList();
        if (sourceIds.Count == 0) return QuickCreationError("至少需要一份稿件或知识库文档");
        List<DesignReferenceImage> images;
        try
        {
            images = await DesignRunInputAttachments.ResolveImagesAsync(
                _db, userId, ids.Where(id => byId[id].QuickCreationKind == "image").ToList(), ct, quickCreation: true);
        }
        catch (DesignRunInputException ex)
        {
            return QuickCreationError(ex.Message);
        }
        var film = request.Kind == "video";
        var effectiveDurationChoice = request.Duration.HasValue ? durationChoice : brief?.DurationChoiceSec;
        var duration = film ? QuickCreationDuration.Estimate(
            brief != null && brief.SourceTitle == null ? 0 : QuickCreationDuration.CountCharacters(sourceIds.Select(id => byId[id].ExtractedText)),
            effectiveDurationChoice) : null;
        if (film && OpenDesignTransportResolver.Resolve(_configuration).Transport != OpenDesignTransport.Service)
            return Conflict(ApiResponse<object>.Fail("RUNTIME_NOT_READY", "视频执行服务暂不可用，稿件仍可改做网页"));
        var guide = QuickCreationCatalog.ReadGuide(template);
        var ask = request.Ask?.Trim() ?? string.Empty;
        if (brief != null)
        {
            var confirmed = new List<string> { ask };
            if (!string.IsNullOrWhiteSpace(brief.Audience)) confirmed.Add($"受众：{brief.Audience}");
            if (!string.IsNullOrWhiteSpace(brief.Duration)) confirmed.Add($"成品时长或篇幅：{brief.Duration}");
            if (request.BriefMode == "confirm")
                confirmed.Add("用户确认的分镜：\n" + string.Join("\n", brief.Script.Select(scene =>
                    $"{scene.Index}. {scene.DurationSec?.ToString() ?? "未定"}秒。画面：{scene.Visual}；旁白：{scene.Narration}")));
            ask = string.Join("\n", confirmed.Where(value => !string.IsNullOrWhiteSpace(value)));
        }
        var browserFilm = film && BrowserFilmEnabled();
        if (request.Aspect != null && !QuickCreationAspect.IsValid(request.Aspect))
            return QuickCreationError("请选择横屏或竖屏");
        var aspect = film ? request.Aspect ?? await ReadQuickCreationAspectAsync(userId, ct) : QuickCreationAspect.Landscape;
        if (aspect == QuickCreationAspect.Portrait && !browserFilm)
            return Conflict(ApiResponse<object>.Fail("PORTRAIT_UNAVAILABLE", "当前视频服务暂不支持竖屏，请稍后再试或改为横屏"));
        QuickCreationNarrationChoice? voice = null;
        if (browserFilm && filmComparison == null && narration != null)
        {
            try { voice = await narration.ResolveAsync(request.Narration, required: false, projectVideo: projects.Length == 1, ct: ct); }
            catch (SpeechException error) { return StatusCode(error.StatusCode, ApiResponse<object>.Fail(error.Code, error.Message)); }
        }
        var input = new QuickCreationInput
        {
            Project = projects.SingleOrDefault(),
            TemplateId = template.Id, StyleSha256 = QuickCreationCatalog.Hash(guide), Ask = ask, AttachmentIds = ids,
            BriefId = brief?.Id, BriefRevision = brief?.Revision, BriefContentSource = brief == null ? null : brief.SourceTitle == null ? "chat" : "doc",
            BriefUserRequests = brief == null ? null : FreezeBriefUserRequests(brief.Messages),
            FilmTimeoutSeconds = duration is not null ? Math.Max(duration.GenerateMin[1] * 120,
                Math.Clamp(_configuration.GetValue<int?>("DesignRuntime:QuickCreation:FilmTimeoutSeconds") ?? 7200, 7200, 14400)) : null,
            CarriedAttachmentIds = carried.Count > 0 ? carried : null, SourceRevisionId = page?.Site.PublishedRevisionId, SourceVersionAt = page?.ContentVersion,
            TargetDurationSec = duration?.TargetSec, DurationChoiceSec = duration is null ? null : effectiveDurationChoice,
            PlannedScenes = duration?.Scenes, BrowserFilm = browserFilm,
            Trial = browserFilm && (request.Trial ?? duration?.TrialDefault ?? false),
            FilmComparison = filmComparison, Aspect = aspect, Source = source,
            Narration = voice,
        };
        var instruction = film
            ? $"用原版 Lemo-Opuscar 技能把附件稿件做成代码视频。风格：{template.Name}（{template.Id}）。完整读取随任务提供的 {template.PromptRef}，按原样说明执行。使用中文配音和同步字幕。" +
                (browserFilm ? " 交付方式以随任务提供的 brief/film-delivery.json 为准。" : "交付可播放的 MP4。")
            : $"把附件稿件做成可阅读的网页。完整读取 {template.PromptRef}，按「{template.Name}」借鉴配色、字体与版式。正文以稿件为准。" +
              "页面需独立交付。插画可用内联静态 SVG，图片使用单个 img src 指向已打包的本地文件，以 CSS 适应不同屏宽。" +
              "交付前检查并避免 srcset、srcdoc、ping、formaction、xlink:href、meta http-equiv 和嵌入式文档。";
        if (duration is not null)
            instruction += browserFilm ? " 以配音实测时长确定画面和字幕的时间轴。"
                : $" 成片目标约 {QuickCreationDuration.Label(duration.TargetSec)}，约 {duration.Scenes} 幕。以配音实测时长确定画面和字幕的时间轴。";
        // 哪些话只用来理解、不能念出来也不能写进画面
        if (emergence != null) instruction += EmergenceHandoff.Guard(emergence);
        if (input.BriefUserRequests is { Length: > 0 })
            instruction += $" 另请读取 {QuickCreationInput.BriefUserRequestsPath}，里面按顺序保留用户对作品的原话。";
        if (ask.Length > 0)
        {
            var inline = instruction + "\n\n用户要求：\n" + ask;
            input.UseWorkspaceRequest = inline.Length > MaxInlineInstructionChars;
            instruction = input.UseWorkspaceRequest
                ? instruction + $" 用户的完整要求见随任务提供的 {QuickCreationInput.WorkspaceRequestPath}。"
                : inline;
        }
        return await CreateRunCoreAsync(new CreateDesignArtifactRunRequest
        {
            ArtifactType = film ? DesignArtifactTypes.CodeFilm : DesignArtifactTypes.WebPage,
            Instruction = instruction,
            Title = ResolveQuickCreationTitle(byId[sourceIds[0]], film ? $"快速创作视频 · {template.Name}" : $"快速创作网页 · {template.Name}",
                brief?.SourceTitle, brief?.Title, emergence?.Title ?? source?.Title, request.Title),
            AttachmentIds = lessonReferences == null ? sourceIds : null,
            KnowledgeReferences = lessonReferences,
            DestinationTeamId = film ? null : request.DestinationTeamId,
        }, input, images, film ? null : QuickCreationCatalog.FreezeWebDirection(template, lessonReferences != null), emergenceWorkId: emergence?.Id);
    }

    internal static List<DesignKnowledgeReferenceRequest>? ResolveLessonReferences(
        List<LessonEntryRequest> entries, List<Attachment> rows)
    {
        if (entries.Count is < 1 or > 3 || entries.Count != rows.Count
            || entries.Any(e => e == null || string.IsNullOrWhiteSpace(e.EntryId) || string.IsNullOrWhiteSpace(e.StoreId))
            || entries.DistinctBy(e => e.AttachmentId).Count() != entries.Count
            || entries.DistinctBy(e => e.EntryId).Count() != entries.Count) return null;

        var references = new List<DesignKnowledgeReferenceRequest>();
        foreach (var entry in entries)
        {
            var row = rows.Find(a => a.AttachmentId == entry.AttachmentId);
            if (row?.QuickCreationKind != "kb" || string.IsNullOrWhiteSpace(row.ExtractedText)) return null;
            references.Add(new DesignKnowledgeReferenceRequest
            {
                EntryId = entry.EntryId, StoreId = entry.StoreId,
                ContentHash = QuickCreationCatalog.Hash(Encoding.UTF8.GetBytes(row.ExtractedText)),
            });
        }
        return references;
    }

    [HttpGet("/api/quick-creation/runs/{runId}")]
    public async Task<IActionResult> GetQuickCreationRun(string runId, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run != null) return Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(run, ct)));
        var shared = await FindSharedQuickRunAsync(runId, ct);
        return shared == null ? NotFound() : Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(shared, ct, includePrivate: false)));
    }

    [HttpGet("/api/quick-creation/runs/{runId}/scenes/{scene:int}/preview")]
    public async Task<IActionResult> GetQuickCreationScenePreview(string runId, int scene, [FromQuery] string revision,
        [FromServices] OpenDesignServiceArtifactExecutor executor, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run == null || !CanReadQuickScene(run)) return NotFound();
        var source = await executor.ReadFilmSceneAsync(run, scene, revision, ct);
        if (source == null) return NotFound();
        Response.Headers.CacheControl = "private, no-store";
        return Ok(ApiResponse<object>.Ok(new { html = QuickCreationBrowserPlayback.RenderScenePreview(source, run.QuickCreation?.Aspect) }));
    }

    internal sealed record WebCoverSite(string Id, string SiteUrl, string EntryFile, string ContentShape);
    private sealed record QuickSite(string Id, string? Cover, WebCoverSite? WebPreview);

    // 站点成品和分享状态分开。仅作者能用尚未分享的网页，团队封面必须是可见的那份站点。
    internal static string? CoverSiteId(DesignArtifactRun run, string? viewer)
        => run.ArtifactType == DesignArtifactTypes.WebPage && run.UserId == viewer
            ? run.ArtifactSiteId ?? run.QuickCreationPublishedSiteId : run.QuickCreationPublishedSiteId;

    internal static WebCoverSite? WebCover(DesignArtifactRun run, string viewer, string siteId,
        string owner, string? source, string url, string entryFile, string shape)
        => run.ArtifactType == DesignArtifactTypes.WebPage && run.Status == RunStatuses.Done
            && owner == run.UserId && siteId == CoverSiteId(run, viewer)
            && source?.StartsWith("code-film:", StringComparison.Ordinal) != true
            && Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.Scheme is "https" or "http"
            && string.IsNullOrEmpty(uri.UserInfo)
            ? new(siteId, url, entryFile, shape) : null;

    private static bool MatchesQuickSite(DesignArtifactRun run, string owner, string? source)
        => owner == run.UserId && (run.ArtifactType != DesignArtifactTypes.CodeFilm || source == "code-film:" + run.Id);

    private static bool HasQuickPublication(DesignArtifactRun run, IReadOnlyDictionary<string, QuickSite> sites)
        => run.QuickCreationVideoHomeAt.HasValue
            || (run.QuickCreationPublishedAt.HasValue && (run.QuickCreation?.BrowserFilm != true || sites.ContainsKey(run.Id)));

    // ContentShape 由入口和文件角色推断，不是 MongoDB 字段。列表只读取路径，不读取对象键或正文。
    internal static ProjectionDefinition<HostedSite> QuickSiteFields(bool cover, bool web)
    {
        var fields = Builders<HostedSite>.Projection.Include(s => s.Id).Include(s => s.OwnerUserId).Include(s => s.SourceRef);
        if (!cover) return fields;
        fields = fields.Include(s => s.CoverImageUrl);
        return web ? fields.Include(s => s.SiteUrl).Include(s => s.EntryFile)
            .Include($"{nameof(HostedSite.Files)}.{nameof(HostedSiteFile.Path)}") : fields;
    }

    // 托管页可以单独删除。历史发布记录继续保留，不能把旧编号当成可分享的站点，或触发自动重发。
    private async Task<Dictionary<string, QuickSite>> ExistingQuickSitesAsync(
        IEnumerable<DesignArtifactRun> runs, CancellationToken ct, string? viewer = null)
    {
        var published = runs.Where(row => CoverSiteId(row, viewer) != null).ToArray();
        if (published.Length == 0) return [];
        var ids = published.Select(row => CoverSiteId(row, viewer)!).Distinct().ToArray();
        var owners = published.Select(row => row.UserId).Distinct().ToArray();
        var sites = await _db.HostedSites.Find(site => ids.Contains(site.Id) && owners.Contains(site.OwnerUserId))
            .Project<HostedSite>(QuickSiteFields(viewer != null, published.Any(run => run.ArtifactType == DesignArtifactTypes.WebPage)))
            .ToListAsync(ct);
        var byId = sites.ToDictionary(site => site.Id, StringComparer.Ordinal);
        var matched = new Dictionary<string, QuickSite>(StringComparer.Ordinal);
        foreach (var run in published)
            if (byId.TryGetValue(CoverSiteId(run, viewer)!, out var site)
                && MatchesQuickSite(run, site.OwnerUserId, site.SourceRef))
            {
                var web = viewer == null || run.ArtifactType != DesignArtifactTypes.WebPage ? null
                    : WebCover(run, viewer, site.Id, site.OwnerUserId, site.SourceRef, site.SiteUrl, site.EntryFile,
                        HostedSiteContentShapeRules.Resolve(site));
                if (viewer != null && run.ArtifactType == DesignArtifactTypes.WebPage && web == null) continue;
                matched[run.Id] = new QuickSite(site.Id, site.CoverImageUrl, web);
            }
        return matched;
    }

    [HttpGet("/api/quick-creation/works")]
    public async Task<IActionResult> ListQuickCreationWorks(CancellationToken ct, [FromQuery] bool activeWeb = false,
        [FromQuery] string? projectSession = null)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var userId = this.GetRequiredUserId();
        var owned = QuickCreationScope() & Builders<DesignArtifactRun>.Filter.Eq(row => row.UserId, userId);
        if (projectSession != null)
        {
            if (!Guid.TryParseExact(projectSession, "N", out _)) return QuickCreationError("请重新打开项目后查看作品。");
            owned &= Builders<DesignArtifactRun>.Filter.Eq(row => row.QuickCreation!.Project!.SessionId, projectSession);
        }
        if (activeWeb)
        {
            owned &= Builders<DesignArtifactRun>.Filter.Where(row => row.ArtifactType == DesignArtifactTypes.WebPage
                && (row.Status == RunStatuses.Queued || row.Status == RunStatuses.Running || row.Status == RunStatuses.Committing));
        }
        var runs = await _db.DesignArtifactRuns.Find(owned)
            .SortByDescending(row => row.CreatedAt).Limit(60).ToListAsync(ct);
        var sites = await ExistingQuickSitesAsync(runs, ct, userId);
        var direct = HttpContext.RequestServices?.GetService<IAssetStorage>()?.DirectFilms;
        return Ok(ApiResponse<object>.Ok(new
        {
            items = runs.Select(run => new
            {
                runId = run.Id, run.Title, kind = QuickKind(run), templateId = run.QuickCreation!.TemplateId, aspect = run.QuickCreation.Aspect,
                project = run.QuickCreation.Project,
                status = QuickStatus(run), publishStatus = HasQuickPublication(run, sites) ? "done" : "none",
                continued = CompletedFilmRetry(run, runs) != null,
                posterUrl = sites.TryGetValue(run.Id, out var site) ? direct.Resolve(site.Id, site.Cover) : null,
                webPreview = site?.WebPreview,
                summary = QuickStatus(run) is "failed" or "paused" ? "原稿和要求已保存" : run.Phase,
                run.UpdatedAt,
            }),
            total = await _db.DesignArtifactRuns.CountDocumentsAsync(owned, cancellationToken: ct),
        }));
    }

    [HttpGet("/api/quick-creation/assets")]
    public async Task<IActionResult> ListQuickCreationAssets([FromQuery] string? scope,
        [FromServices] ITeamService teams, CancellationToken ct, [FromQuery] string? kind = null)
    {
        if (!QuickCreationEnabled()) return NotFound();
        if (scope is not ("mine" or "team" or "showcase")) return QuickCreationError("请选择可用的产物范围");
        if (kind is not (null or "video")) return QuickCreationError("请选择可用的产物类型");
        const int pageSize = 80;
        var userId = this.GetRequiredUserId();
        var teamScope = scope == "team";
        var showcase = scope == "showcase";
        var includesTeam = teamScope || showcase;
        var teamIds = includesTeam ? await teams.GetMyTeamIdsAsync(userId, ct) : [];
        var result = new List<object>();
        if (teamScope && teamIds.Count == 0)
            return Ok(ApiResponse<object>.Ok(new { items = result, total = result.Count }));

        var filter = Builders<DesignArtifactRun>.Filter;
        var completed = QuickCreationScope() & filter.Eq(row => row.Status, RunStatuses.Done)
            & filter.Ne(row => row.QuickCreation!.Trial, true);
        if (kind == "video" || showcase) completed &= filter.Eq(row => row.ArtifactType, DesignArtifactTypes.CodeFilm);
        var owned = filter.Eq(row => row.UserId, userId);
        var visible = owned;
        if (includesTeam)
        {
            var shared = filter.Ne(row => row.UserId, userId) & (filter.Ne(row => row.QuickCreationPublishedSiteId, null)
                | filter.In(row => row.QuickCreationVideoHomeTeamId, teamIds.Select(id => (string?)id)));
            visible = teamScope ? shared : owned & filter.Ne(row => row.QuickCreationVideoHomeAt, null);
            if (showcase && teamIds.Count > 0) visible |= shared;
        }
        completed &= visible;
        var query = _db.DesignArtifactRuns.Find(completed, new FindOptions { BatchSize = pageSize })
            .SortByDescending(row => row.UpdatedAt);
        if (!includesTeam) query.Limit(pageSize);

        using var cursor = await query.ToCursorAsync(ct);
        while (result.Count < pageSize && await cursor.MoveNextAsync(ct))
        {
            var runs = cursor.Current.ToList();
            var candidateIds = new HashSet<string>(StringComparer.Ordinal);
            var hostedIds = runs.Select(run => run.QuickCreationPublishedSiteId).OfType<string>().ToArray();
            if (includesTeam && teamIds.Count > 0)
            {
                var siteFilter = Builders<HostedSite>.Filter;
                var siteIds = await _db.HostedSites.Find(
                        siteFilter.In(site => site.Id, hostedIds)
                        & siteFilter.AnyIn(site => site.SharedTeamIds, teamIds))
                    .Project(site => site.Id).ToListAsync(ct);
                candidateIds.UnionWith(siteIds);
            }
            var sites = await ExistingQuickSitesAsync(runs, ct, userId);
            var direct = HttpContext.RequestServices?.GetService<IAssetStorage>()?.DirectFilms;

            foreach (var run in runs)
            {
                var mine = run.UserId == userId;
                var ownerName = "我";
                if (!mine)
                {
                    if (run.ArtifactType == DesignArtifactTypes.WebPage
                        || run.QuickCreationVideoHomeTeamId is not { } homeTeamId || !teamIds.Contains(homeTeamId))
                    {
                        // 历史网页式发布继续遵循站点分组可见性。
                        var siteId = run.QuickCreationPublishedSiteId;
                        if (siteId == null || !candidateIds.Contains(siteId)) continue;
                        var site = await _sites.GetByIdAsync(siteId, userId, ct);
                        if (site == null || !site.SharedTeamIds.Any(teamIds.Contains)
                            || (run.QuickCreation?.BrowserFilm == true && !MatchesQuickSite(run, site.OwnerUserId, site.SourceRef))) continue;
                    }
                    ownerName = await _db.Users.Find(user => user.UserId == run.UserId)
                        .Project(user => user.DisplayName).FirstOrDefaultAsync(ct) ?? "团队成员";
                }
                var input = run.QuickCreation!;
                var template = QuickCreationCatalog.Find(input.TemplateId);
                var hosted = sites.GetValueOrDefault(run.Id);
                var cover = hosted?.Cover is { } poster ? direct.Resolve(hosted.Id, poster) : null;
                result.Add(new
                {
                    id = run.Id, runId = run.Id, run.Title, kind = QuickKind(run), templateId = input.TemplateId, aspect = input.Aspect,
                    ownerName, mine, durationSec = run.QuickCreationNarrationMix?.DurationSec ?? run.QuickCreationMedia?.DurationSec,
                    templateName = template?.Name,
                    posterUrl = run.ArtifactType == DesignArtifactTypes.WebPage ? cover : cover ?? template?.PosterUrl,
                    webPreview = hosted?.WebPreview, homeAt = run.QuickCreationVideoHomeAt,
                    publishStatus = HasQuickPublication(run, sites) ? "done" : "none",
                    siteId = input.BrowserFilm ? hosted?.Id : run.QuickCreationPublishedSiteId, run.UpdatedAt,
                });
                if (result.Count == pageSize) break;
            }
        }
        return Ok(ApiResponse<object>.Ok(new { items = result, total = includesTeam ? result.Count
            : await _db.DesignArtifactRuns.CountDocumentsAsync(completed, cancellationToken: ct) }));
    }

    public sealed record QuickCreationVideoHomeRequest(string? TeamId);

    [HttpPut("/api/quick-creation/runs/{runId}/video-home")]
    public async Task<IActionResult> PublishQuickCreationVideoToHome(string runId, [FromBody] QuickCreationVideoHomeRequest request,
        [FromServices] ITeamService teams, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run == null || run.ArtifactType != DesignArtifactTypes.CodeFilm) return NotFound();
        if (run.Status != RunStatuses.Done || run.QuickCreation is not { Trial: false, BrowserFilm: true })
            return Conflict(ApiResponse<object>.Fail("RUN_NOT_COMPLETE", "成片准备好后就可以发布到作品广场"));
        var teamId = string.IsNullOrWhiteSpace(request.TeamId) ? null : request.TeamId.Trim();
        if (teamId != null && !(await teams.GetMyTeamIdsAsync(run.UserId, ct)).Contains(teamId))
            return QuickCreationError("这个团队目前不可发布，请重新选择可见范围");
        if (run.QuickCreationVideoHomeAt.HasValue && run.QuickCreationVideoHomeTeamId == teamId)
            return Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(run, ct)));

        var publishedAt = DateTime.UtcNow;
        var update = Builders<DesignArtifactRun>.Update.Set(row => row.QuickCreationVideoHomeTeamId, teamId)
            .Set(row => row.QuickCreationVideoHomeAt, publishedAt).Max(row => row.UpdatedAt, publishedAt);
        var scope = Builders<DesignArtifactRun>.Filter.Where(row => row.Id == run.Id && row.UserId == run.UserId);
        var updated = await _db.DesignArtifactRuns.FindOneAndUpdateAsync(scope,
            update, new FindOneAndUpdateOptions<DesignArtifactRun> { ReturnDocument = ReturnDocument.After }, ct);
        return updated == null ? NotFound() : Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(updated, ct)));
    }

    [HttpGet("/api/quick-creation/runs/{runId}/film-bundle")]
    public async Task<IActionResult> ReadQuickCreationBrowserFilm(string runId, [FromQuery] bool player,
        [FromServices] IDesignArtifactWorkspaceBroker broker, [FromServices] QuickCreationNarrationService narration, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct) ?? await FindSharedQuickRunAsync(runId, ct);
        if (run?.QuickCreation?.BrowserFilm != true || run.Status != RunStatuses.Done) return NotFound();
        Response.Headers.CacheControl = "private, no-store";
        Response.Headers.Append("X-Content-Type-Options", "nosniff");
        var delivery = HttpContext.RequestServices?.GetService<QuickCreationFilmDelivery>();
        if (!player && delivery is not { Enabled: true })
            return File(await narration.ReadPlaybackAsync(run, broker, ct), "application/json");
        Response.Headers.Append("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'");
        var cover = run.QuickCreationPublishedSiteId == null ? null : await _db.HostedSites.Find(site =>
                site.Id == run.QuickCreationPublishedSiteId && site.OwnerUserId == run.UserId && site.SourceRef == "code-film:" + run.Id)
            .Project(site => site.CoverImageUrl).FirstOrDefaultAsync(ct);
        if (delivery is { Enabled: true })
            return new JsonResult(delivery.Access(run, cover, Request.Query["filmAudio"].ToString(), hosted: false))
                { ContentType = "application/vnd.map.film+json" };
        var bytes = await narration.ReadPlaybackAsync(run, broker, ct);
        return File(QuickCreationBrowserPlayback.PlaybackHtml(bytes, cover, run.BrowserFilmCover?.Scene > 1,
            Request.Query["filmAudio"].ToString()), "text/html; charset=utf-8");
    }

    [HttpPost("/api/quick-creation/runs/{runId}/cover")]
    public async Task<IActionResult> ChangeQuickCreationCover(string runId, [FromBody] QuickCreationCoverRequest request,
        [FromServices] IDesignArtifactWorkspaceBroker broker, [FromServices] QuickCreationNarrationService narration,
        [FromServices] OpenDesignServiceArtifactExecutor renderer, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run?.QuickCreation is not { BrowserFilm: true, Trial: false } || run.Status != RunStatuses.Done) return NotFound();
        if (run.QuickCreationPublishedSiteId == null)
            return Conflict(ApiResponse<object>.Fail("QUICK_CREATION_COVER_WAITING", "网页托管保存完成后就能更换封面"));

        var sourceRef = "code-film:" + run.Id;
        await using var lease = await VideoAssetMutationLease.AcquireAsync(_db, sourceRef, ct);
        run = await FindOwnedQuickRunAsync(runId, ct);
        if (run == null) return NotFound();
        if (run.BrowserFilmExport?.Status is "queued" or "running")
            return Conflict(ApiResponse<object>.Fail("QUICK_CREATION_EXPORT_ACTIVE", "影片正在导出，请在导出结束后再换封面"));
        var attempt = new QuickCreationCoverAttempt { At = DateTime.UtcNow, Attempts = (run.BrowserFilmCover?.Attempts ?? 0) + 1, Scene = request.Scene };
        try
        {
            if (request.Scene < 1)
                return BadRequest(ApiResponse<object>.Fail("QUICK_CREATION_COVER_SCENE", "请选择影片里已有的一幕"));
            var cover = await renderer.CreateFilmCoverAsync(run, broker, narration, attempt, ct);
            if (attempt.Result == "scene")
                return BadRequest(ApiResponse<object>.Fail("QUICK_CREATION_COVER_SCENE", "请选择影片里已有的一幕"));
            if (attempt.HttpStatus == 409)
                return Conflict(ApiResponse<object>.Fail("QUICK_CREATION_COVER_WAITING", "封面服务正在准备，请稍后再试。"));
            if (cover == null)
                return StatusCode(503, ApiResponse<object>.Fail("QUICK_CREATION_COVER_UNAVAILABLE", "这幕暂时取不到合适的封面，可以换一幕或稍后重试"));
            var filter = Builders<HostedSite>.Filter.Where(site => site.Id == run.QuickCreationPublishedSiteId
                && site.OwnerUserId == run.UserId && site.SourceRef == sourceRef);
            var result = await _db.HostedSites.UpdateOneAsync(filter, Builders<HostedSite>.Update.Set(site => site.CoverImageUrl, cover), cancellationToken: ct);
            if (result.MatchedCount != 1) return NotFound();
            attempt.Result = "saved";
            var runFilter = Builders<DesignArtifactRun>.Filter.Where(row => row.Id == run.Id && row.UserId == run.UserId);
            var updated = await _db.DesignArtifactRuns.FindOneAndUpdateAsync(runFilter,
                Builders<DesignArtifactRun>.Update.Set(row => row.BrowserFilmCover, attempt)
                    .Unset(row => row.BrowserFilmExport),
                new FindOneAndUpdateOptions<DesignArtifactRun> { ReturnDocument = ReturnDocument.After }, CancellationToken.None);
            return Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(updated ?? run, ct)));
        }
        catch (Exception error) when (!ct.IsCancellationRequested)
        {
            if (attempt.Result.Length == 0) attempt.Result = error is OperationCanceledException ? "timeout" : "unavailable";
            return StatusCode(503, ApiResponse<object>.Fail("QUICK_CREATION_COVER_UNAVAILABLE", "暂时无法更换封面，请稍后重试"));
        }
        finally
        {
            // Preserve the current good cover when a new selection fails, while retaining a bounded diagnostic.
            _logger?.LogInformation("Quick creation cover request run={RunId} scene={Scene} status={Status} result={Result} hash={Hash}",
                run.Id, request.Scene, attempt.HttpStatus, attempt.Result, attempt.ContentSha256);
        }
    }

    [HttpGet("/api/quick-creation/narration")]
    public async Task<IActionResult> GetQuickCreationNarration([FromServices] QuickCreationNarrationService narration,
        [FromQuery] bool projectVideo = false)
    {
        if (!QuickCreationEnabled() || !BrowserFilmEnabled()) return NotFound();
        Response.Headers.CacheControl = "private, no-store";
        try { return Ok(ApiResponse<object>.Ok(new { options = await narration.GetOptionsAsync(this.GetRequiredUserId(), projectVideo, HttpContext.RequestAborted) })); }
        catch (SpeechException error) { return StatusCode(error.StatusCode, ApiResponse<object>.Fail(error.Code, error.Message)); }
    }

    [HttpPost("/api/quick-creation/narration/preview")]
    public async Task<IActionResult> PreviewQuickCreationNarration([FromBody] QuickCreationVoicePreviewRequest request,
        [FromServices] QuickCreationNarrationService narration, CancellationToken ct)
    {
        if (!QuickCreationEnabled() || !BrowserFilmEnabled()) return NotFound();
        try
        {
            var choice = await narration.ResolveAsync(request, required: true);
            var sample = await narration.PreviewAsync(this.GetRequiredUserId(), choice!, ct, request.PreviewText);
            Response.Headers.CacheControl = "private, no-store";
            return Ok(ApiResponse<object>.Ok(new { mime = sample.Mime, audio = Convert.ToBase64String(sample.Audio) }));
        }
        catch (SpeechException error) { return StatusCode(error.StatusCode, ApiResponse<object>.Fail(error.Code, error.Message)); }
    }

    [HttpPost("/api/quick-creation/runs/{runId}/trial/narration")]
    public Task<IActionResult> ReplaceQuickCreationTrialNarration(string runId, [FromBody] QuickCreationVoiceRequest request,
        [FromServices] IDesignArtifactWorkspaceBroker broker, [FromServices] QuickCreationNarrationService narration, CancellationToken ct) =>
        ReplaceQuickCreationNarrationAsync(runId, request, broker, narration, trial: true, ct);

    [HttpPost("/api/quick-creation/runs/{runId}/narration")]
    public Task<IActionResult> ReplaceQuickCreationCompletedNarration(string runId, [FromBody] QuickCreationVoiceRequest request,
        [FromServices] IDesignArtifactWorkspaceBroker broker, [FromServices] QuickCreationNarrationService narration, CancellationToken ct) =>
        ReplaceQuickCreationNarrationAsync(runId, request, broker, narration, trial: false, ct);

    private async Task<IActionResult> ReplaceQuickCreationNarrationAsync(string runId, QuickCreationVoiceRequest request,
        IDesignArtifactWorkspaceBroker broker, QuickCreationNarrationService narration, bool trial, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var owner = await FindOwnedQuickRunAsync(runId, ct);
        if (owner?.QuickCreation is not { BrowserFilm: true } input || input.Trial != trial || owner.Status != RunStatuses.Done) return NotFound();
        var resource = (trial ? "quick-creation-trial:" : "code-film:") + runId;
        var startedAt = System.Diagnostics.Stopwatch.GetTimestamp();
        await using var lease = await VideoAssetMutationLease.AcquireAsync(_db, resource, ct);
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run?.QuickCreation is not { BrowserFilm: true } currentInput || currentInput.Trial != trial || run.Status != RunStatuses.Done) return NotFound();
        Task<bool> TrialApprovedAsync() => _db.DesignArtifactRuns.Find(QuickCreationScope() & Builders<DesignArtifactRun>.Filter.Where(row =>
            row.UserId == run.UserId && row.ResumeFilmFromRunId == run.Id && row.QuickCreation != null && !row.QuickCreation.Trial)).AnyAsync(ct);
        if (trial && await TrialApprovedAsync())
            return Conflict(ApiResponse<object>.Fail("TRIAL_ALREADY_APPROVED", "这条试看已经续做，原试看仍可播放。"));
        if (run.BrowserFilmExport?.Status is "queued" or "running")
            return Conflict(ApiResponse<object>.Fail("QUICK_CREATION_EXPORT_ACTIVE", "影片正在导出，请在导出结束后再换配音"));
        try
        {
            var choice = await narration.ResolveAsync(request, required: true);
            if (run.QuickCreationNarrationMix is { } existing && existing.Choice == choice && run.QuickCreationNarrationError == null
                && (existing.UsesSpokenCaptions || QuickCreationNarrationService.ReadSpokenCaptionTrack(run.QuickCreation, false, existing.Captions)
                    .SequenceEqual(existing.Captions.Select(cue => cue.Text))))
                return Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(run, ct)));
            var original = await ReadBrowserFilmBundleAsync(run, broker, ct);
            var mix = await narration.CreateMixAsync(run, original, choice!, ct);
            // 配音等待可跨过 30 分钟的影片租约。重新持锁后核对续做，影片和配音版本由写入条件原子核对。
            var reacquire = System.Diagnostics.Stopwatch.GetElapsedTime(startedAt) >= TimeSpan.FromMinutes(25);
            if (reacquire) await lease.DisposeAsync();
            await using var renewed = reacquire ? await VideoAssetMutationLease.AcquireAsync(_db, resource, ct) : null;
            if (reacquire && trial && await TrialApprovedAsync())
                return Conflict(ApiResponse<object>.Fail("TRIAL_ALREADY_APPROVED", "这条试看已经续做，原试看仍可播放。"));
            var update = Builders<DesignArtifactRun>.Update.Set(row => row.QuickCreationNarrationMix, mix)
                .Set(row => row.QuickCreationNarrationError, null).Max(row => row.UpdatedAt, DateTime.UtcNow);
            if (!trial)
                update = update.Set(row => row.QuickCreationHostedNarrationOverride, true).Unset(row => row.BrowserFilmExport);
            var updated = await _db.DesignArtifactRuns.FindOneAndUpdateAsync(QuickCreationScope() & NarrationSaveFilter(run),
                update, new FindOneAndUpdateOptions<DesignArtifactRun> { ReturnDocument = ReturnDocument.After }, CancellationToken.None);
            if (updated == null) return Conflict(ApiResponse<object>.Fail("NARRATION_SAVE_FAILED", "配音没有保存，旧版本仍可播放。"));
            if (HttpContext.RequestServices?.GetService<QuickCreationFilmDelivery>() is { Enabled: true } delivery)
                delivery.Schedule(updated);
            return Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(updated, CancellationToken.None)));
        }
        catch (SpeechException error)
        {
            var message = error.Message.Contains("原配音", StringComparison.Ordinal) ? error.Message
                : $"当前仍可播放原配音。{error.Message}";
            return StatusCode(error.StatusCode, ApiResponse<object>.Fail(error.Code, message));
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return StatusCode(504, ApiResponse<object>.Fail("NARRATION_TIMEOUT", "这次配音没有及时完成，原配音仍可播放。可以重试。"));
        }
        catch (TimeoutException) { return Conflict(ApiResponse<object>.Fail("NARRATION_SAVE_BUSY", "影片正在更新，请刷新后确认配音。")); }
        catch (InvalidOperationException) { return Conflict(ApiResponse<object>.Fail("NARRATION_UPDATE_FAILED", "配音没有换成功，原配音仍可播放。")); }
    }

    internal static FilterDefinition<DesignArtifactRun> NarrationSaveFilter(DesignArtifactRun run)
    {
        var f = Builders<DesignArtifactRun>.Filter;
        return f.Eq(row => row.Id, run.Id) & f.Eq(row => row.UserId, run.UserId)
            & f.Eq(row => row.Status, RunStatuses.Done) & f.Eq(row => row.QuickCreation!.BrowserFilm, true)
            & (run.QuickCreation!.Trial ? f.Eq(row => row.QuickCreation!.Trial, true) : f.Ne(row => row.QuickCreation!.Trial, true))
            & f.Eq(row => row.QuickCreationNarrationMix!.Revision, run.QuickCreationNarrationMix?.Revision)
            & f.Nin(row => row.BrowserFilmExport!.Status, new[] { "queued", "running" })
            & f.Eq(row => row.BrowserFilmExport!.AssetKey, run.BrowserFilmExport?.AssetKey);
    }

    private static async Task<byte[]> ReadBrowserFilmBundleAsync(DesignArtifactRun run, IDesignArtifactWorkspaceBroker broker, CancellationToken ct)
    {
        var package = await broker.ReadCommittedCodeFilmAsync(run, ct);
        return Convert.FromBase64String(package.Files.Single(file => file.Path == "film-bundle.json").ContentBase64);
    }

    [HttpPost("/api/quick-creation/runs/{runId}/export")]
    public async Task<IActionResult> QueueQuickCreationExport(string runId,
        [FromServices] QuickCreationExportWorker worker, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run?.QuickCreation is not { BrowserFilm: true, Trial: false } || run.Status != RunStatuses.Done) return NotFound();
        await using var lease = await VideoAssetMutationLease.AcquireAsync(_db, "code-film:" + run.Id, ct);
        var filters = Builders<DesignArtifactRun>.Filter;
        var owner = filters.Eq(row => row.Id, run.Id) & filters.Eq(row => row.UserId, run.UserId);
        var canQueue = filters.Eq(row => row.BrowserFilmExport, null) | filters.Eq(row => row.BrowserFilmExport!.Status, "failed");
        if (QuickCreationExportWorker.NeedsCaptionRefresh(run))
        {
            canQueue |= filters.Eq(row => row.BrowserFilmExport!.Status, "done")
                & filters.Eq(row => row.BrowserFilmExport!.AssetKey, run.BrowserFilmExport!.AssetKey)
                & filters.Ne(row => row.BrowserFilmExport!.CaptionPolicyVersion, QuickCreationExportWorker.CaptionPolicyVersion);
        }
        await _db.DesignArtifactRuns.UpdateOneAsync(owner & canQueue,
            Builders<DesignArtifactRun>.Update.Set(row => row.BrowserFilmExport, new QuickCreationBrowserExport()), cancellationToken: ct);
        worker.NotifyQueuedExport(run.Id);
        return await ReadQuickCreationExport(runId, ct);
    }

    [HttpGet("/api/quick-creation/runs/{runId}/export")]
    public async Task<IActionResult> ReadQuickCreationExport(string runId, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run?.QuickCreation is not { BrowserFilm: true, Trial: false } || run.Status != RunStatuses.Done) return NotFound();
        var export = QuickCreationExportWorker.NeedsCaptionRefresh(run) ? null : run.BrowserFilmExport;
        var queuedAt = export?.QueuedAt;
        var ahead = export?.Status == "queued" && queuedAt.HasValue ? await _db.DesignArtifactRuns.CountDocumentsAsync(QuickCreationExportWorker.Scope
            & Builders<DesignArtifactRun>.Filter.Where(row => row.Id != run.Id && row.BrowserFilmExport != null
                && (row.BrowserFilmExport.Status == "running" || (row.BrowserFilmExport.Status == "queued"
                    && row.BrowserFilmExport.QueuedAt < queuedAt.Value))), cancellationToken: ct) : 0;
        var seconds = run.QuickCreationMedia?.DurationSec ?? 0;
        var estimatedMinutes = export?.Status == "queued" && seconds > 0
            ? (int)Math.Ceiling((Math.Min(ahead, 100) + 1) * Math.Max(60, seconds * 2) / 60) : (int?)null;
        return Ok(ApiResponse<object>.Ok(new { status = export?.Status ?? "none", ahead, estimatedMinutes, error = export?.Error,
            downloadAvailable = export?.Status == "done" && !string.IsNullOrWhiteSpace(export.AssetKey) }));
    }

    [HttpGet("/api/quick-creation/runs/{runId}/export/file")]
    public async Task<IActionResult> DownloadQuickCreationExport(string runId, [FromServices] IAssetStorage storage, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run?.BrowserFilmExport is not { Status: "done", AssetKey: { } key }) return NotFound();
        if (QuickCreationExportWorker.NeedsCaptionRefresh(run))
            return Conflict(ApiResponse<object>.Fail("QUICK_CREATION_EXPORT_CAPTIONS_OUTDATED", "这份导出使用了旧字幕，请回到作品重新导出。"));
        Response.Headers.CacheControl = "private, no-store";
        if (storage.DirectFilms is { } cos)
        {
            Response.Headers["Referrer-Policy"] = "no-referrer";
            var url = cos.SignExport(key, run.Title ?? "视频");
            if (Request.Query["delivery"] == "direct")
                return Ok(ApiResponse<object>.Ok(new { url }));
            return Redirect(url);
        }
        if (Request.Query["delivery"] == "direct")
            return Ok(ApiResponse<object>.Ok(new { url = (string?)null }));
        if (await storage.TryOpenReadByKeyAsync(key, ct) is { } file)
            return File(file.Content, "video/mp4", run.Title + ".mp4", enableRangeProcessing: file.Content.CanSeek);
        var bytes = await storage.TryDownloadBytesAsync(key, ct);
        return bytes == null ? NotFound() : File(bytes, "video/mp4", run.Title + ".mp4");
    }

    [HttpPost("/api/quick-creation/runs/{runId}/publish")]
    public async Task<IActionResult> PublishQuickCreationRun(
        string runId, [FromServices] IDesignArtifactWorkspaceBroker broker,
        [FromServices] OpenDesignServiceArtifactExecutor recovery, [FromServices] QuickCreationNarrationService narration, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run == null) return NotFound();
        if (run.Status != RunStatuses.Done || run.QuickCreation?.Trial == true)
            return Conflict(ApiResponse<object>.Fail("RUN_NOT_COMPLETE", "成品还未生成，请回到本次任务查看"));
        if (run.QuickCreationPublishedAt != null)
            return Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(run, ct)));
        var siteId = run.ArtifactSiteId;
        if (run.QuickCreation?.BrowserFilm == true)
        {
            var logger = HttpContext.RequestServices.GetRequiredService<ILogger<QuickCreationHostingWorker>>();
            if (!await QuickCreationHostingWorker.SaveBrowserFilmAsync(_db, run, _sites, broker, narration, logger, ct))
                return StatusCode(503, ApiResponse<object>.Fail("QUICK_CREATION_HOSTING_FAILED", "成片可播放，网页托管保存失败。可单独重试保存"));
            var savedRun = await FindOwnedQuickRunAsync(run.Id, ct) ?? run;
            return Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(savedRun, ct)));
        }
        else if (run.ArtifactType == DesignArtifactTypes.CodeFilm)
        {
            var saved = await SaveCodeFilm(runId, broker, recovery, ct);
            if (saved is not OkObjectResult response) return saved;
            var data = System.Text.Json.JsonSerializer.SerializeToElement(response.Value,
                new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web));
            siteId = data.GetProperty("data").GetProperty("siteId").GetString();
        }
        if (siteId == null)
            return Conflict(ApiResponse<object>.Fail("SITE_NOT_AVAILABLE", "成品仍保留。网页托管暂时没有返回记录，请稍后重试"));
        await _db.DesignArtifactRuns.UpdateOneAsync(row => row.Id == run.Id && row.UserId == run.UserId
                && row.QuickCreationPublishedAt == null,
            Builders<DesignArtifactRun>.Update.Set(row => row.QuickCreationPublishedAt, DateTime.UtcNow)
                .Set(row => row.QuickCreationPublishedSiteId, siteId), cancellationToken: CancellationToken.None);
        var published = await FindOwnedQuickRunAsync(run.Id, CancellationToken.None) ?? run;
        return Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(published, CancellationToken.None)));
    }

    [HttpPost("/api/quick-creation/runs/{runId}/notes")]
    public async Task<IActionResult> AddQuickCreationNote(string runId, [FromBody] QuickCreationNoteRequest request, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        if (!Guid.TryParseExact(request.Id, "N", out _) || string.IsNullOrWhiteSpace(request.Text))
            return BadRequest(ApiResponse<object>.Fail("QUICK_CREATION_NOTE_EMPTY", "请输入要补充的要求"));
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run?.QuickCreation == null || (run.ArtifactType != DesignArtifactTypes.WebPage && !run.QuickCreation.BrowserFilm)) return NotFound();
        // Serialize a paused note with retry so it cannot be acknowledged on an abandoned parent.
        var paused = UserPaused(run);
        var key = paused ? "quick-creation-retry:" : "quick-creation-trial:";
        await using var lease = await VideoAssetMutationLease.AcquireAsync(_db, key + run.Id, ct);
        run = await FindOwnedQuickRunAsync(runId, ct);
        if (run?.QuickCreation == null || (run.ArtifactType != DesignArtifactTypes.WebPage && !run.QuickCreation.BrowserFilm)) return NotFound();
        if (run.QuickCreationNotes.Any(note => note.Id == request.Id))
            return Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(run, ct)));
        var filter = Builders<DesignArtifactRun>.Filter;
        if (paused && (!UserPaused(run) || await _db.DesignArtifactRuns.Find(QuickCreationScope()
            & filter.Where(row => row.UserId == run.UserId && row.RetryOfRunId == run.Id
                && row.Status != RunStatuses.Error && row.Status != RunStatuses.Cancelled)).AnyAsync(ct)))
            return Conflict(ApiResponse<object>.Fail("QUICK_CREATION_NOTE_MOVED", "任务已经继续，请从「我的作品」打开最新任务再补充。"));
        if (run.QuickCreation.Trial && await _db.DesignArtifactRuns.Find(QuickCreationScope()
            & filter.Where(row => row.UserId == run.UserId && row.ResumeFilmFromRunId == run.Id
                && row.QuickCreation != null && !row.QuickCreation.Trial)).AnyAsync(ct))
            return Conflict(ApiResponse<object>.Fail("QUICK_CREATION_NOTE_MOVED", "任务已进入续做。请在新任务里补充要求"));
        var eligible = filter.Where(row => row.Id == run.Id && row.UserId == run.UserId
            && ((row.CancelRequestedAt == null && (row.Status == RunStatuses.Queued || row.Status == RunStatuses.Running))
                || (paused && row.Status == RunStatuses.Cancelled && row.CancelRequestedAt != null
                    && row.CancelRequestedByUserId == run.UserId)
                || (row.Status == RunStatuses.Done && row.QuickCreation!.Trial)))
            & !filter.ElemMatch(row => row.QuickCreationNotes, note => note.Id == request.Id);
        var note = new QuickCreationRunNote(request.Id!, request.Text, DateTime.UtcNow);
        if (!FitsQuickCreationNoteTransfer(run.QuickCreationNotes.Append(note)))
            return QuickCreationNoteTransferExceeded();
        var update = Builders<DesignArtifactRun>.Update.Push(row => row.QuickCreationNotes, note);
        var updated = await _db.DesignArtifactRuns.FindOneAndUpdateAsync(eligible, update,
            new FindOneAndUpdateOptions<DesignArtifactRun> { ReturnDocument = ReturnDocument.After }, ct);
        return updated == null
            ? Conflict(ApiResponse<object>.Fail("QUICK_CREATION_NOTE_CLOSED", "这条任务已结束。可以在新版本里补充要求"))
            : Ok(ApiResponse<object>.Ok(await ToQuickRunAsync(updated, ct)));
    }

    // The OpenDesign transfer reader accepts at most 2 MiB of serialized notes.
    // Check the same wire representation, including escaping, with no per-note character cap.
    private static bool FitsQuickCreationNoteTransfer(IEnumerable<QuickCreationRunNote> notes) =>
        JsonSerializer.SerializeToUtf8Bytes(notes.Select(note => new { id = note.Id, text = note.Text })).Length <= 2 * 1024 * 1024;

    private BadRequestObjectResult QuickCreationNoteTransferExceeded() =>
        BadRequest(ApiResponse<object>.Fail("QUICK_CREATION_NOTE_TRANSFER_EXCEEDED", "这次补充内容超出了执行器可接收的容量。可以将资料放入稿件后新建任务。"));

    private static List<QuickCreationRunNote> CarryQuickCreationNotes(DesignArtifactRun run) =>
        run.QuickCreationNotes.Select(note => note with { DeliveredAt = null, Scenes = null }).ToList();

    [HttpPost("/api/quick-creation/runs/{runId}/revisions")]
    public async Task<IActionResult> ReviseQuickCreationFilm(string runId, [FromBody] QuickCreationRevisionRequest request,
        [FromServices] OpenDesignServiceArtifactExecutor recovery, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        if (!Guid.TryParseExact(request.Id, "N", out _) || string.IsNullOrWhiteSpace(request.Text)
            || request.Scene < 1)
            return QuickCreationError("请选择要修改的一幕，并填写要求");
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run?.QuickCreation is not { BrowserFilm: true, Trial: false } input || run.Status != RunStatuses.Done)
            return Conflict(ApiResponse<object>.Fail("REVISION_UNAVAILABLE", "这条成片目前无法单幕修改"));
        await using var lease = await VideoAssetMutationLease.AcquireAsync(_db, "quick-creation-revision:" + run.Id, ct);
        var children = _db.DesignArtifactRuns.Find(QuickCreationScope() & Builders<DesignArtifactRun>.Filter.Where(row =>
            row.UserId == run.UserId && row.QuickCreation!.Revision!.ParentRunId == run.Id));
        var previous = await _db.DesignArtifactRuns.Find(QuickCreationScope() & Builders<DesignArtifactRun>.Filter.Where(row =>
            row.UserId == run.UserId && row.QuickCreation!.Revision!.ParentRunId == run.Id
            && row.QuickCreation.Revision.RequestId == request.Id)).FirstOrDefaultAsync(ct);
        if (previous != null) return Accepted(ApiResponse<object>.Ok(await ToQuickRunAsync(previous, ct)));

        if (QuickCreationCatalog.Find(input.TemplateId)?.GuideSha256 != input.StyleSha256)
            return Conflict(ApiResponse<object>.Fail("STYLE_CHANGED", "原风格版本已变化，原成片可继续观看"));
        var (checkpoint, notRetained) = await recovery.ReadFilmProjectAsync(run, ct);
        if (notRetained)
            return Conflict(ApiResponse<object>.Fail("FILM_CHECKPOINT_NOT_RETAINED", "原分镜素材已不在，原成片可继续观看"));
        if (checkpoint == null || checkpoint.IncompleteScene != null || checkpoint.NarrationClips < checkpoint.CompletedScenes)
            return Conflict(ApiResponse<object>.Fail("FILM_CHECKPOINT_UNAVAILABLE", "暂时无法读取完整分镜，原成片可继续观看"));
        if (request.Scene > checkpoint.CompletedScenes)
            return QuickCreationError("请选择成片中已有的一幕");
        var latest = await children.SortByDescending(row => row.QuickCreation!.Revision!.Number)
            .FirstOrDefaultAsync(ct);
        var version = Math.Max(input.Revision?.Number ?? 1, latest?.QuickCreation?.Revision?.Number ?? 1) + 1;
        var revision = input.ApproveTrial();
        revision.Revision = new QuickCreationRevision(run.Id, version, request.Id!, request.Scene, checkpoint.CompletedScenes, request.Text);
        return await CreateRunCoreAsync(new CreateDesignArtifactRunRequest
        {
            ArtifactType = run.ArtifactType, Instruction = run.Instruction, Title = run.Title,
            AttachmentIds = run.UploadedSources?.Select(item => item.AttachmentId).ToList(),
            DestinationTeamId = run.DestinationTeamId,
        }, revision, run.ReferenceImages, run.DesignDirection, resumeFilm: run, emergenceWorkId: run.EmergenceWorkId);
    }

    internal static bool SameQuickRetry(DesignArtifactRun child, string? resumeFrom, int? scene, QuickCreationRetryRequest request) =>
        child.ResumeFilmFromRunId == resumeFrom && child.RetryFilmSceneIndex == scene
        && (string.IsNullOrWhiteSpace(request.Note)
            || child.QuickCreationNotes.Any(note => note.Id == request.NoteId && note.Text == request.Note));

    [HttpPost("/api/quick-creation/runs/{runId}/retry")]
    public async Task<IActionResult> RetryQuickCreationRun(string runId, [FromBody] QuickCreationRetryRequest request,
        [FromServices] OpenDesignServiceArtifactExecutor recovery, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run?.QuickCreation == null) return NotFound();
        var resume = request.Action is "resume" or "retry-unit";
        var retryFilmScene = request.Action == "retry-unit" ? request.UnitIndex : null;
        if (!CanRecoverQuickRun(run) || (!resume && request.Action != "requeue")
            || (request.Action == "retry-unit" && retryFilmScene is not (>= 1 and <= 100))
            || (resume && run.ArtifactType != DesignArtifactTypes.CodeFilm))
            return Conflict(ApiResponse<object>.Fail("RUN_RETRY_NOT_AVAILABLE", "这条任务目前无法按该操作恢复，原稿仍保留"));
        if (QuickCreationCatalog.Find(run.QuickCreation.TemplateId) is not { } template
            || run.QuickCreation.StyleSha256 != template.GuideSha256)
            return Conflict(ApiResponse<object>.Fail("STYLE_CHANGED", "原风格版本已变化，请先回看原稿再新建"));

        await using var lease = await VideoAssetMutationLease.AcquireAsync(_db, "quick-creation-retry:" + run.Id, ct);
        if (UserPaused(run))
        {
            // A note could have finished saving between the initial read and acquiring the lease.
            var latest = await FindOwnedQuickRunAsync(run.Id, ct);
            if (latest?.QuickCreation == null || !UserPaused(latest))
                return Conflict(ApiResponse<object>.Fail("QUICK_CREATION_PAUSE_CHANGED", "任务状态已变化，请刷新查看最新进度。"));
            run = latest;
        }
        var revisionParent = run.QuickCreation.Revision is { } revision
            ? await FindOwnedQuickRunAsync(revision.ParentRunId, ct) : null;
        if (run.QuickCreation.Revision != null && revisionParent == null)
            return Conflict(ApiResponse<object>.Fail("REVISION_UNAVAILABLE", "原成片已找不到，无法继续单幕修改"));
        var resumeFrom = revisionParent?.Id ?? (resume ? run.Id : null);
        var scene = revisionParent == null ? retryFilmScene : null;
        if (!string.IsNullOrWhiteSpace(request.Note) && (!Guid.TryParseExact(request.NoteId, "N", out _)
            || run.QuickCreationNotes.Any(note => note.Id == request.NoteId && note.Text != request.Note)))
            return QuickCreationError("补充要求未保存，请重新发送。");
        // 旧标签页也可能在升级后再次点继续。先认领本分支已经交付的结果，排队和运行中的任务仍按提交隔离。
        var already = await ReadCompletedFilmRetryAsync(run, ct) ?? await _db.DesignArtifactRuns.Find(row => row.UserId == run.UserId
                && row.QuickCreation != null && row.RetryOfRunId == run.Id && row.DeploymentSlug == DeploymentScope.Current
                && ((row.ResumeFilmFromRunId == resumeFrom && row.RetryFilmSceneIndex == scene)
                    || (run.Status == RunStatuses.Cancelled && (row.Status == RunStatuses.Queued || row.Status == RunStatuses.Running || row.Status == RunStatuses.Committing)))
                && row.Status != RunStatuses.Error && row.Status != RunStatuses.Cancelled)
            .SortByDescending(row => row.CreatedAt).FirstOrDefaultAsync(ct);
        if (already != null)
        {
            if (!SameQuickRetry(already, resumeFrom, scene, request))
                return Conflict(ApiResponse<object>.Fail("QUICK_CREATION_RETRY_CONFLICT",
                    "这条任务已有另一份续做记录。本次操作未提交，请从「我的作品」打开最新任务。"));
            return Accepted(ApiResponse<object>.Ok(await ToQuickRunAsync(already, ct)));
        }
        if (resume && revisionParent == null)
        {
            var (checkpoint, notRetained) = await recovery.ReadFilmProjectAsync(run, ct);
            if (notRetained)
                return Conflict(ApiResponse<object>.Fail("FILM_CHECKPOINT_NOT_RETAINED", "续做素材已不在。原稿仍保留，可以用原稿重新排队"));
            if (checkpoint == null || (retryFilmScene.HasValue && checkpoint.IncompleteScene != retryFilmScene))
                return Conflict(ApiResponse<object>.Fail("FILM_CHECKPOINT_UNAVAILABLE", "暂时取不到对应的分镜或配音。稍后重试，或用原稿重新排队"));
        }
        var notes = CarryQuickCreationNotes(run);
        if (Guid.TryParseExact(request.NoteId, "N", out _) && !string.IsNullOrWhiteSpace(request.Note)
            && notes.All(note => note.Id != request.NoteId))
        {
            notes.Add(new QuickCreationRunNote(request.NoteId!, request.Note, DateTime.UtcNow));
            if (!FitsQuickCreationNoteTransfer(notes))
                return QuickCreationNoteTransferExceeded();
        }
        var attachments = run.UploadedSources?.Select(item => item.AttachmentId).ToList();
        if (!resume && QuickCreationSiteText.NeedsRepair(run))
        {
            var source = run.QuickCreation.Source!;
            string text;
            try
            {
                var entry = await _sites.GetRevisionEntryHtmlAsync(source.Id, run.UserId, ct);
                text = QuickCreationSiteText.Repair(run, entry);
            }
            catch (KeyNotFoundException) { return QuickCreationError("已无法读取来源网页，请在快速创作里上传原稿再生成视频。"); }
            catch (InvalidOperationException error) { return QuickCreationError(error.Message); }
            if (text != run.UploadedSources![0].Content)
            {
                var attachment = await SaveQuickCreationSourceAsync(run.UserId, source, text, ct);
                attachments = [attachment];
                run.QuickCreation.AttachmentIds = [attachment];
            }
        }
        return await CreateRunCoreAsync(new CreateDesignArtifactRunRequest
        {
            ArtifactType = run.ArtifactType, Instruction = run.Instruction, Title = run.Title,
            AttachmentIds = attachments,
            KnowledgeReferences = run.KnowledgeReferences.Count == 0 ? null : run.KnowledgeReferences
                .Select(k => new DesignKnowledgeReferenceRequest { StoreId = k.StoreId, EntryId = k.EntryId, ContentHash = k.ContentHash }).ToList(),
            DestinationTeamId = run.DestinationTeamId,
        }, run.QuickCreation, run.ReferenceImages, run.DesignDirection, retryOfRunId: run.Id, resumeFilm: revisionParent ?? (resume ? run : null),
            retryFilmScene: scene, quickCreationNotes: notes, emergenceWorkId: run.EmergenceWorkId);
    }

    [HttpPost("/api/quick-creation/runs/{runId}/trial/approve")]
    public async Task<IActionResult> ApproveQuickCreationTrial(string runId,
        [FromServices] OpenDesignServiceArtifactExecutor recovery, CancellationToken ct)
    {
        if (!QuickCreationEnabled()) return NotFound();
        var run = await FindOwnedQuickRunAsync(runId, ct);
        if (run?.QuickCreation is not { BrowserFilm: true, Trial: true } input || run.Status != RunStatuses.Done)
            return Conflict(ApiResponse<object>.Fail("TRIAL_NOT_AVAILABLE", "试看还未就绪，请稍后重试"));
        await using var lease = await VideoAssetMutationLease.AcquireAsync(_db, "quick-creation-trial:" + run.Id, ct);
        var already = await _db.DesignArtifactRuns.Find(QuickCreationScope() & Builders<DesignArtifactRun>.Filter.Where(row =>
            row.UserId == run.UserId && row.ResumeFilmFromRunId == run.Id && row.QuickCreation != null && !row.QuickCreation.Trial))
            .SortByDescending(row => row.CreatedAt).FirstOrDefaultAsync(ct);
        if (already != null) return Accepted(ApiResponse<object>.Ok(await ToQuickRunAsync(already, ct)));
        var (checkpoint, notRetained) = await recovery.ReadFilmProjectAsync(run, ct);
        if (notRetained)
            return Conflict(ApiResponse<object>.Fail("FILM_CHECKPOINT_NOT_RETAINED", "续做素材已不在，原试看仍可播放。请回到创作页检查稿件"));
        if (checkpoint is not { CompletedScenes: 2, NarrationClips: >= 2 })
            return Conflict(ApiResponse<object>.Fail("FILM_CHECKPOINT_UNAVAILABLE", "试看仍可播放，暂时取不到续做素材。请稍后再试"));
        var resumedInput = input.ApproveTrial();
        var current = await FindOwnedQuickRunAsync(run.Id, ct);
        resumedInput.Narration = current?.QuickCreationNarrationMix?.Choice ?? input.Narration;
        return await CreateRunCoreAsync(new CreateDesignArtifactRunRequest
        {
            ArtifactType = run.ArtifactType, Instruction = run.Instruction, Title = run.Title,
            AttachmentIds = run.UploadedSources?.Select(item => item.AttachmentId).ToList(),
        }, resumedInput, run.ReferenceImages, run.DesignDirection, retryOfRunId: run.Id, resumeFilm: run, quickCreationNotes: CarryQuickCreationNotes(current ?? run), emergenceWorkId: run.EmergenceWorkId);
    }

    /// <summary>服务端自己读到的正文存成一份资料。同样的内容只有一份，重试和续做都按编号找回它</summary>
    private Task<string> SaveQuickCreationSourceAsync(string userId, QuickCreationSource source, string text, CancellationToken ct) =>
        SaveQuickCreationTextAsync(userId, $"{source.Kind}/{source.StoreId}/{source.Id}", TrimOptional(source.Title, 150) ?? "来源正文",
            text, source.Kind == "kb-entry" ? "kb" : "doc", ct);

    private async Task<string> SaveQuickCreationTextAsync(string userId, string identity, string title, string text, string kind, CancellationToken ct)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        var key = QuickCreationCatalog.Hash(Encoding.UTF8.GetBytes(
            $"quick-source/{userId}/{identity}/{QuickCreationCatalog.Hash(bytes)}/{title}"))[..32];
        await _db.Attachments.ReplaceOneAsync(row => row.AttachmentId == key && row.UploaderId == userId, new Attachment
        {
            AttachmentId = key, UploaderId = userId, FileName = title + ".md",
            MimeType = "text/markdown", Size = bytes.Length, Type = AttachmentType.Document,
            QuickCreationKind = kind, ExtractedText = text,
        }, new ReplaceOptions { IsUpsert = true }, ct);
        return key;
    }

    private FilterDefinition<DesignArtifactRun> QuickCreationScope()
    {
        var f = Builders<DesignArtifactRun>.Filter;
        var scope = DeploymentScope.CurrentDurable;
        return f.Ne(row => row.QuickCreation, null)
            & (scope == null ? f.Eq(row => row.DeploymentSlug, null) : DesignArtifactTimingStats.ScopeFilter(scope));
    }

    internal sealed record FilmAttempt(DateTime CreatedAt, string? RetryOfRunId, string? ResumeFilmFromRunId,
        bool Trial, string Status);

    // 仅在本人查看成片时沿实际重试关系回溯。当前轮次的执行时间仍用于计算进度和预计剩余时间。
    internal static async Task<int?> SubmissionToFilmSecondsAsync(DesignArtifactRun run,
        Func<string, CancellationToken, Task<FilmAttempt?>> lookup, CancellationToken ct)
    {
        if (run.Status != RunStatuses.Done || run.CompletedAt is not { } completed || completed < run.CreatedAt
            || run.QuickCreation is not { BrowserFilm: true, Trial: false, Revision: null }) return null;

        var first = new FilmAttempt(run.CreatedAt, run.RetryOfRunId, run.ResumeFilmFromRunId, false, run.Status);
        if (first.RetryOfRunId != null || first.ResumeFilmFromRunId != null)
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromMilliseconds(750));
            var seen = new HashSet<string>(StringComparer.Ordinal) { run.Id };
            while ((first.RetryOfRunId ?? first.ResumeFilmFromRunId) is { } parentId)
            {
                if (string.IsNullOrWhiteSpace(parentId) || !seen.Add(parentId)
                    || (first.ResumeFilmFromRunId != null && first.ResumeFilmFromRunId != parentId)) return null;
                var parent = await lookup(parentId, deadline.Token);
                if (parent == null || parent.CreatedAt > first.CreatedAt) return null;
                // 完成的试看只有通过「继续制作」才能进入全片，不能串入另一部已完成的作品。
                if (parent.Trial != first.Trial)
                {
                    if (!parent.Trial || parent.Status != RunStatuses.Done || first.ResumeFilmFromRunId != parentId) return null;
                }
                else if (parent.Status is not (RunStatuses.Cancelled or RunStatuses.Error)) return null;
                first = parent;
            }
        }
        var seconds = (completed - first.CreatedAt).TotalSeconds;
        return seconds is > 0 and <= int.MaxValue ? (int)Math.Ceiling(seconds) : null;
    }

    private async Task<int?> ReadSubmissionToFilmSecondsAsync(DesignArtifactRun run, CancellationToken ct)
    {
        try
        {
            return await SubmissionToFilmSecondsAsync(run, async (id, token) =>
                await _db.DesignArtifactRuns.Find(QuickCreationScope() & Builders<DesignArtifactRun>.Filter.Where(row =>
                        row.Id == id && row.UserId == run.UserId && row.QuickCreation!.BrowserFilm
                        && row.QuickCreation.Revision == null && row.QuickCreation.BriefId == run.QuickCreation!.BriefId))
                    .Project(row => new FilmAttempt(row.CreatedAt, row.RetryOfRunId, row.ResumeFilmFromRunId,
                        row.QuickCreation!.Trial, row.Status))
                    .FirstOrDefaultAsync(token), ct);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested
            && ex is MongoException or TimeoutException or OperationCanceledException)
        {
            _logger?.LogWarning("影片首次提交时间暂不可读 run={RunId}", run.Id);
            return null;
        }
    }

    private async Task<bool> ContinuesApprovedTrialAsync(DesignArtifactRun run, CancellationToken ct)
    {
        // 只沿本人的实际续做链回查。重新排队、单幕修改和跨环境记录不能继承确认状态。
        var seen = new HashSet<string>(StringComparer.Ordinal) { run.Id };
        var id = run.ResumeFilmFromRunId;
        while (!string.IsNullOrEmpty(id) && seen.Add(id))
        {
            var parent = await _db.DesignArtifactRuns.Find(QuickCreationScope() & Builders<DesignArtifactRun>.Filter.Where(row =>
                    row.Id == id && row.UserId == run.UserId && row.QuickCreation!.BrowserFilm && row.QuickCreation.Revision == null))
                .Project(row => new { row.Status, row.QuickCreation!.Trial, row.ResumeFilmFromRunId })
                .FirstOrDefaultAsync(ct);
            if (parent == null || parent.Trial) return parent is { Status: RunStatuses.Done };
            if (parent.Status is not (RunStatuses.Cancelled or RunStatuses.Error)) return false;
            id = parent.ResumeFilmFromRunId;
        }
        return false;
    }

    private async Task<DesignArtifactRun?> FindOwnedQuickRunAsync(string runId, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        return await _db.DesignArtifactRuns.Find(QuickCreationScope() & Builders<DesignArtifactRun>.Filter
            .Where(row => row.Id == runId && row.UserId == userId)).FirstOrDefaultAsync(ct);
    }

    private async Task<DesignArtifactRun?> FindSharedQuickRunAsync(string runId, CancellationToken ct)
    {
        var filter = Builders<DesignArtifactRun>.Filter;
        var run = await _db.DesignArtifactRuns.Find(QuickCreationScope() & filter.Where(row => row.Id == runId
                && row.Status == RunStatuses.Done && row.QuickCreation!.Trial != true
                && (row.QuickCreationPublishedSiteId != null || row.QuickCreationVideoHomeTeamId != null)))
            .FirstOrDefaultAsync(ct);
        if (run == null) return null;
        var userId = this.GetRequiredUserId();
        if (run.QuickCreationVideoHomeTeamId is { } homeTeamId
            && (await HttpContext.RequestServices.GetRequiredService<ITeamService>().GetMyTeamIdsAsync(userId, ct)).Contains(homeTeamId))
            return run;
        if (run.QuickCreationPublishedSiteId == null) return null;
        var site = await _sites.GetByIdAsync(run.QuickCreationPublishedSiteId, userId, ct);
        if (site is not { SharedTeamIds.Count: > 0 }) return null;
        if (run.QuickCreation?.BrowserFilm == true && !MatchesQuickSite(run, site.OwnerUserId, site.SourceRef)) return null;
        return run;
    }

    // 只把本人明确要求停止、且执行器已确认停止的任务当作可继续的暂停。
    internal static bool CanReadQuickScene(DesignArtifactRun run) =>
        run.QuickCreation?.BrowserFilm == true && (run.Status == RunStatuses.Running
            || (run.IsPausedByOwner() && run.ExecutionStartedAt.HasValue));

    internal static bool UserPaused(DesignArtifactRun run) => run.IsPausedByOwner();

    internal static bool CanRecoverQuickRun(DesignArtifactRun run) => run.Status == RunStatuses.Error || UserPaused(run);

    private static bool CanHaveFilmRetry(DesignArtifactRun run) =>
        CanRecoverQuickRun(run) && run.ArtifactType == DesignArtifactTypes.CodeFilm
        && run.QuickCreation is { BrowserFilm: true, Revision: null }
        && !string.IsNullOrWhiteSpace(run.UserId) && !string.IsNullOrWhiteSpace(run.Id);

    // 两个入口都只传入 QuickCreationScope 内按时间倒序的本人记录。只认明确的重试关系，不用标题猜测。
    internal static DesignArtifactRun? CompletedFilmRetry(DesignArtifactRun run, IEnumerable<DesignArtifactRun> scopedRuns) =>
        !CanHaveFilmRetry(run) ? null : scopedRuns.FirstOrDefault(row =>
            row.RetryOfRunId == run.Id && row.UserId == run.UserId && row.Id != run.Id
            && (row.ResumeFilmFromRunId == null || row.ResumeFilmFromRunId == run.Id)
            && row.Status == RunStatuses.Done && row.ArtifactType == DesignArtifactTypes.CodeFilm
            && row.QuickCreation is { BrowserFilm: true, Revision: null } input
            && input.BriefId == run.QuickCreation!.BriefId && input.Trial == run.QuickCreation.Trial
            && row.QuickCreationMedia?.BundleBytes > 0);

    private async Task<DesignArtifactRun?> ReadCompletedFilmRetryAsync(DesignArtifactRun run, CancellationToken ct)
    {
        if (!CanHaveFilmRetry(run)) return null;
        var rows = await _db.DesignArtifactRuns.Find(QuickCreationScope() & Builders<DesignArtifactRun>.Filter.Where(row =>
                row.UserId == run.UserId && row.RetryOfRunId == run.Id && row.Status == RunStatuses.Done))
            .SortByDescending(row => row.CreatedAt).ToListAsync(ct);
        return CompletedFilmRetry(run, rows);
    }

    internal static string? OutputProblem(string? code, bool film, bool checkpoint)
    {
        var reason = code switch
        {
            "design_output_too_large" => film ? "影片交付包过大，未能保存成片。" : "网页交付包过大，未能保存成品。可尝试用系统字体和压缩后的配图。",
            "design_output_missing" => film ? "生成服务没有交回影片文件。" : "生成服务没有交回网页文件。",
            "design_output_invalid" => film ? "影片未通过打包校验。" : "网页未通过打包校验。",
            _ => null,
        };
        return reason == null ? null : reason + (checkpoint ? "已保留进度，可接着制作。" : "原稿已保存，可重新排队。");
    }

    internal static string QuickStatus(DesignArtifactRun run) => run.Status switch
    {
        RunStatuses.Cancelled when UserPaused(run) => "paused",
        RunStatuses.Queued => "queued",
        RunStatuses.Running or RunStatuses.Committing => "running",
        RunStatuses.Done when run.QuickCreation?.Trial == true => "trial-ready",
        RunStatuses.Done => "done",
        _ => "failed",
    };

    private static string QuickKind(DesignArtifactRun run) =>
        run.ArtifactType == DesignArtifactTypes.CodeFilm ? "video" : "web";

    private async Task<object> ToQuickRunAsync(DesignArtifactRun run, CancellationToken ct, bool includePrivate = true)
    {
        var input = run.QuickCreation!;
        var status = QuickStatus(run);
        // 暂停、失败重试与确认试看都可能沿用原工程。只有已完成的试看才能证明用户确认过试看。
        var trialApproved = includePrivate && (status is "queued" or "running") && !input.Trial
            && input.BrowserFilm && input.Revision == null && await ContinuesApprovedTrialAsync(run, ct);
        var attachments = includePrivate ? await _db.Attachments.Find(row => row.UploaderId == run.UserId
                && input.AttachmentIds.Contains(row.AttachmentId)).ToListAsync(ct) : new List<Attachment>();
        var byId = attachments.ToDictionary(row => row.AttachmentId);
        var now = DateTime.UtcNow;
        var workEstimate = status is "queued" or "running" ? await QuickCreationWorkEstimateAsync(run, ct) : null;
        var estimate = workEstimate?.Seconds;
        object? queue = null;
        if (status == "queued")
        {
            var slots = OpenDesignTransportResolver.CodeFilmSlots(_configuration);
            var film = run.ArtifactType == DesignArtifactTypes.CodeFilm;
            var bound = film && slots.Any(slot => slot.AbsoluteUri == run.CodeFilmRuntimeSlot);
            var capacity = film && !bound ? Math.Max(1, slots.Count) : 1;
            var f = Builders<DesignArtifactRun>.Filter;
            var scope = QuickQueuePeers(run);
            // 与 HostedSiteEditRunWorker 同步：网页和 PPT 共用一条队列，未配置视频槽时两类交替消费。
            var lane = film ? f.Eq(row => row.ArtifactType, DesignArtifactTypes.CodeFilm)
                : f.Ne(row => row.ArtifactType, DesignArtifactTypes.CodeFilm);
            var pool = slots.Count == 0 ? scope : scope & lane;
            if (bound)
            {
                var slot = f.Eq(row => row.CodeFilmRuntimeSlot, run.CodeFilmRuntimeSlot);
                pool &= slot;
                lane &= slot;
            }
            else if (film && slots.Count > 0)
            {
                lane &= f.Nin(row => row.CodeFilmRuntimeSlot, slots.Select(slot => slot.AbsoluteUri));
            }
            var active = await _db.DesignArtifactRuns.Find(pool & f.In(row => row.Status, new[] { RunStatuses.Running, RunStatuses.Committing }))
                .Project(row => new DesignArtifactRun
                {
                    UserId = row.UserId, Title = row.Title, ExecutionStartedAt = row.ExecutionStartedAt,
                    ArtifactType = row.ArtifactType,
                }).Limit(capacity + 1).ToListAsync(ct);
            var aheadFilter = scope & lane & f.Eq(row => row.Status, RunStatuses.Queued)
                & f.Eq(row => row.CancelRequestedAt, null)
                & (f.Lt(row => row.CreatedAt, run.CreatedAt)
                   | (f.Eq(row => row.CreatedAt, run.CreatedAt) & f.Lt(row => row.Id, run.Id)));
            var ahead = await _db.DesignArtifactRuns.CountDocumentsAsync(aheadFilter, cancellationToken: ct);
            var ownAhead = await _db.DesignArtifactRuns.Find(aheadFilter & f.Eq(row => row.UserId, run.UserId))
                .SortBy(row => row.CreatedAt).Limit(10).ToListAsync(ct);
            var comparable = active.All(row => row.ArtifactType == run.ArtifactType && row.ExecutionStartedAt.HasValue);
            var startInSec = QueueDelay(capacity, ahead, comparable ? estimate : null,
                active.Select(row => ElapsedSeconds(row, now)).ToArray());
            queue = new
            {
                position = ahead + 1, ahead, running = active.Count, capacity, startInSec, shared = slots.Count == 0,
                waitedSec = (int)Math.Max(0, (now - run.CreatedAt).TotalSeconds),
                expectedStartAt = startInSec is > 0 ? now.AddSeconds(startInSec.Value) : (DateTime?)null,
                runningItems = active.Where(row => row.UserId == run.UserId).Select(row => new
                {
                    ownerName = "我", row.Title, kind = QuickKind(row), elapsedSec = ElapsedSeconds(row, now),
                    remainSec = row.ArtifactType == run.ArtifactType && row.ExecutionStartedAt.HasValue && estimate is { } typical
                        && typical > ElapsedSeconds(row, now) ? typical - ElapsedSeconds(row, now) : (int?)null,
                }),
                aheadItems = ownAhead.Select(row => new
                {
                    ownerName = "我", row.Title, kind = QuickKind(row),
                }),
            };
        }
        var elapsedSec = ElapsedSeconds(run, now);
        var remainSec = status == "running" && estimate.HasValue ? Math.Max(0, estimate.Value - elapsedSec) : (int?)null;
        var delivered = includePrivate ? await ReadCompletedFilmRetryAsync(run, ct) : null;
        var sceneProgress = includePrivate && delivered == null && CanReadQuickScene(run)
            ? await HttpContext.RequestServices.GetRequiredService<OpenDesignServiceArtifactExecutor>().ReadFilmSceneProgressAsync(run, ct)
            : null;
        var scenes = sceneProgress?.Select(scene => new
        {
            scene.Index, scene.Status, scene.PreviewRevision,
            title = scene.Index == 1 ? "片头" : $"第 {scene.Index - 1} 幕",
        });
        var stageStatus = status switch { "done" or "trial-ready" => "done", "failed" => "failed", "running" => "running", _ => "pending" };
        var checkProgress = includePrivate && delivered == null && CanRecoverQuickRun(run) && run.ArtifactType == DesignArtifactTypes.CodeFilm
            && (run.Status == RunStatuses.Error || run.ExecutionStartedAt.HasValue);
        var recovery = checkProgress
            ? await HttpContext.RequestServices.GetRequiredService<OpenDesignServiceArtifactExecutor>().ReadFilmProjectAsync(run, ct)
            : default;
        var checkpoint = recovery.Checkpoint;
        var pause = includePrivate && delivered == null && status == "paused" ? new
        {
            at = run.CancelledAt ?? run.UpdatedAt,
            from = run.ExecutionStartedAt.HasValue ? "running" : "queued",
            total = sceneProgress?.Count is > 0 ? sceneProgress.Count : input.Trial ? 2 : input.PlannedScenes,
            // A network timeout is not proof that a checkpoint was deleted.
            progressUnknown = checkProgress && checkpoint == null && !recovery.NotRetained,
            progressExpiresAt = checkpoint == null ? null : QuickCreationFilmCheckpointStorage.ExpiresAt(run),
        } : null;
        var saved = new List<string> { "稿件", "创作要求", "所选风格" };
        if (checkpoint is { CompletedScenes: > 0 }) saved.Add($"已完成的 {checkpoint.CompletedScenes} 幕");
        if (checkpoint is { NarrationClips: > 0 }) saved.Add($"已生成的 {checkpoint.NarrationClips} 段配音");
        var timedOut = run.RuntimeFailure?.Code == "open_design_run_timeout";
        var incompleteScene = timedOut || status == "paused" ? null : checkpoint?.IncompleteScene;
        var hostedSiteId = run.QuickCreationPublishedSiteId
            ?? (status == "done" && run.ArtifactType == DesignArtifactTypes.WebPage ? run.ArtifactSiteId : null);
        var filmSite = input.BrowserFilm && hostedSiteId != null
            ? (await ExistingQuickSitesAsync([run], ct, viewer: status == "done" ? this.GetRequiredUserId() : null)).GetValueOrDefault(run.Id)
            : null;
        var hostingUnavailable = input.BrowserFilm && hostedSiteId != null && filmSite == null;
        if (hostingUnavailable) hostedSiteId = null;
        var failureCode = run.RuntimeFailure?.Code ?? run.LifecycleFailureCode;
        if (includePrivate && delivered == null && status == "failed")
            failureCode = await LastDesignProviderCodeAsync(run, ct) ?? failureCode;
        var classifiedFailure = DescribeQuickCreationFailure(failureCode);
        var outputProblem = OutputProblem(failureCode, run.ArtifactType == DesignArtifactTypes.CodeFilm, checkpoint != null);
        object? failure = delivered == null && status is ("failed" or "paused") ? new
        {
            code = classifiedFailure == null && outputProblem == null ? null : failureCode,
            stageKey = incompleteScene.HasValue ? "scene" : run.PhaseCode,
            unitIndex = incompleteScene,
            completedScenes = checkpoint?.CompletedScenes,
            message = status == "paused" ? checkpoint != null
                    ? "可以补充要求，从已保存的进度继续。"
                    : "原稿已保留。可以先补充要求，再用原稿重新生成。"
                : run.Status == RunStatuses.Cancelled ? "任务已停止，稿件和要求仍可回看"
                : timedOut && checkpoint != null ? "生成超时，已完成的分镜仍保留，可以从断点继续"
                : timedOut ? "生成在规定时间内没有交付成品。可用原稿重新排队"
                : run.PhaseCode == DesignArtifactPhaseCodes.Interrupted ? "生成服务中途失去连接，稿件和要求仍保留"
                : outputProblem != null ? outputProblem
                : failureCode is "workspace_runtime_unavailable" or "open_design_not_ready" or "workspace_container_start_failed"
                    ? "生成服务当时没有就绪，请稍后用原稿重试"
                : failureCode is "workspace_package_invalid" or "workspace_package_hash_mismatch" or "workspace_commit_invalid_response"
                    ? "取回成品时校验没有通过。可用原稿重新排队"
                : run.RuntimeFailure?.Code == "code_film_checkpoint_unavailable" ? "没能取回上次保留的分镜或配音"
                : run.RuntimeFailure?.Code == "code_film_checkpoint_changed" ? "这次恢复改动了已完成的部分，原检查点仍保留"
                : classifiedFailure ?? (incompleteScene.HasValue ? $"第 {incompleteScene} 幕没有完成"
                    : "任务未完成，暂未确认原因。可用原稿重试，持续失败请提供任务链接供排查"),
            saved,
            actions = !includePrivate || !CanRecoverQuickRun(run) ? Array.Empty<string>()
                : incompleteScene.HasValue ? new[] { "retry-unit", "requeue" }
                : checkpoint != null ? new[] { "resume", "requeue" } : new[] { "requeue" },
        } : null;
        return new
        {
            run.Id, run.Title, kind = QuickKind(run), templateId = input.TemplateId, aspect = input.Aspect,
            isOwner = includePrivate,
            videoHome = includePrivate && run.QuickCreationVideoHomeAt.HasValue
                ? new { at = run.QuickCreationVideoHomeAt, teamId = run.QuickCreationVideoHomeTeamId } : null,
            recoveryFromRunId = includePrivate ? run.ResumeFilmFromRunId : null,
            continuation = delivered == null ? null : new { delivered.Id, status = QuickStatus(delivered) },
            contentSource = includePrivate ? input.BriefContentSource : null,
            source = includePrivate ? input.Source : null,
            lessonSources = includePrivate && run.ArtifactType == DesignArtifactTypes.WebPage && run.KnowledgeReferences.Count > 0
                ? run.KnowledgeReferences.Select(k => new { k.StoreId, k.EntryId, k.Title, k.ContentHash }) : null,
            emergenceWorkId = includePrivate ? run.EmergenceWorkId : null,
            project = includePrivate ? input.Project : null,
            carriedAttachmentIds = includePrivate ? input.CarriedAttachmentIds : null,
            linkedSource = includePrivate && run.QuickCreationSourceLinkedAt.HasValue && input.Source is { } origin ? new
            {
                origin.Kind, origin.Id, origin.Title,
                href = origin.Kind == "site" ? $"/web-pages?focusSite={Uri.EscapeDataString(origin.Id)}"
                    : $"/document-store?store={Uri.EscapeDataString(origin.StoreId!)}&entry={Uri.EscapeDataString(origin.Id)}",
            } : null,
            notes = includePrivate ? run.QuickCreationNotes : null,
            revision = includePrivate ? input.Revision : null,
            canPause = includePrivate && !run.CancelRequestedAt.HasValue && run.Status is RunStatuses.Running or RunStatuses.Queued,
            pausing = includePrivate && run.CancelRequestedAt.HasValue && run.Status == RunStatuses.Running,
            canAddNotes = includePrivate && delivered == null && (input.BrowserFilm || run.ArtifactType == DesignArtifactTypes.WebPage)
                && (status == "paused" || (!run.CancelRequestedAt.HasValue && status is "queued" or "running" or "trial-ready")),
            ask = includePrivate ? input.Ask : string.Empty,
            briefUserRequests = includePrivate ? input.BriefUserRequests : null,
            attachments = input.AttachmentIds.Where(byId.ContainsKey).Select(id => ToQuickAttachment(byId[id])),
            status, queue, elapsedSec, failure, remainSec, pause,
            submissionToFilmSec = includePrivate && status == "done" ? await ReadSubmissionToFilmSecondsAsync(run, ct) : null,
            expectedCompleteAt = remainSec is > 0 && run.ExecutionStartedAt.HasValue ? now.AddSeconds(remainSec.Value) : (DateTime?)null,
            estimateBasis = workEstimate?.Basis,
            durationSec = run.QuickCreationNarrationMix?.DurationSec ?? run.QuickCreationMedia?.DurationSec,
            voice = run.QuickCreationNarrationMix?.Choice.VoiceName,
            narration = includePrivate ? run.QuickCreationNarrationMix?.Choice ?? input.Narration : null,
            narrationRevision = run.QuickCreationNarrationMix?.Revision,
            narrationError = includePrivate ? run.QuickCreationNarrationError : null,
            targetDurationSec = input.TargetDurationSec,
            bundleUrl = input.BrowserFilm && (status is "done" or "trial-ready") ? $"/api/quick-creation/runs/{run.Id}/film-bundle" : null,
            bundleBytes = run.QuickCreationMedia?.BundleBytes,
            sceneCount = run.QuickCreationMedia?.SceneCount,
            cover = input.BrowserFilm && status == "done" ? new
            {
                scene = run.BrowserFilmCover?.Scene, revision = run.BrowserFilmCover?.ContentSha256,
                posterUrl = filmSite == null ? null : (HttpContext.RequestServices?.GetService<IAssetStorage>()?.DirectFilms)
                    .Resolve(filmSite.Id, filmSite.Cover),
            } : null,
            trial = input.Trial || trialApproved
                ? new { status = input.Trial ? status == "trial-ready" ? "ready" : "making" : "approved",
                    scenes = 2, seconds = run.QuickCreationNarrationMix?.DurationSec ?? run.QuickCreationMedia?.DurationSec,
                    restScenes = Math.Max(0, (input.PlannedScenes ?? 4) - 2),
                    remainingWorkMinutes = status == "trial-ready" ? QuickCreationDuration.EstimateRemainingWorkMinutes(input.TargetDurationSec) : null }
                : null,
            durationChoice = input.DurationChoiceSec,
            captions = run.QuickCreationNarrationMix?.Captions ?? run.QuickCreationMedia?.Captions,
            captionsBurnedIn = run.QuickCreationMedia?.CaptionsBurnedIn,
            hasSubtitleFreePreview = run.QuickCreationMedia?.HasSubtitleFreePreview,
            stages = new[] { new { key = run.PhaseCode, label = status switch { "failed" => "本次生成未完成", "paused" => "创作已暂停", _ => run.Phase }, status = stageStatus, run.Progress } },
            scenes,
            media = run.ArtifactType == DesignArtifactTypes.CodeFilm && !input.BrowserFilm && status == "done"
                ? new { url = $"/api/design-artifacts/runs/{run.Id}/film.mp4", mime = "video/mp4" } : null,
            previewSiteId = run.ArtifactType == DesignArtifactTypes.WebPage ? run.ArtifactSiteId : null,
            previewHtml = run.ArtifactType == DesignArtifactTypes.WebPage && run.ArtifactSiteId == null ? run.LatestPreviewHtml : null,
            publish = new
            {
                status = hostingUnavailable ? "unavailable" : hostedSiteId != null ? "done" : run.QuickCreationHostingStatus switch
                {
                    QuickCreationHostingWorker.Pending => "publishing",
                    QuickCreationHostingWorker.Failed => "failed",
                    _ => "none",
                },
                error = run.QuickCreationHostingStatus == QuickCreationHostingWorker.Failed ? "网页托管没有保存成功" : null,
                siteId = hostedSiteId, siteTitle = run.Title, at = run.QuickCreationPublishedAt,
            },
            run.CreatedAt, run.UpdatedAt,
        };
    }

    private Task<QuickCreationWorkEstimate?> QuickCreationWorkEstimateAsync(DesignArtifactRun run, CancellationToken ct)
    {
        var cache = HttpContext.RequestServices.GetRequiredService<IMemoryCache>();
        var input = run.QuickCreation!;
        var trial = input.Trial;
        var target = input.TargetDurationSec;
        var film = run.ArtifactType == DesignArtifactTypes.CodeFilm;
        var cacheKey = $"quick-creation-duration:{run.DeploymentSlug}:{run.ArtifactType}:{input.TemplateId}:{trial}:{target}";
        return cache.GetOrCreateAsync<QuickCreationWorkEstimate?>(cacheKey, async entry =>
        {
            entry.AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(1);
            var samples = await _db.DesignArtifactRuns.Find(QuickCreationScope()
                    & Builders<DesignArtifactRun>.Filter.Where(row => row.Status == RunStatuses.Done
                        && row.ArtifactType == run.ArtifactType
                        && (!film || row.QuickCreation!.Trial == trial && row.QuickCreation!.TargetDurationSec == target)
                        && row.ExecutionStartedAt != null && row.CompletedAt != null))
                .SortByDescending(row => row.CompletedAt).Limit(20)
                .Project(row => new { row.QuickCreation!.TemplateId, row.ExecutionStartedAt, row.CompletedAt }).ToListAsync(ct);
            var timings = samples.Select(row => new QuickCreationTimingSample(row.TemplateId,
                (int)(row.CompletedAt!.Value - row.ExecutionStartedAt!.Value).TotalSeconds));
            return QuickCreationDuration.EstimateWork(timings, input.TemplateId, film, trial, target);
        });
    }

    // 入队回执与后台领取可以同时发生。不能把已经被领取的自己当成占用执行位的上一条任务。
    internal static FilterDefinition<DesignArtifactRun> QuickQueuePeers(DesignArtifactRun run)
    {
        var f = Builders<DesignArtifactRun>.Filter;
        return f.Eq(row => row.DeploymentSlug, run.DeploymentSlug) & f.Ne(row => row.Id, run.Id);
    }

    // 第 N 个排队任务按最早腾出的执行位估算，不能每次轮询都把完整制作时长重新加一遍。
    internal static int? QueueDelay(int capacity, long ahead, int? typical, IReadOnlyList<int> elapsed)
    {
        if (capacity < 1 || ahead < 0 || elapsed.Count > capacity) return null;
        if (ahead < capacity - elapsed.Count) return 0;
        if (typical is not > 0 || elapsed.Any(age => age >= typical)) return null;
        var rank = (int)(ahead % capacity) - (capacity - elapsed.Count);
        var first = rank < 0 ? 0 : typical.Value - elapsed.OrderDescending().ElementAt(rank);
        return (int)Math.Min(86_400L, first + Math.Min(86_400L, ahead / capacity) * typical.Value);
    }

    private static int ElapsedSeconds(DesignArtifactRun run, DateTime now) =>
        run.ExecutionStartedAt is { } started ? (int)Math.Max(0, ((run.CompletedAt ?? now) - started).TotalSeconds) : 0;

    internal static QuickCreationProject? ResolveQuickProject(QuickCreationProject page, ProjectDraftView? draft)
    {
        if (draft == null || draft.Recovering || draft.ExecutionStatus is "failed" or "running"
            || page.Revision != draft.Revision || page.Commit != draft.Commit) return null;
        var path = draft.Commit != null
            ? draft.ApprovedPages?.FirstOrDefault(f => f.Path == page.Path)?.Path
            : draft.Files.FirstOrDefault(f => f.Path == page.Path && !string.IsNullOrWhiteSpace(f.PreviewHtml))?.Path;
        return path == null ? null : new QuickCreationProject(page.SessionId, draft.Revision, path, draft.Commit);
    }

    private async Task<IActionResult> SaveQuickCreationAttachmentAsync(
        string name, string mime, string kind, string? content, string? issue, byte[] bytes, IAssetStorage storage, CancellationToken ct,
        QuickCreationProject? project = null)
    {
        StoredAsset? stored = null;
        if (bytes.Length > 0)
        {
            stored = await storage.SaveAsync(bytes, mime, ct, domain: "prd-agent", type: kind == "image" ? "img" : "doc", fileName: name);
            if (string.IsNullOrWhiteSpace(stored.Key))
                return StatusCode(503, ApiResponse<object>.Fail("ATTACHMENT_STORAGE_UNAVAILABLE", "附件暂时无法保存，请在原页面重试"));
        }
        var attachment = new Attachment
        {
            AttachmentId = Guid.NewGuid().ToString("N"), UploaderId = this.GetRequiredUserId(), FileName = name,
            MimeType = mime, Size = bytes.Length, Url = stored?.Url ?? "", StorageKey = stored?.Key,
            Type = kind == "image" ? AttachmentType.Image : AttachmentType.Document,
            QuickCreationProject = project,
            QuickCreationKind = kind, ExtractedText = issue == null ? content : null, QuickCreationReadError = issue,
        };
        await _db.Attachments.InsertOneAsync(attachment, cancellationToken: CancellationToken.None);
        return Ok(ApiResponse<object>.Ok(ToQuickAttachment(attachment)));
    }

    private static object ToQuickAttachment(Attachment attachment) => new
    {
        id = attachment.AttachmentId, kind = attachment.QuickCreationKind, name = attachment.FileName,
        github = attachment.QuickCreationGitHub,
        meta = attachment.QuickCreationGitHub is { } file
            ? $"GitHub · {file.Owner}/{file.Repo} · {file.Branch} · {file.Sha[..8]}"
            : $"{attachment.Size / 1024.0:0.#} KB",
        status = attachment.QuickCreationReadError == null ? "ready" : "failed",
        chars = attachment.ExtractedText?.Length, error = attachment.QuickCreationReadError,
        excerpt = attachment.QuickCreationReadError == null ? attachment.ExtractedText : null,
    };

    private static bool IsPastedManuscriptTitle(string? title) =>
        string.Equals(title?.Trim(), PastedManuscriptTitle, StringComparison.Ordinal);

    internal static string ResolveQuickCreationTitle(Attachment attachment, string fallback, params string?[] titles) =>
        titles.FirstOrDefault(title => !string.IsNullOrWhiteSpace(title) && !IsPastedManuscriptTitle(title))
        ?? ReadQuickCreationSourceTitle(attachment) ?? fallback;

    private static string? ReadQuickCreationSourceTitle(Attachment attachment)
    {
        var name = Path.GetFileNameWithoutExtension(attachment.FileName);
        return IsPastedManuscriptTitle(name) ? ReadPastedManuscriptTitle(attachment.ExtractedText) : name;
    }

    private static string? ReadPastedManuscriptTitle(string? content)
    {
        if (string.IsNullOrWhiteSpace(content)) return null;
        var markdown = DocumentValidator.StripYamlFrontmatter(content.TrimStart('\uFEFF'));
        var document = Markdig.Markdown.Parse(markdown);
        // Only take a real leading heading. A later section or a prose sentence is not a work title.
        if (document.FirstOrDefault() is not HeadingBlock heading) return null;
        var line = markdown.AsSpan(heading.Span.Start);
        var end = line.IndexOfAny('\r', '\n');
        if (end >= 0) line = line[..end];
        var title = TrimOptional(line.Trim().Trim('#').Trim().ToString(), 120);
        return IsPastedManuscriptTitle(title) ? null : title;
    }

    private static string DecodeQuickCreationText(byte[] bytes) => new UTF8Encoding(false, true).GetString(bytes).TrimStart('\uFEFF');

    private static string? GetQuickCreationTextError(string content) =>
        string.IsNullOrWhiteSpace(content) ? "文件没有可读文字，请重新上传或移除" : null;

    private static bool ValidQuickCreationImage(string mime, byte[] bytes) => mime switch
    {
        "image/png" => bytes.AsSpan().StartsWith(new byte[] { 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a }),
        "image/jpeg" => bytes.AsSpan().StartsWith(new byte[] { 0xff, 0xd8, 0xff }),
        "image/webp" => bytes.Length >= 12 && bytes.AsSpan(0, 4).SequenceEqual("RIFF"u8)
            && bytes.AsSpan(8, 4).SequenceEqual("WEBP"u8),
        _ => false,
    };

    private static string? GetQuickCreationImageError(string mime, byte[] bytes)
    {
        const string unreadable = "图片内容无法读取，请重新导出为 PNG、JPEG 或 WebP 后再试";
        if (!ValidQuickCreationImage(mime, bytes)) return unreadable;
        try
        {
            var options = new DecoderOptions { MaxFrames = 1, SkipMetadata = true };
            var info = Image.Identify(options, bytes);
            if (info.Width <= 0 || info.Height <= 0 || (long)info.Width * info.Height > 64L * 1024 * 1024)
                return "参考图像素尺寸过大，请缩小图片后重新上传";
            using var decoded = Image.Load(options, bytes);
            return decoded.Width == info.Width && decoded.Height == info.Height ? null : unreadable;
        }
        catch (Exception error) when (error is UnknownImageFormatException or InvalidImageContentException or NotSupportedException or IOException)
        {
            return unreadable;
        }
    }

    private BadRequestObjectResult QuickCreationError(string message) =>
        BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, message));

    internal static string FreezeBriefUserRequests(IEnumerable<QuickCreationBriefMessage> messages) =>
        string.Join("\n\n", messages
            .Where(message => message.Role == "user" && !AllowsBriefStart(message.Text, true))
            .Select(message => message.Text));

    private async Task<string> SaveBriefManuscriptAsync(QuickCreationBrief brief, CancellationToken ct)
    {
        var text = brief.Manuscript!;
        var key = QuickCreationCatalog.Hash(Encoding.UTF8.GetBytes($"brief/{brief.UserId}/{brief.Id}/{brief.Revision}"))[..32];
        var attachment = new Attachment
        {
            AttachmentId = key, UploaderId = brief.UserId, FileName = "对话创作稿件.md",
            MimeType = "text/markdown", Size = Encoding.UTF8.GetByteCount(text),
            Type = AttachmentType.Document, QuickCreationKind = "doc", ExtractedText = text,
        };
        await _db.Attachments.ReplaceOneAsync(row => row.AttachmentId == key && row.UploaderId == brief.UserId,
            attachment, new ReplaceOptions { IsUpsert = true }, ct);
        return key;
    }
}

public sealed record QuickCreationPreferenceRequest(string? Aspect);
public sealed record QuickCreationTextRequest(string? Name, string? Text, QuickCreationProject? Project = null);
public sealed record QuickCreationEstimateRequest(string? Kind, List<string>? AttachmentIds, JsonElement? Duration);
public sealed record LessonEntryRequest(string AttachmentId, string StoreId, string EntryId);
public sealed record QuickCreationRunRequest(string? Kind, string? TemplateId, string? Ask, List<string>? AttachmentIds, string? Title,
    string? DestinationTeamId = null, string? BriefId = null, int? BriefRevision = null, string? BriefMode = null, JsonElement? Duration = null, bool? Trial = null,
    QuickCreationVoiceRequest? Narration = null, string? Aspect = null, QuickCreationSourceRequest? Source = null,
    /* 从涌现带来的；ReviseRunId 是从哪一支改一版，不传时已经做好的直接打开 */ string? EmergenceWorkId = null, string? ReviseRunId = null,
    List<LessonEntryRequest>? LessonEntries = null);
public sealed record QuickCreationCoverRequest(int Scene);
public sealed record QuickCreationRevisionRequest(string? Id, int Scene, string? Text);
public sealed record QuickCreationNoteRequest(string? Id, string? Text);
public sealed record QuickCreationRetryRequest(string? Action, int? UnitIndex = null, string? NoteId = null, string? Note = null);
