using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.InfraAgentSessions;
using Xunit;

namespace PrdAgent.Tests;

public sealed class InfraAgentSessionCreateRecoveryTests
{
    [Fact]
    public void ManagedStopDistinguishesPersistedReservationsFromLiveLookups()
    {
        var session = new InfraAgentSession
        {
            CdsSessionId = "cds-1", CdsProjectId = "project", Runtime = InfraAgentRuntimes.OpenDesign,
            WorkloadKind = InfraAgentWorkloadKinds.DesignArtifact, IsolationMode = InfraAgentIsolationModes.SessionContainer
        };
        const string receipt = """
            {"item":{"id":"cds-1","projectId":"project","runtime":"open-design",
            "workloadKind":"design-artifact","isolation":{"mode":"session-container"},"status":"stopped",
            "resourceCleanupPending":false,"creationFailure":null}}
            """;
        string Disposition(int status, string body, bool read = false) =>
            InfraAgentSessionService.ClassifySessionStop(session, "cds-1", status, body, read).ToString();
        const string missing = """{"error":{"code":"session_not_found"}}""";
        Assert.Equal("Retry", Disposition(404, missing, true)); // GET sees only live sessions.
        Assert.Equal("AlreadyStopped", Disposition(404, missing)); // POST sees persistent reservations, too.
        Assert.Equal("AlreadyStopped", Disposition(200, receipt, true));
        Assert.Equal("Success", Disposition(200, receipt));
        Assert.Equal("Success", Disposition(200, receipt.Replace("null", """{"code":"workspace_start_failed"}""")));
        Assert.Equal("Failure", Disposition(403, missing, true));
        Assert.NotEqual("Success", Disposition(202, receipt));
        foreach (var bad in new[]
        {
            "", "{}", "null", "[", receipt.Replace("false", "true"), receipt.Replace("cds-1", "other"),
            receipt.Replace("project", "else"), receipt.Replace("stopped", "stopping"),
            receipt.Replace("\"item\":", """ "error":{"code":"failed"},"item":"""),
            receipt.Replace("\"status\":", """ "status":"failed","status":""")
        })
        {
            Assert.NotEqual("Success", Disposition(200, bad));
            Assert.NotEqual("AlreadyStopped", Disposition(200, bad, true));
        }
    }

    [Fact]
    public void OnlyExplicitUnambiguousProviderEvidenceCanAuthorizeRecovery()
    {
        const string body = """
            {"projectId":"project","items":[{"id":"open-design","verificationPending":false,"reason":null}]}
            """;
        static string? Project(string value)
        {
            using var doc = System.Text.Json.JsonDocument.Parse(value);
            return InfraAgentSessionService.ReadProviderProject(doc.RootElement,
                doc.RootElement.GetProperty("items")[0], "project");
        }
        Assert.Equal("project", Project(body));
        foreach (var bad in new[]
        {
            body.Replace("project\"", "other\""), body.Replace("\"projectId\"", "\"other\""),
            body.Replace("\"verificationPending\"", "\"extra\""), body.Replace("false", "null"),
            body.Replace("false", "\"false\""), body.Replace("false", "true"),
            body.Replace("\"id\"", "\"id\":\"fake\",\"id\""), body.Replace("null", "123"),
            body.Replace("\"items\"", "\"items\":[],\"items\""),
            body.Replace("\"projectId\"", "\"error\":{},\"projectId\"")
        }) Assert.Null(Project(bad));
    }

