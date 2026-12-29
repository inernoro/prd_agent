using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// 网页托管「向我提问」——访客对着一个托管页面提问，模型只依据该页面正文回答。
///
/// 独立于 WebPagesController 是因为这是唯一一条会烧 token 的路径：门禁、配额、
/// SSE 协议都和网页托管的 CRUD 完全不同族，混在一个 3000 行的控制器里没人找得到。
/// </summary>
[ApiController]
[Route("api/web-pages")]
[Authorize]
public class WebPageAskController : ControllerBase
{
    private readonly IHostedSiteService _siteService;
    private readonly ISiteContentSnapshotService _snapshots;
    private readonly IAskQuotaService _quota;
    private readonly IAskOpeningQuestionGenerator _askOpeners;
    private readonly ILlmGateway _gateway;
    private readonly ILLMRequestContextAccessor _llmRequestContext;
    private readonly MongoDbContext _db;
    private readonly ILogger<WebPageAskController> _logger;

    public WebPageAskController(
        IHostedSiteService siteService,
        ISiteContentSnapshotService snapshots,
        IAskQuotaService quota,
        IAskOpeningQuestionGenerator askOpeners,
        ILlmGateway gateway,
        ILLMRequestContextAccessor llmRequestContext,
        MongoDbContext db,
        ILogger<WebPageAskController> logger)
    {
        _siteService = siteService;
        _snapshots = snapshots;
        _quota = quota;
        _askOpeners = askOpeners;
        _gateway = gateway;
        _llmRequestContext = llmRequestContext;
        _db = db;
        _logger = logger;
    }

    /// <summary>
    /// 解析站点 owner 的个人提问默认值。团队 editor 打开配置或站内提问时，
    /// 不能读取 editor 自己的偏好，否则同一个站点会因访问者不同得到不同开关状态。
    /// </summary>
    private async Task<bool?> GetOwnerAskDefaultAsync(HostedSite site)
    {
        var preferences = await _db.UserPreferences
            .Find(p => p.UserId == site.OwnerUserId)
            .FirstOrDefaultAsync(HttpContext.RequestAborted);
        return preferences?.WebPageAskEnabled;
    }

    private async Task<bool> IsAskOnAsync(HostedSite site)
        => AskAccessPolicy.IsAskOn(
            site.AskEnabled,
            site.WrappedAssetType,
            await GetOwnerAskDefaultAsync(site));

    // ──────────────────────────────────────────────
    // 配置：owner / editor 维护站点的提问开关与题库
    // ──────────────────────────────────────────────

    /// <summary>读站点的提问配置（owner 视角，含题库与配额）。</summary>
    [HttpGet("{siteId}/ask/config")]
    public async Task<IActionResult> GetAskConfig(string siteId)
    {
        var site = await _siteService.GetByIdAsync(siteId, this.GetRequiredUserId());
        if (site == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在或无权访问"));

        // owner 打开设置面板时兜一次：存量站点（本功能上线前就开着提问的）走不到
        // 「刚开启」「刚重传」那两个钩子，题库会一直是空的。排队立刻返回，不拖慢这次读取。
        //
        // 但只对能写的人兜。GetByIdAsync 答的是「看不看得见」，对任一共享团队的成员
        // （含 viewer）都放行；排队生成却是一次写库 + 一次算在 owner 头上的模型调用。
        // 拿可见性当写权限，viewer 打开这一屏就能替 owner 烧钱并改掉他的题库。
        var ownerDefaultAskEnabled = await GetOwnerAskDefaultAsync(site);
        if (await _siteService.CanMaintainAskAsync(siteId, this.GetRequiredUserId()))
            _askOpeners.QueueEnsure(site, ownerDefaultAskEnabled);

        return Ok(ApiResponse<object>.Ok(new
        {
            siteId = site.Id,
            enabled = AskAccessPolicy.IsAskOn(site.AskEnabled, site.WrappedAssetType, ownerDefaultAskEnabled),
            // 有效值与站点自己的三态必须同时返回：null 表示继续继承 owner 全局设置。
            // 配置抽屉只改欢迎语等字段时，不能把有效值误写成站点级覆盖。
            siteEnabled = site.AskEnabled,
            aiReplyEnabled = site.AiReplyEnabled,
            welcome = site.AskWelcome,
            suggestedQuestions = site.AskSuggestedQuestions ?? new List<string>(),
            // 这批题是系统读正文写的还是 owner 自己写的。自动填的值必须看得出来、可改、
            // 说得出依据（minimal-user-input 第 3 条）——否则就是个黑箱。
            // 走 ResolveSource 而不是 `?? "auto"`：存量站点没有这个字段，兜底成 auto 会把
            // owner 手写的题标成「系统读正文生成」，还配一句劝他重新生成的解释。
            questionsSource = AskOpeningQuestions.ResolveSource(site),
            questionsGeneratedAt = site.AskQuestionsGeneratedFor,
            allowAnonymous = site.AskAllowAnonymous,
            dailyLimit = site.AskDailyLimit,
            updatedAt = site.AskConfigUpdatedAt,
            // owner 在这里编辑的是**题库**（候选池），上限是存储上限；
            // 一条分享面板最多显示 maxDisplay 条，是另一回事，别混
            // 能不能开提问是站点形态决定的，面板据此灰掉开关并说明原因
            supported = AskAccessPolicy.UnsupportedReason(site.WrappedAssetType) == null,
            unsupportedReason = AskAccessPolicy.UnsupportedReason(site.WrappedAssetType),
            maxQuestions = AskOpeningQuestions.MaxLibrary,
            maxDisplay = AskOpeningQuestions.MaxDisplay,
            maxQuestionLength = AskOpeningQuestions.MaxLength,
        }));
    }

    /// <summary>写站点的提问配置（仅 owner / editor）。</summary>
    [HttpPut("{siteId}/ask/config")]
    public async Task<IActionResult> UpdateAskConfig(string siteId, [FromBody] AskConfigRequest req)
    {
        if (req == null)
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.CONTENT_EMPTY, "请求体不能为空"));

        // 视频包装站这类没有正文的形态，开关一旦打开每个访客都会吃 422 —— 那是把人耍着玩。
        // 在写库之前拒绝，理由与快照服务、配置面板同一个判定源。
        if (req.Enabled == true || req.AiReplyEnabled == true)
        {
            var existing = await _siteService.GetByIdAsync(siteId, this.GetRequiredUserId());
            if (existing == null)
                return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在或无权访问"));

            var reason = AskAccessPolicy.UnsupportedReason(existing.WrappedAssetType);
            if (reason != null)
                return BadRequest(ApiResponse<object>.Fail("ASK_UNSUPPORTED", reason));
        }

