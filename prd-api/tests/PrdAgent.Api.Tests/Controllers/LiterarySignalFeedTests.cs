using System.Reflection;
using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Middleware;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class LiterarySignalFeedTests
{
    private const string Feed = "a00112233445566778899aabbccddeef";
    private const string Account = "private-reader";
    private static IConfiguration Settings(string? id = Feed, string? reader = Account) =>
        new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["MAP_PERCEPTION_READER_ID"] = reader,
            ["MAP_PERCEPTION_FEED_ID"] = id
        }).Build();

    private static LiterarySignals Service() => new(Settings(), null!, NullLogger<LiterarySignals>.Instance);

    private static LiterarySignalFeedController Controller(LiterarySignals service, string user = Account) =>
        new(service)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext
            {
                User = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim("sub", user) }, "Bearer"))
            }}
        };

    private sealed class ManualTime : TimeProvider
    {
        public long Now { get; set; } = 1797749460908;
        public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(Now);
    }

    private static LiterarySignals.Signal Event(long at) =>
        new(1, Guid.NewGuid().ToString("N"), at, "creation", "probe", "request", "ok", "ok");

    [Theory]
    [InlineData(null, null)]
    [InlineData(null, "reader")]
    [InlineData(Feed, " ")]
    [InlineData("not-a-feed", "reader")]
    [InlineData("00000000000000000000000000000000", "reader")]
    public void RequiresExplicitFeedAndReader(string? id, string? reader) =>
        Assert.Null(LiterarySignalFeed.From(Settings(id, reader)));

    [Fact]
    public async Task EndpointRequiresDedicatedReaderAndExistingPermission()
    {
        using var service = Service();
        var controller = typeof(LiterarySignalFeedController);
        var auth = controller.GetCustomAttribute<AuthorizeAttribute>();
        Assert.Equal(JwtBearerDefaults.AuthenticationScheme, auth?.AuthenticationSchemes);
        Assert.True(controller.GetCustomAttribute<ResponseCacheAttribute>()?.NoStore);
        var scanner = new AdminControllerScanner(NullLogger<AdminControllerScanner>.Instance, controller.Assembly);
        Assert.Equal(AdminPermissionCatalog.LogsRead, scanner.GetRequiredPermission("/api/logs/literary-signals", "GET"));
        var policy = typeof(RequestResponseLoggingMiddleware).GetMethod("CarriesCredential", BindingFlags.Static | BindingFlags.NonPublic);
        Assert.True((bool)policy!.Invoke(null, new object[] { "/api/logs/literary-signals" })!);
        Assert.IsType<NotFoundResult>(await new LiterarySignalFeedController().Read());
        Assert.IsType<ForbidResult>(await Controller(service, "another").Read());
        Assert.IsType<BadRequestObjectResult>(await Controller(service).Read(after: 10));
        Assert.IsType<BadRequestObjectResult>(await Controller(service).Read(generation: "invalid"));
        Assert.IsType<BadRequestObjectResult>(await Controller(service).Read(wait: 9));
        Assert.IsType<BadRequestObjectResult>(await Controller(service).Read(after: -1));
        await service.StartAsync(default);
        Assert.IsType<OkObjectResult>(await Controller(service).Read());
        await service.StopAsync(default);
    }

    [Fact]
    public async Task InactivePublisherNeverLooksLikeAHealthyEmptyFeed()
    {
        using var service = Service();
        var controller = Controller(service);
        var before = Assert.IsType<ObjectResult>(await controller.Read());
        Assert.Equal(StatusCodes.Status503ServiceUnavailable, before.StatusCode);
        Assert.Equal("LITERARY_SIGNALS_UNAVAILABLE", Assert.IsType<ApiResponse<object>>(before.Value).Error?.Code);
        await service.StartAsync(default);
        Assert.IsType<OkObjectResult>(await controller.Read());
        await service.StopAsync(default);
        var after = Assert.IsType<ObjectResult>(await controller.Read());
        Assert.Equal(StatusCodes.Status503ServiceUnavailable, after.StatusCode);
        Assert.IsType<ForbidResult>(await Controller(service, "another").Read());
    }

    [Fact]
    public async Task PreviewHostAdmitsPublisherAndWakesReaderOnUserDraft()
    {
        using var host = new HostBuilder().ConfigureServices(services =>
        {
            services.AddSingleton<IConfiguration>(new ConfigurationBuilder().AddInMemoryCollection(
                new Dictionary<string, string?> { ["CDS_PROJECT_ID"] = "test-preview" }).Build());
            services.AddSingleton(_ => Service());
            services.AddHostedService(sp => sp.GetRequiredService<LiterarySignals>());
            services.EnforceBackgroundTaskAdmission();
        }).Build();
        await host.StartAsync();
        var registry = host.Services.GetRequiredService<BackgroundTaskAdmissionRegistry>();
        var state = Assert.Single(registry.Snapshot(), x => x.Service == typeof(LiterarySignals).FullName);
        Assert.False(registry.SharedAutomaticEnabled);
        Assert.True(state.Allowed, state.Reason);
        Assert.Equal(BackgroundTaskKind.Maintenance, state.Kind);
        var service = host.Services.GetRequiredService<LiterarySignals>();
        var feed = Assert.IsType<LiterarySignalFeed>(service.Feed);
        var initial = await feed.ReadAsync(null, 0, default, default);
        var reading = Controller(service).Read(initial.Generation, initial.Head, 3);
        {
            using var attempt = service.Begin(new ClaimsPrincipal(), "writer",
                new ImageMasterWorkspace { Id = "work", ScenarioType = "article-illustration" }, false);
            Assert.NotNull(attempt);
            var payload = Assert.IsType<OkObjectResult>(await reading).Value;
            var data = JsonSerializer.SerializeToElement(payload, new JsonSerializerOptions(JsonSerializerDefaults.Web))
                .GetProperty("data");
            var signal = Assert.Single(data.GetProperty("events").EnumerateArray());
            Assert.Equal("draft", signal.GetProperty("flow").GetString());
            Assert.Equal("business", signal.GetProperty("source").GetString());
            Assert.Equal("request", signal.GetProperty("stage").GetString());
        }
        await host.StopAsync();
    }

    [Fact]
    public async Task ControllerReceivesOnlyPermittedFieldsFromTheOriginalPublisher()
    {
        using var service = Service();
        await service.StartAsync(default);
        var first = await service.Feed!.ReadAsync(null, 0, default, default);
        using (var attempt = service.Begin(new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim("authType", "synthetic-test") }, "test")),
            "private-user", new ImageMasterWorkspace { Id = "private-work", ScenarioType = "article-illustration",
                 ArticleContent = "private-text" }, true))
        {
            Assert.NotNull(attempt);
        }
        await service.Feed.ReadAsync(first.Generation, first.Head, TimeSpan.FromSeconds(3), default);
        var payload = Assert.IsType<OkObjectResult>(await Controller(service).Read()).Value;
        await service.StopAsync(default);
        var text = JsonSerializer.Serialize(payload, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.DoesNotContain("private-", text);
        using var json = JsonDocument.Parse(text);
        var data = json.RootElement.GetProperty("data");
        Assert.Equal(Feed, data.GetProperty("feedId").GetString());
        var entries = data.GetProperty("events").EnumerateArray().ToArray();
        Assert.Contains(entries, x => x.GetProperty("stage").GetString() == "request");
        Assert.All(entries, row =>
        {
            Assert.Equal("probe", row.GetProperty("source").GetString());
            Assert.Equal(new[] { "at", "flow", "outcome", "reason", "source", "stage", "taskKey", "v" },
                row.EnumerateObject().Select(p => p.Name).OrderBy(n => n, StringComparer.Ordinal));
        });
    }

    [Fact]
    public async Task ResumeWithoutDuplicatesAndWakeOnSignal()
    {
        var time = new ManualTime();
        var store = new LiterarySignalFeed(Account, Feed, time);
        store.Append(Event(time.Now));
        var a = await store.ReadAsync(null, 0, default, default);
        var wait = store.ReadAsync(a.Generation, a.Head, TimeSpan.FromSeconds(4), default);
        Assert.False(wait.IsCompleted);
        store.Append(Event(++time.Now));
        var b = await wait;
        Assert.NotEqual(Assert.Single(a.Events).taskKey, Assert.Single(b.Events).taskKey);
        Assert.Equal(2, b.Head);
        Assert.Empty((await store.ReadAsync(b.Generation, b.Head, TimeSpan.FromMilliseconds(5), default)).Events);
        store.MarkLoss();
        Assert.Equal(1, (await store.ReadAsync(a.Generation, a.Head, default, default)).Dropped);
    }

    [Fact]
    public async Task CursorExposesTruncationExpiryAndProcessChange()
    {
        var time = new ManualTime();
        var store = new LiterarySignalFeed(Account, Feed, time);
        for (var i = 0; i < 4099; i++) store.Append(Event(time.Now));
        var a = await store.ReadAsync(null, 0, default, default);
        Assert.Equal(4096, a.Events.Length);
        Assert.Equal(3, a.Floor);
        Assert.Equal(4099, a.Head);
        time.Now += 900001;
        var b = await store.ReadAsync(a.Generation, 0, default, default);
        Assert.Equal(a.Head, b.Floor);
        Assert.Empty(b.Events);
        var replacement = new LiterarySignalFeed(Account, Feed, time);
        replacement.Append(Event(time.Now));
        var c = await replacement.ReadAsync(b.Generation, b.Head, default, default);
        Assert.NotEqual(b.Generation, c.Generation);
        Assert.Single(c.Events);
    }

    [Fact]
    public async Task ACancelledReaderCannotConsumeAnotherReadersSignals()
    {
        var store = LiterarySignalFeed.From(Settings())!;
        var a = await store.ReadAsync(null, 0, default, default);
        using var cts = new CancellationTokenSource();
        var request = store.ReadAsync(a.Generation, 0, TimeSpan.FromSeconds(5), cts.Token);
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => request);
        store.Append(Event(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        Assert.Single((await store.ReadAsync(a.Generation, 0, default, default)).Events);
    }
}
