using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.Speech;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

/// <summary>
/// MAP 直连设计执行服务（map-design-executor-v1）的适配器：用一个按脚本回话的假服务
///（HttpMessageHandler 桩）断言事件流 → 执行器分片的映射、忙时排队重试、断线续读、取消与失败文案。
/// 服务端契约取自 design-runtime/opendesign/src/http/server.ts 与 tasks.ts。
/// </summary>
public sealed class OpenDesignServiceArtifactExecutorTests
{
    private const string RunId = "0123456789abcdef0123456789abcdef";
    private const string BaseUrl = "http://design-opendesign:8093";
    private const string ApiKey = "internal-design-key";
    private const string IndexHtml = "<!doctype html><html><body>服务交回的页面</body></html>";

    [Theory]
    [InlineData(HttpStatusCode.NotFound, "checkpoint_not_retained", true)]
    [InlineData(HttpStatusCode.NotFound, "not_found", false)]
    [InlineData(HttpStatusCode.ServiceUnavailable, "unavailable", false)]
    public async Task FilmProject_OnlyConfirmedMissingCheckpointIsMarkedNotRetained(HttpStatusCode status, string code, bool missing)
    {
        using var service = new FakeDesignService();
        service.OnFilmProject(() => Json(status, new JsonObject { ["error"] = new JsonObject { ["code"] = code } }));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var result = await executor.ReadFilmProjectAsync(BuildRun(), CancellationToken.None);

        result.Checkpoint.ShouldBeNull();
        result.NotRetained.ShouldBe(missing);
    }

    [Fact]
    public async Task FilmProject_StillReadsTheRetainedScenesAndNarration()
    {
        using var service = new FakeDesignService();
        service.OnFilmProject(() => Json(HttpStatusCode.OK, new JsonObject
        {
            ["checkpoint"] = new JsonObject { ["completedScenes"] = 2, ["narrationClips"] = 2 },
        }));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var result = await executor.ReadFilmProjectAsync(BuildRun(), CancellationToken.None);

        var checkpoint = result.Checkpoint;
        Assert.NotNull(checkpoint);
        checkpoint.CompletedScenes.ShouldBe(2);
        checkpoint.NarrationClips.ShouldBe(2);
        result.NotRetained.ShouldBeFalse();
    }

    [Fact]
    public void CodeFilmSlots_KeepWebAndLegacyRecoveryOnTheOriginalService()
    {
        var config = Config(new()
        {
            [OpenDesignTransportResolver.BaseUrlKey] = BaseUrl,
            [OpenDesignTransportResolver.ApiKeyKey] = ApiKey,
            [OpenDesignTransportResolver.CodeFilmSlotsKey] = "http://film-one:8093,http://film-two:8093",
        });
        var slots = OpenDesignTransportResolver.CodeFilmSlots(config);
        slots.Count.ShouldBe(2);
        OpenDesignTransportResolver.ResolveForCodeFilmSlot(config, null).BaseUrl.ShouldBe(new Uri(BaseUrl));
        var assigned = OpenDesignTransportResolver.ResolveForCodeFilmSlot(config, slots[1].AbsoluteUri);
        assigned.BaseUrl.ShouldBe(slots[1]);
        assigned.ApiKey.ShouldBe(ApiKey);
        OpenDesignTransportResolver.ResolveForCodeFilmSlot(config, "http://retired:8093/").Problem.ShouldNotBeNull();
    }

    [Fact]
    public void CodeFilmSlots_RejectDuplicateEndpointsAndTheWebSlot()
    {
        var config = Config(new()
        {
            [OpenDesignTransportResolver.BaseUrlKey] = BaseUrl,
            [OpenDesignTransportResolver.ApiKeyKey] = ApiKey,
            [OpenDesignTransportResolver.CodeFilmSlotsKey] = BaseUrl,
        });
        Should.Throw<InvalidOperationException>(() => OpenDesignTransportResolver.CodeFilmSlots(config));
        config[OpenDesignTransportResolver.CodeFilmSlotsKey] = "http://film:8093,http://film:8093/";
        Should.Throw<InvalidOperationException>(() => OpenDesignTransportResolver.CodeFilmSlots(config));
    }

