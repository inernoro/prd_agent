using System.IO.Compression;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;
using PrdAgent.Infrastructure.Services.InfraAgentSessions;
using Service = PrdAgent.Infrastructure.Services.InfraAgentSessions.InfraAgentSessionService;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class InfraAgentDraftCheckpointTests
{
    private static readonly string Revision = new('a', 64);
    private static InfraAgentSession Session()
    {
        var s = new InfraAgentSession
        {
            Id = "session", ClientApp = "map-cloud-app", UserId = "owner", ConnectionId = "project-own",
            CdsProjectId = "course", CdsSessionId = "remote", ToolPolicy = InfraAgentToolPolicies.CodeWritableConfirm,
            GitRepository = "org/repo", GitRef = "codex/dev", LastCompletedMessageId = "turn",
            LastTurnStartedAt = DateTime.UnixEpoch, ProjectCommit = new('c', 40), ProjectRevision = new('d', 64),
        };
        s.DraftCheckpoint = new("private/path", "cloudflareR2", Service.DraftEpoch(s), Revision,
            "private-hash", 300, DateTime.UnixEpoch, DeploymentScope.CurrentDurable, s.LastTurnStartedAt);
        return s;
    }

    [Fact]
    public void SavedDraftIsPrivateAndOnlyTheSameIdleOwnerCanReadIt()
    {
        var initial = Session();
        var snapshot = initial.DraftCheckpoint!;
        var stored = BsonSerializer.Deserialize<InfraAgentSession>(initial.ToBson());
        Assert.True(Service.IsCurrentDraft(stored, snapshot));
        Assert.DoesNotContain("private/", JsonSerializer.Serialize(stored));
        Assert.DoesNotContain("private-hash", JsonSerializer.Serialize(stored));
        foreach (var change in new Action<InfraAgentSession>[]
        {
            s => s.Id = "other", s => s.UserId = "other", s => s.ConnectionId = "project-other",
            s => s.GitRepository = "other/repo", s => s.GitRef = "codex/other", s => s.CdsSessionId = "different",
            s => s.CdsProjectId = "other", s => s.RuntimeProfileId = "another", s => s.LastTurnStartedAt = DateTime.UtcNow,
            s => s.DraftBaseToken = "new-base", s => s.LastCompletedMessageId = "new", s => s.ProjectRevision = Revision,
            s => s.Status = InfraAgentSessionStatuses.Failed, s => s.ActiveMessageId = "edit", s => s.IsArchived = true,
            s => s.ManualTakeoverEnabled = true, s => s.ToolPolicy = "read-only", s => s.StartAttemptId = "busy",
            s => s.DraftCheckpoint = snapshot with { Key = "other" }, s => s.ProjectRecovery = new() { Revision = "wrong" }
        })
        {
            var s = Session();
            change(s);
            Assert.False(Service.IsCurrentDraft(s, snapshot));
        }
        stored.ProjectRecovery = new() { Revision = Revision };
        Assert.True(Service.IsCurrentDraft(stored, snapshot));
        stored.LastTurnStartedAt = DateTime.UtcNow;
        Assert.True(Service.MatchesLastSavedDraft(stored, Revision));
        Assert.False(Service.MatchesLastSavedDraft(stored, "empty-volume"));
        stored.LastCompletedMessageId = "another-completed-message";
        Assert.True(Service.MatchesLastSavedDraft(stored, "another-version"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void SaveChecksPriorPointerAndMessageLeaseAtomically(bool existing)
    {
        var s = Session();
        if (!existing) s.DraftCheckpoint = null;
        var filter = Service.CheckpointFilter(s).Render(new RenderArgs<InfraAgentSession>(
            BsonSerializer.LookupSerializer<InfraAgentSession>(), BsonSerializer.SerializerRegistry)).ToString();
        foreach (var field in new[] { "UserId", "ActiveMessageId", "LastTurnStartedAt", "LastCompletedMessageId",
                 "ProjectReviewUntil", "UpdatedAt", "DraftBaseToken", "ProjectRecovery", "ProjectRevision",
                 "CdsSessionId", "ConnectionId", "GitRef", existing ? "DraftCheckpoint.Key" : "DraftCheckpoint" })
            Assert.Contains(field, filter);
        if (existing) Assert.Contains("private/path", filter);
    }

    [Fact]
    public void ADownloadContainsCompleteFilesRelativeToTheRepository()
    {
        var files = new[] { ("src/course.ts", "first\n第二行\n"), ("README.md", "# 课程\r\n") };
        using var zip = new ZipArchive(new MemoryStream(Service.DraftZip(files)));
        Assert.Equal(files.Select(f => f.Item1), zip.Entries.Select(e => e.FullName));
        foreach (var (path, text) in files)
        {
            using var reader = new StreamReader(zip.GetEntry(path)!.Open());
            Assert.Equal(text, reader.ReadToEnd());
        }
        foreach (var name in new[] { "/info.md", "../a.ts", ".env", "scripts/init.py", "a/../b.js", "a\\b.js" })
            Assert.Throws<InfraAgentSessionException>(() => Service.DraftZip([(name, "ignored")]));
    }

    [Fact]
    public async Task ReadAndDownloadAreBoundToTheAuthenticatedAccountAndNeverApprove()
    {
        var service = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var ct = CancellationToken.None;
        service.Setup(x => x.OpenProjectDraftAsync("owner", "session", ct)).ReturnsAsync((ProjectDraftView?)null);
        service.Setup(x => x.DownloadProjectDraftAsync("owner", "session", Revision, ct)).ReturnsAsync([1, 2]);
        service.Setup(x => x.DownloadProjectDraftAsync("owner", "session", "stale", ct))
            .ThrowsAsync(new InfraAgentSessionException("project_draft_conflict", "请刷新", 409));
        var user = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "owner")], "test"));
        var controller = new InfraAgentSessionsController(service.Object)
        {
            ControllerContext = new() { HttpContext = new DefaultHttpContext { User = user } },
        };
        Assert.IsType<OkObjectResult>(await controller.GetProjectDraft("session", ct, true));
        var zip = Assert.IsType<FileContentResult>(await controller.DownloadProjectDraft("session", Revision, ct));
        Assert.Equal("application/zip", zip.ContentType);
        Assert.Equal("draft-aaaaaaaa.zip", zip.FileDownloadName);
        Assert.Equal(409, Assert.IsType<ObjectResult>(await controller.DownloadProjectDraft("session", "stale", ct)).StatusCode);
        service.VerifyAll();
    }

    [Theory]
    [InlineData("cloudflareR2")]
    [InlineData("tencentCos")]
    public async Task EncryptedRoundTripUsesProviderKeyAndSurvivesACacheRestart(string provider)
    {
        // 真实适配器只用于离线生成 key。上传和下载走可注入错误的内存替身，绝不访问外部桶。
        using IDisposable keyBuilder = provider == "cloudflareR2"
            ? new CloudflareR2Storage("account", "sample", "sample", "test", null, "cds/test", null,
                false, null, NullLogger<CloudflareR2Storage>.Instance)
            : new TencentCosStorage("test", "region", "sample", "sample", null, "cds/test", null,
                false, null, NullLogger<TencentCosStorage>.Instance);
        string? Key(byte[] value) => ((IAssetStorage)keyBuilder).TryBuildContentAddressedKey(value, "application/json",
            "web-hosting", "meta", "project-draft.json", ".json");
        var store = new Mock<IAssetStorage>(MockBehavior.Strict);
        var info = Mock.Of<IAssetStorageRuntimeInfo>(m => m.ProviderName == provider);
        var keys = new EphemeralDataProtectionProvider();
        var objects = new Dictionary<string, byte[]>();
        var reads = 0;
        var dropWrites = false;
        var interruptRead = false;
        store.Setup(x => x.TryBuildContentAddressedKey(It.IsAny<byte[]>(), "application/json",
                "web-hosting", "meta", "project-draft.json", ".json"))
            .Returns((byte[] body, string _, string _, string _, string _, string _) => Key(body));
        store.Setup(x => x.SaveAsync(It.IsAny<byte[]>(), "application/json", It.IsAny<CancellationToken>(),
                "web-hosting", "meta", "project-draft.json", ".json"))
            .ReturnsAsync((byte[] body, string _, CancellationToken _, string _, string _, string _, string _) =>
            {
                var key = Key(body)!;
                if (!dropWrites) objects[key] = body;
                return new StoredAsset("hash", "unused", body.Length, "application/json", key) { CreatedNew = true };
            });
        store.Setup(x => x.TryDownloadBytesAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync((string key, CancellationToken _) =>
            {
                reads++;
                if (interruptRead) throw new TimeoutException();
                return objects.GetValueOrDefault(key);
            });
        store.Setup(x => x.DeleteByKeyAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .Returns((string key, CancellationToken _) => { objects.Remove(key); return Task.CompletedTask; });
        ProjectDraftStorage Fresh() => new(store.Object, info, keys, NullLogger<ProjectDraftStorage>.Instance);
        var text = Encoding.UTF8.GetBytes("private unsaved text");
        var ct = CancellationToken.None;
        ProjectDraftCheckpoint pointer;
        using (var initial = Fresh())
        {
            pointer = await initial.StoreAsync("epoch", Revision, null, text, ct);
            Assert.Equal(1, reads);
            Assert.DoesNotContain("private", Encoding.UTF8.GetString(objects[pointer.Key]));
            Assert.Equal(text, await initial.ReadAsync(pointer, false, ct));
            Assert.Equal(text, initial.TryReadOpeningCopy(pointer));
            Assert.Null(initial.TryReadOpeningCopy(pointer with { Provider = "local" }));
            Assert.Null(initial.TryReadOpeningCopy(pointer with { Deployment = "elsewhere" }));
            Assert.Null(initial.TryReadOpeningCopy(pointer with { Bytes = 256 * 1024 + 1 }));
            Assert.Throws<InvalidDataException>(() => initial.TryReadOpeningCopy(pointer with { ContentHash = "inconsistent" }));
            Assert.Equal(1, reads);
        }
        using var recovered = Fresh();
        Assert.Null(recovered.TryReadOpeningCopy(pointer));
        Assert.Equal(1, reads);
        Assert.Equal(text, await recovered.ReadAsync(pointer, false, ct));
        Assert.Equal(text, recovered.TryReadOpeningCopy(pointer));
        Assert.Equal(2, reads);
        await Assert.ThrowsAnyAsync<System.Security.Cryptography.CryptographicException>(
            () => recovered.ReadAsync(pointer with { Epoch = "other" }, false, ct));
        await Assert.ThrowsAsync<InvalidDataException>(() => recovered.ReadAsync(pointer with { Provider = "local" }, false, ct));
        await recovered.ReleaseAsync(pointer with { Key = "other/" + pointer.Key });
        store.Verify(x => x.DeleteByKeyAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
        // 新副本写入后读回超时，只能清理这次新增的对象，旧副本和旧指针仍可用。
        interruptRead = true;
        await Assert.ThrowsAsync<TimeoutException>(() => recovered.StoreAsync("next", Revision, null, text, ct));
        Assert.Equal(pointer.Key, Assert.Single(objects).Key);
        Assert.Equal(text, recovered.TryReadOpeningCopy(pointer));
        await Assert.ThrowsAsync<TimeoutException>(() => recovered.ReadAsync(pointer, true, ct));
        Assert.Null(recovered.TryReadOpeningCopy(pointer));
        interruptRead = false;
        Assert.Equal(text, await recovered.ReadAsync(pointer, true, ct));
        dropWrites = true;
        await Assert.ThrowsAsync<InvalidDataException>(() => recovered.StoreAsync("new", Revision, null, text, ct));
        Assert.Equal(text, recovered.TryReadOpeningCopy(pointer));
        Assert.Equal(text, await recovered.ReadAsync(pointer, true, ct));
        objects[pointer.Key] = new byte[pointer.Bytes];
        await Assert.ThrowsAsync<InvalidDataException>(() => recovered.ReadAsync(pointer, true, ct));
        Assert.Null(recovered.TryReadOpeningCopy(pointer));
        await Assert.ThrowsAsync<InvalidDataException>(() => recovered.ReadAsync(pointer, false, ct));
        await recovered.ReleaseAsync(pointer);
        Assert.Empty(objects);
        Assert.Null(recovered.TryReadOpeningCopy(pointer));
    }
}
