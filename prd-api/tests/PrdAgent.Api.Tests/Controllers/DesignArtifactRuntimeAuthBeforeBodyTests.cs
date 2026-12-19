using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

/// <summary>
/// 设计运行时数据面是 [AllowAnonymous] 入口，票据是唯一的门。
/// PR #1533 评审（Codex P2，评论 4082427132 / 4082726315）指出：结果提交与两条模型代理
/// 先把请求体整段读进内存（最多 6 MiB / 1 MiB）、再校验票据，没有票据的请求也能换来一次
/// 完整的上传、分配与 JSON 解析。这里断言的是行为：票据不对时，请求体一个字节都不读。
/// </summary>
public sealed class DesignArtifactRuntimeAuthBeforeBodyTests
{
    [Fact]
    public async Task WorkspaceResult_RejectsInvalidTicketWithoutReadingBody()
    {
        var broker = new Mock<IDesignArtifactWorkspaceBroker>(MockBehavior.Strict);
        broker.Setup(x => x.ValidatePreviewAsync("run-1", "forged", It.IsAny<CancellationToken>()))
            .ThrowsAsync(new UnauthorizedAccessException());
        var (controller, body) = Build(broker.Object, "Bearer forged");

        var result = await controller.CommitWorkspaceResult("run-1", CancellationToken.None);

        Assert.Equal(401, Assert.IsType<ObjectResult>(result).StatusCode);
        Assert.Equal(0, body.ReadCalls);
        broker.VerifyAll();
        broker.VerifyNoOtherCalls();
    }

