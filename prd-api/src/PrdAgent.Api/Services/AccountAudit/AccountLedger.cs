using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services.AccountAudit;

public sealed record AuditPage(AccountAuditEvent[] Events, long Head, int? Next, string[] Gaps);
public sealed record AuditQuery(string Field, string Value, int? Cursor = null);
public interface IAccountLedger
{
    Task AppendAsync(AccountAuditEvent entry, CancellationToken ct);
    Task<AuditPage> ReadAsync(AuditQuery query, CancellationToken ct);
}
public sealed class LedgerUnavailableException : Exception { }

// The receiver runs in a separate trust domain. MAP holds neither storage credentials
// nor a key capable of signing checkpoints. No redirects, ambient cookies or retries.
public sealed class AccountLedger(IHttpClientFactory clients, IConfiguration config,
    ILogger<AccountLedger> logger) : IAccountLedger
{
    private sealed record Reply(string? EventId, long Head, bool Witnessed, AuditPage? Page);

    private async Task<Reply> SendAsync(string method, object data, CancellationToken ct)
    {
        var section = config.GetSection("AccountLedger");
        var key = section[method == "append" ? "AppendKey" : "ReadKey"];
        if (!Uri.TryCreate(section["Endpoint"], UriKind.Absolute, out var url) ||
            url.Scheme != Uri.UriSchemeHttps || url.UserInfo.Length != 0 || url.Query.Length != 0 ||
            string.IsNullOrWhiteSpace(key) || key.Length < 32 || section["ReadKey"] == section["AppendKey"])
        {
            logger.LogCritical("Account audit requires a dedicated HTTPS receiver and separate credentials");
            throw new LedgerUnavailableException();
        }
        try
        {
            using var client = clients.CreateClient(nameof(AccountLedger));
            using var msg = new HttpRequestMessage(HttpMethod.Post, url)
            {
                Content = JsonContent.Create(new { method, data })
            };
            msg.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
            using var response = await client.SendAsync(msg, ct);
            response.EnsureSuccessStatusCode();
            var receipt = await response.Content.ReadFromJsonAsync<Reply>(cancellationToken: ct);
            if (receipt is not { Witnessed: true, Head: >= 0 }) throw new LedgerUnavailableException();
            return receipt;
        }
        catch (Exception e)
        {
            logger.LogCritical("Account ledger {Method} unconfirmed ({Failure})", method, e.GetType().Name);
            throw new LedgerUnavailableException();
        }
    }

    public async Task AppendAsync(AccountAuditEvent entry, CancellationToken ct)
    {
        var receipt = await SendAsync("append", entry, ct);
        if (receipt.EventId != entry.EventId || receipt.Head < 1) throw new LedgerUnavailableException();
    }

    public async Task<AuditPage> ReadAsync(AuditQuery query, CancellationToken ct)
        => (await SendAsync("read", query, ct)).Page ?? throw new LedgerUnavailableException();
}
