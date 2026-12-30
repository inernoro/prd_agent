using System.Reflection;
using System.Runtime.CompilerServices;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Configuration;
using PrdAgent.Api.Services.BackgroundTasks;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Middleware;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using Xunit;

namespace PrdAgent.Api.Tests.Middleware;

// Only fabricated credentials and strict in-memory Mongo/cache mocks. No account, login or database calls.
public sealed class AuthUserCredentialLoggingTests
{
    private const string FakePassword = "fake-password-for-log-boundary-only";
    private const string FakeToken = "fake-access-token-for-log-boundary-only";

    [Theory]
    [InlineData("/api/v1/auth")]
    [InlineData("/api/v1/auth/")]
    [InlineData("/api/v1/auth/login")]
    [InlineData("/api/v1/auth/register")]
    [InlineData("/api/v1/auth/refresh")]
    [InlineData("/api/v1/auth/reset-password")]
    [InlineData("/api/v1/auth/change-password")]
    [InlineData("/api/v1/auth/miduo-planet/login")]
    [InlineData("/api/v1/auth/methods/google/callback")]
    [InlineData("/api/v1/auth/methods/passkeys/create")]
    [InlineData("/api/v1/auth/methods/passkeys/login")]
    [InlineData("/API/V1/AUTH/LOGIN")]
    [InlineData("/api/users")]
    [InlineData("/api/users/")]
    [InlineData("/api/users/bulk")]
    [InlineData("/api/users/fake-user/password")]
    [InlineData("/api/users/fake-user/force-expire")]
    [InlineData("/API/USERS/fake-user/password")]
    [InlineData("/api/chat-agent")]
    [InlineData("/api/chat-agent/sessions/fake-session/messages")]
    [InlineData("/API/CHAT-AGENT/sessions/fake-session/stream")]
    [InlineData("/api/agent-tools")]
    [InlineData("/api/agent-tools/invoke")]
    [InlineData("/API/AGENT-TOOLS/approvals/fake-run/fake-approval/wait")]
    public void AuthAndUserFamiliesExcludeBodies(string path)
        => Assert.True(RequestLogRedactionProbe.CarriesCredential(path));

    [Theory]
    [InlineData("/api/users-history")]
    [InlineData("/api/usersettings")]
    [InlineData("/api/v1/authorizations")]
    [InlineData("/api/v1/auth-health")]
    [InlineData("/api/authz/users/fake-user/authz")]
    [InlineData("/api/document-store/stores")]
    [InlineData("/api/chat-agent-health")]
    [InlineData("/api/chat-agents")]
    [InlineData("/api/agent-tools-console")]
    [InlineData("/api/agent-toolsmith")]
    public void AdjacentRoutesKeepTheirExistingDiagnostics(string path)
        => Assert.False(RequestLogRedactionProbe.CarriesCredential(path));

    [Fact]
    public async Task GoogleCallbackExcludesAuthorizationQueryFromSharedLog()
    {
        var fixture = new LogFixture();
        var context = NewContext("/api/v1/auth/methods/google/callback", false);
        context.Request.Method = "GET";
        context.Request.QueryString = new QueryString("?code=" + FakeToken + "&state=" + FakePassword);
        await new RequestResponseLoggingMiddleware(ctx =>
        {
            ctx.Response.Redirect("/login?googleLogin=complete");
            return Task.CompletedTask;
        }, NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object).InvokeAsync(context);
        var entry = Assert.Single(fixture.Completed);
        Assert.True(string.IsNullOrEmpty(entry.Query));
        Assert.DoesNotContain(FakeToken, JsonSerializer.Serialize(entry));
        Assert.DoesNotContain(FakePassword, JsonSerializer.Serialize(entry));
    }

