using System.Net;
using System.Net.Http.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Infrastructure.Database;
using PrdAgent.LlmGatewayHost;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

public class CodeReviewUserKeysTests
{
    [Fact]
    public async Task BoundResolverCannotEnterAnyPlatformPool()
    {
        var http = new DefaultHttpContext();
        var resolution = new ModelResolutionResult { Success = true, ActualPlatformId = "user-key:one", ActualModel = "chosen" };
        http.Items[CodeReviewUserKeys.ResolutionItem] = resolution;
        var resolver = new CodeReviewUserKeyResolver(null!, new HttpContextAccessor { HttpContext = http });
        Assert.Same(resolution, await resolver.ResolveAsync(CodeReviewUserKeys.Caller, "chat", "anything", "user-key:one", "chosen"));
        Assert.False((await resolver.ResolveAsync("another.call::chat", "chat", null, "user-key:one", "chosen")).Success);
        Assert.False((await resolver.ResolveAsync(CodeReviewUserKeys.Caller, "chat", null, "platform-key", "chosen")).Success);
        Assert.False((await resolver.ResolveOfferingAsync(CodeReviewUserKeys.Caller, "chat", "offering")).Success);
        Assert.Empty(await resolver.GetAvailablePoolsAsync(CodeReviewUserKeys.Caller, "chat"));
        await resolver.RecordFailureAsync(resolution);
    }

    [Fact]
    public async Task DecoratorImplementsEveryInterfaceMethodAndForwardsPocketOperationsWhenUnbound()
    {
        var map = typeof(CodeReviewUserKeyResolver).GetInterfaceMap(typeof(IModelResolver));
        for (var i = 0; i < map.InterfaceMethods.Length; i++)
        {
            Assert.True(
                map.TargetMethods[i].DeclaringType == typeof(CodeReviewUserKeyResolver),
                $"CodeReviewUserKeyResolver must explicitly implement {map.InterfaceMethods[i].Name} instead of falling back to default interface no-op.");
        }

        var inner = new Moq.Mock<IModelResolver>(Moq.MockBehavior.Strict);
        inner.Setup(x => x.MarkPocketExhaustedAsync("tenant-1", "pg-1", 1, "QUOTA", "depleted", Moq.It.IsAny<CancellationToken>(), "••••••••", "kv-slot-1"))
            .Returns(Task.FromResult<DateTime?>(null));
        inner.Setup(x => x.MarkPocketRecoveredAsync("tenant-1", "pg-1", 2, Moq.It.IsAny<CancellationToken>(), "••••••••", "kv-slot-2"))
            .Returns(Task.FromResult(true));
        inner.Setup(x => x.BindAsyncTaskPocketAsync("tenant-1", "provider-task-1", "off-1", "pg-1", 2, "fp-slot-2", Moq.It.IsAny<CancellationToken>(), "sha256-key-2"))
            .Returns(Task.CompletedTask);

        var http = new DefaultHttpContext();
        IModelResolver resolver = CodeReviewUserKeyResolver.WrapForTest(inner.Object, new HttpContextAccessor { HttpContext = http });

        await resolver.MarkPocketExhaustedAsync("tenant-1", "pg-1", 1, "QUOTA", "depleted", CancellationToken.None, "••••••••", "kv-slot-1");
        await resolver.MarkPocketRecoveredAsync("tenant-1", "pg-1", 2, CancellationToken.None, "••••••••", "kv-slot-2");
        await resolver.BindAsyncTaskPocketAsync("tenant-1", "provider-task-1", "off-1", "pg-1", 2, "fp-slot-2", CancellationToken.None, "sha256-key-2");

        inner.Verify(x => x.MarkPocketExhaustedAsync("tenant-1", "pg-1", 1, "QUOTA", "depleted", Moq.It.IsAny<CancellationToken>(), "••••••••", "kv-slot-1"), Moq.Times.Once);
        inner.Verify(x => x.MarkPocketRecoveredAsync("tenant-1", "pg-1", 2, Moq.It.IsAny<CancellationToken>(), "••••••••", "kv-slot-2"), Moq.Times.Once);
        inner.Verify(x => x.BindAsyncTaskPocketAsync("tenant-1", "provider-task-1", "off-1", "pg-1", 2, "fp-slot-2", Moq.It.IsAny<CancellationToken>(), "sha256-key-2"), Moq.Times.Once);

        // 用户自带 Key 请求（Bound != null）必须跳过平台口袋写回与绑定，不触碰底层 ModelResolver
        http.Items[CodeReviewUserKeys.ResolutionItem] = new ModelResolutionResult { Success = true, ActualPlatformId = "user-key:one", ActualModel = "chosen" };
        await resolver.MarkPocketExhaustedAsync("tenant-1", "pg-1", 1, "QUOTA", "depleted", CancellationToken.None, "••••••••", "kv-slot-1");
        await resolver.MarkPocketRecoveredAsync("tenant-1", "pg-1", 2, CancellationToken.None, "••••••••", "kv-slot-2");
        await resolver.BindAsyncTaskPocketAsync("tenant-1", "provider-task-1", "off-1", "pg-1", 2, "fp-slot-2", CancellationToken.None, "sha256-key-2");
        inner.VerifyNoOtherCalls();
    }

    [Theory]
    [InlineData("openai", "api.openai.com", "openai")]
    [InlineData("anthropic", "api.anthropic.com", "claude")]
    [InlineData("openrouter", "openrouter.ai", "openai")]
    [InlineData("deepseek", "api.deepseek.com", "openai")]
    public void ProviderEndpointsAreServerOwned(string provider, string hostname, string protocol)
    {
        Assert.Equal(hostname, new Uri(CodeReviewUserKeys.Providers[provider].Url).Host);
        Assert.Equal(protocol, CodeReviewUserKeys.Providers[provider].Protocol);
        Assert.Equal(4, CodeReviewUserKeys.Providers.Count);
    }

    [Fact]
    public async Task DedicatedRoutesRejectAnonymousOrMalformedBindingsBeforeAnyDatabaseAccess()
    {
        var builder = WebApplication.CreateBuilder(); builder.WebHost.UseTestServer();
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?> { ["CodeReview:ServiceKey"] = "issuer-test-secret" });
        builder.Services.AddSingleton(new LlmGatewayDataContext("mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=10", "no_database_access"));
        await using var app = builder.Build(); app.MapCodeReviewUserKeys(); await app.StartAsync();
        using var client = app.GetTestClient();
        var input = new CodeReviewKeyBind("owner", "project", "task", "openai", "chosen", "not-a-real-key");
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync("/internal/code-review/user-keys/bind", input)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync("/byok/v1/chat/completions", new { messages = new[] { new { role = "user", content = "ok" } } })).StatusCode);
        client.DefaultRequestHeaders.Add("X-Code-Review-Service-Key", "issuer-test-secret");
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync("/internal/code-review/user-keys/bind", input with { Provider = "unknown" })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync("/internal/code-review/user-keys/bind", input with { TokenLimit = 1 })).StatusCode);
    }
}
