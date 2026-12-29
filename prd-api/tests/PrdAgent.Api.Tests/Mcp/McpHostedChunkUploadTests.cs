using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Controllers;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Filters;
using PrdAgent.Api.Mcp;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.Mcp;
using PrdAgent.Api.Tests.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Mcp;

public class McpHostedChunkUploadTests
{
    private const int PartSize = HostedSiteUploadLimits.ChunkSize;
    private const string Key = "sk-ak-synthetic-chunk-test";
    private const string Other = "sk-ak-synthetic-different-client";
    private const string Root = "/api/open/web-pages/chunk-uploads";
    private const string Info = "/api/open/web-pages/upload-info";

    [Fact]
    public void Tool_contract_keeps_64_bit_sizes_and_tickets_are_limited_to_one_task()
    {
        Assert.True(WebPagesOpenApiController.CanStoreChunks("cloudflareR2", true, false));
        Assert.True(WebPagesOpenApiController.CanStoreChunks("tencentCos", false, false));
        Assert.False(WebPagesOpenApiController.CanStoreChunks("tencentCos", true, false));
        Assert.False(WebPagesOpenApiController.CanStoreChunks("cloudflareR2", false, false));
        Assert.False(WebPagesOpenApiController.CanStoreChunks("local", false, false));
        var tool = McpBuiltinTools.All.Single(t => t.Name == "map_web_start_upload");
        var (path, body, err) = McpGatewayController.BuildBuiltinRequest(tool, new JsonObject
        {
            ["clientRequestId"] = "request", ["fileName"] = "sample.zip", ["siteId"] = "original",
            ["fileSize"] = HostedSiteUploadLimits.MaxPackageBytes, ["sha256"] = new string('a', 64)
        });
        Assert.Null(err);
        Assert.Equal(Root, path);
        Assert.Equal(5000L << 20, body!["fileSize"]!.GetValue<long>());
        Assert.Equal("original", body["siteId"]!.GetValue<string>());
        Assert.Equal("request", body["clientRequestId"]!.GetValue<string>());
        var id = Guid.NewGuid().ToString("N");
        var part = McpHostedSiteUploadTicket.PartPath(id);
        Assert.Same(tool, McpBuiltinTools.MatchRequest("POST", part));
        Assert.False(AgentApiKeyUsageFilter.CountsAsWrite(tool, "POST", null, part));
        Assert.False(AgentApiKeyUsageFilter.CountsAsWrite(tool, "POST", McpBuiltinTools.HostedPartRoute, part));
        Assert.True(AgentApiKeyUsageFilter.CountsAsWrite(tool, "POST", Root, Root));
        Assert.Same(tool, McpBuiltinTools.MatchRouteTemplate("POST", McpBuiltinTools.HostedPartRoute.TrimStart('/')));
        Assert.Equal("map_web_complete_upload", McpBuiltinTools.MatchRequest("POST", $"{Root}/{id}/complete")?.Name);
        var provider = new EphemeralDataProtectionProvider();
        var token = McpHostedSiteUploadTicket.IssuePart(provider, Key, id).Token;
        Assert.True(McpHostedSiteUploadTicket.TryRead(provider, token, "POST", part, out _));
        Assert.False(McpHostedSiteUploadTicket.TryRead(provider, token, "POST", part, out _, DateTime.UtcNow.AddMinutes(11)));
        Assert.False(McpHostedSiteUploadTicket.TryRead(provider, token, "POST", $"{Root}/{id}/complete", out _));
        Assert.False(McpHostedSiteUploadTicket.TryRead(provider, token, "POST", $"{Root}/{Guid.NewGuid():N}/part", out _));
    }

    // 仅按名称执行。临时 Mongo 库和磁盘，不使用真实站点、密钥或云存储。
    [Fact, Trait("Category", "Integration")]
    public Task Resume_reupload_and_open_original_share() => RoundTripAsync(15L * PartSize + 137);

    [Fact, Trait("Category", "Manual")]
    public Task Exact_two_GiB_through_HTTP_and_worker() => RoundTripAsync(2L << 30);