    [Theory]
    [InlineData("/api/instance-sync/token", 200, false)]
    [InlineData("/api/v1/auth/login", 200, false)]
    [InlineData("/api/v1/auth/login", 401, false)]
    [InlineData("/api/v1/auth/reset-password", 200, false)]
    [InlineData("/api/users", 200, false)]
    [InlineData("/api/users/bulk", 400, false)]
    [InlineData("/api/users/fake-user/password", 200, false)]
    [InlineData("/api/v1/auth/login", 200, true)]
    public async Task BodiesStayOnTransportButNeverReachFinalSharedLog(string path, int statusCode, bool stream)
    {
        var fixture = new LogFixture();
        var context = NewContext(path, stream);
        var requestBody = JsonSerializer.Serialize(new { username = "fake-user", password = FakePassword });
        context.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(requestBody));
        context.Request.ContentLength = context.Request.Body.Length;
        var output = (MemoryStream)context.Response.Body;
        var responseBody = JsonSerializer.Serialize(new { success = statusCode < 400, data = new { accessToken = FakeToken } });
        var middleware = new RequestResponseLoggingMiddleware(async ctx =>
        {
            Assert.Equal(requestBody, await new StreamReader(ctx.Request.Body, leaveOpen: true).ReadToEndAsync());
            ctx.Response.StatusCode = statusCode;
            ctx.Response.ContentType = stream ? "text/event-stream" : "application/json";
            await ctx.Response.WriteAsync(responseBody);
        }, NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object);

        await middleware.InvokeAsync(context);

