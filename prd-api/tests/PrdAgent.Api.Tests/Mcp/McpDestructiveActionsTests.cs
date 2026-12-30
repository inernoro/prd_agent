using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Claims;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Mcp;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Mcp;

/// <summary>
/// 「收不回来的动作不给智能体」这句承诺的判据。
///
/// 它要挡的是**两条路**：走网关的登记接口，和拿同一把 sk-ak 直连业务控制器。
/// 后者是这一轮 review 抓出来的真实缺口 —— 持 web-pages:write 的钥匙
/// 能调 DELETE /api/web-pages/{id}，把主人的站点删掉。
/// </summary>
public class McpDestructiveActionsTests
{
    [Theory]
    [InlineData("DELETE")]
    [InlineData("delete")]
    [InlineData(" DELETE ")]
    public void DELETE_一律算破坏性(string method)
        => McpDestructiveActions.IsDestructiveMethod(method).ShouldBeTrue();

    [Theory]
    [InlineData("GET")]
    [InlineData("POST")]
    [InlineData("PUT")]
    [InlineData("PATCH")]
    [InlineData(null)]
    public void 其余方法本身不算(string? method)
        => McpDestructiveActions.IsDestructiveMethod(method).ShouldBeFalse();

    /// <summary>这一轮 review 点名的那几条真实路由。</summary>
    [Theory]
    [InlineData("DELETE", "/api/web-pages/abc123")]
    [InlineData("DELETE", "/api/open/web-pages/pages/abc123/extra")]
    [InlineData("DELETE", "/api/open/web-pages/pages/")]
    [InlineData("DELETE", "/api/document-store/stores/s1")]
    [InlineData("POST", "/api/web-pages/batch-delete")]
    [InlineData("POST", "/api/web-pages/batch-delete/")]
    // 承诺的另一半：公开发布。上一版只兑现了「删除」那半句。
    [InlineData("POST", "/api/literary-agent/prompts/p1/publish")]
    [InlineData("POST", "/api/watermarks/w1/publish")]
    [InlineData("PUT", "/api/ai-toolbox/items/i1/publish")]
    [InlineData("POST", "/api/document-store/entries/e1/creative-publish")]
    public void 真实的破坏性请求都挡得住(string method, string path)
        => McpDestructiveActions.IsDestructiveRequest(method, path).ShouldBeTrue(
            customMessage: $"{method} {path} 没挡住 —— 接入向导承诺过删除不开放给智能体");

    /// <summary>
    /// 判据认的是**最后一段**，不是「路径里含 delete 字样」。
    /// 模糊匹配会误伤查询路由，而那种误伤同样是「说好能用却调不动」。
    /// </summary>
    [Theory]
    [InlineData("GET", "/api/web-pages/deleted-items")]
    [InlineData("GET", "/api/document-store/stores/s1")]
    [InlineData("POST", "/api/mcp")]
    [InlineData("POST", "/api/projects/batch-delete-preview")]
    // 内置的「网页托管发布」走的是这条 —— 最后一段是 pages，不该被公开发布那半句误伤
    [InlineData("POST", "/api/open/web-pages/pages")]
    [InlineData("DELETE", "/api/open/web-pages/pages/s1")]
    // 分享链按工具说明只对本人与团队可见，不是公开发布
    [InlineData("POST", "/api/open/web-pages/pages/s1/share")]
    // 撤回是把东西收回来，本来就该放行
    [InlineData("POST", "/api/literary-agent/prompts/p1/unpublish")]
    public void 正常请求不被误挡(string method, string path)
        => McpDestructiveActions.IsDestructiveRequest(method, path).ShouldBeFalse(
            customMessage: $"{method} {path} 被误挡了");

    /// <summary>
    /// 规范化的**顺序**：先摘查询串/锚点，再去尾斜杠。
    ///
    /// 反过来写也能过掉最朴素的那条（<c>/batch-delete?dry=1</c>），但尾斜杠一加就露馅：
    /// <c>/batch-delete/?dry=1</c> 去完尾斜杠什么都没少，最后一段被切成 <c>?dry=1</c>，
    /// 整条从门下溜过去。两句都在、编译过、单条用例还是绿的 —— 只有把两种写法凑在一起才现形。
    /// </summary>
    [Theory]
    [InlineData("/api/web-pages/batch-delete?dry=1")]
    [InlineData("/api/web-pages/batch-delete/?dry=1")]
    [InlineData("/api/web-pages/batch-delete/?a=1&b=2")]
    [InlineData("/api/web-pages/batch-delete#frag")]
    [InlineData("/api/literary-agent/prompts/p1/publish/?force=1")]
    public void 查询串与尾斜杠凑一起也绕不过去(string path)
        => McpDestructiveActions.IsDestructiveRequest("POST", path)
            .ShouldBeTrue(customMessage: $"{path} 绕过了这道门 —— 规范化的顺序反了");