    [Fact]
    public async Task WorkspaceResult_MissingBearerIsRejectedWithoutReadingBody()
    {
        var broker = new Mock<IDesignArtifactWorkspaceBroker>(MockBehavior.Strict);
        var (controller, body) = Build(broker.Object, authorization: null);

        var result = await controller.CommitWorkspaceResult("run-1", CancellationToken.None);

        Assert.Equal(401, Assert.IsType<ObjectResult>(result).StatusCode);
        Assert.Equal(0, body.ReadCalls);
        broker.VerifyNoOtherCalls();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ModelProxy_RejectsInvalidTicketWithoutReadingBody(bool responses)
    {
        var broker = new Mock<IDesignArtifactWorkspaceBroker>(MockBehavior.Strict);
        broker.Setup(x => x.ValidateModelTicketAsync("run-1", "forged", It.IsAny<CancellationToken>()))
            .ThrowsAsync(new UnauthorizedAccessException());
        var (controller, body) = Build(broker.Object, "Bearer forged");

        if (responses)
            await controller.ProxyResponses("run-1", CancellationToken.None);
        else
            await controller.ProxyChatCompletions("run-1", CancellationToken.None);

        Assert.Equal(401, controller.Response.StatusCode);
        Assert.Equal(0, body.ReadCalls);
        broker.VerifyAll();
        // 票据不对就不该记一次模型调用。
        broker.VerifyNoOtherCalls();
    }

    [Theory]
    [InlineData("objects", "delivery_receipt_mismatch")]
    [InlineData("old", "delivery_receipt_mismatch")]
    [InlineData("bad-json", "delivery_course_json_invalid")]
    [InlineData("no-chapters", "delivery_chapters_invalid")]
    [InlineData("empty-steps", "delivery_chapter_invalid")]
    [InlineData("no-practice", "delivery_practice_missing")]
    [InlineData("missing", "delivery_course_missing")]
    [InlineData("oversize", "delivery_course_too_large")]
    [InlineData("missing-questions", "delivery_questions_invalid")]
    public async Task WorkspaceResult_ReportsOnlySafeReasonsToTheRunningSessionAndTheAuthor(string scenario, string reason)
    {
        const string lesson = """
            {"openQuestions":[],"chapters":[{"title":"审核","narration":"逐份审核","steps":["核对"],"basis":["原文"],
              "practice":{"question":"谁来审核？","answer":"审核人"}}],
              "appliedCorrections":[{"id":"internal-id","decision":"sensitive-content"}]}
            """;
        var previous = System.Text.Json.Nodes.JsonNode.Parse(lesson)!.AsObject();
        previous.Remove("appliedCorrections");
        var json = scenario switch
        {
            "bad-json" => "{sensitive-content",
            "missing-questions" => lesson.Replace("openQuestions", "questions"),
            "empty-steps" => lesson.Replace("""["核对"]""", "[]"),
            "no-practice" => lesson.Replace("practice", "obsolete"),
            "no-chapters" => lesson.Replace("chapters", "chapters2"),
            "oversize" => lesson.PadRight(24001),
            "old" => previous.ToJsonString(),
            _ => lesson,
        };
        var file = DesignArtifactWorkspaceContract.ToFile("assets/delivery.json", "application/json", System.Text.Encoding.UTF8.GetBytes(json));
        var course = new ParsedDesignWorkspaceResult("<p>核对</p>", scenario == "missing" ? [] : [file]);
        var failure = Record.Exception(() => InformationDeliveryTemplates.ValidateSessionCourse(course, ["internal-id"]));
        Assert.NotNull(failure);
        var broker = new Mock<IDesignArtifactWorkspaceBroker>(MockBehavior.Strict);
        broker.Setup(x => x.ValidatePreviewAsync("run-1", "valid", It.IsAny<CancellationToken>())).ReturnsAsync(100L);
        broker.Setup(x => x.CommitResultAsync("run-1", "valid", It.IsAny<byte[]>(), It.IsAny<CancellationToken>())).ThrowsAsync(failure);
        var (controller, _) = Build(broker.Object, "Bearer valid");
        controller.Request.Body = new MemoryStream([42]);
        var response = Assert.IsType<ObjectResult>(await controller.CommitWorkspaceResult("run-1", CancellationToken.None));
        Assert.Equal(409, response.StatusCode);
        var body = System.Text.Json.JsonSerializer.Serialize(response.Value);
        Assert.DoesNotContain("internal-id", body);
        Assert.DoesNotContain("sensitive-content", body);
        using var parsed = System.Text.Json.JsonDocument.Parse(body);
        Assert.Equal("DESIGN_RUNTIME_CONTRACT_REJECTED", parsed.RootElement.GetProperty("error").GetProperty("code").GetString());
        var diagnostic = parsed.RootElement.GetProperty("message").GetString();
        Assert.Equal(reason, diagnostic);
        var remote = OpenDesignEventTranslator.RemoteFailure(System.Text.Json.JsonSerializer.Serialize(new
        {
            code = "workspace_commit_failed", message = diagnostic,
        }));
        var persisted = Assert.IsType<OpenDesignRemoteDiagnosticException>(remote.InnerException).ToRuntimeFailure();
        Assert.Equal("design_output_invalid", persisted!.Code);
        Assert.Equal(reason, Assert.Single(persisted.IssueCodes));
        Assert.Contains("教程", remote.Message);
        Assert.DoesNotContain(reason, remote.Message);
        broker.VerifyAll();
    }

    [Theory]
    [InlineData("workspace_commit_failed", "delivery_receipt_mismatch sensitive-content")]
    [InlineData("workspace_commit_failed", "MAP result commit failed with status 409")]
    [InlineData("open_design_run_failed", "delivery_receipt_mismatch")]
    public void CannotInferTheRejectedFieldFromUnknownReasonsOrOtherEvents(string code, string message)
    {
        var ex = OpenDesignEventTranslator.RemoteFailure(System.Text.Json.JsonSerializer.Serialize(new { code, message }));
        var reason = Assert.IsType<OpenDesignRemoteDiagnosticException>(ex.InnerException).ToRuntimeFailure()!;
        Assert.Equal(code, reason.Code);
        Assert.Empty(reason.IssueCodes);
        Assert.DoesNotContain("sensitive-content", ex.Message);
    }

    private static (DesignArtifactRuntimeController Controller, CountingStream Body) Build(
        IDesignArtifactWorkspaceBroker broker, string? authorization)
    {
        var controller = new DesignArtifactRuntimeController(broker, new NoClientFactory(),
            new ConfigurationBuilder().Build(), NullLogger<DesignArtifactRuntimeController>.Instance)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() },
        };
        var body = new CountingStream();
        controller.Request.Body = body;
        if (authorization != null) controller.Request.Headers.Authorization = authorization;
        controller.Response.Body = new MemoryStream();
        return (controller, body);
    }

    private sealed class NoClientFactory : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) =>
            throw new InvalidOperationException("未授权请求不应走到上游网关");
    }

    /// <summary>一个永远有数据可读的请求体，只记被读了几次。</summary>
    private sealed class CountingStream : Stream
    {
        public int ReadCalls { get; private set; }
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => 0; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count)
        {
            ReadCalls++;
            var n = Math.Min(count, 1024);
            Array.Fill(buffer, (byte)'{', offset, n);
            return n;
        }
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            ReadCalls++;
            var n = Math.Min(buffer.Length, 1024);
            buffer.Span[..n].Fill((byte)'{');
            return ValueTask.FromResult(n);
        }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