        var site = await _siteService.SetAskConfigAsync(siteId, this.GetRequiredUserId(), new AskConfigUpdate
        {
            Enabled = req.Enabled,
            AiReplyEnabled = req.AiReplyEnabled,
            Welcome = req.Welcome,
            SuggestedQuestions = req.SuggestedQuestions,
            AllowAnonymous = req.AllowAnonymous,
            DailyLimit = req.DailyLimit,
        });

        if (site == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在或无权修改"));

        return Ok(ApiResponse<object>.Ok(new
        {
            siteId = site.Id,
            enabled = await IsAskOnAsync(site),
            siteEnabled = site.AskEnabled,
            aiReplyEnabled = site.AiReplyEnabled,
            welcome = site.AskWelcome,
            suggestedQuestions = site.AskSuggestedQuestions,
            allowAnonymous = site.AskAllowAnonymous,
            dailyLimit = site.AskDailyLimit,
        }));
    }

    /// <summary>
    /// 重新按正文生成开场问题（仅 owner / editor）。
    ///
    /// 与后台那条自动路径的差别只有两点：它是 owner 明确要的，所以**同步等**（几秒钟，
    /// 面板转个圈就好，比让他保存完再刷新猜有没有到位清楚得多）；而且它会先把
    /// 「owner 动过手」的标记清掉——他点这个按钮就是在说「不要我那份了，重读一遍」。
    /// </summary>

    /// <summary>
    /// 「重新生成」开头那一笔清除该不该落下去：这两个字段还得是我刚读到的样子。
    ///
    /// 与 <see cref="RestoreAskSourceFilter"/> 成对——一个守进场、一个守退场。少了这个，
    /// 读与清之间的空隙里别人写的手写题会被悄悄改回 auto，随后被自动生成覆盖。
    /// null 与字段缺失在 Mongo 里都匹配 `{field: null}`，存量没有这个字段的站点因此照常通过。
    /// </summary>
    public static FilterDefinition<HostedSite> ResetAskSourceFilter(
        string siteId, string? expectedSource, DateTime? expectedStamp, DateTime? expectedConfigAt)
    {
        var fb = Builders<HostedSite>.Filter;
        return fb.Eq(s => s.Id, siteId)
               // 配置修订号。前两个字段只认「来源变了」与「生成盖戳了」，漏掉一整类改动：
               // owner 已经是 manual，另一个 editor 又改了一版手写题——来源仍是 manual、
               // 戳仍是空，两个都对得上，于是这一笔照样把他刚写下的那版换成 auto 再覆盖掉。
               // 逐个补字段是补不完的（下一次换成改欢迎语、改额度…），所以这里认修订号本身：
               // SetAskConfigAsync 每次保存都会推它，任何一次配置改动都拦得住。
               & fb.Eq(s => s.AskConfigUpdatedAt, expectedConfigAt)
               & fb.Eq(s => s.AskQuestionsSource, expectedSource)
               // 生成器盖戳不走 SetAskConfigAsync、不推修订号，所以它得单列一条
               & fb.Eq(s => s.AskQuestionsGeneratedFor, expectedStamp);
    }

    /// <summary>
    /// 还原「手写标记」的条件：上面清掉的两笔**都**还是我离开时的样子。
    ///
    /// 单独抽出来是因为它错一个条件不会有任何东西变红。只看版本戳的话，另一个 editor 在
    /// 这 45 秒里保存的手写题会被这一笔改回 auto——SetAskConfigAsync 写 source 但不动戳，
    /// 于是「戳仍为空」照样成立。判据只许有这一处定义，测试直接拿它打真库。
    /// </summary>
    /// <summary>
    /// 把「重新生成」进场时清掉的那两笔（source + 版本戳）还回去。
    ///
    /// 正常出口与异常出口共用这一处：抄两遍就会改一处忘一处，而这两条路要还的是同一件东西。
    /// 还原条件由 <see cref="RestoreAskSourceFilter"/> 把关——只在「这两笔都还是我离开时的
    /// 样子」时才动手，否则会把另一个 editor 在这 45 秒里保存的手写题改回 auto。
    /// </summary>
    private async Task RestorePriorAskSourceAsync(string siteId, string priorSource, DateTime? priorStamp)
    {
        var restore = Builders<HostedSite>.Update.Set(s => s.AskQuestionsSource, priorSource);
        restore = priorStamp.HasValue
            ? restore.Set(s => s.AskQuestionsGeneratedFor, priorStamp.Value)
            : restore.Unset(s => s.AskQuestionsGeneratedFor);
        await _db.HostedSites.UpdateOneAsync(RestoreAskSourceFilter(siteId), restore);
    }

    public static FilterDefinition<HostedSite> RestoreAskSourceFilter(string siteId) =>
        Builders<HostedSite>.Filter.Where(
            s => s.Id == siteId
                 && s.AskQuestionsGeneratedFor == null
                 && s.AskQuestionsSource == AskOpeningQuestions.SourceAuto);

    [HttpPost("{siteId}/ask/questions/regenerate")]
    public async Task<IActionResult> RegenerateAskQuestions(string siteId)
    {
        var site = await _siteService.GetByIdAsync(siteId, this.GetRequiredUserId());
        if (site == null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "站点不存在或无权访问"));

