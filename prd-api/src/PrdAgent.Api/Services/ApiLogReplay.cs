using System.Text;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>历史记录沿用当时保存的 curl。新入站记录只写一份请求，读取时由已脱敏字段还原。</summary>
internal static class ApiLogReplay
{
    internal static string? Curl(ApiRequestLog log)
    {
        if (!string.IsNullOrWhiteSpace(log.Curl)) return log.Curl;
        if (log.Direction != "inbound" || string.IsNullOrWhiteSpace(log.AbsoluteUrl)) return null;

        return BuildCurl(log.Method, log.AbsoluteUrl, log.RequestContentType, log.RequestBody,
            log.IsEventStream, log.ClientType ?? "unknown", log.ClientId);
    }

    private static string BuildCurl(
        string method,
        string url,
        string? contentType,
        string? body,
        bool isEventStream,
        string clientType,
        string? clientId)
    {
        var sb = new StringBuilder();
        sb.Append("curl");
        sb.Append(" -X ").Append(method.ToUpperInvariant());
        sb.Append(" '").Append(EscapeSingleQuoted(url)).Append("'");

        if (!string.IsNullOrWhiteSpace(clientType) && !clientType.Equals("unknown", StringComparison.OrdinalIgnoreCase))
        {
            sb.Append(" -H 'X-Client: ").Append(EscapeSingleQuoted(clientType)).Append("'");
        }
        if (!string.IsNullOrWhiteSpace(clientId))
        {
            sb.Append(" -H 'X-Client-Id: ").Append(EscapeSingleQuoted(clientId)).Append("'");
        }
        if (isEventStream)
        {
            sb.Append(" -H 'Accept: text/event-stream'");
        }
        if (!string.IsNullOrWhiteSpace(contentType))
        {
            sb.Append(" -H 'Content-Type: ").Append(EscapeSingleQuoted(contentType)).Append("'");
        }
        if (!string.IsNullOrWhiteSpace(body) && !HttpMethods.IsGet(method) && !HttpMethods.IsDelete(method))
        {
            sb.Append(" --data-raw '").Append(EscapeSingleQuoted(body)).Append("'");
        }
        return sb.ToString();
    }

    private static string EscapeSingleQuoted(string s)
    {
        // bash: close ', escape single quote, reopen
        return (s ?? string.Empty).Replace("'", "'\\''");
    }
}