    /// <summary>
    /// 两条路都必须走这一处判据。
    ///
    /// 这条接线删掉不会红：网关自己写一份、middleware 再写一份，照样编译、照样全绿，
    /// 只有真的拿 sk-ak 去打 DELETE 才现形 —— 而那正是这一轮 review 抓到的缺口。
    /// </summary>
    [Theory]
    [InlineData("src/PrdAgent.Api/Controllers/McpGatewayController.cs")]
    [InlineData("src/PrdAgent.Api/Middleware/AdminPermissionMiddleware.cs")]
    public void 网关与直连两条路共用同一处判据(string relative)
    {
        // 定位方式与 AgentApiKeyScopeModeTests.ReadSource 一致：往上找 PrdAgent.sln
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir != null && !File.Exists(Path.Combine(dir.FullName, "PrdAgent.sln")))
            dir = dir.Parent;
        dir.ShouldNotBeNull(customMessage: "没找到 PrdAgent.sln，测试定位不到源码");

        var file = Path.Combine(dir!.FullName, relative);
        File.Exists(file).ShouldBeTrue(customMessage: $"源码不存在：{file}");
        File.ReadAllText(file).ShouldContain("McpDestructiveActions",
            customMessage: $"{relative} 没走共用判据，自己判 DELETE 就是下一次漂移的起点");
    }

    /// <summary>
    /// 开放层是**给 sk-ak 走的受控接口**，直连那道门不该管到它头上。
    ///
    /// 上一版没有这条豁免，后果是真的：<c>llmgw/tutorial/publisher.py</c> 用
    /// <c>MAP_DOC_STORE_KEY</c>（sk-ak 前缀 → authType=agent-apikey）打
    /// <c>POST .../tutorial-link-graph/publish</c> 发布教程双链图谱，
    /// 失败时用 <c>DELETE .../nodes/&#123;sourceId&#125;</c> 回滚 —— 两条一起 403，
    /// 发布断了、连回滚也断了。判据太宽的代价从来不是「多挡一点」，是打断真实流水线。
    /// </summary>
    [Theory]
    [InlineData("/api/open/document-store/publisher/stores/s1/tutorial-link-graph/publish")]
    [InlineData("/api/open/document-store/publisher/stores/s1/nodes/n1")]
    [InlineData("/api/open/web-pages/pages/s1")]
    [InlineData("/API/OPEN/document-store/stores/s1")]
    public void 开放层的路不归这道门管(string path)
        => McpDestructiveActions.IsCuratedOpenApiPath(path).ShouldBeTrue(
            customMessage: $"{path} 被当成普通业务路由 —— 开放层是给 sk-ak 走的受控接口，"
                + "挡它等于打断 publisher.py 的发布与回滚");

    /// <summary>
    /// **结尾那个斜杠是判据的一部分。**
    ///
    /// <c>/api/open-platform/</c> 与 <c>/api/open-api/</c> 是三个挂 <c>[AdminController]</c>
    /// 的后台控制器，跟开放层没有关系。写成 <c>StartsWith("/api/open")</c> 会把
    /// <c>DELETE /api/open-platform/apps/&#123;id&#125;</c> 一起放行 —— 前缀判据的经典漏法
    /// （形状 1：语义上不同的输入被判成同一类）。
    /// </summary>
    [Theory]
    [InlineData("/api/open-platform/apps/a1")]
    [InlineData("/api/open-platform/app-callers/c1")]
    [InlineData("/api/open-api/keys/k1")]
    [InlineData("/api/web-pages/w1")]
    [InlineData("/api/openbook/x")]
    [InlineData(null)]
    public void 名字里带open但不是开放层的_照旧归这道门管(string? path)
        => McpDestructiveActions.IsCuratedOpenApiPath(path).ShouldBeFalse(
            customMessage: $"{path} 被误当成开放层放行了 —— 前缀少了结尾那个斜杠");

    /// <summary>
    /// 豁免只挂在直连那道门上，不挂进判据本身。
    ///
    /// 两者回答的是不同问题：<c>IsDestructiveRequest</c> 答「这个动作收不收得回来」，
    /// <c>IsCuratedOpenApiPath</c> 答「这条路是不是给 API key 走的」。网关那条路
    /// 只问前者（它管的是 MCP 工具面，而向导那句承诺说的正是工具面），
    /// 直连那道门两个一起问。把豁免揉进判据本身，网关那侧会跟着一起松掉。
    /// </summary>
    [Fact]
    public void 开放层的删除本身仍算破坏性()
        => McpDestructiveActions.IsDestructiveRequest(
                "DELETE", "/api/open/document-store/publisher/stores/s1/nodes/n1")
            .ShouldBeTrue(customMessage: "豁免被揉进了判据本身 —— 网关那侧会跟着一起松掉");

    /// <summary>
    /// 直连那道门必须**同时**问过这两件事。
    ///
    /// 少问哪一个都不会红：只问破坏性 → publisher.py 断（上一版）；
    /// 只问开放层 → 普通业务控制器的 DELETE 全放行（第 26 轮那个缺口回来）。
    /// </summary>
    [Fact]
    public void 直连那道门两个判据都要问()
    {
        var src = McpSourceGuard.StripComments(
            McpSourceGuard.Read("prd-api/src/PrdAgent.Api/Middleware/AdminPermissionMiddleware.cs"));
        var invoke = src[src.IndexOf("public async Task Invoke(", StringComparison.Ordinal)..];
        var gate = McpSourceGuard.Slice(invoke, "var isAgentKey =", "var dip =");
        gate.ShouldContain("IsCuratedOpenApiPath(path)",
            customMessage: "没问「这条路是不是开放层」—— publisher.py 的发布与回滚会一起 403");
        gate.ShouldContain("IsDestructiveRequest(method, path)",
            customMessage: "没问「这个动作收不收得回来」—— 第 26 轮那个缺口回来了");
    }

    /// <summary>
    /// 直连那道门必须排在**权限扫描的早退之前**。
    ///
    /// 上一版把它写在 <c>isAgentKey</c> 分支里，而那整段在
    /// <c>if (required == null) { await _next(context); return; }</c> 之后 ——
    /// 只挂 <c>[Authorize(AuthenticationSchemes = "ApiKey")] + [RequireScope]</c>、
    /// 没有 <c>[AdminController]</c> 标记的控制器，扫描器给不出 required，
    /// 请求在门开之前就走掉了。判据本身没写错，取值的时刻错了（形状 5）。
    ///
    /// 顺序这种事删掉不会红：两段都在、编译过、上面那些用例照样绿，
    /// 只有真拿 sk-ak 去打一条非 AdminController 的 DELETE 才现形。
    /// </summary>
    [Fact]
    public void 直连那道门排在权限扫描早退之前()
    {
        var src = McpSourceGuard.StripComments(
            McpSourceGuard.Read("prd-api/src/PrdAgent.Api/Middleware/AdminPermissionMiddleware.cs"));
        var invoke = src.IndexOf("public async Task Invoke(", StringComparison.Ordinal);
        invoke.ShouldBeGreaterThan(-1, "Invoke 不见了，守卫的锚点要跟着改");

        var body = src[invoke..];
        var gate = body.IndexOf("McpDestructiveActions.IsDestructiveRequest(", StringComparison.Ordinal);
        var earlyReturn = body.IndexOf("if (required == null)", StringComparison.Ordinal);
        gate.ShouldBeGreaterThan(-1, "Invoke 里没有这道门 —— 直连那条路又只剩 scope 一层了");
        earlyReturn.ShouldBeGreaterThan(-1, "权限扫描的早退不见了，守卫的锚点要跟着改");
        gate.ShouldBeLessThan(earlyReturn,
            "这道门排在了 required == null 早退之后 —— 非 AdminController 的控制器根本走不到它，"
            + "DELETE /api/open/document-store/... 照旧打得通");
    }

    /// <summary>
    /// 光「用了这个类」还不够，得用**带路径**的那个。
    ///
    /// 上一版守卫只断言文件里出现 <c>McpDestructiveActions</c>，而网关当时转调的是
    /// <c>IsDestructiveMethod</c>（只认 DELETE）—— 类共用了，判据没共用，
    /// 于是登记成 <c>POST /api/web-pages/batch-delete</c> 的接口照样列得出、调得动。
    /// 守卫在场却一点忙没帮上，因为它断言的东西太弱。
    /// </summary>
    [Theory]
    [InlineData("src/PrdAgent.Api/Controllers/McpGatewayController.cs")]
    [InlineData("src/PrdAgent.Api/Middleware/AdminPermissionMiddleware.cs")]
    public void 两条路都用带路径的判据_不是只看方法(string relative)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir != null && !File.Exists(Path.Combine(dir.FullName, "PrdAgent.sln")))
            dir = dir.Parent;
        dir.ShouldNotBeNull(customMessage: "没找到 PrdAgent.sln，测试定位不到源码");

        var text = File.ReadAllText(Path.Combine(dir!.FullName, relative));
        text.ShouldContain("IsDestructiveRequest",
            customMessage: $"{relative} 只看 HTTP 方法 —— 登记表与业务路由都收任意 POST 路径，"
                + "POST /api/web-pages/batch-delete 会从这里漏过去");
    }

    [Theory]
    [InlineData("DELETE", "/api/open/web-pages/pages/s1")]
    [InlineData("DELETE", "/api/open/marketplace/skills/k1")]
    [InlineData("DELETE", "/api/open/document-store/publisher/stores/s1/nodes/n1")]
    [InlineData("POST", "/api/open/web-pages/shares/sh1/revoke")]
    [InlineData("POST", "/api/open/document-store/publisher/stores/s1/tutorial-link-graph/publish")]
    [InlineData("POST", "/api/open/document-store/publisher/stores/s1/tutorial-link-graph/rollback")]
    [InlineData("PATCH", "/api/open/web-pages/pages/s1/visibility")]
    [InlineData("GET", "/api/open/marketplace/skills/upload-info")]
    [InlineData("GET", "/api/open/marketplace/skills/upload-info/?slug=demo")]
    [InlineData("POST", "/api/open/marketplace/skills/upload")]
    [InlineData("POST", "/api/open/marketplace/skills/upload/")]
    [InlineData("POST", "/api/defect-agent/shares")]
    [InlineData("POST", "/api/defect-agent/shares/batch")]
    [InlineData("POST", "/api/document-store/share-links/l1/short-link")]
    public void 防破坏保护开启时_连开放层删除撤销与公开覆盖一并拦截(string method, string path)
        => McpDestructiveActions.IsBlockedUnderNoDelete(method, path).ShouldBeTrue();

    [Theory]
    [InlineData("GET", "/api/defect-agent/defects/trash")]
    [InlineData("GET", "/api/defect-agent/shares")]
    [InlineData("GET", "/api/defect-agent/shares/sh1/reports")]
    [InlineData("POST", "/api/defect-agent/share/view/tok/comments")]
    [InlineData("POST", "/api/defect-agent/share/view/tok/report")]
    [InlineData("GET", "/api/open/web-pages/shares")]
    [InlineData("GET", "/api/open/marketplace/skills")]
    [InlineData("POST", "/api/open/marketplace/skills/s1/favorite")]
    [InlineData("POST", "/api/open/speech/runs")]
    [InlineData("POST", "/api/open/web-pages/pages")]
    [InlineData("POST", "/api/open/web-pages/pages/s1/share")]
    [InlineData("PUT", "/api/open/document-store/entries/e1/content")]
    [InlineData("POST", "/api/open/visual/images")]
    public void 防破坏保护开启时_正常读写与生成不误拦(string method, string path)
        => McpDestructiveActions.IsBlockedUnderNoDelete(method, path).ShouldBeFalse();

    [Fact]
    public async Task 防破坏保护开启时_海鲜市场开放控制器直接拒绝签票上传与删除()
    {
        var claims = new List<Claim>
        {
            new("boundUserId", "u1"),
            new("agentApiKeyId", "k1"),
            new("scope", McpCapabilityCatalog.ScopeMarketplaceWrite),
            new(ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1"),
        };
        var httpContext = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity(claims, "ApiKey")),
        };
        httpContext.Request.Headers.Authorization = "Bearer sk-ak-test";
        var controller = new MarketplaceSkillsOpenApiController(null!, null!, null!, null!, null!, null!, null!)
        {
            ControllerContext = new ControllerContext { HttpContext = httpContext },
        };

        var provider = new EphemeralDataProtectionProvider();
        var uploadInfoResp = controller.UploadInfo(provider);
        uploadInfoResp.ShouldBeOfType<ObjectResult>().StatusCode.ShouldBe(StatusCodes.Status403Forbidden);

        using var ms = new MemoryStream(Encoding.UTF8.GetBytes("PK\x03\x04"));
        var zip = new FormFile(ms, 0, ms.Length, "file", "skill.zip");
        var uploadResp = await controller.Upload(zip, "demo", "desc", null, null, "my-skill", "1.0.0", "auto", CancellationToken.None);
        uploadResp.ShouldBeOfType<ObjectResult>().StatusCode.ShouldBe(StatusCodes.Status403Forbidden);

        var deleteResp = await controller.Delete("skill-1", CancellationToken.None);
        deleteResp.ShouldBeOfType<ObjectResult>().StatusCode.ShouldBe(StatusCodes.Status403Forbidden);
    }

    [Fact]
    public async Task 防破坏保护开启时_教程链接图发布与回滚控制器直接拒绝()
    {
        var claims = new List<Claim>
        {
            new("boundUserId", "u1"),
            new("agentApiKeyId", "k1"),
            new("scope", McpCapabilityCatalog.ScopeDocStoreWrite),
            new(ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1"),
        };
        var httpContext = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity(claims, "ApiKey")),
        };
        var controller = new DocumentStorePublisherTutorialLinkGraphController(null!, null!)
        {
            ControllerContext = new ControllerContext { HttpContext = httpContext },
        };

        var pubResp = await controller.Publish("s1", new TutorialLinkGraphPublishRequest
        {
            Publisher = "demo", ExpectedDraftSha256 = new string('a', 64),
        }, CancellationToken.None);
        pubResp.ShouldBeOfType<ObjectResult>().StatusCode.ShouldBe(StatusCodes.Status403Forbidden);

        var rbResp = await controller.Rollback("s1", new TutorialLinkGraphRollbackRequest
        {
            Publisher = "demo", VersionId = "v1", ExpectedPublishedSha256 = new string('b', 64),
        }, CancellationToken.None);
        rbResp.ShouldBeOfType<ObjectResult>().StatusCode.ShouldBe(StatusCodes.Status403Forbidden);
    }

    [Theory]
    [InlineData("POST", "/api/open/tasks")]
    [InlineData("POST", "/api/open/defect-agent/defects")]
    [InlineData("POST", "/api/open/marketplace/skills/s1/favorite")]
    [InlineData("POST", "/api/open/marketplace/skills/s1/unfavorite")]
    [InlineData("POST", "/api/open/web-pages/pages")]
    [InlineData("PATCH", "/api/open/web-pages/shares/sh1")]
    [InlineData("PUT", "/api/open/document-store/entries/e1/content")]
    [InlineData("DELETE", "/api/open/web-pages/pages/s1")]
    [InlineData("GET", "/api/open/web-pages/upload-info")]
    [InlineData("GET", "/api/open/web-pages/upload-info/?siteId=s1")]
    [InlineData("GET", "/api/open/defect-agent/defects/d1/upload-info")]
    [InlineData("GET", "/api/open/marketplace/skills/upload-info")]
    [InlineData("GET", "/api/open/document-store/publisher/image-upload-info")]
    public void 仅只读模式开启时_一切写入修改与上传票据一并拦截(string method, string path)
        => McpDestructiveActions.IsBlockedUnderReadOnly(method, path).ShouldBeTrue();

    [Theory]
    [InlineData("GET", "/api/open/tasks/mine")]
    [InlineData("GET", "/api/open/defect-agent/defects")]
    [InlineData("GET", "/api/open/web-pages/pages")]
    [InlineData("GET", "/api/open/web-pages/shares")]
    [InlineData("GET", "/api/open/marketplace/skills")]
    [InlineData("GET", "/api/open/document-store/stores")]
    [InlineData("HEAD", "/api/open/web-pages/pages")]
    [InlineData("OPTIONS", "/api/open/web-pages/pages")]
    public void 仅只读模式开启时_纯只读查询正常放行(string method, string path)
        => McpDestructiveActions.IsBlockedUnderReadOnly(method, path).ShouldBeFalse();

    [Theory]
    [InlineData("/api/mcp", true)]
    [InlineData("/api/mcp/", true)]
    [InlineData("/API/MCP?v=1", true)]
    [InlineData("/api/mcp-console/clients/delete", false)]
    [InlineData("/api/open/web-pages/pages", false)]
    public void MCP网关路径判据只精确放行JSON_RPC入口(string path, bool expected)
        => McpDestructiveActions.IsMcpGatewayPath(path).ShouldBe(expected);

    [Fact]
    public void 动态工具在仅只读模式下仅暴露纯查询端点()
    {
        var scopes = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase) { "agent.demo:invoke" };
        var getEp = new PrdAgent.Core.Models.AgentOpenEndpoint
        {
            Id = "ep-get", AgentKey = "demo", Title = "查询", HttpMethod = "GET", Path = "/api/open/demo/items",
            IsActive = true, RequiredScopes = ["agent.demo:invoke"],
        };
        var postEp = new PrdAgent.Core.Models.AgentOpenEndpoint
        {
            Id = "ep-post", AgentKey = "demo", Title = "写入", HttpMethod = "POST", Path = "/api/open/demo/items",
            IsActive = true, RequiredScopes = ["agent.demo:invoke"],
        };
        var uploadInfoEp = new PrdAgent.Core.Models.AgentOpenEndpoint
        {
            Id = "ep-up", AgentKey = "demo", Title = "上传票据", HttpMethod = "GET", Path = "/api/open/demo/upload-info",
            IsActive = true, RequiredScopes = ["agent.demo:invoke"],
        };

        PrdAgent.Api.Controllers.McpGatewayController.DynamicToolVisible(getEp, scopes, "u1", blockDestructive: true, readOnly: true).ShouldBeTrue();
        PrdAgent.Api.Controllers.McpGatewayController.DynamicToolVisible(postEp, scopes, "u1", blockDestructive: true, readOnly: true).ShouldBeFalse();
        PrdAgent.Api.Controllers.McpGatewayController.DynamicToolVisible(uploadInfoEp, scopes, "u1", blockDestructive: true, readOnly: true).ShouldBeFalse();
    }

    [Theory]
    [InlineData("GET", "/api/defect-agent/shares/sh1/scores/stream", "api/defect-agent/shares/{shareId}/scores/stream", false)]
    [InlineData("GET", "/api/defect-agent/shares/sh1/scores/stream", null, false)]
    [InlineData("GET", "/api/pr-review/items/1/ai/summary/stream", "api/pr-review/items/{id}/ai/summary/stream", false)]
    [InlineData("GET", "/api/bookshelf/books/1/digest/stream", "api/bookshelf/books/{bookId}/digest/stream", false)]
    [InlineData("GET", "/api/defect-agent/unregistered-action", "api/defect-agent/unregistered-action", false)]
    [InlineData("GET", "/api/defect-agent/defects/d1/upload-info", "api/defect-agent/defects/{id}/upload-info", false)]
    [InlineData("GET", "/api/open/web-pages/upload-info", "api/open/web-pages/upload-info", false)]
    [InlineData("POST", "/api/open/tasks", "api/open/tasks", false)]
    [InlineData("GET", "/api/custom/live/stream", null, true)]
    [InlineData("POST", "/api/custom/write", null, true)]
    public void 仅只读直连白名单_拦截带副作用GET与未登记管理路由(
        string method, string path, string? routeTemplate, bool loopback)
        => McpDestructiveActions.IsAllowedDirectReadOnlyRequest(method, path, routeTemplate, loopback).ShouldBeFalse();

    [Theory]
    [InlineData("POST", "/api/mcp", "api/mcp", false)]
    [InlineData("GET", "/api/mcp", "api/mcp", false)]
    [InlineData("GET", "/api/open/web-pages/pages", "api/open/web-pages/pages", false)]
    [InlineData("GET", "/api/open/speech/runs/r1/audio", "api/open/speech/runs/{runId}/audio", false)]
    [InlineData("GET", "/api/defect-agent/defects", "api/defect-agent/defects", false)]
    [InlineData("GET", "/api/defect-agent/shares", "api/defect-agent/shares", false)]
    [InlineData("GET", "/api/v1/models", "api/v1/models", false)]
    [InlineData("GET", "/api/custom/dynamic-read", null, true)]
    public void 仅只读直连白名单_放行MCP入口与已登记只读路由(
        string method, string path, string? routeTemplate, bool loopback)
        => McpDestructiveActions.IsAllowedDirectReadOnlyRequest(method, path, routeTemplate, loopback).ShouldBeTrue();

    [Fact]
    public void 仅只读与防破坏分享可见性门禁均已正确接线()
    {
        var mw = McpSourceGuard.StripComments(
            McpSourceGuard.Read("prd-api/src/PrdAgent.Api/Middleware/AdminPermissionMiddleware.cs"));
        var invoke = mw[mw.IndexOf("public async Task Invoke(", StringComparison.Ordinal)..];
        var readOnlyGate = invoke.IndexOf("ReadOnlyClaim", StringComparison.Ordinal);
        var earlyReturn = invoke.IndexOf("if (required == null)", StringComparison.Ordinal);
        readOnlyGate.ShouldBeGreaterThan(-1);
        readOnlyGate.ShouldBeLessThan(earlyReturn);
        invoke.ShouldContain("IsAllowedDirectReadOnlyRequest(method, path, matchedRoute, isGatewayLoopback)");

        var shareUpdate = McpSourceGuard.StripComments(
            McpSourceGuard.Read("prd-api/src/PrdAgent.Api/Controllers/Api/WebPagesOpenApiController.FilesAndSharing.cs"));
        var updateBody = McpSourceGuard.Slice(shareUpdate, "public async Task<IActionResult> UpdatePageShare", "public sealed class RenewPageShareRequest");
        updateBody.ShouldContain("BlockDestructiveClaim");
        updateBody.ShouldContain("external && request.ExpiresInDays != null");

        var renewBody = McpSourceGuard.Slice(shareUpdate, "public async Task<IActionResult> RenewPageShare", "public sealed class RevokeShareRequest");
        renewBody.ShouldContain("BlockDestructiveClaim");
        renewBody.ShouldContain("IsExternallyAccessibleShare(share)");

        var shareCreate = McpSourceGuard.StripComments(
            McpSourceGuard.Read("prd-api/src/PrdAgent.Api/Controllers/Api/WebPagesOpenApiController.cs"));
        var createBody = McpSourceGuard.Slice(shareCreate, "public async Task<IActionResult> CreateShare", "BuildSiteManagementUrl");
        createBody.ShouldContain("BlockDestructiveClaim");

        var docOpenApi = McpSourceGuard.StripComments(
            McpSourceGuard.Read("prd-api/src/PrdAgent.Api/Controllers/Api/DocumentStoreOpenApiController.cs"));
        var docWritable = McpSourceGuard.Slice(docOpenApi, "LoadWritableStoreAsync(", "GetActorAsync(");
        docWritable.ShouldContain("BlockDestructiveClaim");
        docWritable.ShouldContain("IsExternallyAccessibleAsync(");

        var docPub = McpSourceGuard.StripComments(
            McpSourceGuard.Read("prd-api/src/PrdAgent.Api/Controllers/Api/DocumentStorePublisherController.cs"));
        var putBody = McpSourceGuard.Slice(docPub, "public async Task<IActionResult> PutNode(", "public async Task<IActionResult> DeleteCreatedNode(");
        putBody.ShouldContain("BlockDestructiveClaim");
        putBody.ShouldContain("IsExternallyAccessibleAsync(");
        var setPrimaryBody = McpSourceGuard.Slice(docPub, "public async Task<IActionResult> SetPrimary(", "private async Task<IActionResult> CreateNodeAsync(");
        setPrimaryBody.ShouldContain("BlockDestructiveClaim");
        setPrimaryBody.ShouldContain("IsExternallyAccessibleAsync(");

        var docAssets = McpSourceGuard.StripComments(
            McpSourceGuard.Read("prd-api/src/PrdAgent.Api/Controllers/Api/DocumentStorePublisherAssetsController.cs"));
        var imgInfoBody = McpSourceGuard.Slice(docAssets, "public async Task<IActionResult> ImageUploadInfo(", "public async Task<IActionResult> UploadImage(");
        imgInfoBody.ShouldContain("BlockDestructiveClaim");
        imgInfoBody.ShouldContain("IsExternallyAccessibleAsync(");
        var imgUpBody = McpSourceGuard.Slice(docAssets, "public async Task<IActionResult> UploadImage(", "DetectImageMime(");
        imgUpBody.ShouldContain("BlockDestructiveClaim");
        imgUpBody.ShouldContain("IsExternallyAccessibleAsync(");
    }
}
