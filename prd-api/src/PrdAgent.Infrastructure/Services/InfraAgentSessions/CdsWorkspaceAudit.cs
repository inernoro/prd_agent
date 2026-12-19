using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using PrdAgent.Core.Diagnostics;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Infrastructure.Services.InfraAgentSessions;

/// <summary>
/// Audit only the JSON control plane of a managed workspace. Do not intercept SSE, persist
/// free text, or re-read a response. The response owner still controls its cancellation budget.
/// </summary>
internal sealed class CdsWorkspaceAudit
{
    internal sealed record Call(InfraAgentSession? Session, string Operation, int Attempt = 1, string? ClientId = null,
        string? CatalogProjectId = null)
    {
        // Creation and its readback share the server-generated reservation. Never log arbitrary request text.
        internal string? AuditClientId =>
            Operation is "create" or "lookup" && ClientId is not null && Regex.IsMatch(ClientId, @"\Astart_[a-f0-9]{32}\z")
                ? ClientId
                : Guid.TryParse(ClientId, out var id) ? id.ToString("N") : null;
    }
    private static readonly HttpRequestOptionsKey<CdsWorkspaceAudit> Key = new("map.cds.workspace-audit");
    private static readonly string? Build = BuildIdentity.ParseBakedCommit(
        typeof(CdsWorkspaceAudit).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion);
    private readonly MongoDbContext _db;
    private readonly ILogger _logger;
    private readonly ApiRequestLog _row;
    private readonly Call _call;
    private int _finished;

    private CdsWorkspaceAudit(MongoDbContext db, ILogger logger, HttpRequestMessage request, Call call, int readAttempt)
    {
        _db = db;
        _logger = logger;
        _call = call;
        var session = call.Session;
        var uri = request.RequestUri!;
        // Provider discovery precedes session creation. Bind its reads to the
        // current MAP trace, without inventing an agent session or a task.
        var trace = System.Diagnostics.Activity.Current?.TraceId.ToString();
        _row = new ApiRequestLog
        {
            Id = Guid.NewGuid().ToString("N"), RequestId = Guid.TryParse(session?.TraceId, out var task)
                ? task.ToString("N") : session?.Id ?? trace ?? Guid.NewGuid().ToString("N"),
            SessionId = session?.Id, StartedAt = DateTime.UtcNow,
            Direction = "outbound", AppId = "cds-workspace", AppName = "OpenDesign", ClientType = "server",
            Method = request.Method.Method, TargetHost = uri.Host, Protocol = uri.Scheme,
            Path = call.Operation == "providers" ? "/api/projects/{project}/agent-runtime-providers"
                : "/api/projects/{project}/agent-sessions/" + call.Operation,
            RequestBody = JsonSerializer.Serialize(new
            {
                bodyBytes = request.Content?.Headers.ContentLength,
                call.Operation, call.Attempt, readAttempt, project = session?.CdsProjectId ?? call.CatalogProjectId,
                clientId = call.AuditClientId,
                deployment = DeploymentScope.Current, build = Build, instance = Environment.MachineName,
                timeout = call.Operation switch { "providers" => "caller-budget", "message" => "15s-per-turn", "create" => "15s-recovery",
                    "stop" or "readback" => "30s", _ => "remaining-recovery-budget" },
                capture = "protocol fields only, no body text"
            })
        };
    }

    internal static async Task<HttpResponseMessage> SendAsync(
        MongoDbContext db, ILogger logger, HttpClient http, HttpRequestMessage request,
        Call? call, int readAttempt, CancellationToken ct)
    {
        var audit = call is { Operation: "providers" } or { Session.Runtime: InfraAgentRuntimes.OpenDesign }
            ? new CdsWorkspaceAudit(db, logger, request, call, readAttempt) : null;
        try
        {
            var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
            if (audit != null)
            {
                response.RequestMessage ??= request;
                response.RequestMessage.Options.Set(Key, audit);
            }
            return response;
        }
        catch (Exception ex)
        {
            if (audit != null) await audit.RecordAsync(null, null, ex);
            throw;
        }
    }

    internal static async Task<string> ReadAsync(HttpResponseMessage response, CancellationToken ct)
    {
        CdsWorkspaceAudit? audit = null;
        response.RequestMessage?.Options.TryGetValue(Key, out audit);
        string body;
        try { body = await response.Content.ReadAsStringAsync(ct).WaitAsync(ct); }
        catch (Exception ex)
        {
            if (audit != null) await audit.RecordAsync(response, null, ex);
            throw;
        }
        if (audit != null) await audit.RecordAsync(response, body, null);
        return body;
    }

    private async Task RecordAsync(HttpResponseMessage? response, string? body, Exception? error)
    {
        if (Interlocked.Exchange(ref _finished, 1) != 0) return;
        try
        {
            _row.EndedAt = DateTime.UtcNow;
            _row.DurationMs = (long)(_row.EndedAt.Value - _row.StartedAt).TotalMilliseconds;
            _row.StatusCode = (int?)response?.StatusCode ?? 0;
            _row.Status = error is OperationCanceledException ? "timeout" :
                error == null && response?.IsSuccessStatusCode == true ? "completed" : "failed";
            _row.ResponseContentType = response?.Content.Headers.ContentType?.MediaType;
            _row.ResponseBodyBytes = response?.Content.Headers.ContentLength is >= 0 and <= int.MaxValue
                ? (int)response.Content.Headers.ContentLength.Value : null;
            _row.ResponseBodyTruncated = body?.Length > 0;
            _row.ResponseBody = Describe(response, body, error, _call, out var code);
            _row.ErrorCode = code;
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            await _db.ApiRequestLogs.InsertOneAsync(_row, cancellationToken: deadline.Token);
        }
        catch (Exception ex)
        {
            // A missing log must not turn an acknowledged message into a second dispatch.
            _logger.LogError("CDS workspace audit unavailable session={Session} operation={Op} cause={Cause}",
                _row.SessionId, _call.Operation, ex.GetType().Name);
        }
    }

