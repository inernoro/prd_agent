using System.Net;
using System.Net.Http.Headers;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class QuickCreationExportWorkerTests
{
    private const string Original = "http://film-old:8093/";
    private const string Current = "http://design:8093/";
    private const string Another = "http://film-new:8093/";

    [Theory]
    [InlineData("retired", Current, "done")]
    [InlineData("no-slots", Current, "done")]
    [InlineData("configured", Original, "done")]
    [InlineData("unbound", Current, "done")]
    [InlineData("busy", Current, "queued")]
    [InlineData("configured-busy", Original, "queued")]
    [InlineData("export-disabled", Current, "failed")]
    [InlineData("expired-lease", Current, "done")]
    [InlineData("second-interruption", null, "failed")]
    [InlineData("claim-lost", null, null)]
    [InlineData("trial", null, "failed")]
    [InlineData("unfinished", null, "failed")]
    [InlineData("wrong-package", null, "failed")]
    [InlineData("wrong-scope", null, "failed")]
    [InlineData("wrong-digest", null, "failed")]
    [InlineData("missing-key", null, "failed")]
    [InlineData("session-only", null, "failed")]
    [InlineData("same-address", null, "failed")]
    public async Task Export_UsesOnlyTheVerifiedPackageAndCurrentProjectEndpoint(
        string scenario, string? expectedEndpoint, string? expectedState)
    {
        var expired = scenario is "expired-lease" or "second-interruption";
        var run = new DesignArtifactRun
        {
            Id = Guid.NewGuid().ToString("N"), UserId = "owner", Status = scenario == "unfinished" ? RunStatuses.Running : RunStatuses.Done,
            DeploymentSlug = scenario == "wrong-scope" ? "other-branch" : DeploymentScope.Current,
            ArtifactType = DesignArtifactTypes.CodeFilm, Runtime = DesignArtifactRuntimes.OpenDesign,
            CodeFilmRuntimeSlot = scenario == "unbound" ? null : Original,
            WorkspaceResultAssetKey = "result", WorkspaceBaseRevision = "base",
            QuickCreation = new() { BrowserFilm = true, Trial = scenario == "trial", TemplateId = "caption-news" },
            BrowserFilmExport = expired ? new()
            {
                Status = "running", Lease = "stale", ExpiresAt = DateTime.UtcNow.AddSeconds(-1),
                Interruptions = scenario == "second-interruption" ? 1 : 0,
            } : new(),
        };
        var package = Package(scenario == "wrong-package" ? "another-film" : run.Id);
        run.WorkspaceResultSha256 = scenario == "wrong-digest" ? new string('0', 64) : Hash(package);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            [OpenDesignTransportResolver.BaseUrlKey] = scenario == "same-address" ? Original : Current,
            [OpenDesignTransportResolver.ApiKeyKey] = scenario == "missing-key" ? null : "test-only",
            [OpenDesignTransportResolver.TransportKey] = scenario == "session-only" ? "cds-session" : "service",
            [OpenDesignTransportResolver.CodeFilmSlotsKey] = scenario switch
            {
                "no-slots" => null,
                "configured" or "configured-busy" => Original + "," + Another,
                _ => Another,
            },
        }).Build();
        var runs = new Mock<IMongoCollection<DesignArtifactRun>>(MockBehavior.Strict);
        var cursor = new Mock<IAsyncCursor<DesignArtifactRun>>();
        cursor.SetupGet(x => x.Current).Returns([run]);
        cursor.SetupSequence(x => x.MoveNextAsync(It.IsAny<CancellationToken>())).ReturnsAsync(true).ReturnsAsync(false);
        runs.Setup(x => x.FindAsync(It.IsAny<FilterDefinition<DesignArtifactRun>>(), It.IsAny<FindOptions<DesignArtifactRun, DesignArtifactRun>>(),
            It.IsAny<CancellationToken>())).ReturnsAsync(cursor.Object);
        runs.Setup(x => x.UpdateOneAsync(It.IsAny<FilterDefinition<DesignArtifactRun>>(), It.IsAny<UpdateDefinition<DesignArtifactRun>>(),
            It.IsAny<UpdateOptions>(), It.IsAny<CancellationToken>())).ReturnsAsync(new UpdateResult.Acknowledged(1, scenario == "claim-lost" ? 0 : 1, null));
        var database = new Mock<IMongoDatabase>(MockBehavior.Strict);
        database.Setup(x => x.GetCollection<DesignArtifactRun>("design_artifact_runs_v2", null)).Returns(runs.Object);
        // 仅使用内存集合，不构造 MongoClient。
        var db = (MongoDbContext)RuntimeHelpers.GetUninitializedObject(typeof(MongoDbContext));
        typeof(MongoDbContext).GetField("_database", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(db, database.Object);
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        storage.Setup(s => s.TryDownloadBytesAsync("result", It.IsAny<CancellationToken>())).ReturnsAsync(package);
        storage.Setup(s => s.SaveFilmExportAsync(It.IsAny<Stream>(), Hash(Media), run.Id + ".mp4", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new StoredAsset(Hash(Media), "", Media.Length, "video/mp4", "saved"));
        var protection = new EphemeralDataProtectionProvider();
        using var services = new ServiceCollection().AddSingleton(db).AddSingleton(storage.Object)
            .AddSingleton(new QuickCreationNarrationService(null!, storage.Object, protection))
            .AddSingleton<IDesignArtifactWorkspaceBroker>(new DesignArtifactWorkspaceBroker(db, storage.Object, protection,
                config, Mock.Of<IDesignArtifactGatewayGrantService>())).BuildServiceProvider();
        using var handler = new HttpStub(scenario);
        using var worker = new QuickCreationExportWorker(services.GetRequiredService<IServiceScopeFactory>(), handler, config,
            NullLogger<QuickCreationExportWorker>.Instance);
        await worker.ProcessNextAsync(CancellationToken.None);

        Assert.Equal(scenario == "unbound" ? null : Original, run.CodeFilmRuntimeSlot);
        if (expectedEndpoint == null) Assert.Empty(handler.Requests);
        else
        {
            var (endpoint, body) = Assert.Single(handler.Requests);
            Assert.Equal(new Uri(new Uri(expectedEndpoint), "/v1/film-exports"), endpoint);
            using var json = JsonDocument.Parse(body);
            var payload = json.RootElement;
            Assert.Equal(3, payload.EnumerateObject().Count());
            Assert.Equal(10, payload.GetProperty("durationSec").GetInt32());
            Assert.Equal(Media, payload.GetProperty("aac").GetBytesFromBase64());
            Assert.Contains(Convert.ToBase64String("scene-one"u8), payload.GetProperty("html").GetString());
            Assert.DoesNotContain(run.Id, body);
        }
        var writes = runs.Invocations.Where(x => x.Method.Name == "UpdateOneAsync").ToArray();
        Assert.Equal(scenario is "claim-lost" or "second-interruption" ? 1 : 2, writes.Length);
        var args = new RenderArgs<DesignArtifactRun>(BsonSerializer.LookupSerializer<DesignArtifactRun>(), BsonSerializer.SerializerRegistry);
        var claim = ((FilterDefinition<DesignArtifactRun>)writes[0].Arguments[0]).Render(args);
        Assert.Contains("BrowserFilmExport.ExpiresAt", claim.ToString());
        Assert.Contains("$lte", claim.ToString());
        if (expired) Assert.Equal("stale", claim["BrowserFilmExport.Lease"].AsString);
        if (expectedState == null) return;
        var finished = ((UpdateDefinition<DesignArtifactRun>)writes[^1].Arguments[1]).Render(args);
        var fields = finished["$set"];
        Assert.Equal(expectedState, fields["BrowserFilmExport.Status"].AsString);
        Assert.True(fields["BrowserFilmExport.Lease"].IsBsonNull);
        Assert.True(fields["BrowserFilmExport.ExpiresAt"].IsBsonNull);
        if (scenario == "second-interruption") return;
        var assigned = ((UpdateDefinition<DesignArtifactRun>)writes[0].Arguments[1]).Render(args);
        var owner = ((FilterDefinition<DesignArtifactRun>)writes[^1].Arguments[0]).Render(args);
        Assert.Equal(assigned["$set"]["BrowserFilmExport.Lease"], owner["BrowserFilmExport.Lease"]);
        Assert.Equal(expired ? 1 : 0, fields["BrowserFilmExport.Interruptions"].AsInt32);
        if (expectedState == "done") Assert.Equal("saved", fields["BrowserFilmExport.AssetKey"].AsString);
        if (expectedState == "queued" || scenario == "export-disabled")
        {
            var attempt = finished["$push"]["BrowserFilmExportAttempts"]["$each"][0];
            Assert.Equal(expectedState == "queued" ? 409 : 503, attempt["HttpStatus"].AsInt32);
            Assert.Equal(expectedState == "queued" ? "busy" : "rejected", attempt["Outcome"].AsString);
            Assert.Equal(expectedState == "queued" ? "export_busy" : "export_unavailable", attempt["ResponseCode"].AsString);
            Assert.True(fields["BrowserFilmExport.AssetKey"].IsBsonNull);
        }
    }

    private static readonly byte[] Media = [0, 0, 0, 32, .. "ftyp"u8, .. new byte[24]];
    private static string Hash(byte[] data) => Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();

    private static byte[] Package(string id)
    {
        static DesignWorkspaceFile FileEntry(string path, object source)
        {
            var data = JsonSerializer.SerializeToUtf8Bytes(source, DesignArtifactWorkspaceContract.JsonOptions);
            return new(path, Convert.ToBase64String(data), Hash(data), data.Length, "application/json");
        }
        var captions = new[] { new QuickCreationCaption(0, 5, "第一幕") };
        var bundle = FileEntry("film-bundle.json", new
        {
            version = 1, durationSec = 10, width = 1920, height = 1080, fps = 24, captions, aac = Media,
            opus = new byte[] { 0x1a, 0x45, 0xdf, 0xa3 }.Concat(new byte[28]).ToArray(),
            scenes = new[] { "scene-one", "scene-two" }.Select(s => new { code = Encoding.UTF8.GetBytes(s), durationSec = 5 }),
        });
        var summary = FileEntry("film.json", new { durationSec = 10, hasAudio = true, captions });
        return JsonSerializer.SerializeToUtf8Bytes(new DesignWorkspacePackage(DesignArtifactWorkspaceBroker.SchemaVersion,
            id, "base", [bundle, summary]), DesignArtifactWorkspaceContract.JsonOptions);
    }

    private sealed class HttpStub(string scenario) : HttpMessageHandler, IHttpClientFactory
    {
        public List<(Uri Endpoint, string Body)> Requests { get; } = [];
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add((request.RequestUri!, await request.Content!.ReadAsStringAsync(ct)));
            if (scenario == "export-disabled") return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
            {
                Content = new StringContent("""{"error":{"code":"export_unavailable"}}""", Encoding.UTF8, "application/json"),
            };
            if (scenario is "busy" or "configured-busy") return new HttpResponseMessage(HttpStatusCode.Conflict)
            {
                Content = new StringContent("""{"error":{"code":"export_busy"}}""", Encoding.UTF8, "application/json"),
            };
            var result = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(Media) };
            result.Content.Headers.ContentType = new MediaTypeHeaderValue("video/mp4");
            return result;
        }
    }
}
