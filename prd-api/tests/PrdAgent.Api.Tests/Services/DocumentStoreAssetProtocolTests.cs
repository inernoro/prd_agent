using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Moq;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Mcp;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

/// <summary>
/// 知识库开放协议（MAP-KBP v1）安全传输、短期会话上传凭证、存储删除白名单、受控分享与 MCP 目录契约测试。
/// 全部用例无外部 Mongo/网络依赖，常驻常规 CI（Category!=Integration&amp;Category!=Manual）。
/// </summary>
public sealed class DocumentStoreAssetProtocolTests
{
    [Theory]
    [InlineData("../../etc/passwd", "passwd")]
    [InlineData("..\\..\\secret\\report.pdf", "report.pdf")]
    [InlineData("  架构总览 v2.md  ", "架构总览 v2.md")]
    [InlineData("..", "")]
    [InlineData(".", "")]
    [InlineData("   ", "")]
    public void SanitizeFileName_StripsTraversalAndRejectsDotNames(string raw, string expected)
    {
        DocumentStoreAssetProtocolService.SanitizeFileName(raw).ShouldBe(expected);
    }

    [Theory]
    [InlineData("data.parquet", null, "application/vnd.apache.parquet")]
    [InlineData("dataset.jsonl", "text/plain", "application/x-ndjson")]
    [InlineData("demo.mp4", "application/octet-stream", "video/mp4")]
    [InlineData("voice.flac", null, "audio/flac")]
    [InlineData("arch.drawio", null, "application/vnd.jgraph.mxfile")]
    [InlineData("mind.xmind", null, "application/vnd.xmind.workbook")]
    [InlineData("bundle.7z", null, "application/x-7z-compressed")]
    [InlineData("vector.svg", null, "image/svg+xml")]
    [InlineData("page.html", null, "text/html")]
    [InlineData("custom.unknown", "application/x-custom-bin; charset=binary", "application/x-custom-bin")]
    [InlineData("custom.unknown", "invalid", "application/octet-stream")]
    public void InferAndNormalizeMime_ResolvesMultiTypeAssetFamilies(string fileName, string? declared, string expected)
    {
        DocumentStoreAssetProtocolService.InferAndNormalizeMime(declared, fileName).ShouldBe(expected);
    }

    [Theory]
    [InlineData("text/html", true)]
    [InlineData("text/html; charset=utf-8", true)]
    [InlineData("image/svg+xml", true)]
    [InlineData("application/xhtml+xml", true)]
    [InlineData("application/javascript", true)]
    [InlineData("text/xml", true)]
    [InlineData("application/pdf", false)]
    [InlineData("image/png", false)]
    [InlineData("video/mp4", false)]
    [InlineData("application/zip", false)]
    public void IsActiveScriptMime_IdentifiesInlineExecutableFormats(string mime, bool expected)
    {
        DocumentStoreAssetProtocolService.IsActiveScriptMime(mime).ShouldBe(expected);
    }