    internal static string Describe(HttpResponseMessage? response, string? body, Exception? failure, Call call, out string? code)
    {
        code = null;
        var requestId = response?.Headers.TryGetValues("X-CDS-Request-Id", out var ids) == true ? ids.FirstOrDefault() : null;
        var receipt = new
        {
            responseReceived = response != null,
            httpVersion = response?.Version.ToString(),
            cdsRequestId = requestId != null && Regex.IsMatch(requestId, @"\A[\da-fA-F-]{8,36}\z") ? requestId : null,
            cdsHeader = response?.Headers.Contains("X-CDS-Request-Id") == true,
            failure = failure?.GetType().Name,
            stage = response == null ? "headers" : "body",
            omission = "no user text, URLs, token values or unrecognized fields"
        };
        if (body == null) return JsonSerializer.Serialize(receipt);
        static JsonElement Field(JsonElement obj, string name) =>
            obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var field) ? field : default;
        static string Shape(JsonElement field) => field.ValueKind != JsonValueKind.String ? field.ValueKind.ToString()
            : field.GetString() is not { Length: > 0 } s ? "empty"
            : string.IsNullOrWhiteSpace(s) ? "whitespace" : "present";
        try
        {
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            var items = Field(root, "items");
            if (call.Operation == "providers")
            {
                var provider = items.ValueKind == JsonValueKind.Array
                    ? items.EnumerateArray().FirstOrDefault(p => Field(p, "id") is { ValueKind: JsonValueKind.String } idField
                        && idField.GetString() == InfraAgentRuntimes.OpenDesign)
                    : default;
                return JsonSerializer.Serialize(new
                {
                    receipt, format = "json", items = Shape(items), provider = Shape(provider),
                    configured = Shape(Field(provider, "configured")), healthy = Shape(Field(provider, "healthy")),
                    selectable = Shape(Field(provider, "selectable")),
                    resourcePolicyEnforcedPerSession = Shape(Field(provider, "resourcePolicyEnforcedPerSession")),
                    verificationPending = Shape(Field(provider, "verificationPending")),
                    diagnostic = OpenDesignProviderDiagnostics.Classify(
                        Field(provider, "reason") is { ValueKind: JsonValueKind.String } message ? message.GetString() : null),
                });
            }
            var item = Field(root, "item");
            if (items.ValueKind == JsonValueKind.Array)
                item = items.EnumerateArray().FirstOrDefault(i =>
                    Field(i, "clientRequestId") is { ValueKind: JsonValueKind.String } f && f.GetString() == call.ClientId);
            var id = Field(item, "id");
            var status = Field(item, "status");
            var state = status.ValueKind == JsonValueKind.String ? status.GetString() : null;
            var accepted = Field(root, "accepted");
            static string? ErrorCode(JsonElement field) =>
                Field(field, "code") is { ValueKind: JsonValueKind.String } c
                && Regex.IsMatch(c.GetString()!, @"\A[a-z][a-z0-9_]{0,79}\z") ? c.GetString() : null;
            var recoveryCode = ErrorCode(Field(item, "recoveryError"));
            var requestError = ErrorCode(Field(root, "error"));
            var creationCode = ErrorCode(Field(item, "creationFailure"));
            // A successfully stopped reservation can retain its first bootstrap error.
            // Keep that history, separate from the current stop response.
            code = requestError ?? creationCode
                ?? (call.Operation == "stop" && state == "stopped" && response?.IsSuccessStatusCode == true
                    ? null : recoveryCode);
            return JsonSerializer.Serialize(new
            {
                receipt, format = "json", root = root.ValueKind.ToString(), code, recoveryCode, requestError, creationCode,
                recovered = Shape(Field(root, "recovered")),
                idempotentReplay = Shape(Field(root, "idempotentReplay")),
                items = Shape(items), item = Shape(item), id = Shape(id), idLength = id.ValueKind == JsonValueKind.String ? id.GetString()?.Length : null,
                replayed = Shape(Field(root, "replayed")),
                sameSession = id.ValueKind == JsonValueKind.String && id.GetString() == call.Session?.CdsSessionId,
                state = state is "creating" or "queued" or "running" or "idle" or "succeeded" or "failed" or "stopped" or "stopping"
                    ? state : Shape(status), accepted = Shape(accepted), cleanupPending = Shape(Field(item, "resourceCleanupPending")),
                unconfirmed400 = response != null && InfraAgentSessionService.IsUnattributedCdsBadRequest(response, body)
            });
        }
        catch (JsonException)
        {
            return JsonSerializer.Serialize(new
            {
                receipt, format = string.IsNullOrWhiteSpace(body) ? "empty" : body.AsSpan().TrimStart().StartsWith("<") ? "markup" : "non-json",
                unconfirmed400 = response != null && InfraAgentSessionService.IsUnattributedCdsBadRequest(response, body)
            });
        }
    }
}