        Assert.Equal(responseBody, Encoding.UTF8.GetString(output.ToArray()));
        var log = Assert.Single(fixture.Completed);
        Assert.Null(log.RequestBody);
        Assert.Null(log.ResponseBody);
        Assert.DoesNotContain(FakePassword, JsonSerializer.Serialize(log));
        Assert.DoesNotContain(FakeToken, JsonSerializer.Serialize(log));
        AssertMetadata(context, log, path, statusCode, stream);
    }

    [Theory]
    [InlineData("/api/v1/auth/login")]
    [InlineData("/api/users")]
    [InlineData("/api/chat-agent/sessions/fake-session/messages")]
    [InlineData("/api/agent-tools/invoke")]
    public async Task DelayedPreinsertAlsoExcludesRequestCredentials(string path)
    {
        var fixture = new LogFixture();
        var context = NewContext(path, false);
        context.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { password = FakePassword })));
        context.Request.ContentLength = context.Request.Body.Length;
        await new RequestResponseLoggingMiddleware(async ctx =>
        {
            var running = await fixture.Running.Task.WaitAsync(TimeSpan.FromSeconds(8));
            Assert.Equal("running", running.Status);
            Assert.Null(running.RequestBody);
            Assert.Null(running.ResponseBody);
            Assert.DoesNotContain(FakePassword, JsonSerializer.Serialize(running));
            Assert.Equal(path, running.Path);
            Assert.Equal("fake-session", running.SessionId);
            Assert.Equal(ctx.Items["RequestId"], running.RequestId);
            await ctx.Response.WriteAsync(JsonSerializer.Serialize(new { accessToken = FakeToken }));
        }, NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object).InvokeAsync(context);
        Assert.Null(Assert.Single(fixture.Completed).ResponseBody);
    }

    [Theory]
    [InlineData("/api/chat-agent/sessions/fake-session/messages", "POST")]
    [InlineData("/api/chat-agent/sessions/fake-session/messages", "GET")]
    [InlineData("/api/agent-tools/invoke", "POST")]
    public async Task SelectedKnowledgeRouteBodiesDoNotReachSharedLogs(string path, string method)
    {
        const string privateText = "fabricated-private-knowledge-text-for-log-boundary-only";
        var fixture = new LogFixture();
        var context = NewContext(path, false);
        context.Request.Method = method;
        var requestBody = method == "GET" ? string.Empty : JsonSerializer.Serialize(new { content = privateText });
        context.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(requestBody));
        context.Request.ContentLength = context.Request.Body.Length;
        var output = (MemoryStream)context.Response.Body;
        var responseBody = path == "/api/agent-tools/invoke"
            ? JsonSerializer.Serialize(new { success = true, content = JsonSerializer.Serialize(new { content = privateText, snippet = privateText }) })
            : JsonSerializer.Serialize(new { success = true, data = new { items = new[] { new { content = privateText } } } });
        await new RequestResponseLoggingMiddleware(async ctx =>
        {
            Assert.Equal(requestBody, await new StreamReader(ctx.Request.Body, leaveOpen: true).ReadToEndAsync());
            ctx.Response.ContentType = "application/json";
            await ctx.Response.WriteAsync(responseBody);
        }, NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object).InvokeAsync(context);
        Assert.Equal(responseBody, Encoding.UTF8.GetString(output.ToArray()));
        var log = Assert.Single(fixture.Completed);
        Assert.Null(log.RequestBody);
        Assert.Null(log.ResponseBody);
        Assert.DoesNotContain(privateText, JsonSerializer.Serialize(log));
        AssertMetadata(context, log, path, 200, false);
    }

    [Fact]
    public async Task NeighborStillCapturesOrdinaryRequestAndResponseBodies()
    {
        const string path = "/api/users-history";
        var fixture = new LogFixture();
        var context = NewContext(path, false);
        const string requestBody = "{\"page\":2}";
        const string responseBody = "{\"success\":true,\"data\":{\"total\":3}}";
        context.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(requestBody));
        context.Request.ContentLength = context.Request.Body.Length;
        await new RequestResponseLoggingMiddleware(ctx => ctx.Response.WriteAsync(responseBody),
            NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object).InvokeAsync(context);
        var log = Assert.Single(fixture.Completed);
        Assert.Equal(requestBody, log.RequestBody);
        Assert.Equal(responseBody, log.ResponseBody);
        AssertMetadata(context, log, path, 200, false);
    }

    [Theory]
    [InlineData("/api/daily-tips/visible", "{\"success\":true,\"data\":{\"items\":[1,2],\"total\":42}}", "items=2 total=42")]
    [InlineData("/api/logs/api/abc", "{\"success\":true,\"data\":{\"responseBody\":\"prior\"}}", "omitted(log)")]
    [InlineData("/api/logs/llm/meta", "opaque", "omitted(log)")]
    [InlineData("/api/web-pages/annotation-runtime.js", "function annotate() {}", "omitted(static)")]
    [InlineData("/api/version/", "{\"version\":\"test\"}", "omitted(static)")]
    public async Task SuccessfulReadsRetainMetadataWithoutCopyingResponses(string path, string body, string summary)
    {
        var log = await RecordAsync(path, 200, body);
        Assert.Equal("completed", log.Status);
        Assert.Contains(summary, log.ApiSummary);
        Assert.True(log.ResponseBodyTruncated);
        Assert.Equal(Encoding.UTF8.GetByteCount(body), log.ResponseBodyBytes);
        Assert.Null(log.ResponseBody);
        Assert.Null(log.Curl);
        Assert.StartsWith("curl -X GET", ApiLogReplay.Curl(log));
    }

    [Theory]
    [InlineData(200)]
    [InlineData(503)]
    public async Task FailureKeepsEvidenceEvenOnReadAndHttpSuccess(int code)
    {
        const string body = "{\"success\":false,\"error\":{\"code\":\"QUERY_TIMEOUT\",\"message\":\"重试\"}}";
        var log = await RecordAsync("/api/logs/api", code, body);
        Assert.Equal("failed", log.Status);
        Assert.Equal("QUERY_TIMEOUT", log.ErrorCode);
        Assert.Equal(body, log.ResponseBody);
        Assert.Equal(Encoding.UTF8.GetByteCount(body), log.ResponseBodyBytes);
        Assert.False(log.ResponseBodyTruncated);
    }

    [Fact]
    public async Task OnlySanitizedRequestIsStoredAndReplayUsesThatCopy()
    {
        const string request = "{\"prompt\":\"sensitive-example\",\"page\":3}";
        var log = await RecordAsync("/api/example", 201, "{\"success\":true}", request);
        Assert.Null(log.Curl);
        Assert.DoesNotContain("sensitive-example", log.RequestBody);
        Assert.Contains("\"page\":3", log.RequestBody);
        Assert.Contains(log.RequestBody!, ApiLogReplay.Curl(log));
        var malformed = await RecordAsync("/api/example", 400, "invalid", request[..^1]);
        Assert.Null(malformed.RequestBody);
        Assert.True(malformed.RequestBodyTruncated);
        Assert.DoesNotContain("sensitive-example", ApiLogReplay.Curl(malformed));
    }

    [Fact]
    public async Task OversizedResponseIsForwardedInFullAndNeverRecordedAsPartialJson()
    {
        var log = await RecordAsync("/api/example", 200, new string('中', 50000));
        Assert.Equal(150000, log.ResponseBodyBytes);
        Assert.Null(log.ResponseBody);
        Assert.Contains("omitted(size)", log.ApiSummary);
    }

    [Fact]
    public async Task LargeSuccessfulWriteResponseIsOmittedButNonstandardNeighborRemains()
    {
        var body = "{\"success\":true,\"data\":\"" + new string('x', 5000) + "\"}";
        Assert.Null((await RecordAsync("/api/example", 200, body, "{}")).ResponseBody);
        Assert.Equal("plain", (await RecordAsync("/api/logs-neighbor", 200, "plain")).ResponseBody);
    }

    [Fact]
    public async Task SlowWriteUsesOneIdentityAndOnlyFinalRecordContainsRequest()
    {
        var fixture = new LogFixture();
        var context = NewContext("/api/example", false);
        context.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes("{\"value\":17}"));
        await new RequestResponseLoggingMiddleware(async ctx =>
        {
            var running = await fixture.Running.Task.WaitAsync(TimeSpan.FromSeconds(8));
            Assert.Null(running.RequestBody);
            Assert.Null(running.Curl);
            await ctx.Response.WriteAsync("{\"success\":true}");
        }, NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object).InvokeAsync(context);
        var final = Assert.Single(fixture.Completed);
        Assert.Equal((await fixture.Running.Task).Id, final.Id);
        Assert.Equal("{\"value\":17}", final.RequestBody);
        Assert.Null(final.Curl);
    }

    [Theory]
    [InlineData("/api/example", true)]
    [InlineData("/api/v1/auth/login", false)]
    public async Task ErrorAfterPartialJsonReplacesPendingSuccess(string path, bool inspect)
    {
        var fixture = new LogFixture();
        var context = NewContext(path, false);
        var output = (MemoryStream)context.Response.Body;
        var errors = new ExceptionMiddleware(async ctx =>
        {
            ctx.Response.ContentLength = 5000;
            await ctx.Response.WriteAsync("{\"success\":true,\"data\":\"partial");
            await ctx.Response.Body.FlushAsync();
            throw new ArgumentException("invalid input");
        }, NullLogger<ExceptionMiddleware>.Instance);
        await new RequestResponseLoggingMiddleware(errors.InvokeAsync,
            NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object).InvokeAsync(context);

        Assert.Same(output, context.Response.Body);
        Assert.Equal(400, context.Response.StatusCode);
        Assert.Null(context.Response.ContentLength);
        var json = Encoding.UTF8.GetString(output.ToArray());
        using var doc = JsonDocument.Parse(json);
        Assert.False(doc.RootElement.GetProperty("success").GetBoolean());
        Assert.DoesNotContain("partial", json);
        var log = Assert.Single(fixture.Completed);
        Assert.Equal("failed", log.Status);
        Assert.Equal(inspect ? json : null, log.ResponseBody);
    }

    // 模拟只允许异步写入的宿主。同步调用来自业务写入器，不能一路透传到 Kestrel。
    private sealed class AsyncOnlyOutput : MemoryStream
    {
        public int Flushes { get; private set; }
        public override void Write(byte[] buffer, int offset, int count) => throw new InvalidOperationException("sync write");
        public override void Write(ReadOnlySpan<byte> buffer) => throw new InvalidOperationException("sync write");
        public override void Flush() => throw new InvalidOperationException("sync flush");
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default)
        {
            var bytes = buffer.ToArray();
            base.Write(bytes, 0, bytes.Length);
            return ValueTask.CompletedTask;
        }
        public override Task FlushAsync(CancellationToken ct)
        {
            Flushes++;
            return Task.CompletedTask;
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void SynchronousWriterForwardsInOrderOnAsyncOnlyHost(bool streaming)
    {
        var context = NewContext("/api/example", false);
        using var output = new AsyncOnlyOutput();
        using var capture = new ApiLogResponseStream(output, context.Response, 65536);
        if (streaming) capture.DisableBuffering();
        capture.Write("abc"u8.ToArray(), 0, 3);
        Assert.Equal(streaming ? 3 : 0, output.Length);
        var rest = new byte[131073];
        rest[^1] = 7;
        capture.Write(rest.AsSpan());
        capture.Flush();
        Assert.Equal(1, output.Flushes);
        Assert.Equal("abc"u8.ToArray().Concat(rest), output.ToArray());
        Assert.Equal(rest.Length + 3, capture.Bytes);
        Assert.Null(capture.Text);
    }

    [Fact]
    public async Task CompletedRequestsNeverProduceDelayedRunningRows()
    {
        var fixture = new LogFixture();
        var handler = new RequestResponseLoggingMiddleware(ctx => ctx.Response.WriteAsync("done"),
            NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object);
        for (int i = 0; i < 8; i++) await handler.InvokeAsync(NewContext("/api/example", i % 2 == 0));
        await Task.WhenAny(fixture.Running.Task, Task.Delay(3500));
        Assert.False(fixture.Running.Task.IsCompleted);
        Assert.Equal(8, fixture.Completed.Count);
    }

    [Fact]
    public async Task ErrorAfterOverflowDoesNotAppendErrorJsonOrLogSuccess()
    {
        var fixture = new LogFixture();
        var context = NewContext("/api/example", false);
        var output = (MemoryStream)context.Response.Body;
        var prefix = new string('a', 65536);
        var errors = new ExceptionMiddleware(async ctx =>
        {
            await ctx.Response.Body.WriteAsync(Encoding.UTF8.GetBytes(prefix));
            Assert.Equal(0, output.Length);
            await ctx.Response.Body.WriteAsync("b"u8.ToArray());
            Assert.Equal(65537, output.Length);
            throw new InvalidOperationException("interrupted");
        }, NullLogger<ExceptionMiddleware>.Instance);
        var middleware = new RequestResponseLoggingMiddleware(errors.InvokeAsync,
            NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object);
        await Assert.ThrowsAsync<InvalidOperationException>(() => middleware.InvokeAsync(context));
        Assert.Same(output, context.Response.Body);
        Assert.Equal(prefix + "b", Encoding.UTF8.GetString(output.ToArray()));
        var log = Assert.Single(fixture.Completed);
        Assert.Equal("failed", log.Status);
        Assert.Equal("RESPONSE_INCOMPLETE", log.ErrorCode);
        Assert.Null(log.ResponseBody);
        Assert.Equal(65537, log.ResponseBodyBytes);
    }

    private static TaskAdmissionService Admission() =>
        new(null!, new ConfigurationBuilder().Build(), executions: Mock.Of<ITaskExecutionCoordinator>());

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task StreamingResponseWithoutAcceptSendsFirstChunkBeforeHandlerReturns(bool eventStream)
    {
        var fixture = new LogFixture();
        var context = NewContext("/api/example", false);
        var output = (MemoryStream)context.Response.Body;
        var task = new TaskAdmissionMiddleware(async ctx =>
        {
            if (eventStream) ctx.Response.ContentType = "text/event-stream; charset=utf-8";
            else ctx.Features.Get<IHttpResponseBodyFeature>()!.DisableBuffering();
            await ctx.Response.WriteAsync("data: first\n\n");
            await ctx.Response.Body.FlushAsync();
            Assert.Equal("data: first\n\n", Encoding.UTF8.GetString(output.ToArray()));
            await ctx.Response.WriteAsync("data: last\n\n");
        });
        await new RequestResponseLoggingMiddleware(ctx => task.InvokeAsync(ctx, Admission()),
            NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object).InvokeAsync(context);
        Assert.Equal("data: first\n\ndata: last\n\n", Encoding.UTF8.GetString(output.ToArray()));
        var log = Assert.Single(fixture.Completed);
        Assert.Null(log.ResponseBody);
        Assert.Equal(eventStream, log.IsEventStream);
    }

    [Fact]
    public async Task CleanupErrorAfterHandlerReturnsRetainsReceiptAndCountsFault()
    {
        var fixture = new LogFixture();
        var context = NewContext("/api/example", false);
        var output = (MemoryStream)context.Response.Body;
        const string receipt = "{\"success\":true,\"data\":{\"id\":\"receipt-id\"}}";
        var faults = new ApiFaultTracker();
        var task = new TaskAdmissionMiddleware(ctx => ctx.Response.WriteAsync(receipt));
        var errors = new ExceptionMiddleware(async ctx =>
        {
            await task.InvokeAsync(ctx, Admission());
            throw new InvalidOperationException("cleanup failed");
        }, NullLogger<ExceptionMiddleware>.Instance, faults);
        await new RequestResponseLoggingMiddleware(errors.InvokeAsync,
            NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object).InvokeAsync(context);
        Assert.Equal(receipt, Encoding.UTF8.GetString(output.ToArray()));
        Assert.Equal(200, context.Response.StatusCode);
        Assert.Equal("completed", Assert.Single(fixture.Completed).Status);
        Assert.Equal(1, faults.CountWithinWindow());
    }

    private static async Task<ApiRequestLog> RecordAsync(string path, int code, string response, string? request = null)
    {
        var fixture = new LogFixture();
        var context = NewContext(path, false);
        context.Request.Method = request == null ? "GET" : "POST";
        context.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(request ?? ""));
        context.Request.ContentLength = context.Request.Body.Length;
        var output = (MemoryStream)context.Response.Body;
        await new RequestResponseLoggingMiddleware(async ctx =>
        {
            ctx.Response.StatusCode = code;
            await ctx.Response.WriteAsync(response[..1]);
            await ctx.Response.WriteAsync(response[1..]);
        }, NullLogger<RequestResponseLoggingMiddleware>.Instance, fixture.Db, fixture.Cache.Object).InvokeAsync(context);
        Assert.Same(output, context.Response.Body);
        Assert.Equal(response, Encoding.UTF8.GetString(output.ToArray()));
        return Assert.Single(fixture.Completed);
    }

    private static DefaultHttpContext NewContext(string path, bool stream)
    {
        var context = new DefaultHttpContext();
        context.Request.Path = path;
        context.Request.Scheme = "https";
        context.Request.Host = new HostString("synthetic.invalid");
        context.Request.Method = "POST";
        context.Request.ContentType = "application/json";
        context.Request.Protocol = "HTTP/1.1";
        context.Request.Headers["X-Client"] = "admin";
        context.Request.QueryString = new QueryString("?page=2");
        context.Request.RouteValues["groupId"] = "fake-group";
        context.Request.RouteValues["sessionId"] = "fake-session";
        context.User = new ClaimsPrincipal(new ClaimsIdentity(new[]
        {
            new Claim("sub", "fake-user-id"), new Claim("displayName", "Fake User")
        }, "fake-test"));
        if (stream) context.Request.Headers.Accept = "text/event-stream";
        context.Response.Body = new MemoryStream();
        return context;
    }

    private static void AssertMetadata(HttpContext context, ApiRequestLog log, string path, int statusCode, bool stream)
    {
        Assert.Equal(path, log.Path);
        Assert.Equal(context.Request.Method, log.Method);
        Assert.Equal("?page=2", log.Query);
        Assert.Equal(statusCode, log.StatusCode);
        Assert.Equal(statusCode < 400 ? "completed" : "failed", log.Status);
        Assert.Equal("fake-user-id", log.UserId);
        Assert.Equal("fake-group", log.GroupId);
        Assert.Equal("fake-session", log.SessionId);
        Assert.Equal(context.Items["RequestId"], log.RequestId);
        Assert.False(string.IsNullOrWhiteSpace(log.Id));
        Assert.True(log.DurationMs >= 0);
        Assert.NotNull(log.EndedAt);
        Assert.Equal(stream, log.IsEventStream);
        Assert.Equal("inbound", log.Direction);
    }

    private sealed class LogFixture
    {
        public MongoDbContext Db { get; }
        public Mock<ICacheManager> Cache { get; } = new(MockBehavior.Strict);
        public List<ApiRequestLog> Completed { get; } = [];
        public TaskCompletionSource<ApiRequestLog> Running { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public LogFixture()
        {
            var logs = new Mock<IMongoCollection<ApiRequestLog>>(MockBehavior.Strict);
            logs.Setup(x => x.InsertOneAsync(It.IsAny<ApiRequestLog>(), It.IsAny<InsertOneOptions>(), It.IsAny<CancellationToken>()))
                .Callback<ApiRequestLog, InsertOneOptions, CancellationToken>((log, _, _) => Running.TrySetResult(log))
                .Returns(Task.CompletedTask);
            logs.Setup(x => x.ReplaceOneAsync(It.IsAny<FilterDefinition<ApiRequestLog>>(), It.IsAny<ApiRequestLog>(),
                    It.IsAny<ReplaceOptions>(), It.IsAny<CancellationToken>()))
                .Callback<FilterDefinition<ApiRequestLog>, ApiRequestLog, ReplaceOptions, CancellationToken>((_, log, _, _) => Completed.Add(log))
                .ReturnsAsync(new ReplaceOneResult.Acknowledged(1, 1, null));
            var database = new Mock<IMongoDatabase>(MockBehavior.Strict);
            database.Setup(x => x.GetCollection<ApiRequestLog>("apirequestlogs", null)).Returns(logs.Object);
            Db = (MongoDbContext)RuntimeHelpers.GetUninitializedObject(typeof(MongoDbContext));
            typeof(MongoDbContext).GetField("_database", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(Db, database.Object);
        }
    }
}
