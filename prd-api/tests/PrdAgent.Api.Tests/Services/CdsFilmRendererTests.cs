using System.Net;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.Caching.Memory;
using Moq;
using MongoDB.Driver;
using Microsoft.Extensions.Logging;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.Streaming;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class CdsFilmRendererTests
{
    [Fact]
    public async Task AuditTimeoutLogsOnceWithoutRejectingSuccessfulCopyOrExposingExceptionText()
    {
        var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
        logs.Setup(x => x.InsertOneAsync(It.IsAny<ApiRequestLog>(), It.IsAny<InsertOneOptions>(), It.IsAny<CancellationToken>()))
            .ThrowsAsync(new TimeoutException("private-url"));
        var logger = new Mock<ILogger>();
        var receipt = new FilmStorageReceipt("copy-trace", "control", DateTime.UtcNow, "copy", "PUT", 200,
            "cos-182", null, null, null, null, 20, "complete");

        await FilmStorageAudit.SaveAsync(logs.Object, receipt, logger.Object);
        var entry = Assert.Single(logger.Invocations, i => i.Method.Name == "Log");
        Assert.Equal(LogLevel.Error, (LogLevel)entry.Arguments[0]);
        Assert.Contains("copy-trace", entry.Arguments[2].ToString());
        Assert.Contains("TimeoutException", entry.Arguments[2].ToString());
        Assert.DoesNotContain("private-url", entry.Arguments[2].ToString());
        Assert.Null(entry.Arguments[3]);
        Assert.Single(logs.Invocations);
    }

    private sealed class TestClock : TimeProvider
    {
        public long Seconds { get; set; }
        public override long GetTimestamp() => Seconds * TimestampFrequency;
    }

    [Fact]
    public void HeadCheckKeepsMismatchDetailsWithoutStoringHashesOrPaths()
    {
        var data = new Dictionary<string, string>
        {
            ["content-length"] = "753", ["content-type"] = "video/mp4",
            ["x-cos-meta-sha256"] = new string('a', 64), ["content-md5"] = Convert.ToBase64String(new byte[16]),
        };
        var write = new FilmWrite("private-url", data, "private-key", "private-id");
        var check = TencentCosStorage.InspectMetadata(write, 200, "cos-123", "750", "video/mp4", "private-etag", null);
        Assert.False(check.Verified);
        Assert.Equal("cos-123", check.RequestId);
        Assert.Equal(750, check.Bytes);
        Assert.Equal("length mismatch, sha256 missing, etag mismatch", check.Reason);
        Assert.DoesNotContain("private", JsonSerializer.Serialize(check));
        Assert.False(new FilmHead("rejected", 404).Verified);
        Assert.False(new FilmHead("no_response").Verified);
    }

    [Fact]
    public void StorageReceiptBindsToTheServerJobAndDropsPrivateDetails()
    {
        var receipt = FilmStorageAudit.ReadReceipt(JsonSerializer.SerializeToElement(new {
            trace = "worker", resource = "audio", code = "AccessDenied", status = 403, reason = "Access Denied.",
            requestId = "cmVxdWVzdC0xMg==", outcome = "rejected", url = "https://private?signature=example",
        }), "job", "hash");
        Assert.Equal("job", receipt.Trace);
        Assert.Equal("cmVxdWVzdC0xMg==", receipt.RequestId);
        Assert.Equal("AccessDenied", receipt.Code);
        Assert.Equal("Access Denied.", receipt.Reason);
        Assert.Equal(403, receipt.Status);
        Assert.DoesNotContain("private", JsonSerializer.Serialize(receipt));
        var failed = FilmStorageAudit.ReadReceipt(JsonSerializer.SerializeToElement(new {
            resource = "mp4", outcome = "no_response", reason = "https://host?signature=secret", code = "q-key=x",
        }), "other", "hash");
        Assert.Null(failed.Code);
        Assert.Null(failed.Status);
        Assert.Null(failed.Reason);
        Assert.Equal("PUT", failed.Method);
    }

    [Theory]
    [InlineData("success")]
    [InlineData("cover")]
    [InlineData("bad-head")]
    [InlineData("bad-probe")]
    [InlineData("failed-probe-read")]
    [InlineData("standby")]
    [InlineData("cancel")]
    [InlineData("binary")]
    [InlineData("handoff-idle")]
    [InlineData("handoff-busy")]
    public async Task PairedRendererNeedsStorageReadinessAndOnlyExchangesControlFrames(string scenario)
    {
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = stop.Token;
        var key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        await using var server = builder.Build();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["FilmRenderer:Enabled"] = (scenario != "standby").ToString(), ["FilmRenderer:Key"] = key,
        }).Build();
        var clock = new TestClock();
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        var cos = new Mock<IFilmRenderStorage>(MockBehavior.Strict);
        storage.SetupGet(s => s.DirectFilms).Returns(cos.Object);
        var headers = new Dictionary<string, string>();
        var probe = new FilmWrite("probe-write", headers, "probe", "");
        var artifact = new FilmWrite("object-write", headers, "server-generated", "stored-result");
        cos.Setup(s => s.GrantWrite(FilmOutput.Probe, null, 32, It.IsAny<string>(), It.IsAny<string>())).Returns(probe);
        cos.Setup(s => s.SignProbe(probe)).Returns("probe-read");
        cos.Setup(s => s.RemoveProbeAsync(probe, It.IsAny<CancellationToken>())).Returns(Task.CompletedTask);
        cos.Setup(s => s.InspectWriteAsync(probe, It.IsAny<CancellationToken>())).ReturnsAsync(new FilmHead("verified", 200));
        using var cache = new MemoryCache(new MemoryCacheOptions());
        using var delivery = new QuickCreationFilmDelivery(null!, storage.Object, cache, NullLogger<QuickCreationFilmDelivery>.Instance);
        var gateway = new CdsFilmRenderer(config, NullLogger<CdsFilmRenderer>.Instance, storage.Object, delivery, clock);
        server.UseWebSockets();
        var marker = Path.Combine(Path.GetTempPath(), Path.GetRandomFileName());
        using var renewal = new FileStream(marker, FileMode.CreateNew, FileAccess.Write, FileShare.ReadWrite, 1, FileOptions.DeleteOnClose);
        void Renew() => File.SetLastWriteTimeUtc(marker, DateTime.UtcNow.AddMinutes(1));
        server.Run(context => gateway.AcceptAsync(context, new ReleaseSubscription(marker)));
        await server.StartAsync(ct);
        var client = server.GetTestServer().CreateWebSocketClient();
        var address = new Uri("ws://localhost/connect");
        var buffer = new byte[512 * 1024];
        using (var other = await client.ConnectAsync(address, ct))
        {
            var challenge = await other.ReceiveAsync(buffer.AsMemory(), ct);
            Assert.Equal(32, challenge.Count);
            await other.SendAsync(new byte[32].AsMemory(), WebSocketMessageType.Binary, true, ct);
            Assert.Equal(WebSocketMessageType.Close, (await other.ReceiveAsync(buffer.AsMemory(), ct)).MessageType);
            Assert.False(gateway.Connected);
        }
        using var peer = await client.ConnectAsync(address, ct);
        async Task<JsonElement> Message()
        {
            var frame = await peer.ReceiveAsync(buffer.AsMemory(), ct);
            Assert.Equal(WebSocketMessageType.Text, frame.MessageType);
            Assert.True(frame.EndOfMessage);
            var message = Encoding.UTF8.GetString(buffer, 0, frame.Count);
            Assert.DoesNotContain(key, message);
            Assert.DoesNotContain("server-generated", message);
            return JsonSerializer.Deserialize<JsonElement>(message);
        }
        Task Send(string value) => peer.SendAsync(Encoding.UTF8.GetBytes(value).AsMemory(), WebSocketMessageType.Text, true, ct).AsTask();
        var nonce = await peer.ReceiveAsync(buffer.AsMemory(), ct);
        var signature = HMACSHA256.HashData(Encoding.UTF8.GetBytes(key), buffer.AsSpan(0, nonce.Count));
        var digest = Convert.ToHexString(SHA256.HashData(SHA256.HashData(buffer.AsSpan(0, nonce.Count)))).ToLowerInvariant();
        await peer.SendAsync(signature.AsMemory(), WebSocketMessageType.Binary, true, ct);
        Assert.Equal("probe", (await Message()).GetProperty("kind").GetString());
        Assert.False(gateway.Connected);
        Assert.False(gateway.Dispatching);
        Assert.Equal(scenario != "standby", gateway.Enabled);
        Assert.Equal(409, (await gateway.RenderAsync(new DesignArtifactRun(), null, null, ct)).Status);
        await Send("""{"resource":"probe","method":"PUT","outcome":"complete","status":200}""");
        if (scenario == "failed-probe-read")
        {
            await Send("""{"resource":"probe","method":"GET","outcome":"rejected","status":403}""");
            Assert.Equal(WebSocketMessageType.Close, (await peer.ReceiveAsync(buffer.AsMemory(), ct)).MessageType);
            Assert.False(gateway.Dispatching);
            cos.Verify(s => s.RemoveProbeAsync(probe, It.IsAny<CancellationToken>()), Times.Once);
            return;
        }
        await Send("""{"resource":"probe","method":"GET","outcome":"complete","status":200}""");
        await Send("verified:" + (scenario == "bad-probe" ? "wrong" : digest));
        if (scenario == "bad-probe")
        {
            Assert.Equal(WebSocketMessageType.Close, (await peer.ReceiveAsync(buffer.AsMemory(), ct)).MessageType);
            Assert.False(gateway.Dispatching);
            Assert.True(gateway.Enabled);
            cos.Verify(s => s.RemoveProbeAsync(probe, It.IsAny<CancellationToken>()), Times.Once);
            return;
        }
        Assert.Equal("ready", (await Message()).GetProperty("kind").GetString());
        while (!gateway.Ready) await Task.Delay(5, ct);
        cos.Verify(s => s.RemoveProbeAsync(probe, It.IsAny<CancellationToken>()), Times.Once);
        var run = new DesignArtifactRun { Id = "run", UserId = "owner", QuickCreationPublishedSiteId = Guid.NewGuid().ToString("N") };
        var version = QuickCreationFilmDelivery.Version(run);
        run.BrowserFilmDeliveryVersion = version;
        if (scenario == "handoff-idle")
        {
            Renew();
            Assert.Equal(WebSocketMessageType.Close, (await peer.ReceiveAsync(buffer.AsMemory(), ct)).MessageType);
            Assert.Equal(WebSocketCloseStatus.NormalClosure, peer.CloseStatus);
            Assert.False(gateway.Connected);
            return;
        }
        if (scenario == "standby")
        {
            Assert.False(gateway.Enabled);
            Assert.Equal(409, (await gateway.RenderAsync(run, null, null, ct)).Status);
            await peer.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", ct);
            return;
        }
        var cover = scenario == "cover";
        cos.Setup(s => s.SignPart(version, FilmPart.Scenes)).Returns("read-frames");
        if (!cover) cos.Setup(s => s.SignPart(version, FilmPart.Aac)).Returns("read-audio");
        using var caller = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var task = gateway.RenderAsync(run, "data:image/webp;base64,AAAA", cover ? 2 : null, caller.Token);
        if (scenario == "handoff-busy") Renew();
        clock.Seconds = 600;
        Assert.False(gateway.OfflineFor(TimeSpan.FromMinutes(2)));
        Assert.Equal(409, (await gateway.RenderAsync(run, null, 0, ct)).Status);
        var order = await Message();
        Assert.Equal("read-frames", order.GetProperty("scenes").GetString());
        Assert.Equal(cover ? null : "read-audio", order.GetProperty("audio").GetString());
        Assert.DoesNotContain("base64,AAAA", order.GetRawText());
        Assert.False(order.TryGetProperty("bytes", out _));
        await Send("""{"kind":"receipt","resource":"frames","method":"GET","status":200,"outcome":"complete"}""");
        if (scenario == "cancel")
        {
            await caller.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => task.WaitAsync(ct));
            Assert.False(gateway.Connected);
            Assert.True(gateway.Enabled);
            Assert.False(gateway.OfflineFor(TimeSpan.FromMinutes(2)));
            clock.Seconds += 121;
            Assert.True(gateway.OfflineFor(TimeSpan.FromMinutes(2)));
            return;
        }
        if (scenario == "binary")
        {
            await peer.SendAsync(new byte[64].AsMemory(), WebSocketMessageType.Binary, true, ct);
            await Assert.ThrowsAsync<IOException>(() => task);
            return;
        }
        var sha = new string('a',64);
        var md5 = new string('b',32);
        cos.Setup(s => s.GrantWrite(cover ? FilmOutput.Cover : FilmOutput.Video, run.QuickCreationPublishedSiteId, 1200, sha, md5))
            .Returns(artifact);
        cos.Setup(s => s.InspectWriteAsync(artifact, It.IsAny<CancellationToken>())).ReturnsAsync(
            scenario == "bad-head" ? new FilmHead("mismatch", 200, Reason: "etag mismatch") : new FilmHead("verified", 200));
        await Send("""{"kind":"progress"}""");
        await Send(JsonSerializer.Serialize(new { kind = "upload", size = 1200, sha256 = sha, md5 }));
        var write = await Message();
        Assert.Equal("object-write", write.GetProperty("write").GetProperty("url").GetString());
        Assert.False(task.IsCompleted);
        await Send("""{"kind":"stored"}""");
        var result = await task.WaitAsync(ct);
        Assert.Equal(scenario == "bad-head" ? 502 : 200, result.Status);
        Assert.Equal(scenario == "bad-head" ? null : "stored-result", result.Reference);
        cos.Verify(s => s.InspectWriteAsync(artifact, It.IsAny<CancellationToken>()), Times.Once);
        Assert.Equal(WebSocketMessageType.Close, (await peer.ReceiveAsync(buffer.AsMemory(), ct)).MessageType);
        Assert.False(gateway.Connected);
    }

    [Fact]
    public async Task BufferSharesAColdReadButRespectsOwnerAndContent()
    {
        var buffer = new QuickCreationPlaybackBuffer();
        var run = new DesignArtifactRun { UserId = "first", WorkspaceResultAssetKey = "film", WorkspaceResultSha256 = "1" };
        int count = 0;
        async Task<byte[]> Load() { await Task.Yield(); return [(byte)++count]; }
        Task<byte[]> Read() => buffer.GetAsync(run, Load, CancellationToken.None);
        var replies = await Task.WhenAll(Read(), Read(), Read());
        Assert.All(replies, bytes => Assert.Equal(1, bytes[0]));
        run.UserId = "other";
        Assert.Equal(2, (await Read())[0]);
        run.WorkspaceResultSha256 = "2";
        Assert.Equal(3, (await Read())[0]);
        run.DeploymentSlug = "another";
        Assert.Equal(4, (await Read())[0]);
    }

    [Fact]
    public void UnicodeAndScriptLikeCaptionRemainInertInsideBothPlayers()
    {
        var raw = " { \"version\" : 1, \"scenes\" : [ { \"text\" : \"中文 </script> & \\\" +\" } ], \"aac\":\"+++\", \"opus\":\"xxx\" } ";
        var bundle = Encoding.UTF8.GetBytes(raw);
        var html = Encoding.UTF8.GetString(QuickCreationBrowserPlayback.PlaybackHtml(bundle, null, false));
        Assert.Contains("""中文 \u003c/script> & \" +""", html);
        var hosted = Encoding.UTF8.GetString(QuickCreationBrowserPlayback.BuildHostedHtml("<影片>", bundle));
        Assert.Contains(html, WebUtility.HtmlDecode(hosted));
        Assert.DoesNotContain("<影片>", hosted);
    }
}