    [Fact]
    public void ValidateFirstChunkMagicBytes_AcceptsAuthenticHeaders_AndRejectsSpoofedPayloads()
    {
        var spoofedHtml = Encoding.UTF8.GetBytes("<html><script>alert(1)</script></html>");

        // 真实魔数全部放行
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            "%PDF-1.7\n"u8, "application/pdf", "spec.pdf").ShouldBeNull();
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            new byte[] { 137, 80, 78, 71, 13, 10, 26, 10, 0, 0 }, "image/png", "ui.png").ShouldBeNull();
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            new byte[] { 0xFF, 0xD8, 0xFF, 0xE0 }, "image/jpeg", "photo.jpg").ShouldBeNull();
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            "GIF89a..."u8, "image/gif", "anim.gif").ShouldBeNull();
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            "RIFF\x00\x00\x00\x00WEBP"u8, "image/webp", "hero.webp").ShouldBeNull();
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            new byte[] { 0x50, 0x4B, 0x03, 0x04, 0x14, 0x00 },
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "sheet.xlsx").ShouldBeNull();
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            new byte[] { 0x1F, 0x8B, 0x08, 0x00 }, "application/gzip", "logs.tar.gz").ShouldBeNull();
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            new byte[] { 0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C, 0x00 }, "application/x-7z-compressed", "pack.7z").ShouldBeNull();

        // 伪造后缀的脚本内容与空字节必须被拦截
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            ReadOnlySpan<byte>.Empty, "text/plain", "empty.txt").ShouldNotBeNull();
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            spoofedHtml, "application/pdf", "fake.pdf").ShouldNotBeNull().ShouldContain("PDF");
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            spoofedHtml, "image/png", "fake.png").ShouldNotBeNull().ShouldContain("PNG");
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            spoofedHtml, "application/zip", "fake.zip").ShouldNotBeNull().ShouldContain("ZIP");
        DocumentStoreAssetProtocolService.ValidateFirstChunkMagicBytes(
            spoofedHtml, "application/vnd.xmind.workbook", "fake.xmind").ShouldNotBeNull().ShouldContain("ZIP");
    }

    [Fact]
    public void ExpectedChunkLength_HandlesTwoGigabyteBoundaryWithoutInt32Overflow()
    {
        const int chunkBytes = 8 * 1024 * 1024;
        const long totalBytes = 2L * 1024 * 1024 * 1024 - 12345; // 接近 2GiB 的非整倍数大文件
        const int totalChunks = 256;

        DocumentStoreAssetProtocolService.ExpectedChunkLength(totalBytes, chunkBytes, totalChunks, 0)
            .ShouldBe(chunkBytes);
        DocumentStoreAssetProtocolService.ExpectedChunkLength(totalBytes, chunkBytes, totalChunks, 254)
            .ShouldBe(chunkBytes);
        DocumentStoreAssetProtocolService.ExpectedChunkLength(totalBytes, chunkBytes, totalChunks, 255)
            .ShouldBe(chunkBytes - 12345);
    }

    [Fact]
    public void ComputeNormalizedSha256_TreatsCrLfAndLfIdenticallyAcrossPlatforms()
    {
        var unixHash = DocumentStoreAssetProtocolService.ComputeNormalizedSha256("# 标题\n第一段\n第二段\n");
        var winHash = DocumentStoreAssetProtocolService.ComputeNormalizedSha256("# 标题\r\n第一段\r\n第二段\r\n");

        winHash.ShouldBe(unixHash);
        unixHash.Length.ShouldBe(64);
    }

    [Fact]
    public void ApplySafeDownloadHeaders_EnforcesNosniffSandboxAndPrivateNoStore()
    {
        var context = new DefaultHttpContext();
        DocumentStoreAssetProtocolService.ApplySafeDownloadHeaders(context.Response);

        context.Response.Headers["X-Content-Type-Options"].ToString().ShouldBe("nosniff");
        context.Response.Headers["Content-Security-Policy"].ToString().ShouldBe("sandbox");
        context.Response.Headers["Cache-Control"].ToString().ShouldBe("private, no-store");
    }

    [Theory]
    [InlineData("document-store/uploads/0123456789abcdef0123456789abcdef/__chunks/000000.part", null, true)]
    [InlineData("data/document-store/uploads/fedcba9876543210fedcba9876543210/__chunks/000255.part", "data", true)]
    // 正式知识库资产对象、目录本身、路径穿越与非法会话号一律禁止命中删除白名单
    [InlineData("document-store/assets/2026/12/0123456789abcdef0123456789abcdef.pdf", null, false)]
    [InlineData("data/document-store/assets/2026/12/0123456789abcdef0123456789abcdef.pdf", "data", false)]
    [InlineData("document-store/uploads/0123456789abcdef0123456789abcdef/__chunks/../000000.part", null, false)]
    [InlineData("document-store/uploads/not-a-32-char-hex-session-id/__chunks/000000.part", null, false)]
    [InlineData("document-store/uploads/0123456789abcdef0123456789abcdef/__chunks/000000.bin", null, false)]
    [InlineData("document-store/uploads/0123456789abcdef0123456789abcdef", null, false)]
    public void IsDocumentStoreUploadTemporaryKey_OnlyPermitsSessionChunkPartObjects(
        string key,
        string? prefix,
        bool expected)
    {
        AssetStorageDeletePolicy.IsDocumentStoreUploadTemporaryKey(key, prefix).ShouldBe(expected);
    }

    [Fact]
    public async Task LocalAssetStorage_StreamingChunkWriteReadAndTemporaryCleanup_RoundTripsCleanly()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "kbp-storage-test-" + Guid.NewGuid().ToString("N"));
        try
        {
            IAssetStorage storage = new LocalAssetStorage(tempRoot);
            const string sessionId = "0123456789abcdef0123456789abcdef";
            var chunkKey = storage.BuildScopedKey($"document-store/uploads/{sessionId}/__chunks/000000.part");
            AssetStorageDeletePolicy.IsDocumentStoreUploadTemporaryKey(chunkKey).ShouldBeTrue();

            var payload = Encoding.UTF8.GetBytes("streaming-chunk-payload-for-map-kbp-v1");
            await using (var input = new MemoryStream(payload, writable: false))
            {
                await storage.UploadStreamToKeyAsync(chunkKey, input, payload.LongLength, "application/octet-stream", CancellationToken.None);
            }

            (await storage.ExistsAsync(chunkKey, CancellationToken.None)).ShouldBeTrue();
            var handle = await storage.TryOpenReadByKeyAsync(chunkKey, CancellationToken.None);
            handle.ShouldNotBeNull();
            await using (handle!.Content)
            {
                using var reader = new StreamReader(handle.Content, Encoding.UTF8);
                (await reader.ReadToEndAsync()).ShouldBe("streaming-chunk-payload-for-map-kbp-v1");
            }

            await storage.DeleteByKeyAsync(chunkKey, CancellationToken.None);
            (await storage.ExistsAsync(chunkKey, CancellationToken.None)).ShouldBeFalse();
        }
        finally
        {
            if (Directory.Exists(tempRoot))
                Directory.Delete(tempRoot, recursive: true);
        }
    }

    [Fact]
    public void DocumentStoreShareLink_HashesAccessCodeWithPbkdf2_AndNeverSerializesHashOrSalt()
    {
        var first = new DocumentStoreShareLink
        {
            StoreId = "store-1",
            StoreName = "研发规范库",
            AccessLevel = DocumentStoreShareAccessLevels.Normalize("TEAM"),
            AllowDownload = false,
        };
        first.SetAccessCode("  Kbp#2026  ");

        var second = new DocumentStoreShareLink { StoreId = "store-1" };
        second.SetAccessCode("Kbp#2026");

        first.AccessLevel.ShouldBe(DocumentStoreShareAccessLevels.Team);
        first.AllowDownload.ShouldBeFalse();
        first.HasAccessCode.ShouldBeTrue();
        // 随机盐确保相同提取码也不会生成相同摘要
        first.AccessCodeSalt.ShouldNotBe(second.AccessCodeSalt);
        first.AccessCodeHash.ShouldNotBe(second.AccessCodeHash);

        first.VerifyAccessCode("Kbp#2026").ShouldBeTrue();
        first.VerifyAccessCode(" Kbp#2026 ").ShouldBeTrue();
        first.VerifyAccessCode("kbp#2026").ShouldBeFalse();
        first.VerifyAccessCode("").ShouldBeFalse();
        first.VerifyAccessCode(null).ShouldBeFalse();

        // 对外序列化绝不泄露提取码原文、摘要或随机盐
        var json = JsonSerializer.Serialize(first);
        json.ShouldContain("\"HasAccessCode\":true");
        json.ShouldNotContain("Kbp#2026");
        json.ShouldNotContain("AccessCodeHash");
        json.ShouldNotContain("AccessCodeSalt");

        first.SetAccessCode(null);
        first.HasAccessCode.ShouldBeFalse();
        first.VerifyAccessCode(null).ShouldBeTrue();
    }

    [Fact]
    public async Task McpKbUploadTicket_BindsToSingleSessionAndMethod_AndHonorsLiveKeyRevocation()
    {
        const string rawKey = "sk-ak-kbp-ticket-contract-test";
        const string sessionA = "aaaa1111bbbb2222cccc3333dddd4444";
        const string sessionB = "99998888777766665555444433332222";

        var protection = new EphemeralDataProtectionProvider();
        var (ticket, _) = McpKbUploadTicket.Issue(protection, rawKey, sessionA);
        ticket.ShouldStartWith(McpKbUploadTicket.Prefix);
        ticket.ShouldNotContain(rawKey);

        // 过期凭证直接拒绝
        var (expiredTicket, _) = McpKbUploadTicket.Issue(
            protection, rawKey, sessionA, now: DateTime.UtcNow.AddHours(-2));
        McpKbUploadTicket.TryRead(
            protection, expiredTicket, "PUT", $"/api/open/document-store/uploads/{sessionA}/chunks/0", out _)
            .ShouldBeFalse();

        var revoked = false;
        var keys = new Mock<IAgentApiKeyService>();
        var keyRecord = new AgentApiKey
        {
            Id = "key-kbp-1",
            OwnerUserId = "owner-1",
            IsActive = true,
            Scopes = [McpCapabilityCatalog.ScopeDocStoreWrite],
        };
        keys.Setup(x => x.LookupByPlaintextAsync(rawKey, It.IsAny<CancellationToken>()))
            .ReturnsAsync(() => revoked ? null : new AgentApiKeyLookupResult(keyRecord, false));
        keys.Setup(x => x.TouchUsageAsync(keyRecord.Id, It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);

        var permissions = new Mock<IAdminPermissionService>();
        permissions.Setup(x => x.GetEffectivePermissionsAsync("owner-1", false, It.IsAny<CancellationToken>()))
            .ReturnsAsync(["access", "document-store.read", "document-store.write"]);

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddSingleton<IAgentApiKeyService>(keys.Object);
        builder.Services.AddSingleton<IAdminPermissionService>(permissions.Object);
        builder.Services.AddSingleton<IOpenPlatformService>(Mock.Of<IOpenPlatformService>());
        builder.Services.AddSingleton<IDataProtectionProvider>(protection);
        builder.Services.AddSingleton(new McpLoopbackSignal());
        builder.Services.AddAuthentication("ApiKey")
            .AddScheme<ApiKeyAuthenticationOptions, ApiKeyAuthenticationHandler>("ApiKey", _ => { });
        builder.Services.AddAuthorization(options => options.AddPolicy("kb-write",
            policy => policy.RequireAuthenticatedUser().RequireClaim("scope", McpCapabilityCatalog.ScopeDocStoreWrite)));

        await using var app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapGet("/api/open/document-store/uploads/{sessionId}", () => Results.Ok()).RequireAuthorization("kb-write");
        app.MapPut("/api/open/document-store/uploads/{sessionId}/chunks/{index:int}", () => Results.Ok()).RequireAuthorization("kb-write");
        app.MapPost("/api/open/document-store/uploads/{sessionId}/complete", () => Results.Ok()).RequireAuthorization("kb-write");
        app.MapGet("/api/open/document-store/stores", () => Results.Ok()).RequireAuthorization("kb-write");
        await app.StartAsync();

        using var client = app.GetTestClient();
        async Task<HttpStatusCode> SendWithTicketAsync(HttpMethod method, string path)
        {
            using var req = new HttpRequestMessage(method, path);
            req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + ticket);
            using var resp = await client.SendAsync(req);
            return resp.StatusCode;
        }

        // 本会话的三条受控路径均放行
        (await SendWithTicketAsync(HttpMethod.Get, $"/api/open/document-store/uploads/{sessionA}")).ShouldBe(HttpStatusCode.OK);
        (await SendWithTicketAsync(HttpMethod.Put, $"/api/open/document-store/uploads/{sessionA}/chunks/0")).ShouldBe(HttpStatusCode.OK);
        (await SendWithTicketAsync(HttpMethod.Post, $"/api/open/document-store/uploads/{sessionA}/complete")).ShouldBe(HttpStatusCode.OK);

        // 跨会话重放、越权访问知识库列表、错误动词全部 401
        (await SendWithTicketAsync(HttpMethod.Put, $"/api/open/document-store/uploads/{sessionB}/chunks/0")).ShouldBe(HttpStatusCode.Unauthorized);
        (await SendWithTicketAsync(HttpMethod.Post, $"/api/open/document-store/uploads/{sessionB}/complete")).ShouldBe(HttpStatusCode.Unauthorized);
        (await SendWithTicketAsync(HttpMethod.Get, "/api/open/document-store/stores")).ShouldBe(HttpStatusCode.Unauthorized);

        // 主密钥一旦撤销，尚未到期的短期上传凭证立即失效
        revoked = true;
        (await SendWithTicketAsync(HttpMethod.Put, $"/api/open/document-store/uploads/{sessionA}/chunks/1")).ShouldBe(HttpStatusCode.Unauthorized);
    }

    [Fact]
    public void McpBuiltinTools_RegistersAllKnowledgeBaseOpenProtocolToolsWithExpectedQuotaSemantics()
    {
        var readTools = new[]
        {
            "map_kb_protocol_info",
            "map_kb_search",
            "map_kb_get_upload_session",
            "map_kb_sync_diff",
            "map_kb_list_shares",
        };
        var writeTools = new[]
        {
            "map_kb_index_entry",
            "map_kb_init_upload",
            "map_kb_upsert_node",
            "map_kb_create_share",
            "map_kb_revoke_share",
        };

        foreach (var name in readTools)
        {
            var tool = McpBuiltinTools.All.Single(t => t.Name == name);
            tool.RequiredScope.ShouldBe(McpCapabilityCatalog.ScopeDocStoreRead, name);
            McpUsageService.IsWriteTool(tool).ShouldBeFalse($"{name} 是检索或差异探查，不应消耗写入配额");
        }

        foreach (var name in writeTools)
        {
            var tool = McpBuiltinTools.All.Single(t => t.Name == name);
            tool.RequiredScope.ShouldBe(McpCapabilityCatalog.ScopeDocStoreWrite, name);
            McpUsageService.IsWriteTool(tool).ShouldBeTrue($"{name} 产生持久化变更，应计入写操作治理");
        }

        // 分片上传收尾工具：仍要求写权限且产出可追踪产物，但不再重复扣第二次写配额（已在 init_upload 扣除）
        var complete = McpBuiltinTools.All.Single(t => t.Name == "map_kb_complete_upload");
        complete.RequiredScope.ShouldBe(McpCapabilityCatalog.ScopeDocStoreWrite);
        McpUsageService.IsWriteTool(complete).ShouldBeFalse("单次分片上传不重复扣除两次写入配额");
        McpUsageService.ProducesArtifacts(complete).ShouldBeTrue("分片收尾返回正式知识库条目地址，必须保留产物记录");
    }

    [Fact]
    public void ShareDownloadTicket_RoundTripsAndRejectsTamperedOrExpiredTokens()
    {
        var provider = new EphemeralDataProtectionProvider();
        var link = new DocumentStoreShareLink
        {
            Id = "share-1",
            Token = "tok-abc",
            StoreId = "store-1",
            AccessLevel = DocumentStoreShareAccessLevels.Team,
        };
        link.SetAccessCode("code8888");

        var ticket = DocumentStoreController.IssueShareDownloadTicket(provider, link, "entry-1", "user-42");
        ticket.ShouldNotContain("code8888");

        var decoded = DocumentStoreController.TryUnprotectShareDownloadTicket(provider, ticket);
        decoded.ShouldNotBeNull();
        decoded!.ShareId.ShouldBe("share-1");
        decoded.Token.ShouldBe("tok-abc");
        decoded.EntryId.ShouldBe("entry-1");
        decoded.ViewerUserId.ShouldBe("user-42");
        decoded.AccessLevel.ShouldBe(DocumentStoreShareAccessLevels.Team);
        decoded.AccessCodeHash.ShouldBe(link.AccessCodeHash);

        // 篡改或已过期的票据必须返回 null
        DocumentStoreController.TryUnprotectShareDownloadTicket(provider, ticket + "x").ShouldBeNull();
        var expired = DocumentStoreController.IssueShareDownloadTicket(
            provider, link, "entry-1", "user-42", TimeSpan.FromMilliseconds(-100));
        DocumentStoreController.TryUnprotectShareDownloadTicket(provider, expired).ShouldBeNull();
    }
}