    [Theory]
    [InlineData("Docker capability probe failed; dedicated Agent workspace containers remain disabled", "probe_failed")]
    [InlineData("Docker daemon is unavailable; dedicated Agent workspace containers cannot be enforced", "engine_unavailable")]
    [InlineData("Agent workspace startup recovery failed: 任务执行繁忙，请稍后重试。", "startup_busy")]
    [InlineData("Agent workspace startup recovery is still running", "startup_pending")]
    [InlineData("Agent workspace startup recovery failed: private detail", "unknown")]
    [InlineData("private internal details", "unknown")]
    public void ProviderDiagnosticsAreIdentifiableWithoutRecordingTheUpstreamText(string reason, string classification)
    {
        var body = System.Text.Json.JsonSerializer.Serialize(new { items = new[] { new { id = "open-design", reason } } });
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.OK);
        var audit = CdsWorkspaceAudit.Describe(response, body, null, new(null, "providers"), out _);
        using var doc = System.Text.Json.JsonDocument.Parse(audit);
        Assert.Equal(classification, doc.RootElement.GetProperty("diagnostic").GetString());
        Assert.DoesNotContain(reason, audit);
    }

    [Fact]
    public void AdmissionReadKeepsProviderFactsWithoutRecordingUserTextOrNeedingASession()
    {
        var call = new CdsWorkspaceAudit.Call(null, "providers");
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.OK);
        response.Headers.Add("X-CDS-Request-Id", "1234abcd");
        var body = """
            {"items":[{"id":"other","healthy":true,"reason":"PRIVATE"},
                      {"id":"open-design","configured":false,"healthy":false,"selectable":false,
                       "resourcePolicyEnforcedPerSession":false,"verificationPending":true,
                       "reason":"PRIVATE","unexpected":"PRIVATE"}]}
            """;
        var audit = CdsWorkspaceAudit.Describe(response, body, null, call, out _);
        using var doc = System.Text.Json.JsonDocument.Parse(audit);
        var row = doc.RootElement;
        Assert.Equal("1234abcd", row.GetProperty("receipt").GetProperty("cdsRequestId").GetString());
        Assert.Equal("True", row.GetProperty("verificationPending").GetString());
        Assert.Equal("False", row.GetProperty("healthy").GetString());
        Assert.Equal("False", row.GetProperty("selectable").GetString());
        Assert.Equal("False", row.GetProperty("resourcePolicyEnforcedPerSession").GetString());
        Assert.DoesNotContain("PRIVATE", audit);
        var invalid = CdsWorkspaceAudit.Describe(response, "not-json PRIVATE", null, call, out _);
        Assert.Contains("non-json", invalid);
        Assert.DoesNotContain("PRIVATE", invalid);
    }

    [Fact]
    public void WorkspaceAuditCorrelatesCreateAndLookupWithoutLoggingUntrustedRequestText()
    {
        var session = new InfraAgentSession();
        var message = Guid.NewGuid().ToString("N");
        var reservation = $"start_{Guid.NewGuid():N}";
        var create = new CdsWorkspaceAudit.Call(session, "create", ClientId: reservation);
        Assert.Equal(reservation, create.AuditClientId);
        Assert.Equal(reservation, (create with { Operation = "lookup", Attempt = 2 }).AuditClientId);
        Assert.Equal(message, (create with { Operation = "message", ClientId = message }).AuditClientId);
        Assert.Null((create with { Operation = "message" }).AuditClientId);
        foreach (var invalid in new[] { null, "start_private", reservation[..^1], reservation + "\n",
                     reservation + " private", reservation[..^1] + "z", "other_" + message })
            Assert.Null((create with { ClientId = invalid }).AuditClientId);
    }

    [Fact]
    public async Task ConfirmedIdentityGetsANewBoundedWriteBudgetEvenIfLookupUsedItsDeadline()
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.Accepted);
        CancellationToken lookup = default;
        CancellationToken write = default;
        var result = await InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
            (_, token) => { write = token; return Task.CompletedTask; },
            recoverAsync: token =>
            {
                lookup = token;
                return Task.FromResult<System.Text.Json.JsonElement?>(
                    System.Text.Json.JsonSerializer.SerializeToElement(new { id = "confirmed", status = "running" }));
            });
        Assert.True(result.Succeeded);
        Assert.True(write.CanBeCanceled);
        Assert.NotEqual(lookup, write);
    }

    [Theory]
    [InlineData("{}", "Undefined")]
    [InlineData("{\"replayed\":true}", "True")]
    [InlineData("{\"replayed\":false}", "False")]
    [InlineData("{\"replayed\":\"private\"}", "present")]
    public void MessageAuditDistinguishesAReplayedReceiptWithoutRecordingText(string body, string expected)
    {
        var call = new CdsWorkspaceAudit.Call(new InfraAgentSession(), "message");
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.Accepted);
        var audit = CdsWorkspaceAudit.Describe(response, body, null, call, out _);
        Assert.Contains($"\"replayed\":\"{expected}\"", audit);
        Assert.DoesNotContain("private", audit);
    }

    [Fact]
    public void AResponseHasEvidenceWithoutEchoingDocumentsOrCredentials()
    {
        var call = new CdsWorkspaceAudit.Call(new InfraAgentSession(), "create");
        using var bad = new HttpResponseMessage(System.Net.HttpStatusCode.BadRequest);
        var unconfirmed = CdsWorkspaceAudit.Describe(bad, "<html>private text</html>", null, call, out var code);
        Assert.Null(code);
        Assert.Contains("\"unconfirmed400\":true", unconfirmed);
        Assert.Contains("markup", unconfirmed);
        Assert.DoesNotContain("private", unconfirmed);
        bad.Headers.Add("X-CDS-Request-Id", "acc43114");
        const string body = """{"error":{"code":"workspace_transfer_invalid","message":"private text"},"item":{"id":"  "},"key":"credential"}""";
        var upstream = CdsWorkspaceAudit.Describe(bad, body, null, call, out code);
        Assert.Equal("workspace_transfer_invalid", code);
        Assert.Contains("acc43114", upstream);
        Assert.Contains("whitespace", upstream);
        Assert.Contains("\"unconfirmed400\":false", upstream);
        Assert.DoesNotContain("private", upstream);
        Assert.DoesNotContain("credential", upstream);
        var none = CdsWorkspaceAudit.Describe(null, null, new IOException("private"), call, out _);
        Assert.Contains("\"responseReceived\":false", none);
        Assert.DoesNotContain("private", none);
    }

    [Theory]
    [InlineData("")]
    [InlineData("<html>Bad Request</html>")]
    public async Task UnattributedLookupFailureKeepsOriginalReservationPending(string body)
    {
        using var creation = new HttpResponseMessage(System.Net.HttpStatusCode.Accepted);
        using var lookup = new HttpResponseMessage(System.Net.HttpStatusCode.BadRequest)
            { Content = new StringContent(body) };
        var persisted = false;
        var error = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(creation,
                (_, _) => { persisted = true; return Task.CompletedTask; },
                recoverAsync: ct => InfraAgentSessionService.ReadCdsReservationAsync(lookup, "original", ct)));
        Assert.False(persisted);
        Assert.Equal(InfraAgentSessionErrorCodes.SessionCreationPending, error.ErrorCode);
    }

    [Theory]
    [InlineData(400, false)]
    [InlineData(400, true)]
    [InlineData(401, false)]
    [InlineData(403, false)]
    public async Task AttributedReservationRejectionPreservesStatusAndCode(int status, bool header)
    {
        using var creation = new HttpResponseMessage(System.Net.HttpStatusCode.Accepted);
        using var lookup = new HttpResponseMessage((System.Net.HttpStatusCode)status)
        {
            Content = new StringContent(header ? "Invalid" : """{"error":{"code":"access_denied"}}""")
        };
        if (header) lookup.Headers.Add("X-CDS-Request-Id", "response-id");
        var error = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(creation,
                (_, _) => throw new InvalidOperationException("must not persist"),
                recoverAsync: ct => InfraAgentSessionService.ReadCdsReservationAsync(lookup, "original", ct)));
        Assert.Equal(InfraAgentSessionErrorCodes.CdsRequestFailed, error.ErrorCode);
        Assert.Equal(status, error.HttpStatus);
        Assert.Equal(status, error.UpstreamStatus);
        if (!header) Assert.Equal("access_denied", error.UpstreamCode);
    }

    [Theory]
    [InlineData(200, "io")]
    [InlineData(201, "http")]
    [InlineData(202, "cancel")]
    [InlineData(408, "io")]
    [InlineData(502, "http")]
    public async Task LostResponseBodyRecoversSameReservationBeforePersistence(int status, string failure)
    {
        using var response = new HttpResponseMessage((System.Net.HttpStatusCode)status)
        {
            Content = new FailingCreateContent(failure)
        };
        var order = new List<string>();
        var result = await InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
            (item, _) =>
            {
                Assert.Equal("original-reservation", item.Item!.Value.GetProperty("id").GetString());
                order.Add("persist");
                return Task.CompletedTask;
            },
            recoverAsync: _ =>
            {
                order.Add("recover");
                return Task.FromResult<System.Text.Json.JsonElement?>(System.Text.Json.JsonSerializer.SerializeToElement(
                    new { id = "original-reservation", status = "running" }));
            });
        Assert.True(result.Succeeded);
        Assert.Equal(["recover", "persist"], order);
    }

    [Theory]
    [InlineData("io")]
    [InlineData("http")]
    [InlineData("cancel")]
    public async Task LostBodyAndUnresolvedReplayRemainPendingWithoutPersistence(string failure)
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.Created)
        {
            Content = new FailingCreateContent(failure)
        };
        var error = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
                (_, _) => throw new Xunit.Sdk.XunitException("must not persist an unknown outcome"),
                recoverAsync: _ => Task.FromResult<System.Text.Json.JsonElement?>(null)));
        Assert.Equal(InfraAgentSessionErrorCodes.SessionCreationPending, error.ErrorCode);
        Assert.DoesNotContain("private-body-detail", error.Message);
    }

    [Fact]
    public async Task LostBodyWithoutRecoveryCallbackRemainsPending()
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.Created)
        {
            Content = new FailingCreateContent("io")
        };
        var error = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
                (_, _) => throw new Xunit.Sdk.XunitException("must not persist")));
        Assert.Equal(InfraAgentSessionErrorCodes.SessionCreationPending, error.ErrorCode);
    }

    [Theory]
    [InlineData(400)]
    [InlineData(401)]
    [InlineData(403)]
    [InlineData(429)]
    public async Task ExplicitRejectionWithLostBodyDoesNotRecoverOrBypassGate(int status)
    {
        using var response = new HttpResponseMessage((System.Net.HttpStatusCode)status)
        {
            Content = new FailingCreateContent("io")
        };
        var error = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
                (_, _) => throw new Xunit.Sdk.XunitException("must not persist"),
                recoverAsync: _ => throw new Xunit.Sdk.XunitException("must not recover a rejected create")));
        Assert.Equal(InfraAgentSessionErrorCodes.CdsRequestFailed, error.ErrorCode);
        Assert.Contains($"HTTP {status}", error.Message);
        Assert.DoesNotContain("private-body-detail", error.Message);
    }

    [Fact]
    public async Task TruncatedAcceptedBodyUsesDurableRequestLookupInsteadOfProvisionalIdentity()
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.Accepted)
        {
            Content = new StringContent("{\"item\":")
        };
        var result = await InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
            (item, _) =>
            {
                Assert.Equal("original-reservation", item.Item!.Value.GetProperty("id").GetString());
                return Task.CompletedTask;
            },
            recoverAsync: _ => Task.FromResult<System.Text.Json.JsonElement?>(System.Text.Json.JsonSerializer.SerializeToElement(
                new { id = "original-reservation", status = "idle" })));
        Assert.True(result.Succeeded);
    }

    private static InfraAgentSession ManagedSession() => new()
    {
        Id = "map-turn", Runtime = InfraAgentRuntimes.OpenDesign, WorkloadKind = InfraAgentWorkloadKinds.DesignArtifact
    };

    [Theory]
    [InlineData("""{"item":null,"accepted":true}""")]
    [InlineData("""{"item":[],"accepted":true}""")]
    [InlineData("""{"item":{"id":"other","status":"running"},"accepted":true}""")]
    [InlineData("""{"item":{"id":"cds-turn"},"accepted":true}""")]
    [InlineData("""{"item":{"id":"cds-turn","status":"running"}}""")]
    [InlineData("{")]
    public async Task UnusableManagedAcknowledgementOnlyReconcilesTheOriginalTurn(string text)
    {
        var sends = 0;
        var pending = await Assert.ThrowsAsync<InfraAgentDispatchPendingException>(() =>
            InfraAgentSessionService.ConfirmCdsMessageAsync(ManagedSession(), "cds-turn", "msg",
                (_, _) =>
                {
                    sends++;
                    return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.Accepted)
                        { Content = new StringContent(text) });
                }));
        Assert.Equal(1, sends);
        Assert.Equal("map-turn", pending.SessionId);
        Assert.Equal("cds-turn", pending.CdsSessionId);
        Assert.Equal("msg", pending.MessageId);
    }

    [Fact]
    public async Task ManagedMessageBodyUsesTheDispatchDeadlineAndDoesNotResend()
    {
        var sends = 0;
        var content = new StalledDispatchContent();
        CancellationToken dispatch = default;
        await Assert.ThrowsAsync<InfraAgentDispatchPendingException>(() =>
            InfraAgentSessionService.ConfirmCdsMessageAsync(ManagedSession(), "cds-turn", "msg", (_, ct) =>
            {
                dispatch = ct;
                sends++;
                return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.Accepted) { Content = content });
            }, TimeSpan.FromMilliseconds(100)));
        // Observe the actual cancellation. A second wall timer races the xUnit scheduler under load.
        Assert.Equal(dispatch, content.ReadToken);
        Assert.True(dispatch.IsCancellationRequested);
        Assert.Equal(1, sends);
    }

    private sealed class StalledDispatchContent : HttpContent
    {
        protected override Task SerializeToStreamAsync(Stream stream, System.Net.TransportContext? context)
            => throw new InvalidOperationException("The read must be cancellable");
        protected override Task SerializeToStreamAsync(Stream stream, System.Net.TransportContext? context,
            CancellationToken ct)
        {
            Assert.True(ct.CanBeCanceled);
            ReadToken = ct;
            return Task.Delay(Timeout.Infinite, ct);
        }
        public CancellationToken ReadToken { get; private set; }
        protected override bool TryComputeLength(out long length) { length = 0; return false; }
    }

    [Theory]
    [InlineData(400)]
    [InlineData(502)]
    public async Task EarlierUncertainMessageCannotBeErasedByLaterMissingSession(int status)
    {
        var calls = 0;
        await Assert.ThrowsAsync<InfraAgentDispatchPendingException>(() =>
            InfraAgentSessionService.ConfirmCdsMessageAsync(ManagedSession(), "cds-turn", "msg", (attempt, _) =>
            {
                calls++;
                return Task.FromResult(attempt == 1
                    ? new HttpResponseMessage((System.Net.HttpStatusCode)status) { Content = new StringContent("") }
                    : new HttpResponseMessage(System.Net.HttpStatusCode.NotFound)
                        { Content = new StringContent("""{"error":{"code":"session_not_found"}}""") });
            }));
        Assert.Equal(2, calls);
    }

    [Theory]
    [InlineData(403, """{"error":{"code":"workspace_origin_rejected"}}""", "workspace_origin_rejected")]
    [InlineData(202, """{"item":{"id":"cds-turn","status":"failed"},"accepted":false,"error":{"code":"runtime_unavailable"}}""", "runtime_unavailable")]
    public async Task ExplicitDispatchRejectionDoesNotRetry(int status, string body, string code)
    {
        var sends = 0;
        var error = await Assert.ThrowsAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ConfirmCdsMessageAsync(ManagedSession(), "cds-turn", "msg", (_, _) =>
            {
                sends++;
                return Task.FromResult(new HttpResponseMessage((System.Net.HttpStatusCode)status)
                    { Content = new StringContent(body) });
            }));
        Assert.Equal(1, sends);
        Assert.Equal(code, error.UpstreamCode);
    }

    [Fact]
    public async Task ManagedAcknowledgementForSameSessionCanBeReplayedByCds()
    {
        var item = await InfraAgentSessionService.ConfirmCdsMessageAsync(ManagedSession(), "cds-turn", "msg",
            (_, _) => Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.Accepted)
            {
                Content = new StringContent("""{"item":{"id":"cds-turn","status":"running"},"accepted":true,"replayed":true}""")
            }));
        Assert.Equal("cds-turn", item.GetProperty("id").GetString());
    }

    private sealed class FailingCreateContent(string failure) : HttpContent
    {
        protected override Task SerializeToStreamAsync(Stream stream, System.Net.TransportContext? context)
            => Task.FromException(failure switch
            {
                "http" => new HttpRequestException("private-body-detail"),
                "cancel" => new OperationCanceledException("private-body-detail"),
                _ => new IOException("private-body-detail")
            });

        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }
    }

    [Theory]
    [InlineData(202)]
    [InlineData(502)]
    [InlineData(524)]
    [InlineData(200)]
    public async Task AcceptedOrUncertainCreateRecoversReadyIdentityBeforeDispatch(int status)
    {
        using var response = new HttpResponseMessage((System.Net.HttpStatusCode)status)
        {
            Content = new StringContent(status == 202
                ? """{"item":{"id":"reservation-1","status":"creating"}}"""
                : "<html>upstream response unavailable token=not-for-users</html>")
        };
        var queries = 0;
        var persisted = new List<string>();
        var result = await InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
            (item, _) =>
            {
                Assert.True(item.Succeeded);
                persisted.Add(item.Item!.Value.GetProperty("id").GetString()!);
                return Task.CompletedTask;
            },
            recoverAsync: _ =>
            {
                queries++;
                return Task.FromResult<System.Text.Json.JsonElement?>(System.Text.Json.JsonSerializer.SerializeToElement(
                    new { id = "reservation-1", status = "running" }));
            });
        Assert.True(result.Succeeded);
        Assert.Null(result.ErrorMessage);
        Assert.Equal(1, queries);
        Assert.Equal(["reservation-1"], persisted);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("creating")]
    [InlineData("queued")]
    public async Task UncertainCreateKeepsPendingReservationWithoutPersistingDispatchableSession(string? status)
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.BadGateway)
        {
            Content = new StringContent("<html>gateway unavailable</html>")
        };
        var persisted = false;
        var error = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
                (_, _) => { persisted = true; return Task.CompletedTask; },
                recoverAsync: _ => Task.FromResult<System.Text.Json.JsonElement?>(status == null ? null
                    : System.Text.Json.JsonSerializer.SerializeToElement(new { id = "reservation-1", status }))));
        Assert.Equal(InfraAgentSessionErrorCodes.SessionCreationPending, error.ErrorCode);
        Assert.False(persisted);
    }

    [Fact]
    public async Task RecoveryLookupTransportFailureIsStillPendingRatherThanDefiniteFailure()
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.BadGateway)
        {
            Content = new StringContent("<html>gateway unavailable</html>")
        };
        var error = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
                (_, _) => throw new InvalidOperationException("must not persist"),
                recoverAsync: _ => throw new HttpRequestException("connection interrupted")));
        Assert.Equal(InfraAgentSessionErrorCodes.SessionCreationPending, error.ErrorCode);
    }

    [Theory]
    [InlineData("text/html", "<html>gateway rejected request</html>")]
    [InlineData("text/plain", "")]
    public async Task UnattributedBadRequestReconcilesTheOriginalCreateReservation(string mediaType, string body)
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.BadRequest)
        {
            Content = new StringContent(body, System.Text.Encoding.UTF8, mediaType)
        };
        string? persisted = null;
        var result = await InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
            (item, _) =>
            {
                persisted = item.Item!.Value.GetProperty("id").GetString();
                return Task.CompletedTask;
            },
            recoverAsync: _ => Task.FromResult<System.Text.Json.JsonElement?>(System.Text.Json.JsonSerializer.SerializeToElement(
                new { id = "original-reservation", status = "running" })));
        Assert.True(result.Succeeded);
        Assert.Equal("original-reservation", persisted);
    }

    [Theory]
    [InlineData(400, "text/html", "proxy error", null, true)]
    [InlineData(400, "text/plain", "", null, true)]
    [InlineData(400, "application/json", "{\"error\":\"invalid input\"}", null, false)]
    [InlineData(400, "application/json", "{\"error\":{\"code\":\"content_required\"}}", null, false)]
    [InlineData(400, "text/html", "proxy error", "cds-a1b2c3", false)]
    [InlineData(401, "text/html", "proxy error", null, false)]
    [InlineData(403, "text/html", "proxy error", null, false)]
    public void OnlyBadRequestsWithoutCdsAttributionAllowReplay(int status, string mediaType, string body, string? requestId, bool expected)
    {
        using var response = new HttpResponseMessage((System.Net.HttpStatusCode)status)
        {
            Content = new StringContent(body, System.Text.Encoding.UTF8, mediaType)
        };
        if (requestId != null) response.Headers.Add("X-CDS-Request-Id", requestId);
        Assert.Equal(expected, InfraAgentSessionService.IsUnattributedCdsBadRequest(response, body));
    }

    [Theory]
    [InlineData(400, "recoveryError", "agent_session_interrupted_by_cds_restart")]
    [InlineData(202, "creationFailure", "workspace_origin_rejected")]
    [InlineData(503, "creationFailure", "workspace_start_failed")]
    public async Task ReservationFailureCarriesItsOwnCodeNotTheEarlierResponseStatus(
        int initialStatus, string errorField, string code)
    {
        using var response = new HttpResponseMessage((System.Net.HttpStatusCode)initialStatus)
        {
            Content = new StringContent(initialStatus == 202 ? """{"item":{"status":"creating"}}""" : "")
        };
        var replay = System.Text.Json.JsonSerializer.SerializeToElement(new Dictionary<string, object>
        {
            ["id"] = "cds-test", ["status"] = "failed", ["resourceCleanupPending"] = false,
            [errorField] = new { code, message = "中断 token=private-value", retryable = initialStatus == 503 }
        });
        var writes = 0;
        var failure = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
                (item, _) =>
                {
                    writes++;
                    Assert.False(item.Succeeded);
                    Assert.Equal("cds-test", item.Item!.Value.GetProperty("id").GetString());
                    return Task.CompletedTask;
                },
                recoverAsync: _ => Task.FromResult<System.Text.Json.JsonElement?>(replay)));
        Assert.Equal(1, writes);
        Assert.Equal(code, failure.UpstreamCode);
        Assert.Equal(initialStatus != 202, failure.CanReplaceFailedReservation);
        Assert.Null(failure.UpstreamStatus);
        Assert.DoesNotContain("private-value", failure.Message);
    }

    [Theory]
    [InlineData("failed", false, "agent_session_interrupted_by_cds_restart", true)]
    [InlineData("failed", true, "agent_session_interrupted_by_cds_restart", false)]
    [InlineData("stopped", false, "agent_session_interrupted_by_cds_restart", false)]
    [InlineData("failed", false, "workspace_cleanup_failed", false)]
    [InlineData("failed", false, "workspace_origin_rejected", false)]
    [InlineData("failed", false, "token=private-value", false)]
    public void OnlyReclaimedInterruptedReservationAllowsAReplacement(
        string status, bool cleanupPending, string code, bool mayReplace)
    {
        var item = System.Text.Json.JsonSerializer.SerializeToElement(new
        {
            status, resourceCleanupPending = cleanupPending, recoveryError = new { code, retryable = false }
        });
        var result = InfraAgentSessionService.ClassifyFailedReservation(item);
        Assert.Equal(mayReplace, result.CanReplace);
        Assert.Equal(code.Contains('=') ? null : code, result.Code);
    }

    [Theory]
    [InlineData(InfraAgentRuntimes.OpenDesign, InfraAgentWorkloadKinds.DesignArtifact, false)]
    [InlineData(InfraAgentRuntimes.OpenDesign, InfraAgentWorkloadKinds.General, false)]
    [InlineData(InfraAgentRuntimes.ClaudeSdk, InfraAgentWorkloadKinds.DesignArtifact, false)]
    [InlineData(InfraAgentRuntimes.ClaudeSdk, InfraAgentWorkloadKinds.General, true)]
    public void MissingRemoteSessionNeverRestartsManagedLaunchWithoutWorkspace(
        string runtime, string workloadKind, bool canUseDefaultStart)
    {
        var session = new InfraAgentSession { Runtime = runtime, WorkloadKind = workloadKind };
        var lost = new InfraAgentSessionException(InfraAgentSessionErrorCodes.CdsRequestFailed, "会话未找到", 502, 404, "session_not_found");
        Assert.Equal(canUseDefaultStart, InfraAgentSessionService.CanRecreateForDispatch(session, lost));
    }

    [Theory]
    [InlineData(502, "session_not_found")]
    [InlineData(404, null)]
    [InlineData(404, "project_not_found")]
    [InlineData(403, "permission_denied")]
    public void MissingSessionTextAloneCannotAuthorizeAnotherDispatch(int status, string? code)
    {
        var session = new InfraAgentSession { Runtime = InfraAgentRuntimes.ClaudeSdk, WorkloadKind = InfraAgentWorkloadKinds.General };
        var failure = new InfraAgentSessionException(InfraAgentSessionErrorCodes.CdsRequestFailed,
            "session_not_found", 502, status, code);
        Assert.False(InfraAgentSessionService.CanRecreateForDispatch(session, failure));
    }

    [Fact]
    public void WorkspaceAuditSeparatesStartupFailureFromStopReceiptAndKeepsReplayFlags()
    {
        const string receipt = """
            {"recovered":true,"idempotentReplay":false,"item":{"id":"s","status":"stopped",
             "resourceCleanupPending":false,"recoveryError":{"code":"workspace_orphan_cleanup_failed","message":"private detail"}}}
            """;
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.OK);
        var call = new CdsWorkspaceAudit.Call(new InfraAgentSession { CdsSessionId = "s" }, "stop");
        var audit = CdsWorkspaceAudit.Describe(response, receipt, null, call, out var code);
        Assert.Null(code);
        using var result = System.Text.Json.JsonDocument.Parse(audit);
        var root = result.RootElement;
        Assert.Equal("workspace_orphan_cleanup_failed", root.GetProperty("recoveryCode").GetString());
        Assert.Equal("True", root.GetProperty("recovered").GetString());
        Assert.Equal("False", root.GetProperty("idempotentReplay").GetString());
        Assert.DoesNotContain("private detail", audit);
    }

    [Fact]
    public void OnlyExactOpenDesignRestartStopCanTriggerVerification()
    {
        var session = new InfraAgentSession
        {
            CdsSessionId = "cds-1", CdsProjectId = "project", Runtime = InfraAgentRuntimes.OpenDesign,
            WorkloadKind = InfraAgentWorkloadKinds.DesignArtifact, IsolationMode = InfraAgentIsolationModes.SessionContainer
        };
        const string receipt = """
            {"recovered":true,"item":{"id":"cds-1","projectId":"project","runtime":"open-design",
            "workloadKind":"design-artifact","isolation":{"mode":"session-container"},"status":"stopped",
            "resourceCleanupPending":false,"recoveryError":{"code":"agent_session_interrupted_by_cds_restart"}}}
            """;
        bool Proven(string body, int status = 200) =>
            InfraAgentSessionService.MatchesCdsRestartStop(session, "cds-1", status, body);
        Assert.True(Proven(receipt));
        // remote-hosts.toCdsAgentSessionView emits creationFailure: null even on success.
        Assert.True(Proven(receipt.Replace("\"resourceCleanupPending\"", "\"creationFailure\":null,\"resourceCleanupPending\"")));
        Assert.False(Proven(receipt.Replace("\"resourceCleanupPending\"", "\"creationFailure\":false,\"resourceCleanupPending\"")));
        var busy = receipt.Replace("agent_session_interrupted_by_cds_restart", "workspace_orphan_cleanup_failed");
        Assert.True(Proven(busy));
        Assert.False(Proven(busy, 503));
        Assert.False(Proven(busy.Replace("false", "true")));
        Assert.False(Proven(busy.Replace("true", "false")));
        Assert.False(Proven(busy.Replace("stopped", "failed")));
        Assert.False(Proven(busy.Replace("cds-1", "other")));
        Assert.False(Proven(busy.Replace("project", "other")));
        Assert.False(Proven(busy.Replace("\"status\":", "\"status\":\"running\",\"status\":")));
        foreach (var status in new[] { 202, 400, 404, 500 }) Assert.False(Proven(receipt, status));
        foreach (var altered in new[]
        {
            "", "{}", "null", "[", """{"item":null}""", receipt.Replace("cds-1", "cds-2"),
            receipt.Replace("project", "foreign"), receipt.Replace("open-design", "other"),
            receipt.Replace("session-container", "shared-runtime"), receipt.Replace("design-artifact", "general"),
            receipt.Replace("stopped", "failed"), receipt.Replace("true", "false"),
            receipt.Replace("false", "true"), receipt.Replace("false", "null"),
            receipt.Replace("recoveryError", "creationFailure"), receipt.Replace("recoveryError", "error"),
            receipt.Replace("\"recovered\":true", "\"recovered\":true,\"idempotentReplay\":true"),
            receipt.Replace("\"recovered\":true", "\"recovered\":true,\"error\":{\"code\":\"conflict\"}"),
            receipt.Replace("\"resourceCleanupPending\":false", "\"resourceCleanupPending\":false,\"creationFailure\":{\"code\":\"failed\"}"),
            receipt.Replace("agent_session_interrupted_by_cds_restart", "workspace_container_start_failed")
        }) Assert.False(Proven(altered));
        Assert.False(InfraAgentSessionService.MatchesCdsRestartStop(session, "cds-2", 200, receipt));
        session.Runtime = InfraAgentRuntimes.ClaudeSdk;
        Assert.False(Proven(receipt));
    }

    [Fact]
    public async Task RecoveredDurableFailureRetainsIdentityAndSanitizedReasonBeforeThrowing()
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.Accepted)
        {
            Content = new StringContent("""{"item":{"id":"reservation-1","status":"creating"}}""")
        };
        string? identity = null;
        var error = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
                (item, _) =>
                {
                    Assert.False(item.Succeeded);
                    identity = item.Item!.Value.GetProperty("id").GetString();
                    return Task.CompletedTask;
                },
                recoverAsync: _ => Task.FromResult<System.Text.Json.JsonElement?>(System.Text.Json.JsonSerializer.SerializeToElement(
                    new { id = "reservation-1", status = "failed", creationFailure = new { message = "启动失败 token=private-value" } }))));
        Assert.Equal("reservation-1", identity);
        Assert.Equal(InfraAgentSessionErrorCodes.CdsRequestFailed, error.ErrorCode);
        Assert.Contains("启动失败", error.Message);
        Assert.DoesNotContain("private-value", error.Message);
    }

    [Theory]
    [InlineData("stopped")]
    [InlineData("stopping")]
    public async Task RecoveredStoppedAttemptDoesNotBecomePendingOrDispatchable(string status)
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.Accepted)
        {
            Content = new StringContent("""{"item":{"id":"reservation-1","status":"creating"}}""")
        };
        var error = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(response,
                (_, _) => throw new InvalidOperationException("must not persist"),
                recoverAsync: _ => Task.FromResult<System.Text.Json.JsonElement?>(System.Text.Json.JsonSerializer.SerializeToElement(
                    new { id = "reservation-1", status }))));
        Assert.Equal(InfraAgentSessionErrorCodes.CdsRequestFailed, error.ErrorCode);
    }

    [Fact]
    public void FailedCreateResponseKeepsRemoteSessionIdentityForCleanup()
    {
        const string body = """
            {
              "error": { "code": "workspace_cleanup_failed", "message": "OpenDesign 资源清理未完成" },
              "item": {
                "id": "cds-agent-residual",
                "status": "failed",
                "containerName": "cds-od-residual"
              }
            }
            """;

        var parsed = InfraAgentSessionService.ParseCdsCreateSessionResponse(false, body);

        Assert.True(parsed.Item.HasValue);
        Assert.Equal("cds-agent-residual", parsed.Item.Value.GetProperty("id").GetString());
        Assert.Equal("OpenDesign 资源清理未完成", parsed.ErrorMessage);
    }

    [Fact]
    public void FailedCreateWithoutJsonDoesNotExposeRawResponse()
    {
        var parsed = InfraAgentSessionService.ParseCdsCreateSessionResponse(
            false,
            "upstream token=should-not-be-returned");

        Assert.False(parsed.Item.HasValue);
        Assert.Equal("CDS 创建会话失败，远端未返回可恢复信息", parsed.ErrorMessage);
        Assert.DoesNotContain("token", parsed.ErrorMessage, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task FailedCreatePersistsRemoteIdentityBeforeThrowingWithRecoveryToken()
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.InternalServerError)
        {
            Content = new StringContent("""
                {
                  "error": { "code": "workspace_cleanup_failed", "message": "cleanup pending" },
                  "item": { "id": "cds-agent-residual", "status": "failed" }
                }
                """)
        };
        using var callerCts = new CancellationTokenSource();
        callerCts.Cancel();
        var order = new List<string>();
        string? persistedId = null;

        var error = await Assert.ThrowsAsync<InfraAgentSessionException>(async () =>
        {
            await InfraAgentSessionService.ProcessCdsCreateResponseAsync(
                response,
                (parsed, recoveryToken) =>
                {
                    Assert.NotEqual(callerCts.Token, recoveryToken);
                    Assert.False(recoveryToken.IsCancellationRequested);
                    persistedId = parsed.Item!.Value.GetProperty("id").GetString();
                    order.Add("persisted");
                    return Task.CompletedTask;
                },
                TimeSpan.FromSeconds(1));
            order.Add("returned");
        });

        order.Add("thrown");
        Assert.Equal("cds-agent-residual", persistedId);
        Assert.Equal(["persisted", "thrown"], order);
        Assert.Equal("cleanup pending", error.Message);
        var stopRequest = InfraAgentSessionService.BuildCdsSessionStopRequest("project-a", persistedId!);
        Assert.Equal(HttpMethod.Post, stopRequest.Method);
        Assert.Equal(
            "/api/projects/project-a/agent-sessions/cds-agent-residual/stop",
            stopRequest.Path);
    }

    [Fact]
    public async Task AcceptedCreateReplayIsPendingAndNeverPersistsProvisionalIdentity()
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.Accepted)
        {
            Content = new StringContent("""
                {
                  "item": {
                    "id": "cds-agent-reservation",
                    "clientRequestId": "start-stable",
                    "status": "creating"
                  }
                }
                """)
        };
        var persistCalls = 0;

        var error = await Assert.ThrowsAnyAsync<InfraAgentSessionException>(() =>
            InfraAgentSessionService.ProcessCdsCreateResponseAsync(
                response,
                (_, _) =>
                {
                    persistCalls++;
                    return Task.CompletedTask;
                },
                TimeSpan.FromSeconds(1)));

        Assert.Equal(0, persistCalls);
        Assert.Equal(InfraAgentSessionErrorCodes.SessionCreationPending, error.ErrorCode);
        Assert.Equal(503, error.HttpStatus);
        Assert.Contains("仍在创建中", error.Message);
        Assert.Contains("同一请求标识", error.Message);
    }

    [Theory]
    [InlineData("creating", "Pending")]
    [InlineData("queued", "Pending")]
    [InlineData("running", "Ready")]
    [InlineData("idle", "Ready")]
    [InlineData("failed", "Failed")]
    [InlineData("stopped", "Invalid")]
    [InlineData(null, "Invalid")]
    public void CreateReplayOnlyTreatsDispatchableOrFailedStatesAsTerminal(
        string? status,
        string expected)
    {
        Assert.Equal(
            expected,
            InfraAgentSessionService.ClassifyCdsCreateReplayStatus(status).ToString());
    }

    [Fact]
    public void StableAttemptBypassesFreshLeaseSoStartCanRecoverAcceptedReplay()
    {
        var now = new DateTime(2026, 9, 7, 0, 0, 0, DateTimeKind.Utc);

        Assert.False(InfraAgentSessionService.ShouldWaitForExistingStartLease(
            InfraAgentSessionStatuses.Creating,
            cdsSessionId: null,
            startAttemptId: "start-stable",
            updatedAt: now.AddSeconds(-1),
            now));
        Assert.True(InfraAgentSessionService.ShouldWaitForExistingStartLease(
            InfraAgentSessionStatuses.Creating,
            cdsSessionId: null,
            startAttemptId: null,
            updatedAt: now.AddSeconds(-1),
            now));
    }

    [Theory]
    [InlineData(InfraAgentSessionStatuses.Failed, "cds-residual", 409)]
    [InlineData(InfraAgentSessionStatuses.Stopped, "cds-stopped", 409)]
    [InlineData(InfraAgentSessionStatuses.Stopping, "cds-stopping", 409)]
    [InlineData(InfraAgentSessionStatuses.Creating, null, 503)]
    [InlineData(InfraAgentSessionStatuses.Creating, "cds-provisional", 503)]
    [InlineData(InfraAgentSessionStatuses.Running, null, 409)]
    public void NonDispatchableSessionCannotCreateCompletedUserMessage(
        string status,
        string? cdsSessionId,
        int expectedHttpStatus)
    {
        var now = new DateTime(2026, 9, 7, 0, 0, 0, DateTimeKind.Utc);

        var error = Assert.ThrowsAny<InfraAgentSessionException>(() =>
            InfraAgentSessionService.PrepareOutboundUserMessage(
                status,
                cdsSessionId,
                "map-session",
                "never completed",
                now));

        Assert.Equal(expectedHttpStatus, error.HttpStatus);
    }

    [Theory]
    [InlineData(InfraAgentSessionStatuses.Running)]
    [InlineData(InfraAgentSessionStatuses.Idle)]
    public void DispatchableUserMessageStartsNonTerminalUntilCdsAcknowledges(string status)
    {
        var now = new DateTime(2026, 9, 7, 0, 0, 0, DateTimeKind.Utc);

        var message = InfraAgentSessionService.PrepareOutboundUserMessage(
            status,
            "cds-ready",
            "map-session",
            "send me",
            now);

        Assert.Equal(InfraAgentMessageStatuses.Streaming, message.Status);
        Assert.NotEqual(InfraAgentMessageStatuses.Completed, message.Status);
        Assert.Equal("map-session", message.SessionId);
        Assert.Equal("send me", message.Content);
    }

    [Theory]
    [InlineData(InfraAgentSessionStatuses.Creating, "cds-creating", true)]
    [InlineData(InfraAgentSessionStatuses.Running, "cds-running", true)]
    [InlineData(InfraAgentSessionStatuses.Idle, "cds-idle", true)]
    [InlineData(InfraAgentSessionStatuses.Running, null, false)]
    [InlineData(InfraAgentSessionStatuses.Failed, "cds-residual", false)]
    [InlineData(InfraAgentSessionStatuses.Stopped, "cds-stopped", false)]
    [InlineData(InfraAgentSessionStatuses.Stopping, "cds-stopping", false)]
    public void PersistedEventPollingRecoversOnlyActiveRemoteSessions(
        string status,
        string? cdsSessionId,
        bool expected)
    {
        Assert.Equal(
            expected,
            InfraAgentSessionService.ShouldRecoverPersistedCdsEvents(status, cdsSessionId));
    }

    [Fact]
    public async Task EnqueueFailureAfterRemoteAcceptanceIsBestEffortAndUsesDetachedToken()
    {
        CancellationToken observedToken = new(canceled: true);
        Exception? logged = null;

        var enqueued = await InfraAgentSessionService.RunBestEffortRuntimeEnqueueAsync(
            token =>
            {
                observedToken = token;
                throw new InvalidOperationException("queue unavailable");
            },
            ex => logged = ex);

        Assert.False(enqueued);
        Assert.Equal(CancellationToken.None, observedToken);
        Assert.IsType<InvalidOperationException>(logged);
    }

    [Fact]
    public async Task SuccessfulBestEffortEnqueueRemainsAnAccelerationOnly()
    {
        var calls = 0;

        var enqueued = await InfraAgentSessionService.RunBestEffortRuntimeEnqueueAsync(
            token =>
            {
                Assert.Equal(CancellationToken.None, token);
                calls++;
                return ValueTask.CompletedTask;
            },
            _ => throw new Xunit.Sdk.XunitException("failure logger should not run"));

        Assert.True(enqueued);
        Assert.Equal(1, calls);
    }

    [Fact]
    public void CdsErrorMessageRedactsSecretsUrlsAndCapsLength()
    {
        var message = "token=plain-secret Authorization: Bearer bearer-secret "
            + "https://user:password@cds.test/path?access_token=query-secret#fragment "
            + "sk-abcdefghijk "
            + new string('x', 800);

        var safe = InfraAgentSessionService.SanitizeCdsErrorMessage(message);

        Assert.DoesNotContain("plain-secret", safe);
        Assert.DoesNotContain("bearer-secret", safe);
        Assert.DoesNotContain("password", safe);
        Assert.DoesNotContain("query-secret", safe);
        Assert.DoesNotContain("fragment", safe);
        Assert.DoesNotContain("sk-abcdefghijk", safe);
        Assert.Contains("https://cds.test/path", safe);
        Assert.EndsWith("...[truncated]", safe);
        Assert.True(safe.Length <= 526);
    }

    [Fact]
    public void CdsHttpFailureNeverIncludesRawBody()
    {
        var malformed = InfraAgentSessionService.BuildCdsRequestFailureMessage(
            500,
            "gateway token=raw-secret and internal stack trace");
        var structured = InfraAgentSessionService.BuildCdsRequestFailureMessage(
            429,
            """{"error":{"message":"token=structured-secret retry later"},"debug":"raw-debug-secret"}""");

        Assert.Equal("CDS 请求失败：HTTP 500 CDS 远端请求失败", malformed);
        Assert.DoesNotContain("raw-secret", malformed);
        Assert.DoesNotContain("structured-secret", structured);
        Assert.DoesNotContain("raw-debug-secret", structured);
        Assert.Contains("token=***", structured);

        var semantic = InfraAgentSessionService.BuildCdsRequestFailureMessage(
            400,
            """{"error":{"code":"invalid_request","message":"invalid payload"}}""");
        Assert.Contains("HTTP 400", semantic);
        Assert.Contains("[invalid_request]", semantic);
    }

    [Fact]
    public void CdsErrorEventPayloadIsRedactedBeforePersistence()
    {
        const string payload = """
            {
              "message": "Authorization: Bearer event-secret https://user:password@cds.test/fail?token=query-secret",
              "details": {
                "apiKey": "nested-secret",
                "note": "transfer_token=inline-secret"
              }
            }
            """;

        var safe = InfraAgentSessionService.SanitizeCdsEventPayload(payload);

        Assert.DoesNotContain("event-secret", safe);
        Assert.DoesNotContain("password", safe);
        Assert.DoesNotContain("query-secret", safe);
        Assert.DoesNotContain("nested-secret", safe);
        Assert.DoesNotContain("inline-secret", safe);
        Assert.Contains("https://cds.test/fail", safe);
        Assert.Contains("\"apiKey\":\"***\"", safe);
    }

    [Theory]
    [InlineData(200, "{}", "Success")]
    [InlineData(404, "{\"error\":{\"code\":\"session_not_found\"}}", "AlreadyStopped")]
    [InlineData(400, "upstream rejected before routing", "Failure")]
    [InlineData(400, "{\"error\":{\"code\":\"workspace_cleanup_failed\"}}", "Retry")]
    [InlineData(400, "{\"error\":{\"code\":\"invalid_request\"}}", "Failure")]
    [InlineData(502, "{\"error\":{\"code\":\"workspace_cleanup_failed\"}}", "Retry")]
    [InlineData(502, "{\"error\":{\"code\":\"unauthorized\"}}", "Failure")]
    [InlineData(503, "{}", "Retry")]
    [InlineData(401, "{\"error\":{\"code\":\"unauthorized\"}}", "Failure")]
    [InlineData(401, "{\"error\":{\"code\":\"workspace_cleanup_failed\"}}", "Failure")]
    [InlineData(403, "{\"error\":{\"code\":\"workspace_cleanup_failed\"}}", "Failure")]
    public void CdsStopResponseClassificationIsBoundedAndFailClosed(
        int statusCode,
        string body,
        string expected)
    {
        Assert.Equal(expected, InfraAgentSessionService.ClassifyCdsStopResponse(statusCode, body).ToString());
    }

    [Theory]
    [InlineData(200, "{\"item\":{\"status\":\"stopped\"}}", "AlreadyStopped")]
    [InlineData(404, "{\"error\":{\"code\":\"session_not_found\"}}", "AlreadyStopped")]
    [InlineData(200, "{\"item\":{\"status\":\"idle\"}}", "Retry")]
    [InlineData(200, "{\"item\":{\"status\":\"stopping\"}}", "Retry")]
    [InlineData(200, "{\"item\":{\"status\":\"failed\"}}", "Retry")]
    [InlineData(503, "{}", "Retry")]
    [InlineData(200, "{\"item\":{\"status\":\"unknown\"}}", "Failure")]
    [InlineData(200, "{}", "Failure")]
    [InlineData(401, "{\"error\":{\"code\":\"unauthorized\"}}", "Failure")]
    public void CdsStopReadbackOnlyConvertsProvenTerminalOrRetryableStates(
        int statusCode,
        string body,
        string expected)
    {
        Assert.Equal(expected, InfraAgentSessionService.ClassifyCdsStopReadback(statusCode, body).ToString());
    }

    [Theory]
    [InlineData(InfraAgentSessionStatuses.Creating, true)]
    [InlineData(InfraAgentSessionStatuses.Running, true)]
    [InlineData(InfraAgentSessionStatuses.Idle, true)]
    [InlineData(InfraAgentSessionStatuses.Stopping, false)]
    [InlineData(InfraAgentSessionStatuses.Stopped, false)]
    [InlineData(InfraAgentSessionStatuses.Failed, false)]
    public void LateRuntimeProjectionCannotRegressTerminalStopState(string currentStatus, bool expected)
    {
        Assert.Equal(expected, InfraAgentSessionService.CanApplyCdsRuntimeStatus(currentStatus));
    }

    [Theory]
    [InlineData(InfraAgentSessionStatuses.Stopped, -600, false)]
    [InlineData(InfraAgentSessionStatuses.Stopping, 30, false)]
    [InlineData(InfraAgentSessionStatuses.Stopping, -1, true)]
    [InlineData(InfraAgentSessionStatuses.Failed, 120, true)]
    [InlineData(InfraAgentSessionStatuses.Idle, 120, true)]
    public void StopLeaseCanBeReclaimedOnlyAfterDedicatedExpiry(string status, int expiryOffsetSeconds, bool expected)
    {
        var now = new DateTime(2026, 9, 7, 0, 0, 0, DateTimeKind.Utc);

        Assert.Equal(
            expected,
            InfraAgentSessionService.CanAcquireCdsStopLease(status, now.AddSeconds(expiryOffsetSeconds), now));
    }

    [Theory]
    [InlineData(InfraAgentSessionStatuses.Idle, null, true, true)]
    [InlineData(InfraAgentSessionStatuses.Stopping, null, true, true)]
    [InlineData(InfraAgentSessionStatuses.Idle, "message-active", true, false)]
    [InlineData(InfraAgentSessionStatuses.Running, null, true, true)]
    [InlineData(InfraAgentSessionStatuses.Idle, null, false, false)]
    [InlineData(InfraAgentSessionStatuses.Failed, null, true, true)]
    [InlineData(InfraAgentSessionStatuses.Failed, null, false, false)]
    public void OnlyPersistedCompletedCleanupDefersStopFailureProjection(
        string status,
        string? activeMessageId,
        bool cleanupRequested,
        bool expected)
    {
        Assert.Equal(
            expected,
            InfraAgentSessionService.ShouldDeferScheduledCleanupFailure(
                status,
                activeMessageId,
                cleanupRequested ? DateTime.UtcNow : null));
    }

    [Theory]
    [InlineData(1, 5)]
    [InlineData(2, 10)]
    [InlineData(3, 20)]
    [InlineData(6, 160)]
    [InlineData(7, 300)]
    [InlineData(20, 300)]
    public void PersistedCleanupRetryUsesBoundedExponentialBackoff(int attempt, int expectedSeconds)
    {
        Assert.Equal(
            TimeSpan.FromSeconds(expectedSeconds),
            InfraAgentSessionService.CalculateCleanupRetryDelay(attempt));
    }

    [Fact]
    public void StaleReplicaCannotPiercePersistedCleanupBackoff()
    {
        var scanAt = new DateTime(2026, 9, 7, 0, 0, 0, DateTimeKind.Utc);
        var requestedAt = scanAt.AddMinutes(-1);
        var selected = new InfraAgentSession
        {
            CdsSessionId = "cds-a",
            CleanupRequestedAt = requestedAt,
            CleanupCdsSessionId = "cds-a",
            CleanupMessageId = "message-a",
            CleanupAttemptCount = 0,
            CleanupNextAttemptAt = scanAt.AddSeconds(-1),
        };
        var retriedByAnotherReplica = new InfraAgentSession
        {
            CdsSessionId = "cds-a",
            CleanupRequestedAt = requestedAt,
            CleanupCdsSessionId = "cds-a",
            CleanupMessageId = "message-a",
            CleanupAttemptCount = 1,
            CleanupNextAttemptAt = scanAt.AddSeconds(5),
        };

        Assert.True(InfraAgentSessionService.CanClaimScheduledCleanup(selected, selected, scanAt));
        Assert.False(InfraAgentSessionService.CanClaimScheduledCleanup(
            retriedByAnotherReplica,
            selected,
            scanAt));
    }

    [Fact]
    public void LegacyStoppingRowsWithoutDedicatedLeaseAreRecoverable()
    {
        var now = new DateTime(2026, 9, 7, 0, 0, 0, DateTimeKind.Utc);

        Assert.True(InfraAgentSessionService.CanAcquireCdsStopLease(
            InfraAgentSessionStatuses.Stopping,
            leaseExpiresAt: null,
            now));
    }

    [Theory]
    [InlineData(InfraAgentSessionStatuses.Stopped, null, null, 0, false, true)]
    [InlineData(InfraAgentSessionStatuses.Stopped, null, "start-old", 0, true, false)]
    [InlineData(InfraAgentSessionStatuses.Stopped, null, null, 1, true, false)]
    [InlineData(InfraAgentSessionStatuses.Failed, "cds-old", null, 0, true, false)]
    [InlineData(InfraAgentSessionStatuses.Failed, null, null, 1, true, false)]
    [InlineData(InfraAgentSessionStatuses.Idle, null, null, 1, true, false)]
    [InlineData(InfraAgentSessionStatuses.Running, "cds-live", null, 1, false, false)]
    public void PendingCleanupLedgerBlocksRestartAndCleanStoppedFastPath(
        string status,
        string? cdsSessionId,
        string? startAttemptId,
        int pendingCount,
        bool cleanupBeforeStart,
        bool cleanStopped)
    {
        Assert.Equal(
            cleanupBeforeStart,
            InfraAgentSessionService.RequiresCdsCleanupBeforeStart(
                status,
                cdsSessionId,
                startAttemptId,
                pendingCount));
        Assert.Equal(
            cleanStopped,
            InfraAgentSessionService.CanReturnStoppedWithoutCleanup(
                status,
                startAttemptId,
                pendingCount));
    }
}