        // 这条会清掉 owner 的手写标记、覆盖他的题库，还会同步烧一次模型调用。
        // 与 SetAskConfigAsync 同一道门：仅 owner / editor。
        if (!await _siteService.CanMaintainAskAsync(siteId, this.GetRequiredUserId()))
            return StatusCode(403, ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "只有站点的所有者或编辑者可以重新生成开场问题"));

        var reason = AskAccessPolicy.UnsupportedReason(site.WrappedAssetType);
        if (reason != null)
            return BadRequest(ApiResponse<object>.Fail("ASK_UNSUPPORTED", reason));

        // 生成只能依据已保存的有效开关；未开启时在清除手写保护和版本戳之前拒绝。
        // 前端的开关可能还只是草稿，不能把一次点击理解为隐式保存或开启提问。
        if (!await IsAskOnAsync(site))
            return BadRequest(ApiResponse<object>.Fail("ASK_DISABLED", "请先开启并保存提问，再生成开场问题。"));

        // 先记下原样。下面那两笔清除是「重新生成」的前提，但这一发**可能一个字都不写**
        // （模型不通 / 已经有一次在跑 / 算完发现被顶掉）。那时如果不把标记还回去，
        // owner 手写的那份题还躺在库里、却已经没了保护：NeedsGeneration 随即判 true，
        // 网关一恢复，下一次读配置或访客打开分享页就把它静默覆盖掉——
        // 而他收到的回复明明是「这次没成功」。本功能声明的不变量是「手写过的永不被自动
        // 覆盖」，在这条路径上等于自己开了个后门。
        var priorSource = site.AskQuestionsSource;
        var priorStamp = site.AskQuestionsGeneratedFor;

        // 清掉 manual 标记与版本戳，否则 NeedsGeneration 会判「这一版算过了」直接返回。
        // 这两笔就是「重新生成」这个动作的全部语义，判据仍只有 NeedsGeneration 一处。
        //
        // 这一笔同样要带 CAS，条件是「这两个字段还是我上面读到的样子」。只按 siteId 清的话，
        // 从上面那次读到这一笔之间的空隙里，另一个 editor 保存的手写题会被这一笔改回 auto，
        // 随后 EnsureAsync 就名正言顺地把他的题覆盖掉——和还原那一笔是同一个洞，只是发生在
        // 更早一步。窗口比还原那边小得多（毫秒级 vs 45 秒），但同样会丢数据，判据成本一样。
        var reset = await _db.HostedSites.UpdateOneAsync(
            ResetAskSourceFilter(siteId, priorSource, priorStamp, site.AskConfigUpdatedAt),
            Builders<HostedSite>.Update
                .Set(s => s.AskQuestionsSource, AskOpeningQuestions.SourceAuto)
                .Unset(s => s.AskQuestionsGeneratedFor));
        if (reset.MatchedCount == 0)
        {
            // 有人在这个空隙里动过这个站点。这一发什么都没做，也不该继续——
            // 继续就等于拿一份过期的读数去覆盖别人刚写下的东西。
            var current = await _db.HostedSites.Find(s => s.Id == siteId).FirstOrDefaultAsync();
            return Ok(ApiResponse<object>.Ok(new
            {
                generated = false,
                // 字段名必须与正常那条返回一致（suggestedQuestions）。抽屉读的是那个名字，
                // 这里写成 questions 它就读到 undefined，`?? []` 把界面上的题清空——
                // 接着 owner 随手加一条保存，就拿这份「空 + 1」覆盖掉另一个 editor 刚写的整份。
                // 我为了堵住并发丢数据才加的这条分支，用一个字段名又开了另一条丢数据的路。
                suggestedQuestions = current?.AskSuggestedQuestions ?? new List<string>(),
                questionsSource = current is null ? AskOpeningQuestions.SourceAuto
                    : AskOpeningQuestions.ResolveSource(current),
                message = "生成期间这个站点的提问设置被别人改过，这一发没有执行。刷新看一眼最新的题，需要的话再点一次。",
            }));
        }

        // CancellationToken.None：owner 关掉抽屉不该取消这次生成（server-authority）。
        // 真正的兜底是生成器内部那 45 秒超时，而不是这条 HTTP 连接活不活着。
        //
        // 必须包在 try 里：上面已经把 source 与版本戳**两笔都清掉了**，还原却写在 await 之后。
        // EnsureAsync 只要在返回结果之前抛出（首次查库、取快照、末尾盖戳任一处失败），
        // 还原就永远不执行——站点停在「source=auto、戳为空」，owner 手写的题当场失去保护，
        // 之后任何一次自动生成（配置读取、分享首访）都能把它覆盖掉。而接口只回一个错误，
        // 没人知道保护已经没了。这正是本功能声明要守的不变量，不能从异常出口漏掉。
        AskOpenerOutcome outcome;
        try
        {
            outcome = await _askOpeners.EnsureAsync(siteId, CancellationToken.None);
        }
        catch
        {
            await RestorePriorAskSourceAsync(siteId, priorSource, priorStamp);
            throw;
        }

        // 只有这三种真的落库了（都走 StampAsync 且匹配上了）；其余都没写，把标记还回去。
        //
        // 还原的条件必须把上面清掉的**两笔都**盖住，只看版本戳会漏掉一种人：
        // 另一个 editor 在这 45 秒里保存了他手写的题。SetAskConfigAsync 会把 source 写成
        // manual，却**不动版本戳**——于是「戳仍为空」照样成立，这一笔就把他刚写下的 manual
        // 改回 auto，他的题当场失去保护。这正是本功能声明要守的那条不变量，不能自己从
        // 后门破掉。所以还原只在「这两笔都还是我离开时的样子」时才动手。
        if (outcome is not (AskOpenerOutcome.Generated
            or AskOpenerOutcome.NoContent
            or AskOpenerOutcome.ModelUnusable))
        {
            await RestorePriorAskSourceAsync(siteId, priorSource, priorStamp);
        }

        var latest = await _db.HostedSites.Find(s => s.Id == siteId).FirstOrDefaultAsync();

        // 四种「没生成出来」的下一步各不相同，压成一句「失败了」等于把已经知道的信息又丢了：
        // 没正文是重试也没用，模型不通是值得等一会儿再点，答得没法用是换正文或换模型。
        // 显式写成 string?：首个分支是 null，靠推断的话「最佳公共类型」在某些编译器版本上会失败
        string? message = outcome switch
        {
            AskOpenerOutcome.Generated => null,
            AskOpenerOutcome.NoContent => "这一页读不出可提问的正文（比如纯视频、纯图的包装站），重试也不会有结果。",
            AskOpenerOutcome.ModelUnusable => "模型读完这一页没写出能用的问题。可以先自己加一条，或者换一版正文再试。",
            AskOpenerOutcome.ModelUnavailable => "模型这会儿调不通（网关没有可用模型池或暂时不可达）。这是暂时的，过一会儿再点一次。",
            AskOpenerOutcome.Busy => "这个站点已经有一次生成在跑了，等它写完就会出现，不用重复点。",
            AskOpenerOutcome.Superseded => "生成期间这个站点的内容被换过（或题库被改成手写），这一批题按旧内容算的，没有保存。可以再点一次按最新内容生成。",
            _ => "提问配置或题库状态已变化，本次未生成。请重新打开设置确认后重试。",
        };

        return Ok(ApiResponse<object>.Ok(new
        {
            siteId,
            // 没生成出来就如实说没有，不摆几句凑数的（no-rootless-tree）
            generated = outcome == AskOpenerOutcome.Generated,
            outcome = outcome.ToString(),
            suggestedQuestions = latest?.AskSuggestedQuestions ?? new List<string>(),
            questionsSource = latest == null
                ? AskOpeningQuestions.SourceAuto
                : AskOpeningQuestions.ResolveSource(latest),
            message,
        }));
    }

    // ──────────────────────────────────────────────
    // 提问：站内（登录）与分享（可匿名）两个入口
    // ──────────────────────────────────────────────

    /// <summary>
    /// 提问请求体的字节上限。
    ///
    /// 历史预算（8 条 × 2000 字 / 总 6000 字）是在**模型绑定之后**才生效的，而绑定本身
    /// 已经把整个 body 读进内存并解析成对象了。分享路径是匿名可达的，拿一个公开分享 token
    /// 就能反复投递接近 Kestrel 全局上限的大 body，并发几路就是一条现成的内存耗尽路径。
    /// 所以要在**读之前**先按字节卡住。
    ///
    /// 取值：6000 字总预算按 UTF-8 最坏 4 字节/字算是 24KB，问题本身 500 字，
    /// 再留出 JSON 结构与转义的余量，64KB 足够宽松，同时远小于全局上限。
    /// </summary>
    private const long AskRequestBodyLimitBytes = 64 * 1024;

    /// <summary>站内提问（登录用户对自己有权访问的站点）。</summary>
    [HttpPost("{siteId}/ask/stream")]
    [RequestSizeLimit(AskRequestBodyLimitBytes)]
    public async Task AskStream(string siteId, [FromBody] AskStreamRequest req)
    {
        var userId = this.GetRequiredUserId();
        var site = await _siteService.GetByIdAsync(siteId, userId);

        // 门禁判定必须全部走完再写第一个 SSE 字节 —— 一旦开始写流，HTTP 状态码就已经
        // 是 200 了，前端拿不到 401/403/429，只能从流里读一条 error 事件。
        if (site == null)
        {
            await WriteJsonErrorAsync(404, ErrorCodes.NOT_FOUND, "站点不存在或无权访问");
            return;
        }
        if (!await IsAskOnAsync(site))
        {
            await WriteJsonErrorAsync(403, "ASK_DISABLED", "这个页面没有开启提问");
            return;
        }

        await RunAskAsync(site, req, userId, shareToken: null);
    }

    /// <summary>
    /// 经分享链接读一眼配额还剩多少（只读，不消耗）。
    ///
    /// 面板打开时问一次，让访客一开始就知道还能问几次——而不是问到被拒才发现有上限
    /// （预期管理：任何时候都该知道自己还能做多少）。
    ///
    /// 门禁与提问那条**完全一致**（同一个 ResolveShareSiteAsync + 同样的合集/开关/匿名判定）：
    /// 少判一条就等于拿这个端点当侧信道，能探出「某个站点今天被问了多少次」。
    /// </summary>
    [HttpGet("shares/view/{token}/ask/quota")]
    [AllowAnonymous]
    public async Task<IActionResult> AskQuotaByShare(string token, [FromQuery] string? siteId, [FromQuery] string? password)
    {
        var viewerUserId = User.Identity?.IsAuthenticated == true ? this.GetRequiredUserId() : null;
        var resolved = await _siteService.ResolveShareSiteAsync(token, siteId, password, viewerUserId);
        if (resolved.Error != null)
        {
            if (resolved.HttpStatus == 429 && resolved.RetryAfterSeconds is { } ra && ra > 0)
                Response.Headers["Retry-After"] = ra.ToString();
            return StatusCode(resolved.HttpStatus, ApiResponse<object>.Fail(resolved.ErrorCode ?? ErrorCodes.NOT_FOUND, resolved.Error));
        }
        if (AskAccessPolicy.IsCollectionShare(resolved.Share?.ShareType))
            return StatusCode(403, ApiResponse<object>.Fail("ASK_DISABLED", "合集分享暂不支持提问"));

        var site = resolved.Site!;
        if (!await IsAskOnAsync(site))
            return StatusCode(403, ApiResponse<object>.Fail("ASK_DISABLED", "这个页面没有开启提问"));
        if (viewerUserId == null && !site.AskAllowAnonymous)
            return StatusCode(401, ApiResponse<object>.Fail(ErrorCodes.UNAUTHORIZED, "这个页面需要登录后才能提问"));

        // IP 与提问路径同源（GetAbuseControlClientIp），否则读到的是另一个配额桶的数
        var snapshot = await _quota.PeekAsync(site.Id, viewerUserId, HttpContext.GetAbuseControlClientIp(), site.AskDailyLimit);
        if (snapshot == null)
        {
            // 读不到就如实说读不到，让前端什么都不显示——不编一个数（no-rootless-tree）
            return Ok(ApiResponse<object>.Ok(new { available = false }));
        }

        return Ok(ApiResponse<object>.Ok(new
        {
            available = true,
            siteRemaining = snapshot.SiteRemaining,
            siteLimit = snapshot.SiteLimit,
            visitorRemaining = snapshot.VisitorRemaining,
            visitorLimit = snapshot.VisitorLimit,
        }));
    }

    /// <summary>经分享链接提问（匿名或登录，取决于站点的 AllowAnonymous 开关）。</summary>
    [HttpPost("shares/view/{token}/ask/stream")]
    [AllowAnonymous]
    [RequestSizeLimit(AskRequestBodyLimitBytes)]
    public async Task AskStreamByShare(string token, [FromBody] AskStreamRequest req)
    {
        var viewerUserId = User.Identity?.IsAuthenticated == true ? this.GetRequiredUserId() : null;

        // 分享门禁（撤销 / 过期 / 可见性 / 密码 + 滑动窗口限流）与站点归属校验，
        // 全部复用 ResolveShareSiteAsync —— 与正文代理、评论走同一套判定源。
        var resolved = await _siteService.ResolveShareSiteAsync(token, req?.SiteId, req?.Password, viewerUserId);
        if (resolved.Error != null)
        {
            if (resolved.HttpStatus == 429 && resolved.RetryAfterSeconds is { } ra && ra > 0)
                Response.Headers["Retry-After"] = ra.ToString();
            await WriteJsonErrorAsync(resolved.HttpStatus, resolved.ErrorCode ?? ErrorCodes.NOT_FOUND, resolved.Error);
            return;
        }

        // 合集分享一律不许提问 —— 这条**必须在执行路径上再判一次**。
        //
        // 展示路径（ShareViewResult.Ask）已经按同一判据不返回入口，但「前端不显示」
        // 不是访问控制：拿着合集 token 的人可以直接 POST 里面某个开了提问的 siteId，
        // 一路走到付费的模型调用。策略存在却只接了展示那一半，正是
        // predicate-and-wiring-discipline 形状 2（建了一半的接线）。
        if (AskAccessPolicy.IsCollectionShare(resolved.Share?.ShareType))
        {
            await WriteJsonErrorAsync(403, "ASK_DISABLED", "合集分享暂不支持提问");
            return;
        }

        var site = resolved.Site!;
        if (!await IsAskOnAsync(site))
        {
            await WriteJsonErrorAsync(403, "ASK_DISABLED", "这个页面没有开启提问");
            return;
        }
        if (viewerUserId == null && !site.AskAllowAnonymous)
        {
            await WriteJsonErrorAsync(401, ErrorCodes.UNAUTHORIZED, "这个页面需要登录后才能提问");
            return;
        }

        using var admittedShare = viewerUserId is null
            ? PrdAgent.Core.Security.TaskExecutionContext.Enter(await HttpContext.RequestServices
                .GetRequiredService<PrdAgent.Api.Services.BackgroundTasks.TaskAdmissionService>()
                .AdmitVerifiedIntegrationAsync(HttpContext, site.OwnerUserId, $"site-share:{resolved.Share!.Id}", CancellationToken.None))
            : null;
        await RunAskAsync(site, req, viewerUserId, shareToken: token);
    }

    // ──────────────────────────────────────────────
    // 共用主流程
    // ──────────────────────────────────────────────

    private async Task RunAskAsync(HostedSite site, AskStreamRequest? req, string? userId, string? shareToken)
    {
        var question = ReadingSkills.Question(req?.Question, req?.ReadingSkill);
        if (question.Length == 0)
        {
            await WriteJsonErrorAsync(400, ErrorCodes.CONTENT_EMPTY, "请输入问题");
            return;
        }
        // 超长拒绝而不是截断，理由见 AskAccessPolicy.IsQuestionTooLong
        if (AskAccessPolicy.IsQuestionTooLong(question))
        {
            await WriteJsonErrorAsync(
                400,
                ErrorCodes.CONTENT_EMPTY,
                $"问题太长了（{question.Length} 字），请精简到 {AskAccessPolicy.MaxQuestionLength} 字以内");
            return;
        }

        var skill = req?.ReadingSkill == null ? null : await ReadingSkills.ResolveAsync(_db, HttpContext, userId, req.ReadingSkill);
        if (req?.ReadingSkill != null && skill == null)
        {
            await WriteJsonErrorAsync(400, "SKILL_UNAVAILABLE", ReadingSkills.Unavailable);
            return;
        }
        var followUps = new ReadingAnswerStream(req?.IncludeFollowUps == true);

        // 配额也在写流之前判 —— 超限要让前端拿到 429 + Retry-After，而不是流里一条 error。
        //
        // IP 必须走 GetAbuseControlClientIp，不能用 GetRealClientIp。
        // 后者是给统计用的，它**无条件采信** X-Real-IP / X-Forwarded-For；分享路径匿名可达，
        // 攻击者每次换一个头就换一个配额桶，10 次/小时的匿名闸形同虚设，站点主付费的日额度
        // 会被迅速啃光。前者只在对端是回环/私网（即我方反代）时才采信该头，
        // 与 RateLimitMiddleware 用的是同一个判据。
        var clientIp = HttpContext.GetAbuseControlClientIp();
        var decision = await _quota.TryConsumeAsync(site.Id, userId, clientIp, site.AskDailyLimit);
        if (!decision.Allowed)
        {
            if (decision.RetryAfterSeconds is { } ra && ra > 0)
                Response.Headers["Retry-After"] = ra.ToString();
            // 维度必须透出去：撞的是「你问得太频繁」还是「这个站点今天问完了」，
            // 对访客是两件完全不同的事——前者等一小时或登录换更宽的额度就行，
            // 后者等到明天、或者去评论区找作者。之前两种都压成 QUOTA_EXCEEDED，
            // 前端只能给一句笼统的「额度用完了」，把这里算好的信息又丢了一遍。
            // 不复用 QUOTA_EXCEEDED 承载维度：它是全站通用码（模型额度等也在用）。
            var quotaCode = decision.Scope switch
            {
                "visitor" => "ASK_QUOTA_VISITOR",
                "site-daily" => "ASK_QUOTA_SITE_DAILY",
                _ => "QUOTA_EXCEEDED",
            };
            await WriteJsonErrorAsync(429, quotaCode, decision.Reason ?? "提问次数已达上限");
            return;
        }

        // 正文快照也在写流之前取：读不到正文时要如实告诉用户，而不是让模型对着空气编。
        var snapshot = await _snapshots.GetAsync(site);
        if (snapshot.Unavailable != null)
        {
            // 这一条根本没碰上游、没花钱，配额得退回去。
            // 尤其是对象存储暂时读不到的时候：用户会反复重试，不退的话额度先被烧光，
            // 等存储恢复了反而问不了了——用一次故障换掉一整个窗口的可用性。
            //
            // 只退自己真扣过的那一格：Redis 不可用时判定是「放行但没扣」，这时候退
            // 减掉的是别人已经扣进去的计数，并发几个 fail-open 请求还会反复减。
            if (decision.Consumed)
                await _quota.RefundAsync(decision, site.Id);
            await WriteJsonErrorAsync(422, "ASK_NO_CONTENT", snapshot.Unavailable);
            return;
        }

        // ── 到这里所有门禁都过了，开始写 SSE ──
        Response.ContentType = "text/event-stream";
        Response.Headers.CacheControl = "no-cache";
        Response.Headers.Connection = "keep-alive";

        // 会话在 try 里建：EnsureSessionAsync 要读写 Mongo，它抛出来的时候配额已经扣了、
        // 一个字都还没生成——退款守卫必须罩得住这一段，否则一次数据库抖动就白吃一次额度，
        // 反复抖动能把站点当天的额度耗光。所以退款函数与它依赖的状态都提到 try 之前声明。
        HostedSiteAskSession? session = null;
        var answer = new StringBuilder();
        var startedAt = DateTime.UtcNow;
        string? model = null;
        string? platform = null;
        var sentModel = false;

        // 等首字期间必须持续有流量：模型 TTFT 几十秒是常态，而这段时间 await foreach 一个字节
        // 都不写，中间任何带 idle timeout 的反代都会掐掉一条本来健康的连接（前端只会看到
        // 「连接中断」）。同时这也是 AGENTS.md §6 的要求——静止超过 2 秒即体验缺陷。
        using var heartbeatCts = new CancellationTokenSource();
        var heartbeat = RunHeartbeatAsync(startedAt, () => answer.Length > 0, heartbeatCts.Token);

        // 一个字都没生成出来的失败，配额得退回去——与上面「读不到正文」那档同一个道理：
        // 用户一定会重试，不退的话额度先被烧光，等故障恢复了反而问不了了，
        // 用一次故障换掉一整个窗口的可用性。真栽过：网关没配模型池那阵子，每问一次
        // 界面显示「回答失败了」而右上角的剩余次数照样减一，用户看着自己的额度白白流走。
        //
        // 判据是**有没有产出**，不是有没有报错：答到一半断掉的那种 token 已经花了，不退。
        // 抽成一个本地函数是因为两条失败出口（网关 Error chunk、外层 catch）都要走它，
        // 抄两遍就会改一处忘一处。
        //
        // 还必须**只退一次**。两条内层出口（网关 Error chunk、空答案）退完之后都要写一条
        // SSE error，而那两处的 WriteSse 没有像 typing 那样吞 ObjectDisposedException：
        // 访客此时已经断开的话它就抛出来，落到外层 catch，退款函数第二次执行——
        // 而 answer 仍是空、decision.Consumed 仍是 true，两个条件照旧成立，于是退了两次。
        // 站点那个计数是**所有访客共用**的，多退一次就是把别人的用量抹掉，配额闸就漏了。
        var refunded = false;
        async Task RefundIfNothingProducedAsync()
        {
            // 三个条件的唯一判定源在 AskAccessPolicy.ShouldRefundQuota，这里不重写一遍。
            if (!AskAccessPolicy.ShouldRefundQuota(refunded, answer.Length, decision.Consumed)) return;
            // 先置位再退：RefundAsync 自己抛出时，宁可这一次没退成（用户少一次额度），
            // 也不能让下一条出口再退一遍（那是把别人的用量抹掉，坏的是共用计数）。
            refunded = true;
            await _quota.RefundAsync(decision, site.Id);
        }

        try
        {
            session = await EnsureSessionAsync(site, userId, shareToken, req?.SessionId);
            await WriteSseAsync("session", new { sessionId = session.Id });
            await WriteSseAsync("phase", new
            {
                phase = "preparing",
                message = snapshot.Truncated
                    ? "已读取本页部分内容，正在核对相关段落…"
                    : "已读取本页内容，正在思考…",
            });

            // 历史由客户端提交，且分享路径是匿名可达的——只限条数不限长度等于没限：
            // 直接打端点的人可以塞几条几 MB 的字符串，一次就把站点主的额度啃掉一大块。
            // 配额闸数的是「请求次数」，拦不住「单次超大」，所以这里必须按字符预算裁剪。
            // 先滤掉 null 元素再取字段：`{"history":[null]}` 是合法 JSON，System.Text.Json
            // 会照样放一个 null 进列表（元素上的非空标注不是运行时约束）。不滤就在这里 NRE，
            // 而此刻配额已经扣了、快照已经建了、会话已经落库了，用户拿到的是一条断掉的 SSE。
            var history = AskHistoryBudget.Trim(
                (req?.History ?? new List<AskHistoryItem>())
                    .Where(h => h != null)
                    .Select(h => (h.Role, h.Content)));

            var evidence = new WebPageAskEvidence(snapshot.Text);
            var messages = new JsonArray
            {
                new JsonObject { ["role"] = "system", ["content"] = WebPageAskPrompt.Build(snapshot)
                    + (skill == null ? "" : ReadingSkills.Instruction)
                    + (req?.IncludeFollowUps == true ? ReadingAnswerStream.Instruction : "") },
            };
            foreach (var (role, content) in history)
                messages.Add(new JsonObject { ["role"] = role, ["content"] = content });
            messages.Add(new JsonObject { ["role"] = "user", ["content"] = WebPageAskPrompt.BuildUserMessage(
                site, evidence, question, skill, req?.IncludeFollowUps == true ? ReadingAnswerStream.Seen(req.SeenFollowUps) : null) });

            // 匿名访客没有 userId：记在站点 owner 账上。提问烧的本来就是 owner 的额度，
            // 账单归属也是对的。这个身份要同时给到 Context（跨进程）与 LlmRequestContext（进程内）。
            var billingUserId = userId ?? site.OwnerUserId;
            var requestId = Guid.NewGuid().ToString("N");

            var gatewayRequest = new GatewayRequest
            {
                AppCallerCode = AppCallerRegistry.Admin.WebHosting.Ask,
                ModelType = ModelTypes.Chat,
                Stream = true,
                ForwardAvailableThinking = true,
                // Context 必须显式填。网关跑在 http 模式（生产主路径）时请求要跨进程，
                // 进程内的 LlmRequestContext 过不去——serving 侧拿不到 UserId，
                // 访问控制会以 "User not found" 的形式拒掉整条请求（llm-gateway 规则记着这个坑）。
                // 只 BeginScope 不填 Context，整个功能会直接挂掉。
                Context = new GatewayRequestContext
                {
                    RequestId = requestId,
                    SessionId = session.Id,
                    UserId = billingUserId,
                },
                RequestBody = new JsonObject
                {
                    ["messages"] = messages,
                    // 这是"照着这一页回答"，不是创作：温度压低，减少发散编造
                    ["temperature"] = 0.2,
                    ["max_tokens"] = WebPageAskPrompt.MaxOutputTokens,
                },
            };

            // 网关取不到 UserId 会以 "User not found" 的形式炸在运行时（llm-gateway 规则）。
            // 匿名访客没有 userId，这里退到站点 owner —— 提问烧的本来就是 owner 的额度，
            // 记在 owner 账上既能通过访问控制，账单归属也是对的。
            using var _ = _llmRequestContext.BeginScope(new LlmRequestContext(
                RequestId: requestId,
                GroupId: null,
                SessionId: session.Id,
                UserId: billingUserId,
                ViewRole: null,
                DocumentChars: snapshot.Text.Length,
                DocumentHash: null,
                SystemPromptRedacted: $"[WEB_HOSTING_ASK:site={site.Id}:anon={userId == null}]",
                RequestType: "chat",
                AppCallerCode: AppCallerRegistry.Admin.WebHosting.Ask));

            await PersistMessageAsync(session, site, "user", question, snapshot.Text.Length, null, null, null, null);

            // CancellationToken.None：客户端断开不取消服务端任务（server-authority 规则）。
            await foreach (var chunk in _gateway.StreamAsync(gatewayRequest, CancellationToken.None))
            {
                if (chunk.Type == GatewayChunkType.Start && !sentModel && chunk.Resolution != null)
                {
                    sentModel = true;
                    model = chunk.Resolution.ActualModel;
                    platform = chunk.Resolution.ActualPlatformName;
                    await WriteSseAsync("model", new { model, platform });
                }
                else if (chunk.Type == GatewayChunkType.Thinking && !string.IsNullOrEmpty(chunk.Content))
                {
                    try { await WriteSseAsync("thinking", new { text = chunk.Content }); }
                    catch (ObjectDisposedException) { /* 客户端走了，继续完成正文并落库 */ }
                }
                else if (chunk.Type == GatewayChunkType.Text && !string.IsNullOrEmpty(chunk.Content))
                {
                    var text = followUps.Push(chunk.Content);
                    if (text.Length == 0) continue;
                    var firstText = answer.Length == 0;
                    answer.Append(text);
                    try
                    {
                        if (firstText)
                            await WriteSseAsync("phase", new { phase = "answering", message = "正在回答…" });
                        await WriteSseAsync("typing", new { text });
                    }
                    catch (ObjectDisposedException) { /* 客户端走了，继续攒完整答案并落库 */ }
                }
                else if (chunk.Type == GatewayChunkType.Error)
                {
                    var err = chunk.Error ?? chunk.Content ?? "网关返回未知错误";
                    _logger.LogError("网页托管提问 网关错误 site={SiteId}: {Error}", site.Id, err);
                    await RefundIfNothingProducedAsync();
                    await PersistMessageAsync(session, site, "assistant", answer.ToString(),
                        snapshot.Text.Length, model, platform, Elapsed(startedAt), err);
                    // 只复用网关已有的有限错误码与用户文案，原始诊断仍不回给访客。
                    var publicError = PublicGatewayError(chunk.ErrorCode, "ASK_UPSTREAM_ERROR");
                    await WriteSseAsync("error", new { code = publicError.Code, message = publicError.Message });
                    return;
                }
            }

            answer.Append(followUps.Remaining);
            // 流正常收尾、却一个字都没吐出来。这不是成功——上游允许这种形状
            // （LlmGateway.StreamAsync 对空响应只记一条 warning 就放行），落到这里如果照旧
            // 报 done，访客看到的是一个空气泡被标成「答完了」，而额度已经扣掉且不会退。
            // 与「网关报错」同样处置：退额度、把失败原因落进消息记录、回 error。
            if (string.IsNullOrWhiteSpace(answer.ToString()))
            {
                const string emptyReason = "上游流正常结束但没有产出任何内容";
                _logger.LogWarning("网页托管提问 空答案 site={SiteId}: {Reason}", site.Id, emptyReason);
                await RefundIfNothingProducedAsync();
                await PersistMessageAsync(session, site, "assistant", string.Empty,
                    snapshot.Text.Length, model, platform, Elapsed(startedAt), emptyReason);
                await WriteSseAsync("error", new { code = "ASK_EMPTY_ANSWER", message = PublicErrorMessage });
                return;
            }

            var finalText = evidence.CompleteAnswer(answer.ToString());
            var ratingToken = AskAnswerRating.CreateToken();
            var savedAnswer = await PersistMessageAsync(session, site, "assistant", finalText,
                snapshot.Text.Length, model, platform, Elapsed(startedAt), null, AskAnswerRating.Hash(ratingToken));

            try
            {
                await WriteSseAsync("done", new
                {
                    elapsedMs = Elapsed(startedAt),
                    truncated = snapshot.Truncated,
                    // 流结束时以服务端核对编号并附原文后的版本替换临时文本。
                    text = finalText,
                    followUps = followUps.Questions(),
                    // 消息落库失败时仍返回答案，但不签发无法保存的评分控件。
                    messageId = savedAnswer?.Id,
                    ratingToken = savedAnswer == null ? null : ratingToken,
                });
            }
            catch (ObjectDisposedException) { }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "网页托管提问失败 site={SiteId}", site.Id);
            await RefundIfNothingProducedAsync();
            // 会话还没建起来就炸的那种（EnsureSessionAsync 自己抛）没有可落库的对象——
            // 这时候仍要退款、仍要给用户一条 error，只是这条消息无处可挂。
            if (session != null)
                await PersistMessageAsync(session, site, "assistant", answer.ToString(),
                    snapshot.Text.Length, model, platform, Elapsed(startedAt), ex.Message);
            var publicError = PublicGatewayError(
                (ex as GatewayRouteFailureException)?.FailureCode, "ASK_FAILED");
            await WriteSseAsync("error", new { code = publicError.Code, message = publicError.Message });
        }
        finally
        {
            // 无论正常收尾、网关报错还是异常，心跳都必须停——否则它会继续往一个已经写完
            // 或已经断掉的响应上写，把 done 之后的流搅乱。
            heartbeatCts.Cancel();
            try { await heartbeat; } catch { /* 收尾异常不该盖掉真正的失败原因 */ }
        }
    }

    private async Task<HostedSiteAskSession> EnsureSessionAsync(
        HostedSite site, string? userId, string? shareToken, string? sessionId)
    {
        if (!string.IsNullOrWhiteSpace(sessionId))
        {
            var existing = await _db.HostedSiteAskSessions
                .Find(s => s.Id == sessionId && s.SiteId == site.Id)
                .FirstOrDefaultAsync();
            if (existing != null)
            {
                await _db.HostedSiteAskSessions.UpdateOneAsync(
                    s => s.Id == existing.Id,
                    Builders<HostedSiteAskSession>.Update
                        .Set(s => s.LastActiveAt, DateTime.UtcNow)
                        .Inc(s => s.MessageCount, 1));
                return existing;
            }
        }

        var session = new HostedSiteAskSession
        {
            SiteId = site.Id,
            SiteOwnerUserId = site.OwnerUserId,
            ShareToken = shareToken,
            VisitorUserId = userId,
            // 共享 Mongo 下不盖戳，owner 的会话列表里会混进其它部署的记录
            DeploymentSlug = DeploymentScope.Current,
            MessageCount = 1,
        };
        await _db.HostedSiteAskSessions.InsertOneAsync(session);
        return session;
    }

    private async Task<HostedSiteAskMessage?> PersistMessageAsync(
        HostedSiteAskSession session, HostedSite site, string role, string content,
        int contextChars, string? model, string? platform, int? elapsedMs, string? error, string? ratingTokenHash = null)
    {
        // 空答案且没有错误 = 什么都没发生，不值得落一条空记录
        if (string.IsNullOrWhiteSpace(content) && error == null) return null;

        try
        {
            var message = new HostedSiteAskMessage
            {
                SessionId = session.Id,
                SiteId = site.Id,
                Role = role,
                Content = content,
                Model = model,
                PlatformName = platform,
                ContextChars = contextChars,
                ElapsedMs = elapsedMs,
                Error = error,
                RatingTokenHash = ratingTokenHash,
                DeploymentSlug = DeploymentScope.Current,
            };
            await _db.HostedSiteAskMessages.InsertOneAsync(message, cancellationToken: CancellationToken.None);
            return message;
        }
        catch (Exception ex)
        {
            // 落库失败不该让已经答完的内容丢给用户一个错误
            _logger.LogWarning(ex, "网页托管提问：消息落库失败 session={SessionId}", session.Id);
            return null;
        }
    }

    private static int Elapsed(DateTime startedAt)
        => (int)(DateTime.UtcNow - startedAt).TotalMilliseconds;

    /// <summary>
    /// 在开流之前返回普通 JSON 错误（带真实 HTTP 状态码）。
    /// 一旦写了 SSE 首字节就只能走 error 事件，所以所有门禁都必须赶在这之前判完。
    /// </summary>
    private async Task WriteJsonErrorAsync(int status, string code, string message)
    {
        Response.StatusCode = status <= 0 ? 400 : status;
        Response.ContentType = "application/json; charset=utf-8";
        var json = JsonSerializer.Serialize(ApiResponse<object>.Fail(code, message), new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        });
        await Response.WriteAsync(json);
    }

    /// <summary>
    /// 回给访客的通用失败文案。
    ///
    /// 分享路径是**匿名可达**的，任何拿到 token 的人都能读到这条 SSE。上游/网关的原始错误里
    /// 常带着模型名、路由决策、账号或基础设施细节（甚至上游返回的整段响应体），
    /// 原样透出去等于把内部拓扑讲给外人听。
    ///
    /// 详情照旧进日志和消息记录（owner 在会话审计里看得到），访客只拿一句稳定文案 + 错误码。
    /// </summary>
    private const string PublicErrorMessage = "回答失败了，请稍后再试。";

    /// <summary>匿名访客只拿现有白名单码；未知码与异常正文不能作为公开错误透传。</summary>
    private static (string Code, string Message) PublicGatewayError(string? failureCode, string fallbackCode)
    {
        if (GatewayBillingFailure.FromCode(failureCode) is { } billing)
            return (billing.Code, billing.UserMessage);
        return GatewayRouteFailure.All.Contains(failureCode ?? string.Empty, StringComparer.Ordinal)
            ? (failureCode!, GatewayRouteFailure.UserMessage(failureCode))
            : (fallbackCode, PublicErrorMessage);
    }

    /// <summary>等首字期间的心跳间隔。取 5 秒：远小于常见反代 60s 空闲超时，又不会把流刷成噪音。</summary>
    private static readonly TimeSpan HeartbeatInterval = TimeSpan.FromSeconds(5);

    /// <summary>
    /// 心跳循环：在网关还没吐字的这段时间里保持 SSE 有流量。
    ///
    /// 两件事一起做：
    ///   1. `heartbeat` 事件保活连接（前端 switch 走 default 忽略它，不需要改前端）
    ///   2. `phase` 事件更新等待阶段，耗时由前端统一展示
    ///
    /// 首字一到就停：答案开始流了，再推 phase 会把面板上的状态行反复覆盖。
    /// </summary>
    private async Task RunHeartbeatAsync(DateTime startedAt, Func<bool> hasOutput, CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                await Task.Delay(HeartbeatInterval, ct);
                if (ct.IsCancellationRequested) break;

                var seconds = (int)(DateTime.UtcNow - startedAt).TotalSeconds;
                await WriteSseAsync("heartbeat", new { elapsedSeconds = seconds });

                if (!hasOutput())
                {
                    await WriteSseAsync("phase", new
                    {
                        phase = "waiting",
                        message = "模型正在思考…",
                        elapsedSeconds = seconds,
                    });
                }
            }
        }
        catch (OperationCanceledException) { /* 正常收尾 */ }
        catch (ObjectDisposedException) { /* 客户端走了 */ }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "网页托管提问：心跳循环异常");
        }
    }

    /// <summary>
    /// SSE 写入器。串行化 + 断线容忍的实现在 SseEventWriter（Core），
    /// 放在那里是为了**能被单测覆盖**——本控制器有 7 个依赖，单测构造不出来，
    /// 上一次把并发控制写在这里就漏了 Release、整个功能挂掉而 CI 全绿。
    /// </summary>
    private SseEventWriter? _sse;

    private SseEventWriter Sse => _sse ??= new SseEventWriter(
        frame => Response.WriteAsync(frame),
        () => Response.Body.FlushAsync());

    private Task WriteSseAsync(string eventType, object data) => Sse.WriteAsync(eventType, data);
}