    [Theory]
    [InlineData("claimed-slot", 2)]
    [InlineData("default-service", 2)]
    [InlineData("old-still-configured", 0)]
    [InlineData("unclaimed-default", 0)]
    [InlineData("unknown-slot", 0)]
    [InlineData("other-owner", 0)]
    [InlineData("other-parent", 0)]
    [InlineData("changed-instruction", 0)]
    [InlineData("missing", 0)]
    [InlineData("empty", 0)]
    [InlineData("missing-asset", 0)]
    [InlineData("expired", 0)]
    [InlineData("bad-digest", 0)]
    [InlineData("import-rejected", 1)]
    [InlineData("different-snapshot", 2)]
    [InlineData("lease-lost", 2)]
    public async Task RetiredFilmSlot_OnlyBindsVerifiedParentProgressUnderCurrentLease(string scenario, int requests)
    {
        const string old = "http://retired:8093/";
        var target = new Uri("http://film-new:8093/");
        var slots = scenario switch
        {
            "default-service" => null,
            "old-still-configured" => old + "," + target.AbsoluteUri,
            _ => target.AbsoluteUri,
        };
        var claimed = scenario switch
        {
            "default-service" or "unclaimed-default" => null,
            "unknown-slot" => new Uri("http://other:8093/"),
            _ => target,
        };
        var parent = BuildRun();
        parent.ArtifactType = DesignArtifactTypes.CodeFilm;
        parent.CodeFilmRuntimeSlot = old;
        parent.QuickCreation = new() { BrowserFilm = true };
        var run = BuildRun();
        run.Id = Guid.NewGuid().ToString("N");
        run.ArtifactType = DesignArtifactTypes.CodeFilm;
        run.QuickCreation = new() { BrowserFilm = true };
        run.CodeFilmRuntimeSlot = old;
        run.ResumeFilmFromRunId = parent.Id;
        parent.Instruction = "ride";
        run.Instruction = scenario == "changed-instruction" ? "another ride" : parent.Instruction;
        run.LeaseOwnerId = "consumer";
        run.LeaseExpiresAt = DateTime.UtcNow.AddMinutes(2);
        run.DeploymentSlug = DeploymentScope.Current;

        static string Digest(byte[] data) => Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();
        static object FileEntry(string path, byte[] data) => new { path, sha = Digest(data), bytes = data };
        var bytes = System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(new
        {
            owner = parent.UserId, project = "ride", inputHash = Digest(Encoding.UTF8.GetBytes("""["ride",[]]""")),
            files = new[]
            {
                FileEntry("TREATMENT.md", Encoding.UTF8.GetBytes("# Ride")),
                FileEntry("voice/out/1.wav", SpeechAudioMedia.WrapPcm16(new byte[1600], 24000, 1)),
            },
        });
        var digest = Digest(bytes);
        var captured = DateTime.UtcNow.AddHours(scenario == "expired" ? -25 : -1);
        var protection = new EphemeralDataProtectionProvider();
        var protectedBytes = protection.CreateProtector("map.quick-creation.film-project.v1", parent.UserId, parent.Id).Protect(bytes);
        var storage = new Mock<IAssetStorage>(MockBehavior.Strict);
        storage.Setup(s => s.TryDownloadBytesAsync("parent.bin", It.IsAny<CancellationToken>()))
            .ReturnsAsync(scenario == "missing-asset" ? null : protectedBytes);
        var snapshots = new QuickCreationFilmCheckpointStorage(null!, storage.Object, protection,
            NullLogger<QuickCreationFilmCheckpointStorage>.Instance);
        if (scenario != "missing") parent.BrowserFilmCheckpoint = new("parent.bin",
            scenario == "bad-digest" ? new string('0', 64) : digest, captured, 0, scenario == "empty" ? 0 : 1, null);
        if (scenario == "other-owner") parent.UserId = "another-owner";
        if (scenario == "other-parent") parent.Id = "another-film";

        using var service = new FakeDesignService();
        var calls = new List<HttpMethod>();
        service.Transfer = async request =>
        {
            calls.Add(request.Method);
            Assert.Equal((claimed ?? new Uri(BaseUrl)).Host, request.RequestUri!.Host);
            if (request.Method == HttpMethod.Put)
            {
                Assert.Equal(bytes, await request.Content!.ReadAsByteArrayAsync());
                Assert.Equal(digest, request.Headers.GetValues("X-Content-Sha256").Single());
                Assert.Equal(new DateTimeOffset(captured).ToUnixTimeMilliseconds().ToString(),
                    request.Headers.GetValues("X-Film-Captured-At").Single());
                return new HttpResponseMessage(scenario == "import-rejected" ? HttpStatusCode.UnprocessableEntity : HttpStatusCode.NoContent);
            }
            Assert.Equal("?snapshot=true", request.RequestUri.Query);
            Assert.Equal($"\"{digest}\"", request.Headers.IfNoneMatch.Single().Tag);
            return new HttpResponseMessage(scenario == "different-snapshot" ? HttpStatusCode.OK : HttpStatusCode.NotModified);
        };
        var config = Config(new()
        {
            [OpenDesignTransportResolver.BaseUrlKey] = BaseUrl, [OpenDesignTransportResolver.ApiKeyKey] = ApiKey,
            [OpenDesignTransportResolver.CodeFilmSlotsKey] = slots,
        });
        var executor = new OpenDesignSelectedExecutor(new OpenDesignServiceArtifactExecutor(new SingleClientFactory(service), BuildBroker().Object,
            Mock.Of<IDesignArtifactGatewayGrantService>(), config, NullLogger<OpenDesignServiceArtifactExecutor>.Instance, snapshots));
        Assert.Equal(scenario != "old-still-configured", OpenDesignServiceArtifactExecutor.NeedsFilmSlotTransfer(
            run, OpenDesignTransportResolver.CodeFilmSlots(config)));
        var runs = new Mock<IMongoCollection<DesignArtifactRun>>(MockBehavior.Strict);
        runs.Setup(r => r.UpdateOneAsync(It.IsAny<FilterDefinition<DesignArtifactRun>>(), It.IsAny<UpdateDefinition<DesignArtifactRun>>(),
                It.IsAny<UpdateOptions>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new UpdateResult.Acknowledged(1, scenario == "lease-lost" ? 0 : 1, null));
        Task Transfer() => HostedSiteEditRunWorker.TransferFilmSlotAsync(runs.Object, executor, run, parent, "consumer", claimed, CancellationToken.None);
        if (scenario is "claimed-slot" or "default-service")
        {
            await Transfer();
            Assert.Equal(claimed?.AbsoluteUri, run.CodeFilmRuntimeSlot);
            var write = Assert.Single(runs.Invocations);
            var args = new RenderArgs<DesignArtifactRun>(BsonSerializer.LookupSerializer<DesignArtifactRun>(), BsonSerializer.SerializerRegistry);
            var match = ((FilterDefinition<DesignArtifactRun>)write.Arguments[0]).Render(args);
            Assert.Equal("consumer", match["LeaseOwnerId"].AsString);
            Assert.Equal(old, match["CodeFilmRuntimeSlot"].AsString);
            Assert.Equal(parent.Id, match["ResumeFilmFromRunId"].AsString);
            Assert.True(match["CancelRequestedAt"].IsBsonNull);
            Assert.True(match["LeaseExpiresAt"].AsBsonDocument.Contains("$gt"));
            var update = ((UpdateDefinition<DesignArtifactRun>)write.Arguments[1]).Render(args);
            var slot = update["$set"]["CodeFilmRuntimeSlot"];
            Assert.Equal(claimed?.AbsoluteUri, slot.IsBsonNull ? null : slot.AsString);
        }
        else
        {
            if (scenario == "lease-lost") await Assert.ThrowsAsync<DesignArtifactRunLeaseLostException>(Transfer);
            else
            {
                await Assert.ThrowsAsync<InvalidOperationException>(Transfer);
                Assert.Empty(runs.Invocations);
            }
            Assert.Equal(old, run.CodeFilmRuntimeSlot);
        }
        Assert.Equal(old, parent.CodeFilmRuntimeSlot);
        Assert.Equal(new[] { HttpMethod.Put, HttpMethod.Get }.Take(requests), calls);
        Assert.Empty(service.Submissions);
    }

    [Theory]
    [InlineData(null, 2)]
    [InlineData("10", 10)]
    [InlineData("30", 30)]
    public void CodeFilmSlots_UseConfigurableStartupMinimum(string? minimum, int expected)
    {
        var config = Config(new() { [OpenDesignTransportResolver.CodeFilmMinimumSlotsKey] = minimum });
        OpenDesignTransportResolver.CodeFilmMinimumSlots(config).ShouldBe(expected);
    }

    [Theory]
    [InlineData("0")]
    [InlineData("31")]
    [InlineData("invalid")]
    public void CodeFilmSlots_RejectInvalidStartupMinimum(string minimum)
    {
        var config = Config(new() { [OpenDesignTransportResolver.CodeFilmMinimumSlotsKey] = minimum });
        Should.Throw<InvalidOperationException>(() => OpenDesignTransportResolver.CodeFilmMinimumSlots(config));
    }

    [Fact]
    public async Task CodeFilmSlots_ExcludeUnavailableServiceAndAdmitItAfterRecovery()
    {
        using var service = new FakeDesignService();
        var executor = BuildExecutor(service, BuildBroker().Object);
        var slot = new Uri("http://film-one:8093");
        service.OnCapabilities(() => Json(HttpStatusCode.OK, new JsonObject
        {
            ["protocol"] = "map-design-executor-v1", ["healthy"] = false,
        }));
        (await executor.ProbeCodeFilmSlotAsync(slot, CancellationToken.None)).ShouldBeFalse();

        service.OnCapabilities(() => Json(HttpStatusCode.OK, new JsonObject
        {
            ["protocol"] = "other-executor", ["healthy"] = true, ["acceptingTasks"] = true,
        }));
        (await executor.ProbeCodeFilmSlotAsync(slot, CancellationToken.None)).ShouldBeFalse();

        service.OnCapabilities(() => Json(HttpStatusCode.OK, new JsonObject
        {
            ["protocol"] = "map-design-executor-v1", ["healthy"] = true, ["acceptingTasks"] = false,
        }));
        (await executor.ProbeCodeFilmSlotAsync(slot, CancellationToken.None)).ShouldBeFalse();

        service.OnCapabilities(() => Json(HttpStatusCode.OK, new JsonObject
        {
            ["protocol"] = "map-design-executor-v1", ["healthy"] = true, ["acceptingTasks"] = true,
        }));
        (await executor.ProbeCodeFilmSlotAsync(slot, CancellationToken.None)).ShouldBeTrue();
        service.CapabilityAuthorization.ShouldBeNull();
    }

    [Fact]
    public void CodeFilmQueue_IsIsolatedFromWebDesign()
    {
        var queue = RunKinds.DesignArtifactQueue(DesignArtifactTypes.CodeFilm);
        queue.ShouldNotBe(RunKinds.DesignArtifactQueue(DesignArtifactTypes.HtmlPpt));
    }

    [Fact]
    public async Task RetainedFilm_ReadsTheOriginalBytesAndRejectsCorruption()
    {
        var film = new byte[64];
        "ftyp"u8.CopyTo(film.AsSpan(4));
        var digest = Convert.ToHexString(SHA256.HashData(film));
        var service = new FakeDesignService();
        service.OnFilmRecovery(authorization =>
        {
            authorization.ShouldBe($"Bearer {ApiKey}");
            var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(film) };
            response.Content.Headers.ContentType = new MediaTypeHeaderValue("video/mp4");
            response.Headers.Add("X-Content-Sha256", digest);
            return response;
        });
        var executor = BuildExecutor(service, BuildBroker().Object);
        (await executor.ReadRetainedFilmAsync(RunId, CancellationToken.None)).ShouldBe(film);

        film[^1] = 1;
        await Should.ThrowAsync<InvalidDataException>(() => executor.ReadRetainedFilmAsync(RunId, CancellationToken.None));
    }

    // ───────────── 执行：事件映射 ─────────────

