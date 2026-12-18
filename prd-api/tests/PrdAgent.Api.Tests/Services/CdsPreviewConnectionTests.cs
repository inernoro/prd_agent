using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Infrastructure.Services.InfraConnections;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Api.Tests.Middleware;
using PrdAgent.Infrastructure.Services.InfraAgentSessions;
using System.Security.Claims;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Security;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class CdsPreviewConnectionTests
{
    private const string Cds = "https://cds.test";
    private const string Origin = "https://preview.map.test";

    [Theory]
    [InlineData("/api/infra-connections/paste")]
    [InlineData("/api/infra-connections/cds/authorize/complete")]
    public void PairingMaterialIsExcludedFromSharedLogs(string path) =>
        Assert.True(RequestLogRedactionProbe.CarriesCredential(path));

    [Fact]
    public void AdvertisedConsoleIsOptInAndCannotChangeTheCdsRequestDestination()
    {
        const string advertised = "https://dashboard.test";
        string[] required = ["instance:read", "deployment:stream", "shared-service:deploy"];
        var original = CdsPreviewBinding.Resolve(Cds, "project::branch", Origin, Origin)!;
        Assert.Null(original.PairingEndpoint(advertised, required));
        var binding = CdsPreviewBinding.Resolve(Cds, "project::branch", Origin, Origin, advertised)!;
        Assert.Equal(original.MapId, binding.MapId);
        Assert.Equal(Cds, binding.PairingEndpoint(advertised + "/", required));
        Assert.Equal(Cds, binding.PairingEndpoint(Cds, required));
        Assert.Null(binding.PairingEndpoint(advertised + ".other.test", required));
        Assert.Null(binding.PairingEndpoint(advertised + "/connect", required));
        Assert.Null(binding.PairingEndpoint(advertised, [.. required, "report:read"]));
        Assert.Null(binding.PairingEndpoint(null, required));
        Assert.Throws<InvalidOperationException>(() =>
            CdsPreviewBinding.Resolve(null, "project::branch", Origin, Origin, advertised));
        Assert.Throws<InvalidOperationException>(() =>
            CdsPreviewBinding.Resolve(Cds, "project::branch", Origin, Origin, advertised + "/connect"));
        Assert.Throws<InvalidOperationException>(() =>
            CdsPreviewBinding.Resolve(Cds, "project::branch", Origin, Origin, "http://dashboard.test"));
    }

    [Fact]
    public void ExistingConnectionsRemainTheDefaultAndPreviewIdentityDoesNotFollowTheCommit()
    {
        Assert.Null(CdsPreviewBinding.Resolve(null, null, null, null));
        var binding = CdsPreviewBinding.Resolve(Cds, "project::branch", Origin + "/", Origin)!;
        Assert.Equal(binding.MapId, CdsPreviewBinding.Resolve(Cds, "project::branch", Origin, Origin)!.MapId);
        Assert.NotEqual(binding.MapId, CdsPreviewBinding.Resolve(Cds, "other::branch", Origin, Origin)!.MapId);
        Assert.NotEqual(binding.MapId, CdsPreviewBinding.Resolve("https://other.cds.test", "project::branch", Origin, Origin)!.MapId);
        Assert.NotEqual(binding.MapId, CdsPreviewBinding.Resolve(Cds, "project::other", Origin, Origin)!.MapId);
        const string alt = "https://other.map.test";
        Assert.NotEqual(binding.MapId, CdsPreviewBinding.Resolve(Cds, "project::branch", alt, alt)!.MapId);
        string[] required = ["instance:read", "deployment:stream", "shared-service:deploy"];
        Assert.Equal(Cds, binding.PairingEndpoint(Cds + "/", required));
        Assert.Null(binding.PairingEndpoint(alt, required));
        Assert.Null(binding.PairingEndpoint(Cds, null));
        Assert.Null(binding.PairingEndpoint(Cds, [.. required, "report:read"]));
        Assert.Null(binding.PairingEndpoint(Cds, required[..2]));
        Assert.Null(binding.PairingEndpoint(Cds, [.. required[..2], "instance:read"]));
        Assert.Throws<InvalidOperationException>(() =>
            CdsPreviewBinding.Resolve("http://cds.test", "project::branch", Origin, Origin));
    }

    [Theory]
    [InlineData(null, Origin, Origin)]
    [InlineData("project::branch", null, Origin)]
    [InlineData("project::branch", Origin, null)]
    [InlineData("project::branch", "http://preview.map.test", "http://preview.map.test")]
    [InlineData("project::branch", Origin, "https://other.map.test")]
    [InlineData("project::branch", Origin + "/other", Origin)]
    [InlineData("project::branch", Origin, Origin + "?login=1")]
    public void OptInCannotFallBackToAConnectionBelongingToAnotherSite(
        string? scope, string? preview, string? callback)
    {
        Assert.Throws<InvalidOperationException>(() => CdsPreviewBinding.Resolve(Cds, scope, preview, callback));
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task AccountsAndDocumentsShareTheDatabaseWhileCdsPairingsCannotReplaceOneAnother()
    {
        await using var fixture = await RunMongoFixture.CreateAsync("preview_pair");
        var primary = fixture.Db;
        var uri = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")!;
        MongoDbContext Preview(string branch) => new(uri, primary.Database.DatabaseNamespace.DatabaseName,
            previewBinding: CdsPreviewBinding.Resolve(Cds, "p::" + branch, Origin, Origin));
        var a = Preview("a");
        var b = Preview("b");
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Jwt:Secret"] = Guid.NewGuid().ToString("N")
        }).Build();
        var protection = new EphemeralDataProtectionProvider();
        InfraConnectionService Service(MongoDbContext db) => new(db, protection,
            new Mock<IHttpClientFactory>(MockBehavior.Strict).Object, new HttpContextAccessor(), config,
            new Mock<IAgentApiKeyService>(MockBehavior.Strict).Object, NullLogger<InfraConnectionService>.Instance);
        var permissions = new Mock<IAdminPermissionService>();
        var controller = new InfraConnectionsController(Service(a), a, permissions.Object)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(
                    new ClaimsIdentity([new Claim("sub", "owner")], "test")) }
            }
        };
        var granted = permissions.Setup(p =>
            p.GetEffectivePermissionsAsync("owner", false, It.IsAny<CancellationToken>()));
        granted.ReturnsAsync(new[] { AdminPermissionCatalog.SettingsRead });
        Assert.IsType<ForbidResult>(await controller.Delete("unused", default));
        Assert.IsType<ForbidResult>(await controller.Paste(new() { ClipboardText = "unused" }, default));
        granted.ReturnsAsync(new[] { AdminPermissionCatalog.SettingsWrite });
        Assert.True(await controller.CanManagePreviewAsync(default));
        var redirect = await Assert.ThrowsAsync<InfraConnectionException>(() =>
            Service(a).StartCdsAuthorizationAsync("https://cds.test", Origin, "owner", default));
        Assert.Equal(403, redirect.HttpStatus);
        Assert.False(await primary.AppSettings.Find(_ => true).AnyAsync());
        var start = await Service(primary).StartCdsAuthorizationAsync("https://cds.test", Origin, "owner", default);
        Assert.DoesNotContain(a.PreviewBinding!.MapId, start.AuthorizeUrl);
        await Assert.ThrowsAsync<InfraConnectionException>(() =>
            Service(a).StartCdsAuthorizationAsync("https://cds.test", "https://other.map.test", "owner", default));
        foreach (var wrong in new[] { a, b })
        {
            var denied = await Assert.ThrowsAsync<InfraConnectionException>(() =>
                Service(wrong).CompleteCdsAuthorizationAsync("unused", start.State, "owner", default));
            Assert.Equal(403, denied.HttpStatus);
        }
        Assert.Equal(primary.Users.CollectionNamespace, a.Users.CollectionNamespace);
        Assert.Equal(primary.DocumentStores.CollectionNamespace, b.DocumentStores.CollectionNamespace);
        Assert.Equal(primary.DesignArtifactRuns.CollectionNamespace, b.DesignArtifactRuns.CollectionNamespace);
        var shared = new InfraConnection { PartnerId = "cds", Status = "active" };
        var own = new InfraConnection { PartnerId = "cds", Status = "active", PreviewMapId = a.PreviewBinding!.MapId };
        var another = new InfraConnection { PartnerId = "cds", Status = "active", PreviewMapId = b.PreviewBinding!.MapId };
        await primary.InfraConnections.InsertOneAsync(shared);
        await a.InfraConnections.InsertOneAsync(own);
        await b.InfraConnections.InsertOneAsync(another);
        Assert.Equal(own.Id, (await Preview("a").InfraConnections.Find(_ => true).SingleAsync()).Id);
        Assert.Null(await Service(a).GetRawAsync(another.Id, default));
        Assert.Null(await Service(a).GetRawAsync(shared.Id, default));
        Assert.Equal(0, (await a.InfraConnections.DeleteOneAsync(x => x.Id == another.Id)).DeletedCount);
        Assert.Equal(0, (await a.InfraConnections.UpdateOneAsync(x => x.Id == shared.Id,
            Builders<InfraConnection>.Update.Set(x => x.Status, "revoked"))).MatchedCount);
        Assert.Equal(1, (await a.InfraConnections.UpdateManyAsync(x => x.PartnerId == "cds",
            Builders<InfraConnection>.Update.Set(x => x.Status, "revoked"))).ModifiedCount);
        Assert.Equal("active", (await primary.InfraConnections.Find(_ => true).SingleAsync()).Status);
        Assert.Equal("active", (await b.InfraConnections.Find(_ => true).SingleAsync()).Status);
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task CleanupCannotClaimSessionsOfAnotherPreviewOrTheExistingSite()
    {
        await using var fixture = await RunMongoFixture.CreateAsync("preview_stops");
        var primary = fixture.Db;
        var uri = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")!;
        MongoDbContext Preview(string branch) => new(uri, primary.Database.DatabaseNamespace.DatabaseName,
            previewBinding: CdsPreviewBinding.Resolve(Cds, "p::" + branch, Origin, Origin));
        var a = Preview("a");
        var b = Preview("b");
        foreach (var db in new[] { primary, b })
            await db.InfraAgentSessions.InsertOneAsync(new InfraAgentSession
            {
                Id = db == b ? "b-session" : "shared-session", PreviewMapId = db.PreviewBinding?.MapId,
                UserId = "same-owner", ConnectionId = "existing", Status = InfraAgentSessionStatuses.Running,
                CleanupRequestedAt = DateTime.UtcNow.AddMinutes(-5), CdsSessionId = "managed"
            });
        using var http = new HttpClient();
        var connections = new Mock<IInfraConnectionService>(MockBehavior.Strict);
        var service = new InfraAgentSessionService(a, NullLogger<InfraAgentSessionService>.Instance,
            connections.Object, Mock.Of<IInfraAgentRuntimeProfileService>(), null,
            Mock.Of<IInfraAgentRuntimeJobQueue>(), Mock.Of<IAgentToolRegistry>(), http);
        Assert.Equal(0, await service.RecoverPendingStopsAsync(default));
        Assert.Null(await service.StopAsync("same-owner", "b-session", default));
        connections.VerifyNoOtherCalls();
        foreach (var db in new[] { primary, b })
        {
            var session = await db.InfraAgentSessions.Find(_ => true).SingleAsync();
            Assert.Equal(InfraAgentSessionStatuses.Running, session.Status);
            Assert.Null(session.CleanupNextAttemptAt);
            Assert.Null(session.StopLeaseExpiresAt);
        }
        await a.InfraAgentSessions.InsertOneAsync(new InfraAgentSession
            { Id = "own-session", UserId = "same-owner", PreviewMapId = a.PreviewBinding!.MapId });
        Assert.Equal("own-session", (await Preview("a").InfraAgentSessions.Find(_ => true).SingleAsync()).Id);
    }
}
