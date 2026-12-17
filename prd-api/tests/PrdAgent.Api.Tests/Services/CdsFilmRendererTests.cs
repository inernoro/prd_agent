using System.Net;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class CdsFilmRendererTests
{
    private sealed class TestClock : TimeProvider
    {
        public long Seconds { get; set; }
        public override long GetTimestamp() => Seconds * TimestampFrequency;
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, false)]
    [InlineData(false, true)]
    public async Task OnlyPairedWorkerTakesOneJobAndChecksDigest(bool corrupt, bool cancel)
    {
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var ct = stop.Token;
        var key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        await using var server = builder.Build();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["FilmRenderer:Enabled"] = "true", ["FilmRenderer:Key"] = key,
        }).Build();
        var clock = new TestClock();
        var gateway = new CdsFilmRenderer(config, NullLogger<CdsFilmRenderer>.Instance, clock);
        server.UseWebSockets();
        server.Run(gateway.AcceptAsync);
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
        var nonce = await peer.ReceiveAsync(buffer.AsMemory(), ct);
        var signature = HMACSHA256.HashData(Encoding.UTF8.GetBytes(key), buffer.AsSpan(0, nonce.Count));
        await peer.SendAsync(signature.AsMemory(), WebSocketMessageType.Binary, true, ct);
        var ready = await peer.ReceiveAsync(buffer.AsMemory(), ct);
        Assert.Equal("ready", Encoding.UTF8.GetString(buffer, 0, ready.Count));
        using var caller = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var task = gateway.RenderAsync("film"u8.ToArray(), null, null, caller.Token);
        clock.Seconds = 600;
        Assert.False(gateway.OfflineFor(TimeSpan.FromMinutes(2)));
        using var busy = await gateway.RenderAsync([], null, [0], ct);
        Assert.Equal(HttpStatusCode.Conflict, busy.StatusCode);
        var header = await peer.ReceiveAsync(buffer.AsMemory(), ct);
        Assert.DoesNotContain(key, Encoding.UTF8.GetString(buffer, 0, header.Count));
        var body = await peer.ReceiveAsync(buffer.AsMemory(), ct);
        Assert.Equal("film", Encoding.UTF8.GetString(buffer, 0, body.Count));
        if (cancel)
        {
            await caller.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => task.WaitAsync(ct));
            Assert.False(gateway.Connected);
            Assert.False(gateway.OfflineFor(TimeSpan.FromMinutes(2)));
            clock.Seconds += 121;
            Assert.True(gateway.OfflineFor(TimeSpan.FromMinutes(2)));
            return;
        }
        var payload = RandomNumberGenerator.GetBytes(140000);
        var hash = Convert.ToHexString(SHA256.HashData(payload));
        await peer.SendAsync(JsonSerializer.SerializeToUtf8Bytes(new { ok = true, size = payload.Length, sha256 = hash })
            .AsMemory(), WebSocketMessageType.Text, true, ct);
        if (corrupt) payload[0] ^= 1;
        await peer.SendAsync(payload.AsMemory(), WebSocketMessageType.Binary, true, ct);
        if (corrupt) await Assert.ThrowsAsync<IOException>(() => task);
        else
        {
            using var response = await task;
            Assert.Equal(payload, await response.Content.ReadAsByteArrayAsync(ct));
        }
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