public class AskConfigRequest
{
    public bool? AiReplyEnabled { get; set; }

    /// <summary>null = 本次不改站点开关，继续保留原来的继承/覆盖关系。</summary>
    public bool? Enabled { get; set; }
    public string? Welcome { get; set; }
    public List<string>? SuggestedQuestions { get; set; }
    public bool AllowAnonymous { get; set; }
    public int DailyLimit { get; set; }
}

public class AskStreamRequest
{
    /// <summary>问题正文</summary>
    public string? Question { get; set; }
    public ReadingSkillRef? ReadingSkill { get; set; }
    public bool IncludeFollowUps { get; set; }
    public string?[]? SeenFollowUps { get; set; }

    /// <summary>续问时带上，服务端据此把消息挂到同一会话</summary>
    public string? SessionId { get; set; }

    /// <summary>前几轮对话（服务端只用于拼上下文，不信任其中的"页面内容"）</summary>
    public List<AskHistoryItem>? History { get; set; }

    /// <summary>合集分享时指定问哪个站点；单站点分享可不传</summary>
    public string? SiteId { get; set; }

    /// <summary>密码保护的分享链接需带上</summary>
    public string? Password { get; set; }
}

public class AskHistoryItem
{
    public string? Role { get; set; }
    public string? Content { get; set; }
}