    private static async Task RoundTripAsync(long length)
    {
        using var temp = new TemporaryStorage();
        await using var mongo = await RunMongoFixture.CreateAsync("mcp_chunks");
        var storage = new LocalAssetStorage(temp.Path);
        var teams = new Mock<ITeamService>();
        teams.Setup(t => t.GetMyTeamIdsAsync(It.IsAny<string>(), It.IsAny<CancellationToken>())).ReturnsAsync([]);
        var sites = new HostedSiteService(mongo.Db, storage, Mock.Of<IShortLinkService>(),
            Mock.Of<ISharePasswordService>(), teams.Object, Mock.Of<ITeamActivityService>(),
            Mock.Of<IUploadProgressService>(), Mock.Of<IAskOpeningQuestionGenerator>(), NullLogger<HostedSiteService>.Instance);
        var worker = new HostedSiteOptimizationService(mongo.Db, storage, sites, NullLogger<HostedSiteOptimizationService>.Instance);
        var key = new AgentApiKey { Id = Guid.NewGuid().ToString("N"), OwnerUserId = "owner",
            Scopes = ["web-pages:write"], McpDailyWriteQuota = 12, McpRateLimitPerMin = 1200 };
        await mongo.Db.AgentApiKeys.InsertOneAsync(key);
        await using var app = CreateServer(mongo, sites, worker, key);
        app.Urls.Add("http://localhost");
        await app.StartAsync();
        using var client = app.GetTestClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", Key);
        var listed = await Rpc(client, "tools/list", new { });
        var tools = listed.GetProperty("tools").EnumerateArray().Select(t => t.GetProperty("name").GetString()).ToList();
        Assert.Contains("map_web_start_upload", tools);
        Assert.Contains("map_web_complete_upload", tools);
        var info = await Tool(client, "map_web_get_upload_info", new { });
        Assert.Equal(29L << 20, info.GetProperty("maxDirectUploadBytes").GetInt64());
        Assert.Equal(2L << 30, info.GetProperty("chunked").GetProperty("maxVideoBytes").GetInt64());
        var zip = new MemoryStream();
        using (var archive = new ZipArchive(zip, ZipArchiveMode.Create, true))
        {
            using var writer = new StreamWriter(archive.CreateEntry("index.html").Open());
            writer.Write("<!doctype html><title>Original</title><h1>Original</h1>");
        }
        var source = zip.ToArray();
        var create = new { fileName = "site.zip", fileSize = source.Length, title = "Original",
            tags = new[] { "demo" }, sha256 = Convert.ToHexString(SHA256.HashData(source)), clientRequestId = "create" };
        var first = await Read(await client.PostAsJsonAsync(Root, create));
        var createId = first.GetProperty("uploadId").GetString();
        var firstTicket = await Read(await client.GetAsync($"{Info}?uploadId={createId}"));
        await Read(await Part(client, firstTicket, 0, source));
        await Read(await client.PostAsync($"{Root}/{createId}/complete", null));
        Assert.True(await worker.ProcessNextQueuedAsync());
        var saved = await Read(await client.GetAsync($"{Info}?uploadId={createId}"));
        Assert.Equal("saved", saved.GetProperty("status").GetString());
        var siteId = saved.GetProperty("siteId").GetString()!;
        var link = new WebPageShareLink { SiteId = siteId, Visibility = "public", CreatedBy = "owner" };
        await mongo.Db.WebPageShareLinks.InsertOneAsync(link);
        var links = await Read(await client.GetAsync("/api/open/web-pages/shares?siteId=" + siteId));
        var original = Assert.Single(links.GetProperty("items").EnumerateArray());
        Assert.False(original.GetProperty("isFixedVersion").GetBoolean());
        Assert.EndsWith("/s/wp/" + link.Token, original.GetProperty("shareUrl").GetString());
        Assert.Equal(siteId, Assert.Single(original.GetProperty("siteIds").EnumerateArray()).GetString());
        var before = Assert.Single((await sites.ViewShareAsync(link.Token, null))!.Sites);
        Assert.Equal(siteId, before.Id);
        var count = (int)((length + PartSize - 1) / PartSize);
        var buffer = new byte[PartSize];
        int Prepare(int i)
        {
            BitConverter.TryWriteBytes(buffer, i);
            return (int)Math.Min(length - (long)i * PartSize, PartSize);
        }
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        for (var i = 0; i < count; i++) hash.AppendData(buffer, 0, Prepare(i));
        var digest = Convert.ToHexString(hash.GetHashAndReset());
        var change = new { fileName = "test.mp4", fileSize = length, siteId, sha256 = digest, clientRequestId = "replace" };
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync(Root,
            change with { fileSize = (2L << 30) + 1, clientRequestId = "too-big" })).StatusCode);
        var start = await Tool(client, "map_web_start_upload", change);
        var id = start.GetProperty("uploadId").GetString();
        Assert.Equal(count, start.GetProperty("totalChunks").GetInt32());
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync(Root, change with { sha256 = new string('1', 64) })).StatusCode);
        var url = $"{Info}?uploadId={id}";
        var ticket = await Tool(client, "map_web_get_upload_info", new { uploadId = id });
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", Other);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync(url)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(Root, change)).StatusCode);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", Key);
        Assert.Equal(HttpStatusCode.BadRequest, (await Part(client, ticket, 0, [0])).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await Part(client, ticket, count, [0])).StatusCode);
        Prepare(1);
        await Read(await Part(client, ticket, 1, buffer));
        Assert.True((await Read(await Part(client, ticket, 1, buffer))).GetProperty("deduplicated").GetBoolean());
        var complete = $"{Root}/{id}/complete";
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsync(complete, null)).StatusCode);
        Assert.Equal(id, (await Read(await client.PostAsJsonAsync(Root, change))).GetProperty("uploadId").GetString());
        ticket = await Read(await client.GetAsync(url));
        Assert.Equal(1, Assert.Single(ticket.GetProperty("uploadedChunkIndexes").EnumerateArray()).GetInt32());
        // 让第 0 片恰好在鉴权读完会话、状态查询开始时落盘，稳定复现续传竞态。
        Prepare(0);
        var concurrent = new Mock<IHostedSiteOptimizationService>();
        concurrent.Setup(s => s.GetUploadStatusAsync(id!, "owner", It.IsAny<CancellationToken>()))
            .Returns(async (string upload, string owner, CancellationToken ct) =>
            {
                await worker.UploadChunkAsync(upload, owner, 0, buffer, ct);
                return await worker.GetUploadStatusAsync(upload, owner, ct);
            });
        await using (var lookup = CreateServer(mongo, sites, concurrent.Object, key))
        {
            await lookup.StartAsync();
            using var reader = lookup.GetTestClient();
            reader.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", Key);
            var state = await Read(await reader.GetAsync(url));
            Assert.Equal("uploading", state.GetProperty("status").GetString());
            Assert.Equal(2, state.GetProperty("uploadedChunks").GetInt32());
            Assert.Equal(2L * PartSize, state.GetProperty("uploadedBytes").GetInt64());
            Assert.Equal(new[] { 0, 1 }, state.GetProperty("uploadedChunkIndexes").EnumerateArray().Select(x => x.GetInt32()));
        }
        for (var i = 2; i < count; i++)
        {
            var size = Prepare(i);
            await Read(await Part(client, ticket, i, size == buffer.Length ? buffer : buffer[..size]));
        }
        Assert.Equal(length, (await Read(await client.GetAsync(url))).GetProperty("uploadedBytes").GetInt64());
        await Tool(client, "map_web_complete_upload", new { uploadId = id, clientRequestId = "finish" });
        await Read(await client.PostAsync(complete, null));
        Assert.True(await worker.ProcessNextQueuedAsync());
        var result = await Tool(client, "map_web_get_upload_info", new { uploadId = id });
        Assert.Equal("saved", result.GetProperty("status").GetString());
        Assert.Equal(siteId, result.GetProperty("siteId").GetString());
        Assert.Equal(siteId, (await Read(await client.PostAsync(complete, null))).GetProperty("siteId").GetString());
        Assert.Equal("saved", (await Read(await client.PostAsJsonAsync(Root, change))).GetProperty("status").GetString());
        Assert.False(await worker.ProcessNextQueuedAsync());
        var counters = await mongo.Db.McpUsageCounters.Find(c => c.Kind == "write" && c.KeyId == key.Id).ToListAsync();
        Assert.Equal(4, counters.Sum(c => c.Count));
        var active = (await sites.GetByIdAsync(siteId, "owner", default))!;
        Assert.Contains("demo", active.Tags);
        Assert.Equal("Original", active.Title);
        Assert.Equal(1L, await mongo.Db.HostedSites.CountDocumentsAsync(FilterDefinition<HostedSite>.Empty));
        Assert.True(await mongo.Db.HostedSiteRevisions.CountDocumentsAsync(x => x.SiteId == siteId) > 0);
        var after = Assert.Single((await sites.ViewShareAsync(link.Token, null))!.Sites);
        Assert.Equal(siteId, after.Id);
        Assert.NotEqual(before.SiteUrl, after.SiteUrl);
        var media = Assert.Single(active.Files, f => f.MimeType == "video/mp4");
        Assert.Equal(length, media.Size);
        await using var stream = File.OpenRead(Path.Combine(temp.Path, media.CosKey));
        Assert.Equal(digest, Convert.ToHexString(await SHA256.HashDataAsync(stream)));
        if (length == 2L << 30) return;
        var corrupt = change with { fileSize = 3, clientRequestId = "bad" };
        var bad = await Read(await client.PostAsJsonAsync(Root, corrupt));
        var badId = bad.GetProperty("uploadId").GetString();
        var badInfo = $"{Info}?uploadId={badId}";
        await Read(await Part(client, await Read(await client.GetAsync(badInfo)), 0, [1, 2, 3]));
        await Read(await client.PostAsync($"{Root}/{badId}/complete", null));
        Assert.True(await worker.ProcessNextQueuedAsync());
        Assert.Equal("failed", (await Read(await client.GetAsync(badInfo))).GetProperty("status").GetString());
        Assert.Equal(active.ContentVersion, (await sites.GetByIdAsync(siteId, "owner", default))!.ContentVersion);
        var stale = change with { fileSize = 3, sha256 = Convert.ToHexString(SHA256.HashData(new byte[] { 1, 2, 3 })),
            clientRequestId = "stale" };
        var staleId = (await Read(await client.PostAsJsonAsync(Root, stale))).GetProperty("uploadId").GetString();
        var staleInfo = $"{Info}?uploadId={staleId}";
        await Read(await Part(client, await Read(await client.GetAsync(staleInfo)), 0, [1, 2, 3]));
        await Read(await client.PostAsync($"{Root}/{staleId}/complete", null));
        var version = active.ContentVersion.AddDays(1);
        await mongo.Db.HostedSites.UpdateOneAsync(x => x.Id == siteId,
            Builders<HostedSite>.Update.Set(x => x.ContentVersion, version));
        Assert.True(await worker.ProcessNextQueuedAsync());
        Assert.Equal("failed", (await Read(await client.GetAsync(staleInfo))).GetProperty("status").GetString());
        Assert.Equal(version, (await sites.GetByIdAsync(siteId, "owner", default))!.ContentVersion);
        var alien = new HostedSiteOptimizationSession { OwnerUserId = "owner",
            Mcp = new("other", "a", digest, null, "local", "other-branch", "other-branch"),
            Status = HostedSiteOptimizationStatuses.McpQueued };
        await mongo.Db.HostedSiteOptimizationSessions.InsertOneAsync(alien);
        Assert.False(await worker.ProcessNextQueuedAsync());
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync($"{Info}?uploadId={alien.Id}")).StatusCode);
    }

    private static async Task<JsonElement> Rpc(HttpClient client, string method, object parameters)
    {
        using var response = await client.PostAsJsonAsync("/api/mcp", new { jsonrpc = "2.0", id = 1, method, @params = parameters });
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("result");
    }

    private static async Task<JsonElement> Tool(HttpClient client, string name, object arguments)
    {
        var result = await Rpc(client, "tools/call", new { name, arguments });
        Assert.False(result.GetProperty("isError").GetBoolean(), name);
        var text = result.GetProperty("content")[0].GetProperty("text").GetString()!;
        return JsonSerializer.Deserialize<JsonElement>(text).GetProperty("data");
    }

    private static async Task<JsonElement> Read(HttpResponseMessage response)
    {
        using (response)
        {
            response.EnsureSuccessStatusCode();
            var payload = await response.Content.ReadFromJsonAsync<JsonElement>();
            Assert.True(payload.GetProperty("success").GetBoolean());
            return payload.GetProperty("data");
        }
    }

    private static async Task<HttpResponseMessage> Part(HttpClient client, JsonElement ticket, int index, byte[] bytes)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, ticket.GetProperty("uploadUrl").GetString() + $"?index={index}");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", ticket.GetProperty("uploadToken").GetString());
        request.Content = new ByteArrayContent(bytes);
        request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        request.Content.Headers.ContentLength = bytes.Length;
        return await client.SendAsync(request);
    }

    private static WebApplication CreateServer(RunMongoFixture mongo, IHostedSiteService sites,
        IHostedSiteOptimizationService worker, AgentApiKey primary)
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        builder.Services.AddSingleton(Mock.Of<IAssetStorageRuntimeInfo>(s => s.ProviderName == "local"));
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        var keys = new Mock<IAgentApiKeyService>();
        var permissions = new Mock<IAdminPermissionService>();
        foreach (var credential in new[] { Key, Other })
        {
            var key = credential == Key ? primary : new AgentApiKey { Id = Guid.NewGuid().ToString("N"),
                OwnerUserId = "owner", BlockDestructive = true, Scopes = ["web-pages:write"] };
            keys.Setup(x => x.LookupByPlaintextAsync(credential, It.IsAny<CancellationToken>()))
                .ReturnsAsync(new AgentApiKeyLookupResult(key, false));
        }
        permissions.Setup(x => x.GetEffectivePermissionsAsync("owner", false, It.IsAny<CancellationToken>()))
            .ReturnsAsync(["access", "web-pages.read", "web-pages.write"]);
        builder.Services.AddSingleton(mongo.Db);
        builder.Services.AddSingleton(sites);
        builder.Services.AddSingleton(worker);
        builder.Services.AddSingleton(keys.Object);
        builder.Services.AddSingleton(permissions.Object);
        builder.Services.AddSingleton<IOpenPlatformService>(Mock.Of<IOpenPlatformService>());
        builder.Services.AddSingleton<IDataProtectionProvider>(new EphemeralDataProtectionProvider());
        builder.Services.AddSingleton<McpLoopbackSignal>();
        builder.Services.AddAuthentication("ApiKey").AddScheme<ApiKeyAuthenticationOptions, ApiKeyAuthenticationHandler>("ApiKey", _ => { });
        builder.Services.AddAuthorization();
        var factory = new Mock<IHttpClientFactory>();
        builder.Services.AddSingleton(factory.Object);
        builder.Services.AddSingleton<McpUsageService>();
        builder.Services.AddMemoryCache();
        builder.Services.AddControllers(o => o.Filters.Add<AgentApiKeyUsageFilter>())
            .ConfigureApplicationPartManager(m => m.FeatureProviders.Add(new OnlyHosting()));
        var app = builder.Build();
        factory.Setup(x => x.CreateClient("McpLoopback")).Returns(() => app.GetTestClient());
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapControllers();
        return app;
    }

    private sealed class OnlyHosting : IApplicationFeatureProvider<ControllerFeature>
    {
        public void PopulateFeature(IEnumerable<ApplicationPart> parts, ControllerFeature feature)
        {
            feature.Controllers.Clear();
            feature.Controllers.Add(typeof(WebPagesOpenApiController).GetTypeInfo());
            feature.Controllers.Add(typeof(McpGatewayController).GetTypeInfo());
        }
    }

    private sealed class TemporaryStorage : IDisposable
    {
        private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("mcp-hosted-");
        public string Path => _dir.FullName;
        public void Dispose() => _dir.Delete(recursive: true);
    }
}