    [Fact]
    public async Task Success_MapsServiceEventsToChunksAndSubmitsTheSameTransferAsTheCdsPath()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => Sse(
            Event(1, "status", new JsonObject { ["status"] = "creating", ["reason"] = "task_accepted", ["attempt"] = 1 }),
            Event(2, "status", new JsonObject { ["status"] = "running", ["reason"] = "open_design_running", ["elapsedSeconds"] = 3 }),
            Event(3, "text_delta", new JsonObject { ["text"] = "OpenDesign 正在修改共享工作区。" }),
            Event(4, "done", new JsonObject { ["artifactRef"] = "ref-1", ["resultSha256"] = new string('b', 64) })));
        var broker = BuildBroker();
        var executor = BuildExecutor(service, broker.Object);

        var chunks = await CollectAsync(executor, BuildRun());

        // 服务接单的第一条事件（task_accepted）就要让进度动起来，而不是等到引擎开跑。
        chunks.First().Type.ShouldBe("phase");
        chunks.ShouldContain(chunk => chunk.Type == "phase" && chunk.Progress.HasValue);
        chunks.ShouldNotContain(chunk => chunk.Type == "thinking");
        chunks.ShouldNotContain(chunk => chunk.Content == "OpenDesign 正在修改共享工作区。");
        var delta = chunks.Single(chunk => chunk.Type == "delta");
        delta.Content.ShouldBe(IndexHtml);

        var submit = service.Submissions.ShouldHaveSingleItem();
        submit.Authorization.ShouldBe($"Bearer {ApiKey}");
        submit.Body!["taskId"]!.GetValue<string>().ShouldBe(RunId);
        submit.Body["attempt"]!.GetValue<int>().ShouldBe(1);
        submit.Body["transfer"]!["transferToken"]!.GetValue<string>().ShouldBe("transfer-token");
        submit.Body["transfer"]!["inputPackageUrl"]!.GetValue<string>().ShouldBe("https://map.example/api/design-artifacts/runtime/r/workspace/input");
        submit.Body["model"]!["baseUrl"]!.GetValue<string>().ShouldBe("http://gateway/gw/v1");
        submit.Body["model"]!["apiKey"]!.GetValue<string>().ShouldBe("run-scoped-grant");
        submit.Body["model"]!["protocol"]!.GetValue<string>().ShouldBe("openai");
        submit.Body["model"]!["sourceSystem"]!.GetValue<string>().ShouldBe("map");
        submit.Body["model"]!["appCallerCode"]!.GetValue<string>().ShouldBe(AppCallerRegistry.Admin.WebHosting.GenerateHtml);
        submit.Body["model"]!["userId"]!.GetValue<string>().ShouldBe("user-1");
        submit.Body["model"]!["runId"]!.GetValue<string>().ShouldBe(RunId);
        submit.Body["envelope"]!["runId"]!.GetValue<string>().ShouldBe(RunId);
        submit.Body["envelope"]!["schemaVersion"]!.GetValue<string>().ShouldBe("map-design-artifact-command-v2");
        service.EventRequests.ShouldHaveSingleItem().Accept.ShouldContain("text/event-stream");
        // 拿到终态就不该再去取消它。
        service.CancelCalls.ShouldBe(0);
    }

    [Fact]
    public async Task ErrorEvent_FailsWithTheSharedOpenDesignFailureMessage()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => Sse(
            Event(1, "status", new JsonObject { ["status"] = "creating", ["reason"] = "task_accepted" }),
            Event(2, "error", new JsonObject
            {
                ["code"] = "design_output_quality_rejected",
                ["message"] = "quality gate rejected index.html",
                ["retryable"] = false,
                ["details"] = new JsonObject
                {
                    ["issueCodes"] = new JsonArray("mobile_navigation_unusable", "key_text_contrast_low"),
                    ["repairAttempts"] = 1,
                    ["repairBudgetExhausted"] = true,
                    ["browserQualityEvidence"] = BrowserQualityEvidence(),
                },
            })));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var error = await Should.ThrowAsync<InvalidOperationException>(() => CollectAsync(executor, BuildRun()));

        error.Message.ShouldContain("没有通过发布前的校验");
        // 远端原文不进用户读的那句话，挂在异常链里进日志（与 CDS 路径同一口径）。
        error.Message.ShouldNotContain("quality gate rejected");
        var diagnostic = error.InnerException.ShouldBeOfType<OpenDesignRemoteDiagnosticException>();
        diagnostic.RemoteCode.ShouldBe("design_output_quality_rejected");
        diagnostic.Details.ShouldNotBeNull();
        diagnostic.Details!.IssueCodes.ShouldBe(["mobile_navigation_unusable", "key_text_contrast_low"]);
        diagnostic.Details.RepairAttempts.ShouldBe(1);
        diagnostic.Details.RepairBudgetExhausted.ShouldBe(true);
        var browserEvidence = diagnostic.Details.BrowserQualityEvidence.ShouldNotBeNull();
        browserEvidence.SchemaVersion.ShouldBe("map-browser-quality-failure-evidence-v1");
        var issue = browserEvidence.Attempts.ShouldHaveSingleItem().Issues.ShouldHaveSingleItem();
        issue.Viewport.ShouldBe("mobile");
        issue.Actual["visibleLinkCount"].ShouldBe(0d);
        issue.Target.ShouldBe("visible links or a matching aria-controls toggle");
        issue.ElementSummary!.Tag.ShouldBe("nav");
        diagnostic.ToRuntimeFailure()!.BrowserQualityEvidence.ShouldNotBeNull();
        service.CancelCalls.ShouldBe(0);
    }

    [Fact]
    public void ErrorDetails_OnlyAcceptBoundedStableFields()
    {
        var issueCodes = new JsonArray();
        for (var index = 0; index < 20; index++)
            issueCodes.Add($"quality_issue_{index}");
        issueCodes.Add("quality_issue_0");
        issueCodes.Add("css</script>");
        issueCodes.Add(new string('a', 65));
        var payload = new JsonObject
        {
            ["details"] = new JsonObject
            {
                ["issueCodes"] = issueCodes,
                ["repairAttempts"] = 1001,
                ["repairBudgetExhausted"] = "true",
                ["rawHtml"] = "<style>body::before{content:'secret'}</style>",
                ["provider"] = "private-provider",
            },
        }.ToJsonString();

        var details = OpenDesignEventTranslator.ReadFailureDetails(payload);

        details.ShouldNotBeNull();
        details!.IssueCodes.Count.ShouldBe(16);
        details.IssueCodes.ShouldAllBe(code => code.StartsWith("quality_issue_", StringComparison.Ordinal));
        details.RepairAttempts.ShouldBeNull();
        details.RepairBudgetExhausted.ShouldBeNull();
        OpenDesignEventTranslator.ReadPayloadStableToken(
            "{\"code\":\"design_output_quality_rejected<script>\"}", "code").ShouldBeNull();

        var noMessage = OpenDesignEventTranslator.RemoteFailure(
            "{\"code\":\"design_output_quality_rejected\",\"details\":{" +
            "\"issueCodes\":[\"css_generated_text\"],\"repairAttempts\":1," +
            "\"repairBudgetExhausted\":true}}");
        var diagnostic = noMessage.InnerException.ShouldBeOfType<OpenDesignRemoteDiagnosticException>();
        diagnostic.RemoteCode.ShouldBe("design_output_quality_rejected");
        diagnostic.Details!.IssueCodes.ShouldBe(["css_generated_text"]);
    }

    [Fact]
    public void BrowserQualityDetails_RejectUnboundedOrUntrustedMeasurements()
    {
        var evidence = BrowserQualityEvidence();
        evidence["rawHtml"] = "<main>must not cross boundary</main>";
        var issue = evidence["attempts"]!.AsArray()[0]!["issues"]!.AsArray()[0]!.AsObject();
        issue["actual"]!["nested"] = new JsonObject { ["secret"] = "not primitive" };
        var payload = new JsonObject { ["details"] = new JsonObject { ["browserQualityEvidence"] = evidence } };

        var details = OpenDesignEventTranslator.ReadFailureDetails(payload.ToJsonString());

        details.ShouldBeNull();
    }

    private static JsonObject BrowserQualityEvidence() => new()
    {
        ["schemaVersion"] = "map-browser-quality-failure-evidence-v1",
        ["ruleVersion"] = "browser-hard-gate-v1",
        ["heuristicVersion"] = "browser-aesthetic-heuristic-v1",
        ["repairAttempts"] = 1,
        ["repairBudgetExhausted"] = true,
        ["attempts"] = new JsonArray
        {
            new JsonObject
            {
                ["repairAttempt"] = 1,
                ["hardPassed"] = false,
                ["score"] = 6,
                ["issues"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["issueCode"] = "mobile_navigation_unusable",
                        ["viewport"] = "mobile",
                        ["actual"] = new JsonObject { ["visibleLinkCount"] = 0, ["hasVisibleToggle"] = false },
                        ["target"] = "visible links or a matching aria-controls toggle",
                        ["elementSummary"] = new JsonObject
                        {
                            ["tag"] = "nav",
                            ["id"] = "mobile-nav",
                            ["role"] = "navigation",
                            ["label"] = "Main navigation",
                        },
                    },
                },
            },
        },
    };

    [Fact]
    public async Task UsageObservationFailure_StillRevokesTheRunScopedGrant()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => Sse(Event(1, "done", new JsonObject { ["artifactRef"] = "ref-1" })));
        var grants = new Mock<IDesignArtifactGatewayGrantService>(MockBehavior.Strict);
        grants.SetupSequence(x => x.ObserveAsync("grant-id", It.IsAny<DesignArtifactRun>(), CancellationToken.None))
            .ReturnsAsync(new DesignArtifactGatewayGrantUsage(0, null, null))
            .ThrowsAsync(new InvalidOperationException("synthetic observation failure"));
        grants.Setup(x => x.RevokeAsync("grant-id", CancellationToken.None)).Returns(Task.CompletedTask);
        var executor = BuildExecutor(service, BuildBroker().Object, gatewayGrants: grants.Object);

        var chunks = await CollectAsync(executor, BuildRun());

        chunks.ShouldContain(chunk => chunk.Type == "delta");
        grants.Verify(x => x.ObserveAsync("grant-id", It.IsAny<DesignArtifactRun>(), CancellationToken.None), Times.Exactly(2));
        grants.Verify(x => x.RevokeAsync("grant-id", CancellationToken.None), Times.Once);
    }

    [Fact]
    public async Task EveryBoundedStatusStage_RefreshesTheExistingGrantUsageWithoutChangingTheRunContract()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => Sse(
            Event(1, "status", new JsonObject { ["status"] = "running", ["reason"] = "open_design_running" }),
            Event(2, "status", new JsonObject { ["status"] = "running", ["reason"] = "workspace_collecting" }),
            Event(3, "done", new JsonObject { ["artifactRef"] = "ref-1" })));
        var grants = new Mock<IDesignArtifactGatewayGrantService>(MockBehavior.Strict);
        grants.SetupSequence(x => x.ObserveAsync("grant-id", It.IsAny<DesignArtifactRun>(), CancellationToken.None))
            .ReturnsAsync(new DesignArtifactGatewayGrantUsage(1, "model-1", "platform-1"))
            .ReturnsAsync(new DesignArtifactGatewayGrantUsage(18, "model-1", "platform-1"))
            .ReturnsAsync(new DesignArtifactGatewayGrantUsage(33, "model-1", "platform-1"))
            .ReturnsAsync(new DesignArtifactGatewayGrantUsage(33, "model-1", "platform-1"));
        grants.Setup(x => x.RevokeAsync("grant-id", CancellationToken.None)).Returns(Task.CompletedTask);
        var executor = BuildExecutor(service, BuildBroker().Object, gatewayGrants: grants.Object);

        var chunks = await CollectAsync(executor, BuildRun());

        chunks.ShouldContain(chunk => chunk.Type == "phase");
        chunks.ShouldContain(chunk => chunk.Type == "delta");
        grants.Verify(x => x.ObserveAsync("grant-id", It.IsAny<DesignArtifactRun>(), CancellationToken.None), Times.Exactly(4));
        grants.Verify(x => x.RevokeAsync("grant-id", CancellationToken.None), Times.Once);
    }

    [Fact]
    public async Task StatusUsageObservationFailure_DoesNotTurnTheExistingWebPageRunIntoAnExecutionFailure()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => Sse(
            Event(1, "status", new JsonObject { ["status"] = "running", ["reason"] = "workspace_collecting" }),
            Event(2, "done", new JsonObject { ["artifactRef"] = "ref-1" })));
        var grants = new Mock<IDesignArtifactGatewayGrantService>(MockBehavior.Strict);
        grants.SetupSequence(x => x.ObserveAsync("grant-id", It.IsAny<DesignArtifactRun>(), CancellationToken.None))
            .ThrowsAsync(new InvalidOperationException("synthetic status observation failure"))
            .ReturnsAsync(new DesignArtifactGatewayGrantUsage(3, "model-1", "platform-1"))
            .ThrowsAsync(new InvalidOperationException("synthetic final observation failure"));
        grants.Setup(x => x.RevokeAsync("grant-id", CancellationToken.None)).Returns(Task.CompletedTask);
        var executor = BuildExecutor(service, BuildBroker().Object, gatewayGrants: grants.Object);
        var run = BuildRun();

        var chunks = await CollectAsync(executor, run);

        run.ArtifactType.ShouldBe(DesignArtifactTypes.WebPage);
        chunks.ShouldContain(chunk => chunk.Type == "phase");
        chunks.ShouldContain(chunk => chunk.Type == "delta");
        chunks.ShouldNotContain(chunk => chunk.Type == "error");
        grants.Verify(x => x.ObserveAsync("grant-id", It.IsAny<DesignArtifactRun>(), CancellationToken.None), Times.Exactly(3));
        grants.Verify(x => x.RevokeAsync("grant-id", CancellationToken.None), Times.Once);
    }

    [Fact]
    public async Task ExecutorBusy_ShowsAQueueLineWaitsTheAdvisedSecondsAndResubmitsTheSameAttempt()
    {
        var service = new FakeDesignService();
        var submissions = 0;
        service.OnSubmit(_ => ++submissions == 1
            ? Json((HttpStatusCode)409, new JsonObject
            {
                ["error"] = new JsonObject
                {
                    ["code"] = "executor_busy",
                    ["message"] = "本服务正在执行另一个设计任务",
                    ["retryable"] = true,
                    ["details"] = new JsonObject { ["code"] = "executor_busy", ["slot"] = "running" },
                },
                ["retryAfterSeconds"] = 15,
            })
            : Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => Sse(Event(1, "done", new JsonObject { ["artifactRef"] = "ref-1" })));
        var delays = new List<TimeSpan>();
        var executor = BuildExecutor(service, BuildBroker().Object, delays);

        var chunks = await CollectAsync(executor, BuildRun());

        var queueLine = chunks.First(chunk => chunk.Type == "phase");
        queueLine.Content.ShouldContain("设计执行服务正在处理另一个任务，约 15 秒后重试");
        queueLine.Progress.ShouldNotBeNull("排队提示也要带进度，worker 才会把它写成可见阶段");
        delays.ShouldContain(TimeSpan.FromSeconds(15));
        service.Submissions.Count.ShouldBe(2);
        service.Submissions[1].Body!["attempt"]!.GetValue<int>().ShouldBe(1);
        service.Submissions[1].Body!.ToJsonString().ShouldBe(service.Submissions[0].Body!.ToJsonString());
        chunks.ShouldContain(chunk => chunk.Type == "delta");
    }

    [Fact]
    public async Task StreamDisconnect_ResumesFromTheLastSeenSequence()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        var opens = 0;
        service.OnEvents(_ => ++opens == 1
            // 第一条连接送了两条事件就断了，没有终态。
            ? Sse(
                Event(1, "status", new JsonObject { ["status"] = "creating", ["reason"] = "task_accepted" }),
                Event(2, "text_delta", new JsonObject { ["text"] = "第一段" }))
            : Sse(
                Event(3, "text_delta", new JsonObject { ["text"] = "第二段" }),
                Event(4, "done", new JsonObject { ["artifactRef"] = "ref-1" })));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var chunks = await CollectAsync(executor, BuildRun());

        service.EventRequests.Count.ShouldBe(2);
        service.EventRequests[0].AfterSeq.ShouldBe("0");
        service.EventRequests[1].AfterSeq.ShouldBe("2");
        chunks.ShouldNotContain(chunk => chunk.Type == "thinking");
        chunks.ShouldNotContain(chunk => chunk.Content == "第一段" || chunk.Content == "第二段");
        chunks.ShouldContain(chunk => chunk.Type == "delta");
    }

    [Fact]
    public async Task EventsFromAnEarlierAttemptAreIgnored()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.OK, new JsonObject { ["task"] = TaskView("running"), ["replayed"] = true }));
        service.OnEvents(_ => Sse(
            Event(1, "error", new JsonObject { ["code"] = "open_design_engine_exited", ["message"] = "old" }, attempt: 0),
            Event(2, "done", new JsonObject { ["artifactRef"] = "ref-1" })));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var chunks = await CollectAsync(executor, BuildRun());

        chunks.ShouldContain(chunk => chunk.Type == "delta");
    }

    [Fact]
    public async Task MapCancellation_AsksTheServiceToCancelTheTask()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContent(new FirstThenHangStream(Encoding.UTF8.GetBytes(Event(1, "status",
                new JsonObject
                {
                    ["status"] = "running",
                    ["reason"] = "open_design_running",
                    ["elapsedSeconds"] = 3,
                })))),
        });
        var executor = BuildExecutor(service, BuildBroker().Object);
        using var cts = new CancellationTokenSource();

        await Should.ThrowAsync<OperationCanceledException>(async () =>
        {
            await foreach (var chunk in executor.ExecuteAsync(BuildRun(), null, cts.Token))
            {
                if (chunk.Type == "phase") cts.Cancel();
            }
        });

        service.CancelCalls.ShouldBe(1);
        service.CancelAuthorization.ShouldBe($"Bearer {ApiKey}");
    }

    [Fact]
    public async Task CancellationWhileSubmissionIsInFlight_StillAsksTheServiceToCancel()
    {
        // 服务已经收到提交（可能已接单），MAP 却在拿到 202 之前被取消：
        // 不发取消，服务唯一的执行位就会被一个已被放弃的任务白占到超时。
        var service = new FakeDesignService();
        using var cts = new CancellationTokenSource();
        service.OnSubmit(_ =>
        {
            cts.Cancel();
            throw new TaskCanceledException("MAP 在提交响应到达前被取消");
        });
        var executor = BuildExecutor(service, BuildBroker().Object);

        await Should.ThrowAsync<OperationCanceledException>(async () =>
        {
            await foreach (var _ in executor.ExecuteAsync(BuildRun(), null, cts.Token)) { }
        });

        service.Submissions.Count.ShouldBe(1);
        service.CancelCalls.ShouldBe(1);
        service.CancelAuthorization.ShouldBe($"Bearer {ApiKey}");
    }

    [Fact]
    public async Task Unauthorized_FailsWithExternalCauseFirstAndNeverFallsBackToCds()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Unauthorized, new JsonObject
        {
            ["error"] = new JsonObject { ["code"] = "unauthorized", ["message"] = "调用方（MAP）没有带正确的密钥", ["retryable"] = false },
        }));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var error = await Should.ThrowAsync<InvalidOperationException>(() => CollectAsync(executor, BuildRun()));

        // 用户读的那句只有外因、影响与下一步（worker 会把 Message 原样存成任务的用户可见错误）；
        // 传输面、HTTP 状态、协议码、服务原文、内部地址全部挂在异常链上进日志。
        error.Message.ShouldStartWith("网页生成失败：设计执行服务拒绝了 MAP 的内部调用凭据");
        error.Message.ShouldContain("下一步");
        AssertNoTransportDiagnostics(error.Message);
        var diagnostic = error.InnerException.ShouldBeOfType<OpenDesignRemoteDiagnosticException>();
        diagnostic.RemoteCode.ShouldBe("unauthorized");
        diagnostic.Diagnostic.ShouldContain("transport=service");
        diagnostic.Diagnostic.ShouldContain("status=401");
        diagnostic.Diagnostic.ShouldContain(BaseUrl.TrimEnd('/'));
        service.EventRequests.ShouldBeEmpty();
    }

    [Fact]
    public async Task ServiceRejectsWhenTransportConfigurationIsIncomplete()
    {
        var service = new FakeDesignService();
        var executor = BuildExecutor(service, BuildBroker().Object, configuration: new Dictionary<string, string?>
        {
            [OpenDesignTransportResolver.TransportKey] = "service",
            [OpenDesignTransportResolver.BaseUrlKey] = BaseUrl,
        });

        var error = await Should.ThrowAsync<InvalidOperationException>(() => CollectAsync(executor, BuildRun()));

        error.Message.ShouldStartWith("网页生成失败：OpenDesign 直连设计执行服务所需的部署配置不完整");
        AssertNoTransportDiagnostics(error.Message);
        error.Message.ShouldNotContain(OpenDesignTransportResolver.ApiKeyKey);
        error.InnerException.ShouldBeOfType<OpenDesignRemoteDiagnosticException>()
            .Diagnostic.ShouldContain(OpenDesignTransportResolver.ApiKeyKey);
        service.Submissions.ShouldBeEmpty();
    }

    [Fact]
    public async Task ConnectionLostDuringSubmission_ResubmitsTheSameTaskInsteadOfFailing()
    {
        // 请求可能已经到了服务、只是响应丢了：同一 taskId / attempt / 内容重交是幂等的，应当重试而不是判失败。
        var service = new FakeDesignService();
        var submissions = 0;
        service.OnSubmit(_ =>
        {
            submissions++;
            if (submissions == 1) throw new HttpRequestException("connection reset by peer");
            return Json(HttpStatusCode.OK, new JsonObject { ["task"] = TaskView("running"), ["replayed"] = true });
        });
        service.OnEvents(_ => Sse(Event(1, "done", new JsonObject { ["artifactRef"] = "ref" })));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var chunks = await CollectAsync(executor, BuildRun());

        service.Submissions.Count.ShouldBe(2);
        service.Submissions[1].Body!.ToJsonString().ShouldBe(service.Submissions[0].Body!.ToJsonString());
        chunks.ShouldContain(chunk => chunk.Type == "phase" && chunk.Content!.Contains("连接在提交时中断"));
        chunks.ShouldContain(chunk => chunk.Type == "delta");
        service.CancelCalls.ShouldBe(0);
    }

    [Fact]
    public async Task ServiceStaysUnreachable_FailsWithoutLeakingTransportDetails()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => throw new HttpRequestException("connection refused"));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var error = await Should.ThrowAsync<InvalidOperationException>(() => CollectAsync(executor, BuildRun()));

        error.Message.ShouldStartWith("网页生成失败：设计执行服务在");
        AssertNoTransportDiagnostics(error.Message);
        error.InnerException.ShouldBeOfType<OpenDesignRemoteDiagnosticException>()
            .RemoteCode.ShouldBe("submit_connection_lost");
        service.Submissions.Count.ShouldBeGreaterThan(1);
    }

    private static void AssertNoTransportDiagnostics(string message)
    {
        foreach (var leaked in new[] { "transport=", "status=", "技术细节", "HTTP ", "http://", "https://", "design-opendesign", "DesignRuntime:" })
            message.ShouldNotContain(leaked);
    }

    // ───────────── 传输开关 ─────────────

    [Fact]
    public void Transport_BothAddressAndKeyConfigured_DefaultsToService()
    {
        var resolution = OpenDesignTransportResolver.Resolve(Config(new()
        {
            [OpenDesignTransportResolver.BaseUrlKey] = BaseUrl,
            [OpenDesignTransportResolver.ApiKeyKey] = ApiKey,
        }));

        resolution.Transport.ShouldBe(OpenDesignTransport.Service);
        resolution.Problem.ShouldBeNull();
        resolution.BaseUrl!.ToString().ShouldStartWith(BaseUrl);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("${DESIGN_RUNTIME_API_KEY}")] // 部署平台没替换掉的占位符等于没配
    public void Transport_MissingKey_DefaultsToCdsSession(string? apiKey)
    {
        var resolution = OpenDesignTransportResolver.Resolve(Config(new()
        {
            [OpenDesignTransportResolver.BaseUrlKey] = BaseUrl,
            [OpenDesignTransportResolver.ApiKeyKey] = apiKey,
        }));

        resolution.Transport.ShouldBe(OpenDesignTransport.CdsSession);
        resolution.Problem.ShouldBeNull();
    }

    [Fact]
    public void Transport_ExplicitCdsSessionWinsEvenWhenServiceIsConfigured()
    {
        var resolution = OpenDesignTransportResolver.Resolve(Config(new()
        {
            [OpenDesignTransportResolver.TransportKey] = "cds-session",
            [OpenDesignTransportResolver.BaseUrlKey] = BaseUrl,
            [OpenDesignTransportResolver.ApiKeyKey] = ApiKey,
        }));

        resolution.Transport.ShouldBe(OpenDesignTransport.CdsSession);
    }

    [Theory]
    [InlineData("service")]
    [InlineData("grpc")]
    public void Transport_ExplicitServiceOrUnknownValueNeverSilentlyFallsBack(string transport)
    {
        var resolution = OpenDesignTransportResolver.Resolve(Config(new()
        {
            [OpenDesignTransportResolver.TransportKey] = transport,
        }));

        resolution.Transport.ShouldBe(OpenDesignTransport.Service);
        resolution.Problem.ShouldNotBeNull();
    }

    [Theory]
    [InlineData(true, typeof(OpenDesignServiceArtifactExecutor))]
    [InlineData(false, typeof(OpenDesignRemoteArtifactExecutor))]
    public void Transport_DiRegistersExactlyTheSelectedExecutorAsOpenDesign(bool serviceConfigured, Type expected)
    {
        var settings = new Dictionary<string, string?>
        {
            [OpenDesignTransportResolver.BaseUrlKey] = BaseUrl,
            [OpenDesignTransportResolver.ApiKeyKey] = serviceConfigured ? ApiKey : null,
        };
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton<IConfiguration>(Config(settings));
        services.AddSingleton(Mock.Of<IInfraConnectionService>());
        services.AddSingleton(Mock.Of<IInfraAgentSessionService>());
        services.AddSingleton(Mock.Of<IDesignArtifactWorkspaceBroker>());
        services.AddSingleton(Mock.Of<IDesignArtifactGatewayGrantService>());
        services.AddOpenDesignExecutors();
        using var provider = services.BuildServiceProvider();
        using var scope = provider.CreateScope();

        var executors = scope.ServiceProvider.GetServices<IDesignArtifactExecutor>().ToList();
        var probes = scope.ServiceProvider.GetServices<IDesignArtifactProviderProbe>().ToList();

        var executor = executors.ShouldHaveSingleItem().ShouldBeOfType<OpenDesignSelectedExecutor>();
        executor.Runtime.ShouldBe(DesignArtifactRuntimes.OpenDesign);
        executor.Selected.ShouldBeOfType(expected);
        probes.ShouldHaveSingleItem().ShouldBeOfType<OpenDesignSelectedExecutor>().Selected.ShouldBeOfType(expected);
    }

    // ───────────── 能力探针 ─────────────

    [Fact]
    public void Probe_HealthyButBusyStaysEnabled()
    {
        var result = OpenDesignServiceArtifactExecutor.MapCapabilities(
            """{"protocol":"map-design-executor-v1","healthy":true,"busy":true,"acceptingTasks":false,"state":"running","reason":null,"conditions":[]}""",
            new Uri(BaseUrl)).Result;

        result.Enabled.ShouldBeTrue();
        result.Healthy.ShouldBeTrue();
        result.Reason.ShouldBeNull();
    }

    [Fact]
    public void Probe_UnhealthyIsDisabled_UserSeesPlainReason_DiagnosticKeepsTheServicesOwn()
    {
        var verdict = OpenDesignServiceArtifactExecutor.MapCapabilities(
            """{"protocol":"map-design-executor-v1","healthy":false,"busy":false,"acceptingTasks":false,"state":"blocked","reason":{"code":"workspace_reset_failed","message":"本服务在上一个任务结束后清空工作目录失败"}}""",
            new Uri(BaseUrl));

        var result = verdict.Result;
        result.Enabled.ShouldBeFalse();
        result.Configured.ShouldBeTrue();
        // 能力原因经公开接口交给普通用户：只说结果与下一步，服务原文、错误码与内部地址只进日志。
        result.Reason!.ShouldStartWith("设计执行服务自报暂不可用");
        AssertNoTransportDiagnostics(result.Reason);
        result.Reason.ShouldNotContain("workspace_reset_failed");
        verdict.Diagnostic!.ShouldContain("workspace_reset_failed");
        verdict.Diagnostic!.ShouldContain("本服务在上一个任务结束后清空工作目录失败");
    }

    [Fact]
    public void Probe_WrongProtocolIsDisabled()
    {
        var verdict = OpenDesignServiceArtifactExecutor.MapCapabilities(
            """{"protocol":"map-design-executor-v2","healthy":true}""",
            new Uri(BaseUrl));

        verdict.Result.Enabled.ShouldBeFalse();
        verdict.Result.Reason!.ShouldContain("版本不一致");
        AssertNoTransportDiagnostics(verdict.Result.Reason!);
        verdict.Result.Reason.ShouldNotContain("map-design-executor");
        verdict.Diagnostic!.ShouldContain("map-design-executor-v2");
    }

    [Fact]
    public async Task Probe_CallsCapabilitiesAnonymouslyAndMapsTheAnswer()
    {
        var service = new FakeDesignService();
        service.OnCapabilities(() => Json(HttpStatusCode.OK, new JsonObject
        {
            ["protocol"] = "map-design-executor-v1",
            ["healthy"] = true,
            ["busy"] = false,
            ["acceptingTasks"] = true,
        }));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var result = await executor.ProbeAsync("user-1", CancellationToken.None);

        result.Enabled.ShouldBeTrue();
        service.CapabilityAuthorization.ShouldBeNull("查能力是匿名接口，探针不该带密钥");
    }

    [Fact]
    public async Task Probe_MissingConfigurationIsNotConfigured()
    {
        var executor = BuildExecutor(new FakeDesignService(), BuildBroker().Object, configuration: new Dictionary<string, string?>
        {
            [OpenDesignTransportResolver.TransportKey] = "service",
        });

        var result = await executor.ProbeAsync("user-1", CancellationToken.None);

        result.Configured.ShouldBeFalse();
        result.Enabled.ShouldBeFalse();
        result.Reason!.ShouldContain("部署配置不完整");
        AssertNoTransportDiagnostics(result.Reason!);
    }

    [Fact]
    public async Task Probe_NonSuccessCapabilitiesDoesNotLeakStatusOrAddress()
    {
        var service = new FakeDesignService();
        service.OnCapabilities(() => new HttpResponseMessage(HttpStatusCode.BadGateway));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var result = await executor.ProbeAsync("user-1", CancellationToken.None);

        result.Enabled.ShouldBeFalse();
        result.Reason!.ShouldStartWith("设计执行服务暂时回报不了自身状态");
        AssertNoTransportDiagnostics(result.Reason);
        result.Reason.ShouldNotContain("502");
    }

    [Fact]
    public async Task RetryableServerError_IsResubmittedInsteadOfFailingTheRun()
    {
        // 服务顶层处理器兜底返回 500 + retryable: true：同一任务幂等重交，而不是当场判失败。
        var service = new FakeDesignService();
        var submissions = 0;
        service.OnSubmit(_ => ++submissions == 1
            ? Json(HttpStatusCode.InternalServerError, new JsonObject
            {
                ["error"] = new JsonObject { ["code"] = "internal_error", ["message"] = "unexpected", ["retryable"] = true },
            })
            : Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => Sse(Event(1, "done", new JsonObject { ["artifactRef"] = "ref" })));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var chunks = await CollectAsync(executor, BuildRun());

        service.Submissions.Count.ShouldBe(2);
        chunks.ShouldContain(chunk => chunk.Type == "phase" && chunk.Content!.Contains("暂时不能接单"));
        chunks.ShouldContain(chunk => chunk.Type == "delta");
    }

    [Fact]
    public async Task NonRetryableServerError_StillFailsWithoutLeakingDetails()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.InternalServerError, new JsonObject
        {
            ["error"] = new JsonObject { ["code"] = "internal_error", ["message"] = "boom", ["retryable"] = false },
        }));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var error = await Should.ThrowAsync<InvalidOperationException>(() => CollectAsync(executor, BuildRun()));

        service.Submissions.Count.ShouldBe(1);
        AssertNoTransportDiagnostics(error.Message);
    }

    [Fact]
    public async Task BareProxyBadGatewayOnSubmission_IsResubmittedInsteadOfFailing()
    {
        // 代理层返回不带服务错误体的 502：请求可能已经到了服务，同一任务幂等重交，不判失败。
        var service = new FakeDesignService();
        var submissions = 0;
        service.OnSubmit(_ => ++submissions == 1
            ? new HttpResponseMessage(HttpStatusCode.BadGateway) { Content = new StringContent("<html>502 Bad Gateway</html>") }
            : Json(HttpStatusCode.OK, new JsonObject { ["task"] = TaskView("running"), ["replayed"] = true }));
        service.OnEvents(_ => Sse(Event(1, "done", new JsonObject { ["artifactRef"] = "ref" })));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var chunks = await CollectAsync(executor, BuildRun());

        service.Submissions.Count.ShouldBe(2);
        service.Submissions[1].Body!.ToJsonString().ShouldBe(service.Submissions[0].Body!.ToJsonString());
        chunks.ShouldContain(chunk => chunk.Type == "delta");
        service.CancelCalls.ShouldBe(0);
    }

    [Theory]
    [InlineData(502, null, true)]
    [InlineData(503, null, true)]
    [InlineData(504, null, true)]
    [InlineData(500, true, true)]
    [InlineData(503, true, true)]
    [InlineData(500, false, false)]
    [InlineData(503, false, false)]
    [InlineData(409, null, false)]
    [InlineData(401, true, false)]
    public void TransientServerFailure_IsOnePredicateForSubmissionAndEvents(int status, bool? retryable, bool expected)
    {
        JsonObject? error = retryable is null ? null : new JsonObject { ["code"] = "x", ["retryable"] = retryable };
        OpenDesignServiceArtifactExecutor.IsTransientServerFailure(status, error).ShouldBe(expected);
    }

    [Fact]
    public async Task ProxyUnavailableWhileReopeningEvents_ResumesInsteadOfFailing()
    {
        // 任务已接下、事件流断开后，重连恰好撞上代理层的 503（没有服务的错误体）：应当续读，而不是判失败并取消在跑的任务。
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        var opens = 0;
        service.OnEvents(_ => ++opens switch
        {
            1 => Sse(Event(1, "text_delta", new JsonObject { ["text"] = "第一段" })),
            2 => new HttpResponseMessage(HttpStatusCode.ServiceUnavailable) { Content = new StringContent("upstream unavailable") },
            _ => Sse(Event(2, "done", new JsonObject { ["artifactRef"] = "ref" })),
        });
        var executor = BuildExecutor(service, BuildBroker().Object);

        var chunks = await CollectAsync(executor, BuildRun());

        service.EventRequests.Count.ShouldBe(3);
        service.EventRequests[2].AfterSeq.ShouldBe("1");
        chunks.ShouldContain(chunk => chunk.Type == "delta");
        service.CancelCalls.ShouldBe(0);
    }

    [Fact]
    public async Task ServiceDeclaresNonRetryable503OnEvents_FailsWithoutRetrying()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => Json(HttpStatusCode.ServiceUnavailable, new JsonObject
        {
            ["error"] = new JsonObject { ["code"] = "api_key_not_configured", ["message"] = "not configured", ["retryable"] = false },
        }));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var error = await Should.ThrowAsync<InvalidOperationException>(() => CollectAsync(executor, BuildRun()));

        service.EventRequests.Count.ShouldBe(1);
        AssertNoTransportDiagnostics(error.Message);
    }

    // ───────────── 执行方丢失任务（#135） ─────────────

    /// <summary>
    /// 设计执行服务在任务进行中重启（分支重新部署会同时替换它），进程内存里的任务随之消失：
    /// 续读事件拿到 404 task_not_found。这不是断线，续读多少次都不会回来——必须当场判失败、
    /// 给出人话原因，而不是按「连接中断」一直重连、让界面永远停在「任务仍在继续」。
    /// </summary>
    [Fact]
    public async Task ServiceLostTheTask_TaskNotFoundOnResume_FailsAtOnceWithAReadableReason()
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(afterSeq => afterSeq == "0"
            // 第一条连接：看到任务在跑，然后连接被部署切断、没有终态。
            ? Sse(Event(1, "status", new JsonObject { ["status"] = "running", ["reason"] = "open_design_running" }))
            // 重连时服务已是新进程，任务记录只在旧进程内存里。
            : Json(HttpStatusCode.NotFound, new JsonObject
            {
                ["error"] = new JsonObject { ["code"] = "task_not_found", ["message"] = "task not found" },
            }));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var error = await Should.ThrowAsync<InvalidOperationException>(() => CollectAsync(executor, BuildRun()));

        error.Message.ShouldContain("查不到这次任务");
        error.Message.ShouldContain("重新发起");
        AssertNoTransportDiagnostics(error.Message);
        (error.InnerException as OpenDesignRemoteDiagnosticException)?.RemoteCode.ShouldBe("task_not_found");
        // 只续读了一次就判定，不按断线反复重连。
        service.EventRequests.Count.ShouldBe(2);
        service.EventRequests[1].AfterSeq.ShouldBe("1");
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task LostCodeFilmEventStream_UsesOnlyTheCommittedFilm(bool committed)
    {
        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => Json(HttpStatusCode.NotFound, new JsonObject
        {
            ["error"] = new JsonObject { ["code"] = "task_not_found", ["message"] = "task not found" },
        }));
        var run = BuildRun();
        run.ArtifactType = DesignArtifactTypes.CodeFilm;
        var broker = BuildBroker();
        var film = new DesignWorkspaceFile("film.mp4", "", new string('a', 64), 128, "video/mp4");
        if (committed)
            broker.Setup(x => x.ReadResultAsync(run.Id, It.IsAny<CancellationToken>()))
                .ReturnsAsync(new ParsedDesignWorkspaceResult("", [film]));
        else
            broker.Setup(x => x.ReadResultAsync(run.Id, It.IsAny<CancellationToken>()))
                .ThrowsAsync(new InvalidOperationException("no result"));
        var executor = BuildExecutor(service, broker.Object);

        if (committed)
        {
            var chunks = await CollectAsync(executor, run);
            chunks.Single(chunk => chunk.Type == "delta").VerifiedFiles!.Single().ShouldBe(film);
        }
        else
        {
            await Should.ThrowAsync<InvalidOperationException>(() => CollectAsync(executor, run));
        }
        service.Submissions.Count.ShouldBe(1);
        broker.Verify(x => x.ReadResultAsync(run.Id, It.IsAny<CancellationToken>()), Times.Once);
    }

    /// <summary>
    /// 同一件事走 worker 真实的 ProcessAsync：执行方丢了任务之后，任务记录在这一轮里就收敛为「失败」
    /// 并带着给用户看的原因，实时流也推出 error 终态——查询接口不会再一直说「在跑」。
    /// </summary>
    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task ServiceLostTheTask_WorkerSettlesTheRunAsFailedWithTheReason()
    {
        await using var fixture = await RunMongoFixture.CreateAsync("design_task_not_found");
        var run = BuildRun();
        run.Status = RunStatuses.Queued;
        run.Progress = 2;
        run.DeploymentSlug = DeploymentScope.Current;
        await fixture.Db.DesignArtifactRuns.InsertOneAsync(run);

        var service = new FakeDesignService();
        service.OnSubmit(_ => Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") }));
        service.OnEvents(_ => Json(HttpStatusCode.NotFound, new JsonObject
        {
            ["error"] = new JsonObject { ["code"] = "task_not_found", ["message"] = "task not found" },
        }));
        var services = new ServiceCollection();
        services.AddSingleton(fixture.Db);
        services.AddSingleton(Mock.Of<IHostedSiteService>());
        services.AddSingleton(Mock.Of<IHostedSiteRevisionService>());
        services.AddSingleton(Mock.Of<IWebPageDesignArtifactLifecycleAdapter>());
        services.AddSingleton(Mock.Of<IDesignArtifactLifecycleService>());
        services.AddSingleton(Mock.Of<IDesignKnowledgeSnapshotResolver>());
        services.AddSingleton(Mock.Of<IActivityActionRecorder>());
        services.AddSingleton<IDesignArtifactExecutor>(BuildExecutor(service, BuildBroker().Object));
        using var provider = services.BuildServiceProvider();
        var events = new InMemoryRunEventStore();
        using var worker = new HostedSiteEditRunWorker(
            provider.GetRequiredService<IServiceScopeFactory>(),
            Mock.Of<IRunQueue>(),
            events,
            NullLogger<HostedSiteEditRunWorker>.Instance);

        await worker.ProcessAsync(run.Id, CancellationToken.None);

        var settled = await fixture.Db.DesignArtifactRuns.Find(item => item.Id == run.Id).SingleAsync();
        settled.Status.ShouldBe(RunStatuses.Error);
        settled.Error.ShouldNotBeNull();
        settled.Error.ShouldContain("查不到这次任务");
        settled.LeaseExpiresAt.ShouldBeNull();
        var terminal = (await events.GetEventsAsync(RunKinds.DesignArtifact, run.Id, 0, 100, CancellationToken.None))
            .Last();
        terminal.EventName.ShouldBe("error");
    }

    [Fact]
    public async Task LongBusyPeriod_DoesNotCountAgainstTheUnavailableWindow()
    {
        // 先短暂不可用，随后服务恢复但一直忙了三分多钟，最后又断一次：这次断开只算一次，不能按「两分钟没恢复」判失败。
        var service = new FakeDesignService();
        var submissions = 0;
        service.OnSubmit(_ =>
        {
            submissions++;
            if (submissions == 1 || submissions == 16) throw new HttpRequestException("connection reset by peer");
            if (submissions < 16)
                return Json((HttpStatusCode)409, new JsonObject
                {
                    ["error"] = new JsonObject
                    {
                        ["code"] = "executor_busy",
                        ["message"] = "busy",
                        ["retryable"] = true,
                        ["details"] = new JsonObject { ["code"] = "executor_busy", ["slot"] = "running" },
                    },
                    ["retryAfterSeconds"] = 15,
                });
            return Json(HttpStatusCode.Accepted, new JsonObject { ["task"] = TaskView("running") });
        });
        service.OnEvents(_ => Sse(Event(1, "done", new JsonObject { ["artifactRef"] = "ref" })));
        var executor = BuildExecutor(service, BuildBroker().Object);

        var chunks = await CollectAsync(executor, BuildRun());

        service.Submissions.Count.ShouldBe(17);
        chunks.ShouldContain(chunk => chunk.Type == "delta");
    }

    // ───────────── 夹具 ─────────────

    private static IConfiguration Config(Dictionary<string, string?> values) =>
        new ConfigurationBuilder().AddInMemoryCollection(values).Build();

    private static OpenDesignServiceArtifactExecutor BuildExecutor(
        FakeDesignService service,
        IDesignArtifactWorkspaceBroker broker,
        List<TimeSpan>? delays = null,
        Dictionary<string, string?>? configuration = null,
        IDesignArtifactGatewayGrantService? gatewayGrants = null)
    {
        // 假时钟：每次「等待」立即返回并把时钟往前推，排队 / 不可用的截止时间按它算，
        // 用例既不真等、也不会在真实时间里空转到上限。
        var now = DateTime.UtcNow;
        var grants = new Mock<IDesignArtifactGatewayGrantService>();
        grants.Setup(x => x.ObserveAsync(It.IsAny<string>(), It.IsAny<DesignArtifactRun>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new DesignArtifactGatewayGrantUsage(0, null, null));
        grants.Setup(x => x.RevokeAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);
        return new(
            new SingleClientFactory(service),
            broker,
            gatewayGrants ?? grants.Object,
            Config(configuration ?? new Dictionary<string, string?>
            {
                [OpenDesignTransportResolver.BaseUrlKey] = BaseUrl,
                [OpenDesignTransportResolver.ApiKeyKey] = ApiKey,
            }),
            NullLogger<OpenDesignServiceArtifactExecutor>.Instance)
        {
            Delay = (wait, ct) =>
            {
                delays?.Add(wait);
                ct.ThrowIfCancellationRequested();
                now += wait;
                return Task.CompletedTask;
            },
            UtcNow = () => now,
        };
    }

    private static Mock<IDesignArtifactWorkspaceBroker> BuildBroker()
    {
        var broker = new Mock<IDesignArtifactWorkspaceBroker>(MockBehavior.Strict);
        broker.Setup(x => x.PrepareForDirectGatewayAsync(It.IsAny<DesignArtifactRun>(), It.IsAny<string?>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync((DesignArtifactRun run, string? _, CancellationToken _) =>
            {
                run.RuntimeTicketExpiresAt = DateTime.UtcNow.AddMinutes(25);
                return new PreparedDesignArtifactWorkspace(
                    "https://map.example/api/design-artifacts/runtime/r/workspace/input",
                    new string('a', 64),
                    "https://map.example/api/design-artifacts/runtime/r/workspace/result",
                    "transfer-token",
                    "grant-id",
                    "http://gateway/gw/v1",
                    "run-scoped-grant",
                    "default-chat-curated",
                    "revision-1",
                    1024 * 1024,
                    6 * 1024 * 1024,
                    ["index.html", "manifest.json", "assets/**"]);
            });
        broker.Setup(x => x.ReadResultAsync(RunId, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ParsedDesignWorkspaceResult(IndexHtml, Array.Empty<DesignWorkspaceFile>()));
        return broker;
    }

    private static DesignArtifactRun BuildRun() => new()
    {
        Id = RunId,
        UserId = "user-1",
        Status = RunStatuses.Running,
        Runtime = DesignArtifactRuntimes.OpenDesign,
        ArtifactType = DesignArtifactTypes.WebPage,
        Operation = DesignArtifactOperations.Generate,
        Instruction = "做一个页面",
        Progress = 18,
    };

    private static async Task<List<DesignArtifactExecutorChunk>> CollectAsync(
        OpenDesignServiceArtifactExecutor executor,
        DesignArtifactRun run)
    {
        var chunks = new List<DesignArtifactExecutorChunk>();
        await foreach (var chunk in executor.ExecuteAsync(run, null, CancellationToken.None))
            chunks.Add(chunk);
        return chunks;
    }

    private static JsonObject TaskView(string state) => new()
    {
        ["taskId"] = RunId,
        ["attempt"] = 1,
        ["state"] = state,
        ["lastSeq"] = 1,
        ["cleanup"] = "pending",
    };

    private static string Event(long seq, string type, JsonObject payload, int attempt = 1) =>
        $"id: {seq}\nevent: {type}\ndata: " + new JsonObject
        {
            ["seq"] = seq,
            ["type"] = type,
            ["payload"] = payload,
            ["createdAt"] = "2026-09-25T00:00:00.000Z",
            ["attempt"] = attempt,
        }.ToJsonString() + "\n\n";

    private static HttpResponseMessage Sse(params string[] events) => new(HttpStatusCode.OK)
    {
        Content = new StringContent(
            ": comment\n\nevent: keepalive\ndata: {\"ts\":\"x\"}\n\n" + string.Concat(events),
            Encoding.UTF8,
            "text/event-stream"),
    };

    private static HttpResponseMessage Json(HttpStatusCode status, JsonObject body) => new(status)
    {
        Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json"),
    };

    internal sealed record Submission(JsonObject? Body, string? Authorization);

    internal sealed record EventsRequest(string? AfterSeq, string Accept);

    /// <summary>按路径回话的假设计执行服务。</summary>
    private sealed class FakeDesignService : HttpMessageHandler
    {
        private Func<JsonObject?, HttpResponseMessage> _submit = _ => new HttpResponseMessage(HttpStatusCode.NotImplemented);
        private Func<string?, HttpResponseMessage> _events = _ => new HttpResponseMessage(HttpStatusCode.NotImplemented);
        private Func<HttpResponseMessage> _capabilities = () => new HttpResponseMessage(HttpStatusCode.NotImplemented);
        private Func<string?, HttpResponseMessage> _filmRecovery = _ => new HttpResponseMessage(HttpStatusCode.NotFound);

        private Func<HttpResponseMessage> _filmProject = () => new HttpResponseMessage(HttpStatusCode.NotFound);

        public List<Submission> Submissions { get; } = new();
        public List<EventsRequest> EventRequests { get; } = new();
        public int CancelCalls { get; private set; }
        public string? CancelAuthorization { get; private set; }
        public string? CapabilityAuthorization { get; private set; } = "not-called";
        public Func<HttpRequestMessage, Task<HttpResponseMessage>>? Transfer { get; set; }

        public void OnSubmit(Func<JsonObject?, HttpResponseMessage> respond) => _submit = respond;
        public void OnEvents(Func<string?, HttpResponseMessage> respond) => _events = respond;
        public void OnCapabilities(Func<HttpResponseMessage> respond) => _capabilities = respond;
        public void OnFilmRecovery(Func<string?, HttpResponseMessage> respond) => _filmRecovery = respond;
        public void OnFilmProject(Func<HttpResponseMessage> respond) => _filmProject = respond;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.AbsolutePath;
            var authorization = request.Headers.Authorization?.ToString();
            if (Transfer != null && path == $"/v1/tasks/{RunId}/film-project") return await Transfer(request);
            if (request.Method == HttpMethod.Get && path == "/v1/capabilities")
            {
                CapabilityAuthorization = authorization;
                return _capabilities();
            }
            if (request.Method == HttpMethod.Get && path == $"/v1/tasks/{RunId}/film-recovery")
                return _filmRecovery(authorization);
            if (request.Method == HttpMethod.Get && path == $"/v1/tasks/{RunId}/film-project")
                return _filmProject();
            if (request.Method == HttpMethod.Post && path == "/v1/tasks")
            {
                var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct)) as JsonObject;
                Submissions.Add(new Submission(body, authorization));
                return _submit(body);
            }
            if (request.Method == HttpMethod.Get && path == $"/v1/tasks/{RunId}/events")
            {
                var query = request.RequestUri.Query.TrimStart('?').Split('&')
                    .Select(part => part.Split('='))
                    .Where(pair => pair.Length == 2)
                    .ToDictionary(pair => pair[0], pair => pair[1]);
                var afterSeq = query.GetValueOrDefault("afterSeq");
                EventRequests.Add(new EventsRequest(afterSeq, string.Join(",", request.Headers.Accept.Select(item => item.MediaType))));
                return _events(afterSeq);
            }
            if (request.Method == HttpMethod.Post && path == $"/v1/tasks/{RunId}/cancel")
            {
                CancelCalls++;
                CancelAuthorization = authorization;
                return Json(HttpStatusCode.OK, new JsonObject { ["task"] = TaskView("cancelled") });
            }
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        }
    }

    private sealed class SingleClientFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    /// <summary>先给一段字节，之后一直挂着，直到读取被取消——模拟一条还在跑的 SSE 长连接。</summary>
    private sealed class FirstThenHangStream(byte[] first) : Stream
    {
        private bool _sent;
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => 0; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (!_sent)
            {
                _sent = true;
                first.CopyTo(buffer);
                return first.Length;
            }
            await Task.Delay(Timeout.Infinite, cancellationToken);
            return 0;
        }
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
